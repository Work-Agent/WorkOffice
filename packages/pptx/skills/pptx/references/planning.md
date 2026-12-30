# 规划、验收与排版规范（按需读取）

## DeckPlan（先规划，再写页面）

`ws pptx/pptx check <ref> --plan ...`（可加 `--pages ...`）与 `create --plan ... --pages ...` 共用同一套校验。先写 plan，再逐页写 pages，不能「先写 14 页再补结构」。

```json
{
  "v": 1,
  "goal": "说明全年经营结果并给出 2026 年增长规划",
  "coreHook": "守住会员基本盘，提升渠道与促销效率",
  "agenda": [
    { "id": "annual", "title": "年度经营成绩", "pageBudget": { "min": 3, "target": 4, "max": 5 } },
    { "id": "member", "title": "会员增长与价值", "pageBudget": { "min": 2, "target": 3, "max": 4 } }
  ],
  "pages": [
    { "id": "p1", "title": "封面", "type": "cover", "pageRole": "cover", "layout": "cover_typography_hero", "brief": "封面标题与副标题", "contentDensity": "low" },
    { "id": "s1", "title": "年度经营成绩", "type": "content", "pageRole": "section", "agendaId": "annual", "layout": "section_divider", "brief": "章节标题与说明", "contentDensity": "low" },
    { "id": "c1", "title": "华东和华南贡献主要营业额", "type": "data", "pageRole": "data", "agendaId": "annual", "layout": "kpi_cards_row",
      "keyMessage": "华东和华南是全年营业额主要贡献区域", "evidence": ["华东营业额：550.4 万元", "华南营业额：420.6 万元"], "takeaway": "下一年度优先保障核心客户和渠道资源", "brief": "区域营业额对比", "contentDensity": "medium" }
  ]
}
```

硬规则：

- 叶子议程（无子议程）必须有章节入口（该议程下 `pageRole:"section"` 页，或标题与议程同名的页面）+ 至少一张实质内容页（`content`/`data`），议程覆盖率 100%；
- `content`/`data`/`section` 页必须归属存在的 `agendaId`，不能孤立；章节顺序与 `agenda` 顺序一致、不能回跳；
- `parentId` 支持两级章节树；`pageBudget` 为 `{min,target,max}`：>max error、<min error、<target warning；章节页计入对应议程预算，cover/agenda/closing/appendix 不计入；`length` 仍是最高优先级；
- 实质页必填 `keyMessage`（不能只是标题复述）、`evidence`（至少 1 项）、`takeaway`、`brief`、`contentDensity`；只写标题会报「内容不足」；
- 实际页面必须用 `planPageId` 与 `plan.pages[].id` 按顺序 1:1 对账；页数/顺序/标题/type/layout/agendaId 必须一致；实际可见文本必须包含 `keyMessage`、全部 `evidence`、`takeaway`，否则报「内容未落实 DeckPlan」；
- `contentDensity:high` 配低密度版式、计划 evidence 数或实际 items/images 超所选版式容量 → plan/plan+pages 报 error 并给保留/丢弃数、改版式或拆页建议；
- section 页标题必须与所属议程标题一致；`chartTitle` 不能与页面标题重复；实际页 `chartTitle` 与 plan 一致；
- 旧 `outline` 仍兼容（旧流程/导入），新流程以 DeckPlan 为规划源。

## outline（旧流程兼容）

```json
{
  "core_hook": "毛利跌了 40%，货量却在涨",
  "pages": [
    { "title": "The 40% squeeze", "type": "cover", "layout": "cover_typography_hero", "brief": "主标题 + 时间段副标题 + 汇报人", "image_queries": [] },
    { "title": "Where the margin went", "type": "content", "layout": "three_column_cards", "brief": "三张卡：燃油 +31%、工资 +18%、即期运价 -22%，每张一条来源", "image_queries": ["container port cranes at dawn"] }
  ]
}
```

`check --outline` 直接 error 的情况：`core_hook` 缺失、`type`/`layout` 不在版式库、brief 出现 `XX%`/`TBD`/`lorem`、连续两页同版式。

## 质量门禁与容量预测

- 最终整份门禁：`ws pptx/pptx check <ref> --plan ... --pages ... --style ... --quality true` 汇总 DeckPlan 覆盖、原始排版格式、样式/版式参数、页面内容阻断、长度契约，并给 warning 计数与建议；只有通过后才交付。
- 文本容量预测：`ws pptx/pptx check <ref> --pages ... --style ... --fit true` 输出预计占用行数/可容纳行数/超出量与处理建议（warning，不自动改写/缩小字号）。
- `check` 检查的是展开后真正会落盘的内容；`check --audit` 另查实际渲染几何，不替代 `quality`。

## 图表规范

- `nativeChart: true` 默认不写图表内部标题（避免重复页面标题）；需要内部标题时显式给 `chartTitle`（不得与页面标题相同）。
- 图表页建议在 evidence/body/footnote 说明系列名称、单位/数据口径、时间范围；缺失会在 plan+pages 中给 warning。
- `chart_with_insight` 的 `items[].value` 必须可解析为数字/百分比（2–4 项）；`data_table` 加 `nativeTable: true` 生成原生表格。

## 排版规范（P0-A 硬规则）

- 数字与中文单位/量词间加一个半角空格：`550.4万元` → `550.4 万元`、`2025年` → `2025 年`、`第1季度` → `第 1 季度`、`10–20人` → `10–20 人`；`44.9%` 不加空格；`Q1`/`VIP5`/`SKU-001`/日期/时间/电话/编号/URL/email/路径不拆。
- 普通数量/金额/人数等整数 ≥4 位加千分位：`1200万元` → `1,200 万元`、`10000人` → `10,000 人`；年份/日期/电话/账号/编号/百分比不加千分位。
- 中英文在明确语言边界加空格：`AI技术` → `AI 技术`、`2025年度AI发展` → `2025 年度 AI 发展`；保护区（URL/email/路径/行内代码/产品编码）原样保留。
- `create` / `apply` 会自动规范化并写 notes/回执；`check` 检查原始输入并报 blocking，不自动修复；UI 手工输入由 `check --audit` 兜底。
- `check --audit` 额外做实际文字区域 blocking 检查：标题孤字/孤立单位、实际文字碰撞（基于字形墨迹而非容器矩形）。

## 内容质量基准（回归样例）

真实 14 页脱敏案例已固化在 `tests/fixtures/p0-real-case.mjs` 与 `tests/pptx-quality-benchmark.test.mjs`：需求输入 → DeckPlan → 四重点章节/内容页映射；标题挤行、数字粘连、图表标题重复、卡片内容不足正反样例；完整说明见仓库 `docs/pptx-quality-regression-benchmark.md`。
