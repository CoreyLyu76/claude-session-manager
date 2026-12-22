import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Tool } from './sessionStore';
import {
  datedSlug, listWorktrees, mainWorktree, repoRoot, setUpWorktree, showSetupResult, slugify, worktreePathFor,
  type SetupReport,
} from './worktree';
import { t } from './i18n';

// ---------------------------------------------------------------------------
// Pure helpers (no vscode API). Tested against scratch repos under /tmp.
// ---------------------------------------------------------------------------

export interface Schedule {
  kind: 'daily' | 'weekdays' | 'weekly';
  /** 24-hour local time, `HH:MM`. */
  time: string;
  /** 0 = Sunday … 6 = Saturday. Used by `weekly` only. */
  weekday?: number;
}

export interface Automation {
  id: string;
  name: string;
  tool: Tool;
  cwd: string;
  prompt: string;
  auto: boolean;
  schedule: Schedule;
  enabled: boolean;
  /** Epoch ms of the last start. */
  lastRun?: number;
  /** Epoch ms when the item was created, edited or enabled. Earlier slots never run. */
  armedAt?: number;
}

export function parseTime(time: string): { h: number; m: number } | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  return m ? { h: Number(m[1]), m: Number(m[2]) } : undefined;
}

/** First scheduled time strictly after `from`, in local time. */
export function nextRun(schedule: Schedule, from: Date): Date {
  const t = parseTime(schedule.time) ?? { h: 9, m: 0 };
  for (let d = 0; d <= 8; d++) {
    const c = new Date(from.getFullYear(), from.getMonth(), from.getDate() + d, t.h, t.m, 0, 0);
    if (c.getTime() <= from.getTime()) { continue; }
    const day = c.getDay();
    if (schedule.kind === 'weekdays' && (day === 0 || day === 6)) { continue; }
    if (schedule.kind === 'weekly' && day !== (schedule.weekday ?? 1)) { continue; }
    return c;
  }
  return new Date(from.getTime() + 7 * 86400000); // not reachable
}

export const DUE_WINDOW_MS = 10 * 60 * 1000;

/** The slot that should start now, or undefined. Slots older than 10 minutes are skipped, not replayed. */
export function dueSlot(a: Automation, now: Date): Date | undefined {
  if (!a.enabled) { return undefined; }
  let slot: Date | undefined;
  let c = nextRun(a.schedule, new Date(now.getTime() - DUE_WINDOW_MS));
  while (c.getTime() <= now.getTime()) { slot = c; c = nextRun(a.schedule, c); }
  if (!slot) { return undefined; }
  if (a.lastRun !== undefined && a.lastRun >= slot.getTime()) { return undefined; }
  if (a.armedAt !== undefined && a.armedAt > slot.getTime()) { return undefined; }
  return slot;
}

/** `base`, then `base-2`, `base-3`… until `taken` says it is free. */
export function uniqueSlug(base: string, taken: (slug: string) => boolean): string {
  if (!taken(base)) { return base; }
  for (let i = 2; ; i++) {
    const s = `${base.slice(0, 36)}-${i}`;
    if (!taken(s)) { return s; }
  }
}

/** One task per line. Blank lines and lines starting with `#` are ignored. */
export function parseTasks(text: string): string[] {
  return text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}

function run(file: string, args: string[], cwd: string | undefined, timeout = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      cwd, timeout, maxBuffer: 16 << 20, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String(stderr || err.message).trim())); }
      else { resolve(String(stdout)); }
    });
  });
}

const git = (cwd: string, args: string[], timeout?: number) => run('git', args, cwd, timeout);
const tryGit = (cwd: string, args: string[]) => git(cwd, args).then(s => s.trim(), () => undefined);

function real(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}
function samePath(a: string, b: string): boolean { return real(a) === real(b); }
function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Names that a new branch in `repo` must not collide with: branches, plus existing sibling folders. */
export async function slugChecker(repo: string): Promise<(slug: string) => boolean> {
  const out = await tryGit(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) ?? '';
  const used = new Set(out.split(/\r?\n/).filter(Boolean));
  return slug => used.has(slug) || fs.existsSync(worktreePathFor(repo, slug));
}

/** Branch slugs for a batch of tasks, unique in the repo and within the batch. */
export async function planSlugs(repo: string, tasks: string[], prefix = '', now = new Date()): Promise<string[]> {
  const taken = await slugChecker(repo);
  const mine = new Set<string>();
  return tasks.map(t => {
    const body = slugify(t);
    const base = body ? `${prefix}${body}`.slice(0, 40).replace(/-+$/, '') : prefix ? prefix.replace(/-+$/, '') : datedSlug(now);
    const s = uniqueSlug(base, x => mine.has(x) || taken(x));
    mine.add(s);
    return s;
  });
}

/** Create a new branch `slug` from the main worktree HEAD in a sibling folder. Returns the folder. */
export async function addTaskWorktree(repo: string, slug: string): Promise<string> {
  const head = await tryGit(repo, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  if (!head) { throw new Error(t('仓库还没有提交', 'the repository has no commits yet')); }
  const target = worktreePathFor(repo, slug);
  if (fs.existsSync(target)) { throw new Error(t(`文件夹已存在：${target}`, `the folder already exists: ${target}`)); }
  await git(repo, ['worktree', 'add', '--no-track', '-b', slug, target, head], 120000);
  return target;
}

/** Worktree for a pull request branch. Reuses the worktree that already has the branch checked out. */
export async function addBranchWorktree(repo: string, branch: string, folderSlug: string): Promise<{ path: string; reused: boolean }> {
  const find = async () => (await listWorktrees(repo)).find(e => e.branch === branch && !e.bare && !e.prunable && isDir(e.path));
  const existing = await find();
  if (existing) { return { path: existing.path, reused: true }; }
  await git(repo, ['fetch', 'origin', branch], 120000);
  const target = worktreePathFor(repo, folderSlug);
  if (fs.existsSync(target)) { throw new Error(t(`文件夹已存在：${target}`, `the folder already exists: ${target}`)); }
  try {
    await git(repo, ['worktree', 'add', target, branch], 120000);
  } catch (e) {
    // No local branch and no remote-tracking ref to guess from: start the branch at what was fetched.
    if (await tryGit(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])) { throw e; }
    await git(repo, ['worktree', 'add', '-b', branch, target, 'FETCH_HEAD'], 120000);
  }
  return { path: target, reused: false };
}

export async function findGh(): Promise<string | undefined> {
  for (const c of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try { await run(c, ['--version'], undefined, 10000); return c; } catch { /* try next */ }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// VS Code commands
// ---------------------------------------------------------------------------

const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const KEY_AUTOMATIONS = 'orchestrate.automations';
const MAX_TASKS = 8;
const STAGGER_MS = 800;
const TICK_MS = 30000;

/** "1 file", "3 files": English counts. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const WEEKDAYS = [
  t('周日', 'Sunday'), t('周一', 'Monday'), t('周二', 'Tuesday'), t('周三', 'Wednesday'),
  t('周四', 'Thursday'), t('周五', 'Friday'), t('周六', 'Saturday'),
];
const HOME_NOTE = t('主目录本身是 git 仓库，不能在这里派活。请选其他文件夹', 'Your home folder is itself a git repository, so work cannot be assigned here. Choose another folder');
const DISPATCH_TEMPLATE = [
  t('# 每行写一个任务。每个任务会得到一个独立工作目录（新分支加新文件夹，互不影响）和一个对话。', '# Write one task per line. Each task gets a separate worktree (its own branch and folder) and a conversation.'),
  t(`# 最多 ${MAX_TASKS} 个。以 # 开头的行和空行会忽略。`, `# Up to ${MAX_TASKS} tasks. Blank lines and lines starting with # are ignored.`),
  t('# 写完后点右下角通知里的“开始派活”。', '# When you are done, click "Assign" in the notification at the bottom right.'),
  '',
  '',
].join('\n');

interface Deps {
  activeTool(): Tool;
  startSession(opts: { tool: Tool; cwd: string; auto: boolean; prompt?: string; title?: string }): void;
}

interface Item<T> extends vscode.QuickPickItem { value?: T }

function pick<T>(opts: {
  title: string; placeholder?: string; items: Item<T>[]; isDefault?: (v: T) => boolean;
  onButton?: (v: T) => void;
}): Promise<T | undefined> {
  return new Promise(resolve => {
    const qp = vscode.window.createQuickPick<Item<T>>();
    qp.title = opts.title;
    qp.placeholder = opts.placeholder;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.ignoreFocusOut = true;
    qp.items = opts.items;
    const def = opts.isDefault && opts.items.find(i => i.value !== undefined && opts.isDefault!(i.value));
    if (def) { qp.activeItems = [def]; }
    let done = false;
    qp.onDidTriggerItemButton(e => { if (e.item.value !== undefined) { opts.onButton?.(e.item.value); } });
    qp.onDidAccept(() => {
      const v = qp.selectedItems[0]?.value;
      if (v === undefined) { return; }
      done = true;
      resolve(v);
      qp.hide();
    });
    qp.onDidHide(() => {
      if (!done) { resolve(undefined); }
      qp.dispose();
    });
    qp.show();
  });
}

function tildify(p: string): string {
  const home = os.homedir();
  return p === home ? '~' : p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p;
}

function workspaceDirs(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
}

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function formatWhen(d: Date, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
    - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86400000);
  if (days === 0) { return t(`今天 ${hm}`, `today ${hm}`); }
  if (days === 1) { return t(`明天 ${hm}`, `tomorrow ${hm}`); }
  return t(`${d.getMonth() + 1} 月 ${d.getDate()} 日 ${WEEKDAYS[d.getDay()]} ${hm}`,
    `${d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}, ${hm}`);
}

function describeSchedule(s: Schedule): string {
  if (s.kind === 'daily') { return t(`每天 ${s.time}`, `Every day at ${s.time}`); }
  if (s.kind === 'weekdays') { return t(`周一到周五 ${s.time}`, `Monday to Friday at ${s.time}`); }
  return t(`每${WEEKDAYS[s.weekday ?? 1]} ${s.time}`, `Every ${WEEKDAYS[s.weekday ?? 1]} at ${s.time}`);
}

export function activateOrchestrate(context: vscode.ExtensionContext, deps: Deps): void {
  const state = context.globalState;

  // ----- shared pickers -----

  async function browseFolder(): Promise<string | undefined> {
    const first = workspaceDirs()[0];
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: t('选这个文件夹', 'Choose this folder'),
      defaultUri: first ? vscode.Uri.file(path.dirname(first)) : undefined,
    });
    return picked?.[0]?.fsPath;
  }

  /** Main worktree of `dir`'s repo. Undefined (with a message) for non-repos and the home directory repo. */
  async function repoOf(dir: string, quiet = false): Promise<string | undefined> {
    const main = await mainWorktree(dir);
    if (!main) {
      if (!quiet) { void vscode.window.showWarningMessage(t(`${dir} 不是 git 仓库。`, `${dir} is not a git repository.`)); }
      return undefined;
    }
    const root = await repoRoot(dir);
    if ((root && samePath(root, os.homedir())) || samePath(main, os.homedir())) {
      if (!quiet) { void vscode.window.showWarningMessage(HOME_NOTE); }
      return undefined;
    }
    return main;
  }

  async function pickRepo(title: string): Promise<string | undefined> {
    const repos: string[] = [];
    for (const dir of workspaceDirs()) {
      const main = await repoOf(dir, true);
      if (main && !repos.some(r => samePath(r, main))) { repos.push(main); }
    }
    const items: Item<string>[] = repos.map(r => ({ label: `$(repo) ${path.basename(r)}`, description: tildify(r), value: r }));
    items.push({ label: t('$(folder-opened) 选择其他文件夹…', '$(folder-opened) Choose another folder…'), value: '' });
    const picked = await pick({ title, placeholder: repos.length ? t('选仓库', 'Choose a repository') : t('当前窗口没有可用的 git 仓库。请选其他文件夹', 'This window has no usable git repository. Choose another folder'), items });
    if (picked === undefined) { return undefined; }
    if (picked) { return picked; }
    const dir = await browseFolder();
    return dir ? repoOf(dir) : undefined;
  }

  function pickTool(title: string, current: Tool): Promise<Tool | undefined> {
    return pick<Tool>({
      title, placeholder: t('选 AI', 'Choose the AI'),
      items: (['claude', 'codex'] as Tool[]).map(t => ({ label: `$(terminal) ${TOOL_NAME[t]}`, value: t })),
      isDefault: v => v === current,
    });
  }

  function pickMode(title: string, current = false): Promise<boolean | undefined> {
    return pick<boolean>({
      title, placeholder: t('选模式', 'Choose a mode'),
      items: [
        { label: t('$(comment-discussion) 普通', '$(comment-discussion) Normal'), description: t('每次操作前询问授权', 'Asks for approval before each action'), value: false },
        { label: t('$(zap) 自动（跳过授权）', '$(zap) Auto (skip approvals)'), description: t('不询问，直接执行', 'Runs without asking'), value: true },
      ],
      isDefault: v => v === current,
    });
  }

  // ----- 1. dispatch -----

  async function cmdDispatch(): Promise<void> {
    const repo = await pickRepo(t('派活：多个任务同时做', 'Assign several jobs at once'));
    if (!repo) { return; }
    if (!await tryGit(repo, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])) {
      void vscode.window.showWarningMessage(t(`${path.basename(repo)} 还没有提交，不能新建独立工作目录。`, `${path.basename(repo)} has no commits yet, so a separate worktree cannot be created.`));
      return;
    }

    const doc = await vscode.workspace.openTextDocument({ content: DISPATCH_TEMPLATE, language: 'plaintext' });
    const editor = await vscode.window.showTextDocument(doc);
    const end = doc.lineAt(doc.lineCount - 1).range.end;
    editor.selection = new vscode.Selection(end, end);
    const go = t('开始派活', 'Assign');
    let tasks: string[] = [];
    for (;;) {
      const choice = await vscode.window.showInformationMessage(
        t(`在打开的文档里每行写一个任务（仓库：${path.basename(repo)}），写完后点“开始派活”。`, `Write one task per line in the open document (repository: ${path.basename(repo)}), then click "Assign".`), go, t('取消', 'Cancel'));
      if (choice !== go) { return; }
      tasks = parseTasks(doc.getText());
      if (tasks.length) { break; }
      void vscode.window.showWarningMessage(t('文档里还没有任务。请每行写一个任务。', 'The document has no tasks yet. Write one task per line.'));
    }
    if (tasks.length > MAX_TASKS) {
      void vscode.window.showWarningMessage(t(`一次最多派 ${MAX_TASKS} 个任务。只处理前 ${MAX_TASKS} 个，其余 ${tasks.length - MAX_TASKS} 个不处理。`, `You can assign up to ${MAX_TASKS} tasks at once. Only the first ${MAX_TASKS} are used; ${tasks.length - MAX_TASKS} left out.`));
      tasks = tasks.slice(0, MAX_TASKS);
    }

    const tool = await pickTool(t('派活（1/2）', 'Assign (1/2)'), deps.activeTool());
    if (!tool) { return; }
    const auto = await pickMode(t('派活（2/2）', 'Assign (2/2)'));
    if (auto === undefined) { return; }

    const slugs = await planSlugs(repo, tasks);
    const ok = t('开始', 'Start');
    const detail = [
      t(`AI：${TOOL_NAME[tool]}，模式：${auto ? '自动（跳过授权）' : '普通'}`,
        `AI: ${TOOL_NAME[tool]}. Mode: ${auto ? 'auto (skips approvals)' : 'normal'}`),
      t(`每个任务新建一个分支和一个文件夹，从 ${path.basename(repo)} 现在的代码开始：`, `Each task gets a new branch and folder, starting from the current code of ${path.basename(repo)}:`),
      ...tasks.map((task, i) => `${i + 1}. ${task.length > 50 ? task.slice(0, 50) + '…' : task}\n   ${t('分支', 'Branch')} ${slugs[i]} → ${tildify(worktreePathFor(repo, slugs[i]))}`),
    ].join('\n');
    const confirm = await vscode.window.showInformationMessage(
      t(`新建 ${tasks.length} 个独立工作目录，各开一个对话？`, tasks.length === 1 ? 'Create a separate worktree and start a conversation in it?' : `Create ${tasks.length} separate worktrees and start a conversation in each?`), { modal: true, detail }, ok);
    if (confirm !== ok) { return; }

    const failed: string[] = [];
    const setups: SetupReport[] = [];
    let started = 0;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('正在派活', 'Assigning'), cancellable: true },
      async (progress, token) => {
        for (let i = 0; i < tasks.length; i++) {
          if (token.isCancellationRequested) {
            failed.push(...slugs.slice(i).map(s => t(`${s}：已取消，没有创建`, `${s}: cancelled, not created`)));
            break;
          }
          progress.report({ message: `${i + 1}/${tasks.length} ${slugs[i]}`, increment: 100 / tasks.length });
          try {
            const cwd = await addTaskWorktree(repo, slugs[i]);
            setups.push(await setUpWorktree(repo, cwd, token));
            if (started > 0) { await sleep(STAGGER_MS); }
            deps.startSession({ tool, cwd, auto, prompt: tasks[i], title: slugs[i] });
            started++;
          } catch (e) {
            failed.push(t(`${slugs[i]}：${(e as Error).message}`, `${slugs[i]}: ${(e as Error).message}`));
          }
        }
      });
    showSetupResult(setups);
    if (failed.length) {
      void vscode.window.showWarningMessage(
        t(`已开始 ${started} 个任务，${failed.length} 个没有开始。`, `Started ${plural(started, 'task')}. ${failed.length} did not start.`), { modal: true, detail: failed.join('\n') });
    } else {
      void vscode.window.showInformationMessage(t(`已开始 ${started} 个任务，每个任务在自己的独立工作目录里。`, started === 1 ? 'Started 1 task in its own worktree.' : `Started ${started} tasks, each in its own worktree.`));
    }
  }

  // ----- 2. GitHub tasks -----

  interface Issue { number: number; title: string; url: string; updatedAt: string; labels?: { name: string }[] }
  interface Pull { number: number; title: string; url: string; updatedAt: string; headRefName: string; isDraft: boolean }
  type GhTask = { kind: 'issue'; issue: Issue } | { kind: 'pr'; pr: Pull };

  async function cmdGithubTasks(): Promise<void> {
    const gh = await findGh();
    if (!gh) {
      void vscode.window.showWarningMessage(t('没有找到 gh 命令。请先安装 GitHub CLI（brew install gh）。', 'gh was not found. Install the GitHub CLI first (brew install gh).'));
      return;
    }
    try { await run(gh, ['auth', 'status'], undefined, 20000); }
    catch {
      void vscode.window.showWarningMessage(t('gh 还没有登录。请在终端运行 gh auth login。', 'gh is not signed in. Run gh auth login in a terminal.'));
      return;
    }
    const repo = await pickRepo(t('GitHub 任务', 'Assign from GitHub'));
    if (!repo) { return; }

    let issues: Issue[] = [];
    let pulls: Pull[] = [];
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t('正在读取 GitHub 议题和拉取请求', 'Loading GitHub issues and pull requests') },
        async () => {
          const [a, b] = await Promise.all([
            run(gh, ['issue', 'list', '--json', 'number,title,labels,updatedAt,url', '--limit', '50'], repo, 60000),
            run(gh, ['pr', 'list', '--json', 'number,title,headRefName,updatedAt,url,isDraft', '--limit', '30'], repo, 60000),
          ]);
          issues = JSON.parse(a) as Issue[];
          pulls = JSON.parse(b) as Pull[];
        });
    } catch (e) {
      void vscode.window.showErrorMessage(t(`读取 GitHub 失败：${(e as Error).message.split('\n')[0]}`, `Could not read GitHub: ${(e as Error).message.split('\n')[0]}`));
      return;
    }
    if (!issues.length && !pulls.length) {
      void vscode.window.showInformationMessage(t(`${path.basename(repo)} 没有打开的议题和拉取请求。`, `${path.basename(repo)} has no open issues or pull requests.`));
      return;
    }

    const open: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('link-external'), tooltip: t('在浏览器打开', 'Open in browser') };
    const day = (s: string) => s.slice(0, 10);
    const items: Item<GhTask>[] = [];
    if (issues.length) {
      items.push({ label: t('议题', 'Issues'), kind: vscode.QuickPickItemKind.Separator });
      for (const issue of issues) {
        const labels = (issue.labels ?? []).map(l => l.name).join(t('、', ', '));
        items.push({
          label: `$(issues) #${issue.number} ${issue.title}`,
          description: [labels, t(`更新于 ${day(issue.updatedAt)}`, `updated ${day(issue.updatedAt)}`)].filter(Boolean).join(' · '),
          buttons: [open], value: { kind: 'issue', issue },
        });
      }
    }
    if (pulls.length) {
      items.push({ label: t('拉取请求', 'Pull requests'), kind: vscode.QuickPickItemKind.Separator });
      for (const pr of pulls) {
        items.push({
          label: `$(git-pull-request) #${pr.number} ${pr.title}`,
          description: [pr.isDraft ? t('草稿', 'draft') : '', pr.headRefName, t(`更新于 ${day(pr.updatedAt)}`, `updated ${day(pr.updatedAt)}`)].filter(Boolean).join(' · '),
          buttons: [open], value: { kind: 'pr', pr },
        });
      }
    }
    const task = await pick<GhTask>({
      title: t(`GitHub 任务：${path.basename(repo)}`, `Assign from GitHub: ${path.basename(repo)}`), placeholder: t('选一个议题或拉取请求，为它新建独立工作目录并开一个对话', 'Choose an issue or pull request to get a separate worktree and a conversation'), items,
      onButton: v => void vscode.env.openExternal(vscode.Uri.parse(v.kind === 'issue' ? v.issue.url : v.pr.url)),
    });
    if (!task) { return; }
    const auto = await pickMode(t('GitHub 任务', 'Assign from GitHub'));
    if (auto === undefined) { return; }
    const tool = deps.activeTool();

    try {
      if (task.kind === 'issue') {
        const { number: n, title, url } = task.issue;
        const [slug] = await planSlugs(repo, [title], `issue-${n}-`);
        const cwd = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: t(`正在新建独立工作目录：${slug}`, `Creating separate worktree: ${slug}`) },
          () => addTaskWorktree(repo, slug));
        showSetupResult([await setUpWorktree(repo, cwd)]);
        deps.startSession({
          tool, cwd, auto, title: slug,
          prompt: t(`处理 GitHub 议题 #${n}：${title}\n${url}\n先读议题内容（gh issue view ${n}），再动手。`, `Work on GitHub issue #${n}: ${title}\n${url}\nRead the issue first (gh issue view ${n}), then start.`),
        });
      } else {
        const { number: n, title, url, headRefName } = task.pr;
        const res = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: t(`正在准备分支 ${headRefName}`, `Preparing branch ${headRefName}`) },
          () => addBranchWorktree(repo, headRefName, headRefName));
        if (res.reused) { void vscode.window.showInformationMessage(t(`分支 ${headRefName} 已有工作目录，直接使用：${res.path}`, `Branch ${headRefName} already has a worktree. Using it: ${res.path}`)); }
        else { showSetupResult([await setUpWorktree(repo, res.path)]); }
        deps.startSession({
          tool, cwd: res.path, auto, title: `pr-${n}`,
          prompt: t(`审查并继续这个拉取请求 #${n}：${title}\n${url}`, `Review and continue this pull request #${n}: ${title}\n${url}`),
        });
      }
    } catch (e) {
      void vscode.window.showErrorMessage(t(`没有开始：${(e as Error).message}`, `Not started: ${(e as Error).message}`));
    }
  }

  // ----- 3. automations -----

  const load = () => state.get<Automation[]>(KEY_AUTOMATIONS, []);
  const save = (list: Automation[]) => state.update(KEY_AUTOMATIONS, list);

  async function patch(id: string, change: (a: Automation) => void): Promise<void> {
    const list = load();
    const a = list.find(x => x.id === id);
    if (a) { change(a); await save(list); }
  }

  function start(a: Automation): void {
    if (!isDir(a.cwd)) {
      void vscode.window.showWarningMessage(t(`定时任务“${a.name}”没有运行：文件夹不存在 ${a.cwd}`, `Scheduled task "${a.name}" did not run: folder not found ${a.cwd}`));
      return;
    }
    deps.startSession({ tool: a.tool, cwd: a.cwd, auto: a.auto, prompt: a.prompt, title: a.name });
  }

  const lockDir = path.join(context.globalStorageUri.fsPath, 'automation-locks');

  /** True for exactly one window per slot: creating the lock file is atomic across processes. */
  function claim(id: string, slot: number): boolean {
    try {
      fs.mkdirSync(lockDir, { recursive: true });
      for (const f of fs.readdirSync(lockDir)) {
        const p = path.join(lockDir, f);
        try { if (Date.now() - fs.statSync(p).mtimeMs > 86400000) { fs.unlinkSync(p); } } catch { /* another window removed it */ }
      }
      fs.closeSync(fs.openSync(path.join(lockDir, `${id}-${slot}.lock`), 'wx'));
      return true;
    } catch { return false; }
  }

  let ticking = false;
  async function tick(): Promise<void> {
    if (ticking) { return; }
    ticking = true;
    try {
      const now = new Date();
      for (const seen of load()) {
        const slot = dueSlot(seen, now);
        if (!slot) { continue; }
        // The focused window runs the slot at once. Other windows wait one minute, so they
        // only take over when no window has focus.
        if (!vscode.window.state.focused && now.getTime() - slot.getTime() < 60000) { continue; }
        const fresh = load().find(x => x.id === seen.id);
        if (!fresh || !dueSlot(fresh, now)) { continue; }
        if (!claim(fresh.id, slot.getTime())) {
          await patch(fresh.id, a => { a.lastRun = Math.max(a.lastRun ?? 0, slot.getTime()); });
          continue;
        }
        await patch(fresh.id, a => { a.lastRun = Date.now(); });
        start(fresh);
      }
    } finally { ticking = false; }
  }

  async function editAutomation(old?: Automation): Promise<Automation | undefined> {
    const title = old ? t(`编辑定时任务：${old.name}`, `Edit scheduled task: ${old.name}`) : t('新建定时任务', 'New scheduled task');
    const name = (await vscode.window.showInputBox({
      title, prompt: t('名称', 'Name'), value: old?.name, ignoreFocusOut: true,
      validateInput: v => v.trim() ? undefined : t('请输入名称', 'Enter a name'),
    }))?.trim();
    if (!name) { return undefined; }
    const prompt = (await vscode.window.showInputBox({
      title, prompt: t('到时间后发给 AI 的第一条消息', 'First message to send to the AI when it is time'), value: old?.prompt, ignoreFocusOut: true,
      validateInput: v => v.trim() ? undefined : t('请输入消息内容', 'Enter a message'),
    }))?.trim();
    if (!prompt) { return undefined; }

    const dirs = [...(old ? [old.cwd] : []), ...workspaceDirs().filter(d => !old || !samePath(d, old.cwd))];
    const dirItems: Item<string>[] = dirs.map(d => ({ label: `$(folder) ${path.basename(d)}`, description: tildify(d), value: d }));
    dirItems.push({ label: t('$(folder-opened) 选择其他文件夹…', '$(folder-opened) Choose another folder…'), value: '' });
    let cwd = await pick({ title, placeholder: t('在哪个文件夹运行', 'Which folder to run in'), items: dirItems, isDefault: v => v === old?.cwd });
    if (cwd === undefined) { return undefined; }
    if (!cwd) { cwd = await browseFolder(); }
    if (!cwd) { return undefined; }

    const tool = await pickTool(title, old?.tool ?? deps.activeTool());
    if (!tool) { return undefined; }
    const auto = await pickMode(title, old?.auto ?? false);
    if (auto === undefined) { return undefined; }

    const kind = await pick<Schedule['kind']>({
      title, placeholder: t('多久运行一次', 'How often to run'),
      items: [
        { label: t('$(calendar) 每天', '$(calendar) Every day'), value: 'daily' },
        { label: t('$(calendar) 周一到周五', '$(calendar) Monday to Friday'), value: 'weekdays' },
        { label: t('$(calendar) 每周一次', '$(calendar) Once a week'), value: 'weekly' },
      ],
      isDefault: v => v === (old?.schedule.kind ?? 'daily'),
    });
    if (!kind) { return undefined; }
    let weekday: number | undefined;
    if (kind === 'weekly') {
      weekday = await pick<number>({
        title, placeholder: t('每周哪一天', 'Which day of the week'),
        items: [1, 2, 3, 4, 5, 6, 0].map(d => ({ label: WEEKDAYS[d], value: d })),
        isDefault: v => v === (old?.schedule.weekday ?? 1),
      });
      if (weekday === undefined) { return undefined; }
    }
    const raw = await vscode.window.showInputBox({
      title, prompt: t('几点运行。24 小时制，格式 HH:MM', 'What time to run. 24-hour clock, HH:MM'), value: old?.schedule.time ?? '09:00', ignoreFocusOut: true,
      validateInput: v => parseTime(v) ? undefined : t('请按 HH:MM 填写，例如 09:00 或 18:30', 'Use HH:MM, for example 09:00 or 18:30'),
    });
    const at = raw === undefined ? undefined : parseTime(raw);
    if (!at) { return undefined; }
    const time = `${String(at.h).padStart(2, '0')}:${String(at.m).padStart(2, '0')}`;

    return {
      id: old?.id ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      name, tool, cwd, prompt, auto,
      schedule: kind === 'weekly' ? { kind, time, weekday } : { kind, time },
      enabled: old?.enabled ?? true,
      lastRun: old?.lastRun,
      armedAt: Date.now(),
    };
  }

  async function cmdAutomations(): Promise<void> {
    for (;;) {
      const list = load();
      const now = new Date();
      const items: Item<string>[] = [{ label: t('$(add) 新建定时任务…', '$(add) New scheduled task…'), value: '' }];
      if (list.length) { items.push({ label: t('已有的定时任务', 'Scheduled tasks'), kind: vscode.QuickPickItemKind.Separator }); }
      for (const a of list) {
        items.push({
          label: `$(${a.enabled ? 'clock' : 'circle-slash'}) ${a.name}`,
          description: `${describeSchedule(a.schedule)} · ${TOOL_NAME[a.tool]}${a.auto ? t(' · 自动', ' · auto') : ''} · ${tildify(a.cwd)}`,
          detail: (a.enabled ? t(`下次运行：${formatWhen(nextRun(a.schedule, now), now)}`, `Next run: ${formatWhen(nextRun(a.schedule, now), now)}`) : t('已停用', 'Disabled'))
            + (a.lastRun ? t(` · 上次运行：${formatWhen(new Date(a.lastRun), now)}`, ` · Last run: ${formatWhen(new Date(a.lastRun), now)}`) : ''),
          value: a.id,
        });
      }
      const id = await pick({ title: t('定时任务', 'Scheduled work'), placeholder: t('只在 VS Code 打开时运行。错过的时间不补跑', 'Runs only while VS Code is open. Missed runs are skipped'), items });
      if (id === undefined) { return; }
      if (!id) {
        const created = await editAutomation();
        if (created) { await save([...load(), created]); }
        continue;
      }
      const a = list.find(x => x.id === id);
      if (!a) { continue; }
      type Action = 'run' | 'toggle' | 'edit' | 'delete';
      const action = await pick<Action>({
        title: a.name, placeholder: a.prompt,
        items: [
          { label: t('$(play) 立即运行', '$(play) Run now'), value: 'run' },
          { label: a.enabled ? t('$(circle-slash) 停用', '$(circle-slash) Disable') : t('$(check) 启用', '$(check) Enable'), value: 'toggle' },
          { label: t('$(edit) 编辑', '$(edit) Edit'), value: 'edit' },
          { label: t('$(trash) 删除', '$(trash) Delete'), value: 'delete' },
        ],
      });
      if (!action) { continue; }
      if (action === 'run') {
        start(a);
        return;
      } else if (action === 'toggle') {
        await patch(a.id, x => { x.enabled = !x.enabled; x.armedAt = Date.now(); });
      } else if (action === 'edit') {
        const edited = await editAutomation(a);
        if (edited) { await save(load().map(x => x.id === a.id ? edited : x)); }
      } else {
        const ok = t('删除', 'Delete');
        const choice = await vscode.window.showWarningMessage(
          t(`删除定时任务“${a.name}”？`, `Delete scheduled task "${a.name}"?`), { modal: true, detail: t('删除后不能恢复。已经开始的对话不受影响。', 'This cannot be undone. Conversations already started are not affected.') }, ok);
        if (choice === ok) { await save(load().filter(x => x.id !== a.id)); }
      }
    }
  }

  const timer = setInterval(() => void tick().catch(() => undefined), TICK_MS);
  const guard = (fn: () => Promise<void>) => () => fn().catch(e =>
    void vscode.window.showErrorMessage(t(`操作失败：${(e as Error).message}`, `Failed: ${(e as Error).message}`)));
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand('claude-sessions.dispatch', guard(cmdDispatch)),
    vscode.commands.registerCommand('claude-sessions.githubTasks', guard(cmdGithubTasks)),
    vscode.commands.registerCommand('claude-sessions.automations', guard(cmdAutomations)),
  );
}
