// 项目：一段对话属于哪个产品或哪件事。和员工分开记。
// 数据放在 ~/.claude/session-manager/projects.json。
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { t } from './i18n';

export interface Project { id: string; name: string; note?: string }
export interface ProjectsApi {
  list(): Project[];
  ofSession(sessionId: string): Project | undefined;
  setProject(sessionId: string, projectId: string | undefined): Promise<void>;
  create(name: string): Promise<Project>;
  rename(projectId: string, name: string): Promise<void>;
  onDidChange: vscode.Event<void>;
}

interface ProjectsFile { version: 1; projects: Project[]; sessions: Record<string, string> }

export const projectsFile = () => path.join(os.homedir(), '.claude', 'session-manager', 'projects.json');

/** 校验文件内容；读不懂的部分丢掉，不抛错。 */
export function parseProjects(raw: unknown): ProjectsFile {
  const out: ProjectsFile = { version: 1, projects: [], sessions: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  const ids = new Set<string>();
  for (const p of Array.isArray(r.projects) ? r.projects as Record<string, unknown>[] : []) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id)) continue;
    if (typeof p.name !== 'string' || !p.name.trim()) continue;
    ids.add(p.id);
    out.projects.push({ id: p.id, name: p.name.trim(), ...(typeof p.note === 'string' && p.note ? { note: p.note } : {}) });
  }
  if (r.sessions && typeof r.sessions === 'object' && !Array.isArray(r.sessions)) {
    for (const [sid, pid] of Object.entries(r.sessions as Record<string, unknown>)) {
      if (sid && typeof pid === 'string' && ids.has(pid)) out.sessions[sid] = pid;
    }
  }
  return out;
}

function readFile(): ProjectsFile {
  try { return parseProjects(JSON.parse(fs.readFileSync(projectsFile(), 'utf8'))); } catch { return parseProjects(undefined); }
}

function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function activateProjects(context: vscode.ExtensionContext): ProjectsApi {
  const emitter = new vscode.EventEmitter<void>();
  let data = readFile();
  let snapshot = JSON.stringify(data);
  let queue: Promise<unknown> = Promise.resolve();

  const refresh = () => {
    const next = readFile();
    const snap = JSON.stringify(next);
    if (snap === snapshot) return;
    data = next; snapshot = snap;
    emitter.fire();
  };
  /** 从盘上取最新内容再改，避免覆盖别的窗口刚写的东西。 */
  const mutate = <T>(fn: (d: ProjectsFile) => T): Promise<T> => {
    const p = queue.then(() => {
      const d = readFile();
      const result = fn(d);
      writeAtomic(projectsFile(), JSON.stringify(d, null, 2) + '\n');
      refresh();
      return result;
    });
    queue = p.catch(() => undefined);
    return p;
  };

  let timer: NodeJS.Timeout | undefined;
  const debounced = () => { if (timer) clearTimeout(timer); timer = setTimeout(refresh, 300); };
  try {
    fs.mkdirSync(path.dirname(projectsFile()), { recursive: true, mode: 0o700 });
    const watcher = fs.watch(path.dirname(projectsFile()), (_e, name) => {
      if (!name || String(name) === path.basename(projectsFile())) debounced();
    });
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch { /* 监听不了就只在自己写入后刷新 */ }
  context.subscriptions.push(emitter, { dispose: () => { if (timer) clearTimeout(timer); } });

  const api: ProjectsApi = {
    list: () => data.projects.slice(),
    ofSession: (sessionId) => {
      const pid = data.sessions[sessionId];
      return pid ? data.projects.find(p => p.id === pid) : undefined;
    },
    setProject: (sessionId, projectId) => mutate(d => {
      if (!projectId) { delete d.sessions[sessionId]; return; }
      if (!d.projects.some(p => p.id === projectId)) throw new Error(t('找不到这个项目', 'Project not found'));
      d.sessions[sessionId] = projectId;
    }),
    create: (name) => mutate(d => {
      const n = name.trim();
      if (!n) throw new Error(t('项目名不能为空', 'Enter a project name'));
      const same = d.projects.find(p => p.name === n);
      if (same) return same;
      let id = `p-${crypto.randomBytes(3).toString('hex')}`;
      while (d.projects.some(p => p.id === id)) id = `p-${crypto.randomBytes(3).toString('hex')}`;
      const proj: Project = { id, name: n };
      d.projects.push(proj);
      return proj;
    }),
    rename: (projectId, name) => mutate(d => {
      const n = name.trim();
      const proj = d.projects.find(p => p.id === projectId);
      if (!proj) throw new Error(t('找不到这个项目', 'Project not found'));
      if (!n) throw new Error(t('项目名不能为空', 'Enter a project name'));
      proj.name = n;
    }),
    onDidChange: emitter.event,
  };

  const askName = (value?: string) => vscode.window.showInputBox({
    prompt: t('项目名', 'Project name'), value, validateInput: v => v.trim() ? undefined : t('项目名不能为空', 'Enter a project name'),
  });
  const fail = (e: unknown) => { void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e)); };

  context.subscriptions.push(
    vscode.commands.registerCommand('claude-sessions.project.new', async () => {
      const name = await askName();
      if (!name) return undefined;
      try { return await api.create(name); } catch (e) { fail(e); return undefined; }
    }),
    vscode.commands.registerCommand('claude-sessions.project.rename', async (arg?: { projectId?: string }) => {
      let id = arg?.projectId;
      if (!id) {
        const pick = await vscode.window.showQuickPick(
          api.list().map(p => ({ label: p.name, id: p.id })), { placeHolder: t('要改名的项目', 'Project to rename') });
        id = pick?.id;
      }
      const proj = api.list().find(p => p.id === id);
      if (!proj) return;
      const name = await askName(proj.name);
      if (!name || name.trim() === proj.name) return;
      try { await api.rename(proj.id, name); } catch (e) { fail(e); }
    }),
    vscode.commands.registerCommand('claude-sessions.project.move', async (arg?: { sessionId?: string }) => {
      const sessionId = arg?.sessionId;
      if (!sessionId) return;
      const current = api.ofSession(sessionId);
      type Item = vscode.QuickPickItem & { id?: string; action?: 'new' | 'none' };
      const items: Item[] = [
        ...api.list().map(p => ({ label: p.name, id: p.id, description: p.id === current?.id ? t('现在在这里', 'Current') : undefined })),
        { label: t('新建项目…', 'New project…'), action: 'new' },
        ...(current ? [{ label: t('不归到任何项目', 'No project'), action: 'none' } as Item] : []),
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: t('把这段对话放到哪个项目', 'Move this conversation to which project?') });
      if (!pick) return;
      try {
        if (pick.action === 'none') { await api.setProject(sessionId, undefined); return; }
        let id = pick.id;
        if (pick.action === 'new') {
          const name = await askName();
          if (!name) return;
          id = (await api.create(name)).id;
        }
        await api.setProject(sessionId, id);
      } catch (e) { fail(e); }
    }),
  );
  return api;
}
