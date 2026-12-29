# PPTX 内容质量 P1（P1-A 内容与版式适配 / P1-B 整份质量门禁）实施记录

> 状态：**首版实施完成，待评审**。前置 P0 已归档（`docs/pptx-content-quality-p0-freeze.md`）。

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
- 生产 Agent telemetry 与 T（OOXML Theme）仍为独立工作项，不混入本阶段。
