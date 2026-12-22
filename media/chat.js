// 对话视图。所有内容都用 DOM 节点和 textContent 生成，不把对话记录当 HTML 插入。
(function () {
  'use strict';
  const EN = !document.documentElement.lang.toLowerCase().startsWith('zh');
  const t = (zh, en) => EN ? en : zh;
  const vscode = acquireVsCodeApi();
  const STATE = { working: t('正在运行', 'Working'), waiting: t('等你回复', 'Waiting for you'), blocked: t('等你确认', 'Needs approval'), idle: t('空闲', 'Idle'), off: t('未运行', 'Not running') };
  const ICON = {
    term: 'M2.5 3h11A1.5 1.5 0 0 1 15 4.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 11.500v-7A1.5 1.5 0 0 1 2.5 3Zm0 1a.5.5 0 0 0-.5.5v7a.5.5 0 0 0 .5.5h11a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-11Zm1.15 2.35.7-.7L6.71 7.500 4.350 9.850l-.7-.7L5.290 7.500 3.650 6.350ZM7.500 9h4v1h-4V9Z',
    bolt: 'M9.2 1 3.500 9h3.600L6.300 15l6.200-8.500H8.700L9.200 1Z',
    chev: 'M4.150 6.150 8 10l3.850-3.850.7.7L8 11.400 3.450 6.850l.7-.7Z',
    up: 'M8 2.800 3.300 7.500l.75.75L7.470 4.830V13h1.060V4.830l3.420 3.420.75-.75L8 2.800Z',
    ok: 'M6.300 11.300 3 8l.75-.75L6.300 9.800l5.950-5.950.75.75-6.700 6.700Z',
    bad: 'M8 7.250l3.300-3.300.75.75L8.750 8l3.300 3.300-.75.75L8 8.750l-3.300 3.300-.75-.75L7.250 8l-3.300-3.300.75-.75L8 7.250Z',
    wait: 'M3 7.250h10v1.500H3z',
    stop: 'M4.500 4.500h7v7h-7z',
  };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) { node.className = cls; }
    if (text !== undefined) { node.textContent = text; }
    return node;
  }
  function svg(name, cls) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('aria-hidden', 'true');
    if (cls) { s.setAttribute('class', cls); }
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', ICON[name]);
    s.appendChild(p);
    return s;
  }
  function button(cls, label, icon) {
    const b = el('button', cls);
    b.type = 'button';
    if (icon) { b.appendChild(svg(icon, 'ic')); }
    if (label) { b.appendChild(document.createTextNode(label)); }
    return b;
  }

  // ---- 页面骨架 ----
  const app = document.getElementById('app');
  const head = el('header', 'head');
  const headCol = el('div', 'col');
  const dot = el('i', 'dot');
  const stateText = el('span', 'st');
  const meta = el('span', 'meta');
  const openTerm = button('tbtn', t('打开终端', 'Open terminal'), 'term');
  const autoMode = button('tbtn', t('自动模式', 'Auto mode'), 'bolt');
  const NS = 'http://www.w3.org/2000/svg';
  const ctx = el('span', 'ctx');
  ctx.hidden = true;
  const ring = document.createElementNS(NS, 'svg');
  ring.setAttribute('viewBox', '0 0 16 16');
  ring.setAttribute('class', 'ring');
  ring.setAttribute('aria-hidden', 'true');
  const ringValue = document.createElementNS(NS, 'circle');
  [null, ringValue].forEach(function (c) {
    const node = c || document.createElementNS(NS, 'circle');
    node.setAttribute('cx', '8'); node.setAttribute('cy', '8'); node.setAttribute('r', '6');
    ring.appendChild(node);
  });
  ringValue.setAttribute('class', 'v');
  ringValue.setAttribute('transform', 'rotate(-90 8 8)');
  const ctxDot = el('i', 'dot');
  ctxDot.hidden = true;
  const ctxModel = el('span', 'model');
  ctx.append(ring, ctxDot, ctxModel);
  headCol.append(dot, stateText, meta, ctx, openTerm, autoMode);
  head.appendChild(headCol);

  const scroll = el('main', 'scroll');
  const list = el('div', 'col list');
  const older = button('older', t('加载更早的消息', 'Load earlier messages'));
  older.hidden = true;
  list.appendChild(older);
  scroll.appendChild(list);

  const pillWrap = el('div', 'pillwrap');
  const pill = button('pill', t('有新消息', 'New messages'), 'up');
  pill.hidden = true;
  pillWrap.appendChild(pill);

  const foot = el('footer', 'foot');
  const footCol = el('div', 'col');
  const note = el('div', 'note');
  note.hidden = true;
  const box = el('div', 'box');
  const input = el('textarea');
  input.rows = 1;
  input.placeholder = t('回复这段对话', 'Reply to this conversation');
  const acts = el('div', 'acts');
  const hint = el('span', 'hint', t('Enter 发送，Shift+Enter 换行', 'Enter to send, Shift+Enter for a new line'));
  const fillOnly = button('fill', t('只填入不发送', 'Insert without sending'));
  const send = button('send', '', 'up');
  send.title = t('发送', 'Send');
  send.setAttribute('aria-label', t('发送', 'Send'));
  acts.append(hint, fillOnly, send);
  box.append(input, acts);
  const queueRow = el('div', 'qrow');
  queueRow.hidden = true;
  const imageRow = el('div', 'imgs');
  imageRow.hidden = true;
  footCol.append(note, queueRow, imageRow, box);
  foot.appendChild(footCol);
  app.append(head, scroll, pillWrap, foot);

  // ---- Markdown（只支持常用的几种写法）----
  // 裸网址只认 ASCII：中文里网址后面常直接跟句号或汉字，没有空格。
  const INLINE_SRC = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>"'`)\]\u0080-\uffff]+)/;
  function link(text, url) {
    const a = el('a', '', text);
    a.dataset.url = url;
    a.title = url;
    a.setAttribute('role', 'link');
    a.tabIndex = 0;
    return a;
  }
  function inline(parent, text) {
    let last = 0;
    let m;
    // 每次调用用自己的正则：加粗里会再调一次 inline，共用一个 lastIndex 会让外层从头重来，页面卡死。
    const INLINE = new RegExp(INLINE_SRC.source, 'g');
    while ((m = INLINE.exec(text))) {
      if (m.index > last) { parent.appendChild(document.createTextNode(text.slice(last, m.index))); }
      const t = m[0];
      if (m[1]) { parent.appendChild(el('code', '', t.slice(1, -1))); }
      else if (m[2]) { const b = el('strong'); inline(b, t.slice(2, -2)); parent.appendChild(b); }
      else if (m[3]) { const cut = t.lastIndexOf(']('); parent.appendChild(link(t.slice(1, cut), t.slice(cut + 2, -1))); }
      else { const url = t.replace(/[.,;:!?。，；：！？]+$/, ''); INLINE.lastIndex -= t.length - url.length; parent.appendChild(link(url, url)); }
      last = INLINE.lastIndex;
    }
    if (last < text.length) { parent.appendChild(document.createTextNode(text.slice(last))); }
  }
  function cells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim(); });
  }
  /** 表格里短的格子不折行（汉字按两格算）。 */
  function cell(tag, text) {
    const node = el(tag);
    let width = 0;
    for (let k = 0; k < text.length && width <= 20; k++) { width += text.charCodeAt(k) > 0x2e7f ? 2 : 1; }
    if (width <= 20) { node.className = 'nw'; }
    inline(node, text);
    return node;
  }
  const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  function codeBlock(lang, text) {
    const wrap = el('div', 'code');
    const bar = el('div', 'bar');
    bar.appendChild(el('span', '', lang || t('代码', 'Code')));
    const copy = button('', t('复制', 'Copy'));
    copy.addEventListener('click', function () {
      vscode.postMessage({ type: 'copy', text: text });
      copy.textContent = t('已复制', 'Copied');
      setTimeout(function () { copy.textContent = t('复制', 'Copy'); }, 1200);
    });
    bar.appendChild(copy);
    wrap.append(bar, el('pre', '', text));
    return wrap;
  }
  function markdown(parent, source) {
    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
      if (fence) {
        const body = [];
        i++;
        while (i < lines.length && !new RegExp('^\\s*' + fence[1][0] + '{' + fence[1].length + ',}\\s*$').test(lines[i])) { body.push(lines[i]); i++; }
        i++;
        parent.appendChild(codeBlock(fence[2], body.join('\n')));
        continue;
      }
      if (!line.trim()) { i++; continue; }
      const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/.exec(line);
      if (h) { const node = el(h[1].length <= 2 ? 'h3' : 'h4'); inline(node, h[2]); parent.appendChild(node); i++; continue; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { parent.appendChild(el('hr')); i++; continue; }
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].indexOf('-') >= 0) {
        const wrap = el('div', 'grid');
        const table = el('table');
        const headRow = el('tr');
        cells(line).forEach(function (c) { headRow.appendChild(cell('th', c)); });
        table.appendChild(headRow);
        i += 2;
        while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) {
          const tr = el('tr');
          cells(lines[i]).forEach(function (c) { tr.appendChild(cell('td', c)); });
          table.appendChild(tr);
          i++;
        }
        wrap.appendChild(table);
        parent.appendChild(wrap);
        continue;
      }
      const first = LIST.exec(line);
      if (first) {
        const ordered = /\d/.test(first[2]);
        const listNode = el(ordered ? 'ol' : 'ul');
        if (ordered) { const n = parseInt(first[2], 10); if (n > 1) { listNode.start = n; } }
        const base = first[1].length;
        let item = null;
        while (i < lines.length) {
          const cur = lines[i];
          const m = LIST.exec(cur);
          if (m && m[1].length <= base + 1) {
            if (/\d/.test(m[2]) !== ordered) { break; }
            item = el('li'); inline(item, m[3]); listNode.appendChild(item); i++;
          } else if (m && item) {
            // 缩进的子项：放进上一项里的小列表
            let sub = item.lastElementChild;
            if (!sub || (sub.tagName !== 'UL' && sub.tagName !== 'OL')) { sub = el(/\d/.test(m[2]) ? 'ol' : 'ul'); item.appendChild(sub); }
            const li = el('li'); inline(li, m[3]); sub.appendChild(li); i++;
          } else if (cur.trim() && /^\s{2,}/.test(cur) && item && !/^\s*(```|~~~)/.test(cur)) {
            item.appendChild(document.createTextNode('\n')); inline(item, cur.trim()); i++;
          } else { break; }
        }
        parent.appendChild(listNode);
        continue;
      }
      const para = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s)/.test(lines[i]) && !LIST.test(lines[i]) &&
        !(lines[i].indexOf('|') >= 0 && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]))) { para.push(lines[i]); i++; }
      const p = el('p');
      inline(p, para.join('\n'));
      parent.appendChild(p);
    }
  }

  // ---- 消息 ----
  function toolRow(msg) {
    const li = el('li');
    li.dataset.id = msg.id;
    if (typeof msg.ts === 'number') { li.dataset.ts = String(msg.ts); }
    paintTool(li, msg);
    return li;
  }
  function paintTool(li, msg) {
    const tool = msg.tool || { name: t('工具', 'Tool'), summary: t('工具', 'Tool') };
    li.textContent = '';
    li.className = tool.ok === false ? 'bad' : '';
    li.dataset.ok = tool.ok === undefined ? '' : String(tool.ok);
    li.appendChild(svg(tool.ok === false ? 'bad' : tool.ok === true ? 'ok' : 'wait'));
    const span = el('span');
    const cut = tool.summary.indexOf(' · ');
    span.appendChild(el('b', '', cut > 0 ? tool.summary.slice(0, cut) : tool.summary));
    if (cut > 0) { span.appendChild(document.createTextNode('  ' + tool.summary.slice(cut + 3))); }
    span.title = tool.summary;
    li.appendChild(span);
    if (tool.ok === false) { li.appendChild(el('i', '', t('失败', 'Failed'))); }
  }
  function newGroup() {
    const group = el('div', 'tools');
    const toggle = button('', '', 'chev');
    toggle.appendChild(el('span'));
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', function () { toggle.setAttribute('aria-expanded', String(group.classList.toggle('open'))); });
    group.append(toggle, el('ol'));
    return group;
  }
  function relabel(group) {
    const rows = group.querySelectorAll('li');
    const bad = group.querySelectorAll('li.bad').length;
    let first = Infinity;
    let last = 0;
    rows.forEach(function (r) { const t = Number(r.dataset.ts); if (t > 0) { first = Math.min(first, t); last = Math.max(last, t); } });
    const sec = Math.round((last - first) / 1000);
    const took = sec >= 1 && sec < 86400 ? t(' · 用时 ' + (sec >= 60 ? Math.floor(sec / 60) + ' 分 ' + (sec % 60 ? sec % 60 + ' 秒' : '').trim() : sec + ' 秒'),
      ' · ' + (sec >= 60 ? Math.floor(sec / 60) + 'm ' + (sec % 60 ? sec % 60 + 's' : '') : sec + 's')) : '';
    group.querySelector('button span').textContent = t('运行了 ' + rows.length + ' 个工具' + (bad ? '，' + bad + ' 个失败' : ''),
      'Ran ' + rows.length + (rows.length === 1 ? ' tool' : ' tools') + (bad ? ', ' + bad + ' failed' : '')) + took.trimEnd();
  }
  function messageNode(msg) {
    if (msg.role === 'user') { const u = el('div', 'u', msg.text); u.dataset.id = msg.id; return u; }
    const a = el('div', 'a');
    a.dataset.id = msg.id;
    markdown(a, msg.text);
    return a;
  }
  /** 把一批消息做成节点；连着的工具调用合成一组。tail = 可以接着往里加的上一组。 */
  function build(messages, tail) {
    const frag = document.createDocumentFragment();
    let group = tail && tail.classList.contains('tools') ? tail : null;
    const touched = new Set();
    messages.forEach(function (msg) {
      if (msg.role === 'tool') {
        if (!group) { group = newGroup(); frag.appendChild(group); }
        group.querySelector('ol').appendChild(toolRow(msg));
        touched.add(group);
      } else {
        group = null;
        frag.appendChild(messageNode(msg));
      }
    });
    touched.forEach(relabel);
    return frag;
  }

  const seen = new Set();
  let empty = null;
  function atBottom() { return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48; }
  function toBottom() { scroll.scrollTop = scroll.scrollHeight; pill.hidden = true; }
  function showEmpty(on) {
    if (on && !empty) { empty = el('p', 'empty', t('这段对话还没有消息', 'No messages in this conversation yet')); list.appendChild(empty); }
    if (!on && empty) { empty.remove(); empty = null; }
  }

  function init(messages, hasOlder) {
    Array.from(list.children).forEach(function (c) { if (c !== older) { c.remove(); } });
    seen.clear();
    empty = null;
    messages.forEach(function (m) { seen.add(m.id); });
    list.appendChild(build(messages, null));
    older.hidden = !hasOlder;
    showEmpty(!messages.length);
    toBottom();
  }
  function append(messages) {
    const fresh = [];
    messages.forEach(function (m) {
      if (!seen.has(m.id)) { seen.add(m.id); fresh.push(m); return; }
      if (m.role !== 'tool') { return; }
      const li = list.querySelector('li[data-id="' + m.id.replace(/[^\w:.-]/g, '') + '"]');
      if (li) { paintTool(li, m); relabel(li.closest('.tools')); }
    });
    if (!fresh.length) { return; }
    const stick = atBottom();
    showEmpty(false);
    list.appendChild(build(fresh, list.lastElementChild));
    if (stick) { toBottom(); } else { pill.hidden = false; }
  }
  function prepend(messages, hasOlder) {
    // 先量高度，再改按钮和插入：按钮消失也算进去，正在看的那一条留在原位。
    const height = scroll.scrollHeight;
    const top = scroll.scrollTop;
    older.disabled = false;
    older.textContent = t('加载更早的消息', 'Load earlier messages');
    older.hidden = !hasOlder;
    const fresh = messages.filter(function (m) { return !seen.has(m.id); });
    fresh.forEach(function (m) { seen.add(m.id); });
    if (fresh.length) {
      showEmpty(false);
      older.after(build(fresh, null));
    }
    scroll.scrollTop = Math.max(0, top + (scroll.scrollHeight - height));
  }

  function paintHeader(h) {
    if (!h) { return; }
    const state = STATE[h.state] ? h.state : 'off';
    dot.className = 'dot ' + state;
    stateText.textContent = STATE[state];
    meta.textContent = [h.project, h.tool].filter(Boolean).join(' · ');
    meta.title = h.title || '';
    paintContext(h.ctx);
    const was = runState;
    runState = state;
    if (state === 'waiting' && was !== 'waiting') { wantFlush = true; }
    paintSend();
    grow();
    flush();
  }
  function kilo(n) { return n >= 1000000 ? Math.round(n / 100000) / 10 + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n); }
  function paintContext(c) {
    const used = c && typeof c.used === 'number' && c.used > 0 ? c.used : 0;
    const limit = c && typeof c.limit === 'number' && c.limit > 0 ? c.limit : 0;
    const model = c && typeof c.model === 'string' ? c.model.slice(0, 60).replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[1m\]$/i, ' 1M') : '';
    ctx.hidden = !used;
    if (!used) { return; }
    const ratio = limit ? Math.min(1, used / limit) : 0;
    const len = 2 * Math.PI * 6;
    ringValue.setAttribute('stroke-dasharray', (len * ratio).toFixed(2) + ' ' + len.toFixed(2));
    ring.classList.toggle('none', !limit);
    ctxDot.hidden = ratio < 0.8;
    ctxDot.className = 'dot ' + (ratio >= 0.95 ? 'crit' : 'warn');
    ctx.title = limit ? t('上下文已用 ' + Math.round(ratio * 100) + '%（' + kilo(used) + ' / ' + kilo(limit) + '）', 'Context used: ' + Math.round(ratio * 100) + '% (' + kilo(used) + ' / ' + kilo(limit) + ')')
      : t('上下文已用 ' + kilo(used), 'Context used: ' + kilo(used));
    ctxModel.textContent = model;
  }

  // ---- 输入框 ----
  let sending = false;   // 等这一次发送的结果，期间不重复发
  let sendTimer = 0;
  let runState = '';     // 这段对话现在的状态
  let wantFlush = false; // 状态刚变成“等你回复”，可以发一条排队的消息
  const saved = (vscode.getState && vscode.getState()) || {};
  let queue = Array.isArray(saved.queue) ? saved.queue.filter(function (t) { return typeof t === 'string' && t.trim(); }).slice(0, 5) : [];
  let inflight = null;   // 正在发的那条排队消息；发失败就放回队首
  function grow() {
    input.style.height = 'auto';
    input.style.height = Math.min(200, input.scrollHeight) + 'px';
    const none = sending || !input.value.trim();
    send.disabled = runState === 'working' ? false : none;
    fillOnly.disabled = none;
    if (!input.value) { clearImages(); }
  }
  /** 正在运行时，发送按钮变成停止按钮。 */
  function paintSend() {
    const stop = runState === 'working';
    if (send.classList.contains('stop') === stop && send.firstChild) { return; }
    send.classList.toggle('stop', stop);
    send.textContent = '';
    send.appendChild(svg(stop ? 'stop' : 'up', 'ic'));
    send.title = stop ? t('让它停下', 'Stop') : t('发送', 'Send');
    send.setAttribute('aria-label', send.title);
    hint.textContent = stop ? t('Enter 排队，等它做完这一步再发', 'Enter to queue, sent when this step is done') : t('Enter 发送，Shift+Enter 换行', 'Enter to send, Shift+Enter for a new line');
  }
  function say(text) {
    note.textContent = '';
    note.appendChild(el('span', '', text));
    note.hidden = false;
  }
  function saveQueue() { if (vscode.setState) { vscode.setState({ queue: queue }); } }
  function paintQueue() {
    queueRow.textContent = '';
    queueRow.hidden = !queue.length;
    queue.forEach(function (text, index) {
      const chip = el('div', 'q');
      const label = el('span', '', t('排队中 · ', 'Queued · ') + Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 40).join(''));
      label.title = text.slice(0, 600);
      const now = button('now', t('立即发送', 'Send now'));
      const drop = button('x', '', 'bad');
      drop.title = t('不发这条', 'Don\'t send this');
      drop.setAttribute('aria-label', t('不发这条', 'Don\'t send this'));
      now.addEventListener('click', function () { sendQueued(index); });
      drop.addEventListener('click', function () { queue.splice(index, 1); saveQueue(); paintQueue(); });
      chip.append(label, now, drop);
      queueRow.appendChild(chip);
    });
  }
  function enqueue(text) {
    if (queue.length >= 5) { say(t('最多排 5 条。等前面的发出去再加。', 'Up to 5 messages can be queued. Wait for one to be sent.')); return; }
    note.hidden = true;
    queue.push(text);
    saveQueue();
    paintQueue();
    input.value = '';
    grow();
  }
  function sendQueued(index) {
    if (sending || index < 0 || index >= queue.length) { return; }
    inflight = queue.splice(index, 1)[0];
    saveQueue();
    paintQueue();
    note.hidden = true;
    sending = true;
    grow();
    sendTimer = setTimeout(sendDone, 10000);
    vscode.postMessage({ type: 'send', text: inflight, submit: true, queued: true });
  }
  function flush() {
    if (!wantFlush || runState !== 'waiting' || sending || !queue.length) { return; }
    wantFlush = false;
    sendQueued(0);
  }

  // ---- 贴图片 ----
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const images = new Map();   // id -> 缩略图地址，等保存结果
  let imageSeq = 0;
  function clearImages() {
    if (imageRow.hidden) { return; }
    imageRow.textContent = '';
    imageRow.hidden = true;
  }
  /** 返回 true = 里面有图片，已经接手处理。 */
  function takeImages(files) {
    const list = Array.from(files || []).filter(function (f) { return f.type.indexOf('image/') === 0; }).slice(0, 4);
    if (!list.length) { return false; }
    list.forEach(function (file) {
      if (IMAGE_TYPES.indexOf(file.type) < 0 || file.size > 12 * 1024 * 1024) { say(t('只能贴 PNG、JPEG、WebP、GIF 图片，每张最大 12 MB。', 'Only PNG, JPEG, WebP and GIF images can be pasted, up to 12 MB each.')); return; }
      const reader = new FileReader();
      reader.onload = function () {
        const url = String(reader.result || '');
        const cut = url.indexOf(',');
        if (cut < 0) { return; }
        const id = ++imageSeq;
        images.set(id, url);
        vscode.postMessage({ type: 'image', id: id, data: url.slice(cut + 1) });
      };
      reader.readAsDataURL(file);
    });
    return true;
  }
  function imageSaved(msg) {
    const url = images.get(msg.id);
    images.delete(msg.id);
    if (!url) { return; }
    if (!msg.ok || typeof msg.path !== 'string') { say(t('图片没有保存成功。只支持 PNG、JPEG、WebP、GIF，每张最大 12 MB。', 'The image was not saved. Only PNG, JPEG, WebP and GIF are supported, up to 12 MB each.')); return; }
    const text = (/\s/.test(msg.path) ? '"' + msg.path + '"' : msg.path) + ' ';
    const at = input.selectionStart === null ? input.value.length : input.selectionStart;
    input.setRangeText((at > 0 && !/\s/.test(input.value[at - 1]) ? ' ' : '') + text, at, input.selectionEnd === null ? at : input.selectionEnd, 'end');
    const thumb = el('img');
    thumb.alt = t('已贴入的图片', 'Pasted image');
    thumb.title = msg.path;
    thumb.src = url;
    imageRow.appendChild(thumb);
    imageRow.hidden = false;
    grow();
    input.focus();
  }
  function sendDone() {
    sending = false;
    clearTimeout(sendTimer);
    grow();
    flush();
  }
  function submit(andSend) {
    const text = input.value;
    if (!text.trim()) { return; }
    // 正在运行时不往终端里打字，先排队。
    if (andSend && runState === 'working') { enqueue(text); input.focus(); return; }
    if (sending) { return; }
    note.hidden = true;
    sending = true;
    grow();
    sendTimer = setTimeout(sendDone, 10000);
    vscode.postMessage({ type: 'send', text: text, submit: andSend });
    input.focus();
  }
  function showNotRunning() {
    note.textContent = '';
    note.appendChild(el('span', '', t('这段对话没有在本窗口运行', 'This conversation is not running in this window')));
    const a = button('tbtn', t('恢复', 'Resume'));
    const b = button('tbtn', t('自动模式恢复', 'Resume in Auto mode'));
    a.addEventListener('click', function () { vscode.postMessage({ type: 'resume', auto: false }); note.hidden = true; input.focus(); });
    b.addEventListener('click', function () { vscode.postMessage({ type: 'resume', auto: true }); note.hidden = true; input.focus(); });
    note.append(a, b);
    note.hidden = false;
  }

  input.addEventListener('input', grow);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(true); }
  });
  send.addEventListener('click', function () {
    if (runState === 'working') { vscode.postMessage({ type: 'stop' }); input.focus(); return; }
    submit(true);
  });
  input.addEventListener('paste', function (e) {
    if (e.clipboardData && takeImages(e.clipboardData.files)) { e.preventDefault(); }
  });
  box.addEventListener('dragover', function (e) { e.preventDefault(); });
  box.addEventListener('drop', function (e) {
    e.preventDefault();
    if (e.dataTransfer) { takeImages(e.dataTransfer.files); }
  });
  fillOnly.addEventListener('click', function () { submit(false); });
  openTerm.addEventListener('click', function () { vscode.postMessage({ type: 'resume', auto: false }); });
  autoMode.addEventListener('click', function () { vscode.postMessage({ type: 'resume', auto: true }); });
  older.addEventListener('click', function () {
    older.disabled = true;
    older.textContent = t('正在加载', 'Loading');
    vscode.postMessage({ type: 'older' });
  });
  pill.addEventListener('click', toBottom);
  scroll.addEventListener('scroll', function () { if (atBottom()) { pill.hidden = true; } });
  list.addEventListener('click', function (e) {
    const a = e.target.closest ? e.target.closest('a[data-url]') : null;
    if (a) { e.preventDefault(); vscode.postMessage({ type: 'open', url: a.dataset.url }); }
  });
  list.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target.dataset && e.target.dataset.url) { vscode.postMessage({ type: 'open', url: e.target.dataset.url }); }
  });

  window.addEventListener('message', function (e) {
    const msg = e.data || {};
    if (msg.type === 'init') { paintHeader(msg.header); init(msg.messages || [], !!msg.hasOlder); }
    else if (msg.type === 'append') { append(msg.messages || []); }
    else if (msg.type === 'older') { prepend(msg.messages || [], !!msg.hasOlder); }
    else if (msg.type === 'state') { paintHeader(msg.header); }
    else if (msg.type === 'sendResult') {
      const back = msg.queued && !msg.ok ? inflight : null;
      if (msg.queued) { inflight = null; }
      if (back !== null) { queue.unshift(back); queue = queue.slice(0, 5); saveQueue(); paintQueue(); }
      if (msg.ok) { if (!msg.queued && input.value === msg.text) { input.value = ''; clearImages(); } note.hidden = true; toBottom(); }
      else if (msg.busy) { say(t('发得太快了，过一秒再试。', 'Sending too fast. Try again in a second.')); }
      else { showNotRunning(); }
      sendDone();
    }
    else if (msg.type === 'stopResult') { if (!msg.ok) { showNotRunning(); } }
    else if (msg.type === 'imageSaved') { imageSaved(msg); }
  });

  stateText.textContent = t('正在读取', 'Loading');
  empty = el('p', 'empty', t('正在读取对话记录', 'Loading conversation'));
  list.appendChild(empty);
  paintSend();
  paintQueue();
  grow();
  vscode.postMessage({ type: 'ready' });
})();
