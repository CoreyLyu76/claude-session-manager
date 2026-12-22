// 手机页面脚本。所有内容都用 textContent 写进页面，不拼 HTML。
(function () {
  'use strict';
  var EN = document.documentElement.lang.toLowerCase().indexOf('zh') !== 0;
  var t = function (zh, en) { return EN ? en : zh; };
  var $ = function (id) { return document.getElementById(id); };
  var el = function (tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) { n.className = cls; }
    if (text != null) { n.textContent = text; }
    return n;
  };
  // mobile.html 里写死的文字，按页面语言填一遍
  [
    ['#list h1', '', t('对话', 'Conversations')],
    ['#refresh', 'aria-label', t('刷新', 'Refresh')],
    ['#list .net', '', t('连不上电脑，正在重试', "Can't reach your computer, retrying")],
    ['#chat .net', '', t('连不上电脑，正在重试', "Can't reach your computer, retrying")],
    ['#back', 'aria-label', t('返回', 'Back')],
    ['#pick', 'aria-label', t('发图片', 'Send images')],
    ['#input', 'placeholder', t('输入回复', 'Reply')],
    ['#input', 'aria-label', t('输入回复', 'Reply')],
    ['#send', 'aria-label', t('发送', 'Send')],
    ['#closed > div', '', t('这段对话没有在电脑上打开', 'This conversation is not open on your computer')],
    ['#resume', '', t('在电脑上打开', 'Open on computer')]
  ].forEach(function (x) {
    var n = document.querySelector(x[0]);
    if (x[1]) { n.setAttribute(x[1], x[2]); } else { n.textContent = x[2]; }
  });
  document.title = t('对话', 'Conversations');

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICON = {
    term: 'M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z',
    file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm4 18H6V4h7v5h5v11z',
    find: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    other: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm0-12a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    bad: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z',
    chev: 'M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z'
  };
  function icon(name, cls) {
    var s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', ICON[name]);
    s.appendChild(p);
    return s;
  }
  function toolIcon(name) {
    if (/^(bash|shell|exec|local_shell|killshell|bashoutput)/i.test(name)) { return 'term'; }
    if (/^(read|write|edit|multiedit|notebookedit|apply_patch)/i.test(name)) { return 'file'; }
    if (/^(grep|glob|ls|websearch|webfetch|toolsearch)/i.test(name)) { return 'find'; }
    return 'other';
  }

  var STATE_TEXT = { working: t('正在运行', 'Working'), waiting: t('等你回复', 'Waiting for you'), blocked: t('等你批准', 'Needs approval'), idle: t('空闲', 'Idle') };
  var NEED = { waiting: 1, blocked: 1 };
  var LIST_MS = 4000, CHAT_MS = 2000, RETRY_MAX = 15000;

  var sessions = [];
  var prevState = null; // key -> state；第一次加载不提醒
  var current = null;   // { id, tool }
  var chat = { size: undefined, before: 0, ids: {}, loaded: false };
  var dead = false;
  var bannerTimer = 0;
  var pollTimer = 0;
  var inFlight = false; // 一轮请求没回来之前不发下一轮
  var again = false;
  var fails = 0;        // 连续失败的轮数，用来拉长重试间隔
  var lastList = 0;
  var fastUntil = 0;    // 这个时间之前每一轮都查列表
  var listSig = '';
  var listTop = 0;
  var touching = false;
  var listDirty = false;
  var stick = true;     // 对话是不是停在最底部
  var sending = false;
  var composing = false;
  var drafts = {};

  var key = function (s) { return s.tool + '/' + s.id; };
  var noop = function () {};

  function kill() {
    // 电脑上已经停止或重新启动：不再重试，免得被当成乱试令牌
    if (dead) { return; }
    dead = true;
    clearTimeout(pollTimer);
    setOffline(false);
    document.body.classList.add('dead');
    showBanner(t('链接已失效，请在电脑上重新扫码', 'This link has expired. Scan the new code on your computer'), null, true);
  }

  function request(path, opts, ms) {
    opts.credentials = 'same-origin';
    opts.cache = 'no-store';
    var timer = 0;
    if (window.AbortController) {
      var ctl = new AbortController();
      opts.signal = ctl.signal;
      timer = setTimeout(function () { ctl.abort(); }, ms);
    }
    return fetch(path, opts).then(function (r) {
      clearTimeout(timer);
      if (r.status === 401) { kill(); throw new Error('401'); }
      return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; return j; });
    }, function (e) { clearTimeout(timer); throw e; });
  }

  function api(path, body) {
    if (dead) { return Promise.reject(new Error('401')); }
    if (!body) { return request(path, {}, 10000); }
    return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 15000);
  }

  function showBanner(text, onTap, sticky) {
    if (dead && !sticky) { return; }
    var b = $('banner');
    b.textContent = text;
    b.className = sticky ? 'err' : '';
    b.hidden = false;
    b.onclick = sticky ? null : function () { b.hidden = true; if (onTap) { onTap(); } };
    clearTimeout(bannerTimer);
    if (!sticky) { bannerTimer = setTimeout(function () { b.hidden = true; }, 8000); }
  }

  function setOffline(on) {
    var nodes = document.querySelectorAll('.net');
    for (var i = 0; i < nodes.length; i++) { nodes[i].hidden = !on; }
  }

  function ago(ms) {
    var m = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (m < 1) { return t('刚刚', 'now'); }
    if (m < 60) { return t(m + ' 分钟前', m + 'm'); }
    if (m < 1440) { return t(Math.floor(m / 60) + ' 小时前', Math.floor(m / 60) + 'h'); }
    return t(Math.floor(m / 1440) + ' 天前', Math.floor(m / 1440) + 'd');
  }

  // ---- 轮询：一轮回来了才排下一轮；失败后 2 秒、4 秒、8 秒、最多 15 秒再试；页面不在前台时停 ----
  function poll() {
    clearTimeout(pollTimer);
    if (dead || document.hidden) { return; }
    if (inFlight) { again = true; return; }
    inFlight = true;
    var jobs = [];
    if (!current || fails || !prevState || Date.now() < fastUntil || Date.now() - lastList >= LIST_MS - 200) { lastList = Date.now(); jobs.push(loadSessions()); }
    if (current) { jobs.push(loadChat()); }
    var bad = false;
    Promise.all(jobs.map(function (p) { return p.catch(function () { bad = true; }); })).then(function () {
      inFlight = false;
      if (dead) { return; }
      fails = bad ? Math.min(fails + 1, 4) : 0;
      setOffline(bad);
      if (document.hidden) { return; }
      if (again && !bad) { again = false; poll(); return; }
      again = false;
      pollTimer = setTimeout(poll, fails ? Math.min(RETRY_MAX, 1000 << fails) : (current ? CHAT_MS : LIST_MS));
    });
  }

  // ---- 列表 ----
  function loadSessions() {
    return api('/api/sessions').then(function (data) {
      if (data._status !== 200) { throw new Error('http ' + data._status); }
      sessions = data.sessions || [];
      var next = {};
      var waiting = 0;
      sessions.forEach(function (s) {
        next[key(s)] = s.state;
        if (NEED[s.state]) {
          waiting++;
          if (prevState && !NEED[prevState[key(s)]] && !(current && key(current) === key(s) && !document.hidden)) {
            if (navigator.vibrate) { navigator.vibrate([120, 80, 120]); }
            showBanner(s.name + t(' ', ': ') + STATE_TEXT[s.state], function () { location.hash = '#c/' + s.tool + '/' + s.id; });
          }
        }
      });
      prevState = next;
      document.title = (waiting ? '(' + waiting + ') ' : '') + t('对话', 'Conversations');
      renderList();
      renderChatHead();
    });
  }

  function row(s) {
    var b = el('button', 'row' + (NEED[s.state] ? ' need' : ''));
    b.type = 'button';
    b.appendChild(el('span', 'dot ' + s.state));
    var body = el('div', 'body');
    var l1 = el('div', 'l1');
    l1.appendChild(el('span', 'name', s.name));
    l1.appendChild(el('span', 'time', NEED[s.state] ? STATE_TEXT[s.state] : ago(s.mtime)));
    body.appendChild(l1);
    var sub = [s.project, s.pendingTool ? t('要用 ', 'Wants to use ') + s.pendingTool : s.preview].filter(Boolean).join(' · ');
    if (sub) { body.appendChild(el('div', 'l2', sub)); }
    b.appendChild(body);
    b.onclick = function () { location.hash = '#c/' + s.tool + '/' + s.id; };
    return b;
  }

  function renderList(force) {
    var rank = { blocked: 0, waiting: 0, working: 1, idle: 2 };
    var active = [], named = [], recent = [];
    sessions.forEach(function (s) {
      if (s.here || s.state !== 'idle') { active.push(s); } else if (s.named) { named.push(s); } else if (recent.length < 30) { recent.push(s); }
    });
    active.sort(function (a, b) { return rank[a.state] - rank[b.state] || b.mtime - a.mtime; });
    var groups = [[t('进行中', 'Active'), active], [t('收藏', 'Named'), named], [t('最近', 'Recent'), recent]];
    // 内容没变就不重画；手指按着的时候也不重画，免得这一下点空
    var sig = JSON.stringify(groups.map(function (g) {
      return g[1].map(function (s) { return [s.id, s.tool, s.name, s.project, s.state, s.preview, s.pendingTool, NEED[s.state] ? '' : ago(s.mtime)]; });
    })) + (prevState ? '' : '?');
    if (!force && sig === listSig) { return; }
    if (touching) { listDirty = true; return; }
    listSig = sig;
    listDirty = false;
    var box = $('rows');
    var top = box.scrollTop;
    box.textContent = '';
    groups.forEach(function (g) {
      if (!g[1].length) { return; }
      var h = el('h2', '', g[0]);
      h.appendChild(el('span', '', String(g[1].length)));
      box.appendChild(h);
      g[1].forEach(function (s) { box.appendChild(row(s)); });
    });
    if (!sessions.length) {
      var empty = el('div', 'empty');
      if (prevState) {
        empty.appendChild(el('div', 'big', t('还没有对话', 'No conversations yet')));
        empty.appendChild(el('div', '', t('在电脑上开始一段对话，这里就会出现', 'Start a conversation on your computer and it will show up here')));
      } else {
        empty.textContent = t('正在加载', 'Loading');
      }
      box.appendChild(empty);
    }
    if (!$('list').hidden) { box.scrollTop = top; }
  }

  // ---- 对话 ----
  function inline(parent, text) {
    // 只认 `代码` 和 **加粗**
    var re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
    var last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) { parent.appendChild(document.createTextNode(text.slice(last, m.index))); }
      parent.appendChild(m[1] != null ? el('code', '', m[1]) : el('strong', '', m[2]));
      last = re.lastIndex;
    }
    if (last < text.length) { parent.appendChild(document.createTextNode(text.slice(last))); }
  }

  function markdown(parent, text) {
    var lines = String(text || '').replace(/\r/g, '').split('\n');
    var para = [], list = null, code = null;
    var flush = function () {
      if (para.length) { var p = el('p'); inline(p, para.join('\n')); parent.appendChild(p); para = []; }
    };
    var block = function () { var pre = el('pre'); pre.appendChild(el('code', '', code.join('\n'))); parent.appendChild(pre); code = null; };
    lines.forEach(function (line) {
      if (code) {
        if (/^\s*```/.test(line)) { block(); } else { code.push(line); }
        return;
      }
      if (/^\s*```/.test(line)) { flush(); list = null; code = []; return; }
      var li = /^\s*([-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
      if (li) {
        flush();
        var tag = li[2] ? 'OL' : 'UL';
        if (!list || list.tagName !== tag) {
          list = el(tag.toLowerCase());
          if (li[2]) { list.start = Number(li[2]); } // 中间隔了空行的编号接着数，不从 1 重来
          parent.appendChild(list);
        }
        var item = el('li'); inline(item, li[3]); list.appendChild(item);
        return;
      }
      if (!line.trim()) { flush(); return; } // 空行不结束列表，下一行不是列表项才结束
      list = null;
      var h = /^#{1,6}\s+(.*)$/.exec(line);
      if (h) { flush(); var hp = el('p', 'h'); inline(hp, h[1]); parent.appendChild(hp); return; }
      para.push(line);
    });
    if (code) { block(); }
    flush();
  }

  function msgNode(m) {
    var d = el('div', 'msg ' + m.role);
    if (m.role === 'user') {
      d.appendChild(el('div', 'bubble', m.text));
    } else if (m.role === 'tool') {
      var tool = m.tool || { name: t('工具', 'Tool'), summary: m.text };
      var bad = tool.ok === false;
      if (bad) { d.className += ' bad'; }
      d.appendChild(icon(bad ? 'bad' : toolIcon(String(tool.name || ''))));
      d.appendChild(el('span', 'tn', tool.name + (bad ? t(' 失败', ' failed') : '')));
      d.appendChild(el('span', 'ts', tool.summary || ''));
      d.appendChild(icon('chev', 'chev'));
      d.setAttribute('role', 'button');
      d.setAttribute('aria-expanded', 'false');
      d.onclick = function () { d.setAttribute('aria-expanded', String(d.classList.toggle('open'))); };
    } else {
      markdown(d, m.text);
    }
    return d;
  }

  function toBottom() { var box = $('msgs'); box.scrollTop = box.scrollHeight; }

  function addMessages(list, prepend) {
    var box = $('msgs');
    var oldHeight = box.scrollHeight;
    var frag = document.createDocumentFragment();
    (list || []).forEach(function (m) {
      if (chat.ids[m.id]) { return; }
      chat.ids[m.id] = 1;
      frag.appendChild(msgNode(m));
    });
    if (prepend) {
      var more = box.querySelector('.more');
      box.insertBefore(frag, more ? more.nextSibling : box.firstChild);
      box.scrollTop += box.scrollHeight - oldHeight;
    } else {
      var pinned = stick; // 只有本来就在最底部才跟着滚
      box.appendChild(frag);
      if (pinned) { toBottom(); }
    }
  }

  function setMore() {
    var box = $('msgs');
    var more = box.querySelector('.more');
    if (chat.before > 0 && !more) {
      more = el('button', 'more', t('看更早的', 'Show earlier'));
      more.type = 'button';
      more.onclick = loadOlder;
      box.insertBefore(more, box.firstChild);
    } else if (!(chat.before > 0) && more) {
      more.remove();
    }
  }

  function chatUrl(extra) {
    return '/api/chat?id=' + encodeURIComponent(current.id) + '&tool=' + current.tool + (extra || '');
  }

  function loadChat() {
    if (!current) { return Promise.resolve(); }
    var mine = chat;
    var first = !mine.loaded || mine.size == null;
    return api(chatUrl(first ? '' : '&after=' + mine.size)).then(function (page) {
      if (chat !== mine) { return; }
      if (page._status >= 500) { throw new Error('http ' + page._status); }
      if (page._status !== 200) { return; }
      if (first) { mine.before = page.before || 0; }
      mine.size = page.size;
      addMessages(page.messages);
      if (first) { mine.loaded = true; setMore(); stick = true; toBottom(); }
    });
  }

  function loadOlder() {
    var mine = chat;
    var more = $('msgs').querySelector('.more');
    if (more) { more.disabled = true; }
    api(chatUrl('&before=' + mine.before)).then(function (page) {
      if (chat !== mine || page._status !== 200) { return; }
      mine.before = page.before || 0;
      addMessages(page.messages, true);
      setMore();
    }).catch(noop).then(function () { if (more) { more.disabled = false; } });
  }

  function renderChatHead() {
    if (!current) { return; }
    var s = sessions.filter(function (x) { return key(x) === key(current); })[0];
    $('chatName').textContent = s ? s.name : t('对话', 'Conversation');
    var sub = $('chatState');
    sub.textContent = '';
    if (s) {
      sub.appendChild(el('span', 'dot ' + s.state));
      sub.appendChild(document.createTextNode([STATE_TEXT[s.state], s.project].filter(Boolean).join(' · ')));
    }
    var here = !!(s && s.here);
    var pinned = stick;
    var shown = here && $('composer').hidden;
    $('composer').hidden = !here;
    $('closed').hidden = here || !prevState; // 列表还没加载完时两个都不显示
    if (shown) { grow(); }
    if (pinned) { toBottom(); }
  }

  function send() {
    var input = $('input');
    var text = input.value.trim();
    if (!text || !current || sending || dead) { return; }
    var mine = current;
    sending = true;
    $('send').disabled = true;
    api('/api/send', { id: mine.id, tool: mine.tool, text: text }).then(function (r) {
      var same = current && key(current) === key(mine);
      if (r.ok) {
        delete drafts[key(mine)];
        if (same) { clearChips(); input.value = ''; stick = true; }
        poll();
      } else if (r._status === 409) {
        showBanner(t('这段对话没有在电脑上打开', 'This conversation is not open on your computer'));
        lastList = 0;
        poll();
      } else {
        showBanner(t('没有发出去，再试一次', 'Not sent. Try again'));
      }
    }).catch(function () { showBanner(t('没有发出去，再试一次', 'Not sent. Try again')); }).then(function () { sending = false; grow(); });
  }

  function grow() {
    var input = $('input');
    var pinned = stick;
    input.style.height = 'auto';
    // 输入框还没显示时量不到高度，先不定高，等显示出来再量
    input.style.height = input.scrollHeight ? Math.min(input.scrollHeight, 154) + 'px' : '';
    $('send').disabled = sending || !input.value.trim();
    input.placeholder = $('chips').children.length ? t('写一句话，和图片一起发', 'Add a message to send with the images') : t('输入回复', 'Reply');
    if (pinned) { toBottom(); }
  }

  // ---- 图片 ----
  function clearChips() {
    var box = $('chips');
    Array.prototype.forEach.call(box.querySelectorAll('img'), function (i) { URL.revokeObjectURL(i.src); });
    box.textContent = '';
    box.hidden = true;
  }

  function upload(files) {
    if (!current || dead) { return; }
    var mine = current;
    var room = 4 - $('chips').children.length;
    if (files.length > room) { showBanner(t('一次最多发 4 张图片', 'Up to 4 images at a time')); }
    // 一张传完再传下一张，电脑输入框里的路径顺序才对
    var chain = Promise.resolve();
    Array.prototype.slice.call(files, 0, Math.max(0, room)).forEach(function (f) {
      var type = f.type === 'image/jpg' ? 'image/jpeg' : f.type;
      if (['image/png', 'image/jpeg', 'image/webp', 'image/heic'].indexOf(type) < 0) { showBanner(t('只能发 PNG、JPG、WebP、HEIC 图片', 'Only PNG, JPG, WebP and HEIC images can be sent')); return; }
      if (f.size > 12 * 1024 * 1024) { showBanner(t('图片超过 12 MB，发不了', 'The image is over 12 MB and cannot be sent')); return; }
      var img = el('img', 'busy');
      img.alt = t('正在传到电脑的图片', 'Image being sent to your computer');
      img.src = URL.createObjectURL(f);
      $('chips').appendChild(img);
      $('chips').hidden = false;
      chain = chain.then(function () {
        return fetch('/api/image?id=' + encodeURIComponent(mine.id) + '&tool=' + mine.tool, {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': type }, body: f,
        }).then(function (r) {
          if (r.status === 401) { kill(); }
          return r.ok ? r.json() : Promise.reject(new Error(String(r.status)));
        }).then(function (j) {
          img.className = '';
          img.alt = t('已传到电脑的图片', 'Image sent to your computer');
          if (!j.typed) { showBanner(t('已存到电脑，但这段对话没有打开', 'Saved to your computer, but this conversation is not open')); }
        }).catch(function () {
          URL.revokeObjectURL(img.src);
          img.remove();
          $('chips').hidden = !$('chips').children.length;
          showBanner(t('图片没有传上去，再试一次', 'The image was not uploaded. Try again'));
          grow();
        });
      });
    });
    grow();
  }

  // ---- 切换画面 ----
  function route() {
    var m = /^#c\/(claude|codex)\/([A-Za-z0-9._-]+)$/.exec(location.hash);
    var input = $('input');
    if (current) { drafts[key(current)] = input.value; } // 每段对话各留各的草稿，不会带到别的对话里
    if (!$('list').hidden) { listTop = $('rows').scrollTop; }
    current = m ? { tool: m[1], id: m[2] } : null;
    $('list').hidden = !!current;
    $('chat').hidden = !current;
    chat = { size: undefined, before: 0, ids: {}, loaded: false };
    $('msgs').textContent = '';
    clearChips();
    if (current) {
      stick = true;
      input.value = drafts[key(current)] || '';
      $('resume').disabled = false;
      renderChatHead();
      grow();
    } else {
      input.blur();
      if (listDirty) { renderList(true); }
      $('rows').scrollTop = listTop;
    }
    poll();
  }

  // 页面高度平时由 CSS 的 100dvh 决定。只有键盘盖在页面上、页面高度却没变的时候（iOS Safari），
  // 才按能看到的区域定高度，输入框才不会被挡住。双指放大时不改。
  var vv = window.visualViewport;
  function fit() {
    var root = document.documentElement;
    var covered = !!vv && Math.abs(vv.scale - 1) < 0.01 && vv.height < window.innerHeight - 1;
    if (covered) {
      root.style.setProperty('--vvh', vv.height + 'px');
      if (window.scrollY || vv.offsetTop) { window.scrollTo(0, 0); }
    }
    root.classList.toggle('vv', covered);
    if (stick && current) { toBottom(); }
  }
  if (vv) { vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); }
  window.addEventListener('resize', fit);
  fit();

  $('back').onclick = function () { location.hash = ''; };
  $('refresh').onclick = function () {
    var b = $('refresh');
    if (b.classList.contains('spin')) { return; }
    b.classList.add('spin');
    var done = function () { setTimeout(function () { b.classList.remove('spin'); }, 400); };
    loadSessions().then(function () {
      fails = 0;
      setOffline(false);
      lastList = Date.now();
      if (!inFlight && !document.hidden) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, current ? CHAT_MS : LIST_MS); }
    }, function () { if (!dead) { setOffline(true); } }).then(done);
  };
  $('send').onclick = send;
  // 点发送时不让输入框失去焦点，键盘不收起
  $('send').addEventListener('pointerdown', function (e) { e.preventDefault(); });
  $('pick').onclick = function () { $('file').click(); };
  $('file').onchange = function () { upload($('file').files); $('file').value = ''; };
  $('input').addEventListener('input', grow);
  $('input').addEventListener('compositionstart', function () { composing = true; });
  $('input').addEventListener('compositionend', function () { composing = false; });
  $('input').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.keyCode !== 13) { return; }
    // 输入法选字时的回车不发送（Safari 选字结束后那一下回车的 keyCode 是 229）
    if (e.shiftKey || e.isComposing || composing || e.keyCode === 229) { return; }
    e.preventDefault();
    send();
  });
  $('msgs').addEventListener('scroll', function () {
    var box = $('msgs');
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  }, { passive: true });
  $('rows').addEventListener('touchstart', function () { touching = true; }, { passive: true });
  var touchEnd = function () {
    touching = false;
    if (listDirty) { setTimeout(function () { if (!touching && listDirty) { renderList(true); } }, 350); }
  };
  $('rows').addEventListener('touchend', touchEnd, { passive: true });
  $('rows').addEventListener('touchcancel', touchEnd, { passive: true });
  $('resume').onclick = function () {
    if (!current) { return; }
    $('resume').disabled = true;
    api('/api/resume', { id: current.id, tool: current.tool }).then(function (r) {
      if (!r.ok) { throw new Error('resume'); }
      showBanner(t('已经让电脑打开这段对话，稍等几秒', 'Opening this conversation on your computer. Wait a few seconds'));
      fastUntil = Date.now() + 20000;
      poll();
      setTimeout(function () { $('resume').disabled = false; }, 6000);
    }).catch(function () { $('resume').disabled = false; showBanner(t('没有发出去，再试一次', 'Not sent. Try again')); });
  };
  window.addEventListener('hashchange', route);
  window.addEventListener('online', poll);
  window.addEventListener('pageshow', function (e) { if (e.persisted) { poll(); } });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearTimeout(pollTimer); } else { poll(); }
  });

  renderList(true);
  route();
})();
