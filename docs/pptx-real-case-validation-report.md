# PPTX 真实 14 页案例验收报告（P0/P1 冻结依据）

> 验收对象：真实案例 `D:/A_TEST/市场部年终汇报.pptx`（14 页，基于合成测试数据「星澜咖啡」）与脱敏 fixture
> `packages/pptx/tests/fixtures/p0-real-case.mjs` / `tests/p0-real-case.test.mjs`。
> 验收方式：在仓库当前插件构建（与 WorkStudio Dev 安装副本同源码 `3f204a2`）上，通过
> DeckPlan → pages → quality check → create → render/audit 完整执行确定性链路；未调用 LLM 重生成（证据限制见 §4）。

## 1. 旧 14 页输出问题复现（真实文件）

对 `D:/A_TEST/市场部年终汇报.pptx`（14 页）审计：

- **结构问题（与评审描述一致）**：目录列出 4 个重点（年度成绩单 / 会员增长 / 渠道、区域与促销 / 2026 规划），
  正文只有 2 个章节入口页：第 3 页 `01 年度成绩单`、第 8 页 `02 增长引擎`；会员增长、渠道与促销、2026 规划
  没有明确章节入口；无 `planPageId`、无 DeckPlan 对账记录。
- **排版问题（新规则可复现检出）**：`typographySourceFindings` 检出第 4 页 `550.4万`、`9.2万` 与第 5 页 `53.2万`
  未按规范加空格（`550.4 万`、`9.2 万`、`53.2 万`）。
- 旧文件是 P0/P1 实现前生成；本轮未改写旧文件。

## 2. 新 14 页脱敏 fixture 验收结果

fixture：`tests/fixtures/p0-real-case.mjs`（4 个议程、4 个章节入口、7 个实质内容页 + 封面/目录/结尾 = 14 页）；
其中包含基于真实案例内容的 KPI、图表、表格、时间线页面，以及三组预期失败样例（缺章节、超预算、数字单位粘连）。

| 验收项 | 结果 |
| --- | --- |
| 四个用户重点全部进入需求清单（`REQUIRED_POINTS`） | ✅ 测试断言 agenda 标题逐一对应 |
| 四个重点全部映射到 DeckPlan 且章节入口/顺序/预算正确 | ✅ 议程覆盖 100%，孤立页 0%，`validateDeckPlan` 0 error |
| 每个重点至少一张实质内容页（content/data） | ✅ `tests/p0-real-case.test.mjs` 追踪映射断言 |
| 不允许空标题页伪造章节覆盖 | ✅ 实质页必须 keyMessage/evidence/takeaway/brief/contentDensity；空/标题复述报错（`deck-plan.test.mjs`） |
| 页面内容完整性：keyMessage / evidence / takeaway / brief / density | ✅ 缺失字段、keyMessage 复述标题、证据不足均被校验阻断 |
| 超出固定版式容量明确报错/拆页建议 | ✅ P1-A 密度/证据数/items/images 容量 error，含保留/丢弃数 |
| 不静默截断/删除内容 | ✅ create/check 容量与参数校验 error；旧流程保留 P3 明确 warning |
| 实际页通过 `planPageId` 与计划 1:1 对账 | ✅ 标题/顺序/缺失页/多余页/内容未落实 keyMessage/evidence/takeaway 均校验 |
| `check({plan,pages,style,length:'14',quality:true})` | ✅ `DeckPlan 检查通过`、`pages 检查：14 页`、`整份 PPT 质量门禁：通过` |
| `create` 生成 14 页 + render/audit | ✅ 14 页；可保存/打开渲染；无阻塞/溢出/文本碰撞；仅有既有 `agenda` 版式 4 处 overlap warning（P3-B 已登记） |
| 数字/中文单位规范 | ✅ 关键页 `550.4 万元`、`9.2 万单`、`11,615 人` 规范化落盘；原始未规范输入 check blocking |
| 预期失败样例：缺章节 | ✅ `member`/`channel`/`next` 缺少章节入口 error |
| 预期失败样例：超预算 | ✅ `pageBudget` 超过最多预算 error |
| 预期失败样例：数字与单位粘连 | ✅ check 原始输入 blocking；create 自动规范化 |
| 27×3 样张 | ✅ 由 `gate:style`（132 项 + golden）全量通过 |
| 旧 48 组 preset hash | ✅ 不变 |
| 56 张 L4 PNG 样张 | ✅ 由 `gate:style:full` 渲染通过（56 张；全量测试 242 pass） |
| 新增真实案例 fixture 稳定复现原问题 | ✅ `tests/p0-real-case.test.mjs` 4 用例 |

## 3. 验收清单映射（对应评审 A/B/C/D）

- **A 内容规划**：全链路测试 + 需求→议程→实际页追踪断言（`p0-real-case.test.mjs` test 1）；空标题/缺实质页/缺章节入口由 DeckPlan 校验阻断（test 2 / deck-plan 测试）。
- **B 页面内容**：DeckPlan 内容完整性 + plan↔pages 内容落实 + P1-A 容量适配 error（`deck-plan.test.mjs`、`p0-real-case.test.mjs`）。
- **C Typography/视觉质量**：排版规范 create/apply/check/audit；标题孤字/实际文字碰撞基于字形墨迹区域；P1 深化已实现图表标题重复校验（`chartTitle != title`，原生图表默认不写内部标题）、章节页标题与议程一致、图表系列/单位口径/时间范围 warning，并固化为 `tests/pptx-quality-benchmark.test.mjs` 回归样例。
- **D 回归稳定性**：全量测试、旧 48 哈希、`gate:style`、`gate:style:full` 56 张样张均通过。

## 4. 证据边界（诚实声明）

- 本轮验证的是**确定性插件链路与质量门禁**，不是「重新让 LLM Agent 生成一版完整 14 页」；Agent 是否稳定地先生成 DeckPlan 并正确填参数，改由真实案例与可复现的质量回归基准持续验证（见 `docs/pptx-quality-regression-benchmark.md`）。
- 旧文件 `市场部年终汇报.pptx` 未纳入仓库 fixture（保留在 `D:/A_TEST`）；fixture 为脱敏后的 14 页重建，保留原业务重点与关键数字。
- 图表标题与页面标题重复的自动检测、章节标题一致性、图表系列/单位口径/时间范围 warning 已在 P1 深化实现，并由 `docs/pptx-quality-regression-benchmark.md` 固化正反样例（系列/单位口径/时间范围目前为 warning 级）。
- 验收中 `agenda` 版式 4 处 overlap warning 是既有布局问题（P3-B 矩阵已登记）；不计为新版本引入，也不作为新问题豁免依据。
