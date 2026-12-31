'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const log = require('./logger');
const svc = require('./services');
const db = require('./db');
const stream = require('./stream');
const multicast = require('./multicast');
const auth = require('./auth');
const { AppError, BadRequest, NotFound, Unauthorized, Forbidden, serialize } = require('./errors');

const PUBLIC = path.resolve(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

let reqSeq = 0;
let shuttingDown = false;
function requestId() { return 'r' + (Date.now().toString(36)) + '-' + (++reqSeq).toString(36); }

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
    'Cache-Control': 'no-store'
  });
  res.end(s);
}
function ok(res, data) { json(res, 200, { ok: true, data }); }

async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BadRequest('请求体超过大小上限');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(raw); } catch (e) { throw new BadRequest('请求体不是合法 JSON'); }
}

/* ---------- 访问控制 ---------- */

const SESSION_COOKIE = 'ls_auth';

/** 解析 Cookie 头 */
function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

/** 取请求的会话令牌：优先 Cookie，其次 Authorization 头 */
function sessionTokenOf(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const h = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return '';
}

/** 取请求携带的只读令牌 */
function readTokenOf(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.ls_read) return cookies.ls_read;
  const direct = String(req.headers['x-read-token'] || '').trim();
  if (direct) return direct;
  // Authorization: Read <token>
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Read\s+(.+)$/i);
  if (m) return m[1].trim();
  return '';
}

/**
 * 访问判定：
 * - 未启用管理口令 → 全部放行
 * - 已登录会话 → 全部放行
 * - 携带有效只读令牌 → 放行只读接口
 * - 其余一律拒绝
 *
 * 注意：这里刻意不给"本机"免登录豁免。
 * 因为用户的典型部署是在本机挂反向代理对外，此时对端看到��� remoteAddress 仍是 127.0.0.1，
 * 若本机免登录，口令会被完全绕过。首次设置口令仍允许本机操作（见 /api/auth/password）。
 */
function accessLevel(req, method) {
  if (!auth.isEnabled()) return 'full';
  if (auth.sessionValid(sessionTokenOf(req))) return 'full';
  if (auth.readTokenValid(readTokenOf(req))) return 'read';
  return 'none';
}

/** 完全公开的接口（不需任何凭证）：健康检查与就绪探针
 *  启动器 启动.vbs 靠轮询 /api/health 判断服务是否就绪，必须保持可访问。 */
const PUBLIC_PATHS = new Set(['/api/health', '/api/ready']);

/** 只读令牌允许访问的接口白名单（全部为 GET） */
const READONLY_PATHS = new Set([
  '/api/health', '/api/ready', '/api/stats', '/api/dict',
  '/api/channels', '/api/source-groups', '/api/fetch-status', '/api/probe-status',
  '/api/epg/status', '/api/epg', '/api/epg/day', '/api/settings', '/api/groups/members-map'
]);

/** 未登录访问者也可读取的"只读浏览"GET 接口（启用口令时以只读模式访问） */
const GUEST_READ_PATHS = new Set([
  '/api/stats', '/api/dict', '/api/channels', '/api/source-groups',
  '/api/fetch-status', '/api/probe-status', '/api/epg/status', '/api/epg', '/api/epg/day',
  '/api/settings', '/api/groups/members-map'
]);

/** 认证相关路由（无需登录即可访问） */
const AUTH_PATHS = new Set(['/api/auth/status', '/api/auth/login']);

function requireAuth(req, pathname, method) {
  if (PUBLIC_PATHS.has(pathname)) return 'public';
  const level = accessLevel(req, method);
  if (level === 'full') return level;
  // 只读浏览：无论是只读令牌还是未登录游客，GET 白名单内的浏览接口均放行
  if (level === 'read' || level === 'none') {
    if (method === 'GET' && (READONLY_PATHS.has(pathname) || GUEST_READ_PATHS.has(pathname))) return level;
    // /api/channels/:id 也允许只读
    if (method === 'GET' && /^\/api\/channels\/[^/]+$/.test(pathname)) return level;
    if (level === 'read') throw new Forbidden('只读令牌无权执行该操作');
  }
  if (AUTH_PATHS.has(pathname)) return 'none';
  throw new Unauthorized('需要登录后才能访问管理接口');
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('未找到页面'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

async function handleApi(req, res, url, rid) {
  const { pathname, searchParams } = url;
  const method = req.method || 'GET';

  /* ---- 访问控制 ---- */
  if (pathname === '/api/auth/status' && method === 'GET') {
    return ok(res, {
      required: auth.isEnabled(),
      authenticated: auth.sessionValid(sessionTokenOf(req)),
      readOnly: !auth.sessionValid(sessionTokenOf(req)) && auth.readTokenValid(readTokenOf(req)),
      local: auth.isLocal(req.socket && req.socket.remoteAddress)
    });
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req, 65536);
    const r = auth.login(body.password, req.socket && req.socket.remoteAddress);
    if (!r.enabled) return ok(res, { required: false, loggedIn: true });
    if (!r.token) throw new Unauthorized('口令错误');
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + r.token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800');
    return ok(res, { required: true, loggedIn: true });
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    auth.logout(sessionTokenOf(req));
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return ok(res, { loggedIn: false });
  }
  // 管理口令与只读令牌管理
  if (pathname === '/api/auth/password' && method === 'POST') {
    const body = await readBody(req, 65536);
    const local = auth.isLocal(req.socket && req.socket.remoteAddress);
    const authed = auth.sessionValid(sessionTokenOf(req));
    // 首次设置允许本机操作（避免无口令时把自己锁在门外）；已有口令则必须已登录
    if (!authed && !local) {
      throw new Unauthorized(auth.isEnabled()
        ? '需要登录后才能修改管理口令'
        : '首次设置管理口令需在服务器本机进行（宿主机本机地址或 docker exec 容器内访问）');
    }
    auth.setPassword(body.password, { authed, local });
    return ok(res, { enabled: true });
  }
  if (pathname === '/api/auth/password' && method === 'DELETE') {
    if (!auth.sessionValid(sessionTokenOf(req))) throw new Unauthorized('需要登录后才能关闭管理口令');
    auth.clearPassword({ authed: true });
    return ok(res, { enabled: false });
  }
  // 令牌管理必须登录（否则会泄露只读令牌）
  if (pathname === '/api/auth/tokens') {
    if (!auth.sessionValid(sessionTokenOf(req))) throw new Unauthorized('需要登录后才能管理只读令牌');
    if (method === 'GET') return ok(res, auth.listReadTokens());
    if (method === 'POST') {
      const body = await readBody(req, 65536);
      return ok(res, auth.createReadToken(body.name, body.expiresAt));
    }
    if (method === 'DELETE') {
      const body = await readBody(req, 65536);
      return ok(res, { deleted: auth.deleteReadToken(body.token) });
    }
  }

  // 其余接口统一鉴权（流代理/组播流/订阅走各自凭证，不在此处拦截）
  if (pathname !== '/api/stream' && pathname !== '/api/stream-info' && pathname !== '/api/channel-info'
      && !(pathname === '/api/channel-info/batch' && method === 'POST')
      && !(pathname === '/api/multicast' && method === 'GET')) {
    requireAuth(req, pathname, method);
  }

  // 组播转单播：本机加入 UDP 组播组，以 HTTP 单播 TS 流输出
  if (pathname === '/api/multicast' && method === 'GET') {
    return multicast.serve(req, res, searchParams.get('u'));
  }
  // 组播状态（供设置页展示）
  if (pathname === '/api/multicast/status' && method === 'GET') return ok(res, multicast.status());
  // 组播探测（需登录）
  if (pathname === '/api/multicast/probe' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, await multicast.probe(body.url || ''));
  }

  // 同源流代理：浏览器经此端点取流，服务端以“不带 Referer”的方式回源，绕过源站防盗链
  if (pathname === '/api/stream' && method === 'GET') {
    return stream.handleStream(req, res, searchParams.get('u'), searchParams.get('transcode') === '1', searchParams.get('ua'));
  }
  // 播放前探测：视频编码（H.265/H.264）、本机能否转码，前端据此决定直连/转码/提示
  if (pathname === '/api/stream-info' && method === 'GET') {
    return ok(res, await stream.streamInfo(searchParams.get('u'), searchParams.get('ua')));
  }
  // 频道详情：按需探测 HLS 清单的分辨率/画质，带缓存
  if (pathname === '/api/channel-info' && method === 'GET') {
    const refresh = searchParams.get('refresh') === '1';
    return ok(res, await stream.channelInfo(searchParams.get('u'), searchParams.get('name') || '', { refresh, ua: searchParams.get('ua') }));
  }
  // 批量按地址探测画质/分辨率（详情逐条地址展示）
  if (pathname === '/api/channel-info/batch' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, await svc.channelInfoBatch(body.items));
  }

  // 网页端修改监听端口：校验 → 保存 → 切换监听（响应先返回，切换在响应后执行）
  if (pathname === '/api/config/port' && method === 'POST') {
    const body = await readBody(req, 65536);
    const n = Number(body.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new BadRequest('端口必须是 1-65535 的整数');
    if (n === config.port) return ok(res, { port: n, changed: false });
    const free = await isPortFree(n);
    if (!free) throw new BadRequest('端口 ' + n + ' 已被占用');
    config.savePort(n);
    ok(res, { port: n, changed: true });
    setTimeout(() => switchPort(n), 300); // 让响应先发出去，再关闭旧监听
    return;
  }

  // 网页端关闭服务：响应先返回，随后优雅停机（防重复）
  if (pathname === '/api/shutdown' && method === 'POST') {
    if (!shuttingDown) {
      shuttingDown = true;
      ok(res, { closing: true });
      setTimeout(() => shutdown('web'), 400);
    } else {
      ok(res, { closing: true, already: true });
    }
    return;
  }

  if (pathname === '/api/health' && method === 'GET') {
    return ok(res, { status: 'ok', pid: process.pid, uptime: process.uptime(), db: db.countChannels() });
  }
  if (pathname === '/api/ready' && method === 'GET') {
    return ok(res, { ready: true, channels: db.countChannels() });
  }
  if (pathname === '/api/stats' && method === 'GET') return ok(res, svc.stats());
  if (pathname === '/api/fetch-status' && method === 'GET') return ok(res, svc.getFetchStatus());
  if (pathname === '/api/probe-status' && method === 'GET') return ok(res, svc.getProbeStatus());

  // 设置（EPG 源、定时检测）：未登录游客只返回非敏感子集
  if (pathname === '/api/settings' && method === 'GET') {
    const s = svc.getSettings();
    if (accessLevel(req, method) !== 'full') {
      return ok(res, {
        epg: s.epg, autoProbe: s.autoProbe, features: config.features,
        security: { enabled: s.security.enabled }
      });
    }
    return ok(res, Object.assign({}, s, { features: config.features }));
  }
  if (pathname === '/api/settings' && method === 'PATCH') {
    return ok(res, svc.updateSettings(await readBody(req, 65536)));
  }
  // 代理连通性测试（仅管理态）
  if (pathname === '/api/proxy/test' && method === 'POST') {
    const b = await readBody(req, 65536);
    return ok(res, await svc.testProxy(b.url, b.target));
  }
  // EPG 节目单（来源自带优先，全局兜底）
  if (config.features.epg) {
    if (pathname === '/api/epg/status' && method === 'GET') return ok(res, svc.epgStatus());
    if (pathname === '/api/epg/refresh' && method === 'POST') return ok(res, await svc.epgRefresh());
    if (pathname === '/api/epg' && method === 'GET') {
      return ok(res, await svc.epgQuery(searchParams.get('id') || '', Math.min(8, Number(searchParams.get('limit')) || 3)));
    }
    if (pathname === '/api/epg/day' && method === 'GET') {
      return ok(res, await svc.epgDay(searchParams.get('id') || '', searchParams.get('date') || ''));
    }
  }
  // 备份 / 恢复
  if (pathname === '/api/backup' && method === 'GET') {
    const b = svc.getBackup();
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + b.filename + '"',
      'Content-Length': b.buffer.length,
      'Cache-Control': 'no-store'
    });
    res.end(b.buffer);
    return;
  }
  if (pathname === '/api/backup/validate' && method === 'POST') {
    const body = await readBody(req, 64 * 1024 * 1024);
    if (!body || !body.base64) throw new BadRequest('缺少备份数据');
    return ok(res, svc.validateBackup(Buffer.from(body.base64, 'base64')));
  }
  if (pathname === '/api/restore' && method === 'POST') {
    const body = await readBody(req, 64 * 1024 * 1024);
    if (!body || !body.base64) throw new BadRequest('缺少备份数据');
    const buf = Buffer.from(body.base64, 'base64');
    return ok(res, svc.restoreBackup(buf));
  }
  // 线路测速（低内存版不提供）
  if (config.features.speed && pathname === '/api/speed' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, await svc.measureUrls(body.urls || [], body.ua));
  }
  if (pathname === '/api/source-groups' && method === 'GET') {
    return ok(res, svc.sourceGroups(searchParams.get('source') || ''));
  }
  // 来源健康度看板
  if (pathname === '/api/source-health' && method === 'GET') {
    return ok(res, svc.sourceHealth());
  }
  // 同名近似频道簇（仅报告）
  if (pathname === '/api/channels/duplicates' && method === 'GET') {
    return ok(res, svc.duplicateClusters({ source: searchParams.get('source') || '' }));
  }
  // 合并同名近似频道
  if (pathname === '/api/channels/merge' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, svc.mergeCluster(body.ids));
  }

  if (pathname === '/api/channels' && method === 'GET') {
    const q = {};
    ['q', 'country', 'group', 'category', 'source', 'sourceGroup', 'status', 'quality', 'fav', 'nsfw', 'sort', 'dir', 'page', 'pageSize']
      .forEach((k) => { const v = searchParams.get(k); if (v != null) q[k] = v; });
    return ok(res, svc.queryChannels(q));
  }
  if (pathname === '/api/channels' && method === 'PATCH') {
    const body = await readBody(req, config.maxImportBytes);
    if (!body.ids) throw new BadRequest('ids 必填');
    const out = body.ids.map((id) => svc.patchChannel(id, body.patch || {}));
    return ok(res, { updated: out.length });
  }
  if (pathname === '/api/channels' && method === 'DELETE') {
    const body = await readBody(req, config.maxImportBytes);
    return ok(res, svc.deleteChannels(body.ids));
  }
  const chMatch = pathname.match(/^\/api\/channels\/([^/]+)$/);
  if (chMatch) {
    const id = decodeURIComponent(chMatch[1]);
    if (method === 'GET') return ok(res, svc.getChannel(id));
    if (method === 'PATCH') return ok(res, svc.patchChannel(id, await readBody(req, 65536)));
    if (method === 'DELETE') return ok(res, svc.deleteChannels([id]));
  }

  if (pathname === '/api/probe' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, await svc.probe(body.ids));
  }
  if (pathname === '/api/probe-scope' && method === 'POST') {
    const body = await readBody(req, 65536);
    const q = {};
    const keys = ['q', 'country', 'group', 'category', 'source', 'sourceGroup', 'fav', 'nsfw'];
    keys.forEach((k) => {
      const v = searchParams.get(k);
      if (v != null) q[k] = v;
      else if (body[k] != null) q[k] = body[k];
    });
    return ok(res, await svc.probeScope(q, body.scope || 'group'));
  }

  if (pathname === '/api/import' && method === 'POST') {
    const body = await readBody(req, config.maxImportBytes);
    return ok(res, await svc.importText(body.text, body));
  }

  if (pathname === '/api/sources' && method === 'GET') return ok(res, svc.listSources());
  if (pathname === '/api/sources' && method === 'POST') {
    return ok(res, svc.addSource(await readBody(req, 65536)));
  }
  // 对已入库频道重新按关键词自动分组（不重拉上游）
  const regroupMatch = pathname.match(/^\/api\/sources\/([^/]+)\/regroup$/);
  if (regroupMatch && method === 'POST') {
    return ok(res, svc.regroupSource(decodeURIComponent(regroupMatch[1])));
  }
  // 清空来源的所有频道（分组成员由外键级联移除）
  const clearMatch = pathname.match(/^\/api\/sources\/([^/]+)\/channels$/);
  if (clearMatch && method === 'DELETE') {
    return ok(res, svc.clearSource(decodeURIComponent(clearMatch[1])));
  }
  const srcMatch = pathname.match(/^\/api\/sources\/([^/]+)$/);
  if (srcMatch) {
    const key = decodeURIComponent(srcMatch[1]);
    if (method === 'PATCH') return ok(res, svc.updateSource(key, await readBody(req, 65536)));
    if (method === 'DELETE') { svc.removeSource(key); return ok(res, { deleted: key }); }
  }

  if (pathname === '/api/fetch' && method === 'POST') {
    const body = await readBody(req, 65536);
    return ok(res, await svc.fetchSources(body.keys));
  }

  /* ---- 自定义分组 ---- */
  if (pathname === '/api/groups' && method === 'GET') return ok(res, svc.listGroups());
  if (pathname === '/api/groups' && method === 'POST') {
    return ok(res, svc.createGroup((await readBody(req, 65536)).name));
  }
  if (pathname === '/api/groups/of-channel' && method === 'GET') {
    return ok(res, svc.groupsOfChannel(searchParams.get('channelId')));
  }
  // 全量成员归属映射（脱敏，供频道页高亮已加入分组的地址；只读/游客可访问）
  if (pathname === '/api/groups/members-map' && method === 'GET') {
    return ok(res, svc.membersMap());
  }
  if (pathname === '/api/groups/members' && method === 'POST') {
    const b = await readBody(req, 65536);
    return ok(res, svc.addGroupMembers(b.groupId, b.channelIds, b.categories));
  }
  if (pathname === '/api/groups/members' && method === 'DELETE') {
    const b = await readBody(req, 65536);
    return ok(res, svc.removeGroupMembers(b.groupId, b.channelIds));
  }
  // 组内成员分类：手动修改单条 / 一键按频道名自动归类
  const memberCatMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/category$/);
  if (memberCatMatch && method === 'PATCH') {
    const b = await readBody(req, 65536);
    return ok(res, svc.setMemberCategory(decodeURIComponent(memberCatMatch[1]), b.channelId, b.category));
  }
  const autoClassifyMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/auto-classify$/);
  if (autoClassifyMatch && method === 'POST') {
    return ok(res, svc.autoClassifyGroup(decodeURIComponent(autoClassifyMatch[1])));
  }
  // 订阅令牌策略：撤销/恢复、过期时间、最大拉取次数、重新生成令牌
  const tokenMatch = pathname.match(/^\/api\/groups\/([^/]+)\/token$/);
  if (tokenMatch && (method === 'PATCH' || method === 'POST')) {
    const gid = decodeURIComponent(tokenMatch[1]);
    const b = await readBody(req, 65536);
    return ok(res, svc.updateGroupToken(gid, b));
  }
  const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
  if (groupMatch) {
    const gid = decodeURIComponent(groupMatch[1]);
    if (method === 'GET') return ok(res, svc.getGroup(gid));
    if (method === 'PATCH') {
      const b = await readBody(req, 65536);
      if (b.subscriptionMode !== undefined) return ok(res, svc.setSubscriptionMode(gid, b.subscriptionMode));
      return ok(res, svc.renameGroup(gid, b.name));
    }
    if (method === 'DELETE') return ok(res, svc.deleteGroup(gid));
  }

  if (pathname === '/api/dict' && method === 'GET') {
    const d = await svc.getDict();
    return ok(res, {
      countries: d.countryList, categories: d.categoryList, regions: d.regionList,
      countryName: d.countryName, categoryName: d.categoryName, flag: d.flag
    });
  }

  throw new NotFound('接口不存在: ' + pathname);
}

/** 检测端口是否空闲：临时监听后立即关闭 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, config.host, () => probe.close(() => resolve(true)));
  });
}

/** 切换监听端口：关闭旧监听 → 绑新端口；失败时回退到旧端口 */
function switchPort(newPort) {
  const oldPort = config.port;
  const onError = (err) => {
    server.removeListener('error', onError);
    log.error('切换端口失败，回退', { port: newPort, error: err.message });
    config.port = oldPort;
    config.savePort(oldPort);
    try { server.listen(oldPort, config.host); } catch (e) {}
  };
  server.once('error', onError);
  config.port = newPort;
  server.close(() => {
    server.listen(newPort, config.host, () => {
      server.removeListener('error', onError);
      log.info('监听端口已切换', { from: oldPort, to: newPort });
    });
  });
}

const server = http.createServer(async (req, res) => {
  const rid = requestId();
  const started = Date.now();
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const isApi = url.pathname.startsWith('/api/');

  // CORS：显式来源，生产禁用通配符
  if (config.corsOrigin) {
    const origin = req.headers.origin;
    if (origin && origin === config.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  try {
    // 分组订阅：/sub/<token>?format=m3u|txt 与分组聚合节目单 /epg/<token>.xml —— 令牌即分享凭证
    const subMatch = !isApi && url.pathname.match(/^\/sub\/([A-Za-z0-9]+)$/);
    const epgXmlMatch = !isApi && url.pathname.match(/^\/epg\/([A-Za-z0-9]+)\.xml$/);
    if (epgXmlMatch && req.method === 'GET') {
      const sub = await svc.epgGroupXml(decodeURIComponent(epgXmlMatch[1]));
      res.writeHead(200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': 'inline; filename="' + encodeURIComponent(sub.filename) + '"',
        'Cache-Control': 'public, max-age=120'
      });
      res.end(sub.body);
    } else if (subMatch && req.method === 'GET') {
      const fmt = url.searchParams.get('format') === 'txt' ? 'txt' : 'm3u';
      const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const proto = (fwdProto === 'https' || fwdProto === 'http') ? fwdProto : (req.socket && req.socket.encrypted ? 'https' : 'http');
      const host = req.headers.host || (config.host + ':' + config.port);
      const sub = await svc.subscriptionByToken(decodeURIComponent(subMatch[1]), fmt, proto + '://' + host);
      res.writeHead(200, {
        'Content-Type': sub.contentType,
        'Content-Disposition': 'inline; filename="' + encodeURIComponent(sub.filename) + '"',
        'Cache-Control': 'no-store'
      });
      res.end(sub.body);
    } else if (isApi) await handleApi(req, res, url, rid);
    else serveStatic(req, res, url.pathname);
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : null;
    const { status: st, body } = serialize(err, rid);
    const code = status || st;
    if (!res.headersSent) json(res, code, body);
    else res.end();
    log.error('请求失败', { requestId: rid, method: req.method, path: url.pathname, status: code, error: err.message });
  } finally {
    if (isApi) log.info('API', { requestId: rid, method: req.method, path: url.pathname, ms: Date.now() - started });
  }
});

server.requestTimeout = 120000;
server.headersTimeout = 125000;

function shutdown(signal) {
  log.info('收到停机信号', { signal });
  server.close(() => {
    db.close();
    log.info('已优雅停机');
    process.exit(0);
  });
  setTimeout(() => { log.warn('强制退出'); process.exit(1); }, 8000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// 兜底：流读取取消/中止等异步异常只记录日志，不让整个服务退出
process.on('unhandledRejection', (err) => { log.error('未处理的异步异常', { error: err && err.message || String(err) }); });

svc.ensureSeed();
server.listen(config.port, config.host, () => {
  log.info('服务已启动', { url: `http://${config.host}:${config.port}`, node: process.version, db: config.dbPath });
  if (config.nodeEnv === 'production' && !config.corsOrigin) log.warn('生产环境建议设置 CORS_ORIGIN');
  svc.startScheduler();
});
