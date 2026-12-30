# PPTX 真实业务案例与质量回归基准

> 状态：**已建立并纳入自动化回归**；作为 P0/P1 正式冻结的验证基线。
> 位置：`packages/pptx/tests/fixtures/p0-real-case.mjs`、`packages/pptx/tests/p0-real-case.test.mjs`、`packages/pptx/tests/pptx-quality-benchmark.test.mjs`。

## 1. 目标与边界

- 用真实 14 页业务案例（脱敏：星澜咖啡市场部年终汇报）固化「需求输入 → DeckPlan → pages → 质量门禁 → create → render/audit」的确定性回归；
- 不依赖外部 xlsx/pptx 真值文件，不依赖 LLM 重新生成；
- 不采集/上报任何使用数据；原匿名采集方案已整体取消；
- 不新增版式、不扩展视觉参数、不启动 Theme 实验、不改动 P3 冻结实现或旧 48 组预设基线 hash。

## 2. 固化资产

| 资产 | 内容 |
| --- | --- |
| `REQUIREMENT_INPUT` | 脱敏需求输入：标题、目标、核心钩子、受众、长度 14、四个业务重点、内容/排版约束 |
| `GOOD_PLAN` | 固化 DeckPlan v1：4 个议程（各带 pageBudget）、4 个章节页、7 个实质内容页、封面/目录/结尾 |
| `GOOD_PAGES` | 固化的最终 14 页 pages（按 `planPageId` 与计划 1:1 对齐） |
| `POINT_MAPPING` | 四个重点 → agendaId / 章节页 ID / 实质内容页 ID 列表 / 期望版式 |
| 问题正反样例 | `TITLE_SQUEEZE_PAGE`、`TYPO_RAW_PAGE` / `TYPO_NORMALIZED_PAGE` / `TYPO_GAP_RAW` / `TYPO_GAP_NORMALIZED`、`CHART_DUPLICATE_TITLE_PLAN` / `CHART_DUPLICATE_TITLE_PAGES`、`CHART_TITLE_OK_PAGE`、`CARD_INSUFFICIENT_PLAN` / `CARD_INSUFFICIENT_PAGES` |
| 既有失败样例 | `MISSING_CHAPTER_PLAN/PAGES`、`OVER_BUDGET_PLAN` |

## 3. 四重点完整映射基线

| 重点 | agendaId | 章节页 | 实质内容页 | 期望版式 |
| --- | --- | --- | --- | --- |
| 年度成绩单 | `annual` | `s01` | `c01`, `c02` | `kpi_cards_row`, `chart_with_insight` |
| 会员增长 | `member` | `s02` | `c03`, `c04` | `kpi_cards_row`, `data_table` |
| 渠道、区域与促销 | `channel` | `s03` | `c05`, `c06` | `kpi_cards_row`, `data_table` |
| 2026 规划 | `next` | `s04` | `c07` | `timeline_horizontal` |

自动化断言（`tests/pptx-quality-benchmark.test.mjs`）逐项验证：

1. `REQUIREMENT_INPUT.requiredPoints` == `GOOD_PLAN.agenda` 标题顺序 == `POINT_MAPPING.point`；
2. 每个重点的章节页存在、`pageRole=section`、标题等于重点、`agendaId` 一致；
3. 每个重点的实质内容页 `pageRole ∈ {content,data}`、版式符合期望、`keyMessage/evidence/takeaway` 完整；
4. 实际 pages 顺序与 `planPageId` 完全一致、标题/版式/agendaId 对齐，且实际可见文本落实 `keyMessage/evidence/takeaway`；
5. `checkPlanPages` 0 error / 0 warning，覆盖率 100%，孤立页 0%。

## 4. 已知问题回归矩阵

| 问题类别 | 正/反样例 | 回归断言（P0/P1 实际效果） |
| --- | --- | --- |
| 标题挤行/孤字 | `TITLE_SQUEEZE_PAGE`（大字号窄框换行末行单字） | `predictTextFit` 报 warning（预计行数 > 可容纳行数 + 处理建议）；create 后 `check({audit:true})` 报 `blocking title_orphan`；不自动缩字号/删内容 |
| 数字粘连 | `TYPO_RAW_PAGE` / `TYPO_NORMALIZED_PAGE`、`TYPO_GAP_RAW` / `TYPO_GAP_NORMALIZED` | 原始输入 `typographyPageFindings` 命中且 `check` blocking；`create` 自动规范化为 `2025 年度经营`、`550.4 万元`、`11,615 人` 等并落盘；规范化样例幂等 |
| 图表标题重复 | `CHART_DUPLICATE_TITLE_PLAN` / `CHART_DUPLICATE_TITLE_PAGES`；`CHART_TITLE_OK_PAGE` | DeckPlan `validateDeckPlan` / `checkPlanPages` 报 `chartTitle 不能与页面标题重复`；`check({quality:true})` 未通过；`create` 拒绝；正确样例原生图表只写 `chartTitle`（`月度营业额走势`），不重复页面标题 |
| 卡片内容不足 | `CARD_INSUFFICIENT_PLAN` / `CARD_INSUFFICIENT_PAGES`（卡片页只有标题，缺 keyMessage/evidence/takeaway） | DeckPlan 校验报 `keyMessage`/`evidence`/`takeaway` 缺失；`check({quality:true})` 未通过；`create` 拒绝，不静默通过 |

## 5. 自动化运行

```bash
cd packages/pptx
node --test tests/p0-real-case.test.mjs tests/pptx-quality-benchmark.test.mjs
# 全量
npm test
npm run gate:style
npm run verify
```

- `tests/p0-real-case.test.mjs`：真实 14 页全链路（check quality → create 14 页 → render/audit → 关键数字落盘）+ 缺章节/超预算/排版原始输入失败样例；
- `tests/pptx-quality-benchmark.test.mjs`：需求输入→计划→页面对账 + 标题挤行/数字粘连/图表标题重复/卡片内容不足回归；
- 两者均已加入 `npm test` 与 `gate:style` 自动门禁。

## 6. 基线不变量与证据边界

- 旧 6 预设 48 组 hash 基线、旧版式允许项、P3 冻结实现不变；27 版式 × 3 预设 + 56 张 L4 样张策略不变；
- 新增 1 个测试文件（5 项）不改变插件 API/命令/设置面；
- 这组基准验证的是**确定性规则、计划对账、排版规范化与几何审计效果**，不是「LLM 重新生成 14 页」的统计结论；不包含生产使用数据，也不以此为任何后续版式扩展背书。
