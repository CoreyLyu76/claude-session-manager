// Reads a Claude Code / Codex CLI transcript (JSONL) as a list of chat messages.
// Pure Node: no 'vscode' import. Record shapes are documented in status.ts.
//
// Message ids are `${byte offset of the record}:${block index}` so they are
// stable across pages, and a caller can re-read from the offset in an id to
// refresh a tool call whose result arrived later.
import * as fs from 'fs';
import type { Tool } from './sessionStore';
import { t } from './i18n';

export interface ChatMsg { id: string; role: 'user' | 'assistant' | 'tool'; text: string; ts?: number; tool?: { name: string; summary: string; ok?: boolean } }
export interface ChatPage { messages: ChatMsg[]; before: number; size: number }   // before = byte offset where this page starts (0 = file start); size = file size read up to

const DEFAULT_BYTES = 400 * 1024;
const MAX_AFTER_BYTES = 4 * 1024 * 1024;
const TEXT_CAP = 20000;
const SUMMARY_CAP = 160;

type Rec = Record<string, any>;

function cap(text: string): string {
  return text.length > TEXT_CAP ? text.slice(0, TEXT_CAP) + '\n…' : text;
}

function oneLine(value: unknown): string {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > SUMMARY_CAP ? s.slice(0, SUMMARY_CAP) + '…' : s;
}

function shortPath(p: string): string {
  const parts = p.split('/').filter(Boolean);
  return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : p;
}

function stamp(record: Rec): number | undefined {
  const t = Date.parse(record.timestamp);
  return Number.isFinite(t) ? t : undefined;
}

/** Text the person typed, without injected blocks. Empty string = nothing to show. */
function cleanUserText(raw: string): string {
  let text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) { return ''; }
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    return (command[1].trim() + ' ' + (args ? args[1].trim() : '')).trim();
  }
  if (/^<(local-command-|command-|task-notification|bash-|user-prompt-submit-hook|environment_context|user_instructions|turn_aborted|permissions|subagent_notification|system)/.test(text)) { return ''; }
  if (/^(Caveat: The messages below|\[Request interrupted|# AGENTS\.md)/.test(text)) { return ''; }
  return text;
}

function summarize(name: string, input: any): string {
  let detail = '';
  if (input && typeof input === 'object') {
    const file = input.file_path || input.path || input.notebook_path;
    if (typeof file === 'string') { detail = shortPath(file); }
    else {
      const command = input.command ?? input.cmd;
      if (Array.isArray(command)) {
        detail = command.length >= 3 && /^(ba|z)?sh$/.test(String(command[0]).split('/').pop() || '') && /^-l?c$/.test(String(command[1]))
          ? String(command[2]) : command.join(' ');
      } else if (typeof command === 'string') { detail = command; }
      else {
        for (const key of ['pattern', 'query', 'url', 'description', 'skill', 'prompt', 'subject', 'message']) {
          if (typeof input[key] === 'string' && input[key]) { detail = input[key]; break; }
        }
      }
    }
  } else if (typeof input === 'string') {
    const files = [...input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(m => shortPath(m[1].trim()));
    detail = files.length ? files.slice(0, 3).join(', ') + (files.length > 3 ? t(` 等 ${files.length} 个文件`, ` and ${files.length - 3} more`) : '') : input;
  }
  detail = oneLine(detail);
  return detail ? `${name} · ${detail}` : name;
}

function parseJson(text: unknown): any {
  if (typeof text !== 'string') { return text; }
  try { return JSON.parse(text); } catch { return text; }
}

function codexOk(output: unknown): boolean | undefined {
  if (Array.isArray(output)) {
    output = output.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  }
  const parsed = parseJson(output);
  if (parsed && typeof parsed === 'object') {
    const code = parsed.metadata?.exit_code ?? parsed.exit_code;
    if (typeof code === 'number') { return code === 0; }
    if (typeof parsed.success === 'boolean') { return parsed.success; }
    if (typeof parsed.output === 'string') { return codexOk(parsed.output); }
    return undefined;
  }
  if (typeof parsed === 'string') {
    const headText = parsed.slice(0, 600);
    const m = /(?:exit[ _]?code|exited with code)\W{0,4}(-?\d+)/i.exec(headText);
    if (m) { return m[1] === '0'; }
    if (/^Script (failed|errored|timed out)/i.test(headText)) { return false; }
    if (/^Script completed/i.test(headText)) { return true; }
  }
  return undefined;
}

function blocksText(content: unknown, types: string[]): string {
  if (typeof content === 'string') { return content; }
  if (!Array.isArray(content)) { return ''; }
  return content.filter(b => b && types.includes(b.type) && typeof b.text === 'string').map(b => b.text).join('\n\n');
}

interface Sink { out: ChatMsg[]; tools: Map<string, ChatMsg> }

function addClaude(record: Rec, offset: number, sink: Sink): void {
  if (record.isSidechain || record.isMeta || record.isCompactSummary || record.isVisibleInTranscriptOnly) { return; }
  const content = record.message?.content;
  const ts = stamp(record);
  if (record.type === 'assistant') {
    if (!Array.isArray(content)) { return; }
    content.forEach((block: any, i: number) => {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        sink.out.push({ id: `${offset}:${i}`, role: 'assistant', text: cap(block.text.trim()), ts });
      } else if (block?.type === 'tool_use') {
        const name = String(block.name || 'tool');
        const msg: ChatMsg = { id: `${offset}:${i}`, role: 'tool', text: '', ts, tool: { name, summary: summarize(name, block.input) } };
        sink.out.push(msg);
        if (typeof block.id === 'string') { sink.tools.set(block.id, msg); }
      }
    });
  } else if (record.type === 'user') {
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'tool_result') {
          const call = sink.tools.get(block.tool_use_id);
          if (call?.tool) { call.tool.ok = block.is_error !== true; }
        }
      }
    }
    const text = cleanUserText(blocksText(content, ['text']));
    if (text) { sink.out.push({ id: `${offset}:0`, role: 'user', text: cap(text), ts }); }
  }
}

function addCodex(record: Rec, offset: number, sink: Sink): void {
  if (record.type !== 'response_item') { return; }
  const p = record.payload;
  if (!p || typeof p !== 'object') { return; }
  const ts = stamp(record);
  const kind = String(p.type || '');
  if (kind === 'message') {
    if (p.role === 'assistant') {
      const text = blocksText(p.content, ['output_text', 'text']).trim();
      if (text) { sink.out.push({ id: `${offset}:0`, role: 'assistant', text: cap(text), ts }); }
    } else if (p.role === 'user') {
      const text = cleanUserText(blocksText(p.content, ['input_text', 'text']));
      if (text) { sink.out.push({ id: `${offset}:0`, role: 'user', text: cap(text), ts }); }
    }
  } else if (/_call$/.test(kind)) {
    const name = String(p.name || kind.replace(/_call$/, ''));
    const input = kind === 'function_call' ? parseJson(p.arguments) : (p.input ?? p.action ?? parseJson(p.arguments));
    const msg: ChatMsg = { id: `${offset}:0`, role: 'tool', text: '', ts, tool: { name, summary: summarize(name, input) } };
    sink.out.push(msg);
    if (typeof p.call_id === 'string') { sink.tools.set(p.call_id, msg); }
  } else if (/_call_output$/.test(kind)) {
    const call = sink.tools.get(p.call_id);
    if (call?.tool) {
      const ok = codexOk(p.output);
      if (ok !== undefined) { call.tool.ok = ok; }
    }
  }
}

/** Sync, never throws. Default: last ~400 KB. opts.before = load the chunk ending at that offset (older page). opts.after = only messages starting at/after that byte offset (incremental). Skips bookkeeping/meta/sidechain records, injected system reminders, command wrappers. Tool calls become role 'tool' with a one-line summary (e.g. "Bash · npm run compile", "Edit · src/a.ts") and ok from the paired result when known; consecutive tool messages stay separate (the UI groups them). Text capped at 20k chars per message. */
function readPage(tool: Tool, filePath: string, opts?: { before?: number; after?: number; maxBytes?: number }): ChatPage {
  const empty: ChatPage = { messages: [], before: 0, size: 0 };
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    const maxBytes = Math.max(4096, opts?.maxBytes ?? DEFAULT_BYTES);
    let end = fileSize;
    let start: number;
    if (typeof opts?.after === 'number') {
      start = Math.max(0, Math.min(opts.after, fileSize));
      if (end - start > MAX_AFTER_BYTES) { start = end - MAX_AFTER_BYTES; }
    } else {
      if (typeof opts?.before === 'number') { end = Math.max(0, Math.min(opts.before, fileSize)); }
      start = Math.max(0, end - maxBytes);
    }
    if (end <= start) { return { messages: [], before: start, size: end }; }

    // Read one byte early so a chunk that starts exactly on a line boundary keeps its first line.
    const readFrom = start > 0 ? start - 1 : 0;
    const buf = Buffer.alloc(end - readFrom);
    const got = fs.readSync(fd, buf, 0, buf.length, readFrom);
    const data = got < buf.length ? buf.subarray(0, got) : buf;

    const sink: Sink = { out: [], tools: new Map() };
    let pos = 0;
    let pageStart = start;
    let size = readFrom + data.length;
    if (start > 0) {
      const nl = data.indexOf(0x0a);
      if (nl < 0) { return { messages: [], before: start, size: start }; }
      pos = nl + 1;
      // Only the end of a record longer than the chunk is here: report the chunk start, so older pages stay reachable.
      pageStart = pos < data.length ? readFrom + pos : start;
    }
    while (pos < data.length) {
      let nl = data.indexOf(0x0a, pos);
      const complete = nl >= 0;
      if (!complete) { nl = data.length; }
      const offset = readFrom + pos;
      if (nl > pos) {
        let record: Rec | undefined;
        try { record = JSON.parse(data.toString('utf8', pos, nl)); } catch { record = undefined; }
        if (!record && !complete && end === fileSize) {
          // The writer is mid-line: stop before it so the next incremental read picks it up whole.
          size = offset;
          break;
        }
        if (record && typeof record === 'object') {
          try {
            if (tool === 'codex') { addCodex(record, offset, sink); } else { addClaude(record, offset, sink); }
          } catch { /* one odd record must not lose the page */ }
        }
      }
      pos = nl + 1;
    }
    return { messages: sink.out, before: pageStart, size };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

const MIN_MESSAGES = 12;
const MAX_WIDEN = 16;

export function readChat(tool: Tool, filePath: string, opts?: { before?: number; after?: number; maxBytes?: number }): ChatPage {
  const page = readPage(tool, filePath, opts);
  if (typeof opts?.after === 'number') { return page; }
  // Long runs of bookkeeping or sub-agent records can fill a whole chunk: keep going back until there is something to show.
  // Time-boxed: a caller that gets fewer messages can ask for the older page with `before`.
  const started = Date.now();
  for (let i = 0; i < MAX_WIDEN && page.before > 0 && page.messages.length < MIN_MESSAGES && Date.now() - started < 25; i++) {
    const older = readPage(tool, filePath, { before: page.before, maxBytes: opts?.maxBytes });
    if (older.before >= page.before) { break; }
    page.messages = older.messages.concat(page.messages);
    page.before = older.before;
  }
  return page;
}

export interface ContextUse { used: number; limit?: number; model?: string }

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function tailLines(filePath: string, bytes: number): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const got = fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8', 0, got).split('\n');
    if (start > 0) { lines.shift(); }   // first line is cut
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

/** How full the context window is, from the end of the transcript only. Sync, never throws.
 *  used = prompt-side tokens of the latest assistant turn. undefined = no usage record near the end. */
export function contextUse(tool: Tool, filePath: string): ContextUse | undefined {
  for (const bytes of [256 * 1024, 2 * 1024 * 1024]) {
    const lines = tailLines(filePath, bytes);
    let found: ContextUse | undefined;
    let model: string | undefined;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (tool === 'codex') {
        if (found ? line.indexOf('"turn_context"') < 0 : line.indexOf('"token_count"') < 0 && line.indexOf('"turn_context"') < 0) { continue; }
      } else if (line.indexOf('"usage"') < 0) { continue; }
      let record: Rec;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== 'object') { continue; }
      if (tool === 'codex') {
        const p = record.payload;
        if (!p || typeof p !== 'object') { continue; }
        if (record.type === 'turn_context' && typeof p.model === 'string' && !model) { model = p.model; if (found) { break; } }
        if (!found && p.type === 'token_count' && p.info && typeof p.info === 'object') {
          const last = p.info.last_token_usage;
          const used = num(last?.input_tokens);
          if (used > 0) {
            found = { used };
            const limit = num(p.info.model_context_window);
            if (limit > 0) { found.limit = limit; }
            if (model) { break; }
          }
        }
      } else {
        if (record.type !== 'assistant' || record.isSidechain) { continue; }
        const usage = record.message?.usage;
        if (!usage || typeof usage !== 'object') { continue; }
        const used = num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
        if (used <= 0) { continue; }
        const id = typeof record.message.model === 'string' ? record.message.model : '';
        // More than 200k in the prompt can only be the 1M window; the recorded id often has no "[1m]" suffix.
        found = { used, limit: /\[1m\]$/i.test(id) || used > 200000 ? 1000000 : 200000 };
        if (id && id !== '<synthetic>') { found.model = id; }
        break;
      }
    }
    if (found) {
      if (model && !found.model) { found.model = model; }
      return found;
    }
  }
  return undefined;
}
