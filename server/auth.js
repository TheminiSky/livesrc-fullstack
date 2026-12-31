'use strict';
/**
 * 访问控制模块（管理口令 + 只读令牌）。
 *
 * 设计要点：
 * - 管理口令只存 scrypt 哈希与盐，绝不存明文；口令错误时也走一次哈希比对，避免时序差异泄露。
 * - 登录成功下发 httpOnly 会话 Cookie（ls_auth），前端拿不到明文会话令牌。
 * - 只读令牌用于"给外部人看列表但不许改"，可设置有效期。
 * - 令牌一律不写入 URL query；外部只读访问用 URL hash（#key=xxx），前端读取后放进 sessionStorage 并通过请求头发送。
 * - 订阅地址（/sub/<分组token>）自带凭证，不受本模块限制，保持播放器可直接拉取。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const config = require('./config');
const log = require('./logger');

const SESSION_TTL = 8 * 60 * 60 * 1000;   // 会话有效期 8 小时（滑动续期）
const READ_TOKEN_BYTES = 24;

/* ---------------- 密码哈希 ---------------- */

function makeSalt() { return crypto.randomBytes(16).toString('hex'); }

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt || ''), 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}

/** 定长字符串比较，避免时序侧信道 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  if (x.length !== y.length) {
    // 长度不同也要走一次比较，保持耗时接近
    crypto.timingSafeEqual(x, x);
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

/* ---------------- 配置读取 ---------------- */

function cfg() {
  const s = settings.load();
  return s.security || {};
}

function isEnabled() { return !!(cfg().enabled && cfg().passwordHash); }

/* ---------------- 会话 ---------------- */
// token -> { createdAt, expiresAt, ip }
// 会话持久化到 data/sessions.json：服务重启后无需重新登录。
// 文件里只存 token 的 sha256 哈希，明文 token 仅存在于客户端 Cookie。
const SESSION_FILE = path.join(path.dirname(config.dbPath),
  path.basename(config.dbPath).replace(/\.[^.]+$/, '') + '.sessions.json');
let sessions = loadSessions();

function hashToken(t) {
  return crypto.createHash('sha256').update(String(t)).digest('hex');
}

function loadSessions() {
  try {
    const obj = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    const map = new Map();
    const now = Date.now();
    (Array.isArray(obj) ? obj : []).forEach((s) => {
      if (!s || !s.hash) return;
      if (s.expiresAt && now > s.expiresAt) return;
      map.set(s.hash, { createdAt: s.createdAt || now, expiresAt: s.expiresAt || now + SESSION_TTL, ip: s.ip || '' });
    });
    return map;
  } catch (e) { return new Map(); }
}

function saveSessions() {
  try {
    const arr = Array.from(sessions.entries()).map(([hash, s]) => ({
      hash, createdAt: s.createdAt, expiresAt: s.expiresAt, ip: s.ip
    }));
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(arr), 'utf8');
  } catch (e) { /* 写失败不影响鉴权（仅导致重启后需重新登录） */ }
}

function createSession(ip) {
  const token = crypto.randomBytes(READ_TOKEN_BYTES).toString('hex');
  const now = Date.now();
  sessions.set(hashToken(token), { createdAt: now, expiresAt: now + SESSION_TTL, ip: ip || '' });
  saveSessions();
  return token;
}

function sessionValid(token) {
  if (!token) return false;
  const key = hashToken(token);
  const s = sessions.get(key);
  if (!s) return false;
  const now = Date.now();
  if (now > s.expiresAt) { sessions.delete(key); saveSessions(); return false; }
  s.expiresAt = now + SESSION_TTL; // 滑动续期
  return true;
}

function dropSession(token) {
  if (!token) return;
  if (sessions.delete(hashToken(token))) saveSessions();
}

function sessionCount() { return sessions.size; }

/* ---------------- 只读令牌 ---------------- */

function listReadTokens() {
  const c = cfg();
  const arr = Array.isArray(c.readTokens) ? c.readTokens : [];
  return arr.map((t) => ({
    name: t.name,
    token: t.token,           // 只读令牌本身即凭证，需要展示给用户复制
    createdAt: t.createdAt || 0,
    expiresAt: t.expiresAt || 0,
    lastUsedAt: t.lastUsedAt || 0,
    expired: !!(t.expiresAt && Date.now() > t.expiresAt)
  }));
}

function createReadToken(name, expiresAt) {
  const c = cfg();
  const arr = Array.isArray(c.readTokens) ? c.readTokens.slice() : [];
  const token = crypto.randomBytes(READ_TOKEN_BYTES).toString('hex');
  arr.push({
    name: String(name || '只读分享').slice(0, 40),
    token,
    createdAt: Date.now(),
    expiresAt: Number(expiresAt) || 0,
    lastUsedAt: 0
  });
  settings.save({ security: { readTokens: arr } });
  log.info('已创建只读令牌', { name: arr[arr.length - 1].name });
  return arr[arr.length - 1];
}

function deleteReadToken(token) {
  const c = cfg();
  const arr = Array.isArray(c.readTokens) ? c.readTokens.slice() : [];
  const idx = arr.findIndex((t) => t.token === token);
  if (idx < 0) return false;
  arr.splice(idx, 1);
  settings.save({ security: { readTokens: arr } });
  return true;
}

function touchReadToken(token) {
  const c = cfg();
  const arr = Array.isArray(c.readTokens) ? c.readTokens.slice() : [];
  const t = arr.find((x) => x.token === token);
  if (!t) return false;
  if (t.expiresAt && Date.now() > t.expiresAt) return false;
  const now = Date.now();
  // 节流：60 秒内不重复写盘，避免高频只读请求拖慢响应
  if (!t.lastUsedAt || now - t.lastUsedAt > 60000) {
    t.lastUsedAt = now;
    settings.save({ security: { readTokens: arr } });
  }
  return true;
}

/** 校验只读令牌是否有效（有效则顺带记录使用时间） */
function readTokenValid(token) {
  if (!token) return false;
  const c = cfg();
  const arr = Array.isArray(c.readTokens) ? c.readTokens : [];
  const t = arr.find((x) => x.token === token);
  if (!t) return false;
  if (t.expiresAt && Date.now() > t.expiresAt) return false;
  touchReadToken(token);
  return true;
}

/* ---------------- 口令设置 ---------------- */

/**
 * 设置或更换管理口令。
 * 未设置过口令时，允许从本机（127.0.0.1 / ::1）直接设置；已设置则必须已登录。
 */
function setPassword(password, opts) {
  const pw = String(password || '');
  if (pw.length < 6) throw new Error('管理口令至少 6 位');
  if (pw.length > 128) throw new Error('管理口令过长');
  const c = cfg();
  const already = !!(c.enabled && c.passwordHash);
  if (already && !(opts && opts.authed)) throw new Error('已启用管理口令，请先登录后再修改');
  if (!already && !(opts && opts.local)) throw new Error('首次设置管理口令只能在服务器本机进行');
  const salt = makeSalt();
  const hash = hashPassword(pw, salt);
  settings.save({ security: { enabled: true, passwordHash: hash, salt } });
  // 改口令后使所有旧会话失效
  sessions.clear();
  log.info('管理口令已设置', { already });
  return { enabled: true };
}

function clearPassword(opts) {
  const c = cfg();
  if (!c.enabled) return { enabled: false };
  if (!(opts && opts.authed)) throw new Error('关闭管理口令需要先登录');
  settings.save({ security: { enabled: false, passwordHash: '', salt: '' } });
  sessions.clear();
  log.info('管理口令已关闭');
  return { enabled: false };
}

/** 校验口令，成功返回会话令牌 */
function login(password, ip) {
  const c = cfg();
  if (!c.enabled || !c.passwordHash) return { enabled: false, token: null };
  const calc = hashPassword(password, c.salt);
  if (!safeEqual(calc, c.passwordHash)) {
    log.warn('管理口令登录失败', { ip: ip || '' });
    return { enabled: true, token: null };
  }
  const token = createSession(ip);
  log.info('管理口令登录成功', { ip: ip || '' });
  return { enabled: true, token };
}

function logout(token) { dropSession(token); }

/** 是否本机请求（含 Docker 端口映射时的网桥网关，不含普通容器网段） */
function isLocal(ip) {
  if (!ip) return false;
  const s = String(ip).replace(/^::ffff:/, '');
  if (s === '127.0.0.1' || s === '::1' || s.startsWith('127.')) return true;
  return config.trustedLocalIps.indexOf(s) >= 0;
}

module.exports = {
  isEnabled, isLocal,
  login, logout, sessionValid, sessionCount,
  setPassword, clearPassword,
  listReadTokens, createReadToken, deleteReadToken, readTokenValid,
  hashPassword, makeSalt
};
