# PPTX 风格系统 P3 实施设计（修订稿 · 评审已通过，进入 P3-0）

> 状态：**设计评审通过，O-P3-1..7 已冻结；P3-0 / P3-A / P3-B / P3-C1 / P3-C2 / P3-D 全部完成；评审后核查加固完成（§8.6），P3 可冻结（P3-0 报告见 `docs/pptx-style-p3-0-inventory.md`）；T（OOXML Theme 输出）未混入 P3，仍在独立分支/开关**
> 前置：P0 冻结；P1 已提交 `1266324`；P2 已提交 `2510836`（P2-A–E）；S5-B（宿主 skill 子文件加载验证）仍为外部待验证事项。
> 对应上游：`docs/pptx-style-optimization-plan.md` §10（P3 / T 分离）；`docs/pptx-style-p2-design.md` §8.3（O-P2-9）。

---

## 0. P3 的定位与原则

P2 解决「风格从哪里来、如何合并、如何追踪」；P3 解决「风格如何更完整、更可靠地落到页面上，以及视觉一致性如何守得住」；**T（OOXML Theme 输出）是独立实验分支，不在 P3 混入**。

三条主线：

1. **参数化边界**：什么允许 StyleSpec / 版式参数控制，什么仍由固定布局引擎负责。
2. **视觉回归机制**：参数化前后、不同预设之间的视觉退化如何自动+人工检出。
3. **TemplateGallery 清理与职责边界**：明确它和 PresetGuide / StyleTemplate / `templateRef` / `style:{template}` 的分工，不留重复风格管理与死入口。

**最高原则：参数化视觉，不轻易参数化几何。**

- 现有 25 个固定版式的几何继续由 `shared/layouts.ts` 代码负责；StyleSpec 通过既有 token 与既有页级参数影响视觉。
- 长尾复杂页面沉淀为**参数化固定版式**：模型只给结构化内容参数（`params`，语义层），坐标/对齐/间距/溢出保护仍由代码算；**不恢复容器布局（row/column / `expandDeckLayout`）**。
- 低层 `elements` 继续是唯一逃生通道（语义 token 优先），不扩展成自由布局语言。

**P3 不做（边界）**：

- 不做 OOXML 主题输出 / Editor Theme 联动（T 实验，独立分支/开关）。
- 不做容器布局。
- 不做全量自定义 StyleSpec 外露；不新增预设。
- 不开放 `StyleOverride` 的 `radius/decor/layouts`（O-P3-4 已冻结：保持 P2 行为，未知字段 warning 忽略；不做 `overrideVersion: 2`）。
- 不在 P3 引入 `designLanguage` 正式 schema（只做样板评估，O-P3-6）。
- 不改旧 6 预设视觉基线（48 组哈希继续全绿）、不改 P0–P2 冻结语义、不得修改旧版式的允许重叠规则。

---

## 1. 参数化边界（主线一）

### 1.1 三层参数模型

| 层 | 控制内容 | 拥有者 | P3 动作 |
| --- | --- | --- | --- |
| **L0 风格 token** | 11 色槽、backgrounds、font、scale、radius、decor、chart.series | StyleSpec（P0/P1） | 不动语义；新参数化版式必须消费同一套 token |
| **L1 页级视觉参数** | density / tone / decor / align / imageRatio / imageTint / imageStyle | 固定版式引擎（P0/P1） | 不新增自由几何参数；只允许受限枚举；新参数化版式复用同一套 |
| **L2 结构化内容参数** | 参数化固定版式的语义内容（层级/步骤/列/阶段等） | 参数化固定版式（P3 新增） | `DesignPage.params` 独立对象；坐标/盒位/间距/溢出由版式代码固定计算 |

**边界规则（冻结）**：

1. 模型**不得**在高层版式写 `x/y/w/h` 或任意节点坐标；参数只描述「内容结构 + 受限枚举」。
2. 每个参数化版式有显式 schema（字段/类型/数量上下限/枚举/必填）；未知字段 warning、非法或超限 error，错误带字段路径（如 `params.items[3].title`）。
3. **不允许静默截断/丢弃内容**（现有固定版式对超量 items 的 `slice` 是历史行为；新参数化版式不得沿用）。
4. 新参数化版式必须消费 StyleSpec token，且通过 L1–L3 自动化 + L4 渲染样板后才能冻结进版式库。
5. `layouts` / `layoutPreferences` 仍 advisory；`check` 只对不存在的版式名报错。
6. 不通过参数化版式间接恢复容器/任意元素拼装。

### 1.2 输入/输出契约（冻结：不是第二套渲染引擎）

```
Agent 提交 DesignPage（layout + title + params + 既有页级视觉参数）
        │
        ▼
Schema 校验与语义归一化（check / create 共用同一套校验）
        │  错误：带字段路径；warning：未知字段等
        ▼
参数化版式函数（计算节点位置、盒位、间距、文字布局）
        │  只输出既有 SpecElement[]（shape/text），不直接写 PPTX
        ▼
既有页面元素输出（复用既有 StyleSpec / 字体 / 颜色解析 / presetColors / resolveFonts）
        │
        ▼
既有 PPTX 渲染与检查管线（parseDeckSpec / buildDeckPptx / check audit / render）
```

**硬约束**：

- 参数化版式只是**现有固定版式引擎的一种扩展**：实现为 `shared/layouts.ts` 里的 `Builder`（或同签名函数），接收 `(page: DesignPage, preset: StyleSpec)`，返回 `SpecElement[]`；**不得创建独立 PPTX 绘制路径**。
- 校验器（`shared/layout-params.ts`）：纯函数导出 schema 与 `validateLayoutParams(page)`，`expandDeck`（create 路径）与 `check` 共用；`outline` 在拿到完整页面参数时执行同一套 Schema 校验，仅有版式规划信息（无完整内容）时只校验版式名。
- 参数化版式输出复用现有元素构造器语义（heading / footnote / text / rect / picture 等）与字体/颜色解析，确保 off-palette、字体解析、几何审计、L3 溢出检查行为与高层固定版式一致。

### 1.3 参数 Schema 归属（冻结：独立 `params` 对象）

```typescript
// 概念示意；实现时按现有 DesignPage 结构适配
interface DesignPage {
  layout: string
  title?: string
  params?: LayoutParams
}

type LayoutParams =
  | OrgChartParams
  | ProcessStepsParams
  | PricingTableParams
  | RoadmapParams
```

- **不扩展通用 `items/body`** 塞入特殊语义；`params` 独立 schema、边界、错误路径，便于后续扩展与禁止坐标/自由几何。
- 校验规则：必填字段缺失、数量超限、非法枚举 → error；未知字段 → warning；**超限不得静默截断**；错误必须带字段路径（`params.items[3].title`）。
- 现有 25 个固定版式不使用 `params`：给固定版式传 `params` → warning 并忽略（不改变旧行为）。

### 1.4 候选参数化版式（数据驱动，默认候选顺序）

| 顺序 | 版式（候选） | 覆盖场景 | 参数 schema 草案（`page.params`） | 内容上限（草案） |
| --- | --- | --- | --- | --- |
| 1 | `org_chart` | 组织架构 / 团队层级 / 汇报关系 | `{ items: [{ name: string, role?: string, note?: string, children?: Node[] }] }`（嵌套树；深度/节点数受上限） | 总节点 ≤12、深度 ≤3、根节点 1 个 |
| 2 | `process_steps` | 流程 / 阶段 / 实施步骤 | `{ items: [{ title: string, note?: string, value?: string }] }` | 3–6 步（超过报错建议拆页） |
| 3 | `pricing_table` | 方案/产品/服务比较矩阵 | `{ columns: [{ title: string, note?: string, highlight?: boolean }] (2–4), rows: [{ label: string, values: string[]（长度 = columns 长度）, note?: string }] (1–8) }` | 2–4 列、1–8 行 |
| 4 | `roadmap` | 项目路线 / 里程碑 / 阶段 | `{ phases: [{ name: string, period?: string, items: string[] (1–4) }] }` | 2–5 阶段、每阶段 1–4 项 |

**O-P3-1 已冻结**：先做 P3-0 失败案例盘点再决定首批版式；默认候选顺序如上，但**不预先承诺做前两个**——若真实失败主要集中在方案比较矩阵，`pricing_table` 可替换其中一个；最终由 P3-0 证据决定 1–2 个。

**P3-0 结论**（证据见 `docs/pptx-style-p3-0-inventory.md`）：**P3-C1 = `org_chart`（确定）**；**P3-C2 = `roadmap`（暂定，开工前按真实失败记录复核；`pricing_table` 为指定替换候选）**；`process_steps` 后置（3–5 步已有 `timeline_horizontal` 覆盖）。

**P3-0 必须有可审查产出**：

1. 失败案例来源与原始样例（含可复现脚本/输入）；
2. 现有 25 个版式为什么无法满足（能力矩阵/容量上限/内容丢失）；
3. 使用低层 `elements` 是否能合理解决（需要手写元素/坐标工作量、可靠性/audit 风险）；
4. 失败频率、影响程度、复现情况（无生产 telemetry 时应明确证据缺口与补证方案）；
5. 候选版式优先级与不做的理由。

### 1.5 统一内容降级协议（冻结）

| 情况 | 行为 |
| --- | --- |
| 可选字段缺失 | 使用明确默认值或省略策略，并记录 notes（如 `params.items[2].role 省略`） |
| 文案较长 | 按既定换行/布局策略处理；必须通过 L3 压力测试；不得静默截断 |
| 内容超过设计上限 | **error**，提示拆页或改用更简单版式（带字段路径与上限值） |
| 未知字段 | warning，指出字段路径 |
| 非法枚举 | error，列出允许值 |
| 内容无法完整呈现 | **不允许静默截断或静默丢弃**；宁可明确报错，不生成内容不完整但看起来正常的页面 |

- 各版式不得自造含义不同的“自动降级”（如 `process_steps` 不能自动丢最后两步、`org_chart` 不能静默隐藏子节点）。
- 允许的省略/紧凑策略必须在该版式的 schema 文档中明确写出，并由测试锁定。

### 1.6 StyleOverride 的 `radius/decor/layouts`（O-P3-4 已冻结）

- **P3 不开放**：保持 P2 行为——这三个键仍是未知字段 warning 并忽略。
- 不为参数化版式引入 `overrideVersion: 2` 或新的 StyleOverride 语义升级；后续有真实需求再单独设计兼容方案。

---

## 2. 视觉回归机制（主线二）

### 2.1 现有基础设施盘点

| 现有设施 | 位置 | 覆盖 |
| --- | --- | --- |
| 旧 6 预设视觉基线（6×8 版式哈希） | `tests/fixtures/preset-baseline.json` + `tests/styles.test.mjs` | 旧预设「视觉不变」回归 |
| 预设样板 L1–L3（10 套 × 5 类页） | `tests/preset-samples.test.mjs` + `tests/fixtures/style-sample-pages.mjs` | 颜色/字体/背景/图表 OOXML + 几何审计（显式允许项）+ 溢出/压力 |
| L4 渲染样张（10 套 × 5 页 PNG + review packet） | `benchmarks/style-samples.mjs` | 人工/Agent 视觉抽检 |
| 版面骨架 golden | `benchmarks/visual.mjs` + `benchmarks/golden/*.txt` | 整份 deck 骨架结构对比（非像素） |
| 引擎几何审计 | `shared/check.ts` + vendor `auditSlideFindings` | 越界/重叠/文字溢出/图片变形 |
| 模板提取 / P2 语义测试 | `style-extract` / `style-{override,adapters,templates,notes}` | 提取确定性/合并/来源/Notes |

### 2.2 四层回归体系（P3 扩展）

| 层 | 检查内容 | P3 扩展 |
| --- | --- | --- |
| **L1 结构/规范** | StyleSpec 校验；OOXML 颜色/字体/字号/背景/图表；颜色 ∈ `presetColors`、字体 ∈ `resolveFonts`；参数化版式 token 合规 | 参数化版式纳入 L1；参数化 schema 校验测试（异常/边界/未知字段/路径）；固定版式传 `params` warning |
| **L2 几何** | 元素不出画布、不越界、无未解释重叠；允许项显式记录且先在旧预设观察到 | 参数化版式 0 未解释发现；**不得为新版式修改旧版式允许重叠规则**；参数极值（最多节点/最长标签/缺可选字段）必须通过 |
| **L3 溢出/裁切** | 文本溢出/截断/图片变形；压力样例 | 每个参数化版式压力矩阵：最大条目数、最长文案、CJK+Latin 混排、数字极值；`text_overflow*` 硬失败 |
| **L4 渲染抽检** | PNG 人工/Agent 评审（层级/留白/配色/节奏）；不做像素 diff 门禁 | 参数化版式样板渲染（每版式 × ≥2 预设，输出 `.render/`）；评审 rubric 沿用；不把人工判断伪装成 CI 自动通过 |

### 2.3 三类基线分工（O-P3-3 已冻结）

| 基线 | 职责 |
| --- | --- |
| 旧预设 hash | 锁定旧六套预设既有视觉输出（48 组） |
| Golden skeleton | 锁定新增版式与结构变化（文本骨架 diff，可读） |
| L1–L3 assertions | 锁定规范、几何、溢出行为 |
| PNG（L4） | 仅人工/Agent 抽检，不进入像素 diff 门禁 |

- `UPDATE_GOLDEN` 必须显式触发，生成后必须检查文本 diff；任何旧基线变更必须在同一变更中说明原因（新增版式/修复缺陷/有意设计变更），评审可见。
- 禁止为了让新功能绿而放宽旧断言或旧版式审计允许项。

### 2.4 覆盖矩阵：区分“覆盖率”与“正确性”

「每个版式生成一页」只能证明可调用，不能证明所有 token 被正确消费。P3-B 建立结构化覆盖矩阵（不要求全排列，按矩阵抽样并明确测试责任）：

| 检查维度 | 覆盖要求 |
| --- | --- |
| 版式 | 25 个旧版式 + 新增参数化版式（每个版式至少 1 页最小样本，证明可调用与 token 合规） |
| 预设 | 至少浅色 / 深色 / 强调色代表（如 corporate-light、consulting-navy、bold-red 或 editorial-warm） |
| 字体 | 标题/正文解析结果（含 CJK/Latin 写入名）、无旧名牌 |
| 背景 | cover/content/section/closing 角色是否生效（含 backgrounds 覆盖与缺省回落） |
| 图表 | 有图表版式检查系列色写入（原生 XML 首色 + 非原生柱系列色循环 + 单系列限制） |
| 页级参数 | 至少覆盖各受限枚举有效值（tone/density/decor/align/imageRatio） |
| 参数化内容 | 正常 / 边界（最小数量）/ 超限（error 路径）/ 长文案（L3） |

### 2.5 门禁入口（O-P3-7 已冻结）

- 新增独立脚本 `benchmarks/style-regression.mjs` + npm script `gate:style`：
  - **自动模式（默认）**：L1–L3 自动测试 + golden skeleton 对比（不含 L4 渲染）；
  - **完整评审模式（如 `--with-render`）**：自动模式 + L4 样板渲染（PNG + review packet）。
- `npm test` 保持纯自动化测试，不因 L4 渲染变慢或依赖额外渲染环境。
- 不得把人工视觉判断伪装成 CI 自动通过；报告需明确标注哪些是自动检查、哪些需人工抽检。

---

## 3. TemplateGallery 清理与职责边界（主线三）

### 3.1 现状盘点（代码事实）

| 项 | 位置 | 状态 |
| --- | --- | --- |
| 菜单命令 `new-from-template` / `save-as-template` | `src/editor/commands/menu-commands.ts` | 有入口 |
| `TemplateGalleryDialog` 组件 + `App.tsx` 状态/渲染/回调 | `src/editor/components/FileToolsDialogs.tsx`、`App.tsx` | UI 在，底层为桩 |
| `file-actions.saveAsTemplate` | `src/editor/file-actions.ts` | 调 `window.slidesApi.saveAsTemplate`（桩） |
| `newFromTemplate` / `saveAsTemplate` 声明与桩 | `src/shared/ipc.ts`、`page/host.ts`、`tests/host-surface.test.mjs` 白名单 | 声明存在 |
| i18n 键 `appTemplateGallery*` | `src/editor/i18n/app/*.ts`（多语言） | 随对话框存在 |
| 文档结构复用 | `pptx.create({templateRef})` | 已可用（与 gallery 重叠） |
| 风格提取 / 已保存风格 | `style:{template: ref}`（P2-C） / `style_template`（P2-D） | 已可用 |

### 3.2 职责边界（冻结）

| 能力 | 负责什么 | 不负责什么 |
| --- | --- | --- |
| **PresetGuide**（check styles） | 选型知识：预设气质/适合/避免/替代/版式建议 | 不存用户风格、不做文件管理 |
| **StyleTemplate**（宿主设置 `styleTemplates`） | 保存/复用验证过的 **StyleSpec** | 不管理母版/版式/占位符/文件 |
| **`templateRef`** | 复制已有 `.pptx/.potx` 的**文档结构** | 不抽取视觉规范 |
| **`style:{template: ref}`** | 从模板文件**提取视觉规范** | 不复制文档结构 |
| **TemplateGallery（移除）** | 原拟做 `.potx` 文件管理/新建/画廊 | 不应成为第二套风格系统；本轮不做完整 `.potx` 生命周期 |

`.potx` 完整生命周期（选择/导入/缩略图/解析/新建/保存/更新管理）进入 backlog，与风格系统解耦。

### 3.3 清理方案（O-P3-5 已冻结：直接移除）

先全仓 grep + 调用链确认，再移除：

1. 菜单命令 `new-from-template` / `save-as-template`；
2. `TemplateGalleryDialog` 及其 `App.tsx` 状态/回调/渲染；
3. 对应 i18n 键 `appTemplateGallery*`（按仓库 i18n 同步脚本执行，`check-i18n` / `sync-i18n-shards` 必须过）；
4. `newFromTemplate` / `saveAsTemplate` 桩 API、IPC 类型、`page/host.ts` 桩、`tests/host-surface.test.mjs` 白名单；
5. 若发现宿主外部仍依赖某个 API → 不破坏兼容，保留并标记 deprecated、返回清楚的未支持错误（在 P3-A 交付说明中列明）；
6. 旧数据如有残留只读保留、不顺手清除；SKILL/docs 不指向已移除入口。

---

## 4. 新版式与 Agent 选择机制（必须补齐）

P3 新增版式不能只在 `LAYOUT_NAMES` 注册；必须让 Agent 知道何时使用：

- `check({styles:true})`：PresetGuide 的 `layoutPreferences` 是否需要纳入新参数化版式（按适用预设/场景更新；`alternatives`/guide 校验保证名字合法）。
- `check` 输出/notes：能说明参数化版式的适用场景与内容限制；`check pages` 对 schema 错误给出字段路径；`outline` 在有完整页面参数时执行同一 Schema 校验。
- `SKILL.md`：每个参数化版式至少提供：
  1. 正常输入示例；
  2. 边界输入示例；
  3. 错误输入示例；
  4. 适用/不适用场景；
  5. 与现有版式的选择对比（如「组织架构不要拆成卡片，用 `org_chart`；≤4 人简单团队仍可用 `team_grid`」）。
- 防止 Agent 继续用会静默截断的旧写法（如把 9 个节点塞进 `three_column_cards`）——在 SKILL 与 check 提示中明确容量上限。

---

## 5. 实施拆分与顺序（P3）

| 阶段 | 内容 | 依赖 | 验收 |
| --- | --- | --- | --- |
| **P3-0 盘点与决策冻结** | 真实失败案例盘点（可复现实验 + 证据缺口说明）；首批 1–2 个版式确定；`params` 契约/schema/上限冻结；TemplateGallery 清理范围确认；视觉回归门禁方案冻结；不写功能代码 | 无 | 盘点报告（见 `docs/pptx-style-p3-0-inventory.md`）；证据/样例可审查；P3-0 结束条件全满足 | **已完成（§P3-0 报告）** |
| **P3-A TemplateGallery 清理** | 按 §3.3 移除死入口/对话框/菜单/桩 API/白名单；全仓 grep 确认；文档核对 | P3-0 | 无死入口；grep 无残留；`verify` + 全量测试 + page build 通过；独立提交 | **已完成（§8）** |
| **P3-B 视觉回归基础设施** | `benchmarks/style-regression.mjs` + `npm run gate:style`（自动/完整模式）；覆盖矩阵；golden 更新规范；old 48 基线不变确认 | P3-0 | 自动门禁可重复运行；现有 48 哈希 + P1/P2 测试全绿；无静默基线变化；独立提交 | **已完成（§8.2）** |
| **P3-C1 第一个参数化版式** | 按 P3-0 选定的第一个版式：schema 校验 + 参数化 Builder（输出既有 elements）+ 几何 + notes/错误定位 + L1–L4 样板/基线 + SKILL 示例 | P3-0 + P3-B | schema/边界/超限/长文案测试全过；L2 0 未解释发现；L3 0 溢出；L4 样张人工抽检；old 48 基线不变；独立提交 | **已完成（§8.3）** |
| **P3-C2 第二个参数化版式** | 第一个模式稳定后再做第二个；验证抽象是否真正可复用；**不在第一个完成前抽象通用 `ParameterizedLayoutEngine`** | P3-C1 | 同上；若发现共同模式再决定是否抽取公共 builder 帮助函数；独立提交 | **已完成（§8.4）** |
| **P3-D 集成收尾** | SKILL/文档同步（新参数化版式用法与边界）；check/outline 提示；完整回归 + 旧基线复核；可选：designLanguage 3 方向样板评估（不引入 schema，评估 tokens 是否已能表达差异） | A–C | 全量门禁通过；文档与实现一致；P3 范围外未混入 | **已完成（§8.5）** |

**提交节点**：P2 `2510836` 已独立提交；P3-A、P3-B、P3-C1、P3-C2、P3-D 各自形成独立可审查提交（便于独立回滚视觉退化）；T 实验独立分支/开关。

**P3-0 结束条件（全部满足才进入 P3-C）**：

1. 真实失败案例有证据（可复现样例 + 失败频率/影响/复现说明；无生产 telemetry 时明确缺口与后续补证方式）；
2. 首批 1–2 个版式确定（含优先级与不做理由）；
3. `params` 接口与各候选 schema/上限/降级协议冻结；
4. TemplateGallery 清理范围确认（调用链 grep 结果）；
5. 视觉回归门禁方案与覆盖矩阵冻结。

---

## 6. 风险与权衡

- **参数化版式膨胀**：严格按失败证据做 1–2 个；先定上限+降级；不在第一个版式前做通用引擎抽象。
- **几何退化**：schema 只收语义字段、禁止坐标入参。
- **视觉回归负担**：覆盖矩阵抽样（不全排列），L4 只抽检不像素 diff。
- **清理回归**：P3-A 单独小提交；i18n shards / host-surface 白名单 / 类型生成全套门禁。
- **跨阶段边界**：不改 P0–P2 冻结语义；O-P2-9 保持不开放。
- **证据缺口**：仓库内没有生产级 Agent 失败 telemetry 时，P3-0 必须如实说明，并以可复现实验 + 案例入口（后续真实任务反馈）补证，不假装统计结论。

---

## 7. O-P3 拍板结果（已冻结）

| # | 议题 | 最终决策 |
| --- | --- | --- |
| O-P3-1 | 首批参数化版式 | **有条件批准**：P3-0 先做失败案例盘点再定；默认候选顺序 `org_chart → process_steps → pricing_table → roadmap`；不预先承诺做前两个，证据支持可替换；最终只做 1–2 个 |
| O-P3-2 | 参数 Schema | **独立 `page.params` 对象**（不扩展通用 items/body）；未知字段 warning、缺失/超限/非法枚举 error、错误带字段路径、超限不静默截断；`check`/`create` 共用同一 Schema；`outline` 有完整参数时执行同 Schema，仅规划信息时只校验版式名 |
| O-P3-3 | 视觉基线 | **三类基线分工**：旧预设 hash / golden skeleton / L1–L3 assertions；PNG 仅 L4 抽检不入门禁；`UPDATE_GOLDEN` 显式触发并审文本 diff；旧基线变更必须说明原因；不得为新版式放宽旧版式允许项 |
| O-P3-4 | 开放 radius/decor/layouts 覆盖 | **不批准（P3 不开放）**：保持未知字段 warning 忽略；不做 `overrideVersion: 2`；后续真实需求再单独设计兼容方案 |
| O-P3-5 | TemplateGallery 清理 | **直接移除**（非隐藏）：先全仓 grep/调用链确认；移除菜单/Dialog/状态回调/i18n/桩 API/IPC 类型/host-surface 白名单；外部依赖则保留 deprecated + 未支持错误；旧数据只读保留；`.potx` 生命周期入 backlog |
| O-P3-6 | designLanguage 评估 | **仅样板评估，不做 Schema**：评估 tokens 是否已能表达差异、是否存在跨版式/预设稳定差异、是否需新语义、是否提升 Agent 控制；仅颜色/字体/圆角/装饰组合不足以新增字段 |
| O-P3-7 | 视觉回归门禁入口 | **独立脚本 + npm script**：`npm run gate:style`（`benchmarks/style-regression.mjs`），自动模式 L1–L3 + golden；完整模式 `--with-render` 增 L4；`npm test` 保持纯自动化测试 |

**冻结结论**：P3 设计稿修订后冻结，允许进入 P3-0，不允许直接进入 P3-C 编码。


---

## 8. P3 实施记录

### 8.1 P3-A（TemplateGallery 清理，已完成）

**改动文件**

- `src/shared/commands.ts`：移除 `new-from-template` / `save-as-template` 菜单命令注册（含菜单键与 macOS 快捷键）。
- `src/editor/commands/menu-commands.ts`：移除 host 接口 `saveAsTemplate`/`newFromTemplate` 与对应 `MENU_HANDLERS`。
- `src/editor/App.tsx`：移除 `TemplateGalleryDialog` import、`templateGalleryOpen` state、host 回调、对话框渲染。
- `src/editor/components/FileToolsDialogs.tsx`：移除 `TemplateGalleryDialog`、`templateTitle`、`TemplateEntry` 引用、`listTemplates` 调用及不再使用的 `useEffect`/`useRef`；更新文件头说明。
- `src/editor/file-actions.ts`：移除 `saveAsTemplate()`。
- `src/shared/ipc.ts`：移除 `TemplateEntry`、`saveAsTemplate`、`newFromTemplate`、`listTemplates` API 声明。
- `src/page/host.ts`：移除 `stubs.newFromTemplate`、`stubs.saveAsTemplate`。
- `tests/host-surface.test.mjs`：同步移除 `newFromTemplate`、`saveAsTemplate` 白名单。
- `src/editor/styles.css`：移除 `.template-gallery*` / `.template-tile` / `.template-thumb` / `.template-name` / `.template-browse` 样式块。

**偏差说明（i18n）**：`appTemplateGallery*` / `appStatusTemplateSaved` 是上游 slides i18n 镜像键（`sync-i18n-shards --check` 要求本地 = 上游原文 + 插件自有键），不能手动删除。代码/UI 引用已全部移除，键保留在镜像 shard 中（本地无引用，随上游同步/后续 pin 自然淘汰）；`check-i18n` / `sync-i18n-shards --check` 通过。

**验收**：`npx tsc --noEmit`、全量测试 196 pass、`npm run verify`、`build --page-only` 全部通过；grep 确认 `packages/pptx` 内除 i18n 镜像键与无关命名（`ParsedStyleTemplateEntry`）外无 TemplateGallery / newFromTemplate / saveAsTemplate / listTemplates / TemplateEntry / template-gallery 引用；其它包（docx 同名 i18n 键）未改。旧数据无残留需清理。

**提交**：独立提交（见 git 历史 P3-A commit）。


### 8.2 P3-B（视觉回归基础设施，已完成）

**落点文件**

- 新增 `packages/pptx/tests/fixtures/layout-sample-pages.mjs`：全 25 个固定版式的最小样板页（含必需字段与 CJK/Latin 混排；`TINY_IMAGE` 16:9 小图；`COVERAGE_PRESETS` = 浅色 `corporate-light` / 深色 `consulting-navy` / 强调 `bold-red`）。P3-C 参数化版式将在此追加 `params` 样板。
- 新增 `packages/pptx/tests/preset-coverage.test.mjs`（4 用例）：
  1. **L1 覆盖矩阵**：25 版式 × 3 预设代表 → `expandDeck` 校验 0 error/0 warning、背景角色正确、颜色 ∈ 调色板（允许调色板颜色的 alpha 蒙层基色 + 已记录常量 `#8A93A3` 图注灰）、字体 ∈ `resolveFonts` 解析结果；
  2. **背景角色覆盖**：`backgrounds` 四角色（cover/content/section/closing）作用到对应版式（check/create 同源 `expandDeck`）；
  3. **L2/L3 覆盖矩阵**：一次 `create` 建 25 页 → 逐页几何审计（`auditSlideFindings`）0 未解释发现、0 `text_overflow*`；允许项显式记录既有结构（`two_column_comparison` / `agenda` / `quote` 的 overlap warning，人工确认；**未改动旧 `preset-samples` 允许项**）；
  4. **页级参数矩阵**：`tone` / `density` / `decor` / `align` / `imageRatio` / `imageTint` 有效值与既有行为一致（含 `16:9` 在既有版式里被 maxW 截断的现状记录）、保持 token 合规与确定性。
- 新增 `packages/pptx/benchmarks/style-regression.mjs` + `package.json` scripts：`gate:style`（自动：L1–L3 风格测试 90 项 + `benchmarks/visual.mjs` golden skeleton 对比）、`gate:style:full`（追加 `benchmarks/style-samples.mjs` L4 样张渲染，不自动判定人工视觉结论）。
- **覆盖矩阵职责映射**（P3 设计 §2.4）：
  - 版式：25 旧版式（`preset-coverage.test.mjs`）；新增参数化版式随 P3-C1/C2 追加；
  - 预设：浅/深/强调 3 代表（`preset-coverage`）+ 10 套全量（`preset-samples`）；
  - 字体：标题/正文写入名与 CJK/Latin 解析（`preset-samples` + `preset-coverage` + `style-override`）；
  - 背景：四角色与缺省回落（`preset-coverage` + `preset-samples` + `style-override`）；
  - 图表：原生 XML 首色 / 非原生柱系列色循环 / 单系列限制（`preset-samples`）；
  - 页级参数：受限枚举（`preset-coverage` + `layout-params`）；
  - 参数化内容：正常/边界/超限/长文案（P3-C1/C2 按 `params` schema 增加）。
- **验收**：`npx tsc --noEmit`、全量测试 **200 pass**（新增覆盖矩阵 4 项；旧 6 预设 48 组基线哈希全绿）、`npm run gate:style` 通过（90 tests + golden）、`npm run gate:style:full` 通过（生成 50 张 L4 样张并标注需人工抽检）、`npm run verify`、`build --page-only` 通过；无旧基线/旧允许项变更。

**提交**：独立提交（见 git 历史 P3-B commit）。


### 8.3 P3-C1（`org_chart` 参数化固定版式，已完成）

**落点文件**

- 新增 `packages/pptx/src/shared/layout-params.ts`：
  - `OrgChartNode` / `OrgChartParams` / `LayoutParams` 类型；
  - `validateLayoutParams(page)` 唯一校验入口（`expandDeck` / create / check / outline 共用）：`items` 必需且非空、单根（>1 根 error 建议合并或拆页）、总节点 ≤12、深度 ≤3、`name` 必填非空、`role`/`note` 可选字符串（`children?` 数组递归）、未知字段 warning（`params.*` / `params.items[i].<field>`）、错误带字段路径（`params.items[0].children[1].name` 等）；超限/非法**不展开页面、不静默截断**；
  - 固定版式 / 未指定 layout 传 `params` → warning 并忽略（旧版式元素输出不变）；
  - 可选字段省略不逐节点刷屏：汇总为一条 notes（`org_chart 省略 N 个可选字段（role/note），按紧凑布局呈现`）；
  - `PARAMETERIZED_LAYOUT_GUIDES` + `parameterizedLayoutsGuide()`（Agent 选型与限制说明）。
- `packages/pptx/src/shared/layouts.ts`：
  - `DesignPage.params` 独立对象（不扩展 `items/body`，不接受坐标/几何参数）；
  - `orgChart` Builder（输出既有 `SpecElement[]`，复用 `heading/footnote/rect/text/para` 与 StyleSpec token）：按层分行、按层节点数自动算盒宽/字号（窄盒降字号最低 10pt、不截断内容）、根节点 `accentSoft` + `accent` 描边、其余 `card` + `border`、层间正交连接线（`border` 细矩形）、单 text 放 name/role/note 多段避免卡片内文本框相叠；注册进 `LAYOUTS`（`LAYOUT_NAMES` 26 个）。
- `packages/pptx/src/shared/design.ts`：`ExpandedDeck` 增加 `layoutErrors`；逐页调用 `validateLayoutParams`，warning/notes 写入 notes，error 收集到 `layoutErrors` 且该页 `elements: []`（不生成不完整页面）。
- `packages/pptx/src/engine/build.ts`：`parseDesignDeck` 遇 `layoutErrors` 抛 `command.invalid`（`版式参数校验失败：p0 params.items: …`）。
- `packages/pptx/src/shared/check.ts`：`pages` 检查逐页输出 `p{i} error: <path>: <message>`；合法页保持 `ok`；固定版式 params warning 经 notes 输出。
- `packages/pptx/src/shared/outline.ts`：`CUSTOM_LAYOUTS` / `FALLBACK` 注册 `org_chart`；outline 版式名必须存在于 `LAYOUT_NAMES`（否则 error）；页面带完整 `params` 时执行同一 `validateLayoutParams`（缺失/超限/类型 error 带路径、未知字段 warning）；仅有版式规划（无 `params`）时只校验版式名，不要求内容参数。
- Agent 选择：`preset-guides.ts` 在 `consulting-navy` / `corporate-light` / `government-formal` 的 `layoutPreferences` 加入 `org_chart`；`style-guide.ts` 的 `stylesBlock` 增加参数化版式指南（用途/参数形状/上限/与 `team_grid`/`three_column_cards` 的选择对比）；`skills/pptx/SKILL.md` 版式库更新为 26 种，补充 `org_chart` 正常/边界/错误示例、适用/不适用与选择对比。
- 测试/基线：
  - 新增 `packages/pptx/tests/org-chart.test.mjs`（7 用例）：schema 正常/边界/超限/类型错误路径/未知字段/固定版式 params warning；L1 token 合规与内容完整；L2/L3 12 节点边界、深度 3 长文案、最小节点在 3 代表预设下 0 几何发现/0 溢出且长文案完整落盘；create/check/outline 共用校验与错误路径；Agent 选择输出与 SKILL 检查。
  - `tests/fixtures/layout-sample-pages.mjs` 追加 `ORG_CHART_SAMPLE_PAGE`（9 节点 3 层）→ `preset-coverage.test.mjs` 的 25 版式矩阵自动扩为 26 版式 × 3 预设。
  - `benchmarks/style-samples.mjs`：在 `corporate-light` / `consulting-navy` / `bold-red` 3 个代表预设追加 org_chart 页（L4 共 53 张）；`benchmarks/visual.mjs` 新增独立 `org-chart` golden case（旧 3 个 golden 内容保持不变，新增 `benchmarks/golden/org-chart.txt`）。
  - 旧 6 预设 48 组 hash 基线未变；未修改旧版式允许项。

**L4 人工/Agent 抽检记录（诚实标注）**：已查看 `.render/style/{corporate-light,consulting-navy,bold-red}/page-6.png`（浅/深/强调 3 套）：三层层级与正交连接线阅读清晰，根节点强调块克制，卡片内姓名/角色/备注层级可读，无溢出/遮挡/明显拥挤；仅作视觉抽检素材，不作为像素 diff 门禁。仓库仍无生产 Agent 失败 telemetry（P3-0 声明的证据缺口不变）。

**验收**：`npx tsc --noEmit`；全量测试 **207 pass**；`npm run gate:style`（97 项样式测试 + golden）通过；`npm run gate:style:full` 通过（53 张 L4）；`npm run verify`；`build --page-only`；旧 48 基线哈希不变。

**提交**：独立提交（见 git 历史 P3-C1 commit）。


### 8.4 P3-C2（`roadmap` 参数化固定版式，已完成）

**C2 选择复核（开工前）**：仓库检索 `roadmap` / `pricing_table` 结果仍只有 P3-0 盘点与规划文档，**没有新增生产使用/失败记录（证据缺口如实保留）**。按 P3-0 证据：`roadmap` 在现有 best-effort 版式下出现 9 项静默丢 4 项（`timeline_horizontal` 只保留 5 项且无 warning），属于高影响「页面看起来正常但内容缺失」；`pricing_table` 用 `three_column_cards` 可保留全部 3 个方案文本（仅矩阵行列对齐与逐项对比语义丢失，无静默内容丢失）。因此**维持 C2 = `roadmap`**，`pricing_table` 继续作为后续候选（若未来真实记录显示方案比较场景更强则替换/排 C3）。

**落点文件**

- `packages/pptx/src/shared/layout-params.ts`：
  - `RoadmapPhase` / `RoadmapParams` 类型，`LayoutParams` 并入联合类型；`PARAMETERIZED_LAYOUTS` 注册 `roadmap`；
  - `validateRoadmapParams`：`phases` 必填数组、2–5 个阶段（<2 / >5 error，>5 建议拆页或改用 `timeline_horizontal`）；每阶段 `name` 必填非空、`period` 可选字符串、`items` 1–4 项且每项非空字符串（空项 error 路径 `params.phases[i].items[j]`，>4 error 建议拆页或合并）；未知字段 warning（根/阶段）；缺省 `period` 汇总为一条 notes（`roadmap 省略 N 个阶段 period，列头仅显示阶段名`）；错误带字段路径、不静默截断；
  - `PARAMETERIZED_LAYOUT_GUIDES` 追加 roadmap 选型与限制（与 `timeline_horizontal` / `three_column_cards` 边界）。
- `packages/pptx/src/shared/layouts.ts`：`roadmap` Builder（输出既有 `SpecElement[]`，不另建通用引擎抽象）：
  - 按阶段数等分列宽（2–5 列，动态列间距/内边距）、固定卡片（`card` + `border` + `radius`）；
  - 列头单 text 盒（`period` accent 可读色/回退 + 阶段名标题字体，底部对齐；缺 period 只显示阶段名）+ accent 分隔短线；
  - 交付物单 text 盒（bullet 段落，按列宽自适应字号最低 12pt，换行不截断）；
  - 复用 `heading`/`footnote`/`para`/`rect` 与 StyleSpec token，注册进 `LAYOUTS`（`LAYOUT_NAMES` 27 个）。
- `packages/pptx/src/shared/outline.ts`：`CUSTOM_LAYOUTS` / `FALLBACK` 注册 `roadmap`（outline 规划映射 `timeline_horizontal`，原版式名还原；有完整 `params` 时走同一 `validateLayoutParams`）。
- Agent 选择：`preset-guides.ts` 在 `corporate-light` / `consulting-navy` / `tech-dark` 的 `layoutPreferences` 加入 `roadmap`；`stylesBlock` 参数化指南含 roadmap；`skills/pptx/SKILL.md` 更新为 27 种版式，补充 roadmap 正常/边界/错误示例、适用/不适用与 `timeline_horizontal` / `three_column_cards` 选择对比。
- 测试/基线：
  - 新增 `packages/pptx/tests/roadmap.test.mjs`（7 用例）：schema 正常/边界/超限/空项/类型错误路径/未知字段/period 省略 notes/固定版式 params warning；L1 token 合规与内容完整；L2/L3 5 阶段 × 4 项长文案 + 2 阶段最小边界在 3 代表预设下 0 几何发现/0 溢出且长文案完整落盘；create/check/outline 共用校验；Agent 选择输出与 SKILL 检查。
  - `tests/fixtures/layout-sample-pages.mjs` 追加 `ROADMAP_SAMPLE_PAGE`（3 阶段 × 3 项）→ `preset-coverage.test.mjs` 自动扩为 27 版式 × 3 预设。
  - `benchmarks/style-samples.mjs`：3 代表预设各追加 roadmap 页（L4 共 56 张）；`benchmarks/visual.mjs` 新增独立 `roadmap` golden case（旧 3 个 golden 与 org-chart golden 内容保持不变，新增 `benchmarks/golden/roadmap.txt`）。
  - 旧 6 预设 48 组 hash 基线未变；未修改旧版式允许项。

**L4 人工/Agent 抽检记录（诚实标注）**：已查看 `.render/style/{corporate-light,consulting-navy,bold-red}/page-7.png`：3 列等宽、阶段名/period 层级清楚、交付物 bullet 对齐、period 强调色在深/强调预设下自动回退到可读墨色、无溢出/遮挡；卡片等高留白在 3 项内容时偏宽松但可接受（保证 5 阶段 × 4 项与跨预设一致）。仅作视觉抽检素材，不作为像素 diff 门禁。

**验收**：`npx tsc --noEmit`；全量测试 **214 pass**（200 + 4 覆盖矩阵 + 7 org-chart + 7 roadmap 等）；`npm run gate:style`（104 项样式测试 + golden）通过；`npm run gate:style:full` 通过（56 张 L4）；`npm run verify`；`build --page-only`；旧 48 基线哈希不变。

**提交**：独立提交（见 git 历史 P3-C2 commit）。


### 8.5 P3-D（集成收尾，已完成）

**收尾内容**

- **旧版式容量警告（check/create 同源）**：`src/shared/design.ts` 新增 `FIXED_LAYOUT_CAPACITY` 与 `fixedLayoutCapacityNote()`；对 11 个用 `slice(0, N)` 截断的固定版式（`three_column_cards` / `kpi_cards_row` / `chart_with_insight` / `two_column_comparison` / `two_by_two_grid` / `team_grid` / `before_after` / `timeline_horizontal` / `agenda` / `data_table` / `image_grid`）在 `items`/`images` 超出历史容量时写入 warning notes：
  - 明确「容量上限 N 项/张（当前 M 项/张）：保留前 N 项/张，丢弃 M−N 项/张」；
  - 指向参数化版式或拆页（如 `team_grid`/`three_column_cards` 超 4 项 → 提示 `org_chart`；`timeline_horizontal` 超 5 步 → 提示 `roadmap`）；
  - 旧版式元素输出与历史行为不变（仍按原 `slice` 渲染，只是不再静默）；参数化版式不受此提示影响。
  - 新增 `tests/layout-capacity.test.mjs`（3 用例）：纯函数 notes/元素不变、参数化不误报、check/create 同源 warning。
- **SKILL / docs 同步**：`skills/pptx/SKILL.md` 已更新至 27 种版式（`org_chart`、`roadmap` 的适用/不适用、正常/边界/错误示例、与 `team_grid`/`three_column_cards`/`timeline_horizontal` 的选择对比、超限不静默截断说明）；`stylesBlock` 参数化指南与 PresetGuide `layoutPreferences` 同源（`tests/org-chart.test.mjs` / `tests/roadmap.test.mjs` 覆盖）。
- **check / outline 提示复核**：pages 错误带字段路径（`p{i} error: params...`）；outline 版式名必须存在（未知 → error）；outline 仅有规划信息只校验版式名，带完整 `params` 执行同一 Schema；固定版式传 `params` 只 warning 忽略；check/create notes 包含省略汇总/未知字段/超容量警告。
- **designLanguage 样板评估（O-P3-6，仅评估不引入 schema）**：10 套预设 × 3 个 `artDirections` 的既有视觉签名（tone/density/decor + palette accent/bgContent + radius + titleFont + h1）已能稳定区分方向（`tests/art-direction.test.mjs` 断言任意两方向 ≥2 个可执行视觉字段不同），场景/视觉家族/差异说明已由 `STYLE_SCENES`、`PresetGuide.visualFamily/visualTraits/differences` 以非渲染 metadata 表达；新增 `designLanguage` 字段不会带来新的渲染语义，只会与这些元数据重复，**P3 不加入 schema**，保留为后续有真实跨版式评估需求时再议。
- **完整回归与证据边界**：`npx tsc --noEmit`；全量测试 **217 pass**；`npm run gate:style`（107 项样式测试 + golden skeleton）通过；`npm run gate:style:full` 通过（56 张 L4 样张，PNG 仅人工/Agent 抽检不入门禁）；`npm run verify`；`build --page-only`；旧 6 预设 48 组 hash 基线不变；旧版式允许项未改；T 实验未混入任何 P3 提交。诚实说明：仓库仍没有生产 Agent 失败 telemetry，P3-0 证据缺口与后续补证方式保持有效；L4 视觉抽检为人工/Agent 抽样记录，不是统计结论。

**提交**：独立提交（见 git 历史 P3-D commit）。


### 8.6 评审后核查加固（P3 冻结前，§8.6 记录）

按评审意见在**不改写既有三个 P3 提交**的前提下追加独立加固提交，补上容易被测试通过掩盖的边界：

**1. P3-C1 `org_chart` 树结构完整性与连接线几何**

- 循环/重复引用：`validateOrgChartParams` 增加递归栈 `WeakSet active`（祖先引用 → error `params.items...children[k] 检测到循环引用`）与 `WeakSet seen`（同一对象被多处复用 → error `重复引用`）；内部 JS 对象调用路径也不再无限递归/重复计数。JSON 输入无循环，但直接内部调用也会被拒绝。
- 节点 ID：schema 未定义 ID 字段（`name` 是节点文本，不作唯一键）；`id` 属于未知字段，只 warning 忽略（测试锁定）。
- 可达性：schema 为嵌套树 + 单根硬校验，所有节点由根的子节点数组构造；`builder` 覆盖全部节点（12 节点边界逐一验证姓名/角色输出）。
- 连接线/布局回归（`tests/org-chart.test.mjs` 评审核查 2 用例，3 代表预设）：
  - 父底部 stem → 层间 bus → 每个子节点 drop 的矩形位置逐一核对父子连接准确；
  - 同层卡片按 x 排序不重叠、同层同高；
  - 连接线矩形与任意节点卡片/节点文字框无正面积相交（不穿节点）；
  - 最深层卡片底部 ≤640px，距脚注 ≥20px、距画布底部 ≥80px；所有元素在画布内。
- 这些断言已并入持续回归（`gate:style` 包含 `tests/org-chart.test.mjs`），后续修改 `orgChart` 必须继续通过。

**2. P3-C2 `roadmap` 交付物守恒、字号下限与 outline 语义**

- 输入/输出交付物数量守恒：`expandDeck` 对 5×4=20 项、2×1=2 项、3×3=9 项逐一断言输出 `bullet` 段落数 == 输入 item 数且每项唯一输出；不依赖内部布局处理后隐式丢失。
- 空/纯空白：`name` / `period` / `items` 中已提供但空或纯空白统一按非法内容 error（`period` 不再静默当省略；测试锁定 path/message）。
- 字号可读性下限：`layout-params.ts` 导出 `ROADMAP_MIN_NAME_PT = 16` / `ROADMAP_MIN_ITEM_PT = 12` / `ROADMAP_MIN_PERIOD_PT = 12`，Builder 自适应字号只降到下限；`roadmapMetrics()` 由 Builder 与校验共用；`validateRoadmapFit()` 估算最小字号下仍放不下的超长阶段名/条目，直接 error 带字段路径并建议拆页/缩短（测试覆盖超长 item 与超长 name），不再生成「字号无限缩小但形式完整」的页面。
- outline 与 `timeline_horizontal` 的关系：`FALLBACK` 的 `roadmap → timeline_horizontal` **仅用于 upstream `parseOutline` 的版式库校验**，校验后立即还原为 `roadmap`；不参与 `create` / 渲染 / Builder 选择（页面仍由 `roadmap` Builder 渲染出阶段卡片）。`stylesBlock`/PresetGuide/SKILL 中「多阶段路线图优先 roadmap、3–5 步单线流程可用 timeline_horizontal」是语义推荐，不是版式别名。已加注释与 `parseOutlineCompat` 还原测试 + Builder 卡片数断言（`tests/roadmap.test.mjs` 评审核查 3 用例）。

**3. P3-D 旧版式容量警告准确性**

- `fixedLayoutCapacityNote()` 文本明确「容量上限 N 项/张（当前 M）：保留前 N 项/张，丢弃 M−N 项/张」；11 个固定版式全部为 `slice(0, N)`（保留前 N），代码注释与测试表双向核对。
- check 与 create 都来自 `expandDeck` 同一函数；`tests/layout-capacity.test.mjs` 对全部 11 个容量版式逐一构造「上限+3」输入，断言：
  - warning 的保留/丢弃数量 == 输入数量 − 输出数量；
  - 实际输出文本中恰好出现前 N 项、后 3 项完全不出现（保留前 N，不是保留末尾/任意删减）；
  - `image_grid` 输出 image 元素顺序 == 输入前 4 张 URL；
  - check 与 create 的容量 warning 核心文本一致；未超容量/参数化版式不误报。
- 旧版式渲染行为不变，旧 48 组基线哈希不变，旧 `preset-samples` 允许项未改。

**4. 27×3 覆盖矩阵覆盖深度与 N/A 标注**

- L1（27 版式 × 3 代表预设）现在逐版式实际断言：标题 run 字体 == `resolveFont(title, preset.font.title)`；至少一个正文 run == `resolveFont(text, preset.font.body)`；颜色 ∈ 调色板；背景角色（cover/closing/section/content）正确；`chartSeries` 仅 `chart_with_insight` 适用并断言柱色按 `chart.series` 循环/旧预设回落 accent，其余 26 版式明确标记 `N/A`（不当作已验证）；`pageLevelParams` 标记为代表样例矩阵（`three_column_cards` / `left_text_right_image`），其余版式 N/A。
- L2/L3 几何审计从「27 版式 × 1 预设」加深为 **27 版式 × 3 预设**（每预设建 27 页 deck 逐页 audit），0 溢出、只允许显式记录的既有结构。
- **深度覆盖暴露的既有老问题（诚实记录）**：`bold-red`（number 60pt）× `before_after` 出现既有 overlap/warning（value 盒高 70px 按 60pt 行高渲染约 96px，与 note 盒相交 16px）。这是旧预设 + 旧版式既有行为，非新参数化版式引入；P3 不修改旧版式几何、不改旧 48 基线/旧 `preset-samples` 允许项；在 `preset-coverage.test.mjs` 的覆盖矩阵允许项中显式登记并注释原因（作为后续旧版式打磨 backlog）。该发现也说明加深覆盖不是只验证 Builder 可调用。

**5. L4 样张可追踪清单（56 张）**

- 新增仓库内受版本管理的 `packages/pptx/benchmarks/style-sample-manifest.json`（56 条 = 10 预设 × 5 基础样张 + 3 代表预设 × 2 参数化版式），每条记录：`layout` / `preset` / `fixture` / `render_path` / `review_status` / `review_notes`。
- `benchmarks/style-samples.mjs` 渲染时读取清单并写入 `review.json` / `review.md`；清单缺少条目直接失败（防止新增第 28 个版式/样板漏登记）。`tests/style-sample-manifest.test.mjs` 校验 56 条组合、路径、fixture、状态值、无重复/无遗漏。
- 状态如实标注：6 张 `org_chart` / `roadmap` 参数化样板为 `reviewed-pass`（P3 已人工查看并记录观察）；既有 50 张 P1 预设样张标为 `pending`（本轮 P3 未逐张重新人工抽检，不伪称已抽检），后续可按清单补抽检并更新状态。

**6. 生产 telemetry 后续独立工作项（不判定 P3 未完成）**

仓库内仍无生产 Agent 使用 telemetry；当前测试/基线只证明实现正确性、已知失败案例覆盖、参数化边界与已知样板视觉质量，不能证明真实生产中 Agent 版式选择已改善。作为后续独立工作项，最少采集（不采集完整业务文案，仅结构/错误类型/匿名统计）：

| 指标 | 用途 |
| --- | --- |
| layout selection | Agent 选了什么版式（固定/参数化/低层 elements 比例） |
| validation failure | 哪些参数/路径导致失败（如 params.items...） |
| capacity warning | 哪些旧版式发生容量问题、丢弃数量 |
| content loss risk | 是否存在静默/显式内容丢失风险 |
| fallback usage | 是否退回旧版式/低层 elements |
| user correction | 用户是否手动调整或重新生成 |

**最终门禁（加固提交后重新执行）**：`npx tsc --noEmit`；全量测试 **224 pass**；`npm run gate:style`（114 项样式测试 + golden skeleton）通过；`npm run gate:style:full` 通过（56 张 L4，清单校验通过）；`npm run verify`；`build --page-only`；旧 48 基线哈希不变；P1/P2 提交未改写，P3 提交未混入 T 实验；工作区干净。
