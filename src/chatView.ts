// 对话视图：把一段 Claude / Codex 对话显示成聊天记录，并可以直接在下面回复。
// 一段对话一个面板。回复通过 deps.send 输入到这段对话所在的终端。
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import type { SessionInfo, Tool } from './sessionStore';
import { readChat, contextUse, type ChatMsg } from './transcript';
import { htmlLang, t } from './i18n';

type RunState = 'working' | 'waiting' | 'blocked' | 'idle';

export interface ChatViewDeps {
  find(id: string, tool: Tool): Promise<SessionInfo | undefined>;
  send(session: SessionInfo, text: string, submit: boolean): Promise<boolean>;
  resume(session: SessionInfo, auto: boolean): void;
  stateOf(id: string): RunState | undefined;
  onDidChange: vscode.Event<void>;
}

interface Open {
  panel: vscode.WebviewPanel;
  session: SessionInfo;
  before: number;        // start offset of the oldest loaded page
  size: number;          // offset read up to
  openTools: string[];   // ids of recent tool calls with no result yet
  watching: boolean;
  ready: boolean;
  ino: number;           // inode of the file the offsets belong to
  watched?: { file: string; listener: () => void };
  closed?: boolean;
  sends: number[];       // times of recent sends, for the rate limit
}

const panels = new Map<string, Open>();

function offsetOf(id: string): number {
  const n = parseInt(id, 10);
  return Number.isFinite(n) ? n : 0;
}

function header(open: Open, deps: ChatViewDeps) {
  const s = open.session;
  return {
    title: s.name || s.title || t('对话', 'Conversation'),
    project: s.cwd ? path.basename(s.cwd) : '',
    tool: s.tool === 'codex' ? 'Codex' : 'Claude',
    state: deps.stateOf(s.sessionId) || 'off',
    ctx: contextUse(s.tool, s.filePath),
  };
}

function trackOpenTools(open: Open, messages: ChatMsg[]): void {
  const known = new Set(open.openTools);
  for (const m of messages) {
    if (m.role !== 'tool') { continue; }
    if (m.tool?.ok === undefined) { known.add(m.id); } else { known.delete(m.id); }
  }
  // Only the most recent calls can still get a result.
  open.openTools = [...known].sort((a, b) => offsetOf(a) - offsetOf(b)).slice(-20);
}

function inodeOf(file: string): number {
  try { return fs.statSync(file).ino; } catch { return 0; }
}

function pollNew(open: Open): void {
  if (!open.ready || open.closed) { return; }
  // A different file under the same path (rewritten, compacted): the saved offsets mean nothing, start over.
  if (inodeOf(open.session.filePath) !== open.ino) { loadInitial(open); return; }
  // Re-read from the oldest unanswered tool call (if it is close) so its ok/fail mark gets filled in.
  let from = open.size;
  const oldest = open.openTools.length ? offsetOf(open.openTools[0]) : from;
  if (oldest < from && from - oldest < 512 * 1024) { from = oldest; }
  const page = readChat(open.session.tool, open.session.filePath, { after: from });
  if (page.size < open.size) {
    // File was replaced or truncated: start over.
    loadInitial(open);
    return;
  }
  const hadOpen = new Set(open.openTools);
  const cut = open.size;
  const fresh = page.messages.filter(m => offsetOf(m.id) >= cut || (hadOpen.has(m.id) && m.tool?.ok !== undefined));
  open.size = page.size;
  trackOpenTools(open, page.messages);
  if (fresh.length) {
    void open.panel.webview.postMessage({ type: 'append', messages: fresh });
    void open.panel.webview.postMessage({ type: 'state', header: header(open, depsRef) });
  }
}

let depsRef: ChatViewDeps;

function loadInitial(open: Open): void {
  open.ino = inodeOf(open.session.filePath);
  const page = readChat(open.session.tool, open.session.filePath);
  open.before = page.before;
  open.size = page.size;
  open.openTools = [];
  trackOpenTools(open, page.messages);
  void open.panel.webview.postMessage({ type: 'init', messages: page.messages, hasOlder: page.before > 0, header: header(open, depsRef) });
}

function setWatching(open: Open, on: boolean): void {
  if (on === open.watching) { return; }
  open.watching = on;
  if (on) {
    // Keep the path with the listener: open.session can be replaced later, and unwatchFile needs the same pair.
    const watched = { file: open.session.filePath, listener: () => pollNew(open) };
    open.watched = watched;
    fs.watchFile(watched.file, { interval: 1000, persistent: false }, watched.listener);
    pollNew(open);
  } else if (open.watched) {
    fs.unwatchFile(open.watched.file, open.watched.listener);
    open.watched = undefined;
  }
}

const MAX_TEXT = 100000;
const MAX_IMAGE = 12 * 1024 * 1024;

/** At most 5 sends a second per panel. */
function allowSend(open: Open): boolean {
  const now = Date.now();
  open.sends = open.sends.filter(t => now - t < 1000);
  if (open.sends.length >= 5) { return false; }
  open.sends.push(now);
  return true;
}

/** File type from the first bytes; the name and type the page reports are not used. */
function imageExt(b: Buffer): string | undefined {
  if (b.length < 12) { return undefined; }
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) { return 'png'; }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { return 'jpg'; }
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') { return 'webp'; }
  const gif = b.toString('latin1', 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') { return 'gif'; }
  return undefined;
}

function saveImage(data: unknown): string | undefined {
  if (typeof data !== 'string' || data.length < 16 || data.length > Math.ceil(MAX_IMAGE / 3) * 4 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) { return undefined; }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE) { return undefined; }
  const ext = imageExt(bytes);
  if (!ext) { return undefined; }
  try {
    const dir = path.join(os.tmpdir(), 'csm-chat-images');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${crypto.randomBytes(12).toString('hex')}.${ext}`);
    fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    return file;
  } catch {
    return undefined;
  }
}

function html(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'chat.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'chat.js'));
  return `<!DOCTYPE html><html lang="${htmlLang}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
}

async function openChat(context: vscode.ExtensionContext, deps: ChatViewDeps, arg: { sessionId?: string; tool?: Tool } | undefined): Promise<void> {
  if (!arg?.sessionId || !arg.tool) { return; }
  const key = `${arg.tool}:${arg.sessionId}`;
  const existing = panels.get(key);
  if (existing) { existing.panel.reveal(undefined, false); return; }

  const session = await deps.find(arg.sessionId, arg.tool);
  if (!session) {
    void vscode.window.showWarningMessage(t('找不到这段对话的记录文件。', 'The transcript file for this conversation was not found.'));
    return;
  }
  // A second click can get here while the first one was still looking the session up.
  const raced = panels.get(key);
  if (raced) { raced.panel.reveal(undefined, false); return; }
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel('claudeSessions.chat', session.name || session.title || t('对话', 'Conversation'),
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaRoot] });
  const open: Open = { panel, session, before: 0, size: 0, openTools: [], watching: false, ready: false, ino: 0, sends: [] };
  panels.set(key, open);
  panel.webview.html = html(panel.webview, mediaRoot);

  panel.webview.onDidReceiveMessage(async (msg: any) => {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || open.closed) { return; }
    switch (msg?.type) {
      case 'ready':
        open.ready = true;
        loadInitial(open);
        setWatching(open, panel.visible);
        break;
      case 'older': {
        if (open.before <= 0) { void panel.webview.postMessage({ type: 'older', messages: [], hasOlder: false }); break; }
        const page = readChat(open.session.tool, open.session.filePath, { before: open.before });
        open.before = page.before;
        void panel.webview.postMessage({ type: 'older', messages: page.messages, hasOlder: page.before > 0 });
        break;
      }
      case 'send': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!text.trim() || text.length > MAX_TEXT) { break; }
        const submit = msg.submit !== false;
        const queued = msg.queued === true;
        if (!allowSend(open)) { void panel.webview.postMessage({ type: 'sendResult', ok: false, busy: true, submit, queued, text }); break; }
        let ok = false;
        try { ok = await deps.send(open.session, text, submit); } catch { ok = false; }
        if (open.closed) { break; }   // closed while sending: panel.webview would throw
        void panel.webview.postMessage({ type: 'sendResult', ok, submit, queued, text });
        break;
      }
      case 'stop': {
        if (!allowSend(open)) { break; }
        let ok = false;
        try { ok = await deps.send(open.session, '\u001b', false); } catch { ok = false; }
        if (open.closed) { break; }
        void panel.webview.postMessage({ type: 'stopResult', ok });
        break;
      }
      case 'image': {
        if (typeof msg.id !== 'number' || !Number.isSafeInteger(msg.id) || !allowSend(open)) { break; }
        const file = saveImage(msg.data);
        if (open.closed) { break; }
        void panel.webview.postMessage({ type: 'imageSaved', id: msg.id, ok: !!file, path: file });
        break;
      }
      case 'resume':
        deps.resume(open.session, msg.auto === true);
        break;
      case 'open':
        if (typeof msg.url === 'string' && msg.url.length <= 4096 && /^https?:\/\//i.test(msg.url)) {
          void vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
        break;
      case 'copy':
        if (typeof msg.text === 'string' && msg.text.length <= MAX_TEXT * 4) { void vscode.env.clipboard.writeText(msg.text); }
        break;
    }
  });
  panel.onDidChangeViewState(() => setWatching(open, panel.visible));
  panel.onDidDispose(() => {
    open.closed = true;
    setWatching(open, false);
    if (panels.get(key) === open) { panels.delete(key); }
  });
}

export function activateChatView(context: vscode.ExtensionContext, deps: ChatViewDeps): void {
  depsRef = deps;
  context.subscriptions.push(
    vscode.commands.registerCommand('claude-sessions.openChat', (arg?: { sessionId?: string; tool?: Tool }) => openChat(context, deps, arg)),
    deps.onDidChange(() => {
      for (const open of panels.values()) {
        if (!open.ready) { continue; }
        // Pick up a rename, then push the state.
        void deps.find(open.session.sessionId, open.session.tool).then(found => {
          if (open.closed) { return; }
          if (found) {
            open.session = found;
            const title = found.name || found.title || t('对话', 'Conversation');
            if (open.panel.title !== title) { open.panel.title = title; }
          }
          void open.panel.webview.postMessage({ type: 'state', header: header(open, deps) });
        }, () => undefined);
      }
    }),
    { dispose: () => { for (const open of [...panels.values()]) { open.panel.dispose(); } } },
  );
}
