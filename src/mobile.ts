// 手机页面：在局域网里开一个只带令牌才能访问的小网页，手机上看对话、收到提醒、回复。
// 做法参考 Orca agent IDE（stablyai/orca，MIT）的手机端，代码为本项目自行实现。
// 不联网、不要账号。默认关闭，只有执行 claude-sessions.mobile.start 才启动。
//
// 这个文件上半部分（二维码、HTTP 服务）不在模块顶层加载 vscode，可以单独在 node 里测试。

import * as http from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import type { DashData } from './dashboard';
import type { SessionInfo, Tool } from './sessionStore';
import type { ChatPage } from './transcript';
import { htmlLang, t } from './i18n';

// ---------------------------------------------------------------------------
// 二维码：字节模式，纠错等级 M，版本 1-10
// ---------------------------------------------------------------------------

/** [每块纠错码字数, [块数, 每块数据码字数]...]，下标 = 版本号 */
const QR_BLOCKS: number[][][] = [
  [[0]],
  [[10], [1, 16]], [[16], [1, 28]], [[26], [1, 44]], [[18], [2, 32]], [[24], [2, 43]],
  [[16], [4, 27]], [[18], [4, 31]], [[22], [2, 38], [2, 39]], [[22], [3, 36], [2, 37]], [[26], [4, 43], [1, 44]],
];
const QR_ALIGN: number[][] = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

function gfMul(a: number, b: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((b >>> i) & 1) * a;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j], root);
      if (j + 1 < degree) { out[j] ^= out[j + 1]; }
    }
    root = gfMul(root, 2);
  }
  return out;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const out = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (out.shift() as number);
    out.push(0);
    divisor.forEach((c, i) => { out[i] ^= gfMul(c, factor); });
  }
  return out;
}

/** 返回方阵，true = 黑。内容超过版本 10 的容量时抛错。 */
export function qrEncode(text: string): boolean[][] {
  const bytes = [...Buffer.from(text, 'utf8')];
  let version = 0;
  let dataLen = 0;
  for (let v = 1; v <= 10; v++) {
    const cap = QR_BLOCKS[v].slice(1).reduce((n, b) => n + b[0] * b[1], 0);
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap * 8) { version = v; dataLen = cap; break; }
  }
  if (!version) { throw new Error('qr: text too long'); }

  // 数据位
  const bits: number[] = [];
  const push = (val: number, len: number) => { for (let i = len - 1; i >= 0; i--) { bits.push((val >>> i) & 1); } };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach(b => push(b, 8));
  push(0, Math.min(4, dataLen * 8 - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < dataLen * 8; pad ^= 0xec ^ 0x11) { push(pad, 8); }
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((n, b) => (n << 1) | b, 0));
  }

  // 分块、纠错、交错
  const ecLen = QR_BLOCKS[version][0][0];
  const divisor = rsDivisor(ecLen);
  const blocks: number[][] = [];
  const ecs: number[][] = [];
  let off = 0;
  for (const [count, len] of QR_BLOCKS[version].slice(1)) {
    for (let i = 0; i < count; i++) {
      const blk = data.slice(off, off + len);
      off += len;
      blocks.push(blk);
      ecs.push(rsRemainder(blk, divisor));
    }
  }
  const all: number[] = [];
  const maxLen = Math.max(...blocks.map(b => b.length));
  for (let i = 0; i < maxLen; i++) { blocks.forEach(b => { if (i < b.length) { all.push(b[i]); } }); }
  for (let i = 0; i < ecLen; i++) { ecs.forEach(e => all.push(e[i])); }

  // 功能图形
  const size = 17 + 4 * version;
  const m: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) { return; }
    m[y][x] = dark; fn[y][x] = true;
  };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, d !== 2 && d !== 4);
      }
    }
  }
  const al = QR_ALIGN[version];
  al.forEach((cy, i) => al.forEach((cx, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) { return; }
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) { set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1); }
    }
  }));
  const drawFormat = (mask: number) => {
    let rem = mask; // 等级 M 的两位是 00
    for (let i = 0; i < 10; i++) { rem = (rem << 1) ^ ((rem >>> 9) * 0x537); }
    const f = ((mask << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((f >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) { set(8, i, bit(i)); }
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) { set(14 - i, 8, bit(i)); }
    for (let i = 0; i < 8; i++) { set(size - 1 - i, 8, bit(i)); }
    for (let i = 8; i < 15; i++) { set(8, size - 15 + i, bit(i)); }
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) { rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25); }
    const vbits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vbits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark); set(b, a, dark);
    }
  }

  // 数据走 Z 字
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) { right = 5; }
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fn[y][x] && k < all.length * 8) {
          m[y][x] = ((all[k >>> 3] >>> (7 - (k & 7))) & 1) === 1;
          k++;
        }
      }
    }
  }

  // 掩码：8 种都试，取罚分最低的
  const maskFn: ((x: number, y: number) => boolean)[] = [
    (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) { if (!fn[y][x] && maskFn[mask](x, y)) { m[y][x] = !m[y][x]; } }
    }
  };
  const penalty = (): number => {
    let p = 0;
    let dark = 0;
    for (let y = 0; y < size; y++) {
      let row = '';
      let col = '';
      for (let x = 0; x < size; x++) {
        row += m[y][x] ? '1' : '0';
        col += m[x][y] ? '1' : '0';
        if (m[y][x]) { dark++; }
        if (x + 1 < size && y + 1 < size && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) { p += 3; }
      }
      for (const line of [row, col]) {
        for (const run of line.match(/0{5,}|1{5,}/g) || []) { p += run.length - 2; }
        p += 40 * ((line.match(/(?=10111010000)/g) || []).length + (line.match(/(?=00001011101)/g) || []).length);
      }
    }
    p += 10 * Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size));
    return p;
  };
  let best = 0;
  let bestP = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const p = penalty();
    if (p < bestP) { bestP = p; best = mask; }
    applyMask(mask); // 异或两次还原
  }
  applyMask(best);
  drawFormat(best);
  return m;
}

/** 方阵转成 SVG，四周留 4 格白边。始终黑码白底，深色主题下也能扫。 */
export function qrSvg(matrix: boolean[][]): string {
  const n = matrix.length;
  let d = '';
  matrix.forEach((row, y) => row.forEach((on, x) => { if (on) { d += `M${x + 4} ${y + 4}h1v1h-1z`; } }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges">`
    + `<rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

// ---------------------------------------------------------------------------
// HTTP 服务（不依赖 vscode）
// ---------------------------------------------------------------------------

export interface MobileServerDeps {
  load(): Promise<DashData>;
  find(id: string, tool: Tool): Promise<SessionInfo | undefined>;
  chat(session: SessionInfo, opts: { before?: number; after?: number }): ChatPage;
  send(session: SessionInfo, text: string, submit: boolean): Promise<boolean>;
  resume(session: SessionInfo): void;
}

const MAX_BODY = 64 * 1024;
const MAX_IMAGE = 12 * 1024 * 1024;
const MAX_FAILS = 5;
const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/heic': 'heic' };

/** 按文件头判断图片类型，不信客户端给的类型和文件名 */
function sniffImage(b: Buffer): string | undefined {
  if (b.length < 12) { return undefined; }
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) { return 'image/png'; }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { return 'image/jpeg'; }
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') { return 'image/webp'; }
  if (b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(b.toString('latin1', 8, 12))) { return 'image/heic'; }
  return undefined;
}
const COOKIE = 'csm_k';
const ID_RE = /^[0-9a-f-]{36}$/i;
const ASSETS: Record<string, [string, string]> = {
  '/': ['mobile.html', 'text/html; charset=utf-8'],
  '/mobile.css': ['mobile.css', 'text/css; charset=utf-8'],
  '/mobile.js': ['mobile.js', 'text/javascript; charset=utf-8'],
};

export class MobileServer {
  readonly token = crypto.randomBytes(32).toString('base64url');
  private server?: http.Server;
  private readonly fails = new Map<string, number>();
  private readonly files = new Map<string, Buffer>();
  private hostHeader = '';
  private imageSeq = 0;

  constructor(
    private readonly deps: MobileServerDeps,
    mediaDir: string,
    private readonly inboxDir = path.join(os.homedir(), 'Pictures', 'phone-inbox'),
  ) {
    // 只读这三个打包文件，启动时读进内存；之后不再按请求路径读任何文件
    for (const [route, [file]] of Object.entries(ASSETS)) {
      const body = fs.readFileSync(path.join(mediaDir, file));
      // 页面语言写在 <html lang> 里，mobile.js 按它选文字
      this.files.set(route, route === '/' ? Buffer.from(body.toString('utf8').replace('<html lang="zh-CN">', `<html lang="${htmlLang}">`)) : body);
    }
  }

  get origin(): string { return `http://${this.hostHeader}`; }
  get url(): string { return `${this.origin}/?k=${this.token}`; }

  /** host 必须是具体地址，不接受 0.0.0.0；端口由系统随机分配 */
  start(host: string): Promise<void> {
    if (!host || host === '0.0.0.0' || host === '::') { return Promise.reject(new Error('bad host')); }
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handle(req, res).catch(() => { if (!res.headersSent) { this.end(res, 500); } else { res.end(); } });
      });
      srv.headersTimeout = 10_000;
      srv.requestTimeout = 15_000;
      srv.once('error', reject);
      srv.listen(0, host, () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('no address')); return; }
        this.hostHeader = `${host}:${addr.port}`;
        this.server = srv;
        resolve();
      });
    });
  }

  stop(): void {
    const srv = this.server;
    this.server = undefined;
    if (srv) { srv.close(); srv.closeAllConnections(); }
  }

  private end(res: http.ServerResponse, status: number, body?: Buffer | string, type?: string, extra?: Record<string, string>): void {
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...(type ? { 'Content-Type': type } : {}),
      ...extra,
    });
    res.end(body);
  }

  private json(res: http.ServerResponse, status: number, value: unknown): void {
    this.end(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
  }

  private tokenOk(candidate: string | undefined): boolean {
    if (!candidate) { return false; }
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ip = req.socket.remoteAddress || '';
    // 被封的地址、Host 不对（防 DNS 重绑定）、令牌不对：一律 401，不带任何说明
    if ((this.fails.get(ip) || 0) >= MAX_FAILS || req.headers.host !== this.hostHeader) { this.end(res, 401); return; }
    let url: URL;
    try { url = new URL(req.url || '/', this.origin); } catch { this.end(res, 401); return; }
    // 地址里的令牌只在 GET 时认；发消息、恢复、传图必须带 cookie
    const fromQuery = req.method === 'GET' ? url.searchParams.get('k') || undefined : undefined;
    const fromCookie = (req.headers.cookie || '').split(';').map(s => s.trim().split('='))
      .find(p => p[0] === COOKIE)?.[1];
    const presented = fromQuery ?? fromCookie;
    if (!this.tokenOk(presented)) {
      if (presented) { this.fails.set(ip, (this.fails.get(ip) || 0) + 1); }
      this.end(res, 401);
      return;
    }
    this.fails.delete(ip);

    const route = url.pathname;
    if (req.method === 'GET') {
      if (fromQuery) {
        // 第一次打开：把令牌换成 cookie，再跳到不带令牌的地址
        this.end(res, 302, undefined, undefined, {
          'Set-Cookie': `${COOKIE}=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
          Location: '/',
        });
        return;
      }
      const asset = ASSETS[route];
      if (asset) { this.end(res, 200, this.files.get(route), asset[1]); return; }
      if (route === '/api/sessions') { this.json(res, 200, await this.sessions()); return; }
      if (route === '/api/chat') {
        const session = await this.lookup(url.searchParams.get('id'), url.searchParams.get('tool'));
        if (!session) { this.json(res, 404, { error: 'not_found' }); return; }
        const num = (key: string) => {
          const n = Number(url.searchParams.get(key));
          return url.searchParams.has(key) && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
        };
        this.json(res, 200, this.deps.chat(session, { before: num('before'), after: num('after') }));
        return;
      }
      this.end(res, 404);
      return;
    }

    if (req.method === 'POST' && route === '/api/image') {
      if (req.headers.origin !== this.origin) { this.end(res, 403); return; }
      const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_EXT[type]) { req.resume(); this.end(res, 415, undefined, undefined, { Connection: 'close' }); return; }
      const raw = await this.readBody(req, MAX_IMAGE);
      if (raw === undefined) { this.end(res, 413, undefined, undefined, { Connection: 'close' }); return; }
      if (sniffImage(raw) !== type) { this.end(res, 415); return; }
      const session = await this.lookup(url.searchParams.get('id'), url.searchParams.get('tool'));
      if (!session) { this.json(res, 404, { error: 'not_found' }); return; }
      // 文件名只用时间和序号，不用手机传来的任何名字
      const d = new Date();
      const p2 = (n: number) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
      fs.mkdirSync(this.inboxDir, { recursive: true, mode: 0o700 });
      const file = path.join(this.inboxDir, `${stamp}-${++this.imageSeq}.${IMAGE_EXT[type]}`);
      fs.writeFileSync(file, raw, { flag: 'wx', mode: 0o600 });
      // 只把路径打进输入框，不提交；用户自己补上文字再发
      // 路径里有空格等字符时加单引号，和把文件拖进终端的写法一样
      const quoted = /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, `'\\''`)}'`;
      const typed = await this.deps.send(session, quoted + ' ', false);
      this.json(res, 200, { ok: true, typed, name: path.basename(file) });
      return;
    }

    if (req.method === 'POST' && (route === '/api/send' || route === '/api/resume')) {
      if (req.headers.origin !== this.origin) { this.end(res, 403); return; }
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { this.end(res, 415); return; }
      const body = (await this.readBody(req, MAX_BODY))?.toString('utf8');
      if (body === undefined) { this.end(res, 413, undefined, undefined, { Connection: 'close' }); return; }
      let data: { id?: unknown; tool?: unknown; text?: unknown };
      try { data = JSON.parse(body) || {}; } catch { this.end(res, 400); return; }
      const session = await this.lookup(data.id, data.tool);
      if (!session) { this.json(res, 404, { error: 'not_found' }); return; }
      if (route === '/api/resume') {
        this.deps.resume(session); // 手机上只能普通模式恢复
        this.json(res, 200, { ok: true });
        return;
      }
      // 去掉控制字符（保留换行和制表符），不让手机往终端发转义序列
      const text = typeof data.text === 'string' ? data.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim() : '';
      if (!text) { this.end(res, 400); return; }
      const ok = await this.deps.send(session, text, true);
      this.json(res, ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: 'not_running' });
      return;
    }
    this.end(res, 405);
  }

  private lookup(id: unknown, tool: unknown): Promise<SessionInfo | undefined> {
    if (typeof id !== 'string' || !ID_RE.test(id) || (tool !== 'claude' && tool !== 'codex')) { return Promise.resolve(undefined); }
    return this.deps.find(id, tool);
  }

  private readBody(req: http.IncomingMessage, max: number): Promise<Buffer | undefined> {
    return new Promise(resolve => {
      if (Number(req.headers['content-length'] || 0) > max) { req.resume(); resolve(undefined); return; }
      const chunks: Buffer[] = [];
      let total = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        total += c.length;
        if (total > max) { over = true; chunks.length = 0; } else if (!over) { chunks.push(c); }
      });
      req.on('end', () => resolve(over ? undefined : Buffer.concat(chunks)));
      req.on('error', () => resolve(undefined));
    });
  }

  private async sessions(): Promise<unknown> {
    const data = await this.deps.load();
    let recent = 0;
    const out = [];
    for (const s of [...data.sessions].sort((a, b) => b.mtime - a.mtime)) {
      const active = !!s.here || (!!s.state && s.state !== 'idle');
      if (!active && !s.named && ++recent > 30) { continue; }
      out.push({
        id: s.id, tool: s.tool, name: s.name || s.title, project: s.project, mtime: s.mtime,
        named: s.named, state: s.state || 'idle', preview: s.preview, pendingTool: s.pendingTool, here: !!s.here,
      });
    }
    return { sessions: out };
  }
}

/** en0 / en1 上的私有 IPv4 地址 */
export function lanAddresses(): { name: string; address: string }[] {
  const out: { name: string; address: string }[] = [];
  const nets = os.networkInterfaces();
  for (const name of ['en0', 'en1']) {
    for (const a of nets[name] || []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) {
        out.push({ name, address: a.address });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// VS Code 部分
// ---------------------------------------------------------------------------

export function activateMobile(context: vscode.ExtensionContext, deps: {
  load(): Promise<DashData>;
  find(id: string, tool: Tool): Promise<SessionInfo | undefined>;
  send(session: SessionInfo, text: string, submit: boolean): Promise<boolean>;
  resume(session: SessionInfo, auto: boolean): void;
}): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vs: typeof vscode = require('vscode');
  let server: MobileServer | undefined;
  let panel: vscode.WebviewPanel | undefined;
  const status = vs.window.createStatusBarItem(vs.StatusBarAlignment.Right, 90);
  status.text = t('$(broadcast) 手机已连接可用', '$(broadcast) Phone access on');
  status.tooltip = t('手机页面正在运行。点这里再看二维码，或者停止。', 'The phone page is running. Click to show the QR code again or stop it.');
  status.command = 'claude-sessions.mobile.start';

  const stop = () => {
    server?.stop();
    server = undefined;
    status.hide();
    panel?.dispose();
    panel = undefined;
  };

  const showPanel = (srv: MobileServer) => {
    if (!panel) {
      panel = vs.window.createWebviewPanel('claudeSessionsMobile', t('手机连接', 'Phone access'), vs.ViewColumn.Active, { enableScripts: true });
      panel.onDidDispose(() => { panel = undefined; });
      panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
        if (msg?.type === 'stop') { stop(); }
        if (msg?.type === 'copy' && server) {
          void vs.env.clipboard.writeText(server.url);
          void vs.window.setStatusBarMessage(t('已复制手机地址', 'Phone address copied'), 2000);
        }
      });
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    panel.webview.html = `<!DOCTYPE html><html lang="${htmlLang}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
body{margin:0;padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:16px;color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:13px;line-height:18px}
.qr{width:min(360px,80vw);border-radius:12px;overflow:hidden;background:#fff}.qr svg{display:block;width:100%;height:auto}
.dim{color:var(--vscode-descriptionForeground)}
.url{max-width:min(520px,90vw);padding:8px 12px;border-radius:8px;background:color-mix(in srgb,var(--vscode-foreground) 7%,transparent);font-family:var(--vscode-editor-font-family,monospace);font-size:12px;word-break:break-all;user-select:all}
.row{display:flex;gap:8px}
button{font:inherit;border:0;border-radius:8px;height:28px;padding:0 14px;cursor:pointer;color:var(--vscode-foreground);background:color-mix(in srgb,var(--vscode-foreground) 12%,transparent)}
button.main{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
</style></head><body>
<div class="qr">${qrSvg(qrEncode(srv.url))}</div>
<div>${t('用手机相机扫这个二维码。手机和电脑要在同一个 Wi-Fi 下', 'Scan this QR code with your phone camera. The phone and computer must be on the same Wi-Fi network')}</div>
<div class="dim">${t('扫不了时，在手机浏览器里输入下面的地址。不要把二维码或地址发给别人。', 'If scanning does not work, enter the address below in your phone browser. Do not share the QR code or address.')}</div>
<div class="url">${srv.url}</div>
<div class="row"><button id="copy">${t('复制地址', 'Copy address')}</button><button id="stop" class="main">${t('停止', 'Stop')}</button></div>
<script nonce="${nonce}">const v=acquireVsCodeApi();
document.getElementById('copy').onclick=()=>v.postMessage({type:'copy'});
document.getElementById('stop').onclick=()=>v.postMessage({type:'stop'});</script>
</body></html>`;
    panel.reveal();
  };

  const start = async () => {
    if (server) {
      const show = t('显示二维码', 'Show QR code');
      const halt = t('停止', 'Stop');
      const pick = await vs.window.showQuickPick([show, halt], { placeHolder: t('手机页面正在运行', 'The phone page is running') });
      if (pick === show) { showPanel(server); }
      if (pick === halt) { stop(); }
      return;
    }
    const addrs = lanAddresses();
    if (!addrs.length) {
      void vs.window.showErrorMessage(t('没有找到局域网地址。先把电脑连上 Wi-Fi 或网线。', 'No local network address found. Connect the computer to Wi-Fi or Ethernet first.'));
      return;
    }
    let host = addrs[0].address;
    if (addrs.length > 1) {
      const pick = await vs.window.showQuickPick(
        addrs.map(a => ({ label: a.address, description: a.name })),
        { placeHolder: t('选手机能连到的那个网络地址', 'Choose the network address your phone can reach') });
      if (!pick) { return; }
      host = pick.label;
    }
    // transcript 模块到这里才加载，服务没启动时不占资源
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const transcript: typeof import('./transcript') = require('./transcript');
    const srv = new MobileServer({
      load: deps.load,
      find: deps.find,
      chat: (s, opts) => transcript.readChat(s.tool, s.filePath, opts),
      send: deps.send,
      resume: s => deps.resume(s, false),
    }, path.join(context.extensionPath, 'media'));
    try {
      await srv.start(host);
    } catch {
      void vs.window.showErrorMessage(t('手机页面启动失败。', 'The phone page failed to start.'));
      return;
    }
    server = srv;
    status.show();
    showPanel(srv);
  };

  context.subscriptions.push(
    status,
    vs.commands.registerCommand('claude-sessions.mobile.start', start),
    vs.commands.registerCommand('claude-sessions.mobile.stop', stop),
    { dispose: stop },
  );
}
