# P3 验证方案（真实业务案例与质量回归基准）

> 状态：**原验证方案已整体取消，不保留为后续任务**。P0/P1/P3 的质量验证统一由真实业务案例 fixture 与可复现的 PPTX 质量回归基准承担，详见 `docs/pptx-quality-regression-benchmark.md`。

## 保留的验证原则

- 不做像素 diff 门禁；L1–L3 自动化 + golden skeleton + L4 抽样人工/Agent 审阅；
- 验证材料只使用脱敏后的仓库 fixture，不包含路径、用户标识或模型内容；
- 不以统计推断替代真实案例复核；无样本场景不做过度结论；
- 真实业务案例必须脱敏后固化为仓库 fixture，断言可确定性复现；
- 质量规则调整必须先有真实案例/回归失败证据，再独立提交与评审。

## 后续验证方式

- 真实 14 页案例：需求重点 → DeckPlan → pages → create → render/audit / quality gate 全链路回归；
- 真实问题样本：标题挤行、数字粘连、图表标题重复、卡片内容不足等固化为正反样例；
- 新发现的问题先进入 `docs/pptx-typography-layout-known-issues.md` 或质量基准文档，再按阶段修复与冻结。
