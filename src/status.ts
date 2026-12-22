// Session run state without hooks: read the transcript tail and the process
// table. Pure Node (no 'vscode' import) so it can run in a worker thread or a
// plain node script.
//
// Orca (stablyai/orca, MIT) gets its working/blocked/waiting/done dots from
// agent hooks and terminal rules, which this extension does not install. The
// states below mirror Orca's vocabulary, but every rule here is derived from
// the transcript records observed on disk (Claude Code 2.x, Codex CLI 0.179,
// December 2026).
//
// CLAUDE  ~/.claude/projects/<dir>/<id>.jsonl, one JSON record per line.
//   Conversation records:
//     assistant  one record per content block (thinking | text | tool_use).
//                All blocks of one API reply carry the same
//                message.stop_reason: 'tool_use' (turn continues), 'end_turn'
//                or 'stop_sequence' (turn ended; synthetic and API error
//                replies use stop_sequence), null (stream cut off).
//     user       string content = a prompt, or a wrapper such as
//                <command-name>, <local-command-stdout>, <bash-input>,
//                <task-notification>. Array content = tool_result blocks
//                (paired by tool_use_id) or the text
//                "[Request interrupted by user]" /
//                "[Request interrupted by user for tool use]".
//     system     subtype turn_duration is written when a turn ends.
//   Bookkeeping records that are NOT progress and are ignored: attachment,
//   api-request, api-request-blob (lines up to 1 MB), last-prompt, cost-state,
//   tools-used, mode, session-owner, atis-latch, ai-title, custom-title,
//   agent-name, queue-operation, file-history-snapshot/-delta, system
//   away_summary / stop_hook_summary / api_error / informational /
//   compact_boundary, user records with isMeta / isCompactSummary /
//   isVisibleInTranscriptOnly, and anything with isSidechain.
//   permission-mode records ({permissionMode: default | acceptEdits | auto |
//   bypassPermissions}) and user.permissionMode give the current mode.
//   Nothing is written while a permission prompt is on screen.
//
// CODEX   ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, {timestamp,type,payload}.
//     event_msg task_started                -> a turn began
//     event_msg task_complete               -> turn ended (last_agent_message)
//     event_msg turn_aborted (interrupted)  -> turn ended
//     response_item function_call / custom_tool_call (call_id) and the
//       matching function_call_output / custom_tool_call_output
//     response_item message role=assistant phase=commentary | final_answer
//   Ignored: token_count, token_usage_record, world_state, turn_context,
//   item_completed, thread_settings_applied, reasoning, developer messages,
//   compacted, session_meta.
//   Approval prompts: every rollout on the development machine ran with
//   approval_policy "never", so no approval record was observed. The names
//   handled below (exec_approval_request, apply_patch_approval_request,
//   request_permissions, elicitation_request, request_user_input) come from
//   the Codex protocol and are accepted if a version persists them.
//
// LIMITS OF THE 'blocked' HEURISTIC
//   A tool call without a result is either running or waiting for approval.
//   The transcript cannot tell these apart, so 'blocked' is returned only for:
//     1. Claude AskUserQuestion / ExitPlanMode with no result (always needs
//        the user, in every permission mode);
//     2. Claude Edit / Write / MultiEdit / NotebookEdit with no result for
//        more than 8 s while the recorded permission mode is 'default' or
//        'plan' (these tools finish in milliseconds; a slow PreToolUse hook
//        can still produce a false 'blocked');
//     3. a Codex approval / user-input event with no later output.
//   A pending Bash, WebFetch, MCP or Codex exec call is reported 'working'
//   even when it really is a permission prompt. False 'working' is preferred
//   over false 'blocked'.
//   If the last 256 KB holds no conversation record (possible with very large
//   api-request-blob lines) the state is 'unknown'.

import * as fs from 'fs';
import { execFile } from 'child_process';
import type { Tool } from './sessionStore';
import { hookState } from './hookState';

export type TailKind = 'working' | 'waiting' | 'blocked' | 'unknown';
export interface TailState {
  state: TailKind;        // judged from the transcript alone
  lastActivity: number;   // ms epoch of last transcript write (file mtime)
  lastText?: string;      // last assistant text, single line, <=160 chars, for a preview
  pendingTool?: string;   // name of the tool call that has no result yet, if any
}

const TAIL_BYTES = 256 * 1024;
const SILENCE_MS = 8000;
const CACHE_MAX = 400;

// Time-independent result of parsing one tail. The 8 s rule is applied at
// call time so a cached analysis still turns 'blocked' when time passes.
interface Analysis {
  phase: 'working' | 'waiting' | 'unknown';
  lastText?: string;
  pendingTool?: string;
  pendingSince?: number;
  needsUser: boolean;      // direct evidence that the user must answer
  mode?: string;           // Claude permission mode
}
interface CacheEntry { size: number; mtimeMs: number; analysis: Analysis }
const cache = new Map<string, CacheEntry>();

const CLAUDE_ASK = /^(?:AskUserQuestion|ExitPlanMode)$/;
const CLAUDE_FAST_EDIT = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const CLAUDE_TURN_END = /^(?:end_turn|stop_sequence|max_tokens|refusal)$/;
const CLAUDE_LOCAL_OUTPUT = /^\s*<(?:local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>/;
const CLAUDE_INTERRUPT = /^\s*\[Request interrupted by user/;
const CODEX_APPROVAL = /(?:approval_request|^request_permissions|^elicitation_request|^request_user_input)$/;

type Rec = Record<string, any>;

function readTail(filePath: string, size: number): Rec[] {
  const length = Math.min(size, TAIL_BYTES);
  const start = size - length;
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, 'r');
  let read = 0;
  try { read = fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
  const lines = buffer.toString('utf8', 0, read).split('\n');
  // The chunk can start inside a line. Drop that fragment.
  if (start > 0) { lines.shift(); }
  const records: Rec[] = [];
  for (const line of lines) {
    if (line.length < 2) { continue; }
    // A line still being written fails to parse and is skipped.
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') { records.push(value); }
    } catch { /* partial or foreign line */ }
  }
  return records;
}

function plain(text: unknown): string | undefined {
  if (typeof text !== 'string') { return; }
  const flat = text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) { return; }
  const chars = Array.from(flat);
  return chars.length > 160 ? chars.slice(0, 159).join('') + '…' : flat;
}

interface Pending { name: string; since?: number }
function lastPending(pending: Map<string, Pending>): Pending | undefined {
  let last: Pending | undefined;
  for (const value of pending.values()) { last = value; }
  return last;
}
function stamp(record: Rec): number | undefined {
  const time = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function analyzeClaude(records: Rec[]): Analysis {
  const result: Analysis = { phase: 'unknown', needsUser: false };
  const pending = new Map<string, Pending>();
  for (const record of records) {
    if (record.type === 'permission-mode') {
      if (typeof record.permissionMode === 'string') { result.mode = record.permissionMode; }
      continue;
    }
    if (record.isSidechain) { continue; }
    const content = record.message?.content;
    if (record.type === 'assistant') {
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text') {
            result.lastText = plain(block.text) || result.lastText;
          } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
            pending.set(block.id, { name: String(block.name || 'tool'), since: stamp(record) });
          }
        }
      }
      const stop = record.message?.stop_reason;
      if (record.isApiErrorMessage || (typeof stop === 'string' && CLAUDE_TURN_END.test(stop))) {
        result.phase = 'waiting';
        pending.clear();
      } else {
        result.phase = 'working';
      }
    } else if (record.type === 'user') {
      if (record.isMeta || record.isCompactSummary || record.isVisibleInTranscriptOnly) { continue; }
      if (typeof record.permissionMode === 'string') { result.mode = record.permissionMode; }
      if (typeof content === 'string') {
        if (CLAUDE_INTERRUPT.test(content)) {
          result.phase = 'waiting';
          pending.clear();
        } else if (CLAUDE_LOCAL_OUTPUT.test(content)) {
          // /model, /cost, "!" shell lines: handled locally, no model turn.
          result.phase = 'waiting';
        } else {
          result.phase = 'working';
        }
      } else if (Array.isArray(content)) {
        let interrupted = false;
        let progressed = false;
        for (const block of content) {
          if (block?.type === 'tool_result') {
            // A result that arrives after the turn ended (late background
            // task) does not restart the turn.
            if (pending.delete(block.tool_use_id) || result.phase !== 'waiting') { progressed = true; }
          } else if (block?.type === 'text' && CLAUDE_INTERRUPT.test(block.text || '')) {
            interrupted = true;
          } else {
            progressed = true;
          }
        }
        if (interrupted) {
          result.phase = 'waiting';
          pending.clear();
        } else if (progressed) {
          result.phase = 'working';
        }
      }
    } else if (record.type === 'system' && record.subtype === 'turn_duration') {
      result.phase = 'waiting';
      pending.clear();
    }
  }
  if (result.phase === 'working') {
    const call = lastPending(pending);
    if (call) {
      result.pendingTool = call.name;
      result.pendingSince = call.since;
      for (const value of pending.values()) {
        if (CLAUDE_ASK.test(value.name)) {
          result.needsUser = true;
          result.pendingTool = value.name;
        }
      }
    }
  }
  return result;
}

function codexText(content: unknown): string | undefined {
  if (!Array.isArray(content)) { return; }
  const parts = content.filter(c => c && (c.type === 'output_text' || c.type === 'text')).map(c => c.text);
  return plain(parts.join(' '));
}

function analyzeCodex(records: Rec[]): Analysis {
  const result: Analysis = { phase: 'unknown', needsUser: false };
  const pending = new Map<string, Pending>();
  let turnMarker = false;   // task_started / task_complete seen in this tail
  let approval: string | undefined;
  let sawRecord = false;
  for (const record of records) {
    const payload = record.payload;
    if (!payload || typeof payload !== 'object') { continue; }
    sawRecord = true;
    const kind = String(payload.type || '');
    if (record.type === 'event_msg') {
      if (kind === 'task_started') {
        turnMarker = true;
        result.phase = 'working';
        pending.clear();
        approval = undefined;
      } else if (kind === 'task_complete' || kind === 'turn_aborted') {
        turnMarker = true;
        result.phase = 'waiting';
        pending.clear();
        approval = undefined;
        if (kind === 'task_complete') { result.lastText = plain(payload.last_agent_message) || result.lastText; }
      } else if (kind === 'agent_message') {
        result.lastText = plain(payload.message) || result.lastText;
      } else if (kind === 'user_message') {
        if (!turnMarker) { result.phase = 'working'; }
      } else if (CODEX_APPROVAL.test(kind)) {
        approval = kind;
        result.phase = 'working';
      }
    } else if (record.type === 'response_item') {
      if (kind === 'message') {
        if (payload.role === 'assistant') {
          result.lastText = codexText(payload.content) || result.lastText;
          // Old rollouts have no task events. There the last assistant
          // message is the only end-of-turn sign.
          if (payload.phase === 'final_answer' || (!turnMarker && !payload.phase)) {
            result.phase = 'waiting';
          } else {
            result.phase = 'working';
          }
        } else if (payload.role === 'user' && !turnMarker) {
          result.phase = 'working';
        }
      } else if (/_call$/.test(kind) && typeof payload.call_id === 'string') {
        pending.set(payload.call_id, { name: String(payload.name || kind), since: stamp(record) });
        result.phase = 'working';
      } else if (/_call_output$/.test(kind)) {
        pending.delete(payload.call_id);
        approval = undefined;
        result.phase = 'working';
      } else if (kind === 'reasoning') {
        result.phase = 'working';
      }
    }
  }
  // A rollout with only session_meta is a session that has not been given a
  // prompt yet.
  if (result.phase === 'unknown' && sawRecord && !records.some(r => r.type === 'response_item')) {
    result.phase = 'waiting';
  }
  if (result.phase === 'working') {
    const call = lastPending(pending);
    if (call) {
      result.pendingTool = call.name;
      result.pendingSince = call.since;
      if (/^request_user_input$/.test(call.name)) { result.needsUser = true; }
    }
    if (approval) {
      result.needsUser = true;
      result.pendingTool = result.pendingTool || approval;
    }
  }
  return result;
}

/** Sync. Reads at most the last 256 KB. Must cache by (path, size, mtimeMs) so repeated calls are cheap. Never throws; returns {state:'unknown', lastActivity:0} on failure. */
export function tailState(tool: Tool, filePath: string): TailState {
  try {
    const stat = fs.statSync(filePath);
    let entry = cache.get(filePath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      const records = readTail(filePath, stat.size);
      const analysis = tool === 'codex' ? analyzeCodex(records) : analyzeClaude(records);
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, analysis };
      cache.delete(filePath);
      cache.set(filePath, entry);
      if (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) { cache.delete(oldest); }
      }
    }
    const a = entry.analysis;
    let state: TailKind = a.phase;
    if (a.phase === 'working' && a.pendingTool) {
      if (a.needsUser) {
        state = 'blocked';
      } else if (tool === 'claude' && CLAUDE_FAST_EDIT.test(a.pendingTool) &&
        (a.mode === 'default' || a.mode === 'plan') &&
        Date.now() - (a.pendingSince ?? stat.mtimeMs) > SILENCE_MS) {
        state = 'blocked';
      }
    }
    const out: TailState = { state, lastActivity: stat.mtimeMs };
    if (a.lastText) { out.lastText = a.lastText; }
    if (a.pendingTool) { out.pendingTool = a.pendingTool; }
    if (tool === 'claude') { applyHook(filePath, out); }
    return out;
  } catch {
    return { state: 'unknown', lastActivity: 0 };
  }
}

const HOOK_SLACK_MS = 1500;

// Claude Code hooks record permission prompts, which the transcript does not.
// The hook file changes while the transcript does not, so this runs on every
// call and stays outside the per-file parse cache. Without a hook record the
// transcript result is returned unchanged.
function applyHook(filePath: string, out: TailState): void {
  try {
    const id = (filePath.split(/[\\/]/).pop() || '').replace(/\.jsonl$/i, '');
    if (!id) { return; }
    const hook = hookState(id);
    // A transcript newer than the hook record means the user answered the
    // prompt and work continued.
    if (!hook || !(hook.at >= out.lastActivity - HOOK_SLACK_MS)) { return; }
    if (hook.state === 'blocked') {
      out.state = 'blocked';
      if (!out.pendingTool && typeof hook.message === 'string') {
        // "Claude needs your permission to use Bash" -> Bash
        const named = /\bto use ([A-Za-z_][\w.:-]{0,59})/.exec(hook.message)?.[1];
        if (named) { out.pendingTool = named; }
      }
    } else if (hook.state === 'waiting') {
      out.state = 'waiting';
    }
  } catch { /* hooks are optional */ }
}

export interface LiveProc { tool: Tool; pid: number; sessionId?: string; cwd?: string; started: number; tty?: string; auto: boolean }

function runStatus(file: string, args: string[], timeout: number): Promise<{ stdout: string; failed: boolean }> {
  return new Promise(resolve => {
    try {
      execFile(file, args, { timeout, maxBuffer: 16 << 20, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
        (error, stdout) => resolve({ stdout: typeof stdout === 'string' ? stdout : '', failed: !!error }));
    } catch { resolve({ stdout: '', failed: true }); }
  });
}
// ps and lsof exit 1 when one pid has gone; their output is still valid.
function run(file: string, args: string[], timeout: number): Promise<string> {
  return runStatus(file, args, timeout).then(result => result.stdout);
}

// Same recognition as cliTool() in terminalSession.ts, but from the args
// column alone. The binary name must be lowercase: "Codex (Aperitif)" and
// other desktop app helpers are not CLI sessions.
function cliTool(args: string): Tool | undefined {
  const first = /^\S+/.exec(args)?.[0] || '';
  const direct = /^(codex|claude)(?:-[\d.]+)?$/.exec(first.split('/').pop() || '');
  if (direct) { return direct[1] as Tool; }
  if (/\/claude\/versions\/[\d.]+$/.test(first)) { return 'claude'; }
  if (!/^(?:\S*\/)?node(?:\s|$)/.test(args)) { return; }
  const launch = args.replace(/^(?:\S*\/)?node\s+/, '');
  if (/^(?:\S*\/)?@anthropic-ai\/claude-code\/cli\.js(?:\s|$)/.test(launch)) { return 'claude'; }
  return /^(?:(?:\S*\/)?happy(?:\.js)?\s+)?(?:\S*\/)?(codex|claude)(?:\.js)?(?=\s|$)/
    .exec(launch)?.[1] as Tool | undefined;
}

const NOT_INTERACTIVE = /(?:^|\s)(?:app-server|exec-server|mcp-server|mcp|daemon|exec|--headless|--background|--daemon|--type=\S+)(?=\s|=|$)/;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

// Windows has no controlling terminal to filter on, so the stream-json and
// SDK modes that editors and scripts start are excluded by their flags.
const NO_TERMINAL = /(?:^|\s)(?:--output-format|--input-format|--sdk-url|--permission-prompt-tool)(?=\s|=|$)/;

interface Command { tool: Tool; sessionId?: string; auto: boolean }

/** Shared by every platform: a flat command line -> interactive CLI session, or nothing. */
function classify(args: string, noTerminal = false): Command | undefined {
  const tool = cliTool(args);
  if (!tool || NOT_INTERACTIVE.test(args)) { return; }
  if (tool === 'claude' && /(?:^|\s)(?:--print|-p)(?=\s|=|$)/.test(args)) { return; }
  if (noTerminal && NO_TERMINAL.test(args)) { return; }
  // A fork's resume ID names the source, never the new session.
  const fork = /(?:^|\s)(?:fork|--fork-session)(?=\s|=|$)/.test(args);
  const explicit = /(?:^|\s)--session-id(?:=|\s+)['"]?([\da-f-]{36})(?:['"\s]|$)/i.exec(args)?.[1];
  const resume = /(?:^|\s)(?:resume|--resume|-r)(?:=|\s+)['"]?([\da-f-]{36})(?:['"\s]|$)/i.exec(args)?.[1];
  const id = explicit || (fork ? undefined : resume);
  const command: Command = {
    tool,
    auto: /(?:^|\s)--dangerously-(?:skip-permissions|bypass-approvals-and-sandbox)(?=\s|=|$)/.test(args)
  };
  if (id && UUID.test(id)) { command.sessionId = id.toLowerCase(); }
  return command;
}

type Found = LiveProc & { ppid: number };

// A node launcher and the native binary it starts are one session. Keep
// the child and give it the launcher's start time and session ID.
function dropLaunchers(found: Found[]): LiveProc[] {
  const byPid = new Map(found.map(p => [p.pid, p]));
  const launchers = new Set<number>();
  for (const p of found) {
    const parent = byPid.get(p.ppid);
    if (parent && parent.tool === p.tool) {
      launchers.add(parent.pid);
      p.sessionId = p.sessionId || parent.sessionId;
      p.auto = p.auto || parent.auto;
      if (parent.started && (!p.started || parent.started < p.started)) { p.started = parent.started; }
    }
  }
  return found.filter(p => !launchers.has(p.pid)).map(({ ppid: _ppid, ...p }) => p);
}

// ---- macOS / Linux ---------------------------------------------------------
// liveProcesses is polled every few seconds for as long as the editor is open.
// Measured on macOS 27 with 860 processes: `ps -A` with the args and tty
// columns costs about 100 ms and lsof 40 ms; pid, ppid, tdev, lstart and ucomm
// together cost 26 ms. So every scan reads the cheap table, and the command
// line, tty name and cwd are read once per process and cached.
//
// The cache key is pid + start time + ucomm. ucomm changes on exec, so a
// shell that execs a CLI in place is read again. A command line read while
// the process was younger than SETTLE_MS is read again on later scans (a
// forked child shows its parent's command line until it execs), and
// everything is read again every REFRESH_MS.

const SCAN_BUDGET_MS = 1700;   // hard limit for one scan
const SETTLE_MS = 10000;
const REFRESH_MS = 60000;
const CWD_RETRY_MS = 60000;
// macOS prints the terminal name slowly (50 ms for the table); the device
// number is free. Linux procps has no tdev and its tty column is cheap.
const TERMINAL_COLUMN = process.platform === 'darwin' ? 'tdev' : 'tty';

interface Row { pid: number; ppid: number; start: string; key: string }
interface Parsed { key: string; started: number; checked: number; tty?: string; command?: Command }
interface Cwd { key: string; cwd?: string; checked: number; settled: boolean }
const parsed = new Map<number, Parsed>();
const cwds = new Map<number, Cwd>();
let lastRefresh = 0;

async function scanPosix(): Promise<LiveProc[]> {
  const deadline = Date.now() + SCAN_BUDGET_MS;
  const left = (cap: number) => Math.min(cap, deadline - Date.now());
  const table = await run('/bin/ps', ['-A', '-o', `pid=,ppid=,${TERMINAL_COLUMN}=,lstart=,ucomm=`], left(1000));
  const now = Date.now();
  const rows = new Map<number, Row>();
  for (const line of table.split('\n')) {
    // With LC_ALL=C lstart is a fixed 24-character date.
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.{23})\s*(.*)$/.exec(line);
    if (!m) { continue; }
    // A session a person can type into has a controlling terminal.
    if (m[3] === '??' || m[3] === '?' || m[3] === '-') { continue; }
    const pid = Number(m[1]);
    rows.set(pid, { pid, ppid: Number(m[2]), start: m[4], key: m[4] + '|' + m[5].trim() });
  }
  if (!rows.size) {
    // Nothing on a terminal, or ps failed. Either way nothing can be reported.
    if (table) { parsed.clear(); cwds.clear(); }
    return [];
  }
  for (const pid of parsed.keys()) { if (!rows.has(pid)) { parsed.delete(pid); } }
  for (const pid of cwds.keys()) { if (!rows.has(pid)) { cwds.delete(pid); } }
  if (now - lastRefresh > REFRESH_MS || now < lastRefresh) {
    parsed.clear();
    lastRefresh = now;
  }

  const unread: number[] = [];
  for (const row of rows.values()) {
    const entry = parsed.get(row.pid);
    if (entry && entry.key !== row.key) { parsed.delete(row.pid); }
    if (!entry || entry.key !== row.key || (entry.started > 0 && entry.checked - entry.started < SETTLE_MS)) {
      unread.push(row.pid);
    }
  }
  if (unread.length && left(600) > 0) {
    const detail = await run('/bin/ps', ['-ww', '-o', 'pid=,tty=,lstart=,args=', '-p', unread.join(',')], left(600));
    const checked = Date.now();
    for (const line of detail.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(\S.{23})\s*(.*)$/.exec(line);
      if (!m) { continue; }
      const row = rows.get(Number(m[1]));
      // A different start time means the pid was reused between the two reads.
      if (!row || row.start !== m[3]) { continue; }
      const started = Date.parse(m[3]);
      const entry: Parsed = { key: row.key, started: Number.isFinite(started) ? started : 0, checked, tty: m[2] };
      const command = classify(m[4].trim());
      if (command) { entry.command = command; }
      parsed.set(row.pid, entry);
    }
  }

  const found: Found[] = [];
  const keys = new Map<number, string>();
  for (const row of rows.values()) {
    const entry = parsed.get(row.pid);
    if (!entry || entry.key !== row.key || !entry.command) { continue; }
    const proc: Found = {
      tool: entry.command.tool, pid: row.pid, ppid: row.ppid,
      started: entry.started, tty: entry.tty, auto: entry.command.auto
    };
    if (entry.command.sessionId) { proc.sessionId = entry.command.sessionId; }
    found.push(proc);
    keys.set(row.pid, row.key);
  }
  const live = dropLaunchers(found);
  if (!live.length) { return live; }

  // cwd: once per process. A missing answer is asked again after CWD_RETRY_MS.
  const fresh = (p: LiveProc): Cwd | undefined => {
    const entry = cwds.get(p.pid);
    if (!entry || entry.key !== keys.get(p.pid) || !entry.settled) { return; }
    if (entry.cwd === undefined && Date.now() - entry.checked > CWD_RETRY_MS) { return; }
    return entry;
  };
  const remember = (p: LiveProc, cwd: string | undefined): void => {
    const at = Date.now();
    cwds.set(p.pid, { key: keys.get(p.pid) || '', cwd, checked: at, settled: !p.started || at - p.started >= SETTLE_MS });
  };
  const missing = live.filter(p => !fresh(p));
  if (missing.length) {
    if (process.platform === 'linux') {
      for (const p of missing) {
        let cwd: string | undefined;
        try { cwd = fs.readlinkSync(`/proc/${p.pid}/cwd`); } catch { /* exited or not ours */ }
        remember(p, cwd);
      }
    } else if (left(700) > 0) {
      const lsof = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
      const out = await run(lsof, ['-a', '-p', missing.map(p => p.pid).join(','), '-d', 'cwd', '-Fn'], left(700));
      if (out) {
        const answers = new Map<number, string>();
        let current = 0;
        for (const line of out.split('\n')) {
          if (line[0] === 'p') { current = Number(line.slice(1)); }
          else if (line[0] === 'n' && current) { answers.set(current, line.slice(1)); }
        }
        for (const p of missing) { remember(p, answers.get(p.pid)); }
      }
    }
  }
  for (const p of live) {
    const entry = cwds.get(p.pid);
    if (entry && entry.key === keys.get(p.pid) && entry.cwd !== undefined) { p.cwd = entry.cwd; }
  }
  return live;
}

// ---- Windows ---------------------------------------------------------------
// UNTESTED ON A REAL WINDOWS MACHINE. The parser is a pure function and was
// checked against synthetic JSON only.
//
// PowerShell takes 0.3-1 s to start, so the query runs at most once per
// WINDOWS_GAP_MS and its result is served in between. After two failures in a
// row it runs once per WINDOWS_BACKOFF_MS.

const WINDOWS_GAP_MS = 5000;
const WINDOWS_BACKOFF_MS = 60000;
const WINDOWS_TIMEOUT_MS = 4000;
// No double quote in the script: Node wraps the argument in double quotes.
const WINDOWS_QUERY = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  "Get-CimInstance Win32_Process -Filter 'Name=''node.exe'' OR Name=''claude.exe'' OR Name=''codex.exe'' OR Name LIKE ''codex-%.exe''' | " +
  'Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath | ConvertTo-Json -Compress';
// The Claude desktop app is also claude.exe. Its helpers carry --type=...;
// the main process is recognised by its install folder.
const WINDOWS_DESKTOP_APP = /[\\/]AnthropicClaude[\\/]/i;

let windowsList: LiveProc[] = [];
let windowsLastRun = 0;
let windowsFailures = 0;

/** Windows PowerShell 5.1 prints "/Date(ms)/", PowerShell 7 prints ISO 8601, raw WMI prints yyyymmddHHMMSS.ffffff+mmm. */
function cimDate(value: unknown): number {
  if (typeof value === 'number') { return Number.isFinite(value) ? value : 0; }
  if (value && typeof value === 'object') {
    const inner = (value as Rec).value ?? (value as Rec).DateTime;
    return inner && typeof inner !== 'object' ? cimDate(inner) : 0;
  }
  if (typeof value !== 'string') { return 0; }
  const ticks = /\/Date\((-?\d+)(?:[+-]\d{4})?\)\//.exec(value);
  if (ticks) { return Number(ticks[1]); }
  const wmi = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{3})\d*([+-])(\d{3})$/.exec(value);
  if (wmi) {
    const utc = Date.UTC(+wmi[1], +wmi[2] - 1, +wmi[3], +wmi[4], +wmi[5], +wmi[6], +wmi[7]);
    return utc - (wmi[8] === '-' ? -1 : 1) * Number(wmi[9]) * 60000;
  }
  const iso = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(iso) ? iso : 0;
}

/** A Windows command line as the flat, slash-separated form classify() reads. Spaces inside one argument become '_'. */
function windowsArgs(commandLine: string): string {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  let open = false;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (ch === '\\' && commandLine[i + 1] === '"') { current += '"'; open = true; i++; }
    else if (ch === '"') { quoted = !quoted; open = true; }
    else if (!quoted && /\s/.test(ch)) {
      if (open) { tokens.push(current); }
      current = '';
      open = false;
    } else { current += ch; open = true; }
  }
  if (open) { tokens.push(current); }
  const flat = tokens.map(token => token.replace(/\\/g, '/').replace(/\s+/g, '_'));
  // File names are case-insensitive on Windows: Node.EXE, CLAUDE.
  if (flat.length) { flat[0] = flat[0].toLowerCase().replace(/\.exe$/, ''); }
  return flat.join(' ');
}

function parseWindows(json: string): LiveProc[] | undefined {
  let data: unknown;
  try { data = JSON.parse(json.replace(/^\uFEFF/, '').trim()); } catch { return; }
  // One process is printed as an object, several as an array.
  const rows: unknown[] = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : [];
  const found: Found[] = [];
  for (const row of rows as Rec[]) {
    if (!row || typeof row !== 'object') { continue; }
    const pid = Number(row.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) { continue; }
    // CommandLine is null for processes of another user or session.
    if (typeof row.CommandLine !== 'string' || !row.CommandLine.trim()) { continue; }
    if (typeof row.ExecutablePath === 'string' && WINDOWS_DESKTOP_APP.test(row.ExecutablePath)) { continue; }
    const command = classify(windowsArgs(row.CommandLine), true);
    if (!command) { continue; }
    const ppid = Number(row.ParentProcessId);
    const proc: Found = {
      tool: command.tool, pid, ppid: Number.isInteger(ppid) ? ppid : 0,
      started: cimDate(row.CreationDate), auto: command.auto
    };
    if (command.sessionId) { proc.sessionId = command.sessionId; }
    found.push(proc);
  }
  return dropLaunchers(found);
}

/** Pure: the JSON printed by the Windows process query -> interactive CLI sessions. cwd and tty are never set. Exported for tests. */
export function parseWindowsProcesses(json: string): LiveProc[] {
  return parseWindows(json) || [];
}

async function scanWindows(): Promise<LiveProc[]> {
  const since = Date.now() - windowsLastRun;
  const gap = windowsFailures >= 2 ? WINDOWS_BACKOFF_MS : WINDOWS_GAP_MS;
  if (windowsLastRun && since >= 0 && since < gap) { return windowsList; }
  windowsLastRun = Date.now();
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const bundled = root + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const result = await runStatus(fs.existsSync(bundled) ? bundled : 'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], WINDOWS_TIMEOUT_MS);
  // No matching process prints nothing and exits 0.
  const list = result.failed ? undefined : result.stdout.trim() ? parseWindows(result.stdout) : [];
  if (!list) {
    windowsFailures++;
    // One failure keeps the last list; a second one stops reporting it.
    if (windowsFailures >= 2) { windowsList = []; }
    return windowsList;
  }
  windowsFailures = 0;
  windowsList = list;
  return windowsList;
}

let scanning: Promise<LiveProc[]> | undefined;

/** Every interactive claude/codex CLI process on this machine (all terminals, all apps). macOS/Linux via ps; Windows via PowerShell Get-CimInstance (cached 5 s, cwd and tty undefined). Excludes app-server, mcp, daemon, exec, --print/-p, headless helper processes. sessionId comes from --resume/-r/--session-id/`resume <id>` args when present. cwd via `lsof -a -p <pid> -d cwd -Fn` on macOS (batch pids in one call) or /proc on Linux. auto = started with --dangerously-skip-permissions / --dangerously-bypass-approvals-and-sandbox. Must finish in <1.5s typical; time out and return what it has. Calls made while a scan is running share that scan. */
export async function liveProcesses(): Promise<LiveProc[]> {
  if (!scanning) {
    scanning = (process.platform === 'win32' ? scanWindows() : scanPosix())
      .catch((): LiveProc[] => [])
      .finally(() => { scanning = undefined; });
  }
  const list = await scanning;
  // Each caller gets its own objects; the Windows list is served for 5 s.
  return list.map(p => ({ ...p }));
}

export type RunState = 'working' | 'waiting' | 'blocked' | 'idle';
/** Combine: no live process => 'idle'. Live + tail 'waiting' => 'waiting'. Live + tail 'blocked' => 'blocked'. Otherwise 'working'. */
export function runState(tail: TailState, live: boolean): RunState {
  if (!live) { return 'idle'; }
  if (tail.state === 'waiting') { return 'waiting'; }
  if (tail.state === 'blocked') { return 'blocked'; }
  return 'working';
}
