'use strict';
/**
 * EPG 节目单：拉取公开 XMLTV 源，解析频道与节目，按频道名/tvg-id 匹配。
 * 合规边界：只从用户在设置里显式填入的 http(s) 源拉取，不预置任何来源。
 * 零依赖：轻量正则解析 XMLTV（gz 用 node:zlib），带缓存与大小上限。
 */
const zlib = require('zlib');
const config = require('./config');
const settings = require('./settings');
const proxy = require('./proxy');
const { BadRequest, NotFound } = require('./errors');

let cache = null; // { at, channels: Map, byId: Map, source }
let refreshing = false;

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
  // 当作 UTC 构造后减去时区偏移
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

/** 解析 XMLTV 文本 → { channels: Map(id→names[]), programmes: Map(channelId→[{start,stop,title,desc,category,subTitle}]) } */
function parseXmltv(text) {
  const programmes = new Map();
  const channelNames = new Map();

  // 频道定义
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
  }

  // 节目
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
  // 每个频道按开始时间排序
  programmes.forEach((list) => list.sort((a, b) => a.start - b.start));
  return { programmes, channelNames };
}

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/[\s·\-_—()（）\[\]【】:：]/g, '').trim();
}

/** 名称匹配：优先 频道名/别名/频道号 精确归一匹配，其次包含匹配 */
function matchChannelId(item, data) {
  const ids = [];
  if (item.channelId) ids.push(item.channelId);
  if (data && data.channelId) ids.push(data.channelId);
  const names = [item.name].concat(item.altNames || []).filter(Boolean).map(normalizeName);
  const allIds = Array.from(cache.channelNames.keys());
  // 1) tvg-id 精确
  for (const id of ids) {
    if (id && cache.channelNames.has(id)) return id;
  }
  // 2) 归一化名称精确
  const normIndex = new Map();
  allIds.forEach((id) => {
    (cache.channelNames.get(id) || []).forEach((n) => {
      const k = normalizeName(n);
      if (k && !normIndex.has(k)) normIndex.set(k, id);
    });
  });
  for (const n of names) if (normIndex.has(n)) return normIndex.get(n);
  // 3) 名称互相包含（取较长匹配，降低误配）
  let best = '', bestLen = 0;
  for (const n of names) {
    if (n.length < 2) continue;
    for (const [k, id] of normIndex) {
      if (k.length >= 2 && (k.indexOf(n) >= 0 || n.indexOf(k) >= 0) && k.length > bestLen) {
        best = id; bestLen = k.length;
      }
    }
  }
  return best;
}

function status() {
  const s = settings.load().epg;
  return {
    enabled: !!s.enabled,
    url: s.url || '',
    intervalMin: s.intervalMin,
    loaded: !!(cache && cache.programmes && cache.programmes.size),
    loadedAt: cache ? cache.at : null,
    source: cache ? cache.source : '',
    channels: cache ? cache.programmes.size : 0,
    refreshing
  };
}

/** 拉取并解析 EPG 源；返回统计。手动刷新与定时刷新共用 */
async function refresh(force) {
  if (refreshing) throw new BadRequest('EPG 正在刷新中');
  const s = settings.load().epg;
  if (!s.url) throw new BadRequest('请先在设置里填写 EPG 源地址（XMLTV，支持 .gz）');
  if (!/^https?:\/\//i.test(s.url)) throw new BadRequest('EPG 源地址必须以 http:// 或 https:// 开头');
  refreshing = true;
  try {
    const res = await proxy.proxyFetch(s.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (EPG reader)' },
      signal: AbortSignal.timeout(config.fetchTimeoutMs)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > config.epgMaxBytes) throw new BadRequest('EPG 文件超过 ' + Math.round(config.epgMaxBytes / 1048576) + 'MB 上限');
    let text;
    if (/\.gz(\?|$)/i.test(s.url) || (buf[0] === 0x1f && buf[1] === 0x8b)) {
      text = zlib.gunzipSync(buf).toString('utf8');
    } else {
      text = buf.toString('utf8');
    }
    if (text.length > config.epgMaxBytes) throw new BadRequest('解压后的 EPG 文件过大');
    const parsed = parseXmltv(text);
    if (!parsed.programmes.size) throw new NotFound('未在该 EPG 源中解析到节目数据');
    cache = { at: Date.now(), source: s.url, ...parsed };
    return {
      ok: true, channels: parsed.programmes.size,
      programmes: Array.from(parsed.programmes.values()).reduce((n, a) => n + a.length, 0),
      loadedAt: cache.at
    };
  } finally {
    refreshing = false;
  }
}

/** 查询某频道当前与接下来节目 */
function query(item, limit) {
  if (!cache) throw new NotFound('EPG 尚未加载，请先在设置里刷新节目单');
  const data = item && item.data ? item.data : item;
  const id = matchChannelId(item || {}, data);
  const list = id ? (cache.programmes.get(id) || []) : [];
  const now = Date.now();
  const n = Math.max(1, Math.min(8, Number(limit) || 3));
  const idx = list.findIndex((p) => p.stop > now);
  const current = idx >= 0 && list[idx].start <= now ? list[idx] : null;
  const upcoming = (idx >= 0 ? list.slice(list[idx].start <= now ? idx + 1 : idx, idx + 1 + n) : []).slice(0, n);
  return {
    matched: !!id,
    channel: id ? (cache.channelNames.get(id) || [])[0] || id : '',
    current, upcoming,
    loadedAt: cache.at
  };
}

/** 查询某频道指定日期（YYYY-MM-DD，按 UTC+8）的全天节目表 */
function day(item, dateStr) {
  if (!cache) throw new NotFound('EPG 尚未加载，请先在设置里刷新节目单');
  const data = item && item.data ? item.data : item;
  const id = matchChannelId(item || {}, data);
  const all = id ? (cache.programmes.get(id) || []) : [];
  // 解析日期，默认今天（UTC+8）
  let base;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (m) base = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  else {
    const now = new Date(Date.now() + 8 * 3600 * 1000);
    base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  }
  // UTC+8 当天 00:00 与次日 00:00 对应的毫秒时间戳
  const start = base - 8 * 3600 * 1000;
  const end = start + 24 * 3600 * 1000;
  const now = Date.now();
  const programmes = all
    .filter((p) => p.start < end && p.stop > start)
    .map((p) => ({ ...p, state: p.stop <= now ? 'past' : (p.start <= now ? 'now' : 'future') }));
  const y = new Date(base).getUTCFullYear(), mo = String(new Date(base).getUTCMonth() + 1).padStart(2, '0'), d = String(new Date(base).getUTCDate()).padStart(2, '0');
  return {
    matched: !!id,
    channel: id ? (cache.channelNames.get(id) || [])[0] || id : '',
    date: y + '-' + mo + '-' + d,
    programmes,
    loadedAt: cache.at
  };
}

/** 供定时刷新调用：若启用且到间隔则刷新 */
async function autoRefresh() {
  const s = settings.load().epg;
  if (!s.enabled || !s.url) return null;
  if (cache && Date.now() - cache.at < s.intervalMin * 60 * 1000) return null;
  try { return await refresh(false); }
  catch (e) { return { ok: false, error: e.message }; }
}

module.exports = {
  status, refresh, query, day, autoRefresh, parseXmltv, parseTvTime,
  clearCache() { cache = null; }
};
