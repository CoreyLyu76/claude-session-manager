import * as vscode from 'vscode';
import { htmlLang, t } from './i18n';

// 总览面板：把进行中、收藏、最近的对话和用量放在一个 webview 里。
// 布局思路参考 Orca agent IDE（stablyai/orca，MIT）的会话列表与状态点，界面代码为本项目自行实现。

export interface DashSession {
  id: string;
  tool: 'claude' | 'codex';
  name?: string;
  title: string;
  project: string;
  cwd?: string;
  mtime: number;
  named: boolean;
  state?: 'working' | 'waiting' | 'blocked' | 'idle';
  preview?: string;
  /** its last message, one line */
  said?: string;
  /** while working: what it is doing right now, in plain words */
  doing?: string;
  pendingTool?: string;
  /** has a terminal in this window */
  here?: boolean;
  /** its terminal is the active terminal of this window */
  focused?: boolean;
  /** finished or got blocked while the user was not looking */
  unread?: boolean;
  /** the employee this conversation belongs to */
  staffId?: string;
  projectId?: string;
}

export interface DashUsage {
  tool: 'claude' | 'codex';
  windows: { label: string; usedPercent: number; resetsAt?: number }[];
  error?: string;
}

export interface DashStaff { id: string; name: string; tool: 'claude' | 'codex'; cwd?: string; project: string; sessionIds: string[] }

export interface DashData {
  sessions: DashSession[];
  staff?: DashStaff[];
  projects?: { id: string; name: string; sessionIds: string[] }[];
  usage: DashUsage[];
  activeTool: 'claude' | 'codex';
}

export type DashAction =
  | { type: 'open'; id: string; tool: string; auto?: boolean }
  | { type: 'name'; id: string; tool: string }
  | { type: 'unname'; id: string; tool: string }
  | { type: 'new'; worktree?: boolean; auto?: boolean }
  | { type: 'happy'; id: string; tool: string } | { type: 'copy'; id: string; tool: string }
  | { type: 'chat'; id: string; tool: string } | { type: 'run'; command: string }
  | { type: 'hide'; id: string; tool: string } | { type: 'fork'; id: string; tool: string } | { type: 'handoff'; id: string; tool: string } | { type: 'handoffBranch'; id: string; tool: string }
  | { type: 'reply'; id: string; tool: string; text: string }
  | { type: 'staffAssign'; staffId: string; text: string; projectId?: string }
  | { type: 'projectMove'; id: string; tool: string } | { type: 'projectNew' } | { type: 'projectRename'; projectId: string } | { type: 'staffRun'; staffId: string; command: string }
  | { type: 'staffNew' } | { type: 'attach'; id: string; tool: string } | { type: 'detach'; id: string; tool: string }
  | { type: 'search' }
  | { type: 'reveal'; id: string; tool: string }
  | { type: 'usage' }
  | { type: 'refresh' };

export interface DashDeps {
  load(): Promise<DashData>;
  act(a: DashAction): void | Promise<void>;
  onDidChange: vscode.Event<void>;
}

const VIEW_ID = 'claudeSessionsDashboard';
const OPEN_COMMAND = 'claude-sessions.openDashboard';
const DEBOUNCE_MS = 300;

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function buildHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
  const n = nonce();
  const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'dashboard.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'dashboard.js'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${n}'`,
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>${t('总览', 'Overview')}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
}

/** 只放行已知的动作，字段按类型取，避免 webview 传来多余内容。 */
function toAction(m: unknown): DashAction | undefined {
  if (!m || typeof m !== 'object') {
    return undefined;
  }
  const o = m as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id : '';
  const tool = typeof o.tool === 'string' ? o.tool : '';
  switch (o.type) {
    case 'open':
      return id && tool ? { type: 'open', id, tool, auto: o.auto === true } : undefined;
    case 'name':
    case 'unname':
    case 'reveal':
    case 'happy':
    case 'copy':
    case 'chat':
    case 'hide':
    case 'fork':
    case 'handoff':
    case 'handoffBranch':
    case 'attach':
    case 'detach':
    case 'projectMove':
      return id && tool ? { type: o.type, id, tool } : undefined;
    case 'staffNew':
      return { type: 'staffNew' };
    case 'projectNew':
      return { type: 'projectNew' };
    case 'projectRename':
      return typeof o.projectId === 'string' ? { type: 'projectRename', projectId: o.projectId } : undefined;
    case 'staffAssign':
      return typeof o.staffId === 'string' && typeof o.text === 'string' && o.text.trim()
        ? { type: 'staffAssign', staffId: o.staffId, text: o.text.slice(0, 20000), projectId: typeof o.projectId === 'string' ? o.projectId : undefined } : undefined;
    case 'staffRun':
      return typeof o.staffId === 'string' && typeof o.command === 'string'
        ? { type: 'staffRun', staffId: o.staffId, command: o.command } : undefined;
    case 'reply':
      return id && tool && typeof o.text === 'string' && o.text.trim()
        ? { type: 'reply', id, tool, text: o.text.slice(0, 20000) } : undefined;
    case 'new':
      return { type: 'new', worktree: o.worktree === true, auto: o.auto === true };
    case 'run':
      return typeof o.command === 'string' ? { type: 'run', command: o.command } : undefined;
    case 'search':
    case 'usage':
    case 'refresh':
      return { type: o.type };
    default:
      return undefined;
  }
}

export function activateDashboard(
  context: vscode.ExtensionContext,
  deps: DashDeps,
): { refresh(): void } {
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  const targets = new Set<vscode.Webview>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  let panel: vscode.WebviewPanel | undefined;

  const push = async (): Promise<void> => {
    if (targets.size === 0) {
      return;
    }
    const mine = ++seq;
    let data: DashData;
    try {
      data = await deps.load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const w of targets) {
        void w.postMessage({ type: 'error', message });
      }
      return;
    }
    if (mine !== seq) {
      return; // 有更新的一次加载在进行，丢弃这次结果
    }
    for (const w of targets) {
      void w.postMessage({ type: 'data', data });
    }
  };

  const refresh = (): void => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      void push();
    }, DEBOUNCE_MS);
  };

  const attach = (webview: vscode.Webview): vscode.Disposable => {
    webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    webview.html = buildHtml(webview, mediaRoot);
    targets.add(webview);
    const sub = webview.onDidReceiveMessage((m: unknown) => {
      if (m && typeof m === 'object' && (m as { type?: unknown }).type === 'ready') {
        void push();
        return;
      }
      const action = toAction(m);
      if (!action) {
        return;
      }
      Promise.resolve(deps.act(action))
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(t(`操作失败：${message}`, `Action failed: ${message}`));
        })
        .finally(() => {
          if (action.type !== 'search' && action.type !== 'usage') {
            refresh();
          }
        });
    });
    return new vscode.Disposable(() => {
      targets.delete(webview);
      sub.dispose();
    });
  };

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(view) {
      const detach = attach(view.webview);
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          refresh();
        }
      });
      view.onDidDispose(() => detach.dispose());
    },
  };

  const openPanel = (): void => {
    if (panel) {
      panel.reveal();
      return;
    }
    panel = vscode.window.createWebviewPanel(
      'claudeSessionsDashboardPanel',
      t('对话总览', 'Conversation overview'),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaRoot] },
    );
    const detach = attach(panel.webview);
    panel.onDidDispose(() => {
      detach.dispose();
      panel = undefined;
    });
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand(OPEN_COMMAND, openPanel),
    deps.onDidChange(refresh),
    new vscode.Disposable(() => {
      if (timer) {
        clearTimeout(timer);
      }
      panel?.dispose();
    }),
  );

  return { refresh };
}
