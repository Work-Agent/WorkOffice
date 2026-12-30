# PPTX 内容质量 P0 实施归档（Typography / DeckPlan）

> 状态：**已正式冻结**（正式冻结记录、最终提交链与边界见 `docs/pptx-content-quality-p0-p1-freeze.md`）。真实 14 页案例与质量回归基准已验收（`docs/pptx-real-case-validation-report.md`、`docs/pptx-quality-regression-benchmark.md`）；P3 保持冻结（`e0d5148`）；本阶段不新增版式、不改旧 48 基线/旧允许项。

## 1. 提交节点

| 阶段 | Commit | 内容 |
| --- | --- | --- |
| P0 设计草案 | `5c683bd` | Typography / DeckPlan 设计草案 |
| P0-A1 | `9fce657` | `shared/typography.ts` 纯模块：保护区/数字语义/千分位/中文单位/序数/中英文边界/幂等/变更记录/lint 路径 |
| P0-A2 | `f309da4` | create/apply/check 接入：expandDeck 规范化+notes、apply 文本 op 规范化+回执 notes、check 原始输入 blocking 不自动修复 |
| P0-A2 几何 | `a8b9060` | `typography-layout.ts` 实际字形墨迹区域：title_orphan / text_collision blocking、源文本格式兜底、既有历史问题清单与校准测试（最终收尾提交见 git 历史） |
| P0-B1/B2/B3 | `609b121` | DeckPlan v1 schema、议程树/预算/覆盖/内容完整性、plan↔pages 稳定 planPageId 对账、check/create 集成、SKILL 规划流程 |
| P1-A/P1-B | `3f204a2` | 内容与版式适配 + 整份 quality gate |
| 真实案例验收/fixture | 本轮提交 | `tests/fixtures/p0-real-case.mjs`、`tests/p0-real-case.test.mjs`、`docs/pptx-real-case-validation-report.md` |

## 2. 已实现能力

- **Typography**：数字与中文单位空格、千分位语义、年份/百分比/日期/编号/产品编码/URL/email/路径/代码保护、中英文明确语言边界空格、幂等；create/apply 自动规范化并记录 notes；check 检查原始输入 blocking，不自动修复；audit 对已保存/UI 编辑文本兜底格式检查 + 实际字形墨迹区域孤字/碰撞检查。
- **DeckPlan**：`goal/coreHook/agenda(parentId 两级章节树)/pages`、`pageBudget{min,target,max}`（超 max/min error、<target warning；章节页计入、front/back/appendix 不计入）、叶子议程章节入口+实质页、覆盖率 100%、孤立页 0%、顺序不可回跳、实质页 keyMessage/evidence/takeaway/brief/contentDensity 完整性；实际页面强制 `planPageId` 稳定对账并验证 keyMessage/evidence/takeaway 真实落入页面文本；旧 `outline` 兼容。

## 3. 验收证据

- `npx tsc --noEmit` 通过
- 全量测试 **242 pass**（含旧 48 组 hash 基线 + 真实案例 fixture 4 项）
- `npm run gate:style`：132 项 + golden
- `npm run gate:style:full`：132 项 + golden + 56 张 L4
- `npm run verify`、`build --page-only` 通过
- 校准：27 版式 × 3 预设 + 10 预设样张，文本几何仅命中已登记历史问题（`docs/pptx-typography-layout-known-issues.md`），不修改旧几何/旧基线

## 4. 明确遗留（不阻塞 P0 冻结）

1. **历史旧版式文本几何问题**：`bold-red × before_after` 文字碰撞；`two_column_comparison` 大字号 value 在 4 个预设下末行孤立「时」——评审拍板**接受保留在历史问题清单**；明确边界：历史问题不是新版本豁免理由、新增问题正常触发、分别保留复现输入与状态（见 `docs/pptx-typography-layout-known-issues.md`）；不静默删内容、不缩小所有版式字号、不随意调整旧允许项，独立旧版式修复任务处理。
2. **真实业务案例 fixture**：已基于 `D:/A_TEST/市场部年终汇报.pptx`（14 页）脱敏固化 `tests/fixtures/p0-real-case.mjs` + 预期失败样例（缺章节/超预算/数字单位粘连），验收报告见 `docs/pptx-real-case-validation-report.md`。原旧文件保留在 `D:/A_TEST`，不再把「缺真实 fixture」列为遗留。
3. **P0-B1/B2 提交合并**：评审拍板**有条件接受**（同一功能契约允许合并，保留逻辑边界与独立测试组）：`tests/deck-plan.test.mjs` 保留 DeckPlan 自身完整性 / plan-pages 对账独立用例，`tests/p0-real-case.test.mjs` 保留真实需求覆盖率追踪用例（四重点→议程→章节/内容页）。
4. **P1-B quality 门禁策略**：评审拍板三阶段——当前 `quality:true` 显式可选 → 稳定期正式交付流程默认启用 → 强制期 `deliver` 强制执行；强制的是交付门禁，不强制所有内部编辑；结果分 blocking/warning/info（规范化记录等非阻断），避免为过门禁做不合理内容删减。
5. **真实案例验证**：真实 14 页案例已固化并验收；生产使用效果评估不再作为本冻结范围。

## 5. 后续建议顺序

1. 评审 P0 实现与历史问题清单，冻结 P0；
2. 再决定是否启动 P1-A（基于 DeckPlan 内容密度/数据维度与版式容量适配）与 P1-B（统一内容质量门禁）；
3. 真实业务案例与 PPTX 质量回归基准建设、T 实验保持独立工作项，不混入 P1。


## 6. 正式冻结补充

- 历史旧版式文本几何问题已由 `59a3a36` 独立修复（`before_after` / `two_column_comparison` 自适应，历史允许项清空）；P1 深化（`d08ad9a`：文本容量预测/图表标题与章节一致性）已纳入。
- 原匿名采集试点已整体清理（`3194624`），源码/设置/事件/测试/文档/后续计划均不保留；不降低现有质量门禁。
- 真实业务案例与质量回归基准已建立（`e71d0eb`，见 `docs/pptx-quality-regression-benchmark.md`）；最终验收为全量测试 251 pass、`gate:style` 141 项 + golden、`gate:style:full` 56 张 L4、`verify`、page build 通过。
- **正式冻结记录以 `docs/pptx-content-quality-p0-p1-freeze.md` 为准。**
