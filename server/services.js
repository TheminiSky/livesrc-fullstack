'use strict';
const C = require('./lib/core.js');
const config = require('./config');
const db = require('./db');
const stream = require('./stream');
const multicast = require('./multicast');
const settings = require('./settings');
// 低内存版不加载 EPG 模块，避免常驻节目单缓存
const epg = config.features.epg ? require('./epg') : null;
const proxy = require('./proxy');
const log = require('./logger');
const { BadRequest, NotFound, Forbidden, UpstreamError } = require('./errors');

let dictCache = null;
let dictFetchedAt = 0;
const DICT_TTL = 6 * 60 * 60 * 1000;
let fetching = false;
let lastFetchResult = null;
let fetchProgress = null;
let probing = false;
let probeProgress = null;

function ensureSeed() {
  // 不预置任何来源，由使用者自行添加；仅执行存量数据迁移
  db.migrateSourceGroups();
  db.migrateColumns();
}

async function getDict(force) {
  const now = Date.now();
  if (!force && dictCache && now - dictFetchedAt < DICT_TTL) return dictCache;
  try {
    const [countries, categories, regions] = await Promise.all([
      C.fetchJson(C.IPTV_API_BASE + 'countries.json', { timeout: config.fetchTimeoutMs }),
      C.fetchJson(C.IPTV_API_BASE + 'categories.json', { timeout: config.fetchTimeoutMs }),
      C.fetchJson(C.IPTV_API_BASE + 'regions.json', { timeout: config.fetchTimeoutMs })
    ]);
    dictCache = C.buildDict(countries, categories, regions);
    dictFetchedAt = now;
    log.info('字典已更新', { countries: countries.length, categories: categories.length });
  } catch (e) {
    log.warn('字典抓取失败，使用空字典兜底', { error: e.message });
    if (!dictCache) dictCache = C.buildDict([], [], []);
    dictFetchedAt = now;
  }
  return dictCache;
}

function listSources() {
  ensureSeed();
  return db.db.prepare('SELECT * FROM sources ORDER BY builtin DESC, name').all().map((s) => ({
    key: s.key, name: s.name, type: s.type, url: s.url, enabled: !!s.enabled,
    builtin: !!s.builtin, permission: s.permission, license: s.license, note: s.note,
    proxy: s.proxy || '', ua: s.ua || '',
    epgUrl: s.epg_url || '', epgManual: !!s.epg_manual,
    lastFetchAt: s.last_fetch_at, lastCount: s.last_count, lastError: s.last_error
  }));
}

function sanitizeEpgUrl(u) {
  u = String(u || '').trim();
  if (u && !/^https?:\/\//i.test(u)) throw new BadRequest('EPG 地址必须以 http:// 或 https:// 开头');
  return u.slice(0, 500);
}

function addSource(body) {
  // 内部标识由服务端自动生成；保留显式传 key 以兼容 API / 脚本调用
  const key = String(body.key || '').trim() || ('src_' + require('crypto').randomBytes(6).toString('hex'));
  const name = String(body.name || '').trim();
  const type = String(body.type || '').trim();
  const url = String(body.url || '').trim();
  if (!name) throw new BadRequest('name 必填');
  if (!['m3u', 'json', 'txt', 'iptv-api'].includes(type)) throw new BadRequest('type 必须是 m3u / txt / json');
  if (type !== 'iptv-api' && !C.isFetchableUrl(url)) throw new BadRequest('来源地址必须以 http:// 或 https:// 开头');
  ensureSeed();
  const srcProxy = String(body.proxy || '').trim();
  if (srcProxy) proxy.parseProxy(srcProxy); // 边界校验，非法代理直接 400
  try {
    const srcUa = proxy.sanitizeUA(body.ua);
    const epgUrl = sanitizeEpgUrl(body.epgUrl);
    db.db.prepare(`INSERT INTO sources(key,name,type,url,enabled,builtin,permission,license,note,proxy,ua,epg_url,epg_manual)
      VALUES(?,?,?,?,?,0,'user-provided',?,?,?,?,?,?)`).run(
      key, name, type, url, body.enabled ? 1 : 0,
      String(body.license || '').slice(0, 100), String(body.note || '').slice(0, 500), srcProxy, srcUa,
      epgUrl, epgUrl ? 1 : 0
    );
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new BadRequest('来源 key 已存在：' + key);
    throw e;
  }
  return listSources().find((s) => s.key === key);
}

function updateSource(key, body) {
  const exists = db.db.prepare('SELECT key FROM sources WHERE key=?').get(key);
  if (!exists) throw new NotFound('来源不存在：' + key);
  const fields = [], vals = [];
  ['name', 'url', 'type', 'permission', 'license', 'note'].forEach((f) => {
    if (body[f] !== undefined) { fields.push(`${f}=?`); vals.push(String(body[f])); }
  });
  if (body.proxy !== undefined) {
    const p = String(body.proxy || '').trim();
    if (p) proxy.parseProxy(p);
    fields.push('proxy=?'); vals.push(p);
  }
  if (body.ua !== undefined) { fields.push('ua=?'); vals.push(proxy.sanitizeUA(body.ua)); }
  if (body.epgUrl !== undefined) {
    const eu = sanitizeEpgUrl(body.epgUrl);
    fields.push('epg_url=?', 'epg_manual=?'); vals.push(eu, eu ? 1 : 0);
  }
  if (body.enabled !== undefined) { fields.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
  if (fields.length) {
    vals.push(key);
    db.db.prepare(`UPDATE sources SET ${fields.join(',')} WHERE key=?`).run(...vals);
  }
  return listSources().find((s) => s.key === key);
}

function removeSource(key) {
  const s = db.db.prepare('SELECT key FROM sources WHERE key=?').get(key);
  if (!s) throw new NotFound('来源不存在：' + key);
  db.db.prepare('DELETE FROM sources WHERE key=?').run(key);
  return true;
}

/**
 * 清空某来源的所有频道：删除 data.sources 含该 key 的全部频道。
 * group_members 通过外键 ON DELETE CASCADE 自动移除这些频道在分组订阅中的成员。
 * 来源本身保留，下次归集可重新抓取。
 */
function clearSource(key) {
  const s = db.db.prepare('SELECT key,name FROM sources WHERE key=?').get(key);
  const rows = db.db.prepare('SELECT id,data FROM channels').all();
  const ids = [];
  rows.forEach((r) => {
    let it;
    try { it = JSON.parse(r.data); } catch (e) { return; }
    if ((it.sources || []).indexOf(key) >= 0) ids.push(r.id);
  });
  // 来源记录不存在时，只要有频道带该来源标记（如手动导入），也允许清空
  if (!s && !ids.length) throw new NotFound('来源不存在：' + key);
  const removed = db.deleteChannels(ids);
  if (s) db.updateSourceFetch(key, 0, null);
  log.info('来源频道已清空', { source: key, removed });
  return { key, name: s ? s.name : key, removed };
}

/**
 * 跨来源归集合并：把新抓到的条目与库里已有的同 id 记录合并。
 * 关键：不能让后归集的来源用自己的 data 覆盖掉先归集来源的 sources/sourceGroups
 * 标记（vbskycn 与 hackstools 是完全相同的镜像源，曾因此把 vbskycn 全部抹掉）。
 * 合并时保留用户态字段（收藏/标签/备注），并沿用 core.mergeItem 的并集语义。
 */
function mergeWithExisting(it) {
  const old = db.getChannelData(it.id);
  if (!old) return it;
  const merged = C.mergeItem(old, it, {});
  // 用户态字段以库里为准，绝不被来源数据覆盖
  merged.favorite = !!old.favorite;
  merged.tags = Array.isArray(old.tags) ? old.tags : [];
  merged.note = typeof old.note === 'string' ? old.note : '';
  return merged;
}

/** 把一个来源抓到的条目入库，返回 { added, merged } */
function persistItems(items, srcKey) {
  let added = 0, merged = 0;
  const existsStmt = db.db.prepare('SELECT 1 FROM channels WHERE id=?');
  const run = db.db.prepare('BEGIN'); const commit = db.db.prepare('COMMIT');
  run.run();
  try {
    items.forEach((it) => {
      if (existsStmt.get(it.id)) { merged++; db.upsertChannel(mergeWithExisting(it)); }
      else { added++; db.upsertChannel(it); }
    });
    commit.run();
  } catch (e) { db.db.prepare('ROLLBACK').run(); throw e; }
  return { added, merged };
}

async function fetchOneSource(src, dict) {
  const t0 = Date.now();
  try {
    // 来源专用代理与 User-Agent 优先，未指定时由 proxyFetch 自动读取全局设置/环境变量
    const ua = proxy.effectiveUA(src.ua);
    const fetchImpl = (u, o) => {
      const opts = Object.assign({}, o || {});
      if (src.proxy) opts.proxy = src.proxy;
      if (ua) opts.headers = Object.assign({}, opts.headers, { 'User-Agent': ua });
      return proxy.proxyFetch(u, opts);
    };
    const meta = {};
    const items = await C.runSource(src, {
      dict, timeout: config.fetchTimeoutMs,
      fetchImpl, meta
    });
    // 来源自带 m3u x-tvg-url：仅更新非手动指定的 EPG 字段，手动指定优先级更高
    if (src.type === 'm3u') {
      const autoEpg = sanitizeEpgUrl(meta.epgUrl || '');
      db.db.prepare('UPDATE sources SET epg_url=? WHERE key=? AND epg_manual=0').run(autoEpg, src.key);
    }
    // 来源若无有效自带分组（如只有“全部分组”或单一来源级大分组），按关键词自动分 3 组
    const ag = C.ensureAutoGroups(items, src.key, src.name);
    if (ag.applied) log.info('来源分组已自动归类', { source: src.key, counts: ag.counts });
    const st = persistItems(items, src.key);
    db.updateSourceFetch(src.key, items.length, null);
    db.logFetch({ sourceKey: src.key, added: st.added, merged: st.merged, durationMs: Date.now() - t0, ok: true });
    log.info('来源抓取完成', { source: src.key, items: items.length, added: st.added, merged: st.merged });
    return { key: src.key, ok: true, items: items.length, epgUrl: meta.epgUrl || '', ...st, durationMs: Date.now() - t0 };
  } catch (e) {
    let msg = e.message;
    if (/HTTP 403/i.test(msg)) {
      msg += '（源站/CDN 拒绝访问；' + (src.proxy
        ? '已配置专用代理，可能是代理出口 IP 被目标封禁，可换代理出口或来源地址'
        : '可在来源编辑里配置专用代理，或更换来源地址') + '）';
    }
    db.updateSourceFetch(src.key, 0, msg);
    db.logFetch({ sourceKey: src.key, ok: false, message: msg, durationMs: Date.now() - t0 });
    log.error('来源抓取失败', { source: src.key, error: msg });
    return { key: src.key, ok: false, error: msg, durationMs: Date.now() - t0 };
  }
}

/** 抓取所有启用来源（或指定 key），串行避免打爆上游 */
async function fetchSources(keys) {
  if (fetching) throw new BadRequest('已有抓取任务在进行中');
  fetching = true;
  const t0 = Date.now();
  try {
    ensureSeed();
    const dict = await getDict();
    let rows;
    if (keys && keys.length) {
      const ph = keys.map(() => '?').join(',');
      rows = db.db.prepare(`SELECT * FROM sources WHERE key IN (${ph})`).all(...keys);
      if (!rows.length) throw new NotFound('指定的来源不存在');
      // 停用的来源不允许更新（含单源更新按钮），与自动归集口径一致
      const disabled = rows.find((s) => !s.enabled);
      if (disabled) throw new BadRequest('来源「' + disabled.name + '」已停用，请先启用后再更新');
    } else {
      rows = db.db.prepare('SELECT * FROM sources WHERE enabled=1').all();
    }
    const results = [];
    fetchProgress = {
      running: true, phase: 'prepare', current: 0, total: rows.length,
      currentKey: '', currentName: '', done: 0, startedAt: Date.now()
    };
    for (let i = 0; i < rows.length; i++) {
      const s = rows[i];
      fetchProgress.phase = 'fetching';
      fetchProgress.current = i + 1;
      fetchProgress.currentKey = s.key;
      fetchProgress.currentName = s.name;
      results.push(await fetchOneSource({
        key: s.key, name: s.name, type: s.type, url: s.url, proxy: s.proxy || '', ua: s.ua || ''
      }, dict));
      fetchProgress.done = results.length;
    }
    lastFetchResult = { at: Date.now(), results, totalMs: Date.now() - t0 };
    db.setMeta('lastFetchAt', Date.now());
    fetchProgress.phase = 'done';
    return lastFetchResult;
  } finally {
    fetching = false;
    if (fetchProgress) {
      fetchProgress.running = false;
      fetchProgress.phase = 'done';
    }
  }
}

/** 对已入库的某来源重新按关键词自动分组（不重拉上游），仅当只有占位/来源级大分组时生效 */
function regroupSource(key) {
  const src = listSources().find((s) => s.key === key);
  if (!src) throw new NotFound('来源不存在');
  const rows = db.db.prepare('SELECT id, data FROM channels').all();
  const ids = [], items = [];
  for (const r of rows) {
    let d;
    try { d = JSON.parse(r.data); } catch (e) { continue; }
    if (Array.isArray(d.sources) && d.sources.indexOf(key) >= 0) { ids.push(r.id); items.push(d); }
  }
  const ag = C.ensureAutoGroups(items, key, src.name);
  if (!ag.applied) return { applied: false, counts: {}, total: items.length };
  const upd = db.db.prepare('UPDATE channels SET data=? WHERE id=?');
  const run = db.db.prepare('BEGIN'), commit = db.db.prepare('COMMIT');
  run.run();
  try {
    for (let i = 0; i < items.length; i++) upd.run(JSON.stringify(items[i]), ids[i]);
    commit.run();
  } catch (e) { db.db.prepare('ROLLBACK').run(); throw e; }
  log.info('来源重新自动分组', { source: key, counts: ag.counts, total: items.length });
  return { applied: true, counts: ag.counts, total: items.length };
}

function getFetchStatus() {
  return {
    running: fetching,
    progress: fetchProgress ? Object.assign({}, fetchProgress) : null,
    last: lastFetchResult,
    dbLastAt: Number(db.getMeta('lastFetchAt', 0)) || null,
    autoFetch: config.autoFetch,
    intervalMin: config.fetchIntervalMin
  };
}

/** 依据查询参数构造过滤谓词，供列表查询与批量探测共用 */
function makeFilter(q) {
  const query = C.buildQuery(q.q || '');
  return (it) => {
    if (!C.matchItem(it, query)) return false;
    if (q.country && q.country !== 'CN_ALL') {
      const codes = q.country === 'CN' ? C.CHINA_GROUP : [q.country];
      if (!codes.includes(it.country)) return false;
    }
    if (q.country === 'CN_ALL' && C.CHINA_GROUP.indexOf(it.country) < 0) return false;
    if (q.group && it.cnGroup !== q.group) return false;
    if (q.category && (it.categories || []).indexOf(q.category) < 0) return false;
    if (q.source && (it.sources || []).indexOf(q.source) < 0) return false;
    if (q.sourceGroup) {
      if (q.source) {
        if (C.groupsOfSource(it, q.source).indexOf(q.sourceGroup) < 0) return false;
      } else if (C.allSourceGroupText(it).split(/\s+/).indexOf(q.sourceGroup) < 0) {
        return false;
      }
    }
    if (q.status && it.status !== q.status) return false;
    if (q.quality && it.quality !== q.quality) return false;
    if (q.fav === '1' && !it.favorite) return false;
    if (q.nsfw !== '1' && it.isNsfw) return false;
    return true;
  };
}

/** 读取并反序列化全部频道 */
function allItems() {
  return db.db.prepare('SELECT data FROM channels').all().map((r) => JSON.parse(r.data));
}

/** 查询频道：尊重 core 的 buildQuery/matchItem/sortItems 语义 */
function queryChannels(q) {
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize, 10) || 30));
  let items = allItems().filter(makeFilter(q));
  items = C.sortItems(items, q.sort || 'name', q.dir || 'asc');
  const total = items.length;
  const start = (page - 1) * pageSize;
  const pageItems = items.slice(start, start + pageSize).map(withEpgLogo);
  return {
    items: pageItems,
    total, page, pageSize,
    totalPages: Math.ceil(total / pageSize)
  };
}

/** 无自带 tvg-logo 时，尝试从已加载的 EPG <icon> 补台标（不触发额外下载） */
function withEpgLogo(it) {
  if (!epg || (it.logo && /^https?:\/\//i.test(it.logo))) return it;
  try {
    const lg = epg.logoFor(it);
    return lg ? Object.assign({}, it, { epgLogo: lg }) : it;
  } catch (e) { return it; }
}

function getChannel(id) {
  const row = db.db.prepare('SELECT data FROM channels WHERE id=?').get(id);
  if (!row) throw new NotFound('频道不存在');
  return withEpgLogo(JSON.parse(row.data));
}

function patchChannel(id, patch) {
  const allowed = ['favorite', 'tags', 'note', 'userAgent'];
  const extra = {};
  allowed.forEach((k) => { if (patch[k] !== undefined) extra[k] = patch[k]; });
  if (patch.userAgent !== undefined) extra.userAgent = proxy.sanitizeUA(patch.userAgent);
  if (patch.favorite !== undefined) return db.setFavorite(id, patch.favorite) ? getChannel(id) : (() => { throw new NotFound('频道不存在'); })();
  const out = db.updateChannelExtra(id, extra);
  if (!out) throw new NotFound('频道不存在');
  return out;
}

function deleteChannels(ids) {
  if (!Array.isArray(ids) || !ids.length) throw new BadRequest('ids 必须是非空数组');
  return { deleted: db.deleteChannels(ids) };
}

/** 手动导入：文本由客户端提供，服务端只做解析与去重，不主动抓取任何来源 */
async function importText(text, opts) {
  if (typeof text !== 'string') throw new BadRequest('text 必须是字符串');
  if (Buffer.byteLength(text, 'utf8') > config.maxImportBytes) throw new BadRequest('导入内容超过大小上限');
  const dict = await getDict();
  const parsed = C.parseImport(text, dict);
  if (!parsed.items.length) {
    throw new BadRequest(parsed.warnings.length ? parsed.warnings.join('；') : '没有找到可导入的直播地址');
  }
  const src = { key: 'manual-import', name: '手动导入' };
  const built = parsed.items.map((r) => C.buildItem(r, src, dict)).filter(Boolean);
  const st = persistItems(built, 'manual');
  if (opts && opts.probe) {
    const cap = Math.min(built.length, 50);
    probe(built.slice(0, cap).map((it) => it.id)).catch((e) => log.warn('导入后探测失败', { error: e.message }));
  }
  return {
    format: parsed.format, warnings: parsed.warnings,
    added: st.added, merged: st.merged, total: built.length
  };
}

/** 探测一批频道并把结果写回 channels.data；返回本批统计 */
async function probeItems(items) {
  if (!items.length) return { checked: 0, ok: 0, fail: 0, blocked: 0, unknown: 0, results: [] };
  // UDP/RTP 组播无法用 fetch 探测，走组播接收器判定
  const mcItems = items.filter((x) => /^(udp|rtp):\/\//i.test(String(x.url || '')));
  const httpItems = items.filter((x) => !/^(udp|rtp):\/\//i.test(String(x.url || '')));
  // 按所需 UA 分组探测（频道 userAgent / 全局默认），保证带 UA 要求的源判定准确
  const uaGroups = new Map();
  for (const it of httpItems) {
    const ua = proxy.effectiveUA(it.userAgent);
    if (!uaGroups.has(ua)) uaGroups.set(ua, []);
    uaGroups.get(ua).push(it);
  }
  const results = new Map();
  for (const [ua, group] of uaGroups) {
    const opts = { concurrency: config.probeConcurrency, timeout: config.probeTimeoutMs };
    opts.fetchImpl = ua
      ? (u, o) => proxy.proxyFetch(u, Object.assign({}, o || {}, { headers: Object.assign({}, o && o.headers, { 'User-Agent': ua }) }))
      : proxy.proxyFetch;
    const part = await C.probeMany(group, opts);
    part.forEach((v, k) => results.set(k, v));
  }
  for (const it of mcItems) {
    const t0 = Date.now();
    try {
      const r = await multicast.probe(it.url);
      results.set(it.id, r.ok
        ? { status: 'ok', code: null, ms: Date.now() - t0, note: '收到组播 TS 数据' }
        : { status: 'fail', code: null, ms: Date.now() - t0, note: r.note || '组播无数据' });
    } catch (e) {
      results.set(it.id, { status: 'fail', code: null, ms: Date.now() - t0, note: e.message || '组播地址非法' });
    }
  }
  const tally = { ok: 0, fail: 0, blocked: 0, unknown: 0, checking: 0 };
  results.forEach((r, id) => {
    const it = items.find((x) => x.id === id);
    if (!it) return;
    it.status = r.status;
    it.statusCode = r.code;
    it.statusNote = r.note;
    it.statusAt = Date.now();
    if (typeof r.ms === 'number') it.statusMs = r.ms;
    if (tally[r.status] !== undefined) tally[r.status]++;
    db.updateChannelExtra(id, {
      status: it.status, statusCode: it.statusCode,
      statusNote: it.statusNote, statusAt: it.statusAt,
      statusMs: it.statusMs
    });
    db.db.prepare('UPDATE channels SET status=?, status_code=?, status_at=? WHERE id=?')
      .run(it.status, it.statusCode ?? null, it.statusAt, id);
  });
  return {
    checked: items.length,
    ok: tally.ok, fail: tally.fail, blocked: tally.blocked, unknown: tally.unknown,
    results: Array.from(results.entries()).map(([id, r]) => ({ id, ...r }))
  };
}

/** 对指定 id 发起探测（最多 200 条，兼容原用法） */
async function probe(ids) {
  if (!Array.isArray(ids) || !ids.length) throw new BadRequest('ids 必须是非空数组');
  const uniq = Array.from(new Set(ids)).slice(0, 200);
  const rows = uniq.map((id) => ({ row: db.db.prepare('SELECT data FROM channels WHERE id=?').get(id), id })).filter((x) => x.row);
  if (!rows.length) throw new NotFound('没有找到对应频道');
  return probeItems(rows.map((x) => JSON.parse(x.row.data)));
}

/**
 * 按范围批量探测（不受 200 条上限，内部分批）。
 * scope=group：按当前筛选条件（含来源/来源分组/国家/搜索等）匹配的全部频道。
 * scope=source：按当前选中来源的全部频道（忽略分组等其它筛选）。
 * 带并发锁，避免与归集/其它探测互相干扰；暴露进度供前端轮询。
 */
async function probeScope(q, scope) {
  if (probing) throw new BadRequest('已有检测任务在进行中');
  probing = true;
  probeProgress = { running: true, checked: 0, total: 0, phase: 'prepare', scope: scope };
  try {
    let items;
    if (scope === 'source') {
      if (!q.source) throw new BadRequest('请先选择一个来源，再检测本来源');
      items = allItems().filter((it) => (it.sources || []).indexOf(q.source) >= 0);
    } else {
      // group：按当前全部筛选条件；未选来源分组时仍按来源分组分段呈现的范围检测
      items = allItems().filter(makeFilter(q));
    }
    if (!items.length) throw new NotFound('当前范围内没有可检测的频道');
    probeProgress.total = items.length;
    probeProgress.phase = 'probing';
    const tally = { checked: 0, ok: 0, fail: 0, blocked: 0, unknown: 0 };
    const BATCH = 200;
    for (let i = 0; i < items.length; i += BATCH) {
      const batch = items.slice(i, i + BATCH);
      const r = await probeItems(batch);
      tally.checked += r.checked;
      tally.ok += r.ok; tally.fail += r.fail; tally.blocked += r.blocked; tally.unknown += r.unknown;
      probeProgress.checked = tally.checked;
    }
    probeProgress.phase = 'done';
    return { scope, total: items.length, ...tally };
  } finally {
    probing = false;
    if (probeProgress) { probeProgress.running = false; probeProgress.phase = 'done'; }
  }
}

function getProbeStatus() {
  return { running: probing, progress: probeProgress ? Object.assign({}, probeProgress) : null };
}

/**
 * 返回某来源下「自带分组」的清单与计数，供前端选中来源后联动展示。
 * 无 source 时返回每个来源的分组汇总；分组取 group-title 原文。
 */
function sourceGroups(sourceKey) {
  const counts = Object.create(null);
  const rows = db.db.prepare('SELECT data FROM channels').all();
  rows.forEach((r) => {
    let it;
    try { it = JSON.parse(r.data); } catch (e) { return; }
    const sg = it.sourceGroups || {};
    if (sourceKey) {
      if ((it.sources || []).indexOf(sourceKey) < 0) return;
      (sg[sourceKey] || []).forEach((g) => { counts[g] = (counts[g] || 0) + 1; });
    } else {
      (it.sources || []).forEach((k) => {
        (sg[k] || []).forEach((g) => { counts[g] = (counts[g] || 0) + 1; });
      });
    }
  });
  const groups = Object.keys(counts)
    .map((name) => ({ name, count: counts[name] }))
    .sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
  return { source: sourceKey || '', groups, total: groups.length };
}

function stats() {
  const byStatus = {};
  db.db.prepare('SELECT status, COUNT(*) n FROM channels GROUP BY status').all().forEach((r) => { byStatus[r.status] = r.n; });
  const byGroup = {};
  db.db.prepare("SELECT COALESCE(cn_group,'—') g, COUNT(*) n FROM channels WHERE country='CN' GROUP BY cn_group").all().forEach((r) => { byGroup[r.g] = r.n; });
  const byCountry = {};
  db.db.prepare("SELECT COALESCE(country,'—') c, COUNT(*) n FROM channels GROUP BY country ORDER BY n DESC LIMIT 12").all().forEach((r) => { byCountry[r.c] = r.n; });
  const fav = db.db.prepare('SELECT COUNT(*) n FROM channels WHERE favorite=1').get().n;
  const recent = db.db.prepare('SELECT source_key,added,merged,duration_ms,ok,message,created_at FROM fetch_logs ORDER BY id DESC LIMIT 8').all();
  return {
    total: db.countChannels(), favorite: fav, byStatus, byCountry, cnGroups: byGroup,
    sources: listSources(), recentFetches: recent,
    fetch: getFetchStatus()
  };
}

function startScheduler() {
  if (!config.autoFetch) { log.info('自动归集已关闭'); return; }
  ensureSeed();
  const ms = config.fetchIntervalMin * 60 * 1000;
  if (config.fetchOnStart) {
    setTimeout(() => {
      fetchSources().catch((e) => log.error('启动抓取失败', { error: e.message }));
    }, 2000).unref();
  }
  const timer = setInterval(() => {
    fetchSources().catch((e) => log.error('定时抓取失败', { error: e.message }));
  }, ms);
  timer.unref();
  log.info('自动归集已启动', { intervalMin: config.fetchIntervalMin });
  return timer;
}

/* ---------- 自定义分组与订阅 ---------- */
function newId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
function createGroup(name) {
  name = String(name || '').trim();
  if (!name) throw new BadRequest('分组名称不能为空');
  if (name.length > 60) throw new BadRequest('分组名称过长');
  const id = newId();
  const token = require('crypto').randomBytes(12).toString('hex');
  db.createGroup(id, name, token);
  return { id, name, token };
}
function listGroups() { return db.listGroups(); }
function getGroup(id) {
  const g = db.getGroup(id);
  if (!g) throw new NotFound('分组不存在');
  return g;
}
function renameGroup(id, name) {
  name = String(name || '').trim();
  if (!name) throw new BadRequest('分组名称不能为空');
  if (!db.renameGroup(id, name)) throw new NotFound('分组不存在');
  return { id, name };
}
function deleteGroup(id) {
  if (!db.deleteGroup(id)) throw new NotFound('分组不存在');
  return { deleted: id };
}
function addGroupMembers(id, channelIds, categories) {
  getGroup(id);
  const ids = (Array.isArray(channelIds) ? channelIds : []).map(String).slice(0, 5000);
  const added = db.addGroupMembers(id, ids, categories);
  return { added, total: db.getGroup(id).members.length };
}
function setMemberCategory(groupId, channelId, category) {
  getGroup(groupId); // 不存在则 404
  const okd = db.setMemberCategory(groupId, String(channelId || ''), category);
  if (!okd) throw new NotFound('该频道不在此分组内');
  return getGroup(groupId);
}
function autoClassifyGroup(groupId) {
  getGroup(groupId); // 不存在则 404
  const updated = db.autoClassifyGroup(groupId);
  return { updated, group: getGroup(groupId) };
}
function membersMap() { return db.membersMap(); }
function removeGroupMembers(id, channelIds) {
  getGroup(id);
  const ids = (Array.isArray(channelIds) ? channelIds : []).map(String);
  const removed = db.removeGroupMembers(id, ids);
  return { removed, total: db.getGroup(id).members.length };
}

/** 某频道已加入的所有分组 id（供频道行“加入分组”按钮勾选） */
function groupsOfChannel(channelId) { return db.groupsOfChannel(String(channelId || '')); }

/* ---------- 频道名近似合并 ---------- */

/**
 * 扫描同名近似的频道簇（不修改数据，仅报告）。
 * 用于识别「湖南卫视」/「湖南卫视HD」这类重复条目。
 */
function duplicateClusters(q) {
  let items = allItems();
  if (q && q.source) items = items.filter((it) => (it.sources || []).indexOf(q.source) >= 0);
  const clusters = C.clusterByName(items);
  return clusters.map((c) => ({
    key: c.key,
    count: c.items.length,
    items: c.items.map((it) => ({
      id: it.id, name: it.name, url: it.url, status: it.status,
      sources: it.sources || [], sourceNames: it.sourceNames || [],
      cnGroup: it.cnGroup || ''
    }))
  }));
}

/**
 * 合并指定的频道簇：保留第一个为主条目，其余的地址并入主条目的备用地址，
 * 来源标记与分组同时合并，然后删除被合并的条目。
 * 被删除条目所属的分组会自动把主条目加入进去（保持分组不丢内容）。
 */
function mergeCluster(ids) {
  const uniq = Array.from(new Set((ids || []).map(String))).slice(0, 50);
  if (uniq.length < 2) throw new BadRequest('至少选择两个频道才能合并');
  const items = uniq.map((id) => db.getChannelData(id)).filter(Boolean);
  if (items.length < 2) throw new NotFound('没有找到可合并的频道');
  // 主条目：优先有收藏、其次来源多、再次 id 靠前
  items.sort((a, b) => {
    if (!!b.favorite !== !!a.favorite) return b.favorite ? 1 : -1;
    const sa = (a.sources || []).length, sb = (b.sources || []).length;
    if (sa !== sb) return sb - sa;
    return String(a.id).localeCompare(String(b.id));
  });
  const primary = items[0];
  const others = items.slice(1);
  const alt = new Set(Array.isArray(primary.altUrls) ? primary.altUrls : []);
  const sources = new Set(primary.sources || []);
  const sourceNames = new Set(primary.sourceNames || []);
  const sourceGroups = Object.assign({}, primary.sourceGroups || {});
  const altNames = new Set(primary.altNames || []);
  others.forEach((o) => {
    if (o.url !== primary.url) alt.add(o.url);
    (o.sources || []).forEach((s) => sources.add(s));
    (o.sourceNames || []).forEach((s) => sourceNames.add(s));
    (o.altUrls || []).forEach((u) => alt.add(u));
    (o.altNames || []).forEach((n) => altNames.add(n));
    Object.keys(o.sourceGroups || {}).forEach((k) => {
      const merged = (sourceGroups[k] || []).concat(o.sourceGroups[k] || []);
      sourceGroups[k] = Array.from(new Set(merged));
    });
  });
  const merged = Object.assign({}, primary, {
    altUrls: Array.from(alt),
    sources: Array.from(sources),
    sourceNames: Array.from(sourceNames),
    sourceGroups,
    altNames: Array.from(altNames),
    mergedCount: (primary.mergedCount || 0) + others.length
  });
  db.upsertChannel(merged);
  // 被删除条目所在的分组：把主条目补进去，避免内容丢失
  const removedIds = others.map((o) => o.id);
  const groupsOfRemoved = Array.from(new Set(removedIds.flatMap((id) => db.groupsOfChannel(id))));
  groupsOfRemoved.forEach((gid) => db.addGroupMembers(gid, [primary.id]));
  db.deleteChannels(removedIds);
  log.info('频道已合并', { primary: primary.id, removed: removedIds.length });
  return { primaryId: primary.id, removed: removedIds.length, altUrls: merged.altUrls.length };
}

/* ---------- 来源健康度看板 ---------- */

/**
 * 统计每个来源的健康状况：频道数、可用率、平均延迟、最近归集情况。
 * 数据来自 channels.data 的状态标记与 sources 表的归集记录。
 */
function sourceHealth() {
  const items = allItems();
  const bySource = Object.create(null);
  items.forEach((it) => {
    (it.sources || []).forEach((key) => {
      if (!key) return;
      if (!bySource[key]) bySource[key] = {
        key, total: 0, ok: 0, fail: 0, blocked: 0, unknown: 0,
        msSum: 0, msCount: 0, lastProbeAt: 0
      };
      const s = bySource[key];
      s.total++;
      if (it.status === 'ok') s.ok++;
      else if (it.status === 'fail') s.fail++;
      else if (it.status === 'blocked') s.blocked++;
      else s.unknown++;
      if (typeof it.statusMs === 'number') { s.msSum += it.statusMs; s.msCount++; }
      if (it.statusAt && it.statusAt > s.lastProbeAt) s.lastProbeAt = it.statusAt;
    });
  });
  const sources = db.db.prepare('SELECT key,name,enabled,last_fetch_at,last_count,last_error FROM sources').all();
  const rows = sources.map((s) => {
    const h = bySource[s.key] || { total: 0, ok: 0, fail: 0, blocked: 0, unknown: 0, msSum: 0, msCount: 0, lastProbeAt: 0 };
    const probed = h.ok + h.fail;
    return {
      key: s.key,
      name: s.name,
      enabled: !!s.enabled,
      total: h.total,
      ok: h.ok, fail: h.fail, blocked: h.blocked, unknown: h.unknown,
      // 可用率只按「明确判定」的频道算（ok+fail），blocked/unknown 不计入分母
      okRate: probed > 0 ? Math.round((h.ok / probed) * 1000) / 10 : null,
      avgMs: h.msCount > 0 ? Math.round(h.msSum / h.msCount) : null,
      lastProbeAt: h.lastProbeAt || null,
      lastFetchAt: s.last_fetch_at || null,
      lastCount: s.last_count || 0,
      lastError: s.last_error || ''
    };
  });
  rows.sort((a, b) => (b.okRate || -1) - (a.okRate || -1) || b.total - a.total);
  return rows;
}

/**
 * 按 token 取订阅内容。m3u 与 txt 的地址都走同源代理（绝对 URL），
 * 这样外部播放器（PotPlayer/手机 IPTV）拉取时也绕过源站 Referer 防盗链。
 * baseUrl 由请求层传入（如 http://172.16.0.5:8787），缺省用相对路径兼容本机。
 * 令牌可被撤销、设过期时间与最大拉取次数；校验通过才计数。
 */
function m3uAttrSafe(v) {
  return String(v == null ? '' : v).replace(/"/g, "'").replace(/[\r\n]/g, ' ');
}

// 分组 EPG 快照短缓存：播放器通常先拉 m3u 紧接着拉 XMLTV，60s 内复用避免重复聚合
const groupSnapCache = new Map();
async function getGroupSnapshotCached(g) {
  const key = g.token;
  const hit = groupSnapCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit;
  const rows = db.groupChannels(g.id);
  const built = await epg.groupSnapshot(rows);
  const entry = { at: Date.now(), xml: built.xml, meta: new Map(built.meta.map((m) => [m.rowId, m])) };
  groupSnapCache.set(key, entry);
  while (groupSnapCache.size > 4) {
    const oldest = groupSnapCache.keys().next().value;
    if (oldest === undefined) break;
    groupSnapCache.delete(oldest);
  }
  return entry;
}

async function subscriptionByToken(token, format, baseUrl) {
  const g = db.getGroupByToken(String(token || ''));
  const state = db.tokenAccessState(g);
  if (!state.ok) {
    if (state.status === 404) throw new NotFound(state.reason);
    throw new Forbidden(state.reason);
  }
  const rows = db.groupChannels(g.id);
  const base = String(baseUrl || '').replace(/\/$/, '');
  const abs = (rel) => base ? base + rel : rel;
  // 地址统一走同源代理，外部可用；相对路径由播放器基于订阅 URL 解析
  const mode = g.subscription_mode || 'proxy';
  const srcUaMap = new Map(db.db.prepare('SELECT key,ua FROM sources').all().map((s) => [s.key, s.ua || '']));
  const uaOfRow = (r) => {
    let explicit = r.data && r.data.userAgent;
    if (!explicit && Array.isArray(r.data && r.data.sources)) {
      for (const k of r.data.sources) { if (srcUaMap.get(k)) { explicit = srcUaMap.get(k); break; } }
    }
    return proxy.effectiveUA(explicit); // 含全局默认 UA
  };
  const emit = (r, ua) => {
    if (mode === 'proxy') return abs(stream.proxyUrl(r.url, false, ua));
    if (mode === 'hybrid') return ua ? abs(stream.proxyUrl(r.url, false, ua)) : r.url;
    return r.url; // direct：直连原生地址
  };
  db.bumpTokenHit(g.id);
  if (format === 'txt') {
    // 每行「频道名,地址」，兼容 PotPlayer / IPTV 编辑器的 TXT 列表；清洗逗号与换行避免破坏分隔
    return { filename: safeFilename(g.name) + '.txt', contentType: 'text/plain; charset=utf-8',
      body: rows.map((r) => {
        const name = String(r.name || '').replace(/[\r\n,，]/g, ' ').trim() || r.id;
        return name + ',' + emit(r, uaOfRow(r));
      }).join('\n') + (rows.length ? '\n' : '') };
  }
  // m3u：真实 tvg-id + 台标（tvg-logo）+ 分组聚合 EPG（x-tvg-url）；direct 模式用 #EXTVLCOPT 携带所需 UA
  const useEpg = !!(config.features.epg && epg);
  const snap = useEpg ? await getGroupSnapshotCached(g) : null;
  const epgLink = snap ? abs('/epg/' + encodeURIComponent(g.token) + '.xml') : '';
  const lines = [epgLink ? '#EXTM3U x-tvg-url="' + m3uAttrSafe(epgLink) + '"' : '#EXTM3U'];
  rows.forEach((r) => {
    const ua = uaOfRow(r);
    const name = String(r.name || '').replace(/[\r\n]/g, ' ');
    const grp = String(r.category || (r.data && r.data.cnGroup) || g.name || '自定义分组').replace(/[\r\n]/g, ' ');
    const meta = snap ? snap.meta.get(r.id) : null;
    const tvg = (meta && meta.xmlId) || String((r.data && (r.data.tvgId || r.data.channelId)) || r.id);
    const logo = String((r.data && r.data.logo) || (meta && meta.logo) || '').trim();
    let extinf = '#EXTINF:-1 tvg-id="' + m3uAttrSafe(tvg) + '" tvg-name="' + m3uAttrSafe(name) + '"';
    if (logo && /^https?:\/\//i.test(logo)) extinf += ' tvg-logo="' + m3uAttrSafe(logo) + '"';
    extinf += ' group-title="' + m3uAttrSafe(grp) + '",' + name;
    lines.push(extinf);
    if (mode === 'direct' && ua) lines.push('#EXTVLCOPT:http-user-agent=' + ua.replace(/[\r\n]/g, ' '));
    lines.push(emit(r, ua));
  });
  return { filename: safeFilename(g.name) + '.m3u', contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
    body: lines.join('\n') + '\n' };
}

/** 分组聚合 XMLTV（/epg/<token>.xml）：令牌校验与订阅一致，但不重复累计拉取次数 */
async function epgGroupXml(token) {
  if (!config.features.epg || !epg) throw new NotFound('当前版本不支持 EPG');
  const g = db.getGroupByToken(String(token || ''));
  const state = db.tokenAccessState(g);
  if (!state.ok) {
    if (state.status === 404) throw new NotFound(state.reason);
    throw new Forbidden(state.reason);
  }
  const snap = await getGroupSnapshotCached(g);
  return { filename: safeFilename(g.name) + '.xml', body: snap.xml };
}

/**
 * 更新订阅令牌策略：撤销 / 恢复、设置过期时间、最大拉取次数、重置计数、重新生成令牌。
 */
function updateGroupToken(id, opts) {
  getGroup(id); // 不存在则抛 404
  const patch = {};
  if (opts.enabled !== undefined) patch.enabled = !!opts.enabled;
  if (opts.expiresAt !== undefined) patch.expiresAt = Number(opts.expiresAt) || 0;
  if (opts.maxHits !== undefined) patch.maxHits = Math.max(0, Number(opts.maxHits) || 0);
  if (opts.resetHits) patch.resetHits = true;
  if (opts.regenerate) {
    patch.token = require('crypto').randomBytes(12).toString('hex');
    patch.resetHits = true;
  }
  db.updateGroupToken(id, patch);
  return getGroup(id);
}
function safeFilename(name) {
  return String(name || 'subscription').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
}

/* ---------- 设置 / EPG / 备份恢复 / 线路测速 ---------- */
function getSettings() { return settings.load(); }
function updateSettings(patch) {
  if (patch && patch.epg && typeof patch.epg === 'object') {
    if (patch.epg.url !== undefined) patch.epg.url = sanitizeEpgUrl(patch.epg.url);
    if (patch.epg.useSource !== undefined) patch.epg.useSource = !!patch.epg.useSource;
  }
  if (patch && patch.proxy) {
    if (patch.proxy.enabled && !String(patch.proxy.url || '').trim()) {
      throw new BadRequest('启用全局代理时必须填写代理地址');
    }
    if (patch.proxy.url !== undefined && String(patch.proxy.url).trim()) {
      proxy.parseProxy(patch.proxy.url);
    }
  }
  const cur = settings.save(patch);
  // 立即响应定时检测开关变化，无需重启
  applyAutoProbeTimer();
  return cur;
}

function setSubscriptionMode(id, mode) {
  getGroup(id); // 不存在则 404
  if (!['proxy', 'direct', 'hybrid'].includes(mode)) {
    throw new BadRequest('订阅模式必须是 proxy / direct / hybrid');
  }
  db.setSubscriptionMode(id, mode);
  return getGroup(id);
}
function testProxy(url, target) { return proxy.testProxy(url, target); }
function epgStatus() {
  if (!epg) return { enabled: false, available: false, loaded: false, channels: 0, refreshing: false };
  return epg.status();
}
async function epgRefresh() {
  if (!epg) throw new BadRequest('当前版本不支持 EPG');
  return epg.refresh(true);
}
async function epgQuery(channelIdOrItem, limit) {
  if (!epg) throw new NotFound('当前版本不支持 EPG');
  let item = channelIdOrItem;
  if (typeof channelIdOrItem === 'string') {
    const row = db.db.prepare('SELECT data FROM channels WHERE id=?').get(channelIdOrItem);
    if (!row) throw new NotFound('频道不存在');
    item = JSON.parse(row.data);
  }
  return epg.query(item, limit);
}
async function epgDay(channelIdOrItem, dateStr) {
  if (!epg) throw new NotFound('当前版本不支持 EPG');
  let item = channelIdOrItem;
  if (typeof channelIdOrItem === 'string') {
    const row = db.db.prepare('SELECT data FROM channels WHERE id=?').get(channelIdOrItem);
    if (!row) throw new NotFound('频道不存在');
    item = JSON.parse(row.data);
  }
  return epg.day(item, dateStr);
}

function getBackup() { return db.exportBackup(); }
function validateBackup(buffer) { return db.validateBackup(buffer); }
function restoreBackup(buffer) {
  const r = db.restoreBackup(buffer);
  // 恢复后重建可能的缓存态
  if (epg) epg.clearCache();
  return r;
}
async function measureUrls(urls) {
  if (!config.features.speed) throw new NotFound('当前版本不支持线路测速');
  return stream.measureUrls(urls);
}

/* ---------- 定时检测调度 ---------- */
let autoProbeTimer = null;
function applyAutoProbeTimer() {
  const s = settings.load().autoProbe;
  if (autoProbeTimer) { clearInterval(autoProbeTimer); autoProbeTimer = null; }
  if (!config.features.autoProbe) { log.info('定时检测已禁用（仅支持手动触发）'); return; }
  if (!s.enabled) { log.info('定时检测已关闭'); return; }
  const min = Math.max(5, Math.min(10080, Number(s.intervalMin) || 720));
  autoProbeTimer = setInterval(() => {
    runAutoProbe(s.scope).catch((e) => log.error('定时检测失败', { error: e.message }));
  }, min * 60 * 1000);
  if (autoProbeTimer.unref) autoProbeTimer.unref();
  log.info('定时检测已启动', { intervalMin: min, scope: s.scope });
}
async function runAutoProbe(scope) {
  if (probing) { log.info('定时检测跳过：已有检测进行中'); return null; }
  let items = allItems();
  if (scope === 'ok') items = items.filter((it) => it.status === 'ok');
  else if (scope === 'unknown') items = items.filter((it) => it.status === 'unknown' || it.status === 'checking');
  if (!items.length) return { checked: 0 };
  const tally = { checked: 0, ok: 0, fail: 0, blocked: 0, unknown: 0 };
  for (let i = 0; i < items.length; i += 200) {
    const r = await probeItems(items.slice(i, i + 200));
    tally.checked += r.checked;
    tally.ok += r.ok; tally.fail += r.fail; tally.blocked += r.blocked; tally.unknown += r.unknown;
  }
  db.setMeta('lastAutoProbeAt', Date.now());
  log.info('定时检测完成', tally);
  return tally;
}

/** 批量按地址探测画质/分辨率：限流并发、保留输入顺序、复用 stream.channelInfo 缓存 */
async function channelInfoBatch(items) {
  if (!Array.isArray(items) || !items.length) throw new BadRequest('items 必须是非空数组');
  const list = items.slice(0, config.channelInfoMaxItems).map((x) => ({
    url: String((x && x.url) || ''),
    name: String((x && x.name) || ''),
    ua: String((x && x.ua) || '')
  }));
  const out = new Array(list.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(config.channelInfoConcurrency, list.length) }, async () => {
    while (idx < list.length) {
      const i = idx++;
      const it = list[i];
      try {
        const info = await stream.channelInfo(it.url, it.name, { ua: it.ua });
        out[i] = { url: it.url, ...info };
      } catch (e) {
        out[i] = { url: it.url, quality: '', resolution: '', variants: 0, codecs: '', note: '解析失败：' + (e && e.message || '未知错误') };
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** 启动调度：归集 + 定时检测 + EPG 自动刷新 */
const origStartScheduler = startScheduler;
function startAllSchedulers() {
  origStartScheduler();
  applyAutoProbeTimer();
  // EPG 自动刷新：每 10 分钟检查一次是否到了刷新间隔
  if (epg) {
    const epgTimer = setInterval(() => {
      epg.autoRefresh().then((r) => { if (r) log.info('EPG 自动刷新', r); }).catch(() => {});
    }, 10 * 60 * 1000);
    if (epgTimer.unref) epgTimer.unref();
  }
}

module.exports = {
  ensureSeed, getDict, listSources, addSource,
  updateSource, removeSource, clearSource,
  queryChannels, getChannel, patchChannel, deleteChannels,
  importText, probe, probeScope, getProbeStatus, stats, sourceGroups, fetchSources, getFetchStatus, regroupSource,
  createGroup, listGroups, getGroup, renameGroup, deleteGroup, addGroupMembers, removeGroupMembers,
  setMemberCategory, autoClassifyGroup, membersMap, groupsOfChannel, setSubscriptionMode,
  subscriptionByToken, epgGroupXml, updateGroupToken,
  duplicateClusters, mergeCluster, sourceHealth,
  getSettings, updateSettings, epgStatus, epgRefresh, epgQuery, epgDay,
  getBackup, validateBackup, restoreBackup, measureUrls, channelInfoBatch, testProxy,
  startScheduler: startAllSchedulers, runAutoProbe, applyAutoProbeTimer
};
