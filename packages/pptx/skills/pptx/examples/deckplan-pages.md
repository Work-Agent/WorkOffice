# DeckPlan + pages 最小示例（14 页案例节选）

先 `check --styles true` 选风格，再 `check --plan ... --pages ... --quality true`，通过后 `create`。
```json
{
  "v": 1,
  "goal": "复盘 2025 年经营结果并给出 2026 年增长规划",
  "coreHook": "守住会员基本盘，提升渠道与促销效率",
  "agenda": [
    { "id": "annual", "title": "年度成绩单", "pageBudget": { "min": 3, "target": 3, "max": 3 } }
  ],
  "pages": [
    { "id": "p01", "title": "市场部年终汇报", "type": "cover", "pageRole": "cover", "layout": "cover_typography_hero", "brief": "封面：年度复盘与 2026 规划", "contentDensity": "low" },
    { "id": "s01", "title": "年度成绩单", "type": "content", "pageRole": "section", "agendaId": "annual", "layout": "section_divider", "brief": "PART 01 章节标题与说明", "contentDensity": "low" },
    { "id": "c01", "title": "全年营业额 550.4 万元，已完成订单 9.2 万单", "type": "data", "pageRole": "data", "agendaId": "annual", "layout": "kpi_cards_row",
      "keyMessage": "全年营业额与订单双增长，会员规模持续扩大", "evidence": ["550.4 万元", "9.2 万单", "11,615 人"],
      "takeaway": "下半年环比增长 13.0%，增长动力来自会员扩张与暑期旺季", "brief": "年度核心指标总览", "contentDensity": "medium" }
  ]
}
```
对应实际页（每页带 `planPageId`，可见文本落实 keyMessage/evidence/takeaway）：
```json
[
  { "planPageId": "p01", "title": "市场部年终汇报", "type": "cover", "layout": "cover_typography_hero", "subtitle": "星澜咖啡 · 2025 年度复盘与 2026 规划" },
  { "planPageId": "s01", "title": "年度成绩单", "type": "content", "layout": "section_divider", "agendaId": "annual", "kicker": "PART 01", "subtitle": "全年营业额、订单与月度走势" },
  { "planPageId": "c01", "title": "全年营业额 550.4 万元，已完成订单 9.2 万单", "type": "data", "layout": "kpi_cards_row", "agendaId": "annual",
    "kicker": "全年营业额与订单双增长，会员规模持续扩大", "items": [{ "value": "550.4 万元", "title": "营业额", "note": "已完成订单实付金额" }, { "value": "9.2 万单", "title": "订单" }, { "value": "11,615 人", "title": "新增会员" }], "footnote": "下半年环比增长 13.0%，增长动力来自会员扩张与暑期旺季" }
]
```
运行命令：`ws pptx/pptx check <ref> --plan ... --pages ... --style corporate-light --length 14 --quality true`。
