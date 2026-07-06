// 数据层:SQLite 持久化 + 种子数据
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 线上部署(如 Zeabur)时把 DATA_DIR 指向持久卷挂载目录,避免重新部署丢数据
const dataDir = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'data.sqlite'));
db.pragma('journal_mode = WAL');

const uid = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const now = () => new Date().toISOString();

db.exec(`
CREATE TABLE IF NOT EXISTS structures (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slots (
  id TEXT PRIMARY KEY,
  structure_id TEXT NOT NULL,
  name TEXT NOT NULL,
  variable_db_id TEXT NOT NULL,
  multi_select INTEGER DEFAULT 0,
  ord INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS variable_dbs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT DEFAULT 'formal',
  config TEXT DEFAULT '{"ai_append":"confirm","locked":false,"default_sort":"created"}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parameters (
  id TEXT PRIMARY KEY,
  variable_db_id TEXT NOT NULL,
  label TEXT NOT NULL,
  tags TEXT DEFAULT '[]',
  constraint_note TEXT,
  source_creative_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creatives (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  raw_input TEXT NOT NULL,
  structure_id TEXT NOT NULL,
  decomposition_json TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS combos (
  id TEXT PRIMARY KEY,
  creative_id TEXT NOT NULL,
  selections TEXT NOT NULL,
  status TEXT DEFAULT 'queued',
  generated_plan TEXT,
  starred INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  source TEXT DEFAULT '手动',
  enabled INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);
`);

// 迁移:combos 加 note 列(存 AI 推荐的 {axis, reason} JSON),老库自动补
if (!db.prepare('PRAGMA table_info(combos)').all().some((c) => c.name === 'note')) {
  db.exec('ALTER TABLE combos ADD COLUMN note TEXT');
}
// 迁移:creatives 加 kind 列(seed=解构入库的种子创意 / goal=命题模式的目标)
if (!db.prepare('PRAGMA table_info(creatives)').all().some((c) => c.name === 'kind')) {
  db.exec("ALTER TABLE creatives ADD COLUMN kind TEXT DEFAULT 'seed'");
}

// ---------- 种子数据(仅当数据库为空时灌入) ----------
function seed() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM structures').get().c;
  if (count > 0) return;

  const t = now();
  const structureId = uid('str');
  db.prepare('INSERT INTO structures (id,name,description,created_at) VALUES (?,?,?,?)').run(
    structureId, '价值交换结构', '谁 × 带着什么资产 × 通过什么出口 × 换来什么', t
  );

  const insDb = db.prepare('INSERT INTO variable_dbs (id,name,description,status,created_at) VALUES (?,?,?,?,?)');
  const db1 = uid('vdb'); insDb.run(db1, '目标用户场景', '"谁"来使用/参与这个生意', 'formal', t);
  const db2 = uid('vdb'); insDb.run(db2, '下游出口平台', '价值通过什么出口流向市场', 'formal', t);
  const db3 = uid('vdb'); insDb.run(db3, '注入的独特资产', '我们向组合中注入的独特资产(可叠加)', 'formal', t);
  const db4 = uid('vdb'); insDb.run(db4, '价值捕获方式', '我们如何从中换取回报', 'formal', t);
  const db5 = uid('vdb'); insDb.run(db5, '公司优势资产', '我们公司自身的优势变量(渠道、供应链、AI 能力、IP、硬件等)', 'formal', t);

  const insSlot = db.prepare('INSERT INTO slots (id,structure_id,name,variable_db_id,multi_select,ord) VALUES (?,?,?,?,?,?)');
  insSlot.run(uid('slot'), structureId, '谁', db1, 0, 0);
  insSlot.run(uid('slot'), structureId, '下游出口', db2, 0, 1);
  insSlot.run(uid('slot'), structureId, '注入资产', db3, 1, 2);
  insSlot.run(uid('slot'), structureId, '价值捕获', db4, 0, 3);

  const creativeId = uid('crt');
  db.prepare('INSERT INTO creatives (id,title,raw_input,structure_id,decomposition_json,created_at) VALUES (?,?,?,?,?,?)').run(
    creativeId,
    'AI 员工 × 众筹创业合作',
    '针对我们的"AI 员工"产品,为了实现盈利,我们想到可以和外部的众筹创业平台合作。鼓励用户使用我们的 AI 员工产品进行创业,并在创业后接入这些众筹平台。在这个过程中,我们提供创业支持、帮助他们寻找商业模式,同时整合我们手头的供应链、技术和产品资源,为用户提供创意点子。通过 AI 员工和 AI 方法论的加入,帮助用户拉动增长,从而带动整个产品的生态。',
    structureId, null, t
  );

  const insParam = db.prepare('INSERT INTO parameters (id,variable_db_id,label,tags,constraint_note,source_creative_id,note,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const P = (dbId, label, tags = [], cnote = null, note = null) =>
    insParam.run(uid('prm'), dbId, label, JSON.stringify(tags), cnote, creativeId, note, t);

  // ① 目标用户场景
  P(db1, '创业者');
  P(db1, '自由职业接单者');
  P(db1, '跨境电商卖家');
  P(db1, '自媒体素人');
  P(db1, '知识变现者(教师)');
  P(db1, '本地小商户代理人');

  // ② 下游出口平台
  P(db2, '众筹平台');
  P(db2, '外包接单平台');
  P(db2, '跨境电商平台(Shopee/TikTok Shop)');
  P(db2, '内容平台');
  P(db2, '在线课程平台');
  P(db2, '政府/园区孵化器');

  // ③ 注入的独特资产(多选)
  P(db3, 'AI 员工+委托方法论');
  P(db3, '供应链资源');
  P(db3, '讲名画内容管线');
  P(db3, '101PPT 教育资产');
  P(db3, '东南亚/中东/非洲渠道');
  P(db3, '场景认知包模板');

  // ④ 价值捕获方式
  P(db4, '订阅费');
  P(db4, '成交抽佣');
  P(db4, '成果分成');
  P(db4, 'AI 员工模板复售');
  P(db4, '成功案例数据资产');
  P(db4, '孵化分成');

  // ⑤ 公司优势资产(普通变量库,不绑定槽位,可被后续结构复用)
  const insAdvParam = db.prepare('INSERT INTO parameters (id,variable_db_id,label,tags,constraint_note,source_creative_id,note,created_at) VALUES (?,?,?,?,?,?,?,?)');
  [
    '东南亚 / 中东 / 非洲市场渠道与国际化布局',
    '供应链资源整合能力',
    'AI 生产线能力',
    '教育业务资产',
    '设计方法论',
    '公司已有 IP 资源(喵星人、任运、Neopets)',
    '硬件供应能力(普米)',
  ].forEach((label) => insAdvParam.run(uid('prm'), db5, label, '[]', null, null, null, t));

  console.log('[seed] 种子数据已灌入');
}

seed();

module.exports = { db, uid, now };
