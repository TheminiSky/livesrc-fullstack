'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');

/** 网页端保存的端口（data/port.txt，纯数字）；环境变量 PORT 优先 */
function savedPort() {
  try {
    const f = path.join(ROOT, 'data', 'port.txt');
    const raw = fs.readFileSync(f, 'utf8').trim();
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  } catch (e) { /* 文件不存在或内容非法：用默认端口 */ }
  return 8787;
}
function savePort(port) {
  const dir = path.join(ROOT, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'port.txt'), String(port), 'utf8');
}

function intEnv(name, dflt, lo, hi) {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    throw new Error(`${name} 必须是 ${lo}-${hi} 之间的整数，收到: ${raw}`);
  }
  return n;
}
function boolEnv(name, dflt) {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  return /^(1|true|yes|on)$/i.test(String(raw));
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: intEnv('PORT', savedPort(), 1, 65535),
  host: process.env.HOST || '127.0.0.1',
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'livesrc.db'),
  // 自动归集
  autoFetch: boolEnv('AUTO_FETCH', true),
  fetchIntervalMin: intEnv('FETCH_INTERVAL_MIN', 180, 5, 10080),
  fetchOnStart: boolEnv('FETCH_ON_START', true),
  fetchTimeoutMs: intEnv('FETCH_TIMEOUT_MS', 30000, 5000, 120000),
  // 探测（低内存设备建议 PROBE_CONCURRENCY=2）
  probeTimeoutMs: intEnv('PROBE_TIMEOUT_MS', 12000, 1000, 60000),
  probeConcurrency: intEnv('PROBE_CONCURRENCY', 3, 1, 50),
  // SQLite 页缓存（KB，负数传给 PRAGMA cache_size；低内存设备可降至 512）
  sqliteCacheKb: intEnv('SQLITE_CACHE_KB', 2048, 512, 16384),
  // EPG XML 大小上限（单个 XMLTV 文件上限，来源自带 EPG 与全局 EPG 共用）
  epgMaxBytes: intEnv('EPG_MAX_BYTES', 8 * 1024 * 1024, 1024 * 1024, 30 * 1024 * 1024),
  // 内存中最多同时常驻的 EPG 份数（LRU 淘汰）：标准版默认 5，低内存版通过 EPG_CACHE_SLOTS=1 限制为 1
  epgCacheSlots: intEnv('EPG_CACHE_SLOTS', 5, 1, 20),
  // 分组订阅聚合 EPG（/epg/<token>.xml）单次输出字节上限，防止大分组撑爆内存
  epgGroupMaxBytes: intEnv('EPG_GROUP_MAX_BYTES', 4 * 1024 * 1024, 512 * 1024, 32 * 1024 * 1024),
  // 功能裁剪开关：标准版默认全开；低内存版通过构建期 ENV 关闭以省内存
  features: {
    epg: boolEnv('FEATURE_EPG', true),
    speed: boolEnv('FEATURE_SPEED', true),
    autoProbe: boolEnv('FEATURE_AUTO_PROBE', true)
  },
  // 画质探测上限（低内存版收紧条数、并发、读取字节与缓存容量）
  channelInfoMaxItems: intEnv('CHANNEL_INFO_MAX_ITEMS', 20, 1, 20),
  channelInfoConcurrency: intEnv('CHANNEL_INFO_CONCURRENCY', 6, 1, 6),
  playlistMaxBytes: intEnv('PLAYLIST_MAX_BYTES', 1024 * 1024, 256 * 1024, 2 * 1024 * 1024),
  probeMaxBytes: intEnv('PROBE_MAX_BYTES', 512 * 1024, 64 * 1024, 1024 * 1024),
  spsMaxBytes: intEnv('SPS_MAX_BYTES', 2 * 1024 * 1024, 128 * 1024, 2 * 1024 * 1024),
  probeCacheMax: intEnv('PROBE_CACHE_MAX', 200, 10, 1000),
  // 同源流代理（绕过源站 Referer 防盗链）：仅用于连接上游的超时，长流由客户端断开驱动
  streamConnectTimeoutMs: intEnv('STREAM_CONNECT_TIMEOUT_MS', 15000, 1000, 120000),
  streamEnabled: boolEnv('STREAM_PROXY_ENABLED', true),
  // 组播转单播：加入组播组使用的本机网卡 IPv4（留空自动选第一个非回环网卡）
  multicastIface: process.env.MULTICAST_IFACE || '',
  // 网络出口代理（设置里的「网络代理」优先；留空时回退环境变量）
  proxyUrl: process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
  noProxy: process.env.NO_PROXY || '',
  // H.265/HEVC 转码：检测到本机 ffmpeg 且有 H.264 编码器时自动启用
  streamTranscodeEnabled: boolEnv('STREAM_TRANSCODE_ENABLED', true),
  // 安全
  corsOrigin: process.env.CORS_ORIGIN || '', // 显式来源；生产建议设置
  // Docker 端口映射下，宿主机访问 127.0.0.1:PORT 时容器看到的源 IP 是网桥网关（默认 172.17.0.1），
  // 首次设置管理口令需将其视为本机；仅精确匹配网关 IP，不信任整个容器网段。
  trustedLocalIps: String(process.env.TRUSTED_LOCAL_IPS || '172.17.0.1')
    .split(',').map((s) => s.trim()).filter(Boolean),
  maxImportBytes: intEnv('MAX_IMPORT_BYTES', 2 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  // 日志
  logLevel: process.env.LOG_LEVEL || 'info'
};

// 启动时集中校验：数据库目录可写
const dir = path.dirname(config.dbPath);
try {
  fs.mkdirSync(dir, { recursive: true });
  fs.accessSync(dir, fs.constants.W_OK);
} catch (e) {
  throw new Error(`数据库目录不可写: ${dir} (${e.message})`);
}

config.savePort = savePort;
config.savedPort = savedPort;

module.exports = config;
