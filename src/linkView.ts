import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Destination, linkKey, parseLine, Span } from './conversationLinks';
import { openOutside } from './externalOpen';
import { t } from './i18n';
import { dropMissing } from './linkHistory';
import { SessionInfo, SessionWorker, Tool } from './sessionStore';
import { cwdOf, forgetSession, isChat, rememberSession, sessionBinding } from './terminalSession';

const ns = 'claude-sessions.';
const choose = t('选择对话', 'Choose a conversation');
const older = t('显示更早的链接', 'Show older links');
const copyLabel = t('复制地址', 'Copy address');
const plain = (s: string) => s.replace(/[\r\n\t]/g, ' ').replace(/\$\(/g, '$ (');
const desc = (t: Destination) => t.kind === 'web' ? new URL(t.target).host : path.basename(t.target);
const detail = (t: Destination) => t.kind === 'web' ? t.target : t.target.replace(process.env.HOME + '/', '~/');

class LinkItem extends vscode.TreeItem {
  constructor(readonly to: Destination) {
    super(plain(to.label));
    this.tooltip = t('在外部打开\n', 'Open outside VS Code\n') + plain(to.target);
    this.description = plain(to.label === desc(to) ? detail(to) : desc(to));
    this.iconPath = new vscode.ThemeIcon(to.kind === 'web' ? 'globe' : 'file');
    this.contextValue = to.kind === 'web' ? 'chatWebLink' : 'chatLocalLink';
    this.command = { command: ns + 'openLink', title: t('在外部打开', 'Open outside VS Code'), arguments: [this] };
    if (to.kind === 'local') {
      this.resourceUri = vscode.Uri.file(to.target);
      this.iconPath = vscode.ThemeIcon.File;
    }
  }
}

class ChatSpan extends vscode.TerminalLink {
  constructor(start: number, length: number, readonly options: Destination[]) {
    super(start, length, options.length === 1 ? t('外部打开 · ', 'Open outside · ') + plain(detail(options[0])) : t('选择要打开的同名链接', 'Choose which link with this name to open'));
  }
}

async function pickLink(links: Destination[], placeholder: string, more = false) {
  const items: (vscode.QuickPickItem & { to?: Destination })[] = links.map(to => ({
    label: (to.kind === 'web' ? '$(globe) ' : '$(file) ') + plain(to.label),
    detail: plain(detail(to)), to,
    buttons: [
      ...(to.kind === 'local' ? [{ iconPath: new vscode.ThemeIcon('folder-opened'), tooltip: t('在文件夹中显示', 'Show in folder') }] : []),
      { iconPath: new vscode.ThemeIcon('copy'), tooltip: copyLabel }
    ]
  }));
  if (more) { items.push({ label: '$(history) ' + older, alwaysShow: true }); }
  const picker = vscode.window.createQuickPick<typeof items[number]>();
  picker.title = placeholder;
  picker.placeholder = t('回车在外部打开，或搜索名称、网址、文件路径', 'Press Enter to open outside VS Code, or search by name, URL or file path');
  picker.matchOnDetail = true;
  picker.items = items;
  return new Promise<boolean>(resolve => {
    let loadOlder = false;
    picker.onDidAccept(() => {
      const item = picker.activeItems[0];
      if (!item) { return; }
      loadOlder = !item.to;
      picker.hide();
      if (item.to) { void openOutside(item.to); }
    });
    picker.onDidTriggerItemButton(({ item, button }) => {
      if (!item.to) { return; }
      picker.hide();
      if (button.tooltip === copyLabel) { void vscode.env.clipboard.writeText(item.to.target); }
      else { void openOutside(item.to, true); }
    });
    picker.onDidHide(() => { picker.dispose(); resolve(loadOlder); });
    picker.show();
  });
}

// OSC 8 labels may have no target text in the terminal buffer. Match only
// labels that actually occurred in this particular chat. Never guess between
// two different "查看原图" destinations.
function visibleLabels(line: string, links: Destination[], occupied: Span[]): ChatSpan[] {
  const found: ChatSpan[] = [];
  const byLabel = new Map<string, Destination[]>();
  for (const to of links) {
    if (to.label.length < 2 || !line.includes(to.label)) { continue; }
    const entries = byLabel.get(to.label) ?? [];
    entries.push(to);
    byLabel.set(to.label, entries);
  }
  for (const [name, options] of [...byLabel].sort(([a], [b]) => b.length - a.length)) {
    for (let i = line.indexOf(name); i !== -1; i = line.indexOf(name, i + name.length)) {
      const overlaps = (start: number, size: number) => i < start + size && start < i + name.length;
      if (occupied.some(s => overlaps(s.start, s.length)) || found.some(s => overlaps(s.startIndex, s.length))) { continue; }
      found.push(new ChatSpan(i, name.length, options));
    }
  }
  return found;
}

export function activateLinks(context: vscode.ExtensionContext, currentTool: () => Tool): void {
  const worker = new SessionWorker();
  const changes = new vscode.EventEmitter<void>();
  const view = vscode.window.createTreeView<vscode.TreeItem>('claudeSessionLinksPane', {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getTreeItem: item => item,
      getChildren: () => {
        const items: vscode.TreeItem[] = links.map(to => new LinkItem(to));
        if (before > 0) {
          const next = new vscode.TreeItem(older);
          next.iconPath = new vscode.ThemeIcon('history');
          next.command = { title: older, command: ns + 'olderLinks' };
          items.push(next);
        }
        return items;
      }
    }
  });
  let active: vscode.Terminal | undefined;
  let session: SessionInfo | undefined;
  let links: Destination[] = [];
  let before = 0, size = 0, inode = 0, epoch = 0;
  let job: Promise<void> = Promise.resolve();
  let watch: vscode.Disposable | undefined;
  let retry: NodeJS.Timeout | undefined;
  const launcher = vscode.window.createStatusBarItem('sessionLinks', vscode.StatusBarAlignment.Left, 57);
  launcher.name = t('文件和链接', 'Files & links');
  launcher.command = ns + 'showLinks';
  launcher.tooltip = t('查看这段对话里的文件和链接，在外部应用打开', 'Show the files and links in this conversation and open them in other apps');
  const last = vscode.window.createStatusBarItem('latestSessionLink', vscode.StatusBarAlignment.Left, 56);
  last.name = t('打开最新的文件或链接', 'Open the newest file or link');

  function draw(message?: string) {
    const title = session?.name || session?.title || '';
    view.description = title ? plain(title).slice(0, 32) : '';
    view.message = message ?? (links.length ? undefined : session ? t('这段回复中还没有链接。', 'No links in these replies yet.') : t('切换到对话终端，或点右上角选择对话。', 'Switch to a conversation terminal, or choose a conversation at the top right.'));
    changes.fire();
    launcher.text = t('$(link) 文件和链接', '$(link) Files & links') + (links.length ? ' ' + links.length : '');
    const chat = active && isChat(active);
    if (chat) { launcher.show(); } else { launcher.hide(); }
    if (chat && links.length) {
      const item = new LinkItem(links[0]);
      const preview = /^http:\/\/127\.0\.0\.1:18765\/([a-z0-9_-]+)\/$/i.exec(item.to.target);
      const caption = preview ? t('打开预览 · ', 'Open preview · ') + preview[1] : item.to.label;
      last.text = '$(link-external) ' + plain(caption).slice(0, 22);
      last.tooltip = item.tooltip;
      last.command = item.command;
      last.show();
    } else { last.hide(); }
  }

  function read(mode: 'tail' | 'older' | 'new' = 'tail'): Promise<void> {
    const target = session, ticket = epoch;
    if (!target) { return Promise.resolve(); }
    job = job.then(async () => {
      if (ticket !== epoch) { return; }
      const stat = await fs.promises.stat(target.filePath);
      if (stat.ino !== inode || stat.size < size) { mode = 'tail'; }
      if (mode === 'new' && stat.size === size) { return; }
      if (mode === 'older' && !before) { return; }
      const page = await worker.run('readLinkPage', target.filePath, target.cwd,
        mode === 'older' ? before : undefined,
        mode === 'new' ? Math.max(0, size - 512 * 1024) : 0);
      const found = await dropMissing(page.links, t => t);
      if (ticket !== epoch) { return; }
      const combined = mode === 'older' ? [...links, ...found] :
        mode === 'new' ? [...found, ...links] : found;
      const seen = new Set<string>();
      const next = combined.filter(t => {
        const key = linkKey(t);
        if (seen.has(key)) { return false; }
        seen.add(key);
        return true;
      });
      const changed = links.length !== next.length || next.some((n, i) => links[i].target !== n.target || links[i].label !== n.label);
      links = next;
      if (mode !== 'new') { before = page.before; }
      if (mode !== 'older') { size = page.size; inode = page.inode; }
      if (changed || mode !== 'new') { draw(); }
    }).catch(() => { if (ticket === epoch) { draw(t('暂时读不到这段对话。点右上角刷新。', 'Cannot read this conversation right now. Refresh at the top right.')); } });
    return job;
  }

  function reset(terminal?: vscode.Terminal) {
    ++epoch;
    watch?.dispose(); watch = undefined;
    clearTimeout(retry);
    active = terminal;
    links = [];
    size = before = inode = 0;
    session = undefined;
    draw();
    return epoch;
  }
  async function attach(item: SessionInfo, terminal?: vscode.Terminal) {
    reset(terminal);
    if (terminal) { rememberSession(terminal, item); }
    session = item;
    draw(t('正在读取最近的链接…', 'Reading recent links…'));
    const update = (curr: fs.Stats, prev: fs.Stats) => {
      if (curr.size !== prev.size || curr.ino !== prev.ino || curr.mtimeMs !== prev.mtimeMs) { void read('new'); }
    };
    fs.watchFile(item.filePath, { persistent: false, interval: 1400 }, update);
    watch = { dispose: () => fs.unwatchFile(item.filePath, update) };
    await read();
  }

  async function follow(terminal?: vscode.Terminal, attempt = 0) {
    const ticket = reset(terminal);
    if (!terminal) { return; }
    const binding = await sessionBinding(terminal);
    if (!binding || ticket !== epoch) { return; }
    draw(t('正在查找当前对话…', 'Finding the current conversation…'));
    let match: SessionInfo | undefined;
    if (binding.key) {
      [match] = await worker.run('getSessions', binding.key.tool, { view: 'one', id: binding.key.sessionId });
    } else if (binding.started) {
      // Match by CLI start time and working directory. Multiple matches
      // require an explicit choice, regardless of their recency.
      const possible = await worker.run('getSessions', binding.tool, {
        view: 'started', start: binding.started, cwd: binding.cwd
      });
      if (possible.length === 1) { match = possible[0]; }
      else if (!possible.length && attempt < 12 && ticket === epoch) {
        retry = setTimeout(() => void follow(terminal, attempt + 1).catch(showError), Math.min(15000, 1500 * (attempt + 1)));
        return;
      }
    }
    if (ticket !== epoch) { return; }
    if (match) { await attach(match, terminal); }
    else { draw(t('点右上角选择这次对话。', 'Choose this conversation at the top right.')); }
  }
  function showError() { draw(t('读取文件和链接失败。点右上角刷新。', 'Could not read files and links. Refresh at the top right.')); }

  async function selectSession(): Promise<boolean> {
    const terminal = vscode.window.activeTerminal;
    const binding = terminal && await sessionBinding(terminal);
    const first = binding?.tool ?? currentTool();
    const choices = await Promise.all(([first, first === 'codex' ? 'claude' : 'codex'] as Tool[]).map(
      tool => worker.run('getSessions', tool, { view: 'picker' })));
    const pick = await vscode.window.showQuickPick(choices.flat().map(s => ({
      label: plain(s.name || s.title || s.sessionId), description: s.tool + ' · ' + new Date(s.mtime).toLocaleString(),
      detail: (s.cwd || '') + ' · ' + s.sessionId.slice(0, 8), session: s
    })), { placeHolder: t('选择要查看链接的对话', 'Choose a conversation to show its links'), matchOnDetail: true });
    if (!pick) { return false; }
    const same = !binding?.key || binding.key.sessionId === pick.session.sessionId;
    await attach(pick.session, same ? terminal : undefined);
    return true;
  }

  async function showLinks(arg?: { session?: SessionInfo }) {
    if (arg?.session) {
      const [item] = await worker.run('getSessions', arg.session.tool, { view: 'one', id: arg.session.sessionId });
      if (!item) { vscode.window.showWarningMessage(t('找不到这段对话。', 'Conversation not found.')); return; }
      // Browsing another conversation should not rebind the active terminal.
      if (item.sessionId !== session?.sessionId) {
        let end: number | undefined;
        const choices = new Map<string, Destination>();
        do {
          const page = await worker.run('readLinkPage', item.filePath, item.cwd, end);
          for (const link of await dropMissing(page.links, t => t)) {
            const key = linkKey(link);
            if (!choices.has(key)) { choices.set(key, link); }
          }
          end = page.before;
          if (!end && !choices.size) { vscode.window.showInformationMessage(t('这段对话中还没有可打开的链接。', 'This conversation has no links to open yet.')); return; }
          if (!await pickLink([...choices.values()], t('文件和链接 · ', 'Files & links · ') + plain(item.name || item.title).slice(0, 48), end > 0)) { return; }
        } while (end);
        return;
      }
      await read('new');
    } else {
      if (!session && vscode.window.activeTerminal) { await follow(vscode.window.activeTerminal); }
      if (!session && !await selectSession()) { return; }
      await read('new');
    }
    const ticket = epoch;
    do {
      if (!links.length && !before) { vscode.window.showInformationMessage(t('这段对话中还没有可打开的链接。', 'This conversation has no links to open yet.')); return; }
      const more = await pickLink(links, t('文件和链接 · ', 'Files & links · ') + plain(session?.name || session?.title || '').slice(0, 48), before > 0);
      if (!more || epoch !== ticket) { return; }
      await read('older');
    } while (epoch === ticket);
  }

  context.subscriptions.push(
    worker, changes, view, launcher, last,
    { dispose: () => { ++epoch; clearTimeout(retry); watch?.dispose(); } },
    vscode.commands.registerCommand(ns + 'openLink', (item: LinkItem) => {
      if (item instanceof LinkItem) { return openOutside(item.to); }
    }),
    vscode.commands.registerCommand(ns + 'locateLink', (item: LinkItem) => {
      if (item instanceof LinkItem && item.to.kind === 'local') { return openOutside(item.to, true); }
    }),
    vscode.commands.registerCommand(ns + 'copyLink', (item: LinkItem) => {
      if (item instanceof LinkItem) { return vscode.env.clipboard.writeText(item.to.target); }
    }),
    vscode.commands.registerCommand(ns + 'selectLinkSession', selectSession),
    vscode.commands.registerCommand(ns + 'olderLinks', () => read('older')),
    vscode.commands.registerCommand(ns + 'refreshLinks', () => session ? read() : follow(vscode.window.activeTerminal)),
    vscode.commands.registerCommand(ns + 'showLinks', showLinks),
    vscode.window.onDidChangeActiveTerminal(t => void follow(t).catch(showError)),
    vscode.window.registerTerminalLinkProvider({
      async provideTerminalLinks({ line, terminal }) {
        // A shell may be renamed or not bound yet. Explicit destinations are
        // self-contained. Never resolve hidden captions from another session.
        const spans = await dropMissing(parseLine(line, cwdOf(terminal)), s => s.to, 40);
        const hits = spans.map(s => new ChatSpan(s.start, s.length, [s.to]));
        if (terminal === active && session) { hits.push(...visibleLabels(line, links, spans)); }
        return hits.sort((a, b) => a.startIndex - b.startIndex);
      },
      async handleTerminalLink(hit) {
        if (!(hit instanceof ChatSpan)) { return; }
        if (hit.options.length === 1) { await openOutside(hit.options[0]); }
        else { await pickLink(hit.options, t('选择要打开的链接', 'Choose a link to open')); }
      }
    })
  );
  if (vscode.window.onDidStartTerminalShellExecution && vscode.window.onDidEndTerminalShellExecution) {
    const startsChat = (cmd: string) =>
      /(?:^|[\s/])(?:codex|claude)(?:\.js)?['"]?(?=\s|$)/i.test(cmd);
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution(({ terminal, execution }) => {
        if (terminal !== vscode.window.activeTerminal || session || !startsChat(execution.commandLine.value)) { return; }
        const ticket = epoch;
        clearTimeout(retry);
        retry = setTimeout(() => {
          if (ticket === epoch) { void follow(terminal).catch(showError); }
        }, 500);
      }),
      vscode.window.onDidEndTerminalShellExecution(({ terminal, execution }) => {
        if (!startsChat(execution.commandLine.value)) { return; }
        forgetSession(terminal);
        if (terminal === active) { reset(terminal); }
      })
    );
  }
  void follow(vscode.window.activeTerminal).catch(showError);
}
