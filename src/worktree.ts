import * as vscode from 'vscode';
import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Tool } from './sessionStore';
import { cwdOf } from './terminalSession';
import { t } from './i18n';

/** "1 file", "3 files": English counts. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// Pure helpers (no vscode API). Unit-tested against scratch repos.
// ---------------------------------------------------------------------------

export interface WorktreeEntry {
  path: string;
  head?: string;
  /** Short branch name; absent for bare and detached worktrees. */
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  /** Git reports the folder as missing. */
  prunable: boolean;
}

export interface WorktreeSummary {
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  noCommits: boolean;
  /** Number of `git status` entries (modified, staged, untracked). */
  dirty: number;
  upstream?: string;
  /** The ref `ahead` and `behind` are measured against. */
  compareTo?: string;
  ahead?: number;
  behind?: number;
  /** Committer time of HEAD, epoch seconds. */
  lastCommit?: number;
}

export interface RemovalRisks {
  /** Uncommitted entries. Git refuses to remove the worktree while any exist. */
  dirty: string[];
  /** Ignored files and folders that removal deletes for good. */
  ignored: string[];
  /** Commits on the branch that are not on its upstream or on the main branch. */
  unpushed?: { count: number; ref: string; hasUpstream: boolean };
  /** Detached HEAD commits that no branch, tag or remote ref contains. */
  orphan?: { count: number; head: string };
}

function git(cwd: string, args: string[], timeout = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout, maxBuffer: 16 << 20, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String(stderr || err.message).trim())); }
      else { resolve(String(stdout)); }
    });
  });
}

function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  return git(cwd, args).then(s => s.trim(), () => undefined);
}

function real(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function samePath(a: string, b: string): boolean {
  const x = real(a), y = real(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(real(parent), real(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Parse `git worktree list --porcelain`, with or without `-z`. */
export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const lines = porcelain.includes('\0') ? porcelain.split('\0') : porcelain.split(/\r?\n/);
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | undefined;
  for (const line of lines) {
    if (!line) { continue; }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const value = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      cur = { path: path.resolve(value), bare: false, detached: false, locked: false, prunable: false };
      out.push(cur);
    } else if (!cur) {
      continue;
    } else if (key === 'HEAD') {
      cur.head = value;
    } else if (key === 'branch') {
      cur.branch = value.replace(/^refs\/heads\//, '');
    } else if (key === 'bare') {
      cur.bare = true;
    } else if (key === 'detached') {
      cur.detached = true;
    } else if (key === 'locked') {
      cur.locked = true;
    } else if (key === 'prunable') {
      cur.prunable = true;
    }
  }
  return out;
}

/** ASCII slug for branch and folder names. Returns '' when nothing usable remains (e.g. CJK only). */
export function slugify(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

/** Fallback name such as `task-1221-1530`. */
export function datedSlug(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `task-${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

/** Error text for an unusable branch name, or undefined when it is fine. */
export function branchNameError(name: string): string | undefined {
  if (!name) { return t('请输入分支名', 'Enter a branch name'); }
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(name)) {
    return t('只能用英文字母、数字、点、下划线、连字符和斜杠，并以字母或数字开头', 'Use only English letters, digits, dots, underscores, hyphens and slashes, starting with a letter or digit');
  }
  if (/\.\.|\/\/|\/\.|\.lock(\/|$)|[\/.]$/.test(name)) { return t('分支名格式不合法', 'This is not a valid branch name'); }
  return undefined;
}

export async function listWorktrees(cwd: string): Promise<WorktreeEntry[]> {
  let out: string;
  try { out = await git(cwd, ['worktree', 'list', '--porcelain', '-z']); }
  catch { out = await git(cwd, ['worktree', 'list', '--porcelain']); } // git older than 2.36
  return parseWorktreeList(out);
}

/** Top folder of the worktree that contains `cwd`. Undefined outside a repo and inside a bare repo. */
export async function repoRoot(cwd: string): Promise<string | undefined> {
  const out = await tryGit(cwd, ['rev-parse', '--show-toplevel']);
  return out ? path.resolve(out) : undefined;
}

/** Path of the main worktree (the bare repo folder for a bare repo). Undefined outside a repo. */
export async function mainWorktree(cwd: string): Promise<string | undefined> {
  try { return (await listWorktrees(cwd))[0]?.path; } catch { return undefined; }
}

async function mainRef(main: string): Promise<string | undefined> {
  return await tryGit(main, ['symbolic-ref', '--short', '-q', 'HEAD'])
    || await tryGit(main, ['rev-parse', '-q', '--verify', 'HEAD']);
}

export async function worktreeSummary(dir: string): Promise<WorktreeSummary> {
  const status = await git(dir, ['status', '--porcelain=v2', '--branch']);
  const s: WorktreeSummary = { path: dir, detached: false, noCommits: false, dirty: 0 };
  for (const line of status.split(/\r?\n/)) {
    if (!line) { continue; }
    if (!line.startsWith('# ')) { s.dirty++; continue; }
    const [, key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'branch.oid') {
      if (value === '(initial)') { s.noCommits = true; } else { s.head = value; }
    } else if (key === 'branch.head') {
      if (value === '(detached)') { s.detached = true; } else { s.branch = value; }
    } else if (key === 'branch.upstream') {
      s.upstream = value;
    } else if (key === 'branch.ab') {
      const m = /^\+(\d+) -(\d+)$/.exec(value);
      if (m) { s.ahead = Number(m[1]); s.behind = Number(m[2]); s.compareTo = s.upstream; }
    }
  }
  if (s.noCommits) { return s; }
  if (s.ahead === undefined) {
    // No usable upstream: compare with the branch of the main worktree.
    const main = await mainWorktree(dir);
    const ref = main && !samePath(main, dir) ? await mainRef(main) : undefined;
    const counts = ref ? await tryGit(dir, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]) : undefined;
    const m = counts ? /^(\d+)\s+(\d+)$/.exec(counts) : null;
    if (m && ref) { s.behind = Number(m[1]); s.ahead = Number(m[2]); s.compareTo = ref; }
  }
  const ct = await tryGit(dir, ['log', '-1', '--format=%ct']);
  if (ct && /^\d+$/.test(ct)) { s.lastCommit = Number(ct); }
  return s;
}

/** What removing this worktree's folder would lose or leave unpushed. */
export async function removalRisks(dir: string): Promise<RemovalRisks> {
  const out = await git(dir, ['status', '--porcelain', '--ignored', '-z']);
  const risks: RemovalRisks = { dirty: [], ignored: [] };
  const tokens = out.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (line.length < 4) { continue; }
    const file = line.slice(3);
    // A rename or copy entry is followed by its original path.
    if (/[RC]/.test(line.slice(0, 2))) { i++; }
    if (!line.startsWith('!!')) { risks.dirty.push(file); continue; }
    // Deleting a symlink (e.g. a linked node_modules) loses nothing.
    let link = false;
    try { link = fs.lstatSync(path.join(dir, file.replace(/\/$/, ''))).isSymbolicLink(); } catch { /* list it */ }
    if (!link) { risks.ignored.push(file); }
  }
  const s = await worktreeSummary(dir);
  if (s.noCommits) { return risks; }
  if (s.detached) {
    const n = await tryGit(dir, ['rev-list', '--count', 'HEAD', '--not', '--branches', '--tags', '--remotes']);
    if (n && Number(n) > 0 && s.head) { risks.orphan = { count: Number(n), head: s.head }; }
  } else if (s.ahead && s.compareTo) {
    risks.unpushed = { count: s.ahead, ref: s.compareTo, hasUpstream: s.compareTo === s.upstream };
  }
  return risks;
}

/** Sibling folder `<repoParent>/<repoName>-<slug>` for a new worktree. */
export function worktreePathFor(repo: string, branch: string): string {
  const name = path.basename(repo).replace(/\.git$/, '') || 'repo';
  return path.join(path.dirname(repo), `${name}-${branch.replace(/[\/\\]+/g, '-')}`);
}

// ----- new-folder setup: copy local files git ignores, then run the user's setup command -----

export interface SetupReport {
  copied: string[];
  skipped: { path: string; reason: string }[];
  command?: { ran: string; ok: boolean; output: string };
}

/** Used when the repo has no `.worktreeinclude`. Root level only. */
const DEFAULT_INCLUDE = [
  '/.env', '/.env.*', '!/.env.example', '!/.env.sample', '/.envrc', '/.npmrc',
  '/.claude/settings.local.json', '/local.properties',
];
const COPY_MAX_FILES = 200;
const COPY_MAX_TOTAL = 50 << 20;
const COPY_MAX_FILE = 10 << 20;
const COPY_MAX_SKIPPED_LISTED = 300;
const WALK_MAX_ENTRIES = 50000;
const SETUP_TIMEOUT_MS = 5 * 60 * 1000;
const SETUP_MAX_OUTPUT = 64 << 10;

interface IncludeRule { negated: boolean; deep: boolean; segs: string[]; re: RegExp }

function segRegex(seg: string): string {
  let out = '';
  for (const ch of seg) {
    if (ch === '*') { out += '[^/]*'; }
    else if (ch === '?') { out += '[^/]'; }
    else { out += ch.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'); }
  }
  return out;
}

/**
 * Lines of `.worktreeinclude`, gitignore style: `#` comments, a leading `!` excludes, the last
 * matching line wins. `*` and `?` stay inside one path segment, `**` crosses folders. A line
 * without `/` matches at any depth. A line that matches a folder covers everything inside it.
 */
function parseIncludeRules(text: string): IncludeRule[] {
  const rules: IncludeRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) { continue; }
    const negated = line.startsWith('!');
    if (negated) { line = line.slice(1).trim(); }
    line = line.replace(/\\/g, '/').replace(/^\.\//, '');
    const anchored = line.replace(/\/+$/, '').includes('/');
    const segs = line.split('/').filter(Boolean);
    if (!segs.length || segs.includes('..')) { continue; }
    let body = '';
    segs.forEach((seg, i) => {
      const last = i === segs.length - 1;
      if (seg === '**') { body += last ? '.*' : '(?:[^/]+/)*'; }
      else { body += segRegex(seg) + (last ? '' : '/'); }
    });
    rules.push({
      negated, segs, deep: !anchored || segs.includes('**'),
      re: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}(?:/.*)?$`),
    });
  }
  return rules;
}

function isIncluded(rules: IncludeRule[], rel: string): boolean {
  let on = false;
  for (const r of rules) { if (r.re.test(rel)) { on = !r.negated; } }
  return on;
}

/** Whether folder `rel` can hold a file that some include line matches. */
function mayContain(rules: IncludeRule[], rel: string): boolean {
  const parts = rel.split('/');
  return rules.some(r => !r.negated && (r.deep || r.re.test(rel)
    || (parts.length < r.segs.length && parts.every((p, i) => new RegExp(`^${segRegex(r.segs[i])}$`).test(p)))));
}

/** Files of `mainDir` that the include lines select. Never enters `.git`, `node_modules` or a linked folder. */
async function collectCandidates(mainDir: string, rules: IncludeRule[], report: SetupReport): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  const walk = async (rel: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(path.join(mainDir, rel), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') { continue; }
      if (++visited > WALK_MAX_ENTRIES) { return; }
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (mayContain(rules, child)) { await walk(child); }
      } else if (isIncluded(rules, child)) {
        found.push(child);
      }
    }
  };
  await walk('');
  if (visited > WALK_MAX_ENTRIES) {
    report.skipped.push({ path: '.', reason: t(`文件太多，只检查了前 ${WALK_MAX_ENTRIES} 项`, `too many files, only the first ${WALK_MAX_ENTRIES} entries were checked`) });
  }
  return found;
}

/** The subset of `rels` that git tracks. Throws when git cannot answer. */
async function trackedAmong(mainDir: string, rels: string[]): Promise<Set<string>> {
  const tracked = new Set<string>();
  for (let i = 0; i < rels.length; i += 100) {
    const out = await git(mainDir, ['--literal-pathspecs', 'ls-files', '-z', '--', ...rels.slice(i, i + 100)], 60000);
    for (const f of out.split('\0')) { if (f) { tracked.add(f); } }
  }
  return tracked;
}

async function copyLocalFiles(mainDir: string, newDir: string, report: SetupReport): Promise<void> {
  let unlisted = 0;
  const skip = (p: string, reason: string) => {
    if (report.skipped.length < COPY_MAX_SKIPPED_LISTED) { report.skipped.push({ path: p, reason }); } else { unlisted++; }
  };
  if (samePath(mainDir, newDir)) { return; }
  let rules: IncludeRule[];
  try { rules = parseIncludeRules(await fs.promises.readFile(path.join(mainDir, '.worktreeinclude'), 'utf8')); }
  catch { rules = parseIncludeRules(DEFAULT_INCLUDE.join('\n')); }
  const found = await collectCandidates(mainDir, rules, report);
  if (!found.length) { return; }
  let tracked: Set<string>;
  try { tracked = await trackedAmong(mainDir, found); }
  catch (e) {
    skip('.', t(`读不到 git 的文件清单，没有复制：${(e as Error).message.split('\n')[0]}`, `could not read the git file list, nothing copied: ${(e as Error).message.split('\n')[0]}`));
    return;
  }
  const mainReal = real(mainDir);
  const newReal = real(newDir);
  const within = (p: string, root: string) => {
    const rel = path.relative(root, p);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  let total = 0;
  for (const rel of found) {
    if (tracked.has(rel)) { continue; } // git already checked it out (or the branch removed it on purpose)
    const src = path.join(mainDir, rel);
    const dst = path.join(newDir, rel);
    try {
      const st = await fs.promises.lstat(src);
      let size = st.size;
      let mode = st.mode;
      if (st.isSymbolicLink()) {
        const target = await fs.promises.realpath(src);
        if (!within(target, mainReal)) { skip(rel, t('是链接，指向这个仓库文件夹以外', 'is a link that points outside this repository folder')); continue; }
        if (path.relative(mainReal, target).split(path.sep).includes('.git')) { skip(rel, t('是链接，指向 .git 里面', 'is a link that points inside .git')); continue; }
        const ts = await fs.promises.stat(target);
        if (!ts.isFile()) { skip(rel, t('是指向文件夹的链接', 'is a link to a folder')); continue; }
        size = ts.size;
        mode = ts.mode;
      } else if (!st.isFile()) {
        skip(rel, t('不是普通文件', 'is not a regular file'));
        continue;
      }
      if (await fs.promises.lstat(dst).then(() => true, () => false)) { skip(rel, t('新目录里已有同名文件', 'the new folder already has a file with this name')); continue; }
      if (size > COPY_MAX_FILE) { skip(rel, t('超过单个文件 10 MB 的上限', 'over the 10 MB limit per file')); continue; }
      if (report.copied.length >= COPY_MAX_FILES) { skip(rel, t(`超过 ${COPY_MAX_FILES} 个文件的上限`, `over the limit of ${COPY_MAX_FILES} files`)); continue; }
      if (total + size > COPY_MAX_TOTAL) { skip(rel, t('超过总共 50 MB 的上限', 'over the 50 MB total limit')); continue; }
      // A tracked link inside the new folder must not lead the copy outside it.
      let anchor = path.dirname(dst);
      while (!fs.existsSync(anchor) && path.dirname(anchor) !== anchor) { anchor = path.dirname(anchor); }
      if (!within(real(anchor), newReal)) { skip(rel, t('目标位置在新目录以外', 'the destination is outside the new folder')); continue; }
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') { await fs.promises.chmod(dst, mode & 0o7777); }
      total += size;
      report.copied.push(rel);
    } catch (e) {
      skip(rel, (e as NodeJS.ErrnoException).code === 'EEXIST' ? t('新目录里已有同名文件', 'the new folder already has a file with this name') : t(`复制失败：${(e as Error).message}`, `copy failed: ${(e as Error).message}`));
    }
  }
  if (unlisted) { report.skipped.push({ path: '.', reason: t(`还有 ${unlisted} 个文件没有复制，没有逐个列出`, `${plural(unlisted, 'more file')} not copied and not listed here`) }); }
}

function runSetupCommand(
  cmd: string, mainDir: string, newDir: string, signal: AbortSignal | undefined, timeoutMs: number,
): Promise<NonNullable<SetupReport['command']>> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve({ ran: cmd, ok: false, output: t('[已取消，没有运行]', '[cancelled, not run]') }); return; }
    const win = process.platform === 'win32';
    const shell = win ? (process.env.ComSpec || 'cmd.exe') : fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
    const child = spawn(shell, win ? ['/d', '/s', '/c', `"${cmd}"`] : ['-lc', cmd], {
      cwd: newDir, windowsHide: true, detached: !win, windowsVerbatimArguments: win,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CSM_MAIN_DIR: mainDir, CSM_WORKTREE_DIR: newDir },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    let note = '';
    let done = false;
    const keep = (b: Buffer) => {
      chunks.push(b);
      size += b.length;
      while (size > SETUP_MAX_OUTPUT) {
        const over = size - SETUP_MAX_OUTPUT;
        cut = true;
        if (chunks[0].length <= over) { size -= chunks[0].length; chunks.shift(); }
        else { chunks[0] = chunks[0].subarray(over); size -= over; }
      }
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const finish = (ok: boolean, extra?: string) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      let output = (cut ? t('…（输出超过 64 KB，只保留最后一段）\n', '… (output was over 64 KB, only the end is kept)\n') : '') + Buffer.concat(chunks).toString('utf8');
      const tail = note || extra;
      if (tail) { output += `${output && !output.endsWith('\n') ? '\n' : ''}[${tail}]`; }
      resolve({ ran: cmd, ok: ok && !note, output });
    };
    const kill = () => {
      const pid = child.pid;
      try {
        if (!pid) { child.kill(); }
        else if (win) { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined); }
        else {
          process.kill(-pid, 'SIGTERM'); // the whole process group: the shell and what it started
          setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }, 2000);
        }
      } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
      setTimeout(() => finish(false), 4000); // a process that keeps the pipes open must not hang the caller
    };
    const limit = timeoutMs >= 60000 ? t(`${Math.round(timeoutMs / 60000)} 分钟`, `${Math.round(timeoutMs / 60000)} min`) : t(`${Math.ceil(timeoutMs / 1000)} 秒`, `${Math.ceil(timeoutMs / 1000)} s`);
    const timer = setTimeout(() => { note = t(`超过 ${limit}，已停止`, `stopped after ${limit}`); kill(); }, timeoutMs);
    const onAbort = () => { note = t('已取消，命令已停止', 'cancelled, command stopped'); kill(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', e => finish(false, t(`命令没有启动：${e.message}`, `the command did not start: ${e.message}`)));
    child.on('close', (code, sig) => finish(code === 0, code === 0 ? undefined : sig ? t(`被信号 ${sig} 终止`, `ended by signal ${sig}`) : t(`退出码 ${code}`, `exit code ${code}`)));
  });
}

/**
 * Make a freshly created worktree usable: copy the local files git ignores (`.worktreeinclude`,
 * or a short default list) from the main folder, then run the setup command. Never overwrites.
 */
export async function prepareWorktree(
  mainDir: string, newDir: string,
  opts: { setupCommand?: string; signal?: AbortSignal; /** For tests. Default 5 minutes. */ timeoutMs?: number } = {},
): Promise<SetupReport> {
  const report: SetupReport = { copied: [], skipped: [] };
  await copyLocalFiles(mainDir, newDir, report);
  const cmd = opts.setupCommand?.trim();
  if (cmd) { report.command = await runSetupCommand(cmd, mainDir, newDir, opts.signal, opts.timeoutMs ?? SETUP_TIMEOUT_MS); }
  return report;
}

// ---------------------------------------------------------------------------
// VS Code commands
// ---------------------------------------------------------------------------

const CMD_SETUP_LOG = 'claude-sessions.showSetupLog';
let setupChannel: vscode.OutputChannel | undefined;
let setupStatus: vscode.StatusBarItem | undefined;
let setupStatusTimer: ReturnType<typeof setTimeout> | undefined;

function setupLog(): vscode.OutputChannel {
  if (!setupChannel) { setupChannel = vscode.window.createOutputChannel('Session Manager'); }
  return setupChannel;
}

/**
 * Prepare a new folder (see `prepareWorktree`) with the user's setting, and write the details to the
 * "Session Manager" output channel. Never throws: a failed setup must not block the conversation.
 * With `token` the caller already shows progress; without it the setup command gets its own.
 */
export async function setUpWorktree(mainDir: string, newDir: string, token?: vscode.CancellationToken): Promise<SetupReport> {
  let report: SetupReport;
  try {
    const setupCommand = vscode.workspace.getConfiguration('claudeSessionManager', vscode.Uri.file(mainDir))
      .get<string>('worktreeSetupCommand', '').trim();
    const run = (t?: vscode.CancellationToken) => {
      const ac = new AbortController();
      if (t?.isCancellationRequested) { ac.abort(); }
      const sub = t?.onCancellationRequested(() => ac.abort());
      return prepareWorktree(mainDir, newDir, { setupCommand, signal: ac.signal }).finally(() => sub?.dispose());
    };
    report = token || !setupCommand ? await run(token) : await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t(`正在运行初始化命令：${path.basename(newDir)}`, `Running setup command: ${path.basename(newDir)}`), cancellable: true },
      (_progress, t) => run(t));
  } catch (e) {
    report = { copied: [], skipped: [{ path: '.', reason: t(`准备新目录时出错：${(e as Error).message}`, `error while preparing the new folder: ${(e as Error).message}`) }] };
  }
  const log = setupLog();
  log.appendLine(t(`[${new Date().toLocaleString()}] 准备独立工作目录 ${newDir}（原文件夹 ${mainDir}）`, `[${new Date().toLocaleString()}] Preparing separate worktree ${newDir} (original folder ${mainDir})`));
  log.appendLine(report.copied.length ? t(`已复制 ${report.copied.length} 个本地配置文件：`, `Copied ${plural(report.copied.length, 'local config file')}:`) : t('没有复制本地配置文件。', 'No local config files copied.'));
  for (const f of report.copied) { log.appendLine(`  ${f}`); }
  if (report.skipped.length) {
    log.appendLine(t(`没有复制 ${report.skipped.length} 项：`, `Not copied (${report.skipped.length}):`));
    for (const s of report.skipped) { log.appendLine(t(`  ${s.path}：${s.reason}`, `  ${s.path}: ${s.reason}`)); }
  }
  if (report.command) {
    log.appendLine(t(`初始化命令${report.command.ok ? '成功' : '失败'}：${report.command.ran}`,
      `Setup command ${report.command.ok ? 'succeeded' : 'failed'}: ${report.command.ran}`));
    if (report.command.output) { log.appendLine(report.command.output); }
  }
  log.appendLine('');
  return report;
}

/** One status-bar message for the new folders just prepared. Clicking it opens the details. */
export function showSetupResult(reports: SetupReport[]): void {
  const copied = reports.reduce((n, r) => n + r.copied.length, 0);
  const skipped = reports.reduce((n, r) => n + r.skipped.length, 0);
  const ran = reports.filter(r => r.command).length;
  const failed = reports.filter(r => r.command && !r.command.ok).length;
  const parts: string[] = [];
  if (copied) { parts.push(t(`已复制 ${copied} 个本地配置文件`, `Copied ${plural(copied, 'local config file')}`)); }
  if (failed) { parts.push(t('初始化命令失败，已继续', 'Setup command failed, continued anyway')); } else if (ran) { parts.push(t('初始化命令已完成', 'Setup command finished')); }
  if (skipped) { parts.push(t(`${skipped} 个文件没有复制`, `${plural(skipped, 'file')} not copied`)); }
  if (!parts.length) { return; }
  if (!setupStatus) { setupStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left); }
  const item = setupStatus;
  item.text = `${failed ? '$(warning)' : '$(check)'} ${parts.join(t('，', ' · '))}`;
  item.tooltip = t('点这里看详情', 'Click for details');
  item.command = CMD_SETUP_LOG;
  item.show();
  if (setupStatusTimer) { clearTimeout(setupStatusTimer); }
  setupStatusTimer = setTimeout(() => item.hide(), failed ? 30000 : 12000);
}

const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const KEY_LAST_TOOL = 'worktree.lastTool';
const KEY_MRU = 'worktree.recentCwds';
const KEY_LAST_CWD = 'worktree.lastCwd';
const KEY_LAST_AUTO = 'worktree.lastAuto';
const KEY_LINK_MODULES = 'worktree.linkNodeModules';
const MRU_MAX = 12;
const HOME_NOTE = t('主目录本身是 git 仓库，不能在主目录新建独立工作目录。请选其他文件夹', 'Your home folder is itself a git repository, so a separate worktree cannot be created there. Choose another folder');

interface Deps {
  activeTool(): Tool;
  /** start a brand-new CLI session in `cwd`; `prompt` is typed as the first message if given */
  startSession(opts: { tool: Tool; cwd: string; auto: boolean; prompt?: string; title?: string }): void;
}

interface Target { cwd: string; prompt?: string; title?: string }
interface Item<T> extends vscode.QuickPickItem { value?: T }

function pick<T>(opts: {
  title: string; placeholder?: string; step?: number; total?: number;
  items: Item<T>[]; isDefault?: (v: T) => boolean;
}): Promise<T | undefined> {
  return new Promise(resolve => {
    const qp = vscode.window.createQuickPick<Item<T>>();
    qp.title = opts.title;
    qp.placeholder = opts.placeholder;
    qp.step = opts.step;
    qp.totalSteps = opts.total;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = opts.items;
    const def = opts.isDefault && opts.items.find(i => i.value !== undefined && opts.isDefault!(i.value));
    if (def) { qp.activeItems = [def]; }
    let done = false;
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

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isHome(p: string): boolean {
  return samePath(p, os.homedir());
}

function tildify(p: string): string {
  const home = os.homedir();
  return p === home ? '~' : p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p;
}

function ago(epochSeconds: number): string {
  const min = Math.max(0, Math.floor((Date.now() / 1000 - epochSeconds) / 60));
  if (min < 1) { return t('刚刚', 'now'); }
  if (min < 60) { return t(`${min} 分钟前`, `${min}m`); }
  if (min < 60 * 24) { return t(`${Math.floor(min / 60)} 小时前`, `${Math.floor(min / 60)}h`); }
  return t(`${Math.floor(min / 60 / 24)} 天前`, `${Math.floor(min / 60 / 24)}d`);
}

function describe(s: WorktreeSummary): string {
  if (s.noCommits) { return s.dirty ? t(`还没有提交 · ${s.dirty} 处未提交改动`, `No commits yet · ${plural(s.dirty, 'uncommitted change')}`) : t('还没有提交', 'No commits yet'); }
  const parts = [s.dirty ? t(`${s.dirty} 处未提交改动`, plural(s.dirty, 'uncommitted change')) : t('没有未提交改动', 'No uncommitted changes')];
  if (s.ahead !== undefined && s.behind !== undefined && s.compareTo) {
    const ref = /^[0-9a-f]{40}$/.test(s.compareTo) ? s.compareTo.slice(0, 7) : s.compareTo;
    parts.push(t(`领先 ${s.ahead} 落后 ${s.behind}（对比 ${ref}）`, `${s.ahead} ahead, ${s.behind} behind ${ref}`));
  }
  if (s.lastCommit) { parts.push(t(`最后提交 ${ago(s.lastCommit)}`, `last commit: ${ago(s.lastCommit)}`)); }
  return parts.join(' · ');
}

function workspaceDirs(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
}

export function activateWorktrees(context: vscode.ExtensionContext, deps: Deps): void {
  const state = context.globalState;

  function launch(tool: Tool, auto: boolean, t: Target, rememberMode = true): void {
    const mru = [t.cwd, ...state.get<string[]>(KEY_MRU, []).filter(p => p !== t.cwd)].slice(0, MRU_MAX);
    void state.update(KEY_MRU, mru);
    void state.update(KEY_LAST_CWD, t.cwd);
    if (rememberMode) { void state.update(KEY_LAST_AUTO, auto); }
    deps.startSession({ tool, cwd: t.cwd, auto, prompt: t.prompt, title: t.title });
  }

  async function browseFolder(): Promise<string | undefined> {
    const first = workspaceDirs()[0];
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: t('选这个文件夹', 'Choose this folder'),
      defaultUri: first ? vscode.Uri.file(path.dirname(first)) : undefined,
    });
    return picked?.[0]?.fsPath;
  }

  /** Main worktrees of the repos open in this window. The home directory repo is never offered. */
  async function windowRepos(): Promise<{ repos: string[]; homeSkipped: boolean }> {
    const repos: string[] = [];
    let homeSkipped = false;
    for (const dir of workspaceDirs()) {
      const root = await repoRoot(dir);
      const main = await mainWorktree(dir);
      if (!main) { continue; }
      if ((root && isHome(root)) || isHome(main)) { homeSkipped = true; continue; }
      if (!repos.some(r => samePath(r, main))) { repos.push(main); }
    }
    return { repos, homeSkipped };
  }

  async function pickRepo(title: string): Promise<{ repo: string } | { plain: string } | undefined> {
    const { repos, homeSkipped } = await windowRepos();
    if (repos.length === 1) { return { repo: repos[0] }; }
    const items: Item<string>[] = repos.map(r => ({
      label: `$(repo) ${path.basename(r)}`, description: tildify(r), value: r,
    }));
    items.push({ label: t('$(folder-opened) 选择其他文件夹…', '$(folder-opened) Choose another folder…'), value: '' });
    const placeholder = repos.length ? t('选仓库', 'Choose a repository')
      : homeSkipped ? HOME_NOTE : t('当前窗口没有 git 仓库。请选其他文件夹', 'This window has no git repository. Choose another folder');
    const picked = await pick({ title, placeholder, items });
    if (picked === undefined) { return undefined; }
    if (picked) { return { repo: picked }; }
    const dir = await browseFolder();
    if (!dir) { return undefined; }
    const main = await mainWorktree(dir);
    if (!main) { return { plain: dir }; }
    const root = await repoRoot(dir);
    if ((root && isHome(root)) || isHome(main)) {
      void vscode.window.showWarningMessage(HOME_NOTE);
      return undefined;
    }
    return { repo: main };
  }

  async function pickMode(title: string, step?: number, total?: number): Promise<boolean | undefined> {
    const last = state.get<boolean>(KEY_LAST_AUTO, false);
    return pick<boolean>({
      title, step, total, placeholder: t('选模式', 'Choose a mode'),
      items: [
        { label: t('$(comment-discussion) 普通', '$(comment-discussion) Normal'), description: t('每次操作前询问授权', 'Asks for approval before each action'), value: false },
        { label: t('$(zap) 自动（跳过授权）', '$(zap) Auto (skip approvals)'), description: t('不询问，直接执行', 'Runs without asking'), value: true },
      ],
      isDefault: v => v === last,
    });
  }

  async function maybeLinkNodeModules(repo: string, target: string): Promise<void> {
    const src = path.join(repo, 'node_modules');
    const dst = path.join(target, 'node_modules');
    try {
      if (!isDir(src) || fs.existsSync(dst)) { return; }
      const a = fs.readFileSync(path.join(repo, 'package.json'));
      const b = fs.readFileSync(path.join(target, 'package.json'));
      if (!a.equals(b)) { return; }
    } catch { return; }
    let answer = state.get<boolean>(KEY_LINK_MODULES);
    if (answer === undefined) {
      const yes = t('链接', 'Link');
      const no = t('不链接', 'Do not link');
      const choice = await vscode.window.showInformationMessage(
        t('原文件夹有 node_modules，两边 package.json 相同。把 node_modules 链接到新的独立工作目录？', 'The original folder has node_modules and both package.json files are the same. Link node_modules into the new separate worktree?'),
        { modal: true, detail: t('链接后两边共用同一份依赖，在任一边安装依赖都会改动这一份。这个选择会记住，以后不再询问。', 'Both folders will then share one copy of the dependencies, and installing in either one changes it. This choice is remembered and you will not be asked again.') },
        yes, no);
      if (!choice) { return; }
      answer = choice === yes;
      await state.update(KEY_LINK_MODULES, answer);
    }
    if (!answer) { return; }
    try {
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      // A pattern like `node_modules/` does not match a symlink. Ignore the link
      // locally so an agent cannot commit it and removal is not blocked by it.
      if (await tryGit(target, ['check-ignore', '-q', 'node_modules']) === undefined) {
        const common = await tryGit(target, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        if (common) {
          fs.mkdirSync(path.join(common, 'info'), { recursive: true });
          fs.appendFileSync(path.join(common, 'info', 'exclude'), '\nnode_modules\n');
        }
      }
    } catch (e) {
      void vscode.window.showWarningMessage(t(`没有链接 node_modules：${(e as Error).message}`, `node_modules was not linked: ${(e as Error).message}`));
    }
  }

  /** Ask for task, branch and base, then create (or reuse) a worktree of `repo`. */
  async function createWorktree(repo: string): Promise<Target | undefined> {
    const title = t(`新建独立工作目录：${path.basename(repo)}`, `New separate worktree: ${path.basename(repo)}`);
    const headSha = await tryGit(repo, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    if (!headSha) {
      const plain = t('直接在这个文件夹开对话', 'Start in this folder');
      const choice = await vscode.window.showWarningMessage(
        t(`${path.basename(repo)} 还没有提交，不能新建独立工作目录。`, `${path.basename(repo)} has no commits yet, so a separate worktree cannot be created.`), { modal: true }, plain);
      return choice === plain ? { cwd: repo } : undefined;
    }

    const task = await vscode.window.showInputBox({
      title: t(`${title}（1/3）`, `${title} (1/3)`),
      prompt: t('独立工作目录：新建一个分支和文件夹，不影响别的对话正在改的文件。先写任务内容，它会作为第一条消息发出，可以留空', 'A separate worktree is a new branch and folder, so files other conversations are editing are not affected. Describe the task; it is sent as the first message. You can leave it empty'),
      placeHolder: t('例如：fix login redirect', 'For example: fix login redirect'),
      ignoreFocusOut: true,
    });
    if (task === undefined) { return undefined; }
    const prompt = task.trim() || undefined;

    const branch = (await vscode.window.showInputBox({
      title: t(`${title}（2/3）`, `${title} (2/3)`),
      prompt: t(`分支名。文件夹建在 ${tildify(worktreePathFor(repo, '<分支名>'))}`,
        `Branch name. The folder goes in ${tildify(worktreePathFor(repo, '<branch>'))}`),
      value: slugify(task) || datedSlug(),
      validateInput: v => branchNameError(v.trim()),
      ignoreFocusOut: true,
    }))?.trim();
    if (!branch) { return undefined; }
    const target = worktreePathFor(repo, branch);
    const result: Target = { cwd: target, prompt, title: prompt ?? branch };

    const entries = await listWorktrees(repo);
    const existing = entries.find(e => e.branch === branch) ?? entries.find(e => samePath(e.path, target));
    if (existing) {
      const what = existing.branch === branch
        ? t(`分支 ${branch} 已经有工作目录：${existing.path}`, `Branch ${branch} already has a worktree: ${existing.path}`)
        : t(`文件夹 ${target} 已经是工作目录，${existing.branch ? `分支是 ${existing.branch}` : '不在任何分支上'}`,
          `Folder ${target} is already a worktree, ${existing.branch ? `on branch ${existing.branch}` : 'not on any branch'}`);
      if (existing.bare || existing.prunable || !isDir(existing.path)) {
        void vscode.window.showErrorMessage(t(`${what}。它的文件夹不可用，请换一个分支名。`, `${what}. Its folder is not usable. Choose another branch name.`));
        return undefined;
      }
      const reuse = t('用现有的工作目录', 'Use existing worktree');
      const choice = await vscode.window.showInformationMessage(what, { modal: true, detail: t('不会新建分支和文件夹。', 'No new branch or folder is created.') }, reuse);
      return choice === reuse ? { ...result, cwd: existing.path } : undefined;
    }
    if (fs.existsSync(target)) {
      void vscode.window.showErrorMessage(t(`文件夹已存在，但它不是这个仓库的工作目录：${target}。请换一个分支名。`, `The folder already exists but is not a worktree of this repository: ${target}. Choose another branch name.`));
      return undefined;
    }

    let args: string[];
    if (await tryGit(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])) {
      const use = t('用已有分支', 'Use existing branch');
      const choice = await vscode.window.showInformationMessage(
        t(`分支 ${branch} 已存在，还没有工作目录。`, `Branch ${branch} already exists and has no worktree yet.`),
        { modal: true, detail: t(`用这个分支在 ${target} 新建独立工作目录，不新建分支。`, `Creates a separate worktree for this branch at ${target}. No new branch is created.`) }, use);
      if (choice !== use) { return undefined; }
      args = ['worktree', 'add', target, branch];
    } else {
      const mainName = await tryGit(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
      const refs = (await tryGit(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes']) ?? '')
        .split(/\r?\n/).filter(r => r && !r.endsWith('/HEAD'));
      const items: Item<string>[] = [{
        label: t('$(target) 原文件夹现在的代码', '$(target) Current code in the original folder'),
        description: `${mainName ?? t('不在任何分支上', 'not on any branch')} @ ${headSha.slice(0, 7)}`,
        value: headSha,
      }, { label: t('其他分支', 'Other branches'), kind: vscode.QuickPickItemKind.Separator }];
      for (const r of refs) {
        const remote = r.startsWith('refs/remotes/');
        items.push({
          label: `$(${remote ? 'cloud' : 'git-branch'}) ${r.replace(/^refs\/(?:heads|remotes)\//, '')}`,
          value: r,
        });
      }
      const base = await pick({ title: t(`${title}（3/3）`, `${title} (3/3)`), placeholder: t(`新分支 ${branch} 从哪里开始`, `Where should the new branch ${branch} start`), items, isDefault: v => v === headSha });
      if (!base) { return undefined; }
      args = ['worktree', 'add', '--no-track', '-b', branch, target, base];
    }

    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: t(`正在新建独立工作目录：${path.basename(target)}`, `Creating separate worktree: ${path.basename(target)}`) },
        () => git(repo, args, 120000));
    } catch (e) {
      void vscode.window.showErrorMessage(t(`新建独立工作目录失败：${(e as Error).message}`, `Could not create the separate worktree: ${(e as Error).message}`));
      return undefined;
    }
    await maybeLinkNodeModules(repo, target);
    showSetupResult([await setUpWorktree(repo, target)]);
    return result;
  }

  async function cmdNewWorktreeSession(): Promise<void> {
    const sel = await pickRepo(t('新对话（独立工作目录）', 'New conversation (separate worktree)'));
    if (!sel) { return; }
    let target: Target | undefined;
    if ('plain' in sel) {
      const plain = t('直接在这个文件夹开对话', 'Start in this folder');
      const choice = await vscode.window.showWarningMessage(
        t(`${sel.plain} 不是 git 仓库，不能新建独立工作目录。`, `${sel.plain} is not a git repository, so a separate worktree cannot be created.`), { modal: true }, plain);
      if (choice !== plain) { return; }
      target = { cwd: sel.plain };
    } else {
      target = await createWorktree(sel.repo);
    }
    if (!target) { return; }
    const auto = await pickMode(t(`新对话：${path.basename(target.cwd)}`, `New conversation: ${path.basename(target.cwd)}`));
    if (auto === undefined) { return; }
    launch(deps.activeTool(), auto, target);
  }

  type Where = { kind: 'dir'; path: string } | { kind: 'browse' } | { kind: 'worktree' };

  /** One list: pick a folder and the conversation starts. Tool and mode sit in the title bar. */
  async function cmdNewSession(arg?: unknown): Promise<void> {
    const a = arg && typeof arg === 'object' ? arg as { cwd?: unknown; tool?: unknown; auto?: unknown } : {};
    const savedTool = state.get<string>(KEY_LAST_TOOL);
    let tool: Tool = a.tool === 'claude' || a.tool === 'codex' ? a.tool
      : savedTool === 'claude' || savedTool === 'codex' ? savedTool : deps.activeTool();
    let auto: boolean = typeof a.auto === 'boolean' ? a.auto : state.get<boolean>(KEY_LAST_AUTO, vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('defaultAutoMode', false));
    if (typeof a.cwd === 'string' && a.cwd && isDir(a.cwd)) {
      launch(tool, auto, { cwd: a.cwd }, false);
      return;
    }

    const seen: string[] = [];
    const fresh = (p: string) => !seen.some(s => samePath(s, p)) && (seen.push(p), true);
    const items: Item<Where>[] = [];
    const section = (label: string, rows: Item<Where>[]) => {
      if (rows.length) { items.push({ label, kind: vscode.QuickPickItemKind.Separator }, ...rows); }
    };
    const dirItem = (icon: string, p: string, label?: string): Item<Where> => ({
      label: `$(${icon}) ${label ?? path.basename(p)}`, description: tildify(p), value: { kind: 'dir', path: p },
    });

    section(t('当前工作区', 'Current workspace'), workspaceDirs().filter(fresh).map(p => dirItem('folder', p)));
    const { repos } = await windowRepos();
    const trees: Item<Where>[] = [];
    for (const repo of repos) {
      const entries = await listWorktrees(repo).catch(() => [] as WorktreeEntry[]);
      for (const e of entries) {
        if (e.bare || e.prunable || !isDir(e.path) || !fresh(e.path)) { continue; }
        trees.push(dirItem('git-branch', e.path, e.branch ?? t(`没有分支 ${e.head?.slice(0, 7) ?? ''}`, `no branch ${e.head?.slice(0, 7) ?? ''}`)));
      }
    }
    section(t('当前仓库的工作目录', 'Worktrees of this repository'), trees);
    section(t('最近用过', 'Recent'), state.get<string[]>(KEY_MRU, []).filter(p => isDir(p) && fresh(p)).map(p => dirItem('history', p)));
    section(t('其他', 'Other'), [
      { label: t('$(folder-opened) 选择其他文件夹…', '$(folder-opened) Choose another folder…'), value: { kind: 'browse' } },
      { label: t('$(add) 新建独立工作目录…', '$(add) New separate worktree…'), description: t('新建一个分支和文件夹，不影响别的对话正在改的文件', 'New branch and folder; files other conversations are editing are not affected'), value: { kind: 'worktree' } },
    ]);

    const last = state.get<string>(KEY_LAST_CWD);
    const where = await new Promise<Where | undefined>(resolve => {
      const qp = vscode.window.createQuickPick<Item<Where>>();
      let toolBtn: vscode.QuickInputButton | undefined;
      let modeBtn: vscode.QuickInputButton | undefined;
      const render = () => {
        qp.title = t(`新对话 · ${TOOL_NAME[tool]} · ${auto ? '自动模式' : '普通模式'}`,
          `New conversation · ${TOOL_NAME[tool]} · ${auto ? 'Auto mode' : 'Normal mode'}`);
        toolBtn = { iconPath: new vscode.ThemeIcon('arrow-swap'), tooltip: tool === 'claude' ? t('换成 Codex', 'Switch to Codex') : t('换成 Claude', 'Switch to Claude') };
        modeBtn = { iconPath: new vscode.ThemeIcon(auto ? 'comment-discussion' : 'zap'), tooltip: auto ? t('换成普通模式', 'Switch to normal mode') : t('换成自动模式', 'Switch to auto mode') };
        qp.buttons = [toolBtn, modeBtn];
      };
      render();
      qp.placeholder = t('选一个文件夹，按回车就开始。右上角两个按钮可以换 AI 和模式', 'Choose a folder and press Enter to start. The two buttons at the top right switch the AI and the mode');
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;
      qp.items = items;
      const def = items.find(i => i.value?.kind === 'dir' && !!last && samePath(i.value.path, last));
      if (def) { qp.activeItems = [def]; }
      let done = false;
      qp.onDidTriggerButton(b => {
        if (b === toolBtn) {
          tool = tool === 'claude' ? 'codex' : 'claude';
          void state.update(KEY_LAST_TOOL, tool);
        } else if (b === modeBtn) {
          auto = !auto;
          void state.update(KEY_LAST_AUTO, auto);
        }
        render();
      });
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
    if (!where) { return; }

    let target: Target | undefined;
    if (where.kind === 'dir') {
      target = { cwd: where.path };
    } else if (where.kind === 'browse') {
      const dir = await browseFolder();
      target = dir ? { cwd: dir } : undefined;
    } else {
      const sel = await pickRepo(t('新建独立工作目录', 'New separate worktree'));
      if (!sel) { return; }
      if ('plain' in sel) {
        void vscode.window.showWarningMessage(t(`${sel.plain} 不是 git 仓库，不能新建独立工作目录。对话直接在这个文件夹开始。`, `${sel.plain} is not a git repository, so a separate worktree cannot be created. The conversation starts in this folder.`));
        target = { cwd: sel.plain };
      } else {
        target = await createWorktree(sel.repo);
      }
    }
    if (!target) { return; }

    launch(tool, auto, target);
  }

  /** Remove one linked worktree. Never forces, never deletes a branch, never prunes. */
  async function removeWorktree(repo: string, entry: WorktreeEntry, entries: WorktreeEntry[]): Promise<void> {
    const refuse = (msg: string, detail?: string) =>
      void vscode.window.showWarningMessage(msg, { modal: true, detail });
    if (entry.bare || samePath(entry.path, entries[0].path) || samePath(entry.path, repo)) {
      return refuse(t('不能移除仓库的原文件夹。', 'The original folder of the repository cannot be removed.'));
    }
    if (entry.locked) { return refuse(t('这个工作目录已锁定，不能移除。', 'This worktree is locked and cannot be removed.'), t('先在终端运行 git worktree unlock，再移除。', 'Run git worktree unlock in a terminal first, then remove it.')); }
    if (workspaceDirs().some(d => isInside(d, entry.path))) {
      return refuse(t('当前窗口打开的就是这个工作目录，不能移除。', 'This worktree is open in the current window and cannot be removed.'), t('请在另一个窗口里移除。', 'Remove it from another window.'));
    }
    const busy = vscode.window.terminals.filter(t => {
      if (t.exitStatus !== undefined) { return false; }
      const cwd = cwdOf(t);
      return !!cwd && isInside(cwd, entry.path);
    });
    if (busy.length) {
      return refuse(t('有终端正在这个工作目录里，不能移除。', 'A terminal is open in this worktree, so it cannot be removed.'),
        t(`先关闭这些终端：${busy.map(b => b.name).join('、')}`, `Close these terminals first: ${busy.map(b => b.name).join(', ')}`));
    }

    let risks: RemovalRisks;
    try { risks = await removalRisks(entry.path); }
    catch (e) { return refuse(t('读不到这个工作目录的状态，没有移除。', 'Could not read the state of this worktree. It was not removed.'), (e as Error).message); }
    const sample = (list: string[]) => list.slice(0, 8).join('\n') + (list.length > 8 ? t(`\n…共 ${list.length} 项`, `\n…${list.length} in total`) : '');
    if (risks.dirty.length) {
      return refuse(t(`没有移除：有 ${risks.dirty.length} 处未提交的改动。`, `Not removed: ${plural(risks.dirty.length, 'uncommitted change')}.`),
        t(`先提交或自行处理这些文件，再移除：\n${sample(risks.dirty)}`, `Commit or deal with these files first, then remove it:\n${sample(risks.dirty)}`));
    }

    const lines = [t(`会删除文件夹：${entry.path}`, `This deletes the folder: ${entry.path}`)];
    if (entry.branch) { lines.push(t(`分支 ${entry.branch} 和它的提交保留在仓库里。`, `Branch ${entry.branch} and its commits stay in the repository.`)); }
    if (risks.unpushed) {
      lines.push(risks.unpushed.hasUpstream
        ? t(`分支 ${entry.branch} 有 ${risks.unpushed.count} 个提交还没有推送到 ${risks.unpushed.ref}。这些提交只留在本地分支上。`, `Branch ${entry.branch} has ${plural(risks.unpushed.count, 'commit')} not pushed to ${risks.unpushed.ref}. Unpushed work stays only on the local branch.`)
        : t(`分支 ${entry.branch} 没有上游分支，有 ${risks.unpushed.count} 个提交还没有合并到 ${risks.unpushed.ref}。这些提交只留在本地分支上。`, `Branch ${entry.branch} has no upstream and has ${plural(risks.unpushed.count, 'commit')} not merged into ${risks.unpushed.ref}. Unmerged work stays only on the local branch.`));
    }
    if (risks.orphan) {
      lines.push(t(`这个工作目录不在任何分支上，有 ${risks.orphan.count} 个提交没有分支保存。移除后只能用提交号 ${risks.orphan.head} 找回，git 清理后会永久丢失。`, `This worktree is not on any branch and has ${plural(risks.orphan.count, 'commit')} that no branch keeps. After removal you can only recover this work with commit ${risks.orphan.head}, and it is lost for good once git cleans up.`));
    }
    if (risks.ignored.length) {
      lines.push(t(`这些被 git 忽略的文件会一起删除，不能恢复：\n${sample(risks.ignored)}`, `These files ignored by git are deleted too and cannot be restored:\n${sample(risks.ignored)}`));
    }
    const ok = t('移除', 'Remove');
    const choice = await vscode.window.showWarningMessage(
      t(`移除工作目录 ${path.basename(entry.path)}？`, `Remove worktree ${path.basename(entry.path)}?`), { modal: true, detail: lines.join('\n\n') }, ok);
    if (choice !== ok) { return; }
    try {
      await git(repo, ['worktree', 'remove', entry.path], 120000);
      void vscode.window.showInformationMessage(t(`已移除工作目录：${entry.path}`, `Worktree removed: ${entry.path}`));
    } catch (e) {
      void vscode.window.showErrorMessage(t(`没有移除：${(e as Error).message}`, `Not removed: ${(e as Error).message}`));
    }
  }

  async function cmdManageWorktrees(): Promise<void> {
    const sel = await pickRepo(t('管理工作目录', 'Manage worktrees'));
    if (!sel) { return; }
    if ('plain' in sel) {
      void vscode.window.showInformationMessage(t(`${sel.plain} 不是 git 仓库，没有工作目录。`, `${sel.plain} is not a git repository, so it has no worktrees.`));
      return;
    }
    const repo = sel.repo;
    const entries = await listWorktrees(repo);
    const summaries = await Promise.all(entries.map(e =>
      e.bare || e.prunable ? undefined : worktreeSummary(e.path).catch(() => undefined)));
    const entry = await pick<WorktreeEntry>({
      title: t(`管理工作目录：${path.basename(repo)}`, `Manage worktrees: ${path.basename(repo)}`),
      placeholder: t('选一个工作目录', 'Choose a worktree'),
      items: entries.map((e, i) => {
        const s = summaries[i];
        const tags = [tildify(e.path)];
        if (i === 0) { tags.push(t('原文件夹', 'original folder')); }
        if (e.locked) { tags.push(t('已锁定', 'locked')); }
        if (e.prunable) { tags.push(t('文件夹已不存在', 'folder missing')); }
        return {
          label: e.bare ? t('$(database) 裸仓库', '$(database) Bare repository')
            : e.branch ? `$(git-branch) ${e.branch}`
            : t(`$(git-commit) 没有分支 ${e.head?.slice(0, 7) ?? ''}`, `$(git-commit) No branch ${e.head?.slice(0, 7) ?? ''}`),
          description: tags.join(' · '),
          detail: s ? describe(s) : e.bare ? t('没有工作文件', 'No working files') : t('读不到状态', 'Could not read the state'),
          value: e,
        };
      }),
    });
    if (!entry) { return; }

    const usable = !entry.bare && !entry.prunable && isDir(entry.path);
    const isMain = samePath(entry.path, entries[0].path);
    type Action = 'session' | 'open' | 'reveal' | 'copy' | 'remove';
    const actions: Item<Action>[] = [];
    if (usable) {
      actions.push(
        { label: t('$(comment-discussion) 在这里开新对话', '$(comment-discussion) New conversation here'), value: 'session' },
        { label: t('$(empty-window) 在新窗口打开文件夹', '$(empty-window) Open folder in new window'), value: 'open' });
    }
    if (isDir(entry.path)) {
      actions.push({ label: `$(folder-opened) ${process.platform === 'darwin' ? t('在访达中显示', 'Reveal in Finder') : t('在文件管理器中显示', 'Show in file manager')}`, value: 'reveal' });
    }
    actions.push({ label: t('$(copy) 复制路径', '$(copy) Copy path'), value: 'copy' });
    if (usable && !isMain) {
      actions.push({ label: t('$(trash) 移除', '$(trash) Remove'), description: t('只删文件夹，分支保留', 'Deletes the folder only, keeps the branch'), value: 'remove' });
    }
    const action = await pick<Action>({
      title: entry.branch ?? path.basename(entry.path), placeholder: tildify(entry.path), items: actions,
    });
    if (!action) { return; }
    const uri = vscode.Uri.file(entry.path);
    if (action === 'session') {
      const auto = await pickMode(t(`新对话：${path.basename(entry.path)}`, `New conversation: ${path.basename(entry.path)}`));
      if (auto !== undefined) { launch(deps.activeTool(), auto, { cwd: entry.path }); }
    } else if (action === 'open') {
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
    } else if (action === 'reveal') {
      await vscode.commands.executeCommand('revealFileInOS', uri);
    } else if (action === 'copy') {
      await vscode.env.clipboard.writeText(entry.path);
      void vscode.window.showInformationMessage(t(`已复制路径：${entry.path}`, `Path copied: ${entry.path}`));
    } else {
      await removeWorktree(repo, entry, entries);
    }
  }

  const guard = (fn: (arg?: unknown) => Promise<void>) => (arg?: unknown) => fn(arg).catch(e =>
    void vscode.window.showErrorMessage(t(`操作失败：${(e as Error).message}`, `Failed: ${(e as Error).message}`)));
  context.subscriptions.push(
    vscode.commands.registerCommand(CMD_SETUP_LOG, () => setupLog().show(true)),
    {
      dispose: () => {
        if (setupStatusTimer) { clearTimeout(setupStatusTimer); }
        setupStatus?.dispose();
        setupChannel?.dispose();
        setupStatus = undefined;
        setupChannel = undefined;
      },
    },
    vscode.commands.registerCommand('claude-sessions.newSession', guard(cmdNewSession)),
    vscode.commands.registerCommand('claude-sessions.newWorktreeSession', guard(cmdNewWorktreeSession)),
    vscode.commands.registerCommand('claude-sessions.manageWorktrees', guard(cmdManageWorktrees)),
  );
}
