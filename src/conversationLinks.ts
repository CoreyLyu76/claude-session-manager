import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

export interface Destination {
  kind: 'web' | 'local';
  target: string;
  label: string;
}
export interface Span { start: number; length: number; to: Destination }

// One row per resolved target: a trailing slash or a :line suffix is the same place.
export function linkKey(to: Destination): string {
  return to.kind === 'web' ? to.target.replace(/\/+$/, '') : withoutLocation(to.target);
}

const controls = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;
const absolute = /^(?:\/|~[\\/]|[A-Za-z]:[\\/])/;
const website = /^(?:https?:\/\/|www\.|(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$))/i;
const mime = /^(?:application|audio|font|image|message|model|multipart|text|video)\/[\w.+-]+$/i;
const win = process.platform === 'win32';

function unescapePath(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Decode only recognized local references. Never pass through arbitrary URI schemes.
// Existence is not checked here (pure and synchronous); the list layer drops missing files.
export function destination(raw: string, cwd?: string, caption = '', explicit = false): Destination | undefined {
  let s = raw.trim();
  if (!s || s.length > 8192 || controls.test(s)) { return; }
  const label = caption.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\*\*|\x60/gu, '').trim().slice(0, 180);
  if (website.test(s)) {
    try {
      const url = new URL(/^https?:\/\//i.test(s) ? s : (/^www\./i.test(s) ? 'https://' : 'http://') + s);
      if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) { return; }
      return { kind: 'web', target: url.href, label: label || url.host + (url.pathname === '/' ? '' : decodeURI(url.pathname)) };
    } catch { return; }
  }
  if (/^file:\/+/i.test(s)) {
    try {
      const url = new URL(s);
      if ((url.hostname && url.hostname !== 'localhost') || url.pathname === '/') { return; }
      s = fileURLToPath(url);
    } catch { return; }
  } else {
    const fromEditor = /^vscode(?:-insiders)?:\/\/file\//i.test(s);
    if (fromEditor) { s = s.replace(/^vscode(?:-insiders)?:\/\/file/i, ''); }
    if (explicit || fromEditor) { s = unescapePath(s); }
    if (win && /^\/[a-z]:\//i.test(s)) { s = s.slice(1); }
    // "/model", "/model claude-opus-5-5", "/index.html" and "/^re$/" are commands,
    // routes or patterns. A bare root path needs at least two segments.
    if (!explicit && !fromEditor && /^\/[^\\/\s]*(?:\s|[\\/]?$)/.test(s)) { return; }
  }
  if (/^[\\/]{2}/.test(s) || controls.test(s) || (!win && /^[a-z]:[\\/]/i.test(s))) { return; }
  if (/^~[\\/]/.test(s)) { s = path.join(os.homedir(), s.slice(2)); }
  if (!absolute.test(s)) {
    if (!cwd || !path.isAbsolute(cwd) || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('#')) { return; }
    // A bare relative token needs a file extension that contains a letter, so
    // "12/21", "v2.0/2.1", "and/or" and MIME types stay plain text.
    if (!/^\.\.?[\\/]/.test(s) && !explicit &&
        (mime.test(s) || !/^[\w.-]+[\\/].+\.(?=[\w-]*[A-Za-z])[\w-]{1,16}(?:[:#].*)?$/.test(s))) { return; }
    s = path.resolve(cwd, s);
  }
  if (!path.isAbsolute(s)) { return; }
  s = path.normalize(s);
  return { kind: 'local', target: s, label: label || path.basename(withoutLocation(s)) || s };
}

export function withoutLocation(target: string): string {
  return target.replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i, '');
}

function trimEndToken(token: string): string {
  for (let prev = ''; prev !== token;) {
    prev = token;
    token = token.replace(/[,.!?;:，。；！：、？…”’》】」』]+$/u, '');
    for (const [l, r] of ['()', '[]', '{}', '（）']) {
      let extra = token.split(r).length - token.split(l).length;
      while (extra-- > 0 && token.endsWith(r)) { token = token.slice(0, -1); }
    }
  }
  return token;
}

// A Markdown destination can contain spaces, percent escapes and balanced parentheses.
// A bare token ends at whitespace, quotes, Markdown emphasis (*), box-drawing
// characters and any full-width punctuation mark, so prose never joins a path.
// Offsets are UTF-16 indices, as required by TerminalLinkContext.
export function parseLine(line: string, cwd?: string): Span[] {
  if (!line || line.length > 32768) { return []; }
  const out: Span[] = [];
  const heads = /!?\[([^\]\n]{0,300})\]\(\s*|[<"\x27\x60“‘「]((?:file:\/+|~?\/|\.\.?\/|[A-Za-z]:[\\/]|https?:\/\/)[^<>"\x27\x60”’」\n]{1,8192})[>"\x27\x60”’」]|(?:https?:\/\/|file:\/+|vscode(?:-insiders)?:\/\/file\/|www\.|(?:localhost|127\.0\.0\.1|\[::1\]):\d+|(?:^|(?<=[\s=(\[*:|\u2014\u2018-\u201f\u2026\u2500-\u257f\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]))(?:~?\/|\.\.?\/|[A-Za-z]:[\\/]|[\w.-]+\/(?=[^\s]*\.\w)))(?:\\ |[^\s<>"'\x60*\u2014\u2018-\u201f\u2026\u2500-\u257f\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65])+/giu;
  for (let m; (m = heads.exec(line));) {
    let raw = m[2] || m[0], start = m.index, length = raw.length;
    if (m[1] !== undefined) {
      const content = heads.lastIndex;
      let depth = 1, i = content;
      for (; i < line.length && depth && i - content < 8194; i++) {
        if (line[i] === '\\') { i++; continue; }
        if (line[i] === '(') { depth++; }
        if (line[i] === ')') { depth--; }
      }
      if (depth) { continue; }
      heads.lastIndex = i;
      raw = line.slice(content, i - 1).trim().replace(/\s+["'][^"']*["']$/, '').replace(/^<(.+)>$/, '$1').replace(/\\([() ])/g, '$1');
      length = i - start;
    } else if (m[2]) {
      start++;
    } else {
      raw = trimEndToken(raw);
      length = raw.length;
      raw = raw.replace(/\\ /g, ' ');
    }
    if (raw === '/' || raw === './' || raw === '../') { continue; }
    const to = destination(raw, cwd, m[1], m[1] !== undefined);
    if (to) { out.push({ start, length, to }); }
  }
  return out;
}
