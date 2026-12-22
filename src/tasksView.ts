// 「派活」页：侧栏 webview。派活表单、其他派活方式、工作目录、定时任务、用量。
// 观感和 media/dashboard.css 保持一致。
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { listWorktrees, repoRoot, worktreeSummary } from './worktree';
import { nextRun, type Automation } from './orchestrate';
import { htmlLang, t } from './i18n';

const VIEW_ID = 'claudeSessionsTasksPage';
/** 和 orchestrate.ts 里的 KEY_AUTOMATIONS 相同（那边没有导出）。 */
const KEY_AUTOMATIONS = 'orchestrate.automations';
/** 和 worktree.ts 里的 KEY_MRU / KEY_LAST_CWD 相同（那边没有导出）。这里只读不写。 */
const KEY_MRU = 'worktree.recentCwds';
const KEY_LAST_CWD = 'worktree.lastCwd';
/** 派活表单上次的选择（交给谁、文件夹、三个勾选），不存文字。 */
const KEY_FORM = 'tasks.assignForm';
/** 用「选择其他文件夹…」选过的文件夹。 */
const KEY_PICKED = 'tasks.pickedFolders';
const REFRESH_MS = 15000;
const MAX_TASKS = 8;
const MAX_TASK_CHARS = 20000;
/** 一批里相邻两个对话的启动间隔。 */
const START_GAP_MS = 800;
const GIT_CHECK_MS = 5000;
const REPO_CACHE_MS = 60000;
const ASSIGN_COMMAND = 'claude-sessions.assign';

/** webview 用 run 消息只能触发这几个命令。派活命令不在这里，只走 assign 消息的校验流程。 */
const ALLOWED = new Set<string>([
  'claude-sessions.githubTasks',
  'claude-sessions.mobile.start',
  'claude-sessions.manageWorktrees',
  'claude-sessions.automations',
  'claude-sessions.showUsage',
  'claude-sessions.staff.new',
]);
/** 这两个命令要带 { staffId }，而且必须是已有的员工。 */
const STAFF_COMMANDS = new Set<string>(['claude-sessions.staff.editRole', 'claude-sessions.staff.editMemory']);
const WORK_FOLDER_COMMAND = 'claude-sessions.makeWorkFolder';

type Tool = 'claude' | 'codex';

interface UsageItem {
  tool: 'claude' | 'codex';
  windows: { label: string; usedPercent: number; resetsAt?: number }[];
  error?: string;
}

interface Deps {
  run(command: string, ...args: unknown[]): Thenable<unknown>;
  usage(): UsageItem[];
  /** 第一次打开表单时默认交给谁。不传就是 Claude。 */
  defaultTool?(): Tool;
  /** 员工。没有就只有临时对话。 */
  staff?: {
    list(): { id: string; name: string; tool: Tool; cwd?: string; auto: boolean; sessions: unknown[] }[];
    assign(staffId: string, task: string, opts?: { cwd?: string; auto?: boolean }): Promise<void>;
    onDidChange: vscode.Event<void>;
  };
}

/** 发给页面的一个员工。count = 它有几个对话。 */
interface StaffRow { id: string; name: string; tool: Tool; cwd?: string; auto: boolean; count: number; }

function loadStaff(deps: Deps): StaffRow[] {
  let raw: unknown;
  try { raw = deps.staff?.list(); } catch { raw = undefined; }
  const out: StaffRow[] = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    if (!s || typeof s.id !== 'string' || !s.id || out.some(o => o.id === s.id)) { continue; }
    out.push({
      id: s.id,
      name: String(s.name || t('未命名', 'Unnamed')),
      tool: isTool(s.tool) ? s.tool : 'claude',
      cwd: typeof s.cwd === 'string' && path.isAbsolute(s.cwd) ? s.cwd : undefined,
      auto: s.auto === true,
      count: Array.isArray(s.sessions) ? s.sessions.length : 0,
    });
  }
  return out;
}

interface WorktreeRow {
  path: string;
  name: string;
  branch: string;
  main: boolean;
  summary: string;
  /** HEAD 提交时间，毫秒。 */
  lastCommit?: number;
}

interface RepoGroup { path: string; name: string; rows: WorktreeRow[]; }

interface AutoRow {
  id: string;
  name: string;
  tool: string;
  kind: string;
  time: string;
  weekday?: number;
  enabled: boolean;
  /** 下次运行时间，毫秒。停用时没有。 */
  next?: number;
}

/** 表单里「在哪个文件夹」的一项。repo = 可以在这里新建独立工作目录。 */
interface FolderOpt { path: string; group: 'open' | 'tree' | 'staff' | 'recent'; repo: boolean; }

/** staffId：上次交给哪个员工；空字符串 = 上次用的是临时对话；没有 = 还没选过。 */
interface FormPrefs { staffId?: string; tool: Tool; cwd?: string; worktree: boolean; auto: boolean; split: boolean; }

const isTool = (v: unknown): v is Tool => v === 'claude' || v === 'codex';
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 比较路径用的写法：解析符号链接；macOS 和 Windows 不分大小写。 */
function norm(p: string): string {
  let r: string;
  try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); }
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}
const same = (a: string, b: string) => norm(a) === norm(b);

async function isDir(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

const repoCache = new Map<string, { at: number; repo: boolean }>();

/** 这个文件夹能不能新建独立工作目录：在 git 仓库里，而且仓库不是用户主目录。 */
async function canBranch(dir: string): Promise<boolean> {
  const hit = repoCache.get(dir);
  if (hit && Date.now() - hit.at < REPO_CACHE_MS) { return hit.repo; }
  const home = os.homedir();
  if (same(dir, home)) { return false; }
  const got = await Promise.race([
    repoRoot(dir).then(root => ({ root }), () => ({ root: undefined })),
    sleep(GIT_CHECK_MS).then(() => undefined),
  ]);
  if (!got) { return false; } // git 超时：这次当作不行，不记缓存
  const repo = !!got.root && !same(got.root, home);
  repoCache.set(dir, { at: Date.now(), repo });
  return repo;
}

function summaryText(s: { noCommits: boolean; dirty: number; ahead?: number; behind?: number }): string {
  const parts: string[] = [];
  if (s.noCommits) { parts.push(t('还没有提交', 'No commits yet')); }
  if (s.dirty > 0) { parts.push(t(`${s.dirty} 个文件没提交`, `${s.dirty} uncommitted`)); }
  if (s.ahead) { parts.push(t(`领先 ${s.ahead} 个提交`, `${s.ahead} ahead`)); }
  if (s.behind) { parts.push(t(`落后 ${s.behind} 个提交`, `${s.behind} behind`)); }
  return parts.length ? parts.join(' · ') : t('没有改动', 'No changes');
}

async function loadRepos(): Promise<RepoGroup[]> {
  const home = os.homedir();
  const groups: RepoGroup[] = [];
  const seen: string[] = [];
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme !== 'file') { continue; }
    try {
      const root = await repoRoot(f.uri.fsPath);
      if (!root || same(root, home)) { continue; }
      const entries = (await listWorktrees(root)).filter(e => !e.bare && !e.prunable);
      const main = entries[0]?.path;
      if (!main || same(main, home) || seen.some(s => same(s, main))) { continue; }
      seen.push(main);
      const rows = await Promise.all(entries.map(async (e, i): Promise<WorktreeRow> => {
        const row: WorktreeRow = {
          path: e.path,
          name: path.basename(e.path),
          branch: e.branch ?? (e.detached ? t(`不在分支上 ${(e.head ?? '').slice(0, 7)}`, `Detached at ${(e.head ?? '').slice(0, 7)}`) : ''),
          main: i === 0,
          summary: '',
        };
        try {
          const s = await worktreeSummary(e.path);
          row.summary = summaryText(s);
          if (s.lastCommit) { row.lastCommit = s.lastCommit * 1000; }
        } catch {
          row.summary = t('读不到状态', 'Can\'t read status');
        }
        return row;
      }));
      groups.push({ path: main, name: path.basename(main), rows });
    } catch {
      // 不是 git 仓库，或者 git 不可用：跳过这个文件夹
    }
  }
  return groups;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && path.isAbsolute(x)) : [];
}

function readPrefs(context: vscode.ExtensionContext): Partial<FormPrefs> {
  const raw = context.globalState.get<Partial<FormPrefs>>(KEY_FORM);
  return raw && typeof raw === 'object' ? raw : {};
}

/** 表单的文件夹列表：打开的文件夹、同一个项目的其他工作目录、最近用过的。 */
async function loadFolders(context: vscode.ExtensionContext, repos: RepoGroup[], staff: StaffRow[]): Promise<FolderOpt[]> {
  const out: FolderOpt[] = [];
  const keys = new Set<string>();
  const add = (p: string, group: FolderOpt['group']) => {
    const k = norm(p);
    if (keys.has(k)) { return; }
    keys.add(k);
    out.push({ path: p, group, repo: false });
  };
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme === 'file') { add(f.uri.fsPath, 'open'); }
  }
  for (const r of repos) { for (const w of r.rows) { add(w.path, 'tree'); } }
  const staffDirs = strings(staff.map(s => s.cwd));
  const staffAlive = await Promise.all(staffDirs.map(isDir));
  staffDirs.forEach((p, i) => { if (staffAlive[i]) { add(p, 'staff'); } });
  const state = context.globalState;
  const last = [readPrefs(context).cwd, state.get<string>(KEY_LAST_CWD)];
  const recent = [...strings(last), ...strings(state.get(KEY_PICKED)), ...strings(state.get(KEY_MRU))].slice(0, 24);
  const alive = await Promise.all(recent.map(isDir));
  recent.forEach((p, i) => { if (alive[i]) { add(p, 'recent'); } });
  await Promise.all(out.map(async o => { o.repo = await canBranch(o.path); }));
  return out;
}

function loadPrefs(context: vscode.ExtensionContext, deps: Deps, folders: FolderOpt[]): FormPrefs {
  const raw = readPrefs(context);
  let tool: Tool = 'claude';
  if (isTool(raw.tool)) { tool = raw.tool; }
  else { try { const t = deps.defaultTool?.(); if (isTool(t)) { tool = t; } } catch { /* 用 Claude */ } }
  const lastCwd = typeof raw.cwd === 'string' ? raw.cwd : context.globalState.get<string>(KEY_LAST_CWD);
  const hit = typeof lastCwd === 'string' ? folders.find(f => same(f.path, lastCwd)) : undefined;
  return {
    staffId: typeof raw.staffId === 'string' ? raw.staffId : undefined,
    tool,
    cwd: (hit ?? folders[0])?.path,
    worktree: raw.worktree === true,
    auto: typeof raw.auto === 'boolean' ? raw.auto : vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('defaultAutoMode', false),
    split: raw.split === true,
  };
}

function loadAutos(context: vscode.ExtensionContext): AutoRow[] {
  const raw = context.globalState.get<Automation[]>(KEY_AUTOMATIONS, []);
  const now = new Date();
  const out: AutoRow[] = [];
  for (const a of Array.isArray(raw) ? raw : []) {
    if (!a || typeof a.id !== 'string' || !a.schedule) { continue; }
    out.push({
      id: a.id,
      name: String(a.name || t('未命名', 'Unnamed')),
      tool: String(a.tool || ''),
      kind: String(a.schedule.kind),
      time: String(a.schedule.time || ''),
      weekday: typeof a.schedule.weekday === 'number' ? a.schedule.weekday : undefined,
      enabled: !!a.enabled,
      next: a.enabled ? nextRun(a.schedule, now).getTime() : undefined,
    });
  }
  return out;
}

/** 命令失败时给用户看的一句话。 */
function errText(e: unknown): string {
  const s = (e instanceof Error ? e.message : typeof e === 'string' ? e : '').trim();
  if (!s) { return t('没派出去，原因不明', 'Not assigned, for an unknown reason'); }
  if (/command '.*' not found/i.test(s)) { return t('派活功能还没加载好，请重新加载窗口后再试', 'Assign has not loaded yet. Reload the window and try again'); }
  return s.slice(0, 300);
}

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) { out += chars.charAt(Math.floor(Math.random() * chars.length)); }
  return out;
}

function buildHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
  const n = nonce();
  const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'tasks.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'tasks.js'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${n}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>${t('派活', 'Assign')}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
}

export function activateTasksView(context: vscode.ExtensionContext, deps: Deps): void {
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  let view: vscode.WebviewView | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let again = false;
  let assigning = false;
  /** 发给页面过的文件夹（原样字符串）。assign / prefs 里的 cwd 必须在这里面。 */
  const offered = new Set<string>();
  let lastFolders: FolderOpt[] = [];
  /** 发给页面过的员工 id。 */
  let staffIds = new Set<string>();

  const post = (v: vscode.WebviewView, message: unknown) => {
    if (view === v) { void v.webview.postMessage(message); }
  };

  async function refresh(): Promise<void> {
    const v = view;
    if (!v || !v.visible) { return; }
    if (busy) { again = true; return; }
    busy = true;
    try {
      const repos = await loadRepos();
      const staff = loadStaff(deps);
      staffIds = new Set(staff.map(s => s.id));
      const folders = await loadFolders(context, repos, staff);
      lastFolders = folders;
      if (offered.size > 300) { offered.clear(); }
      for (const f of folders) { offered.add(f.path); }
      let usage: UsageItem[] = [];
      try { usage = deps.usage() ?? []; } catch { usage = []; }
      // 没有文件夹或文件夹已经不在的员工：不给 cwd，页面保持表单上次的文件夹
      const shown = staff.map(s => (s.cwd && folders.some(f => f.path === s.cwd) ? s : { ...s, cwd: undefined }));
      const form = { folders, home: os.homedir(), prefs: loadPrefs(context, deps, folders), staff: shown };
      post(v, { type: 'data', data: { repos, autos: loadAutos(context), usage, now: Date.now(), form } });
    } finally {
      busy = false;
      if (again) { again = false; void refresh(); }
    }
  }

  /** 页面上的选择变了：记下来，下次打开还是这样。 */
  function savePrefs(m: Record<string, unknown>): void {
    const old = readPrefs(context);
    const next: Partial<FormPrefs> = {
      staffId: typeof m.staffId === 'string' && (m.staffId === '' || staffIds.has(m.staffId)) ? m.staffId : old.staffId,
      tool: isTool(m.tool) ? m.tool : old.tool,
      cwd: typeof m.cwd === 'string' && offered.has(m.cwd) ? m.cwd : old.cwd,
      worktree: typeof m.worktree === 'boolean' ? m.worktree : old.worktree,
      auto: typeof m.auto === 'boolean' ? m.auto : old.auto,
      split: typeof m.split === 'boolean' ? m.split : old.split,
    };
    void context.globalState.update(KEY_FORM, next);
  }

  async function pickFolder(v: vscode.WebviewView): Promise<void> {
    let chosen: string | undefined;
    try {
      const got = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        title: t('选择干活的文件夹', 'Choose a folder to work in'), openLabel: t('用这个文件夹', 'Use this folder'),
      });
      const uri = got?.[0];
      if (uri && uri.scheme === 'file' && await isDir(uri.fsPath)) { chosen = uri.fsPath; }
    } catch { chosen = undefined; }
    if (!chosen) { post(v, { type: 'picked' }); return; }
    const picked = chosen;
    // 列表里已经有同一个文件夹：用列表里的写法
    const known = lastFolders.find(f => same(f.path, picked));
    const folder: FolderOpt = known ?? { path: picked, group: 'recent', repo: await canBranch(picked) };
    offered.add(folder.path);
    const list = [folder.path, ...strings(context.globalState.get(KEY_PICKED)).filter(p => p !== folder.path)].slice(0, 8);
    await context.globalState.update(KEY_PICKED, list);
    post(v, { type: 'picked', folder });
    void refresh();
  }

  /** 校验页面发来的派活请求。通过后一个一个启动对话。 */
  async function assign(v: vscode.WebviewView, m: Record<string, unknown>): Promise<void> {
    const raw = Array.isArray(m.tasks) ? m.tasks : [];
    const shown = raw.filter((t): t is string => typeof t === 'string').slice(0, MAX_TASKS).map(t => t.slice(0, 200));
    const reject = (message: string) => post(v, {
      type: 'assigned', ok: 0, failed: (shown.length ? shown : ['']).map(task => ({ task, message })),
    });

    if (assigning) { reject(t('上一批还在派，等它结束再派', 'The previous batch is still being assigned. Wait for it to finish')); return; }
    if (!raw.length) { reject(t('没有要派的活', 'No tasks to assign')); return; }
    if (raw.length > MAX_TASKS) { reject(t(`一次最多派 ${MAX_TASKS} 个`, `Up to ${MAX_TASKS} tasks at a time`)); return; }
    if (!raw.every((t): t is string => typeof t === 'string' && t.trim().length > 0)) { reject(t('有一个活是空的', 'One of the tasks is empty')); return; }
    const tasks = (raw as string[]).map(t => t.trim());
    if (tasks.some(t => t.length > MAX_TASK_CHARS)) { reject(t(`一个活最多 ${MAX_TASK_CHARS} 个字`, `Up to ${MAX_TASK_CHARS} characters per task`)); return; }
    let staffId: string | undefined;
    if (m.staffId !== undefined) {
      const known = typeof m.staffId === 'string' && !!deps.staff && loadStaff(deps).some(s => s.id === m.staffId);
      if (!known) { reject(t('找不到这个员工，可能已经被删了。请重新选一次', 'Agent not found. It may have been deleted. Choose again')); return; }
      staffId = m.staffId as string;
    }
    const tool = m.tool;
    if (!isTool(tool)) { reject(t('只能交给 Claude 或 Codex', 'Only Claude or Codex can take this task')); return; }
    if (typeof m.worktree !== 'boolean' || typeof m.auto !== 'boolean') { reject(t('表单数据不对，请重新打开这一页', 'The form data is invalid. Reopen this page')); return; }
    const cwd = m.cwd;
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !offered.has(cwd)) { reject(t('这个文件夹不在列表里，请重新选一次', 'This folder is not in the list. Choose again')); return; }
    if (!(await isDir(cwd))) { reject(t('找不到这个文件夹，可能被删了或改了名', 'Folder not found. It may have been deleted or renamed')); return; }
    const worktree = m.worktree;
    const auto = m.auto;
    if (worktree && !(await canBranch(cwd))) { reject(t('这个文件夹没有用 git 管理，开不了独立工作目录', 'This folder is not in a git repository, so a separate worktree cannot be created')); return; }
    if (assigning) { reject(t('上一批还在派，等它结束再派', 'The previous batch is still being assigned. Wait for it to finish')); return; }

    assigning = true;
    let ok = 0;
    const failed: { task: string; message: string }[] = [];
    try {
      savePrefs({ staffId: staffId ?? '', tool, cwd, worktree, auto });
      for (let i = 0; i < tasks.length; i++) {
        if (i > 0) { await sleep(START_GAP_MS); }
        try {
          if (staffId !== undefined && deps.staff) {
            let dir = cwd;
            if (worktree) {
              const made = await deps.run(WORK_FOLDER_COMMAND, { cwd, hint: tasks[i] });
              if (typeof made !== 'string' || !path.isAbsolute(made)) { throw new Error(t('独立工作目录没建出来', 'The separate worktree was not created')); }
              dir = made;
            }
            await deps.staff.assign(staffId, tasks[i], { cwd: dir, auto });
          } else {
            await deps.run(ASSIGN_COMMAND, { tool, cwd, prompt: tasks[i], auto, worktree });
          }
          ok++;
        } catch (e) {
          failed.push({ task: tasks[i], message: errText(e) });
        }
      }
    } finally {
      assigning = false;
      post(v, { type: 'assigned', ok, failed });
      void refresh();
    }
  }

  const stop = () => { if (timer) { clearInterval(timer); timer = undefined; } };
  const start = () => { stop(); timer = setInterval(() => { void refresh(); }, REFRESH_MS); };

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(v) {
      view = v;
      v.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
      v.webview.html = buildHtml(v.webview, mediaRoot);
      v.webview.onDidReceiveMessage((m: unknown) => {
        if (!m || typeof m !== 'object') { return; }
        const a = m as Record<string, unknown>;
        if (a.type === 'ready' || a.type === 'refresh') { void refresh(); return; }
        if (a.type === 'assign') { void assign(v, a); return; }
        if (a.type === 'prefs') { savePrefs(a); return; }
        if (a.type === 'pick') { void pickFolder(v); return; }
        if (a.type === 'run' && typeof a.command === 'string' && STAFF_COMMANDS.has(a.command)) {
          const arg = a.arg as { staffId?: unknown } | null | undefined;
          const id = arg && typeof arg === 'object' ? arg.staffId : undefined;
          if (typeof id !== 'string' || !loadStaff(deps).some(s => s.id === id)) { return; }
          Promise.resolve(deps.run(a.command, { staffId: id })).then(undefined, () => undefined);
          return;
        }
        if (a.type === 'run' && typeof a.command === 'string' && ALLOWED.has(a.command)) {
          Promise.resolve(deps.run(a.command)).then(() => refresh(), () => refresh());
        }
      });
      v.onDidChangeVisibility(() => {
        if (v.visible) { start(); void refresh(); } else { stop(); }
      });
      v.onDidDispose(() => { stop(); if (view === v) { view = undefined; } });
      if (v.visible) { start(); }
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void refresh(); }),
    { dispose: stop },
  );
  try {
    const sub = deps.staff?.onDidChange(() => { void refresh(); });
    if (sub) { context.subscriptions.push(sub); }
  } catch { /* 没有员工功能：只用临时对话 */ }
}
