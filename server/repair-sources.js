'use strict';
/**
 * 一次性修复脚本：重新归集指定来源，借修复后的跨来源合并逻辑，
 * 把被后续镜像来源抹掉 sources 标记的频道恢复（如 vbskycn）。
 * 用法：node server/repair-sources.js vbskycn hackstools
 */
const config = require('./config');
const db = require('./db');
const svc = require('./services');

(async () => {
  const keys = process.argv.slice(2);
  if (!keys.length) { console.error('用法：node server/repair-sources.js <来源key...>'); process.exit(2); }
  for (const key of keys) {
    const src = db.db.prepare('SELECT * FROM sources WHERE key=?').get(key);
    if (!src) { console.log('跳过：来源不存在 ' + key); continue; }
    const r = await svc.fetchSources([key]);
    const one = r.results && r.results[0];
    console.log(key + ':', one && one.ok ? ('成功 added=' + one.added + ' merged=' + one.merged) : ('失败 ' + (one && one.error)));
  }
  db.close();
})().catch((e) => { console.error('修复失败', e); process.exit(1); });
