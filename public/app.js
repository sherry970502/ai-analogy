/* 创意连连看 — 前端(vanilla JS 单页应用) */
'use strict';

// ---------- 全局状态 ----------
let S = null;                 // 服务端全量状态
let activeTab = 'workbench';
let currentCreativeId = null; // 当前创意
let sel = {};                 // 矩阵勾选: slotId -> {mode:'params', ids:[..]} | {mode:'wildcard'}
let comboUi = {};             // comboId -> 'generating' | 'error'
let draft = null;             // 解构确认草稿
let decomposing = false;
let pendingInput = '';        // 起点输入区暂存文本
let ctxExpanded = false;      // 当前创意原文是否展开
let libSelectedId = null;     // 库管理:当前选中的库
let mergePick = [];
let aiSuggest = null;         // 库管理 AI 补充:{ dbId, loading, items:[{label,reason,include}] }
let recommending = false;     // 工作台:AI 推荐组合进行中(false | 'steady' | 'breakthrough')
let goalText = '';            // 起点:命题模式输入暂存
let goalRunning = false;      // 命题模式:AI 理解/推荐进行中
let goalDraft = null;         // 命题确认草稿:{ goal, title, interpretation, structure_id, fit, why }
let expandedCreativeId = null;
let expandedComboId = null;   // 创意库:展开查看的收藏方案

// ---------- 工具 ----------
const $ = (q) => document.querySelector(q);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(method, url, body) {
  const resp = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `请求失败 (${resp.status})`);
  return data;
}

let toastTimer;
function toast(msg, ms = 3000) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

async function loadState() {
  S = await api('GET', '/api/state');
  $('#key-warning').classList.toggle('hidden', S.api_key_configured);
  // 不默认选中任何创意:工作台以"投入新创意 / 选择已有创意"为起点
  if (currentCreativeId && !S.creatives.find((c) => c.id === currentCreativeId)) currentCreativeId = null;
}

const byId = (arr, id) => arr.find((x) => x.id === id);
const paramsOfDb = (dbId) => S.parameters.filter((p) => p.variable_db_id === dbId);
const structureOfCreative = (c) => byId(S.structures, c.structure_id);

function usageCount(paramId) {
  let n = 0;
  for (const c of S.combos) {
    for (const v of Object.values(c.selections)) {
      if (Array.isArray(v) && v.includes(paramId)) n++;
    }
  }
  return n;
}

function sortedParams(vdb) {
  const list = paramsOfDb(vdb.id).slice();
  const mode = (vdb.config && vdb.config.default_sort) || 'created';
  if (mode === 'usage') list.sort((a, b) => usageCount(b.id) - usageCount(a.id));
  else if (mode === 'tag') {
    const rank = (p) => (p.tags.includes('ai_invented') ? 0 : 1);
    list.sort((a, b) => rank(a) - rank(b));
  }
  return list;
}

// ---------- 渲染分发 ----------
function render() {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === activeTab));
  document.querySelectorAll('.tab').forEach((t) => t.classList.add('hidden'));
  $(`#tab-${activeTab}`).classList.remove('hidden');
  if (activeTab === 'workbench') renderWorkbench();
  if (activeTab === 'results') renderResults();
  if (activeTab === 'creatives') renderCreatives();
  if (activeTab === 'library') renderLibrary();
}

// ============================================================
// 工作台:投入创意 → AI 解构 → 结构/参数确认 → 连连看选择
// ============================================================
function renderWorkbench() {
  const el = $('#tab-workbench');

  // 解构确认态
  if (draft) { el.innerHTML = confirmHtml(); return; }
  // 命题理解确认态
  if (goalDraft) { el.innerHTML = goalConfirmHtml(); return; }

  // ---------- 起点态:两件独立的事——解构入库 / 举一反三 ----------
  if (!currentCreativeId) {
    const inputCard = `
      <div class="card">
        <h2 style="margin-top:0">① 解构新创意,入库 <span class="muted" style="font-weight:400">独立环节:AI 精准解构 → 检查结构/变量/参数的补充 → 确认入库</span></h2>
        <textarea id="new-creative-input" rows="4"
          placeholder="粘贴一段创意描述,例如:针对我们的 AI 员工产品,想和众筹平台合作……"
          oninput="App.keepInput(this.value)">${esc(pendingInput)}</textarea>
        <div class="toolbar">
          <button class="primary" onclick="App.decompose()" ${decomposing ? 'disabled' : ''}>
            ${decomposing ? '<span class="spinner"></span> AI 解构中…' : '⚡ AI 解构'}
          </button>
          ${!S.api_key_configured ? '<span class="muted" style="color:#b45309">需先配置 ANTHROPIC_API_KEY</span>' : ''}
        </div>
      </div>`;

    const goalCard = `
      <div class="card">
        <h2 style="margin-top:0">② 带着问题来,让 AI 连连看 <span class="muted" style="font-weight:400">没有现成创意?描述你的目标,AI 从库里选结构并直接推荐组合</span></h2>
        <textarea id="goal-input" rows="3"
          placeholder="例如:给 101PPT 教育资产找一条新的变现路径…"
          oninput="App.keepGoal(this.value)">${esc(goalText)}</textarea>
        <div class="toolbar">
          <button class="primary" onclick="App.goalRun()" ${goalRunning || !S.api_key_configured ? 'disabled' : ''}>
            ${goalRunning ? '<span class="spinner"></span> AI 选结构并推荐中…' : '🎯 AI 选结构并推荐组合'}
          </button>
          ${!S.api_key_configured ? '<span class="muted" style="color:#b45309">需先配置 ANTHROPIC_API_KEY</span>' : ''}
        </div>
      </div>`;

    const pickRows = S.creatives.map((c) => {
      const st = structureOfCreative(c);
      const combosOfC = S.combos.filter((x) => x.creative_id === c.id);
      return `<div class="staged-item" style="cursor:pointer" onclick="App.openInWorkbench('${c.id}')">
        <div class="formula">
          ${c.kind === 'goal' ? '<span class="tag ai_invented">🎯 命题</span> ' : ''}<b>${esc(c.title)}</b>
          <span class="muted">· ${esc(st ? st.name : '?')} · 组合 ${combosOfC.length} 个(收藏 ${combosOfC.filter((x) => x.starred).length})</span>
          <div class="muted">${esc(c.raw_input.slice(0, 60))}${c.raw_input.length > 60 ? '…' : ''}</div>
        </div>
        <button class="small primary">举一反三 →</button>
      </div>`;
    }).join('');

    const pickCard = S.creatives.length ? `
      <div class="card">
        <h2 style="margin-top:0">③ 选择一个创意结构,开始举一反三 <span class="muted" style="font-weight:400">基于该结构的全部变量与参数,组合生成新方案</span></h2>
        ${pickRows}
      </div>` : '';

    el.innerHTML = inputCard + goalCard + pickCard;
    return;
  }

  // ---------- 工作态:已选定创意 ----------
  const creative = byId(S.creatives, currentCreativeId);
  const structure = structureOfCreative(creative);

  // 当前创意上下文卡:创意原文保留在工作台上
  const rawShort = creative.raw_input.length > 72 ? creative.raw_input.slice(0, 72) + '…' : creative.raw_input;
  const ctxCard = `
    <div class="card">
      <div class="toolbar" style="margin:0">
        <button class="small" onclick="App.backToStart()">← 起点</button>
        <label>${creative.kind === 'goal' ? '当前命题' : '当前创意'}</label>
        ${creative.kind === 'goal' ? '<span class="tag ai_invented">🎯</span>' : ''}
        <b>${esc(creative.title)}</b>
        <span class="muted">结构:${esc(structure.name)}</span>
        <span style="margin-left:auto"></span>
        <button class="small" onclick="App.toggleCtx()">${ctxExpanded ? '收起原文' : '查看原文'}</button>
      </div>
      <div class="creative-full" style="margin-top:8px;${ctxExpanded ? '' : 'color:#7a8194'}">${esc(ctxExpanded ? creative.raw_input : rawShort)}</div>
    </div>`;

  // 竖列矩阵
  const cols = structure.slots.map((slot, i) => {
    const vdb = byId(S.variable_dbs, slot.variable_db_id);
    const cur = sel[slot.id];
    let chips = '';
    if (vdb) {
      chips = sortedParams(vdb).map((p) => {
        const selected = cur && cur.mode === 'params' && cur.ids.includes(p.id);
        const tip = p.note ? `${p.label} — ${p.note}` : p.label;
        return `<span class="chip ${selected ? 'selected' : ''}"
          title="${esc(tip)}" onclick="App.toggleParam('${slot.id}','${p.id}',${slot.multi_select ? 1 : 0})"><span class="chip-t">${esc(p.label)}</span></span>`;
      }).join('');
    }
    const wildSelected = cur && cur.mode === 'wildcard';
    const col = `<div class="matrix-col">
      <div class="col-head">
        <div class="slot-name">${esc(slot.name)}${slot.multi_select ? ' <span class="muted">多选</span>' : ''}</div>
        <div class="db-anchor ${vdb ? 'ok' : 'placeholder'}">${vdb ? `⚓ ${esc(vdb.name)}${vdb.status === 'provisional' ? '(临时)' : ''}` : '⚠ 绑定库已删除'}</div>
      </div>
      <div class="chips-actions">
        <span class="chip wildcard ${wildSelected ? 'selected' : ''}" onclick="App.toggleWildcard('${slot.id}')">✳ 让 AI 发明</span>
        ${vdb ? `<span class="chip add-new" onclick="App.addParamInline('${vdb.id}')">+ 创造新参数</span>` : '<span></span>'}
      </div>
      <div class="chips-wrap">${chips || '<span class="muted" style="font-size:12px">该库暂无参数</span>'}</div>
    </div>`;
    return (i > 0 ? '<div class="col-sep">×</div>' : '') + col;
  }).join('');

  // 暂存区
  const queued = S.combos.filter((c) => c.creative_id === currentCreativeId && c.status === 'queued');
  const stagedHtml = queued.length ? queued.map((c) => {
    const st = comboUi[c.id];
    const badge = st === 'generating' ? '<span class="status-badge generating"><span class="spinner"></span> 生成中</span>'
      : st === 'error' ? `<span class="status-badge error">失败</span> <button class="small" onclick="App.generateOne('${c.id}')">重试</button>`
      : '<span class="status-badge queued">待生成</span>';
    return `<div class="staged-item">
      <div class="formula">${comboFormula(c, structure)}${comboNoteHtml(c)}</div>
      ${badge}
      <button class="small danger" onclick="App.deleteCombo('${c.id}')">删除</button>
    </div>`;
  }).join('') : `<div class="muted">暂存区为空。手动点选参数拼公式,或点「✨ AI 推荐组合」让 AI 先给几个。</div>`;

  // 悬浮公式操作栏(始终可见)
  const formulaHtml = structure.slots.map((slot) => {
    const cur = sel[slot.id];
    if (cur && cur.mode === 'wildcard') return `[✳AI发明]`;
    if (cur && cur.mode === 'params' && cur.ids.length) {
      const labels = cur.ids.map((id) => byId(S.parameters, id)?.label || '?');
      return `[${esc(labels.join(' + '))}]`;
    }
    return `<span class="empty-slot">[AI自选]</span>`;
  }).join(' × ');
  const anySelected = Object.values(sel).some((v) => v.mode === 'wildcard' || (v.ids && v.ids.length));
  const generating = Object.values(comboUi).includes('generating');

  el.innerHTML = `
    ${ctxCard}
    <div class="card">
      <div class="matrix-grid">${cols}</div>
    </div>
    <div class="card">
      <div class="toolbar" style="margin:0 0 8px">
        <h2 style="margin:0">组合清单暂存区 <span class="muted">(${queued.length} 个待生成;加入清单不调用 AI)</span></h2>
        <span style="margin-left:auto"></span>
        <button class="small primary" onclick="App.recommend()" ${recommending || !S.api_key_configured ? 'disabled' : ''}
          title="${S.api_key_configured ? 'AI 锁住种子创意的制胜核心,只变 1-2 格,推荐 5 个组合进暂存区' : '需先配置 ANTHROPIC_API_KEY'}">
          ${recommending === 'steady' ? '<span class="spinner"></span> AI 推荐中…' : '✨ AI 推荐组合'}
        </button>
        <button class="small" onclick="App.recommend('breakthrough')" ${recommending || !S.api_key_configured ? 'disabled' : ''}
          style="border-color:#fca5a5;color:#b91c1c"
          title="${S.api_key_configured ? '反着来:AI 找出创意的制胜核心与隐含前提,逐条推翻,推荐 5 个变革式组合' : '需先配置 ANTHROPIC_API_KEY'}">
          ${recommending === 'breakthrough' ? '<span class="spinner"></span> 推翻前提中…' : '🚀 突破推荐'}
        </button>
      </div>
      ${stagedHtml}
    </div>
    <div class="formula-bar fixed">
      <div class="formula-text">${formulaHtml}</div>
      <button onclick="App.clearSel()" ${anySelected ? '' : 'disabled'}>清空</button>
      <button class="primary" onclick="App.stageCombo()" ${anySelected ? '' : 'disabled'}>加入组合清单</button>
      <button class="primary" onclick="App.generateAll()" ${queued.length && !generating ? '' : 'disabled'}>
        ${generating ? '<span class="spinner"></span> 生成中…' : `一键生成(${queued.length})`}
      </button>
    </div>`;
}

function comboFormula(combo, structure) {
  return structure.slots.map((slot) => {
    const v = combo.selections[slot.id];
    if (v === 'WILDCARD') return `[✳AI发明]`;
    if (!v || v === 'AUTO' || (Array.isArray(v) && !v.length)) return `[AI自选]`;
    return `[${esc(v.map((id) => byId(S.parameters, id)?.label || '(已删参数)').join(' + '))}]`;
  }).join(' × ');
}

// AI 推荐的组合带 {axis, reason, broken?}:显示变异轴徽章 + 突破标记 + 推荐理由
function comboNoteHtml(combo) {
  const n = combo.note;
  if (!n || (!n.axis && !n.reason && !n.broken)) return '';
  const axisTag = n.axis ? `<span class="tag ai_invented">✨ ${esc(n.axis)}</span> ` : '';
  const brokenTag = n.broken ? `<span class="tag broken">🚀 推翻:${esc(n.broken)}</span> ` : '';
  return `<div class="muted" style="margin-top:2px">${axisTag}${brokenTag}${esc(n.reason || '')}</div>`;
}

// ============================================================
// 方案结果:生成结果与收藏历史(独立页)
// ============================================================
function renderResults() {
  const el = $('#tab-results');
  if (!S.creatives.length) {
    el.innerHTML = '<div class="card muted">还没有创意。先去工作台投入一个创意。</div>';
    return;
  }
  if (!currentCreativeId) {
    const pickRows = S.creatives.map((c) => {
      const combosOfC = S.combos.filter((x) => x.creative_id === c.id && x.status === 'generated');
      return `<div class="staged-item" style="cursor:pointer" onclick="App.pickForResults('${c.id}')">
        <div class="formula"><b>${esc(c.title)}</b> <span class="muted">· 已生成方案 ${combosOfC.length} 个(收藏 ${combosOfC.filter((x) => x.starred).length})</span></div>
        <button class="small">查看 →</button>
      </div>`;
    }).join('');
    el.innerHTML = `<div class="card"><h2 style="margin-top:0">选择要查看方案的创意</h2>${pickRows}</div>`;
    return;
  }
  const creative = byId(S.creatives, currentCreativeId);
  const structure = structureOfCreative(creative);
  const creativeOptions = S.creatives.map((c) =>
    `<option value="${c.id}" ${c.id === currentCreativeId ? 'selected' : ''}>${esc(c.title)}</option>`).join('');

  const queued = S.combos.filter((c) => c.creative_id === currentCreativeId && c.status === 'queued');
  // 只展示待处理(未收藏)的结果:收藏后归档进创意库,丢弃则删除,本页不会无限变长
  const pending = S.combos.filter((c) => c.creative_id === currentCreativeId && c.status === 'generated' && !c.starred);
  const starredCount = S.combos.filter((c) => c.creative_id === currentCreativeId && c.starred).length;
  const generating = Object.values(comboUi).includes('generating');

  const resultsHtml = pending.length ? pending.slice().reverse().map((c) => resultCardHtml(c, structure)).join('')
    : `<div class="muted card">没有待处理的方案。生成后在这里逐个审阅:收藏的进「创意库 → 收藏的方案」,不要的丢弃。</div>`;

  el.innerHTML = `
    <div class="card">
      <div class="toolbar" style="margin:0">
        <label>创意</label>
        <select style="width:auto;min-width:200px" onchange="App.switchCreative(this.value)">${creativeOptions}</select>
        <span class="muted" style="margin-left:auto">待处理 ${pending.length} 个 · 已收藏 ${starredCount} 个(在创意库查看)${queued.length ? ` · 暂存区 ${queued.length} 个待生成` : ''}</span>
        ${queued.length ? `<button class="small primary" onclick="App.generateAll()" ${generating ? 'disabled' : ''}>${generating ? '生成中…' : `一键生成(${queued.length})`}</button>` : ''}
      </div>
    </div>
    ${resultsHtml}`;
}

function resultCardHtml(c, structure) {
  const plan = c.generated_plan && c.generated_plan.plan;
  const fills = (c.generated_plan && c.generated_plan.wildcard_fills) || [];
  const fillsHtml = fills.map((f) => {
    const slot = structure.slots.find((s) => s.name === f.slot_name) || structure.slots[0];
    return `<div class="wildcard-fill">✳ <b>AI 发明参数</b> · ${esc(f.slot_name)} → <b>${esc(f.invented_label)}</b>
      <div class="muted">${esc(f.reason || '')}</div>
      <button class="small" onclick="App.adoptWildcard('${slot ? slot.variable_db_id : ''}', this)" data-label="${esc(f.invented_label)}">一键收录进变量库</button>
    </div>`;
  }).join('');
  const sec = (label, text) => text ? `<div class="plan-section"><div class="plan-label">${label}</div><div>${esc(text)}</div></div>` : '';
  return `<div class="result-card card">
    <h4>${plan && plan.name ? esc(plan.name) : '方案'} ${c.starred ? '<span style="color:#d97706">★已收藏</span>' : ''}</h4>
    <div class="muted" style="margin-bottom:6px">${comboFormula(c, structure)}</div>
    ${comboNoteHtml(c)}
    ${fillsHtml}
    ${plan ? sec('这是什么模式', plan.summary) + sec('具体应用场景', plan.scenario) + sec('为什么成立', plan.structure_logic) + sec('主要风险', plan.risks) + sec('一周内最小验证动作', plan.min_validation) : '<div class="muted">方案数据缺失</div>'}
    <div class="toolbar">
      <button class="small ${c.starred ? '' : 'primary'}" onclick="App.toggleStar('${c.id}', ${c.starred ? 0 : 1})">${c.starred ? '取消收藏(移回待处理)' : '★ 收藏进创意库'}</button>
      <button class="small" onclick="App.saveSignalFrom(this.dataset.content)" data-content="${esc((plan && plan.summary) || '')}"
        title="把这个方案的打法提炼成一句信条,以后 AI 推荐/生成会默认纳入考虑">⭐ 存为信条</button>
      <button class="small danger" onclick="App.deleteCombo('${c.id}', ${c.starred ? 1 : 0})">丢弃</button>
    </div>
  </div>`;
}

// ---------- 解构确认:三层增量检查(结构 → 变量 → 参数),确认后入库 ----------
function confirmHtml() {
  const dbOptions = (selectedId) => S.variable_dbs.map((v) =>
    `<option value="${v.id}" ${v.id === selectedId ? 'selected' : ''}>${esc(v.name)}(${v.status === 'formal' ? '正式' : '临时'})</option>`).join('') +
    `<option value="__new__" ${selectedId === '__new__' ? 'selected' : ''}>➕ 库中没有,新增变量库</option>`;

  const isNewStruct = draft.structure.match === 'new';
  const newDbCount = draft.slots.filter((sl) => sl.db_match === 'new').length;

  // 统计新增参数数
  let newParamCount = 0;
  draft.slots.forEach((sl, i) => {
    const anchoredDb = sl.db_match === 'existing' ? byId(S.variable_dbs, sl.db_id) : null;
    const existingLabels = anchoredDb ? new Set(paramsOfDb(anchoredDb.id).map((p) => p.label)) : new Set();
    draft.params.forEach((p) => {
      if (p.slot_index === i && p.label.trim() && !existingLabels.has(p.label.trim()) && p.include) newParamCount++;
    });
  });

  const cols = draft.slots.map((sl, i) => {
    const anchoredDb = sl.db_match === 'existing' ? byId(S.variable_dbs, sl.db_id) : null;
    const existingLabels = anchoredDb ? new Set(paramsOfDb(anchoredDb.id).map((p) => p.label)) : new Set();

    const anchorHtml = anchoredDb
      ? `<div class="db-anchor ok">⚓ 已有变量 → ${esc(anchoredDb.name)}</div>`
      : `<div class="db-anchor placeholder">➕ 补充新变量「${esc(sl.db_name || sl.name)}」</div>`;

    const mapping = isNewStruct ? `
      <div class="confirm-col-tools">
        <select onchange="App.draftSlotDb(${i}, this.value)">${dbOptions(sl.db_match === 'new' ? '__new__' : sl.db_id)}</select>
        ${sl.db_match === 'new' ? `
          <input type="text" placeholder="新变量库名" value="${esc(sl.db_name || '')}" onchange="App.draftSlotEdit(${i},'db_name',this.value)">
          <input type="text" placeholder="描述(可选)" value="${esc(sl.db_description || '')}" onchange="App.draftSlotEdit(${i},'db_description',this.value)">` : ''}
      </div>` : '';

    const paramCards = draft.params.map((p, pi) => {
      if (p.slot_index !== i) return '';
      const exists = p.label && existingLabels.has(p.label.trim());
      if (exists) {
        // 已在库:仅展示,不重复入库,无需任何操作
        return `<div class="confirm-param" style="background:#f5f6f8">
          <div style="display:flex;align-items:center;gap:4px;justify-content:space-between">
            <span>${esc(p.label)}</span><span class="mini-tag exists">已在库</span>
          </div>
        </div>`;
      }
      // 新参数:勾选决定是否入库,可修改文字
      return `<div class="confirm-param">
        <div style="display:flex;align-items:center;gap:4px">
          <label class="tag-toggle" title="勾选=确认新增入库"><input type="checkbox" ${p.include ? 'checked' : ''} onchange="App.draftParamEdit(${pi},'include',this.checked)"></label>
          <input type="text" value="${esc(p.label)}" onchange="App.draftParamEdit(${pi},'label',this.value)">
          <span class="mini-tag isnew">新增</span>
        </div>
        ${p.evidence ? `<div class="muted" style="font-size:11px">依据:${esc(p.evidence)}</div>` : ''}
      </div>`;
    }).join('');

    const col = `<div class="matrix-col">
      <div class="col-head">
        ${isNewStruct
          ? `<input type="text" style="text-align:center;font-weight:700" value="${esc(sl.name)}" onchange="App.draftSlotEdit(${i},'name',this.value)">
             <label class="tag-toggle" style="justify-content:center"><input type="checkbox" ${sl.multi_select ? 'checked' : ''} onchange="App.draftSlotEdit(${i},'multi_select',this.checked)">多选</label>`
          : `<div class="slot-name">${esc(sl.name)}${sl.multi_select ? ' <span class="muted">多选</span>' : ''}</div>`}
        ${anchorHtml}
      </div>
      ${mapping}
      <div class="chips-v">${paramCards || '<div class="muted" style="text-align:center;font-size:12px">原文未涉及该变量<br>无参数补充</div>'}</div>
      <button class="small" onclick="App.draftParamAdd(${i})">+ 手动补充参数</button>
    </div>`;
    return (i > 0 ? '<div class="col-sep">×</div>' : '') + col;
  }).join('');

  const formula = draft.slots.map((sl) => `[${esc(sl.name)}]`).join(' × ');

  // 三层检查摘要
  const checkSummary = `
    <div class="toolbar" style="background:#fafbfc;border:1px solid #e8eaf0;border-radius:8px;padding:8px 12px">
      <span>① 结构:${isNewStruct ? '<b style="color:#b45309">补充新结构类型</b>' : '<b style="color:#15803d">匹配已有,无补充</b>'}</span>
      <span>② 变量:${newDbCount ? `<b style="color:#b45309">补充 ${newDbCount} 个新变量库</b>` : '<b style="color:#15803d">全部已有,无补充</b>'}</span>
      <span>③ 参数:${newParamCount ? `<b style="color:#b45309">补充 ${newParamCount} 个新参数</b>` : '<b style="color:#15803d">全部已在库,无补充</b>'}</span>
    </div>`;

  return `<div class="card">
    <h2 style="margin-top:0">确认解构结果 <span class="muted">(只提取创意中真实出现的内容;确认后写入库,解构环节即完成)</span></h2>
    <div class="creative-full" style="margin-bottom:10px">${esc(draft.raw_input)}</div>
    <div class="toolbar"><label>创意标题</label><input type="text" style="max-width:320px" value="${esc(draft.title)}" onchange="App.draftTitle(this.value)"></div>
    <div class="toolbar">
      <label>结构判定</label>
      ${draft.structure.match === 'existing'
        ? `<b>${esc(byId(S.structures, draft.structure.structure_id)?.name || '?')}</b> <span class="tag original">已有结构类型</span>`
        : `<input type="text" style="max-width:200px" value="${esc(draft.structure.name)}" onchange="App.draftStructName(this.value)">
           <input type="text" style="max-width:340px" value="${esc(draft.structure.description)}" onchange="App.draftStructDesc(this.value)">
           <span class="tag ai_invented">新的结构类型</span>`}
      <span class="muted">公式:${formula}</span>
    </div>
    ${checkSummary}
    <div class="matrix-grid" style="margin-top:10px">${cols}</div>
    <div class="toolbar" style="margin-top:14px">
      <button class="primary" onclick="App.confirmDraft()">✓ 确认入库</button>
      <button onclick="App.discardDraft()">放弃</button>
    </div>
  </div>`;
}

// ---------- 命题理解确认:先对齐"AI 到底懂没懂你的命题",再花钱推荐 ----------
function goalConfirmHtml() {
  const structOptions = S.structures.map((st) =>
    `<option value="${st.id}" ${st.id === goalDraft.structure_id ? 'selected' : ''}>${esc(st.name)}</option>`).join('');
  const fitWarn = goalDraft.fit === 'poor'
    ? `<div class="toolbar" style="background:#fef3c7;border:1px solid #eadfa0;border-radius:8px;padding:8px 12px">
        <span>⚠ AI 认为现有结构都不太贴合你的命题,选了最接近的一个。你可以换个结构,或先解构一个相关创意把更合适的结构养出来。</span>
      </div>` : '';
  return `<div class="card">
    <h2 style="margin-top:0">先确认 AI 有没有理解对你的命题 <span class="muted">(理解无误再推荐,避免跑偏浪费)</span></h2>
    <div class="toolbar" style="margin:0"><label>你的命题</label></div>
    <div class="creative-full" style="margin-bottom:12px">${esc(goalDraft.goal)}</div>

    <label style="font-weight:600">AI 对你命题的理解(可直接改成你真正的意思)</label>
    <textarea id="goal-interp" rows="4" style="margin-top:4px"
      oninput="App.goalDraftEdit('interpretation', this.value)">${esc(goalDraft.interpretation)}</textarea>

    <div class="toolbar" style="margin-top:12px">
      <label>命题标题</label>
      <input type="text" style="max-width:260px" value="${esc(goalDraft.title)}" onchange="App.goalDraftEdit('title', this.value)">
      <label style="margin-left:12px">用哪个结构</label>
      <select style="width:auto;min-width:180px" onchange="App.goalDraftEdit('structure_id', this.value)">${structOptions}</select>
    </div>
    ${goalDraft.why ? `<div class="muted" style="margin-top:6px">AI 选此结构的理由:${esc(goalDraft.why)}</div>` : ''}
    ${fitWarn}

    <div class="toolbar" style="margin-top:14px">
      <button class="primary" onclick="App.goalConfirm()" ${goalRunning ? 'disabled' : ''}>
        ${goalRunning ? '<span class="spinner"></span> 按此理解推荐组合中…' : '✓ 理解无误,推荐 5 个组合'}
      </button>
      <button onclick="App.goalDiscard()" ${goalRunning ? 'disabled' : ''}>放弃</button>
    </div>
  </div>`;
}

// ============================================================
// 创意库:历史创意列表
// ============================================================
function renderCreatives() {
  const el = $('#tab-creatives');
  const list = S.creatives.length ? S.creatives.map((c) => {
    const st = structureOfCreative(c);
    const expanded = expandedCreativeId === c.id;
    const combosOfC = S.combos.filter((x) => x.creative_id === c.id);
    const detail = expanded ? `<tr><td colspan="4">
      <div class="creative-full">${esc(c.raw_input)}</div>
      <div class="muted" style="margin-top:6px">
        结构:${esc(st ? `${st.name} — ${st.description}` : '?')}
        · 公式:${st ? st.slots.map((sl) => `[${esc(sl.name)}]`).join(' × ') : ''}
        · 组合 ${combosOfC.length} 个(已生成 ${combosOfC.filter((x) => x.status === 'generated').length},收藏 ${combosOfC.filter((x) => x.starred).length})
      </div>
    </td></tr>` : '';
    return `<tr>
      <td>${c.kind === 'goal' ? '<span class="tag ai_invented">🎯 命题</span> ' : ''}<b>${esc(c.title)}</b>${expanded ? '' : `<div class="muted" style="max-width:480px">${esc(c.raw_input.slice(0, 60))}${c.raw_input.length > 60 ? '…' : ''}</div>`}</td>
      <td>${esc(st ? st.name : '?')}</td>
      <td class="muted">${c.created_at.slice(0, 10)}</td>
      <td>
        <button class="small" onclick="App.toggleCreativeDetail('${c.id}')">${expanded ? '收起' : '查看全文'}</button>
        <button class="small" onclick="App.openInWorkbench('${c.id}')">打开工作台</button>
        <button class="small" onclick="App.renameCreative('${c.id}')">改标题</button>
        <button class="small danger" onclick="App.deleteCreative('${c.id}')">删除</button>
      </td>
    </tr>${detail}`;
  }).join('') : '<tr><td colspan="4" class="muted">暂无创意,去工作台投入第一个吧。</td></tr>';

  // 收藏的方案:生成结果里被收藏的创意方案,归档在这里
  const starredCombos = S.combos.filter((c) => c.starred && c.status === 'generated');
  const starredRows = starredCombos.length ? starredCombos.slice().reverse().map((c) => {
    const creative = byId(S.creatives, c.creative_id);
    const structure = creative ? structureOfCreative(creative) : null;
    const plan = c.generated_plan && c.generated_plan.plan;
    const name = (plan && plan.name) || '未命名方案';
    const expanded = expandedComboId === c.id;
    const row = `<div class="staged-item" style="cursor:pointer" onclick="App.toggleComboDetail('${c.id}')">
      <div class="formula">
        <b>★ ${esc(name)}</b>
        <span class="muted">· 来自「${esc(creative ? creative.title : '?')}」 · ${c.created_at.slice(0, 10)}</span>
        ${plan && plan.summary ? `<div class="muted">${esc(plan.summary)}</div>` : ''}
      </div>
      <button class="small">${expanded ? '收起' : '查看'}</button>
    </div>`;
    return row + (expanded && structure ? resultCardHtml(c, structure) : '');
  }).join('') : '<div class="muted">还没有收藏的方案。在「方案结果」页收藏后会归档到这里。</div>';

  el.innerHTML = `
    <div class="card">
      <h2 style="margin-top:0">创意列表 <span class="muted">(解构入库的原始创意)</span></h2>
      <table><thead><tr><th>创意</th><th>结构</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${list}</tbody></table>
    </div>
    <div class="card">
      <h2 style="margin-top:0">收藏的方案 <span class="muted">(举一反三生成并收藏的创意方案,共 ${starredCombos.length} 个)</span></h2>
      ${starredRows}
    </div>`;
}

// ============================================================
// 库管理(Tab 切换,一库一屏)
// ============================================================
function renderLibrary() {
  const el = $('#tab-library');
  if (!libSelectedId || !byId(S.variable_dbs, libSelectedId)) libSelectedId = S.variable_dbs[0]?.id || null;

  const tabs = S.variable_dbs.map((v) => `
    <span class="lib-tab ${libSelectedId === v.id ? 'active' : ''}" onclick="App.selectLib('${v.id}')">
      ${esc(v.name)}${v.status === 'provisional' ? ' <span class="cnt">临时</span>' : ''}<span class="cnt">${v.param_count}</span>
    </span>`).join('') +
    `<button class="small" onclick="App.newDb()">+ 新建变量库</button>`;

  const panel = dbPanelHtml(byId(S.variable_dbs, libSelectedId));

  const structRows = S.structures.map((st) => `<tr>
    <td><b>${esc(st.name)}</b><div class="muted">${esc(st.description)}</div></td>
    <td>${st.slots.map((sl) => `${esc(sl.name)} → ${esc(sl.variable_db_name || '?')}${sl.multi_select ? '(多选)' : ''}`).join('<br>')}</td>
    <td class="muted">${S.creatives.filter((c) => c.structure_id === st.id).length} 个创意使用</td>
  </tr>`).join('');

  const signalRows = (S.signals || []).length ? S.signals.map((sg) => `
    <div class="staged-item">
      <div class="formula" style="${sg.enabled ? '' : 'opacity:.45'}">${esc(sg.content)}
        <span class="muted">· ${esc(sg.source)} · ${sg.created_at.slice(0, 10)}</span></div>
      <label class="tag-toggle"><input type="checkbox" ${sg.enabled ? 'checked' : ''} onchange="App.toggleSignal('${sg.id}', this.checked)">启用</label>
      <button class="small" onclick="App.editSignal('${sg.id}')">改</button>
      <button class="small danger" onclick="App.deleteSignal('${sg.id}')">删</button>
    </div>`).join('') : '<div class="muted">还没有信条。在「方案结果」里对好方案点「⭐ 存为信条」,或在这里手动添加。</div>';

  el.innerHTML = `
    <div class="card">
      <div class="lib-tabs">${tabs}</div>
      ${panel}
    </div>
    <div class="card">
      <div class="toolbar" style="margin:0 0 8px">
        <h2 style="margin:0">创意信条 <span class="muted">(你的长期打法,启用中的会自动注入 AI 推荐与方案生成)</span></h2>
        <span style="margin-left:auto"></span>
        <button class="small" onclick="App.addSignal()">+ 手动添加信条</button>
      </div>
      ${signalRows}
    </div>
    <div class="card">
      <h2 style="margin-top:0">结构列表</h2>
      <table><thead><tr><th>结构</th><th>槽位 → 变量库</th><th>使用情况</th></tr></thead><tbody>${structRows}</tbody></table>
    </div>`;
}

function dbPanelHtml(v) {
  if (!v) return '<div class="muted">暂无变量库</div>';
  const cfg = v.config || {};
  const locked = cfg.locked;
  const rows = sortedParams(v).map((p) => {
    const src = p.source_creative_id ? byId(S.creatives, p.source_creative_id) : null;
    const tags = p.tags.map((t) => `<span class="tag ${t}">${{ ai_invented: 'AI发明' }[t] || t}</span>`).join('');
    return `<tr>
      <td><input type="checkbox" ${mergePick.includes(p.id) ? 'checked' : ''} onchange="App.mergeToggle('${p.id}')"> ${esc(p.label)}</td>
      <td>${tags}${p.note ? `<div class="muted">${esc(p.note)}</div>` : ''}</td>
      <td class="muted">${src ? esc(src.title) : '手动/其他'}</td>
      <td class="muted">${p.created_at.slice(0, 10)} · 被引用 ${usageCount(p.id)} 次</td>
      <td>
        <button class="small" ${locked ? 'disabled title="该库已锁定编辑"' : ''} onclick="App.editParam('${p.id}')">改</button>
        <button class="small danger" ${locked ? 'disabled' : ''} onclick="App.deleteParam('${p.id}')">删</button>
      </td>
    </tr>`;
  }).join('');

  return `
    <div class="toolbar" style="margin-top:10px">
      <h2 style="margin:0">${esc(v.name)}</h2>
      <span class="muted">${esc(v.description)}</span>
      ${v.status === 'formal' ? '<span class="status-badge generated">正式</span>'
        : `<span class="status-badge queued">临时</span> <button class="small" onclick="App.promoteDb('${v.id}')">转正</button>`}
      <span class="muted">被 ${v.ref_creatives} 个创意引用</span>
      <span style="margin-left:auto"></span>
      <button class="small" onclick="App.renameDb('${v.id}')">重命名</button>
      <button class="small danger" onclick="App.deleteDb('${v.id}')">删除库</button>
    </div>
    <div class="toolbar">
      <label>单库配置:</label>
      <select style="width:auto;font-size:12px" onchange="App.dbConfig('${v.id}','ai_append',this.value)">
        <option value="confirm" ${cfg.ai_append !== 'auto' ? 'selected' : ''}>AI追加需确认</option>
        <option value="auto" ${cfg.ai_append === 'auto' ? 'selected' : ''}>AI自动追加</option>
      </select>
      <select style="width:auto;font-size:12px" onchange="App.dbConfig('${v.id}','default_sort',this.value)">
        <option value="created" ${(cfg.default_sort || 'created') === 'created' ? 'selected' : ''}>按创建时间</option>
        <option value="usage" ${cfg.default_sort === 'usage' ? 'selected' : ''}>按引用次数</option>
        <option value="tag" ${cfg.default_sort === 'tag' ? 'selected' : ''}>按标签</option>
      </select>
      <label class="tag-toggle"><input type="checkbox" ${locked ? 'checked' : ''} onchange="App.dbConfig('${v.id}','locked',this.checked)">锁定编辑</label>
    </div>
    <div class="toolbar">
      <button class="small primary" ${locked ? 'disabled title="该库已锁定编辑"' : ''} onclick="App.addParam('${v.id}')">+ 新增参数</button>
      <button class="small" ${locked || !S.api_key_configured ? 'disabled' : ''} title="${locked ? '该库已锁定编辑' : (!S.api_key_configured ? '需先配置 ANTHROPIC_API_KEY' : '基于现有参数,让 AI 补充更多同维度参数')}" onclick="App.aiExpand('${v.id}')">✨ AI 补充参数</button>
      <button class="small" onclick="App.mergeParams()" ${mergePick.length === 2 ? '' : 'disabled'}>归并选中的 2 个参数</button>
      <span class="muted">勾选两个重复参数后归并(保留先勾选的那个)</span>
    </div>
    ${aiSuggestHtml(v)}
    <table><thead><tr><th>参数</th><th>标签/备注</th><th>来源创意</th><th>元数据</th><th>操作</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5" class="muted">该库还没有参数</td></tr>'}</tbody></table>`;
}

// AI 补充参数:候选面板(仅当前库、当前打开时展示)
function aiSuggestHtml(v) {
  if (!aiSuggest || aiSuggest.dbId !== v.id) return '';
  if (aiSuggest.loading) {
    return `<div class="ai-suggest"><div class="muted"><span class="spinner"></span> AI 正在基于「${esc(v.name)}」现有参数举一反三补充中…</div></div>`;
  }
  if (!aiSuggest.items.length) {
    return `<div class="ai-suggest">
      <div class="ai-suggest-head"><b>✨ AI 补充参数</b> <span class="muted">没有可补充的新参数(或都与现有参数重复)</span>
        <span style="margin-left:auto"></span>
        <button class="small" onclick="App.aiExpandRetry('${v.id}')">重新生成</button>
        <button class="small" onclick="App.aiSuggestClose()">关闭</button>
      </div></div>`;
  }
  const chosen = aiSuggest.items.filter((it) => it.include).length;
  const cards = aiSuggest.items.map((it, i) => `
    <label class="ai-sugg-item ${it.include ? 'on' : ''}">
      <input type="checkbox" ${it.include ? 'checked' : ''} onchange="App.aiSuggestToggle(${i}, this.checked)">
      <div class="ai-sugg-body">
        <input type="text" class="ai-sugg-label" value="${esc(it.label)}" onclick="event.preventDefault()" onchange="App.aiSuggestEdit(${i}, this.value)">
        ${it.reason ? `<div class="muted">${esc(it.reason)}</div>` : ''}
      </div>
    </label>`).join('');
  return `<div class="ai-suggest">
    <div class="ai-suggest-head">
      <b>✨ AI 补充候选</b>
      <span class="muted">勾选要加入「${esc(v.name)}」的参数(可改文字)· 已选 ${chosen}/${aiSuggest.items.length}</span>
      <span style="margin-left:auto"></span>
      <button class="small" onclick="App.aiSuggestAll(true)">全选</button>
      <button class="small" onclick="App.aiSuggestAll(false)">全不选</button>
      <button class="small" onclick="App.aiExpandRetry('${v.id}')">重新生成</button>
    </div>
    <div class="ai-sugg-grid">${cards}</div>
    <div class="toolbar" style="margin-bottom:0">
      <button class="small primary" ${chosen ? '' : 'disabled'} onclick="App.aiSuggestConfirm('${v.id}')">✓ 加入选中的 ${chosen} 个参数</button>
      <button class="small" onclick="App.aiSuggestClose()">取消</button>
    </div>
  </div>`;
}

// ============================================================
// 交互动作
// ============================================================
const App = {
  // ---- 工作台 ----
  backToStart() { currentCreativeId = null; sel = {}; ctxExpanded = false; render(); },
  pickForResults(id) { currentCreativeId = id; render(); },
  keepInput(v) { pendingInput = v; },
  toggleCtx() { ctxExpanded = !ctxExpanded; render(); },
  switchCreative(id) { currentCreativeId = id; sel = {}; ctxExpanded = false; render(); },
  clearSel() { sel = {}; render(); },

  toggleParam(slotId, paramId, multi) {
    const cur = sel[slotId];
    if (cur && cur.mode === 'wildcard') sel[slotId] = { mode: 'params', ids: [] };
    if (!sel[slotId] || sel[slotId].mode !== 'params') sel[slotId] = { mode: 'params', ids: [] };
    const ids = sel[slotId].ids;
    const i = ids.indexOf(paramId);
    if (i >= 0) ids.splice(i, 1);
    else if (multi) ids.push(paramId);
    else sel[slotId].ids = [paramId];
    render();
  },

  toggleWildcard(slotId) {
    const cur = sel[slotId];
    if (cur && cur.mode === 'wildcard') delete sel[slotId];
    else sel[slotId] = { mode: 'wildcard' };
    render();
  },

  // 工作台内直接创造新参数
  async addParamInline(dbId) {
    const vdb = byId(S.variable_dbs, dbId);
    if (vdb && vdb.config && vdb.config.locked) return toast(`「${vdb.name}」已锁定编辑`);
    const label = prompt(`为「${vdb ? vdb.name : ''}」创造一个新参数`);
    if (!label) return;
    try {
      await api('POST', '/api/parameters', { variable_db_id: dbId, label, tags: [], source_creative_id: currentCreativeId });
      await loadState(); render();
      toast(`已新增「${label}」,点击即可选用`);
    } catch (e) { toast(`新增失败:${e.message}`); }
  },

  async stageCombo() {
    const creative = byId(S.creatives, currentCreativeId);
    const structure = structureOfCreative(creative);
    const selections = {};
    for (const slot of structure.slots) {
      const cur = sel[slot.id];
      if (cur && cur.mode === 'wildcard') selections[slot.id] = 'WILDCARD';
      else if (cur && cur.ids && cur.ids.length) selections[slot.id] = cur.ids;
      else selections[slot.id] = 'AUTO';
    }
    try {
      await api('POST', '/api/combos', { creative_id: currentCreativeId, selections });
      sel = {};
      await loadState(); render();
      toast('已加入组合清单(未调用 AI)');
    } catch (e) { toast(`加入失败:${e.message}`); }
  },

  async deleteCombo(id, starred) {
    if (starred && !confirm('该组合已收藏,确定丢弃?')) return;
    try { await api('DELETE', `/api/combos/${id}`); await loadState(); render(); }
    catch (e) { toast(`删除失败:${e.message}`); }
  },

  async toggleStar(id, starred) {
    try { await api('POST', `/api/combos/${id}/star`, { starred: !!starred }); await loadState(); render(); }
    catch (e) { toast(`操作失败:${e.message}`); }
  },

  async generateOne(id) {
    comboUi[id] = 'generating'; render();
    try {
      await api('POST', `/api/combos/${id}/generate`);
      delete comboUi[id];
    } catch (e) {
      comboUi[id] = 'error';
      toast(`生成失败:${e.message}`, 5000);
    }
    await loadState(); render();
  },

  async generateAll() {
    const queued = S.combos.filter((c) => c.creative_id === currentCreativeId && c.status === 'queued');
    if (!queued.length) return;
    queued.forEach((c) => { comboUi[c.id] = 'generating'; });
    activeTab = 'results'; // 生成过程与结果都在「方案结果」页看
    render();
    const results = await Promise.allSettled(queued.map((c) =>
      api('POST', `/api/combos/${c.id}/generate`).then(() => { delete comboUi[c.id]; })
        .catch((e) => { comboUi[c.id] = 'error'; throw e; })
    ));
    const failed = results.filter((r) => r.status === 'rejected').length;
    await loadState(); render();
    toast(failed ? `生成完成:${queued.length - failed} 成功,${failed} 失败(回工作台暂存区可重试)` : `全部 ${queued.length} 个方案生成完成`);
  },

  // AI 推荐组合:一次产出 5 个进暂存区,由用户审阅后再一键生成。
  // 缺省=稳妥(控制变量式举一反三);mode='breakthrough'=突破(推翻制胜核心与隐含前提)
  async recommend(mode) {
    if (recommending || !currentCreativeId) return;
    recommending = mode === 'breakthrough' ? 'breakthrough' : 'steady'; render();
    try {
      const r = await api('POST', `/api/creatives/${currentCreativeId}/recommend`,
        mode === 'breakthrough' ? { mode: 'breakthrough' } : undefined);
      await loadState();
      if (mode === 'breakthrough') {
        const asMsg = (r.assumptions || []).length ? `;识别的隐含前提:${r.assumptions.join('、')}` : '';
        toast(`🚀 AI 推荐了 ${r.inserted} 个突破组合进暂存区${r.skipped ? `,跳过重复 ${r.skipped} 个` : ''}${asMsg}`, 9000);
      } else {
        const coreMsg = (r.core || []).length
          ? `;AI 判定的制胜核心:${r.core.map((c) => `${c.slot_name}=${byId(S.parameters, c.param_id)?.label || '?'}`).join('、')}`
          : '';
        toast(`AI 推荐了 ${r.inserted} 个组合进暂存区${r.skipped ? `,跳过重复 ${r.skipped} 个` : ''}${coreMsg}`, 7000);
      }
    } catch (e) {
      toast(`推荐失败:${e.message}`, 6000);
    }
    recommending = false; render();
  },

  // ---- 命题模式:目标 → AI 理解并选结构(第1步)→ 用户确认 → 推荐(第2步)----
  keepGoal(v) { goalText = v; },

  async goalRun() {
    const goal = ($('#goal-input')?.value || goalText).trim();
    if (!goal) return toast('请先描述你的目标');
    goalText = goal;
    goalRunning = true; render();
    try {
      const r = await api('POST', '/api/goal/interpret', { goal });
      goalDraft = { goal, title: r.goal_title, interpretation: r.interpretation, structure_id: r.structure_id, fit: r.fit, why: r.why };
      goalText = '';
    } catch (e) {
      toast(`理解失败:${e.message}(输入已保留,可重试)`, 6000);
    }
    goalRunning = false; render();
  },

  goalDraftEdit(k, v) { goalDraft[k] = v; if (k === 'structure_id') render(); },
  goalDiscard() { if (confirm('放弃本次命题?')) { goalDraft = null; render(); } },

  async goalConfirm() {
    const g = goalDraft;
    if (!g.interpretation.trim()) return toast('请先填写/确认 AI 对命题的理解');
    goalRunning = true; render();
    try {
      const r = await api('POST', '/api/goal/confirm', {
        goal: g.goal, interpretation: g.interpretation.trim(), title: g.title, structure_id: g.structure_id,
      });
      goalDraft = null;
      await loadState();
      currentCreativeId = r.creative_id; sel = {}; ctxExpanded = false;
      render();
      toast(`已按你确认的理解,用「${r.structure_name}」推荐了 ${r.inserted} 个组合进暂存区`, 8000);
    } catch (e) {
      toast(`推荐失败:${e.message}`, 6000);
    }
    goalRunning = false; render();
  },

  async deleteCreative(id) {
    const c = byId(S.creatives, id);
    const n = S.combos.filter((x) => x.creative_id === id).length;
    const starred = S.combos.filter((x) => x.creative_id === id && x.starred).length;
    if (!confirm(`删除${c.kind === 'goal' ? '命题' : '创意'}「${c.title}」及其全部 ${n} 个组合${starred ? `(含 ${starred} 个已收藏方案)` : ''}?\n已入库的参数会保留在变量库中。此操作不可恢复。`)) return;
    await api('DELETE', `/api/creatives/${id}`);
    if (currentCreativeId === id) currentCreativeId = null;
    await loadState(); render(); toast('已删除');
  },

  // ---- 创意信条 ----
  async saveSignalFrom(defaultText) {
    const content = prompt('提炼为一句可复用的打法信条(以后 AI 推荐/生成会默认纳入考虑)', defaultText || '');
    if (!content || !content.trim()) return;
    try {
      await api('POST', '/api/signals', { content: content.trim(), source: '从方案沉淀' });
      await loadState(); render();
      toast('已存入创意信条(库管理页可查看/停用)');
    } catch (e) { toast(`保存失败:${e.message}`); }
  },

  async addSignal() {
    const content = prompt('输入一句打法信条,比如:优先用东南亚渠道做冷启动');
    if (!content || !content.trim()) return;
    await api('POST', '/api/signals', { content: content.trim() });
    await loadState(); render(); toast('已添加信条');
  },

  async editSignal(id) {
    const s = byId(S.signals, id);
    const content = prompt('修改信条', s.content);
    if (!content || !content.trim()) return;
    await api('PUT', `/api/signals/${id}`, { content: content.trim() });
    await loadState(); render();
  },

  async toggleSignal(id, enabled) {
    await api('PUT', `/api/signals/${id}`, { enabled });
    await loadState(); render();
  },

  async deleteSignal(id) {
    const s = byId(S.signals, id);
    if (!confirm(`删除信条「${s.content.slice(0, 30)}…」?(临时不想用可以只停用)`)) return;
    await api('DELETE', `/api/signals/${id}`);
    await loadState(); render();
  },

  async adoptWildcard(dbId, btn) {
    if (!dbId) return toast('找不到对应变量库');
    const label = btn.dataset.label;
    try {
      await api('POST', '/api/parameters', { variable_db_id: dbId, label, tags: ['ai_invented'], note: '由通配符生成收录' });
      await loadState(); render();
      toast(`已收录「${label}」进变量库`);
    } catch (e) { toast(`收录失败:${e.message}`); }
  },

  // ---- 解构与确认 ----
  openInWorkbench(id) { currentCreativeId = id; sel = {}; ctxExpanded = false; activeTab = 'workbench'; render(); },
  toggleCreativeDetail(id) { expandedCreativeId = expandedCreativeId === id ? null : id; render(); },
  toggleComboDetail(id) { expandedComboId = expandedComboId === id ? null : id; render(); },

  async renameCreative(id) {
    const c = byId(S.creatives, id);
    const title = prompt('新标题', c.title);
    if (!title) return;
    await api('PUT', `/api/creatives/${id}`, { title });
    await loadState(); render();
  },

  async decompose() {
    const raw = ($('#new-creative-input')?.value || pendingInput).trim();
    if (!raw) return toast('请先输入创意描述');
    pendingInput = raw;
    decomposing = true; render();
    try {
      const { result } = await api('POST', '/api/decompose', { raw_input: raw });
      draft = buildDraft(raw, result);
      pendingInput = '';
    } catch (e) {
      toast(`AI 解构失败:${e.message}(输入已保留,可重试)`, 6000);
    }
    decomposing = false; render();
  },

  draftTitle(v) { draft.title = v; },
  draftStructName(v) { draft.structure.name = v; },
  draftStructDesc(v) { draft.structure.description = v; },
  draftSlotEdit(i, k, v) { draft.slots[i][k] = v; if (k === 'multi_select' || k === 'name') render(); },
  draftSlotDb(i, v) {
    if (v === '__new__') { draft.slots[i].db_match = 'new'; draft.slots[i].db_id = null; }
    else { draft.slots[i].db_match = 'existing'; draft.slots[i].db_id = v; }
    render();
  },
  draftParamEdit(pi, k, v) {
    draft.params[pi][k] = v;
    if (k === 'include' || k === 'label') render();
  },
  draftParamAdd(slotIndex) {
    draft.params.push({ slot_index: slotIndex, label: '', include: true, evidence: '' });
    render();
  },
  discardDraft() { if (confirm('放弃本次解构结果?')) { draft = null; render(); } },

  async confirmDraft() {
    if (!draft.title.trim()) return toast('请填写创意标题');
    const params = draft.params.filter((p) => p.include && p.label.trim()).map((p) => ({
      slot_index: p.slot_index,
      label: p.label.trim(),
      tags: [],
      note: p.evidence || null,
    }));
    const structure = draft.structure.match === 'existing'
      ? { match: 'existing', structure_id: draft.structure.structure_id }
      : {
          match: 'new', name: draft.structure.name, description: draft.structure.description,
          slots: draft.slots.map((sl) => ({
            name: sl.name, multi_select: !!sl.multi_select,
            db: sl.db_match === 'existing' ? { match: 'existing', id: sl.db_id } : { match: 'new', name: sl.db_name || sl.name, description: sl.db_description || '' },
          })),
        };
    try {
      const resp = await api('POST', '/api/creatives', {
        title: draft.title.trim(), raw_input: draft.raw_input,
        decomposition_json: draft.ai_raw, structure, parameters: params,
      });
      draft = null;
      await loadState();
      currentCreativeId = null; sel = {}; // 解构入库是独立环节,完成后回到起点
      render();
      toast(`已入库:${resp.notices.join(';')}。可从「② 举一反三」进入该创意`, 6000);
    } catch (e) { toast(`入库失败:${e.message}`, 6000); }
  },

  // ---- 库管理 ----
  selectLib(id) { libSelectedId = id; mergePick = []; aiSuggest = null; render(); },

  async newDb() {
    const name = prompt('新变量库名称'); if (!name) return;
    const description = prompt('描述(可选)') || '';
    const r = await api('POST', '/api/dbs', { name, description });
    libSelectedId = r.id;
    await loadState(); render(); toast('已新建变量库');
  },

  async renameDb(id) {
    const v = byId(S.variable_dbs, id);
    const name = prompt('新名称', v.name); if (!name) return;
    const description = prompt('描述', v.description || '') ?? v.description;
    await api('PUT', `/api/dbs/${id}`, { name, description });
    await loadState(); render();
  },

  async promoteDb(id) {
    await api('PUT', `/api/dbs/${id}`, { status: 'formal' });
    await loadState(); render(); toast('已转为正式库');
  },

  async deleteDb(id) {
    const v = byId(S.variable_dbs, id);
    const affected = [];
    for (const st of S.structures) {
      for (const sl of st.slots) if (sl.variable_db_id === id) affected.push(`「${st.name}」的槽位「${sl.name}」`);
    }
    const warn = affected.length ? `\n\n⚠ 以下结构槽位将受影响:\n${affected.join('\n')}` : '';
    if (!confirm(`确定删除变量库「${v.name}」及其全部 ${v.param_count} 个参数?此操作不可恢复。${warn}`)) return;
    if (!confirm('二次确认:真的要删除吗?')) return;
    await api('DELETE', `/api/dbs/${id}`);
    if (libSelectedId === id) libSelectedId = null;
    await loadState(); render(); toast('已删除');
  },

  async dbConfig(id, key, value) {
    const v = byId(S.variable_dbs, id);
    const config = { ai_append: 'confirm', locked: false, default_sort: 'created', ...(v.config || {}) };
    config[key] = value;
    await api('PUT', `/api/dbs/${id}`, { config });
    await loadState(); render();
  },

  async addParam(dbId) {
    const label = prompt('参数标签'); if (!label) return;
    await api('POST', '/api/parameters', { variable_db_id: dbId, label, tags: [] });
    await loadState(); render(); toast('已新增参数');
  },

  async editParam(id) {
    const p = byId(S.parameters, id);
    const label = prompt('参数标签', p.label); if (!label) return;
    const note = prompt('备注(可空)', p.note || '') ?? p.note;
    await api('PUT', `/api/parameters/${id}`, { label, note });
    await loadState(); render();
  },

  async deleteParam(id) {
    const p = byId(S.parameters, id);
    if (!confirm(`删除参数「${p.label}」?(数据默认只增不减,删除需显式确认)`)) return;
    await api('DELETE', `/api/parameters/${id}`);
    await loadState(); render();
  },

  mergeToggle(id) {
    const i = mergePick.indexOf(id);
    if (i >= 0) mergePick.splice(i, 1);
    else { mergePick.push(id); if (mergePick.length > 2) mergePick.shift(); }
    render();
  },

  async mergeParams() {
    if (mergePick.length !== 2) return;
    const keep = byId(S.parameters, mergePick[0]);
    const remove = byId(S.parameters, mergePick[1]);
    if (!confirm(`把「${remove.label}」归并进「${keep.label}」?(组合中的引用会同步替换)`)) return;
    await api('POST', '/api/parameters/merge', { keep_id: keep.id, remove_id: remove.id });
    mergePick = [];
    await loadState(); render(); toast('归并完成');
  },

  // ---- 库管理:AI 补充参数 ----
  async aiExpand(dbId) {
    const v = byId(S.variable_dbs, dbId);
    if (v && v.config && v.config.locked) return toast(`「${v.name}」已锁定编辑`);
    if (!S.api_key_configured) return toast('需先配置 ANTHROPIC_API_KEY');
    aiSuggest = { dbId, loading: true, items: [] };
    render();
    try {
      const { suggestions } = await api('POST', `/api/dbs/${dbId}/expand`);
      // 请求过程中用户可能切走了库;只在仍停留在该库时展示
      if (!aiSuggest || aiSuggest.dbId !== dbId) return;
      aiSuggest = { dbId, loading: false, items: suggestions.map((s) => ({ ...s, include: true })) };
      render();
      if (!suggestions.length) toast('AI 暂未给出新的补充参数,可重新生成');
    } catch (e) {
      if (aiSuggest && aiSuggest.dbId === dbId) aiSuggest = null;
      render();
      toast(`AI 补充失败:${e.message}`, 6000);
    }
  },
  aiExpandRetry(dbId) { aiSuggest = null; this.aiExpand(dbId); },
  aiSuggestToggle(i, checked) { if (aiSuggest && aiSuggest.items[i]) { aiSuggest.items[i].include = checked; render(); } },
  aiSuggestEdit(i, val) { if (aiSuggest && aiSuggest.items[i]) aiSuggest.items[i].label = val; },
  aiSuggestAll(on) { if (aiSuggest) { aiSuggest.items.forEach((it) => { it.include = on; }); render(); } },
  aiSuggestClose() { aiSuggest = null; render(); },

  async aiSuggestConfirm(dbId) {
    if (!aiSuggest) return;
    const items = aiSuggest.items.filter((it) => it.include && it.label.trim())
      .map((it) => ({ label: it.label.trim(), note: it.reason || null }));
    if (!items.length) return toast('请先勾选要加入的参数');
    try {
      const r = await api('POST', '/api/parameters/batch', { variable_db_id: dbId, items, source: 'ai_expand' });
      aiSuggest = null;
      await loadState(); render();
      toast(`已加入 ${r.inserted} 个参数${r.skipped ? `,跳过重复 ${r.skipped} 个` : ''}`);
    } catch (e) { toast(`入库失败:${e.message}`, 6000); }
  },
};
window.App = App;

// AI 解构结果 → 可编辑草稿
function buildDraft(rawInput, ai) {
  const d = { raw_input: rawInput, ai_raw: ai, title: ai.creative_title || '未命名创意', structure: {}, slots: [], params: [] };
  const st = ai.structure || {};
  if (st.match === 'existing' && st.structure_id && byId(S.structures, st.structure_id)) {
    const existing = byId(S.structures, st.structure_id);
    d.structure = { match: 'existing', structure_id: existing.id };
    d.slots = existing.slots.map((sl) => ({
      name: sl.name, multi_select: !!sl.multi_select, db_match: 'existing', db_id: sl.variable_db_id,
    }));
  } else {
    const ns = st.new_structure || { name: '新结构', description: '', slots: [] };
    d.structure = { match: 'new', name: ns.name || '新结构', description: ns.description || '' };
    d.slots = (ns.slots || []).map((sl) => {
      const vd = sl.variable_db || {};
      const existing = vd.match === 'existing' && vd.variable_db_id && byId(S.variable_dbs, vd.variable_db_id);
      return {
        name: sl.name || '槽位', multi_select: !!sl.multi_select,
        db_match: existing ? 'existing' : 'new',
        db_id: existing ? vd.variable_db_id : null,
        db_name: vd.new_db_name || sl.name, db_description: vd.new_db_description || '',
      };
    });
  }
  const slotIndexByName = {};
  d.slots.forEach((sl, i) => { slotIndexByName[sl.name] = i; });
  let unmatched = 0;
  const pushParam = (p) => {
    let idx = slotIndexByName[p.slot_name];
    if (idx === undefined) {
      idx = d.slots.findIndex((sl) => sl.name.includes(p.slot_name) || (p.slot_name || '').includes(sl.name));
    }
    if (idx === undefined || idx < 0) { unmatched++; return; }
    d.params.push({
      slot_index: idx, label: p.label || '',
      include: true, evidence: p.evidence || '',
    });
  };
  (ai.parameters || []).forEach(pushParam);
  if (unmatched) toast(`有 ${unmatched} 个参数未能匹配到槽位,已忽略`, 5000);
  return d;
}

// ---------- 启动 ----------
document.querySelectorAll('.tab-btn').forEach((b) => {
  b.addEventListener('click', () => { activeTab = b.dataset.tab; render(); });
});

(async function init() {
  try {
    await loadState();
    render();
  } catch (e) {
    document.querySelector('main').innerHTML = `<div class="card">加载失败:${esc(e.message)}</div>`;
  }
})();
