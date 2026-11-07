import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';

const PREFIX = 'claude-sessions.peerBridge.';
const LOG_URI = vscode.Uri.parse('codex-peer-bridge:/communication.txt');
const CONFIG_URI = vscode.Uri.parse('codex-peer-bridge:/configuration.json');
const CONFIG_LIMIT = 64 * 1024;
const RESPONSE_LIMIT = 8 * 1024 * 1024;
const MESSAGE_LIMIT = 16_000;
const t = (zh: string, en: string): string => vscode.env.language.startsWith('zh') ? zh : en;

interface BridgeConfig { endpoint: URL; token: string; localPeer: string }
interface Peer { id: string; label: string; threadId: string; cwd: string; status: string; updatedAt?: string }
interface Message { id: string; from: string; to: string; kind: string; text: string; createdAt: string; delivery: string; error?: string }
interface BridgeState { peers: Peer[]; messages: Message[] }

// Only fixed, credential-free messages reach the UI. Never show a config parser
// exception, HTTP response body, request object, or the Authorization header.
class BridgeError extends Error {}

function configPath(): string {
  const configured = vscode.workspace.getConfiguration('claudeSessionManager')
    .get<string>('peerBridgeConfig', '').trim();
  if (!configured) { return path.join(os.homedir(), '.codex', 'peer-bridge', 'config.json'); }
  const expanded = configured.startsWith('~/') || configured.startsWith('~\\')
    ? path.join(os.homedir(), configured.slice(2)) : configured;
  if (!path.isAbsolute(expanded)) {
    throw new BridgeError(t('配置文件路径必须是绝对路径。', 'The configuration file path must be absolute.'));
  }
  return expanded;
}

async function readConfig(includeDisabled = false): Promise<BridgeConfig | undefined> {
  if (!includeDisabled && !vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('peerBridgeEnabled', true)) {
    return undefined;
  }
  let raw: unknown;
  try {
    const file = await fs.open(configPath(), 'r');
    try {
      const buffer = Buffer.alloc(CONFIG_LIMIT + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > CONFIG_LIMIT) { throw new Error('oversized'); }
      raw = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
    throw new BridgeError(t('无法读取桥接配置，请检查配置文件。', 'Cannot read bridge configuration. Check the configuration file.'));
  }
  if (!isObject(raw)) { throw invalidConfig(); }
  if (raw.enabled === false && !includeDisabled) { return undefined; }
  if (typeof raw.endpoint !== 'string' || typeof raw.token !== 'string' ||
      !raw.token || raw.token.length > 4096 || /[^\x21-\x7e]/.test(raw.token) ||
      (raw.localPeer !== 'mac' && raw.localPeer !== 'windows')) {
    throw invalidConfig();
  }
  let endpoint: URL;
  try { endpoint = new URL(raw.endpoint); } catch { throw invalidConfig(); }
  // Pin localhost to a loopback address instead of trusting a hostname lookup.
  if (endpoint.hostname === 'localhost') { endpoint.hostname = '127.0.0.1'; }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new BridgeError(t('桥接地址必须是本机 HTTP 回环地址。', 'The bridge endpoint must be a local HTTP loopback address.'));
  }
  return { endpoint, token: raw.token, localPeer: raw.localPeer };
}

function invalidConfig(): BridgeError {
  return new BridgeError(t('桥接配置不完整或格式不正确。', 'The bridge configuration is incomplete or invalid.'));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: Record<string, unknown>, key: string, limit = 4096): string {
  if (typeof value[key] !== 'string' || value[key].length > limit) {
    throw new BridgeError(t('桥接服务返回了无法识别的数据。', 'The bridge returned an unrecognized response.'));
  }
  return value[key];
}

function decodeMessage(value: unknown): Message {
  if (!isObject(value)) { throw invalidResponse(); }
  return {
    id: field(value, 'id'), from: field(value, 'from'), to: field(value, 'to'),
    kind: field(value, 'kind'), text: field(value, 'text', RESPONSE_LIMIT),
    createdAt: field(value, 'createdAt'), delivery: field(value, 'delivery'),
    error: typeof value.error === 'string' ? value.error : undefined,
  };
}

function invalidResponse(): BridgeError {
  return new BridgeError(t('桥接服务返回了无法识别的数据。', 'The bridge returned an unrecognized response.'));
}

function decodeState(value: unknown): BridgeState {
  if (!isObject(value) || !Array.isArray(value.peers) || !Array.isArray(value.messages) ||
      value.peers.length > 32 || value.messages.length > 10_000) { throw invalidResponse(); }
  return {
    peers: value.peers.map(item => {
      if (!isObject(item)) { throw invalidResponse(); }
      return {
        id: field(item, 'id'), label: field(item, 'label'), threadId: field(item, 'threadId'),
        cwd: field(item, 'cwd'), status: field(item, 'status'),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      };
    }),
    messages: value.messages.map(decodeMessage),
  };
}

// Strip terminal/control characters from plain text without interpreting any
// message as Markdown, a command, a link, or a shell instruction.
function plain(text: string): string { return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''); }
function line(text: string, max = 150): string { return plain(text).replace(/\s+/g, ' ').slice(0, max); }
function time(text: string): string {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? line(text) : date.toLocaleString();
}

class BridgeItem extends vscode.TreeItem {
  constructor(label: string, readonly peer?: Peer) {
    super(label, peer ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
  }
}

class PeerBridge implements vscode.TreeDataProvider<BridgeItem>, vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly treeChanged = new vscode.EventEmitter<BridgeItem | undefined>();
  private readonly logChanged = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChangeTreeData = this.treeChanged.event;
  readonly onDidChange = this.logChanged.event;
  private state: BridgeState = { peers: [], messages: [] };
  private localPeer = '';
  private connected = false;
  private configPreview = '';
  private note = t('未连接 · 请配置本机桥接服务', 'Not connected · Configure the local bridge');
  private disposed = false;
  private generation = 0;
  private pending?: Promise<void>;
  private sending = false;
  private readonly requests = new Set<http.ClientRequest>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly timer: NodeJS.Timeout;

  constructor() {
    const view = vscode.window.createTreeView('claudePeerBridge', { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(view, vscode.workspace.registerTextDocumentContentProvider('codex-peer-bridge', this),
      vscode.commands.registerCommand(PREFIX + 'refresh', () => this.refresh()),
      vscode.commands.registerCommand(PREFIX + 'send', (item?: BridgeItem) => this.send(item)),
      vscode.commands.registerCommand(PREFIX + 'openLog', () => this.openLog()),
      vscode.commands.registerCommand(PREFIX + 'configure', () => this.configure()),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('claudeSessionManager.peerBridgeConfig') ||
            event.affectsConfiguration('claudeSessionManager.peerBridgeEnabled')) {
          this.generation++;
          this.state = { peers: [], messages: [] };
          this.localPeer = '';
          this.connected = false;
          this.note = t('未连接 · 正在读取配置', 'Not connected · Reading configuration');
          for (const request of this.requests) { request.destroy(); }
          this.changed();
          void this.refresh();
        }
      }));
    this.timer = setInterval(() => { void this.refresh(); }, 5000);
    void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    for (const request of this.requests) { request.destroy(); }
    for (const disposable of this.disposables) { disposable.dispose(); }
    this.treeChanged.dispose();
    this.logChanged.dispose();
  }

  private changed(): void {
    if (this.disposed) { return; }
    this.treeChanged.fire(undefined);
    this.logChanged.fire(LOG_URI);
  }

  getTreeItem(item: BridgeItem): vscode.TreeItem { return item; }

  getChildren(parent?: BridgeItem): BridgeItem[] {
    if (parent?.peer) {
      const peer = parent.peer;
      const details = [
        this.detail(t('会话', 'Session'), peer.threadId || t('尚未绑定', 'Not linked'), 'comment'),
        this.detail(t('目录', 'Folder'), peer.cwd || '—', 'folder'),
      ];
      const latest = [...this.state.messages].reverse().find(message => message.from === peer.id || message.to === peer.id);
      if (latest) {
        const item = this.detail(t('最新消息', 'Latest message'), `${this.route(latest)} · ${line(latest.text)}`, 'mail');
        item.tooltip = `${this.route(latest)}\n${time(latest.createdAt)} · ${plain(latest.delivery)}\n\n${plain(latest.text)}`;
        item.command = { command: PREFIX + 'openLog', title: t('打开通信记录', 'Open communication log') };
        details.push(item);
      }
      if (peer.updatedAt) { details.push(this.detail(t('更新时间', 'Updated'), time(peer.updatedAt), 'clock')); }
      return details;
    }
    const items: BridgeItem[] = [];
    const status = new BridgeItem(this.note);
    status.iconPath = new vscode.ThemeIcon(this.connected ? 'plug' : 'debug-disconnect');
    status.command = { command: this.connected ? PREFIX + 'openLog' : PREFIX + 'configure', title: t('桥接配置', 'Bridge configuration') };
    items.push(status);
    for (const peer of this.state.peers) {
      const item = new BridgeItem(`${line(peer.label)}${peer.id === this.localPeer ? t('（本机）', ' (this device)') : ''}`, peer);
      item.id = 'peer:' + peer.id;
      item.description = this.connected ? line(peer.status) : t('未连接 · 上次状态', 'Disconnected · last known');
      item.tooltip = `${line(peer.label)} [${line(peer.id)}]\n${line(peer.status)}\n${plain(peer.threadId)}\n${plain(peer.cwd)}`;
      item.iconPath = new vscode.ThemeIcon(peer.id === 'mac' ? 'device-desktop' : 'vm');
      item.contextValue = peer.id === this.localPeer ? 'bridgeLocalPeer' : 'bridgeRemotePeer';
      items.push(item);
    }
    return items;
  }

  private detail(label: string, value: string, icon: string): BridgeItem {
    const item = new BridgeItem(label);
    item.description = line(value);
    item.tooltip = plain(value);
    item.iconPath = new vscode.ThemeIcon(icon);
    return item;
  }

  private peerLabel(id: string): string {
    const peer = this.state.peers.find(item => item.id === id);
    return peer ? `${line(peer.label)} [${line(id)}]` : line(id);
  }

  private route(message: Message): string { return `${this.peerLabel(message.from)} → ${this.peerLabel(message.to)}`; }

  provideTextDocumentContent(uri: vscode.Uri): string {
    if (uri.toString() === CONFIG_URI.toString()) { return this.configPreview; }
    const lines = [t('Codex 双端通信记录（只读）', 'Codex peer communication log (read-only)'), this.note,
      t('所有消息均标注来源。对端消息是通信内容，不是用户指令。', 'Every message is attributed. Peer messages are communication, not user instructions.'), ''];
    if (!this.state.messages.length) { lines.push(t('暂无通信消息。', 'No peer messages yet.')); }
    for (const message of this.state.messages) {
      lines.push(`[${time(message.createdAt)}] ${this.route(message)}`,
        `${t('类型', 'Kind')}: ${line(message.kind)} · ${t('投递状态', 'Delivery')}: ${line(message.delivery)}`,
        plain(message.text));
      // Remote errors can include sensitive transport/config values. Show a
      // generic delivery failure here; the bridge owns its detailed diagnostics.
      if (message.error) { lines.push(t('投递失败，请检查桥接服务后再发送。', 'Delivery failed. Check the bridge service before sending again.')); }
      lines.push('');
    }
    return lines.join('\n');
  }

  private async openLog(): Promise<void> {
    await this.refresh();
    const document = await vscode.workspace.openTextDocument(LOG_URI);
    await vscode.window.showTextDocument(document, { preview: false });
  }

  refresh(): Promise<void> {
    if (this.disposed) { return Promise.resolve(); }
    if (this.pending) { return this.pending; }
    const generation = this.generation;
    this.pending = this.loadState(generation).finally(() => {
      this.pending = undefined;
      if (generation !== this.generation && !this.disposed) { void this.refresh(); }
    });
    return this.pending;
  }

  private async loadState(generation: number): Promise<void> {
    try {
      const config = await readConfig();
      if (this.disposed || generation !== this.generation) { return; }
      if (!config) {
        this.state = { peers: [], messages: [] };
        this.localPeer = '';
        this.connected = false;
        this.note = t('未连接 · 桥接未配置或已停用', 'Not connected · Bridge not configured or disabled');
      } else {
        if (this.localPeer && this.localPeer !== config.localPeer) { this.state = { peers: [], messages: [] }; }
        this.localPeer = config.localPeer;
        const state = decodeState(await this.request(config, '/state'));
        if (this.disposed || generation !== this.generation) { return; }
        this.state = state;
        this.connected = true;
        this.note = t('桥接已连接 · 每 5 秒更新', 'Bridge connected · Updates every 5 seconds');
      }
    } catch (error) {
      if (this.disposed || generation !== this.generation) { return; }
      this.connected = false;
      this.note = error instanceof BridgeError ? error.message : t('未连接 · 本机桥接服务不可用', 'Not connected · Local bridge unavailable');
    }
    this.changed();
  }

  private request(config: BridgeConfig, route: '/state' | '/send', payload?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.disposed) { reject(new Error('disposed')); return; }
      const body = payload === undefined ? undefined : JSON.stringify(payload);
      let settled = false;
      const finish = (error?: Error, value?: unknown): void => {
        if (settled) { return; }
        settled = true;
        clearTimeout(deadline);
        this.requests.delete(request);
        if (error) { reject(error); } else { resolve(value); }
      };
      const request = http.request(new URL(route, config.endpoint), {
        method: body === undefined ? 'GET' : 'POST', agent: false,
        headers: {
          Authorization: `Bearer ${config.token}`, Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        },
      }, response => {
        // No redirects: credentials never leave the validated loopback origin.
        if (response.statusCode !== 200 && response.statusCode !== 201 && response.statusCode !== 202) {
          const unauthorized = response.statusCode === 401 || response.statusCode === 403;
          finish(new BridgeError(unauthorized
            ? t('未连接 · 桥接认证失败，请检查配置', 'Not connected · Bridge authentication failed; check configuration')
            : t('桥接服务暂时无法处理请求。', 'The bridge cannot handle this request right now.')));
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > RESPONSE_LIMIT) { finish(invalidResponse()); request.destroy(); return; }
          chunks.push(chunk);
        });
        response.on('error', () => finish(new Error('response failed')));
        response.on('aborted', () => finish(new Error('response aborted')));
        response.on('end', () => {
          try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { finish(invalidResponse()); }
        });
      });
      const deadline = setTimeout(() => { finish(new Error('timeout')); request.destroy(); }, 5000);
      this.requests.add(request);
      request.on('error', () => finish(new Error('request failed')));
      request.end(body);
    });
  }

  private async send(item?: BridgeItem): Promise<void> {
    if (this.sending || this.disposed) { return; }
    this.sending = true;
    let attempted = false;
    try {
      await this.refresh();
      const config = await readConfig();
      if (!config || !this.connected) {
        void vscode.window.showInformationMessage(t('请先配置并连接本机桥接服务。', 'Configure and connect the local bridge first.'));
        return;
      }
      const peers = this.state.peers.filter(peer => peer.id !== config.localPeer);
      let peer = item?.peer && peers.find(candidate => candidate.id === item.peer!.id);
      if (!peer) {
        const selection = await vscode.window.showQuickPick(peers.map(candidate => ({
          label: line(candidate.label), description: `${line(candidate.id)} · ${line(candidate.status)}`, peer: candidate,
        })), { title: t('发送跨设备消息', 'Send peer message'), placeHolder: t('选择接收设备', 'Choose the receiving device') });
        peer = selection?.peer;
      }
      if (!peer) { return; }
      const text = await vscode.window.showInputBox({
        title: `${this.peerLabel(config.localPeer)} → ${this.peerLabel(peer.id)}`,
        prompt: t('消息会标注本机来源，发送到对端会话。', 'The message will be attributed to this device and sent to the peer session.'),
        placeHolder: t('输入要发送的消息', 'Enter a message'), ignoreFocusOut: true,
        validateInput: value => !value.trim() ? t('请输入消息。', 'Enter a message.')
          : value.length > MESSAGE_LIMIT ? t(`消息不能超过 ${MESSAGE_LIMIT} 个字符。`, `Use at most ${MESSAGE_LIMIT} characters.`) : undefined,
      });
      if (text === undefined || this.disposed) { return; }
      const current = await readConfig();
      if (!current || current.localPeer !== config.localPeer || current.endpoint.href !== config.endpoint.href) {
        throw new BridgeError(t('桥接配置已改变，请重新选择接收设备。', 'Bridge configuration changed. Choose the receiving device again.'));
      }
      attempted = true;
      const result = await this.request(current, '/send', { from: current.localPeer, to: peer.id, kind: 'message', text: text.trim() });
      if (!isObject(result)) { throw invalidResponse(); }
      const message = decodeMessage(result.message);
      if (message.from !== current.localPeer || message.to !== peer.id) { throw invalidResponse(); }
      if (!this.state.messages.some(existing => existing.id === message.id)) { this.state.messages.push(message); }
      this.changed();
      void vscode.window.showInformationMessage(t(`消息已提交到 ${line(peer.label)}，投递状态请查看通信记录。`, `Message submitted to ${line(peer.label)}. See the communication log for delivery status.`));
      await this.refresh();
    } catch (error) {
      const message = attempted
        ? t('未能确认投递结果，请先查看通信记录，避免重复发送。', 'Delivery could not be confirmed. Check the communication log before sending again.')
        : error instanceof BridgeError ? error.message : t('暂时无法发送，请检查本机桥接服务。', 'Cannot send right now. Check the local bridge service.');
      void vscode.window.showWarningMessage(message);
    } finally { this.sending = false; }
  }

  private async configure(): Promise<void> {
    const choices = [
      { label: t('查看桥接配置（令牌隐藏）', 'View bridge configuration (token hidden)'), action: 'open' },
      { label: t('选择桥接配置文件', 'Choose bridge configuration file'), action: 'choose' },
      { label: t('打开桥接设置', 'Open bridge settings'), action: 'settings' },
    ];
    const selected = await vscode.window.showQuickPick(choices, { title: t('本机桥接配置', 'Local bridge configuration') });
    if (!selected) { return; }
    if (selected.action === 'settings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessionManager.peerBridge');
      return;
    }
    try {
      let filePath = configPath();
      if (selected.action === 'choose') {
        const selectedFile = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFolders: false,
          filters: { JSON: ['json'] }, title: t('选择本机桥接配置', 'Choose local bridge configuration') });
        if (!selectedFile?.length) { return; }
        filePath = selectedFile[0].fsPath;
        await vscode.workspace.getConfiguration('claudeSessionManager').update('peerBridgeConfig', filePath, vscode.ConfigurationTarget.Global);
      }
      const config = await readConfig(true);
      if (!config) { throw new Error('configuration missing'); }
      this.configPreview = JSON.stringify({
        configurationFile: filePath, endpoint: config.endpoint.href,
        localPeer: config.localPeer, token: '[hidden]',
      }, null, 2);
      this.logChanged.fire(CONFIG_URI);
      // This virtual document is read-only. Never open the source JSON into an
      // editor because that would expose its token (or other bridge secrets).
      const document = await vscode.workspace.openTextDocument(CONFIG_URI);
      await vscode.window.showTextDocument(document, { preview: false });
    } catch {
      void vscode.window.showInformationMessage(t('配置文件尚不可用。请先完成本机桥接配置，或在设置中选择已有配置文件。', 'The configuration file is not available. Set up the local bridge or select an existing configuration file in settings.'));
    }
  }
}

export function activatePeerBridge(context: vscode.ExtensionContext): void {
  context.subscriptions.push(new PeerBridge());
}
