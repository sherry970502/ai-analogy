// AI 集成:Anthropic API 调用(Prompt A 创意解构 / Prompt B 组合生成)
const Anthropic = require('@anthropic-ai/sdk');
const { ProxyAgent } = require('undici');

const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5';

// Node 的 fetch 不会自动读代理环境变量;有代理时显式挂上(否则国内网络直连 api.anthropic.com 会超时)
function proxyDispatcher() {
  const url = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY;
  return url ? new ProxyAgent(url) : undefined;
}

function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) {
    const err = new Error('未配置 ANTHROPIC_API_KEY 环境变量。请先 export ANTHROPIC_API_KEY=sk-ant-... 再启动服务。');
    err.code = 'NO_API_KEY';
    throw err;
  }
  const dispatcher = proxyDispatcher();
  return new Anthropic(dispatcher ? { fetchOptions: { dispatcher } } : {});
}

// 剥离可能的 ``` 围栏并解析 JSON
function parseJSON(text) {
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  // 兜底:截取首个 { 到末个 }
  if (!s.startsWith('{')) {
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
  }
  return JSON.parse(s);
}

// 调用一次,失败(网络/JSON)自动重试一次
async function callClaude(system, userContent, maxTokens = 8000) {
  const client = getClient();
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await client.messages.create({
        model: MODEL,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: userContent }],
      });
      const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      return parseJSON(text);
    } catch (e) {
      lastErr = e;
      if (e.code === 'NO_API_KEY' || (e.status && e.status === 401)) throw e;
    }
  }
  throw lastErr;
}

// ---------- Prompt A:创意精准解构(独立的入库环节,只提取、不发散) ----------
const SYSTEM_A = `你是"创意连连看"产品的解构引擎。用户投入一个商业创意,你把它剥掉表面名词、只留关系骨架,然后对照现有库做一次**精准的增量分析**:这个创意给库带来了什么补充?

分析分三层,层层对照:
1. 结构层:创意的关系骨架是否匹配某个已有 Structure?语义一致就复用(match=existing);确实是新的关系骨架才提议新增结构类型(match=new,附槽位定义,槽位数 3-5 个)。
2. 变量层:每个槽位优先映射到已有变量库(语义相近就复用,如"销售渠道"应复用"下游出口平台");库里确实没有对应主题时才提议新增变量库。
3. 参数层:**只提取创意原文中明确出现或强暗示的参数**。宁缺毋滥:每个参数必须能在原文中找到依据,禁止凭空补充、禁止发散扩展(发散是后续"举一反三"阶段的事,不是解构的事)。一个槽位在原文中没有对应内容时,parameters 里就不要有这个槽位的条目。

其他要求:
- creative_title:为创意起一个 12 字以内的短标题。
- 提取的参数标签要规范化:短名词短语,与库内已有参数风格一致;如果语义上等同于库内某个已有参数,label 直接使用库内已有参数的原文(便于系统识别为"已在库")。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "creative_title": "短标题",
  "structure": {
    "match": "existing" 或 "new",
    "structure_id": "匹配到的已有结构 id,match=new 时为 null",
    "new_structure": {
      "name": "...", "description": "...",
      "slots": [
        { "name": "槽位名", "multi_select": false,
          "variable_db": { "match": "existing" 或 "new", "variable_db_id": "已有库id或null", "new_db_name": "新库名或null", "new_db_description": "新库描述或null" } }
      ]
    } (match=existing 时,slots 仍需给出:直接沿用已有绑定即可)
  },
  "parameters": [
    { "slot_name": "槽位名", "label": "参数标签", "evidence": "原文中的依据(短引用)" }
  ]
}`;

function buildPromptA(rawInput, structures, variableDbs) {
  const ctx = {
    用户创意全文: rawInput,
    现有结构: structures.map((s) => ({
      id: s.id, name: s.name, description: s.description,
      slots: s.slots.map((sl) => ({ name: sl.name, variable_db_id: sl.variable_db_id, variable_db_name: sl.variable_db_name, multi_select: !!sl.multi_select })),
    })),
    现有变量库: variableDbs.map((v) => ({
      id: v.id, name: v.name, description: v.description,
      参数示例: v.sample_params,
    })),
  };
  return `请解构以下创意。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

// ---------- Prompt B:组合生成(举一反三) ----------
const SYSTEM_B = `你是"创意连连看"产品的方案生成引擎。用户在形态矩阵上勾选了一组参数(创意公式),你要把它展开成一个完整、可执行的生意方案。

最重要的要求:**写得具体,不要抽象**。读者看完必须立刻明白"这到底是个什么生意、在什么场景下怎么运转"。多用具体的人、具体的动作、具体的钱怎么流动;少用"赋能""生态""闭环"这类抽象词。

规则:
1. 组合中标 WILDCARD 的槽位,由你发明一个全新参数,写入 wildcard_fills 并说明理由。
2. 组合中标 AUTO 的槽位,由你自行选择该槽位下最优的取值,直接融入方案叙述(不必写入 wildcard_fills)。
3. name:给这个方案起一个 10 字以内、一听就懂的名字。
4. summary:一句话说清商业模式——谁,通过什么方式,向谁提供什么,怎么收钱。
5. scenario:讲一个具体的应用场景故事——一个具体的用户是谁、他遇到什么情况、他怎么用这个产品/服务、每一步发生什么、钱在哪个环节怎么付。要像讲例子一样讲,不要罗列概念。
6. min_validation 必须是一周内可执行的、具体的最小验证动作(写清楚做什么、找谁、看什么指标)。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "wildcard_fills": [ { "slot_name": "...", "invented_label": "...", "reason": "..." } ],
  "plan": {
    "name": "方案名,10 字以内",
    "summary": "一句话商业模式",
    "scenario": "具体应用场景(用户故事式,200 字内)",
    "structure_logic": "这个组合为什么在结构上成立",
    "risks": "主要风险,2-3 条",
    "min_validation": "一周内可执行的最小验证动作,必须具体"
  }
}`;

function buildPromptB(creative, structure, comboView) {
  const ctx = {
    创意原文: creative.raw_input,
    结构定义: {
      name: structure.name, description: structure.description,
      slots: structure.slots.map((sl) => ({ name: sl.name, variable_db: sl.variable_db_name, multi_select: !!sl.multi_select })),
    },
    用户选中的组合: comboView, // { 槽位名: ["参数标签"] 或 "WILDCARD" 或 "AUTO" }
  };
  return `请把以下组合展开成完整方案。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

// ---------- Prompt C:变量库扩展(基于现有参数举一反三,补充更多参数) ----------
const SYSTEM_C = `你是"创意连连看"产品的变量库扩展引擎。用户在某个变量库上点了"AI 补充参数",希望你基于这个库现有的参数,发散补充一批**同一维度、同一抽象层级、风格一致**的新参数,供用户挑选入库。

这个库代表创意矩阵中的一个"变量维度"(比如"目标用户场景""下游出口平台""价值捕获方式"),里面的每个参数是这个维度下的一个具体取值。你的任务是把这个维度想得更全:补充现有参数没覆盖到的取值,帮用户打开思路。

要求:
1. 紧扣这个库的主题(name / description)和现有参数所体现的抽象层级。补充项要和现有参数是"同类事物、可以并列摆在一起"的,不要跑到上位概念或下位细节。
2. **不要重复**已有参数,也不要只是把已有参数换个说法。要提供**新的、有区分度**的取值。
3. 追求**多样性和启发性**:覆盖现有参数没涉及的子方向、边缘人群、非显而易见的可能性,而不是只在已有的几个附近打转。
4. 标签风格与库内已有参数保持一致(简洁的名词短语,长度相近)。
5. 每个补充项给一句话 reason,说明它是什么、为什么值得纳入这个维度(帮用户快速判断)。
6. 数量:给出 8-12 个高质量补充项,宁精勿滥,不要为了凑数塞入牵强的项。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "suggestions": [
    { "label": "参数标签", "reason": "一句话说明这是什么、为什么纳入这个维度" }
  ]
}`;

function buildPromptC(vdb, existingLabels, contextSlots) {
  const ctx = {
    变量库: { name: vdb.name, description: vdb.description || '' },
    现有参数: existingLabels,
    该库在结构中的用途: contextSlots && contextSlots.length ? contextSlots : '(暂未被任何结构槽位引用,请仅依据库主题与现有参数来扩展)',
  };
  return `请为以下变量库补充更多同维度参数。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

async function decompose(rawInput, structures, variableDbs) {
  return callClaude(SYSTEM_A, buildPromptA(rawInput, structures, variableDbs), 8000);
}

async function generatePlan(creative, structure, comboView) {
  return callClaude(SYSTEM_B, buildPromptB(creative, structure, comboView), 4000);
}

async function expandLibrary(vdb, existingLabels, contextSlots) {
  return callClaude(SYSTEM_C, buildPromptC(vdb, existingLabels, contextSlots), 3000);
}

module.exports = { decompose, generatePlan, expandLibrary, MODEL };
