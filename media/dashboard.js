// 对话总览 webview（整个侧栏）。结构和观感参考 Orca agent IDE 的左侧栏（stablyai/orca，MIT），代码为本项目自行实现。
// 列表按“看员工”的方式排：等你处理、正在干活、员工（每人名下有多个对话）、临时对话（不属于任何员工）。
(function () {
  'use strict';
  const EN = !document.documentElement.lang.toLowerCase().startsWith('zh');
  const t = (zh, en) => EN ? en : zh;
  const nConv = (n) => t(n + ' 个对话', n + (n === 1 ? ' conversation' : ' conversations'));
  const showMore = (n) => t(`显示更多 (${n})`, `Show more (${n})`);
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  const ui = { q: saved.q || '', tool: saved.tool || 'all', view: saved.view === 'proj' ? 'proj' : 'staff', collapsed: saved.collapsed || {}, open: saved.open || {}, shown: {} };
  let data = null;
  let menuFor = null; // 当前打开的菜单：{ kind: 'new' }、{ kind: 'row', id, tool, named, staffed } 或 { kind: 'staff', staffId }
  const FIRST = 6, SUB_FIRST = 3, PJ_FIRST = 5, UN_FIRST = 8, UN = '\u0000un', PAGE = 20, OPEN_PROJECTS = 5, FAV_FIRST = 8, FAV = '\u0000fav';
  const STATE_TEXT = { working: t('正在干活', 'Working'), waiting: t('等你回复', 'Waiting for you'), blocked: t('等你授权', 'Needs approval') };
  const BADGE = { waiting: t('等你', 'Reply'), blocked: t('授权', 'Approve') };
  // 英文标签比中文宽：窄栏里员工那一行放不下，状态改由头像上的点和第二行说明
  const tight = window.matchMedia('(max-width: 279px)');
  const TOOL_LABEL = { claude: 'Claude', codex: 'Codex' };
  // 直接回复：key 是窄栏里展开的那一行，drafts 是还没发出的字，sent 是刚发出、要显示“已发出”的行
  const reply = { key: '', drafts: {}, sent: {} };
  // 员工：有岗位说明、记忆、固定的工具和文件夹，名下有多个对话。宿主没给 data.staff 时按旧办法（起过名的对话）显示。
  let staffMode = false, staffMap = new Map(), bySession = new Map();
  const empOf = (s) => (staffMode && (staffMap.get(s.staffId) || bySession.get(s.id))) || null;
  // 就地派活：key 是展开派活框的员工，drafts 是还没派出的字，sent 是刚派出、要显示“已派出”的员工
  const job = { key: '', drafts: {}, sent: {} };
  // 项目：和员工分开。一个对话最多属于一个项目；没归到项目的按文件夹名分组。
  let projMap = new Map(), projBySession = new Map(), projList = [];
  const pidOf = (s) => (s.projectId && projMap.has(s.projectId) ? s.projectId : projBySession.get(s.id)) || '';
  const pkOf = (s) => { const id = pidOf(s); return id ? 'p:' + id : 'f:' + (s.project || ''); };
  const pnameOf = (s) => { const id = pidOf(s); return (id && projMap.get(id).name) || s.project || ''; };
  const TOOLS = ['all', 'claude', 'codex'];
  const needsMe = (s) => s.state === 'waiting' || s.state === 'blocked';
  const atWork = (s) => s.state === 'working';
  const rank = (s) => (s.state === 'blocked' ? 0 : 1);

  // 内联图标，不依赖图标字体
  const PATHS = {
    search: 'M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    add: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
    chevron: 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z',
    personAdd: 'M15 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
    personOff: 'M14 8c0-2.21-1.79-4-4-4S6 5.79 6 8s1.79 4 4 4 4-1.79 4-4zm3 2v2h6v-2h-6zM2 18v2h16v-2c0-2.66-5.33-4-8-4s-8 1.34-8 4z',
    reply: 'M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z',
    bolt: 'M12 2.5s-5 4.03-5 10.5c0 1.5.3 2.9.8 4.1L5 20v2l4.2-1.7c.9.45 1.8.7 2.8.7s1.9-.25 2.8-.7L19 22v-2l-2.8-2.9c.5-1.2.8-2.6.8-4.1 0-6.47-5-10.5-5-10.5zm0 9.5a2 2 0 1 1 0-4 2 2 0 0 1 0 4z',
    rocket: 'M12 2.5s-5 4.03-5 10.5c0 1.5.3 2.9.8 4.1L5 20v2l4.2-1.7c.9.45 1.8.7 2.8.7s1.9-.25 2.8-.7L19 22v-2l-2.8-2.9c.5-1.2.8-2.6.8-4.1 0-6.47-5-10.5-5-10.5zm0 9.5a2 2 0 1 1 0-4 2 2 0 0 1 0 4z',
    send: 'M2.01 21 23 12 2.01 3 2 10l15 2-15 2z',
    refresh: 'M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
  };
  const icon = (name) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name]}"/></svg>`;
  // 工具标记：Claude 是 8 条射线，Codex 是六边形环
  const GLYPH = {
    claude: '<svg class="gl" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1v10M1 6h10M2.5 2.5l7 7M9.5 2.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    codex: '<svg class="gl" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.2 10.2 3.6v4.8L6 10.8 1.8 8.4V3.6z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><circle cx="6" cy="6" r="1.4" fill="currentColor"/></svg>',
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (id) => document.getElementById(id);
  const post = (a) => vscode.postMessage(a);
  const save = () => vscode.setState({ q: ui.q, tool: ui.tool, view: ui.view, collapsed: ui.collapsed, open: ui.open });
  // 头像上的字：名字里第一个字母或汉字
  const mono = (s) => (Array.from(String(s || '').replace(/^[^\p{L}\p{N}]+/u, ''))[0] || '?').toUpperCase();
  const skey = (ref) => ref.tool + ':' + ref.id;

  function relTime(ts) {
    const m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return t('刚刚', 'now');
    if (m < 60) return m + t(' 分', 'm');
    if (m < 1440) return Math.floor(m / 60) + t(' 时', 'h');
    if (m < 43200) return Math.floor(m / 1440) + t(' 天', 'd');
    const dt = new Date(ts);
    return (dt.getMonth() + 1) + '/' + dt.getDate();
  }
  function resetText(ts) {
    if (!ts) return '';
    const m = Math.floor((ts - Date.now()) / 60000);
    if (m <= 0) return t('即将重置', 'resets soon');
    const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    if (d > 0) return t(`还有 ${d} 天 ${h} 小时重置`, `resets in ${d}d ${h}h`);
    if (h > 0) return t(`还有 ${h} 小时 ${mm} 分重置`, `resets in ${h}h ${mm}m`);
    return t(`还有 ${mm} 分重置`, `resets in ${mm}m`);
  }

  // ---------- 骨架，只建一次 ----------
  $('app').innerHTML = `
    <header class="top">
      <div class="r1">
        <label class="search">${icon('search')}<input id="q" type="text" placeholder="${t('搜索', 'Search')}" spellcheck="false" autocomplete="off" aria-label="${t('搜索对话', 'Search conversations')}"></label>
        <button class="ibtn plus" data-act="new-auto" title="${t('新对话（自动模式，跳过授权）', 'New conversation (Auto mode, skips approvals)')}" aria-label="${t('新对话（自动模式）', 'New conversation (Auto mode)')}">${icon('rocket')}</button>
        <button class="ibtn plus" data-act="new" id="plus" title="${t('新对话（右键或长按选择方式）', 'New conversation (right-click or hold for options)')}" aria-label="${t('新对话', 'New conversation')}">${icon('add')}</button>
      </div>
      <div class="r2">
        <button class="tab" data-act="view" data-view="staff">${t('员工', 'Agents')}</button>
        <button class="tab" data-act="view" data-view="proj">${t('项目', 'Projects')}</button>
        <button class="tf" id="tf" data-act="tool-cycle" title="${t('只看某个工具', 'Filter by tool')}"></button>
        <button class="ibtn sm" data-act="refresh" title="${t('刷新', 'Refresh')}" aria-label="${t('刷新', 'Refresh')}">${icon('refresh')}</button>
      </div>
    </header>
    <main id="main">
      <p class="empty" id="calm" hidden>${t('现在没有员工在干活。点右上角的加号派一个活。', 'No agents are working. Click + at the top right to assign work.')}</p>
      <section class="col is-empty" id="col-need"><h2>${t('等你处理', 'Needs you')}<span id="c-need"></span></h2><div class="list live" id="l-need"></div><p class="none" id="n-need"></p></section>
      <section class="col is-empty" id="col-work"><h2>${t('正在干活', 'Working')}<span id="c-work"></span></h2><div class="list live" id="l-work"></div><p class="none" id="n-work"></p></section>
      <section class="col" id="col-rest">
        <div id="v-staff">
        <h2 id="h-fav" class="fold" data-act="fav-toggle" role="button" tabindex="0">${t('员工', 'Agents')}<span id="c-fav"></span>${icon('chevron')}</h2><div class="list" id="l-fav"></div>
        <button class="more" id="more-fav" data-act="fav-more" hidden></button>
        <div id="no-staff" hidden><p class="hint">${t('还没有员工。新建一个，写清它负责什么。', 'No agents yet. Create one and describe its role.')}</p><button class="tbtn" data-act="staff-new">${t('新建员工', 'New agent')}</button></div>
        <h2 id="h-temp">${t('临时对话', 'Unassigned')}<span id="c-temp"></span></h2>
        <div id="l-proj"></div>
        <div class="list" id="l-un"></div><button class="more" id="more-un" data-act="un-more" hidden></button>
        </div>
        <div id="v-proj" hidden>
          <h2 id="h-pj">${t('项目', 'Projects')}<span id="c-pj"></span></h2><div class="list" id="l-pj"></div>
          <h2 id="h-pf">${t('按文件夹', 'By folder')}<span id="c-pf"></span></h2><div class="list" id="l-pf"></div>
        </div>
        <p class="empty" id="empty" hidden></p>
      </section>
    </main>
    <footer id="usage" data-act="usage" hidden></footer>
    <div class="menu" id="menu" role="menu" hidden></div>`;
  const input = $('q');
  input.value = ui.q;

  // ---------- 按 key 复用节点，只改有变化的部分 ----------
  function sync(parent, items, make, update) {
    const old = new Map();
    for (const el of Array.from(parent.children)) old.set(el.dataset.key, el);
    const active = document.activeElement;
    items.forEach((it, i) => {
      let el = old.get(it.key);
      if (el) old.delete(it.key); else { el = make(it); el.dataset.key = it.key; }
      update(el, it);
      if (parent.children[i] === el) return;
      if (el.parentNode === parent && active && el.contains(active)) {
        // 正在打字的那一行不能从页面上摘下来（会丢光标和输入法状态），改成把挡在前面的行挪到它后面
        while (parent.children[i] !== el) parent.insertBefore(parent.children[i], el.nextSibling);
      } else parent.insertBefore(el, parent.children[i] || null);
    });
    for (const el of old.values()) el.remove();
  }

  // 第二行：这个员工现在的情况
  function subText(s, kind) {
    const said = s.said || s.preview || '';
    if (kind === 'w') return s.doing || said || STATE_TEXT.working;
    if (kind === 'n') {
      return s.state === 'blocked' ? STATE_TEXT.blocked + (s.pendingTool ? t('：', ': ') + s.pendingTool : '')
        : STATE_TEXT.waiting + (said ? ' · ' + said : '');
    }
    if (kind === 'f') return (s.project || '') + (said ? ' · ' + said : '');
    return '';
  }

  function l1Html(s, kind, canReply, emp) {
    const st = STATE_TEXT[s.state] ? s.state : '';
    const own = s.name || s.title || t('未命名对话', 'Untitled conversation');
    const conv = kind === 'c' || kind === 'p';
    // 等你处理、正在干活里：第一行写“员工 · 项目”，这次的活写在第二行
    const live = kind === 'n' || kind === 'w';
    const name = (live && liveName(s, emp)) || own;
    const ts = Number(s.mtime) || 0;
    const under = staffMode ? !!emp : !!s.named;
    const act = staffMode ? (emp ? 'detach' : 'attach') : (s.named ? 'unname' : 'name');
    const word = staffMode ? (emp ? t('从这个员工名下移出', 'Remove from this agent') : t('交给一个员工…', 'Assign to an agent…')) : (s.named ? t('移出员工', 'Remove from agents') : t('设为员工（起名）', 'Make an agent (name it)'));
    const lead = conv ? (st ? `<span class="tg"><i class="dot ${st}"></i></span>` : '')
      : kind === 'r' ? `<span class="tg">${GLYPH[s.tool] || ''}</span>`
      : `<span class="ava">${esc(mono(name))}${st ? `<i class="ind"><i class="dot ${st}"></i></i>` : ''}</span>`;
    return lead
      + `<span class="title${s.unread ? ' u' : st ? ' b' : ''}">${esc(name)}</span>`
      + (kind === 'p' && emp ? `<span class="en">${esc(emp.name || '')}</span>` : '')
      + (BADGE[st] ? `<span class="badge">${BADGE[st]}</span>` : '')
      + `<span class="meta"><span class="t" data-ts="${ts}">${ts ? relTime(ts) : ''}</span><span class="acts"><button class="ibtn sm" data-act="${act}" title="${word}" aria-label="${word}">${icon(under ? 'personOff' : 'personAdd')}</button></span></span>`
      + (canReply ? `<button class="ibtn sm rb" data-act="reply" title="${t('直接回复', 'Reply here')}" aria-label="${t('直接回复', 'Reply here')}">${icon('reply')}</button>` : '')
      + `<button class="ibtn sm go" data-act="auto" title="${t('自动模式恢复（跳过授权）', 'Resume in Auto mode (skips approvals)')}" aria-label="${t('自动模式恢复', 'Resume in Auto mode')}">${icon('rocket')}</button>`;
  }

  function liveName(s, emp) {
    return [emp && emp.name, pnameOf(s)].filter(Boolean).join(' · ');
  }
  function makeRow() {
    const el = document.createElement('div');
    el.className = 'row';
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.innerHTML = '<div class="l1"></div><div class="l2"></div>';
    return el;
  }
  function makeReplyBox(sk) {
    const box = document.createElement('div');
    box.className = 'reply';
    const inp = document.createElement('input');
    inp.className = 'rin';
    inp.type = 'text';
    inp.placeholder = t('回一句，按回车发出', 'Reply, Enter to send');
    inp.spellcheck = false;
    inp.autocomplete = 'off';
    inp.setAttribute('aria-label', t('直接回复', 'Reply here'));
    inp.value = reply.drafts[sk] || '';
    box.appendChild(inp);
    return box;
  }
  let current = '';
  // 一行分三块：第一行、第二行、回复框。数据变了只重写前两块，回复框和里面的字一直留着。
  function updateRow(el, it) {
    const s = it.s, kind = it.key[0], sk = skey(s), emp = empOf(s);
    el.classList.toggle('cur', sk === current);
    const canReply = kind === 'n' && s.state === 'waiting' && s.here === true;
    const sig = JSON.stringify([s, !!reply.sent[sk], staffMode, emp && emp.name, pnameOf(s)]);
    if (el._sig !== sig) {
      el._sig = sig;
      el.dataset.id = s.id;
      el.dataset.tool = s.tool;
      el.dataset.named = s.named ? '1' : '';
      el.dataset.sid = emp ? emp.id : '';
      el.title = (TOOL_LABEL[s.tool] || s.tool) + ' · ' + (s.project || '') + (STATE_TEXT[s.state] ? ' · ' + STATE_TEXT[s.state] : '') + (s.cwd ? '\n' + s.cwd : '');
      el.children[0].innerHTML = l1Html(s, kind, canReply, emp);
      const live = kind === 'n' || kind === 'w';
      const pre = live && liveName(s, emp) && (s.name || s.title) ? (s.name || s.title) + ' · ' : '';
      const sub = kind === 'c' || kind === 'p' ? '' : kind !== 'r' && reply.sent[sk] ? t('已发出', 'Sent') : pre + subText(s, kind);
      el.children[1].innerHTML = sub ? `${GLYPH[s.tool] || ''}<span>${esc(sub)}</span>` : '';
    }
    const box = el.children[2];
    if (canReply && !box) el.appendChild(makeReplyBox(sk));
    else if (!canReply && box) box.remove();
    el.classList.toggle('replying', canReply && reply.key === sk);
  }
  const keyed = (list, kind) => list.map((s) => ({ key: kind + ':' + s.tool + ':' + s.id, s }));

  // ---------- 员工 ----------
  function staffItems(list, q) {
    const out = [];
    for (const e of staffMap.values()) {
      const convs = list.filter((s) => empOf(s) === e).sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      const nameHit = q && String(e.name || '').toLowerCase().includes(q);
      if (q ? !convs.length && !nameHit : ui.tool !== 'all' && !convs.length && e.tool !== ui.tool) continue;
      const need = convs.filter(needsMe).sort((a, b) => rank(a) - rank(b))[0];
      const work = convs.find(atWork);
      const newest = convs[0];
      const last = newest && (newest.said || newest.preview || newest.title);
      const np = new Set(convs.map(pkOf)).size;
      out.push({
        key: 'e:' + e.id, e, convs, newest,
        state: need ? need.state : work ? 'working' : '',
        sub: need ? subText(need, 'n') : work ? subText(work, 'w') : newest ? (np > 1 ? t(np + ' 个项目 · ', np + ' projects · ') : '') + t('空闲', 'Idle') + (last ? t(' · 上次：', ' · Last: ') + last : '') : t('还没派过活', 'No work yet'),
        order: need ? 0 : work ? 1 : 2, ts: newest ? Number(newest.mtime) || 0 : 0,
      });
    }
    return out.sort((a, b) => a.order - b.order || b.ts - a.ts);
  }
  // 展开的对话列表里混着三种东西：项目小标题、对话、显示更多
  function makeSub(it) {
    if (it.h) { const el = document.createElement('div'); el.className = 'ph'; el.innerHTML = '<span class="phn"></span><span class="phc"></span>'; return el; }
    if (it.m) { const el = document.createElement('button'); el.className = 'more'; el.dataset.act = 'grp-more'; return el; }
    return makeRow();
  }
  function updateSub(el, it) {
    if (it.h) { el.firstChild.textContent = it.h.name || t('不属于项目', 'No project'); el.lastChild.textContent = String(it.h.count); }
    else if (it.m) { el.dataset.k = it.m.k; el.dataset.first = String(it.m.first); el.textContent = showMore(it.m.left); }
    else updateRow(el, it);
  }
  function grouped(convs, base, first, kind) {
    const groups = new Map();
    for (const s of convs) {
      const pk = pkOf(s);
      if (!groups.has(pk)) groups.set(pk, { name: pnameOf(s), items: [] });
      groups.get(pk).items.push(s);
    }
    const out = [];
    for (const [pk, g] of groups) {
      const k = base + '|' + pk, limit = ui.shown[k] || first;
      out.push({ key: 'h:' + pk, h: { name: g.name, count: g.items.length } });
      out.push(...keyed(g.items.slice(0, limit), kind));
      if (g.items.length > limit) out.push({ key: 'm:' + pk, m: { k, first, left: g.items.length - limit } });
    }
    return out;
  }
  function makeEmp() {
    const el = document.createElement('div');
    el.className = 'emp';
    el.innerHTML = '<div class="row er" tabindex="0" role="button"><div class="l1"></div><div class="l2"></div><div class="job"><select class="jsel" aria-label="' + t('哪个项目', 'Which project') + '" title="' + t('哪个项目', 'Which project') + '"></select><textarea class="jin" rows="2" spellcheck="false" placeholder="' + t('要它做什么？回车派出去，Shift+回车换行', 'Task. Enter to assign, Shift+Enter for new line') + '" aria-label="' + t('给它派活', 'Assign work') + '"></textarea></div></div><div class="list sub"></div>';
    return el;
  }
  // 员工一行分四块：第一行、第二行、派活框、名下的对话。数据变了只重写前两块，派活框和里面的字一直留着。
  function updateEmp(el, it) {
    const e = it.e, row = el.firstChild, n = it.newest, cnt = it.convs.length;
    const open = (!!ui.open[e.id] || !!it.q) && cnt > 0;
    const name = e.name || t('未命名员工', 'Unnamed agent');
    el.dataset.staff = e.id;
    el.dataset.open = open ? '1' : '';
    if (!row.dataset.staff) row.querySelector('.jin').value = job.drafts[e.id] || '';
    // 派活框第一行：哪个项目。先列它做过的项目，再列别的，最后是不属于项目
    const sel = row.querySelector('.jsel');
    const mine = [];
    for (const s of it.convs) { const id = pidOf(s); if (id && !mine.includes(id)) mine.push(id); }
    const ids = mine.concat(projList.map((p) => p.id).filter((id) => !mine.includes(id)));
    const osig = JSON.stringify(ids.map((id) => [id, projMap.get(id).name]));
    sel.hidden = ids.length === 0;
    if (sel._sig !== osig) {
      const keep = sel._sig === undefined ? (mine[0] || '') : sel.value;
      sel._sig = osig;
      sel.innerHTML = ids.map((id) => `<option value="${esc(id)}">${esc(projMap.get(id).name || t('未命名项目', 'Unnamed project'))}</option>`).join('') + '<option value="">' + t('不属于项目', 'No project') + '</option>';
      sel.value = ids.includes(keep) ? keep : '';
    }
    const sig = JSON.stringify([name, e.tool, e.project, e.cwd, it.state, it.sub, cnt, it.ts, n && n.id, n && n.tool, !!job.sent[e.id], open, EN && tight.matches]);
    if (row._sig !== sig) {
      row._sig = sig;
      row.dataset.staff = e.id;
      row.dataset.id = n ? n.id : '';
      row.dataset.tool = n ? n.tool : '';
      row.title = name + ' · ' + (TOOL_LABEL[e.tool] || e.tool || '') + (cnt ? ' · ' + nConv(cnt) : '') + (e.cwd ? '\n' + e.cwd : '');
      row.children[0].innerHTML = `<span class="ava">${esc(mono(name))}${it.state ? `<i class="ind"><i class="dot ${it.state}"></i></i>` : ''}</span>`
        + `<span class="title b">${esc(name)}</span>`
        + (BADGE[it.state] && !(EN && tight.matches) ? `<span class="badge">${BADGE[it.state]}</span>` : '')
        + (cnt ? `<button class="cnt" data-act="emp-toggle" aria-expanded="${open}" title="${open ? t('收起它的对话', 'Hide its conversations') : t('看它的 ', 'Show its ') + nConv(cnt)}" aria-label="${nConv(cnt)}">${cnt}${icon('chevron')}</button>` : '')
        + (it.ts ? `<span class="t" data-ts="${it.ts}">${relTime(it.ts)}</span>` : '')
        + `<button class="ibtn sm jb" data-act="job" title="${t('给它派活', 'Assign work')}" aria-label="${t('给它派活', 'Assign work')}">${icon('send')}</button>`
        + (n ? `<button class="ibtn sm go" data-act="auto" title="${t('自动模式恢复它最近的对话（跳过授权）', 'Resume its latest conversation in Auto mode (skips approvals)')}" aria-label="${t('自动模式恢复最近的对话', 'Resume latest conversation in Auto mode')}">${icon('rocket')}</button>` : '');
      row.children[1].innerHTML = `${GLYPH[e.tool] || ''}<span>${esc(job.sent[e.id] ? t('已派出', 'Assigned') : it.sub)}</span>`;
    }
    row.classList.toggle('jobbing', job.key === e.id);
    sync(el.children[1], open ? grouped(it.convs, 'e:' + e.id, SUB_FIRST, 'c') : [], makeSub, updateSub);
  }

  // ---------- 项目 ----------
  function projItems(list, q) {
    const groups = new Map();
    if (!q && ui.tool === 'all') for (const p of projList) groups.set('p:' + p.id, { pk: 'p:' + p.id, id: p.id, name: p.name || t('未命名项目', 'Unnamed project'), convs: [] });
    for (const s of list) {
      const pk = pkOf(s), id = pidOf(s);
      if (!groups.has(pk)) groups.set(pk, { pk, id, name: pnameOf(s) || t('未知项目', 'Unknown project'), convs: [] });
      groups.get(pk).convs.push(s);
    }
    const out = [];
    for (const g of groups.values()) {
      g.convs.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      const nw = g.convs.filter((s) => s.state === 'waiting').length, nb = g.convs.filter((s) => s.state === 'blocked').length, nk = g.convs.filter(atWork).length;
      const per = new Map();
      let loose = 0;
      for (const s of g.convs) { const e = empOf(s); if (e) per.set(e, (per.get(e) || 0) + 1); else loose++; }
      const who = Array.from(per).sort((a, b) => b[1] - a[1]).map(([e, c]) => (e.name || t('未命名员工', 'Unnamed agent')) + ' ' + c);
      if (loose && who.length) who.push(t('没分配 ', 'Unassigned ') + loose);
      const live = [nb && t(nb + ' 个等你授权', nb + (nb === 1 ? ' needs approval' : ' need approval')), nw && t(nw + ' 个等你回复', nw + ' waiting for you'), nk && t(nk + ' 个正在干活', nk + ' working')].filter(Boolean);
      out.push({
        key: 'j:' + g.pk, g, q,
        state: nb ? 'blocked' : nw ? 'waiting' : nk ? 'working' : '',
        sub: live.length ? live.join(' · ') : who.length ? who.join(' · ') : g.convs.length ? t('还没交给员工', 'No agent yet') : t('还没有对话', 'No conversations yet'),
        ts: g.convs[0] ? Number(g.convs[0].mtime) || 0 : 0,
      });
    }
    return out.sort((a, b) => b.ts - a.ts);
  }
  function makeProj() {
    const el = document.createElement('div');
    el.className = 'emp pj';
    el.innerHTML = '<div class="row er pr" tabindex="0" role="button" data-act="pj-toggle"><div class="l1"></div><div class="l2"></div></div><div class="list sub"></div><button class="more" data-act="grp-more"></button>';
    return el;
  }
  function updateProj(el, it) {
    const g = it.g, row = el.firstChild, cnt = g.convs.length;
    const open = (!!ui.open['P' + g.pk] || !!it.q) && cnt > 0;
    el.dataset.open = open ? '1' : '';
    const sig = JSON.stringify([g.name, g.id, it.state, it.sub, cnt, it.ts, open]);
    if (row._sig !== sig) {
      row._sig = sig;
      row.dataset.pk = g.pk;
      row.dataset.pid = g.id || '';
      row.setAttribute('aria-expanded', String(open));
      row.title = g.name + (cnt ? ' · ' + nConv(cnt) : '');
      row.children[0].innerHTML = `<span class="ava">${esc(mono(g.name))}${it.state ? `<i class="ind"><i class="dot ${it.state}"></i></i>` : ''}</span>`
        + `<span class="title b">${esc(g.name)}</span>`
        + (cnt ? `<span class="cnt">${cnt}${icon('chevron')}</span>` : '')
        + (it.ts ? `<span class="t" data-ts="${it.ts}">${relTime(it.ts)}</span>` : '');
      row.children[1].innerHTML = `<span>${esc(it.sub)}</span>`;
    }
    const k = 'j|' + g.pk, limit = ui.shown[k] || PJ_FIRST;
    sync(el.children[1], open ? keyed(g.convs.slice(0, limit), 'p') : [], makeRow, updateRow);
    const more = el.children[2];
    more.hidden = !open || cnt <= limit;
    more.dataset.k = k;
    more.dataset.first = String(PJ_FIRST);
    more.textContent = showMore(cnt - limit);
  }

  function section(name, count) {
    $('h-' + name).hidden = count === 0;
    $('c-' + name).textContent = count ? String(count) : '';
  }
  // 等你处理、正在干活：窄栏里没有就整段不显示，宽看板里留着这一列并写一句说明
  function column(name, items, kind, noneText) {
    sync($('l-' + name), keyed(items, kind), makeRow, updateRow);
    $('col-' + name).classList.toggle('is-empty', items.length === 0);
    $('c-' + name).textContent = items.length ? String(items.length) : '';
    $('n-' + name).textContent = items.length ? '' : noneText;
  }

  // ---------- 渲染 ----------
  function render() {
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.dataset.view === ui.view);
    $('tf').textContent = (ui.tool === 'all' ? t('全部', 'All') : TOOL_LABEL[ui.tool]) + ' ▾';
    $('tf').classList.toggle('on', ui.tool !== 'all');
    $('v-staff').hidden = ui.view !== 'staff';
    $('v-proj').hidden = ui.view !== 'proj';
    if (!data) return;
    const all = (Array.isArray(data.sessions) ? data.sessions : []).filter((s) => s && s.id && s.tool);
    staffMode = Array.isArray(data.staff);
    staffMap = new Map();
    bySession = new Map();
    for (const e of staffMode ? data.staff : []) {
      if (!e || !e.id) continue;
      staffMap.set(e.id, e);
      for (const sid of e.sessionIds || []) bySession.set(sid, e);
    }
    projMap = new Map();
    projBySession = new Map();
    projList = (Array.isArray(data.projects) ? data.projects : []).filter((p) => p && p.id);
    for (const p of projList) {
      projMap.set(p.id, p);
      for (const sid of p.sessionIds || []) projBySession.set(sid, p.id);
    }
    const q = ui.q.trim().toLowerCase();
    const list = all.filter((s) => (ui.tool === 'all' || s.tool === ui.tool)
      && (!q || [s.name, s.title, s.project, pnameOf(s), (empOf(s) || {}).name].some((v) => v && String(v).toLowerCase().includes(q))));
    const byTime = (a, b) => (b.mtime || 0) - (a.mtime || 0);
    const need = list.filter(needsMe).sort((a, b) => rank(a) - rank(b) || byTime(a, b));
    const work = list.filter(atWork).sort(byTime);
    const idle = list.filter((s) => !needsMe(s) && !atWork(s));
    const favs = staffMode ? staffItems(list, q).map((x) => Object.assign(x, { q })) : idle.filter((s) => s.named).sort(byTime);
    const rest = idle.filter((s) => (staffMode ? !empOf(s) : !s.named)).sort(byTime);
    const here = list.find((s) => s.focused);
    current = here ? skey(here) : '';

    const anyNeed = all.some(needsMe), anyWork = all.some(atWork);
    column('need', need, 'n', anyNeed ? t('没有匹配的对话。', 'No matching conversations.') : t('没有要你处理的事。', 'Nothing needs you right now.'));
    column('work', work, 'w', anyWork ? t('没有匹配的对话。', 'No matching conversations.') : t('现在没有员工在干活。点右上角的加号派一个活。', 'No agents are working. Click + at the top right to assign work.'));
    $('calm').hidden = anyNeed || anyWork || !!q || list.length === 0;

    const favClosed = !q && !!ui.collapsed[FAV];
    const favLimit = ui.shown[FAV] || FAV_FIRST;
    const favShown = favClosed ? [] : q ? favs : favs.slice(0, favLimit);
    if (staffMode) sync($('l-fav'), favShown, makeEmp, updateEmp);
    else sync($('l-fav'), keyed(favShown, 'f'), makeRow, updateRow);
    section('fav', favs.length);
    const noStaff = staffMode && staffMap.size === 0;
    if (noStaff) $('h-fav').hidden = false;
    $('no-staff').hidden = !noStaff || favClosed;
    $('h-fav').dataset.closed = favClosed ? '1' : '';
    $('h-fav').setAttribute('aria-expanded', String(!favClosed));
    const moreFav = $('more-fav');
    moreFav.hidden = favClosed || !!q || favs.length <= favLimit;
    moreFav.textContent = showMore(favs.length - favLimit);

    section('temp', rest.length);
    $('h-temp').firstChild.nodeValue = staffMode ? t('没分配的对话', 'Unassigned') : t('临时对话', 'Unassigned');
    const unLimit = ui.shown[UN] || UN_FIRST;
    sync($('l-un'), staffMode ? keyed(rest.slice(0, unLimit), 'r') : [], makeRow, updateRow);
    $('more-un').hidden = !staffMode || rest.length <= unLimit;
    $('more-un').textContent = showMore(rest.length - unLimit);
    const pjs = ui.view === 'proj' ? projItems(list, q) : [];
    const real = pjs.filter((x) => x.g.id), folders = pjs.filter((x) => !x.g.id);
    sync($('l-pj'), real, makeProj, updateProj);
    sync($('l-pf'), folders, makeProj, updateProj);
    section('pj', real.length);
    section('pf', folders.length);
    const groups = new Map(); // rest 已按时间排序，所以项目顺序就是最近活动顺序
    for (const s of staffMode ? [] : rest) {
      const p = s.project || '';
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(s);
    }
    const gitems = Array.from(groups, ([project, items], i) => ({ key: 'g:' + project, project, items, i }));
    sync($('l-proj'), gitems, () => {
      const el = document.createElement('div');
      el.className = 'proj';
      el.innerHTML = `<button class="phead" data-act="toggle"><i class="av"></i><span class="pname"></span><span class="pcnt"></span>${icon('chevron')}</button><div class="list"></div><button class="more" data-act="more"></button>`;
      return el;
    }, (el, g) => {
      const pref = ui.collapsed[g.project];
      const closed = !q && (pref === undefined ? g.i >= OPEN_PROJECTS : pref);
      const limit = ui.shown[g.project] || FIRST;
      el.dataset.project = g.project;
      el.dataset.closed = closed ? '1' : '';
      el.firstChild.setAttribute('aria-expanded', String(!closed));
      el.querySelector('.av').textContent = mono(g.project);
      el.querySelector('.pname').textContent = g.project || t('未知项目', 'Unknown project');
      el.querySelector('.pcnt').textContent = closed ? String(g.items.length) : '';
      sync(el.querySelector('.list'), closed ? [] : keyed(g.items.slice(0, limit), 'r'), makeRow, updateRow);
      const more = el.querySelector('.more');
      more.hidden = closed || g.items.length <= limit;
      more.textContent = showMore(g.items.length - limit);
    });

    const empty = $('empty');
    empty.hidden = list.length > 0 || (ui.view === 'staff' ? favs.length > 0 : pjs.length > 0);
    empty.textContent = all.length === 0 ? t('还没有对话。点右上角的加号开始第一个。', 'No conversations yet. Click + at the top right to start one.')
      : q ? t('没有匹配的对话。按回车搜索全部对话内容。', 'No matching conversations. Press Enter to search inside all conversations.') : t('这个工具下还没有对话。', 'No conversations for this tool yet.');
    renderUsage();
  }

  // 底部一行用量：每个工具取用得最多的那个窗口
  function renderUsage() {
    const parts = [];
    for (const u of data.usage || []) {
      const ws = (u.windows || []).filter((w) => typeof w.usedPercent === 'number');
      if (!ws.length) continue;
      const pct = Math.round(Math.max(...ws.map((w) => w.usedPercent)));
      const tip = ws.map((w) => `${TOOL_LABEL[u.tool]} ${w.label}${t('：已用 ', ': ')}${Math.round(w.usedPercent)}%${t('', ' used')}${w.resetsAt ? t('，', ', ') + resetText(w.resetsAt) : ''}`).join('\n');
      const lvl = pct >= 95 ? 'blocked' : pct >= 80 ? 'waiting' : '';
      parts.push(`<span class="u${lvl ? ' hot' : ''}" title="${esc(tip)}">${GLYPH[u.tool] || ''}${lvl ? `<i class="dot ${lvl}"></i>` : ''}${pct}%</span>`);
    }
    const foot = $('usage');
    foot.hidden = parts.length === 0;
    const html = '<span class="ul">' + t('用量', 'Usage') + '</span>' + parts.join('');
    if (foot._html !== html) { foot._html = html; foot.innerHTML = html; }
  }

  // 相对时间每 30 秒更新文字，不重新加载数据
  setInterval(() => {
    for (const el of document.querySelectorAll('.t')) {
      const ts = Number(el.dataset.ts);
      if (ts) el.textContent = relTime(ts);
    }
    if (data) { $('usage')._html = ''; renderUsage(); }
  }, 30000);

  // ---------- 菜单 ----------
  function openMenu(target, x, y) {
    menuFor = target;
    const person = !staffMode ? [[target.named ? 'unname' : 'name', target.named ? t('移出员工', 'Remove from agents') : t('设为员工（起名）', 'Make an agent (name it)')], ...(target.named ? [['name', t('改名', 'Rename')]] : [])]
      : [target.staffed ? ['detach', t('从这个员工名下移出', 'Remove from this agent')] : ['attach', t('交给一个员工…', 'Assign to an agent…')]];
    const keep = staffMode ? target.staffed : target.named;
    const items = target.kind === 'proj'
      ? [...(target.projectId ? [['projectRename', t('改名', 'Rename')]] : []), ['projectNew', t('新建项目', 'New project')]]
      : target.kind === 'staff'
      ? [['sr:assign', t('给它派活', 'Assign work')], ['sr:role', t('看岗位说明', 'View role')], ['sr:memory', t('看记忆', 'View memory')], ['sr:settings', t('改设置（工具和文件夹）', 'Settings (tool and folder)')], ['sr:rename', t('改名', 'Rename')], ['sr:remove', t('移除这个员工', 'Remove this agent')]]
      : target.kind === 'new'
      ? [...(staffMode ? [['staff-new', t('新建员工', 'New agent')]] : []), ['new', t('普通', 'Standard')], ['new-auto', t('自动模式', 'Auto mode')], ['new-wt', t('独立工作目录', 'Separate worktree')],
        ['run:claude-sessions.dispatch', t('一次派多个活', 'Assign several jobs')], ['run:claude-sessions.githubTasks', t('从 GitHub 派活', 'Assign from GitHub')],
        ['run:claude-sessions.automations', t('定时派活', 'Scheduled work')], ['run:claude-sessions.mobile.start', t('用手机查看和回复', 'View and reply on phone')]]
      : [['open', t('打开', 'Open')], ['auto', t('自动模式恢复', 'Resume in Auto mode')], ['chat', t('以聊天方式查看', 'View as chat')], ['fork', t('复制一份接着聊（原对话不变）', 'Fork conversation')], ['handoff', target.tool === 'codex' ? t('换 Claude 接着做', 'Continue in Claude') : t('换 Codex 接着做', 'Continue in Codex')], ['handoffBranch', target.tool === 'codex' ? t('换 Claude，在新分支上接着做', 'Continue in Claude on a new branch') : t('换 Codex，在新分支上接着做', 'Continue in Codex on a new branch')], ['happy', t('用 Happy 恢复（手机）', 'Resume with Happy (phone)')],
        ...person, ['projectMove', t('换一个项目…', 'Move to project…')],
        ['copy', t('复制恢复命令', 'Copy resume command')], ['reveal', t('在访达中显示', 'Show in folder')], ...(keep ? [] : [['hide', t('从列表里隐藏', 'Hide from list')]])];
    const menu = $('menu');
    menu.innerHTML = items.map(([a, t]) => `<button data-act="${a}" role="menuitem">${t}</button>`).join('');
    menu.hidden = false;
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + 'px';
  }
  function closeMenu() { menuFor = null; $('menu').hidden = true; }
  function newMenu() { const r = $('plus').getBoundingClientRect(); openMenu({ kind: 'new' }, r.right - 140, r.bottom + 4); }

  function sessionAction(ref, act) {
    if (act === 'auto') post({ type: 'open', auto: true, id: ref.id, tool: ref.tool });
    else post({ type: act, id: ref.id, tool: ref.tool });
  }

  // ---------- 员工那一行 ----------
  function toggleJob(row) {
    const id = row.dataset.staff;
    job.key = job.key === id ? '' : id;
    render();
    const inp = row.querySelector('.jin');
    if (inp && job.key === id) inp.focus();
  }
  // 点员工：打开它最近的对话；一个对话都没有就直接让你派活
  function empAction(row, act) {
    const id = row.dataset.staff;
    if (act === 'emp-toggle') { ui.open[id] = !ui.open[id]; save(); }
    else if (act === 'job' || !row.dataset.id) toggleJob(row);
    else sessionAction(row.dataset, act || 'open');
  }
  function jobKey(ev) {
    const inp = ev.target, row = inp.closest('.row');
    if (!row) return;
    const id = row.dataset.staff;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      job.key = '';
      row.focus();
      render();
    } else if (ev.key === 'Enter' && !ev.shiftKey) {
      if (ev.isComposing || ev.keyCode === 229) return; // 输入法选字时的回车不派
      ev.preventDefault();
      const text = inp.value.trim();
      if (!text) return;
      const sel = row.querySelector('.jsel');
      const projectId = sel && !sel.hidden ? sel.value : '';
      post(projectId ? { type: 'staffAssign', staffId: id, text, projectId } : { type: 'staffAssign', staffId: id, text });
      inp.value = '';
      delete job.drafts[id];
      job.key = '';
      job.sent[id] = true;
      setTimeout(() => { delete job.sent[id]; render(); }, 2000);
      row.focus();
      render();
    }
  }

  // ---------- 直接回复 ----------
  function toggleReply(row) {
    const sk = skey(row.dataset);
    reply.key = reply.key === sk ? '' : sk;
    render();
    const inp = row.querySelector('.rin');
    if (inp && reply.key === sk) inp.focus();
  }
  function replyKey(ev) {
    const inp = ev.target, row = inp.closest('.row');
    if (!row) return;
    const sk = skey(row.dataset);
    if (ev.key === 'Escape') {
      ev.preventDefault();
      reply.key = '';
      row.focus();
      render();
    } else if (ev.key === 'Enter') {
      if (ev.isComposing || ev.keyCode === 229) return; // 输入法选字时的回车不发
      ev.preventDefault();
      const text = inp.value.trim();
      if (!text) return;
      post({ type: 'reply', id: row.dataset.id, tool: row.dataset.tool, text });
      inp.value = '';
      delete reply.drafts[sk];
      reply.key = '';
      reply.sent[sk] = true;
      setTimeout(() => { delete reply.sent[sk]; render(); }, 2000);
      row.focus();
      render();
    }
  }
  document.addEventListener('input', (ev) => {
    const t = ev.target, row = t.closest && t.closest('.row');
    if (!row || !t.classList) return;
    if (t.classList.contains('jin')) job.drafts[row.dataset.staff] = t.value;
    else if (t.classList.contains('rin')) reply.drafts[skey(row.dataset)] = t.value;
  });

  let pressTimer = 0, longPressed = false;
  $('plus').addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    longPressed = false;
    pressTimer = setTimeout(() => { longPressed = true; newMenu(); }, 450);
  });
  for (const n of ['pointerup', 'pointerleave']) $('plus').addEventListener(n, () => clearTimeout(pressTimer));

  document.addEventListener('contextmenu', (ev) => {
    if (ev.target.closest('.reply, .job')) return; // 回复框、派活框里保留系统自带的粘贴菜单
    const row = ev.target.closest('.row');
    if (ev.target.closest('#plus')) { ev.preventDefault(); newMenu(); }
    else if (row && row.dataset.pk) { ev.preventDefault(); openMenu({ kind: 'proj', projectId: row.dataset.pid }, ev.clientX, ev.clientY); }
    else if (row && row.dataset.staff) { ev.preventDefault(); openMenu({ kind: 'staff', staffId: row.dataset.staff }, ev.clientX, ev.clientY); }
    else if (row) { ev.preventDefault(); openMenu({ kind: 'row', id: row.dataset.id, tool: row.dataset.tool, named: !!row.dataset.named, staffed: !!row.dataset.sid }, ev.clientX, ev.clientY); }
  });

  document.addEventListener('click', (ev) => {
    const target = ev.target.closest('[data-act]');
    const act = target && target.dataset.act;
    const row = ev.target.closest('.row');
    if (longPressed && ev.target.closest('#plus')) { longPressed = false; return; }
    if (menuFor) {
      const m = menuFor;
      closeMenu();
      if (target && target.parentNode.id === 'menu') {
        if (act.startsWith('run:')) post({ type: 'run', command: act.slice(4) });
        else if (act === 'staff-new') post({ type: 'staffNew' });
        else if (m.kind === 'proj') post(act === 'projectRename' ? { type: act, projectId: m.projectId } : { type: 'projectNew' });
        else if (m.kind === 'staff') post({ type: 'staffRun', staffId: m.staffId, command: act.slice(3) });
        else if (m.kind === 'new') post({ type: 'new', worktree: act === 'new-wt', auto: act === 'new-auto' });
        else sessionAction(m, act);
      }
      return;
    }
    if (ev.target.closest('.reply, .job')) return; // 点回复框、派活框只是打字，不打开对话
    if (act === 'reply' && row) { toggleReply(row); return; }
    if (act === 'new') post({ type: 'new' });
    else if (act === 'new-auto') post({ type: 'new', auto: true });
    else if (act === 'refresh') post({ type: 'refresh' });
    else if (act === 'usage') post({ type: 'usage' });
    else if (act === 'view') { ui.view = target.dataset.view; save(); }
    else if (act === 'tool-cycle') { ui.tool = TOOLS[(TOOLS.indexOf(ui.tool) + 1) % TOOLS.length]; save(); }
    else if (act === 'un-more') { ui.shown[UN] = (ui.shown[UN] || UN_FIRST) + PAGE; }
    else if (act === 'grp-more') { const k = target.dataset.k; ui.shown[k] = (ui.shown[k] || Number(target.dataset.first)) + PAGE; }
    else if (act === 'pj-toggle') { const k = 'P' + target.dataset.pk; ui.open[k] = !ui.open[k]; save(); }
    else if (act === 'fav-toggle') { ui.collapsed[FAV] = !ui.collapsed[FAV]; save(); }
    else if (act === 'fav-more') { ui.shown[FAV] = (ui.shown[FAV] || FAV_FIRST) + PAGE; }
    else if (act === 'toggle') { const p = target.parentNode; ui.collapsed[p.dataset.project] = !p.dataset.closed; save(); }
    else if (act === 'more') { const p = target.parentNode.dataset.project; ui.shown[p] = (ui.shown[p] || FIRST) + PAGE; }
    else if (act === 'staff-new') post({ type: 'staffNew' });
    else if (row && row.dataset.staff) empAction(row, act);
    else if (row) sessionAction(row.dataset, act || 'open');
    else return;
    render();
  });

  input.addEventListener('input', () => { ui.q = input.value; save(); render(); });

  document.addEventListener('keydown', (ev) => {
    if (ev.target.classList && (ev.target.classList.contains('rin') || ev.target.classList.contains('jin'))) {
      if (ev.key === 'Escape' && menuFor) closeMenu();
      else if (ev.target.classList.contains('jin')) jobKey(ev);
      else replyKey(ev);
      return;
    }
    if (ev.target.tagName === 'SELECT') return;
    const inInput = ev.target === input;
    const rows = Array.from(document.querySelectorAll('.row'));
    const idx = rows.indexOf(document.activeElement);
    if (ev.key === 'Escape') {
      if (menuFor) closeMenu();
      else if (inInput && ui.q) { input.value = ui.q = ''; save(); render(); }
    } else if (ev.key === '/' && !inInput) {
      ev.preventDefault(); input.focus(); input.select();
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (!rows.length) return;
      ev.preventDefault();
      if (ev.key === 'ArrowUp' && idx <= 0) { input.focus(); return; }
      const next = rows[Math.min(rows.length - 1, ev.key === 'ArrowDown' ? idx + 1 : idx - 1)];
      next.focus();
      next.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') {
      if (inInput) {
        if (!ui.q.trim()) return;
        if (rows.length) rows[0].focus(); else post({ type: 'search' });
      } else if (idx >= 0 && ev.target === rows[idx]) {
        ev.preventDefault();
        if (rows[idx].dataset.pk) { const k = 'P' + rows[idx].dataset.pk; ui.open[k] = !ui.open[k]; save(); render(); }
        else if (rows[idx].dataset.staff) empAction(rows[idx], '');
        else sessionAction(rows[idx].dataset, 'open');
      }
    }
  });
  if (EN) tight.addEventListener('change', render);
  window.addEventListener('blur', closeMenu);
  $('main').addEventListener('scroll', closeMenu, true); // 宽看板里滚的是每一列，所以用捕获

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m && m.type === 'data' && m.data) { data = m.data; render(); }
    else if (m && m.type === 'error' && !data) {
      $('empty').hidden = false;
      $('empty').textContent = t('读取对话失败：', 'Could not load conversations: ') + m.message;
    }
  });

  render();
  post({ type: 'ready' });
})();
