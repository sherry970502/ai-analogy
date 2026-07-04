# 创意连连看

"举一反三"工作台:投入一个商业创意,AI 将其解构成「结构 + 变量 + 参数」的形态矩阵;在矩阵上像连连看一样勾选参数组合,一键让 AI 展开成完整生意方案。所有变量与参数沉淀为持久数据库,越用越厚。

## 技术栈

- 后端:Node.js + Express,SQLite(better-sqlite3)持久化,数据文件 `data.sqlite`
- 前端:原生 JS 单页应用(无构建步骤)
- AI:Anthropic API(默认 `claude-sonnet-5`,后端代理调用,key 不暴露给前端)

## 启动

```bash
cd ~/Desktop/creative-lianliankan
npm install       # 首次
npm start         # http://localhost:3210
```

API key 放在项目根目录 `.env` 文件(已配置,不进 git):`ANTHROPIC_API_KEY=sk-ant-...`

**代理说明**:Node 不会自动读代理环境变量。如果直连 api.anthropic.com 不通,请确保启动服务的终端里有 `https_proxy`(或 `HTTPS_PROXY`/`all_proxy`)环境变量,服务会自动挂上代理调用 AI。

首次启动自动灌入种子数据:价值交换结构(4 槽位)、创意「AI 员工 × 众筹创业合作」、5 个变量库(含「公司优势资产」普通库 ×7 参数),原案 / ✕ 约束标记齐全。数据库为空时才灌入,删除 `data.sqlite` 即重置。

## 三个主界面

- **工作台**(主流程):首页输入创意 → AI 解构 → 公式确认页(每个槽位显示锚定到哪个变量库,锚不到的用占位符提示新建,可改映射/参数/标签)→ 入库后进入连连看竖列矩阵(每槽位一列,单选/多选/通配符/空列 AUTO)→ 公式栏实时拼装 → 加入组合清单(不调 AI)→ 一键批量生成(每组合独立调用、并行,单个失败不影响其他)→ 方案卡片收藏 / 丢弃 / 通配符参数一键收录
- **创意库**:历史创意列表,可查看全文、打开到工作台、改标题
- **库管理**:库 Tab 切换、一库一屏展示全部参数、单库配置(AI 追加策略 / 锁定 / 排序)、参数增删改与归并、临时库转正(被第 2 个创意引用自动转正)、结构列表

## 环境变量

| 变量 | 说明 |
|---|---|
| `ANTHROPIC_API_KEY` | 必需(AI 功能) |
| `CLAUDE_MODEL` | 可选,默认 `claude-sonnet-5` |
| `PORT` | 可选,默认 3210(Zeabur 等平台会自动注入) |
| `DATA_DIR` | 可选,SQLite 数据目录,默认项目根目录;线上部署指向持久卷挂载点 |

## 部署到 Zeabur

1. Zeabur 控制台 → New Project → **Deploy from GitHub** → 选择本仓库,自动识别为 Node.js 服务
2. 服务 → **Variables** 添加:`ANTHROPIC_API_KEY=sk-ant-...`、`DATA_DIR=/data`
3. 服务 → **Volumes** 添加持久卷,挂载路径 `/data`(否则每次重新部署数据会清空)
4. 服务 → **Networking** 生成域名即可访问;首次启动自动灌入种子数据
