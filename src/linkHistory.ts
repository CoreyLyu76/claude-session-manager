import * as fs from 'fs';
import { Destination, linkKey, parseLine, withoutLocation } from './conversationLinks';

const known = new Map<string, { at: number; ok: boolean }>();

// Drop local destinations that are not on disk. One batch per refresh, cached
// for 30 s. Past the cap, or when a volume does not answer, the row stays.
export async function dropMissing<T>(items: T[], of: (item: T) => Destination, cap = 300): Promise<T[]> {
  const now = Date.now();
  if (known.size > 4000) { known.clear(); }
  let budget = cap;
  const exists = (file: string) => fs.promises.stat(file).then(() => true, () => false);
  const flags = await Promise.all(items.map(async item => {
    const to = of(item);
    if (to.kind !== 'local') { return true; }
    const hit = known.get(to.target);
    if (hit && now - hit.at < 30000) { return hit.ok; }
    if (budget-- <= 0) { return true; }
    const file = withoutLocation(to.target);
    let timer: NodeJS.Timeout | undefined;
    const ok = await Promise.race([
      exists(file).then(found => found || (file !== to.target && exists(to.target))),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1500); })
    ]);
    clearTimeout(timer);
    if (ok === undefined) { return true; }
    known.set(to.target, { at: now, ok });
    return ok;
  }));
  return items.filter((_, i) => flags[i]);
}

export interface LinkPage {
  links: Destination[];
  before: number;
  size: number;
  inode: number;
}

// Only read authored assistant prose. Tool arguments, images, reasoning, user
// input and configuration in a rollout must never become clickable actions.
function assistantText(line: Buffer): string | undefined {
  const head = line.toString('utf8', 0, 768);
  if (!/["'](?:assistant|agent_message|task_complete)["']/.test(head)) { return; }
  try {
    const r = JSON.parse(line.toString('utf8'));
    const p = r.payload;
    if (r.type === 'event_msg') {
      if (p?.type === 'agent_message' && typeof p.message === 'string') { return p.message; }
      if (p?.type === 'task_complete' && typeof p.last_agent_message === 'string') { return p.last_agent_message; }
      return;
    }
    const msg = r.type === 'response_item' && p?.type === 'message' ? p :
      r.type === 'assistant' && !r.isSidechain ? r.message : undefined;
    if (msg?.role !== 'assistant') { return; }
    if (typeof msg.content === 'string') { return msg.content; }
    if (Array.isArray(msg.content)) {
      return msg.content.filter((b: any) => (b.type === 'text' || b.type === 'output_text') &&
        typeof b.text === 'string').map((b: any) => b.text).join('\n');
    }
  } catch { /* A writer may still be finishing the last record. */ }
}

// Worker only. Seek backwards, skip large base64 rows without concatenating
// them and expose a cursor for older links. Files here can exceed several GB.
export function readLinkPage(file: string, cwd: string | undefined, before?: number, after = 0): LinkPage {
  const fd = fs.openSync(file, 'r');
  try {
    const { size, ino: inode } = fs.fstatSync(fd);
    const end = Math.min(before ?? size, size);
    const floor = Math.max(0, Math.min(after, end));
    const seen = new Map<string, Destination>();
    let pos = end, next = floor;
    let carry: Buffer | undefined = Buffer.alloc(0);
    const maxRecord = 512 * 1024;
    const budget = 24 * 1024 * 1024;
    outer: while (pos > floor) {
      const start = Math.max(floor, pos - 256 * 1024);
      const block = Buffer.allocUnsafe(pos - start);
      if (fs.readSync(fd, block, 0, block.length, start) !== block.length) { break; }
      let right = block.length;
      while (right > 0) {
        const nl = block.lastIndexOf(10, right - 1);
        const chunk = block.subarray(nl + 1, right);
        if (carry && carry.length + chunk.length <= maxRecord) {
          carry = carry.length ? Buffer.concat([chunk, carry]) : chunk;
        } else { carry = undefined; }
        if (nl < 0 && start > floor) { break; }
        // An incremental scan may start in the middle of an unrelated record.
        if (nl < 0 && floor > 0) {
          const prev = Buffer.alloc(1);
          if (fs.readSync(fd, prev, 0, 1, floor - 1) !== 1 || prev[0] !== 10) { break; }
        }
        const text = carry?.length ? assistantText(carry) : undefined;
        if (text) {
          // Resolve fences forward (including unclosed ones), then visit the last link first.
          const lines = text.split(/\r?\n/);
          let fenced = false;
          for (let i = 0; i < lines.length; i++) {
            if (/^\s*(?:\x60{3}|~{3})/.test(lines[i])) { fenced = !fenced; }
            else if (!fenced) { continue; }
            lines[i] = '';
          }
          for (const line of lines.reverse()) {
            if (!line) { continue; }
            for (const { to } of parseLine(line, cwd).reverse()) {
              const key = linkKey(to);
              if (!seen.has(key)) { seen.set(key, to); }
            }
          }
        }
        carry = Buffer.alloc(0);
        next = start + nl + 1;
        if (seen.size >= 80 || end - next >= budget) { break outer; }
        right = nl;
      }
      pos = start;
      // If a record spans the entire page, resume before its unread prefix.
      if (end - pos >= budget) { next = pos; break; }
    }
    return { links: [...seen.values()], before: next, size, inode };
  } finally { fs.closeSync(fd); }
}
