import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionInfo, SessionWorker, TextHit, Tool } from './sessionStore';
import { t } from './i18n';

type RunState = 'working' | 'waiting' | 'blocked' | 'idle';

// ---- Project names ----

const HOME = os.homedir();
const roots = new Map<string, string>();

// The folder a session belongs to. A git worktree maps to its main checkout,
// so every branch of one project lands in the same group.
function projectRoot(cwd: string): string {
  const known = roots.get(cwd);
  if (known) { return known; }
  let root = cwd.replace(/[\\/]+$/, '') || cwd;
  const nested = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]/.exec(root + path.sep);
  if (nested) {
    root = nested[1];
  } else {
    try {
      // In a worktree `.git` is a file: "gitdir: <main>/.git/worktrees/<name>".
      const dotGit = path.join(root, '.git');
      if (fs.statSync(dotGit).isFile()) {
        const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(fs.readFileSync(dotGit, 'utf-8'));
        if (m) { root = path.resolve(root, m[1]); }
      }
    } catch { /* not a worktree, or the folder is gone */ }
  }
  roots.set(cwd, root);
  return root;
}

export function projectLabel(cwd: string | undefined): string {
  if (!cwd) { return t('未知项目', 'Unknown project'); }
  const root = projectRoot(cwd);
  if (root === HOME) { return t('主目录', 'Home folder'); }
  return path.basename(root) || root;
}

export interface ProjectGroup { label: string; cwd?: string; sessions: SessionInfo[]; latest: number }

export function groupByProject(sessions: SessionInfo[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const s of sessions) {
    const root = s.cwd ? projectRoot(s.cwd) : '';
    let g = groups.get(root);
    if (!g) {
      g = { label: projectLabel(s.cwd), cwd: root || undefined, sessions: [], latest: 0 };
      groups.set(root, g);
    }
    g.sessions.push(s);
    g.latest = Math.max(g.latest, s.mtime);
  }
  const list = [...groups.values()];
  // Two different folders with the same name: add the parent folder.
  const seen = new Map<string, number>();
  for (const g of list) { seen.set(g.label, (seen.get(g.label) ?? 0) + 1); }
  for (const g of list) {
    if (g.cwd && (seen.get(g.label) ?? 0) > 1) {
      g.label += t('（', ' (') + (path.basename(path.dirname(g.cwd)) || path.dirname(g.cwd)) + t('）', ')');
    }
    g.sessions.sort((a, b) => b.mtime - a.mtime);
  }
  return list.sort((a, b) => b.latest - a.latest);
}

// ---- Search picker ----

const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const STATE_TEXT: Record<RunState, string> = {
  working: '$(sync~spin) ' + t('运行中', 'Working'),
  waiting: '$(bell) ' + t('等待回复', 'Waiting for you'),
  blocked: '$(warning) ' + t('需要处理', 'Needs approval'),
  idle: '$(circle-outline) ' + t('空闲', 'Idle'),
};
const BUTTONS = {
  resume: { iconPath: new vscode.ThemeIcon('play'), tooltip: t('恢复对话', 'Resume conversation') },
  auto: { iconPath: new vscode.ThemeIcon('rocket'), tooltip: t('用自动模式恢复（跳过权限确认）', 'Resume in Auto mode (skips approvals)') },
  name: { iconPath: new vscode.ThemeIcon('edit'), tooltip: t('命名', 'Name') },
  rename: { iconPath: new vscode.ThemeIcon('edit'), tooltip: t('重命名', 'Rename') },
  reveal: { iconPath: new vscode.ThemeIcon('folder-opened'), tooltip: t('在文件夹中显示对话记录', 'Show transcript in folder') },
};

interface Row extends vscode.QuickPickItem { session?: SessionInfo; hit?: TextHit }

function relativeTime(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60000);
  if (min < 1) { return t('刚刚', 'now'); }
  if (min < 60) { return min + t(' 分钟前', 'm'); }
  if (min < 24 * 60) { return Math.floor(min / 60) + t(' 小时前', 'h'); }
  const days = Math.floor(min / (24 * 60));
  if (days < 30) { return days + t(' 天前', 'd'); }
  const d = new Date(at);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function dayBucket(at: number, now = Date.now()): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (at >= midnight) { return t('今天', 'Today'); }
  if (at >= midnight - 86400000) { return t('昨天', 'Yesterday'); }
  if (at >= midnight - 6 * 86400000) { return t('近 7 天', 'Last 7 days'); }
  if (at >= midnight - 29 * 86400000) { return t('近 30 天', 'Last 30 days'); }
  return t('更早', 'Older');
}

function sessionArg(s: SessionInfo): { sessionId: string; tool: Tool; name?: string; title: string; cwd?: string } {
  return { sessionId: s.sessionId, tool: s.tool, name: s.name, title: s.title, cwd: s.cwd };
}

const MAX_ROWS = 400;
const FEW_MATCHES = 10;

export function activateSearch(context: vscode.ExtensionContext, deps: {
  worker: SessionWorker;
  resume(session: SessionInfo, auto: boolean): void;
  stateOf?(sessionId: string): RunState | undefined;
}): void {
  // Sessions from the last load. The picker shows them at once, then updates.
  const cache: Record<Tool, SessionInfo[]> = { claude: [], codex: [] };
  let loading: Promise<void> | undefined;
  // Content search can run for seconds. Its own worker keeps the sidebar responsive.
  let textWorker: SessionWorker | undefined;
  context.subscriptions.push({ dispose: () => textWorker?.dispose() });

  const bundledRg = ['node_modules/@vscode/ripgrep/bin/rg', 'node_modules.asar.unpacked/@vscode/ripgrep/bin/rg']
    .map(p => path.join(vscode.env.appRoot, p + (process.platform === 'win32' ? '.exe' : '')))
    .find(p => fs.existsSync(p));

  function load(onPart?: () => void): Promise<void> {
    loading ??= Promise.all((['claude', 'codex'] as Tool[]).map(async tool => {
      try {
        cache[tool] = await deps.worker.run('getSessions', tool, { view: 'all' });
        onPart?.();
      } catch { /* keep the previous list */ }
    })).then(() => { loading = undefined; });
    return loading;
  }

  function haystack(s: SessionInfo): string {
    return [s.name ?? '', s.title, projectLabel(s.cwd), s.cwd ?? '', TOOL_NAME[s.tool]].join('\n').toLowerCase();
  }

  function row(s: SessionInfo, hit?: TextHit): Row {
    const state = deps.stateOf?.(s.sessionId);
    const parts = [projectLabel(s.cwd), relativeTime(s.mtime), TOOL_NAME[s.tool]];
    if (state) { parts.unshift(STATE_TEXT[state]); }
    if (s.isNamed && s.title) { parts.push(s.title.slice(0, 50)); }
    return {
      label: s.isNamed ? '$(star-full) ' + s.name : (s.title.slice(0, 80) || t('（无标题）', '(untitled)')),
      description: parts.join(' · '),
      detail: hit?.snippet,
      alwaysShow: true, // filtering is done here, across more fields than the label
      buttons: [BUTTONS.resume, BUTTONS.auto, s.isNamed ? BUTTONS.rename : BUTTONS.name, BUTTONS.reveal],
      session: s,
      hit,
    };
  }

  async function open(): Promise<void> {
    const qp = vscode.window.createQuickPick<Row>();
    qp.title = t('搜索全部对话', 'Search all conversations');
    qp.placeholder = t('输入名称、标题、项目或对话编号；输入 2 个字以上会同时搜索对话内容', 'Name, title, project or conversation ID. 2 or more characters also search inside conversations');
    qp.matchOnDescription = false;
    qp.matchOnDetail = false;
    qp.keepScrollPosition = true;
    try { (qp as any).sortByLabel = false; } catch { /* older VS Code */ }

    let closed = false;
    let hits: TextHit[] = [];
    let hitsFor = '';
    let wanted = '';
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let byId = new Map<string, SessionInfo>();

    const render = (): void => {
      if (closed) { return; }
      const all = [...cache.claude, ...cache.codex].sort((a, b) => b.mtime - a.mtime);
      byId = new Map(all.map(s => [s.sessionId, s]));
      const query = qp.value.trim().toLowerCase();
      const terms = query.split(/\s+/).filter(Boolean);
      const matched = terms.length === 0 ? all : all.filter(s => {
        const hay = haystack(s);
        return terms.every(t => hay.includes(t) || s.sessionId.startsWith(t));
      });
      const rows: Row[] = [];
      let bucket = '';
      for (const s of matched.slice(0, MAX_ROWS)) {
        const b = dayBucket(s.mtime);
        if (b !== bucket) { bucket = b; rows.push({ label: b, kind: vscode.QuickPickItemKind.Separator }); }
        rows.push(row(s));
      }
      const shown = new Set(matched.map(s => s.sessionId));
      const extra = hitsFor === query ? hits.filter(h => !shown.has(h.sessionId)) : [];
      if (extra.length) {
        rows.push({ label: t('对话内容里找到', 'Found inside conversations'), kind: vscode.QuickPickItemKind.Separator });
        for (const h of extra) {
          rows.push(row(byId.get(h.sessionId) ?? { sessionId: h.sessionId, tool: h.tool, title: t('对话 ', 'Conversation ') + h.sessionId.slice(0, 8),
            mtime: h.mtime, isNamed: false, filePath: h.filePath }, h));
        }
      }
      const active = qp.activeItems[0]?.session?.sessionId;
      qp.items = rows;
      const keep = active && rows.find(r => r.session?.sessionId === active);
      if (keep) { qp.activeItems = [keep]; }

      // Search inside transcripts only when names and titles give few results.
      if (timer) { clearTimeout(timer); timer = undefined; }
      wanted = query.length >= 2 && matched.length < FEW_MATCHES ? query : '';
      if (wanted && wanted !== hitsFor) { timer = setTimeout(searchContent, 300); }
      qp.busy = !!loading || running || (!!wanted && wanted !== hitsFor);
    };

    // One request at a time. A newer query replaces the waiting one, and an
    // answer for an old query is dropped.
    const searchContent = async (): Promise<void> => {
      timer = undefined;
      if (running || closed || !wanted || wanted === hitsFor) { return; }
      const query = wanted;
      running = true;
      let found: TextHit[] = [];
      try {
        textWorker ??= new SessionWorker();
        found = await textWorker.run('searchText', 'both', query, 50, { rgPath: bundledRg });
      } catch { /* show no content results */ }
      running = false;
      if (closed) { return; }
      if (query === wanted) { hits = found; hitsFor = query; render(); }
      else { void searchContent(); }
    };

    const resolve = async (r: Row): Promise<SessionInfo | undefined> => {
      if (!r.session) { return undefined; }
      if (byId.has(r.session.sessionId)) { return r.session; }
      // A content hit outside the loaded list: read its folder and title first.
      const [found] = await deps.worker.run('getSessions', r.session.tool, { view: 'one', id: r.session.sessionId });
      return found ?? r.session;
    };

    qp.onDidChangeValue(render);
    qp.onDidAccept(async () => {
      const picked = qp.selectedItems[0] ?? qp.activeItems[0];
      if (!picked?.session) { return; }
      qp.hide();
      const s = await resolve(picked);
      if (s) { deps.resume(s, false); }
    });
    qp.onDidTriggerItemButton(async e => {
      const s = await resolve(e.item);
      if (!s) { return; }
      if (e.button === BUTTONS.reveal) {
        void vscode.commands.executeCommand('claude-sessions.openSessionFolder', sessionArg(s));
        return;
      }
      qp.hide();
      if (e.button === BUTTONS.resume) { deps.resume(s, false); }
      else if (e.button === BUTTONS.auto) { deps.resume(s, true); }
      else {
        const command = s.isNamed ? 'claude-sessions.renameSession' : 'claude-sessions.nameSession';
        await vscode.commands.executeCommand(command, sessionArg(s));
        void load();
      }
    });
    qp.onDidHide(() => {
      closed = true;
      if (timer) { clearTimeout(timer); }
      qp.dispose();
    });

    void load(render).then(render);
    render();
    qp.show();
  }

  context.subscriptions.push(vscode.commands.registerCommand('claude-sessions.search', open));
  // Fill the list shortly after start so the first search opens with results.
  const warm = setTimeout(() => void load(), 4000);
  context.subscriptions.push({ dispose: () => clearTimeout(warm) });
}
