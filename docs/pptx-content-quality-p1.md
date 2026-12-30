# PPTX 内容质量 P1（P1-A 内容与版式适配 / P1-B 整份质量门禁）实施记录

> 状态：**已正式冻结**（正式冻结记录见 `docs/pptx-content-quality-p0-p1-freeze.md`；真实 14 页案例与质量回归基准见 `docs/pptx-real-case-validation-report.md`、`docs/pptx-quality-regression-benchmark.md`）。前置 P0 已归档（`docs/pptx-content-quality-p0-freeze.md`）。

## P1-A：内容与版式适配

- 新增 `src/shared/layout-fit.ts`：
  - 固定版式容量表（P3-D 的 `FIXED_LAYOUT_CAPACITY` 移到此处，供 create/check 共享；旧 pages 流程仍保持 warning，不改变旧行为）；
  - `planPageFitIssues`：DeckPlan 实质页 `contentDensity: high` 配低密度版式（cover/section/quote/hero/closing 等）→ error；计划 `evidence` 数超出所选版式容量 → error（建议改用 data_table 或拆页）；
  - `layoutFitIssues`：plan+pages 流程中实际页面 `items/images` 超出所选版式容量 → **error**（明确保留前 N / 丢弃 M-N，建议改版式/拆页；旧 pages 流程不升级，保持 P3-D warning）；high 密度配低密度版式 → error。
- 接入 `validateDeckPlan` / `checkPlanPages`；不再只在 expandDeck 里给 warning。

## P1-B：整份 PPT 质量门禁

- `pptx.check({ plan, pages, style, length?, quality: true })` 新增整份质量门禁汇总块：
  - 聚合：DeckPlan（覆盖/孤立/顺序/内容完整性/版式适配）、原始输入排版格式 blocking、样式校验、版式参数校验、页面内容 rubric blocking（对比度/空文本/字数）、长度契约；
  - 输出 `整份 PPT 质量门禁：通过（议程覆盖 100% · 孤立页 0% · 阻断 0）` 或 `未通过 · 阻断 N（分项计数…）` + DeckPlan 前 8 条错误；
  - 不替代 P3 `gate:style`（视觉回归）与现有页面 audit：内容质量门禁是交付前汇总，audit 仍负责实际渲染几何/文本字形检查。
- SKILL 更新：最终交付前调用 `pptx_check({ plan, pages, style, quality: true })`。

## 测试与验收

- `tests/deck-plan.test.mjs` 增加 P1-A/P1-B 用例：密度/证据超容量 error、实际 items 超容量 error（保留/丢弃数）、quality 通过/未通过对账。
- `npx tsc --noEmit`；全量测试 **238 pass**；`npm run gate:style`：**128 项 + golden**；`npm run verify`；`build --page-only` 全部通过。
- 未新增版式、未修改 P3/P0 冻结基线与旧允许项。

## 边界与后续

- P1-A 首版基于固定容量表 + DeckPlan 内容密度/证据数/items/images 计数，**不做自动替换版式**（只报错与建议）；文本长度级版式容量（按实际字体度量预估）留待后续迭代校准。
- P1-B `quality` 为可选显式参数；旧 `outline`/pages 流程不强制。
- 真实业务案例与 PPTX 质量回归基准建设、T（OOXML Theme）仍为独立工作项，不混入本阶段。


## 评审拍板（冻结）

- **quality 三阶段**：当前保持 `quality:true` 显式可选；稳定期在 Agent 正式 PPT 交付流程中默认启用；强制期由 `deliver` 强制阻断。强制对象是交付门禁，不是所有内部编辑操作。
- **严重级别**：blocking = 内容缺失/计划对账失败/实际文字碰撞等必须修复；warning = 容量风险、潜在孤字、非关键建议；info = 规范化记录/非阻断提示。继续避免把所有发现设成 blocking 导致 Agent 为过门禁删内容。
- **P1-B 深化优先级**（暂缓至真实使用证据）：图表标题与页面核心结论一致性 → 系列名称/单位/时间范围/口径完整性 → 章节标题与实际页面内容一致性 → quality 与 deliver 衔接；与 P3 `gate:style` 保持职责分层。
- **P1-A 深化边界**（暂缓）：先做字体度量与文本行数容量预测（预计行数/可容纳行数/超出程度/处理建议），定位为容量预测而非自动排版引擎；不改写核心内容、不静默缩字号。

## 真实案例验收

- 14 页脱敏 fixture 全链路通过（DeckPlan 覆盖 100% / 孤立页 0% / quality gate 通过 / create 14 页 / audit 无新增阻塞）；
- 预期失败样例（缺章节、超预算、数字单位粘连）均被拦截；
- 详细清单与证据边界见 `docs/pptx-real-case-validation-report.md`。


## P1 深化首版（实施记录）

- **P1-A 字体度量容量预测**：新增 `src/shared/text-fit.ts`：
  - 使用渲染器 `HeuristicMetrics` 作为度量（可注入其它度量）；按元素文本框 w/h 与段落/字号/行距估算换行行数与内容高度；
  - 超出文本框高度 >4px 时输出 `TextFitFinding`：`currentLines` / `capacityLines` / `overflowPx` / `overflowRatio` / `suggestion`（缩短标题、拆分内容、调整字号或更换现有版式），固定 `warning` 级别；
  - **不修改元素/文案/字号**（不做自动排版引擎）；
  - 接入 `pptx.check({ pages, style, fit: true })` 输出 `文本容量预测：…`；结果也计入 `quality:true` 的 warning 计数与明细。
- **P1-B 图表规范与章节一致性**：
  - 原生图表内部标题修复：`nativeChartsOf` 默认不再把 `page.title` 写成图表标题；仅显式 `page.chartTitle` 时写入（避免标题重复）；`DesignPage`/`PlanPage` 增加可选 `chartTitle`；
  - DeckPlan 校验：`chartTitle` 不能与页面标题重复；section 页标题必须与所属议程标题一致（目录/章节一致性）；实际页面 `chartTitle` 与计划一致；
  - `checkPlanPages` chart 页 warning：系列名称/数值可解析性不足、缺少单位/数据口径、缺少时间范围；warning 进入 `quality:true` 汇总；
- `tests/p1-deepening.test.mjs` 覆盖上述预测/一致性/图表标题与 warning；本轮全量测试 **246 pass**、`gate:style` **136 项 + golden**、`verify`、page-only build 通过。


## 质量回归基准（正式冻结依据）

- 真实 14 页案例的脱敏需求输入、DeckPlan、pages、四重点完整映射及标题挤行/数字粘连/图表标题重复/卡片内容不足正反样例已固化，见 `docs/pptx-quality-regression-benchmark.md` 与 `tests/pptx-quality-benchmark.test.mjs`。
