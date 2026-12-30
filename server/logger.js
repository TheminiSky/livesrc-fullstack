'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel] || 20;

// 日志同时落盘到 data/server.log，便于无窗口启动时排查问题。
// 以 config.dbPath 所在目录为准（默认 data/），跟随 DB_PATH 走。
const logFile = path.join(path.dirname(config.dbPath), 'server.log');
let fileOk = true;
function appendFile(line) {
  if (!fileOk) return;
  try { fs.appendFileSync(logFile, line + '\n', 'utf8'); }
  catch (e) { fileOk = false; /* 日志写失败不影响服务运行 */ }
}

function emit(level, msg, meta) {
  if ((LEVELS[level] || 20) < threshold) return;
  const rec = { ts: new Date().toISOString(), level, msg };
  if (meta && typeof meta === 'object') {
    for (const k of Object.keys(meta)) {
      const v = meta[k];
      // 绝不记录敏感字段
      if (/pass|token|secret|authorization|cookie/i.test(k)) continue;
      rec[k] = v;
    }
  }
  const line = JSON.stringify(rec);
  process.stdout.write(line + '\n');
  appendFile(line);
}

module.exports = {
  debug: (m, x) => emit('debug', m, x),
  info: (m, x) => emit('info', m, x),
  warn: (m, x) => emit('warn', m, x),
  error: (m, x) => emit('error', m, x),
  logFile
};
