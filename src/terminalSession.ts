import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { SessionInfo, Tool } from './sessionStore';

const exec = promisify(execFile);
export type SessionKey = Pick<SessionInfo, 'tool' | 'sessionId'>;
export interface Binding {
  key?: SessionKey;
  tool: Tool;
  cwd?: string;
  started?: number;
}

const bindings = new WeakMap<vscode.Terminal, Binding>();
const pending = new WeakMap<vscode.Terminal, Promise<Binding | undefined>>();
const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i;
const prefix = /^(?:(?:Happy )?(Claude|Codex)|Auto|Happy):\s/i;

export function rememberSession(terminal: vscode.Terminal, item: SessionKey & { cwd?: string }): void {
  bindings.set(terminal, { key: { tool: item.tool, sessionId: item.sessionId }, tool: item.tool, cwd: item.cwd });
}

export function rememberNew(terminal: vscode.Terminal, tool: Tool, cwd?: string): void {
  bindings.set(terminal, { tool, cwd, started: Date.now() });
}

/** Binding already recorded for a terminal. Never scans processes. */
export function knownBinding(terminal: vscode.Terminal): Binding | undefined {
  return bindings.get(terminal);
}

export function forgetSession(terminal: vscode.Terminal): void {
  pending.delete(terminal);
  bindings.delete(terminal);
}

export function isChat(terminal: vscode.Terminal): boolean {
  return bindings.has(terminal) || prefix.test(terminal.name) || /^(?:claude|codex)(?:$|\s)/i.test(terminal.name);
}

export function cwdOf(terminal: vscode.Terminal): string | undefined {
  const opt = terminal.creationOptions;
  const base = 'cwd' in opt ? opt.cwd : undefined;
  return bindings.get(terminal)?.cwd || terminal.shellIntegration?.cwd?.fsPath ||
    (typeof base === 'string' ? base : base?.fsPath) || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// Recognize Node/Happy launchers by the program they run. A prompt or a
// different Node script mentioning a CLI name does not identify a session.
function cliTool(command: string, args: string): Tool | undefined {
  const name = command.split('/').pop()?.toLowerCase();
  const direct = /^(codex|claude)(?:-[\d.]+)?$/.exec(name || '');
  if (direct) { return direct[1] as Tool; }
  if (/\/claude\/versions\/[\d.]+$/.test(command)) { return 'claude'; }
  const launch = args.replace(/^(?:\S*\/)?node\s+/, '');
  if (/^(?:\S*\/)?@anthropic-ai\/claude-code\/cli\.js(?:\s|$)/.test(launch)) { return 'claude'; }
  return /^(?:(?:\S*\/)?happy(?:\.js)?\s+)?(?:\S*\/)?(codex|claude)(?:\.js)?(?=\s|$)/i
    .exec(launch)?.[1]?.toLowerCase() as Tool | undefined;
}

// Recover already running terminals after an extension reload. Look up only
// the active shell's CLI descendants, never unrelated command lines or env.
async function processBinding(terminal: vscode.Terminal): Promise<Binding | undefined> {
  if (process.platform === 'win32' || vscode.env.remoteName) { return; }
  try {
    const pid = await terminal.processId;
    if (!pid) { return; }
    const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,tpgid=,comm='], { timeout: 1800, maxBuffer: 4 << 20 });
    const rows = stdout.split('\n').map(r => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/.exec(r)).filter(r => r !== null);
    let level = new Set([String(pid)]);
    for (let depth = 0; depth < 5 && level.size; depth++) {
      const candidates = rows.filter(r => level.has(r[1]));
      for (const r of candidates) {
        // Ignore background jobs and detached servers, including other
        // commands started earlier in this same shell.
        if (r[3] !== r[4]) { continue; }
        const command = r[5].trim();
        if (!/(?:^|\/)(?:(?:codex|claude)(?:-[\d.]+)?|node|happy|claude\/versions\/[\d.]+)$/i.test(command)) { continue; }
        const row = (await exec('/bin/ps', ['-ww', '-p', r[1], '-o', 'lstart=,args='], {
          timeout: 1000, env: { ...process.env, LC_ALL: 'C' }
        })).stdout.trim();
        // BSD ps lstart is a 24-character local date. Read the full command
        // even when the installed Codex binary has a long absolute path.
        const args = row.slice(24).trim();
        const tool = cliTool(command, args);
        if (!tool) { continue; }
        const background = /(?:^|\s)(?:app-server|mcp-server|mcp|daemon|exec|--headless|--background|--daemon)(?=\s|=|$)/.test(args);
        const print = tool === 'claude' && /(?:^|\s)(?:--print|-p)(?=\s|=|$)/.test(args);
        if (background || print) { continue; }
        // A fork's resume ID names the source, never the new session.
        const fork = /(?:^|\s)(?:fork|--fork-session)(?=\s|=|$)/.test(args);
        const explicit = /(?:^|\s)--session-id(?:=|\s+)['"]?([\da-f-]{36})(?:['"\s]|$)/i.exec(args)?.[1];
        const resume = /(?:^|\s)(?:resume|--resume|-r)(?:=|\s+)['"]?([\da-f-]{36})(?:['"\s]|$)/i.exec(args)?.[1];
        const id = explicit || (!fork && resume);
        if (id && uuid.test(id)) { return { tool, key: { tool, sessionId: id } }; }
        const restore = /(?:^|\s)(?:resume|--resume|-r|--session-id|--continue|--last)(?=\s|=|$)/.test(args)
          || (tool === 'claude' && /(?:^|\s)-c(?=\s|$)/.test(args));
        if (!fork && !restore) {
          const started = Date.parse(row.slice(0, 24));
          if (Number.isFinite(started)) { return { tool, started, cwd: cwdOf(terminal) }; }
        }
        return { tool };
      }
      level = new Set(rows.filter(r => level.has(r[2])).map(r => r[1]));
    }
  } catch { /* Restored shells may have exited. Ask the user to select a chat. */ }
  return;
}

export async function sessionBinding(terminal: vscode.Terminal): Promise<Binding | undefined> {
  const known = bindings.get(terminal);
  if (known?.key || known?.started) { return known; }
  // Tool-only results can be transient while the shell starts a CLI.
  // A command ending or an explicit selection invalidates an in-flight scan.
  const scan = pending.get(terminal) || processBinding(terminal);
  pending.set(terminal, scan);
  const found = await scan;
  if (pending.get(terminal) !== scan) { return bindings.get(terminal); }
  pending.delete(terminal);
  if (bindings.get(terminal) !== known) { return bindings.get(terminal); }
  if (found) { bindings.set(terminal, found); }
  else { bindings.delete(terminal); }
  return found;
}
