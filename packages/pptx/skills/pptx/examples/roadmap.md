# roadmap 参数化版式示例

适用：2–5 个阶段、每阶段 1–4 项交付物/要点的路线图、里程碑或实施计划。
不适用：3–5 步单线流程（用 `timeline_horizontal`）、并列要点（用 `three_column_cards`）、6 个阶段以上（拆页）。

```json
{
  "layout": "roadmap",
  "type": "content",
  "title": "实施路线图",
  "params": {
    "phases": [
      { "name": "启动", "period": "2026 Q1", "items": ["需求调研", "架构设计", "试点团队"] },
      { "name": "试点", "period": "2026 Q2", "items": ["核心功能", "A/B 验证", "反馈收集"] },
      { "name": "推广", "period": "2026 Q3", "items": ["全量上线", "培训体系", "指标看板"] }
    ]
  }
}
```

边界：2–5 个阶段，每阶段 1–4 项；`period` 可省略（列头只显示阶段名）；`name`/`period`/`items` 提供但为空/纯空白会报错。
错误：6 阶段、某阶段 5 项、空条目会被拒绝并带 `params.phases[...]` 路径；未知字段只 warning 忽略。
