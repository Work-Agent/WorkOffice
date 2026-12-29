# PPTX 内容质量 P0 实施归档（Typography / DeckPlan）

> 状态：**实施完成，待评审冻结**。P3 保持冻结（`e0d5148`）；本阶段不新增版式、不改旧 48 基线/旧允许项。

## 1. 提交节点

| 阶段 | Commit | 内容 |
| --- | --- | --- |
| P0 设计草案 | `5c683bd` | Typography / DeckPlan 设计草案 |
| P0-A1 | `9fce657` | `shared/typography.ts` 纯模块：保护区/数字语义/千分位/中文单位/序数/中英文边界/幂等/变更记录/lint 路径 |
| P0-A2 | `f309da4` | create/apply/check 接入：expandDeck 规范化+notes、apply 文本 op 规范化+回执 notes、check 原始输入 blocking 不自动修复 |
| P0-A2 几何 | `a8b9060` | `typography-layout.ts` 实际字形墨迹区域：title_orphan / text_collision blocking、源文本格式兜底、既有历史问题清单与校准测试（最终收尾提交见 git 历史） |
| P0-B1/B2/B3 | `609b121` | DeckPlan v1 schema、议程树/预算/覆盖/内容完整性、plan↔pages 稳定 planPageId 对账、check/create 集成、SKILL 规划流程 |

## 2. 已实现能力

- **Typography**：数字与中文单位空格、千分位语义、年份/百分比/日期/编号/产品编码/URL/email/路径/代码保护、中英文明确语言边界空格、幂等；create/apply 自动规范化并记录 notes；check 检查原始输入 blocking，不自动修复；audit 对已保存/UI 编辑文本兜底格式检查 + 实际字形墨迹区域孤字/碰撞检查。
- **DeckPlan**：`goal/coreHook/agenda(parentId 两级章节树)/pages`、`pageBudget{min,target,max}`（超 max/min error、<target warning；章节页计入、front/back/appendix 不计入）、叶子议程章节入口+实质页、覆盖率 100%、孤立页 0%、顺序不可回跳、实质页 keyMessage/evidence/takeaway/brief/contentDensity 完整性；实际页面强制 `planPageId` 稳定对账并验证 keyMessage/evidence/takeaway 真实落入页面文本；旧 `outline` 兼容。

## 3. 验收证据

- `npx tsc --noEmit` 通过
- 全量测试 **237 pass**（含旧 48 组 hash 基线）
- `npm run gate:style`：127 项 + golden
- `npm run gate:style:full`：127 项 + golden + 56 张 L4
- `npm run verify`、`build --page-only` 通过
- 校准：27 版式 × 3 预设 + 10 预设样张，文本几何仅命中已登记历史问题（`docs/pptx-typography-layout-known-issues.md`），不修改旧几何/旧基线

## 4. 明确遗留（不阻塞 P0 验收）

1. **历史旧版式文本几何问题**：`bold-red × before_after` 文字碰撞；`two_column_comparison` 大字号 value 在 4 个预设下末行孤立「时」——保留记录，独立旧版式修复任务处理。
2. **真实业务案例 fixture**：仓库没有原始 14 页案例文件/数据；当前以 27×3 矩阵、10 预设样张、DeckPlan 反例和合成排版测试覆盖；后续可补真实匿名 fixture。
3. **P0-B1/B2 提交合并**：`609b121` 同时包含 schema 与集成；如需严格分提交可后续拆（不重写冻结前历史）。
4. **P1-A（内容与版式适配）/P1-B（整份 PPT 质量门禁）**：按评审要求暂缓，待 P0 冻结后另立项。
5. **Telemetry**：P3 验证方案仍为草案，未实施；不混入 P0。

## 5. 后续建议顺序

1. 评审 P0 实现与历史问题清单，冻结 P0；
2. 再决定是否启动 P1-A（基于 DeckPlan 内容密度/数据维度与版式容量适配）与 P1-B（统一内容质量门禁）；
3. 生产 Agent 使用效果验证（telemetry）与 T 实验保持独立工作项，不混入 P1。
