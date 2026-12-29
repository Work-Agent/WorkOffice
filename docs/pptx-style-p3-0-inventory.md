# PPTX 风格系统 P3-0：失败案例盘点与决策冻结报告

> 状态：**P3-0 已完成（盘点 + 决策冻结）；允许进入 P3-A / P3-B；不进入 P3-C 编码**
> 上游设计：`docs/pptx-style-p3-design.md`（O-P3-1..7 已冻结）
> 复现脚本：`packages/pptx/benchmarks/p3-0-gap-inventory.mjs`
> 证据产物：`packages/pptx/benchmarks/.report/p3-0-gap-inventory.json`（gitignore，运行脚本生成）

---

## 1. 结论摘要（P3-0 输出）

| 项 | P3-0 结论 |
| --- | --- |
| 首批参数化版式 | **P3-C1 = `org_chart`**；**P3-C2 = `roadmap`（暂定，见证据缺口复核条件）**；`pricing_table` 为 C2 的指定替换候选；`process_steps` 后置 |
| 不做四个的原因 | 证据显示 `org_chart` / `roadmap` 已出现**静默内容丢弃**；`process_steps` 的 3–5 步有 `timeline_horizontal` 正常覆盖（失败集中在 >5 步或 agenda 变体）；`pricing_table` 语义缺口大但文本可被卡片/表格兜住，且低层元素成本最高（≈33 元素） |
| 证据缺口（诚实声明） | 仓库内**没有生产级 Agent 失败 telemetry**；本报告证据 = ①现有 25 版式的 `slice` 容量/能力事实（代码审查）②可复现实验（4 场景 × best-effort 现有版式，记录静默丢失/审计发现）③P1/P2 计划中已记录的缺口方向。**C2 开工前应结合真实使用/失败记录复核一次**（若 `pricing_table` 证据更强则替换 C2；C1 `org_chart` 证据充分无需等待） |
| `params` 接口 | 冻结为 `DesignPage.params` 独立对象（`shared/layout-params.ts` schema 校验，`check`/`create`/`outline`（有完整参数时）共用；未知字段 warning、缺失/超限/非法枚举 error 带路径、不允许静默截断/丢弃；固定版式传 `params` → warning 忽略） |
| C1 `org_chart` schema | 冻结（见 §4.1）：嵌套树 `params.items[{ name, role?, note?, children? }]`，根 1 个、总节点 ≤12、深度 ≤3；超限 error 建议拆页；不静默隐藏子节点 |
| C2 `roadmap` schema | 冻结（见 §4.2）：`params.phases[{ name, period?, items: string[] }]`，2–5 阶段、每阶段 1–4 项；超限 error；不截断 |
| TemplateGallery 清理范围 | 已全仓 grep 确认，清理清单见 §5（含 23 个 i18n 文件、`shared/commands.ts` 菜单键、IPC 类型与 `host-surface` 白名单）；无其它包依赖（docx 同名 i18n 键属独立包，不动） |
| 视觉回归门禁 | 冻结：三类基线 + `benchmarks/style-regression.mjs` + `npm run gate:style`（自动模式 L1–L3+golden；`--with-render` 增 L4）；`npm test` 不含 L4 渲染；覆盖矩阵见 P3 设计 §2.4 |
| P3 阶段边界 | 不开放 radius/decor/layouts（O-P3-4）；designLanguage 仅样板评估；T 实验不混入；不在 C1 完成前抽象通用 `ParameterizedLayoutEngine` |

---

## 2. 证据来源与原始样例

### 2.1 证据来源

1. **代码事实（容量上限）**：`shared/layouts.ts` 的 `items.slice(0, N)` 与固定列数：
   - `three_column_cards` / `kpi_cards_row` / `team_grid` / `two_by_two_grid` ≤4 项；
   - `two_column_comparison` ≤2 项；
   - `timeline_horizontal` ≤5 项；
   - `agenda` ≤6 项（纯编号列表，无连接/流程语义）；
   - `data_table` ≤8 行、固定 3 列（项目/数值/说明）；
   - 25 个版式中**没有任何层级树/父子连接版式、多列特性矩阵版式、多阶段×多交付物路线图版式**。
2. **可复现实验**：`benchmarks/p3-0-gap-inventory.mjs` 用 4 个典型场景样本，以现有最接近版式尽力表达，通过引擎真实 `create` → 打开 deck → 提取全部文本 → 对比输入文本找出**静默丢失**，并运行几何审计。
3. **既有文档**：`docs/pptx-style-optimization-plan.md` §6.2 / §1 已把 org_chart / process_steps / pricing_table / roadmap 列为 L2 缺口方向（规划性证据，不是生产故障统计）。

### 2.2 原始样例（脚本内固定样本，摘要）

- **org_chart**：9 节点 3 层（CEO → 3 VP → 5 经理/主管，含角色）。
- **process_steps**：6 步（需求受理 → 方案评审 → 资源排期 → 开发实施 → 验收上线 → 复盘归档，含 value/note）。
- **pricing_table**：3 方案（基础/专业/旗舰）× 5 特性行（席位/页数/品牌模板/审批流/支持）。
- **roadmap**：3 阶段（Q1 启动 / Q2 试点 / Q3 推广），每阶段 3 个交付物 + period。

### 2.3 实测结果（复现：`node benchmarks/p3-0-gap-inventory.mjs`）

| 场景 | 现有版式尝试 | 输入内容 | 静默丢失（文本不在输出） | 审计发现 | 能力缺口 |
| --- | --- | --- | --- | --- | --- |
| org_chart | `three_column_cards` | 9 节点 | **5**（Sales A / Sales B / PM / Ops Lead / Support） | 0 | 无层级/父子/连接线；超过 4 项被 `slice` 丢弃 |
| org_chart | `team_grid` | 9 节点 | **5**（同上） | 0 | 只支持 ≤4 人平铺；层级丢失 |
| org_chart | `data_table` | 9 行 | **1**（Support） | 0 | 行上限 8；平面表格无层级/连接语义 |
| process_steps | `timeline_horizontal` | 6 步 | **1**（复盘归档） | 0 | 只支持 3–5 步；第 6 步静默截断 |
| process_steps | `agenda` | 6 步 | 0 | **6**（每条 title 与 note 570×44px 重叠，overlap/warning） | 可列 6 项但无流程箭头/阶段感，且说明行重叠 |
| pricing_table | `two_column_comparison` | 3 方案 | **1**（旗舰版） | 0 | 只支持 2 项；第 3 方案被静默截断 |
| pricing_table | `three_column_cards` | 3 方案 × 5 特性 | 0 | 0 | 5 行特性被迫拼成一段 `note`：矩阵行列对齐/逐项对比丢失 |
| pricing_table | `data_table` | 3 方案 × 5 特性 | 0 | 0 | 固定 3 列，无法表达「特性 + 3 方案列」4 列矩阵；行上限 8 |
| roadmap | `timeline_horizontal` | 3 阶段 × 3 项 = 9 项 | **4**（反馈收集 / 全量上线 / 培训体系 / 指标看板） | 0 | 只支持 5 节点；无阶段分组/每阶段多交付物 |
| roadmap | `three_column_cards` | 3 阶段（交付物并入 note） | 0 | 0 | 无时间轴/里程碑/阶段推进关系；交付物退化为多行 note |

### 2.4 低层 `elements` 逃生通道评估

| 场景 | 估计手写元素数 | 评估 |
| --- | --- | --- |
| org_chart（9 节点 3 层） | ≈26（9 卡片 + 9 姓名/角色文本 + 8 条连接线） | 需要模型手算全部坐标/连线；无 schema 校验与溢出保护，容易叠层/越界；不适合作为常规路径 |
| pricing_table（3 方案 × 5 特性 + 表头） | ≈33（24 单元格文本 + 行列底色/分隔线 ≈9） | 列宽/行高/对齐全靠手算，长文案溢出风险高；且每次内容变化都要重算全部坐标 |
| process_steps / roadmap | 未单独估算（可用 `timeline_horizontal` 覆盖大部分场景） | 低层 elements 可作为极端定制逃生通道，但不应替代参数化固定版式 |

结论：低层 `elements` **能**画出这些页面，但把坐标规划、对齐与溢出控制交回模型，违背「模型只描述内容与版式」的原则，且没有 Schema/回归保障 → 需要参数化固定版式。

---

## 3. 频率 / 影响 / 复现与证据缺口

- **影响程度（高）**：`org_chart` 与 `roadmap` 的 best-effort 现有版式出现**静默内容丢失**（5/9 与 4/9 项），且输出无任何 warning/error —— 这是最危险的一类失败（页面看起来正常但内容缺失）。
- **影响程度（中）**：`process_steps` 在 6 步时静默丢 1 步；改用 `agenda` 虽不丢内容但每条说明与标题重叠（6 条 overlap warning）；3–5 步用 `timeline_horizontal` 正常。
- **影响程度（中-语义）**：`pricing_table` 文本多数能兜住，但 4 列矩阵无法表达、行对齐丢失；`two_column_comparison` 直接丢第 3 方案。
- **复现性**：全部结果由固定样本脚本确定性复现（相同输入 → 相同 missing/audit 结果）；无随机因素。
- **频率证据缺口（诚实声明）**：当前仓库没有生产 Agent 失败日志/telemetry，无法给出真实出现频率统计。现有证据是「场景代表性 × 能力缺口严重度 × 可复现失败」。
- **补证计划（不新增 telemetry 代码，先靠流程采集）**：
  1. P3-C1 前不阻塞（`org_chart` 的证据已足够：零层级支持 + 5/9 静默丢失）；
  2. **P3-C2 开工前复核**：收集真实任务中的版式失败记录（review verdicts / `check` audit 警告 / Agent 反馈 / 人工整理样例），若 `pricing_table` 或 `process_steps` 的实际需求与失败高于 `roadmap`，按 O-P3-1 决策规则替换 C2；
  3. 记录方式：在 P3-C2 决策记录里列明样本来源与数量；若仍无外部数据，按本报告证据暂定 `roadmap` 并标注“无生产 telemetry 的暂定”。

---

## 4. 首批版式与冻结的 `params` Schema

### 4.1 P3-C1：`org_chart`（确定）

```ts
interface OrgChartParams {
  items: OrgChartNode[] // 根节点 1 个；总节点 ≤12；深度 ≤3
}
interface OrgChartNode {
  name: string        // 必填
  role?: string       // 可选；缺失时紧凑布局并记 notes
  note?: string       // 可选
  children?: OrgChartNode[]
}
```

- **校验**：`items` 必须非空、根节点 1 个（若 >1 根 → error 建议加虚拟根或拆页）；`name` 必填非空；未知字段 warning；`children` 递归校验；节点总数 >12 或深度 >3 → error `params.items... 超出上限（≤12 节点 / ≤3 层），建议拆页或改用 three_column_cards`；**不静默隐藏/截断**。
- **降级/省略**：缺 `role`/`note` → 节点更紧凑，notes 可选提示（不逐节点刷屏，可汇总 `已省略 3 个可选字段`）；长文案换行并在 L3 压力样例中验证。
- **几何**：代码按层级/兄弟数自动算列宽、盒宽、层间距、连接线（rect 细线/线形），全部输出既有 `SpecElement[]`（复用 heading/footnote/text/rect 构造与 StyleSpec token）。

### 4.2 P3-C2：`roadmap`（暂定，见 §3 补证复核条件）

```ts
interface RoadmapParams {
  phases: RoadmapPhase[] // 2–5 个阶段
}
interface RoadmapPhase {
  name: string       // 必填
  period?: string    // 可选（如 "2026 Q1"）
  items: string[]    // 1–4 项，每项为一段短文案
}
```

- **校验**：`phases` 2–5；`name` 必填；`period` 可选；`items` 1–4 且每项非空（为空 → error `params.phases[i].items[j] 不能为空`）；未知字段 warning；`phases >5` 或 `items >4` → error 建议拆页；不静默截断。
- **降级**：缺 `period` 时列头只显示阶段名并记 notes；长文案换行 + L3 压力测试。
- **几何**：按阶段数等分列宽，固定列头（阶段名 + period）+ 每阶段交付物列表，允许一个阶段作为“当前/重点”用 accent 样式（不开放任意颜色，状态仅用 StyleSpec token 映射；如需要 `highlight?: boolean` 在 P3-C2 schema 复核时决定，不默认加）。

### 4.3 暂不实施（保留候选）

| 版式 | 后置理由 | 触发条件 |
| --- | --- | --- |
| `pricing_table` | 语义缺口真实，但现有 `three_column_cards`/`data_table` 能保留全部文本；自动化失败证据仅是 2 列对比丢第 3 项；低层元素成本最高（≈33）。作为 C2 指定替换候选 | C2 复核时若方案对比/报价类需求与失败记录高于 roadmap → 替换 C2；否则排在 C3 视需求 |
| `process_steps` | 3–5 步已有 `timeline_horizontal` 正常覆盖；失败集中在 >5 步（静默丢 1 步）或 agenda 变体（overlap warning） | 真实 6+ 步流程需求增多，或 roadmap 交付后复盘发现流程场景更高频 |

**不在 P3 同时做 4 个；P3-C2 必须在 P3-C1 模式稳定后再开始，且不在 C1 前抽象通用 `ParameterizedLayoutEngine`。**

---

## 5. TemplateGallery 清理范围确认（O-P3-5）

全仓 `grep -rn "TemplateGallery|newFromTemplate|saveAsTemplate|appTemplateGallery|listTemplates|new-from-template|save-as-template"` 结果（`packages/pptx`，不含 `node_modules` / `vendor`）：

| 类别 | 文件 / 符号 | 处理 |
| --- | --- | --- |
| 菜单命令声明 | `src/shared/commands.ts`：`'new-from-template'`（menuKey `menuNewFromTemplate`、快捷键 Shift+Cmd+P）、`'save-as-template'`（menuKey `menuSaveAsTemplate`） | 移除注册 |
| 菜单处理器 | `src/editor/commands/menu-commands.ts`：`host.newFromTemplate` / `host.saveAsTemplate` 接口与 `'new-from-template'` / `'save-as-template'` handler | 移除 |
| 入口状态/渲染 | `src/editor/App.tsx`：`TemplateGalleryDialog` import、`templateGalleryOpen` state、host 回调、`<TemplateGalleryDialog>` 渲染 | 移除 |
| 对话框组件 | `src/editor/components/FileToolsDialogs.tsx`：`TemplateGalleryDialog`、`TemplateEntry` 引用、`listTemplates` 调用 | 移除 |
| 文件动作 | `src/editor/file-actions.ts`：`saveAsTemplate()` | 移除 |
| 页面桥桩 | `src/page/host.ts`：`stubs.newFromTemplate`、`stubs.saveAsTemplate`（及 `listTemplates` 如有） | 移除（若全仓无调用方） |
| IPC 类型/声明 | `src/shared/ipc.ts`：`saveAsTemplate`、`newFromTemplate`、`listTemplates`、`TemplateEntry` | 移除（若全仓无调用方；否则保留 deprecated + 未支持错误） |
| host-surface 白名单 | `tests/host-surface.test.mjs`：`newFromTemplate`、`saveAsTemplate`（以及 `listTemplates` 如出现在清单） | 同步移除 |
| i18n | `src/editor/i18n/app/*.ts`（23 个语言）：`appTemplateGalleryTitle/Empty/Browse/Create`、`appStatusTemplateSaved`（仅 `saveAsTemplate` 使用）；核对 `menuNewFromTemplate/menuSaveAsTemplate` 是否存在本地键 | **实施修正（P3-A 已确认）**：这些键在上游 slides i18n 中存在，`sync-i18n-shards --check` 要求本地 shard = 上游原文 + 插件自有键 → 不能手删上游键（否则 verify 漂移）。处理：代码/UI 引用全部移除，键留在上游镜像 shard 中（无本地调用、随上游同步自然消失/后续 pin 处理）；`menuNewFromTemplate/menuSaveAsTemplate` 无本地 i18n 键（宿主菜单字典） |
| 其它包/文档 | `packages/docx` 有同名 `appTemplateGallery*` i18n 键（独立包、不属本次范围，不动）；docs/SKILL 无 TemplateGallery 指引 | 不改 docx；文档已在 P1 注明移除 |

- 全仓（含其它 `packages/*`、`scripts`、`docs`、`shared`）搜索未发现其它包调用 pptx 的 `newFromTemplate/saveAsTemplate/listTemplates`（docx 为同名不同包 i18n）。
- 旧数据：无 `.potx` gallery 持久化数据；若 P3-A 发现 localStorage/sidecar 残留 → 只读保留、不删除。
- **P3-A 实施前再跑一次 grep 确认（P3-A 独立提交）。**

---

## 6. 视觉回归门禁方案冻结（O-P3-3 / O-P3-7）

- 三类基线分工（引用 P3 设计 §2.3）：旧预设 hash（48 组） / golden skeleton（新增版式与结构） / L1–L3 assertions（规范、几何、溢出）；PNG 仅 L4 人工/Agent 抽检。
- 门禁入口：`benchmarks/style-regression.mjs` + `npm run gate:style`：
  - 默认（自动）：运行 L1–L3 自动测试 + golden skeleton 对比；
  - `--with-render`（完整评审）：追加 L4 样板渲染（`.render/` 下 PNG + review packet），明确标注需人工判断；
  - `npm test` 不变（纯自动化测试，不含 L4 渲染）。
- 覆盖矩阵（P3-B 落实）：版式（25 旧 + 参数化新增）× 预设代表（浅/深/强调）× 字体/背景/图表/页级参数/参数化内容（正常/边界/超限/长文案），按矩阵抽样而非全排列。
- 基线规则：`UPDATE_GOLDEN` 显式触发并审文本 diff；旧基线变更同变更说明原因；不得为新版式放宽旧版式审计允许项。
- P3-B 实施清单：脚本与 npm script、覆盖矩阵测试/样板补齐、C1/C2 样板目录与夹具约定、接入 `verify` 或文档化运行方式（不改变 `npm test` 时长）。

---

## 7. P3-0 结束条件核对

| 结束条件 | 状态 | 证据 |
| --- | --- | --- |
| 真实失败案例有证据（含可复现样例，标明证据缺口） | ✅ | `benchmarks/p3-0-gap-inventory.mjs` 实测表（§2.3）；缺口与补证计划（§3） |
| 首批 1–2 个版式确定（含优先级与不做理由） | ✅ | `org_chart`（C1）+ `roadmap`（C2 暂定，替换条件）；`pricing_table`/`process_steps` 后置理由（§4.3） |
| `params` 接口与 schema/上限/降级协议冻结 | ✅ | P3 设计 §1.2–1.5 + 本报告 §4.1/4.2 |
| TemplateGallery 清理范围确认 | ✅ | 全仓 grep 清单（§5） |
| 视觉回归门禁方案与覆盖矩阵冻结 | ✅ | P3 设计 §2.3–2.5 + 本报告 §6 |

**下一步**：按顺序执行 **P3-A（TemplateGallery 清理，独立提交）→ P3-B（`gate:style` 与覆盖矩阵，独立提交）→ P3-C1（`org_chart` 全链路完成后独立提交）→（复核 C2 选择）→ P3-C2 → P3-D**；T 实验不在 P3 提交内。
