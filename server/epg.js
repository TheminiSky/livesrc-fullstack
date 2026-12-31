'use strict';
/**
 * EPG 节目单：来源自带 EPG（m3u x-tvg-url 或来源手动指定）优先，全局 EPG 兜底。
 * 合规边界：只从来源自带或用户手动填写的 http(s) 地址拉取，不预置任何来源。
 * 内存控制：LRU 缓存最多常驻 config.epgCacheSlots 份 EPG（低内存版为 1，来源与全局共用槽位）。
 */
const zlib = require('zlib');
const config = require('./config');
const settings = require('./settings');
const proxy = require('./proxy');
const db = require('./db');
const { BadRequest, NotFound } = require('./errors');

let refreshing = false;
const cache = new Map();     // url -> entry（Map 顺序即 LRU 顺序）
const inFlight = new Map();  // url -> Promise（并发去重）
const failCache = new Map(); // url -> { at, message }（失败冷却，避免反复请求坏源）
const qCache = new Map();    // 短 TTL 查询结果缓存（减少槽位=1 时的反复换入换出）

const Q_TTL_MS = 2 * 60 * 1000;
const Q_CACHE_MAX = 200;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;

function maxSlots() { return Math.max(1, Number(config.epgCacheSlots) || 5); }

function xmlDecode(s) {
  return String(s == null ? '' : s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d))
    .replace(/&#x([0-9a-f]+);/gi, (m, d) => String.fromCharCode(parseInt(d, 16)))
    .replace(/&amp;/g, '&');
}

/** XMLTV 时间 "20261221190000 +0800" → 毫秒时间戳 */
function parseTvTime(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-])(\d{2})(\d{2})/.exec(String(raw || '').trim());
  if (!m) return 0;
  const y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mm = +m[5], ss = m[6] ? +m[6] : 0;
  const offMin = (+m[8]) * 60 + (+m[9]);
  const sign = m[7] === '+' ? 1 : -1;
  return Date.UTC(y, mo - 1, d, hh, mm, ss) - sign * offMin * 60000;
}

function parseTag(block, tag) {
  const m = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '\\s*>', 'i').exec(block);
  return m ? xmlDecode(m[1]).trim() : '';
}
function attr(block, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(block);
  return m ? xmlDecode(m[2] != null ? m[2] : m[3]) : '';
}

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/[\s·\-_—()（）\[\]【】:：]/g, '').trim();
}

/** 解析 XMLTV 文本 → { programmes, channelNames, channelIcons } */
function parseXmltv(text) {
  const programmes = new Map();
  const channelNames = new Map();
  const channelIcons = new Map();

  const chRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel\s*>/gi;
  let cm;
  while ((cm = chRe.exec(text))) {
    const id = attr(cm[1], 'id');
    if (!id) continue;
    const names = [];
    const dnRe = /<display-name\b[^>]*>([\s\S]*?)<\/display-name\s*>/gi;
    let dn;
    while ((dn = dnRe.exec(cm[2]))) names.push(xmlDecode(dn[1]).trim());
    channelNames.set(id, names.filter(Boolean));
    const im = /<icon\b([^>]*)>/i.exec(cm[2]);
    if (im) {
      const src = attr(im[1], 'src');
      if (/^https?:\/\//i.test(src)) channelIcons.set(id, src);
    }
  }

  const pgRe = /<programme\b([^>]*)>([\s\S]*?)<\/programme\s*>/gi;
  let pm;
  while ((pm = pgRe.exec(text))) {
    const id = attr(pm[1], 'channel');
    if (!id) continue;
    const start = parseTvTime(attr(pm[1], 'start'));
    const stop = parseTvTime(attr(pm[1], 'stop'));
    if (!start || !stop || stop <= start) continue;
    const body = pm[2];
    const item = {
      channel: id, start, stop,
      title: parseTag(body, 'title'),
      subTitle: parseTag(body, 'sub-title'),
      desc: parseTag(body, 'desc'),
      category: parseTag(body, 'category')
    };
    if (!programmes.has(id)) programmes.set(id, []);
    programmes.get(id).push(item);
  }
  programmes.forEach((list) => list.sort((a, b) => a.start - b.start));
  return { programmes, channelNames, channelIcons };
}

function buildNormIndex(channelNames) {
  const normIndex = new Map();
  channelNames.forEach((names, id) => {
    names.forEach((n) => {
      const k = normalizeName(n);
      if (k && !normIndex.has(k)) normIndex.set(k, id);
    });
  });
  return normIndex;
}

/** 在某个已加载的 EPG 中匹配频道：tvg-id 精确 → 名称归一精确 → 名称包含 */
function matchInEntry(entry, item) {
  const ids = [];
  const pushId = (v) => {
    v = String(v || '').trim();
    if (!v) return;
    if (ids.indexOf(v) < 0) ids.push(v);
    const at = v.lastIndexOf('@');
    if (at > 0) { const b = v.slice(0, at); if (ids.indexOf(b) < 0) ids.push(b); }
  };
  pushId(item.tvgId);
  pushId(item.channelId);
  for (const id of ids) if (entry.channelNames.has(id)) return id;

  const names = [item.name].concat(Array.isArray(item.altNames) ? item.altNames : []).filter(Boolean)
    .map(normalizeName).filter((n) => n.length >= 2);
  for (const n of names) if (entry.normIndex.has(n)) return entry.normIndex.get(n);

  let best = '', bestLen = 0;
  for (const n of names) {
    for (const [k, id] of entry.normIndex) {
      if (k.length >= 2 && (k.indexOf(n) >= 0 || n.indexOf(k) >= 0) && k.length > bestLen) {
        best = id; bestLen = k.length;
      }
    }
  }
  return best;
}

/** 某频道候选 EPG 地址顺序：来源自带/指定 EPG（按来源顺序）→ 全局兜底 EPG */
function candidateUrls(item) {
  const s = settings.load().epg;
  const urls = [], seen = new Set();
  const push = (u) => {
    u = String(u || '').trim();
    if (u && /^https?:\/\//i.test(u) && !seen.has(u)) { seen.add(u); urls.push(u); }
  };
  if (s.useSource !== false) {
    const srcKeys = item && Array.isArray(item.sources) ? item.sources : [];
    if (srcKeys.length) {
      const rows = db.db.prepare('SELECT key, epg_url FROM sources').all();
      const map = new Map(rows.map((r) => [r.key, r.epg_url]));
      srcKeys.forEach((k) => { const u = map.get(String(k)); if (u) push(u); });
    }
  }
  if (s.url) push(s.url);
  return urls;
}

function touchCache(url, entry) {
  if (cache.has(url)) cache.delete(url);
  cache.set(url, entry);
  while (cache.size > maxSlots()) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function readBodyLimited(res, maxBytes) {
  if (!res.body) {
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > maxBytes) throw new BadRequest('EPG 文件超过 ' + Math.round(maxBytes / 1048576) + 'MB 上限');
    return b;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new BadRequest('EPG 文件超过 ' + Math.round(maxBytes / 1048576) + 'MB 上限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size);
}

async function loadRemote(url, force) {
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new BadRequest('EPG 源地址必须以 http:// 或 https:// 开头');
  const res = await proxy.proxyFetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (EPG reader)' },
    signal: AbortSignal.timeout(config.fetchTimeoutMs)
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = await readBodyLimited(res, config.epgMaxBytes);
  let text;
  if (/\.gz(\?|$)/i.test(url) || (buf[0] === 0x1f && buf[1] === 0x8b)) {
    try {
      text = zlib.gunzipSync(buf, { maxOutputLength: config.epgMaxBytes }).toString('utf8');
    } catch (e) {
      throw new BadRequest('EPG 解压失败或解压后超过大小上限');
    }
  } else {
    text = buf.toString('utf8');
  }
  const parsed = parseXmltv(text);
  if (!parsed.programmes.size) throw new NotFound('未在该 EPG 源中解析到节目数据');
  const entry = { at: Date.now(), url, ...parsed, normIndex: buildNormIndex(parsed.channelNames) };
  touchCache(url, entry);
  failCache.delete(url);
  qCache.clear(); // 缓存内容更新后使旧查询结果失效
  return entry;
}

async function ensureLoaded(url, force) {
  if (cache.has(url)) {
    const entry = cache.get(url);
    const intervalMs = Math.max(30, Number(settings.load().epg.intervalMin) || 360) * 60 * 1000;
    if (!force && Date.now() - entry.at < intervalMs) { touchCache(url, entry); return entry; }
    if (inFlight.has(url)) return inFlight.get(url);
    const p = loadRemote(url, force).catch((e) => {
      // 非强制刷新失败时沿用旧缓存，避免网络抖动导致节目单不可用
      if (!force && cache.has(url)) return cache.get(url);
      throw e;
    }).finally(() => inFlight.delete(url));
    inFlight.set(url, p);
    return p;
  }
  if (!force) {
    const f = failCache.get(url);
    if (f && Date.now() - f.at < FAIL_COOLDOWN_MS) throw new BadRequest('EPG 暂不可用（稍后重试）：' + f.message);
  }
  if (inFlight.has(url)) return inFlight.get(url);
  const p = loadRemote(url, force).catch((e) => {
    failCache.set(url, { at: Date.now(), message: e.message || String(e) });
    throw e;
  }).finally(() => inFlight.delete(url));
  inFlight.set(url, p);
  return p;
}

function qGet(key) {
  const hit = qCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > Q_TTL_MS) { qCache.delete(key); return null; }
  return hit.value;
}
function qSet(key, value) {
  if (qCache.size >= Q_CACHE_MAX) {
    const oldest = qCache.keys().next().value;
    if (oldest !== undefined) qCache.delete(oldest);
  }
  qCache.set(key, { at: Date.now(), value });
}

function sourceTypeOf(url) {
  const s = settings.load().epg;
  return s.url && url === s.url ? 'global' : 'source';
}

function buildCurrent(entry, id, limit) {
  const list = entry.programmes.get(id) || [];
  const now = Date.now();
  const n = Math.max(1, Math.min(8, Number(limit) || 3));
  const idx = list.findIndex((p) => p.stop > now);
  const current = idx >= 0 && list[idx].start <= now ? list[idx] : null;
  const upcoming = (idx >= 0 ? list.slice(list[idx].start <= now ? idx + 1 : idx, idx + 1 + n) : []).slice(0, n);
  return {
    channel: (entry.channelNames.get(id) || [])[0] || id,
    current, upcoming
  };
}

function rangeForDay(dateStr) {
  let base;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (m) base = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  else {
    const now = new Date(Date.now() + 8 * 3600 * 1000);
    base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  }
  const start = base - 8 * 3600 * 1000;
  const end = start + 24 * 3600 * 1000;
  const y = new Date(base).getUTCFullYear(), mo = String(new Date(base).getUTCMonth() + 1).padStart(2, '0'), d = String(new Date(base).getUTCDate()).padStart(2, '0');
  return { start, end, date: y + '-' + mo + '-' + d };
}

async function query(item, limit) {
  const it = item && item.data ? item.data : (item || {});
  const urls = candidateUrls(it);
  const key = 'q|' + (it.id || it.url || it.name || '') + '|' + (limit || 3) + '|' + urls.join(',');
  const hit = qGet(key);
  if (hit) return hit;
  let bestMatch = null;
  for (const url of urls) {
    let entry;
    try { entry = await ensureLoaded(url, false); } catch (e) { continue; }
    const id = matchInEntry(entry, it);
    if (!id) continue;
    const r = buildCurrent(entry, id, limit);
    const out = {
      matched: true, channel: r.channel, current: r.current, upcoming: r.upcoming,
      loadedAt: entry.at, sourceUrl: url, sourceType: sourceTypeOf(url)
    };
    if (out.current || out.upcoming.length) { qSet(key, out); return out; }
    if (!bestMatch) bestMatch = out;
  }
  const result = bestMatch || {
    matched: false, channel: '', current: null, upcoming: [], loadedAt: null, sourceUrl: '', sourceType: '',
    message: urls.length
      ? '未在来源或全局 EPG 中找到该频道的节目'
      : '尚未配置 EPG：来源未自带 x-tvg-url 且全局 EPG 未填写'
  };
  qSet(key, result);
  return result;
}

async function day(item, dateStr) {
  const it = item && item.data ? item.data : (item || {});
  const { start, end, date } = rangeForDay(dateStr);
  const urls = candidateUrls(it);
  const key = 'd|' + (it.id || it.url || it.name || '') + '|' + date + '|' + urls.join(',');
  const hit = qGet(key);
  if (hit) return hit;
  const now = Date.now();
  let bestMatch = null;
  for (const url of urls) {
    let entry;
    try { entry = await ensureLoaded(url, false); } catch (e) { continue; }
    const id = matchInEntry(entry, it);
    if (!id) continue;
    const all = entry.programmes.get(id) || [];
    const list = all.filter((p) => p.start < end && p.stop > start)
      .map((p) => ({ ...p, state: p.stop <= now ? 'past' : (p.start <= now ? 'now' : 'future') }));
    const out = {
      matched: true, channel: (entry.channelNames.get(id) || [])[0] || id,
      date, programmes: list, loadedAt: entry.at, sourceUrl: url, sourceType: sourceTypeOf(url)
    };
    if (list.length) { qSet(key, out); return out; }
    if (!bestMatch) bestMatch = out;
  }
  const result = bestMatch || {
    matched: false, channel: '', date, programmes: [], loadedAt: null, sourceUrl: '', sourceType: '',
    message: urls.length
      ? '未在来源或全局 EPG 中找到该日期的节目'
      : '尚未配置 EPG：来源未自带 x-tvg-url 且全局 EPG 未填写'
  };
  qSet(key, result);
  return result;
}

/** 仅查已常驻内存的 EPG 补台标（不触发网络拉取，供频道列表使用） */
function logoFor(item) {
  const urls = candidateUrls(item || {});
  for (const url of urls) {
    const entry = cache.get(url);
    if (!entry) continue;
    const id = matchInEntry(entry, item || {});
    if (id) {
      const icon = entry.channelIcons.get(id);
      if (icon) return icon;
    }
  }
  return '';
}

function status() {
  const s = settings.load().epg;
  const cachedList = Array.from(cache.values()).map((e) => ({
    url: e.url, kind: sourceTypeOf(e.url), channels: e.programmes.size, loadedAt: e.at
  }));
  const globalEntry = s.url ? cache.get(s.url) : null;
  const first = globalEntry || cachedList[0];
  return {
    enabled: !!s.enabled,
    useSource: s.useSource !== false,
    url: s.url || '',
    intervalMin: s.intervalMin,
    loaded: cache.size > 0,
    loadedAt: globalEntry ? globalEntry.at : (cachedList[0] ? cachedList[0].loadedAt : null),
    source: globalEntry ? globalEntry.url : (cachedList[0] ? cachedList[0].url : ''),
    channels: globalEntry ? globalEntry.programmes.size : (cachedList[0] ? cachedList[0].channels : 0),
    cachedCount: cache.size,
    maxSlots: maxSlots(),
    cachedSources: cachedList,
    refreshing
  };
}

/** 手动刷新：强制刷新全局 EPG（若配置）与当前已常驻内存的来源 EPG */
async function refresh(force) {
  if (refreshing) throw new BadRequest('EPG 正在刷新中');
  refreshing = true;
  try {
    const s = settings.load().epg;
    const targets = [];
    if (s.url) targets.push(s.url);
    for (const u of cache.keys()) if (u !== s.url) targets.push(u);
    if (!targets.length) {
      throw new BadRequest('尚未配置全局兜底 EPG，来源也尚未加载自带 EPG（可先归集来源，打开频道详情自动拉取）');
    }
    let last = null;
    let okCount = 0;
    const errors = [];
    for (const u of targets) {
      try {
        last = await loadRemote(u, true);
        okCount++;
      } catch (e) { errors.push(u + ': ' + (e.message || e)); }
    }
    if (!okCount && errors.length) throw new BadRequest('EPG 刷新失败：' + errors[0].slice(0, 180));
    return {
      ok: true,
      channels: last ? last.programmes.size : 0,
      programmes: last ? Array.from(last.programmes.values()).reduce((n, a) => n + a.length, 0) : 0,
      loadedAt: last ? last.at : Date.now(),
      refreshed: okCount
    };
  } finally {
    refreshing = false;
  }
}

/** 定时刷新：刷新全局兜底 EPG 与当前已常驻的来源 EPG（不主动加载未用过的来源 EPG） */
async function autoRefresh() {
  const s = settings.load().epg;
  if (!s.enabled) return null;
  const intervalMs = Math.max(30, Number(s.intervalMin) || 360) * 60 * 1000;
  const targets = [];
  if (s.url) {
    const e = cache.get(s.url);
    if (!e || Date.now() - e.at >= intervalMs) targets.push(s.url);
  }
  for (const [u, e] of cache) {
    if (u !== s.url && Date.now() - e.at >= intervalMs) targets.push(u);
  }
  if (!targets.length) return null;
  let last = null, ok = 0;
  let firstErr = '';
  for (const u of targets) {
    try { last = await loadRemote(u, false); ok++; } catch (e) { if (!firstErr) firstErr = e.message || String(e); }
  }
  if (!ok) return { ok: false, error: firstErr };
  return { ok: true, refreshed: ok, channels: last ? last.programmes.size : 0, loadedAt: Date.now() };
}

function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function xmlAttr(s) {
  return xmlEsc(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
/** 毫秒时间戳 → XMLTV 时间格式（统一 +0800，外部播放器按偏移量正确换算时区） */
function formatTvTime(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) +
    p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + ' +0800';
}
function validHttp(u) {
  u = String(u || '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

/**
 * 生成分组聚合 EPG 快照（供 /epg/<token>.xml 与分组 m3u 的 tvg-id / tvg-logo 共用）。
 * 优先级与详情页一致：每个频道按「来源 EPG → 全局兜底 EPG」候选顺序匹配。
 * 防换入换出：按候选轮次（第 1 选择、第 2 选择…）分批处理，同一轮内相同 EPG 地址只加载一次，
 * 即便 EPG_CACHE_SLOTS=1（低内存版），每份候选 EPG 在一次生成中也至多加载一次。
 * 时间窗口：今天 00:00（UTC+8）起 48 小时；输出字节上限 config.epgGroupMaxBytes（只截断 programme，保留全部 channel 与图标）。
 */
async function groupSnapshot(rows, opts) {
  const maxBytes = (opts && opts.maxBytes) || config.epgGroupMaxBytes || 4 * 1024 * 1024;
  const maxPerChannel = 120;
  const today = rangeForDay('');
  const winStart = today.start;
  const winEnd = today.start + 48 * 3600 * 1000;

  const items = (rows || []).map((r) => {
    const d = (r && r.data && typeof r.data === 'object') ? r.data : {};
    return Object.assign({}, d, {
      id: String(r.id),
      name: String(r.name || d.name || '').trim() || String(r.id),
      url: String(r.url || d.url || ''),
      logo: validHttp(d.logo)
    });
  });

  // xmlId：与外部 m3u tvg-id 一一对应；同 tvgId 的多个源地址共享一个 XMLTV channel
  const xmlIdOf = (it) => String(it.tvgId || it.channelId || '').trim() || ('ch_' + it.id);
  const urlLists = new Map();
  const itemById = new Map();
  let maxRounds = 0;
  for (const it of items) {
    itemById.set(it.id, it);
    const urls = candidateUrls(it);
    urlLists.set(it.id, urls);
    if (urls.length > maxRounds) maxRounds = urls.length;
  }

  const resolved = new Map();      // it.id -> { icon, programmes, names }
  const fallbackIcon = new Map();  // it.id -> { icon, names }（有频道匹配但窗口内无节目时兜底台标）
  const MAX_ROUNDS = Math.min(12, maxRounds);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const byUrl = new Map();
    for (const it of items) {
      if (resolved.has(it.id)) continue;
      const u = (urlLists.get(it.id) || [])[round];
      if (!u) continue;
      if (!byUrl.has(u)) byUrl.set(u, []);
      byUrl.get(u).push(it);
    }
    for (const [u, groupItems] of byUrl) {
      let entry;
      try { entry = await ensureLoaded(u, false); } catch (e) { continue; }
      for (const it of groupItems) {
        const mId = matchInEntry(entry, it);
        if (!mId) continue;
        const icon = entry.channelIcons.get(mId) || '';
        const names = (entry.channelNames.get(mId) || []).filter(Boolean).slice(0, 4);
        if (!fallbackIcon.has(it.id)) fallbackIcon.set(it.id, { icon, names });
        const all = entry.programmes.get(mId) || [];
        const list = all.filter((p) => p.start < winEnd && p.stop > winStart).slice(0, maxPerChannel);
        if (list.length) {
          resolved.set(it.id, { icon, programmes: list, names });
        }
      }
    }
  }

  // 汇总 XMLTV channel（按 xmlId 去重合并）
  const channels = new Map(); // xmlId -> { id, names: [], icon, progs: Map }
  const meta = [];
  for (const it of items) {
    const xmlId = xmlIdOf(it);
    const r = resolved.get(it.id);
    const fb = fallbackIcon.get(it.id);
    const icon = it.logo || (r && r.icon) || (fb && fb.icon) || '';
    if (!channels.has(xmlId)) channels.set(xmlId, { id: xmlId, names: [], icon: '', progs: new Map() });
    const ch = channels.get(xmlId);
    for (const n of [it.name].concat((r && r.names) || (fb && fb.names) || [])) {
      if (n && ch.names.indexOf(n) < 0 && ch.names.length < 4) ch.names.push(n);
    }
    if (!ch.icon && icon) ch.icon = icon;
    if (r) {
      for (const p of r.programmes) {
        const k = p.start + '|' + p.stop + '|' + (p.title || '');
        if (!ch.progs.has(k)) ch.progs.set(k, p);
      }
    }
    meta.push({ rowId: it.id, xmlId, logo: icon });
  }

  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="livesrc-group-epg">\n';
  let body = head;
  for (const ch of channels.values()) {
    let c = '<channel id="' + xmlAttr(ch.id) + '">\n';
    for (const n of ch.names.length ? ch.names : [ch.id]) c += '  <display-name>' + xmlEsc(n) + '</display-name>\n';
    if (ch.icon) c += '  <icon src="' + xmlAttr(ch.icon) + '" />\n';
    c += '</channel>\n';
    body += c;
  }

  let totalProgs = 0, matchedCh = 0, truncated = false;
  for (const ch of channels.values()) {
    const list = Array.from(ch.progs.values()).sort((a, b) => a.start - b.start);
    if (!list.length) continue;
    matchedCh++;
    for (const p of list) {
      let xml = '  <programme channel="' + xmlAttr(ch.id) + '" start="' + formatTvTime(p.start) + '" stop="' + formatTvTime(p.stop) + '">\n' +
        '    <title>' + xmlEsc(p.title || '') + '</title>\n';
      if (p.subTitle) xml += '    <sub-title>' + xmlEsc(p.subTitle) + '</sub-title>\n';
      if (p.desc) xml += '    <desc>' + xmlEsc(p.desc) + '</desc>\n';
      if (p.category) xml += '    <category>' + xmlEsc(p.category) + '</category>\n';
      xml += '  </programme>\n';
      if (Buffer.byteLength(body + xml + '</tv>\n', 'utf8') > maxBytes) { truncated = true; break; }
      body += xml;
      totalProgs++;
    }
    if (truncated) break;
  }
  body += '</tv>\n';
  return { xml: body, meta, stats: { channels: channels.size, matchedChannels: matchedCh, programmes: totalProgs, bytes: Buffer.byteLength(body, 'utf8'), truncated } };
}

module.exports = {
  status, refresh, query, day, autoRefresh, logoFor, parseXmltv, parseTvTime, candidateUrls, groupSnapshot,
  clearCache() { cache.clear(); qCache.clear(); failCache.clear(); }
};
