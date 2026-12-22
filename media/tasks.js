// 派活页 webview。观感和 dashboard.js 一致；所有动作只发消息，由扩展端校验后执行。
(function () {
  'use strict';
  const EN = !document.documentElement.lang.toLowerCase().startsWith('zh');
  const t = (zh, en) => EN ? en : zh;
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  let data = saved.data || null;
  const draft = saved.draft || {};

  const MAX_TASKS = 8;
  const MAX_CHARS = 20000;
  // 「选择其他文件夹…」这一项的值。文件夹都是绝对路径，不会和它重复。
  const PICK = '::pick';
  // 「新建员工…」这一项的值。
  const NEW = '::new';
  const WAIT_MS = 90000;
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || '');

  // 表单状态。tool / cwd / 勾选为空时，等扩展端给上次的选择。
  const form = {
    text: typeof draft.text === 'string' ? draft.text : '',
    tool: draft.tool === 'claude' || draft.tool === 'codex' ? draft.tool : '',
    // 交给谁：'staff:<员工 id>' 或 'temp:claude' / 'temp:codex'
    who: typeof draft.who === 'string' ? draft.who : '',
    cwd: typeof draft.cwd === 'string' ? draft.cwd : '',
    worktree: typeof draft.worktree === 'boolean' ? draft.worktree : null,
    auto: typeof draft.auto === 'boolean' ? draft.auto : null,
    split: typeof draft.split === 'boolean' ? draft.split : null,
  };
  let extra = [];        // 用「选择其他文件夹…」选出来、列表里还没有的
  let sending = false;
  let pending = null;    // 正在派的这一批：{ split }
  let note = null;       // { ok: boolean, text, items?: [{ task, message }] }
  let sendTimer = 0;
  let noteTimer = 0;
  let composing = false;
  let optSig = '';
  let whoSig = '';
  let newFrom = null;    // 点了「新建员工…」时已有的员工 id，用来认出新建的那个
  let ruler = null;      // 量文字宽度用的画布

  const PATHS = {
    check: 'M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V5h14v14zM17.99 9l-1.41-1.42-6.59 6.59-2.58-2.57-1.42 1.41 4 3.99z',
    clock: 'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z',
    phone: 'M17 1.01 7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z',
    refresh: 'M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    down: 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z',
    tick: 'M9 16.17 4.83 12l-1.41 1.41L9 19 21 7l-1.41-1.41z',
  };
  const icon = (name) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name]}"/></svg>`;
  const GLYPH = {
    claude: '<svg class="gl" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1v10M1 6h10M2.5 2.5l7 7M9.5 2.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    codex: '<svg class="gl" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.2 10.2 3.6v4.8L6 10.8 1.8 8.4V3.6z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><circle cx="6" cy="6" r="1.4" fill="currentColor"/></svg>',
  };
  const TOOL_LABEL = { claude: 'Claude', codex: 'Codex' };
  const WEEK = [t('周日', 'Sun'), t('周一', 'Mon'), t('周二', 'Tue'), t('周三', 'Wed'), t('周四', 'Thu'), t('周五', 'Fri'), t('周六', 'Sat')];
  const GROUP = { staff: t('员工的文件夹', 'Agent folders'), open: t('打开的文件夹', 'Open folders'), tree: t('同一个项目的其他工作目录', 'Other worktrees of this project'), recent: t('最近用过', 'Recent') };
  const CMD = {
    worktrees: 'claude-sessions.manageWorktrees',
    autos: 'claude-sessions.automations',
    usage: 'claude-sessions.showUsage',
  };
  const ACTIONS = [
    { cmd: 'claude-sessions.githubTasks', icon: 'check', title: t('从 GitHub 派活', 'Assign from GitHub'), sub: t('选一个议题或拉取请求，开一个对话去做', 'Pick an issue or PR') },
    { cmd: 'claude-sessions.automations', icon: 'clock', title: t('定时派活', 'Scheduled work'), sub: t('到点自动开一个对话', 'Starts at a set time') },
    { cmd: 'claude-sessions.mobile.start', icon: 'phone', title: t('用手机查看和回复', 'Reply from your phone'), sub: t('手机扫码后看对话、回复、传图', 'Read, reply, send images') },
  ];
  const WT_HINT = t('新建一个分支和文件夹，不影响别的员工正在改的文件', 'Creates a new branch and folder, so other agents\' files are not touched');
  const WT_OFF = t('这个文件夹没有用 git 管理，用不了独立工作目录', 'This folder is not in a git repository, so a separate worktree is not available');

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, '0');

  function save() {
    vscode.setState({ data, draft: { text: form.text, tool: form.tool, who: form.who, cwd: form.cwd, worktree: form.worktree, auto: form.auto, split: form.split } });
  }

  function relTime(ts) {
    const m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return t('刚刚', 'now');
    if (m < 60) return t(m + ' 分钟前', m + 'm');
    const h = Math.floor(m / 60);
    if (h < 24) return t(h + ' 小时前', h + 'h');
    const d = Math.floor(h / 24);
    if (d < 30) return t(d + ' 天前', d + 'd');
    return t(Math.floor(d / 30) + ' 个月前', Math.floor(d / 30) + 'mo');
  }

  function scheduleText(a) {
    if (a.kind === 'weekdays') return t('工作日 ', 'Weekdays ') + a.time;
    if (a.kind === 'weekly') return t('每', 'Every ') + (WEEK[a.weekday == null ? 1 : a.weekday] || WEEK[1]) + ' ' + a.time;
    return t('每天 ', 'Daily ') + a.time;
  }

  function nextText(ts) {
    const d = new Date(ts), n = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(n)) / 86400000);
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (diff <= 0) return t('今天 ', 'Today ') + hm;
    if (diff === 1) return t('明天 ', 'Tomorrow ') + hm;
    return WEEK[d.getDay()] + ' ' + hm;
  }

  function resetText(ts) {
    if (!ts) return '';
    const m = Math.ceil((ts - Date.now()) / 60000);
    if (m <= 0) return t('即将重置', 'Resets soon');
    if (m < 60) return t('还有 ' + m + ' 分重置', 'Resets in ' + m + 'm');
    const h = Math.floor(m / 60);
    if (h < 24) return t('还有 ' + h + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分' : '') + '重置', 'Resets in ' + h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : ''));
    const d = Math.floor(h / 24);
    return t('还有 ' + d + ' 天' + (h % 24 ? ' ' + (h % 24) + ' 小时' : '') + '重置', 'Resets in ' + d + 'd' + (h % 24 ? ' ' + (h % 24) + 'h' : ''));
  }

  /** 主目录写成 ~；放不下时省略中间，保留开头和最后的文件夹名。fits(文字) 判断放不放得下。 */
  function shortPath(p, home, fits) {
    let s = p;
    if (home && (p === home || p.startsWith(home + '/') || p.startsWith(home + '\\'))) s = '~' + p.slice(home.length);
    if (fits(s)) return s;
    for (let max = s.length - 1; max > 8; max--) {
      const tail = Math.ceil((max - 1) * 0.62), head = max - 1 - tail;
      const t = s.slice(0, head) + '…' + s.slice(s.length - tail);
      if (fits(t)) return t;
    }
    return '…' + s.slice(-8);
  }

  /** 按 key 更新子节点：内容没变的节点不动，避免闪烁。items: [{ k, tag, cls, cmd, path, html }] */
  function sync(box, items) {
    const old = new Map();
    for (const el of Array.from(box.children)) old.set(el.dataset.k, el);
    let prev = null;
    for (const it of items) {
      let el = old.get(it.k);
      const tag = it.tag || 'div';
      if (el && el.tagName.toLowerCase() !== tag) { el.remove(); el = null; }
      if (!el) { el = document.createElement(tag); el.dataset.k = it.k; if (tag === 'button') el.type = 'button'; }
      old.delete(it.k);
      if (el.className !== it.cls) el.className = it.cls;
      if ((el.dataset.cmd || '') !== (it.cmd || '')) { if (it.cmd) el.dataset.cmd = it.cmd; else delete el.dataset.cmd; }
      if ((el.dataset.path || '') !== (it.path || '')) { if (it.path) el.dataset.path = it.path; else delete el.dataset.path; }
      if (el.__html !== it.html) {
        el.innerHTML = it.html; el.__html = it.html;
        // 页面的 CSP 不允许 style 属性，进度条宽度用脚本设置
        for (const bar of el.querySelectorAll('i[data-w]')) bar.style.width = bar.dataset.w + '%';
      }
      const want = prev ? prev.nextSibling : box.firstChild;
      if (el !== want) box.insertBefore(el, want);
      prev = el;
    }
    for (const el of old.values()) el.remove();
  }

  // ---------- 派活表单 ----------

  function folders() {
    const list = (data && data.form && Array.isArray(data.form.folders)) ? data.form.folders : [];
    const have = new Set(list.map((f) => f.path));
    extra = extra.filter((f) => !have.has(f.path));
    return list.concat(extra);
  }

  function staffList() {
    const list = data && data.form && Array.isArray(data.form.staff) ? data.form.staff : [];
    return list.filter((s) => s && typeof s.id === 'string' && s.id);
  }
  /** 现在选中的员工。选的是临时对话时没有。 */
  function curStaff() {
    if (form.who.indexOf('staff:') !== 0) return null;
    const id = form.who.slice(6);
    return staffList().find((s) => s.id === id) || null;
  }
  /** 选中一个员工：文件夹和自动模式跟着它走，之后还能改。 */
  function useStaff(s) {
    form.who = 'staff:' + s.id;
    form.tool = s.tool === 'codex' ? 'codex' : 'claude';
    if (typeof s.cwd === 'string' && folders().some((f) => f.path === s.cwd)) form.cwd = s.cwd;
    form.auto = !!s.auto;
  }

  /** 第一次拿到扩展端的数据时，补上还没定的选择。 */
  function adopt() {
    const p = data && data.form && data.form.prefs;
    if (!p) return;
    if (!form.tool) form.tool = p.tool === 'codex' ? 'codex' : 'claude';
    const staff = staffList();
    let pick = null;
    if (newFrom) {
      // 刚新建了员工：直接选中它
      pick = staff.find((s) => newFrom.indexOf(s.id) < 0) || null;
      if (pick) newFrom = null;
    }
    const tempOk = form.who === 'temp:claude' || form.who === 'temp:codex';
    if (!pick && !tempOk && !curStaff()) {
      // 还没选过，或者选的员工已经不在了
      const last = typeof p.staffId === 'string' ? staff.find((s) => s.id === p.staffId) : null;
      if (last) pick = last;
      else if (p.staffId === '' || !staff.length) form.who = 'temp:' + form.tool;
      else pick = staff[0];
    }
    if (form.worktree === null) form.worktree = !!p.worktree;
    if (form.auto === null) form.auto = p.auto !== false;
    if (form.split === null) form.split = !!p.split;
    const list = folders();
    if (!list.some((f) => f.path === form.cwd)) {
      form.cwd = list.some((f) => f.path === p.cwd) ? p.cwd : (list[0] ? list[0].path : '');
    }
    if (pick) useStaff(pick);
  }

  function buildWho() {
    const sel = $('who');
    const staff = staffList();
    const sig = JSON.stringify([staff.map((s) => [s.id, s.name, s.tool, s.count]), !data]);
    if (sig !== whoSig) {
      whoSig = sig;
      let html = '';
      if (!data) html += `<option value="" disabled>${t('正在读取…', 'Loading…')}</option>`;
      if (staff.length) {
        html += `<optgroup label="${t('员工', 'Agents')}">` + staff.map((s) => {
          const c = Math.floor(Number(s.count)) || 0;
          const n = c > 0 ? t('，' + c + ' 个对话', ', ' + c + (c === 1 ? ' conversation' : ' conversations')) : '';
          return `<option value="staff:${esc(s.id)}" title="${esc(s.name + n)}">${esc(s.name)} · ${TOOL_LABEL[s.tool] || 'Claude'}</option>`;
        }).join('') + '</optgroup>';
      }
      html += `<optgroup label="${t('不指定员工', 'No agent')}">`
        + `<option value="temp:claude">${t('临时对话', 'Unassigned')} · Claude</option><option value="temp:codex">${t('临时对话', 'Unassigned')} · Codex</option></optgroup>`
        + `<option value="${NEW}">${t('新建员工…', 'New agent…')}</option>`;
      sel.innerHTML = html;
    }
    if (sel.value !== form.who) sel.value = form.who;
  }

  /** 这次要派哪些活。error 有值时不能派。 */
  function plan() {
    const whole = form.text.trim();
    if (!whole) return { tasks: [] };
    let tasks = [whole];
    if (form.split) {
      const lines = form.text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length > MAX_TASKS) return { tasks: lines, error: t('一次最多派 ' + MAX_TASKS + ' 个', 'Up to ' + MAX_TASKS + ' tasks at a time') };
      if (lines.length >= 2) tasks = lines;
    }
    if (tasks.some((t) => t.length > MAX_CHARS)) return { tasks, error: t('一个活最多 ' + MAX_CHARS + ' 个字', 'Up to ' + MAX_CHARS + ' characters per task') };
    return { tasks };
  }

  function grow() {
    const ta = $('txt');
    ta.style.height = 'auto';
    const cs = getComputedStyle(ta);
    const lh = parseFloat(cs.lineHeight) || 18;
    const padv = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const h = Math.max(lh * 3 + padv, Math.min(lh * 10 + padv, ta.scrollHeight));
    ta.style.height = h + 'px';
    ta.style.overflowY = ta.scrollHeight > h + 1 ? 'auto' : 'hidden';
  }

  function buildOptions() {
    const sel = $('cwd');
    const list = folders();
    const home = (data && data.form && data.form.home) || '';
    const room = Math.max(90, Math.floor(sel.clientWidth) - 38);
    const sig = JSON.stringify([list.map((f) => f.path + '|' + f.group), home, room, !data, !form.cwd]);
    if (sig !== optSig) {
      optSig = sig;
      if (!ruler) ruler = document.createElement('canvas').getContext('2d');
      if (ruler) ruler.font = getComputedStyle(sel).font;
      const fits = (t) => (ruler ? ruler.measureText(t).width : t.length * 7.3) <= room;
      let html = '';
      if (!data) html += `<option value="" disabled>${t('正在读取…', 'Loading…')}</option>`;
      else if (!form.cwd) html += `<option value="" disabled>${t('先选一个文件夹', 'Choose a folder')}</option>`;
      for (const g of ['open', 'tree', 'staff', 'recent']) {
        const part = list.filter((f) => f.group === g);
        if (!part.length) continue;
        html += `<optgroup label="${GROUP[g]}">`
          + part.map((f) => `<option value="${esc(f.path)}" title="${esc(f.path)}">${esc(shortPath(f.path, home, fits))}</option>`).join('')
          + '</optgroup>';
      }
      html += `<option value="${PICK}">${t('选择其他文件夹…', 'Choose another folder…')}</option>`;
      sel.innerHTML = html;
    }
    if (sel.value !== form.cwd) sel.value = form.cwd;
    if (sel.title !== form.cwd) sel.title = form.cwd;
  }

  function renderForm() {
    if (!$('txt')) return;
    buildOptions();
    buildWho();
    $('who-hint').hidden = !curStaff();
    const cur = folders().find((f) => f.path === form.cwd);
    const repo = !!(cur && cur.repo);
    const wt = $('wt');
    wt.disabled = !repo;
    wt.checked = repo && !!form.worktree;
    $('ck-wt').classList.toggle('off', !repo);
    const hint = cur && !repo ? WT_OFF : WT_HINT;
    if ($('wt-hint').textContent !== hint) $('wt-hint').textContent = hint;
    $('auto').checked = !!form.auto;
    $('split').checked = !!form.split;

    const p = plan();
    const ta = $('txt');
    ta.readOnly = sending;
    const err = $('err');
    err.hidden = !p.error;
    if (p.error) $('err-t').textContent = p.error;

    const go = $('go');
    go.disabled = sending || !p.tasks.length || !form.who || !form.tool || !form.cwd;
    const label = sending ? t('正在派…', 'Assigning…') : t('派出去', 'Assign');
    if (go.textContent !== label) go.textContent = label;

    // 按钮左边的一行字：结果 > 会开几个对话 > 快捷键
    const stat = $('stat');
    let html = '';
    if (note) html = `<span class="dot ${note.ok ? 'good' : 'bad'}"></span><span>${esc(note.text)}</span>`;
    else if (sending) html = '';
    else if (!p.error && p.tasks.length > 1) html = `<span>${t(`会开 ${p.tasks.length} 个对话`, `Starts ${p.tasks.length} conversations`)}</span>`;
    else if (p.tasks.length && !p.error) html = `<span>${MAC ? '⌘' : 'Ctrl'} ${t('+ 回车也能派', '+ Enter to assign')}</span>`;
    if (stat.__html !== html) { stat.innerHTML = html; stat.__html = html; }

    const fails = $('fails');
    const items = (note && note.items) || [];
    fails.hidden = !items.length;
    const fh = items.map((f) => '<div class="fail">'
      + (f.task ? `<div class="ft" title="${esc(f.task)}">${esc(f.task.slice(0, 120))}</div>` : '')
      + `<div class="fm">${esc(f.message)}</div></div>`).join('');
    if (fails.__html !== fh) { fails.innerHTML = fh; fails.__html = fh; }
  }

  /** 选择变了：存下来，告诉扩展端，重画。 */
  function changed() {
    save();
    if (form.who && form.tool && form.cwd) {
      const s = curStaff();
      vscode.postMessage({ type: 'prefs', staffId: s ? s.id : '', tool: form.tool, cwd: form.cwd, worktree: !!form.worktree, auto: !!form.auto, split: !!form.split });
    }
    render();
  }

  function submit() {
    if (sending || !form.who || !form.tool || !form.cwd) return;
    const p = plan();
    if (!p.tasks.length || p.error) { renderForm(); return; }
    const cur = folders().find((f) => f.path === form.cwd);
    sending = true;
    pending = { split: p.tasks.length > 1 };
    note = null;
    clearTimeout(noteTimer);
    clearTimeout(sendTimer);
    // 扩展端一直没回话时放开按钮，不让表单卡死
    sendTimer = setTimeout(() => {
      sending = false; pending = null;
      note = { ok: false, text: t('还没收到结果。先看对话有没有开出来，再决定要不要重派。', 'No result yet. Check whether the conversation started before assigning again.') };
      renderForm();
    }, WAIT_MS);
    const m = {
      type: 'assign', tasks: p.tasks, tool: form.tool, cwd: form.cwd,
      worktree: !!(form.worktree && cur && cur.repo), auto: !!form.auto,
    };
    const s = curStaff();
    if (s) m.staffId = s.id;
    vscode.postMessage(m);
    renderForm();
  }

  function onAssigned(m) {
    clearTimeout(sendTimer);
    clearTimeout(noteTimer);
    const mine = pending;
    sending = false; pending = null;
    const failed = (Array.isArray(m.failed) ? m.failed : [])
      .filter((f) => f && typeof f.message === 'string')
      .map((f) => ({ task: typeof f.task === 'string' ? f.task : '', message: f.message }));
    const ok = Number(m.ok) > 0 ? Math.floor(Number(m.ok)) : 0;
    if (!failed.length) {
      if (mine) { form.text = ''; $('txt').value = ''; grow(); }
      note = { ok: true, text: t('已派出 ' + ok + ' 个活', 'Assigned ' + ok + (ok === 1 ? ' task' : ' tasks')) };
      noteTimer = setTimeout(() => { note = null; renderForm(); }, 3000);
    } else {
      // 没派出去的行留在输入框里，派出去的行拿掉
      const keep = failed.map((f) => f.task).filter(Boolean);
      if (mine && mine.split && ok > 0 && keep.length) { form.text = keep.join('\n'); $('txt').value = form.text; grow(); }
      const text = ok ? t('已派出 ' + ok + ' 个活，' + failed.length + ' 个没派出去', ok + ' assigned, ' + failed.length + ' failed')
        : (failed.length > 1 ? t(failed.length + ' 个活都没派出去', 'All ' + failed.length + ' tasks failed') : t('没派出去', 'Not assigned'));
      note = { ok: false, text, items: failed };
    }
    save();
    renderForm();
  }

  function onPicked(m) {
    const f = m.folder;
    if (!f || typeof f.path !== 'string' || !f.path) { renderForm(); return; }
    if (!folders().some((x) => x.path === f.path)) extra.push({ path: f.path, group: 'recent', repo: !!f.repo });
    form.cwd = f.path;
    changed();
    $('txt').focus();
  }

  /** 点了下面「工作目录」里的一行：表单选中这个文件夹，光标回到输入框。 */
  function choose(p) {
    if (folders().some((f) => f.path === p) && form.cwd !== p) { form.cwd = p; changed(); }
    const main = document.querySelector('main');
    if (main) main.scrollTop = 0;
    $('txt').focus();
  }

  // ---------- 下面几块列表 ----------

  function worktreeItems(repos) {
    const items = [];
    const many = repos.length > 1;
    for (const r of repos) {
      if (many) items.push({ k: 'repo:' + r.path, cls: 'repo', html: esc(r.name) });
      for (const w of r.rows) {
        items.push({
          k: 'wt:' + w.path, tag: 'button', cls: 'row wt' + (w.path === form.cwd ? ' cur' : ''), path: w.path,
          html: `<div class="l1"><span class="dot${w.main ? ' on' : ''}"></span><span class="title" title="${esc(w.path)}">${esc(w.name)}</span>`
            + (w.main ? `<span class="badge">${t('主目录', 'Main')}</span>` : '')
            + (w.lastCommit ? `<span class="t">${relTime(w.lastCommit)}</span>` : '') + '</div>'
            + `<div class="l2">${w.branch ? `<span class="keep">${esc(w.branch)}</span><span class="keep">·</span>` : ''}<span>${esc(w.summary)}</span></div>`,
        });
      }
    }
    if (!items.length) items.push({ k: 'empty', cls: 'empty', html: t('打开的文件夹里没有用 git 管理的项目。', 'No git projects in the open folders.') });
    items.push({ k: 'more', tag: 'button', cls: 'more', cmd: CMD.worktrees, html: t('管理工作目录', 'Manage worktrees') });
    return items;
  }

  function autoItems(autos) {
    const items = autos.map((a) => ({
      k: 'auto:' + a.id, tag: 'button', cls: 'row auto' + (a.enabled ? '' : ' off'), cmd: CMD.autos,
      html: `<div class="l1"><span class="dot${a.enabled ? ' on' : ''}"></span><span class="title">${esc(a.name)}</span>`
        + `<span class="t">${a.enabled && a.next ? nextText(a.next) : t('已停用', 'Off')}</span></div>`
        + `<div class="l2"><span>${esc(scheduleText(a))}${TOOL_LABEL[a.tool] ? ' · ' + TOOL_LABEL[a.tool] : ''}</span></div>`,
    }));
    if (!items.length) items.push({ k: 'empty', cls: 'empty', html: t('还没有定时任务。', 'No scheduled work yet.') });
    items.push({ k: 'more', tag: 'button', cls: 'more', cmd: CMD.autos, html: t('新建定时任务', 'New scheduled work') });
    return items;
  }

  function usageItems(usage) {
    return usage.filter((u) => u && u.windows && u.windows.length).map((u) => ({
      k: 'use:' + u.tool, tag: 'button', cls: 'row use', cmd: CMD.usage,
      html: `<div class="l1">${GLYPH[u.tool] || ''}<span class="title">${esc(TOOL_LABEL[u.tool] || u.tool)}</span></div>`
        + u.windows.map((w) => {
          const p = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
          const rs = resetText(w.resetsAt);
          return `<div class="win"><div class="l2"><span class="lab">${esc(w.label)}</span><span class="pct">${p}%</span></div>`
            + `<div class="bar${p >= 80 ? ' hot' : ''}"><i data-w="${p}"></i></div>`
            + (rs ? `<div class="rs">${rs}</div>` : '') + '</div>';
        }).join(''),
    }));
  }

  const check = (id, text, more) => `<label class="ck" id="ck-${id}"><input type="checkbox" id="${id}"${more || ''}><span class="cb">${icon('tick')}</span><span class="ct">${text}</span></label>`;

  function shell() {
    $('app').innerHTML = '<main>'
      + `<section id="form"><h2>${t('派活', 'Assign')}</h2>`
      + `<textarea class="ta" id="txt" rows="3" spellcheck="false" placeholder="${t('要做什么？写清楚目标和验收标准。', 'What needs doing? Include the goal and how to check the result.')}" aria-label="${t('要做什么', 'What needs doing')}"></textarea>`
      + `<div class="fld col"><label class="fl" for="who">${t('交给谁', 'Assign to')}</label><div class="sel"><select id="who" aria-describedby="who-hint"></select>${icon('down')}</div>`
      + `<div class="hint who" id="who-hint" hidden>${t('它会先读自己的岗位说明和记忆，再做这个活。', 'It reads its role and memory first, then starts the task. ')}`
      + `<button type="button" class="lnk" data-staff-cmd="claude-sessions.staff.editRole">${t('看岗位说明', 'View role')}</button>`
      + `<button type="button" class="lnk" data-staff-cmd="claude-sessions.staff.editMemory">${t('看记忆', 'View memory')}</button></div></div>`
      + `<div class="fld col"><label class="fl" for="cwd">${t('在哪个文件夹', 'Folder')}</label><div class="sel"><select id="cwd"></select>${icon('down')}</div></div>`
      + '<div class="cks">'
      + check('wt', t('独立工作目录', 'Separate worktree'), ' aria-describedby="wt-hint"')
      + `<div class="hint" id="wt-hint">${WT_HINT}</div>`
      + check('auto', t('自动模式（不逐条问授权）', 'Auto mode (no step-by-step approvals)'))
      + check('split', t('每行一个活，每个活开一个对话', 'One task per line, one conversation each'))
      + '</div>'
      + '<div class="msg" id="err" role="alert" hidden><span class="dot bad"></span><span id="err-t"></span></div>'
      + `<div class="foot"><div class="stat" id="stat" role="status"></div><button type="button" class="go" id="go" disabled>${t('派出去', 'Assign')}</button></div>`
      + '<div class="fails" id="fails" hidden></div>'
      + '</section>'
      + `<section><h2>${t('其他派活方式', 'Other ways to assign')}</h2><div class="list" id="acts"></div></section>`
      + `<section><h2>${t('工作目录', 'Worktrees')}<button type="button" class="ibtn sm" id="refresh" title="${t('刷新', 'Refresh')}" aria-label="${t('刷新', 'Refresh')}">${icon('refresh')}</button></h2><div class="list" id="wts"></div></section>`
      + `<section><h2>${t('定时任务', 'Scheduled work')}</h2><div class="list" id="autos"></div></section>`
      + `<section id="usec" hidden><h2>${t('用量', 'Usage')}</h2><div class="list" id="uses"></div></section>`
      + '</main>';
    sync($('acts'), ACTIONS.map((a) => ({
      k: a.cmd, tag: 'button', cls: 'row act', cmd: a.cmd,
      html: `<span class="box">${icon(a.icon)}</span><span class="txt"><span class="title">${esc(a.title)}</span><span class="l2"><span>${esc(a.sub)}</span></span></span>`,
    })));

    const ta = $('txt');
    ta.value = form.text;
    ta.addEventListener('input', () => { form.text = ta.value; grow(); save(); renderForm(); });
    ta.addEventListener('compositionstart', () => { composing = true; });
    ta.addEventListener('compositionend', () => { composing = false; });
    // Cmd / Ctrl + 回车派出去。普通回车换行。输入法选字时的回车不算。
    $('form').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
      if (e.isComposing || composing || e.keyCode === 229) return;
      e.preventDefault();
      submit();
    });
    $('go').addEventListener('click', submit);
    const who = $('who');
    who.addEventListener('change', () => {
      const v = who.value;
      if (v === NEW) {
        who.value = form.who;
        newFrom = staffList().map((s) => s.id);
        vscode.postMessage({ type: 'run', command: 'claude-sessions.staff.new' });
        return;
      }
      newFrom = null;
      const s = v.indexOf('staff:') === 0 ? staffList().find((x) => x.id === v.slice(6)) : null;
      if (s) useStaff(s);
      else if (v === 'temp:claude' || v === 'temp:codex') { form.who = v; form.tool = v.slice(5); }
      changed();
    });
    const sel = $('cwd');
    sel.addEventListener('change', () => {
      if (sel.value === PICK) { sel.value = form.cwd; vscode.postMessage({ type: 'pick' }); return; }
      form.cwd = sel.value;
      changed();
    });
    $('wt').addEventListener('change', () => { form.worktree = $('wt').checked; changed(); });
    $('auto').addEventListener('change', () => { form.auto = $('auto').checked; changed(); });
    $('split').addEventListener('change', () => { form.split = $('split').checked; changed(); });

    $('app').addEventListener('click', (e) => {
      if (e.target.closest('#refresh')) { vscode.postMessage({ type: 'refresh' }); return; }
      const lnk = e.target.closest('[data-staff-cmd]');
      if (lnk) {
        const s = curStaff();
        if (s) vscode.postMessage({ type: 'run', command: lnk.dataset.staffCmd, arg: { staffId: s.id } });
        return;
      }
      const row = e.target.closest('[data-path]');
      if (row) { choose(row.dataset.path); return; }
      const el = e.target.closest('[data-cmd]');
      if (el) vscode.postMessage({ type: 'run', command: el.dataset.cmd });
    });
    // 侧栏宽度变了：路径能显示的字数跟着变
    if (window.ResizeObserver) new ResizeObserver(() => { buildOptions(); grow(); }).observe(sel);
  }

  function render() {
    const d = data || { repos: [], autos: [], usage: [] };
    renderForm();
    if (data) sync($('wts'), worktreeItems(d.repos || []));
    else sync($('wts'), [{ k: 'empty', cls: 'empty', html: t('正在读取…', 'Loading…') }]);
    sync($('autos'), autoItems(d.autos || []));
    const uses = usageItems(d.usage || []);
    $('usec').hidden = uses.length === 0;
    sync($('uses'), uses);
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'data') { data = m.data; adopt(); save(); render(); }
    else if (m.type === 'assigned') onAssigned(m);
    else if (m.type === 'picked') onPicked(m);
  });

  shell();
  adopt();
  render();
  grow();
  // 相对时间和“还有多久重置”每分钟重算一次
  setInterval(render, 60000);
  vscode.postMessage({ type: 'ready' });
})();
