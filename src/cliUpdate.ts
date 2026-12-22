import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { t } from './i18n';

// Check whether the Claude Code and Codex command line tools have a newer
// version. Checking is automatic (once a day); upgrading only happens when the
// user picks it, and runs in a terminal where the output can be read.

interface ToolState {
  key: 'claude' | 'codex';
  label: string;
  pkg: string;
  current?: string;
  latest?: string;
  /** Codex only: version of the background service that conversations connect to. */
  daemon?: string;
  error?: string;
}

const LAST_CHECK_KEY = 'claudeSessionManager.cliUpdate.lastCheck';
const DAY_MS = 24 * 60 * 60 * 1000;

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeout = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, env, maxBuffer: 1 << 20 }, (error, stdout) => {
      if (error) { reject(error); } else { resolve(String(stdout)); }
    });
  });
}

function version(text: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1];
}

/** true when a is older than b */
export function older(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) { return false; }
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) { return (x[i] || 0) < (y[i] || 0); }
  }
  return false;
}

function environment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // The extension host does not always inherit the shell's PATH or proxy.
  env.PATH = ['/opt/homebrew/bin', '/usr/local/bin', env.PATH || '/usr/bin:/bin'].join(process.platform === 'win32' ? ';' : ':');
  const proxy = vscode.workspace.getConfiguration('http').get<string>('proxy');
  if (proxy && !env.HTTPS_PROXY && !env.https_proxy) { env.HTTPS_PROXY = proxy; env.HTTP_PROXY = proxy; }
  return env;
}

async function check(bins: { claude: string; codex: string }): Promise<ToolState[]> {
  const env = environment();
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tools: ToolState[] = [
    { key: 'claude', label: 'Claude Code', pkg: '@anthropic-ai/claude-code' },
    { key: 'codex', label: 'Codex', pkg: '@openai/codex' },
  ];
  await Promise.all(tools.map(async tool => {
    try { tool.current = version(await run(bins[tool.key], ['--version'], env, 8000)); }
    catch { tool.error = t('没有找到这个工具', 'This tool was not found'); return; }
    try { tool.latest = version(await run(npm, ['view', tool.pkg, 'version'], env)); }
    catch { tool.error = t('查不到最新版本（网络不通）', 'Could not check the latest version (no network)'); }
    if (tool.key === 'codex') {
      try {
        const info = JSON.parse(await run(bins.codex, ['app-server', 'daemon', 'version'], env, 8000));
        tool.daemon = typeof info.appServerVersion === 'string' ? info.appServerVersion : undefined;
      } catch { /* no background service running: nothing to compare */ }
    }
  }));
  return tools;
}

/** A conversation that is open in this window and still runs an older version of its tool. */
export interface StaleSession { id: string; tool: 'claude' | 'codex'; label: string; version: string; busy: boolean; focused?: boolean; restart(): void }

export function activateCliUpdate(context: vscode.ExtensionContext, deps: {
  findBinary(tool: 'claude' | 'codex'): string;
  /** open conversations with the version their running process reports */
  running?(): Promise<(Omit<StaleSession, 'version'> & { version?: string })[]>;
}): void {
  const item = vscode.window.createStatusBarItem('cliUpdate', vscode.StatusBarAlignment.Left, 54);
  item.name = t('Claude 和 Codex 的更新', 'Claude and Codex updates');
  item.command = 'claude-sessions.checkCliUpdates';
  context.subscriptions.push(item);
  let latest: ToolState[] = [];
  let busy: Promise<ToolState[]> | undefined;

  let stale: StaleSession[] = [];
  const pending = (tools: ToolState[]) => tools.filter(t => older(t.current, t.latest) || (t.daemon && older(t.daemon, t.current)));

  const refresh = (): Promise<ToolState[]> => {
    busy ??= check({ claude: deps.findBinary('claude'), codex: deps.findBinary('codex') })
      .then(async tools => {
        latest = tools;
        // A tool that was upgraded keeps running the old version in every
        // conversation that was already open. Those need a restart.
        const open = await deps.running?.().catch(() => []) ?? [];
        stale = open.filter(s => s.version && older(s.version, tools.find(t => t.key === s.tool)?.current)) as StaleSession[];
        await context.globalState.update(LAST_CHECK_KEY, Date.now());
        const waiting = pending(tools);
        if (waiting.length) {
          item.text = '$(arrow-circle-up) ' + waiting.map(w => w.label).join(t('、', ', ')) + t(' 有更新', waiting.length === 1 ? ' update' : ' updates');
          item.tooltip = t('点这里查看和升级', 'Click to view and update');
          item.show();
        } else if (stale.length) {
          item.text = '$(debug-restart) ' + t(`${stale.length} 个对话还在用旧版本`, `${stale.length} ${stale.length === 1 ? 'conversation' : 'conversations'} on an old version`);
          item.tooltip = t('工具已经升级，这些对话要重启一次才用上新版本。点这里处理', 'The tool was updated. Restart these conversations to use the new version. Click to continue');
          item.show();
        } else { item.hide(); }
        return tools;
      })
      .finally(() => { busy = undefined; });
    return busy;
  };

  const upgrade = async (tool: ToolState): Promise<void> => {
    const bin = deps.findBinary(tool.key);
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    let command: string;
    if (tool.key === 'claude') {
      command = `${q(bin)} update`;
    } else {
      // Conversations talk to a background service. If it stays on the old
      // version, resuming a conversation can fail, so it is updated as well.
      const go = t('升级', 'Update');
      const answer = await vscode.window.showWarningMessage(
        t('升级 Codex 会重启它的后台服务。正在运行的 Codex 对话会被打断，之后需要重新恢复。', 'Updating Codex restarts its background service. Running Codex conversations will be interrupted and must be resumed afterwards.'),
        { modal: true }, go);
      if (answer !== go) { return; }
      const upgradeCli = older(tool.current, tool.latest) ? 'npm install -g @openai/codex@latest && ' : '';
      command = `${upgradeCli}${q(bin)} app-server daemon update`;
    }
    const terminal = vscode.window.createTerminal({ name: t(`升级 ${tool.label}`, `Update ${tool.label}`) });
    terminal.show();
    terminal.sendText(command);
    setTimeout(() => void refresh(), 90000);
  };

  const show = async (): Promise<void> => {
    const tools = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('正在检查 Claude 和 Codex 的版本', 'Checking Claude and Codex versions') }, () => refresh());
    type Pick = vscode.QuickPickItem & { tool?: ToolState; restart?: StaleSession[] };
    const picks: Pick[] = tools.map(tool => {
      const cliOld = older(tool.current, tool.latest);
      const daemonOld = !!tool.daemon && older(tool.daemon, tool.current);
      const detail = tool.error
        ? tool.error
        : cliOld ? t(`现在 ${tool.current}，最新 ${tool.latest}。回车升级`, `Installed ${tool.current}, latest ${tool.latest}. Press Enter to update`)
        : daemonOld ? t(`命令行是 ${tool.current}，后台服务还是 ${tool.daemon}。回车把后台服务升上来`, `Command line is ${tool.current}, background service is still ${tool.daemon}. Press Enter to update the service`)
        : t(`现在 ${tool.current}，已经是最新`, `Installed ${tool.current}, up to date`);
      return {
        label: `${cliOld || daemonOld ? '$(arrow-circle-up)' : '$(check)'} ${tool.label}`,
        detail,
        tool: cliOld || daemonOld ? tool : undefined,
      };
    });
    if (stale.length) {
      const idle = stale.filter(s => !s.busy);
      picks.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
      picks.push({
        label: '$(debug-restart) ' + t(`重启还在用旧版本的对话（${idle.length} 个现在能重启）`, `Restart conversations on an old version (${idle.length} can restart now)`),
        detail: stale.map(s => t(`${s.label}（${s.version}${s.busy ? '，正在干活，先不动' : ''}）`, `${s.label} (${s.version}${s.busy ? ', working, left alone for now' : ''})`)).join(t('；', '; ')).slice(0, 300),
        restart: idle,
      });
    }
    const pick = await vscode.window.showQuickPick(picks, { title: t('Claude 和 Codex 的版本', 'Claude and Codex versions'), placeHolder: t('选一个有更新的工具来升级', 'Choose a tool to update') });
    if (pick?.tool) { await upgrade(pick.tool); }
    if (pick?.restart?.length) {
      for (const s of pick.restart) { s.restart(); }
      void vscode.window.showInformationMessage(t(`已重启 ${pick.restart.length} 个对话，它们现在用的是新版本。`, `Restarted ${pick.restart.length} ${pick.restart.length === 1 ? 'conversation' : 'conversations'} on the new version.`));
      setTimeout(() => void refresh(), 20000);
    }
  };

  context.subscriptions.push(vscode.commands.registerCommand('claude-sessions.checkCliUpdates', show));

  // Automatic: upgrade the tools in the background, then restart the open
  // conversations that still run the old version. Never touches a conversation
  // that is working or the one the user is looking at; those are picked up on
  // a later round.
  const AUTO_LOCK = 'claudeSessionManager.cliUpdate.autoAt';
  const auto = async (): Promise<void> => {
    const enabled = () => vscode.workspace.getConfiguration('claudeSessionManager').get<boolean>('autoUpdateTools', false);
    let tools = await refresh();
    if (!enabled()) { return; }
    const env = environment();
    const done: string[] = [];
    const need = pending(tools);
    // Several VS Code windows run this code: only one of them upgrades.
    if (need.length && Date.now() - context.globalState.get<number>(AUTO_LOCK, 0) > 10 * 60 * 1000) {
      await context.globalState.update(AUTO_LOCK, Date.now());
      for (const tool of need) {
        try {
          if (tool.key === 'claude') {
            await run(deps.findBinary('claude'), ['update'], env, 5 * 60 * 1000);
            done.push(t(`Claude Code 升到 ${tool.latest}`, `Claude Code updated to ${tool.latest}`));
          } else {
            if (older(tool.current, tool.latest)) {
              await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '-g', '@openai/codex@latest'], env, 5 * 60 * 1000);
              done.push(t(`Codex 升到 ${tool.latest}`, `Codex updated to ${tool.latest}`));
            }
            // Updating the background service interrupts Codex conversations
            // that are working, so wait until none is.
            const open = await deps.running?.().catch(() => []) ?? [];
            if (!open.some(s => s.tool === 'codex' && s.busy)) {
              await run(deps.findBinary('codex'), ['app-server', 'daemon', 'update'], env, 5 * 60 * 1000);
              done.push(t('Codex 后台服务已更新', 'Codex background service updated'));
            }
          }
        } catch (error) { console.warn('[Session Manager] auto update failed', tool.key, error); }
      }
      tools = await refresh();
    }
    const restart = stale.filter(s => !s.busy && !s.focused);
    for (const s of restart) { s.restart(); }
    if (restart.length) {
      done.push(t(`重启了 ${restart.length} 个还在用旧版本的对话`, `restarted ${restart.length} ${restart.length === 1 ? 'conversation' : 'conversations'} on an old version`));
      setTimeout(() => void refresh().catch(() => undefined), 20000);
    }
    if (done.length) { void vscode.window.showInformationMessage(t('已自动处理：' + done.join('；') + '。', 'Done automatically: ' + done.join('; ') + '.')); }
  };

  // Shortly after start, then every hour.
  const last = context.globalState.get<number>(LAST_CHECK_KEY, 0);
  void last;
  const first = setTimeout(() => void auto().catch(() => undefined), 20000);
  const daily = setInterval(() => void auto().catch(() => undefined), 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => { clearTimeout(first); clearInterval(daily); } });
  void latest;
}
