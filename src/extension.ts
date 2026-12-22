import { activateLinks } from './linkView';
import { rememberNew, rememberSession, sessionBinding } from './terminalSession';
import { activateActive, ActiveApi } from './activeView';
import { activateSearch, groupByProject, projectLabel } from './search';
import { activateWorktrees } from './worktree';
import { activateUsage } from './usage';
import { activateDashboard, DashAction, DashData, DashSession } from './dashboard';
import { activateSendToChat } from './sendToChat';
import { RunState } from './status';
import { readChat } from './transcript';
import { mainWorktree, repoRoot, setUpWorktree, showSetupResult } from './worktree';
import { addTaskWorktree, planSlugs } from './orchestrate';
import { activateHooks } from './hooks';
import { activateStaff, StaffApi } from './staff';
import { activateCliUpdate } from './cliUpdate';
import { activateProjects, ProjectsApi } from './projects';
import { activateChatView } from './chatView';
import { activateMobile } from './mobile';
import { activateOrchestrate } from './orchestrate';
import { activateReview } from './review';
import { activateTasksView } from './tasksView';
import { cwdOf, isChat } from './terminalSession';
import { openOutside } from './externalOpen';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { activatePeerBridge } from './peerBridge';
import { t } from './i18n';

import {
  SessionInfo, SessionWorker, Tool, loadNames, saveNames, modelFromSettingsFile,
  latestModelsByFamily, listClaudeSessionFiles, lastModelInFile, parseModelId,
} from './sessionStore';

const HOME = os.homedir();
const ACTIVE_TOOL_KEY = 'claudeSessionManager.activeTool';
const BACKUP_INTERVAL_MS = 5 * 60 * 1000; // periodic re-backup every 5 minutes


const TOOL_CYCLE: Tool[] = ['claude', 'codex'];
const TOOL_LABEL: Record<Tool, string> = {
  claude: 'Claude',
  codex: 'Codex',
};

const TOOL_ITEM_ICON: Record<Tool, string> = {
  claude: 'comment',
  codex: 'symbol-method',
};

// ---- Binary detection (cross-platform) ----

const IS_WINDOWS = process.platform === 'win32';

function findBinary(tool: Tool): string {
  const config = vscode.workspace.getConfiguration('claudeSessionManager');
  const configKey = tool === 'claude' ? 'claudePath' : 'codexPath';
  const configured = config.get<string>(configKey);
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  // Use `where` on Windows, `which` on Unix. `where` may print multiple lines.
  try {
    const lookup = IS_WINDOWS ? `where ${tool}` : `which ${tool}`;
    const result = execSync(lookup, { encoding: 'utf-8', timeout: 3000 })
      .split(/\r?\n/)[0]
      .trim();
    if (result && fs.existsSync(result)) {
      return result;
    }
  } catch { /* not in PATH */ }

  // Fallback: platform-specific well-known install paths
  const commonPaths = IS_WINDOWS
    ? [
        path.join(process.env['APPDATA'] || '', 'npm', `${tool}.cmd`),
        path.join(process.env['LOCALAPPDATA'] || '', 'Programs', tool, `${tool}.exe`),
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', tool, `${tool}.exe`),
      ]
    : [
        `/opt/homebrew/bin/${tool}`,
        `/usr/local/bin/${tool}`,
        path.join(HOME, `.local/bin/${tool}`),
      ];
  for (const p of commonPaths) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }

  return tool;
}

// ---- Tree items ----

class SessionItem extends vscode.TreeItem {
  constructor(
    public readonly session: SessionInfo,
    collapsibleState: vscode.TreeItemCollapsibleState
  ) {
    const label = session.name || session.title.slice(0, 60);
    super(label, collapsibleState);

    const toolBadge = TOOL_LABEL[session.tool];
    this.tooltip = `${session.name ? '\u2b50 ' + session.name + '\n\n' : ''}${session.title}\n\nTool: ${toolBadge}\nID: ${session.sessionId}\nModified: ${new Date(session.mtime).toLocaleString()}`;
    const state = active?.stateOf(session.sessionId);
    const when = new Date(session.mtime).toLocaleDateString();
    this.description = state && state !== 'idle' ? `${STATE_TEXT[state]} · ${when}` : when;

    if (state && state !== 'idle') {
      this.iconPath = new vscode.ThemeIcon(STATE_ICON[state], new vscode.ThemeColor(STATE_COLOR[state]));
      this.contextValue = `${session.isNamed ? 'named' : 'unnamed'}-${session.tool}`;
    } else if (session.isNamed) {
      this.iconPath = new vscode.ThemeIcon('star-full', new vscode.ThemeColor('editorWarning.foreground'));
      this.contextValue = `named-${session.tool}`;
    } else {
      this.iconPath = new vscode.ThemeIcon(TOOL_ITEM_ICON[session.tool]);
      this.contextValue = `unnamed-${session.tool}`;
    }

    this.command = {
      command: 'claude-sessions.resumeSession',
      title: 'Resume Session',
      arguments: [{
        sessionId: session.sessionId,
        tool: session.tool,
        name: session.name,
        title: session.title,
        cwd: session.cwd,
      }],
    };
  }
}

const STATE_TEXT: Record<RunState, string> = { working: t('运行中', 'Working'), waiting: t('等你回复', 'Waiting for you'), blocked: t('等你授权', 'Needs approval'), idle: '' };
const STATE_ICON: Record<RunState, string> = { working: 'sync', waiting: 'bell-dot', blocked: 'warning', idle: 'circle-outline' };
const STATE_COLOR: Record<RunState, string> = {
  working: 'charts.blue', waiting: 'charts.yellow', blocked: 'charts.red', idle: 'descriptionForeground',
};

class GroupItem extends vscode.TreeItem {
  constructor(label: string, public readonly sessions: SessionInfo[], expanded: boolean) {
    super(label, expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    this.id = 'group:' + label;
    this.description = String(sessions.length);
    this.iconPath = new vscode.ThemeIcon('folder');
    this.contextValue = 'projectGroup';
  }
}
type Row = SessionItem | GroupItem;

// ---- Tree data provider ----

// A slow backup must not delay opening or interacting with the sidebar.
let indexer: SessionWorker;
let maintenance: SessionWorker;
let snapshot: { tool: Tool; rows: Promise<SessionInfo[]>; until: number } | undefined;
function sidebarRows(tool: Tool): Promise<SessionInfo[]> {
  if (snapshot?.tool === tool && snapshot.until > Date.now()) { return snapshot.rows; }
  const rows = indexer.run('getSessions', tool, { view: 'tree' });
  snapshot = { tool, rows, until: Infinity };
  void rows.then(() => {
    if (snapshot?.rows === rows) { snapshot.until = Date.now() + 1000; }
  }, () => {
    if (snapshot?.rows === rows) { snapshot = undefined; }
  });
  return rows;
}

function reportBackgroundError(error: unknown): void {
  console.warn('[Session Manager] Background operation failed', error);
}


class SessionsProvider implements vscode.TreeDataProvider<Row> {
  private _onDidChangeTreeData = new vscode.EventEmitter<Row | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly mode: 'named' | 'recent') {}

  refresh(): void { this._onDidChangeTreeData.fire(undefined); }

  getTreeItem(element: Row): vscode.TreeItem { return element; }

  async getChildren(parent?: Row): Promise<Row[]> {
    const leaf = (s: SessionInfo) => new SessionItem(s, vscode.TreeItemCollapsibleState.None);
    if (parent instanceof GroupItem) { return parent.sessions.map(leaf); }
    if (parent) { return []; }
    const rows = sidebarRows(activeTool);
    const all = await rows;
    if (snapshot?.rows !== rows) { return []; }
    const filtered = this.mode === 'named'
      ? all.filter(s => s.isNamed)
      : all.filter(s => !s.isNamed && !s.isTemplateOnly).slice(0, 30);
    if (this.mode === 'recent' && grouped) {
      return groupByProject(filtered).map((g, i) => new GroupItem(g.label, g.sessions, i < 3));
    }
    return filtered.map(leaf);
  }
}

// ---- Globals ----

let activeTool: Tool = 'claude';
let namedProvider: SessionsProvider;
let recentProvider: SessionsProvider;
let namedView: vscode.TreeView<Row>;
let recentView: vscode.TreeView<Row>;
let active: ActiveApi | undefined;
let grouped = true;
const GROUPED_KEY = 'claudeSessionManager.groupRecent';
let extContext: vscode.ExtensionContext;

const HIDDEN_KEY = 'claudeSessionManager.hidden';
const DASH_COMMANDS = new Set([
  'claude-sessions.dispatch', 'claude-sessions.githubTasks', 'claude-sessions.automations',
  'claude-sessions.mobile.start', 'claude-sessions.manageWorktrees', 'claude-sessions.newWorktreeSession',
]);
let dashboardChanged: (() => void) | undefined;
function refreshAll(): void {
  snapshot = undefined;
  dashboardChanged?.();
  namedProvider.refresh();
  recentProvider.refresh();
}

// State dots changed: redraw from the current snapshot without a rescan.
function redraw(): void {
  if (snapshot && snapshot.until !== Infinity) { snapshot.until = Date.now() + 1000; }
  namedProvider.refresh();
  recentProvider.refresh();
}

function updateViewTitles(): void {
  const label = TOOL_LABEL[activeTool];
  if (namedView) { namedView.title = t(`${label} · 收藏`, `${label} · Named`); }
  if (recentView) { recentView.title = t(`${label} · 最近`, `${label} · Recent`); }
}

async function setActiveTool(tool: Tool): Promise<void> {
  activeTool = tool;
  await extContext.globalState.update(ACTIVE_TOOL_KEY, tool);
  await vscode.commands.executeCommand('setContext', 'claudeSessionManager.activeTool', tool);
  updateViewTitles();
  refreshAll();
}

// ---- Commands ----

type SessionArg = { sessionId: string; tool: Tool; name?: string; title: string; cwd?: string };

// Normalize: inline buttons/menu pass the TreeItem; tree-item click passes the
// plain SessionArg we set in command.arguments. Both paths must resolve here.
function toSessionArg(arg: any): SessionArg | undefined {
  if (!arg) { return undefined; }
  if (typeof arg.sessionId === 'string') { return arg as SessionArg; }
  if (arg.session && typeof arg.session.sessionId === 'string') {
    return {
      sessionId: arg.session.sessionId,
      tool: arg.session.tool,
      name: arg.session.name,
      title: arg.session.title,
      cwd: arg.session.cwd,
    };
  }
  return undefined;
}

function shellQuote(s: string): string {
  if (IS_WINDOWS) {
    // Windows: wrap in double quotes and escape embedded ones
    return `"${s.replace(/"/g, '""')}"`;
  }
  // POSIX: single-quote, escape embedded single quotes
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function prefixCd(cwd: string | undefined, cmd: string): string {
  if (!cwd) { return cmd; }
  // Terminal is spawned with cwd already set, but the prefix is belt-and-
  // suspenders. On Windows use `;` (works in PowerShell 5.1+); on Unix `&&`.
  const sep = IS_WINDOWS ? ';' : '&&';
  return `cd ${shellQuote(cwd)} ${sep} ${cmd}`;
}

// Name the session you're actually working in, without going to the sidebar.
// The most recently touched session of the active tool is the one in front of
// you, so offer that first and fall back to the full picker.
async function currentSession(): Promise<SessionInfo | undefined> {
  const terminal = vscode.window.activeTerminal;
  const bound = terminal ? await sessionBinding(terminal) : undefined;
  if (!bound) { return undefined; }
  if (bound.key) {
    return (await indexer.run('getSessions', bound.key.tool, { view: 'one', id: bound.key.sessionId }))[0];
  }
  if (bound.started) {
    const found = await indexer.run('getSessions', bound.tool, { view: 'started', start: bound.started, cwd: bound.cwd });
    if (found.length === 1) { return found[0]; }
  }
  return undefined;
}

// Name the conversation running in the active terminal. Never guess: when the
// terminal cannot be matched to exactly one session, let the user pick.
async function cmdNameCurrentSession(): Promise<void> {
  const latest = await currentSession();
  if (!latest) { return cmdNameSession(); }
  const tool = latest.tool;
  const name = await vscode.window.showInputBox({
    prompt: t(`给当前这段对话起个名字，设为员工（${latest.title.slice(0, 40)}）`, `Name this conversation to make it an agent (${latest.title.slice(0, 40)})`),
    placeHolder: t('例如 支付接入、发版脚本', 'For example: Payments, Release script'),
    value: latest.name ?? '',
    validateInput: (v) => v.trim() ? undefined : t('名称不能为空', 'Enter a name'),
  });
  if (!name) { return; }
  const names = loadNames();
  names[latest.sessionId] = { name: name.trim(), title: latest.title, tool };
  saveNames(names);
  refreshAll();
  void maintenance.run('backupNamedSessions').catch(reportBackgroundError);
  vscode.window.showInformationMessage(t(`已设为员工「${name.trim()}」`, `"${name.trim()}" is now an agent`));
}

async function cmdNameSession(rawArg?: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  const tool: Tool = arg?.tool ?? activeTool;
  let targetId = arg?.sessionId;

  if (!targetId) {
    const unnamed = (await indexer.run('getSessions', tool, { view: 'picker' })).filter(s => !s.isNamed).slice(0, 20);
    if (unnamed.length === 0) {
      vscode.window.showInformationMessage(t('没有还没起名的对话。', 'No unnamed conversations.'));
      return;
    }
    const picks = unnamed.map(s => ({
      label: s.title.slice(0, 80),
      description: new Date(s.mtime).toLocaleString(),
      detail: s.sessionId.slice(0, 8) + '\u2026',
      sessionId: s.sessionId,
    }));
    const pick = await vscode.window.showQuickPick(picks, {
      placeHolder: t('选一段对话，给它起名，设为员工', 'Choose a conversation to name and make an agent'),
      matchOnDescription: true,
    });
    if (!pick) { return; }
    targetId = pick.sessionId;
  }

  const name = await vscode.window.showInputBox({
    prompt: t('给这个员工起个名字（它负责什么，就叫什么）', 'Name this agent after what it is responsible for'),
    placeHolder: t('例如 支付接入、发版脚本、邮件助手', 'For example: Payments, Release script, Email helper'),
    validateInput: (v) => v.trim() ? undefined : t('名字不能为空', 'Enter a name'),
  });
  if (!name) { return; }

  const [target] = await indexer.run('getSessions', tool, { view: 'one', id: targetId });
  const title = target?.title ?? '';
  const names = loadNames();
  names[targetId] = { name: name.trim(), title, tool };
  saveNames(names);

  refreshAll();
  // New favorite — back it up right now so a future archive can't lose it
  void maintenance.run('backupNamedSessions').catch(reportBackgroundError);
  vscode.window.showInformationMessage(t(`已设为员工「${name.trim()}」`, `"${name.trim()}" is now an agent`));
}

async function cmdRenameSession(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  const name = await vscode.window.showInputBox({
    prompt: t('改名', 'Rename'),
    value: arg.name,
    validateInput: (v) => v.trim() ? undefined : t('名字不能为空', 'Enter a name'),
  });
  if (!name) { return; }

  const names = loadNames();
  if (names[arg.sessionId]) {
    names[arg.sessionId].name = name.trim();
    names[arg.sessionId].tool = arg.tool;
    saveNames(names);
    refreshAll();
    vscode.window.showInformationMessage(t(`已改名为「${name.trim()}」`, `Renamed to "${name.trim()}"`));
  }
}

// Resolve which Claude model to pass on --model.
// Priority: 1) extension's explicit forceModel override
//           2) ~/.claude/settings.local.json  (Claude Code pins the active
//              model here — this is what /model writes and what old sessions
//              otherwise fail to pick up on resume)
//           3) ~/.claude/settings.json
function readClaudeDefaultModel(): string | undefined {
  const cfg = vscode.workspace.getConfiguration('claudeSessionManager');
  const configured = cfg.get<string>('forceModel');
  if (configured && configured.trim() && configured !== 'session-default') {
    return configured.trim();
  }
  return modelFromSettingsFile('settings.local.json')
    ?? modelFromSettingsFile('settings.json');
}

// Model to resume a session on: its own family at the newest version. If the
// user's pin is the same family, use the pin so its context-size suffix
// (e.g. `[1m]`) carries over to large sessions.
function resumeModelFor(sessionId: string, latest = latestModelsByFamily()): string | undefined {
  const cfg = vscode.workspace.getConfiguration('claudeSessionManager');
  const forced = cfg.get<string>('forceModel');
  if (forced && forced.trim() && forced !== 'session-default') { return forced.trim(); }
  const file = listClaudeSessionFiles().find(f => path.basename(f, '.jsonl') === sessionId);
  const own = file ? lastModelInFile(file) : undefined;
  const pin = readClaudeDefaultModel();
  const ownFamily = own ? parseModelId(own)?.family : undefined;
  if (!ownFamily) { return pin; }
  const pinFamily = pin ? parseModelId(pin)?.family : undefined;
  if (pin && pinFamily === ownFamily) { return pin; }
  return latest.get(ownFamily) ?? own;
}

function buildResumeCommand(tool: Tool, bin: string, sessionId: string, auto = false): string {
  if (tool === 'codex') {
    return auto
      ? `${bin} resume ${sessionId} --dangerously-bypass-approvals-and-sandbox`
      : `${bin} resume ${sessionId}`;
  }
  // Quote the model: ids like `claude-opus-5-5[1m]` contain `[1m]`, which zsh
  // treats as a glob and aborts with "no matches found".
  const model = resumeModelFor(sessionId);
  const modelFlag = model ? ` --model ${shellQuote(model)}` : '';
  if (auto) { return `${bin} --dangerously-skip-permissions${modelFlag} --resume ${sessionId}`; }
  return `${bin}${modelFlag} --resume ${sessionId}`;
}

function openResumeTerminal(arg: SessionArg, auto: boolean, firstMessage?: string): void {
  const running = active?.terminalFor(arg.sessionId);
  if (running) { running.show(); return; }
  const tool: Tool = arg.tool ?? 'claude';
  const bin = findBinary(tool);
  const cmd = prefixCd(arg.cwd, buildResumeCommand(tool, bin, arg.sessionId, auto)
    + (firstMessage ? ' ' + shellQuote(firstMessage) : ''));
  const labelText = arg.name || arg.title.slice(0, 40);
  const prefix = auto ? 'Auto' : TOOL_LABEL[tool];
  const terminal = vscode.window.createTerminal({
    name: `${prefix}: ${labelText}`,
    cwd: arg.cwd,
  });
  rememberSession(terminal, arg);
  terminal.show();
  terminal.sendText(cmd);
}

// Conversations that continued each other across tools or branches. When one
// is opened again, it is told what the others did since it last looked.
interface HandoffLink { a: string; aTool: Tool; b: string; bTool: Tool; folder?: string; told: Record<string, number> }
const LINKS_KEY = 'claudeSessionManager.handoffLinks';

async function catchUpMessage(s: SessionInfo): Promise<string | undefined> {
  const links = extContext.globalState.get<HandoffLink[]>(LINKS_KEY, []);
  const lines: string[] = [];
  let changed = false;
  for (const link of links) {
    const mine = link.a === s.sessionId ? 'a' : link.b === s.sessionId ? 'b' : undefined;
    if (!mine) { continue; }
    const otherId = mine === 'a' ? link.b : link.a;
    const otherTool = mine === 'a' ? link.bTool : link.aTool;
    const [other] = await indexer.run('getSessions', otherTool, { view: 'one', id: otherId }).catch(() => []);
    if (!other || other.mtime <= (link.told[s.sessionId] ?? 0)) { continue; }
    const note = writeHandoffNote(other, other.name || other.title.slice(0, 40));
    lines.push(t(`- ${TOOL_LABEL[otherTool]} 接着做过这件事`
      + (link.folder ? `，它在另一个分支的文件夹里改：${link.folder}` : '，它改的是同一个文件夹')
      + `。它的对话整理在：${note}`,
      `- ${TOOL_LABEL[otherTool]} continued this work`
      + (link.folder ? ` in a separate folder on another branch: ${link.folder}` : ' in the same folder')
      + `. Notes from its conversation: ${note}`));
    link.told[s.sessionId] = Date.now();
    changed = true;
  }
  if (!lines.length) { return undefined; }
  if (changed) { await extContext.globalState.update(LINKS_KEY, links); }
  return t('在你停下之后，别的对话接着做了这件事：\n' + lines.join('\n')
    + '\n先读上面的文件，再用 git 看一下代码现在的状态（git status、git log、git diff）。弄清楚它改了什么之后，等我说下一步。',
    'After you stopped, another conversation continued this work:\n' + lines.join('\n')
    + '\nRead the files above first, then check the current state of the code with git (git status, git log, git diff). Once you understand what changed, wait for my next instruction.');
}

// The recent part of a conversation as plain Markdown: what was said, plus one
// line per tool call. Written to the extension's own folder; returns its path.
function writeHandoffNote(s: SessionInfo, label: string): string {
  const dir = path.join(HOME, '.claude', 'session-manager', 'handoff');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${s.sessionId}.md`);
  const parts: string[] = [];
  let size = 0;
  let before: number | undefined;
  // Walk backwards page by page until there is enough text.
  for (let page = 0; page < 12 && size < 60_000; page++) {
    const chunk = readChat(s.tool, s.filePath, before === undefined ? {} : { before });
    const lines = chunk.messages.map(m => m.role === 'tool'
      ? t('- 工具：', '- Tool: ') + (m.tool?.summary ?? m.tool?.name ?? '') + (m.tool?.ok === false ? t('（失败）', ' (failed)') : '')
      : `\n### ${m.role === 'user' ? t('我', 'Me') : TOOL_LABEL[s.tool]}\n\n${m.text.slice(0, 6000)}`);
    const text = lines.join('\n');
    parts.unshift(text);
    size += text.length;
    if (!chunk.before || chunk.before === before) { break; }
    before = chunk.before;
  }
  const head = t(`# ${label}\n\n工具：${TOOL_LABEL[s.tool]}　文件夹：${s.cwd ?? '未知'}\n完整记录：${s.filePath}\n\n下面是最近的对话，按时间从早到晚。\n`,
    `# ${label}\n\nTool: ${TOOL_LABEL[s.tool]}  Folder: ${s.cwd ?? 'unknown'}\nFull transcript: ${s.filePath}\n\nThe recent conversation follows, oldest first.\n`);
  fs.writeFileSync(file, head + parts.join('\n'), { mode: 0o600 });
  return file;
}

// A copy of the conversation that continues separately; the original stays as it is.
function openForkTerminal(arg: SessionArg): void {
  const tool: Tool = arg.tool ?? 'claude';
  const bin = findBinary(tool);
  let cmd: string;
  if (tool === 'codex') {
    cmd = `${bin} fork ${arg.sessionId}`;
  } else {
    const model = resumeModelFor(arg.sessionId);
    cmd = `${bin}${model ? ` --model ${shellQuote(model)}` : ''} --resume ${arg.sessionId} --fork-session`;
  }
  const terminal = vscode.window.createTerminal({ name: `${TOOL_LABEL[tool]}: ${(arg.name || arg.title).slice(0, 34)}${t('（副本）', ' (fork)')}`, cwd: arg.cwd });
  rememberNew(terminal, tool, arg.cwd);
  terminal.show();
  terminal.sendText(prefixCd(arg.cwd, cmd));
}

// A separate folder with its own branch for one job. Resolves to the new path.
async function makeWorkFolder(arg?: { cwd?: string; hint?: string }): Promise<string> {
  const cwd = String(arg?.cwd ?? '');
  const repo = (await mainWorktree(cwd)) ?? (await repoRoot(cwd));
  if (!repo || path.resolve(repo) === path.resolve(HOME)) {
    throw new Error(t('这个文件夹不在 git 仓库里，不能建独立工作目录。', 'This folder is not in a git repository, so a separate worktree cannot be created.'));
  }
  const [slug] = await planSlugs(repo, [String(arg?.hint ?? '')]);
  const dir = await addTaskWorktree(repo, slug);
  // Bring over local config files and run the setup command; never blocks the start.
  try { showSetupResult([await setUpWorktree(repo, dir)]); } catch (error) { console.warn('[Session Manager] setup failed', error); }
  return dir;
}

// One-step "hand out work": used by the 派活 page. Rejects with a plain message.
async function cmdAssign(arg?: { tool?: string; cwd?: string; prompt?: string; auto?: boolean; worktree?: boolean }): Promise<void> {
  const tool: Tool = arg?.tool === 'codex' ? 'codex' : 'claude';
  const prompt = String(arg?.prompt ?? '').trim();
  let cwd = String(arg?.cwd ?? '');
  if (!prompt) { throw new Error(t('没有写要做什么。', 'Describe what to do.')); }
  let isDir = false;
  try { isDir = fs.statSync(cwd).isDirectory(); } catch { /* handled below */ }
  if (!cwd || !isDir) { throw new Error(t('文件夹不存在：', 'Folder not found: ') + cwd); }
  let title: string | undefined;
  if (arg?.worktree) {
    cwd = await makeWorkFolder({ cwd, hint: prompt });
    title = path.basename(cwd);
  }
  startSession({ tool, cwd, auto: !!arg?.auto, prompt, title });
}

async function cmdResumeSession(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  openResumeTerminal(arg, false);
}

async function cmdResumeSessionAuto(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  openResumeTerminal(arg, true);
}

function startSession(opts: { tool: Tool; cwd?: string; auto: boolean; prompt?: string; title?: string }): void {
  const { tool, auto } = opts;
  const bin = findBinary(tool);
  let cmd: string;
  if (tool === 'codex') {
    cmd = auto ? `${bin} --dangerously-bypass-approvals-and-sandbox` : bin;
  } else {
    const model = readClaudeDefaultModel();
    const modelFlag = model ? ` --model ${shellQuote(model)}` : '';
    cmd = `${bin}${auto ? ' --dangerously-skip-permissions' : ''}${modelFlag}`;
  }
  if (opts.prompt?.trim()) { cmd += ' ' + shellQuote(opts.prompt.trim()); }
  const cwd = opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const label = opts.title || (cwd ? projectLabel(cwd) : t('新对话', 'New conversation'));
  const terminal = vscode.window.createTerminal({
    name: `${auto ? 'Auto' : TOOL_LABEL[tool]}: ${label}`,
    cwd,
  });
  rememberNew(terminal, tool, cwd);
  terminal.show();
  terminal.sendText(prefixCd(cwd, cmd));
}

// New auto session follows the view's active tool (Claude ↔ Codex).
async function cmdNewAutoSession(): Promise<void> {
  startSession({ tool: activeTool, auto: true, title: t(`${TOOL_LABEL[activeTool]} 新对话`, `New ${TOOL_LABEL[activeTool]} conversation`) });
}

// Rewrite the persisted model in all Claude session JSONLs to the current
// default. Claude resumes a session on whatever model is stored in its file,
// so after a model upgrade every old conversation silently stays on the old
// model. This migrates them all at once: backup first, skip live sessions.
async function cmdUpdateAllModels(): Promise<void> {
  const latest = await indexer.run('latestModelsByFamily');
  if (latest.size === 0) {
    vscode.window.showErrorMessage(t('没有找到 Claude 的模型名。', 'No Claude model ids found in settings or recent sessions.'));
    return;
  }
  const summary = [...latest.values()].join(', ');
  const upgradeAll = t('全部升级', 'Upgrade all');
  const choice = await vscode.window.showWarningMessage(
    t(`把所有 Claude 对话升级到同系列的最新模型（${summary}）？会先备份文件，正在运行的对话跳过。`,
      `Upgrade every Claude conversation to the newest model of its own family (${summary})? Files are backed up first; running conversations are skipped.`),
    { modal: true }, upgradeAll
  );
  if (choice !== upgradeAll) { return; }
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('正在升级对话的模型', 'Upgrading conversation models'), cancellable: false },
    () => maintenance.run('upgradeSessionModels')
  );
  const skipNote = r.skippedLive ? t(`，跳过 ${r.skippedLive} 段正在运行的`, `, ${r.skippedLive} running skipped`) : '';
  vscode.window.showInformationMessage(
    r.patched
      ? t(`已升级 ${r.patched} 段对话${skipNote}。备份在 ${r.backupDir}`, `Conversations upgraded: ${r.patched}${skipNote}. Backup: ${r.backupDir}`)
      : t(`所有对话都已经是最新模型${skipNote}。`, `All conversations are already on the newest models${skipNote}.`)
  );
}

async function cmdResumeSessionHappy(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  const tool: Tool = arg.tool ?? 'claude';

  // For named sessions, pass an initial prompt that asks the agent to set the
  // Happy chat title via the mcp__happy__change_title tool. Costs one short
  // turn, but our name shows up in the mobile client.
  let titlePrompt = '';
  if (arg.name) {
    // Escape double quotes and backslashes for safe embedding in the shell arg
    const safeName = arg.name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    titlePrompt = ` "Set this chat title to \\"${safeName}\\" by calling mcp__happy__change_title with title=\\"${safeName}\\". Reply with one line confirming the title was set."`;
  }

  const baseCmd = tool === 'claude'
    ? `happy claude --resume ${arg.sessionId}${titlePrompt}`
    : `happy codex resume ${arg.sessionId}${titlePrompt}`;
  const cmd = prefixCd(arg.cwd, baseCmd);
  const labelText = arg.name || arg.title.slice(0, 40);
  const terminal = vscode.window.createTerminal({
    name: `Happy ${TOOL_LABEL[tool]}: ${labelText}`,
    cwd: arg.cwd,
  });
  rememberSession(terminal, arg);
  terminal.show();
  terminal.sendText(cmd);
}

async function cmdCopyResumeCommand(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  const tool: Tool = arg.tool ?? 'claude';
  const binName = tool === 'codex' ? 'codex' : 'claude';
  const cmd = buildResumeCommand(tool, binName, arg.sessionId, false);
  await vscode.env.clipboard.writeText(cmd);
  vscode.window.showInformationMessage(t(`已复制：${cmd.slice(0, 80)}`, `Copied: ${cmd.slice(0, 80)}`));
}

async function cmdDeleteName(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) {
    vscode.window.showErrorMessage(t('找不到要移出的对话。', 'The conversation to remove was not found.'));
    return;
  }
  const name = arg.name || arg.sessionId;
  const go = t('移出', 'Remove');
  const confirm = await vscode.window.showWarningMessage(
    t(`把「${name}」移出员工？对话记录会保留，它会回到临时对话里。`, `Remove "${name}" from agents? Its transcript is kept and it moves back to Unassigned.`),
    { modal: true },
    go,
  );
  if (confirm !== go) { return; }

  const names = loadNames();
  delete names[arg.sessionId];
  saveNames(names);
  refreshAll();
  vscode.window.showInformationMessage(t(`已把「${name}」移出员工`, `"${name}" is no longer an agent`));
}

async function cmdOpenSession(rawArg: any): Promise<void> {
  const arg = toSessionArg(rawArg);
  if (!arg) { return; }
  const tool: Tool = arg.tool ?? 'claude';
  const [target] = await indexer.run('getSessions', tool, { view: 'one', id: arg.sessionId });
  if (target && fs.existsSync(target.filePath)) {
    await openOutside({ kind: 'local', target: target.filePath, label: target.title }, true);
  } else {
    vscode.window.showErrorMessage(t('找不到这段对话的记录文件。', 'The transcript for this conversation was not found.'));
  }
}

async function cmdBackupNamedSessions(): Promise<void> {
  const r = await maintenance.run('backupNamedSessions');
  vscode.window.showInformationMessage(
    t(`备份完成：${r.copied} 个有变化，${r.skipped} 个没变${r.errors ? `，${r.errors} 个出错` : ''}。`,
      `Backup done: ${r.copied} new or changed, ${r.skipped} unchanged${r.errors ? `, ${r.errors} failed` : ''}.`),
  );
}

async function cmdRestoreMissingNamed(): Promise<void> {
  const r = await maintenance.run('restoreMissingNamedSessions');
  const parts: string[] = [];
  if (r.restored.length) { parts.push(t(`恢复了 ${r.restored.length} 段`, `${r.restored.length} restored`)); }
  if (r.alreadyLive) { parts.push(t(`${r.alreadyLive} 段本来就在`, `${r.alreadyLive} already present`)); }
  if (r.backupMissing.length) { parts.push(t(`${r.backupMissing.length} 段没有备份`, `${r.backupMissing.length} not in backup`)); }
  vscode.window.showInformationMessage(t(`恢复完成：${parts.join('，') || '没有要恢复的'}。`, `Restore done: ${parts.join(', ') || 'nothing to do'}.`));
  refreshAll();
}

async function cmdSwitchTool(): Promise<void> {
  const idx = TOOL_CYCLE.indexOf(activeTool);
  const next = TOOL_CYCLE[(idx + 1) % TOOL_CYCLE.length];
  await setActiveTool(next);
  vscode.window.setStatusBarMessage(t(`已切到 ${TOOL_LABEL[next]}`, `Switched to ${TOOL_LABEL[next]}`), 2000);
}

// ---- Activation ----

export function activate(context: vscode.ExtensionContext): void {
  extContext = context;
  indexer = new SessionWorker();
  maintenance = new SessionWorker();
  snapshot = undefined;
  context.subscriptions.push(indexer, maintenance);
  activatePeerBridge(context);
  const stored = context.globalState.get<Tool>(ACTIVE_TOOL_KEY);
  activeTool = TOOL_CYCLE.includes(stored as Tool) ? (stored as Tool) : 'claude';

  activateLinks(context, () => activeTool);
  namedProvider = new SessionsProvider('named');
  recentProvider = new SessionsProvider('recent');

  namedView = vscode.window.createTreeView('claudeSessionsNamed', { treeDataProvider: namedProvider });
  recentView = vscode.window.createTreeView('claudeSessionsRecent', { treeDataProvider: recentProvider });
  grouped = context.globalState.get<boolean>(GROUPED_KEY, true);

  const resume = (session: SessionInfo, auto: boolean) => openResumeTerminal(session, auto);
  const part = <T>(name: string, start: () => T): T | undefined => {
    try { return start(); }
    catch (error) { console.error('[Session Manager] ' + name + ' failed to start', error); return undefined; }
  };
  active = part('active', () => activateActive(context, { worker: indexer, resume }));
  if (active) { context.subscriptions.push(active.onDidChange(redraw)); }
  part('search', () => activateSearch(context, { worker: indexer, resume, stateOf: id => active?.stateOf(id) }));
  part('worktrees', () => activateWorktrees(context, { activeTool: () => activeTool, startSession }));
  const usage = part('usage', () => activateUsage(context, { activeTool: () => activeTool, onDidChange: () => dashboardChanged?.() }));
  part('sendToChat', () => activateSendToChat(context));
  part('hooks', () => activateHooks(context));
  part('cliUpdate', () => activateCliUpdate(context, {
    findBinary,
    running: async () => {
      const out: { id: string; tool: Tool; label: string; version?: string; busy: boolean; focused?: boolean; restart(): void }[] = [];
      // A conversation can look idle while a command it started is still running,
      // or while its helpers are working. Restarting it then kills that work.
      let table: { pid: string; ppid: string; cmd: string }[] = [];
      try {
        const ps = execSync('/bin/ps -axo pid=,ppid=,command=', { encoding: 'utf-8', timeout: 4000, maxBuffer: 8 << 20 });
        table = ps.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(m => !!m).map(m => ({ pid: m![1], ppid: m![2], cmd: m![3] }));
      } catch { /* without the process table nothing is restarted automatically */ }
      const hasRunningCommand = async (terminal: vscode.Terminal): Promise<boolean> => {
        const root = await terminal.processId;
        if (!root || !table.length) { return true; }
        let level = new Set([String(root)]);
        for (let depth = 0; depth < 8 && level.size; depth++) {
          const kids = table.filter(p => level.has(p.ppid));
          // depth 0 is the CLI itself; deeper shells are commands it started.
          if (depth > 0 && kids.some(p => /^(?:\S*\/)?(?:zsh|bash|sh|fish)\s+-\w*c\b/.test(p.cmd))) { return true; }
          level = new Set(kids.map(p => p.pid));
        }
        return false;
      };
      const helpersActive = (filePath: string): boolean => {
        try {
          const dir = path.join(filePath.replace(/\.jsonl$/, ''), 'subagents');
          return fs.readdirSync(dir).some(f => Date.now() - fs.statSync(path.join(dir, f)).mtimeMs < 3 * 60 * 1000);
        } catch { return false; }
      };
      for (const tool of TOOL_CYCLE) {
        for (const s of await indexer.run('getSessions', tool, { view: 'tree' })) {
          const terminal = active?.terminalFor(s.sessionId);
          const state = active?.stateOf(s.sessionId);
          if (!terminal || !state || state === 'idle') { continue; }
          // Each record carries the version of the process that wrote it.
          let version: string | undefined;
          try {
            const fd = fs.openSync(s.filePath, 'r');
            const size = fs.fstatSync(fd).size, len = Math.min(size, 200 * 1024), buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
            const all = [...buf.toString('utf-8').matchAll(/"(?:version|cli_version)":"(\d+\.\d+\.\d+)"/g)];
            version = all.length ? all[all.length - 1][1] : undefined;
          } catch { /* unreadable: leave it out */ }
          const arg: SessionArg = { sessionId: s.sessionId, tool, name: s.name, title: s.title, cwd: s.cwd };
          out.push({
            id: s.sessionId, tool, label: s.name || s.title.slice(0, 24), version,
            busy: state !== 'waiting' || Date.now() - s.mtime < 60 * 1000 || helpersActive(s.filePath) || await hasRunningCommand(terminal),
            focused: terminal === vscode.window.activeTerminal,
            restart: () => {
              // Leave the running tool, then start it again on the same conversation in the same terminal.
              const auto = /^Auto:/.test(terminal.name);
              terminal.sendText(tool === 'codex' ? '/quit' : '/exit', true);
              setTimeout(() => terminal.sendText(prefixCd(arg.cwd, buildResumeCommand(tool, findBinary(tool), arg.sessionId, auto))), 3500);
            },
          });
        }
      }
      return out;
    },
  }));
  const staff: StaffApi | undefined = part('staff', () => activateStaff(context, {
    startSession: o => startSession(o),
    findStarted: async (tool, start, cwd) =>
      (await indexer.run('getSessions', tool, { view: 'started', start, cwd })).map(s => ({ sessionId: s.sessionId })),
  }));
  if (staff) { context.subscriptions.push(staff.onDidChange(() => refreshAll())); }
  const projects: ProjectsApi | undefined = part('projects', () => activateProjects(context));
  if (projects) { context.subscriptions.push(projects.onDidChange(() => refreshAll())); }

  // Type into a running chat. Multi-line text goes in as one bracketed paste,
  // so embedded newlines cannot submit early; Enter is sent separately.
  const typeInto = (terminal: vscode.Terminal, text: string, submit: boolean) => {
    const clean = text.replace(/\x1b\[20[01]~/g, '');
    terminal.sendText(/\n/.test(clean) ? '\x1b[200~' + clean + '\x1b[201~' : clean, false);
    if (submit) { setTimeout(() => terminal.sendText('\r', false), 180); }
  };
  const find = async (id: string, tool: Tool) => (await indexer.run('getSessions', tool, { view: 'one', id }))[0];
  const send = async (session: SessionInfo, text: string, submit: boolean) => {
    const terminal = active?.terminalFor(session.sessionId);
    if (!terminal || !text.trim()) { return false; }
    typeInto(terminal, text, submit);
    return true;
  };
  const sendToChatIn = async (cwd: string, text: string) => {
    const inside = (dir?: string) => !!dir && (dir === cwd || dir.startsWith(cwd + path.sep) || cwd.startsWith(dir + path.sep));
    const chats = vscode.window.terminals.filter(t => isChat(t) && inside(cwdOf(t)));
    const terminal = chats.includes(vscode.window.activeTerminal as vscode.Terminal) ? vscode.window.activeTerminal : chats[0];
    if (!terminal) { return false; }
    typeInto(terminal, text, false);
    terminal.show();
    return true;
  };

  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(changed);
  if (active) { context.subscriptions.push(active.onDidChange(() => changed.fire())); }
  context.subscriptions.push(vscode.window.onDidChangeActiveTerminal(() => changed.fire()));
  dashboardChanged = () => changed.fire();
  async function loadDashboard(): Promise<DashData> {
    const both = await Promise.all(TOOL_CYCLE.map(t => indexer.run('getSessions', t, { view: 'all', limit: 400 })));
    const hidden = new Set(context.globalState.get<string[]>(HIDDEN_KEY, []));
    const rows = both.flat().filter(s => !s.isTemplateOnly)
      .map(s => ({ s, state: active?.stateOf(s.sessionId) ?? 'idle' as RunState }));
    // Only named and running rows show a second line: read just those tails.
    const wanted = rows.filter(r => r.state !== 'idle' || r.s.isNamed);
    const details = await indexer.run('rowDetails',
      wanted.map(r => ({ tool: r.s.tool, filePath: r.s.filePath, live: r.state !== 'idle' }))).catch(() => []);
    const detailOf = new Map(wanted.map((r, i) => [r.s.sessionId, details[i]]));
    const sessions: DashSession[] = rows.map(({ s, state }) => {
      const tail = detailOf.get(s.sessionId);
      return {
        id: s.sessionId, tool: s.tool, name: s.name, title: s.title,
        project: projects?.ofSession(s.sessionId)?.name ?? projectLabel(s.cwd), projectId: projects?.ofSession(s.sessionId)?.id, cwd: s.cwd,
        mtime: s.mtime, named: s.isNamed, state, preview: tail?.said, said: tail?.said, doing: tail?.doing,
        pendingTool: tail?.pendingTool,
        here: !!active?.terminalFor(s.sessionId),
        focused: !!vscode.window.activeTerminal && active?.terminalFor(s.sessionId) === vscode.window.activeTerminal,
        unread: !!active?.unread(s.sessionId),
        staffId: staff?.ofSession(s.sessionId)?.id,
      };
    });
    const usageRows = TOOL_CYCLE.map(t => usage?.latest(t)).filter(u => !!u)
      .map(u => ({ tool: u!.tool, windows: u!.windows, error: u!.error }));
    // A hidden conversation comes back by itself when it is running or gets a name.
    const shown = sessions.filter(s => !hidden.has(s.id) || s.named || s.state !== 'idle');
    const team = staff?.list().map(m => ({
      id: m.id, name: m.name, tool: m.tool, cwd: m.cwd, project: projectLabel(m.cwd),
      sessionIds: m.sessions.map(x => x.id).filter(id => shown.some(s => s.id === id))
        .sort((a, b) => (shown.find(s => s.id === b)?.mtime ?? 0) - (shown.find(s => s.id === a)?.mtime ?? 0)),
    }));
    const byProject = new Map<string, string[]>();
    for (const s of shown) { if (s.projectId) { byProject.set(s.projectId, [...(byProject.get(s.projectId) ?? []), s.id]); } }
    const latest = (ids: string[]) => Math.max(0, ...ids.map(id => shown.find(s => s.id === id)?.mtime ?? 0));
    const projectRows = projects?.list().map(p => ({ id: p.id, name: p.name, sessionIds: byProject.get(p.id) ?? [] }))
      .filter(p => p.sessionIds.length).sort((a, b) => latest(b.sessionIds) - latest(a.sessionIds));
    return { sessions: shown, staff: team, projects: projectRows, usage: usageRows, activeTool };
  }
  async function actDashboard(a: DashAction): Promise<void> {
    const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(command, ...args);
    if (a.type === 'new') {
      await run(a.auto ? 'claude-sessions.newAutoSession' : a.worktree ? 'claude-sessions.newWorktreeSession' : 'claude-sessions.newSession');
      return;
    }
    if (a.type === 'search') { await run('claude-sessions.search'); return; }
    if (a.type === 'usage') { await run('claude-sessions.showUsage'); return; }
    if (a.type === 'run') { if (DASH_COMMANDS.has(a.command)) { await run(a.command); } return; }
    if (a.type === 'refresh') { refreshAll(); return; }
    if (a.type === 'staffNew') { await run('claude-sessions.staff.new'); return; }
    if (a.type === 'projectNew') { await run('claude-sessions.project.new'); return; }
    if (a.type === 'projectRename') { await run('claude-sessions.project.rename', { projectId: a.projectId }); return; }
    if (a.type === 'projectMove') { await run('claude-sessions.project.move', { sessionId: a.id, tool: a.tool }); return; }
    if (a.type === 'staffAssign') { await staff?.assign(a.staffId, a.text); return; }
    if (a.type === 'staffRun') {
      const command = ({ role: 'editRole', memory: 'editMemory', settings: 'settings', rename: 'rename', remove: 'remove', assign: 'assign' } as Record<string, string>)[a.command];
      if (command) { await run('claude-sessions.staff.' + command, { staffId: a.staffId }); }
      return;
    }
    if (a.type === 'attach' || a.type === 'detach') {
      await run('claude-sessions.staff.' + a.type, { sessionId: a.id, tool: a.tool });
      return;
    }
    const tool = a.tool as Tool;
    const [s] = await indexer.run('getSessions', tool, { view: 'one', id: a.id });
    if (!s) { void vscode.window.showWarningMessage(t('找不到这段对话的记录文件。', 'The transcript for this conversation was not found.')); return; }
    const arg: SessionArg = { sessionId: s.sessionId, tool, name: s.name, title: s.title, cwd: s.cwd };
    if (a.type === 'open') {
      // Running in another window or app: ask before opening a second copy.
      const state = active?.stateOf(s.sessionId);
      if (state && state !== 'idle' && !active?.terminalFor(s.sessionId)) {
        await run('claude-sessions.focusSession', { sessionId: s.sessionId });
      } else { openResumeTerminal(arg, !!a.auto, active?.terminalFor(s.sessionId) ? undefined : await catchUpMessage(s)); }
    }
    else if (a.type === 'name') { await run(s.isNamed ? 'claude-sessions.renameSession' : 'claude-sessions.nameSession', arg); }
    else if (a.type === 'unname') { await run('claude-sessions.deleteName', arg); }
    else if (a.type === 'reveal') { await run('claude-sessions.openSessionFolder', arg); }
    else if (a.type === 'hide') {
      const list = context.globalState.get<string[]>(HIDDEN_KEY, []);
      if (!list.includes(s.sessionId)) { await context.globalState.update(HIDDEN_KEY, [...list, s.sessionId].slice(-2000)); }
    }
    else if (a.type === 'chat') { await run('claude-sessions.openChat', { sessionId: s.sessionId, tool }); }
    else if (a.type === 'reply') {
      if (await send(s, a.text, true)) { active?.markRead(s.sessionId); }
      else { void vscode.window.showWarningMessage(t('这段对话没有在这个窗口里运行。先点开它，再回复。', 'This conversation is not running in this window. Open it first, then reply.')); }
    }
    else if (a.type === 'fork') { openForkTerminal(arg); }
    else if (a.type === 'handoff' || a.type === 'handoffBranch') {
      // The other tool cannot open this transcript as its own conversation, so it
      // starts fresh, reads the end of the record, and carries on in the same folder.
      const other: Tool = tool === 'codex' ? 'claude' : 'codex';
      const label = s.name || s.title.slice(0, 40);
      // Hand over a clean copy of the recent conversation, not the raw record:
      // the raw file can be gigabytes and is mostly tool output.
      const note = writeHandoffNote(s, label);
      const prompt = t(`接着做「${label}」这件事。之前是 ${TOOL_LABEL[tool]} 在做。\n`
        + `最近的对话我已经整理好，先读这个文件：\n${note}\n`
        + `需要更早的内容时，完整记录在：${s.filePath}（很大，按需搜索，不要整个读）。\n`
        + '读完直接接着做，不用先向我汇报，也不用等我确认。',
        `Continue the work on "${label}". ${TOOL_LABEL[tool]} was working on it before.\n`
        + `I have saved the recent conversation. Read this file first:\n${note}\n`
        + `If you need earlier content, the full transcript is at: ${s.filePath} (it is large: search it as needed, do not read all of it).\n`
        + 'After reading, carry on with the work directly. Do not report to me first or wait for my confirmation.');
      let cwd = s.cwd ?? HOME;
      let extra = '';
      if (a.type === 'handoffBranch') {
        // A copy of the code on a new branch in its own folder; the original folder is not touched.
        let from = cwd;
        let made: string | undefined;
        try { made = await makeWorkFolder({ cwd: from, hint: label }); }
        catch {
          const picked = await vscode.window.showOpenDialog({
            canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
            title: t('这段对话的文件夹不是代码仓库。选这个项目的代码文件夹', 'The folder of this conversation is not a git repository. Choose the code folder of this project'), openLabel: t('用这个文件夹', 'Use this folder'),
          });
          if (!picked?.length) { return; }
          from = picked[0].fsPath;
          made = await makeWorkFolder({ cwd: from, hint: label });
        }
        extra = t(`\n代码已经复制到新分支，文件夹是：${made}\n只在这个文件夹里改。原来的文件夹 ${from} 不要动。`, `\nThe code has been copied to a new branch in this folder: ${made}\nMake changes only in this folder. Do not touch the original folder ${from}.`);
        cwd = made;
      }
      const start = Date.now();
      startSession({ tool: other, cwd, auto: vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('defaultAutoMode', false), prompt: prompt + extra, title: label });
      // Keep the new conversation with the same employee and project.
      const owner = staff?.ofSession(s.sessionId);
      const project = projects?.ofSession(s.sessionId);
      void (async () => {
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 2000));
          const found = await indexer.run('getSessions', other, { view: 'started', start, cwd }).catch(() => []);
          if (found.length === 1) {
            const links = context.globalState.get<HandoffLink[]>(LINKS_KEY, []);
            links.push({ a: s.sessionId, aTool: tool, b: found[0].sessionId, bTool: other,
              folder: a.type === 'handoffBranch' ? cwd : undefined,
              told: { [s.sessionId]: Date.now(), [found[0].sessionId]: Date.now() } });
            await context.globalState.update(LINKS_KEY, links.slice(-500));
            if (owner) { await staff?.attach(owner.id, found[0].sessionId, other); }
            if (project) { await projects?.setProject(found[0].sessionId, project.id); }
            return;
          }
        }
      })();
    }
    else if (a.type === 'happy') { await run('claude-sessions.resumeSessionHappy', arg); }
    else if (a.type === 'copy') { await run('claude-sessions.copyResumeCommand', arg); }
  }
  part('chat', () => activateChatView(context, {
    find, send, resume, stateOf: id => active?.stateOf(id), onDidChange: changed.event,
  }));
  part('mobile', () => activateMobile(context, { load: loadDashboard, find, send, resume }));
  part('orchestrate', () => activateOrchestrate(context, { activeTool: () => activeTool, startSession }));
  part('review', () => activateReview(context, { sendToChatIn }));
  part('tasks', () => activateTasksView(context, {
    defaultTool: () => activeTool,
    staff,
    run: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    usage: () => TOOL_CYCLE.map(t => usage?.latest(t)).filter(u => !!u).map(u => ({ tool: u!.tool, windows: u!.windows, error: u!.error })),
  }));
  part('dashboard', () => activateDashboard(context, { load: loadDashboard, act: actDashboard, onDidChange: changed.event }));

  updateViewTitles();
  vscode.commands.executeCommand('setContext', 'claudeSessionManager.activeTool', activeTool);

  context.subscriptions.push(
    namedView,
    recentView,
    vscode.commands.registerCommand('claude-sessions.refresh', refreshAll),
    vscode.commands.registerCommand('claude-sessions.assign', cmdAssign),
    vscode.commands.registerCommand('claude-sessions.makeWorkFolder', makeWorkFolder),
    vscode.commands.registerCommand('claude-sessions.showHidden', async () => {
      const count = context.globalState.get<string[]>(HIDDEN_KEY, []).length;
      await context.globalState.update(HIDDEN_KEY, []);
      refreshAll();
      void vscode.window.showInformationMessage(count ? t(`已恢复 ${count} 段隐藏的对话。`, `Restored ${count} hidden ${count === 1 ? 'conversation' : 'conversations'}.`) : t('没有隐藏的对话。', 'No hidden conversations.'));
    }),
    // Cmd+Alt+1..9: jump to the Nth running conversation, in the order the overview lists them.
    vscode.commands.registerCommand('claude-sessions.focusIndex', async (index?: number) => {
      const order: Record<string, number> = { blocked: 0, waiting: 1, working: 2 };
      const live = (await loadDashboard()).sessions
        .filter(s => s.state && s.state !== 'idle')
        .sort((a, b) => order[a.state!] - order[b.state!] || b.mtime - a.mtime);
      const target = live[typeof index === 'number' ? index : 0];
      if (!target) { vscode.window.setStatusBarMessage(t(`进行中的对话只有 ${live.length} 个`, `Only ${live.length} active ${live.length === 1 ? 'conversation' : 'conversations'}`), 2500); return; }
      await actDashboard({ type: 'open', id: target.id, tool: target.tool });
    }),
    vscode.commands.registerCommand('claude-sessions.toggleGroup', async () => {
      grouped = !grouped;
      await context.globalState.update(GROUPED_KEY, grouped);
      recentProvider.refresh();
    }),
    vscode.commands.registerCommand('claude-sessions.nameSession', cmdNameSession),
    vscode.commands.registerCommand('claude-sessions.renameSession', cmdRenameSession),
    vscode.commands.registerCommand('claude-sessions.resumeSession', cmdResumeSession),
    vscode.commands.registerCommand('claude-sessions.resumeSessionAuto', cmdResumeSessionAuto),
    vscode.commands.registerCommand('claude-sessions.newAutoSession', cmdNewAutoSession),
    vscode.commands.registerCommand('claude-sessions.updateAllModels', cmdUpdateAllModels),
    vscode.commands.registerCommand('claude-sessions.nameCurrentSession', cmdNameCurrentSession),
    vscode.commands.registerCommand('claude-sessions.resumeSessionHappy', cmdResumeSessionHappy),
    vscode.commands.registerCommand('claude-sessions.copyResumeCommand', cmdCopyResumeCommand),
    vscode.commands.registerCommand('claude-sessions.deleteName', cmdDeleteName),
    vscode.commands.registerCommand('claude-sessions.openSessionFolder', cmdOpenSession),
    vscode.commands.registerCommand('claude-sessions.switchTool', cmdSwitchTool),
    vscode.commands.registerCommand('claude-sessions.backupNamed', cmdBackupNamedSessions),
    vscode.commands.registerCommand('claude-sessions.restoreMissing', cmdRestoreMissingNamed),
  );

  // Keep the original five-minute cadence. Skip an overlapping tick if
  // storage is slow. Restore first so automatic pruning cannot erase a favorite.
  let busy = false;
  let closed = false;
  async function maintain(startup: boolean): Promise<void> {
    if (busy || closed) { return; }
    busy = true;
    try {
      const recovered = await maintenance.run('restoreMissingNamedSessions').catch(reportBackgroundError);
      if (closed) { return; }
      if (recovered && recovered.restored.length) {
        if (startup) {
          void vscode.window.showInformationMessage(t(`已恢复 ${recovered.restored.length} 段丢失的对话。`, `Missing conversations restored: ${recovered.restored.length}.`));
        }
        refreshAll();
      }
      await maintenance.run('backupNamedSessions');
      if (startup && !closed && vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('autoUpgradeConversationModels', false)) {
        const result = await maintenance.run('upgradeSessionModels');
        if (result.patched && !closed) {
          void vscode.window.showInformationMessage(t(`已把 ${result.patched} 段旧对话升级到同系列的最新模型。`, `Conversations moved to the newest model of their family: ${result.patched}.`));
        }
      }
    } catch (error) { reportBackgroundError(error); }
    finally { busy = false; }
  }
  // Terminal links activate on startup. Only start archive and model maintenance
  // when the session manager itself is in use.
  let start: NodeJS.Timeout | undefined;
  let interval: NodeJS.Timeout | undefined;
  const startMaintenance = () => {
    if (closed || start) { return; }
    start = setTimeout(() => void maintain(true), 2000);
    interval = setInterval(() => void maintain(false), BACKUP_INTERVAL_MS);
  };
  context.subscriptions.push(
    namedView.onDidChangeVisibility(startMaintenance),
    recentView.onDidChangeVisibility(startMaintenance),
    { dispose: () => {
      closed = true;
      clearTimeout(start);
      clearInterval(interval);
    } }
  );
  startMaintenance();
}

export function deactivate(): void {}
