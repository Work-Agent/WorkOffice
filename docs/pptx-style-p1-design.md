# PPTX 风格系统 P1 实施设计（设计稿 · 待评审）

> 状态：**S0 决策已冻结；S1–S4 已完成；S5-A（安全版 SKILL 选型流程更新）已完成；S5-B（宿主子文件加载验证与完整分层迁移）待宿主验证** · P0 已冻结，不在 P1 扩大 P0
> 上游文档：`docs/pptx-style-optimization-plan.md`（v2 目标架构 + §13 P0 实施记录）
> 本稿只设计 **P1（预设体系扩展 + artDirection + presetsGuide + SKILL 分层）**；P2/P3/T 仅记录边界与前置约束，不当成已实现能力。

---

## 0. 先划清三张清单：已落地 / P1 / 后续

评审的关键提醒：目标架构 ≠ 当前落地架构。P1 设计必须建立在 P0 实际代码之上。

| 能力 | 状态 | 落点 |
| --- | --- | --- |
| `StyleSpec v1` 数据模型 + 归一化/校验（`parseStyleSpec` / `validateStyleSpec`） | **已落地（P0）** | `shared/style-spec.ts` |
| 6 个内置预设数据化、字体名诚实化、视觉行为基线锁定 | **已落地（P0）** | `shared/styles.ts` + `tests/fixtures/preset-baseline.json` |
| 字体唯一解析入口（`resolveFontEntry` / `resolveFonts` / `describeFonts`） | **已落地（P0）** | `shared/fonts.ts` |
| `backgrounds` 四角色、`chart.series`（非原生 + 原生 `addChart.colorScheme`） | **已落地（P0）** | `shared/design.ts`、`layouts.ts`、`engine/build.ts` |
| `style.md` 兼容语义（JSON vs 纯文本分离）、`{preset, colors, font, backgrounds, chart, scale}` 适配 | **已落地（P0）** | `shared/design.ts` |
| `artDirections()`（3 方向）与 `presetsGuide()`（纯文本清单） | **已落地但弱**（未接命令输出、对比顺序硬编码 6 旧预设、无结构化 guide） | `shared/art-direction.ts`、`styles.ts` |
| 预设体系扩展（10 套）、结构化 PresetGuide | **已落地（P1-S1）** | `shared/styles.ts`、`shared/preset-guides.ts` |
| 样板页 + L1–L3 自动化 + L4 渲染样张 | **已落地（P1-S2）** | `tests/preset-samples.test.mjs`、`benchmarks/style-samples.mjs` |
| artDirection 配对（`PARTNERS`）+ 8 场景推荐（`SCENE_RECOMMENDATIONS`） | **已落地（P1-S3）** | `shared/art-direction.ts` |
| 场景推荐 / 结构化 PresetGuide / 当前 3 方向接入 `check({styles:true})` | **已落地（P1-S4）** | `shared/style-guide.ts`、`shared/styles.ts`、`shared/check.ts` |
| SKILL 风格选型流程改为消费 `check({styles:true})` 动态指南（S5-A，不引入子文件） | **已落地（P1-S5-A）** | `skills/pptx/SKILL.md` |
| SKILL 完整分层迁移（`references/*.md`） | **S5-B（待真实宿主验证）** | — |
| `source`/`provenance` 语义拆分、`StyleOverride` 正式类型与合并规则、`styleFromTemplate`（两阶段提取）、DeckStyle Adapter、StyleTemplate 宿主设置闭环 | **P2（未实现）** | 见 §7 约束 |
| 参数化固定版式（org_chart 等）、TemplateGallery 死入口清理、L1–L4 视觉回归长期基建 | **P3（未实现）** | — |
| `ColorOutputMode: 'theme'` / Editor Theme 联动 | **T 实验（未实现，不承诺）** | — |

**P1 冻结边界（硬约束）**

1. 不改 `shared/style-spec.ts` 的校验阈值、对比度/字号规则、`normalizeHex`、`chartSeriesColors`。
2. 不改 `shared/fonts.ts` 的解析映射（exact/fallback/unknown、`available: 'unknown'`）。
3. 不改 `shared/layouts.ts` 的任何版式几何/取色逻辑（P1 不新增/不重写版式）。
4. **旧 6 预设的视觉字段一律不动**（`palette` / `font` / `scale` / `radius` / `decor` / `backgrounds` / `chart` / `layouts` 的非 metadata 部分）；`tests/fixtures/preset-baseline.json` 哈希回归必须继续全绿。
   - 允许给旧预设补的只有**不影响渲染的元数据**：`scenes`（以及本稿的 `PresetGuide` 放独立文件，不进 StyleSpec）。
   - 特别提醒：**绝不能给旧 6 预设加 `chart.series`**——那会改变 `chart_with_insight` 的图表输出，破坏基线兼容。
5. 不加 `designLanguage`，不做容器布局，不做 OOXML 主题输出，不做 `styleFromTemplate`。

---

## 1. 对评审 5 个问题的处理结论

| # | 问题 | 归属阶段 | P1 动作 |
| --- | --- | --- | --- |
| 1 | `source` 同时承担「来源追踪」和「最终分类」 | **P2**（P1 不改 StyleSpec v1） | 本稿记录 P2 设计方向（§7.1），P1 的 guide 元数据与 StyleSpec 分离，不引入 `provenance` 字段 |
| 2 | `StyleOverride` 应字段级覆盖、合并规则要确定 | **P2** | P0 的适配器对 `colors/font/backgrounds/chart/scale` 已是字段级合并；P2 正式定义 `StyleOverride` 类型 + 数组/`null`/未知键规则（§7.2）。P1 不扩合并语义 |
| 3 | 模板派生不能只看主题色，要两阶段提取 + 诚实 confidence | **P2** | StyleSpec v1 已有 `confidence` / `inferenceNotes` 占位字段；P1 不改其语义（§7.3） |
| 4 | `layouts` 必须保持 advisory，不是白名单 | **P1（文档 + 数据层明确）** | 现状核实：`validateStyleSpec` 只校验 `layouts` 里的名字存在于 `LAYOUT_NAMES`；`check` 不对「页面版式 ∉ preset.layouts」报错或限制。P1 在 PresetGuide/SKILL 明确写「推荐排序，不是硬限制」，且**不新增**运行时限制（是否加非阻断提示 → O-P1-3 之后评估） |
| 5 | 视觉回归要分四层（L1 OOXML / L2 几何 / L3 溢出 / L4 渲染） | **P1 起建 L1–L3 自动化，L4 人工抽检** | P1 给新预设建 5 类样板页（cover/content/data/two-col/closing）的 L1–L3 断言 + 渲染样板脚本；golden 只放结构骨架不放像素 |

---

## 2. P1-A 预设体系扩展

### 2.1 现状与命名兼容

现有 6 个内置预设（P0 冻结，id 不可改）：

| id | 中文名 | 视觉方向 | 主场景 | decor / radius | 字体（title / body） |
| --- | --- | --- | --- | --- | --- |
| `consulting-navy` | 咨询深蓝 | 深色商务、可信 | 汇报/复盘/商业分析 | line / 12 | Arial / 微软雅黑 |
| `tech-dark` | 科技暗色 | 暗场科技 | 发布/技术方案/路演 | block / 16 | Arial / 微软雅黑 |
| `editorial-warm` | 杂志暖橙 | 温暖编辑、叙事 | 品牌/市场/内容策划 | line / 4 | Georgia / 微软雅黑 |
| `minimal-mono` | 极简黑白 | 极简信息优先 | 学术/内审/制度说明 | none / 0 | Arial / 微软雅黑 |
| `fresh-teal` | 清新青绿 | 轻快亲和 | 培训/产品介绍/团队分享 | block / 20 | 微软雅黑 / 微软雅黑 |
| `bold-red` | 冲击红 | 高对比表现力 | 发布会/招商/竞选 | block / 8 | Arial / 微软雅黑 |

**决策（推荐）**：评审给的 10 套是「视觉方向目录」，不等于要重命名旧 id。

- 保留现有 6 个 id 原样（旧 Agent 调用、SKILL 场景表、StyleTemplate 复用都依赖它们；重命名只会增加别名兼容层风险）。
- 在 PresetGuide 里给每个预设标注 `visualFamily`（corporate / tech / editorial / minimal / creative / academic / finance / government 等方向标签），评审命名与现有 id 通过方向标签对齐。

评审 10 套目录 ↔ 现有 6 套的对照：

| 评审方向名 | 对应现有预设 | 状态 |
| --- | --- | --- |
| corporate-dark | `consulting-navy`（近义） | 已有（不重命名） |
| tech-modern | `tech-dark`（暗色近义） | 部分已有；**浅色科技**仍是空白 |
| editorial-warm | `editorial-warm` | 已有 |
| minimal-mono | `minimal-mono` | 已有 |
| creative-bold | `bold-red`（近义） | 已有 |
| corporate-light | — | **新增候选** |
| finance-clean | — | **新增候选** |
| academic | —（`minimal-mono` 只占「无装饰」一格） | **新增候选** |
| government-formal | — | **新增候选** |
| healthcare-clean | — | **新增候选** |

> `fresh-teal` 不在评审 10 套目录里，但它是已冻结的旧预设（培训/团队分享刚需），P1 **不删、不换皮**。

### 2.2 P1 建议新增的 4 套（达到 10）

从 5 个候选里选 4 个，按场景覆盖与视觉差异最大化。**推荐组合**：

| # | id（建议） | 中文名 | 视觉方向 | 与现有预设的差异点 | 主场景（`scenes`） | 建议 token 方向 |
| --- | --- | --- | --- | --- | --- | --- |
| 7 | `corporate-light` | 清爽商务 | 明亮企业 | 现有 6 套里**唯一浅底强商务**（`bgContent` 白/浅灰 + 蓝强调，非 `minimal-mono` 的无彩极简） | business, finance, tech | 白 + 浅灰卡 `#F4F6F8`，强调 `#2563EB`，decor line，radius 8，Arial / 微软雅黑 |
| 8 | `finance-clean` | 克制的数据风 | 数据导向 | 低装饰、紧凑信息密度、冷静蓝灰 + 单一正向强调色；与 `corporate-light` 相比更「表格/数字优先」，不与 `consulting-navy` 争暗场 | finance, business | 浅底 `#F7F9FB`，深墨 `#111827`，强调 `#0F766E`（或深蓝），decor none/line，radius 4，Arial / 微软雅黑 |
| 9 | `academic` | 学术严谨 | 教育研究 | 衬线正文/标题、极低饱和、无圆角、无装饰；与 `editorial-warm` 相比不暖、不叙事、更适合论文/课堂 | education, print | 米白 `#FCFBF7`，墨黑 `#1C1C1A`，强调深酒红 `#7C2D12`，decor none，radius 0，Georgia / 微软雅黑 |
| 10 | `government-formal` | 政务红金 | 正式规范 | 国内政务/国企正式版式：米白底 + 中国红 + 深金/深红文字，方正、低圆角、line 装饰 | gov | 米白 `#FFF7EE`，主红 `#C8102E`，深红字 `#7A1220`，decor line，radius 4，Georgia / 微软雅黑 |

**备选（O-P1-1，需产品确认）**：

- 若业务更偏医疗/健康，可用 `healthcare-clean`（浅青白 + 青绿 `#0E7490`，明快高可信）替换 `government-formal` 或 `academic`；
- 若希望同时覆盖「浅色科技」，可把 `tech-modern`（浅色科技，靛蓝 `#4F46E5`）列为第 11 套（即 `6 + 5`），但本稿建议**先 4 套做到 10**，避免一次性堆预设没有足够的渲染验收精力。

### 2.3 新预设的硬性要求

1. **StyleSpec 数据完备**：`v: 1`、`source: 'builtin'`、`scenes`、`palette`（11 槽）、`font`（安全名）、`scale`、`radius`、`decor`、`layouts`。
   - **不包含 `when`**（S0 修正 1）：StyleSpec 只保存渲染需要的数据；「适合什么、避免什么」由 `PresetGuide.suitableFor` / `avoidFor` 表达。可选字段只有 `backgrounds` / `chart`，以及派生前置的 `confidence` / `inferenceNotes`。
2. **新预设必须带 `chart.series`**（至少 4–5 个可区分类别色；P0 校验会强制相邻可区分 + 对内容页背景 ≥ 3 对比度）：
   - 旧 6 预设不加（会破坏基线），新预设加是因为数据页是必须验收的样板页类型。
3. **可选 `backgrounds`**：仅当该风格确实需要「封面/章节与内容页不同底色」时给；缺省走 `bg`/`bgContent` 回落即可。
4. **字体只能是安全名**（`Arial` / `Georgia` / `Microsoft YaHei` 等），不允许在预设里写 `Helvetica Neue`、`Inter` 等名牌（P0 已统一过）。
5. **必须通过 `validateStyleSpec` 0 error / 0 warning**（测试强断言），且 `presetColors` 去重后稳定。

### 2.4 视觉差异必须先定义、后有数据

新增预设前先写清「这套预设在视觉上到底哪不一样」，避免只换 HEX。每套需在 PresetGuide 中明确：

- `visualFamily`（方向标签）
- `visualTraits`（例如：低装饰 / 高信息密度 / 衬线标题 / 紧凑间距）
- `suitableFor` / `avoidFor`
- `layoutPreferences`（推荐版式，advisory）
- `alternatives`（同方向/近风格替代）

### 2.5 渲染验收样板（P1-A 的完成门槛）

每套新预设至少生成并检查 5 类样板页（固定内容，保证跨预设可比）：

| 页型 | 推荐版式 | 验证点 |
| --- | --- | --- |
| Cover | `cover_typography_hero` 或 `cover_dark_minimal` | 主背景角色正确、标题层级（cover/h1/h2/body）与对比度 |
| 普通内容页 | `title_and_bullets` + `three_column_cards` | 卡片/正文 token、密度、bullet 对齐 |
| 数据页 | `chart_with_insight`（非原生 + 原生 `nativeChart: true` 各一）+ `kpi_cards_row` | `chart.series` 实际写入（原生 XML）、数字可读 |
| 双栏页 | `two_column_comparison` | 两栏宽度/对齐/分隔 |
| Closing | `closing_thank_you` 或 `closing_cta` | 结尾背景角色与收束层级 |

样板验收的自动化部分见 §3（L1–L3）；L4 渲染抽检见 §4.4。

---

## 3. 视觉回归分层（P1 起建 L1–L3 自动化）

评审建议的四层模型，P1 先落地 L1–L3 进测试，不把像素 diff 当门禁。

| 层级 | 验证内容 | P1 实现方式 |
| --- | --- | --- |
| **L1 规范/结构** | 预设 StyleSpec 合法；页面元素颜色 ⊆ `presetColors(style)`；实际写入字体 ⊆ `resolveFonts(style)` 的 `written/writtenCjk`；原生图表 XML 系列色 = `chart.series[0]`；页面背景 = `backgrounds` 角色值或旧回落 | 扩展 `tests/styles.test.mjs` + 新增 `tests/preset-samples.test.mjs`（纯函数 + 引擎产物解析） |
| **L2 几何** | 元素不出画布、不重叠（audit 允许项清单化）；关键版式盒位稳定 | 用 vendor `auditSlideFindings`（或引擎 `check audit` 路径）对 5 类样板页跑几何审计 |
| **L3 溢出/裁切** | 文字不溢出（含长标题、长正文压力样例）；图片不畸变 | 同上：`text_overflow` / `text_overflow_width` 必须 0；压力样例只断言「不溢出/不越界」，不断言像素 |
| **L4 最终渲染** | PNG 人工/Agent 视觉评审（层级、留白、配色气质） | `benchmarks/render.mjs` 或新增 `benchmarks/style-samples.mjs` 输出 10 套 × 5 页 PNG 到 `benchmarks/.render/`；验收时人工过一遍并记录结论 |

**不做的**：像素级 diff 门禁（字体渲染差异会让它长期不稳定）。
**可选**：新预设的「版面骨架」可存入 `benchmarks/golden/`（沿用 `benchmarks/visual.mjs` 的骨架对比，不比较图片）。是否纳入 → 与现有 golden 用例解耦，P1 不强求。

结构断言示例（L1）：

- 10 套预设 × 5 页样板 `expandDeck` 后：0 validation error；`background` 非空且属于期望角色；所有 shape fill/stroke 与 text run color 都在 `presetColors` 中；
- 对 1 套样板 deck（可由 harness `create` 到内存文件）解析 `ppt/slides/slideN.xml`：背景色、字体名、字号与 StyleSpec 一致；
- 原生图表样板：`ppt/charts/chart1.xml` 含 `chart.series[0]` 的 `srgbClr`。

---

## 4. P1-B / P1-C / P1-D 设计

### 4.1 P1-B：artDirection 配对

**现状问题**：

- `shared/art-direction.ts` 的 `CONTRAST_ORDER` 硬编码 6 个旧 id；扩到 10 套后必须重写。
- `artDirections()` 目前**没有接进任何命令输出**，Agent 实际是按 SKILL.md 的静态示例在「自己编方向」。
- 现有测试契约必须保持：`artDirections(styleInput?)` 返回 3 个方向、id 为 `dir-1..dir-3`、`style` 互不相同、基准风格排第一、结果确定性、未知/缺省回落 `DEFAULT_PRESET`。

**设计**：

1. **替换硬编码顺序为「基准 → 2 个对比搭档」映射表**（数据驱动，覆盖 10 套）：

   ```ts
   // 每套预设给 2 个对比搭档：第一个偏「高对比/暗场」，第二个偏「留白/编辑」
   const PARTNERS: Record<string, [string, string]> = {
     'consulting-navy': ['tech-dark', 'editorial-warm'],
     'tech-dark': ['bold-red', 'corporate-light'],
     'editorial-warm': ['consulting-navy', 'minimal-mono'],
     'minimal-mono': ['consulting-navy', 'academic'],
     'fresh-teal': ['consulting-navy', 'editorial-warm'],
     'bold-red': ['tech-dark', 'minimal-mono'],
     'corporate-light': ['consulting-navy', 'editorial-warm'],
     'finance-clean': ['consulting-navy', 'corporate-light'],
     'academic': ['minimal-mono', 'editorial-warm'],
     'government-formal': ['consulting-navy', 'academic'],
   }
   ```

   - 约束（测试强制）：每套预设的 2 个搭档互不相同、不是自己、存在；方向上保持「一个更重、一个更轻」；**旧 6 套的配对结果尽量与现状一致或显式更新测试**（现状 consulting-navy → tech-dark / editorial-warm，已对齐）。
   - 3 个方向的 `tone/density/decor` 仍按现有规则（稳妥 light/normal/base.decor；高对比 dark/normal/block；留白 light/airy/none），并保证「风格或 tone/density/decor 至少两项不同」。

2. **场景推荐表（推荐关系，不是限制）**：

   复用 `StyleSpec.scenes` 已有的 8 个稳定标签（不新造 corporate/research 等第二套分类），给每个场景 `default + alternatives`：

   ```ts
   const SCENE_RECOMMENDATIONS: Record<StyleScene, { default: string; alternatives: string[] }> = {
     business: { default: 'corporate-light', alternatives: ['consulting-navy', 'minimal-mono'] },
     finance:  { default: 'finance-clean',   alternatives: ['corporate-light', 'consulting-navy'] },
     gov:      { default: 'government-formal', alternatives: ['consulting-navy', 'academic'] },
     tech:     { default: 'tech-dark',      alternatives: ['corporate-light', 'consulting-navy'] },
     education:{ default: 'academic',       alternatives: ['minimal-mono', 'editorial-warm'] },
     creative: { default: 'editorial-warm', alternatives: ['bold-red', 'fresh-teal'] },
     health:   { default: 'fresh-teal',     alternatives: ['corporate-light', 'minimal-mono'] }, // 若采纳 healthcare-clean 则换为它
     print:    { default: 'minimal-mono',   alternatives: ['academic', 'corporate-light'] },
   }
   ```

   明确语义：Agent 按任务选 scene → 得到推荐默认与备选；**允许使用任何其他合法预设**，推荐表只是排序建议。

3. **暴露方式**：`pptx.check({styles: true})` 输出里带上「场景 → 默认/备选」和每套预设的 `alternatives`（与 PresetGuide 同源）；`artDirections()` 保持纯函数并被测试覆盖（如果团队希望 Agent 直接拿到 3 个方向，可在 `check({styles:true})` 里为「当前 style」附带 3 方向示例 → O-P1-3）。

### 4.2 P1-C：结构化 PresetGuide

新增独立数据文件 `src/shared/preset-guides.ts`（**不塞进 StyleSpec v1**，避免改冻结的 schema）：

```ts
export interface PresetGuide {
  id: string
  /** 一句话气质描述 */
  description: string
  /** 视觉方向家族（对齐评审的目录命名） */
  visualFamily: 'corporate' | 'tech' | 'editorial' | 'minimal' | 'creative' | 'academic' | 'finance' | 'government' | 'health' | 'fresh'
  visualTraits: string[]
  suitableFor: string[]
  avoidFor: string[]
  /** 推荐版式（advisory，不是白名单） */
  layoutPreferences: string[]
  references?: Array<{ file: string; caption: string }>
  /** 同方向/近风格替代 id */
  alternatives: string[]
}
```

**校验（测试强制）**：

- 每个 `STYLE_PRESETS` 条目都有对应 guide，且 `id` 一一对应（不多不少）；
- `layoutPreferences` ⊆ `LAYOUT_NAMES`（与 StyleSpec.layouts 同源校验）；
- `alternatives` 全部是存在的预设 id、不含自己；
- 预留 `references` 字段**可空**：P1 阶段先不指向 `examples/*` 文件（避免宿主不支持渐进加载时出现死链），只保留单行 `suitableFor/visualTraits` 等自包含文本。

**`presetsGuide()` 输出改造**（P1-C 主要交付物）：

- 按 `scene` 分组展示（同一预设可出现在多个场景分组，或提供「预设 -> 场景」双向索引：建议以「预设块」为主，每块带 `suitableFor`，顶部再给「场景 → 默认/备选」速查表）；
- 每块给出：`id（中文名）· visualFamily · description`、`视觉特征`、`适合 / 不适合`、`推荐版式（advisory）`、`替代`、`关键色/字体/字号`（保留现有信息）；
- 保持自包含（Agent 只看 `check styles` 输出就能选型，不需要再读 SKILL 大表）；
- 保留 P0 已改的 `style.md` 说明与 `{ preset, colors, … }` 覆盖提示（`tests/styles.test.mjs` 现有断言继续通过）。

### 4.3 P1-D：SKILL 渐进式加载

**目标**：主 `SKILL.md` 只讲流程与决策，长清单（预设详情、场景映射、版式表、案例）拆到引用文件，由 `check styles` 动态输出兜底。

**建议目录**：

```
skills/pptx/
  SKILL.md              # 主文件：命令、流程、何时查 styles/layouts、反模式（并保持 < 现有 515 行的 ~一半）
  design.md             # 既有（genoffice CLI 文档，保留不动）
  spec.md               # 既有（genoffice CLI 文档，保留不动）
  references/
    styles.md           # 预设/场景选择方法 + 覆盖语法 + 常见错误（指向 check styles 动态输出）
    art-direction.md    # 3 方向差异规则 + 场景→预设推荐表（与 shared 数据同源，注明以命令输出为准）
    layouts.md          # 25 版式能力表/使用条件（从 SKILL.md 迁移并校对）
  examples/
    corporate.md        # 示例页 JSON（cover + content + data + closing）
    finance.md
    creative.md
```

**宿主能力前置确认（O-P1-4）**：

- 技能目录现为 `skills/pptx/{SKILL.md,references/,examples/}`（`design.md`/`spec.md` 已移入 `references/`）；`package.json` 声明 `skills: ["skills/pptx"]`，`scripts/verify.mjs` 现同时校验 SKILL frontmatter/行数/提问建议；宿主对 `references/`/`examples/` 子文件读取能力仍需外部宿主环境验证（S5-B）。
- 设计兜底：即使宿主只加载 `SKILL.md`，也不影响 P1 可用性——
  - 可执行的选型信息通过 `pptx.check({styles:true})` 输出（这是 P1-C 的核心，不依赖宿主读子文件）；
  - `references/*.md` 只作为仓库内可维护文档与人工/支持读取的增强。
- 实施 P1-D 前先做一次宿主验证（打包 plugin zip → 安装 → 从 Agent 视角尝试读取 `references/styles.md`），确认后再决定是否把长内容完全迁出 `SKILL.md`。

**SKILL.md 改动范围（P1-D 不做大重写）**：

- 第 1 步场景表改为「先按 scene 找 → 再从 `check styles` 输出核对」，不再在 SKILL 里硬编码 6 套静态表；
- 明确 `layouts` 是 advisory（不是限制）；
- 明确艺术方向步骤：从 `check styles` 的场景推荐 + 3 方向规则派生，不自己编。
- 不做：技能全文重写、i18n 键改动（skills 无 i18n；`check-i18n` 不涉及）、删除 genoffice `design.md`/`spec.md`（后续优化已移入 `references/`，未删除）。

---

## 5. 实施拆分与顺序（每步可独立验收）

| 步骤 | 内容 | 改动文件（预估） | 验收 | 状态 |
| --- | --- | --- | --- | --- |
| **S0 决策冻结** | 确认 O-P1-1..6 与 4 处修正 | 本设计稿 | 评审通过 | **已完成** |
| **S1 预设数据 + guide** | 4 套新预设 StyleSpec（含 `chart.series`）+ `preset-guides.ts` + 旧 6 套补 `scenes` 元数据（仅 metadata）+ 移除 `when` | `src/shared/styles.ts`、`src/shared/preset-guides.ts`、`src/shared/style-spec.ts`、`src/shared/design.ts` | 10 套全部 `validateStyleSpec` 0 error/0 warning；`preset-baseline.json` 旧 6 套哈希全绿；guide 与 10 套一一对应 | **已完成** |
| **S2 样板与 L1–L3** | 固定 5 类样板页数据；`tests/preset-samples.test.mjs`（L1 颜色/字体/图表 XML + L2 几何 + L3 溢出 + 压力样例）+ `benchmarks/style-samples.mjs`（渲染 50 张 PNG，L4 人工抽检） | `tests/preset-samples.test.mjs`、`tests/fixtures/style-sample-pages.mjs`、`benchmarks/style-samples.mjs`、`tests/harness.mjs`、`package.json` | L1–L3 全绿；L4 抽检记录（见 §9） | **已完成** |
| **S3 artDirection** | `PARTNERS` 映射表 + `SCENE_RECOMMENDATIONS` + 保持 `artDirections()` 契约 | `src/shared/art-direction.ts`、`tests/art-direction.test.mjs` | 10 套每套 3 方向互异、确定性、基准排首；旧测试更新通过；场景推荐里 default/alternatives 均存在 | **已完成** |
| **S4 presetsGuide 输出** | 结构化 guide + 场景速查表 + 当前风格 3 方向接入 `check({styles:true})`（输出由 `artDirections()` 实际结果生成） | `src/shared/style-guide.ts`、`src/shared/styles.ts`、`src/shared/check.ts`、`tests/style-guide.test.mjs` | 输出自包含、数据同源、无静态重复维护；`tests/styles.test.mjs` 既有断言保持 | **已完成** |
| **S5-A SKILL 选型流程** | SKILL.md 改为消费 `check({styles:true})` 动态指南；删除静态 6 套表；保留选择原则/advisory/降级；**不创建被引用的 references 子文件** | `skills/pptx/SKILL.md` | 静态预设表移除、动态选型/scene/artDirection/advisory/降级写入、`npm run verify` + 全量测试 | **已完成** |
| **S5-B SKILL 分层迁移** | 真实 WorkStudio 宿主验证 Agent 能读取 `references/*.md` 内容并在真实任务中用到后，再迁移详细知识 | `skills/pptx/references/*.md`、`examples/*.md` | 宿主验证通过；失败则维持 S5-A 形态 | 待宿主验证 |

每步结束跑：`npx tsc --noEmit` · `node --test packages/pptx/tests/*.test.mjs` · `npm run verify`（改动 page/shared 时再跑 `node scripts/build.mjs --page-only`）。

---

## 6. P1 明确不做

- 不改 `style-spec.ts` 校验/解析器，不改 `fonts.ts` 解析，不改 `layouts.ts` 几何与取色。
- 不给旧 6 预设加任何影响渲染的字段（尤其 `chart.series`、改色、改字号）。
- 不做 `styleFromTemplate`、`StyleOverride` 正式类型、DeckStyle Adapter、StyleTemplate 宿主设置（P2）。
- 不做参数化版式、容器、几何审计增强、TemplateGallery 清理（P3）。
- 不做 OOXML 主题输出 / Editor Theme 联动（T）。
- 不加 `designLanguage`，不为了「设计感」引入未经版式消费的字段。
- 不做像素级视觉 diff 门禁。

---

## 7. P2 设计前置约束（记录，不在 P1 实施）

以下为评审提出、**明确归 P2 设计时再落**的问题，P1 只做约束记录，避免 P1 误改：

### 7.1 `source` 与 `provenance` 分离

最终风格来源（`builtin` / `derived` / `custom`）与「怎么来的」（基于哪个预设、是否叠加 Brand Kit、覆盖了哪些字段）是两个维度。P2 建议：

```ts
interface StyleSpec {
  v: 1
  source: 'builtin' | 'derived' | 'custom'
  provenance?: {
    preset?: string
    template?: string
    brandKit?: string
    overrides?: string[]
  }
}
```

P1 **不改 StyleSpec v1**（P0 已冻结校验与适配器；改 `source` 枚举会让现有 `'brand'` 输入失效）。

### 7.2 StyleOverride 字段级合并规则（P2 正式定义）

- 普通对象：字段级合并（不整体替换 `palette` / `font` 等）。
- 数组（如 `chart.series`）：**整体替换**，不做隐式拼接。
- `null`：需要显式语义（「清除可选字段」或「非法输入报错」二选一写进 schema），不能含糊。
- 未知字段：warning。
- 多层覆盖（preset → style_template → override → Brand Kit）按固定优先级合并后**统一重新校验一次**。
- P0 现状：适配器对 `colors/font/backgrounds/chart/scale` 已是字段级合并，但尚未接受 `null` 语义/来源追踪；P2 再规范化，P1 不改。

### 7.3 模板派生的两阶段提取与诚实 confidence（P2）

- 第一阶段直接提取：Theme Colors / Theme Fonts / Master Background / Layout Background / 实际形状与文本颜色（`shared/read.ts` 已有 `parseTheme` 可复用）。
- 第二阶段角色推断：主品牌色 / 次要强调色 / 内容背景 / 正文文字 / 卡片背景 / 边框色。
- 每条推断写进 `inferenceNotes`（`palette.accent: inferred from repeated shape colors`、`palette.bgContent: extracted from slide master` …），并给 `confidence`。
- **不确定的角色用可信预设 fallback，但必须记录 fallback 来源**，不能把推断值包装成「直接提取」。
- P1 只保留 `confidence` / `inferenceNotes` 字段原样，不做 `styleFromTemplate`。

---

## 8. 拍板结果（已定）

| # | 议题 | 最终决策 |
| --- | --- | --- |
| O-P1-1 | 新增 4 套 | **批准推荐四套**：`corporate-light`、`finance-clean`、`academic`、`government-formal`；本轮不加 `healthcare-clean` / `tech-modern`。要求 `corporate-light` 与 `finance-clean` 必须保持明显差异（前者品牌展示/商务叙事/层级，后者数据密度/表格阅读/数字对齐/克制装饰） |
| O-P1-2 | 旧 6 套补 `scenes` | **批准，仅 metadata**：不改视觉字段、不加 `chart.series`、不改 id/默认风格解析；`preset-baseline.json` 哈希继续全绿；标签按实际用途（consulting-navy business+finance；tech-dark tech+business；editorial-warm creative；minimal-mono education+print+business；fresh-teal education+health；bold-red creative+business） |
| O-P1-3 | 3 个 artDirection 输出 | **有条件批准**：`check({styles:true})` 输出当前基准风格 + 当前风格的 3 个方向（稳妥/高对比/留白，含 preset/tone/density/decor），内容必须由 `artDirections()` 实际结果生成；不输出 10 套各自的三方向；保留 `dir-1..3` / 基准排首 / 三 style 互异 / 确定性 / 未知回落 契约 |
| O-P1-4 | Skill 子文件加载 | **先验证、不阻塞 S1–S4**；S5 前先验证宿主能力；无论结果如何 `check({styles:true})` 必须自包含，不得靠堆 SKILL.md 内容替代 |
| O-P1-5 | 新预设 ID | **批准**：`corporate-light` / `finance-clean` / `academic` / `government-formal`；旧 6 套 id 不动、不做重命名映射 |
| O-P1-6 | 新预设 `chart.series` | **批准强制**：每套 5 个系列色（主系列 / 第二强调 / 第三分类 / 中性辅助 / 第五分类），需实际检查相邻区分度与背景对比；旧 6 套不加 |

### 8.1 S0 四处修正（已执行）

1. **`when` 不进 StyleSpec**：已从 `StyleSpec` / `StylePreset` / `STYLE_SPEC_KEYS` 与预设数据中删除 `when`；用途改由 `PresetGuide.suitableFor` / `avoidFor` / `description` 表达。
2. **`scenes` 与 `visualFamily` 分离**：`scenes` 是 8 个固定任务场景标签（`style-spec.ts` 的 `STYLE_SCENES`）；`visualFamily` 是 PresetGuide 的视觉方向家族（`preset-guides.ts` 的 `VisualFamily`）。两者各有校验，不再新增 `corporate`/`research` 之类 scene 标签。
3. **图表校验 ≠ 图表视觉验收**：S2 额外断言数据标签对内容页背景 ≥ 4.5 对比度（非原生路径）、非原生柱子按系列色循环；对原生图表验证 `chart1.xml` 写入 `series[0]`，并**显式断言单系列只消费 `colorScheme[0]`、第二色不出现**（当前 Writer 限制，不代表系列 5 色在单系列图上全部生效）；原生图表页元素层不再画柱，与非原生路径区分。
4. **L2/L3 审计允许项显式管理**：`tests/preset-samples.test.mjs` 用 `ALLOWED_FINDINGS = [{ layout: 'two_column_comparison', code: 'overlap', level: 'warning' }]`（人工确认的既有 `two_column_comparison` 大数字盒与说明盒轻微相交，待 P3 版式打磨）；测试强制：① 每条允许项必须先在旧 6 套上真实观察到；② 新 4 套的发现集合必须 ⊆ 旧 6 套已观察集合；③ 任何 `text_overflow*` 直接失败；不改版式几何、不放宽标准迁就新预设。

**下一步**：确认 O-P1-1 / O-P1-2 后可先做 S1–S2（数据 + 样板 + L1–L3），S3–S5 随评审推进；不要跳过视觉样板直接堆预设。


---

## 9. P1 实施记录（S1–S2 已完成；S3–S5 待实施）

### 9.1 S1（预设数据 + PresetGuide）落地内容

- `shared/styles.ts`：10 套预设（旧 6 套只补 `scenes`，新 4 套含 `chart.series` 5 色、safe 字体、`scenes`）；`presetsGuide()` 改用 PresetGuide 的 `visualFamily / description / suitableFor / avoidFor / alternatives`（不再有 `when`）。
- `shared/preset-guides.ts`：`PresetGuide` 数据层（10 条，一一对应）；`visualFamily` 独立枚举；`layoutPreferences` 只作 advisory。
- `shared/style-spec.ts`：`STYLE_SPEC_KEYS` 移除 `when`；样式校验/阈值/解析逻辑未改（P0 冻结）。
- `shared/design.ts`：移除 `when` 依赖（预设判定用 `source === 'builtin'`）；颜色/字体/覆盖适配逻辑未改。
- 新增预设 token（见 `shared/styles.ts`）：
  - `corporate-light`：白底 + `#2563EB` 蓝 + 细线装饰 + radius 8；`chart.series` 5 色。
  - `finance-clean`：冷灰白 `#F8FAFC/#FFFFFF` + `#0F766E` 青绿 + 无装饰 + radius 4 + 更紧凑字号（body 15 / caption 11）；`chart.series` 5 色。
  - `academic`：米白 `#FCFBF7` + 酒红 `#7C2D12` + Georgia 标题 + 无装饰直角；`chart.series` 5 色。
  - `government-formal`：米白 `#FFF7EE` + 中国红 `#C8102E` + 深红文字 + 细线装饰 + radius 4；`chart.series` 5 色。

### 9.2 S2（样板 + L1–L3 自动化 + L4 样张）落地内容

- `tests/fixtures/style-sample-pages.mjs`：固定 5 类样板页（cover_typography_hero / three_column_cards / chart_with_insight(nativeChart) / two_column_comparison / closing_thank_you）+ 预设 id 列表。
- `tests/preset-samples.test.mjs`（6 个用例）：
  - L1 展开层：10 套 × 5 页校验 0 error / 0 warning；页面背景角色正确；所有绘制颜色 ∈ `presetColors`；所有写入字体 ∈ `resolveFonts` 结果且无旧名牌。
  - L1 图表：非原生柱按 `chart.series` 循环（旧 6 套回落 accent）；数据标签对比度 ≥ 4.5；原生页不画柱；单系列原生图只写首色。
  - L1 OOXML：逐套 `create` 后解析 slide XML（封面/内容/结尾背景色、字体写入、无旧名牌）与 `chart1.xml`（新预设含 `series[0]` 且不含 `series[1]`；旧 6 套不写 `spPr` 颜色）。
  - L2/L3：几何审计 + `ALLOWED_FINDINGS` 显式允许项 + 「允许项须先在旧预设观察到 / 新预设 ⊆ 旧预设」；`text_overflow*` 硬失败。
  - L3 压力样例：长标题 / 长正文 / 长卡片说明在 10 套下无溢出、无未记录发现。
- `benchmarks/style-samples.mjs`：10 套 × 5 页 → 50 张 PNG（`benchmarks/.render/style/<preset>/page-N.png`）+ `review.md` / `review.json`（gitignore 产物，按需重跑）。
- `tests/harness.mjs`：`vendorOps()` 增加导出 `buildRenderSlide` / `EMU_PER_PX_96` / `auditSlideFindings`（测试内几何审计与 check.ts 同源）。

### 9.3 验收结果（S1–S2 完成时）

| 项 | 结果 |
| --- | --- |
| 预设数量 | 10 套，旧 6 个 id 不变 |
| 旧预设兼容 | `preset-baseline.json` 48 组（6 × 8 版式）哈希全绿 |
| 新预设合法性 | 4 套 `validateStyleSpec` 0 error / 0 warning；旧 6 套仍 0/0 |
| PresetGuide | 10 条与预设一一对应、字段/版式名/替代 id 校验通过 |
| scenes | 旧 6 套按批准标签；新 4 套均有合法 scenes；`scenes` 与 `visualFamily` 分离 |
| L1–L3 | `tests/preset-samples.test.mjs` 6/6 通过（全量 153 个测试用例全绿） |
| L4 | 50 张样板已渲染；人工抽检 4 套新预设的 7 张样张（corporate-light p1/p2、finance-clean p2/p3、academic p1/p4、government-formal p2）视觉层级/对比/配色正常，无阻塞问题 |
| 工程门禁 | `tsc --noEmit`、全量 `node --test`（153 pass）、`npm run verify`、`build --page-only` 全部通过 |

**L4 备注（诚实记录）**：`benchmarks/style-samples.mjs` 无头渲染下，原生图表标题/轴标签的 CJK 字形显示为方框（`□`），这是 headless canvas 渲染环境的字体覆盖限制（现有 OOXML 图表文字本身不含字体写死，PowerPoint 中走 Office 字体）；旧预设同样如此，不属于预设配色问题。后续如要让 L4 样张完全可读，可给渲染环境补 CJK 字体或改用 PowerPoint/LibreOffice 渲染，不在 P1 范围。

### 9.4 下一步（S5-B）

- **S5-B（待宿主验证）**：在真实 WorkStudio 宿主中建最小 `references/` 子文件验证 Agent 实际能读到内容并用于任务（不能只看安装包/目录存在），通过后再决定是否迁移 `styles.md` / `art-direction.md` / `layouts.md` 等详细知识；失败则保持 S5-A 形态（`check styles` 自包含 + 主 SKILL 操作说明）。
- S5-A 已完成（见 §9.7），不影响 P1 当前阶段收尾。

### 9.5 S3（artDirection 配对 + 场景推荐）落地记录

**实现**（`src/shared/art-direction.ts`）

- `PARTNERS: Record<presetId, [对比搭档, 留白搭档]>` 覆盖 10 套，全部引用存在的内置预设、互异、不含自己：
  - 旧 6 套**保持原 `CONTRAST_ORDER` 派生结果**（`consulting-navy → tech-dark / editorial-warm` 等），不改变历史推荐行为，也不触碰预设视觉基线；
  - 新 4 套按视觉差异手选：`corporate-light → consulting-navy / academic`；`finance-clean → consulting-navy / editorial-warm`；`academic → consulting-navy / corporate-light`；`government-formal → bold-red / minimal-mono`。
- `artDirections(styleInput?)` 契约不变：固定 3 个、`dir-1..3`、基准排首、三 style 互异、未知/缺省回落 `DEFAULT_PRESET`、确定性；不修改预设对象、不新增 StyleSpec 字段。新增只读字段 `differences: string[]`（从 base/partner 实际 token 与 tone/density/decor 计算，供 S4 输出展示）。
- `SCENE_RECOMMENDATIONS` 覆盖 8 个固定 scene（`business/finance/gov/tech/education/creative/health/print`），每条含 `default` + 至少一个 `alternatives`（不含 default）+ `why`，另有 `sceneRecommendation(scene)` / `sceneRecommendations()`。只是推荐排序，不是白名单；Agent 仍可按内容/受众/品牌选其他合法预设。

**测试**（`tests/art-direction.test.mjs`，7 个用例）

- 既有 3 个契约用例保留并通过；
- 10 套配对完整性：`PARTNERS` 键与 10 套预设一一对应、搭档存在/非自己/互异；每套 3 方向合法、基准排首、style 互异、确定性、`differences` 非空；
- 可区分性：对每套 3 个方向两两比较 8 项视觉属性（`tone / density / decor / accent / 生效内容底色 / radius / 标题字体 / h1 字号`），要求至少 2 项不同；
- 场景推荐：8 个 scene 全覆盖、default/alternatives 合法且互斥、未知 scene 返回 null、顺序稳定；
- 旧 6 套配对行为不变的显式断言。

**验收**：`npx tsc --noEmit`、全量 `node --test`（含 styles 25 / preset-samples 6 / art-direction 7）、`npm run verify` 全部通过。

### 9.6 S4（`check({styles:true})` 接入）落地记录

**实现**

- 新增 `src/shared/style-guide.ts`：
  - `sceneGuide()`：8 个 scene 的 default / alternatives / `why` 表（直接遍历 `SCENE_RECOMMENDATIONS`）。
  - `presetsGuide()`（`shared/styles.ts` 增强）：10 套预设的 PresetGuide 摘要 + 关键 token，新增「推荐版式（advisory，不是限制）」、场景标签、字体信息。
  - `artDirectionsGuide(styleInput?)`：调用 `artDirections(styleInput)` 实际结果生成当前基准风格的 3 个方向（`id / label / style / tone / density / decor` + `differences` + `why`）；未知风格输入显式提示「按默认 consulting-navy 生成」。
  - `stylesBlock(styleInput?)`：按评审要求顺序拼三段——① 场景快速推荐表 ② PresetGuide 摘要 ③ 当前风格的 3 个 artDirection。
- `shared/check.ts`：`wantsStyles` 时改为 `blocks.push(stylesBlock(params['style']))`；其余 check 行为不变。
- 输出自包含：约 102 行 / ~6.1k 字符（未触及 200 行 clip），只展示当前基准风格的 3 个方向（每份 `dir-1..3` 各出现一次），不展开 10 套各自方向。

**测试**（`tests/style-guide.test.mjs`，4 个用例）

- 三块齐全且数据同源：8 个 scene 推荐与 `sceneRecommendations()` 一致；10 套 guide 字段（description/suitableFor/avoidFor/visualTraits/layoutPreferences/alternatives）全部出现；当前 3 方向逐字段等于 `artDirections()` 结果；
- 只输出当前风格的方向（每个 dir 恰一次；不出现其他基准的 `｜ style … ｜`）；
- 未知风格回落 + 显式说明；行数 < 150 且不被 clip 截断；
- 引擎端到端：`check({styles:true, style:{preset:'finance-clean',...}})` 输出场景/guide/directions；无 style 用默认；不带 `styles` 标志时输出不含风格指南（不改变其他 check 行为）。

**验收**：`npx tsc --noEmit`、全量 `node --test`（161 pass）、`npm run verify`、`build --page-only` 全部通过。


---

## 10. P1 最终验收门槛（评审确认，全部满足才算 P1 完成）

| 验收领域 | 完成标准 |
| --- | --- |
| 预设数量 | 10 套，旧 6 个 ID 不变 |
| 旧预设兼容 | 48 组基线哈希全部通过（6 套 × 8 版式） |
| 新预设合法性 | 0 error、0 warning（`validateStyleSpec`） |
| PresetGuide | 与 10 套预设一一对应，版式名/替代 id 合法 |
| 场景推荐 | 8 个 scenes 均有 default 和 alternatives（S3） |
| artDirection | 每个预设三个确定性方向、基准排首、style 互异；`check({styles:true})` 输出当前风格的 3 方向（S3/S4） |
| L1 | OOXML 颜色、字体、背景和图表正确 |
| L2 | 无未解释的几何越界与重叠（允许项显式记录且先在旧预设观察到） |
| L3 | 无文本溢出和图片畸变（压力样例同样通过） |
| L4 | 50 张样板完成渲染和人工抽检 |
| SKILL | 不依赖未经验证的子文件加载能力；`check styles` 自包含 |

**硬性原则**：新增预设不能只因为 Schema 合法、测试通过就算完成，至少要通过 5 类样板的实际渲染检查。


### 9.7 S5-A（安全版 SKILL 选型流程更新）落地记录

**决策**：采用评审方案 2——只更新 `skills/pptx/SKILL.md` 的风格选型流程，不创建被引用的 `references/*.md` 子文件；S5-B 完整分层迁移留待真实宿主验证（不能只看安装包/目录，必须确认 Agent 实际读到内容并在任务中使用）。

**改动**（仅 `skills/pptx/SKILL.md`，无代码改动）

- **删除静态 6 套预设表**（原「内容 → 预设 → 理由」清单）与旧静态方向 JSON 示例（不再维护第二份预设/配对定义）。
- **动态选型流程**：按内容/受众/场景识别 scene → 调 `pptx_check({styles:true})` → scene 默认/备选 → PresetGuide 适合/避免/视觉特征/推荐版式 → 当前基准风格 3 个 artDirection → 再写 outline/pages。
- **动态指南是权威来源**：明确「预设清单/场景推荐/视觉属性/artDirection 以 `check({styles:true})` 实际输出为准，SKILL 不维护第二份定义、不自行推导配对；新增预设无需改 SKILL」。
- **保留稳定选择原则**：受众与内容属性优先、数据密集优先可读性、正式场景避免过度装饰、整份 Deck 风格一致、不凭预设名猜效果。
- **推荐不是限制**：scene default 是首选建议、alternatives 不是白名单、`layouts`/`layoutPreferences` 是 advisory；任何合法版式可用，选非推荐版式不报错。
- **降级行为**：`check({styles:true})` 失败时不编造预设 ID/颜色 token/方向配对；可用已知合法预设（如 `consulting-navy`）临时 fallback 并明确告知动态指南不可用。
- 第 1.5 步改为消费命令输出里的「当前风格的 art directions」（字段形状示意用占位符，不写死具体配对）。
- 其余流程（outline / 逐页 / 资产 / check-create-render-review / 版式库 / apply / 评审）未改。

**验收**

| 检查项 | 结果 |
| --- | --- |
| 静态预设表 | 已删除（SKILL 中不再有过时六套清单/理由表） |
| 动态选型 | 明确要求先调用 `pptx_check({styles:true})` |
| scene | 使用 8 个 scene 的动态推荐（`business/finance/gov/tech/education/creative/health/print`） |
| artDirection | 使用当前风格实际生成的三个方向（引用命令输出，不写死配对） |
| 预设信息 | 不重复维护 PresetGuide |
| advisory | 明确 `layouts`/`layoutPreferences` 非白名单、非限制 |
| 降级 | 动态调用失败不虚构数据、给出 fallback 与告知要求 |
| 兼容性 | 仅 SKILL 文档改动；`npx tsc --noEmit`、全量测试 161 pass、`npm run verify` 通过；生成/检查/渲染流程未变 |
