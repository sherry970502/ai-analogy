// 创意连连看 — 后端服务(Express + SQLite + Anthropic 代理)
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 读取项目根目录 .env(如存在),已有的环境变量不覆盖
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch { /* .env 解析失败时忽略 */ }
const { db, uid, now } = require('./db');
const ai = require('./ai');

const app = express();
const PORT = process.env.PORT || 3210;

// 访问口令:设置 ACCESS_PASSWORD 后,全站需通过 Basic Auth(浏览器原生弹窗)才能访问;
// 用户名随意,只校验密码。未设置时不启用(避免本地开发被锁在门外)。
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD;
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
if (ACCESS_PASSWORD) {
  app.use((req, res, next) => {
    const m = (req.headers.authorization || '').match(/^Basic (.+)$/i);
    if (m) {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      const pass = decoded.slice(decoded.indexOf(':') + 1);
      if (safeEqual(pass, ACCESS_PASSWORD)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Creative Lianliankan"');
    res.status(401).send('需要访问口令');
  });
}

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(e);
  res.status(500).json({ error: e.message || '服务器内部错误' });
});

// ---------- 查询辅助 ----------
function getStructures() {
  const structures = db.prepare('SELECT * FROM structures ORDER BY created_at').all();
  const slotStmt = db.prepare(`
    SELECT s.*, v.name AS variable_db_name FROM slots s
    LEFT JOIN variable_dbs v ON v.id = s.variable_db_id
    WHERE s.structure_id = ? ORDER BY s.ord`);
  return structures.map((st) => ({ ...st, slots: slotStmt.all(st.id) }));
}

function getVariableDbs() {
  const dbs = db.prepare('SELECT * FROM variable_dbs ORDER BY created_at').all();
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM parameters WHERE variable_db_id = ?');
  const refs = db.prepare(`
    SELECT COUNT(DISTINCT c.id) AS c FROM creatives c
    JOIN slots s ON s.structure_id = c.structure_id
    WHERE s.variable_db_id = ?`);
  return dbs.map((v) => ({
    ...v,
    config: safeParse(v.config, {}),
    param_count: cnt.get(v.id).c,
    ref_creatives: refs.get(v.id).c,
  }));
}

function safeParse(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }

// ---------- 全量状态 ----------
app.get('/api/state', wrap(async (req, res) => {
  res.json({
    model: ai.MODEL,
    api_key_configured: !!process.env.ANTHROPIC_API_KEY,
    structures: getStructures(),
    variable_dbs: getVariableDbs(),
    parameters: db.prepare('SELECT * FROM parameters ORDER BY created_at').all()
      .map((p) => ({ ...p, tags: safeParse(p.tags, []) })),
    creatives: db.prepare('SELECT * FROM creatives ORDER BY created_at DESC').all(),
    combos: db.prepare('SELECT * FROM combos ORDER BY created_at').all()
      .map((c) => ({ ...c, selections: safeParse(c.selections, {}), generated_plan: c.generated_plan ? safeParse(c.generated_plan, null) : null, starred: !!c.starred })),
  });
}));

// ---------- 流程 A:创意解构 ----------
app.post('/api/decompose', wrap(async (req, res) => {
  const rawInput = (req.body.raw_input || '').trim();
  if (!rawInput) return res.status(400).json({ error: '创意描述不能为空' });

  const structures = getStructures();
  const sampleStmt = db.prepare('SELECT label FROM parameters WHERE variable_db_id = ? LIMIT 8');
  const variableDbs = getVariableDbs().map((v) => ({ ...v, sample_params: sampleStmt.all(v.id).map((r) => r.label) }));

  const result = await ai.decompose(rawInput, structures, variableDbs);
  res.json({ result });
}));

// 确认入库:持久化解构结果(唯一的人工审核关卡之后)
app.post('/api/creatives', wrap(async (req, res) => {
  const { title, raw_input, decomposition_json, structure, parameters } = req.body;
  if (!title || !raw_input || !structure || !Array.isArray(parameters)) {
    return res.status(400).json({ error: '入库数据不完整' });
  }
  const t = now();
  const notices = [];
  let structureId;
  let slots;

  const tx = db.transaction(() => {
    if (structure.match === 'existing') {
      structureId = structure.structure_id;
      slots = db.prepare('SELECT * FROM slots WHERE structure_id = ? ORDER BY ord').all(structureId);
      if (!slots.length) throw new Error('指定的结构不存在');
    } else {
      structureId = uid('str');
      db.prepare('INSERT INTO structures (id,name,description,created_at) VALUES (?,?,?,?)')
        .run(structureId, structure.name || '未命名结构', structure.description || '', t);
      slots = [];
      (structure.slots || []).forEach((sl, i) => {
        let dbId;
        if (sl.db && sl.db.match === 'existing' && sl.db.id) {
          dbId = sl.db.id;
        } else {
          dbId = uid('vdb');
          db.prepare('INSERT INTO variable_dbs (id,name,description,status,created_at) VALUES (?,?,?,?,?)')
            .run(dbId, (sl.db && sl.db.name) || sl.name, (sl.db && sl.db.description) || '', 'provisional', t);
          notices.push(`新建临时变量库「${(sl.db && sl.db.name) || sl.name}」`);
        }
        const slotId = uid('slot');
        db.prepare('INSERT INTO slots (id,structure_id,name,variable_db_id,multi_select,ord) VALUES (?,?,?,?,?,?)')
          .run(slotId, structureId, sl.name, dbId, sl.multi_select ? 1 : 0, i);
        slots.push({ id: slotId, structure_id: structureId, name: sl.name, variable_db_id: dbId, multi_select: sl.multi_select ? 1 : 0, ord: i });
      });
    }

    const creativeId = uid('crt');
    db.prepare('INSERT INTO creatives (id,title,raw_input,structure_id,decomposition_json,created_at) VALUES (?,?,?,?,?,?)')
      .run(creativeId, title, raw_input, structureId, JSON.stringify(decomposition_json || null), t);

    // 参数入库(按 slot_index 定位变量库;同库同名参数不重复插入)
    const existsStmt = db.prepare('SELECT id FROM parameters WHERE variable_db_id = ? AND label = ?');
    const insParam = db.prepare('INSERT INTO parameters (id,variable_db_id,label,tags,constraint_note,source_creative_id,note,created_at) VALUES (?,?,?,?,?,?,?,?)');
    let inserted = 0, skipped = 0;
    for (const p of parameters) {
      const slot = slots[p.slot_index];
      if (!slot || !p.label) continue;
      if (existsStmt.get(slot.variable_db_id, p.label)) { skipped++; continue; }
      insParam.run(uid('prm'), slot.variable_db_id, p.label, JSON.stringify(p.tags || []),
        p.constraint_note || null, creativeId, p.note || null, t);
      inserted++;
    }
    notices.push(`新增参数 ${inserted} 个${skipped ? `,跳过重复 ${skipped} 个` : ''}`);

    // 转正规则:临时库被第 2 个不同创意引用 → 自动转正式
    const provDbs = db.prepare(`
      SELECT DISTINCT v.id, v.name FROM variable_dbs v
      JOIN slots s ON s.variable_db_id = v.id
      WHERE v.status = 'provisional'`).all();
    const refCnt = db.prepare(`
      SELECT COUNT(DISTINCT c.id) AS c FROM creatives c
      JOIN slots s ON s.structure_id = c.structure_id
      WHERE s.variable_db_id = ?`);
    for (const v of provDbs) {
      if (refCnt.get(v.id).c >= 2) {
        db.prepare("UPDATE variable_dbs SET status='formal' WHERE id=?").run(v.id);
        notices.push(`临时库「${v.name}」被第 2 个创意引用,已自动转为正式库`);
      }
    }
    return creativeId;
  });

  const creativeId = tx();
  res.json({ creative_id: creativeId, notices });
}));

app.put('/api/creatives/:id', wrap(async (req, res) => {
  db.prepare('UPDATE creatives SET title = ? WHERE id = ?').run(req.body.title, req.params.id);
  res.json({ ok: true });
}));

// ---------- 流程 B:组合 ----------
// 加入组合清单(不调用 AI)
app.post('/api/combos', wrap(async (req, res) => {
  const { creative_id, selections } = req.body;
  if (!creative_id || !selections) return res.status(400).json({ error: '组合数据不完整' });
  const id = uid('cmb');
  db.prepare('INSERT INTO combos (id,creative_id,selections,status,created_at) VALUES (?,?,?,?,?)')
    .run(id, creative_id, JSON.stringify(selections), 'queued', now());
  res.json({ id });
}));

app.delete('/api/combos/:id', wrap(async (req, res) => {
  db.prepare('DELETE FROM combos WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/combos/:id/star', wrap(async (req, res) => {
  db.prepare('UPDATE combos SET starred = ? WHERE id = ?').run(req.body.starred ? 1 : 0, req.params.id);
  res.json({ ok: true });
}));

// 生成单个组合(一键生成时前端对每个组合并行调用本接口 → 单个失败不影响其他)
app.post('/api/combos/:id/generate', wrap(async (req, res) => {
  const combo = db.prepare('SELECT * FROM combos WHERE id = ?').get(req.params.id);
  if (!combo) return res.status(404).json({ error: '组合不存在' });
  const creative = db.prepare('SELECT * FROM creatives WHERE id = ?').get(combo.creative_id);
  const structure = getStructures().find((s) => s.id === creative.structure_id);
  const selections = safeParse(combo.selections, {});
  const paramStmt = db.prepare('SELECT * FROM parameters WHERE id = ?');

  const comboView = {};
  for (const slot of structure.slots) {
    const sel = selections[slot.id];
    if (sel === 'WILDCARD') { comboView[slot.name] = 'WILDCARD'; continue; }
    if (!sel || sel === 'AUTO' || (Array.isArray(sel) && sel.length === 0)) { comboView[slot.name] = 'AUTO'; continue; }
    comboView[slot.name] = sel.map((pid) => {
      const p = paramStmt.get(pid);
      return p ? p.label : '(已删除的参数)';
    });
  }

  const result = await ai.generatePlan(creative, structure, comboView);
  db.prepare("UPDATE combos SET status='generated', generated_plan=? WHERE id=?")
    .run(JSON.stringify(result), combo.id);
  res.json({ id: combo.id, result });
}));

// ---------- 流程 C:库管理 ----------
app.post('/api/dbs', wrap(async (req, res) => {
  const id = uid('vdb');
  db.prepare('INSERT INTO variable_dbs (id,name,description,status,created_at) VALUES (?,?,?,?,?)')
    .run(id, req.body.name || '未命名库', req.body.description || '', req.body.status || 'formal', now());
  res.json({ id });
}));

app.put('/api/dbs/:id', wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM variable_dbs WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: '变量库不存在' });
  const { name, description, status, config } = req.body;
  db.prepare('UPDATE variable_dbs SET name=?, description=?, status=?, config=? WHERE id=?').run(
    name !== undefined ? name : v.name,
    description !== undefined ? description : v.description,
    status !== undefined ? status : v.status,
    config !== undefined ? JSON.stringify(config) : v.config,
    v.id
  );
  res.json({ ok: true });
}));

app.delete('/api/dbs/:id', wrap(async (req, res) => {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM parameters WHERE variable_db_id = ?').run(req.params.id);
    db.prepare('DELETE FROM slots WHERE variable_db_id = ?').run(req.params.id);
    db.prepare('DELETE FROM variable_dbs WHERE id = ?').run(req.params.id);
  });
  tx();
  res.json({ ok: true });
}));

// AI 补充参数:基于该库现有参数举一反三,返回候选(不落库,由用户挑选后再入库)
app.post('/api/dbs/:id/expand', wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM variable_dbs WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: '变量库不存在' });

  const existingLabels = db.prepare('SELECT label FROM parameters WHERE variable_db_id = ? ORDER BY created_at').all(v.id).map((r) => r.label);
  // 该库在哪些结构槽位里被用到:给 AI 一点用途上下文
  const contextSlots = db.prepare(`
    SELECT st.name AS structure_name, st.description AS structure_desc, s.name AS slot_name
    FROM slots s JOIN structures st ON st.id = s.structure_id
    WHERE s.variable_db_id = ?`).all(v.id)
    .map((r) => ({ 结构: r.structure_name, 结构说明: r.structure_desc, 槽位: r.slot_name }));

  const result = await ai.expandLibrary(v, existingLabels, contextSlots);
  // 过滤掉与现有参数完全同名的建议(大小写/空白无关)
  const norm = (s) => String(s || '').trim().toLowerCase();
  const existingSet = new Set(existingLabels.map(norm));
  const seen = new Set();
  const suggestions = (result.suggestions || [])
    .filter((s) => s && s.label && s.label.trim())
    .filter((s) => { const k = norm(s.label); if (existingSet.has(k) || seen.has(k)) return false; seen.add(k); return true; })
    .map((s) => ({ label: s.label.trim(), reason: (s.reason || '').trim() }));

  res.json({ suggestions });
}));

// 批量入库(AI 补充参数确认后一次性写入;同库同名去重)
app.post('/api/parameters/batch', wrap(async (req, res) => {
  const { variable_db_id, items, source } = req.body;
  if (!variable_db_id || !Array.isArray(items)) return res.status(400).json({ error: '批量入库数据不完整' });
  const v = db.prepare('SELECT * FROM variable_dbs WHERE id = ?').get(variable_db_id);
  if (!v) return res.status(404).json({ error: '变量库不存在' });

  const t = now();
  const existsStmt = db.prepare('SELECT id FROM parameters WHERE variable_db_id = ? AND label = ?');
  const insParam = db.prepare('INSERT INTO parameters (id,variable_db_id,label,tags,constraint_note,source_creative_id,note,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const tags = source === 'ai_expand' ? ['ai_invented'] : [];
  let inserted = 0, skipped = 0;
  const tx = db.transaction(() => {
    for (const it of items) {
      const label = (it && it.label || '').trim();
      if (!label) continue;
      if (existsStmt.get(variable_db_id, label)) { skipped++; continue; }
      insParam.run(uid('prm'), variable_db_id, label, JSON.stringify(tags), null, null, it.note || null, t);
      inserted++;
    }
  });
  tx();
  res.json({ inserted, skipped });
}));

app.post('/api/parameters', wrap(async (req, res) => {
  const { variable_db_id, label, tags, constraint_note, note, source_creative_id } = req.body;
  if (!variable_db_id || !label) return res.status(400).json({ error: '参数数据不完整' });
  const id = uid('prm');
  db.prepare('INSERT INTO parameters (id,variable_db_id,label,tags,constraint_note,source_creative_id,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, variable_db_id, label, JSON.stringify(tags || []), constraint_note || null, source_creative_id || null, note || null, now());
  res.json({ id });
}));

app.put('/api/parameters/:id', wrap(async (req, res) => {
  const p = db.prepare('SELECT * FROM parameters WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: '参数不存在' });
  const { label, tags, constraint_note, note } = req.body;
  db.prepare('UPDATE parameters SET label=?, tags=?, constraint_note=?, note=? WHERE id=?').run(
    label !== undefined ? label : p.label,
    tags !== undefined ? JSON.stringify(tags) : p.tags,
    constraint_note !== undefined ? constraint_note : p.constraint_note,
    note !== undefined ? note : p.note,
    p.id
  );
  res.json({ ok: true });
}));

app.delete('/api/parameters/:id', wrap(async (req, res) => {
  db.prepare('DELETE FROM parameters WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

// 参数归并:把 remove 合并进 keep(组合勾选引用同步替换)
app.post('/api/parameters/merge', wrap(async (req, res) => {
  const { keep_id, remove_id } = req.body;
  const keep = db.prepare('SELECT * FROM parameters WHERE id = ?').get(keep_id);
  const remove = db.prepare('SELECT * FROM parameters WHERE id = ?').get(remove_id);
  if (!keep || !remove) return res.status(404).json({ error: '参数不存在' });
  const tx = db.transaction(() => {
    const combos = db.prepare('SELECT id, selections FROM combos').all();
    for (const c of combos) {
      if (c.selections.includes(remove_id)) {
        const sel = JSON.parse(c.selections);
        for (const k of Object.keys(sel)) {
          if (Array.isArray(sel[k])) {
            sel[k] = [...new Set(sel[k].map((x) => (x === remove_id ? keep_id : x)))];
          }
        }
        db.prepare('UPDATE combos SET selections = ? WHERE id = ?').run(JSON.stringify(sel), c.id);
      }
    }
    db.prepare('DELETE FROM parameters WHERE id = ?').run(remove_id);
  });
  tx();
  res.json({ ok: true });
}));

app.listen(PORT, () => {
  console.log(`创意连连看已启动: http://localhost:${PORT}`);
  console.log(ACCESS_PASSWORD ? '🔒 已启用访问口令(Basic Auth)' : '🔓 未设置 ACCESS_PASSWORD,当前无访问口令(任何人可访问)');
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('⚠️  未检测到 ANTHROPIC_API_KEY,AI 解构/生成功能不可用(种子数据浏览与库管理不受影响)');
  }
});
