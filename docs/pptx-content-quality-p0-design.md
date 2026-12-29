# PPTX 内容质量 P0 设计草案（Typography / DeckPlan）

> 状态：**P0 实施完成（待评审最终冻结）**；P3 保持冻结（最终加固提交 `e0d5148`）。
> 目标：先补齐生成质量底层能力，不新增第 28 个版式，不扩展视觉参数；拆成独立任务、独立提交，
> 每个任务都不改写 P1/P2/P3 历史与旧 48 组基线（如确需变更基线，单独说明并评审）。

---

## 0. 现状核对（与评审意见对齐）

仓库已有能力（可复用，不重造）：

- `src/shared/outline.ts` + `src/shared/length.ts`：轻量 outline（`core_hook` / pages / layout / brief）、
  版式名与 params 校验、总页数/时长长度契约；
- `src/shared/check.ts`：`outline` / `pages` 对账、`rubric`（对比度/字数/空文本/字号层级）、
  `auditOpened`（越界/文字溢出/重叠/图片变形）、`skeleton`；
- `src/shared/design.ts`：`expandDeck` 是高层页面 → `SpecElement[]` 的唯一入口，已含
  参数化版式校验、固定版式容量 warning（明确保留/丢弃数量）；
- `src/shared/ops.ts`：`pptx.apply` 的命令归一化入口（`normalizeOps`）。

明确缺口（本次评审暴露）：

1. 文本/数字格式规范没有成为全局硬规则；create/apply/check/audit 之间没有统一规范化模块；
2. 缺少“先整份规划、再逐页生成”的 DeckPlan：现有 outline 没有议程映射、页面预算、页面角色、
   keyMessage / evidence / takeaway / contentDensity，也无法验证议程 100% 覆盖与无孤立页；
3. 文本几何检查仍主要依赖通用几何 audit，标题孤字、数字粘连、实际文字碰撞没有独立规则；
4. `check --deliver` 只保证页面几何/评审回执，没有整份汇报内容结构合格判定。

---

## 1. P0-A：全局数字与文本排版规范（独立任务）

### 1.1 模块

新增 `src/shared/typography.ts`（纯函数、可在引擎/页面/check 共用），分两层：

1. **语义识别 + 格式标准化**：`normalizeTypography(text): string`
2. **排版规则检查**：`typographyFindings(elements | texts): Finding[]`

规则以评审表为基线（示例）：

| 输入 | 规范输出 | 规则 |
| --- | --- | --- |
| `550.4万元` | `550.4 万元` | 数字与中文单位间 1 空格 |
| `9.2万单` | `9.2 万单` | 复合中文单位整体识别 |
| `11615人` | `11,615 人` | ≥4 位整数千分位（年份/编号除外）+ 空格 |
| `8.04元` | `8.04 元` | 金额单位空格 |
| `2025年` | `2025 年` | 年份不拆千分位，与“年”空格 |
| `第1季度` | `第 1 季度` | 序数结构 `第` 与数字、数字与中文量词分开 |
| `44.9%` | `44.9%` | 百分号不额外加空格 |
| `Q1` / `VIP5` | 不变 | 字母+数字编码不拆开 |

**保护规则（不得误改）**：

- 千分位逗号、十进制小数（`11,615` / `550.4`）不被拆开；
- ISO 日期/时间、URL、email、文件路径、hex 色值、`Q1`/`VIP5`/`SKU-001` 等编号/产品编码整段跳过；
- 负数、百分比、区间（`10–20 人` / `10~20 人`）、金额单位统一处理；
- 不改变换行与段落结构；只插入/合并必要空格与千分位，不做全角/半角转换；
- 幂等：`normalizeTypography(normalizeTypography(s)) === normalizeTypography(s)`；
- 中文↔英文通用混排空格是否纳入本任务，作为待确认项（见 §4）。

### 1.2 接入点（统一边界）

| 路径 | 接入方式 | 说明 |
| --- | --- | --- |
| `create`（高层 + 低层） | `expandDeck` 输出 elements 前统一规范化所有 text run | 不改变布局计算；布局仍用原文本挑脚本字体，空格不改变 CJK/Latin 脚本判定 |
| `apply`（Agent 文本修改） | `normalizeOps` 对含 `paragraphs`/文本 run 的 op（`setText` 等）规范化 | 覆盖 `pptx.apply` 批量修改与 `outline-slides` 写入 |
| `check`（pages/outline） | 对原始输入文本做 lint：未规范化 → 明确 finding（是否 blocking 待确认）；create 侧则自动规范化 | 保留原始输入可复现改动内容，不改变输出检查结构 |
| `audit`（渲染后） | 对展开/保存后的文本做规则检查 + 文本几何规则 | 标题孤字/数字粘连/文字碰撞等 |
| 直接编辑器 UI 修改 | **插件无法拦截宿主页面编辑器内部编辑**（WorkStudio 侧）；check/audit 负责检测未规范化文本 | 若需实时输入规范化，需要 WorkStudio 宿主侧另行接入同一纯模块（跨仓库独立任务） |

### 1.3 文本几何硬规则（与格式规范化分开）

评审要求“格式标准化与几何检查两件事同时做”，拟新增规则与严重级别：

| 规则 | 建议严重级别 | 判定口径 |
| --- | --- | --- |
| 数字与中文单位粘连/未规范化 | blocking | 规范化前后有差异即检出（具体文本与位置输出，不静默改） |
| 标题孤字/孤立单位 | blocking | 按实际字体度量计算换行：标题末行仅 1 个 CJK 字或 1 个不可拆单位（如 万元/人/%/年） |
| 数值与说明文字碰撞 | blocking | 同一卡片/相邻文本框的实际文字区域碰撞（不能只比容器 box） |
| 文字溢出/裁切 | blocking | 复用渲染后 audit，但纳入统一 blocking 口径 |
| 多行行间距不足 | warning（首版） | 行距低于阈值且影响可读性 |
| 相邻元素实际文字区域碰撞 | blocking | 渲染后文本真实 bbox 相交 |

**关键约束**：必须先在现有 27 版式 × 3 预设样张 + 旧 48 基线 + 56 张 L4 上校准，避免把既有布局
（例如已登记的 `bold-red × before_after` 旧问题）误判为“新阻塞”；旧问题按既有允许项/明确记录处理，
不因新规则偷偷修改旧版式几何或放宽旧允许项。若真检出旧版式问题，单独记录 backlog 并评审。

### 1.4 验收（P0-A）

- 单元测试覆盖表中所有示例 + 保护规则 + 幂等 + 混合文本；
- create / apply / check / audit 集成测试：未规范化文本在 create 后规范化、apply 后规范化、
  check 能定位原始未规范文本；
- 旧 48 组 hash 基线不变（若确实命中旧样例，需单独评审说明）；
- `gate:style` / 全量测试 / `verify` / page-only build 全绿；
- 无新参数化版式、无版式几何改动。

---

## 2. P0-B：DeckPlan 与整份汇报篇幅规划（独立任务）

### 2.1 DeckPlan 模型（先规划、后页面）

新增 `src/shared/deck-plan.ts`，独立 schema（不破坏旧 `outline` 兼容入口）：

```ts
interface DeckPlanV1 {
  v: 1
  title?: string
  goal: string            // L0 汇报目标：这份 PPT 要回答的问题/希望听众得到的结论
  coreHook: string
  agenda: Array<{
    id: string            // 稳定 id，用于页面映射与覆盖率
    title: string         // 目录/议程项标题
    goal?: string
    pageBudget?: number   // 该议程项的页面预算（不含 cover/agenda/closing/appendix）
  }>
  pages: Array<{
    id: string
    title: string
    type: PageType
    pageRole: 'cover' | 'agenda' | 'section' | 'content' | 'data' | 'closing' | 'appendix'
    layout: string
    agendaId?: string     // 非 front/back 页必须归属一个议程
    partTitle?: string    // 可选顶层 Part（允许两个 Part 下挂四个二级章节）
    chapterTitle?: string // 可选二级章节标题（与 section 页至少一种作为章节入口）
    keyMessage: string    // 本页核心观点
    evidence: string[]    // 支撑数据/事实（数据页/图表页必填）
    takeaway: string      // 本页最终结论
    contentDensity: 'low' | 'medium' | 'high'
    brief: string
    image_queries?: string[]
  }>
}
```

**章节与议程映射规则（建议冻结）**：

- 每个 agenda 必须有：
  1. **明确章节入口**：至少一个 `agendaId` 对应的页面带有非空 `chapterTitle`，或 `pageRole='section'`
     的章节页（允许两个顶层 Part 下挂四个二级 chapters，不强制四张独立章节页）；
  2. **至少一张实质内容页**：`pageRole` ∈ `content|data|appendix?` 中排除 appendix 的实质页；
- 每个非 cover/agenda/closing 的页面必须归属一个存在的 `agendaId`（无孤立页）；
- 章节顺序与 agenda 顺序一致（同一 agenda 的页面连续出现；不允许回跳）；
- `agenda` 不可为空、id 唯一；所有用户明确给出的重点必须在 agenda 中（自动检查保证 agenda→pages 100% 覆盖；agenda 是否完整捕捉用户输入需由 Agent/规划步骤保证，无法用无业务语义的自动校验证明）；
- `pageBudget` 与长度契约：总页数仍受 `length` 约束；若给 `pageBudget`，实际该议程页数不得超预算（超出 error；不足 warning 或 error 待确认）；
- 页面角色最低内容要求（建议）：
  - cover/agenda/section/closing：title + brief；section 需 chapterTitle/title 与说明；
  - content：keyMessage + evidence（≥1）+ takeaway；
  - data/图表：evidence（≥1，含单位/口径）+ takeaway；
  - 对比页：evidence ≥2 或明确比较维度 + takeaway；
  - 规划页：evidence 含时间/行动/目标 + takeaway。

### 2.2 检查与 API（保持旧流程兼容）

- `pptx.check({plan})`：校验 DeckPlan 自身（schema、agenda/pages 映射、章节入口、实质页、顺序、
  预算、角色最低内容、layout 合法名、长度契约）。
- `pptx.check({plan, pages})`：在 existing pages 对账基础上，新增：
  - 页数/顺序与 `plan.pages` 1:1（或落盘页可带 `agendaId` 回显校验，避免页面编号写死）；
  - 实际 page 的 `title`/`type`/`layout`/`agendaId` 与计划不一致 → error/warning（与现有 outline 对账同口径）；
  - 再次执行 `agendaCoverage = 100%` 与无孤立页校验；页面内容不足（只有标题没有 evidence/takeaway）阻断；
- `pptx.create({plan, pages})`：可选传入 plan；传入时复用同一套 plan+pages 校验，不通过直接拒绝；
  不传 plan 的旧 create/outline 流程保持可用（SKILL 新流程要求先写 plan 并检查）；
- `outline` 不删除、不改历史语义：作为旧入口保留；新流程在 SKILL 中改为
  **第 2 步写/检查 DeckPlan → 第 3 步写 pages → 第 4 步 plan+pages 对账 → create**；
- `length` 契约与 plan 的 pageBudget 协同校验。

### 2.3 验收（P0-B）

- schema 正/边界/错误路径测试（缺失 agenda、孤立页、章节入口缺失、无实质页、顺序错、预算超、孤立证据等）；
- 真实反例回归：四议程仅两章节入口 → 报错；14 页长度合规但议程 3/4 缺失 → 报错；
  两顶层 Part + 四二级章节合法样例 → 通过；
- pages 对账：少页/多页/换序/agendaId 不符/页面无实质内容 → 阻断；
- 旧 `outline` 测试全绿；不新增版式、不改 P3 基线。

---

## 3. P1（在 P0 稳定后另立项）

- **P1-A 内容与版式适配**：利用 DeckPlan 的 `contentDensity`、evidence/要点数与文本长度/版式容量表，
  在生成前判断版式是否承载得下（不足则改选或报错拆页），不新增版式、不静默截断；
- **P1-B 整份 PPT 质量门禁**：统一 check 输出/交付门槛，将内容结构（DeckPlan 覆盖）、Typography、
  几何 audit、图表规范、章节一致性合并为整份 deck 级 blocking/advisory；页面无阻断但整份结构不合格
  不可交付；与 P3 `gate:style` 保持分层（内容质量门禁不替代视觉回归）。

---

## 4. 需要评审确认的决策点（冻结前）

1. **P0-A 规则边界**：
   - `2025年 → 2025 年`、`第1季度 → 第 1 季度` 是否按评审表严格执行；
   - 普通 ≥4 位数字（非年份/非编码）是否统一加千分位（如 `5504 万元 → 5,504 万元`）；
   - 中英文通用混排空格是否纳入 P0-A，还是只做数字/中文单位规则；
   - `create` 自动规范化 vs `check` 原始未规范文本报 blocking（两者同时做？直接 UI 编辑无法由插件拦截，
     check/audit 检测，是否接受这一限制）。
2. **文本几何新规则**：标题孤字、数字粘连、文字碰撞是否全部 blocking；校准发现旧版式命中时，
   按显式既有允许项记录还是进入旧版式修复 backlog（不改旧几何）。
3. **DeckPlan 形态**：
   - 采用独立 `plan` 参数并与旧 `outline` 并行兼容，还是在 `outline` 上扩展版本；
   - 允许“2 个顶层 Part + 4 个二级 chapters”的表示方式（`partTitle`/`chapterTitle` + section 页规则）
     是否满足评审要求；
   - `pageBudget` 严格度（超出 error、不足 warning/error）与 pages 1:1 映射规则；
   - `create` 是否接受并强制校验可选 `plan`（建议接受 + 强制校验；旧无 plan 流程保留）。
4. **实施节奏**：先独立完成 P0-A（提交 1）→ P0-B（提交 2）→ 评审通过后再做 P1-A/P1-B；
   期间 P3 冻结、不新增版式。

---

## 5. 风险与边界

- 旧 48 组视觉基线是硬边界：规范化如命中旧样例必须显式评审，不静默改 hash；
- 文本几何检查依赖实际字体度量，先在 27×3 样张 + L4 校准，避免误报和“为过新门禁改旧版式”；
- DeckPlan 自动校验能保证 plan↔pages 一致性，不能证明 plan 完整覆盖用户口语需求（语义判断仍属 Agent/人工评审）；
- 不新增版式、不改变 P0–P3 冻结语义；T 实验保持独立。


---

## 6. 实施记录（进行中）

- **P0-A1（已完成，提交 `9fce657`）**：`src/shared/typography.ts` 纯模块与单元测试：
  保护区识别（URL/email/路径/行内代码/日期时间/hex/字母数字编码）→ 数字语义与中文单位/千分位/区间/序数 →
  中英文明确语言边界空格 → 幂等与变更记录；`typographyPageFindings` 输出字段路径。
- **P0-A2（基础接入已完成，几何检查待校准）**：
  - `expandDeck` 输出前统一规范化 text runs 并写入 `p{i}: 排版规范化 N 处（示例…）` notes；
  - `pptx.apply` 在 `normalizeOpsTypography` 中规范化 `paragraphs` runs 与 `setNotes`/`editSmartArtNode` 文本，回执写 notes；
  - `check({pages})` 对原始输入做 lint，未规范化输出 `blocking: <path>: 文本排版未规范化：before → after`（不自动修复）；
  - 测试：`tests/typography.test.mjs`（纯规则）、`tests/typography-integration.test.mjs`（apply/create/check）；
  - **P0-A2 几何检查（完成）**：新增 `src/shared/typography-layout.ts`（基于 RenderSlide 实际字形/基线/字号计算墨迹区域，而非容器矩形）：
    - `title_orphan` blocking：大字号文本换行末行只剩 1 个 CJK 字或 1 个不可拆单位；
    - `text_collision` blocking：不同元素实际字形墨迹区域相交（容器重叠但文字不重叠不误报，有测试锁定）；
    - 接入 `auditOpened` / `pptx.check({audit:true})`，格式规范化仍由前置 check/create/apply 负责，不在渲染层对拆字行重复检查；
    - 校准：27×3 + 10 预设样张仅命中已登记既有问题（见 `docs/pptx-typography-layout-known-issues.md`），新误报/新发现会导致 `tests/typography-layout.test.mjs` 失败；
    - P0-B DeckPlan 已完成见下。


- **P0-B1/B2/B3（已完成，提交 `609b121`；B1/B2 合并提交）**：
  - 新增 `src/shared/deck-plan.ts`：DeckPlan v1 schema（`v/goal/coreHook/agenda/pages`，`parentId` 章节树、`pageBudget {min,target,max}`、`pageRole`/`contentDensity`/`keyMessage/evidence/takeaway`）、`validateDeckPlan`、`checkPlanPages`、`formatDeckPlanReport`；
  - `check({plan})` / `check({plan, pages})` 与 `create({plan, pages})` 接入选修 plan 并强制校验；实际页强制 `planPageId` 稳定对账并校验 keyMessage/evidence/takeaway 已写入页面可见文本；旧 `outline` 未改；
  - SKILL 已新增 DeckPlan 规划步骤与规则示例；
  - 测试 `tests/deck-plan.test.mjs`（schema/覆盖/孤立页/预算/内容完整性/顺序/plan-pages 对账/引擎集成）；
  - 说明：P0-B1/B2 当前合并在同一提交（因测试同时覆盖 schema 与集成），P0-B3 的 SKILL 已同步；P1-A/P1-B 继续暂缓。


## 7. P0 收尾核对（实施后）

- DeckPlan `check({plan, length})`：`length` 以计划页数为准校验（不再误读现有文件页数）；`needsOpened` 排除 plan-only。
- plan↔pages 对账：实际页面缺 `title/type` 也报错；缺失计划页面显式报错；`planPageId` 必须唯一且顺序一致。
- 审计格式兜底：`auditOpened` 对已保存/直接 UI 编辑的源文本执行 `typographySourceFindings`（`typography_format` blocking），补齐插件无法拦截 UI 输入的检测链路。
- P0-A2 渲染几何：`title_orphan` / `text_collision` 基于实际字形墨迹 bbox；校准白名单与历史问题清单见 `docs/pptx-typography-layout-known-issues.md`。
- 说明与限制（诚实）：
  - 仓库没有原始「14 页真实业务案例」文件/数据；当前回归由 27×3 版式矩阵、10 预设样张、DeckPlan 反例测试（四议程缺章节/只有标题无证据/内容未落实等）与合成排版用例覆盖；真实案例可后续作为补充 fixture 加入；
  - P0-B1/B2 合并在 `609b121` 提交（未拆成 B1/B2 两个 commit）；B3（SKILL）已同步；
  - P1-A（内容与版式适配）/P1-B（整份 PPT 质量门禁）按评审要求暂缓；
  - Telemetry 方案仍为草案（`docs/pptx-style-p3-agent-validation-plan.md`），不混入 P0。
