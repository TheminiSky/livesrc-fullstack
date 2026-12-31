'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    items: [], page: 1, total: 0, totalPages: 1, pageSize: 30, loading: false,
    theme: localStorage.getItem('ls_theme') || 'auto',
    infoCache: Object.create(null),      // 画质探测缓存
    epgCache: Object.create(null),       // EPG 节目缓存
    speedCache: Object.create(null),     // 线路测速缓存
    groupMap: Object.create(null),       // 频道 id → [{ id, name, category }] 所属分组订阅
    sourceUaMap: Object.create(null),    // 来源 key → 所需 User-Agent
    selected: new Set(),                 // 批量选择的频道 id
    settings: null,                      // 服务端设置快照
    features: null,                      // 服务端功能开关（低内存版裁剪）
    auth: { required: false, loggedIn: true, readOnly: false },
    readToken: sessionStorage.getItem('ls_read_token') || ''  // 只读令牌（仅存 sessionStorage）
  };
  let hls = null, toastTimer = null;

  /* ---------- API 客户端：4xx 不重试，5xx/网络错误最多重试 3 次 ---------- */
  async function api(path, opts) {
    opts = opts || {};
    // 只读浏览（未登录或只读令牌）：拦截一切写操作作为第二道防线（UI 已隐藏管理按钮）。
    // 仅放行鉴权类接口，避免把登录/退出自己也拦掉。
    const method = (opts.method || 'GET').toUpperCase();
    const authApi = /^\/api\/auth\//.test(path);
    if (isReadOnly() && method !== 'GET' && method !== 'HEAD' && !authApi) {
      toast('只读浏览模式下无法修改设置，请先登录', 'warn');
      const e = new Error('只读浏览模式下无法修改设置'); e.status = 403; throw e;
    }
    const body = opts.body != null ? JSON.stringify(opts.body) : null;
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    // 只读令牌放请求头，不放 URL（避免泄露到日志/Referer）
    if (state.readToken) headers['X-Read-Token'] = state.readToken;
    let lastErr;
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        const res = await fetch(path, {
          method: opts.method || 'GET', headers, body,
          signal: opts.signal, cache: 'no-store'
        });
        let payload;
        try { payload = await res.json(); } catch (e) { payload = null; }
        if (!res.ok) {
          const err = new Error((payload && payload.error && payload.error.message) || ('HTTP ' + res.status));
          err.status = res.status;
          if (res.status === 401) {
            // 需要登录：默认弹出登录界面；探测性请求可用 noLoginPrompt 抑制
            if (!opts.noLoginPrompt) showLogin();
            throw err;
          }
          if (res.status < 500) throw err; // 4xx 不重试
          lastErr = err;
          if (attempt === 3) throw err;
        } else {
          return payload && payload.data;
        }
      } catch (e) {
        if (e.status && e.status < 500) throw e;
        lastErr = e;
        if (attempt === 3) throw e;
      }
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    throw lastErr;
  }

  function toast(msg, kind) {
    // 登录框打开时，抑制底层请求因 401 产生的错误提示（登录框本身已说明状态）
    const loginOpen = $('dlgLogin') && $('dlgLogin').open;
    if (loginOpen && kind === 'error' && /登录|需要登录|未能验证身份|密钥|token/i.test(String(msg))) return;
    const el = $('toast');
    // 兜底：若提示元素残留在已关闭的弹窗内，先移回 body
    if (el.parentElement && el.parentElement.tagName === 'DIALOG' && !el.parentElement.open) {
      document.body.appendChild(el);
    }
    // 弹窗用 showModal() 后处于浏览器 top layer，普通 z-index 盖不住。
    // 把提示临时移入当前打开的弹窗内部，使其与弹窗同层显示。
    // 多个弹窗同时打开时取最后一个（最上层），避免挂到被遮住的下层弹窗
    const openDlgs = document.querySelectorAll('dialog.dlg[open]');
    const openDlg = openDlgs.length ? openDlgs[openDlgs.length - 1] : null;
    const host = openDlg || document.body;
    if (el.parentElement !== host) host.appendChild(el);
    el.className = 'toast' + (kind ? ' ' + kind : '') + (openDlg ? ' toast-in-dialog' : '');
    el.textContent = msg;
    el.style.opacity = '1';
    el.style.transform = 'translateX(-50%) translateY(0)';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(-50%) translateY(20px)';
    }, 4500);
  }
  /* ---------- 登录 / 权限 ---------- */

  /** 显示登录界面 */
  function showLogin() {
    if (state.auth.loggedIn) return;
    const dlg = $('dlgLogin');
    if (dlg && !dlg.open) {
      setMsg($('loginMsg'), '', '');
      openDlg('dlgLogin');
      setTimeout(() => { const i = $('loginPwd'); if (i) i.focus(); }, 60);
    }
  }

  /** 提交登录 */
  async function doLogin() {
    const pwd = $('loginPwd').value;
    if (!pwd) { setMsg($('loginMsg'), 'error', '请输入管理口令'); return; }
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: { password: pwd } });
      state.auth.loggedIn = true;
      state.auth.required = !!(r && r.required);
      state.auth.readOnly = false;
      $('loginPwd').value = '';
      closeDlg('dlgLogin');
      applyAuthUi();
      toast('登录成功', 'success');
      await refreshAfterLogin();
    } catch (e) {
      setMsg($('loginMsg'), 'error', friendlyError(e));
    }
  }

  /** 退出登录 */
  async function doLogout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }
    state.auth.loggedIn = false;
    state.auth.required = true;
    applyAuthUi();
    toast('已退出登录，当前为只读浏览模式', 'success');
    closeDlg('dlgSettings');
    // 退出后回到只读浏览态，不强制弹登录框；刷新列表以更新视图
    await refreshAfterLogin();
  }

  /** 登录后重新拉取数据 */
  async function refreshAfterLogin() {
    await loadSourceOptions();
    await load();
  }

  /** 查询鉴权状态；需要口令且未登录则弹出登录界面 */
  async function checkAuth() {
    // 先解析 URL hash 里的只读令牌（在发起鉴权请求之前），
    // 否则首次 /api/auth/status 请求不带令牌，服务端无从判断只读身份。
    const m = String(location.hash || '').match(/key=([A-Za-z0-9]+)/);
    if (m) {
      state.readToken = m[1];
      sessionStorage.setItem('ls_read_token', state.readToken);
      history.replaceState(null, '', location.pathname + location.search);
    }
    try {
      const r = await api('/api/auth/status');
      state.auth.required = !!(r && r.required);
      state.auth.loggedIn = !(r && r.required) || !!(r && r.authenticated);
      state.auth.readOnly = !!(r && r.readOnly);
    } catch (e) {
      state.auth.required = false;
      state.auth.loggedIn = true;
    }
    applyAuthUi();
    // 未登录时进入只读浏览模式（可看频道、不可改设置），不再强制弹登录框。
    // 用户需管理时，点右上角状态胶囊选择「登录」。
  }

  /** 当前是否处于只读浏览：启用了口令且（未登录 或 持只读令牌） */
  function isReadOnly() { return state.auth.required && (!state.auth.loggedIn || state.auth.readOnly); }

  /** 按权限调整界面：只读模式下隐藏管理类按钮 */
  function applyAuthUi() {
    const ro = isReadOnly();
    // 隐藏管理按钮：属性 hidden + body class 双保险（readonly-mode 用 CSS !important 兜底）
    document.querySelectorAll('[data-admin-only]').forEach((el) => { el.hidden = ro; });
    document.body.classList.toggle('readonly-mode', ro);
    const badge = $('authBadge');
    if (badge) {
      // 未启用口令时不显示状态胶囊；启用后只有「只读模式 / 已登录」两态
      badge.hidden = !state.auth.required;
      const label = $('authBadgeText');
      if (ro) {
        badge.className = 'auth-pill is-read';
        if (label) label.textContent = '只读模式';
        badge.title = '只读浏览：可查看频道，点击登录后可管理';
      } else {
        badge.className = 'auth-pill is-on';
        if (label) label.textContent = '已登录';
        badge.title = '点击管理登录状态';
      }
    }
  }

  /** 打开登录状态菜单：只读态提供「登录」，已登录态提供「退出登录」 */
  function openAuthMenu() {
    const ro = isReadOnly();
    $('authMenuTitle').textContent = ro ? '只读浏览模式' : '已登录';
    $('authMenuHint').textContent = ro
      ? '当前未登录，可浏览全部频道，登录后才能修改来源、分组等设置。'
      : '当前为管理登录状态，可执行全部操作。';
    $('authMenuLogin').hidden = !ro;      // 只读态：登录
    $('authMenuLogout').hidden = ro;      // 已登录态：退出登录
    openDlg('dlgAuthMenu');
  }

  /* ---------- 页面内确认 / 输入弹窗（替代浏览器 confirm/prompt） ---------- */
  let askResolve = null;
  function openAsk(opt) {
    return new Promise((resolve) => {
      askResolve = resolve;
      $('askTitle').textContent = opt.title || '请确认';
      $('askMessage').textContent = opt.message || '';
      const input = $('askInput');
      if (opt.input) {
        input.hidden = false;
        input.value = opt.defaultValue || '';
        input.placeholder = opt.placeholder || '';
      } else {
        input.hidden = true;
        input.value = '';
      }
      $('askOk').textContent = opt.okText || '确定';
      $('askOk').className = 'btn ' + (opt.danger ? 'danger' : 'primary');
      const msg = $('askMsg');
      msg.className = 'form-msg'; msg.textContent = '';
      openDlg('dlgAsk');
      if (opt.input) setTimeout(() => { input.focus(); input.select(); }, 50);
    });
  }
  function closeAsk(value) {
    if (askResolve) { const r = askResolve; askResolve = null; r(value); }
    if ($('dlgAsk').open) closeDlg('dlgAsk');
  }
  function askConfirm(title, message, opts) {
    return openAsk({ title, message, ...(opts || {}) }).then((v) => v === true);
  }
  function askPrompt(title, message, defaultValue, opts) {
    return openAsk({ title, message, input: true, defaultValue, ...(opts || {}) })
      .then((v) => (v === null || v === false ? null : String(v || '').trim() || null));
  }

  /* ---------- 同名地址去重：自动扫描组内重名频道，人工选择每组保留哪一条 ---------- */
  let dedupResolve = null;
  function closeDedup(value) {
    if (dedupResolve) { const r = dedupResolve; dedupResolve = null; r(value); }
    if ($('dlgDedup').open) closeDlg('dlgDedup');
  }
  function dedupQuality(url) {
    const info = state.infoCache && state.infoCache[url];
    if (info && (info.quality || info.resolution)) {
      return (info.quality || '') + (info.resolution ? ' · ' + info.resolution : '');
    }
    const it = (state.items || []).find((x) => x.url === url);
    return it && it.quality ? it.quality + ' …' : '画质未知';
  }
  /** groups: [{name, list:[member,...]}]；返回按组顺序的保留 channelId 数组，取消返回 null */
  function askDedupBatch(groups) {
    return new Promise((resolve) => {
      dedupResolve = resolve;
      const totalAddr = groups.reduce((s, g) => s + g.list.length, 0);
      const totalRemove = totalAddr - groups.length;
      $('dedupTitle').textContent = '同名地址去重';
      $('dedupMessage').textContent = '已自动找到 ' + groups.length + ' 组重名频道（共 ' + totalAddr + ' 条地址）。请为每组选择要保留的一条，其余 ' + totalRemove + ' 条将移出分组。';
      const box = $('dedupList');
      box.replaceChildren();
      const scoreOf = (m) => {
        const info = state.infoCache && state.infoCache[m.url];
        if (info && (info.quality || info.resolution)) return qualityScore(info);
        const it = (state.items || []).find((x) => x.url === m.url);
        return it && it.quality ? qualityScore({ quality: it.quality }) : 0;
      };
      groups.forEach((grp, gi) => {
        const sec = h('div', { class: 'dedup-group' });
        sec.appendChild(h('div', { class: 'dedup-group-title' }, grp.name + '（' + grp.list.length + ' 条）'));
        let bestIdx = 0, bestScore = -1;
        grp.list.forEach((m, i) => {
          const s = scoreOf(m);
          if (s > bestScore) { bestScore = s; bestIdx = i; }
        });
        grp.list.forEach((m, i) => {
          const opt = h('label', { class: 'dedup-opt' });
          const radio = h('input', {
            type: 'radio', class: 'dedup-pick', name: 'dedupKeep' + gi,
            value: m.channel_id, 'data-dedup-group': gi
          });
          radio.checked = i === bestIdx;
          opt.appendChild(radio);
          const body = h('div', { class: 'dedup-opt-body' });
          const head = h('div', { class: 'dedup-opt-head' });
          head.appendChild(h('span', {}, '地址 ' + (i + 1)));
          head.appendChild(h('span', { class: 'dedup-tag' }, dedupQuality(m.url)));
          if (m.category) head.appendChild(h('span', { class: 'dedup-tag' }, m.category));
          if (i === bestIdx && bestScore > 0) head.appendChild(h('span', { class: 'dedup-tag rec' }, '推荐保留'));
          body.appendChild(head);
          body.appendChild(h('div', { class: 'dedup-opt-url', title: m.url || '' }, shortUrl(m.url)));
          opt.appendChild(body);
          sec.appendChild(opt);
        });
        box.appendChild(sec);
      });
      $('dedupMsg').className = 'form-msg'; $('dedupMsg').textContent = '';
      $('dedupOk').textContent = '保留所选并移出其余（' + totalRemove + '）';
      openDlg('dlgDedup');
    });
  }

  /* ---------- 进度条 ---------- */
  function showProgress(pct, label, detail) {
    const box = $('fetchProgress');
    if (!box) return;
    box.hidden = false;
    const p = Math.max(0, Math.min(100, Math.round(pct || 0)));
    $('fpFill').style.width = p + '%';
    $('fpPct').textContent = p + '%';
    $('fpLabel').textContent = label || '正在处理…';
    $('fpDetail').textContent = detail || '';
  }
  function hideProgress() {
    const box = $('fetchProgress');
    if (box) box.hidden = true;
  }

  function friendlyError(e) {
    if (!navigator.onLine) return '网络离线，请检查连接';
    if (e && e.status === 0) return '无法连接到后端服务，请确认服务已启动';
    if (e && e.status === 413) return '内容过大，请分批导入';
    if (e && e.status === 400) return '请求有误：' + (e.message || '');
    return '操作失败：' + ((e && e.message) || '未知错误');
  }

  /* ---------- DOM 构建 ---------- */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'text') el.textContent = attrs[k];
      else if (k.startsWith('on') && typeof attrs[k] === 'function') el.addEventListener(k.slice(2), attrs[k]);
      else el.setAttribute(k, attrs[k]);
    }
    append(el, children);
    return el;
  }
  function append(el, c) {
    if (c == null) return;
    if (Array.isArray(c)) return c.forEach((x) => append(el, x));
    if (c instanceof Node) return el.appendChild(c);
    el.appendChild(document.createTextNode(String(c)));
  }

  function highlight(el, text, keywords) {
    const kws = (keywords || []).filter(Boolean).map((k) => k.toLowerCase());
    if (!kws.length) { el.textContent = text; return; }
    const low = text.toLowerCase();
    const ranges = [];
    kws.forEach((k) => {
      let i = 0;
      while ((i = low.indexOf(k, i)) >= 0) { ranges.push([i, i + k.length]); i += k.length; }
    });
    if (!ranges.length) { el.textContent = text; return; }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    ranges.forEach((r) => {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push(r.slice());
    });
    let pos = 0;
    merged.forEach(([s, e]) => {
      if (s > pos) el.appendChild(document.createTextNode(text.slice(pos, s)));
      el.appendChild(h('mark', { text: text.slice(s, e) }));
      pos = e;
    });
    if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
  }

  const STATUS_LABEL = { unknown: '未检测', checking: '检测中', ok: '可用', fail: '不可用', blocked: '无法验证' };

  /** 本页内按频道名聚合同名条目（不改数据，仅展示层） */
  function aggregateByName(items) {
    const map = new Map();
    items.forEach((it) => {
      const key = String(it.name || it.url || '').trim();
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(it);
    });
    return Array.from(map.values()).map((arr) => ({
      primary: arr[0], extras: arr.slice(1), all: arr, name: arr[0].name
    }));
  }

  /** 名称自然排序：CCTV1 < CCTV2 < CCTV10，A < B < C，中文按拼音 */
  const nameCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  /** 画质标签排序权重（用于多地址汇总取最佳） */
  const QUALITY_RANK = { '4K': 4, '1440p': 3, '1080p': 2, '720p': 1, '576p': 0.6, '480p': 0.5, '360p': 0.3 };
  function qualityScore(info) {
    if (!info) return 0;
    const r = QUALITY_RANK[info.quality] || 0;
    const h = Number((/(?:x|×)(\d+)$/i.exec(info.resolution || '') || [])[1] || 0);
    return Math.max(r, h / 1080);
  }
  /** 单条地址的画质短标签（用于地址行） */
  function addrQualityText(it, info) {
    if (info) {
      const q = info.quality || it.quality || '';
      if (q) return info.resolution ? q + ' · ' + info.resolution : q;
      if (info.resolution) return info.resolution;
      return '画质未知';
    }
    return it.quality ? it.quality + ' …' : '探测中…';
  }

  /** 装载全部分组成员的归属映射（供频道页高亮、按钮文案） */
  async function loadGroupMap() {
    try { state.groupMap = (await api('/api/groups/members-map')) || Object.create(null); }
    catch (e) { /* 只读态下接口仍可访问；失败不阻断主列表 */ }
  }
  /** 装载来源级 UA 映射（游客态从 /api/stats 回退） */
  async function loadSourceUaMap() {
    try {
      let list;
      try { list = await api('/api/sources', { noLoginPrompt: true }); }
      catch (e) { const st = await api('/api/stats'); list = (st && st.sources) || []; }
      const m = Object.create(null);
      (list || []).forEach((s) => { if (s.ua) m[s.key] = s.ua; });
      state.sourceUaMap = m;
    } catch (e) { /* 不影响主列表 */ }
  }

  /** 频道所需 UA：频道自身 > 来源 > 全局默认 */
  function uaOf(it) {
    if (!it) return '';
    if (it.userAgent) return it.userAgent;
    const srcs = it.sources || [];
    for (const k of srcs) if (state.sourceUaMap[k]) return state.sourceUaMap[k];
    return (state.settings && state.settings.playback && state.settings.playback.userAgent) || '';
  }

  /** 分组关系变更后同步归属映射并重绘频道列表，使高亮与按钮文案即时生效 */
  async function refreshGroupUi() {
    await loadGroupMap();
    await load();
  }
  function groupsOf(channelId) { return state.groupMap[String(channelId || '')] || []; }
  function groupButtonLabel(channelId) {
    const gs = groupsOf(channelId);
    if (!gs.length) return '加入分组';
    if (gs.length === 1) return '已加入「' + gs[0].name + '」';
    return '已加入 ' + gs.length + ' 个分组';
  }
  function groupButtonTitle(channelId) {
    const gs = groupsOf(channelId);
    return gs.length ? gs.map((g) => g.name + (g.category ? ' / ' + g.category : '')).join('、') : '选择分组订阅';
  }
  function isQualityUnknown(it, info) {
    return !!info && !info.quality && !info.resolution;
  }
  /** 仅对画质未知的地址手动重试，已获取到画质/分辨率时直接返回、绝不二次请求 */
  async function retryQuality(it, onDone) {
    const cur = state.infoCache[it.url];
    if (cur && (cur.quality || cur.resolution)) return;
    try {
      const ua = uaOf(it);
      const info = await api('/api/channel-info?u=' + encodeURIComponent(it.url)
        + '&name=' + encodeURIComponent(it.name || '') + '&refresh=1'
        + (ua ? '&ua=' + encodeURIComponent(ua) : ''));
      state.infoCache[it.url] = info;
      const got = info && (info.quality || info.resolution);
      toast(got ? '已获取画质：' + addrQualityText(it, info) : '重新获取后仍无法解析画质', got ? 'success' : 'warn');
    } catch (e) { toast('重新获取画质失败：' + friendlyError(e), 'error'); }
    finally { if (onDone) onDone(); }
  }

  /** 构建展开详情区域：以地址为维度探测画质/分辨率 + 同名各地址 */
  function buildDetail(group, keywords) {
    const box = h('div', { class: 'item-detail' });
    const infoBox = h('div', { class: 'detail-info' });
    infoBox.appendChild(h('span', { class: 'detail-loading' }, '正在获取各地址画质信息…'));
    box.appendChild(infoBox);
    const primary = group.primary;

    /** 汇总渲染：取画质最佳地址为主，并列出各地址画质分布 */
    const renderInfo = () => {
      infoBox.replaceChildren();
      let best = null, bestScore = -1;
      const dist = new Map();
      group.all.forEach((it) => {
        const info = state.infoCache[it.url];
        if (!info) return;
        const label = addrQualityText(it, info);
        dist.set(label, (dist.get(label) || 0) + 1);
        const sc = qualityScore(info);
        if (sc > bestScore) { bestScore = sc; best = { it, info }; }
      });
      if (best) {
        const { it, info } = best;
        const q = info.quality || it.quality || '';
        if (q) infoBox.appendChild(h('span', { class: 'detail-chip quality' }, '最佳画质 ' + q));
        if (info.resolution) infoBox.appendChild(h('span', { class: 'detail-chip' }, '分辨率 ' + info.resolution));
        if (info.variants > 1) infoBox.appendChild(h('span', { class: 'detail-chip' }, info.variants + ' 个码率'));
        if (info.codecs) infoBox.appendChild(h('span', { class: 'detail-chip' }, '编码 ' + info.codecs.split(',')[0]));
      } else {
        infoBox.appendChild(h('span', { class: 'detail-chip muted' }, '画质未知'));
      }
      if (group.all.length > 1 && dist.size) {
        const parts = Array.from(dist.entries()).map(([k, v]) => k + ' ×' + v);
        infoBox.appendChild(h('span', { class: 'detail-note' }, '各地址：' + parts.join('、')));
      } else if (best) {
        infoBox.appendChild(h('span', { class: 'detail-note' }, best.info.note || ''));
      }
    };

    // 以地址为维度批量探测画质（带缓存，逐条展示在地址行）
    const infoPending = group.all.filter((it) => !state.infoCache[it.url]);
    if (!infoPending.length) {
      renderInfo();
    } else {
      api('/api/channel-info/batch', {
        method: 'POST',
        body: { items: infoPending.map((it) => ({ url: it.url, name: it.name || '', ua: uaOf(it) })) }
      }).then((rows) => {
        (rows || []).forEach((r) => { state.infoCache[r.url] = r; });
        renderInfo();
        refreshAddrQuality();
      }).catch(() => {
        infoPending.forEach((it) => {
          state.infoCache[it.url] = { quality: '', resolution: '', variants: 0, codecs: '', note: '画质获取失败' };
        });
        infoBox.replaceChildren(h('span', { class: 'detail-chip muted' }, '画质获取失败'));
        refreshAddrQuality();
      });
    }

    // EPG 节目单（按需，带缓存）
    if (hasFeature('epg') && state.settings && state.settings.epg && state.settings.epg.enabled) {
      const epgBox = h('div', { class: 'detail-epg' });
      epgBox.appendChild(h('span', { class: 'detail-loading' }, '正在获取节目单…'));
      box.appendChild(epgBox);
      const renderEpg = (data) => {
        epgBox.replaceChildren();
        if (!data.matched) { epgBox.appendChild(h('span', { class: 'detail-chip muted' }, data.message || '未匹配到 EPG 频道')); return; }
        epgBox.appendChild(h('span', { class: 'detail-chip muted' }, data.sourceType === 'source' ? '节目单：来源 EPG' : '节目单：全局 EPG'));
        const mk = (p, tag) => {
          if (!p) return null;
          const t = new Date(p.start), e = new Date(p.stop);
          const hhmm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
          return h('div', { class: 'epg-row' },
            h('span', { class: 'epg-tag' }, tag),
            h('span', { class: 'epg-time' }, hhmm(t) + '-' + hhmm(e)),
            h('span', { class: 'epg-title' }, p.title || '（无标题）'));
        };
        const now = mk(data.current, '正在播出');
        if (now) epgBox.appendChild(now);
        (data.upcoming || []).forEach((p) => { const r = mk(p, '接下来'); if (r) epgBox.appendChild(r); });
        if (!now && !(data.upcoming || []).length) epgBox.appendChild(h('span', { class: 'detail-chip muted' }, '暂无节目数据'));
        // 完整节目表入口
        const fullBtn = h('button', { class: 'btn small', type: 'button' }, '查看完整节目表 ›');
        fullBtn.addEventListener('click', () => openEpgDay(primary.id, data.channel || primary.name));
        epgBox.appendChild(fullBtn);
      };
      const epgKey = primary.id || primary.url;
      if (state.epgCache[epgKey]) renderEpg(state.epgCache[epgKey]);
      else api('/api/epg?id=' + encodeURIComponent(primary.id) + '&limit=3')
        .then((d) => { state.epgCache[epgKey] = d; renderEpg(d); })
        .catch(() => epgBox.replaceChildren(h('span', { class: 'detail-chip muted' }, '节目单未加载')));
    }

    // 同名各地址，逐条可播放 / 复制 / PotPlayer；线路测速后可排序
    const addrBox = h('div', { class: 'detail-addrs' });
    const speedBtn = h('button', { class: 'btn small', type: 'button' }, '测速排序');
    const addrHead = h('div', { class: 'detail-addrs-head' });
    if (group.all.length > 1 && hasFeature('speed')) addrHead.appendChild(speedBtn);
    box.appendChild(addrHead);

    const qualityEls = new Map();
    let refreshAddrQuality = () => {};
    const onQualityDone = () => { renderInfo(); refreshAddrQuality(); };
    const rowsFor = (items) => {
      addrBox.replaceChildren();
      qualityEls.clear();
      items.forEach((it, idx) => {
        const gs = groupsOf(it.id);
        const row = h('div', { class: 'detail-addr' + (gs.length ? ' in-group' : '') });
        const label = group.all.length > 1 ? h('span', { class: 'addr-idx' }, '#' + (idx + 1)) : h('span', { class: 'addr-idx' }, '地址');
        row.appendChild(label);
        const addrFull = it.url + ((it.altUrls || []).length ? '  (+' + it.altUrls.length + ')' : '');
        const urlSpan = h('span', { class: 'addr-url', text: shortUrl(addrFull), title: addrFull });
        row.appendChild(urlSpan);
        const info = state.infoCache[it.url];
        const qSpan = h('span', {
          class: 'addr-quality' + (info && (info.quality || info.resolution) ? ' has-quality' : ''),
          title: (info && info.note) || ''
        }, addrQualityText(it, info));
        const retryBtn = h('button', {
          class: 'btn small retry-quality', type: 'button', title: '重新尝试获取该地址的画质/分辨率'
        }, '重新获取');
        retryBtn.hidden = !isQualityUnknown(it, info);
        retryBtn.addEventListener('click', () => {
          if (retryBtn.disabled) return;
          retryBtn.disabled = true; retryBtn.textContent = '获取中…'; qSpan.textContent = '获取中…';
          retryQuality(it, onQualityDone);
        });
        qualityEls.set(it.url, { qSpan, retryBtn });
        row.appendChild(qSpan);
        row.appendChild(retryBtn);
        if (gs.length) {
          const tags = h('span', { class: 'addr-group-tags', title: gs.map((g) => g.name + (g.category ? ' / ' + g.category : '')).join('、') });
          gs.forEach((g) => tags.appendChild(h('span', { class: 'addr-group-tag' }, g.name + (g.category ? ' · ' + g.category : ''))));
          row.appendChild(tags);
        }
        const srcs = (it.sources || []).join('/');
        if (srcs) row.appendChild(h('span', { class: 'addr-src', text: srcs }));
        const sp = state.speedCache[it.url];
        if (sp) row.appendChild(h('span', { class: 'addr-speed ' + (sp.ok ? 'fast' : 'slow') }, sp.ok ? sp.ms + 'ms' : '不可用'));
        const mc = isMulticast(it.url);
        if (mc) row.appendChild(h('span', { class: 'addr-idx', text: '组播→单播' }));
        row.appendChild(h('button', { class: 'btn small', type: 'button', onclick: () => play(it) }, '播放'));
        row.appendChild(h('button', {
          class: 'btn small', type: 'button',
          onclick: () => { copyText(playableUrl(it)); toast(mc ? '组播单播地址已复制' : (uaOf(it) ? '已复制附带 UA 的代理地址' : '地址已复制'), 'success'); }
        }, mc ? '复制单播' : '复制'));
        row.appendChild(h('button', { class: 'btn small', type: 'button', onclick: () => openPotPlayer(it) }, 'PotPlayer'));
        row.appendChild(h('button', {
          class: 'btn small' + (gs.length ? ' is-joined' : ''), type: 'button',
          'data-admin-only': '1', title: groupButtonTitle(it.id),
          onclick: () => openAddToGroup(it)
        }, groupButtonLabel(it.id)));
        addrBox.appendChild(row);
      });
    };
    rowsFor(group.all);
    // 批量画质探测完成后，逐条更新地址行的画质 chip 与重试按钮（不重绘整行，避免打断交互）
    refreshAddrQuality = () => {
      qualityEls.forEach((pair, url) => {
        const it = group.all.find((x) => x.url === url);
        if (!it) return;
        const info = state.infoCache[url];
        pair.qSpan.textContent = addrQualityText(it, info);
        pair.qSpan.className = 'addr-quality' + (info && (info.quality || info.resolution) ? ' has-quality' : '');
        pair.qSpan.title = (info && info.note) || '';
        pair.retryBtn.hidden = !isQualityUnknown(it, info);
        pair.retryBtn.disabled = false;
        pair.retryBtn.textContent = '重新获取';
      });
    };
    speedBtn.addEventListener('click', async () => {
      speedBtn.disabled = true; speedBtn.textContent = '测速中…';
      try {
        const urls = group.all.map((x) => x.url);
        const r = await api('/api/speed', { method: 'POST', body: { urls, ua: uaOf(group.primary) } });
        const ms = Object.create(null);
        (r.results || []).forEach((x) => { state.speedCache[x.url] = x; ms[x.url] = x.ok ? x.ms : 999999; });
        const sorted = group.all.slice().sort((a, b) => (ms[a.url] ?? 999999) - (ms[b.url] ?? 999999));
        rowsFor(sorted);
        toast(r.fastest ? '已按速度排序，最快线路在前' : '所有线路测速失败', r.fastest ? 'success' : 'warn');
      } catch (e) { toast(friendlyError(e), 'error'); }
      finally { speedBtn.disabled = false; speedBtn.textContent = '测速排序'; }
    });
    box.appendChild(addrBox);
    return box;
  }

  function itemNode(it, keywords, group) {
    group = group || { primary: it, extras: [], all: [it], name: it.name };
    const el = h('div', { class: 'item', role: 'listitem' });
    // 批量选择复选框（含同名组内所有地址）
    const pick = h('input', { class: 'item-pick', type: 'checkbox', 'data-admin-only': '1', title: '选择该频道（含同名地址）' });
    pick.checked = group.all.some((x) => state.selected.has(x.id));
    pick.addEventListener('change', () => {
      group.all.forEach((x) => pick.checked ? state.selected.add(x.id) : state.selected.delete(x.id));
      updateBatchBar();
    });
    el.appendChild(pick);
    const logo = h('div', { class: 'logo' }, (it.name || '?').slice(0, 1));
    const logoSrc = it.logo || it.epgLogo || '';
    if (/^https?:\/\//i.test(logoSrc)) {
      const img = h('img', { src: logoSrc, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('load', () => img.classList.add('loaded'));
      img.addEventListener('error', () => img.remove());
      logo.appendChild(img);
    }
    el.appendChild(logo);

    const mid = h('div');
    const name = h('div', { class: 'name' });
    highlight(name, it.name || it.url, keywords);
    if (group.all.length > 1) name.appendChild(h('span', { class: 'tag multi' }, group.all.length + ' 个地址'));
    mid.appendChild(name);
    const meta = h('div', { class: 'meta-line' });
    // 选中来源后，优先展示该来源自带的分组（vbskycn 的「央视频道」等原文）
    const viewSource = state.viewSource || '';
    const ownGroups = viewSource && it.sourceGroups ? (it.sourceGroups[viewSource] || []) : [];
    const parts = (viewSource ? ownGroups : []).concat([it.countryName, it.cnGroup, it.categoryName, it.quality]).filter(Boolean);
    parts.forEach((p, i) => {
      if (i) meta.appendChild(h('span', { class: 'sep' }, '·'));
      const sp = h('span'); highlight(sp, String(p), keywords); meta.appendChild(sp);
    });
    const st = h('span', { class: 'tag ' + (it.status || 'unknown') }, STATUS_LABEL[it.status] || it.status);
    meta.appendChild(st);
    if (groupsOf(it.id).length) meta.appendChild(h('span', { class: 'tag in-group', title: groupButtonTitle(it.id) }, '已分组'));
    if (it.favorite) meta.appendChild(h('span', { class: 'tag fav' }, '★ 收藏'));
    (it.labels || []).forEach((l) => meta.appendChild(h('span', { class: 'tag' }, l)));
    mid.appendChild(meta);
    const urlFull = it.url + ((it.altUrls || []).length ? '  （+' + it.altUrls.length + ' 备用）' : '');
    mid.appendChild(h('div', { class: 'url-line', text: shortUrl(urlFull), title: urlFull }));
    el.appendChild(mid);

    const acts = h('div', { class: 'actions' });
    const detailBtn = h('button', { class: 'btn small', type: 'button' }, '详情');
    const detailHost = h('div', { class: 'detail-host' });
    let detailOpen = false;
    detailBtn.addEventListener('click', () => {
      detailOpen = !detailOpen;
      if (detailOpen) {
        detailBtn.textContent = '收起';
        detailHost.appendChild(buildDetail(group, keywords));
      } else {
        detailBtn.textContent = '详情';
        detailHost.replaceChildren();
      }
    });
    acts.appendChild(h('button', {
      class: 'btn small' + (it.favorite ? ' is-on' : ''), type: 'button', 'data-admin-only': '1',
      onclick: () => toggleFav(it)
    }, it.favorite ? '已收藏' : '收藏'));
    acts.appendChild(h('button', { class: 'btn small', type: 'button', onclick: () => play(it) }, '播放'));
    acts.appendChild(h('button', {
      class: 'btn small' + (groupsOf(it.id).length ? ' is-joined' : ''), type: 'button',
      'data-admin-only': '1', title: groupButtonTitle(it.id),
      onclick: () => openAddToGroup(it)
    }, groupButtonLabel(it.id)));
    acts.appendChild(h('button', { class: 'btn small', type: 'button', onclick: () => openExternal(it) }, '外部打开'));
    acts.appendChild(detailBtn);
    el.appendChild(acts);
    el.appendChild(detailHost);
    return el;
  }

  function renderEmpty(msg) {
    const box = h('div', { class: 'empty' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M4 7h16M4 12h16M4 17h10');
    p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.6');
    p.setAttribute('stroke-linecap', 'round'); p.setAttribute('fill', 'none');
    svg.appendChild(p); box.appendChild(svg);
    box.appendChild(h('h3', { text: msg || '没有匹配的直播源' }));
    box.appendChild(h('p', { text: '试试调整搜索词或筛选条件，或点「立即归集」拉取最新数据。' }));
    $('list').replaceChildren(box);
  }

  /** 选中来源但未选具体分组时：按该来源自带的分组把本页频道分段呈现 */
  function renderGrouped(items, sourceKey, keywords) {
    const buckets = new Map();
    items.forEach((it) => {
      const gs = (it.sourceGroups && it.sourceGroups[sourceKey]) || [];
      const key = gs.length ? gs.join(' / ') : '未分组';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(it);
    });
    const nodes = [];
    // 分组按分组名字排序，让同类相邻；保持每组内原有顺序
    Array.from(buckets.keys()).sort((a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN')).forEach((g) => {
      const head = h('div', { class: 'group-head' });
      head.appendChild(h('span', { class: 'group-head-name' }, g));
      head.appendChild(h('span', { class: 'group-head-count' }, buckets.get(g).length + ' 条'));
      nodes.push(head);
      aggregateByName(buckets.get(g)).forEach((grp) => nodes.push(itemNode(grp.primary, keywords, grp)));
    });
    $('list').replaceChildren(...nodes);
  }

  /* ---------- 来源 / 来源分组 联动 ---------- */
  async function loadSourceOptions() {
    try {
      // 未登录只读模式下 /api/sources 返回 401，回退到公开的 /api/stats 取来源
      let list;
      try { list = await api('/api/sources', { noLoginPrompt: true }); }
      catch (e) { const st = await api('/api/stats'); list = (st && st.sources) || []; }
      const sel = $('fSource');
      const prev = sel.value;
      // 停用的来源不在首页筛选下拉中展示（管理页仍可见并可重新启用）
      const active = (list || []).filter((s) => s.enabled !== false);
      sel.replaceChildren(h('option', { value: '' }, '全部来源'));
      active.forEach((s) => sel.appendChild(h('option', { value: s.key }, s.name)));
      const stillActive = prev && active.some((s) => s.key === prev);
      if (stillActive) {
        sel.value = prev;
      } else if (prev) {
        // 当前选中的来源被停用或删除：回退到「全部来源」并清空分组联动
        sel.value = '';
        const gsel = $('fSourceGroup');
        gsel.replaceChildren(h('option', { value: '' }, '先选来源'));
        gsel.disabled = true;
        state.page = 1;
        load();
      }
    } catch (e) { /* 来源加载失败不阻断主列表 */ }
  }

  async function loadSourceGroups(sourceKey) {
    const sel = $('fSourceGroup');
    if (!sourceKey) {
      sel.replaceChildren(h('option', { value: '' }, '先选来源'));
      sel.disabled = true;
      return;
    }
    sel.disabled = true;
    sel.replaceChildren(h('option', { value: '' }, '全部分组'));
    try {
      const res = await api('/api/source-groups?source=' + encodeURIComponent(sourceKey));
      const groups = (res && res.groups) || [];
      groups.forEach((g) => sel.appendChild(h('option', { value: g.name }, g.name + '（' + g.count + '）')));
      sel.disabled = false;
    } catch (e) {
      sel.replaceChildren(h('option', { value: '' }, '加载失败'));
      sel.disabled = false;
    }
  }

  /* ---------- 数据加载 ---------- */
  function currentQuery() {
    const sortDir = $('fSort').value.split(':');
    return {
      q: $('q').value.trim(),
      country: $('fCountry').value,
      group: $('fGroup').value,
      source: $('fSource').value,
      sourceGroup: $('fSourceGroup').value,
      status: $('fStatus').value,
      fav: $('tFav').checked ? '1' : '',
      sort: sortDir[0], dir: sortDir[1],
      page: state.page, pageSize: state.pageSize
    };
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    $('subStatus').textContent = '加载中…';
    state.viewSource = $('fSource').value;
    state.viewSourceGroup = $('fSourceGroup').value;
    try {
      const q = currentQuery();
      const clean = {};
      Object.keys(q).forEach((k) => { if (q[k] !== '' && q[k] != null) clean[k] = q[k]; });
      const data = await api('/api/channels?' + new URLSearchParams(clean));
      state.items = data.items; state.total = data.total; state.totalPages = data.totalPages;
      const kws = data.items.length ? q.q.split(/\s+/).filter((x) => x && !x.startsWith('-')) : [];
      if (!state.items.length) renderEmpty();
      else if (state.viewSource && !state.viewSourceGroup) renderGrouped(data.items, state.viewSource, kws);
      else $('list').replaceChildren(...aggregateByName(data.items).map((g) => itemNode(g.primary, kws, g)));
      $('subStatus').textContent = `共 ${data.total} 条 · 第 ${data.page}/${data.totalPages} 页`;
      renderPager();
      $('filterHint').textContent = `本页 ${data.items.length} 条`;
      updateBatchBar();
    } catch (e) {
      $('subStatus').textContent = '加载失败';
      renderEmpty('无法加载数据');
      toast(friendlyError(e), 'error');
    } finally { state.loading = false; }
  }

  function renderPager() {
    // 顶部与底部各渲染一份，翻页无需滚到页面最底端
    ['pager', 'pagerBottom'].forEach((id) => {
      const box = $(id); if (!box) return;
      box.replaceChildren();
      const prev = h('button', { class: 'btn small', type: 'button', onclick: () => { if (state.page > 1) { state.page--; load(); } } }, '上一页');
      prev.disabled = state.page <= 1;
      const next = h('button', { class: 'btn small', type: 'button', onclick: () => { if (state.page < state.totalPages) { state.page++; load(); } } }, '下一页');
      next.disabled = state.page >= state.totalPages;
      box.append(prev, h('span', { class: 'hint', text: ` ${state.page} / ${state.totalPages} ` }), next);
    });
  }

  async function toggleFav(it) {
    try {
      await api('/api/channels/' + encodeURIComponent(it.id), { method: 'PATCH', body: { favorite: !it.favorite } });
      it.favorite = !it.favorite;
      toast(it.favorite ? '已收藏' : '已取消收藏', 'success');
      load();
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  /* ---------- 播放：hls.js 优先，原生 HLS 兜底 ---------- */
  function openExternal(it) {
    window.open(it.url, '_blank', 'noopener,noreferrer');
  }
  /** 是否为 UDP/RTP 组播地址 */
  function isMulticast(url) { return /^(udp|rtp):\/\//i.test(String(url || '').trim()); }

  /** 组播地址转本服务同源 HTTP 单播地址；非组播原样返回 */
  function unicastUrl(url, absolute) {
    if (!isMulticast(url)) return String(url || '');
    return (absolute ? location.origin : '') + '/api/multicast?u=' + encodeURIComponent(String(url).trim());
  }

  /** 识别浏览器无法直接播放的流：UDP 组播 / 裸 TS / 非 HTTP(S) 协议 */
  function streamKind(url) {
    const u = String(url || '');
    if (isMulticast(u)) return { type: 'multicast', label: 'UDP 组播' };
    if (!/^https?:/i.test(u)) return { type: 'external', label: '非 HTTP(S) 协议' };
    let path = '';
    try { path = new URL(u).pathname + new URL(u).search; } catch (e) { path = u; }
    // 组播转 HTTP（如 /rtp/239.x.x.x:5146）与裸 TS 流，浏览器 <video> 无法解码
    if (/\/rtp\//i.test(path) || /239\.\d+\.\d+\.\d+/i.test(u)) return { type: 'rawts', label: '组播 / 裸 TS 流' };
    if (/\.ts(?:[?#]|$)/i.test(path)) return { type: 'rawts', label: '裸 TS 流' };
    return { type: 'hls', label: '' };
  }

  /** 超长频道地址折叠显示：保留协议+域名+路径与关键参数前缀，title 保留完整地址 */
  function shortUrl(raw) {
    const s = String(raw || '');
    if (s.length <= 100) return s;
    try {
      const u = new URL(s);
      let q = u.search.slice(1);
      if (q.length > 60) {
        const parts = q.split('&');
        q = parts.slice(0, 2).map((p) => (p.length > 30 ? p.slice(0, 30) + '…' : p)).join('&')
          + (parts.length > 2 ? '&…' : '');
      }
      return u.origin + u.pathname + (q ? '?' + q : '');
    } catch (e) { return s.slice(0, 70) + '…' + s.slice(-20); }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    ta.remove();
  }

  /** 给外部播放器使用的地址：组播转单播；需要 UA 时走同源代理附带 UA */
  function playableUrl(it) {
    if (isMulticast(it.url)) return unicastUrl(it.url, true);
    const ua = uaOf(it);
    return ua ? location.origin + proxied(it.url, false, ua) : it.url;
  }

  /** 用 PotPlayer 协议拉起本地播放器；组播转 HTTP 单播，需 UA 的地址走同源代理附带 UA */
  function openPotPlayer(it) {
    const target = playableUrl(it);
    copyText(target);
    const a = h('a', { href: 'potplayer://' + target });
    document.body.appendChild(a); a.click(); a.remove();
    toast(isMulticast(it.url) ? '已拉起 PotPlayer 播放组播单播流；若无反应，单播地址已复制' : '已尝试拉起 PotPlayer；若无反应，地址已复制，请手动粘贴播放', 'success');
  }

  /** 把源地址包成本服务同源代理地址：绕过源站 Referer 防盗链、附带所需 UA；HEVC 走转码分支 */
  function proxied(u, transcode, ua) {
    return '/api/stream?u=' + encodeURIComponent(u)
      + (transcode ? '&transcode=1' : '')
      + (ua ? '&ua=' + encodeURIComponent(ua) : '');
  }

  /** 播放前探测编码：H.265 无转码能力时明确提示，不再静默“有声音没画面” */
  async function inspectStream(u, ua) {
    try {
      return await api('/api/stream-info?u=' + encodeURIComponent(u) + (ua ? '&ua=' + encodeURIComponent(ua) : ''));
    } catch (e) {
      return { videoCodec: 'unknown', browserPlayable: true, transcode: false, note: '' }; // 探测失败不阻断播放
    }
  }

  async function play(it) {
    state.currentPlayItem = it;
    $('playerTitle').textContent = it.name;
    $('playerMsg').textContent = '正在加载…';
    const hint = $('playerHint');
    hint.hidden = true; hint.textContent = '';
    openDlg('dlgPlayer');
    const video = $('player');
    if (hls) { hls.destroy(); hls = null; }
    video.pause();
    video.removeAttribute('src');
    const url = it.url;
    const ua = uaOf(it);
    const urls = [url].concat(it.altUrls || []);
    let idx = 0;
    let netRetry = 0;
    let mediaRecovered = false;

    const kind = streamKind(url);
    if (kind.type === 'multicast') {
      const u = unicastUrl(url, true);
      $('playerMsg').textContent = '已转为 HTTP 单播：' + u;
      hint.hidden = false;
      hint.textContent = '本机已加入 UDP 组播组并将 TS 流转为 HTTP 单播（' + u + '）。浏览器不支持裸 TS 解码，请点「用 PotPlayer 打开」或「复制单播地址」用 VLC / PotPlayer 观看。需确保本机网卡能收到该组播且已开启 IGMP。';
      return;
    }
    if (kind.type !== 'hls') {
      // 浏览器无法直接解码这类流，明确告知并引导用 PotPlayer，不再空转 hls.js
      $('playerMsg').textContent = '该地址为' + kind.label + '，浏览器无法直接播放';
      hint.hidden = false;
      hint.textContent = '此源在服务端检测为「可用」（能连上并有数据），但浏览器不支持裸 TS / 组播流解码，也不支持该协议。点「用 PotPlayer 打开」即可正常观看。';
      return;
    }

    // 探测编码：H.265 且本机无转码器 → 明确提示，不进入播放器
    $('playerMsg').textContent = '正在检测视频编码…';
    const info = await inspectStream(url, ua);
    if (info.videoCodec === 'hevc' && !info.transcode) {
      video.removeAttribute('src');
      $('playerMsg').textContent = '该源为 H.265 编码，浏览器无法解码画面';
      hint.hidden = false;
      hint.textContent = (info.note || '') + '。浏览器可能只播放出声音而没有画面，请点「用 PotPlayer 打开」观看（PotPlayer 自带 H.265 解码器）。';
      return;
    }
    const transcode = !!info.transcode;

    function fail(title, detail) {
      $('playerMsg').textContent = title;
      hint.hidden = false;
      hint.textContent = detail;
    }
    function tryNative(u) {
      video.src = u;
      video.play().then(() => {
        $('playerMsg').textContent = transcode ? '播放中 · H.265 已转为 H.264' : '原生播放中';
      }).catch(() => fail('播放失败：浏览器无法播放该源', '可点「用 PotPlayer 打开」观看。'));
    }
    function tryUrl(u) {
      // 切换备用地址前先销毁旧实例，避免多个 hls 同时绑定同一个 video
      if (hls) { hls.destroy(); hls = null; }
      mediaRecovered = false;
      // 一律走同源代理：服务端以不带 Referer 的方式回源，绕过源站防盗链
      const via = proxied(u, transcode, ua);
      const fullText = u + ((it.altUrls || []).length ? '  （+' + it.altUrls.length + ' 备用）' : '');
      $('playerMsg').textContent = (transcode ? '加载并转码：' : '加载：') + shortUrl(u);
      $('playerMsg').title = fullText;
      const hasHls = !!(window.Hls && window.Hls.isSupported());
      const canNative = video.canPlayType('application/vnd.apple.mpegurl');
      // Chrome/Edge 部分版本 canPlayType 返回 "maybe" 但无法原生解 HLS，故优先 hls.js
      if (!hasHls && canNative) { tryNative(via); return; }
      if (!hasHls) {
        $('playerMsg').textContent = '当前浏览器不支持 HLS，请用「用 PotPlayer 打开」';
        return;
      }
      hls = new window.Hls({ enableWorker: true, lowLatencyMode: false });
      hls.loadSource(via);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        $('playerMsg').textContent = transcode ? '播放中 · H.265 已转为 H.264' : '播放中 · 已通过同源中转';
        hint.hidden = true;
        video.play().catch(() => {});
      });
      hls.on(window.Hls.Events.ERROR, (evt, data) => {
        if (!data.fatal) return;
        const d = data.details || '';
        const resp = data.response || {};
        const code = resp.code;
        // 关键修复：任何 fatal 错误都要给出明确文案，绝不空转在“加载：xxx”
        if (code === 403 || code === 401) {
          fail('加载失败：源站拒绝访问（HTTP ' + code + '）',
            '源站启用了防盗链、访问限制或要求特定 User-Agent。可点「设置 UA」后重试，或用「用 PotPlayer 打开」观看。');
          return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          if (netRetry < 1 && idx >= urls.length - 1) {
            netRetry++;
            $('playerMsg').textContent = '网络波动，正在重试（1/1）…';
            hls.startLoad();
          } else if (idx < urls.length - 1) {
            idx++; netRetry = 0;
            tryUrl(urls[idx]);
          } else {
            fail('加载失败：无法获取播放数据',
              '可能是源站限制、网络不通或地址已失效。请点「用 PotPlayer 打开」或「复制地址」。');
          }
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          if (!mediaRecovered) { mediaRecovered = true; hls.recoverMediaError(); }
          else fail('播放失败：媒体数据无法解码', '请点「用 PotPlayer 打开」观看。');
          return;
        }
        if (idx < urls.length - 1) { idx++; netRetry = 0; tryUrl(urls[idx]); }
        else fail('播放失败：' + (d || '未知错误'), '请点「用 PotPlayer 打开」或「复制地址」。');
      });
    }
    tryUrl(urls[0]);
  }

  /* ---------- 弹窗 ---------- */
  function openDlg(id) { const d = $(id); if (d && !d.open) d.showModal(); }
  function closeDlg(id) { const d = $(id); if (d && d.open) d.close(); }

  /* 点击弹框外的空白处（遮罩）即可关闭；点击弹框内部不关闭 */
  function bindBackdropClose() {
    document.querySelectorAll('dialog.dlg').forEach((dlg) => {
      // 登录框不可点遮罩关闭，确保未登录时无法操作背景按钮
      if (dlg.id === 'dlgLogin') return;
      dlg.addEventListener('click', (e) => {
        if (e.target !== dlg) return;
        const r = dlg.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) closeDlg(dlg.id);
      });
    });
  }
  function setMsg(el, kind, text) { el.className = 'form-msg ' + (kind || ''); el.textContent = text || ''; }

  async function doImport() {
    const msg = $('importMsg');
    $('btnImportRun').disabled = true;
    try {
      const res = await api('/api/import', {
        method: 'POST',
        body: { text: $('importText').value, probe: $('importProbe').checked }
      });
      let t = `导入成功：新增 ${res.added} 条，合并 ${res.merged} 条（格式：${res.format}）`;
      if (res.warnings.length) t += '。注意：' + res.warnings.join('；');
      setMsg(msg, 'ok', t);
      toast('已导入 ' + res.added + ' 条', 'success');
      state.page = 1;
      loadSourceOptions();
      if ($('fSource').value) loadSourceGroups($('fSource').value);
      load();
    } catch (e) {
      setMsg(msg, 'error', friendlyError(e));
    } finally { $('btnImportRun').disabled = false; }
  }

  let editingSourceKey = null;

  function openSourceForm(src) {
    editingSourceKey = src ? src.key : null;
    $('seTitle').textContent = src ? '编辑来源' : '添加来源';
    $('asName').value = src ? src.name : '';
    $('asType').value = src ? src.type : 'm3u';
    $('asUrl').value = src ? (src.url || '') : '';
    $('asProxy').value = src ? (src.proxy || '') : '';
    $('asUa').value = src ? (src.ua || '') : '';
    $('asEpg').value = src ? (src.epgUrl || '') : '';
    setMsg($('asMsg'), '', '');
    openDlg('dlgSourceEdit');
  }

  async function loadSources() {
    try {
      const list = await api('/api/sources');
      const box = $('sourceList'); box.replaceChildren();
      list.forEach((s) => {
        const row = h('div', { class: 'source' + (s.enabled ? '' : ' source-off') });
        const left = h('div');
        const nameEl = h('div', { class: 's-name' }, s.name);
        nameEl.appendChild(h('span', { class: (s.enabled ? 'badge-on' : 'badge-off') }, s.enabled ? '启用' : '停用'));
        left.appendChild(nameEl);
        const metaText = s.type + (s.epgUrl ? (' · EPG ' + (s.epgManual ? '手动' : '自带')) : '') + (s.proxy ? ' · 专用代理 ' + s.proxy : '') + (s.ua ? ' · UA ' + s.ua : '') + (s.license ? ' · ' + s.license : '') + (s.lastCount ? ' · 上次 ' + s.lastCount + ' 条' : '');
        left.appendChild(h('div', { class: 'hint', title: metaText }, metaText));
        row.appendChild(left);
        const acts = h('div', { class: 'tool-group' });
        // 启用 / 停用切换
        const toggleBtn = h('button', {
          class: 'btn small' + (s.enabled ? '' : ' btn-on'), type: 'button',
          title: s.enabled ? '停用后不再参与自动归集' : '启用后参与自动归集'
        }, s.enabled ? '停用' : '启用');
        toggleBtn.addEventListener('click', async () => {
          try {
            await api('/api/sources/' + encodeURIComponent(s.key), { method: 'PATCH', body: { enabled: !s.enabled } });
            loadSources();
            await loadSourceOptions();
            toast('已' + (s.enabled ? '停用' : '启用') + '来源：' + s.name, 'success');
          } catch (e) { toast(friendlyError(e), 'error'); }
        });
        acts.appendChild(toggleBtn);
        const updBtn = h('button', { class: 'btn small', type: 'button' }, '更新');
        if (!s.enabled) {
          updBtn.disabled = true;
          updBtn.title = '来源已停用，请先启用后再更新';
        } else {
          updBtn.addEventListener('click', () => doFetchOne(s.key, s.name, updBtn));
        }
        acts.appendChild(updBtn);
        acts.appendChild(h('button', {
          class: 'btn small', type: 'button',
          title: '仅当该来源没有有效自带分组（或只有一个来源级大分组）时，按央视/卫视/其他重新归类已入库频道',
          onclick: async () => {
            try {
              const r = await api('/api/sources/' + encodeURIComponent(s.key) + '/regroup', { method: 'POST', body: {} });
              if (!r.applied) { toast('该来源已有有效自带分组，无需重新分组', 'warn'); return; }
              if ($('fSource').value) await loadSourceGroups($('fSource').value);
              load();
              toast('已按关键词重新分组：' + Object.entries(r.counts).map(([k, v]) => k + ' ' + v + ' 条').join('、'), 'success');
            } catch (e) { toast(friendlyError(e), 'error'); }
          }
        }, '重新分组'));
        acts.appendChild(h('button', { class: 'btn small', type: 'button', onclick: () => openSourceForm(s) }, '编辑'));
        acts.appendChild(h('button', {
          class: 'btn small', type: 'button', title: '删除该来源的全部频道（含分组订阅中的对应频道）',
          onclick: async () => {
            const okClear = await askConfirm('清空来源',
              '确定清空来源「' + s.name + '」的全部频道吗？\n\n· 将删除该来源归集入库的所有频道；\n· 若这些频道已加入分组订阅，会一并从分组中移除；\n· 来源本身保留，下次归集可重新抓取。\n\n此操作不可撤销。',
              { okText: '确认清空', danger: true });
            if (!okClear) return;
            try {
              const r = await api('/api/sources/' + encodeURIComponent(s.key) + '/channels', { method: 'DELETE' });
              loadSources(); await loadSourceOptions();
              if ($('fSource').value) await loadSourceGroups($('fSource').value);
              load();
              toast('已清空「' + s.name + '」的 ' + r.removed + ' 个频道', 'success');
            } catch (e) { toast(friendlyError(e), 'error'); }
          }
        }, '清空'));
        acts.appendChild(h('button', {
          class: 'btn small danger', type: 'button', onclick: async () => {
            const okDel = await askConfirm('删除来源',
              '确定删除来源「' + s.name + '」？已入库的频道不会删除，但下次归集不再从该来源抓取。',
              { okText: '删除', danger: true });
            if (!okDel) return;
            try { await api('/api/sources/' + encodeURIComponent(s.key), { method: 'DELETE' }); loadSources(); await loadSourceOptions(); toast('已删除来源：' + s.name, 'success'); }
            catch (e) { toast(friendlyError(e), 'error'); }
          }
        }, '删除'));
        row.appendChild(acts);
        box.appendChild(row);
      });
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  async function loadStats() {
    try {
      const s = await api('/api/stats');
      const box = $('statsBody'); box.replaceChildren();
      const card = (k, v) => h('div', { class: 'stat-card' }, [h('div', { class: 'stat-num', text: String(v) }), h('div', { class: 'stat-key', text: k })]);
      box.appendChild(card('总频道数', s.total));
      box.appendChild(card('收藏', s.favorite));
      Object.keys(s.byStatus || {}).forEach((k) => box.appendChild(card(STATUS_LABEL[k] || k, s.byStatus[k])));
      Object.keys(s.cnGroups || {}).forEach((k) => box.appendChild(card('国内·' + k, s.cnGroups[k])));
      const f = s.fetch || {};
      box.appendChild(card('自动归集', f.autoFetch ? ('开 / ' + f.intervalMin + '分') : '关'));
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  /** 轮询进度：pollFn 返回 { running, progress }，done 为完成后回调 */
  function pollProgress(pollFn, render, done) {
    let last = null;
    const timer = setInterval(async () => {
      try {
        last = await pollFn();
        render(last);
        if (!last || !last.running) { clearInterval(timer); done(last); }
      } catch (e) { /* 轮询失败不中断主流程 */ }
    }, 400);
    return () => clearInterval(timer);
  }

  async function doFetch() {
    const btn = $('btnFetch'); btn.disabled = true;
    $('subStatus').textContent = '正在归集…';
    showProgress(2, '正在连接归集服务…', '准备来源列表');
    let stopped = false;
    const stopPoll = pollProgress(
      () => api('/api/fetch-status'),
      (s) => {
        const p = s && s.progress;
        if (!p) return;
        const pct = p.total ? (p.done / p.total) * 100 : 5;
        showProgress(pct, '正在归集来源 ' + (p.current || 0) + ' / ' + (p.total || 0),
          p.currentName ? ('当前：' + p.currentName) : '准备中…');
      },
      () => { stopped = true; }
    );
    try {
      const r = await api('/api/fetch', { method: 'POST', body: {} });
      stopPoll();
      const results = r.results || [];
      const errs = results.filter((x) => !x.ok);
      const added = results.reduce((a, b) => a + (b.added || 0), 0);
      showProgress(100, '归集完成', results.length + ' 个来源 · 新增 ' + added + ' 条' + (errs.length ? ' · ' + errs.length + ' 个失败' : ''));
      toast(`归集完成：新增 ${added} 条${errs.length ? '，' + errs.length + ' 个来源失败' : ''}`, errs.length ? 'warn' : 'success');
      setTimeout(hideProgress, 1800);
      state.page = 1;
      // 归集完成后立即刷新来源与分组下拉（新增来源无需刷新网页）
      await loadSourceOptions();
      if ($('fSource').value) await loadSourceGroups($('fSource').value);
      load();
    } catch (e) {
      stopPoll();
      hideProgress();
      toast(friendlyError(e), 'error');
      $('subStatus').textContent = '归集失败';
    } finally { btn.disabled = false; }
  }

  /** 单独更新一个来源：复用归集进度条，完成后刷新列表与该来源下拉 */
  async function doFetchOne(key, name, btn) {
    if (btn) btn.disabled = true;
    $('subStatus').textContent = '正在更新来源…';
    showProgress(5, '正在更新「' + name + '」', '仅更新该来源，不影响其他来源');
    try {
      const r = await api('/api/fetch', { method: 'POST', body: { keys: [key] } });
      const one = (r.results || [])[0] || {};
      showProgress(100, '来源更新完成', name + ' · 新增 ' + (one.added || 0) + ' 条 · 合并 ' + (one.merged || 0) + ' 条' + (one.ok ? '' : ' · 失败'));
      toast(one.ok
        ? `「${name}」更新完成：新增 ${one.added || 0} 条，合并 ${one.merged || 0} 条`
        : `「${name}」更新失败：${one.error || '未知错误'}`, one.ok ? 'success' : 'error');
      setTimeout(hideProgress, 1800);
      await loadSourceOptions();
      if ($('fSource').value) await loadSourceGroups($('fSource').value);
      load();
      loadSources();
    } catch (e) {
      hideProgress();
      toast(friendlyError(e), 'error');
    } finally { if (btn) btn.disabled = false; }
  }

  /** 检测范围：group=当前筛选全部频道；source=当前来源全部频道 */
  async function doProbeScope(scope) {
    const btn = scope === 'source' ? $('btnProbeSource') : $('btnProbeGroup');
    if (scope === 'source' && !$('fSource').value) {
      toast('请先选择数据来源，再检测本来源', 'warn'); return;
    }
    if (scope === 'group' && !state.total) { toast('当前筛选没有可检测的频道', 'warn'); return; }
    btn.disabled = true;
    const q = currentQuery();
    delete q.page; delete q.pageSize; delete q.sort; delete q.dir;
    showProgress(2, '正在发起检测…', '准备检测范围');
    let stopped = false;
    const stopPoll = pollProgress(
      () => api('/api/probe-status'),
      (s) => {
        const p = s && s.progress;
        if (!p || !p.total) return;
        showProgress((p.checked / p.total) * 100, '正在检测 ' + (p.checked || 0) + ' / ' + p.total,
          '范围：' + (scope === 'source' ? '本来源' : '本分组'));
      },
      () => { stopped = true; }
    );
    try {
      const r = await api('/api/probe-scope?' + new URLSearchParams(q), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { scope }
      });
      stopPoll();
      showProgress(100, '检测完成', '共 ' + r.total + ' 条 · 可用 ' + r.ok + ' · 不可用 ' + r.fail + ' · 无法验证 ' + r.blocked);
      toast(`检测完成 ${r.checked} 条（可用 ${r.ok}）`, 'success');
      setTimeout(hideProgress, 2200);
      load();
    } catch (e) {
      stopPoll();
      hideProgress();
      toast(friendlyError(e), 'error');
    } finally { btn.disabled = false; }
  }

  function doExport() {
    const lines = ['#EXTM3U'];
    state.items.forEach((it) => {
      const attrs = ['-1'];
      if (it.channelId) attrs.push(`tvg-id="${it.channelId}"`);
      if (it.logo) attrs.push(`tvg-logo="${it.logo}"`);
      if (it.cnGroup || it.categoryName) attrs.push(`group-title="${it.cnGroup || it.categoryName}"`);
      lines.push('#EXTINF:' + attrs.join(' ') + ',' + it.name);
      lines.push(it.url);
    });
    const blob = new Blob([lines.join('\n')], { type: 'audio/x-mpegurl;charset=utf-8' });
    const a = h('a', { href: URL.createObjectURL(blob), download: '直播源.m3u8' });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('已导出本页 ' + state.items.length + ' 条', 'success');
  }

  /* ---------- 频道加入分组（频道行按钮） ---------- */
  let atgChannel = null;
  let atgOriginal = [];

  async function openAddToGroup(it) {
    batchGroupIds = null; // 单地址模式，清除可能的批量状态
    atgChannel = it;
    const urlText = String(it.url || '');
    $('atgChannel').replaceChildren(
      h('div', {}, '频道：' + (it.name || '') + '（仅作用于该条地址）'),
      h('div', { class: 'atg-addr', text: urlText })
    );
    $('atgNewName').value = '';
    const list = $('atgList'); list.replaceChildren();
    try {
      const [groups, joined] = await Promise.all([
        api('/api/groups'),
        api('/api/groups/of-channel?channelId=' + encodeURIComponent(it.id))
      ]);
      atgOriginal = joined.slice();
      if (!groups.length) {
        list.appendChild(h('p', { class: 'hint' }, '还没有分组，可在上方输入名称新建并加入。'));
      } else {
        groups.forEach((g) => {
          const row = h('label', { class: 'atg-row' });
          const cb = h('input', { type: 'checkbox' });
          cb.checked = atgOriginal.indexOf(g.id) >= 0;
          cb.dataset.groupId = g.id;
          row.appendChild(cb);
          row.appendChild(h('span', {}, g.name + '（' + g.member_count + '）'));
          list.appendChild(row);
        });
      }
      openDlg('dlgAddToGroup');
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  async function applyAddToGroup() {
    // 批量模式：只把勾选的分组加入，不做移出
    if (batchGroupIds && batchGroupIds.length) return applyBatchGroup();
    if (!atgChannel) return;
    const checked = Array.from($('atgList').querySelectorAll('input[type=checkbox]:checked')).map((c) => c.dataset.groupId);
    const toAdd = checked.filter((id) => atgOriginal.indexOf(id) < 0);
    const toRemove = atgOriginal.filter((id) => checked.indexOf(id) < 0);
    let msg = '分组未变化', kind = 'success';
    try {
      for (const gid of toAdd) await api('/api/groups/members', { method: 'POST', body: { groupId: gid, channelIds: [atgChannel.id] } });
      for (const gid of toRemove) await api('/api/groups/members', { method: 'DELETE', body: { groupId: gid, channelIds: [atgChannel.id] } });
      if (toAdd.length || toRemove.length) {
        msg = `已更新「${atgChannel.name || '该频道'}」该条地址的分组：加入 ${toAdd.length} 个，移出 ${toRemove.length} 个`;
      }
    } catch (e) { msg = friendlyError(e); kind = 'error'; }
    // 必须先关弹窗再提示：toast 会挂进当前打开的弹窗内，随弹窗关闭而消失
    closeDlg('dlgAddToGroup');
    toast(msg, kind);
    if (kind === 'success') refreshGroupUi();
  }

  async function createGroupAndAdd() {
    const name = $('atgNewName').value.trim();
    if (!name) { toast('请输入分组名称', 'warn'); return; }
    try {
      const g = await api('/api/groups', { method: 'POST', body: { name } });
      const ids = (batchGroupIds && batchGroupIds.length) ? currentBatchIds() : (atgChannel ? [atgChannel.id] : []);
      if (!ids.length) return;
      await api('/api/groups/members', { method: 'POST', body: { groupId: g.id, channelIds: ids } });
      const nameMsg = '已新建分组「' + name + '」并加入 ' + ids.length + ' 个频道';
      $('atgNewName').value = '';
      if (batchGroupIds && batchGroupIds.length) {
        state.selected.clear(); updateBatchBar();
        loadBatchGroupCheckboxes();
      }
      else openAddToGroup(atgChannel); // 重新载入勾选状态
      toast(nameMsg, 'success');
      refreshGroupUi();
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  /* ---------- 自定义分组与订阅 ---------- */
  let currentGroup = null;

  async function loadGroups(selectId) {
    try {
      const groups = await api('/api/groups');
      const box = $('groupList'); box.replaceChildren();
      if (!groups.length) box.appendChild(h('p', { class: 'hint' }, '还没有分组，先在上方输入名称新建。'));
      groups.forEach((g) => {
        const row = h('div', { class: 'group-item' + (selectId === g.id ? ' active' : '') });
        const main = h('button', { class: 'btn small', type: 'button' }, g.name + '（' + g.member_count + '）');
        main.addEventListener('click', () => selectGroup(g.id));
        row.appendChild(main);
        const rename = h('button', { class: 'btn small ghost', type: 'button', title: '重命名' }, '改名');
        rename.addEventListener('click', async () => {
          const name = await askPrompt('重命名分组', '请输入新的分组名称', g.name, { okText: '保存' });
          if (!name) return;
          try { await api('/api/groups/' + encodeURIComponent(g.id), { method: 'PATCH', body: { name } }); loadGroups(g.id); if (currentGroup === g.id) showGroupDetail(g.id); }
          catch (e) { toast(friendlyError(e), 'error'); }
        });
        row.appendChild(rename);
        const del = h('button', { class: 'btn small danger', type: 'button', title: '删除分组' }, '删除');
        del.addEventListener('click', async () => {
          const okDelGroup = await askConfirm('删除分组', '确定删除分组「' + g.name + '」？订阅地址会立即失效。', { okText: '删除', danger: true });
          if (!okDelGroup) return;
          try { await api('/api/groups/' + encodeURIComponent(g.id), { method: 'DELETE' }); if (currentGroup === g.id) currentGroup = null; loadGroups(); $('groupDetail').replaceChildren(h('p', { class: 'hint' }, '请在左侧选择一个分组')); toast('已删除分组', 'success'); }
          catch (e) { toast(friendlyError(e), 'error'); }
        });
        row.appendChild(del);
        box.appendChild(row);
      });
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  async function selectGroup(id) {
    currentGroup = id;
    loadGroups(id);
    await showGroupDetail(id);
  }

  async function showGroupDetail(id) {
    const box = $('groupDetail'); box.replaceChildren();
    try {
      const g = await api('/api/groups/' + encodeURIComponent(id));
      // 订阅地址
      const subBox = h('div', { class: 'group-sub' });
      subBox.appendChild(h('h3', {}, '订阅地址'));
      // 订阅模式：全代理 / 直连原生 / 混合（需 UA 仍走代理）
      const modeRow = h('div', { class: 'tool-group' });
      const modeSel = h('select', { class: 'inp sub-mode-sel', title: '选择订阅地址输出方式' });
      [['proxy', '全部经同源代理（默认，自动带 UA / 绕过防盗链）'],
        ['direct', '直连原生地址（M3U 附带 #EXTVLCOPT UA）'],
        ['hybrid', '混合：无 UA 直连，需 UA 仍走代理（推荐）']].forEach(([v, label]) => {
        const opt = h('option', { value: v }, label);
        opt.selected = (v === (g.subscription_mode || 'proxy'));
        modeSel.appendChild(opt);
      });
      const modeSave = h('button', { class: 'btn small primary', type: 'button' }, '保存订阅模式');
      modeSave.addEventListener('click', async () => {
        try {
          await api('/api/groups/' + encodeURIComponent(id), { method: 'PATCH', body: { subscriptionMode: modeSel.value } });
          toast('订阅模式已更新：' + modeSel.options[modeSel.selectedIndex].textContent, 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      modeRow.appendChild(modeSel); modeRow.appendChild(modeSave);
      subBox.appendChild(modeRow);
      subBox.appendChild(h('div', { class: 'hint' },
        '直连模式只在获取订阅时访问本服务，播放地址直接指向源站；若源要求特殊 UA（如肥羊 qqlive），M3U 会写入 #EXTVLCOPT 供兼容播放器读取。混合模式让需 UA 的频道继续走同源代理，兼顾直连与可用性。'));
      const token = g.token;
      let m3uUrl = '';
      [['m3u', 'M3U（推荐）'], ['txt', 'TXT（名称+地址）']].forEach(([fmt, label]) => {
        const url = location.origin + '/sub/' + encodeURIComponent(token) + '?format=' + fmt;
        if (fmt === 'm3u') m3uUrl = url;
        const line = h('div', { class: 'sub-line' });
        const input = h('input', { class: 'inp', type: 'text', readonly: 'readonly' }); input.value = url;
        line.appendChild(input);
        const cp = h('button', { class: 'btn small', type: 'button' }, '复制');
        cp.addEventListener('click', () => { copyText(url); toast('订阅地址已复制', 'success'); });
        line.appendChild(cp);
        if (fmt === 'm3u') {
          const qrBtn = h('button', { class: 'btn small', type: 'button' }, '二维码');
          const qrHost = h('div', { class: 'sub-qr' });
          qrBtn.addEventListener('click', () => {
            if (qrHost.childElementCount) { qrHost.replaceChildren(); qrBtn.textContent = '二维码'; return; }
            if (window.QRCode && window.QRCode.svg) {
              qrHost.innerHTML = window.QRCode.svg(m3uUrl, { cell: 5, quiet: 3 });
              qrBtn.textContent = '收起二维码';
              subBox.appendChild(qrHost);
            } else toast('二维码组件未加载', 'warn');
          });
          line.appendChild(qrBtn);
          subBox.appendChild(qrHost);
        }
        subBox.appendChild(h('div', { class: 'hint' }, label));
        subBox.appendChild(line);
      });
      if (hasFeature('epg')) {
        const epgUrl = location.origin + '/epg/' + encodeURIComponent(token) + '.xml';
        const eline = h('div', { class: 'sub-line' });
        const einput = h('input', { class: 'inp', type: 'text', readonly: 'readonly' }); einput.value = epgUrl;
        const ecp = h('button', { class: 'btn small', type: 'button' }, '复制');
        ecp.addEventListener('click', () => { copyText(epgUrl); toast('EPG 地址已复制', 'success'); });
        eline.appendChild(einput); eline.appendChild(ecp);
        subBox.appendChild(h('div', { class: 'hint' }, '分组节目单 XMLTV（来源 EPG 优先、全局兜底）'));
        subBox.appendChild(eline);
        subBox.appendChild(h('div', { class: 'hint' },
          'M3U 已内置 x-tvg-url、真实 tvg-id 与 tvg-logo：支持 x-tvg-url 的播放器添加 M3U 后会自动加载节目单和台标；不识别 x-tvg-url 的播放器可手动填入上方 EPG 地址。'));
      }
      box.appendChild(subBox);

      /* ---- 订阅令牌控制：撤销 / 过期 / 限次 / 重新生成 ---- */
      const ctl = h('div', { class: 'token-ctl' });
      ctl.appendChild(h('h3', {}, '订阅令牌控制'));
      const statusLine = h('div', { class: 'hint' });
      const parts = [];
      parts.push(g.token_enabled ? '状态：有效' : '状态：已撤销');
      if (g.token_expires_at) {
        parts.push('过期时间：' + new Date(g.token_expires_at).toLocaleString('zh-CN'));
      } else parts.push('过期时间：永久');
      if (g.token_max_hits > 0) parts.push('次数上限：' + g.token_max_hits + '（已用 ' + g.token_hits + '）');
      else parts.push('次数上限：不限（已用 ' + g.token_hits + '）');
      statusLine.textContent = parts.join(' · ');
      ctl.appendChild(statusLine);

      const ctlRow = h('div', { class: 'tool-group' });
      const revokeBtn = h('button', { class: 'btn small', type: 'button' }, g.token_enabled ? '撤销令牌' : '恢复令牌');
      revokeBtn.addEventListener('click', async () => {
        try {
          await api('/api/groups/' + encodeURIComponent(id) + '/token', { method: 'PATCH', body: { enabled: !g.token_enabled } });
          toast(g.token_enabled ? '令牌已撤销，订阅地址立即失效' : '令牌已恢复', 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      ctlRow.appendChild(revokeBtn);

      const regenBtn = h('button', { class: 'btn small', type: 'button' }, '重新生成令牌');
      regenBtn.addEventListener('click', async () => {
        const okd = await askConfirm('重新生成令牌', '将生成新的订阅地址，旧地址立即失效。确定继续？', { okText: '重新生成', danger: true });
        if (!okd) return;
        try {
          await api('/api/groups/' + encodeURIComponent(id) + '/token', { method: 'PATCH', body: { regenerate: true } });
          toast('令牌已重新生成，旧地址已失效', 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      ctlRow.appendChild(regenBtn);

      const expBtn = h('button', { class: 'btn small', type: 'button' }, '设置过期');
      expBtn.addEventListener('click', async () => {
        const cur = g.token_expires_at ? new Date(g.token_expires_at).toISOString().slice(0, 10) : '';
        const v = await askPrompt('设置过期时间', '填入日期（如 2027-01-01）表示到期后订阅失效；留空表示永久有效。', cur);
        if (v === null) return;
        const s = String(v).trim();
        let expiresAt = 0;
        if (s) {
          const t = Date.parse(s + (s.length === 10 ? 'T23:59:59' : ''));
          if (isNaN(t)) { toast('日期格式无法识别', 'error'); return; }
          expiresAt = t;
        }
        try {
          await api('/api/groups/' + encodeURIComponent(id) + '/token', { method: 'PATCH', body: { expiresAt } });
          toast(expiresAt ? '已设置过期时间' : '已改为永久有效', 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      ctlRow.appendChild(expBtn);

      const hitBtn = h('button', { class: 'btn small', type: 'button' }, '设置次数上限');
      hitBtn.addEventListener('click', async () => {
        const v = await askPrompt('设置最大拉取次数', '填入数字表示最多可拉取该订阅的次数；填 0 表示不限。', String(g.token_max_hits || 0));
        if (v === null) return;
        const n = Number(String(v).trim());
        if (!isFinite(n) || n < 0) { toast('请输入不小于 0 的数字', 'error'); return; }
        try {
          await api('/api/groups/' + encodeURIComponent(id) + '/token', { method: 'PATCH', body: { maxHits: Math.floor(n) } });
          toast('已更新次数上限', 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      ctlRow.appendChild(hitBtn);

      const resetBtn = h('button', { class: 'btn small', type: 'button' }, '重置计数');
      resetBtn.addEventListener('click', async () => {
        try {
          await api('/api/groups/' + encodeURIComponent(id) + '/token', { method: 'PATCH', body: { resetHits: true } });
          toast('拉取次数已重置', 'success');
          showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      ctlRow.appendChild(resetBtn);
      ctl.appendChild(ctlRow);
      box.appendChild(ctl);

      // 成员列表：按组内分类展示，可直接修改分类；M3U 订阅的 group-title 取该分类
      const BASE_CATS = ['央视频道', '卫视频道', '其他频道'];
      const usedCats = Array.from(new Set(g.members.map((m) => m.category || '').filter(Boolean)));
      const allCats = BASE_CATS.concat(usedCats.filter((c) => BASE_CATS.indexOf(c) < 0));
      const pickedMembers = new Set();
      const nameCount = new Map();
      g.members.forEach((m) => { const nm = m.name || ''; nameCount.set(nm, (nameCount.get(nm) || 0) + 1); });
      // 自动寻找组内所有重名频道，不再在每条重复地址旁显示按钮
      const dupGroups = Array.from(nameCount.entries())
        .filter(([nm, n]) => nm && n > 1)
        .sort(([a], [b]) => nameCollator.compare(a, b))
        .map(([nm]) => ({ name: nm, list: g.members.filter((m) => (m.name || '') === nm) }));
      const removeMembers = async (ids, label, opts) => {
        if (!ids.length) return;
        const o = opts || {};
        if (!o.skipConfirm) {
          const okd = await askConfirm('移出分组', `确定从「${g.name}」移出 ${label}（共 ${ids.length} 条地址）？`, { okText: '移出', danger: true });
          if (!okd) return;
        }
        try {
          await api('/api/groups/members', { method: 'DELETE', body: { groupId: id, channelIds: ids } });
          pickedMembers.clear();
          toast(o.doneMsg || ('已移出 ' + ids.length + ' 条'), 'success');
          await loadGroupMap(); showGroupDetail(id); loadGroups(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      };
      const head = h('div', { class: 'group-members-head' });
      head.appendChild(h('h3', {}, '已加入频道（' + g.members.length + '）'));
      const removeAllBtn = h('button', {
        class: 'btn small danger', type: 'button', title: '移出本分组的全部成员'
      }, '移出所有');
      removeAllBtn.disabled = !g.members.length;
      removeAllBtn.addEventListener('click', () => removeMembers(g.members.map((m) => m.channel_id), '该分组全部成员'));
      const removeSelBtn = h('button', { class: 'btn small danger', type: 'button' }, '移出所选');
      const syncRemoveBtn = () => {
        removeSelBtn.textContent = '移出所选' + (pickedMembers.size ? '（' + pickedMembers.size + '）' : '');
        removeSelBtn.disabled = !pickedMembers.size;
      };
      removeSelBtn.addEventListener('click', () => removeMembers(Array.from(pickedMembers), '所选地址'));
      head.appendChild(removeAllBtn);
      head.appendChild(removeSelBtn);
      const dedupAllBtn = h('button', {
        class: 'btn small', type: 'button',
        title: dupGroups.length ? '自动扫描组内重名频道，为每组人工选择保留哪一条地址' : '组内暂无重名频道'
      }, '同名去重' + (dupGroups.length ? '（' + dupGroups.length + '组）' : ''));
      dedupAllBtn.disabled = !dupGroups.length;
      dedupAllBtn.addEventListener('click', async () => {
        const keepIds = await askDedupBatch(dupGroups);
        if (!keepIds) return;
        const keepSet = new Set(keepIds);
        const ids = [];
        dupGroups.forEach((grp) => grp.list.forEach((m) => { if (!keepSet.has(m.channel_id)) ids.push(m.channel_id); }));
        await removeMembers(ids, '组内重名频道的重复地址', {
          skipConfirm: true,
          doneMsg: '已保留每组所选地址，移出 ' + ids.length + ' 条重复地址'
        });
      });
      head.appendChild(dedupAllBtn);
      const autoBtn = h('button', { class: 'btn small', type: 'button', title: '按频道名重新归类为央视频道 / 卫视频道 / 其他频道' }, '按名称自动分类');
      autoBtn.addEventListener('click', async () => {
        try {
          const r = await api('/api/groups/' + encodeURIComponent(id) + '/members/auto-classify', { method: 'POST' });
          toast('已自动分类 ' + r.updated + ' 条成员', 'success');
          await loadGroupMap(); showGroupDetail(id);
        } catch (e) { toast(friendlyError(e), 'error'); }
      });
      head.appendChild(autoBtn);
      const catFilter = h('select', { class: 'inp group-cat-filter' });
      catFilter.appendChild(h('option', { value: '' }, '全部分类'));
      allCats.forEach((c) => catFilter.appendChild(h('option', { value: c }, c)));
      head.appendChild(catFilter);
      box.appendChild(head);
      box.appendChild(h('div', { class: 'hint' }, '组内分类会写入 M3U 订阅的 group-title，方便在播放器中按分类浏览；重名频道可点「同名去重」集中挑选保留地址。'));
      const memBox = h('div', { class: 'group-members' });
      const memberIds = new Set(g.members.map((m) => m.channel_id));
      const renderMembers = () => {
        memBox.replaceChildren();
        if (!g.members.length) { memBox.appendChild(h('p', { class: 'hint' }, '还没有成员，用下方搜索框添加。')); return; }
        const filter = catFilter.value;
        const byCat = new Map();
        g.members.forEach((m) => {
          const cat = m.category || '其他频道';
          if (filter && cat !== filter) return;
          if (!byCat.has(cat)) byCat.set(cat, []);
          byCat.get(cat).push(m);
        });
        if (!byCat.size) { memBox.appendChild(h('p', { class: 'hint' }, '该分类下暂无成员。')); return; }
        byCat.forEach((list, cat) => {
          list.sort((a, b) => nameCollator.compare(a.name || '', b.name || ''));
          const sec = h('div', { class: 'member-cat' });
          sec.appendChild(h('div', { class: 'member-cat-title' }, cat + '（' + list.length + '）'));
          list.forEach((m) => {
            const row = h('div', { class: 'member-row' });
            const ch = state.items.find((x) => x.id === m.channel_id);
            const mp = h('input', { class: 'member-pick', type: 'checkbox', 'data-channel-id': m.channel_id, title: '选择该条地址' });
            mp.checked = pickedMembers.has(m.channel_id);
            mp.addEventListener('change', () => {
              if (mp.checked) pickedMembers.add(m.channel_id); else pickedMembers.delete(m.channel_id);
              syncRemoveBtn();
            });
            row.appendChild(mp);
            row.appendChild(h('span', { class: 'member-name', title: m.url || '' }, m.name || (ch && ch.name) || m.channel_id));
            const sel = h('select', { class: 'inp member-cat-sel', title: '调整该频道在此分组内的分类' });
            allCats.forEach((c) => {
              const opt = h('option', { value: c }, c);
              opt.selected = (c === cat);
              sel.appendChild(opt);
            });
            sel.addEventListener('change', async () => {
              try {
                await api('/api/groups/' + encodeURIComponent(id) + '/members/category', {
                  method: 'PATCH', body: { channelId: m.channel_id, category: sel.value }
                });
                toast('分类已调整为「' + sel.value + '」', 'success');
                await loadGroupMap(); showGroupDetail(id);
              } catch (e) { toast(friendlyError(e), 'error'); }
            });
            row.appendChild(sel);
            const rm = h('button', { class: 'btn small danger', type: 'button' }, '移出');
            rm.addEventListener('click', async () => {
              try { await api('/api/groups/members', { method: 'DELETE', body: { groupId: id, channelIds: [m.channel_id] } }); await loadGroupMap(); showGroupDetail(id); loadGroups(id); }
              catch (e) { toast(friendlyError(e), 'error'); }
            });
            row.appendChild(rm); sec.appendChild(row);
          });
          memBox.appendChild(sec);
        });
        syncRemoveBtn();
      };
      catFilter.addEventListener('change', renderMembers);
      renderMembers();
      box.appendChild(memBox);

      // 添加频道：搜索当前列表
      box.appendChild(h('h3', {}, '添加频道'));
      const pickBox = h('div', { class: 'group-picker' });
      const search = h('input', { class: 'inp', type: 'text', placeholder: '搜索频道名称（本页列表）' });
      const results = h('div', { class: 'group-pick-results' });
      const renderResults = () => {
        results.replaceChildren();
        const kw = search.value.trim().toLowerCase();
        state.items.filter((it) => !kw || String(it.name).toLowerCase().includes(kw)).slice(0, 40).forEach((it) => {
          const row = h('div', { class: 'member-row' });
          row.appendChild(h('span', {}, it.name));
          const already = memberIds.has(it.id);
          const add = h('button', { class: 'btn small', type: 'button' }, already ? '已在组内' : '加入');
          add.disabled = already;
          add.addEventListener('click', async () => {
            try { await api('/api/groups/members', { method: 'POST', body: { groupId: id, channelIds: [it.id] } }); toast('已加入分组', 'success'); await loadGroupMap(); showGroupDetail(id); loadGroups(id); }
            catch (e) { toast(friendlyError(e), 'error'); }
          });
          row.appendChild(add); results.appendChild(row);
        });
      };
      search.addEventListener('input', renderResults);
      pickBox.appendChild(search); pickBox.appendChild(results);
      box.appendChild(pickBox);
      renderResults();
    } catch (e) { toast(friendlyError(e), 'error'); box.appendChild(h('p', { class: 'hint' }, '加载分组失败')); }
  }

  async function applyPortChange() {
    const msg = $('setMsg');
    const port = Number($('setPort').value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { setMsg(msg, 'error', '端口必须是 1-65535 的整数'); return; }
    if (port === Number(location.port || 80)) { setMsg(msg, 'warn', '端口未变化'); return; }
    setMsg(msg, '', '正在切换端口…');
    try {
      const r = await api('/api/config/port', { method: 'POST', body: { port } });
      if (!r.changed) { setMsg(msg, 'success', '端口已是 ' + port); return; }
      setMsg(msg, 'success', '已切换到 ' + port + '，正在跳转…');
      const host = location.hostname || '127.0.0.1';
      setTimeout(() => { location.href = location.protocol + '//' + host + ':' + port + location.pathname; }, 900);
    } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
  }

  /** 关闭服务：调用停机接口后进入倒计时，到点尝试关闭本标签页 */
  async function doShutdown() {
    const okShutdown = await askConfirm('关闭服务', '确定关闭直播源服务吗？\n关闭后本机服务将停止，网页会在几秒后自动关闭。', { okText: '关闭服务', danger: true });
    if (!okShutdown) return;
    const msg = $('setMsg');
    setMsg(msg, '', '正在关闭服务…');
    try {
      await api('/api/shutdown', { method: 'POST' });
      closeDlg('dlgSettings');
      // 全屏提示 + 倒计时，然后尝试关闭窗口
      let left = 3;
      showShutdownScreen('服务已停止，' + left + ' 秒后自动关闭本页面…');
      const tick = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(tick);
          setShutdownScreenText('服务已停止。若本页未自动关闭，请手动关闭此标签页。');
          try { window.close(); } catch (e) {}
        } else {
          setShutdownScreenText('服务已停止，' + left + ' 秒后自动关闭本页面…');
        }
      }, 1000);
    } catch (e) {
      setMsg(msg, 'error', friendlyError(e));
    }
  }

  function showShutdownScreen(text) {
    let el = $('shutdownScreen');
    if (!el) {
      el = document.createElement('div');
      el.id = 'shutdownScreen';
      el.className = 'shutdown-screen';
      el.innerHTML = '<div class="shutdown-card"><div class="shutdown-mark">✓</div><h2>直播源服务</h2><p class="shutdown-text"></p></div>';
      document.body.appendChild(el);
    }
    setShutdownScreenText(text);
  }
  function setShutdownScreenText(text) {
    const el = $('shutdownScreen');
    if (el) el.querySelector('.shutdown-text').textContent = text;
  }

  /* ---------- 批量操作 ---------- */
  function updateBatchBar() {
    const bar = $('batchBar');
    if (!bar) return;
    const n = state.selected.size;
    bar.hidden = n === 0;
    $('batchCount').textContent = '已选 ' + n + ' 条';
    const all = $('batchAll');
    if (all) {
      const pageIds = state.items.map((x) => x.id);
      all.checked = pageIds.length > 0 && pageIds.every((id) => state.selected.has(id));
      all.indeterminate = !all.checked && pageIds.some((id) => state.selected.has(id));
    }
  }
  function selectedIds() { return Array.from(state.selected); }
  async function batchFav(fav) {
    const ids = selectedIds();
    if (!ids.length) return;
    try {
      await api('/api/channels', { method: 'PATCH', body: { ids, patch: { favorite: fav } } });
      toast(fav ? '已批量收藏 ' + ids.length + ' 条' : '已取消收藏 ' + ids.length + ' 条', 'success');
      state.selected.clear(); updateBatchBar(); load();
    } catch (e) { toast(friendlyError(e), 'error'); }
  }
  async function batchDelete() {
    const ids = selectedIds();
    if (!ids.length) return;
    const okDel = await askConfirm('批量删除', '确定删除选中的 ' + ids.length + ' 个频道？\n已加入分组订阅的会一并移除。此操作不可撤销。', { okText: '删除', danger: true });
    if (!okDel) return;
    try {
      await api('/api/channels', { method: 'DELETE', body: { ids } });
      toast('已删除 ' + ids.length + ' 条', 'success');
      state.selected.clear(); updateBatchBar(); load();
    } catch (e) { toast(friendlyError(e), 'error'); }
  }
  async function batchProbe() {
    const ids = selectedIds();
    if (!ids.length) return;
    try {
      showProgress(0, '正在检测选中频道…', '共 ' + ids.length + ' 条');
      // 复用 probe 接口（上限 200），分批
      let done = 0, ok = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const r = await api('/api/probe', { method: 'POST', body: { ids: ids.slice(i, i + 200) } });
        done += r.checked || 0; ok += r.ok || 0;
        showProgress(Math.round(done / ids.length * 100), '检测中…', done + '/' + ids.length);
      }
      hideProgress();
      toast('检测完成：' + ok + ' 条可用 / ' + done + ' 条已测', 'success');
      load();
    } catch (e) { hideProgress(); toast(friendlyError(e), 'error'); }
  }
  function batchGroup() {
    const ids = selectedIds();
    if (!ids.length) return;
    batchGroupIds = ids;
    const host = $('atgChannel');
    host.replaceChildren();
    // 按同名频道分组列出其所有地址，允许只保留其中一条
    const groups = aggregateByName(state.items).filter((g) => g.all.some((x) => state.selected.has(x.id)));
    const total = groups.reduce((n, g) => n + g.all.length, 0);
    host.appendChild(h('div', {}, '将把选中的 ' + groups.length + ' 个频道（' + total + ' 条地址）加入分组，可按需取消个别地址：'));
    const tools = h('div', { class: 'tool-group atg-batch-tools' });
    const onlyFirst = h('button', { class: 'btn small', type: 'button' }, '每个频道仅取第 1 条地址');
    onlyFirst.addEventListener('click', () => {
      host.querySelectorAll('.atg-batch-group').forEach((sec) => {
        Array.from(sec.querySelectorAll('input[data-channel-id]')).forEach((cb, i) => { cb.checked = (i === 0); });
      });
    });
    tools.appendChild(onlyFirst);
    const allBtn = h('button', { class: 'btn small', type: 'button' }, '全选全部地址');
    allBtn.addEventListener('click', () => {
      host.querySelectorAll('input[data-channel-id]').forEach((cb) => { cb.checked = true; });
    });
    tools.appendChild(allBtn);
    host.appendChild(tools);
    const list = h('div', { class: 'atg-batch-list' });
    groups.forEach((g) => {
      const sec = h('div', { class: 'atg-batch-group' });
      sec.appendChild(h('div', { class: 'atg-batch-title' }, g.name + '（' + g.all.length + ' 条地址）'));
      g.all.forEach((it, idx) => {
        const row = h('label', { class: 'atg-batch-row' });
        const cb = h('input', { type: 'checkbox', 'data-channel-id': it.id });
        cb.checked = state.selected.has(it.id);
        row.appendChild(cb);
        row.appendChild(h('span', { class: 'atg-batch-url', text: '#' + (idx + 1) + ' ' + shortUrl(it.url), title: it.url }));
        if (it.sources && it.sources.length) row.appendChild(h('span', { class: 'addr-src' }, it.sources.join('/')));
        sec.appendChild(row);
      });
      list.appendChild(sec);
    });
    const shownIds = new Set(groups.flatMap((g) => g.all.map((x) => x.id)));
    const extraCount = ids.filter((id) => !shownIds.has(id)).length;
    if (extraCount) host.appendChild(h('div', { class: 'hint' }, '另有 ' + extraCount + ' 条已选地址不在当前页，将默认一并加入。'));
    host.appendChild(list);
    openDlg('dlgAddToGroup');
    loadBatchGroupCheckboxes();
  }
  /** 批量模式下实际要提交的地址 id（清单中勾选的 + 不在当前页的已选 id） */
  function currentBatchIds() {
    const visible = Array.from($('atgChannel').querySelectorAll('input[data-channel-id]'));
    const picked = visible.filter((c) => c.checked).map((c) => c.dataset.channelId);
    const shown = new Set(visible.map((c) => c.dataset.channelId));
    const extra = (batchGroupIds || []).filter((id) => !shown.has(id));
    return picked.concat(extra);
  }
  let batchGroupIds = null;
  async function loadBatchGroupCheckboxes() {
    const box = $('atgList'); box.replaceChildren();
    try {
      const groups = await api('/api/groups');
      if (!groups.length) box.appendChild(h('p', { class: 'hint' }, '还没有分组，可在上方新建。'));
      groups.forEach((g) => {
        const row = h('label', { class: 'atg-row' });
        const cb = h('input', { type: 'checkbox' }); cb.dataset.groupId = g.id;
        row.appendChild(cb);
        row.appendChild(h('span', {}, g.name + '（' + g.member_count + '）'));
        box.appendChild(row);
      });
    } catch (e) { toast(friendlyError(e), 'error'); }
  }
  async function applyBatchGroup() {
    const ids = currentBatchIds();
    if (!ids.length) { toast('请至少保留一条地址', 'warn'); return; }
    const checks = Array.from($('atgList').querySelectorAll('input[type=checkbox]:checked'));
    if (!checks.length) { toast('请先勾选分组', 'warn'); return; }
    try {
      let n = 0;
      for (const cb of checks) {
        const r = await api('/api/groups/members', { method: 'POST', body: { groupId: cb.dataset.groupId, channelIds: ids } });
        n += r.added || 0;
      }
      batchGroupIds = null; state.selected.clear(); updateBatchBar(); // 加入后清空全部勾选
      closeDlg('dlgAddToGroup');
      toast('已加入分组（新增 ' + n + ' 条）', 'success');
      refreshGroupUi();
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  /* ---------- 设置 / EPG / 备份恢复 ---------- */
  function hasFeature(name) {
    return !state.features || state.features[name] !== false;
  }
  function applyFeatures(f) {
    state.features = f || null;
    const show = (id, on) => { const el = $(id); if (el) el.style.display = on ? '' : 'none'; };
    show('secAutoProbe', hasFeature('autoProbe'));
    show('secEpg', hasFeature('epg'));
    show('dlgEpgDay', hasFeature('epg'));
  }
  async function loadSettingsUI() {
    try {
      const s = await api('/api/settings');
      state.settings = s;
      applyFeatures(s.features);
      $('setPort').value = location.port || '8787';
      if (hasFeature('autoProbe')) {
        $('autoProbeEnabled').checked = !!s.autoProbe.enabled;
        $('autoProbeInterval').value = s.autoProbe.intervalMin;
        $('autoProbeScope').value = s.autoProbe.scope || 'all';
      }
      if (hasFeature('epg')) {
        $('epgEnabled').checked = !!s.epg.enabled;
        $('epgUseSource').checked = s.epg.useSource !== false;
        $('epgUrl').value = s.epg.url || '';
        $('epgInterval').value = s.epg.intervalMin || 360;
      }
      const px = s.proxy || {};
      $('proxyEnabled').checked = !!px.enabled;
      $('proxyUrl').value = px.url || '';
      $('proxyNoProxy').value = px.noProxy || '';
      $('playUa').value = (s.playback && s.playback.userAgent) || '';
      const se = $('authEnabled');
      if (se) se.checked = !!state.auth.required;
      refreshEpgStatus();
    } catch (e) { /* 设置加载失败不阻断 */ }
  }
  /** 保存全局代理设置 */
  async function applyProxySettings() {
    const msg = $('proxyMsg');
    const proxy = {
      enabled: $('proxyEnabled').checked,
      url: $('proxyUrl').value.trim(),
      noProxy: $('proxyNoProxy').value.trim()
    };
    try {
      const s = await api('/api/settings', { method: 'PATCH', body: { proxy } });
      state.settings = s;
      setMsg(msg, 'ok', '代理设置已保存，立即生效');
      toast('代理设置已保存', 'success');
    } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
  }

  /** 保存全局默认 User-Agent（频道/来源可单独覆盖） */
  async function applyPlayUaSettings() {
    const ua = $('playUa').value.trim();
    try {
      const s = await api('/api/settings', { method: 'PATCH', body: { playback: { userAgent: ua } } });
      state.settings = s;
      toast(ua ? '已保存默认 User-Agent' : '已清除默认 User-Agent', 'success');
    } catch (e) { toast(friendlyError(e), 'error'); }
  }

  /** 测试当前表单中的代理连通性 */
  async function testProxySettings() {
    const msg = $('proxyMsg');
    setMsg(msg, '', '正在测试代理…');
    try {
      const r = await api('/api/proxy/test', {
        method: 'POST',
        body: { url: $('proxyUrl').value.trim() }
      });
      setMsg(msg, 'ok', `代理可用：经 ${r.via} 访问 ${r.target} → HTTP ${r.status}（${r.ms}ms）`);
    } catch (e) { setMsg(msg, 'error', '代理测试失败：' + friendlyError(e)); }
  }

  async function refreshEpgStatus() {
    if (!hasFeature('epg')) return;
    try {
      const st = await api('/api/epg/status');
      const el = $('epgStatusText');
      if (st.loaded) el.textContent = '已常驻 ' + (st.cachedCount || 1) + '/' + (st.maxSlots || 1) + ' 份节目单（来源/全局按需加载）';
      else el.textContent = st.enabled ? '尚未加载（打开频道详情或点「立即刷新」加载）' : 'EPG 未启用';
      state.epgCache = Object.create(null); // 刷新后清空详情缓存
    } catch (e) { /* ignore */ }
  }

  /* ---------- EPG 完整节目表 ---------- */
  let epgDayState = { channelId: '', channelName: '', date: '' };
  function localDateStr(d) {
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }
  function shiftDate(dateStr, delta) {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() + delta);
    return localDateStr(d);
  }
  async function loadEpgDay() {
    const list = $('epgDayList');
    list.replaceChildren(h('div', { class: 'epg-day-empty' }, '正在加载节目表…'));
    try {
      const data = await api('/api/epg/day?id=' + encodeURIComponent(epgDayState.channelId) + '&date=' + encodeURIComponent(epgDayState.date));
      $('epgDayTitle').textContent = (data.channel || epgDayState.channelName || '节目表') + ' · 全天节目';
      $('epgDaySub').textContent = data.date + ' · 共 ' + data.programmes.length + ' 档节目';
      $('epgDayDate').value = data.date;
      list.replaceChildren();
      if (!data.matched || !data.programmes.length) {
        list.appendChild(h('div', { class: 'epg-day-empty' }, data.matched ? '该日暂无节目数据' : '未匹配到 EPG 频道'));
        return;
      }
      const hhmm = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
      data.programmes.forEach((p) => {
        const row = h('div', { class: 'epg-day-row' + (p.state === 'now' ? ' is-now' : (p.state === 'past' ? ' is-past' : '')) });
        row.appendChild(h('div', { class: 'epg-day-time' }, hhmm(p.start) + '\n' + hhmm(p.stop)));
        const main = h('div', { class: 'epg-day-main' });
        const title = h('div', { class: 'epg-day-title' }, p.title || '（无标题）');
        if (p.state === 'now') title.appendChild(h('span', { class: 'epg-day-badge' }, '正在播出'));
        main.appendChild(title);
        const desc = [p.subTitle, p.category, p.desc].filter(Boolean).join(' · ');
        if (desc) main.appendChild(h('div', { class: 'epg-day-desc' }, desc));
        row.appendChild(main);
        list.appendChild(row);
      });
    } catch (e) {
      list.replaceChildren(h('div', { class: 'epg-day-empty' }, '节目表加载失败：' + friendlyError(e)));
    }
  }
  function openEpgDay(channelId, channelName) {
    if (!channelId) { toast('该频道暂无 EPG 标识', 'warn'); return; }
    epgDayState = { channelId, channelName: channelName || '', date: localDateStr(new Date()) };
    $('epgDayDate').value = epgDayState.date;
    openDlg('dlgEpgDay');
    loadEpgDay();
  }

  /* ---------- 访问控制 ---------- */

  async function applyAuthSettings() {
    const msg = $('authMsg');
    const pwd = $('loginPwdAuth') ? $('loginPwdAuth').value : $('authPassword').value;
    const wantEnabled = $('authEnabled').checked;
    try {
      if (wantEnabled) {
        if (!pwd) { setMsg(msg, 'error', '启用管理口令需要先填写口令'); return; }
        await api('/api/auth/password', { method: 'POST', body: { password: pwd } });
        setMsg(msg, 'success', '管理口令已启用，之后访问管理界面需要登录');
      } else {
        await api('/api/auth/password', { method: 'DELETE' });
        setMsg(msg, 'success', '管理口令已关闭');
      }
      $('authPassword').value = '';
      await checkAuth();
      await loadReadTokens();
    } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
  }

  async function loadReadTokens() {
    const box = $('readTokenList');
    box.replaceChildren();
    try {
      const list = await api('/api/auth/tokens');
      if (!list.length) { box.appendChild(h('p', { class: 'hint' }, '还没有只读令牌。')); return; }
      list.forEach((t) => {
        const row = h('div', { class: 'token-row' });
        const info = h('div', { class: 'token-info' });
        info.appendChild(h('div', { class: 'token-name' }, t.name + (t.expired ? '（已过期）' : '')));
        const link = location.origin + '/#key=' + t.token;
        const urlSpan = h('div', { class: 'token-url', text: link });
        info.appendChild(urlSpan);
        const exp = t.expiresAt ? ('到期：' + new Date(t.expiresAt).toLocaleString('zh-CN')) : '永久有效';
        const used = t.lastUsedAt ? ('，最近使用：' + new Date(t.lastUsedAt).toLocaleString('zh-CN')) : '，尚未使用';
        info.appendChild(h('div', { class: 'hint' }, exp + used));
        row.appendChild(info);
        const acts = h('div', { class: 'tool-group' });
        const cp = h('button', { class: 'btn small', type: 'button' }, '复制链接');
        cp.addEventListener('click', () => { copyText(link); toast('只读链接已复制', 'success'); });
        acts.appendChild(cp);
        const del = h('button', { class: 'btn small danger', type: 'button' }, '删除');
        del.addEventListener('click', async () => {
          const okd = await askConfirm('删除只读令牌', '删除后该链接立即失效。确定删除？', { danger: true, okText: '删除' });
          if (!okd) return;
          try { await api('/api/auth/tokens', { method: 'DELETE', body: { token: t.token } }); toast('已删除', 'success'); loadReadTokens(); }
          catch (e) { toast(friendlyError(e), 'error'); }
        });
        acts.appendChild(del);
        row.appendChild(acts);
        box.appendChild(row);
      });
    } catch (e) {
      box.appendChild(h('p', { class: 'hint' }, '只读令牌列表加载失败：' + friendlyError(e)));
    }
  }

  async function createReadToken() {
    const msg = $('readTokenMsg');
    const name = $('readTokenName').value.trim() || '只读分享';
    const days = Math.max(0, Number($('readTokenDays').value) || 0);
    const expiresAt = days > 0 ? Date.now() + days * 86400000 : 0;
    try {
      const t = await api('/api/auth/tokens', { method: 'POST', body: { name, expiresAt } });
      $('readTokenName').value = '';
      setMsg(msg, 'success', '已生成只读令牌');
      await loadReadTokens();
      copyText(location.origin + '/#key=' + t.token);
      setMsg(msg, 'success', '已生成只读令牌，链接已复制到剪贴板');
    } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
  }

  /* ---------- 来源健康度 ---------- */

  async function loadSourceHealth() {
    const box = $('healthList');
    box.replaceChildren();
    box.appendChild(h('p', { class: 'hint' }, '正在统计…'));
    try {
      const rows = await api('/api/source-health');
      box.replaceChildren();
      if (!rows.length) { box.appendChild(h('p', { class: 'hint' }, '暂无来源数据。')); return; }
      const head = h('div', { class: 'health-row health-head' });
      ['来源', '频道', '可用率', '平均延迟', '状态'].forEach((t) => head.appendChild(h('span', {}, t)));
      box.appendChild(head);
      rows.forEach((r) => {
        const row = h('div', { class: 'health-row' });
        const nm = h('span', { class: 'health-name' }, r.name);
        nm.appendChild(h('div', { class: 'hint' }, 'key=' + r.key));
        row.appendChild(nm);
        row.appendChild(h('span', {}, String(r.total)));
        const rate = r.okRate === null ? '—' : (r.okRate + '%');
        const rateEl = h('span', { class: 'health-rate ' + (r.okRate === null ? '' : (r.okRate >= 80 ? 'good' : (r.okRate >= 50 ? 'mid' : 'bad'))) }, rate);
        row.appendChild(rateEl);
        row.appendChild(h('span', {}, r.avgMs === null ? '—' : (r.avgMs + ' ms')));
        const st = h('span', {});
        if (!r.enabled) st.appendChild(h('span', { class: 'tag' }, '已停用'));
        else if (r.lastError) st.appendChild(h('span', { class: 'tag fail' }, '抓取异常'));
        else if (r.okRate !== null && r.okRate < 50) st.appendChild(h('span', { class: 'tag warn' }, '可用率偏低'));
        else st.appendChild(h('span', { class: 'tag ok' }, '正常'));
        row.appendChild(st);
        if (r.lastError) row.appendChild(h('div', { class: 'hint health-err' }, r.lastError));
        box.appendChild(row);
      });
    } catch (e) {
      box.replaceChildren(h('p', { class: 'hint' }, '统计失败：' + friendlyError(e)));
    }
  }

  /* ---------- 同名重复频道 ---------- */

  async function scanDuplicates() {
    const box = $('dupeList');
    const msg = $('dupeMsg');
    box.replaceChildren(h('p', { class: 'hint' }, '正在扫描…'));
    setMsg(msg, '', '');
    try {
      const clusters = await api('/api/channels/duplicates');
      box.replaceChildren();
      if (!clusters.length) { box.appendChild(h('p', { class: 'hint' }, '没有发现名称近似的重复频道。')); return; }
      const totalDup = clusters.reduce((n, c) => n + (c.count - 1), 0);
      box.appendChild(h('p', { class: 'hint' }, '发现 ' + clusters.length + ' 组疑似重复，共可合并 ' + totalDup + ' 条。'));
      clusters.forEach((c) => {
        const card = h('div', { class: 'dupe-card' });
        card.appendChild(h('div', { class: 'dupe-title' }, c.items[0].name + ' 等 ' + c.count + ' 条'));
        const list = h('div', { class: 'dupe-items' });
        c.items.forEach((it) => {
          const row = h('div', { class: 'dupe-item' });
          row.appendChild(h('span', { class: 'dupe-name' }, it.name));
          row.appendChild(h('span', { class: 'hint dupe-url' }, it.url));
          const src = h('span', { class: 'hint' }, (it.sourceNames || []).join('/'));
          row.appendChild(src);
          list.appendChild(row);
        });
        card.appendChild(list);
        const btn = h('button', { class: 'btn small primary', type: 'button' }, '合并这 ' + c.count + ' 条');
        btn.addEventListener('click', async () => {
          const okd = await askConfirm('合并重复频道', '将保留一条主条目，其余地址并入备用地址；这些条目所属的分组会自动继承主条目。确定合并？', { okText: '合并', danger: true });
          if (!okd) return;
          try {
            const r = await api('/api/channels/merge', { method: 'POST', body: { ids: c.items.map((i) => i.id) } });
            toast('已合并，移除 ' + r.removed + ' 条重复条目', 'success');
            scanDuplicates();
            load();
          } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
        });
        card.appendChild(btn);
        box.appendChild(card);
      });
    } catch (e) {
      box.replaceChildren(h('p', { class: 'hint' }, '扫描失败：' + friendlyError(e)));
    }
  }

  async function saveSettings() {
    const msg = $('setMsg');
    const payload = {};
    if (hasFeature('autoProbe')) {
      payload.autoProbe = {
        enabled: $('autoProbeEnabled').checked,
        intervalMin: Math.max(5, Number($('autoProbeInterval').value) || 720),
        scope: $('autoProbeScope').value
      };
    }
    if (hasFeature('epg')) {
      payload.epg = {
        enabled: $('epgEnabled').checked,
        useSource: $('epgUseSource').checked,
        url: $('epgUrl').value.trim(),
        intervalMin: Math.max(30, Number($('epgInterval').value) || 360)
      };
    }
    if (!Object.keys(payload).length) { setMsg(msg, 'success', '当前版本无需额外设置'); return; }
    setMsg(msg, '', '正在保存…');
    try {
      const s = await api('/api/settings', { method: 'PATCH', body: payload });
      state.settings = s;
      setMsg(msg, 'success', '设置已保存');
      refreshEpgStatus();
    } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
  }
  async function doEpgRefresh() {
    if (!hasFeature('epg')) return;
    const el = $('epgStatusText');
    el.textContent = '正在拉取节目单，请稍候…';
    try {
      // 先确保 EPG 源写入设置
      await api('/api/settings', { method: 'PATCH', body: { epg: { enabled: $('epgEnabled').checked, useSource: $('epgUseSource').checked, url: $('epgUrl').value.trim(), intervalMin: Math.max(30, Number($('epgInterval').value) || 360) } } });
      const r = await api('/api/epg/refresh', { method: 'POST', body: {} });
      el.textContent = '已刷新 ' + (r.refreshed || 1) + ' 份节目单（最后一份 ' + r.channels + ' 频道）';
      state.settings = await api('/api/settings');
      toast('节目单已刷新', 'success');
    } catch (e) { el.textContent = '刷新失败：' + friendlyError(e); }
  }
  async function doBackup() {
    try {
      const res = await fetch('/api/backup');
      if (!res.ok) throw new Error('备份失败');
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename="?([^";]+)"?/.exec(cd);
      const filename = m ? decodeURIComponent(m[1]) : 'livesrc-backup.db';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('备份已下载', 'success');
    } catch (e) { toast('备份失败：' + friendlyError(e), 'error'); }
  }
  async function doRestore(file) {
    const msg = $('restoreMsg');
    const okR = await askConfirm('恢复备份', '确定用该文件恢复数据库吗？\n当前数据会先保留快照，再被整体覆盖。恢复后建议刷新页面。', { okText: '恢复', danger: true });
    if (!okR) return;
    setMsg(msg, '', '正在校验并恢复…');
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsDataURL(file);
      });
      const r = await api('/api/restore', { method: 'POST', body: { base64 } });
      setMsg(msg, 'success', '恢复成功：' + r.channels + ' 个频道 / ' + r.groups + ' 个分组。请刷新页面。');
      state.epgCache = Object.create(null); state.infoCache = Object.create(null);
      toast('恢复成功，请刷新页面', 'success');
    } catch (e) { setMsg(msg, 'error', '恢复失败：' + friendlyError(e)); }
  }

  function applyTheme() {
    if (state.theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else if (state.theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
  }

  function bind() {
    // 回到顶部：滚动超过阈值显示
    const backTop = $('btnBackTop');
    if (backTop) {
      const onScroll = () => {
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        backTop.classList.toggle('show', y > 320);
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      backTop.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }

    // 页面内确认弹窗：确定 / 取消 / 遮罩关闭（close 事件视作取消）
    $('askOk').addEventListener('click', () => {
      closeAsk($('askInput').hidden ? true : $('askInput').value);
    });
    $('askCancel').addEventListener('click', () => closeAsk(null));
    $('askInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('askOk').click(); }
    });
    $('dlgAsk').addEventListener('close', () => { if (askResolve) closeAsk(null); });
    $('dedupOk').addEventListener('click', () => {
      const groups = $('dedupList').querySelectorAll('.dedup-group');
      const checked = Array.from($('dedupList').querySelectorAll('input.dedup-pick:checked'));
      if (checked.length < groups.length) {
        setMsg($('dedupMsg'), 'error', '请为每组重名频道选择要保留的地址');
        return;
      }
      closeDedup(checked.map((c) => c.value));
    });
    $('dedupCancel').addEventListener('click', () => closeDedup(null));
    $('dlgDedup').addEventListener('close', () => { if (dedupResolve) closeDedup(null); });

    let timer = null;
    $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.page = 1; load(); }, 350); });
    ['fCountry', 'fGroup', 'fStatus', 'fSort'].forEach((id) => $(id).addEventListener('change', () => { state.page = 1; load(); }));
    $('fSource').addEventListener('change', async () => {
      state.page = 1;
      $('fSourceGroup').value = '';
      await loadSourceGroups($('fSource').value);
      load();
    });
    $('fSourceGroup').addEventListener('change', () => { state.page = 1; load(); });
    $('tFav').addEventListener('change', () => { state.page = 1; load(); });
    $('btnRefresh').addEventListener('click', load);
    $('btnFetch').addEventListener('click', doFetch);
    $('btnProbeGroup').addEventListener('click', () => doProbeScope('group'));
    $('btnProbeSource').addEventListener('click', () => doProbeScope('source'));
    $('btnExport').addEventListener('click', doExport);
    $('btnImport').addEventListener('click', () => { setMsg($('importMsg'), '', ''); openDlg('dlgImport'); });
    $('btnImportRun').addEventListener('click', doImport);
    $('btnSources').addEventListener('click', () => { loadSources(); openDlg('dlgSources'); });
    $('btnGroups').addEventListener('click', () => { loadGroups(); openDlg('dlgGroups'); });
    $('btnGroupAdd').addEventListener('click', async () => {
      const name = $('newGroupName').value.trim();
      if (!name) { toast('请输入分组名称', 'warn'); return; }
      try { const g = await api('/api/groups', { method: 'POST', body: { name } }); $('newGroupName').value = ''; toast('分组已创建', 'success'); selectGroup(g.id); }
      catch (e) { toast(friendlyError(e), 'error'); }
    });
    $('atgApply').addEventListener('click', applyAddToGroup);
    $('atgNewBtn').addEventListener('click', createGroupAndAdd);
    $('btnAddSourceOpen').addEventListener('click', () => openSourceForm(null));
    $('btnStats').addEventListener('click', () => { loadStats(); openDlg('dlgStats'); });
    $('btnSettings').addEventListener('click', () => { loadSettingsUI(); setMsg($('setMsg'), '', ''); setMsg($('restoreMsg'), '', ''); loadReadTokens(); openDlg('dlgSettings'); });
    $('btnSetApply').addEventListener('click', applyPortChange);
    $('btnSaveSettings').addEventListener('click', saveSettings);
    $('btnEpgRefresh').addEventListener('click', doEpgRefresh);
    $('btnProxySave').addEventListener('click', applyProxySettings);
    $('btnProxyTest').addEventListener('click', testProxySettings);
    $('btnPlayUaSave').addEventListener('click', applyPlayUaSettings);
    $('btnBackup').addEventListener('click', doBackup);
    $('restoreFile').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) doRestore(f); e.target.value = ''; });
    $('btnShutdown').addEventListener('click', doShutdown);

    // 批量操作
    $('batchAll').addEventListener('change', (e) => {
      const pageIds = state.items.map((x) => x.id);
      pageIds.forEach((id) => e.target.checked ? state.selected.add(id) : state.selected.delete(id));
      // 同步复选框视觉
      Array.from(document.querySelectorAll('.item-pick')).forEach((cb) => { cb.checked = e.target.checked; });
      updateBatchBar();
    });
    $('batchFav').addEventListener('click', () => batchFav(true));
    $('batchUnfav').addEventListener('click', () => batchFav(false));
    $('batchGroup').addEventListener('click', batchGroup);
    $('batchProbe').addEventListener('click', batchProbe);
    $('batchDelete').addEventListener('click', batchDelete);
    $('batchClear').addEventListener('click', () => { state.selected.clear(); updateBatchBar(); load(); });
    // 播放器无论用哪种方式关闭，都要销毁 hls 与暂停
    $('dlgPlayer').addEventListener('close', () => { if (hls) { hls.destroy(); hls = null; } $('player').pause(); });
    $('btnPlayerPot').addEventListener('click', () => { if (state.currentPlayItem) openPotPlayer(state.currentPlayItem); });
    $('btnPlayerCopy').addEventListener('click', () => {
      if (!state.currentPlayItem) return;
      const it = state.currentPlayItem;
      const mc = isMulticast(it.url);
      const target = playableUrl(it);
      copyText(target);
      toast(mc ? '组播单播地址已复制（可用 PotPlayer/VLC 打开）' : (ua ? '已复制附带 UA 的代理地址' : '地址已复制'), 'success');
    });
    $('btnPlayerUa').addEventListener('click', async () => {
      const it = state.currentPlayItem;
      if (!it) return;
      const v = await askPrompt('设置该频道的 User-Agent',
        '留空表示清除该频道 UA，回到来源/全局设置。设置后将自动用于播放、PotPlayer 与订阅。',
        it.userAgent || '', { okText: '保存' });
      if (v === null) return;
      try {
        const ua = String(v).trim();
        await api('/api/channels', { method: 'PATCH', body: { ids: [it.id], patch: { userAgent: ua } } });
        it.userAgent = ua;
        state.items.forEach((x) => { if (x.id === it.id) x.userAgent = ua; });
        toast(ua ? '已保存该频道专用 UA' : '已清除该频道专用 UA', 'success');
        play(it); // 用新 UA 重新播放
      } catch (e) { toast(friendlyError(e), 'error'); }
    });
    $('btnAddSource').addEventListener('click', async () => {
      const msg = $('asMsg');
      const body = {
        name: $('asName').value.trim(),
        type: $('asType').value,
        url: $('asUrl').value.trim(),
        proxy: $('asProxy').value.trim(),
        ua: $('asUa').value.trim(),
        epgUrl: $('asEpg').value.trim()
      };
      if (!body.name) { setMsg(msg, 'error', '名称不能为空'); return; }
      try {
        if (editingSourceKey) {
          // 编辑时不传 enabled，保留当前启用状态（由列表的启用/停用按钮管理）
          await api('/api/sources/' + encodeURIComponent(editingSourceKey), { method: 'PATCH', body });
          setMsg(msg, 'ok', '已保存修改');
        } else {
          // 新建来源默认启用
          await api('/api/sources', { method: 'POST', body: { ...body, enabled: true } });
          setMsg(msg, 'ok', '已添加');
        }
        loadSources();
        await loadSourceOptions(); // 新增/改名后立即同步「数据来源」下拉
        await loadSourceUaMap();
        setTimeout(() => closeDlg('dlgSourceEdit'), 500);
      } catch (e) { setMsg(msg, 'error', friendlyError(e)); }
    });
    $('btnTheme').addEventListener('click', () => {
      state.theme = state.theme === 'auto' ? 'dark' : (state.theme === 'dark' ? 'light' : 'auto');
      localStorage.setItem('ls_theme', state.theme); applyTheme();
    });
    // 登录
    $('btnLogin').addEventListener('click', doLogin);
    $('loginPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
    // 状态胶囊：打开状态菜单
    $('authBadge').addEventListener('click', openAuthMenu);
    // 状态菜单：登录（只读态点击，弹出登录框）
    $('authMenuLogin').addEventListener('click', () => {
      closeDlg('dlgAuthMenu');
      showLogin();
    });
    // 状态菜单：退出登录（带确认），退出后回到只读浏览态
    $('authMenuLogout').addEventListener('click', async () => {
      closeDlg('dlgAuthMenu');
      const okd = await askConfirm('退出登录', '退出后将以只读模式浏览，确定退出？', { danger: true, okText: '退出登录' });
      if (okd) await doLogout();
    });
    // 访问控制
    $('btnAuthApply').addEventListener('click', applyAuthSettings);
    $('btnAuthLogout').addEventListener('click', doLogout);
    $('btnReadTokenAdd').addEventListener('click', createReadToken);
    // 健康度与重复频道
    $('btnRefreshHealth').addEventListener('click', loadSourceHealth);
    $('btnScanDupes').addEventListener('click', scanDuplicates);
    // EPG 完整节目表：日期切换
    $('epgDayPrev').addEventListener('click', () => { epgDayState.date = shiftDate(epgDayState.date, -1); loadEpgDay(); });
    $('epgDayNext').addEventListener('click', () => { epgDayState.date = shiftDate(epgDayState.date, 1); loadEpgDay(); });
    $('epgDayDate').addEventListener('change', (e) => { if (e.target.value) { epgDayState.date = e.target.value; loadEpgDay(); } });
  }

  applyTheme();
  bind();
  bindBackdropClose();
  checkAuth().then(async () => {
    await loadGroupMap();
    await loadSourceUaMap();
    loadSourceOptions();
    loadSettingsUI();
    load();
  });
})();
