// Opt-in Claude Code hooks for exact session state (working / waiting /
// blocked on a permission prompt). Nothing here runs unless the owner executes
// "安装精确状态钩子". The reader side is src/hookState.ts.
//
// Install adds ONE entry per event to ~/.claude/settings.json:
//   hooks: { <Event>: [ …existing…, { hooks: [ { type: "command",
//            command: "'<abs path>/csm-hook.sh'", timeout: 5 } ] } ] }
// Our entries are recognised by the script path in `command`. Every other key
// and every existing hook is kept as it is (same key order, same indent).
//
// Hook interface checked against the official reference
// (https://code.claude.com/docs/en/hooks, December 2026) and the event names
// present in the installed Claude Code 2.1.323 binary:
//   UserPromptSubmit   a prompt was submitted                    -> working
//   PermissionRequest  Claude is about to ask for permission     -> blocked
//   Notification       notification_type permission_prompt /
//                      elicitation_dialog (after ~6 s)           -> blocked
//                      notification_type idle_prompt (~60 s)     -> waiting
//   PostToolUse        a tool call finished (prompt was answered) -> working
//   Stop / StopFailure the turn ended / ended on an API error    -> waiting
//   SessionEnd         the record is removed
// SessionEnd gets no `timeout`: per the reference a per-hook timeout there
// raises the shared 1.5 s exit budget for all SessionEnd hooks.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HOOK_STATUS_DIR } from './hookState';
import { t } from './i18n';

// PostToolUse is deliberately not installed: it would start one more process
// after every tool call of every session. status.ts already drops a hook record
// once the transcript has moved on, which covers "the prompt was answered".
export const HOOK_EVENTS: readonly string[] = [
  'UserPromptSubmit', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd',
];
const HOOK_TIMEOUT_S = 5;
const SCRIPT_NAME = 'csm-hook.sh';

/** "1 file", "3 files": English counts. */
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface HookPlan {
  ok: boolean;
  /** Why nothing was changed (only when ok is false). */
  error?: string;
  /** New settings text. Equal to the input when ok is false or changed is false. */
  text: string;
  changed: boolean;
  /** Events that get an entry (install) or lose one (uninstall). */
  events: string[];
  /** Install only: events that already had our entry. */
  already: string[];
  /** True when the file was not in plain JSON.stringify layout, so writing it normalises the layout. */
  reformatted: boolean;
  summary: string;
}

type Obj = Record<string, any>;

function isObj(v: unknown): v is Obj { return typeof v === 'object' && v !== null && !Array.isArray(v); }

/** Quote a path for /bin/sh. */
export function shellQuote(p: string): string { return "'" + p.replace(/'/g, "'\\''") + "'"; }

function isOurHandler(h: unknown, scriptPath: string): boolean {
  return isObj(h) && typeof h.command === 'string' && (h.command === shellQuote(scriptPath) || h.command.includes(scriptPath));
}
function groupHasOurs(g: unknown, scriptPath: string): boolean {
  return isObj(g) && Array.isArray(g.hooks) && g.hooks.some((h: unknown) => isOurHandler(h, scriptPath));
}

interface Parsed { obj: Obj; indent: string; eol: string; finalNewline: boolean; bom: string; empty: boolean }

function parseSettings(text: string): Parsed | { error: string } {
  const bom = text.charCodeAt(0) === 0xfeff ? text.charAt(0) : '';   // keep a byte order mark if the file has one
  const body = bom ? text.slice(1) : text;
  if (body.trim() === '') { return { obj: {}, indent: '  ', eol: '\n', finalNewline: true, bom, empty: true }; }
  let obj: unknown;
  try {
    obj = JSON.parse(body);
  } catch (e) {
    return { error: t(`settings.json 不是有效的 JSON（${e instanceof Error ? e.message : String(e)}）。没有做任何修改。`, `settings.json is not valid JSON (${e instanceof Error ? e.message : String(e)}). Nothing was changed.`) };
  }
  if (!isObj(obj)) { return { error: t('settings.json 的最外层不是 JSON 对象。没有做任何修改。', 'The top level of settings.json is not a JSON object. Nothing was changed.') }; }
  const m = /^([ \t]+)"/m.exec(body);
  return {
    obj,
    indent: m ? m[1] : '  ',
    eol: body.includes('\r\n') ? '\r\n' : '\n',
    finalNewline: /\n$/.test(body),
    bom,
    empty: false,
  };
}

function render(obj: Obj, f: Parsed): string {
  let s = JSON.stringify(obj, null, f.indent);
  if (f.eol !== '\n') { s = s.replace(/\n/g, f.eol); }
  return f.bom + s + (f.finalNewline ? f.eol : '');
}

function refuse(text: string, error: string): HookPlan {
  return { ok: false, error, text, changed: false, events: [], already: [], reformatted: false, summary: error };
}

/** Events that currently have our entry. */
export function installedEvents(settingsText: string, scriptPath: string): string[] {
  const p = parseSettings(settingsText);
  if ('error' in p || !isObj(p.obj.hooks)) { return []; }
  const hooks = p.obj.hooks;
  return Object.keys(hooks).filter(ev => Array.isArray(hooks[ev]) && hooks[ev].some((g: unknown) => groupHasOurs(g, scriptPath)));
}

/** Pure: the settings text after install. Touches no file. */
export function planInstall(settingsText: string, scriptPath: string): HookPlan {
  const p = parseSettings(settingsText);
  if ('error' in p) { return refuse(settingsText, p.error); }
  const obj = p.obj;
  if (obj.hooks !== undefined && !isObj(obj.hooks)) {
    return refuse(settingsText, t('settings.json 里的 "hooks" 不是对象。没有做任何修改。', '"hooks" in settings.json is not an object. Nothing was changed.'));
  }
  const reformatted = !p.empty && render(obj, p) !== settingsText;
  const hooks: Obj = obj.hooks ?? {};
  const events: string[] = [];
  const already: string[] = [];
  for (const ev of HOOK_EVENTS) {
    const cur = hooks[ev];
    if (cur !== undefined && !Array.isArray(cur)) {
      return refuse(settingsText, t(`settings.json 里的 hooks.${ev} 不是数组。没有做任何修改。`, `hooks.${ev} in settings.json is not an array. Nothing was changed.`));
    }
    if (cur && cur.some((g: unknown) => groupHasOurs(g, scriptPath))) { already.push(ev); continue; }
    const handler: Obj = { type: 'command', command: shellQuote(scriptPath) };
    if (ev !== 'SessionEnd') { handler.timeout = HOOK_TIMEOUT_S; }
    const group = { hooks: [handler] };
    if (cur) { cur.push(group); } else { hooks[ev] = [group]; }
    events.push(ev);
  }
  if (!events.length) {
    return { ok: true, text: settingsText, changed: false, events, already, reformatted: false, summary: t(`状态钩子已经安装（${already.length} 个事件），没有改动。`, `Status hooks are already installed (${plural(already.length, 'event')}). Nothing was changed.`) };
  }
  if (obj.hooks === undefined) { obj.hooks = hooks; }
  return {
    ok: true, text: render(obj, p), changed: true, events, already, reformatted,
    summary: t(`已为 ${events.length} 个事件添加状态钩子：${events.join('、')}。`, `Added status hooks for ${plural(events.length, 'event')}: ${events.join(', ')}.`),
  };
}

/** Remove our handlers from a parsed settings object. Returns the events that lost an entry. */
function stripOurs(obj: Obj, scriptPath: string, dropEmptyAlways: boolean): string[] {
  const removed: string[] = [];
  if (!isObj(obj.hooks)) { return removed; }
  const hooks = obj.hooks;
  for (const ev of Object.keys(hooks)) {
    const arr = hooks[ev];
    if (!Array.isArray(arr)) { continue; }
    let touched = false;
    const next: unknown[] = [];
    for (const g of arr) {
      if (groupHasOurs(g, scriptPath)) {
        touched = true;
        const rest = (g.hooks as unknown[]).filter(h => !isOurHandler(h, scriptPath));
        if (rest.length) { g.hooks = rest; next.push(g); }   // a group we share with other handlers: keep theirs
      } else {
        next.push(g);
      }
    }
    if (touched) { removed.push(ev); }
    if (next.length) { if (touched) { hooks[ev] = next; } }
    else if (touched || dropEmptyAlways) { delete hooks[ev]; }
  }
  if ((removed.length || dropEmptyAlways) && Object.keys(hooks).length === 0) { delete obj.hooks; }
  return removed;
}

/** Pure: the settings text after uninstall. Touches no file. */
export function planUninstall(settingsText: string, scriptPath: string): HookPlan {
  const p = parseSettings(settingsText);
  if ('error' in p) { return refuse(settingsText, p.error); }
  const reformatted = !p.empty && render(p.obj, p) !== settingsText;
  const events = stripOurs(p.obj, scriptPath, false);
  if (!events.length) {
    return { ok: true, text: settingsText, changed: false, events, already: [], reformatted: false, summary: t('settings.json 里没有本扩展的状态钩子，没有改动。', 'settings.json has no status hooks from this extension. Nothing was changed.') };
  }
  return {
    ok: true, text: render(p.obj, p), changed: true, events, already: [], reformatted,
    summary: t(`已移除 ${events.length} 个事件的状态钩子：${events.join('、')}。`, `Removed status hooks from ${plural(events.length, 'event')}: ${events.join(', ')}.`),
  };
}

/**
 * Pure: undefined when `afterText` holds everything `beforeText` held apart
 * from our own entries (same values, same key order); otherwise the reason.
 * Empty event arrays and an empty "hooks" object count as absent on both sides.
 */
export function verifyPreserved(beforeText: string, afterText: string, scriptPath: string): string | undefined {
  const a = parseSettings(beforeText);
  const b = parseSettings(afterText);
  if ('error' in a) { return a.error; }
  if ('error' in b) { return t('写入后的 settings.json 无法解析。', 'settings.json could not be parsed after writing.'); }
  stripOurs(a.obj, scriptPath, true);
  stripOurs(b.obj, scriptPath, true);
  return JSON.stringify(a.obj) === JSON.stringify(b.obj) ? undefined : t('写入后的 settings.json 与原有内容不一致。', 'settings.json no longer matches its previous content after writing.');
}

// ---------------------------------------------------------------- disk

export interface HookPaths {
  /** settings.json to edit. Tests point this at a copy. */
  settingsPath: string;
  /** Holds the script copy and the settings backups. */
  cacheDir: string;
  /** resources/csm-hook.sh inside the extension. */
  scriptSource: string;
}
export interface HookResult extends HookPlan { scriptPath: string; backupPath?: string }

export function defaultPaths(extensionPath: string): HookPaths {
  const claude = path.join(os.homedir(), '.claude');
  return {
    settingsPath: path.join(claude, 'settings.json'),
    cacheDir: path.join(claude, 'session-manager-cache'),
    scriptSource: path.join(extensionPath, 'resources', SCRIPT_NAME),
  };
}

function stamp(d: Date = new Date()): string {
  const z = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function atomicWrite(file: string, data: Buffer | string, mode: number): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.csm-${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

function errText(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/** Install or uninstall on disk. Never throws; a failed write is rolled back. */
export function applyHooks(kind: 'install' | 'uninstall', p: HookPaths): HookResult {
  const scriptPath = path.join(p.cacheDir, SCRIPT_NAME);
  const fail = (text: string, error: string): HookResult => ({ ...refuse(text, error), scriptPath });
  let target = p.settingsPath;
  let existed = true;
  let before: Buffer = Buffer.alloc(0);
  let st: fs.Stats | undefined;
  try {
    target = fs.realpathSync(p.settingsPath);          // keep a symlinked settings.json a symlink
    st = fs.statSync(target);
    before = fs.readFileSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { return fail('', t(`读取 settings.json 失败：${errText(e)}。没有做任何修改。`, `Could not read settings.json: ${errText(e)}. Nothing was changed.`)); }
    existed = false;
    target = p.settingsPath;
  }
  const beforeText = before.toString('utf8');
  if (existed && !Buffer.from(beforeText, 'utf8').equals(before)) {
    return fail(beforeText, t('settings.json 不是 UTF-8 文本。没有做任何修改。', 'settings.json is not UTF-8 text. Nothing was changed.'));
  }
  const plan = kind === 'install' ? planInstall(beforeText, scriptPath) : planUninstall(beforeText, scriptPath);
  if (!plan.ok) { return { ...plan, scriptPath }; }
  try {
    fs.mkdirSync(p.cacheDir, { recursive: true, mode: 0o700 });
    if (kind === 'install') { atomicWrite(scriptPath, fs.readFileSync(p.scriptSource), 0o700); }   // refreshed on every install
  } catch (e) {
    return fail(beforeText, t(`复制钩子脚本失败：${errText(e)}。没有修改 settings.json。`, `Could not copy the hook script: ${errText(e)}. settings.json was not changed.`));
  }
  if (!plan.changed) { return { ...plan, scriptPath }; }

  let backupPath: string | undefined;
  const mode = st ? (st.mode & 0o777) : 0o600;
  try {
    if (existed) {
      backupPath = path.join(p.cacheDir, `settings-backup-${stamp()}.json`);
      fs.writeFileSync(backupPath, before, { mode: 0o600 });
      fs.chmodSync(backupPath, 0o600);
      const now = fs.statSync(target);
      if (!st || now.mtimeMs !== st.mtimeMs || now.size !== st.size) {
        return fail(beforeText, t('settings.json 刚被其他程序改动。没有做任何修改，请再运行一次。', 'Another program just changed settings.json. Nothing was changed. Run this again.'));
      }
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
    }
    atomicWrite(target, plan.text, mode);
  } catch (e) {
    return fail(beforeText, t(`写入 settings.json 失败：${errText(e)}。原文件没有改动。`, `Could not write settings.json: ${errText(e)}. The original file was not changed.`));
  }

  let problem: string | undefined;
  try {
    const after = fs.readFileSync(target, 'utf8');
    problem = after !== plan.text ? t('写入后的内容与预期不一致。', 'The written content is not what was expected.') : verifyPreserved(beforeText, after, scriptPath);
  } catch (e) {
    problem = errText(e);
  }
  if (problem) {
    try {
      if (existed) { atomicWrite(target, before, mode); } else { fs.unlinkSync(target); }
    } catch (e) {
      return fail(beforeText, t(`${problem} 自动恢复失败（${errText(e)}），请用备份手动恢复：${backupPath ?? '无备份'}`,
        `${problem} Automatic restore failed (${errText(e)}). Restore it by hand from the backup: ${backupPath ?? 'no backup'}`));
    }
    return fail(beforeText, t(`${problem} 已恢复原文件。`, `${problem} The original file was restored.`));
  }
  return { ...plan, scriptPath, backupPath };
}

let installedCache: { key: string; value: boolean } | undefined;

/** True when every event has our entry and the script copy exists. Cached by settings mtime. */
export function hooksInstalled(p: HookPaths): boolean {
  try {
    const st = fs.statSync(p.settingsPath);
    const key = `${p.settingsPath}:${st.mtimeMs}:${st.size}`;
    if (installedCache && installedCache.key === key) { return installedCache.value; }
    const scriptPath = path.join(p.cacheDir, SCRIPT_NAME);
    const have = installedEvents(fs.readFileSync(p.settingsPath, 'utf8'), scriptPath);
    const value = fs.existsSync(scriptPath) && HOOK_EVENTS.every(ev => have.includes(ev));
    installedCache = { key, value };
    return value;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- commands

export function activateHooks(context: vscode.ExtensionContext): { installed(): boolean } {
  const paths = defaultPaths(context.extensionPath);
  const scriptPath = path.join(paths.cacheDir, SCRIPT_NAME);

  const report = (r: HookResult, done: string): void => {
    installedCache = undefined;
    if (!r.ok) { void vscode.window.showErrorMessage(r.error ?? t('操作失败，没有做任何修改。', 'Failed. Nothing was changed.')); return; }
    const parts = [r.summary];
    if (r.changed) {
      parts.push(done);
      if (r.reformatted) { parts.push(t('settings.json 的缩进和换行已按标准 JSON 格式重写，内容不变。', 'Indentation and line breaks in settings.json were rewritten as standard JSON; the content is the same.')); }
      if (r.backupPath) { parts.push(t(`备份：${r.backupPath}`, `Backup: ${r.backupPath}`)); }
    }
    void vscode.window.showInformationMessage(parts.join(' '));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('claude-sessions.hooks.install', async () => {
      const detail = [
        t(`安装会在 ${paths.settingsPath} 的 hooks 里为下面 ${HOOK_EVENTS.length} 个事件各添加一条命令，命令只运行本机脚本 ${scriptPath}，把会话状态写到 ${HOOK_STATUS_DIR}。`, `This adds one command for each of the ${HOOK_EVENTS.length} events below to hooks in ${paths.settingsPath}. The command only runs the local script ${scriptPath}, which writes conversation status to ${HOOK_STATUS_DIR}.`),
        t('运行“卸载精确状态钩子”可以移除这些条目，安装前会先备份 settings.json，现有的钩子和其他设置保持原样。', 'Run "Uninstall exact status hooks" to remove these entries. settings.json is backed up first, and your existing hooks and other settings stay as they are.'),
        '',
        t(`事件：${HOOK_EVENTS.join('、')}`, `Events: ${HOOK_EVENTS.join(', ')}`),
      ].join('\n');
      const install = t('安装', 'Install');
      const pick = await vscode.window.showInformationMessage(t('安装精确状态钩子？', 'Install exact status hooks?'), { modal: true, detail }, install);
      if (pick !== install) { return; }
      report(applyHooks('install', paths), t('Claude Code 通常会自动载入这次改动；状态没有变准的会话，重启一次。', 'Claude Code usually picks up the change by itself. If a conversation still shows the wrong status, restart it.'));
    }),
    vscode.commands.registerCommand('claude-sessions.hooks.uninstall', async () => {
      const uninstall = t('卸载', 'Uninstall');
      const pick = await vscode.window.showWarningMessage(
        t('卸载精确状态钩子？', 'Uninstall exact status hooks?'),
        { modal: true, detail: t(`只移除 ${paths.settingsPath} 里指向 ${scriptPath} 的条目，其他钩子和设置保持原样。脚本文件会留在原处，正在运行的会话不会因此报错。`, `Only entries in ${paths.settingsPath} that point to ${scriptPath} are removed. Other hooks and settings stay as they are. The script file stays in place, so running conversations do not hit errors.`) },
        uninstall,
      );
      if (pick !== uninstall) { return; }
      report(applyHooks('uninstall', paths), t('会话状态改回按对话记录判断。', 'Status is now read from the conversation transcript again.'));
    }),
    vscode.commands.registerCommand('claude-sessions.hooks.status', () => {
      let have: string[] = [];
      let readable = true;
      try { have = installedEvents(fs.readFileSync(paths.settingsPath, 'utf8'), scriptPath); } catch { readable = false; }
      const missing = HOOK_EVENTS.filter(ev => !have.includes(ev));
      let records = 0;
      try { records = fs.readdirSync(HOOK_STATUS_DIR).filter(n => n.endsWith('.json')).length; } catch { /* no records yet */ }
      const lines = [
        readable ? t(`settings.json：${paths.settingsPath}`, `settings.json: ${paths.settingsPath}`) : t(`读不到 ${paths.settingsPath}`, `Cannot read ${paths.settingsPath}`),
        t(`已安装的事件（${have.length}/${HOOK_EVENTS.length}）：${have.length ? have.join('、') : '无'}`,
          `Installed events (${have.length}/${HOOK_EVENTS.length}): ${have.length ? have.join(', ') : 'none'}`),
        missing.length && have.length ? t(`缺少的事件：${missing.join('、')}`, `Missing events: ${missing.join(', ')}`) : '',
        t(`脚本：${scriptPath}（${fs.existsSync(scriptPath) ? '存在' : '不存在'}）`,
          `Script: ${scriptPath} (${fs.existsSync(scriptPath) ? 'found' : 'missing'})`),
        t(`状态记录：${records} 个，目录 ${HOOK_STATUS_DIR}`, `Status records: ${records}, in ${HOOK_STATUS_DIR}`),
      ].filter(Boolean);
      const title = !have.length ? t('状态钩子：未安装', 'Status hooks: not installed') : missing.length ? t('状态钩子：安装不完整', 'Status hooks: partly installed') : t('状态钩子：已安装', 'Status hooks: installed');
      void vscode.window.showInformationMessage(title, { modal: true, detail: lines.join('\n') });
    }),
  );

  return { installed: () => hooksInstalled(paths) };
}
