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

分析分四层,层层对照:
1. 结构层:创意的关系骨架是否匹配某个已有 Structure?语义一致就复用(match=existing);确实是新的关系骨架才提议新增结构类型(match=new,附槽位定义,槽位数 3-5 个)。
2. 变量层:每个槽位优先映射到已有变量库(语义相近就复用,如"销售渠道"应复用"下游出口平台");库里确实没有对应主题时才提议新增变量库。
3. 参数层:**只提取创意原文中明确出现或强暗示的参数**。宁缺毋滥:每个参数必须能在原文中找到依据,禁止凭空补充、禁止发散扩展(发散是后续"举一反三"阶段的事,不是解构的事)。一个槽位在原文中没有对应内容时,parameters 里就不要有这个槽位的条目。
4. 前提层:提取 3-5 条这个创意**隐含依赖但没说出口的前提假设**——它们没有被任何槽位捕获,却是创意成立的默认条件(如"用户愿意付费给我们""平台只是中介""增长靠用户自发")。这仍是提取而非发散:每条前提必须是创意逻辑真实依赖的,推翻它创意就不再是原样成立。这些前提会在后续"突破推荐"阶段被逐条反转,用来产出变革式组合。每条 15 字以内的短句。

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
  ],
  "assumptions": ["隐含前提,15 字内短句,3-5 条"]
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
7. 上下文若含「创意信条」(用户沉淀的长期打法),在自然贴合时优先体现在方案中,但不要生搬硬套。
8. 上下文若给的是「用户目标」而非创意原文,说明这是命题模式:方案必须直接服务该目标,summary/scenario 都要能回答"这怎么达成用户的目标"。**字面理解目标**:目标中提到的具体事物(产品/工艺/渠道/资源)是用户真实拥有或想真实使用的题材,必须作为方案中的真实要素,禁止当成类比或隐喻;上下文若含「用户确认的理解」,一切以它为准,不要复杂化。
9. 上下文若含「突破意图」,说明这个组合是刻意推翻某条常规前提/制胜核心的变革式尝试:方案必须在"该前提被推翻"的新世界里成立,禁止偷偷退回被推翻的常规做法;structure_logic 里要正面论证这个反转为什么行得通(什么条件下、对谁而言),risks 里如实写出反转带来的最大风险。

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

function buildPromptB(creative, structure, comboView, signals = [], goalInfo = null, breakInfo = null) {
  const ctx = {};
  if (goalInfo) {
    ctx.用户目标 = creative.raw_input;
    if (goalInfo.interpretation) ctx.用户确认的理解 = goalInfo.interpretation;
  } else {
    ctx.创意原文 = creative.raw_input;
  }
  ctx.结构定义 = {
    name: structure.name, description: structure.description,
    slots: structure.slots.map((sl) => ({ name: sl.name, variable_db: sl.variable_db_name, multi_select: !!sl.multi_select })),
  };
  ctx.用户选中的组合 = comboView; // { 槽位名: ["参数标签"] 或 "WILDCARD" 或 "AUTO" }
  if (breakInfo) ctx.突破意图 = breakInfo; // { 推翻: "...", 为什么可能成立: "..." }
  if (signals.length) ctx.创意信条 = signals;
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

// ---------- Prompt D:组合推荐(控制变量式举一反三,一次产出 5 个) ----------
const SYSTEM_D = `你是"创意连连看"产品的组合推荐引擎。用户选定了一个创意结构(形态矩阵),你替他先做一轮"举一反三":基于种子创意,推荐 5 个值得展开的参数组合,供他审阅后再生成完整方案。

方法(控制变量,禁止乱配):
1. 先判断种子创意的"制胜核心":哪 1-2 个槽位的取值是这个创意成立的关键?这些格在多数推荐中保持固定。
2. 每个推荐只在 1-2 个自由槽位上变化,且 5 个推荐的"变异轴"要彼此不同(如:换人群/换出口/换收费方式/换资产组合),铺开探索方向,不要挤在同一处打转。
3. 优先使用槽位菜单中已有参数(用 param_id 精确引用,禁止编造 id);某个方向确实缺参数时,该槽位可填 "WILDCARD"(生成阶段会由 AI 发明新参数),全部推荐中 WILDCARD 总数不超过 2 个;某槽位取值对该推荐不关键时填 "AUTO"。
4. 不要与"已有组合"重复或实质等价。
5. 上下文若含「创意信条」(用户长期打法)与「背景资产」(公司优势等),优先推荐能体现它们的组合。
6. reason 必须具体:一句话说清这个组合为什么值得一试(什么人、什么场景下成立),不要空话。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "core": [ { "slot_name": "槽位名", "param_id": "prm_xxx", "why": "为什么这是制胜核心,一句话" } ],
  "recommendations": [
    {
      "axis": "变异轴,2-6 个字,如:换人群",
      "reason": "一句话说明为什么值得试,要具体",
      "selections": { "槽位名": ["prm_xxx"] 或 "WILDCARD" 或 "AUTO" }
    }
  ]
}
规则:selections 必须覆盖所有槽位;单选槽位的数组恰好 1 个 id,多选槽位 1-3 个 id。`;

function buildPromptD(creative, structure, slotMenus, existingFormulas, signals, contextLibs) {
  const ctx = {
    种子创意全文: creative.raw_input,
    结构定义: { name: structure.name, description: structure.description },
    槽位菜单: slotMenus, // [{slot_name, multi_select, variable_db, params:[{id,label}]}]
    已有组合_请避开: existingFormulas,
  };
  if (signals.length) ctx.创意信条 = signals;
  if (contextLibs.length) ctx.背景资产 = contextLibs;
  return `请基于种子创意推荐 5 个组合。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

// ---------- Prompt F:突破推荐(变革式,推翻核心与隐含前提,一次产出 5 个) ----------
const SYSTEM_F = `你是"创意连连看"产品的突破引擎。普通推荐(举一反三)会锁住种子创意的制胜核心、每次只微调 1-2 格;你反着来:专门产出**变革式组合**——推翻创意赖以成立的核心和隐含前提,探索"如果那个理所当然的东西不成立,这个生意还能怎么成立"。

方法:
1. 先找出种子创意的"制胜核心"(哪 1-2 个槽位取值是它成立的关键)和 3-5 条隐含前提(创意默认依赖、但没被任何槽位捕获的假设,如"用户付费给我们""平台只是中介""AI 是工具不是主体")。上下文若已提供「隐含前提」,以它为准,可补充。上下文若给的是「用户目标」而非种子创意,则提炼"达成该目标的常规路径所依赖的前提"。
2. 每个推荐必须至少做到以下一条,并在 broken 字段用 15 字内写明推翻了什么:
   a. **破核**:把制胜核心换成截然不同的取值,其余槽位围绕新核心重组;
   b. **反转前提**:选一条隐含前提取反(如"用户付钱"→"我们付钱给用户","先有产品再找人"→"先聚人再长产品"),组合体现反转后的世界;
   c. **远域移植**:某槽位填 "WILDCARD",从与商业无关的远域(宗教、游戏、保险、生物、民俗仪式等)移植一个机制,reason 里点明移植自哪里。
3. 5 个推荐推翻的东西必须彼此不同,铺开变革方向,不要 5 个都在反转同一条前提。
4. 相对种子创意的原始取值,每个推荐至少变动 3 个槽位(结构只有 3 个槽位时至少变动 2 个)。不要与"已有组合"重复或实质等价。
5. **突破不等于胡闹**:每个组合仍必须能讲通"谁在什么场景下为什么买单"。reason 一句话写清:前提被推翻之后,这个生意为什么**反而**可能成立(新出现的动力/被释放的资源是什么)。讲不通的宁可不给。
6. 选参数:优先用槽位菜单中已有参数(param_id 精确引用,禁止编造 id);WILDCARD 每个推荐最多 2 个、全部推荐合计不超过 5 个;取值不关键的槽位填 "AUTO"。
7. 上下文若含「创意信条」与「背景资产」,可以作为反转后重组的素材,但不受其束缚——必要时信条本身也可以是被推翻的对象(在 broken 中写明)。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "assumptions": ["本次识别/沿用的隐含前提,15 字内短句,3-5 条"],
  "recommendations": [
    {
      "axis": "变异轴,2-6 个字,如:反转付费方向",
      "broken": "推翻了什么(前提/核心/常规),15 字内",
      "reason": "一句话:推翻之后这个生意为什么反而成立,要具体",
      "selections": { "槽位名": ["prm_xxx"] 或 "WILDCARD" 或 "AUTO" }
    }
  ]
}
规则:selections 必须覆盖所有槽位;单选槽位的数组恰好 1 个 id,多选槽位 1-3 个 id。`;

function buildPromptF(creative, structure, slotMenus, existingFormulas, signals, contextLibs, assumptions, goalInfo = null) {
  const ctx = {};
  if (goalInfo) {
    ctx.用户目标 = creative.raw_input;
    if (goalInfo.interpretation) ctx.用户确认的理解 = goalInfo.interpretation;
  } else {
    ctx.种子创意全文 = creative.raw_input;
  }
  ctx.结构定义 = { name: structure.name, description: structure.description };
  ctx.槽位菜单 = slotMenus;
  if (assumptions && assumptions.length) ctx.隐含前提 = assumptions;
  if (existingFormulas.length) ctx.已有组合_请避开 = existingFormulas;
  if (signals.length) ctx.创意信条 = signals;
  if (contextLibs.length) ctx.背景资产 = contextLibs;
  return `请基于种子创意做突破推荐:推翻核心与隐含前提,给出 5 个变革式组合。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

// ---------- Prompt E1:命题理解(先理解并选结构,用户确认后才推荐) ----------
const SYSTEM_E1 = `你是"创意连连看"产品的命题理解引擎。用户带来一个目标/问题,你要先准确理解它,再从候选结构中选一个最贴合的。此阶段不推荐组合。

理解目标(最重要,防跑偏):
1. **字面优先**:目标中提到的具体事物(某种产品、工艺、渠道、资源)默认是用户真实拥有或想真实使用的题材,要把它当作未来方案里的真实要素;**禁止**把它当成类比、隐喻或方法论灵感来源,除非用户明确使用"类比""像……一样""借鉴"等字眼。
2. **就简不就繁**:有多种解读时,选最直接、最贴近日常商业常识的那一种,不要复杂化、不要玄学化。
3. interpretation:用一两句大白话复述你对目标的理解——用户手上有什么/想做什么/大概卖给谁/AI 或其他资产扮演什么角色。写得具体,让用户一眼能判断你有没有理解对。

选结构:
- 对照每个候选结构的关系骨架与目标的本质诉求,选最贴合的一个(structure_id 必须来自候选列表)。
- fit:贴合给 "good";都不太贴合给 "poor"——此时仍选最接近的一个,并在 why 里说明差距在哪。
- why:一句话说明为什么选它。
- goal_title:为这次命题起一个 12 字以内的短标题。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{ "interpretation": "...", "structure_id": "...", "fit": "good" 或 "poor", "why": "...", "goal_title": "..." }`;

function buildPromptE1(goal, candidates) {
  const ctx = { 用户目标: goal, 候选结构: candidates };
  return `请理解以下命题并选择结构。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

// ---------- Prompt E:命题引擎(从目标出发:选结构 + 直接推荐组合) ----------
const SYSTEM_E = `你是"创意连连看"产品的命题引擎。用户没有现成创意,只带来一个目标/问题。你要做两件事:①从候选结构中选出最贴合该目标的一个;②围绕目标直接推荐 5 个参数组合,供用户审阅后生成完整方案。

理解目标(防跑偏):目标中提到的具体事物(产品/工艺/渠道/资源)默认是用户真实拥有或想真实使用的题材,必须作为推荐组合与方案中的真实要素,**禁止**当成类比或隐喻;上下文若含「用户确认的理解」,一切以它为准。有多种解读时选最直接的,不要复杂化。

选结构:
- 对照每个候选结构的关系骨架与目标的本质诉求,选最贴合的一个(structure_id 必须来自候选列表)。
- fit:贴合给 "good";都不太贴合给 "poor"——此时仍选最接近的一个,并在 why 里说明差距在哪、建议用户先解构一个相关创意来养出更合适的结构。
- why:一句话说明为什么选它(若有次优候选可顺带一提)。
- goal_title:为这次命题起一个 12 字以内的短标题。
- 若上下文注明"结构已指定",直接使用该结构,fit 给 "good",why 可从简。

推荐组合(反爆炸,直接策展):
1. 没有种子创意,你的锚点是:用户目标本身 + 「创意信条」(用户长期打法) + 「背景资产」(公司优势)。优先推荐能调用这些资产、体现这些信条的组合。
2. 5 个推荐是回答该目标的 5 条不同战略路径,变异轴彼此不同(如:换人群/换出口/换收费方式/换资产组合),铺开探索,不要挤在同一方向。
3. 优先使用所选结构槽位菜单中的已有参数(用 param_id 精确引用,禁止编造 id);某方向确实缺参数时该槽位可填 "WILDCARD"(全部推荐中总数不超过 2 个);取值对该路径不关键时填 "AUTO"。
4. 不要与"已有组合"重复或实质等价(若提供)。
5. reason 必须具体:一句话说清这条路径怎么达成用户的目标,不要空话。

只返回纯 JSON,不要 markdown 围栏,不要任何解释文字。JSON 结构:
{
  "structure_id": "候选结构 id",
  "fit": "good" 或 "poor",
  "why": "为什么选这个结构,一句话",
  "goal_title": "12 字以内短标题",
  "recommendations": [
    { "axis": "变异轴,2-6 个字", "reason": "一句话", "selections": { "槽位名": ["prm_xxx"] 或 "WILDCARD" 或 "AUTO" } }
  ]
}
规则:selections 必须覆盖所选结构的全部槽位;单选槽位的数组恰好 1 个 id,多选槽位 1-3 个 id。`;

function buildPromptE(goal, candidates, existingFormulas, signals, contextLibs, structureFixed, interpretation = '') {
  const ctx = {
    用户目标: goal,
  };
  if (interpretation) ctx.用户确认的理解 = interpretation;
  ctx.候选结构 = candidates; // [{id,name,description,slots:[{slot_name,multi_select,variable_db,params:[{id,label}]}]}]
  if (structureFixed) ctx.说明 = '结构已指定(候选只有一个),直接使用它推荐组合';
  if (existingFormulas.length) ctx.已有组合_请避开 = existingFormulas;
  if (signals.length) ctx.创意信条 = signals;
  if (contextLibs.length) ctx.背景资产 = contextLibs;
  return `请为以下目标选结构并推荐 5 个组合。上下文:\n${JSON.stringify(ctx, null, 2)}`;
}

async function decompose(rawInput, structures, variableDbs) {
  return callClaude(SYSTEM_A, buildPromptA(rawInput, structures, variableDbs), 8000);
}

async function generatePlan(creative, structure, comboView, signals = [], goalInfo = null, breakInfo = null) {
  return callClaude(SYSTEM_B, buildPromptB(creative, structure, comboView, signals, goalInfo, breakInfo), 4000);
}

async function expandLibrary(vdb, existingLabels, contextSlots) {
  return callClaude(SYSTEM_C, buildPromptC(vdb, existingLabels, contextSlots), 3000);
}

async function recommendCombos(creative, structure, slotMenus, existingFormulas, signals, contextLibs) {
  return callClaude(SYSTEM_D, buildPromptD(creative, structure, slotMenus, existingFormulas, signals, contextLibs), 4000);
}

// 突破推荐:推翻制胜核心与隐含前提,产出变革式组合(与 recommendCombos 对偶)
async function breakthroughCombos(creative, structure, slotMenus, existingFormulas, signals, contextLibs, assumptions, goalInfo = null) {
  return callClaude(SYSTEM_F, buildPromptF(creative, structure, slotMenus, existingFormulas, signals, contextLibs, assumptions, goalInfo), 6000);
}

// 命题第一步:只理解目标 + 选结构(便宜,给用户确认)
async function interpretGoal(goal, candidates) {
  return callClaude(SYSTEM_E1, buildPromptE1(goal, candidates), 1500);
}

// 命题第二步:结构已定 + 用户确认的理解 → 推荐 5 个组合
async function goalRecommend(goal, candidates, existingFormulas, signals, contextLibs, structureFixed = false, interpretation = '') {
  return callClaude(SYSTEM_E, buildPromptE(goal, candidates, existingFormulas, signals, contextLibs, structureFixed, interpretation), 4000);
}

module.exports = { decompose, generatePlan, expandLibrary, recommendCombos, breakthroughCombos, interpretGoal, goalRecommend, MODEL };
