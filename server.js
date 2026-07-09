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
      .map((c) => ({ ...c, selections: safeParse(c.selections, {}), generated_plan: c.generated_plan ? safeParse(c.generated_plan, null) : null, starred: !!c.starred, note: c.note ? safeParse(c.note, null) : null })),
    signals: db.prepare('SELECT * FROM signals ORDER BY created_at').all()
      .map((s) => ({ ...s, enabled: !!s.enabled })),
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

// 删除创意(连带其全部组合;入库的参数保留在变量库中)
app.delete('/api/creatives/:id', wrap(async (req, res) => {
  const c = db.prepare('SELECT * FROM creatives WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).json({ error: '创意不存在' });
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM combos WHERE creative_id = ?').run(c.id);
    db.prepare('DELETE FROM creatives WHERE id = ?').run(c.id);
  });
  tx();
  res.json({ ok: true });
}));

// ---------- 流程 B:组合 ----------
// -- AI 推荐共用辅助 --
function buildSlotMenus(structure) {
  const paramStmt = db.prepare('SELECT id, label FROM parameters WHERE variable_db_id = ? ORDER BY created_at');
  return structure.slots.map((sl) => ({
    slot_name: sl.name,
    multi_select: !!sl.multi_select,
    variable_db: sl.variable_db_name,
    params: paramStmt.all(sl.variable_db_id),
  }));
}

// 背景资产:未绑定指定槽位的库(如「公司优势资产」),作为软约束注入
function getContextLibs(boundDbIds) {
  const paramStmt = db.prepare('SELECT label FROM parameters WHERE variable_db_id = ? ORDER BY created_at');
  return getVariableDbs()
    .filter((v) => !boundDbIds.has(v.id) && v.param_count > 0)
    .map((v) => ({ 库: v.name, 参数: paramStmt.all(v.id).map((p) => p.label) }));
}

const getEnabledSignals = () =>
  db.prepare('SELECT content FROM signals WHERE enabled = 1 ORDER BY created_at').all().map((r) => r.content);

// 已有组合转为标签公式(喂给 AI 避开)
function existingFormulasOf(creativeId, structure) {
  const labelStmt = db.prepare('SELECT label FROM parameters WHERE id = ?');
  const existing = db.prepare('SELECT selections FROM combos WHERE creative_id = ?').all(creativeId)
    .map((c) => safeParse(c.selections, {}));
  const formulas = existing.map((sel) => structure.slots.map((sl) => {
    const v = sel[sl.id];
    if (v === 'WILDCARD') return '[AI发明]';
    if (!v || v === 'AUTO' || !Array.isArray(v) || !v.length) return '[自动]';
    return `[${v.map((pid) => labelStmt.get(pid)?.label || '?').join('+')}]`;
  }).join('×'));
  return { existing, formulas };
}

// 校验 AI 推荐并落库:param_id 必须真实存在且属于对应槽位的库,无效降级 AUTO;规范化去重
function insertRecommendations(creativeId, structure, slotMenus, recs, existingSelections) {
  const menuIds = {};
  slotMenus.forEach((m) => { menuIds[m.slot_name] = new Set(m.params.map((p) => p.id)); });
  const canonical = (sel) => JSON.stringify(structure.slots.map((sl) => {
    const v = sel[sl.id];
    return Array.isArray(v) ? [...v].sort() : v;
  }));
  const seen = new Set(existingSelections.map(canonical));

  const t = now();
  const ins = db.prepare('INSERT INTO combos (id,creative_id,selections,status,note,created_at) VALUES (?,?,?,?,?,?)');
  let inserted = 0, skipped = 0;
  for (const rec of recs) {
    const selections = {};
    for (const slot of structure.slots) {
      const v = rec.selections && rec.selections[slot.name];
      if (v === 'WILDCARD') { selections[slot.id] = 'WILDCARD'; continue; }
      if (!v || v === 'AUTO') { selections[slot.id] = 'AUTO'; continue; }
      const ids = (Array.isArray(v) ? v : [v]).filter((pid) => menuIds[slot.name].has(pid));
      if (!ids.length) { selections[slot.id] = 'AUTO'; continue; }
      selections[slot.id] = slot.multi_select ? ids.slice(0, 3) : [ids[0]];
    }
    const key = canonical(selections);
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const note = { axis: String(rec.axis || '').slice(0, 12), reason: String(rec.reason || '').slice(0, 200) };
    if (rec.broken) note.broken = String(rec.broken).slice(0, 40); // 突破推荐:该组合推翻了什么前提/核心
    ins.run(uid('cmb'), creativeId, JSON.stringify(selections), 'queued', JSON.stringify(note), t);
    inserted++;
  }
  return { inserted, skipped };
}

// AI 推荐组合:一次产出 5 个进暂存区(不生成完整方案)。
// mode 缺省:seed 创意走控制变量式举一反三(Prompt D);goal 命题走目标锚定推荐(Prompt E,结构已指定)。
// mode=breakthrough:走突破引擎(Prompt F),推翻制胜核心与隐含前提,产出变革式组合。
app.post('/api/creatives/:id/recommend', wrap(async (req, res) => {
  const creative = db.prepare('SELECT * FROM creatives WHERE id = ?').get(req.params.id);
  if (!creative) return res.status(404).json({ error: '创意不存在' });
  const structure = getStructures().find((s) => s.id === creative.structure_id);
  if (!structure) return res.status(400).json({ error: '该创意的结构已不存在' });

  const slotMenus = buildSlotMenus(structure);
  const contextLibs = getContextLibs(new Set(structure.slots.map((sl) => sl.variable_db_id)));
  const signals = getEnabledSignals();
  const { existing, formulas } = existingFormulasOf(creative.id, structure);
  const decomp = safeParse(creative.decomposition_json, {}) || {};

  let result;
  if (req.body && req.body.mode === 'breakthrough') {
    // 解构时提取的隐含前提(老创意可能没有,Prompt F 会自行提炼)
    const assumptions = Array.isArray(decomp.assumptions) ? decomp.assumptions : [];
    const goalInfo = creative.kind === 'goal' ? { interpretation: decomp.interpretation || '' } : null;
    result = await ai.breakthroughCombos(creative, structure, slotMenus, formulas, signals, contextLibs, assumptions, goalInfo);
  } else if (creative.kind === 'goal') {
    const candidates = [{ id: structure.id, name: structure.name, description: structure.description, slots: slotMenus }];
    result = await ai.goalRecommend(creative.raw_input, candidates, formulas, signals, contextLibs, true, decomp.interpretation || '');
  } else {
    result = await ai.recommendCombos(creative, structure, slotMenus, formulas, signals, contextLibs);
  }

  const { inserted, skipped } = insertRecommendations(creative.id, structure, slotMenus, result.recommendations || [], existing);
  res.json({ inserted, skipped, core: result.core || [], assumptions: result.assumptions || [] });
}));

// 命题模式第一步:理解目标 + 选结构(便宜、不落库),返回给用户确认
app.post('/api/goal/interpret', wrap(async (req, res) => {
  const goal = (req.body.goal || '').trim();
  if (!goal) return res.status(400).json({ error: '目标描述不能为空' });
  const structures = getStructures();
  if (!structures.length) return res.status(400).json({ error: '还没有任何结构,请先解构一个创意入库' });

  const candidates = structures.map((st) => ({
    id: st.id, name: st.name, description: st.description, slots: buildSlotMenus(st),
  }));
  const result = await ai.interpretGoal(goal, candidates);
  const structure = structures.find((s) => s.id === result.structure_id) || structures[0];
  res.json({
    interpretation: String(result.interpretation || ''),
    goal_title: String(result.goal_title || goal.slice(0, 12)).slice(0, 20),
    structure_id: structure.id,
    fit: result.fit === 'poor' ? 'poor' : 'good',
    why: String(result.why || ''),
  });
}));

// 命题模式第二步:用户确认理解与结构后 → 推荐 5 个组合 + 存为 goal 创意
app.post('/api/goal/confirm', wrap(async (req, res) => {
  const goal = (req.body.goal || '').trim();
  const interpretation = (req.body.interpretation || '').trim();
  const title = (req.body.title || '').trim();
  if (!goal) return res.status(400).json({ error: '目标描述不能为空' });
  const structure = getStructures().find((s) => s.id === req.body.structure_id);
  if (!structure) return res.status(400).json({ error: '请选择一个有效的结构' });

  const slotMenus = buildSlotMenus(structure);
  const contextLibs = getContextLibs(new Set(structure.slots.map((sl) => sl.variable_db_id)));
  const candidates = [{ id: structure.id, name: structure.name, description: structure.description, slots: slotMenus }];

  const result = await ai.goalRecommend(goal, candidates, [], getEnabledSignals(), contextLibs, true, interpretation);

  const creativeId = uid('crt');
  db.prepare('INSERT INTO creatives (id,title,raw_input,structure_id,decomposition_json,kind,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(creativeId, (title || goal.slice(0, 12)).slice(0, 20), goal, structure.id,
      JSON.stringify({ interpretation }), 'goal', now());

  const { inserted, skipped } = insertRecommendations(creativeId, structure, slotMenus, result.recommendations || [], []);
  res.json({ creative_id: creativeId, structure_name: structure.name, inserted, skipped });
}));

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

  const signals = getEnabledSignals();
  const goalInfo = creative.kind === 'goal'
    ? { interpretation: safeParse(creative.decomposition_json, {}).interpretation || '' }
    : null;
  // 突破推荐产出的组合带 broken 标记:生成方案时把突破意图传给 AI,方案要在"前提被推翻"的世界里成立
  const note = combo.note ? safeParse(combo.note, null) : null;
  const breakInfo = note && note.broken ? { 推翻: note.broken, 为什么可能成立: note.reason || '' } : null;
  const result = await ai.generatePlan(creative, structure, comboView, signals, goalInfo, breakInfo);
  db.prepare("UPDATE combos SET status='generated', generated_plan=? WHERE id=?")
    .run(JSON.stringify(result), combo.id);
  res.json({ id: combo.id, result });
}));

// ---------- 创意信条(长期打法,注入推荐与生成) ----------
app.post('/api/signals', wrap(async (req, res) => {
  const content = (req.body.content || '').trim();
  if (!content) return res.status(400).json({ error: '信条内容不能为空' });
  const id = uid('sig');
  db.prepare('INSERT INTO signals (id,content,source,enabled,created_at) VALUES (?,?,?,1,?)')
    .run(id, content.slice(0, 200), req.body.source || '手动', now());
  res.json({ id });
}));

app.put('/api/signals/:id', wrap(async (req, res) => {
  const s = db.prepare('SELECT * FROM signals WHERE id = ?').get(req.params.id);
  if (!s) return res.status(404).json({ error: '信条不存在' });
  const { content, enabled } = req.body;
  db.prepare('UPDATE signals SET content=?, enabled=? WHERE id=?').run(
    content !== undefined ? String(content).trim().slice(0, 200) : s.content,
    enabled !== undefined ? (enabled ? 1 : 0) : s.enabled,
    s.id
  );
  res.json({ ok: true });
}));

app.delete('/api/signals/:id', wrap(async (req, res) => {
  db.prepare('DELETE FROM signals WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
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
