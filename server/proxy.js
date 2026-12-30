'use strict';
/**
 * 零依赖 HTTP/HTTPS 代理出口层。
 *
 * 用途：部分来源/EPG/流地址无法在本机直连，需要经代理（如局域网 Clash、HTTP 代理）拉取。
 * - http://  目标：向代理发送绝对 URI 请求（GET http://host/path HTTP/1.1）
 * - https:// 目标：先 CONNECT host:port 建隧道，再在隧道内 TLS 握手发送 HTTP 请求
 * - 返回标准 WHATWG Response，与原生 fetch 的调用方完全兼容（body.getReader / arrayBuffer / headers）
 * - 无代理命中时直接透传原生 fetch，零额外开销
 */
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const { Readable } = require('stream');
const { BadRequest } = require('./errors');

const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT = 15000;
const MAX_UA_LEN = 512;

/** UA 边界校验：限制长度、禁止 CR/LF 与控制字符，防止 HTTP 头注入 */
function sanitizeUA(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s || s.length > MAX_UA_LEN || /[\r\n\0-\x1f\x7f]/.test(s)) return '';
  return s;
}

/** 目标 UA：显式值优先，否则回退全局默认 User-Agent（空串表示不覆盖） */
function effectiveUA(explicit) {
  const ua = sanitizeUA(explicit);
  if (ua) return ua;
  try { return sanitizeUA(require('./settings').load().playback.userAgent); } catch (e) { return ''; }
}
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length'
]);

/** 解析并校验代理地址：仅支持 http/https（SOCKS 需专用客户端，明确拒绝） */
function parseProxy(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch (e) { throw new BadRequest('代理地址格式无效：' + s); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BadRequest('仅支持 http:// 或 https:// 代理，不支持 ' + u.protocol);
  }
  if (!u.hostname || !u.port) throw new BadRequest('代理地址必须包含主机和端口，例如 http://127.0.0.1:7890');
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequest('代理端口无效');
  return {
    protocol: u.protocol,
    hostname: u.hostname,
    port,
    auth: u.username
      ? 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64')
      : ''
  };
}

/** NO_PROXY 匹配：支持 *、.example.com、*.example.com、example.com、example.com:port */
function matchNoProxy(hostname, port, noProxy) {
  const raw = String(noProxy || '').trim();
  if (!raw) return false;
  const host = String(hostname || '').toLowerCase();
  const hp = host + ':' + port;
  for (const part of raw.split(/[\s,;]+/)) {
    if (!part) continue;
    const rule = part.toLowerCase();
    if (rule === '*') return true;
    if (rule === hp || rule === host) return true;
    if (rule.startsWith('*.')) {
      const base = rule.slice(2);
      if (host === base || host.endsWith('.' + base)) return true;
    } else if (rule.startsWith('.')) {
      const base = rule.slice(1);
      if (host === base || host.endsWith('.' + base)) return true;
    } else if (rule.includes(':')) {
      // 带端口的规则已在上面按 hp 精确匹配
      continue;
    }
  }
  return false;
}

/** 从设置/环境变量决定该目标应使用的代理，返回 null 表示直连 */
function resolveProxy(targetUrl, opts) {
  opts = opts || {};
  const target = new URL(String(targetUrl));
  const envProxy = (target.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy)) || '';
  let settings = {};
  try { settings = require('./settings').load().proxy || {}; } catch (e) {}
  const useSettings = !!(settings.enabled && settings.url);
  let chosen, noProxy;
  if (opts.proxy !== undefined) {
    // 来源级代理（或显式 proxy:'' 强制直连）：不受全局 NO_PROXY 环境变量影响
    chosen = opts.proxy;
    noProxy = opts.noProxy || '';
  } else if (useSettings) {
    chosen = settings.url;
    noProxy = opts.noProxy !== undefined ? opts.noProxy : (settings.noProxy || '');
  } else {
    chosen = envProxy;
    noProxy = opts.noProxy !== undefined ? opts.noProxy : (process.env.NO_PROXY || process.env.no_proxy || '');
  }
  const p = parseProxy(chosen);
  if (!p) return null;
  if (matchNoProxy(target.hostname, target.port || (target.protocol === 'https:' ? 443 : 80), noProxy)) return null;
  return p;
}

/** 与代理建立 CONNECT 隧道（HTTPS 目标） */
function connectTunnel(p, target, signal) {
  return new Promise((resolve, reject) => {
    const port = target.port || 443;
    const req = (p.protocol === 'https:' ? https : http).request({
      host: p.hostname, port: p.port, method: 'CONNECT',
      path: target.hostname + ':' + port,
      headers: p.auth ? { 'Proxy-Authorization': p.auth } : {},
      agent: false
    });
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    const timer = setTimeout(() => { req.destroy(); fail(new Error('代理连接超时')); }, CONNECT_TIMEOUT);
    req.on('connect', (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        return fail(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode + (res.statusCode === 407 ? '（代理认证失败）' : '')));
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      tlsSocket.once('secureConnect', () => { settled = true; resolve(tlsSocket); });
      tlsSocket.once('error', fail);
    });
    req.on('error', (e) => { clearTimeout(timer); fail(e); });
    if (signal) {
      if (signal.aborted) { req.destroy(); return fail(new Error('请求已取消')); }
      signal.addEventListener('abort', () => { req.destroy(); fail(new Error('请求已取消')); }, { once: true });
    }
    req.end();
  });
}

function toWebResponse(res, signal, finalUrl) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v == null || HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) v.forEach((x) => { try { headers.append(k, x); } catch (e) {} });
    else { try { headers.set(k, v); } catch (e) {} }
  }
  const enc = String(res.headers['content-encoding'] || '').toLowerCase();
  let stream = res;
  if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
  else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
  else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
  headers.delete('content-encoding');
  if (signal) {
    const abort = () => { res.destroy(); if (stream !== res) stream.destroy(); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const status = res.statusCode || 200;
  const body = (status === 204 || status === 304) ? null : Readable.toWeb(stream);
  const out = new Response(body, { status, statusText: res.statusMessage || '', headers });
  // 与原生 fetch 对齐：暴露重定向后的最终 URL，供 m3u8 相对地址解析
  try { Object.defineProperty(out, 'url', { value: finalUrl || '', configurable: true }); } catch (e) {}
  return out;
}

/** 经代理发单次请求（不跟随重定向） */
async function proxyRequestOnce(p, target, opts, redirects) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = {};
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (v != null) headers[k] = String(v);
    }
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) headers.Host = target.host;
  if (p.auth) headers['Proxy-Authorization'] = p.auth;

  let socket = null;
  let isTunnel = false;
  if (target.protocol === 'https:') {
    socket = await connectTunnel(p, target, opts.signal);
    isTunnel = true;
  }

  return new Promise((resolve, reject) => {
    const reqOptions = {
      host: isTunnel ? target.hostname : p.hostname,
      port: isTunnel ? (target.port || 443) : p.port,
      method,
      path: isTunnel ? (target.pathname + target.search) : target.href,
      headers,
      agent: false
    };
    // Node 的 http.request 在 agent:false 时会忽略顶层 createConnection，隧道场景需自定义 Agent
    if (isTunnel) {
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => socket;
      reqOptions.agent = agent;
    }

    const transport = !isTunnel && p.protocol === 'https:' ? https : http;
    const req = transport.request(reqOptions, (res) => {
      clearTimeout(timer);
      const loc = res.headers.location;
      if (loc && [301, 302, 303, 307, 308].includes(res.statusCode)
          && (opts.redirect || 'follow') !== 'manual') {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new Error('代理请求重定向次数过多'));
        let nextUrl;
        try { nextUrl = new URL(loc, target.href).href; } catch (e) { return reject(new Error('代理返回无效重定向地址')); }
        return resolve(proxyFetch(nextUrl, { ...opts, method: res.statusCode === 303 ? 'GET' : method }, redirects + 1));
      }
      try { resolve(toWebResponse(res, opts.signal, target.href)); } catch (e) { reject(e); }
    });
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };
    const timer = setTimeout(() => { req.destroy(); fail(new Error('代理请求超时')); }, CONNECT_TIMEOUT);
    req.on('error', fail);
    if (opts.signal) {
      if (opts.signal.aborted) { req.destroy(); return fail(new Error('请求已取消')); }
      opts.signal.addEventListener('abort', () => { req.destroy(); fail(new Error('请求已取消')); }, { once: true });
    }
    // 请求体（一般为 GET/HEAD；POST 也支持）
    if (opts.body != null) {
      if (Buffer.isBuffer(opts.body) || typeof opts.body === 'string') req.write(opts.body);
      else if (opts.body && typeof opts.body[Symbol.asyncIterator] === 'function') {
        Readable.fromWeb(opts.body).pipe(req);
      } else req.write(String(opts.body));
    }
    req.end();
  });
}

/**
 * 带代理支持的 fetch。参数与原生 fetch 一致，并额外支持：
 * opts.proxy: 显式代理地址（'' 表示强制直连）；opts.noProxy: 绕过列表
 */
async function proxyFetch(input, opts, redirects) {
  opts = opts || {};
  redirects = redirects || 0;
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const p = resolveProxy(url, opts);
  if (!p) return globalThis.fetch(input, opts);
  let target;
  try { target = new URL(url); } catch (e) { throw new BadRequest('目标地址无效：' + url); }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new BadRequest('仅支持 http/https 目标通过代理访问');
  }
  return proxyRequestOnce(p, target, opts, redirects);
}

/** 代理连通性测试：经指定代理请求测试地址，返回状态与耗时 */
async function testProxy(proxyUrl, testUrl, noProxy) {
  const p = parseProxy(proxyUrl);
  if (!p) throw new BadRequest('请先填写代理地址');
  const url = String(testUrl || 'https://www.baidu.com').trim();
  if (!/^https?:\/\//i.test(url)) throw new BadRequest('测试地址必须以 http:// 或 https:// 开头');
  const t0 = Date.now();
  let res;
  try {
    res = await proxyFetch(url, {
      proxy: proxyUrl, noProxy: '', signal: AbortSignal.timeout(12000)
    });
  } catch (e) {
    throw new BadRequest('代理连接失败：' + (e && e.message || '未知错误')
      + '（请确认代理软件已启动、端口正确，且支持 HTTP/HTTPS 代理）');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    ok: res.ok, status: res.status, bytes: buf.length, ms: Date.now() - t0,
    via: p.hostname + ':' + p.port, target: url,
    note: res.status === 403 ? '代理已连通，但目标站点/CDN 拒绝了访问（403）' : ''
  };
}

module.exports = { parseProxy, matchNoProxy, resolveProxy, proxyFetch, testProxy, sanitizeUA, effectiveUA };
