# PPTX 风格系统 P3 冻结归档

> 状态：**已冻结**（评审通过；冻结基线为 P3 最终加固提交 `e0d5148`）。
> 本文件只做归档与约束记录，不改变任何实现或测试；P3 设计/实施记录见 `docs/pptx-style-p3-design.md` §8。

---

## 1. 冻结提交节点

| 阶段 | Commit | 内容 |
| --- | --- | --- |
| P0（历史冻结） | 见 P1 前历史 | StyleSpec v1、预设数据化、字体解析、背景角色、图表系列色、旧预设基线 |
| P1 | `1266324` | 10 套预设 + PresetGuide + 游戏指南/art direction/check styles + SKILL 动态指南 |
| P2 | `2510836` | 风格来源/覆盖/DeckStyle 适配器/模板提取/StyleTemplate/style_template/notes 压缩 |
| P3 设计与 P3-0 | `226caa1` | P3 设计冻结 + 参数化版式缺口盘点（可复现实验与决策） |
| P3-A | `2baef50` | TemplateGallery 死入口/对话框/菜单/桩 API 清理（i18n 上游镜像键按同步规则保留） |
| P3-B | `3e017d5` | `gate:style` 视觉回归门禁 + 27 版式覆盖矩阵基础（当时 25 版式） |
| P3-C1 | `ad10fba` | `org_chart` 参数化固定版式（schema/Builder/check/create/outline/Agent 指南/测试/L4） |
| P3-C2 | `2842cef` | `roadmap` 参数化固定版式（C2 证据复核、schema/Builder/测试/L4/golden） |
| P3-D | `e25aa12` | 旧版式容量警告、文档/SKILL 收尾、designLanguage 仅评估不引入 schema |
| P3 最终加固 | `e0d5148` | 评审核查加固：树循环/重复引用、几何回归、roadmap 内容守恒/字号下限/fit、容量精确 keep/drop 测试、27×3 深度覆盖、56 条样张清单、真实案例回归 backlog 记录 |

**历史约束**：`1266324`（P1）与 `2510836`（P2）未被改写；`ad10fba`、`2842cef`、`e25aa12` 保留独立可回滚价值；`e0d5148` 为 P3 最终加固提交；P3 提交未混入 T（OOXML Theme 输出）实验；工作区在冻结时为干净状态。

---

## 2. 冻结验收证据

| 项目 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| 全量自动化测试 | **224 pass / 0 fail**（含旧 6 预设 48 组视觉 hash 基线不变） |
| 旧版式允许项 | 旧 `preset-samples` 允许项未修改；覆盖矩阵新增显式记录的既有 `bold-red × before_after` finding（见 §4） |
| 自动样式门禁 `npm run gate:style` | **114 项样式测试 + golden skeleton** 通过 |
| 完整门禁 `npm run gate:style:full` | 自动门禁 + **56 张 L4 PNG** + 样张清单校验通过（不加入像素 diff 门禁） |
| `npm run verify` | 通过（verify ok · @workstudio/plugin-pptx@0.3.18 · commands=20 · agent=8 · page=8） |
| `node scripts/build.mjs --page-only` | 通过 |
| 覆盖矩阵 | 27 版式 × 3 代表预设（L1 字体/颜色/背景/图表适用性 + L2/L3 几何审计）；非图表版式 `chartSeries = N/A` |
| L4 样张清单 | `packages/pptx/benchmarks/style-sample-manifest.json`（56 条：50 基础 + 6 参数化；6 条 `reviewed-pass`，50 条如实 `pending`） |
| T 实验隔离 | P3 提交无 Theme/OOXML Theme 改动；T 仍在独立分支/开关 |
| 生产 Agent 使用统计 | **无生产使用统计（证据缺口如实保留）**；后续改为真实业务案例与质量回归基准，见 `docs/pptx-quality-regression-benchmark.md` |

完整实现记录、命令与偏差说明见 `docs/pptx-style-p3-design.md` §8.1–§8.6；P3-0 缺口盘点见 `docs/pptx-style-p3-0-inventory.md`。

---

## 3. 冻结资产清单（关键入口）

- 风格规范与解析：`packages/pptx/src/shared/style-spec.ts`、`styles.ts`、`fonts.ts`、`preset-guides.ts`、`style-guide.ts`、`art-direction.ts`
- P2 管线：`style-provenance.ts`、`style-override.ts`、`style-adapters.ts`、`style-extract*.ts`、`style-templates.ts`、`engine/style-template.ts`
- 参数化固定版式：`src/shared/layout-params.ts`（schema/错误路径/fit/指南）、`src/shared/layouts.ts`（27 个 Builder，含 `org_chart`/`roadmap`）、`src/shared/outline.ts`
- 页面/引擎接入：`src/shared/design.ts`（`page.params`、`layoutErrors`、容量警告）、`src/shared/check.ts`、`src/engine/build.ts`
- Agent 指引：`packages/pptx/skills/pptx/SKILL.md`（27 版式 + 参数化示例/边界/错误/选型对比）
- 回归资产：
  - `tests/fixtures/preset-baseline.json`（旧 6 预设 48 组 hash）
  - `tests/fixtures/layout-sample-pages.mjs`（27 版式样板）
  - `tests/preset-samples.test.mjs`、`tests/preset-coverage.test.mjs`、`tests/org-chart.test.mjs`、`tests/roadmap.test.mjs`、`tests/layout-capacity.test.mjs`、`tests/style-sample-manifest.test.mjs`
  - `benchmarks/style-regression.mjs`、`benchmarks/style-samples.mjs`、`benchmarks/visual.mjs`、`benchmarks/golden/*.txt`
  - `benchmarks/style-sample-manifest.json`（56 条 L4 样张追踪清单）

---

## 4. 明确保留的遗留事项（不阻塞冻结）

### 4.1 `bold-red × before_after` 既有重叠（旧版式视觉修复 backlog）

- **现象**：在 `bold-red` 预设（`scale.number = 60`）下，既有 `before_after` 版式的 value 盒高 70px，按 60pt 实际行高约 96px 渲染，与下方 note 盒相交 16px，`auditSlideFindings` 报 `overlap/warning`（两列各一处）。
- **归因**：旧预设 + 旧版式既有行为；非 P3 新参数化版式引入；由 27×3 深度覆盖首次稳定检出。
- **当前处理**：保留旧版式几何不变；仅在 `tests/preset-coverage.test.mjs` 的覆盖矩阵允许项中显式登记并注释原因；**未改旧 `preset-samples` 允许项、未改旧 48 组基线哈希**。
- **后续独立修复任务（进入 backlog，不在 P3 内做）**：
  1. 核对实际文本行高与字号/字体/文案长度的关系；
  2. 优先调整 `before_after` 内容区域或字号策略（不静默缩小文案）；
  3. 检查其他预设（尤其大 `scale.number` 预设）是否存在同类问题；
  4. 修复后单独审查旧 48 组哈希及允许项变化，独立提交与评审。

### 4.2 真实业务案例与质量回归基准（下一阶段工作项）

- 当前 P3 测试与基线证明的是实现正确性、已知失败案例覆盖、参数化边界与已知样板视觉质量，**不能证明真实生产中 Agent 版式选择已改善**。
- 不再建设任何采集/上报/试点体系；后续以真实业务案例与可复现质量回归基准验证（见 `docs/pptx-quality-regression-benchmark.md`）。

---

## 5. 冻结规则（后续变更必须遵守）

1. 不在 P3 冻结后继续追加「只为提高测试覆盖数字」的改动；P3 后续如需修复，必须对应明确缺陷/证据并独立提交。
2. 不再新增参数化版式（含 `pricing_table`/`process_steps`），直到真实业务案例与质量回归基准给出可复现的内容表达缺口证据（见 `docs/pptx-quality-regression-benchmark.md`）。
3. `e0d5148` 作为 P3 最终加固提交保留；不重写 P1/P2/P3 既有提交历史。
4. T（OOXML Theme 输出）保持独立分支/开关，不影响 explicit HEX 主线。
5. 未来新增第 28 个版式或调整样张时，必须同步更新覆盖矩阵、golden 策略、SKILL/指南与 `style-sample-manifest.json`；`review_status` 只能按实际抽检结果更新（不得把 `pending` 伪标为 `reviewed-pass`）。
6. 任何旧版式几何修复必须单独评估旧 48 组基线哈希与允许项影响，并保留评审记录。
