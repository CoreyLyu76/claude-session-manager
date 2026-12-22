import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { loadNames, SessionInfo, SessionWorker, Tool } from './sessionStore';
import { t } from './i18n';
import { liveProcesses, LiveProc, runState, RunState, tailState, TailState } from './status';
import { cwdOf, knownBinding } from './terminalSession';

const exec = promisify(execFile);
const ns = 'claude-sessions.';
const viewId = 'claudeSessionsActive';
const FAST = 2500, SLOW = 10000, PROCS = 5000, HOLD = 2000, LOOK = 1000;
// System notifications: one per session per minute, three per half minute in
// total, then one summary for the rest.
const PER_SESSION = 60000, BURST_WINDOW = 30000, BURST = 3, SUMMARY_DELAY = 3000;
const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const STATE_TEXT: Record<RunState, string> = { blocked: t('等你授权', 'Needs approval'), waiting: t('等你回复', 'Waiting for you'), working: t('运行中', 'Working'), idle: t('空闲', 'Idle') };
const STATE_RANK: Record<RunState, number> = { blocked: 0, waiting: 1, working: 2, idle: 3 };
const STATE_ICON: Record<RunState, [string, string]> = {
  blocked: ['circle-filled', 'charts.red'],
  waiting: ['circle-filled', 'charts.yellow'],
  working: ['sync~spin', 'charts.blue'],
  idle: ['circle-outline', 'descriptionForeground']
};
const plain = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/\$\(/g, '$ (').trim();
const needsUser = (s: RunState) => s === 'waiting' || s === 'blocked';
// Stable for the life of one CLI process. The row key changes from
// "pid:<n>" to the session id when the transcript is found; this does not.
const procKey = (p: LiveProc) => p.tool + ':' + p.pid + ':' + p.started;

export interface ActiveApi {
  /** terminal in THIS window already running that session, if any */
  terminalFor(sessionId: string): vscode.Terminal | undefined;
  /** run state for any session id seen by the last poll (this window or elsewhere on the machine) */
  stateOf(sessionId: string): RunState | undefined;
  /** fires when any state changes, so other trees can redraw their icons */
  onDidChange: vscode.Event<void>;
  /** true when the session finished a turn or got blocked while the user was not looking at it, and has not been looked at since */
  unread(sessionId: string): boolean;
  markRead(sessionId: string): void;
  /** sessions needing the user, most urgent first — for an inbox list */
  attention(): { sessionId: string; tool: Tool; state: RunState; since: number; unread: boolean; here: boolean }[];
}

// ---- decisions that need no VS Code state, so a plain node script can test them ----

export interface Track { last?: RunState; pending?: { state: RunState; since: number }; at?: number }

/** One poll of one session. `state` is undefined while the transcript is not
 *  found yet. Returns the state to act on once a change from working to
 *  waiting or blocked has held for `hold` ms; otherwise undefined. */
export function settle(t: Track, state: RunState | undefined, now: number, hold = HOLD): RunState | undefined {
  if (state !== t.last) {
    t.pending = state && needsUser(state) && (t.last === 'working' || t.pending) ? { state, since: now } : undefined;
    t.last = state;
    t.at = now;
  }
  if (t.pending && now - t.pending.since >= hold) {
    const held = t.pending.state;
    t.pending = undefined;
    return held;
  }
  return undefined;
}

/** What to do when a session starts to need the user.
 *  here = its terminal is in this window; active = that terminal is the active one. */
export function decide(i: { here: boolean; focused: boolean; active: boolean; inApp: boolean; os: boolean }):
  { unread: boolean; inApp: boolean; os: boolean } {
  const looking = i.here && i.focused && i.active;
  return {
    unread: !looking,
    // Only the window that owns the terminal notifies. Every window sees the
    // sessions of the others, so they would all report the same one.
    inApp: i.inApp && i.here && !looking,
    os: i.os && i.here && !i.focused
  };
}

export interface Limiter { last: Map<string, number>; sent: number[]; held: Set<string>; summaryAt: number }
export const newLimiter = (): Limiter => ({ last: new Map(), sent: [], held: new Set(), summaryAt: 0 });

/** send = notify now; skip = this session was notified in the last minute;
 *  hold = too many in the last half minute, count it in the summary. */
export function gate(l: Limiter, key: string, now: number): 'send' | 'skip' | 'hold' {
  for (const [k, at] of l.last) { if (now - at >= PER_SESSION) { l.last.delete(k); } }
  l.sent = l.sent.filter(at => now - at < BURST_WINDOW);
  if (l.last.has(key)) { return 'skip'; }
  if (l.sent.length >= BURST) { l.held.add(key); return 'hold'; }
  l.sent.push(now);
  l.last.set(key, now);
  return 'send';
}

/** ms to wait before the summary: long enough to collect a burst, and at most one summary per half minute */
export function summaryWait(l: Limiter, now: number): number {
  // summaryAt 0 = no summary sent yet
  return l.summaryAt ? Math.max(SUMMARY_DELAY, l.summaryAt + BURST_WINDOW - now) : SUMMARY_DELAY;
}

/** Empties the held list and returns how many of those sessions still wait. */
export function takeSummary(l: Limiter, now: number, waiting: (key: string) => boolean): number {
  const keys = [...l.held].filter(waiting);
  l.held.clear();
  if (!keys.length) { return 0; }
  for (const key of keys) { l.last.set(key, now); }
  l.summaryAt = now;
  return keys.length;
}

const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

export function osText(label: string, state: RunState, pendingTool: string | undefined, cwd: string | undefined):
  { title: string; body: string } {
  const project = cwd ? clean(path.basename(cwd)).slice(0, 40) : '';
  const tool = pendingTool ? clean(pendingTool).slice(0, 40) : '';
  const what = state === 'blocked' ? t('等你授权', 'Needs approval') + (tool ? t('：', ': ') + tool : '') : t('等你回复', 'Waiting for you');
  return { title: clean(label).slice(0, 60) || t('新对话', 'New conversation'), body: what + (project ? ' · ' + project : '') };
}

/** Command for one system notification. Title and body are separate argv
 *  items and never part of the script, so a session name cannot run code.
 *  "--" stops option parsing: a title such as "-e ..." stays plain text. */
export function osCommand(platform: string, title: string, body: string, sound: boolean, notifySend?: string):
  { file: string; args: string[] } | undefined {
  if (platform === 'darwin') {
    return {
      file: '/usr/bin/osascript',
      args: ['-e', 'on run argv',
        '-e', 'display notification (item 2 of argv) with title (item 1 of argv)' + (sound ? ' sound name "Glass"' : ''),
        '-e', 'end run', '--', title, body]
    };
  }
  if (platform === 'linux' && notifySend) { return { file: notifySend, args: ['--', title, body] }; }
  return undefined;
}

let notifySendFile: string | undefined | null = null;
function notifySendPath(): string | undefined {
  if (notifySendFile === null) {
    notifySendFile = undefined;
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) { continue; }
      const file = path.join(dir, 'notify-send');
      try { fs.accessSync(file, fs.constants.X_OK); notifySendFile = file; break; } catch { /* not in this folder */ }
    }
  }
  return notifySendFile;
}

interface Entry {
  key: string;                 // session id, or "pid:<n>" until the transcript is found
  tool: Tool;
  proc: LiveProc;
  terminal?: vscode.Terminal;  // set only for a terminal of this window
  session?: SessionInfo;
  label: string;
  cwd?: string;
  state: RunState;
  tail: TailState;
  since: number;
}

function ago(from: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - from) / 1000));
  if (sec < 60) { return t('刚刚', 'now'); }
  if (sec < 3600) { return Math.floor(sec / 60) + t(' 分钟', 'm'); }
  if (sec < 86400) { return Math.floor(sec / 3600) + t(' 小时', 'h'); }
  return Math.floor(sec / 86400) + t(' 天', 'd');
}

class ActiveRow extends vscode.TreeItem {
  // Same field names as the other session trees, so the existing
  // context-menu commands accept this row as their argument.
  readonly sessionId?: string;
  readonly tool: Tool;
  readonly name?: string;
  readonly title: string;
  readonly cwd?: string;
  readonly session?: SessionInfo;
  readonly key: string;
  readonly procKey: string;

  constructor(e: Entry, now: number, unread: boolean) {
    super(e.label);
    this.id = this.key = e.key;
    this.procKey = procKey(e.proc);
    this.tool = e.tool;
    this.session = e.session;
    this.sessionId = e.session?.sessionId;
    this.name = e.session?.name;
    this.title = e.session?.title || e.label;
    this.cwd = e.cwd;
    const where = e.terminal ? '' : t(' · 其他窗口', ' · other window');
    this.description = (unread ? t('未读 · ', 'Unread · ') : '') + STATE_TEXT[e.state] + ' · ' + ago(e.since, now) + ' · ' + TOOL_NAME[e.tool] + where;
    const [icon, color] = STATE_ICON[e.state];
    this.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
    this.contextValue = 'active-' + e.tool;
    this.command = { command: ns + 'focusSession', title: t('切到这段对话', 'Go to this conversation'), arguments: [this] };
    const lines = [
      e.label,
      t('状态：', 'Status: ') + STATE_TEXT[e.state] + t('（', ' (') + ago(e.since, now) + t('）', ')') + (unread ? t('，未读', ', unread') : ''),
      t('工具：', 'Tool: ') + TOOL_NAME[e.tool] + (e.proc.auto ? t('（自动授权）', ' (Auto mode)') : ''),
      t('位置：', 'Location: ') + (e.terminal ? t('本窗口终端「', 'terminal "') + plain(e.terminal.name) + t('」', '" in this window')
        : t('其他窗口或应用（进程 ', 'another window or app (process ') + e.proc.pid + (e.proc.tty ? t('，', ', ') + e.proc.tty : '') + t('）', ')'))
    ];
    if (e.cwd) { lines.push(t('目录：', 'Folder: ') + e.cwd.replace(process.env.HOME + '/', '~/')); }
    if (e.tail.pendingTool) { lines.push(t('等你授权的工具：', 'Tool that needs approval: ') + plain(e.tail.pendingTool).slice(0, 80)); }
    if (e.tail.lastText) { lines.push(t('最后一段内容：', 'Last message: ') + plain(e.tail.lastText).slice(0, 240)); }
    if (!e.session) { lines.push(t('还没找到这段对话的记录文件，找到后会显示标题。', 'The transcript has not been found yet. The title appears once it is.')); }
    lines.push(e.terminal ? t('点击切到这个终端。', 'Click to go to this terminal.') : t('点击查看怎么继续这段对话。', 'Click to see how to continue this conversation.'));
    this.tooltip = lines.join('\n');
  }
}

export function activateActive(context: vscode.ExtensionContext, deps: {
  worker: SessionWorker;
  resume(session: SessionInfo, auto: boolean): void;
}): ActiveApi {
  const treeChanges = new vscode.EventEmitter<void>();
  const stateChanges = new vscode.EventEmitter<void>();
  let rows: ActiveRow[] = [];
  const view = vscode.window.createTreeView<ActiveRow>(viewId, {
    treeDataProvider: {
      onDidChangeTreeData: treeChanges.event,
      getTreeItem: item => item,
      getChildren: item => item ? [] : rows
    }
  });
  const bar = vscode.window.createStatusBarItem('activeSessions', vscode.StatusBarAlignment.Left, 58);
  bar.name = t('进行中的对话', 'Active conversations');
  bar.command = ns + 'focusNextWaiting';

  let procs: LiveProc[] = [];
  let owners = new Map<number, vscode.Terminal>();       // CLI pid → terminal of this window
  let entries: Entry[] = [];
  let byId = new Map<string, Entry>();
  let names = loadNames();
  let drawn = '', states = '', message: string | undefined = '', waitingCount = -1, badgeDrawn = '';
  let timer: NodeJS.Timeout | undefined;
  let lookTimer: NodeJS.Timeout | undefined;
  let summaryTimer: NodeJS.Timeout | undefined;
  let running = false, again = false, wantProcs = false, disposed = false, lastProcs = 0, failures = 0;

  // A closed terminal object must never be handed out again. exitStatus is
  // set on close; the set covers the moment before the next poll as well.
  const closed = new WeakSet<vscode.Terminal>();
  const alive = (t: vscode.Terminal) => t.exitStatus === undefined && !closed.has(t);

  // ---- which live CLI belongs to which terminal of this window ----
  const shellPids = new WeakMap<vscode.Terminal, number>();
  async function shellPid(terminal: vscode.Terminal): Promise<number | undefined> {
    const known = shellPids.get(terminal);
    if (known) { return known; }
    const pid = await Promise.race([
      Promise.resolve(terminal.processId).then(p => p, () => undefined),
      new Promise<undefined>(done => setTimeout(done, 1500, undefined))
    ]);
    if (pid) { shellPids.set(terminal, pid); }
    return pid;
  }

  async function findOwners(list: LiveProc[]): Promise<Map<number, vscode.Terminal>> {
    const found = new Map<number, vscode.Terminal>();
    const terminals = vscode.window.terminals.filter(alive);
    if (!list.length || !terminals.length || process.platform === 'win32') { return found; }
    const shells = new Map<number, vscode.Terminal>();
    await Promise.all(terminals.map(async t => {
      const pid = await shellPid(t);
      if (pid) { shells.set(pid, t); }
    }));
    if (!shells.size) { return found; }
    const parent = new Map<number, number>();
    try {
      const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid='], { timeout: 1800, maxBuffer: 4 << 20 });
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)/.exec(line);
        if (m) { parent.set(+m[1], +m[2]); }
      }
    } catch {
      // Keep the last known owners. One slow ps must not move rows to "其他窗口".
      for (const p of list) {
        const t = owners.get(p.pid);
        if (t && alive(t)) { found.set(p.pid, t); }
      }
      return found;
    }
    for (const p of list) {
      let pid: number | undefined = p.pid;
      for (let depth = 0; pid && pid > 1 && depth < 10; depth++) {
        const t = shells.get(pid);
        if (t) { found.set(p.pid, t); break; }
        pid = parent.get(pid);
      }
    }
    return found;
  }

  // ---- live CLI → transcript ----
  const resolved = new Map<string, SessionInfo>();
  const lookups = new Map<string, { busy: boolean; next: number; tries: number }>();

  function resolve(p: LiveProc, now: number): void {
    const key = procKey(p);
    const have = resolved.get(key);
    // A transcript found before its first message has no title yet.
    if (have && (have.title || have.name)) { return; }
    const state = lookups.get(key) ?? { busy: false, next: 0, tries: 0 };
    lookups.set(key, state);
    if (state.busy || now < state.next) { return; }
    state.busy = true;
    const terminal = owners.get(p.pid);
    void (async () => {
      const id = have?.sessionId ?? p.sessionId;
      if (id) {
        const [one] = await deps.worker.run('getSessions', p.tool, { view: 'one', id });
        return one;
      }
      const cwd = p.cwd || (terminal && cwdOf(terminal));
      const possible = await deps.worker.run('getSessions', p.tool, { view: 'started', start: p.started, cwd });
      if (possible.length === 1) { return possible[0]; }
      // The links view lets the user pick the chat by hand. Accept that
      // choice only if its transcript was written after this CLI started.
      const picked = terminal && knownBinding(terminal)?.key;
      if (picked && picked.tool === p.tool) {
        const [one] = await deps.worker.run('getSessions', picked.tool, { view: 'one', id: picked.sessionId });
        if (one && one.mtime >= p.started - 1000) { return one; }
      }
      return undefined;
    })().then(found => {
      if (disposed || !lookups.has(key)) { return; }
      if (found) { resolved.set(key, found); render(); }
    }, () => { /* the worker may be busy or closing; retry later */ }).then(() => {
      state.busy = false;
      state.tries++;
      // A new chat in a terminal of this window has no transcript until the
      // first prompt, which can come minutes later. Keep looking every 15 s
      // there, so its state shows soon after the file appears.
      const slow = owners.has(p.pid) && !resolved.has(key) ? 15000 : 60000;
      state.next = Date.now() + (state.tries > 12 ? slow : Math.min(15000, 1500 * state.tries));
    });
  }

  async function refreshProcs(): Promise<void> {
    lastProcs = Date.now();
    let list: LiveProc[];
    try {
      list = await liveProcesses();
      failures = 0;
    } catch {
      if (++failures < 3) { return; }
      list = [];
    }
    if (disposed) { return; }
    const nextOwners = await findOwners(list);
    if (disposed) { return; }
    procs = list;
    owners = nextOwners;
    names = loadNames();
    const alivePids = new Set(list.map(procKey));
    for (const key of resolved.keys()) { if (!alivePids.has(key)) { resolved.delete(key); } }
    for (const key of lookups.keys()) { if (!alivePids.has(key)) { lookups.delete(key); } }
  }

  // ---- attention ----
  // All three maps are keyed by procKey and live in memory only.
  const track = new Map<string, Track>();
  const unreadAt = new Map<string, number>();   // → time the session started to need the user
  const limiter = newLimiter();
  const isUnread = (e: Entry) => unreadAt.has(procKey(e.proc));

  function looking(terminal: vscode.Terminal): boolean {
    return vscode.window.state.focused && vscode.window.activeTerminal === terminal;
  }

  function read(e: Entry): void {
    if (unreadAt.delete(procKey(e.proc))) { render(); }
  }

  // Read after the terminal has been the active one of a focused window for
  // LOOK ms. `restart` is false when called from a poll: a running timer
  // keeps its start time.
  function watchLook(restart: boolean): void {
    if (lookTimer && !restart) { return; }
    clearTimeout(lookTimer);
    lookTimer = undefined;
    const terminal = vscode.window.activeTerminal;
    if (disposed || !terminal || !looking(terminal)) { return; }
    if (!entries.some(e => e.terminal === terminal && isUnread(e))) { return; }
    lookTimer = setTimeout(() => {
      lookTimer = undefined;
      if (disposed || !looking(terminal)) { return; }
      let changed = false;
      for (const e of entries) {
        if (e.terminal === terminal && unreadAt.delete(procKey(e.proc))) { changed = true; }
      }
      if (changed) { render(); }
    }, LOOK);
  }

  function showInApp(e: Entry): void {
    const pk = procKey(e.proc), id = e.session?.sessionId, go = t('切过去', 'Go to it');
    void vscode.window.showInformationMessage(e.label.slice(0, 40) + t(' ', ': ') + STATE_TEXT[e.state], go).then(pick => {
      if (pick !== go || disposed) { return; }
      // Rows and entries are rebuilt on every poll. Look the session up
      // again, so the button goes to the terminal it runs in now.
      const now = entries.find(x => procKey(x.proc) === pk) ?? (id ? byId.get(id) : undefined);
      if (now) { void focusEntry(now); }
      else { void vscode.window.showInformationMessage(t('这段对话现在没有在运行。', 'This conversation is not running.')); }
    }, () => undefined);
  }

  function sendOs(title: string, body: string, sound: boolean): void {
    const cmd = osCommand(process.platform, title, body, sound, process.platform === 'linux' ? notifySendPath() : undefined);
    if (!cmd) { return; }
    // A missed notification is not worth an error message.
    try { execFile(cmd.file, cmd.args, { timeout: 3000 }, () => undefined); } catch { /* same */ }
  }

  function holdForSummary(now: number): void {
    if (summaryTimer) { return; }
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      if (disposed) { return; }
      const cfg = vscode.workspace.getConfiguration('claudeSessionManager');
      // Back in this window the list and the badge show them already.
      if (vscode.window.state.focused || !cfg.get<boolean>('notifyOS', true)) { limiter.held.clear(); return; }
      const count = takeSummary(limiter, Date.now(), key => unreadAt.has(key));
      if (count) { sendOs(t('进行中的对话', 'Active conversations'), t('还有 ' + count + ' 个对话在等你', count + (count === 1 ? ' more conversation needs you' : ' more conversations need you')), cfg.get<boolean>('notifySound', true)); }
    }, summaryWait(limiter, now));
  }

  function attend(e: Entry, now: number, at: number): void {
    const cfg = vscode.workspace.getConfiguration('claudeSessionManager');
    const on = cfg.get<boolean>('notifyWhenWaiting', true);
    const terminal = e.terminal && alive(e.terminal) ? e.terminal : undefined;
    const canOs = process.platform === 'darwin' || (process.platform === 'linux' && !!notifySendPath());
    const todo = decide({
      here: !!terminal,
      focused: vscode.window.state.focused,
      active: !!terminal && vscode.window.activeTerminal === terminal,
      inApp: on,
      os: on && canOs && cfg.get<boolean>('notifyOS', true)
    });
    const pk = procKey(e.proc);
    if (todo.unread) { unreadAt.set(pk, at); }
    if (todo.inApp) { showInApp(e); }
    if (todo.os) {
      const verdict = gate(limiter, pk, now);
      if (verdict === 'send') {
        const text = osText(e.label, e.state, e.tail.pendingTool, e.cwd);
        sendOs(text.title, text.body, cfg.get<boolean>('notifySound', true));
      } else if (verdict === 'hold') {
        holdForSummary(now);
      }
    }
  }

  function watchAttention(now: number): boolean {
    let pending = false;
    const seen = new Set<string>();
    for (const e of entries) {
      const pk = procKey(e.proc);
      seen.add(pk);
      // Without a transcript the state is a guess. It must not count as
      // "was working", or every new chat would report a finished turn.
      const state = e.session ? e.state : undefined;
      let t = track.get(pk);
      if (!t) { track.set(pk, t = { last: state }); }
      const fired = settle(t, state, now);
      if (!needsUser(e.state)) { unreadAt.delete(pk); }
      if (fired) { attend(e, now, t.at ?? now); }
      pending ||= !!t.pending;
    }
    for (const key of track.keys()) {
      if (!seen.has(key)) { track.delete(key); unreadAt.delete(key); limiter.held.delete(key); }
    }
    return pending;
  }

  // ---- drawing ----
  function build(now: number): Entry[] {
    const list: Entry[] = [];
    const seen = new Set<string>();
    // Terminals of this window first. They win when the same session is
    // also listed for another process.
    const ordered = [...procs].sort((a, b) =>
      Number(owners.has(b.pid)) - Number(owners.has(a.pid)) || a.started - b.started || a.pid - b.pid);
    for (const p of ordered) {
      resolve(p, now);
      const session = resolved.get(procKey(p));
      const key = session?.sessionId ?? p.sessionId ?? 'pid:' + p.pid;
      if (seen.has(key)) { continue; }
      seen.add(key);
      const owner = owners.get(p.pid);
      const terminal = owner && alive(owner) ? owner : undefined;
      let tail: TailState = { state: 'unknown', lastActivity: 0 };
      if (session) {
        try { tail = tailState(p.tool, session.filePath); } catch { /* transcript moved or deleted */ }
      }
      const saved = session && names[session.sessionId];
      const name = saved && (saved.tool ?? 'claude') === p.tool ? saved.name : session?.name;
      const label = plain(name || session?.title || '').slice(0, 60) || t('新对话', 'New conversation');
      list.push({
        key, tool: p.tool, proc: p, terminal, session, label, tail,
        cwd: session?.cwd || p.cwd || (terminal && cwdOf(terminal)),
        state: runState(tail, true),
        since: tail.lastActivity > 0 ? tail.lastActivity : p.started || now
      });
    }
    // Order inside a group by start time. Sorting by last activity would
    // make rows jump while several agents are writing.
    return list.sort((a, b) => Number(!a.terminal) - Number(!b.terminal)
      || STATE_RANK[a.state] - STATE_RANK[b.state] || a.proc.started - b.proc.started || a.proc.pid - b.proc.pid);
  }

  function render(): boolean {
    if (disposed) { return false; }
    const now = Date.now();
    entries = build(now);
    byId = new Map(entries.map(e => [e.key, e]));
    const pending = watchAttention(now);
    watchLook(false);

    const nextRows = entries.map(e => new ActiveRow(e, now, isUnread(e)));
    const signature = nextRows.map(r => [r.key, r.label, r.description, r.tooltip, r.contextValue,
      (r.iconPath as vscode.ThemeIcon).id].join('\u0001')).join('\u0002');
    if (signature !== drawn) {
      drawn = signature;
      rows = nextRows;
      treeChanges.fire();
    }
    const nextMessage = entries.length ? undefined : t('现在没有正在运行的 Claude 或 Codex 对话。', 'No Claude or Codex conversations are running.');
    if (nextMessage !== message) { view.message = message = nextMessage; }

    const count = (s: RunState) => entries.filter(e => e.state === s).length;
    const blocked = count('blocked'), waiting = count('waiting'), working = count('working');
    const need = blocked + waiting;
    const unreadCount = entries.filter(isUnread).length;
    const text = !entries.length ? '' :
      need ? '$(bell-dot) ' + need + t(' 等你', need === 1 ? ' needs you' : ' need you') + (working ? '  $(play-circle) ' + working + t(' 运行中', ' working') : '') :
      working ? '$(play-circle) ' + working + t(' 运行中', ' working') : '$(circle-outline) ' + entries.length + t(' 空闲', ' idle');
    if (!text) { bar.hide(); }
    else {
      const elsewhere = entries.filter(e => !e.terminal).length;
      const tip = [t('进行中的对话：' + entries.length + ' 个', 'Active conversations: ' + entries.length),
        t('等你授权 ' + blocked + '，等你回复 ' + waiting + '，运行中 ' + working,
          'Needs approval: ' + blocked + ', waiting for you: ' + waiting + ', working: ' + working),
        ...(unreadCount ? [t('未读 ' + unreadCount + ' 个', 'Unread: ' + unreadCount)] : []),
        ...(elsewhere ? [t('其中 ' + elsewhere + ' 个在其他窗口或应用里', 'In other windows or apps: ' + elsewhere)] : []),
        need ? t('点击切到下一个等你的对话。', 'Click to go to the next conversation that needs you.') : t('点击打开“进行中”列表。', 'Click to open the Active list.')].join('\n');
      if (bar.text !== text) { bar.text = text; }
      if (bar.tooltip !== tip) { bar.tooltip = tip; }
      bar.backgroundColor = blocked ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      bar.show();
    }
    const badge = need + '/' + unreadCount;
    if (badge !== badgeDrawn) {
      badgeDrawn = badge;
      view.badge = need
        ? { value: need, tooltip: t(need + ' 个对话等你处理' + (unreadCount ? '，未读 ' + unreadCount + ' 个' : ''),
          need + (need === 1 ? ' conversation needs you' : ' conversations need you') + (unreadCount ? ', ' + unreadCount + ' unread' : '')) }
        : undefined;
    }
    if (need !== waitingCount) {
      waitingCount = need;
      void vscode.commands.executeCommand('setContext', 'claudeSessionManager.waitingCount', need);
    }
    const nextStates = entries.map(e => e.key + '=' + e.state + (e.terminal ? '*' : '') + (isUnread(e) ? '!' : '')).join(',');
    if (nextStates !== states) {
      states = nextStates;
      stateChanges.fire();
    }
    return pending;
  }

  // ---- polling ----
  // One poll at a time: `running` guards the async part, `again` repeats it
  // once, and `wantProcs` keeps a requested process scan when a later
  // schedule() replaces the timer.
  function schedule(delay: number, procsToo = false): void {
    if (disposed) { return; }
    wantProcs ||= procsToo;
    clearTimeout(timer);
    timer = setTimeout(() => void poll(), delay);
  }

  async function poll(procsToo = false): Promise<void> {
    if (disposed) { return; }
    wantProcs ||= procsToo;
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    let pending = false;
    try {
      const fast = view.visible || vscode.window.state.focused;
      if (wantProcs || Date.now() - lastProcs >= (fast ? PROCS : SLOW) - 200) {
        wantProcs = false;
        await refreshProcs();
      }
      pending = render();
    } catch { /* keep the last drawn rows and try again on the next tick */ }
    running = false;
    if (again) { again = false; schedule(300, true); return; }
    const fast = view.visible || vscode.window.state.focused;
    // A state that may need a notification is confirmed after HOLD.
    const delay = pending ? HOLD + 100 : fast ? FAST : SLOW;
    schedule(wantProcs ? Math.min(delay, 1500) : delay);
  }

  // ---- commands ----
  function current(arg: unknown): Entry | undefined {
    const a = arg as { key?: string; sessionId?: string } | undefined;
    if (arg instanceof ActiveRow) {
      // A row drawn before the transcript was found has the old "pid:<n>" key.
      return byId.get(arg.key) ?? (arg.sessionId ? byId.get(arg.sessionId) : undefined)
        ?? entries.find(e => procKey(e.proc) === arg.procKey);
    }
    return a?.sessionId ? byId.get(a.sessionId) : undefined;
  }

  async function focusEntry(e: Entry): Promise<void> {
    read(e);
    if (e.terminal && alive(e.terminal)) { e.terminal.show(); return; }
    const place = t('进程 ', 'process ') + e.proc.pid + (e.proc.tty ? t('，', ', ') + e.proc.tty : '');
    const session = e.session;
    if (!session) {
      void vscode.window.showInformationMessage(t('“' + e.label + '”正在其他窗口或应用里运行（' + place + '）。请到那里继续。',
        '"' + e.label + '" is running in another window or app (' + place + '). Continue it there.'));
      return;
    }
    const copy = t('复制恢复命令', 'Copy resume command'), here = t('在这里也打开', 'Open here too');
    const pick = await vscode.window.showInformationMessage(
      t('“' + e.label + '”正在其他窗口或应用里运行（' + place + '）。请到那里继续，或先在那边退出再恢复。',
        '"' + e.label + '" is running in another window or app (' + place + '). Continue it there, or exit it there before you resume it here.'), copy, here);
    if (pick === copy) { await vscode.commands.executeCommand(ns + 'copyResumeCommand', session); }
    if (pick === here) {
      const go = t('仍然打开', 'Open anyway');
      const sure = await vscode.window.showWarningMessage(t('这段对话还在另一处运行。', 'This conversation is still running somewhere else.'),
        { modal: true, detail: t('两处同时写同一份对话记录，内容可能互相打乱。建议先在那边退出。', 'Two copies writing to the same transcript can corrupt it. Exit the other one first.') }, go);
      if (sure === go) { deps.resume(session, e.proc.auto); schedule(1500, true); }
    }
  }

  async function focusSession(arg?: unknown): Promise<void> {
    const e = current(arg);
    if (!e) {
      void vscode.window.showInformationMessage(t('这段对话现在没有在运行。', 'This conversation is not running.'));
      void poll(true);
      return;
    }
    await focusEntry(e);
  }

  function focusNextWaiting(): void {
    const local = entries.filter(e => e.terminal && alive(e.terminal) && needsUser(e.state));
    if (local.length) {
      const at = local.findIndex(e => e.terminal === vscode.window.activeTerminal);
      const next = local[(at + 1) % local.length];
      next.terminal!.show();
      read(next);
      return;
    }
    if (entries.length) { void vscode.commands.executeCommand(viewId + '.focus'); }
    if (!entries.some(e => needsUser(e.state))) { vscode.window.setStatusBarMessage(t('现在没有等你处理的对话', 'Nothing needs you right now'), 3000); }
  }

  context.subscriptions.push(
    treeChanges, stateChanges, view, bar,
    { dispose: () => { disposed = true; clearTimeout(timer); clearTimeout(lookTimer); clearTimeout(summaryTimer); } },
    vscode.commands.registerCommand(ns + 'focusSession', focusSession),
    vscode.commands.registerCommand(ns + 'focusNextWaiting', focusNextWaiting),
    vscode.commands.registerCommand(ns + 'refreshActive', () => poll(true)),
    view.onDidChangeVisibility(e => { if (e.visible) { void poll(); } }),
    vscode.window.onDidChangeWindowState(s => {
      if (s.focused) { void poll(); }
      watchLook(true);
    }),
    // A CLI needs a moment to start before ps can list it.
    vscode.window.onDidOpenTerminal(() => schedule(1500, true)),
    vscode.window.onDidCloseTerminal(t => {
      // Drop the terminal at once. The next scan is 300 ms away, and nobody
      // may get a closed terminal from terminalFor in between.
      closed.add(t);
      for (const [pid, owner] of owners) { if (owner === t) { owners.delete(pid); } }
      if (!running) { render(); }
      schedule(300, true);
    }),
    vscode.window.onDidChangeActiveTerminal(() => {
      if (!running) { render(); }
      watchLook(true);
    })
  );
  if (vscode.window.onDidStartTerminalShellExecution && vscode.window.onDidEndTerminalShellExecution) {
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution(() => schedule(1500, true)),
      vscode.window.onDidEndTerminalShellExecution(() => schedule(500, true))
    );
  }
  void poll(true);

  return {
    terminalFor: id => {
      const terminal = byId.get(id)?.terminal;
      return terminal && alive(terminal) ? terminal : undefined;
    },
    stateOf: id => byId.get(id)?.state,
    onDidChange: stateChanges.event,
    unread: id => {
      const e = byId.get(id);
      return !!e && isUnread(e);
    },
    markRead: id => {
      const e = byId.get(id);
      if (e) { read(e); }
    },
    attention: () => entries.filter(e => needsUser(e.state)).map(e => {
      const pk = procKey(e.proc);
      return {
        sessionId: e.key, tool: e.tool, state: e.state,
        since: unreadAt.get(pk) ?? track.get(pk)?.at ?? e.since,
        unread: unreadAt.has(pk),
        here: !!e.terminal && alive(e.terminal)
      };
    }).sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || Number(b.unread) - Number(a.unread) || a.since - b.since)
  };
}
