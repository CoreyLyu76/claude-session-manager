import { readLinkPage } from './linkHistory';
import { tailState } from './status';
import { readChat } from './transcript';
import { t as tr } from './i18n';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawnSync } from 'child_process';
import { Worker, parentPort, workerData } from 'worker_threads';

const HOME = os.homedir();
const NAMES_FILE = path.join(HOME, '.claude', 'session-names.json');
const CLAUDE_PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const CODEX_SESSIONS_DIR = path.join(HOME, '.codex', 'sessions');
const NAMED_BACKUP_DIR = path.join(HOME, '.claude', 'named-sessions-backup');

export type Tool = 'claude' | 'codex';

interface SessionNameEntry { name: string; title: string; tool?: Tool }
interface SessionNames { [sessionId: string]: SessionNameEntry }

export interface SessionInfo {
  sessionId: string;
  tool: Tool;
  name?: string;
  title: string;
  mtime: number;
  createdAt?: number; // Codex session start, independent of the first disk write
  isNamed: boolean;
  filePath: string;
  cwd?: string; // original working directory of the session
  isTemplateOnly?: boolean; // slash-command auto-run with no human input
}

// ---- Data layer ----

function getClaudeProjectsSubDirs(): string[] {
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) { return []; }
  const entries = fs.readdirSync(CLAUDE_PROJECTS_DIR);
  const dirs: string[] = [];
  for (const e of entries) {
    const full = path.join(CLAUDE_PROJECTS_DIR, e);
    try {
      if (fs.statSync(full).isDirectory()) {
        const files = fs.readdirSync(full);
        if (files.some((f: string) => f.endsWith('.jsonl'))) {
          dirs.push(full);
        }
      }
    } catch { /* skip inaccessible */ }
  }
  return dirs;
}

// Extract original cwd from a Claude JSONL — first line carrying a `cwd` field.
function extractClaudeCwd(filePath: string): string | undefined {
  try {
    const content = readHead(filePath);
    const lines = content.split('\n');
    for (const line of lines) {
      if (!line.trim() || !line.includes('"cwd"')) { continue; }
      try {
        const d = JSON.parse(line);
        if (typeof d.cwd === 'string' && d.cwd) { return d.cwd; }
      } catch { /* keep scanning */ }
    }
  } catch { /* fall through */ }
  return undefined;
}

export function loadNames(): SessionNames {
  try {
    return JSON.parse(fs.readFileSync(NAMES_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

export function saveNames(names: SessionNames): void {
  fs.writeFileSync(NAMES_FILE, JSON.stringify(names, null, 2), 'utf-8');
}

function truncate(s: string, n = 120): string {
  return s.length > n ? s.slice(0, n) + '\u2026' : s;
}

// Text patterns for messages that are pure XML metadata wrappers (not real
// content). We skip these completely and keep scanning.
const METADATA_PATTERNS: RegExp[] = [
  /^<command-/i,
  /^<local-command-/i,
  /^Caveat: The messages below were/i,
];

// Slash-command auto-expanded prompts. Sessions that ONLY contain these
// (plus metadata) are pure automated runs — no human ever typed anything.
// Hide them from Recent so the list stays useful.
const AUTO_TEMPLATE_PATTERNS: RegExp[] = [
  /^Analyze this codebase for security vulnerabilities/i,
  /^Analyze this codebase for performance optimizations/i,
  /^Analyze test coverage and identify gaps/i,
  /^Analyze this codebase/i,
  /^Analyze test coverage/i,
  /^Complete a security review/i,
  /^Review a pull request/i,
  /^Initialize a new CLAUDE\.md/i,
  /^Please analyze this codebase/i,
];

function isAutoTemplate(t: string): boolean {
  return AUTO_TEMPLATE_PATTERNS.some((p) => p.test(t.trim()));
}

// True if every user message in the file is either metadata or a slash-command
// auto-template — i.e. nobody actually typed anything.
function isTemplateOnlyClaudeSession(filePath: string): boolean {
  try {
    const content = readHead(filePath);
    const lines = content.split('\n');
    for (const line of lines) {
      if (!line.trim()) { continue; }
      let d: any;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'user') { continue; }
      const msg = d.message?.content ?? '';
      let text = '';
      if (Array.isArray(msg)) {
        for (const item of msg) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            text = item.text.trim();
            break;
          }
        }
      } else if (typeof msg === 'string') {
        text = msg.trim();
      }
      if (!text) { continue; }
      if (isPureMetadata(text)) { continue; }
      if (isAutoTemplate(text)) { continue; }
      // Found a real human-typed message
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ---- Titles for conversations without a saved name ----

// Regexes only ever see this much of one message: pasted logs run to megabytes.
const TITLE_SCAN = 4096;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|heic|bmp|tiff?|svg)$/i;
const WORDY = /[A-Za-zÀ-ɏЀ-ӿぁ-ヿ㐀-鿿가-힯]/;
const GREETING = /^(?:hi|hello|hey|dear\b.{0,40}|你好|您好|哈喽|嗨|在吗|早上好|下午好|晚上好)[\s,，.。!！~、]*$/i;
// Image markers, URLs, quoted paths, bare absolute paths (spaces escaped).
const ATTACHMENT = /(?<img><\/?image\b[^>]*>|\[Image #\d+\]|\[Image: source: [^\]\n]*\])|(?<url>https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]+)|'(?<q1>~?\/[^'\n]{1,400})'|"(?<q2>~?\/[^"\n]{1,400})"|(?<bare>(?<![\w/.~-])(?:~|\/(?:Users|home|tmp|var|private|Volumes|Applications|Library|opt|etc|usr|mnt))\/(?:\\.|[^\s\\'"`，。；：！？、（）()【】《》<>])+)/g;
// User-role records written by the tool, not typed by the person.
const TITLE_NOISE = /^(?:<(?:local-command-|system-reminder|task-notification|user_instructions|environment_context|INSTRUCTIONS|skills_instructions|skill>|turn_aborted|user_shell_command|subagent_notification|bash-stdout|bash-stderr)|# AGENTS\.md|Caveat: The messages below were|Continue from where you left off\.?\s*$|\[Request interrupted by user|\[Image: source:)/;
const SUMMARY_START = 'This session is being continued from a previous conversation';
const SUMMARY_INTENT = 'Primary Request and Intent:';
const CODEX_REQUEST = '## My request for Codex:';

interface Attachment { kind: 'img' | 'url' | 'file'; name: string }
// text: first line the person wrote. lead: attachment that opened the message.
// label: what to show when the message is nothing but attachments.
interface TitlePart { text: string; lead: string; label: string }

function urlLabel(url: string): string {
  const m = /^https?:\/\/([^/?#:]+)(?::\d+)?([^?#]*)/i.exec(url);
  if (!m) { return url; }
  const host = m[1].replace(/^www\./i, '');
  let p = m[2].replace(/\/+$/, '');
  try { p = decodeURIComponent(p); } catch { /* keep the raw path */ }
  return p && p.length <= 30 ? host + p : host;
}

// Half-width letters count 1 and CJK counts 2, so a four-character Chinese
// request weighs the same as an eight-letter English one.
function titleWeight(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x2E7F) { w += 2; } else if (c > 32) { w += 1; }
  }
  return w;
}

function titlePart(raw: string): TitlePart {
  // Codex Desktop lists attached files and IDE state ahead of the request.
  const ask = raw.indexOf(CODEX_REQUEST);
  let t = ask >= 0 ? raw.slice(ask + CODEX_REQUEST.length, ask + CODEX_REQUEST.length + TITLE_SCAN) : raw.slice(0, TITLE_SCAN);
  const wrapperOnly = ask < 0 && /^\s*# (?:Files mentioned by the user|Context from my IDE setup)/.test(t);
  const atts: Attachment[] = [];
  t = t.replace(ATTACHMENT, (m: string, ...rest: any[]) => {
    const g = rest[rest.length - 1] as Record<string, string | undefined>;
    if (g.img !== undefined) {
      if (m.startsWith('</')) { return ' '; }
      atts.push({ kind: 'img', name: '' });
    } else if (g.url !== undefined) {
      atts.push({ kind: 'url', name: urlLabel(m.replace(/[.,;:!?)\]]+$/, '')) });
    } else {
      const p = (g.q1 ?? g.q2 ?? g.bare ?? m).replace(/\\(.)/g, '$1').replace(/\/+$/, '');
      const name = p.slice(p.lastIndexOf('/') + 1) || p;
      atts.push({ kind: IMAGE_EXT.test(name) ? 'img' : 'file', name });
    }
    return '\u0001' + (atts.length - 1) + '\u0002';
  });
  const shown = (a: Attachment) => a.name || tr('图片', 'Image');
  let lead = '';
  t = t.replace(/^(?:\s*\u0001\d+\u0002)+\s*/, (m: string) => {
    const a = atts[parseInt(m.trim().slice(1), 10)];
    // A hash-like file name says nothing next to real words.
    if (a && !/^(?=(?:\D*\d){3})[A-Za-z0-9]{16,}(?:\.\w{1,5})?$/.test(a.name)) { lead = shown(a); }
    return '';
  });
  t = t.replace(/\u0001(\d+)\u0002/g, (_m: string, i: string) => ' ' + shown(atts[+i]) + ' ');
  // A fenced block is a pasted log or code: prefer the words around it.
  const outside = t.split('```').filter((_s, i) => i % 2 === 0).join('\n');
  t = (WORDY.test(outside) ? outside : t.replace(/```[\w+-]*/g, '\n'))
    .replace(/<\/?[A-Za-z_][\w:.-]*(?:\s[^<>]{0,200})?\/?>/g, '\n');
  let text = '', greeting = '', symbols = '';
  if (!wrapperOnly) {
    for (const rawLine of t.split('\n')) {
      // Drop markdown markers, collapse whitespace, drop trailing colons/dashes.
      const line = rawLine.replace(/^[\s>#]*(?:[-*+•]\s+|\d{1,3}[.)、]\s+)?/, '')
        .replace(/\s+/g, ' ').replace(/([(（【《]) /g, '$1').replace(/ ([)）】》，。；！？、])/g, '$1')
        .replace(/[:：\-\s]+$/, '');
      if (!line) { continue; }
      if (!WORDY.test(line)) { symbols ||= line; continue; }
      if (GREETING.test(line)) { greeting ||= line; continue; }
      text = line;
      break;
    }
  }
  text ||= greeting || symbols;
  const a = atts[0];
  const label = !a ? '' : a.kind === 'url' ? tr('链接：', 'Link: ') + a.name
    : a.kind === 'img' ? (a.name ? tr('图片：', 'Image: ') + a.name : tr('图片', 'Image')) : tr('文件：', 'File: ') + a.name;
  return { text, lead, label };
}

interface TitleState {
  seen: number;        // messages a person wrote
  last: string;        // Codex stores each message twice in a row
  weak: TitlePart[];   // short texts such as "hi" or "1"
  label: string;       // attachment-only message
  command: string;     // slash command without arguments
  meta: string;        // tool-written record that still carries words
  pasted: string;      // pasted assistant output
}

function newTitleState(): TitleState {
  return { seen: 0, last: '', weak: [], label: '', command: '', meta: '', pasted: '' };
}

function formatTitle(p: TitlePart): string {
  return truncate(p.lead && p.lead !== p.text ? p.text + ' · ' + p.lead : p.text);
}

// Feed user messages in file order. Returns the title as soon as one message
// describes the conversation; otherwise the caller ends with settleTitle.
function offerTitle(st: TitleState, raw: string, isMeta = false): string | undefined {
  const head = raw.slice(0, 600).trimStart();
  if (!head || raw === st.last) { return undefined; }
  st.last = raw;
  if (TITLE_NOISE.test(head)) { return undefined; }
  if (head.startsWith('⏺ ')) {
    st.pasted ||= titlePart(raw.trimStart().slice(2)).text;
    return undefined;
  }
  let prefix = '';
  let body = raw;
  const cmd = /<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/.exec(head);
  if (cmd) {
    const scan = raw.slice(0, TITLE_SCAN);
    const from = scan.indexOf('<command-args>');
    const to = scan.indexOf('</command-args>');
    body = from >= 0 ? scan.slice(from + 14, to > from ? to : undefined) : '';
    if (!body.trim()) { st.seen++; st.command ||= cmd[1]; return undefined; }
    prefix = cmd[1] + ' ';
  } else if (head.startsWith('<command-')) {
    return undefined;
  } else if (head.startsWith(SUMMARY_START)) {
    // A continued chat opens with the summary of the earlier part: its first
    // "intent" line says more than the follow-up messages after it.
    const at = raw.indexOf(SUMMARY_INTENT);
    if (at < 0 || at > 64 * 1024) { return undefined; }
    body = raw.slice(at + SUMMARY_INTENT.length, at + SUMMARY_INTENT.length + TITLE_SCAN);
  }
  const part = titlePart(body);
  if (prefix && part.text) { part.text = prefix + part.text; }
  if (isMeta) { st.meta ||= part.text; return undefined; }
  st.seen++;
  if (!part.text) { st.label ||= part.label; return undefined; }
  const weight = WORDY.test(part.text) ? titleWeight(part.text) : 0;
  if (weight >= 10 || (part.lead && weight >= 4)) { return formatTitle(part); }
  st.weak.push(part);
  return undefined;
}

function settleTitle(st: TitleState): string {
  // Longest short text wins, the earliest on a tie.
  const best = st.weak.length
    ? st.weak.reduce((a, b) => (titleWeight(b.text) > titleWeight(a.text) ? b : a)) : undefined;
  if (best && (WORDY.test(best.text) || !st.label)) { return formatTitle(best); }
  return truncate(st.label || st.command || st.meta || st.pasted) || '(empty)';
}

function isPureMetadata(t: string): boolean {
  const trimmed = t.trim();
  if (!trimmed) { return true; }
  return METADATA_PATTERNS.some((p) => p.test(trimmed));
}

function extractClaudeTitle(filePath: string): string {
  if (!fs.existsSync(filePath)) { return '(unknown)'; }
  try {
    const content = readHead(filePath);
    // Look at up to 5 messages a person wrote. The first descriptive one is
    // the title; a "hi" opener falls through to the real question after it.
    const st = newTitleState();
    for (const line of content.split('\n')) {
      // Only user records can carry a title; skip the JSON parse for the rest.
      if (!line.includes('"user"')) { continue; }
      let d: any;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'user') { continue; }
      const msg = d.message?.content ?? '';
      let text = '';
      if (Array.isArray(msg)) {
        for (const item of msg) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            text = item.text;
            break;
          }
        }
      } else if (typeof msg === 'string') {
        text = msg;
      }
      if (isAutoTemplate(text)) { continue; }
      const title = offerTitle(st, text, d.isMeta === true);
      if (title) { return title; }
      if (st.seen >= 5) { break; }
    }
    return settleTitle(st);
  } catch {
    return '(error)';
  }
}

// Read only the head of a file instead of slurping it whole. Session logs run
// to tens of MB and the title always lives in the first handful of records;
// reading everything is what made tool switching crawl.
function readHead(filePath: string, maxBytes = 512 * 1024): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const bytes = fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf-8', 0, bytes);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

// Injected context (AGENTS.md, skill instructions, tool output echoes) shows up
// as user-role records, so skip those and take the first line a human typed.
function isInjectedText(t: string): boolean {
  return !t
    || t.startsWith('# AGENTS.md')
    || t.startsWith('<INSTRUCTIONS')
    || t.startsWith('<skills_instructions')
    || t.startsWith('<user_instructions')
    || t.startsWith('<environment_context')
    || t.startsWith('⏺ ');
}

// A title generally appears in the first few records. Grow the prefix only
// if injected context or an attachment pushed the user message farther down.
function extractCodexTitle(filePath: string, size: number): string {
  const limit = Math.min(size, 4 * 1024 * 1024);
  for (let bytes = 64 * 1024; ; bytes *= 4) {
    const content = readHead(filePath, Math.min(bytes, limit));
    const st = newTitleState();
    for (const line of content.split('\n')) {
      // Only user records can carry a title; skip the JSON parse for the rest.
      if (!line.includes('"user"') && !line.includes('"user_message"')) { continue; }
      let d: any;
      try { d = JSON.parse(line); } catch { continue; }
      const p = d.payload ?? {};
      let t = '';
      // Old format: event_msg / user_message
      if (d.type === 'event_msg' && p.type === 'user_message') {
        t = String(p.message ?? '');
      // Current format (codex 0.15x): response_item / message with role=user
      } else if (p.type === 'message' && p.role === 'user') {
        t = (Array.isArray(p.content) ? p.content : [])
          .map((c: any) => String(c?.text ?? ''))
          .join('');
      }
      // Injected context, attachment markers and pasted assistant output are
      // sorted out inside offerTitle; scanning goes on to the typed words.
      const title = offerTitle(st, t);
      if (title) { return title; }
      if (st.seen >= 5) { break; }
    }
    // Read further only while no message from a person has turned up.
    if (st.seen > 0 || bytes >= limit) { return settleTitle(st); }
  }
}

function listCodexSessionFiles(): string[] {
  const results: string[] = [];
  if (!fs.existsSync(CODEX_SESSIONS_DIR)) { return results; }
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); }
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        results.push(full);
      }
    }
  };
  walk(CODEX_SESSIONS_DIR);
  return results;
}

// Backups only need the ID. Do not read every session's JSON for that.
function rolloutId(filePath: string): string | undefined {
  return /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(path.basename(filePath))?.[1];
}

function getCodexSessionMeta(filePath: string): { sessionId: string | null; cwd?: string; createdAt?: number; isSubagent?: boolean } {
  try {
    const content = readHead(filePath, 64 * 1024);
    const firstNewline = content.indexOf('\n');
    const firstLine = firstNewline === -1 ? content : content.slice(0, firstNewline);
    const meta = JSON.parse(firstLine);
    if (meta.type === 'session_meta' && meta.payload?.id) {
      // Codex collaboration mode writes every spawned sub-thread as its own
      // rollout file (source: {subagent:{thread_spawn:...}}). Resuming one
      // shows "This sub-agent is controlled by its parent. Direct input is
      // disabled." — useless to the user, so callers must filter these out.
      const src = meta.payload.source;
      const isSubagent = !!(src && typeof src === 'object' && 'subagent' in src);
      return {
        sessionId: String(meta.payload.id),
        createdAt: typeof meta.payload.timestamp === 'string' ? Date.parse(meta.payload.timestamp) : undefined,
        cwd: typeof meta.payload.cwd === 'string' ? meta.payload.cwd : undefined,
        isSubagent,
      };
    }
  } catch { /* fallthrough */ }
  const m = path.basename(filePath).match(/rollout-[\dT:\-.]+-([0-9a-f-]+)\.jsonl$/);
  return { sessionId: rolloutId(filePath) ?? m?.[1] ?? null };
}

type Selection = { view: 'tree' | 'picker' } | { view: 'one'; id: string }
  | { view: 'started'; start: number; cwd?: string }
  | { view: 'all'; limit?: number };
type Details = Pick<SessionInfo, 'sessionId' | 'cwd' | 'createdAt' | 'isTemplateOnly'> & {
  title?: string;
  isSubagent?: boolean;
  stamp: string;
};
const details = new Map<string, Details>();

// Sort by file metadata first. A tree contains all favorites and at most 30
// recent chats. An explicit lookup must still find older chats.
function getSessions(tool: Tool, selection: Selection): SessionInfo[] {
  const names = loadNames();
  const files = tool === 'codex' ? listCodexSessionFiles() : listClaudeSessionFiles();
  const candidates: { file: string; stat: fs.Stats; id?: string }[] = [];
  const live = new Set(files);
  for (const f of details.keys()) {
    if (!live.has(f) && f.startsWith((tool === 'codex' ? CODEX_SESSIONS_DIR : CLAUDE_PROJECTS_DIR) + path.sep)) {
      details.delete(f);
    }
  }
  for (const file of files) {
    const id = tool === 'codex' ? rolloutId(file) : path.basename(file, '.jsonl');
    if (selection.view === 'one' && id && id !== selection.id) { continue; }
    try { candidates.push({ file, stat: fs.statSync(file), id }); }
    catch { /* a session may have been archived during enumeration */ }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const sessions: SessionInfo[] = [];
  let recent = 0;
  for (const { file, stat, id } of candidates) {
    if (selection.view === 'tree' && recent >= 30 && id && !names[id]) { continue; }
    // Files are sorted by last write. A running CLI may have been idle
    // while dozens of other chats moved ahead of it in the picker.
    if (selection.view === 'started' && stat.mtimeMs < selection.start - 1000) { break; }
    const stamp = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    let info = details.get(file);
    if (!info || info.stamp !== stamp) {
      const meta = tool === 'codex' ? getCodexSessionMeta(file) : { sessionId: id, cwd: extractClaudeCwd(file) };
      if (!meta.sessionId) { continue; }
      info = { ...meta, sessionId: meta.sessionId, stamp };
      details.set(file, info);
    }
    const { sessionId, cwd } = info;
    if (info.isSubagent || (selection.view === 'one' && sessionId !== selection.id)) { continue; }
    if (selection.view === 'started') {
      if (selection.cwd && cwd !== selection.cwd) { continue; }
      const created = info.createdAt || stat.birthtimeMs;
      const latest = selection.start + (tool === 'codex' ? 12000 : 120000);
      if (!created || created < selection.start - 1000 || created > latest) { continue; }
    }
    const entry = names[sessionId];
    const named = entry && (entry.tool ?? 'claude') === tool ? entry : undefined;
    if (!named && (selection.view === 'tree' || selection.view === 'all')) {
      if (selection.view === 'tree' && recent >= 30) { continue; }
      if (tool === 'claude' && (info.isTemplateOnly ??= isTemplateOnlyClaudeSession(file))) { continue; }
    }
    const title = named?.title || (info.title ??= tool === 'codex'
      ? extractCodexTitle(file, stat.size) : (claudeGivenTitle(file) || extractClaudeTitle(file)));
    // A session nobody ever typed into is noise in the lists. Keep a fresh one:
    // it may be a CLI that just started and is waiting for its first prompt.
    if (!named && (selection.view === 'tree' || selection.view === 'all')
        && title === '(empty)' && Date.now() - stat.mtimeMs > 10 * 60 * 1000) { continue; }
    if (!named) { recent++; }
    sessions.push({ sessionId, tool, name: named?.name, title, mtime: stat.mtimeMs,
      isNamed: !!named, filePath: file, cwd, createdAt: info.createdAt });
    if (selection.view === 'one' || (selection.view === 'picker' && recent >= 20)
        || (selection.view === 'started' && sessions.length > 1)
        || (selection.view === 'all' && sessions.length >= (selection.limit ?? 2000))) { break; }
  }
  return sessions;
}

// Claude Code writes a short title for each conversation into its transcript
// (`ai-title`, or `custom-title` after /rename). It reads far better in a list
// than the first prompt. The newest record wins; it is usually near the end.
function claudeGivenTitle(filePath: string): string | undefined {
  const pick = (text: string): string | undefined => {
    for (const [marker, key] of [['"type":"custom-title"', 'customTitle'], ['"type":"ai-title"', 'aiTitle']] as const) {
      const at = text.lastIndexOf(marker);
      if (at < 0) { continue; }
      const start = text.lastIndexOf('\n', at) + 1;
      const end = text.indexOf('\n', at);
      try {
        const value = JSON.parse(text.slice(start, end < 0 ? undefined : end))[key];
        if (typeof value === 'string' && value.trim()) { return truncate(value.trim().replace(/\s+/g, ' '), 80); }
      } catch { /* a half-written or cut line: try the other source */ }
    }
    return undefined;
  };
  try { return pick(readTail(filePath)) ?? pick(readHead(filePath)); }
  catch { return undefined; }
}

// One plain sentence for "what is it doing right now", from its last tool call.
function describeTool(name: string, summary: string): string {
  const detail = (summary.includes(' · ') ? summary.slice(summary.indexOf(' · ') + 3) : '').replace(/\s+/g, ' ').trim();
  const short = name.replace(/^functions\./, '');
  const say = (verb: string) => truncate(detail ? verb + tr('：', ': ') + detail : verb, 90);
  if (/^(bash|shell|exec|exec_command|local_shell|container\.exec|run_terminal_cmd)$/i.test(short)) { return say(tr('正在运行命令', 'Running a command')); }
  if (/^(edit|multiedit|write|notebookedit|apply_patch|str_replace)/i.test(short)) { return say(tr('正在改文件', 'Editing a file')); }
  if (/^(read|view|open|view_image)$/i.test(short)) { return say(tr('正在看文件', 'Reading a file')); }
  if (/^(grep|glob|search|find|ls|list)/i.test(short)) { return say(tr('正在找', 'Searching')); }
  if (/^web/i.test(short)) { return say(tr('正在上网查', 'Searching the web')); }
  if (/^(task|agent)$/i.test(short)) { return say(tr('正在让帮手做', 'Running a helper')); }
  if (/^(todowrite|update_plan)$/i.test(short)) { return tr('正在列计划', 'Writing a plan'); }
  if (/^wait$/i.test(short)) { return tr('正在等命令跑完', 'Waiting for a command to finish'); }
  if (/^mcp__/.test(short)) { return say(tr('正在用工具 ', 'Using ') + short.split('__').slice(1).join(' ')); }
  return say(tr('正在用工具 ', 'Using ') + short);
}

// What each listed conversation last said and, when it is working, what it is
// doing. Runs in the worker: the tail reads never block the editor.
function rowDetails(items: { tool: Tool; filePath: string; live: boolean }[]): { said?: string; doing?: string; pendingTool?: string }[] {
  return items.map(({ tool, filePath, live }) => {
    try {
      const tail = tailState(tool, filePath);
      let doing: string | undefined;
      if (live && tail.state === 'working') {
        const page = readChat(tool, filePath, { maxBytes: 200 * 1024 });
        const last = page.messages[page.messages.length - 1];
        if (last?.role === 'tool' && last.tool) { doing = describeTool(last.tool.name, last.tool.summary); }
      }
      return { said: tail.lastText, doing, pendingTool: tail.pendingTool };
    } catch { return {}; }
  });
}

// ---- Full-text search over transcript content ----

export interface TextHit { sessionId: string; tool: Tool; filePath: string; snippet: string; mtime: number }

let rgBinary: string | null | undefined;
function findRg(hint?: string): string | null {
  if (hint && fs.existsSync(hint)) { return hint; }
  if (rgBinary !== undefined) { return rgBinary; }
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(path.delimiter)];
  rgBinary = dirs.filter(Boolean).map(d => path.join(d, exe)).find(f => fs.existsSync(f)) ?? null;
  return rgBinary;
}

// Text a person or the assistant wrote on one transcript line. Tool calls,
// tool results, thinking and injected context are left out.
function spokenText(tool: Tool, line: string): string[] {
  let d: any;
  try { d = JSON.parse(line); } catch { return []; }
  const out: string[] = [];
  if (tool === 'claude') {
    if ((d.type !== 'user' && d.type !== 'assistant') || d.isMeta) { return out; }
    const c = d.message?.content;
    if (typeof c === 'string') { out.push(c); }
    else if (Array.isArray(c)) {
      for (const item of c) { if (item?.type === 'text' && typeof item.text === 'string') { out.push(item.text); } }
    }
    return out.filter(t => !isPureMetadata(t));
  }
  const p = d.payload ?? {};
  if (d.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message')) {
    out.push(String(p.message ?? ''));
  } else if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
    for (const c of Array.isArray(p.content) ? p.content : []) {
      if (typeof c?.text === 'string') { out.push(c.text); }
    }
  }
  return out.filter(t => !isInjectedText(t.trim()));
}

function snippetFromLine(tool: Tool, line: string, needle: string): string | undefined {
  for (const text of spokenText(tool, line)) {
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) { continue; }
    const from = Math.max(0, at - 40);
    const cut = text.slice(from, from + 120).replace(/\s+/g, ' ').trim();
    return (from > 0 ? '\u2026' : '') + cut + (from + 120 < text.length ? '\u2026' : '');
  }
  return undefined;
}

const MAX_SEARCH_LINE = 400000;

// Pure-Node scan of one file. Returns the first snippet, or undefined.
function scanFile(tool: Tool, file: string, needle: string, jsonNeedle: string, deadline: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let carry = '';
    let skipping = false;
    for (;;) {
      if (Date.now() > deadline) { return undefined; }
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) { break; }
      // latin1 keeps one char per byte, so a split multi-byte char survives the join.
      const text = carry + buf.toString('latin1', 0, n);
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) {
        if (text.length > MAX_SEARCH_LINE) { carry = ''; skipping = true; } else { carry = text; }
        continue;
      }
      carry = text.slice(lastNl + 1);
      let body = text.slice(0, lastNl);
      if (skipping) { body = body.slice(body.indexOf('\n') + 1); skipping = false; }
      for (const raw of body.split('\n')) {
        if (raw.length > MAX_SEARCH_LINE) { continue; }
        const line = Buffer.from(raw, 'latin1').toString('utf-8');
        if (!line.toLowerCase().includes(jsonNeedle)) { continue; }
        const hit = snippetFromLine(tool, line, needle);
        if (hit) { return hit; }
      }
    }
  } catch { /* unreadable file */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return undefined;
}

// Case-insensitive search of what the user and the assistant said. Newest
// files first; stops at `limit` hits or when the time budget runs out, so a
// result list may cover only the most recent part of a large history.
function searchText(tool: Tool | 'both', query: string, limit = 50,
    options: { budgetMs?: number; rgPath?: string; noRg?: boolean } = {}): TextHit[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) { return []; }
  const deadline = Date.now() + (options.budgetMs ?? 3000);
  // Transcripts are JSON, so look for the query the way JSON stores it.
  const jsonNeedle = JSON.stringify(needle).slice(1, -1);
  const tools: Tool[] = tool === 'both' ? ['claude', 'codex'] : [tool];
  const files: { file: string; tool: Tool; mtime: number; size: number }[] = [];
  for (const t of tools) {
    for (const file of t === 'codex' ? listCodexSessionFiles() : listClaudeSessionFiles()) {
      try { const st = fs.statSync(file); files.push({ file, tool: t, mtime: st.mtimeMs, size: st.size }); }
      catch { /* removed during listing */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const hits: TextHit[] = [];
  const accept = (f: typeof files[number], snippet: string): void => {
    let sessionId: string | undefined | null = path.basename(f.file, '.jsonl');
    if (f.tool === 'codex') {
      const meta = details.get(f.file) ?? getCodexSessionMeta(f.file);
      if (meta.isSubagent) { return; }
      sessionId = rolloutId(f.file) ?? meta.sessionId;
    }
    if (sessionId) { hits.push({ sessionId, tool: f.tool, filePath: f.file, snippet, mtime: f.mtime }); }
  };
  const rg = options.noRg ? null : findRg(options.rgPath);
  for (let i = 0; i < files.length && hits.length < limit && Date.now() < deadline;) {
    if (!rg) {
      const f = files[i++];
      const hit = scanFile(f.tool, f.file, needle, jsonNeedle, deadline);
      if (hit) { accept(f, hit); }
      continue;
    }
    // Batches keep newest-first order and allow an early stop.
    const batch: typeof files = [];
    for (let bytes = 0; i < files.length && batch.length < 48 && bytes < 1024 ** 3; i++) {
      batch.push(files[i]); bytes += files[i].size;
    }
    const run = spawnSync(rg, ['--no-config', '--no-messages', '-i', '-F', '-a', '--no-line-number',
      '--with-filename', '--null', '-m', '40', '--max-columns', String(MAX_SEARCH_LINE),
      '-e', jsonNeedle, '--', ...batch.map(f => f.file)],
      { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024, timeout: Math.max(50, deadline - Date.now()) });
    const found = new Map<string, string>();
    for (const row of String(run.stdout ?? '').split('\n')) {
      const cut = row.indexOf('\0');
      if (cut < 0) { continue; }
      const file = row.slice(0, cut);
      if (found.has(file)) { continue; }
      const f = batch.find(b => b.file === file);
      const hit = f && snippetFromLine(f.tool, row.slice(cut + 1), needle);
      if (hit) { found.set(file, hit); }
    }
    for (const f of batch) {
      const hit = found.get(f.file);
      if (hit && hits.length < limit) { accept(f, hit); }
    }
  }
  return hits;
}

// ---- Named-session backup / restore ----

function copyFileIfChanged(src: string, dest: string): 'copied' | 'skipped' | 'error' {
  try {
    const srcStat = fs.statSync(src);
    if (fs.existsSync(dest)) {
      const destStat = fs.statSync(dest);
      // Date rounds away fractions of a millisecond. Keep fractional
      // seconds when writing timestamps and allow microsecond FS rounding.
      if (destStat.size === srcStat.size && destStat.mtimeMs + 0.002 >= srcStat.mtimeMs) {
        return 'skipped';
      }
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Replace a good backup only after the copy and timestamp both succeed.
    const temp = dest + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.copyFileSync(src, temp, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
      fs.utimesSync(temp, srcStat.atimeMs / 1000, srcStat.mtimeMs / 1000);
      fs.renameSync(temp, dest);
    } finally {
      try { fs.unlinkSync(temp); } catch { /* already renamed or never created */ }
    }
    return 'copied';
  } catch {
    return 'error';
  }
}

function copyDirRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) { return; }
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (e.isFile()) {
      copyFileIfChanged(s, d);
    }
  }
}

// Mirror every named (starred) session's JSONL — plus its tool-results
// sidecar dir — into ~/.claude/named-sessions-backup/<project-dir>/.
// Survives Claude's periodic archival/strip passes.
function backupNamedSessions(): { copied: number; skipped: number; errors: number } {
  let copied = 0, skipped = 0, errors = 0;
  const stats = { copied, skipped, errors };
  try {
    fs.mkdirSync(NAMED_BACKUP_DIR, { recursive: true });
    const names = loadNames();
    const namedIds = new Set(Object.keys(names));
    if (namedIds.size === 0) { return stats; }

    // Claude
    for (const projDir of getClaudeProjectsSubDirs()) {
      const projName = path.basename(projDir);
      for (const f of fs.readdirSync(projDir)) {
        if (!f.endsWith('.jsonl')) { continue; }
        const sid = f.replace('.jsonl', '');
        const entry = names[sid];
        if (!entry || (entry.tool ?? 'claude') !== 'claude') { continue; }
        const src = path.join(projDir, f);
        const dest = path.join(NAMED_BACKUP_DIR, 'claude', projName, f);
        const result = copyFileIfChanged(src, dest);
        if (result === 'copied') { stats.copied++; }
        else if (result === 'skipped') { stats.skipped++; }
        else { stats.errors++; }
        // Mirror tool-results sidecar dir if present
        const trSrc = path.join(projDir, sid, 'tool-results');
        if (fs.existsSync(trSrc)) {
          const trDest = path.join(NAMED_BACKUP_DIR, 'claude', projName, sid, 'tool-results');
          copyDirRecursive(trSrc, trDest);
        }
      }
    }

    // Codex
    if (fs.existsSync(CODEX_SESSIONS_DIR)) {
      for (const full of listCodexSessionFiles()) {
        const sid = rolloutId(full) ?? getCodexSessionMeta(full).sessionId;
        if (!sid) { continue; }
        const entry = names[sid];
        if (!entry || entry.tool !== 'codex') { continue; }
        // Mirror date-bucketed structure: YYYY/MM/DD/rollout-*.jsonl
        const rel = path.relative(CODEX_SESSIONS_DIR, full);
        const dest = path.join(NAMED_BACKUP_DIR, 'codex', rel);
        const result = copyFileIfChanged(full, dest);
        if (result === 'copied') { stats.copied++; }
        else if (result === 'skipped') { stats.skipped++; }
        else { stats.errors++; }
      }
    }
  } catch { /* swallow — backup must not break the extension */ }
  return stats;
}

// Look in the backup for any named session that's missing from the live store
// and copy it back. Returns the list of restored session IDs.
function restoreMissingNamedSessions(): { restored: string[]; alreadyLive: number; backupMissing: string[] } {
  const restored: string[] = [];
  const backupMissing: string[] = [];
  let alreadyLive = 0;
  const names = loadNames();

  // Build set of live session IDs across the two stores
  const liveClaude = new Set<string>();
  for (const projDir of getClaudeProjectsSubDirs()) {
    try {
      for (const f of fs.readdirSync(projDir)) {
        if (f.endsWith('.jsonl')) { liveClaude.add(f.replace('.jsonl', '')); }
      }
    } catch { /* ignore */ }
  }
  const liveCodex = new Set<string>();
  if (fs.existsSync(CODEX_SESSIONS_DIR)) {
    for (const full of listCodexSessionFiles()) {
      const sid = rolloutId(full) ?? getCodexSessionMeta(full).sessionId;
      if (sid) { liveCodex.add(sid); }
    }
  }

  for (const [sid, entry] of Object.entries(names)) {
    const tool: Tool = (entry.tool ?? 'claude') as Tool;
    const isLive = tool === 'claude' ? liveClaude.has(sid) : liveCodex.has(sid);
    if (isLive) { alreadyLive++; continue; }

    if (tool === 'claude') {
      // Search the claude backup tree for <id>.jsonl
      const claudeBackupRoot = path.join(NAMED_BACKUP_DIR, 'claude');
      if (!fs.existsSync(claudeBackupRoot)) { backupMissing.push(sid); continue; }
      let foundSrc: string | undefined;
      let foundProjName: string | undefined;
      for (const projName of fs.readdirSync(claudeBackupRoot)) {
        const candidate = path.join(claudeBackupRoot, projName, `${sid}.jsonl`);
        if (fs.existsSync(candidate)) {
          foundSrc = candidate;
          foundProjName = projName;
          break;
        }
      }
      if (!foundSrc || !foundProjName) { backupMissing.push(sid); continue; }
      const destDir = path.join(CLAUDE_PROJECTS_DIR, foundProjName);
      const destFile = path.join(destDir, `${sid}.jsonl`);
      try {
        fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(foundSrc, destFile, fs.constants.COPYFILE_EXCL);
        // Tool-results sidecar
        const trSrc = path.join(path.dirname(foundSrc), sid, 'tool-results');
        if (fs.existsSync(trSrc)) {
          copyDirRecursive(trSrc, path.join(destDir, sid, 'tool-results'));
        }
        restored.push(sid);
      } catch { backupMissing.push(sid); }
    } else {
      // Codex: search backup tree for rollout-*<id>*.jsonl
      const codexBackupRoot = path.join(NAMED_BACKUP_DIR, 'codex');
      if (!fs.existsSync(codexBackupRoot)) { backupMissing.push(sid); continue; }
      let foundSrc: string | undefined;
      let foundRel: string | undefined;
      const walk = (dir: string): void => {
        if (foundSrc) { return; }
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (foundSrc) { return; }
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { walk(full); }
          else if (e.isFile() && e.name.includes(sid) && e.name.endsWith('.jsonl')) {
            foundSrc = full;
            foundRel = path.relative(codexBackupRoot, full);
          }
        }
      };
      try { walk(codexBackupRoot); } catch { /* ignore */ }
      if (!foundSrc || !foundRel) { backupMissing.push(sid); continue; }
      const destFile = path.join(CODEX_SESSIONS_DIR, foundRel);
      try {
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(foundSrc, destFile, fs.constants.COPYFILE_EXCL);
        restored.push(sid);
      } catch { backupMissing.push(sid); }
    }
  }

  return { restored, alreadyLive, backupMissing };
}

export function modelFromSettingsFile(fileName: string): string | undefined {
  try {
    const p = path.join(HOME, '.claude', fileName);
    const s = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const m = s?.model;
    if (typeof m === 'string' && m.trim()) { return m.trim(); }
  } catch { /* missing or unreadable */ }
  return undefined;
}

// ---- Model family upgrade ----
// A session resumes on whatever model its file last recorded, so old
// conversations silently stay on retired versions. Forcing the global default
// instead turns every Fable conversation into Opus. Upgrade within the family:
// the newest version of a family is whichever id appears in the pins or in any
// recently active session, so new releases are picked up without code changes.

const MODEL_ID_RE = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/;

export function parseModelId(id: string): { family: string; rank: number[] } | undefined {
  const m = MODEL_ID_RE.exec(id.replace(/\[1m\]$/, ''));
  if (!m) { return undefined; }
  return { family: m[1], rank: [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)] };
}

function rankGreater(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { return a[i] > b[i]; }
  }
  return false;
}

function readTail(filePath: string, maxBytes = 256 * 1024): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function lastModelInFile(filePath: string): string | undefined {
  const ids = [...readTail(filePath).matchAll(/"model":"(claude-[^"]+)"/g)].map(m => m[1]);
  for (let i = ids.length - 1; i >= 0; i--) {
    if (parseModelId(ids[i])) { return ids[i]; }
  }
  return undefined;
}

export function listClaudeSessionFiles(): string[] {
  const files: string[] = [];
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) { return files; }
  for (const dir of fs.readdirSync(CLAUDE_PROJECTS_DIR)) {
    const full = path.join(CLAUDE_PROJECTS_DIR, dir);
    try {
      if (!fs.statSync(full).isDirectory()) { continue; }
      for (const f of fs.readdirSync(full)) {
        if (f.endsWith('.jsonl')) { files.push(path.join(full, f)); }
      }
    } catch { /* unreadable project dir */ }
  }
  return files;
}

export function latestModelsByFamily(): Map<string, string> {
  const best = new Map<string, { id: string; rank: number[] }>();
  const consider = (id: string | undefined) => {
    if (!id) { return; }
    const bare = id.replace(/\[1m\]$/, '');
    const p = parseModelId(bare);
    if (!p) { return; }
    const cur = best.get(p.family);
    if (!cur || rankGreater(p.rank, cur.rank)) { best.set(p.family, { id: bare, rank: p.rank }); }
  };
  consider(modelFromSettingsFile('settings.local.json'));
  consider(modelFromSettingsFile('settings.json'));
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const recent = listClaudeSessionFiles()
    .map(f => { try { return { f, t: fs.statSync(f).mtimeMs }; } catch { return { f, t: 0 }; } })
    .filter(x => x.t >= cutoff)
    .sort((a, b) => b.t - a.t)
    .slice(0, 300);
  for (const { f } of recent) { consider(lastModelInFile(f)); }
  return new Map([...best].map(([k, v]) => [k, v.id]));
}

function liveResumeIds(): Set<string> {
  try {
    const ps = execSync('ps -axww -o command', { encoding: 'utf-8' });
    return new Set([...ps.matchAll(/--resume\s+([0-9a-f-]{36})/g)].map(m => m[1]));
  } catch {
    return new Set();
  }
}

// Rewrite persisted model ids in every Claude session to the newest version of
// the same family, so `claude --resume` and `/resume` pick them up too.
// Changed files are backed up first; live sessions are skipped; backups older
// than 14 days are pruned so repeated runs don't fill the disk.
function upgradeSessionModels(): { patched: number; skippedLive: number; backupDir: string } {
  const latest = latestModelsByFamily();
  const live = liveResumeIds();
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupDir = path.join(HOME, '.claude', `session-model-patch-backup-${stamp}`);
  let patched = 0, skippedLive = 0;
  for (const file of listClaudeSessionFiles()) {
    if (live.has(path.basename(file, '.jsonl'))) { skippedLive++; continue; }
    const own = lastModelInFile(file);
    const fam = own ? parseModelId(own)?.family : undefined;
    if (!own || !fam || latest.get(fam) === own) { continue; }
    let text: string;
    try { text = fs.readFileSync(file, 'utf-8'); } catch { continue; }
    const updated = text.replace(/"model":"(claude-[^"]+)"/g, (whole, id: string) => {
      const p = parseModelId(id);
      const target = p ? latest.get(p.family) : undefined;
      return target && target !== id ? `"model":"${target}"` : whole;
    });
    if (updated === text) { continue; }
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(file, path.join(backupDir, path.basename(file)));
      fs.writeFileSync(file, updated);
      patched++;
    } catch { /* leave file as-is */ }
  }
  try {
    const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
    for (const d of fs.readdirSync(path.join(HOME, '.claude'))) {
      if (!d.startsWith('session-model-patch-backup-')) { continue; }
      const full = path.join(HOME, '.claude', d);
      if (fs.statSync(full).mtimeMs < cutoff) { fs.rmSync(full, { recursive: true, force: true }); }
    }
  } catch { /* pruning is best-effort */ }
  return { patched, skippedLive, backupDir };
}


// Keep all synchronous scans, copies and automatic maintenance outside VS Code.
// Each worker handles messages serially. Never execute user-supplied methods.
const jobs = { getSessions, searchText, readLinkPage, rowDetails, backupNamedSessions, restoreMissingNamedSessions, upgradeSessionModels, latestModelsByFamily };
type Jobs = typeof jobs;
type Operation = keyof Jobs;
type Result = ReturnType<Jobs[Operation]>;
type Response = { id: number; value: Result } | { id: number; error: string };
const workerKind = 'claude-codex-session-store';
if (parentPort && workerData === workerKind) {
  const port = parentPort;
  port.on('message', (request: { id: number; op: Operation; args: unknown[] } | null) => {
    if (!request) { port.close(); return; }
    const { id, op, args } = request;
    try {
      if (!Object.prototype.hasOwnProperty.call(jobs, op)) { throw new Error('Unknown session job'); }
      const value = Reflect.apply(jobs[op], undefined, args);
      port.postMessage({ id, value });
    } catch (error) {
      port.postMessage({ id, error: String(error) });
    }
  });
}

export class SessionWorker {
  private worker?: Worker;
  private serial = 0;
  private disposed = false;
  private readonly waiting = new Map<number, (response: Response) => void>();

  private open(): Worker {
    if (this.disposed) { throw new Error('Session worker closed'); }
    if (this.worker) { return this.worker; }
    const worker = new Worker(__filename, { workerData: workerKind, execArgv: [] });
    const fail = (error: string) => {
      if (this.worker !== worker) { return; }
      this.worker = undefined;
      for (const [id, finish] of this.waiting) { finish({ id, error }); }
      this.waiting.clear();
    };
    worker.on('message', (response: Response) => {
      const finish = this.waiting.get(response.id);
      this.waiting.delete(response.id);
      finish?.(response);
    });
    worker.on('error', error => fail(String(error)));
    worker.on('exit', code => fail('Session worker exited (' + code + ')'));
    this.worker = worker;
    return worker;
  }

  async run<K extends Operation>(op: K, ...args: Parameters<Jobs[K]>): Promise<ReturnType<Jobs[K]>> {
    const worker = this.open();
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, response => {
        if ('error' in response) { reject(new Error(response.error)); }
        else { resolve(response.value as ReturnType<Jobs[K]>); }
      });
      try { worker.postMessage({ id, op, args }); }
      catch (error) { this.waiting.delete(id); reject(error); }
    });
  }

  dispose(): void {
    this.disposed = true;
    // Drain pending writes before closing the port, including large backups.
    this.worker?.postMessage(null);
    this.worker?.unref();
  }
}
