import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { t } from './i18n';

// ───────────────────────── pure git helpers (no vscode use) ─────────────────────────

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** "1 file", "3 files": English counts. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

interface RunResult { ok: boolean; stdout: string; stderr: string; missing: boolean }

function run(cmd: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise(resolve => {
    execFile(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout, stderr) => {
      const missing = !!err && (err as NodeJS.ErrnoException).code === 'ENOENT';
      resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '', missing });
    });
  });
}

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  const r = await run('git', ['-c', 'core.quotepath=off', ...args], cwd);
  return r.ok ? r.stdout : undefined;
}

export async function repoRootOf(dir: string): Promise<string | undefined> {
  const out = await git(dir, 'rev-parse', '--show-toplevel');
  return out?.trim() || undefined;
}

export interface BaseInfo {
  /** commit sha (or the empty tree when the repo has no commit) the changes are compared against */
  base: string;
  /** ref the base was derived from, e.g. origin/main; shown to the user */
  ref: string;
}

/** merge-base with the upstream if set, else with origin/HEAD's branch, else with main/master, else HEAD. */
export async function findBase(cwd: string): Promise<BaseInfo | undefined> {
  if ((await git(cwd, 'rev-parse', '--git-dir')) === undefined) { return undefined; }
  const head = (await git(cwd, 'rev-parse', '--verify', '-q', 'HEAD'))?.trim();
  if (!head) { return { base: EMPTY_TREE, ref: t('空仓库', 'empty repo') }; }
  const candidates: string[] = [];
  const upstream = (await git(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'))?.trim();
  if (upstream) { candidates.push(upstream); }
  const originHead = (await git(cwd, 'symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'))?.trim();
  if (originHead) { candidates.push(originHead); }
  candidates.push('main', 'master');
  for (const ref of candidates) {
    if (!(await git(cwd, 'rev-parse', '--verify', '-q', `${ref}^{commit}`))) { continue; }
    const mb = (await git(cwd, 'merge-base', 'HEAD', ref))?.trim();
    if (mb) { return { base: mb, ref }; }
  }
  return { base: head, ref: 'HEAD' };
}

export type ChangeStatus = 'M' | 'A' | 'D' | 'R' | 'U';

export interface ChangedFile {
  /** path relative to the repo root, forward slashes */
  path: string;
  /** previous path for renames */
  oldPath?: string;
  /** M modified, A added, D deleted, R renamed, U untracked */
  status: ChangeStatus;
  added: number;
  deleted: number;
  binary?: boolean;
}

/** Files changed between `base` and the working tree, including staged, unstaged and untracked files. */
export async function changedFiles(cwd: string, base: string): Promise<ChangedFile[]> {
  const root = (await repoRootOf(cwd)) ?? cwd;
  const [nameStatus, numstat, status] = await Promise.all([
    git(root, 'diff', '--name-status', '-z', '-M', base, '--'),
    git(root, 'diff', '--numstat', '-z', '-M', base, '--'),
    git(root, 'status', '--porcelain', '-z', '--untracked-files=all'),
  ]);
  const files = new Map<string, ChangedFile>();

  const ns = (nameStatus ?? '').split('\0');
  for (let i = 0; i < ns.length && ns[i]; ) {
    const code = ns[i][0];
    if (code === 'R' || code === 'C') {
      const oldPath = ns[i + 1], p = ns[i + 2];
      files.set(p, code === 'R'
        ? { path: p, oldPath, status: 'R', added: 0, deleted: 0 }
        : { path: p, status: 'A', added: 0, deleted: 0 });
      i += 3;
    } else {
      const p = ns[i + 1];
      const st: ChangeStatus = code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'U' ? 'U' : 'M';
      files.set(p, { path: p, status: st, added: 0, deleted: 0 });
      i += 2;
    }
  }

  const num = (numstat ?? '').split('\0');
  for (let i = 0; i < num.length && num[i]; ) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(num[i]);
    if (!m) { i++; continue; }
    let p = m[3];
    if (p === '') { p = num[i + 2]; i += 3; } else { i += 1; }
    const f = files.get(p);
    if (!f) { continue; }
    if (m[1] === '-') { f.binary = true; } else { f.added = Number(m[1]); f.deleted = Number(m[2]); }
  }

  const st = (status ?? '').split('\0');
  for (let i = 0; i < st.length; i++) {
    const entry = st[i];
    if (entry.length < 4) { continue; }
    const xy = entry.slice(0, 2), p = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') { i++; }
    if (xy !== '??' || files.has(p)) { continue; }
    const f: ChangedFile = { path: p, status: 'U', added: 0, deleted: 0 };
    try {
      const full = path.join(root, p);
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) { f.binary = true; } else if (buf.length) {
          let n = 0;
          for (const b of buf) { if (b === 10) { n++; } }
          f.added = buf[buf.length - 1] === 10 ? n : n + 1;
        }
      }
    } catch { /* unreadable: leave the counts at 0 */ }
    files.set(p, f);
  }

  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** cheap change signature: HEAD sha + `git status --porcelain` */
async function signature(root: string): Promise<string> {
  const [head, status] = await Promise.all([
    git(root, 'rev-parse', '-q', '--verify', 'HEAD'),
    git(root, 'status', '--porcelain', '-z', '--untracked-files=all'),
  ]);
  return `${head ?? ''}\n${status ?? ''}`;
}

export interface NoteForMessage { path: string; startLine: number; endLine: number; code: string[]; text: string }

/** One chat message that lists every note: location, quoted code (max 12 lines each), then the note. */
export function buildNotesMessage(notes: NoteForMessage[]): string {
  const parts = notes.map(n => {
    const loc = n.startLine === n.endLine ? `${n.path}:${n.startLine}` : `${n.path}:${n.startLine}-${n.endLine}`;
    const shown = n.code.slice(0, 12);
    const more = n.code.length > 12 ? [t(`> …（共 ${n.code.length} 行，只引用前 12 行）`, `> … (${n.code.length} lines, only the first 12 quoted)`)] : [];
    return [loc, ...shown.map(l => `> ${l}`), ...more, t(`意见：${n.text.trim()}`, `Note: ${n.text.trim()}`)].join('\n');
  });
  return t(`我看了改动，有 ${notes.length} 条意见，请逐条处理：\n\n${parts.join('\n\n')}\n`, `I reviewed the changes and have ${plural(notes.length, 'note')}. Please address ${notes.length === 1 ? 'it' : 'each one'}:\n\n${parts.join('\n\n')}\n`);
}

// ───────────────────────── VS Code part ─────────────────────────

const SCHEME = 'csm-base';
const VIEW_ID = 'claudeSessionsChanges';

interface RepoState { root: string; branch: string; base: BaseInfo; ahead: number; files: ChangedFile[] }
interface Note { id: number; root: string; thread: vscode.CommentThread; comment: vscode.Comment; text: string; sent: boolean }
type Node = { kind: 'notes' } | { kind: 'note'; note: Note } | { kind: 'file'; file: ChangedFile };

function baseUri(root: string, ref: string, relPath: string, empty = false): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: '/' + relPath, query: JSON.stringify({ root, ref, empty }) });
}

export function activateReview(context: vscode.ExtensionContext, deps: {
  /** type text into the chat terminal of the session whose cwd is (or contains) `cwd`; resolves false when no such chat is open in this window */
  sendToChatIn(cwd: string, text: string): Promise<boolean>;
}): void {
  let state: RepoState | undefined;
  let lastSig = '';
  let refreshing = false;
  let noteSeq = 0;
  const notes = new Map<string, Note[]>();
  const changed = new vscode.EventEmitter<Node | undefined | void>();
  const notesOf = (root: string | undefined) => (root ? notes.get(root) ?? [] : []);

  // base-version documents
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    async provideTextDocumentContent(uri) {
      let q: { root: string; ref: string; empty?: boolean };
      try { q = JSON.parse(uri.query); } catch { return ''; }
      if (q.empty) { return ''; }
      return (await git(q.root, 'show', `${q.ref}:${uri.path.replace(/^\//, '')}`)) ?? '';
    },
  }));

  // tree
  const provider: vscode.TreeDataProvider<Node> = {
    onDidChangeTreeData: changed.event,
    getChildren(node) {
      if (!state) { return []; }
      if (node?.kind === 'notes') { return notesOf(state.root).map(note => ({ kind: 'note' as const, note })); }
      if (node) { return []; }
      const top: Node[] = notesOf(state.root).length ? [{ kind: 'notes' }] : [];
      return [...top, ...state.files.map(file => ({ kind: 'file' as const, file }))];
    },
    getTreeItem(node) {
      if (node.kind === 'notes') {
        const list = notesOf(state?.root);
        const item = new vscode.TreeItem(t(`意见 (${list.length})`, `Notes (${list.length})`), vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon('comment-discussion');
        const unsent = list.filter(n => !n.sent).length;
        item.description = unsent ? t(`${unsent} 条未发送`, `${unsent} not sent`) : t('都已发送', 'all sent');
        item.contextValue = 'csmNotes';
        return item;
      }
      if (node.kind === 'note') {
        const n = node.note;
        const r = n.thread.range;
        const rel = path.relative(n.root, n.thread.uri.fsPath).split(path.sep).join('/');
        const item = new vscode.TreeItem(n.text.split('\n')[0], vscode.TreeItemCollapsibleState.None);
        item.description = `${rel}:${r ? r.start.line + 1 : 1}${n.sent ? t(' · 已发送', ' · sent') : ''}`;
        item.tooltip = n.text;
        item.iconPath = new vscode.ThemeIcon(n.sent ? 'check' : 'comment');
        item.contextValue = 'csmNote';
        item.command = { command: 'claudeSessions.review.openNote', title: t('打开', 'Open'), arguments: [node] };
        return item;
      }
      const f = node.file;
      const root = state?.root ?? '';
      const item = new vscode.TreeItem(path.posix.basename(f.path), vscode.TreeItemCollapsibleState.None);
      item.resourceUri = vscode.Uri.file(path.join(root, f.path));
      const dir = path.posix.dirname(f.path);
      const counts = f.binary ? t('二进制', 'binary') : `+${f.added} −${f.deleted}`;
      item.description = `${dir === '.' ? '' : dir + ' · '}${f.status} · ${counts}`;
      item.tooltip = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
      item.contextValue = 'csmChangedFile';
      item.command = { command: 'claudeSessions.review.openDiff', title: t('查看改动', 'View changes'), arguments: [node] };
      return item;
    },
  };
  const view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: provider, showCollapseAll: false });
  context.subscriptions.push(view, changed);

  // which repo: the focused terminal's cwd, else the workspace folder
  function terminalCwd(t: vscode.Terminal | undefined): string | undefined {
    if (!t) { return undefined; }
    const si = (t as unknown as { shellIntegration?: { cwd?: vscode.Uri } }).shellIntegration;
    if (si?.cwd?.fsPath) { return si.cwd.fsPath; }
    const c = (t.creationOptions as vscode.TerminalOptions).cwd;
    return typeof c === 'string' ? c : c?.fsPath;
  }
  async function currentRoot(): Promise<string | undefined> {
    const dirs = [terminalCwd(vscode.window.activeTerminal), ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)];
    let home = os.homedir();
    try { home = fs.realpathSync(home); } catch { /* keep as is */ }
    for (const d of dirs) {
      if (!d) { continue; }
      const root = await repoRootOf(d);
      // The home directory is a git repo on some machines: never review it just because a terminal sits in ~.
      if (root && root !== home) { return root; }
    }
    return undefined;
  }

  async function refresh(force: boolean): Promise<void> {
    if (refreshing) { return; }
    refreshing = true;
    try {
      const root = await currentRoot();
      if (!root) {
        state = undefined; lastSig = '';
        view.description = undefined;
        view.message = t('当前目录不是 git 仓库', 'The current folder is not a git repository');
        changed.fire();
        return;
      }
      const sig = `${root}\n${await signature(root)}`;
      if (!force && sig === lastSig && state?.root === root) { return; }
      const base = await findBase(root);
      if (!base) { return; }
      const [files, branchOut, aheadOut] = await Promise.all([
        changedFiles(root, base.base),
        git(root, 'rev-parse', '--abbrev-ref', 'HEAD'),
        base.base === EMPTY_TREE ? Promise.resolve('0') : git(root, 'rev-list', '--count', `${base.base}..HEAD`),
      ]);
      const branch = branchOut?.trim() || t('(无分支)', '(no branch)');
      const ahead = Number(aheadOut?.trim() || 0);
      state = { root, branch, base, ahead, files };
      lastSig = sig;
      view.description = [branch, t(`${files.length} 个文件`, plural(files.length, 'file')), t(`对比 ${base.ref}`, `vs ${base.ref}`), ...(ahead ? [t(`领先 ${ahead}`, `${ahead} ahead`)] : [])].join(' · ');
      view.message = files.length ? undefined : t(`和 ${base.ref} 相比没有改动`, `No changes compared with ${base.ref}`);
      changed.fire();
    } finally {
      refreshing = false;
    }
  }

  let saveTimer: NodeJS.Timeout | undefined;
  const timer = setInterval(() => { if (view.visible) { void refresh(false); } }, 5000);
  context.subscriptions.push(
    { dispose: () => { clearInterval(timer); if (saveTimer) { clearTimeout(saveTimer); } } },
    vscode.window.onDidChangeActiveTerminal(() => void refresh(false)),
    vscode.window.onDidChangeWindowState(s => { if (s.focused) { void refresh(false); } }),
    view.onDidChangeVisibility(e => { if (e.visible) { void refresh(false); } }),
    vscode.workspace.onDidSaveTextDocument(() => {
      if (saveTimer) { clearTimeout(saveTimer); }
      saveTimer = setTimeout(() => void refresh(true), 300);
    }),
  );
  void refresh(true);

  // diff
  function diffUris(s: RepoState, f: ChangedFile): { label: vscode.Uri; left: vscode.Uri; right: vscode.Uri } {
    const file = vscode.Uri.file(path.join(s.root, f.path));
    const isNew = f.status === 'A' || f.status === 'U';
    const left = baseUri(s.root, s.base.base, f.oldPath ?? f.path, isNew);
    const right = f.status === 'D' ? baseUri(s.root, s.base.base, f.path, true) : file;
    return { label: file, left, right };
  }
  async function openDiff(f: ChangedFile): Promise<void> {
    if (!state) { return; }
    const { left, right } = diffUris(state, f);
    const what = f.status === 'D' ? t('已删除', 'deleted') : t(`${state.base.ref} ↔ 当前`, `${state.base.ref} ↔ current`);
    await vscode.commands.executeCommand('vscode.diff', left, right, t(`${path.posix.basename(f.path)}（${what}）`, `${path.posix.basename(f.path)} (${what})`), { preview: true });
  }

  // line notes
  const controller = vscode.comments.createCommentController('claudeSessionsReview', t('改动意见', 'Change notes'));
  controller.options = { prompt: t('给这几行留意见', 'Add a note on these lines'), placeHolder: t('写下意见，之后在“改动”里一起发给对话', 'Write a note. Send all notes to the conversation later from the Review view') };
  controller.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (doc.uri.scheme !== 'file' || !state) { return []; }
      const rel = path.relative(state.root, doc.uri.fsPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { return []; }
      return [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)];
    },
  };
  context.subscriptions.push(controller);

  function syncThread(thread: vscode.CommentThread, root: string): void {
    const list = notesOf(root).filter(n => n.thread === thread);
    if (!list.length) { thread.dispose(); return; }
    thread.comments = list.map(n => n.comment);
    const allSent = list.every(n => n.sent);
    thread.label = allSent ? t('意见（已发送）', 'Notes (sent)') : t('意见（未发送）', 'Notes (not sent)');
    thread.state = allSent ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    thread.contextValue = 'csmNoteThread';
  }
  function removeNotes(root: string, pick: (n: Note) => boolean): void {
    const list = notesOf(root);
    const gone = list.filter(pick);
    notes.set(root, list.filter(n => !pick(n)));
    for (const t of new Set(gone.map(n => n.thread))) { syncThread(t, root); }
    changed.fire();
  }

  async function addNote(reply: vscode.CommentReply): Promise<void> {
    const text = reply?.text?.trim();
    if (!text) { return; }
    const thread = reply.thread;
    const root = (await repoRootOf(path.dirname(thread.uri.fsPath))) ?? state?.root;
    if (!root) { return; }
    const comment: vscode.Comment = { body: text, mode: vscode.CommentMode.Preview, author: { name: t('我', 'Me') } };
    const list = notes.get(root) ?? [];
    list.push({ id: ++noteSeq, root, thread, comment, text, sent: false });
    notes.set(root, list);
    syncThread(thread, root);
    changed.fire();
  }

  async function quoteLines(uri: vscode.Uri, range: vscode.Range | undefined): Promise<string[]> {
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const start = range?.start.line ?? 0, end = Math.min(range?.end.line ?? start, doc.lineCount - 1);
      const out: string[] = [];
      for (let l = start; l <= end; l++) { out.push(doc.lineAt(l).text); }
      return out;
    } catch { return []; }
  }

  /** Types the text into the chat input. Never submits it. */
  async function send(root: string, text: string): Promise<boolean> {
    const ok = await deps.sendToChatIn(root, text);
    if (ok) {
      void vscode.window.setStatusBarMessage(t('已写进对话输入框，检查后按回车发送', 'Added to the chat input. Check it, then press Enter to send'), 5000);
    } else {
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showWarningMessage(t('这个目录没有打开的对话。内容已复制到剪贴板。', 'No conversation is open in this folder. The text was copied to the clipboard.'));
    }
    return ok;
  }
  function needRepo(): RepoState | undefined {
    if (!state) { void vscode.window.showInformationMessage(t('当前目录不是 git 仓库', 'The current folder is not a git repository')); }
    return state;
  }

  async function sendNotes(): Promise<void> {
    const s = needRepo();
    if (!s) { return; }
    const all = notesOf(s.root);
    const pending = all.filter(n => !n.sent);
    if (!pending.length) {
      void vscode.window.showInformationMessage(all.length ? t('意见都已发送过', 'All notes have been sent') : t('还没有意见。在文件行号旁点加号，给改动的行留意见。', 'No notes yet. Click the plus next to a line number to add a note on a changed line.'));
      return;
    }
    const payload: NoteForMessage[] = [];
    for (const n of pending) {
      const r = n.thread.range;
      payload.push({
        path: path.relative(s.root, n.thread.uri.fsPath).split(path.sep).join('/'),
        startLine: (r?.start.line ?? 0) + 1,
        endLine: (r?.end.line ?? r?.start.line ?? 0) + 1,
        code: await quoteLines(n.thread.uri, r),
        text: n.text,
      });
    }
    if (!(await send(s.root, buildNotesMessage(payload)))) { return; }
    for (const n of pending) { n.sent = true; }
    for (const t of new Set(pending.map(n => n.thread))) {
      syncThread(t, s.root);
      t.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    }
    changed.fire();
  }

  // gh
  async function gh(root: string, args: string[]): Promise<{ json?: any; error?: string }> {
    const r = await run('gh', args, root);
    if (r.missing) { return { error: t('没有找到 gh 命令，先安装 GitHub CLI', 'gh was not found. Install the GitHub CLI first') }; }
    try { return { json: JSON.parse(r.stdout) }; } catch { /* fall through */ }
    return { error: (r.stderr.trim().split('\n')[0] || t('没有读到这个分支的 PR', 'Could not read a PR for this branch')).slice(0, 200) };
  }
  async function sendFailedChecks(): Promise<void> {
    const s = needRepo();
    if (!s) { return; }
    const { json, error } = await gh(s.root, ['pr', 'checks', '--json', 'name,state,link']);
    if (error || !Array.isArray(json)) { void vscode.window.showInformationMessage(error ?? t('没有读到检查结果', 'Could not read the check results')); return; }
    const bad = json.filter((c: any) => /FAIL|ERROR|CANCEL|TIMED_OUT|ACTION_REQUIRED/i.test(String(c.state)));
    if (!bad.length) { void vscode.window.showInformationMessage(t(`没有失败的检查（共 ${json.length} 项）`, `No failed checks (${json.length} in total)`)); return; }
    const lines = bad.map((c: any) => t(`- ${c.name}（${c.state}）${c.link ? ' ' + c.link : ''}`, `- ${c.name} (${c.state})${c.link ? ' ' + c.link : ''}`));
    await send(s.root, t(`这个分支的 PR 有 ${bad.length} 项检查失败：\n${lines.join('\n')}\n\n请用 gh 查看失败日志，找出原因并修复。修复前先告诉我原因和改法。\n`, `The PR for this branch has ${plural(bad.length, 'failed check')}:\n${lines.join('\n')}\n\nUse gh to read the failure logs, find the cause and fix it. Before you fix anything, tell me the cause and the fix you plan.\n`));
  }
  async function sendPrReviews(): Promise<void> {
    const s = needRepo();
    if (!s) { return; }
    const { json, error } = await gh(s.root, ['pr', 'view', '--json', 'reviews,comments,url,title']);
    if (error || !json) { void vscode.window.showInformationMessage(error ?? t('没有读到这个分支的 PR', 'Could not read a PR for this branch')); return; }
    const one = (body: string) => String(body ?? '').trim().replace(/\s*\n\s*/g, ' ').slice(0, 600);
    const lines: string[] = [];
    for (const r of json.reviews ?? []) {
      if (!one(r.body) && r.state === 'COMMENTED') { continue; }
      lines.push(t(`- [评审 ${r.state}] ${r.author?.login ?? '?'}：${one(r.body) || '（没有正文）'}`,
        `- [Review ${r.state}] ${r.author?.login ?? '?'}: ${one(r.body) || '(no text)'}`));
    }
    for (const c of json.comments ?? []) {
      if (one(c.body)) { lines.push(t(`- [评论] ${c.author?.login ?? '?'}：${one(c.body)}`, `- [Comment] ${c.author?.login ?? '?'}: ${one(c.body)}`)); }
    }
    if (!lines.length) { void vscode.window.showInformationMessage(t('这个 PR 还没有评审意见', 'This PR has no review comments yet')); return; }
    await send(s.root, t(`PR「${json.title ?? ''}」${json.url ?? ''} 收到这些评审意见：\n${lines.join('\n')}\n\n请逐条处理。需要改代码的先说明改法；不需要改的说明理由。\n`, `PR "${json.title ?? ''}" ${json.url ?? ''} received this review feedback:\n${lines.join('\n')}\n\nGo through each item. If code needs to change, explain the change first. If not, explain why.\n`));
  }

  const reg = (id: string, fn: (...a: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('claudeSessions.review.refresh', () => refresh(true));
  reg('claudeSessions.review.openDiff', (node?: Node) => { if (node?.kind === 'file') { return openDiff(node.file); } });
  reg('claudeSessions.review.openFile', (node?: Node) => {
    if (node?.kind === 'file' && state && node.file.status !== 'D') {
      return vscode.window.showTextDocument(vscode.Uri.file(path.join(state.root, node.file.path)));
    }
  });
  reg('claudeSessions.review.openAll', async () => {
    const s = needRepo();
    if (!s || !s.files.length) { return; }
    const list = s.files.map(f => { const u = diffUris(s, f); return [u.label, u.left, u.right]; });
    try {
      await vscode.commands.executeCommand('vscode.changes', t(`全部改动：${s.files.length} 个文件，对比 ${s.base.ref}`, `All changes: ${plural(s.files.length, 'file')} vs ${s.base.ref}`), list);
    } catch {
      await openDiff(s.files[0]);
    }
  });
  reg('claudeSessions.review.addNote', (reply: vscode.CommentReply) => addNote(reply));
  reg('claudeSessions.review.deleteNote', (arg?: Node | vscode.CommentThread) => {
    if (arg && 'kind' in arg) {
      if (arg.kind === 'note') { removeNotes(arg.note.root, n => n === arg.note); }
      return;
    }
    const thread = arg as vscode.CommentThread | undefined;
    for (const [root, list] of notes) {
      if (list.some(n => n.thread === thread)) { removeNotes(root, n => n.thread === thread); return; }
    }
    thread?.dispose();
  });
  reg('claudeSessions.review.openNote', (node?: Node) => {
    if (node?.kind !== 'note') { return; }
    return vscode.window.showTextDocument(node.note.thread.uri, { selection: node.note.thread.range });
  });
  reg('claudeSessions.review.sendNotes', sendNotes);
  reg('claudeSessions.review.clearNotes', async () => {
    const root = state?.root;
    const n = notesOf(root).length;
    if (!root || !n) { return; }
    const clear = t('清空', 'Clear');
    const yes = await vscode.window.showWarningMessage(t(`清空 ${n} 条意见？`, `Clear ${plural(n, 'note')}?`), { modal: true }, clear);
    if (yes === clear) { removeNotes(root, () => true); }
  });
  reg('claudeSessions.review.askCommitMessage', () => {
    const s = needRepo();
    return s && send(s.root, t('请看当前还没提交的改动（git status 和 git diff HEAD），按 Conventional Commits 格式写一条提交信息：标题不超过 72 个字符，正文说明改了什么和原因。先把提交信息给我看，我同意后再提交。\n', 'Look at the uncommitted changes (git status and git diff HEAD) and write a commit message in Conventional Commits format: a subject of at most 72 characters, and a body that says what changed and why. Show me the message first, and commit only after I agree.\n'));
  });
  reg('claudeSessions.review.askPrDescription', () => {
    const s = needRepo();
    return s && send(s.root, t(`请看这个分支相对 ${s.base.ref} 的全部改动（git log ${s.base.ref}..HEAD 和 git diff ${s.base.ref}...HEAD），写一份 PR 描述：标题、改动摘要、测试方法、需要评审人注意的地方。先把描述给我看，不要自己创建 PR。\n`, `Look at all changes on this branch compared with ${s.base.ref} (git log ${s.base.ref}..HEAD and git diff ${s.base.ref}...HEAD) and write a PR description: title, summary of changes, how to test, and what reviewers should look at. Show me the description first. Do not create the PR yourself.\n`));
  });
  reg('claudeSessions.review.sendFailedChecks', sendFailedChecks);
  reg('claudeSessions.review.sendPrReviews', sendPrReviews);
}
