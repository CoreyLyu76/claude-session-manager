// 员工：一个有名字、有岗位说明、有记忆的长期角色，名下可以有很多次对话。
// 数据放在 ~/.claude/session-manager/staff/<id>/，全部是普通文件，Claude 和 Codex 自己也能读。
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type { Tool } from './sessionStore';
import { t } from './i18n';

export interface StaffSession { id: string; tool: Tool; startedAt: number; task?: string }
export interface PendingStart { at: number; cwd: string; task?: string }
export interface StaffRecord {
  id: string; name: string; tool: Tool; cwd?: string; auto: boolean; createdAt: number;
  sessions: StaffSession[]; pendingStarts?: PendingStart[];
}
export interface Staff {
  id: string; name: string; tool: Tool; cwd?: string; auto: boolean;
  dir: string; roleFile: string; memoryFile: string; sessions: StaffSession[];
}
export interface StaffDeps {
  startSession(opts: { tool: Tool; cwd: string; auto: boolean; prompt?: string; title?: string }): void;
  /** resolve the conversation that a just-started CLI created */
  findStarted(tool: Tool, start: number, cwd: string): Promise<{ sessionId: string }[]>;
}
export interface StaffApi {
  list(): Staff[];
  ofSession(sessionId: string): Staff | undefined;
  assign(staffId: string, task: string, opts?: { cwd?: string; auto?: boolean }): Promise<void>;
  attach(staffId: string, sessionId: string, tool: Tool): Promise<void>;
  detach(sessionId: string): Promise<void>;
  onDidChange: vscode.Event<void>;
}

// Names on disk. An agent keeps the names it was created with, whatever the UI language is now.
const ROLE_FILES = ['岗位说明.md', 'role.md'];
const MEMORY_FILES = ['记忆.md', 'memory.md'];
/** names for newly created agents */
export const ROLE_FILE = t('岗位说明.md', 'role.md');
export const MEMORY_FILE = t('记忆.md', 'memory.md');
const KEY_MRU = 'worktree.recentCwds';
const RESOLVE_EVERY_MS = 2000;
const RESOLVE_FOR_MS = 60000;

/** "1 file", "3 files": English counts. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- 纯函数 ----------

const isTool = (v: unknown): v is Tool => v === 'claude' || v === 'codex';

/** 把名字变成能当文件夹名的短串；中文保留。 */
export function slug(name: string): string {
  const s = String(name ?? '').normalize('NFKC').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  return Array.from(s).slice(0, 24).join('').replace(/-+$/, '') || 'staff';
}

export function newStaffId(name: string): string {
  return `${slug(name)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function buildPrompt(name: string, roleFile: string, memoryFile: string, task: string): string {
  return t(`你是「${name}」。先读这两个文件再动手：\n岗位说明：${roleFile}\n记忆：${memoryFile}\n`
    + `做完后，把这次做了什么、我纠正了什么，各用一两句话追加到记忆文件末尾，写上日期。\n\n这次的活：\n${task}`,
  `You are "${name}". Read these two files before you start:\nRole: ${roleFile}\nMemory: ${memoryFile}\n`
    + `When you finish, append to the end of the memory file, with the date, one or two sentences on what you did and one or two on what I corrected.\n\nThis task:\n${task}`);
}

const FIRST_HEADING = t('## 负责什么', '## Responsibilities');

export function roleTemplate(name: string): string {
  return t(`# ${name} 的岗位说明\n\n## 负责什么\n\n\n## 做事规矩\n\n\n## 不能做的事\n\n\n## 交付标准\n\n`, `# Role: ${name}\n\n## Responsibilities\n\n\n## Working rules\n\n\n## Never do\n\n\n## Definition of done\n\n`);
}

export interface MigratePlan {
  /** 要新建的员工（同名已合并） */
  create: { name: string; tool: Tool; sessions: StaffSession[] }[];
  /** 要加到已有同名员工名下的对话 */
  append: { staffId: string; sessions: StaffSession[] }[];
  /** 更新后的「已迁移对话」清单 */
  migrated: string[];
}

/** 把已起名的对话变成员工。只算出要做什么，不碰磁盘。 */
export function migrate(
  names: unknown,
  existing: { staff: Pick<StaffRecord, 'id' | 'name' | 'sessions'>[]; migrated: string[] },
): MigratePlan {
  const done = new Set(existing.migrated);
  const owned = new Set<string>();
  const byName = new Map<string, string>();
  for (const s of existing.staff) {
    for (const x of s.sessions) owned.add(x.id);
    if (!byName.has(s.name)) byName.set(s.name, s.id);
  }
  const create = new Map<string, MigratePlan['create'][number]>();
  const append = new Map<string, StaffSession[]>();
  if (names && typeof names === 'object' && !Array.isArray(names)) {
    for (const [sessionId, entry] of Object.entries(names as Record<string, unknown>)) {
      if (!sessionId || done.has(sessionId)) continue;
      const e = entry as { name?: unknown; tool?: unknown } | null;
      const name = e && typeof e.name === 'string' ? e.name.trim() : '';
      if (!name) continue;
      done.add(sessionId);
      if (owned.has(sessionId)) continue;
      owned.add(sessionId);
      const tool: Tool = isTool(e!.tool) ? e!.tool : 'claude';
      const sess: StaffSession = { id: sessionId, tool, startedAt: 0 };
      const staffId = byName.get(name);
      if (staffId) {
        if (!append.has(staffId)) append.set(staffId, []);
        append.get(staffId)!.push(sess);
      } else if (create.has(name)) create.get(name)!.sessions.push(sess);
      else create.set(name, { name, tool, sessions: [sess] });
    }
  }
  return {
    create: [...create.values()],
    append: [...append.entries()].map(([staffId, sessions]) => ({ staffId, sessions })),
    migrated: [...done],
  };
}

/** 校验 staff.json；不合格返回 undefined。 */
export function parseStaff(raw: unknown, id: string): StaffRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || !r.name.trim() || !isTool(r.tool)) return undefined;
  const sessions: StaffSession[] = [];
  const seen = new Set<string>();
  for (const s of Array.isArray(r.sessions) ? r.sessions as Record<string, unknown>[] : []) {
    if (!s || typeof s.id !== 'string' || !s.id || seen.has(s.id)) continue;
    seen.add(s.id);
    sessions.push({
      id: s.id, tool: isTool(s.tool) ? s.tool : r.tool,
      startedAt: typeof s.startedAt === 'number' ? s.startedAt : 0,
      ...(typeof s.task === 'string' && s.task ? { task: s.task } : {}),
    });
  }
  const pending: PendingStart[] = [];
  for (const p of Array.isArray(r.pendingStarts) ? r.pendingStarts as Record<string, unknown>[] : []) {
    if (p && typeof p.at === 'number' && typeof p.cwd === 'string') {
      pending.push({ at: p.at, cwd: p.cwd, ...(typeof p.task === 'string' ? { task: p.task } : {}) });
    }
  }
  return {
    id, name: r.name.trim(), tool: r.tool,
    ...(typeof r.cwd === 'string' && r.cwd ? { cwd: r.cwd } : {}),
    auto: r.auto !== false,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
    sessions,
    ...(pending.length ? { pendingStarts: pending } : {}),
  };
}

// ---------- 磁盘 ----------

export const staffRoot = () => path.join(os.homedir(), '.claude', 'session-manager', 'staff');
const namesFile = () => path.join(os.homedir(), '.claude', 'session-names.json');
const indexFile = () => path.join(staffRoot(), 'index.json');
const staffDir = (id: string) => path.join(staffRoot(), id);

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** Whichever of `names` is on disk; `fallback` when none is. */
function existingFile(dir: string, names: string[], fallback: string): string {
  return path.join(dir, names.find(n => fs.existsSync(path.join(dir, n))) ?? fallback);
}

function toStaff(r: StaffRecord): Staff {
  const dir = staffDir(r.id);
  return {
    id: r.id, name: r.name, tool: r.tool, cwd: r.cwd, auto: r.auto, dir,
    roleFile: existingFile(dir, ROLE_FILES, ROLE_FILE), memoryFile: existingFile(dir, MEMORY_FILES, MEMORY_FILE),
    sessions: r.sessions,
  };
}

/** 读写员工文件夹。不依赖 VS Code 界面，方便单独测试。 */
export class StaffStore {
  private records: StaffRecord[] = [];
  private owner = new Map<string, string>();
  private snapshot = '';
  private queue: Promise<unknown> = Promise.resolve();
  onChanged: () => void = () => { /* set by activateStaff */ };

  constructor() {
    fs.mkdirSync(staffRoot(), { recursive: true, mode: 0o700 });
    this.refresh();
  }

  /** 重新读盘；内容有变化时返回 true 并通知。 */
  refresh(): boolean {
    const out: StaffRecord[] = [];
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(staffRoot(), { withFileTypes: true }); } catch { /* none yet */ }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const file = path.join(staffRoot(), e.name, 'staff.json');
      if (!fs.existsSync(file)) continue;
      const rec = parseStaff(readJson(file), e.name);
      if (!rec) { console.warn(t(`[staff] 跳过读不懂的员工文件：${file}`, `[staff] Skipped an unreadable agent file: ${file}`)); continue; }
      out.push(rec);
    }
    out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const snap = JSON.stringify(out);
    if (snap === this.snapshot) return false;
    this.snapshot = snap;
    this.records = out;
    this.owner = new Map();
    for (const r of out) for (const s of r.sessions) if (!this.owner.has(s.id)) this.owner.set(s.id, r.id);
    this.onChanged();
    return true;
  }

  list(): Staff[] { return this.records.map(toStaff); }
  get(id: string): Staff | undefined { const r = this.records.find(x => x.id === id); return r && toStaff(r); }
  record(id: string): StaffRecord | undefined { return this.records.find(x => x.id === id); }
  ofSession(sessionId: string): Staff | undefined {
    const id = this.owner.get(sessionId);
    return id ? this.get(id) : undefined;
  }

  private serial<T>(fn: () => T): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private save(rec: StaffRecord): void {
    const dir = staffDir(rec.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { pendingStarts, ...rest } = rec;
    writeAtomic(path.join(dir, 'staff.json'),
      JSON.stringify(pendingStarts?.length ? { ...rest, pendingStarts } : rest, null, 2) + '\n');
  }

  /** 从盘上取最新内容再改，避免覆盖别的窗口刚写的东西。 */
  private mutateSync(id: string, fn: (r: StaffRecord) => void): void {
    const rec = parseStaff(readJson(path.join(staffDir(id), 'staff.json')), id);
    if (!rec) throw new Error(t('找不到这位员工，或它的文件读不懂', 'Agent not found, or its file is unreadable'));
    fn(rec);
    this.save(rec);
  }

  mutate(id: string, fn: (r: StaffRecord) => void): Promise<void> {
    return this.serial(() => { this.mutateSync(id, fn); this.refresh(); });
  }

  create(init: { name: string; tool: Tool; cwd?: string; auto?: boolean; sessions?: StaffSession[]; role?: string }): Promise<Staff> {
    return this.serial(() => {
      const rec = this.createSync(init);
      this.refresh();
      return toStaff(rec);
    });
  }

  private createSync(init: { name: string; tool: Tool; cwd?: string; auto?: boolean; sessions?: StaffSession[]; role?: string }): StaffRecord {
    const name = init.name.trim();
    let id = newStaffId(name);
    while (fs.existsSync(staffDir(id))) id = newStaffId(name);
    const rec: StaffRecord = {
      id, name, tool: init.tool, ...(init.cwd ? { cwd: init.cwd } : {}),
      auto: init.auto !== false, createdAt: Date.now(), sessions: init.sessions ?? [],
    };
    const dir = staffDir(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeAtomic(path.join(dir, ROLE_FILE), init.role ?? roleTemplate(name));
    writeAtomic(path.join(dir, MEMORY_FILE), t(`# ${name} 的记忆\n\n`, `# Memory: ${name}\n\n`));
    this.save(rec);
    return rec;
  }

  /** 把对话放到某位员工名下；一段对话只属于一位员工。 */
  attach(staffId: string, session: StaffSession): Promise<void> {
    return this.serial(() => {
      this.refresh();
      if (!this.record(staffId)) throw new Error(t('找不到这位员工', 'Agent not found'));
      for (const r of this.records) {
        if (r.id !== staffId && r.sessions.some(s => s.id === session.id)) {
          this.mutateSync(r.id, x => { x.sessions = x.sessions.filter(s => s.id !== session.id); });
        }
      }
      this.mutateSync(staffId, x => {
        const old = x.sessions.find(s => s.id === session.id);
        if (old) Object.assign(old, { tool: session.tool, ...(session.task ? { task: session.task } : {}) });
        else x.sessions.push(session);
      });
      this.refresh();
    });
  }

  detach(sessionId: string): Promise<void> {
    return this.serial(() => {
      this.refresh();
      for (const r of this.records) {
        if (r.sessions.some(s => s.id === sessionId)) {
          this.mutateSync(r.id, x => { x.sessions = x.sessions.filter(s => s.id !== sessionId); });
        }
      }
      this.refresh();
    });
  }

  /** 把已起名的对话变成员工。可重复运行；~/.claude/session-names.json 只读不写。 */
  migrateNames(): Promise<void> {
    return this.serial(() => {
      const names = readJson(namesFile());
      if (!names) return;
      const lock = path.join(staffRoot(), '.migrate.lock');
      try { fs.mkdirSync(lock); } catch {
        try { if (Date.now() - fs.statSync(lock).mtimeMs < 30000) return; } catch { return; }
      }
      try {
        this.refresh();
        const idx = readJson(indexFile()) as { migrated?: unknown } | undefined;
        const migrated = Array.isArray(idx?.migrated) ? idx!.migrated.filter((x): x is string => typeof x === 'string') : [];
        const plan = migrate(names, { staff: this.records, migrated });
        if (plan.migrated.length === migrated.length) return;
        for (const c of plan.create) {
          this.createSync({ name: c.name, tool: c.tool, sessions: c.sessions,
            role: t('（还没写岗位说明。在这里写上这位员工负责什么、要守哪些规矩。）\n', '(No role yet. Write what this agent is responsible for and which rules it must follow.)\n') });
        }
        for (const a of plan.append) {
          this.mutateSync(a.staffId, x => {
            for (const s of a.sessions) if (!x.sessions.some(o => o.id === s.id)) x.sessions.push(s);
          });
        }
        writeAtomic(indexFile(), JSON.stringify({ migrated: plan.migrated }, null, 2) + '\n');
        this.refresh();
      } finally {
        try { fs.rmdirSync(lock); } catch { /* ignore */ }
      }
    });
  }

  /** 清掉上次没等到结果的派活记录。 */
  dropStalePending(): Promise<void> {
    return this.serial(() => {
      const cutoff = Date.now() - RESOLVE_FOR_MS * 2;
      for (const r of this.records) {
        if (r.pendingStarts?.some(p => p.at < cutoff)) {
          this.mutateSync(r.id, x => { x.pendingStarts = (x.pendingStarts ?? []).filter(p => p.at >= cutoff); });
        }
      }
      this.refresh();
    });
  }
}

// ---------- 派活 ----------

export function createStaffApi(store: StaffStore, deps: StaffDeps, onDidChange: vscode.Event<void>,
  timing = { every: RESOLVE_EVERY_MS, total: RESOLVE_FOR_MS }): StaffApi {
  const claimed = new Set<string>();

  const resolveStarted = async (staffId: string, tool: Tool, start: number, cwd: string, task: string) => {
    const dropPending = () => store.mutate(staffId, x => {
      x.pendingStarts = (x.pendingStarts ?? []).filter(p => p.at !== start);
    }).catch(() => undefined);
    const deadline = Date.now() + timing.total;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, timing.every));
      if (!store.record(staffId)) return;
      let found: { sessionId: string }[] = [];
      try { found = await deps.findStarted(tool, start, cwd); } catch { /* try again */ }
      store.refresh();
      const fresh = found.filter(f => !store.ofSession(f.sessionId) && !claimed.has(f.sessionId));
      if (fresh.length === 1) {
        const id = fresh[0].sessionId;
        claimed.add(id);
        try {
          await store.attach(staffId, { id, tool, startedAt: start, task });
        } catch (e) { console.warn(t('[staff] 记录新对话失败', '[staff] Could not record the new conversation'), e); }
        claimed.delete(id);
        await dropPending();
        return;
      }
    }
    await dropPending();
  };

  return {
    list: () => store.list(),
    ofSession: id => store.ofSession(id),
    onDidChange,
    async assign(staffId, task, opts) {
      const staff = store.get(staffId);
      if (!staff) throw new Error(t('找不到这位员工', 'Agent not found'));
      const text = task.trim();
      if (!text) throw new Error(t('还没写要做什么', 'Describe the task first'));
      let cwd = opts?.cwd ?? staff.cwd ?? os.homedir();
      if (!fs.existsSync(cwd)) cwd = os.homedir();
      const auto = opts?.auto ?? staff.auto;
      const prompt = buildPrompt(staff.name, staff.roleFile, staff.memoryFile, text);
      const start = Date.now();
      deps.startSession({ tool: staff.tool, cwd, auto, prompt, title: staff.name });
      await store.mutate(staffId, x => { (x.pendingStarts ??= []).push({ at: start, cwd, task: text }); });
      void resolveStarted(staffId, staff.tool, start, cwd, text);
    },
    async attach(staffId, sessionId, tool) {
      await store.attach(staffId, { id: sessionId, tool, startedAt: Date.now() });
    },
    detach: sessionId => store.detach(sessionId),
  };
}

// ---------- VS Code 接入 ----------

const TOOL_LABEL: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const shortPath = (p: string) => p.startsWith(os.homedir()) ? '~' + p.slice(os.homedir().length) : p;

export function activateStaff(context: vscode.ExtensionContext, deps: StaffDeps): StaffApi {
  const emitter = new vscode.EventEmitter<void>();
  const store = new StaffStore();
  store.onChanged = () => emitter.fire();
  const api = createStaffApi(store, deps, emitter.event);
  context.subscriptions.push(emitter);

  // 手改文件、别的窗口改文件，都会在这里被发现
  let timer: NodeJS.Timeout | undefined;
  const onFsEvent = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => store.refresh(), 300); };
  let watcher: fs.FSWatcher | undefined;
  try { watcher = fs.watch(staffRoot(), { recursive: true }, onFsEvent); }
  catch { try { watcher = fs.watch(staffRoot(), onFsEvent); } catch (e) { console.warn(t('[staff] 无法监听员工文件夹', '[staff] Cannot watch the agents folder'), e); } }
  watcher?.on('error', e => console.warn(t('[staff] 监听员工文件夹出错', '[staff] Error while watching the agents folder'), e));
  context.subscriptions.push({ dispose() { watcher?.close(); if (timer) clearTimeout(timer); } });

  // Named conversations are projects, not employees: no automatic migration.
  void Promise.resolve().then(() => store.dropStalePending())
    .catch(e => console.warn(t('[staff] 整理员工数据失败', '[staff] Could not clean up agent data'), e));

  const pickTool = async (title: string, current?: Tool): Promise<Tool | undefined> => {
    const items = (['claude', 'codex'] as Tool[]).map(tool => ({
      label: TOOL_LABEL[tool], description: tool === current ? t('现在用的', 'current') : '', tool,
    }));
    return (await vscode.window.showQuickPick(items, { title, placeHolder: t('交给谁来做', 'Which tool does the work') }))?.tool;
  };

  const pickFolder = async (title: string, current?: string): Promise<string | undefined> => {
    type Item = vscode.QuickPickItem & { cwd?: string; other?: boolean };
    const seen = new Set<string>();
    const items: Item[] = [];
    const add = (cwd: unknown, description: string) => {
      if (typeof cwd !== 'string' || !cwd || seen.has(cwd)) return;
      seen.add(cwd);
      items.push({ label: path.basename(cwd) || cwd, description, detail: shortPath(cwd), cwd });
    };
    if (current) add(current, t('现在用的', 'current'));
    for (const f of vscode.workspace.workspaceFolders ?? []) add(f.uri.fsPath, t('当前打开的文件夹', 'open folder'));
    const recent = context.globalState.get<unknown>(KEY_MRU);
    for (const r of Array.isArray(recent) ? recent : []) {
      add(typeof r === 'string' ? r : (r as { cwd?: unknown; path?: unknown })?.cwd ?? (r as { path?: unknown })?.path, t('最近用过', 'recent'));
    }
    items.push({ label: t('选择其他文件夹…', 'Choose another folder…'), other: true });
    const pick = await vscode.window.showQuickPick(items, { title, placeHolder: t('在哪个文件夹干活', 'Which folder to work in'), matchOnDetail: true });
    if (!pick) return undefined;
    if (!pick.other) return pick.cwd;
    const chosen = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: t('就用这个文件夹', 'Use this folder'),
    });
    return chosen?.[0]?.fsPath;
  };

  const pickAuto = async (title: string, current?: boolean): Promise<boolean | undefined> => {
    const items = [
      { label: t('每一步先问我', 'Ask me at each step'), description: current === false ? t('现在用的', 'current') : '', auto: false },
      { label: t('自动模式', 'Auto mode'), description: current === true ? t('现在用的', 'current') : '', detail: t('不用每一步都点同意，它自己往下做', 'Keeps going without asking you to approve each step'), auto: true },
    ];
    return (await vscode.window.showQuickPick(items, { title, placeHolder: t('要不要自动模式', 'Use auto mode?') }))?.auto;
  };

  const inputName = (title: string, value?: string) => vscode.window.showInputBox({
    title, prompt: t('员工叫什么名字', 'Agent name'), placeHolder: t('比如：官网维护、测试员', 'For example: website upkeep, tester'), value,
    validateInput: v => v.trim() ? undefined : t('名字不能空着', 'Enter a name'),
  });

  const pickStaff = async (title: string, allowNew = false): Promise<Staff | 'new' | undefined> => {
    type Item = vscode.QuickPickItem & { staff?: Staff; isNew?: boolean };
    const items: Item[] = api.list().map(s => ({
      label: s.name,
      description: t(`${TOOL_LABEL[s.tool]} · ${s.sessions.length} 次对话`, `${TOOL_LABEL[s.tool]} · ${plural(s.sessions.length, 'conversation')}`),
      detail: s.cwd ? shortPath(s.cwd) : t('还没定文件夹', 'No folder set'),
      staff: s,
    }));
    if (allowNew) items.push({ label: t('新建员工…', 'New agent…'), isNew: true });
    if (!items.length) {
      const go = await vscode.window.showInformationMessage(t('还没有员工。', 'No agents yet.'), t('新建员工', 'New agent'));
      return go ? 'new' : undefined;
    }
    const pick = await vscode.window.showQuickPick(items, { title, placeHolder: t('选一位员工', 'Choose an agent'), matchOnDescription: true, matchOnDetail: true });
    return pick?.isNew ? 'new' : pick?.staff;
  };

  const openFile = async (file: string, afterHeading?: string) => {
    if (!fs.existsSync(file)) writeAtomic(file, '');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    if (afterHeading) {
      const lines = doc.getText().split('\n');
      const at = lines.findIndex(l => l.trim() === afterHeading);
      if (at >= 0 && at + 2 < lines.length) {
        const pos = new vscode.Position(at + 2, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos));
      }
    }
  };

  const newStaff = async (openRole = true): Promise<Staff | undefined> => {
    const name = await inputName(t('新建员工（1/4）名字', 'New agent (1/4): name'));
    if (!name) return undefined;
    const tool = await pickTool(t('新建员工（2/4）交给谁', 'New agent (2/4): tool'));
    if (!tool) return undefined;
    const cwd = await pickFolder(t('新建员工（3/4）在哪个文件夹', 'New agent (3/4): folder'));
    if (!cwd) return undefined;
    const auto = await pickAuto(t('新建员工（4/4）自动模式', 'New agent (4/4): auto mode'));
    if (auto === undefined) return undefined;
    const staff = await store.create({ name, tool, cwd, auto });
    if (openRole) await openFile(staff.roleFile, FIRST_HEADING);
    return staff;
  };

  const resolveStaff = async (arg: { staffId?: string } | undefined, title: string): Promise<Staff | undefined> => {
    if (arg?.staffId) {
      const s = store.get(arg.staffId);
      if (!s) void vscode.window.showErrorMessage(t('找不到这位员工，可能已经被删掉了。', 'Agent not found. It may have been deleted.'));
      return s;
    }
    const pick = await pickStaff(title);
    return pick === 'new' ? newStaff() : pick;
  };

  const reg = (id: string, fn: (arg?: any) => Promise<unknown>) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (arg?: any) => {
      try { return await fn(arg); }
      catch (e) { void vscode.window.showErrorMessage(t(`没做成：${e instanceof Error ? e.message : String(e)}`, `Failed: ${e instanceof Error ? e.message : String(e)}`)); }
    }));
  };

  reg('claude-sessions.staff.new', () => newStaff());

  reg('claude-sessions.staff.assign', async (arg?: { staffId?: string; task?: string }) => {
    const staff = await resolveStaff(arg, t('给员工派活', 'Assign work to an agent'));
    if (!staff) return;
    const task = arg?.task?.trim() || await vscode.window.showInputBox({
      title: t(`给「${staff.name}」派活`, `Assign work to "${staff.name}"`), prompt: t('这次要它做什么', 'What should it do this time'), placeHolder: t('写清楚要做的事和要交出来的东西', 'Say what to do and what to deliver'),
      validateInput: v => v.trim() ? undefined : t('还没写要做什么', 'Describe the task first'),
    });
    if (!task?.trim()) return;
    await api.assign(staff.id, task);
  });

  reg('claude-sessions.staff.editRole', async (arg?: { staffId?: string }) => {
    const staff = await resolveStaff(arg, t('改哪位员工的岗位说明', 'Edit role: choose an agent'));
    if (staff) await openFile(staff.roleFile);
  });

  reg('claude-sessions.staff.editMemory', async (arg?: { staffId?: string }) => {
    const staff = await resolveStaff(arg, t('看哪位员工的记忆', 'Open memory: choose an agent'));
    if (staff) await openFile(staff.memoryFile);
  });

  reg('claude-sessions.staff.rename', async (arg?: { staffId?: string }) => {
    const staff = await resolveStaff(arg, t('给哪位员工改名', 'Rename: choose an agent'));
    if (!staff) return;
    const name = await inputName(t(`给「${staff.name}」改名`, `Rename "${staff.name}"`), staff.name);
    if (!name || name.trim() === staff.name) return;
    await store.mutate(staff.id, x => { x.name = name.trim(); });
  });

  reg('claude-sessions.staff.settings', async (arg?: { staffId?: string }) => {
    const staff = await resolveStaff(arg, t('改哪位员工的设置', 'Settings: choose an agent'));
    if (!staff) return;
    const title = t(`「${staff.name}」的设置`, `Settings for "${staff.name}"`);
    const what = await vscode.window.showQuickPick([
      { label: t('交给谁', 'Tool'), description: TOOL_LABEL[staff.tool], key: 'tool' },
      { label: t('在哪个文件夹', 'Folder'), description: staff.cwd ? shortPath(staff.cwd) : t('还没定', 'not set'), key: 'cwd' },
      { label: t('自动模式', 'Auto mode'), description: staff.auto ? t('开着', 'on') : t('关着', 'off'), key: 'auto' },
    ], { title, placeHolder: t('改哪一项', 'Which setting to change') });
    if (!what) return;
    if (what.key === 'tool') {
      const tool = await pickTool(title, staff.tool);
      if (tool) await store.mutate(staff.id, x => { x.tool = tool; });
    } else if (what.key === 'cwd') {
      const cwd = await pickFolder(title, staff.cwd);
      if (cwd) await store.mutate(staff.id, x => { x.cwd = cwd; });
    } else {
      const auto = await pickAuto(title, staff.auto);
      if (auto !== undefined) await store.mutate(staff.id, x => { x.auto = auto; });
    }
  });

  reg('claude-sessions.staff.attach', async (arg?: { sessionId?: string; tool?: Tool; staffId?: string }) => {
    if (!arg?.sessionId) return;
    const tool: Tool = isTool(arg.tool) ? arg.tool : 'claude';
    let staff: Staff | undefined;
    if (arg.staffId) staff = store.get(arg.staffId);
    else {
      const pick = await pickStaff(t('把这段对话交给哪位员工', 'Give this conversation to an agent'), true);
      staff = pick === 'new' ? await newStaff(false) : pick;
    }
    if (!staff) return;
    await api.attach(staff.id, arg.sessionId, tool);
  });

  reg('claude-sessions.staff.detach', async (arg?: { sessionId?: string }) => {
    if (arg?.sessionId) await api.detach(arg.sessionId);
  });

  reg('claude-sessions.staff.remove', async (arg?: { staffId?: string }) => {
    const staff = await resolveStaff(arg, t('删除哪位员工', 'Delete: choose an agent'));
    if (!staff) return;
    const trash = t('移到废纸篓', 'Move to Trash');
    const ok = await vscode.window.showWarningMessage(
      t(`删除员工「${staff.name}」？`, `Delete agent "${staff.name}"?`),
      { modal: true, detail: t(`它名下的 ${staff.sessions.length} 次对话都会留着。只有员工记录、岗位说明和记忆这三个文件会移到系统废纸篓，可以从废纸篓找回。`, `Its conversations (${staff.sessions.length}) are kept. Only three files move to the system Trash: the agent record, the role and the memory. You can restore them from there.`) },
      trash,
    );
    if (ok !== trash) return;
    await vscode.workspace.fs.delete(vscode.Uri.file(staff.dir), { recursive: true, useTrash: true });
    store.refresh();
  });

  return api;
}
