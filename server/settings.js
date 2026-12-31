'use strict';
/**
 * 通用可持久化设置（data/settings.json）。
 * 与 port.txt 分开：这里放 EPG 源、定时检测等结构化配置。
 * 读失败一律回退默认值，绝不因配置文件损坏导致服务起不来。
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

// 设置文件与数据库一一对应：<数据库名>.settings.json
// 这样测试库（独立 DB_PATH）不会污染正式库的设置（管理口令、EPG 源等）。
const DB_BASE = path.basename(config.dbPath).replace(/\.[^.]+$/, '');
const DIR = path.dirname(config.dbPath);
const FILE = path.join(DIR, DB_BASE + '.settings.json');
// 旧版统一放在 data/settings.json，首次运行时自动迁移
const LEGACY_FILE = path.join(DIR, 'settings.json');

const DEFAULTS = {
  epg: {
    url: '',          // 全局兜底 XMLTV 源地址（http/https，支持 .gz）；来源自带 EPG 未命中时使用
    enabled: true,    // 是否启用 EPG（控制前端展示与定时刷新；接口可随时手动查询）
    intervalMin: 360, // 自动刷新间隔（分钟）
    useSource: true   // 是否优先使用来源自带 x-tvg-url（或来源手动指定）的 EPG
  },
  autoProbe: {
    enabled: false,   // 是否开启定时检测
    intervalMin: 720, // 检测间隔（分钟）
    scope: 'all',     // all | ok（只复测可用）| unknown（只复测未检测）
    startAt: ''       // 预留：HH:mm 定点执行（空=按间隔）
  },
  proxy: {
    enabled: false,   // 是否启用全局网络代理
    url: '',          // http://host:port 或 http://user:pass@host:port（来源可单独覆盖）
    noProxy: ''       // 绕过代理的域名列表，逗号分隔（支持 *.domain）
  },
  playback: {
    userAgent: ''     // 回源默认 User-Agent（留空用 Node 默认；来源/频道可单独覆盖）
  },
  security: {
    enabled: false,      // 是否启用管理口令
    passwordHash: '',    // scrypt 哈希（绝不存明文）
    salt: '',
    readTokens: []       // 只读令牌列表：{name,token,createdAt,expiresAt,lastUsedAt}
  }
};

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function load() {
  const out = clone(DEFAULTS);
  // 旧版设置文件迁移：仅在新文件不存在且旧文件存在时复制一次
  if (!fs.existsSync(FILE) && fs.existsSync(LEGACY_FILE)) {
    try { fs.copyFileSync(LEGACY_FILE, FILE); } catch (e) { /* 忽略 */ }
  }
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      if (obj.epg && typeof obj.epg === 'object') Object.assign(out.epg, obj.epg);
      if (obj.autoProbe && typeof obj.autoProbe === 'object') Object.assign(out.autoProbe, obj.autoProbe);
      if (obj.proxy && typeof obj.proxy === 'object') Object.assign(out.proxy, obj.proxy);
      if (obj.playback && typeof obj.playback === 'object') Object.assign(out.playback, obj.playback);
      if (obj.security && typeof obj.security === 'object') Object.assign(out.security, obj.security);
    }
  } catch (e) { /* 文件不存在或损坏：用默认值 */ }
  return out;
}

function save(next) {
  const cur = load();
  if (next && next.epg && typeof next.epg === 'object') Object.assign(cur.epg, next.epg);
  if (next && next.autoProbe && typeof next.autoProbe === 'object') Object.assign(cur.autoProbe, next.autoProbe);
  if (next && next.proxy && typeof next.proxy === 'object') Object.assign(cur.proxy, next.proxy);
  if (next && next.playback && typeof next.playback === 'object') Object.assign(cur.playback, next.playback);
  if (next && next.security && typeof next.security === 'object') Object.assign(cur.security, next.security);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
  return cur;
}

module.exports = { load, save, DEFAULTS, FILE };
