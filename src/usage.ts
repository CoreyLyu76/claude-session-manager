// 订阅用量：读取 Claude 和 Codex 的限额使用比例和重置时间，显示在状态栏。
//
// 文件分两部分：
// 1. 读取和解析（不依赖 vscode，可以单独引入做测试）
// 2. activateUsage 里的状态栏、命令和定时刷新（用到 vscode 时才加载）
//
// 登录令牌只留在内存里，只发给各自厂商的地址，不写文件，不进日志。
//
// 接口地址、请求头和字段解析 adapted from stablyai/orca (MIT)，
// 对应 src/main/rate-limits/providers/claude 和 codex 两个目录。

import type * as vscodeApi from 'vscode';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import { execFile } from 'child_process';
import { t } from './i18n';
import type { Tool } from './sessionStore';

export interface UsageWindow { label: string; usedPercent: number; resetsAt?: number }
export interface UsageSnapshot {
  tool: Tool;
  windows: UsageWindow[];
  plan?: string;
  fetchedAt: number;
  source: 'api' | 'transcript';
  error?: string;
}

// ───────────────────────── 读取和解析（不依赖 vscode） ─────────────────────────

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
/** 带令牌的请求只允许发到这两个主机。 */
const ALLOWED_HOSTS = new Set(['api.anthropic.com', 'chatgpt.com']);
const REQUEST_TIMEOUT_MS = 8_000;
/** 钥匙串第一次读取会弹系统授权框，要给用户留出点按的时间。 */
const KEYCHAIN_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 1024 * 1024;

export const USAGE_UNAVAILABLE = t('用量暂时读不到', 'Usage is unavailable');

export interface FetchOptions {
  /** VS Code 的 http.proxy 设置；空则看环境变量。 */
  proxy?: string;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) { return v; }
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) { return n; }
  }
  return undefined;
}

function clampPercent(n: number): number {
  return Math.min(100, Math.max(0, n));
}

/** 重置时间可能是秒、毫秒或 ISO 字符串，统一成毫秒。 */
export function parseResetTime(v: unknown): number | undefined {
  const n = num(v);
  if (n !== undefined) {
    if (n <= 0) { return undefined; }
    return n > 10_000_000_000 ? n : n * 1000;
  }
  if (typeof v === 'string' && v) {
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function durationLabel(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined || minutes <= 0) { return fallback; }
  if (Math.abs(minutes - 300) <= 1) { return t('5 小时', '5h'); }
  if (Math.abs(minutes - 10080) <= 1) { return t('本周', 'Weekly'); }
  if (Math.abs(minutes - 1440) <= 1) { return t('今天', 'Daily'); }
  if (minutes >= 40320 && minutes <= 44640) { return t('本月', 'Monthly'); }
  if (minutes % 1440 === 0) { return t(`${minutes / 1440} 天`, `${minutes / 1440}d`); }
  if (minutes >= 60) { return t(`${Math.round(minutes / 60)} 小时`, `${Math.round(minutes / 60)}h`); }
  return t(`${Math.round(minutes)} 分钟`, `${Math.round(minutes)}m`);
}

function pushWindow(list: UsageWindow[], label: string, used: number | undefined, resets: unknown): void {
  if (used === undefined || list.some(w => w.label === label)) { return; }
  const w: UsageWindow = { label, usedPercent: clampPercent(used) };
  const at = parseResetTime(resets);
  if (at !== undefined) { w.resetsAt = at; }
  list.push(w);
}

// ── 代理 ──

function normalizeProxy(raw: string | undefined): URL | undefined {
  const s = (raw || '').trim();
  if (!s) { return undefined; }
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'http://' + s);
    // 只会走 HTTP 代理的 CONNECT 隧道；socks 等其他类型不处理。
    return u.protocol === 'http:' ? u : undefined;
  } catch {
    return undefined;
  }
}

export function resolveProxy(setting?: string): URL | undefined {
  const env = process.env;
  for (const c of [setting, env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]) {
    const u = normalizeProxy(c);
    if (u) { return u; }
  }
  return undefined;
}

// ── HTTPS GET（可走 CONNECT 隧道） ──

export interface HttpResult { status: number; body: string }

export function httpsGet(url: string, headers: Record<string, string>, opts: FetchOptions = {}): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    let target: URL;
    try { target = new URL(url); } catch { reject(new Error('bad url')); return; }
    if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
      reject(new Error('host not allowed'));
      return;
    }
    const host = target.hostname;
    const proxy = resolveProxy(opts.proxy);
    const cleanups: Array<() => void> = [];
    let done = false;
    const finish = (err: Error | undefined, res?: HttpResult) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      for (const c of cleanups) { try { c(); } catch { /* 忽略 */ } }
      if (err || !res) { reject(err ?? new Error('no response')); } else { resolve(res); }
    };
    const timer = setTimeout(() => finish(new Error('timeout')), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);

    const send = (socket?: import('net').Socket) => {
      const req = https.request({
        host,
        port: 443,
        path: target.pathname + target.search,
        method: 'GET',
        headers: { Accept: 'application/json', ...headers, Host: host },
        agent: false,
        ...(socket ? { createConnection: () => tls.connect({ socket, servername: host }) } : { servername: host }),
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) { finish(new Error('body too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => finish(undefined, { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', e => finish(e));
      });
      cleanups.push(() => req.destroy());
      req.on('error', e => finish(e));
      req.end();
    };

    if (!proxy) { send(); return; }

    const connectHeaders: Record<string, string> = { Host: `${host}:443` };
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      connectHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    const creq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${host}:443`,
      headers: connectHeaders,
      agent: false,
    });
    cleanups.push(() => creq.destroy());
    creq.on('connect', (res, socket) => {
      cleanups.push(() => socket.destroy());
      if (res.statusCode !== 200) { finish(new Error('proxy connect ' + res.statusCode)); return; }
      send(socket);
    });
    creq.on('error', e => finish(e));
    creq.end();
  });
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

// ── Claude ──

const CLAUDE_KEYS: Array<[string, string]> = [
  ['five_hour', t('5 小时', '5h')],
  ['seven_day', t('本周', 'Weekly')],
  ['seven_day_opus', t('本周 Opus', 'Weekly Opus')],
  ['seven_day_sonnet', t('本周 Sonnet', 'Weekly Sonnet')],
];

function claudeKeyLabel(key: string): string | undefined {
  const m = /^(?:seven_day_|weekly_)(.+)$/.exec(key) || /^(.+)_(?:weekly|seven_day)$/.exec(key);
  if (!m) { return undefined; }
  const name = m[1].split('_').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
  return t(`本周 ${name}`, `Weekly ${name}`);
}

function claudeWindowUsed(v: Json): number | undefined {
  return num(v.utilization) ?? num(v.used_percentage) ?? num(v.used_percent) ?? num(v.percent);
}

/** 解析 api.anthropic.com/api/oauth/usage 的返回。认不出的字段跳过，不抛错。 */
export function parseClaudeUsage(data: unknown): UsageWindow[] {
  const out: UsageWindow[] = [];
  if (!isObj(data)) { return out; }
  for (const [key, label] of CLAUDE_KEYS) {
    const v = data[key];
    if (isObj(v)) { pushWindow(out, label, claudeWindowUsed(v), v.resets_at ?? v.reset_at); }
  }
  // 新版把按模型的周限额放在 limits 数组里。
  if (Array.isArray(data.limits)) {
    for (const l of data.limits) {
      if (!isObj(l) || l.is_active === false) { continue; }
      const kind = typeof l.kind === 'string' ? l.kind : '';
      const scope = isObj(l.scope) ? l.scope : undefined;
      const model = scope && isObj(scope.model) ? scope.model : undefined;
      const name = model && typeof model.display_name === 'string' ? model.display_name.trim() : '';
      let label: string | undefined;
      if (name && /week/i.test(kind)) { label = t(`本周 ${name}`, `Weekly ${name}`); }
      else if (!name && /five_hour|session/i.test(kind)) { label = t('5 小时', '5h'); }
      else if (!name && /^(weekly|seven_day)$/i.test(kind)) { label = t('本周', 'Weekly'); }
      if (label) { pushWindow(out, label, claudeWindowUsed(l), l.resets_at ?? l.reset_at); }
    }
  }
  // 其他按模型的周限额字段，例如 seven_day_xxx。
  for (const key of Object.keys(data)) {
    if (CLAUDE_KEYS.some(k => k[0] === key)) { continue; }
    const v = data[key];
    const label = claudeKeyLabel(key);
    if (label && isObj(v)) { pushWindow(out, label, claudeWindowUsed(v), v.resets_at ?? v.reset_at); }
  }
  return out;
}

interface ClaudeCredentials { token: string; expiresAt?: number; plan?: string }

/** 只留在内存里。blocked：钥匙串读取失败或被拒绝，本次会话不再自动重试。 */
const claudeAuth: { cred?: ClaudeCredentials; blocked: boolean } = { blocked: false };

function parseClaudeCredentials(text: string): ClaudeCredentials | undefined {
  let raw = text.trim();
  // security -w 在内容含非 ASCII 字符时会输出十六进制。
  if (raw && raw[0] !== '{' && /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
    raw = Buffer.from(raw, 'hex').toString('utf8');
  }
  const data = parseJson(raw);
  if (!isObj(data)) { return undefined; }
  const oauth = isObj(data.claudeAiOauth) ? data.claudeAiOauth : data;
  const token = typeof oauth.accessToken === 'string' ? oauth.accessToken : '';
  if (!token) { return undefined; }
  const cred: ClaudeCredentials = { token };
  const exp = num(oauth.expiresAt);
  if (exp !== undefined) { cred.expiresAt = exp > 10_000_000_000 ? exp : exp * 1000; }
  if (typeof oauth.subscriptionType === 'string' && oauth.subscriptionType) { cred.plan = oauth.subscriptionType; }
  return cred;
}

function readKeychain(): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? undefined : String(stdout)));
  });
}

async function readClaudeCredentialFile(): Promise<ClaudeCredentials | undefined> {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    return parseClaudeCredentials(await fs.promises.readFile(path.join(dir, '.credentials.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

type ClaudeCredResult = { cred: ClaudeCredentials } | { error: string };

async function loadClaudeCredentials(allowKeychain: boolean): Promise<ClaudeCredResult> {
  const cached = claudeAuth.cred;
  if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now() + 30_000)) {
    return { cred: cached };
  }
  let cred: ClaudeCredentials | undefined;
  let keychainFailed = false;
  if (process.platform === 'darwin' && allowKeychain) {
    if (claudeAuth.blocked) {
      keychainFailed = true;
    } else {
      const out = await readKeychain();
      cred = out === undefined ? undefined : parseClaudeCredentials(out);
      if (!cred) { claudeAuth.blocked = true; keychainFailed = true; }
    }
  }
  if (!cred) { cred = await readClaudeCredentialFile(); }
  if (!cred) {
    claudeAuth.cred = undefined;
    if (keychainFailed) { return { error: t('读不到钥匙串里的 Claude 登录信息。点状态栏的用量可以重试', 'Cannot read the Claude login from the Keychain. Click the usage item in the status bar to retry') }; }
    if (process.platform === 'darwin' && !allowKeychain) { return { error: t('已关闭钥匙串读取，读不到 Claude 登录信息', 'Keychain access is turned off, so the Claude login cannot be read') }; }
    return { error: t('没有找到 Claude 登录信息，需要先登录 Claude', 'No Claude login found. Log in to Claude first') };
  }
  claudeAuth.cred = cred;
  if (cred.expiresAt !== undefined && cred.expiresAt <= Date.now()) {
    return { error: t('Claude 登录已过期，需要先打开一次 Claude', 'The Claude login has expired. Open Claude once to renew it') };
  }
  return { cred };
}

/** 手动重试时调用：允许再读一次钥匙串。 */
export function resetClaudeKeychainBackoff(): void {
  claudeAuth.blocked = false;
}

export interface ClaudeFetchOptions extends FetchOptions { allowKeychain?: boolean }

export async function fetchClaudeUsage(opts: ClaudeFetchOptions = {}): Promise<UsageSnapshot> {
  const base: UsageSnapshot = { tool: 'claude', windows: [], fetchedAt: Date.now(), source: 'api' };
  try {
    const loaded = await loadClaudeCredentials(opts.allowKeychain !== false);
    if ('error' in loaded) { return { ...base, error: loaded.error }; }
    if (loaded.cred.plan) { base.plan = loaded.cred.plan; }
    const res = await httpsGet(CLAUDE_USAGE_URL, {
      Authorization: `Bearer ${loaded.cred.token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    }, opts);
    base.fetchedAt = Date.now();
    if (res.status === 401 || res.status === 403) {
      claudeAuth.cred = undefined;
      return { ...base, error: t('Claude 登录已过期，需要先打开一次 Claude', 'The Claude login has expired. Open Claude once to renew it') };
    }
    if (res.status < 200 || res.status >= 300) {
      return { ...base, error: t(`${USAGE_UNAVAILABLE}（服务器返回 ${res.status}）`, `${USAGE_UNAVAILABLE} (server returned ${res.status})`) };
    }
    const windows = parseClaudeUsage(parseJson(res.body));
    if (!windows.length) { return { ...base, error: t(`${USAGE_UNAVAILABLE}（返回内容里没有限额数据）`, `${USAGE_UNAVAILABLE} (no limit data in the response)`) }; }
    return { ...base, windows };
  } catch {
    return { ...base, fetchedAt: Date.now(), error: t(`${USAGE_UNAVAILABLE}（网络连不上）`, `${USAGE_UNAVAILABLE} (no network connection)`) };
  }
}

// ── Codex ──

function codexWindow(list: UsageWindow[], raw: unknown, fallback: string, prefix = '', eventAt?: number): void {
  if (!isObj(raw)) { return; }
  const secs = num(raw.limit_window_seconds);
  const minutes = num(raw.window_minutes) ?? num(raw.window_duration_mins) ?? (secs !== undefined ? Math.ceil(secs / 60) : undefined);
  let resets: unknown = raw.reset_at ?? raw.resets_at;
  if (resets === undefined || resets === null) {
    // 旧版只给“还有多少秒重置”。
    const after = num(raw.reset_after_seconds) ?? num(raw.resets_in_seconds);
    if (after !== undefined) { resets = (eventAt ?? Date.now()) + after * 1000; }
  }
  pushWindow(list, prefix + durationLabel(minutes, fallback), num(raw.used_percent) ?? num(raw.usedPercent), resets);
}

/** 解析 chatgpt.com/backend-api/wham/usage 的返回。 */
export function parseCodexUsage(data: unknown): { windows: UsageWindow[]; plan?: string } {
  const windows: UsageWindow[] = [];
  if (!isObj(data)) { return { windows }; }
  const rl = isObj(data.rate_limit) ? data.rate_limit : undefined;
  if (rl) {
    codexWindow(windows, rl.primary_window, t('5 小时', '5h'));
    codexWindow(windows, rl.secondary_window, t('本周', 'Weekly'));
  }
  // 个别模型的单独限额。
  if (Array.isArray(data.additional_rate_limits)) {
    for (const extra of data.additional_rate_limits) {
      if (!isObj(extra) || !isObj(extra.rate_limit)) { continue; }
      const name = typeof extra.limit_name === 'string' && extra.limit_name ? extra.limit_name + ' ' : '';
      if (!name) { continue; }
      codexWindow(windows, extra.rate_limit.primary_window, t('5 小时', '5h'), name);
      codexWindow(windows, extra.rate_limit.secondary_window, t('本周', 'Weekly'), name);
    }
  }
  // 团队版按席位的月度额度：只在没有其他窗口时显示。
  if (!windows.length && isObj(data.spend_control) && isObj(data.spend_control.individual_limit)) {
    const il = data.spend_control.individual_limit;
    const remaining = num(il.remaining_percent);
    if (remaining !== undefined) { pushWindow(windows, t('本月', 'Monthly'), 100 - remaining, il.reset_at); }
  }
  const plan = typeof data.plan_type === 'string' && data.plan_type ? data.plan_type : undefined;
  return plan ? { windows, plan } : { windows };
}

/** 解析 Codex 对话记录里 token_count 事件的 rate_limits。已经过了重置时间的窗口不要。 */
export function parseCodexTranscriptLimits(rateLimits: unknown, eventAt: number, now = Date.now()): { windows: UsageWindow[]; plan?: string } {
  const all: UsageWindow[] = [];
  if (!isObj(rateLimits)) { return { windows: all }; }
  codexWindow(all, rateLimits.primary, t('5 小时', '5h'), '', eventAt);
  codexWindow(all, rateLimits.secondary, t('本周', 'Weekly'), '', eventAt);
  const windows = all.filter(w => w.resetsAt !== undefined && w.resetsAt > now);
  const plan = typeof rateLimits.plan_type === 'string' && rateLimits.plan_type ? rateLimits.plan_type : undefined;
  return plan ? { windows, plan } : { windows };
}

async function listDesc(dir: string): Promise<string[]> {
  try { return (await fs.promises.readdir(dir)).sort().reverse(); } catch { return []; }
}

async function recentRollouts(root: string, limit: number): Promise<string[]> {
  const out: string[] = [];
  for (const y of await listDesc(root)) {
    for (const m of await listDesc(path.join(root, y))) {
      for (const d of await listDesc(path.join(root, y, m))) {
        for (const f of await listDesc(path.join(root, y, m, d))) {
          if (/^rollout-.*\.jsonl$/.test(f)) { out.push(path.join(root, y, m, d, f)); }
          if (out.length >= limit) { return out; }
        }
      }
    }
  }
  return out;
}

async function readTail(file: string, bytes: number): Promise<string> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

/** 不联网的后备：从最近的 Codex 对话记录里找最新的限额快照。 */
export async function readCodexTranscriptUsage(codexHome = defaultCodexHome()): Promise<UsageSnapshot | undefined> {
  let best: UsageSnapshot | undefined;
  for (const file of await recentRollouts(path.join(codexHome, 'sessions'), 12)) {
    let text: string;
    try { text = await readTail(file, 512 * 1024); } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) { continue; }
      const ev = parseJson(lines[i]);
      if (!isObj(ev) || !isObj(ev.payload) || !isObj(ev.payload.rate_limits)) { continue; }
      const at = (typeof ev.timestamp === 'string' ? new Date(ev.timestamp).getTime() : NaN) || 0;
      if (!at || (best && best.fetchedAt >= at)) { break; }
      const parsed = parseCodexTranscriptLimits(ev.payload.rate_limits, at);
      if (parsed.windows.length) {
        best = { tool: 'codex', windows: parsed.windows, fetchedAt: at, source: 'transcript' };
        if (parsed.plan) { best.plan = parsed.plan; }
      }
      break;
    }
  }
  return best;
}

function defaultCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

async function fetchCodexApi(opts: FetchOptions): Promise<UsageSnapshot> {
  const base: UsageSnapshot = { tool: 'codex', windows: [], fetchedAt: Date.now(), source: 'api' };
  try {
    let auth: unknown;
    try { auth = parseJson(await fs.promises.readFile(path.join(defaultCodexHome(), 'auth.json'), 'utf8')); } catch { auth = undefined; }
    const tokens = isObj(auth) && isObj(auth.tokens) ? auth.tokens : undefined;
    const token = tokens && typeof tokens.access_token === 'string' ? tokens.access_token : '';
    if (!token) { return { ...base, error: t('没有找到 Codex 的 ChatGPT 登录信息', 'No ChatGPT login found for Codex') }; }
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (tokens && typeof tokens.account_id === 'string' && tokens.account_id) {
      headers['ChatGPT-Account-Id'] = tokens.account_id;
    }
    const res = await httpsGet(CODEX_USAGE_URL, headers, opts);
    base.fetchedAt = Date.now();
    if (res.status === 401 || res.status === 403) {
      return { ...base, error: t('Codex 登录已过期，需要先打开一次 Codex', 'The Codex login has expired. Open Codex once to renew it') };
    }
    if (res.status < 200 || res.status >= 300) {
      return { ...base, error: t(`${USAGE_UNAVAILABLE}（服务器返回 ${res.status}）`, `${USAGE_UNAVAILABLE} (server returned ${res.status})`) };
    }
    const parsed = parseCodexUsage(parseJson(res.body));
    if (parsed.plan) { base.plan = parsed.plan; }
    if (!parsed.windows.length) { return { ...base, error: t(`${USAGE_UNAVAILABLE}（返回内容里没有限额数据）`, `${USAGE_UNAVAILABLE} (no limit data in the response)`) }; }
    return { ...base, windows: parsed.windows };
  } catch {
    return { ...base, fetchedAt: Date.now(), error: t(`${USAGE_UNAVAILABLE}（网络连不上）`, `${USAGE_UNAVAILABLE} (no network connection)`) };
  }
}

export async function fetchCodexUsage(opts: FetchOptions = {}): Promise<UsageSnapshot> {
  const api = await fetchCodexApi(opts);
  if (!api.error) { return api; }
  try {
    const local = await readCodexTranscriptUsage();
    if (local) { return api.plan && !local.plan ? { ...local, plan: api.plan } : local; }
  } catch { /* 后备也读不到，就返回接口的错误 */ }
  return api;
}

// ── 文字格式 ──

export function usageBar(percent: number, cells = 10): string {
  const n = Math.min(cells, Math.max(0, Math.round((clampPercent(percent) / 100) * cells)));
  return '█'.repeat(n) + '░'.repeat(cells - n);
}

function pad2(n: number): string { return n < 10 ? '0' + n : String(n); }

function clock(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : t(`${d.getMonth() + 1}月${d.getDate()}日 ${hm}`, `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${hm}`);
}

function remaining(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) { return t(`还有 ${mins} 分`, `${mins}m left`); }
  const hours = Math.floor(mins / 60);
  if (hours < 24) { return mins % 60 ? t(`还有 ${hours} 小时 ${mins % 60} 分`, `${hours}h ${mins % 60}m left`) : t(`还有 ${hours} 小时`, `${hours}h left`); }
  const days = Math.floor(hours / 24);
  return hours % 24 ? t(`还有 ${days} 天 ${hours % 24} 小时`, `${days}d ${hours % 24}h left`) : t(`还有 ${days} 天`, `${days}d left`);
}

/** 例如 “14:30 重置，还有 2 小时 10 分”。 */
export function formatReset(resetsAt: number | undefined, now = Date.now()): string {
  if (resetsAt === undefined) { return t('重置时间未知', 'Reset time unknown'); }
  if (resetsAt <= now) { return t(`${clock(resetsAt, now)} 已重置`, `Reset at ${clock(resetsAt, now)}`); }
  return t(`${clock(resetsAt, now)} 重置，${remaining(resetsAt - now)}`, `Resets ${clock(resetsAt, now)}, ${remaining(resetsAt - now)}`);
}

export function tightestWindow(snap: UsageSnapshot | undefined): UsageWindow | undefined {
  let best: UsageWindow | undefined;
  for (const w of snap?.windows ?? []) {
    if (!best || w.usedPercent > best.usedPercent) { best = w; }
  }
  return best;
}

// ───────────────────────── 状态栏、命令、定时刷新（依赖 vscode） ─────────────────────────

const REFRESH_INTERVAL_MS = 10 * 60_000;
const MIN_GAP_MS = 60_000;
const TICK_MS = 60_000;
/** 读取失败时，这么久以内的旧数据继续显示。 */
const STALE_KEEP_MS = 60 * 60_000;
const TOOLS: Tool[] = ['claude', 'codex'];
const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const TOOL_SHORT: Record<Tool, string> = { claude: 'C', codex: 'X' };

export function activateUsage(
  context: vscodeApi.ExtensionContext,
  deps: { activeTool(): Tool; onDidChange?(): void },
): { refresh(): Promise<void>; latest(tool: Tool): UsageSnapshot | undefined } {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vscode: typeof vscodeApi = require('vscode');

  const snapshots = new Map<Tool, UsageSnapshot>();
  const lastAttempt = new Map<Tool, number>();
  let inFlight: Promise<void> | undefined;
  let disposed = false;

  const cfg = () => vscode.workspace.getConfiguration('claudeSessionManager');
  const enabled = () => cfg().get<boolean>('usage.enabled', true);
  const keychainAllowed = () => cfg().get<boolean>('usage.claudeKeychain', true);
  const proxySetting = () => vscode.workspace.getConfiguration('http').get<string>('proxy') || undefined;

  const item = vscode.window.createStatusBarItem('subscriptionUsage', vscode.StatusBarAlignment.Left, 55);
  item.name = t('订阅用量', 'Subscription usage');
  item.command = 'claude-sessions.showUsage';

  const orderedTools = (): Tool[] => {
    let active: Tool = 'claude';
    try { active = deps.activeTool(); } catch { /* 用默认顺序 */ }
    return active === 'codex' ? ['codex', 'claude'] : TOOLS;
  };

  const sourceNote = (s: UsageSnapshot): string => {
    const at = clock(s.fetchedAt, Date.now());
    return s.source === 'transcript' ? t(`来自本机 Codex 对话记录，${at} 的数据`, `From local Codex transcripts, as of ${at}`) : t(`${at} 读取`, `Read at ${at}`);
  };

  function render(): void {
    if (disposed) { return; }
    if (!enabled()) { item.hide(); return; }
    const now = Date.now();
    const parts: string[] = [];
    let worst = 0;
    const md = new vscode.MarkdownString('', true);
    for (const tool of orderedTools()) {
      const s = snapshots.get(tool);
      const tight = tightestWindow(s);
      parts.push(`${TOOL_SHORT[tool]} ${tight ? Math.round(tight.usedPercent) + '%' : '--'}`);
      if (tight) { worst = Math.max(worst, tight.usedPercent); }
      md.appendMarkdown(`**${TOOL_NAME[tool]}**`);
      if (s?.plan) { md.appendText(t(`（${s.plan}）`, ` (${s.plan})`)); }
      md.appendMarkdown('\n\n');
      if (!s) { md.appendMarkdown(t('还没有读取\n\n', 'Not read yet\n\n')); continue; }
      for (const w of s.windows) {
        md.appendMarkdown(t(`- ${w.label}：已用 ${Math.round(w.usedPercent)}% \`${usageBar(w.usedPercent)}\` `, `- ${w.label}: ${Math.round(w.usedPercent)}% used \`${usageBar(w.usedPercent)}\` `));
        md.appendText(formatReset(w.resetsAt, now));
        md.appendMarkdown('\n');
      }
      if (s.error) {
        md.appendMarkdown(`\n$(warning) `);
        md.appendText(s.error.startsWith(USAGE_UNAVAILABLE) ? s.error : t(`${USAGE_UNAVAILABLE}：${s.error}`, `${USAGE_UNAVAILABLE}: ${s.error}`));
        md.appendMarkdown('\n');
      }
      if (s.windows.length) { md.appendMarkdown('\n'); md.appendText(sourceNote(s)); md.appendMarkdown('\n'); }
      md.appendMarkdown('\n');
    }
    md.appendMarkdown(t('点一下查看全部并重新读取', 'Click to see everything and read again'));
    item.text = `$(pulse) ${parts.join(' · ')}`;
    item.tooltip = md;
    item.backgroundColor = worst >= 95
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : worst >= 80 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    item.show();
  }

  function store(next: UsageSnapshot): void {
    const prev = snapshots.get(next.tool);
    if (next.error && !next.windows.length && prev?.windows.length && Date.now() - prev.fetchedAt < STALE_KEEP_MS) {
      // 这次没读到：保留不太旧的上一份数据，并标出原因。
      snapshots.set(next.tool, { ...prev, error: next.error });
      return;
    }
    snapshots.set(next.tool, next);
  }

  /** 每个工具 60 秒内最多读一次；已有请求在跑时共用同一个。 */
  function refresh(): Promise<void> {
    if (inFlight) { return inFlight; }
    if (disposed || !enabled()) { return Promise.resolve(); }
    const now = Date.now();
    const due = TOOLS.filter(t => now - (lastAttempt.get(t) ?? 0) >= MIN_GAP_MS);
    if (!due.length) { return Promise.resolve(); }
    const proxy = proxySetting();
    const allowKeychain = keychainAllowed();
    inFlight = (async () => {
      await Promise.all(due.map(async tool => {
        lastAttempt.set(tool, Date.now());
        try {
          store(tool === 'claude'
            ? await fetchClaudeUsage({ proxy, allowKeychain })
            : await fetchCodexUsage({ proxy }));
        } catch {
          store({ tool, windows: [], fetchedAt: Date.now(), source: 'api', error: USAGE_UNAVAILABLE });
        }
      }));
    })().finally(() => {
      inFlight = undefined;
      render();
      deps.onDidChange?.();
    });
    return inFlight;
  }

  function autoRefresh(): void {
    if (disposed || !enabled() || !vscode.window.state.focused) { return; }
    const now = Date.now();
    if (TOOLS.some(t => now - (lastAttempt.get(t) ?? 0) >= REFRESH_INTERVAL_MS)) { void refresh(); }
  }

  async function showUsage(): Promise<void> {
    if (!enabled()) {
      void vscode.window.showInformationMessage(t('用量显示已关闭。在设置里打开“claudeSessionManager.usage.enabled”后再试。', 'Usage is turned off. Turn on "claudeSessionManager.usage.enabled" in settings and try again.'));
      return;
    }
    // 手动查看算一次手动重试：允许再读一次钥匙串。
    resetClaudeKeychainBackoff();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: t('正在读取用量', 'Reading usage') },
      () => refresh(),
    );
    const now = Date.now();
    const items: vscodeApi.QuickPickItem[] = [];
    for (const tool of orderedTools()) {
      const s = snapshots.get(tool);
      items.push({ label: TOOL_NAME[tool] + (s?.plan ? t(`（${s.plan}）`, ` (${s.plan})`) : ''), kind: vscode.QuickPickItemKind.Separator });
      for (const w of s?.windows ?? []) {
        const icon = w.usedPercent >= 95 ? 'error' : w.usedPercent >= 80 ? 'warning' : 'pulse';
        items.push({
          label: `$(${icon}) ${TOOL_NAME[tool]} ${w.label}`,
          description: t(`已用 ${Math.round(w.usedPercent)}%  ${usageBar(w.usedPercent)}`, `${Math.round(w.usedPercent)}% used  ${usageBar(w.usedPercent)}`),
          detail: formatReset(w.resetsAt, now),
        });
      }
      if (!s) {
        items.push({ label: `$(circle-slash) ${TOOL_NAME[tool]}`, description: t('还没有读取', 'Not read yet') });
      } else if (s.error) {
        items.push({
          label: `$(warning) ${TOOL_NAME[tool]} ${USAGE_UNAVAILABLE}`,
          detail: s.error.startsWith(USAGE_UNAVAILABLE) ? (s.windows.length ? t(`上面是 ${sourceNote(s)}`, `Shown above: ${sourceNote(s)}`) : undefined) : s.error,
        });
      } else if (s.source === 'transcript') {
        items.push({ label: t(`$(info) ${TOOL_NAME[tool]} 数据来源`, `$(info) ${TOOL_NAME[tool]} data source`), detail: sourceNote(s) });
      }
    }
    await vscode.window.showQuickPick(items, {
      title: t('订阅用量', 'Subscription usage'),
      placeHolder: t('每 10 分钟自动读取一次，两次读取至少间隔 60 秒', 'Read every 10 minutes, at most once every 60 seconds'),
      matchOnDescription: true,
    });
  }

  const timer = setInterval(() => { autoRefresh(); render(); }, TICK_MS);
  const startTimer = setTimeout(autoRefresh, 3_000);

  context.subscriptions.push(
    item,
    vscode.commands.registerCommand('claude-sessions.showUsage', showUsage),
    vscode.window.onDidChangeWindowState(s => { if (s.focused) { autoRefresh(); } }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (!e.affectsConfiguration('claudeSessionManager.usage')) { return; }
      render();
      autoRefresh();
    }),
    { dispose: () => { disposed = true; clearInterval(timer); clearTimeout(startTimer); } },
  );

  render();
  return { refresh, latest: tool => snapshots.get(tool) };
}
