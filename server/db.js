'use strict';
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const log = require('./logger');
const core = require('./lib/core');

/** 名称自然排序：数字按数值（CCTV1 < CCTV2 < CCTV10），字母/中文按读音顺序 */
const nameCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
function naturalCompare(a, b) {
  return nameCollator.compare(String(a || ''), String(b || ''));
}

// 用 let + 惰性 getter：恢复备份时替换连接，外部 db.db 与内部函数都能自动指向新连接
let db = new DatabaseSync(config.dbPath);
function applyPragma(conn) {
  conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec('PRAGMA foreign_keys = ON;');
  conn.exec('PRAGMA busy_timeout = 5000;');
  // 低内存优化：限制页缓存、避免大排序常驻内存、禁止整库 mmap 计入 RSS
  conn.exec(`PRAGMA cache_size = -${config.sqliteCacheKb};`);
  conn.exec('PRAGMA temp_store = FILE;');
  conn.exec('PRAGMA mmap_size = 0;');
}
applyPragma(db);

// 迁移：幂等建表
db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  builtin INTEGER NOT NULL DEFAULT 0,
  permission TEXT,
  license TEXT,
  note TEXT,
  proxy TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  last_fetch_at INTEGER,
  last_count INTEGER DEFAULT 0,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  norm_url TEXT NOT NULL,
  data TEXT NOT NULL,          -- 完整记录 JSON（含备用地址、别名、标签等）
  status TEXT NOT NULL DEFAULT 'unknown',
  status_code INTEGER,
  status_at INTEGER,
  country TEXT,
  cn_group TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER,
  last_seen INTEGER
);
CREATE INDEX IF NOT EXISTS idx_channels_status ON channels(status);
CREATE INDEX IF NOT EXISTS idx_channels_country ON channels(country);
CREATE INDEX IF NOT EXISTS idx_channels_group ON channels(cn_group);
CREATE INDEX IF NOT EXISTS idx_channels_fav ON channels(favorite);
CREATE INDEX IF NOT EXISTS idx_channels_seen ON channels(last_seen);
CREATE TABLE IF NOT EXISTS fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL,
  added INTEGER DEFAULT 0,
  merged INTEGER DEFAULT 0,
  removed INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  ok INTEGER DEFAULT 1,
  message TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fetchlogs_time ON fetch_logs(created_at);
-- 自定义分组：用户手动建立的频道分组，可生成订阅地址
CREATE TABLE IF NOT EXISTS channel_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,      -- 订阅地址用的随机令牌
  created_at INTEGER NOT NULL,
  token_enabled INTEGER NOT NULL DEFAULT 1,   -- 0 = 令牌已撤销
  token_expires_at INTEGER NOT NULL DEFAULT 0,-- 0 = 不过期；否则为到期时间戳
  token_max_hits INTEGER NOT NULL DEFAULT 0,   -- 0 = 不限次数；否则为最大拉取次数
  token_hits INTEGER NOT NULL DEFAULT 0,       -- 已拉取次数
  subscription_mode TEXT NOT NULL DEFAULT 'proxy' -- proxy | direct | hybrid
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, channel_id),
  FOREIGN KEY (group_id) REFERENCES channel_groups(id) ON DELETE CASCADE,
  FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_group_members_group ON group_members(group_id);
`);

function getMeta(key, dflt) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return row ? row.value : dflt;
}
function setMeta(key, value) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

/**
 * 幂等迁移：为老库补齐新增列（SQLite 不支持 ADD COLUMN IF NOT EXISTS，
 * 这里先读 PRAGMA table_info 判断，缺哪个补哪个）。
 */
function migrateColumns() {
  const added = [];
  const cols = db.prepare('PRAGMA table_info(channel_groups)').all().map((r) => r.name);
  const wanted = [
    ['token_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['token_expires_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['token_max_hits', 'INTEGER NOT NULL DEFAULT 0'],
    ['token_hits', 'INTEGER NOT NULL DEFAULT 0']
  ];
  wanted.forEach(([name, decl]) => {
    if (cols.indexOf(name) < 0) {
      db.exec('ALTER TABLE channel_groups ADD COLUMN ' + name + ' ' + decl);
      added.push(name);
    }
  });
  if (added.length) log.info('分组令牌字段迁移完成', { added });

  // 分组成员分类（组内分类：央视频道 / 卫视频道 / 其他频道，或用户自定义）
  const mCols = db.prepare('PRAGMA table_info(group_members)').all().map((r) => r.name);
  if (mCols.indexOf('category') < 0) {
    db.exec("ALTER TABLE group_members ADD COLUMN category TEXT NOT NULL DEFAULT ''");
    added.push('group_members.category');
    // 老库已有成员按频道名自动补上默认分类，保证订阅 group-title 立即可用
    const rows = db.prepare(`SELECT m.group_id, m.channel_id, c.name FROM group_members m
      LEFT JOIN channels c ON c.id=m.channel_id`).all();
    const upd = db.prepare('UPDATE group_members SET category=? WHERE group_id=? AND channel_id=?');
    const run = db.prepare('BEGIN'), commit = db.prepare('COMMIT');
    run.run();
    try {
      rows.forEach((r) => upd.run(core.autoGroupName(r.name || ''), r.group_id, r.channel_id));
      commit.run();
    } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  }
  // 来源级专用代理（留空表示跟随全局代理）
  const sCols = db.prepare('PRAGMA table_info(sources)').all().map((r) => r.name);
  if (sCols.indexOf('proxy') < 0) {
    db.exec("ALTER TABLE sources ADD COLUMN proxy TEXT NOT NULL DEFAULT ''");
    added.push('sources.proxy');
  }
  if (sCols.indexOf('ua') < 0) {
    db.exec("ALTER TABLE sources ADD COLUMN ua TEXT NOT NULL DEFAULT ''");
    added.push('sources.ua');
  }
  if (cols.indexOf('subscription_mode') < 0) {
    db.exec("ALTER TABLE channel_groups ADD COLUMN subscription_mode TEXT NOT NULL DEFAULT 'proxy'");
    added.push('channel_groups.subscription_mode');
  }
  if (added.length) log.info('分组与来源字段迁移完成', { added });
  return added;
}

/** 取单条频道完整 data（JSON 解析），供跨来源归集合并使用 */
function getChannelData(id) {
  const row = db.prepare('SELECT data FROM channels WHERE id=?').get(id);
  if (!row) return null;
  try { return JSON.parse(row.data); } catch (e) { return null; }
}

function upsertChannel(item) {
  db.prepare(`INSERT INTO channels(id,name,url,norm_url,data,status,status_code,status_at,country,cn_group,favorite,first_seen,last_seen)
    VALUES(@id,@name,@url,@norm_url,@data,@status,@status_code,@status_at,@country,@cn_group,@favorite,@first_seen,@last_seen)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, url=excluded.url, norm_url=excluded.norm_url, data=excluded.data,
      status=CASE WHEN channels.status IN ('ok','fail') AND excluded.status='unknown' THEN channels.status ELSE excluded.status END,
      status_code=COALESCE(excluded.status_code, channels.status_code),
      status_at=COALESCE(excluded.status_at, channels.status_at),
      country=COALESCE(excluded.country, channels.country),
      cn_group=COALESCE(excluded.cn_group, channels.cn_group),
      last_seen=excluded.last_seen,
      favorite=channels.favorite`)
    .run({
      id: item.id, name: item.name, url: item.url, norm_url: item.normUrl,
      data: JSON.stringify(item), status: item.status || 'unknown',
      status_code: item.statusCode ?? null, status_at: item.statusAt ?? null,
      country: item.country || null, cn_group: item.cnGroup || null,
      favorite: item.favorite ? 1 : 0,
      first_seen: item.firstSeen || Date.now(), last_seen: item.lastSeen || Date.now()
    });
}

function updateChannelExtra(id, extra) {
  const row = db.prepare('SELECT data, favorite FROM channels WHERE id=?').get(id);
  if (!row) return null;
  const data = JSON.parse(row.data);
  Object.assign(data, extra);
  db.prepare('UPDATE channels SET data=?, favorite=? WHERE id=?')
    .run(JSON.stringify(data), data.favorite ? 1 : 0, id);
  return data;
}

function setFavorite(id, fav) {
  const row = db.prepare('SELECT data FROM channels WHERE id=?').get(id);
  if (!row) return false;
  const data = JSON.parse(row.data);
  data.favorite = !!fav;
  db.prepare('UPDATE channels SET data=?, favorite=? WHERE id=?')
    .run(JSON.stringify(data), fav ? 1 : 0, id);
  return true;
}

function deleteChannels(ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const del = db.prepare('DELETE FROM channels WHERE id=?');
  const run = db.prepare('BEGIN'); const commit = db.prepare('COMMIT');
  run.run();
  try { ids.forEach((id) => del.run(id)); commit.run(); return ids.length; }
  catch (e) { db.prepare('ROLLBACK').run(); throw e; }
}

function countChannels() {
  return db.prepare('SELECT COUNT(*) AS n FROM channels').get().n;
}

/* ---------- 自定义分组 ---------- */
function createGroup(id, name, token) {
  db.prepare('INSERT INTO channel_groups(id,name,token,created_at) VALUES(?,?,?,?)')
    .run(id, name, token, Date.now());
}
function renameGroup(id, name) {
  const r = db.prepare('UPDATE channel_groups SET name=? WHERE id=?').run(name, id);
  return r.changes > 0;
}
function setSubscriptionMode(id, mode) {
  const r = db.prepare('UPDATE channel_groups SET subscription_mode=? WHERE id=?').run(mode, id);
  return r.changes > 0;
}
function deleteGroup(id) {
  return db.prepare('DELETE FROM channel_groups WHERE id=?').run(id).changes > 0;
}
function listGroups() {
  return db.prepare(`SELECT g.id, g.name, g.token, g.created_at,
    g.token_enabled, g.token_expires_at, g.token_max_hits, g.token_hits, g.subscription_mode,
    (SELECT COUNT(*) FROM group_members m WHERE m.group_id=g.id) AS member_count
    FROM channel_groups g ORDER BY g.created_at`).all();
}
function getGroup(id) {
  const g = db.prepare('SELECT id,name,token,created_at,token_enabled,token_expires_at,token_max_hits,token_hits,subscription_mode FROM channel_groups WHERE id=?').get(id);
  if (!g) return null;
  g.members = db.prepare(`SELECT m.channel_id, m.added_at, m.category, c.name, c.url
    FROM group_members m LEFT JOIN channels c ON c.id=m.channel_id
    WHERE m.group_id=? ORDER BY m.added_at`).all(id).sort((a, b) => naturalCompare(a.name, b.name));
  return g;
}
function getGroupByToken(token) {
  return db.prepare('SELECT id,name,token,created_at,token_enabled,token_expires_at,token_max_hits,token_hits,subscription_mode FROM channel_groups WHERE token=?').get(token) || null;
}

/**
 * 令牌访问状态检查：返回 {ok, reason, status}
 * - 令牌不存在 → 404（资源不存在）
 * - 令牌存在但被撤销/过期/超次数 → 403（无权访问）
 */
function tokenAccessState(g) {
  if (!g) return { ok: false, status: 404, reason: '订阅不存在（令牌无效）' };
  if (!g.token_enabled) return { ok: false, status: 403, reason: '该订阅链接已被撤销' };
  if (g.token_expires_at && Date.now() > g.token_expires_at) return { ok: false, status: 403, reason: '该订阅链接已过期' };
  if (g.token_max_hits > 0 && g.token_hits >= g.token_max_hits) return { ok: false, status: 403, reason: '该订阅链接已达最大拉取次数' };
  return { ok: true, status: 200, reason: '' };
}

/** 记录一次拉取（计数 +1） */
function bumpTokenHit(id) {
  db.prepare('UPDATE channel_groups SET token_hits=token_hits+1 WHERE id=?').run(id);
}

/** 更新令牌策略；token 为空表示不换令牌 */
function updateGroupToken(id, opts) {
  const g = db.prepare('SELECT id FROM channel_groups WHERE id=?').get(id);
  if (!g) return false;
  const fields = [];
  const vals = [];
  if (opts.enabled !== undefined) { fields.push('token_enabled=?'); vals.push(opts.enabled ? 1 : 0); }
  if (opts.expiresAt !== undefined) { fields.push('token_expires_at=?'); vals.push(Number(opts.expiresAt) || 0); }
  if (opts.maxHits !== undefined) { fields.push('token_max_hits=?'); vals.push(Math.max(0, Number(opts.maxHits) || 0)); }
  if (opts.resetHits) { fields.push('token_hits=0'); }
  if (opts.token) { fields.push('token=?'); vals.push(String(opts.token)); }
  if (!fields.length) return true;
  vals.push(id);
  db.prepare('UPDATE channel_groups SET ' + fields.join(',') + ' WHERE id=?').run(...vals);
  return true;
}
/** categories: { [channelId]: category }；未指定时按频道名自动归类 */
function addGroupMembers(groupId, channelIds, categories) {
  const ins = db.prepare('INSERT OR IGNORE INTO group_members(group_id,channel_id,added_at,category) VALUES(?,?,?,?)');
  const sel = db.prepare('SELECT name, data FROM channels WHERE id=?');
  const cats = categories || Object.create(null);
  const now = Date.now(); let n = 0;
  const run = db.prepare('BEGIN'); const commit = db.prepare('COMMIT');
  run.run();
  try {
    channelIds.forEach((cid) => {
      let cat = cats[cid];
      if (!cat) {
        const row = sel.get(cid);
        let nm = row && row.name;
        if (!nm && row && row.data) { try { nm = JSON.parse(row.data).name; } catch (e) {} }
        cat = core.autoGroupName(nm || '');
      }
      n += ins.run(groupId, cid, now, String(cat || '').slice(0, 60)).changes;
    });
    commit.run(); return n;
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
}
/** 修改某成员在指定分组内的分类；返回是否命中 */
function setMemberCategory(groupId, channelId, category) {
  const r = db.prepare('UPDATE group_members SET category=? WHERE group_id=? AND channel_id=?')
    .run(String(category || '').slice(0, 60), groupId, channelId);
  return r.changes > 0;
}
/** 对指定分组内所有成员按频道名重算分类，返回更新条数 */
function autoClassifyGroup(groupId) {
  const rows = db.prepare(`SELECT m.channel_id, c.name, c.data FROM group_members m
    LEFT JOIN channels c ON c.id=m.channel_id WHERE m.group_id=?`).all(groupId);
  const upd = db.prepare('UPDATE group_members SET category=? WHERE group_id=? AND channel_id=?');
  const run = db.prepare('BEGIN'), commit = db.prepare('COMMIT');
  run.run();
  try {
    let n = 0;
    rows.forEach((r) => {
      let nm = r.name;
      if (!nm && r.data) { try { nm = JSON.parse(r.data).name; } catch (e) {} }
      n += upd.run(core.autoGroupName(nm || ''), groupId, r.channel_id).changes;
    });
    commit.run(); return n;
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
}
/** 所有分组成员的归属映射：{ [channelId]: [{ id, name, category }] }，不含订阅令牌 */
function membersMap() {
  const rows = db.prepare(`SELECT m.channel_id, m.category, g.id, g.name FROM group_members m
    JOIN channel_groups g ON g.id=m.group_id ORDER BY g.created_at, m.added_at`).all();
  const out = Object.create(null);
  rows.forEach((r) => {
    if (!out[r.channel_id]) out[r.channel_id] = [];
    out[r.channel_id].push({ id: r.id, name: r.name, category: r.category || '' });
  });
  return out;
}
function removeGroupMembers(groupId, channelIds) {
  const del = db.prepare('DELETE FROM group_members WHERE group_id=? AND channel_id=?');
  const run = db.prepare('BEGIN'); const commit = db.prepare('COMMIT');
  run.run();
  try { let n = 0; channelIds.forEach((cid) => { n += del.run(groupId, cid).changes; }); commit.run(); return n; }
  catch (e) { db.prepare('ROLLBACK').run(); throw e; }
}
/** 订阅输出用的成员频道（按名称自然排序，同名保持加入顺序），只取仍存在的频道 */
function groupChannels(groupId) {
  return db.prepare(`SELECT c.id, c.name, c.url, c.data, m.category FROM group_members m
    JOIN channels c ON c.id=m.channel_id WHERE m.group_id=? ORDER BY m.added_at`).all(groupId)
    .sort((a, b) => naturalCompare(a.name, b.name))
    .map((r) => { try { return Object.assign(r, { data: JSON.parse(r.data) }); } catch (e) { return r; } });
}

/** 某频道已加入的所有分组 id（供频道行“加入分组”按钮勾选） */
function groupsOfChannel(channelId) {
  return db.prepare('SELECT group_id FROM group_members WHERE channel_id=?').all(channelId).map((r) => r.group_id);
}

function logFetch(rec) {
  db.prepare(`INSERT INTO fetch_logs(source_key,added,merged,removed,duration_ms,ok,message,created_at)
    VALUES(@source_key,@added,@merged,@removed,@duration_ms,@ok,@message,@created_at)`).run({
    source_key: rec.sourceKey, added: rec.added || 0, merged: rec.merged || 0,
    removed: rec.removed || 0, duration_ms: rec.durationMs || 0,
    ok: rec.ok ? 1 : 0, message: rec.message || null, created_at: Date.now()
  });
}

function updateSourceFetch(key, count, err) {
  db.prepare(`UPDATE sources SET last_fetch_at=?, last_count=?, last_error=? WHERE key=?`)
    .run(Date.now(), count || 0, err || null, key);
}

/**
 * 一次性迁移：为存量记录补 sourceGroups 字段。
 * 旧记录只有全局 categories（多来源合并后的值），无法精确还原每个来源的分组；
 * 这里做近似回填：把该记录的 categories 作为它每个来源的自带分组。
 * 之后重新抓取时会被 buildItem 按真实 group-title 覆盖为精确值。
 */
function migrateSourceGroups() {
  const FLAG = 'sourceGroupsMigrated';
  if (getMeta(FLAG, '') === '1') return { migrated: 0, skipped: true };
  const rows = db.prepare('SELECT id, data FROM channels').all();
  const upd = db.prepare('UPDATE channels SET data=? WHERE id=?');
  const run = db.prepare('BEGIN'); const commit = db.prepare('COMMIT');
  let migrated = 0;
  run.run();
  try {
    rows.forEach((r) => {
      let d;
      try { d = JSON.parse(r.data); } catch (e) { return; }
      if (d.sourceGroups && typeof d.sourceGroups === 'object' && Object.keys(d.sourceGroups).length) return;
      const cats = Array.isArray(d.categories) ? d.categories.slice() : [];
      const sg = {};
      (Array.isArray(d.sources) ? d.sources : []).forEach((k) => {
        if (!k) return;
        // 优先用 categoryName（中文可读），否则用 categories 原文
        const parts = d.categoryName && String(d.categoryName).split(/\s*\/\s*/).filter(Boolean);
        sg[k] = (parts && parts.length ? parts : cats).slice();
      });
      d.sourceGroups = sg;
      upd.run(JSON.stringify(d), r.id);
      migrated++;
    });
    commit.run();
    setMeta(FLAG, '1');
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  if (migrated) log.info('来源分组迁移完成', { migrated });
  return { migrated, skipped: false };
}

function close() {
  try { db.close(); } catch (e) { log.warn('数据库关闭异常', { error: e.message }); }
}

/* ---------- 备份 / 恢复 ---------- */
const REQUIRED_TABLES = ['meta', 'sources', 'channels', 'channel_groups', 'group_members'];

/** 生成一致性备份：先 WAL checkpoint，再读整库文件为 Buffer */
function exportBackup() {
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (e) { /* 忽略 */ }
  const buf = require('fs').readFileSync(config.dbPath);
  return { buffer: buf, filename: 'livesrc-backup-' + new Date().toISOString().slice(0, 10) + '.db' };
}

/**
 * 校验上传的 Buffer 是否是本项目的合法 SQLite 备份。
 * 通过临时文件打开检查表结构与频道数，不接触当前连接。
 */
function validateBackup(buffer) {
  const fs = require('fs');
  const os = require('os');
  const pathMod = require('path');
  const { DatabaseSync } = require('node:sqlite');
  if (!Buffer.isBuffer(buffer) || buffer.length < 512) throw new Error('备份文件为空或过小');
  if (buffer.slice(0, 16).toString('utf8') !== 'SQLite format 3\u0000') throw new Error('不是合法的 SQLite 数据库文件');
  const tmp = pathMod.join(os.tmpdir(), 'ls-validate-' + process.pid + '-' + Date.now() + '.db');
  let probe;
  try {
    fs.writeFileSync(tmp, buffer);
    probe = new DatabaseSync(tmp, { readOnly: true });
    const tables = probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const missing = REQUIRED_TABLES.filter((t) => tables.indexOf(t) < 0);
    if (missing.length) throw new Error('备份缺少必要的数据表：' + missing.join(', '));
    const channels = probe.prepare('SELECT COUNT(*) n FROM channels').get().n;
    const sources = probe.prepare('SELECT COUNT(*) n FROM sources').get().n;
    const groups = probe.prepare('SELECT COUNT(*) n FROM channel_groups').get().n;
    return { channels, sources, groups };
  } finally {
    if (probe) { try { probe.close(); } catch (e) {} }
    try { fs.unlinkSync(tmp); } catch (e) {}
  }
}

/**
 * 原子恢复：关闭当前连接 → 覆盖库文件 → 重新打开并重建连接状态。
 * 恢复前会先写一份当前库的 .bak，便于回滚。
 */
function restoreBackup(buffer) {
  const fs = require('fs');
  const pathMod = require('path');
  const info = validateBackup(buffer);
  const dbPath = config.dbPath;
  const bakPath = dbPath + '.pre-restore.bak';
  // 先关闭当前连接，释放 WAL
  try { db.close(); } catch (e) {}
  try {
    // 保留恢复前快照
    try { if (fs.existsSync(dbPath)) fs.copyFileSync(dbPath, bakPath); } catch (e) {}
    // 清理旧 WAL/SHM，防止与新库内容冲突
    try { fs.unlinkSync(dbPath + '-wal'); } catch (e) {}
    try { fs.unlinkSync(dbPath + '-shm'); } catch (e) {}
    // 直接覆写库文件（不使用 rename：Windows 上被其它进程占用时 rename 会 EPERM）
    fs.writeFileSync(dbPath, buffer);
    // 重新打开连接并恢复 PRAGMA；local db 与导出的惰性 getter 都指向新连接
    const fresh = new DatabaseSync(dbPath);
    applyPragma(fresh);
    db = fresh;
    return { ok: true, ...info, backupPath: bakPath };
  } catch (e) {
    // 恢复失败：尽力恢复快照并重连
    try {
      if (fs.existsSync(bakPath)) { fs.writeFileSync(dbPath, fs.readFileSync(bakPath)); }
      db = new DatabaseSync(dbPath);
      applyPragma(db);
    } catch (e2) {}
    throw e;
  }
}

module.exports = {
  get db() { return db; }, // 惰性 getter：恢复备份后自动指向新连接
  getMeta, setMeta, migrateColumns, getChannelData, upsertChannel, updateChannelExtra, setFavorite,
  deleteChannels, countChannels, logFetch, updateSourceFetch, migrateSourceGroups, close,
  createGroup, renameGroup, setSubscriptionMode, deleteGroup, listGroups, getGroup, getGroupByToken,
  addGroupMembers, removeGroupMembers, setMemberCategory, autoClassifyGroup, membersMap,
  groupChannels, groupsOfChannel,
  tokenAccessState, bumpTokenHit, updateGroupToken,
  exportBackup, validateBackup, restoreBackup
};
