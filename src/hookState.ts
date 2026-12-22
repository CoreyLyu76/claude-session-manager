// Session state reported by the opt-in Claude Code hook (resources/csm-hook.sh,
// installed by src/hooks.ts). Pure Node, no 'vscode' import.
//
// The hook writes one small JSON file per session:
//   ~/.claude/session-manager-cache/status/<session_id>.json
//   {"state":"working|waiting|blocked","at":<epoch ms>,"event":"…","message":"…"}
// and deletes it on SessionEnd. Without the hook the directory is empty and
// hookState() returns undefined for every session.
//
// What the record means (Claude Code hook events):
//   UserPromptSubmit / PostToolUse            -> working
//   PermissionRequest, Notification permission_prompt / elicitation_dialog
//                                             -> blocked
//   Stop / StopFailure, Notification idle_prompt -> waiting
// Known gaps, so callers should still compare `at` with the transcript:
//   - Esc at a permission prompt or mid-turn fires no Stop, so the record can
//     stay 'blocked' / 'working' until the next prompt.
//   - A denied permission stays 'blocked' until the next tool call or Stop.
//   - With parallel tool calls, one finishing (PostToolUse) can report
//     'working' while another still shows its permission prompt.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface HookState { state: 'working' | 'waiting' | 'blocked'; at: number; message?: string }

export const HOOK_STATUS_DIR: string = path.join(os.homedir(), '.claude', 'session-manager-cache', 'status');

const ID_RE = /^[0-9a-fA-F-]{36}$/;
const MAX_BYTES = 4096;                       // the hook writes < 400 bytes
const PRUNE_EVERY_MS = 10 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface CacheEntry { mtimeMs: number; size: number; value: HookState | undefined }
const cache = new Map<string, CacheEntry>();
let lastPrune = 0;

/** Sync, cheap (stat + cached read keyed by mtime), never throws. undefined when no record. */
export function hookState(sessionId: string): HookState | undefined {
  try {
    prune();
    if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) { return undefined; }
    const file = path.join(HOOK_STATUS_DIR, sessionId + '.json');
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      cache.delete(sessionId);
      return undefined;
    }
    const hit = cache.get(sessionId);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { return hit.value; }
    const value = st.isFile() && st.size > 0 && st.size <= MAX_BYTES ? parse(fs.readFileSync(file, 'utf8'), st.mtimeMs) : undefined;
    cache.set(sessionId, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    return undefined;
  }
}

function parse(text: string, mtimeMs: number): HookState | undefined {
  let rec: unknown;
  try { rec = JSON.parse(text); } catch { return undefined; }
  if (typeof rec !== 'object' || rec === null) { return undefined; }
  const r = rec as { state?: unknown; at?: unknown; message?: unknown };
  if (r.state !== 'working' && r.state !== 'waiting' && r.state !== 'blocked') { return undefined; }
  let at = typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0 ? r.at : Math.floor(mtimeMs);
  // The shell hook only knows whole seconds. The file was written in that same
  // second, so its mtime gives the milliseconds.
  if (mtimeMs >= at && mtimeMs - at < 2000) { at = Math.floor(mtimeMs); }
  const out: HookState = { state: r.state, at };
  if (typeof r.message === 'string') {
    // The hook cuts at 200 bytes, which can split a multi-byte character.
    const m = r.message.replace(/�+$/, '').trim();
    if (m) { out.message = m; }
  }
  return Object.freeze(out);
}

/** At most once per 10 minutes: delete status files older than 7 days. Best effort. */
function prune(): void {
  const now = Date.now();
  if (now - lastPrune < PRUNE_EVERY_MS) { return; }
  lastPrune = now;
  let names: string[];
  try { names = fs.readdirSync(HOOK_STATUS_DIR); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp')) { continue; }
    const file = path.join(HOOK_STATUS_DIR, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && now - st.mtimeMs > MAX_AGE_MS) {
        fs.unlinkSync(file);
        if (name.endsWith('.json')) { cache.delete(name.slice(0, -5)); }
      }
    } catch { /* best effort */ }
  }
}
