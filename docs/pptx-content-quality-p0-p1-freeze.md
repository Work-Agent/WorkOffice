# PPTX 内容质量 P0/P1 正式冻结记录

> 状态：**已正式冻结**。P0（Typography / DeckPlan / 文本几何）与 P1（内容与版式适配 / 整份质量门禁 / P1 深化）的当前实现、清理与真实案例质量回归基准共同冻结；后续变更必须遵守本记录边界。
> 冻结依据：真实 14 页案例全链路 + 四类质量回归样例 + 全量确定性门禁。验证边界见 `docs/pptx-quality-regression-benchmark.md`。

## 1. 冻结提交链

| 阶段 | Commit | 内容 |
| --- | --- | --- |
| P0 设计 | `5c683bd` | Typography / DeckPlan 设计草案 |
| P0-A1 | `9fce657` | `shared/typography.ts`：排版规范化纯模块 + 测试 |
| P0-A2 | `f309da4` | create/apply 自动规范化 + notes；check 原始输入 blocking；SKILL 规则 |
| P0-A2 几何 | `a8b9060` | 实际字形墨迹区域：`title_orphan` / `text_collision`；audit 接入 |
| P0-B | `609b121` | DeckPlan v1 schema/校验/对账/报告；check/create 集成 |
| P0 收尾 | `53c24d2` | 长度契约、标题/类型严格校验、源文本格式兜底 |
| P1-A/P1-B | `3f204a2` | 内容与版式适配、整份 quality gate |
| 真实案例验收 | `0126c2f` | 14 页脱敏 fixture、全链路测试、验证报告 |
| 旧版式文本几何修复 | `59a3a36` | `before_after` / `two_column_comparison` 自适应修复；历史允许项清空 |
| P1 深化 | `d08ad9a` | 文本容量预测 `text-fit`；图表标题默认不重复、chartTitle 校验；章节标题一致性；图表规范 warning |
| 原采集试点清理 | `3194624` | 完整移除原匿名采集相关源码/设置/事件/测试/文档（保留历史提交 `b6ac422` 可追溯） |
| 质量回归基准 | `e71d0eb` | 脱敏需求输入、四重点映射、标题挤行/数字粘连/图表标题重复/卡片内容不足正反样例固化 |

## 2. 冻结基线（最终验收）

- `npx tsc --noEmit` ✅
- 全量测试 **251 pass / 0 fail**（含真实案例 4 项 + 质量回归基准 5 项）
- `npm run gate:style`：**141 项 + golden skeleton** ✅
- `npm run gate:style:full`：**141 项 + golden + 56 张 L4 样张** ✅（L4 仅生成供人工/Agent 抽检，不参与自动通过）
- `npm run verify`：`commands=20 · agent=8 · page=8` ✅
- `node scripts/build.mjs --page-only` ✅
- 旧 6 预设 48 组 hash 基线不变；旧版式允许项未放宽；未新增第 28 个版式；未扩展视觉参数；未启动 Theme 实验；P3 冻结实现未改。

## 3. 冻结能力摘要

- **Typography**：数字与中文单位空格、千分位语义（数量/金额/人数）、年份/日期/百分比/编号/编码/URL/email/路径/代码保护、中英文明确边界、幂等；create/apply 规范化并记 notes；check 对原始输入 blocking；audit 对已保存/UI 编辑文本兜底；实际字形墨迹 `title_orphan` / `text_collision` blocking。
- **DeckPlan**：`goal/coreHook/agenda(parentId)/pages`、`pageBudget`、100% 议程覆盖、0% 孤立页、章节顺序、实质页 `keyMessage/evidence/takeaway/brief/contentDensity` 完整性；实际页 `planPageId` 顺序对账 + 内容落实校验；旧 `outline` 兼容。
- **P1-A**：固定版式容量表适配、内容密度与证据数校验、实际页 items/images 超容量 error（含保留/丢弃数）；`shared/text-fit.ts` 字体度量容量预测（warning，给预计/可容纳行数、超出量与建议；不自动改写/缩小字号）。
- **P1-B**：`check({plan,pages,style,quality:true})` 整份质量门禁汇总；章节页标题与议程一致；图表 `chartTitle != title` 校验、原生图表默认不写内部标题；图表系列/数值、单位/口径、时间范围 warning。
- **质量回归基准**：脱敏需求输入、DeckPlan、14 页最终 pages、四重点完整映射断言；标题挤行、数字粘连、图表标题重复、卡片内容不足正反样例全部自动化。

## 4. 已取消事项（不保留为后续计划）

- 原匿名采集/试点方案整体取消：源码、设置入口、宿主事件发送、专项测试、文档章节与后续计划全部移除；不保留宿主 sink、opt-in 开关、事件表或数据保留安排。历史提交仅作 Git 溯源，功能影响已由 `3194624` 完整撤销。
- 真实案例验证不依赖任何生产数据收集；后续质量验证统一走 `docs/pptx-quality-regression-benchmark.md` 的确定性回归。

## 5. 明确不在本次冻结内 / 保持不变

- 不新增第 28 个版式；不扩展视觉参数；不启动 T（OOXML Theme）实验；
- `quality:true` 保持显式可选，未扩大为所有内部操作强制；`deliver` 现有视觉/评审回执卡口未改；
- 不做像素 diff 门禁；不自动替换版式、不自动删内容、不静默缩小字号；
- 图表系列/单位口径/时间范围为 warning；旧 `agenda` 版式既有 4 处 overlap warning 仍按 P3-B 登记，不作为新问题豁免依据；
- 不声称有生产 Agent 使用统计；验证为确定性规则/渲染/审计回归，不是 LLM 重生成统计结论。

## 6. 冻结后变更规则

1. 任何 P0/P1 行为改动必须先有真实案例或质量回归失败证据，并先补 fixture/断言再修复；
2. 必须独立提交与评审；不得放宽旧 48 组 hash、旧允许项或已有 blocking 规则来让新功能通过；
3. 不得以“历史问题”为由豁免新发现；新问题必须修复或明确评审记录；
4. 不降低现有质量门禁；如需变更 quality/deliver 执行策略或新增版式，需另立阶段与评审，不混入本冻结范围；
5. 保持 P3 冻结（`e0d5148`）与 `docs/pptx-quality-regression-benchmark.md` 基线可追踪。
