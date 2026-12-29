# PPTX 风格系统 P2 实施设计（修订稿 · 已评审，P2-A 已解冻）

> 状态：**设计评审通过（O-P2-1..8 已拍板）；P2-A / P2-B / P2-C0 / P2-C / P2-D / P2-E 全部实现（§9–§14，C0 报告见 `docs/pptx-style-p2-c0-report.md`）；P2 当前阶段收尾完成，改动待评审/提交**
> P1 当前阶段已收尾并提交（`1266324`）；S5-B（宿主 skill 子文件加载验证）为外部待验证事项，不阻塞 P1/P2。
> 上游文档：`docs/pptx-style-optimization-plan.md`（v2 目标架构）、`docs/pptx-style-p1-design.md`（P1 设计 + 实施记录 + §7 P2 前置约束）

---

## 0. P2 的目标、基础与边界

### 0.1 P2 要解决什么

P1 解决「Agent 能不能理解并稳定选对风格」；P2 解决：

1. **受限覆盖**：在预设/模板风格上做字段级覆盖（`StyleOverride`），合并语义确定、可校验、可定位来源。
2. **来源可追踪**：知道最终风格从哪来、哪些层写了哪些字段、模板提取哪些是事实/推断/fallback（`StyleProvenance`，独立于 StyleSpec v1）。
3. **品牌保真**：从企业现有 `.pptx/.potx` 模板确定性提取风格（`styleFromTemplate`，两阶段 + 置信度 + 证据）。
4. **外部输入兼容**：GenOffice `DeckStyle` 经统一 Adapter 归一化，无法映射的字段显式 warning。
5. **样式复用闭环**：`StyleTemplate` 走宿主设置持久化，`create({style_template})` 可解析、可校验。

P2 最值得守住的三个原则：**兼容优先**（不改变 P0/P1 已有输入的渲染行为）、**来源诚实**（事实/推断/fallback 区分）、**统一管线**（所有输入归一成 StyleSpec 后整体校验）。

### 0.2 已落地基础（P0/P1 现状，P2 不重造）

| 已有能力 | 落点 |
| --- | --- |
| `StyleSpec v1`、`validateStyleSpec` / `parseStyleSpec` / `normalizeHex` / `chartSeriesColors` | `shared/style-spec.ts`（P2 不改 schema / 校验阈值 / validator） |
| `resolveStyle` 兼容适配（预设字符串 / `{preset, colors, font, scale, backgrounds, chart, brand}` / 完整 StyleSpec / style.md / JSON 字符串） | `shared/design.ts`（P2 拆统一 Adapter + Merge 管线，旧输入行为不回退） |
| Brand Kit（colors/fonts/logo/productImages） | `shared/brand.ts` |
| 字体唯一解析入口（exact/fallback/unknown、`available: 'unknown'`） | `shared/fonts.ts` |
| 10 套预设 + PresetGuide + 8 scene 推荐 + 3 方向 + `check({styles:true})` | `shared/styles.ts`、`preset-guides.ts`、`art-direction.ts`、`style-guide.ts` |
| 旧 6 预设视觉基线（48 哈希）、L1–L3 样板测试 | `tests/fixtures/preset-baseline.json`、`tests/preset-samples.test.mjs` |
| 主题读取（`parseTheme`、`pptx.read({what:'theme'})`） | `shared/read.ts` + engine 读路径 |
| 旧 Style Template IPC + `.styleskill.json` sidecar | `shared/ipc.ts`（P2 只读迁移 + deprecated） |
| `confidence` / `inferenceNotes` 占位字段 | `shared/style-spec.ts`（P2-C 才填语义） |

### 0.3 P2 冻结边界（不做）

- **不改** `StyleSpec v1` schema、校验阈值、hex/对比度/字号规则、`chartSeriesColors`，**不改 `validateStyleSpec` 实现**（`null`/清空语义只在 Override 合并层实现，最终仍走既有校验）。
- **不改** `fonts.ts` 解析映射与 `shared/layouts.ts` 任何版式几何/取色。
- **不改** 旧 6 预设视觉字段（48 组基线哈希继续全绿）；10 预设数据与 PresetGuide/artDirection 不改。
- **不做** OOXML 主题输出/Editor Theme 联动（T）、参数化/容器版式（P3）、`designLanguage`、TemplateGallery、StyleTemplate 管理 UI、S5-B。
- **不让** provenance 反向覆盖 spec，也**不让** provenance 缺失导致旧 `StyleTemplate` 无法读取（provenance 是可选附加信息，不是第二份 StyleSpec）。
- **不为了统一管线重写全部 `resolveStyle` 分支**：逐 Adapter 迁移、新旧路径并行对照、确认等价后再切换，最后删重复逻辑。

---

## 1. 数据关系总览

```
外部输入 / 内部来源
├─ builtin preset id / 中文名
├─ { preset, colors, font, scale, backgrounds, chart }        ← StyleOverride（受限覆盖，P2-A 现有键面）
├─ { preset, brand: BrandKit } + override.brand（归一为单一 Brand Kit 层）
├─ style.md 纯文本（只做取色校验，不参与设计）
├─ 完整 StyleSpec（带 palette / v，严格校验）
├─ StyleTemplate（宿主设置 { id, name, style, provenance? }，P2-D）
├─ 模板文件：style: { template: <ref> } → styleFromTemplate（P2-C，先 C0 spike）
└─ GenOffice DeckStyle → deckStyleAdapter（映射 + 显式 warning，P2-B）
        │
        ▼
  Style Input Adapters（识别规则互斥；输出 base / override / warnings / ignored / provenance 片段）
        │
        ▼
  Override Merge（字段级合并 + 字段来源记录 + 数组整体替换 + null 显式语义 + 未知键 warning）
        │
        ▼
  StyleSpec（v1 不变） + StyleProvenance（独立元数据）+ 字段级 origin（内部）
        │
        ▼
  validateStyleSpec（合并后整体重新校验；错误/警告可用 origin 定位到来源层）
        │
        ▼
  resolveFonts / presetColors / expandDeck / check / create
```

### 1.1 `ResolvedStyle`（兼容现有消费方）

```ts
interface ResolvedStyle {
  spec: StyleSpec | null
  preset: StylePreset | null        // 仅 builtin 来源时保留（现有消费方兼容）
  provenance: StyleProvenance       // 始终返回（无来源时为 {}）
  validation: StyleValidation       // 结构不变：{ errors, warnings }；Issue 新增可选 origin
  fonts: ResolvedFonts | null
  warnings: StyleIssueWithOrigin[]  // 兼容/未能映射字段
  notes: string[]
  markdown?: string
}
```

**provenance 与 validation 的兼容关系（冻结）**：

- `validation` 的 `{ errors, warnings }` 形状、path 语义、message 文案保持 P0/P1 兼容；不因 provenance 改变判定结果（provenance 不影响渲染/调色板/对比度计算）。
- `StyleIssue` 只增加**可选**字段 `origin?: { path: string; layer: string }`（由合并层在合并后统一标注：按 `path` 最长前缀匹配字段 origin；未命中则无 origin）。`validateStyleSpec` 本身不修改。
- 现有代码只读 `spec/preset/fonts/validation/notes` 的消费方不受影响；`ExpandedDeck` 追加 `provenance` 字段供诊断/notes 摘要使用。
- `provenance` 缺失（旧 `StyleTemplate`）时按空 provenance 处理，正常读取与生成。

---

## 2. `source` / `provenance`（O-P2-1 已拍板）

### 2.1 决策

- **P2 不改 `StyleSpec.source` 取值集合**（`'builtin' | 'derived' | 'brand' | 'custom'` 保留），语义定义为「最终风格的**主来源标签**」，不承担层追踪职责。
- `StyleProvenance` **独立于 StyleSpec**，不进入渲染、不参与校验取值、不能反向覆盖 spec。
- **存放**：`ResolvedStyle` 完整返回；`StyleTemplateV1` 可选持久化；`create`/`check` 只输出人类可读摘要；**不新增 deck sidecar 写入**。
- 旧 `StyleTemplate` 无 provenance 仍可读（字段可选）。

### 2.2 `StyleProvenance`（统一语义）

```ts
type ProvenanceBase =
  | { kind: 'preset'; id: string }
  | { kind: 'template'; templateRef: string }   // 模板提取；confidence 只在 extraction 里，不重复
  | { kind: 'spec'; id?: string }

interface StyleOverrideRecord {
  layer: 'style_override' | 'brand' | 'legacy' | 'deck_style' | 'style_template'
  /** 该层实际写入/清空的 spec 字段路径（如 palette.accent / font.title / backgrounds.cover） */
  paths: string[]
  /** 可读标签：brand 名称 / style_template id 等（可选） */
  label?: string
}

interface StyleIgnoredField {
  layer: string          // 所有 Adapter 共用（DeckStyle / legacy / override / template…）
  path: string
  reason: string
}

interface StyleProvenance {
  /** 最初的风格来源（唯一） */
  base?: ProvenanceBase
  /** 最终 spec 继承的内置预设 ID（模板提取 fallback 时 = fallbackPreset） */
  preset?: string
  /** 模板提取来源 ref：当且仅当 base.kind === 'template' 时存在且 === base.templateRef */
  template?: string
  brandKit?: string      // Brand Kit 名称（归一后只记一次）
  styleTemplate?: { id: string; name: string }
  overrides?: StyleOverrideRecord[]   // 按实际执行顺序
  extraction?: StyleExtractionEvidence // P2-C：字段级证据 + 字段级 confidence + 整体 confidence（唯一来源）
  ignored?: StyleIgnoredField[]
}
```

**语义约束（冻结）**：

1. `base` = 最初来源；`preset` = 最终继承的内置预设；`template` = 模板提取来源。若 `base.kind === 'template'`，`template` 必须等于 `base.templateRef`；不允许 `base.templateRef` 与 `template` 指不同模板。若模板提取使用了 fallback 预设，`preset = fallbackPresetId`，并在 `extraction.roles` 对应角色的 `fallbackPreset` 里记录。
2. `overrides` 记录**层顺序 + 每层实际写入/清空的字段路径**；与「字段最终来源（origin）」不是同一概念（见 §3.3）。
3. `ignored` 是**所有 Adapter 共用**结构（DeckStyle 未映射字段、override 未知键、legacy 不可用颜色等都可写这里，`layer` 标明来源）。
4. **模板置信度只有一个来源**：`extraction.confidence`（整体）+ `extraction.roles[*].confidence`（字段级）。provenance 其他位置不再独立计算/重复存放 confidence。
5. provenance 是解释记录，不是第二份 StyleSpec：消费方不得用 provenance 推导颜色/字体写回 spec。

**摘要格式（create/check notes）**：一行
`风格来源：预设 consulting-navy ← brand[Acme]: palette.accent, font.title ← style_override: palette.accent`（无覆盖时只写 `风格来源：预设 consulting-navy`；模板来源写 `模板 <ref>`）。

---

## 3. `StyleOverride`：字段级覆盖、来源记录与 null 语义

### 3.1 P2-A 覆盖键面（冻结）

P2-A **只冻结并实现 P0/P1 已接受的键**，保证旧输入零变化：

```ts
interface StyleOverride {
  preset?: string                       // 选择 base 预设（由 router 处理，不进合并）
  colors?: Partial<StylePalette>
  font?: { title?: string; body?: string }
  scale?: Partial<StyleScale>
  backgrounds?: Partial<Record<BackgroundRole, string | null>> | null
  chart?: { series: string[] } | null
  brand?: BrandKit                      // 由 Brand Kit 归一化层处理，不重复应用（见 §3.5）
}
```

- `radius` / `decor` / `layouts` 此前是**未知键（warning 并忽略）**；直接启用会改变旧输入输出，**不放进 P2-A**，留待后续阶段单独评审（O-P2-9）。
- 完整 `StyleSpec`（带 `palette` / `v`）继续走独立 `parseStyleSpec` 严格路径，不作为 StyleOverride 使用。

### 3.2 合并规则（规范，P2-A 实现）

| 类别 | 规则 |
| --- | --- |
| 普通对象（`colors`、`font`、`scale`、`backgrounds`、`chart`） | **字段级合并**：只覆盖提供的字段，其余保持上一层值；不整体替换对象 |
| 数组（`chart.series`） | **整体替换**，不按索引合并/拼接；`chart.series: []` → **error**（提供了非法空系列数组） |
| `backgrounds: null` | 清空全部显式背景角色，删除 `spec.backgrounds`，回到既有 fallback（cover/section/closing→`bg`，content→`bgContent`）。**不是**给每个角色写默认 HEX |
| `backgrounds.cover: null`（同理其它 role） | 只清除该角色；该角色回落到既有 fallback（cover/section/closing→`palette.bg`；content→`palette.bgContent`）；其余角色保留 |
| `chart: null` | 清空显式 `chart`（删除该字段），回到既有单 accent 回退行为；**与 `chart: { series: [] }`（error）不同** |
| 必填字段为 `null`（`colors.*`、`font`、`font.title/body`、`scale.*`、以及 `chart` 对象内 `series: null`） | **error `override.null-forbidden`**，不静默忽略、不回落默认 |
| 字段未提供（`undefined`） | 不覆盖 base，保持原值 |
| 未知字段 | **warning**（带输入 path，如 `boxes`、`colors.accent1`），不静默吞掉、不中断 |
| 合并后 | **完整重新执行 `validateStyleSpec`**（对比度/字号阶梯/版式名/图表可区分性）；禁止逐字段校验 |
| 不改 validator | 清空/删除在合并层完成；最终 spec 仍交给 P0 的 `validateStyleSpec`，不修改其代码/阈值 |

**现有行为保持**：`colors` 里的非法 hex → warning + 忽略（沿用旧行为与旧文案）；`backgrounds` 非法 hex → error；`chart.series` 非数组/空 → error；均保持 P0 既有 path 与行为。

### 3.3 字段级来源记录（内部，不混同 provenance.overrides）

```ts
interface StyleFieldOrigin {
  path: string    // spec 叶子路径：palette.accent / font.title / scale.h1 / backgrounds.cover / chart.series
  layer: string   // 'brand' | 'style_override' | 'style_template' | 'deck_style' | 'legacy'
}
```

- 合并器返回：`{ spec, changedPaths(本层写入路径), origins(累计 path→最后写入层), warnings, errors }`。
- `origins` 用于**把合并后校验错误定位到来源层**：合并后跑 `validateStyleSpec`，对每条 Issue 用 `origins` 做最长前缀匹配（如 `chart.series[1]` 命中 `chart.series`），写入 `issue.origin = { path, layer }`；`path/message` 保持原样。
- `provenance.overrides[].paths` 记录各层实际写入/清空的路径列表（层顺序）；`origins` 是内部字段来源表（回答“这个字段最后由哪层提供”），两者分开实现、不互相替代。
- 合并不修改传入的 base 对象（纯函数、新对象）；同输入同输出（确定性）。

### 3.4 优先级与 Brand Kit 归一化（O-P2-2 已拍板）

低 → 高（显式覆盖最高，保持 P0/P1 现有行为与 `shared/brand.ts` 注释一致）：

1. 内置 preset
2. `StyleTemplate`（P2-D 接入）
3. Brand Kit
4. 显式 `StyleOverride`

- **Brand Kit 统一归一化、只应用一次**：顶层 `brand` 与 `override.brand`（若同时存在）先经 `mergeBrandKits()` 归一成**一个** `BrandKit` 输入（colors/fonts 字段级合并、标量以更具体来源为准；顺序固定，不依赖 Adapter 调用顺序），作为单一 `layer: 'brand'` 应用，`provenance.brandKit` 只记一次、`provenance.overrides` 只有一条 brand 记录。
- 既有行为保持：`brand` 名/颜色/字体对 spec 的影响与 P0 一致；品牌说明 notes 行保持原格式。

### 3.5 实现落点与对现有代码的影响

- 新增 `shared/style-provenance.ts`（类型、空值、摘要格式化、错误 origin 标注帮助）。
- 新增 `shared/style-override.ts`（`applyOverride` / `applyStyleLayers` / `mergeBrandKits` / `brandOverrideOf`）。
- `shared/design.ts` 的 object 适配分支改为调用合并核心（brand 一层 + style_override 一层），**不改变 P0/P1 输入的可观察行为**；新增 `provenance` 输出与 notes 摘要；`ExpandedDeck` 追加 `provenance`。
- `shared/style-spec.ts` **不改**。

### 3.6 P2-A 验收（黄金输入 + 回归门槛）

| 测试组 | 验收内容 |
| --- | --- |
| **Legacy** | 旧预设字符串、`{preset, colors}`、Brand Kit、style.md、JSON 字符串行为不变（含 warning 文案/path、`+custom` id、notes 字体解析） |
| **Merge** | 对象递归字段级合并（colors/font/scale/backgrounds/chart）；数组整体替换；不修改 base 对象 |
| **Null** | `backgrounds: null` / `backgrounds.role: null` / `chart: null` 清空并回落；`chart:{series:[]}` error；必填字段 null → `override.null-forbidden` error |
| **Priority** | `preset → style_template → Brand Kit → 显式 Override` 顺序；Brand Kit 归一化只应用一次（brandKit 记录一次） |
| **Provenance** | `base/preset/template/overrides/ignored` 语义；每层 paths、字段 origin 最终来源；执行顺序确定；provenance 缺失（旧模板）读取正常 |
| **Validation** | 合并后整体校验；错误 path 定位到字段且 `origin.layer` 指出来源层（如 `palette.ink` 来自 `style_override`） |
| **Determinism** | 相同输入 → 相同 spec / provenance / warnings / origins |
| **回归门槛** | 旧 6 预设 48 组基线哈希全绿；P1 全部测试（161 项）继续全绿；**不允许修改旧基线消除差异**；新语义用新增测试单独验证 |

---

## 4. `styleFromTemplate`：两阶段提取、C0 spike 与置信度（O-P2-4 / O-P2-7）

### 4.1 入口与分工（已拍板）

- 入口：`style: { template: "<ref>" }`（`create` / `check` 可用）。
- `templateRef` = 文档结构来源（母版/版式复制）；`style.template` = 视觉规范来源（提取 StyleSpec）。两者同时存在时**必须 notes 明确告知**「视觉风格提取自 X、文档结构来自 Y」。
- `templateRef` copy 模式若不支持重新应用提取风格 → **明确 warning**（不静默忽略）；`style_template` 在 copy 模式同样按 warning 处理（§6.3）。
- 提取是 `source: 'derived'`；最终必须通过 `validateStyleSpec`。

### 4.2 P2-C0：模板提取可行性 Spike（新增阶段，P2-C 前置）

P2-C 的工作量明显高于其他阶段，**先做 spike 用 3 个代表性模板验证现有读取能力能否拿到关键证据**，再冻结第一版提取范围：

1. 准备 3 个模板：浅色商务（主题 + 母版背景 + 常规形状/文本）、深色/品牌覆盖模板（实际色偏离 accent1）、简版/少主题覆盖模板（大量默认值）。
2. 用现有 `openPptx` / `parseTheme` / slide/master/layout 读取能力，逐项验证能否可靠获取：
   - theme 颜色（`clrScheme`）与 major/minor 字体；
   - master / layout / slide 的明确背景（继承关系、solid fill）；
   - 普通 shape 的明确 fill（以及 stroke 是否可得）；
   - 文本 run 的明确字体、字号、颜色（含 theme 色引用能否解析为实际色）。
3. 输出 C0 结论：**第一版支持范围**、已知 unsupported 项（透明度/渐变/复杂图表色/装饰推断）、fixture 模板清单与提取证据样例。
4. 只有 C0 验证通过后，才冻结 P2-C 的详细实现范围。

> **C0 结果（已完成，见 §11 与 `docs/pptx-style-p2-c0-report.md`）**：现有读取层足够支撑第一版范围；3 个 fixture（`light-corporate` / `dark-brand` / `minimal-sparse`）由 `benchmarks/style-extract-spike.mjs` 确定性生成；第一版支持范围已按 C0 实测冻结（theme 颜色/字体、明确背景含继承与归属、solid fill/stroke、文本 run 字体/字号/颜色），渐变/图表/表格/装饰推断/版式映射等记 unsupported。

### 4.3 第一版提取支持范围（C0 后冻结，暂定）

**支持**：

1. Theme 颜色与字体（major/minor）；
2. master / layout / slide 的**明确**背景（solid fill；不含渐变/图片背景，遇到记录 unsupported）；
3. 普通 shape 的**明确** fill；
4. 文本 run 的**明确**字体、字号、颜色（theme 色引用按现有解析能力解析，解析不了记 unsupported）。

**暂不支持（记录 warning / `extraction.unsupported`，不承诺完整识别）**：复杂透明度、渐变填充、复杂图表系列配色、图片背景、装饰形状语义推断、模板版式名到我们 25 版式的硬映射（`layouts` 用 fallback 预设建议并在 notes 说明）。

### 4.4 置信度规则（字段级 + 整体，唯一来源）

- **字段级 confidence**（`extraction.roles[role].confidence`、`extraction.fonts[role].confidence`）：
  - `high`：来自单一明确来源的直接提取（例如唯一 master 背景 solid fill；theme major/minor 字体直接可用；正文主文本色样本占比高且对内容背景对比 ≥ 4.5）。
  - `medium`：有明确证据但需推断/聚合（例如 accent 来自重复出现的 shape fill 高占比、或 `accent1` 与实际使用一致；`bg` 来自封面/章节页背景；`muted` 来自次级文本频次）。
  - `low` / fallback：证据不足或冲突 → **用可信预设 fallback 填空，`source: 'fallback'` + `fallbackPreset`**，不伪装为提取值。
  - `accent1` 存在**不自动**等于 accent high：必须综合使用频次、用途（fill/text）、与背景关系判定；`dk1` 不自动等于 `bg`；`lt1` 不自动等于 `bgContent`。
- **整体 confidence**（`extraction.confidence`）= 由**关键角色**（`bgContent`、`inkOnLight`、`accent`、`bg`）的字段级置信度取最低值（映射 high=3/medium=2/low=1，取 min），规则固定、可测试；provenance 中**不再**另算一套 confidence。
- **推断说明**：`inferenceNotes` 每条对应一个角色/属性，写明直接提取 / 推断 / fallback 及证据（如 `palette.accent: inferred from repeated shape colors (x12)`、`palette.card: fallback to corporate-light (no repeated surface color)`）。
- **fallback 选择**确定性（按提取底色明暗 + 主题方向固定规则），并在 provenance 记录 fallback 来源（`base.kind='template'` + `preset=fallbackPreset` + 字段级 `fallbackPreset`）。

### 4.5 低对比处理（O-P2-4 已拍板）

- 模板提取目标是**保真**，不是替用户重设计品牌：最终 `validateStyleSpec` 不通过 → **默认报错**，错误给出角色、实际颜色、背景色与阈值，并允许用户显式覆盖（StyleOverride）。
- **不自动调色、不静默替换品牌色**；也不自动改用 fallback 掩盖低对比（fallback 只用于“无法确定”的字段，不用于“确定但低对比”的字段）。

### 4.6 测试

C0 后确定 fixture 集合；测试覆盖：直接提取/推断/fallback 三类 role source 正确、`inferenceNotes` 完整、整体 confidence 规则、确定性、低对比模板报错不静默修、`style:{template}` 端到端 + notes 说明来源、与 `templateRef` 并用规则。

---

## 5. `DeckStyle Adapter`（O-P2-6 已拍板）

### 5.1 绑定映射（冻结）

| DeckStyle 字段 | P2 处理 | 说明 |
| --- | --- | --- |
| `colors.background` | `palette.bgContent` | 通用内容背景 |
| `colors.accent1` | `palette.accent` | 主强调色 |
| `colors.accent2..6` | ignored + warning | 不擅自假设是图表系列色 |
| `colors.ink` | `palette.ink` | 通用墨色 |
| `colors.text` | 按**目标内容背景明暗**映射：浅底 → `palette.inkOnLight`；深底 → `palette.ink`（深底文字槽）**并同步 `palette.inkOnLight`**（内容页实际消费槽，保证内容页可读且校验可过） | 实际映射路径写入 compatibility/notes 与 provenance；不盲目映射浅底槽 |
| `colors.muted` | 同上按内容背景明暗：浅 → `palette.mutedOnLight`；深 → `palette.muted`（深底 muted 槽）**并同步 `palette.mutedOnLight`** | 同上，记录实际映射 |
| `colors.surface` / `colors.card` | `palette.card` | 卡片背景 |
| `colors.border` | `palette.border` | 边框 |
| `fonts.title` / `fonts.body` | `font.title` / `font.body` | 走既有字体解析 |
| `backgrounds.*` | 对应 `backgrounds` 角色 | 逐角色校验 |
| `fonts.latin` | ignored + warning | P2 不改字体系统（不做 latin/cjk 拆分） |
| `text.*` | ignored + warning | 不支持的复杂排版属性 |
| `boxes.*` | ignored + warning | 不支持的容器样式 |
| `language` | ignored + warning | 不引入长文风格源 |
| 未知顶层键 | ignored + warning | 逐键记录到 `provenance.ignored` |

- `colors.text` / `colors.muted` 的目标背景判定：取合并后的内容背景（`colors.background` 映射值或 base 预设的 `palette.bgContent`），按相对亮度阈值判定深浅；在 warning/notes 中记录实际映射（如 `colors.text → palette.inkOnLight (content bg #FFFFFF is light)`）。
- warnings 输出格式（进入 check/create notes）：
  `DeckStyle compatibility: colors.background → palette.bgContent; colors.text → palette.inkOnLight; colors.accent2 → ignored (unsupported); boxes.card → ignored (unsupported)`
  同时写 `provenance.ignored`（所有 Adapter 共用结构）。

### 5.2 输入识别规则（严格，已拍板）

按顺序互斥判定，**不能仅凭“有 colors”就判为 DeckStyle**：

1. 含 `palette`（或 `v`）→ 完整 StyleSpec 路径（`parseStyleSpec`）。
2. 含 `preset`（或 `name`）→ 现有 StyleOverride / legacy 兼容路径（保持 P0/P1 行为）。
3. 无 `preset` / `palette`，且存在**明确的 DeckStyle 专属字段**之一 → DeckStyle Adapter：
   - 顶层：`boxes`、`text`、`language`、`fonts`（复数；legacy 用单数 `font`）；
   - `colors` 内：`background`、`accent1`..`accent6`、`surface`；
   - `fonts` 内：`latin`。
4. 仅有 legacy 键（如 `colors.accent`、`colors.bg`、`colors.ink`、`fonts.title`）→ 继续走原有 legacy 兼容路径。
5. 其他/空对象 → 既有 fallback（未知预设等规则不变）。

### 5.3 Adapter 链迁移方式（防回归）

- 先定义统一 `StyleInputAdapter` 接口与注册表（`matches/adapt` → `{ override?, spec?, warnings, ignored, provenance }`）。
- **逐个迁移**现有分支：`styleSpec`、`styleOverride`（含 legacy）、`styleMdText`、`styleTemplate`（P2-D）、`templateStyle`（P2-C）、`deckStyle`（P2-B）。
- 迁移期**新旧路径并行对照**：保留旧实现输出作为兼容基线，对确认等价的输入（P0/P1 黄金输入）新旧输出深度比较一致后才切换；最后删除重复分支。
- **不在 P2-B 一次性重写全部 `resolveStyle`**。

### 5.4 测试

- 识别规则矩阵：`{palette}`→spec；`{preset}`→override/legacy；含 `boxes`/`language`/`accent2`/`fonts.latin` 无 preset → DeckStyle；`{colors:{accent}}` 仍走 legacy；不误判。
- 映射矩阵：逐字段断言映射 + `colors.text/muted` 随背景明暗切换（浅底/深底两例）；unsupported 字段逐条 warning + `provenance.ignored`；notes 快照。
- legacy 回归全部通过。

---

## 6. `StyleTemplate` 宿主设置闭环（O-P2-5 / O-P2-8 已拍板）

### 6.1 数据模型

```ts
interface StyleTemplateV1 {
  id: string
  name: string
  style: StyleSpec              // 保存时 validateStyleSpec，非法拒绝
  provenance?: StyleProvenance  // 可选；缺失不影响读取
  version: 1
  createdAt?: string
  updatedAt?: string
}
```

### 6.2 持久化与迁移

- 存储：插件宿主设置（`PluginScope.settings` / `settings-store` 的宿主 `<pluginId>/settings.json`），键 `styleTemplates`；**不用 localStorage 伪装跨 profile 持久化**。
- **P2 只做**：宿主设置读写、保存/读取校验、`create/check` 使用、旧数据兼容读取。**不做**设置页/模板选择器/预览画廊 UI（O-P2-5）。
- **旧链路只读迁移（O-P2-8）**：现有 `ipc.ts` 的 `saveStyleTemplate/listStyleTemplates/loadStyleTemplate`（userData/style-templates）与 `.styleskill.json` sidecar：
  - 可解析为 `StyleSpec`/`StyleOverride` JSON → 转换导入并给 warning/notes；
  - 纯文本 style.md（不可解析/非完整 StyleSpec）→ **保留原文件**，不伪装成 StyleSpec，提示用户重新选择/保存；
  - **不删除旧文件**；旧 IPC 标记 deprecated，新写入只走宿主设置。
- 边界：模板 ≤50 条、单条 <32KB；非法模板不保存；已存但后续不合法的模板解析时报错（不静默回退）。

### 6.3 解析与优先级

- 接口：`pptx.create({ style_template: "company-default" })` 与 `check({ style_template })` 预检；按 `id` 精确匹配，其次 `name`（大小写不敏感）；重名歧义报错列出候选。
- 优先级（低 → 高，与 O-P2-2 一致）：`builtin preset → style_template → Brand Kit → 显式 StyleOverride`（显式最高）。
- 与 `style` 同时传：接口文档 + notes 写清覆盖关系；`provenance.styleTemplate = { id, name }`、`overrides` 记录 `style_template` 层与显式层。
- 与 `templateRef` 并用：`templateRef` 决定文档结构；copy 模式下 `style_template` / 提取风格不支持时明确 warning（不静默忽略），`create` 的 copy 分支需相应放行/warn 参数。

### 6.4 测试

保存-读取-create 端到端；非法保存拒绝；未知/重名模板报错；优先级矩阵；provenance 含 styleTemplate/overrides；宿主设置路径（无 localStorage）；旧 IPC/sidecar 可解析/不可解析/缺失迁移；`check({style_template})` 预检。

---

## 7. 拆分实施（含 P2-C0）

| 阶段 | 内容 | 依赖 | 验收 |
| --- | --- | --- | --- |
| **P2-A provenance + Override 核心** | `style-provenance.ts` / `style-override.ts`；`applyOverride` / `applyStyleLayers` / `mergeBrandKits`；`resolveStyle` 接入（旧输入行为不变）；provenance + 字段 origin + 校验错误定位；notes 摘要 | O-P2-1/2/3 已拍板 | §3.6 黄金输入全过；48 基线 + P1 161 测试全绿；不改 `style-spec.ts` / 旧基线 | **已完成（§9）** |
| **P2-B Adapter 链 + DeckStyle** | `StyleInputAdapter` 接口与注册表；逐 Adapter 迁移（新旧并行对照）；`deckStyleAdapter`（映射表/识别规则/warnings/ignored） | P2-A | §5.4 测试；legacy 回归全绿；不一次性重写 | **已完成（§10）** |
| **P2-C0 模板提取可行性 Spike** | 3 个代表性模板验证现有读取能力（theme/背景继承/shape fill/text run 字体字号颜色）；输出支持范围与 unsupported 清单，冻结第一版范围 | 无（可与 A/B 并行探索，但结论先于 C） | C0 报告：能力矩阵、fixture 模板、证据样例、冻结的支持/不支持清单 | **已完成（§11）** |
| **P2-C styleFromTemplate** | 按 C0 冻结范围实现两阶段提取（直接提取 + 角色推断）；证据/字段置信度/整体置信度/fallback 规则；`style: { template }` 入口；`inferenceNotes`；notes 来源说明 | P2-A + C0 | §4.6 测试；低对比报错不静默修；确定性；端到端 | **已完成（§12）** |
| **P2-D StyleTemplate 宿主设置闭环** | `StyleTemplateV1` 读写校验；宿主设置迁移；`create/check({style_template})`；旧 IPC/sidecar 只读迁移；命令 schema 更新 | P2-A/B | §6.4 测试；`verify` + 全量测试 | **已完成（§13）** |
| **P2-E 集成收尾** | notes 摘要（provenance/提取证据/DeckStyle warnings）；SKILL/文档同步；完整回归与视觉基线复核 | A–D | 48 基线 + P1 测试 + P2 测试全绿；`tsc`/`verify`/page build 通过 | **已完成（§14）** |

**顺序：P2-A（优先开工）→ P2-B → P2-C0 → P2-C → P2-D → P2-E。**
每阶段独立提交、独立测试；统一门禁：`npx tsc --noEmit` · `node --test packages/pptx/tests/*.test.mjs` · `npm run verify`（改 page/shared 构建入口时加 `node scripts/build.mjs --page-only`）。

---

## 8. 拍板记录与遗留问题

### 8.1 O-P2-1..8 最终决策（已定）

| # | 议题 | 最终决策 |
| --- | --- | --- |
| O-P2-1 | provenance | 独立 `StyleProvenance` 不进 StyleSpec/渲染；`ResolvedStyle` 返回、`StyleTemplate` 可选持久化；create/check 只输出可读摘要；不新增 deck sidecar。provenance 是解释记录，不是第二份 StyleSpec；不能反向覆盖 spec；缺失不影响旧 StyleTemplate 读取 |
| O-P2-2 | 优先级 | 保持现有：`preset → StyleTemplate → Brand Kit → 显式 StyleOverride`（显式最高）；Brand Kit 统一归一、只应用一次、provenance 只记一次 |
| O-P2-3 | null 语义 | 按 §3.2：可选字段 `null` 清空并回落 fallback（`backgrounds: null`/`backgrounds.role: null`/`chart: null`）；`chart: {series: []}` 是非法 error；必填字段 `null` → `override.null-forbidden` error；字段未提供不覆盖；清空在 Override 层实现，不改 P0 validator |
| O-P2-4 | 低对比模板 | 默认报错并给角色/实际颜色/背景/阈值与覆盖建议；不自动调色、不静默替换品牌色、不用 fallback 掩盖确定但低对比的字段 |
| O-P2-5 | StyleTemplate UI | P2 只做 API + 宿主设置读写/校验/迁移；设置页/选择器/画廊延后 |
| O-P2-6 | DeckStyle | 按 §5.1 固定映射（`colors.background→bgContent`、`accent1→accent`、`accent2..6` ignored+warning、`colors.text/muted` 按内容背景明暗映射对应槽并记录映射路径等）；按 §5.2 严格识别规则，不因有 `colors` 就判 DeckStyle |
| O-P2-7 | 模板提取入口 | 沿用 `style: { template: ref }`；`templateRef` = 结构来源、`style.template` = 视觉来源，并用时 notes 说明；copy 模式不支持则 warning 不静默 |
| O-P2-8 | 旧 IPC/sidecar | 只读迁移、deprecated、不删除旧文件；不可解析保留原文件并提示，不把纯文本 style.md 伪装成 StyleSpec |

### 8.2 补充修订（已并入本稿）

1. **字段级来源记录**：内部 `StyleFieldOrigin`（path→layer）用于校验错误定位与“最终字段来源”；与 `provenance.overrides[].paths`（各层写入路径）分开（§3.3）。
2. **provenance 语义统一**：`base` 唯一最初来源；`template` 与 `base.templateRef` 一致；`preset` = 最终继承预设（含 fallback）；`ignored` 全 Adapter 共用；模板 confidence 只在 `extraction` 中（§2.2）。
3. **置信度拆分**：字段级 confidence + 整体 confidence（关键角色取 min）+ 规则化判定，provenance 不重复计算（§4.4）。
4. **P2-C0 spike**：先验证 3 个模板的读取能力，再冻结第一版提取范围（§4.2/§4.3）。
5. **Adapter 渐进迁移**：保留旧行为测试基线、逐 Adapter 迁移、新旧并行对照、等价后切换、最后删重复（§5.3）。
6. **ResolvedStyle 兼容**：`validation` 结构/语义不变，Issue 仅新增可选 `origin`；provenance 始终返回但不参与渲染；`ExpandedDeck` 追加 `provenance`（§1.1）。

### 8.3 遗留问题（后续阶段评审）

| # | 问题 | 建议 | 时点 |
| --- | --- | --- | --- |
| O-P2-9 | `StyleOverride` 是否开放 `radius` / `decor` / `layouts` 覆盖（P0/P1 它们是未知键被忽略，直接启用会改变旧输入输出） | 留到 P2-B/后续单独评审；P2-A 键面保持现状 | P2-B 前 |
| O-P2-10 | C0 报告中若发现现有读取层缺少关键证据（如主题色引用解析/背景继承），是否需要补充读取能力及范围 | 以 C0 能力矩阵决定；不足则缩小第一版支持范围并记 unsupported，不阻塞 P2-A/B | P2-C0 后 |

**下一步**：P2-A 已解冻，按 §3 与 §3.6 开工；P2-C 必须等 C0 验证后再冻结详细提取范围。


---

## 9. P2-A 实施记录（已完成，待评审/提交）

**落点文件**

- 新增 `src/shared/style-provenance.ts`：`StyleProvenance` / `ProvenanceBase` / `StyleOverrideRecord` / `StyleIgnoredField` / `StyleFieldOrigin` / `StyleIssueWithOrigin`；`originForPath` / `withOrigins` / `formatProvenanceSummary` / `emptyProvenance`。
- 新增 `src/shared/style-override.ts`：`StyleOverride`、`applyOverride`、`applyStyleLayers`、`mergeBrandKits`、`brandOverrideOf`。
- 修改 `src/shared/design.ts`：object 适配分支改为「Brand Kit 归一化单层 + 显式 override 层」经 `applyStyleLayers` 合并；`StyleResolution`/`ExpandedDeck` 增加 `provenance`；校验 Issue 带 `origin`；notes 追加 `风格来源：…` 摘要。preset 字符串 / 完整 StyleSpec / style.md / JSON 路径保持原语义并补 provenance。
- **未改** `shared/style-spec.ts`（validator/阈值/schema 零改动）、`fonts.ts`、`layouts.ts`、预设数据/PresetGuide/artDirection/SKILL。
- 新增 `tests/style-override.test.mjs`（11 个用例），加入 `package.json` test 脚本。

**实现要点对拍设计**

- 合并：colors/font/scale/backgrounds/chart 字段级；`chart.series` 数组整体替换；纯函数不改 base（测试断言预设对象未被修改）。
- null：`backgrounds: null` 删除 `backgrounds` 回落既有 fallback；`backgrounds.role: null` 只清该角色（content→`bgContent`，其余→`bg`）；`chart: null` 删除 `chart` 回退单 accent；`chart:{series:[]}` → error；必填字段 `null` → `override.null-forbidden`（带 origin）。
- 优先级与归一：`preset → style_template → Brand Kit → 显式 Override`（用 `applyStyleLayers` 多层测试验证）；`mergeBrandKits` 把多来源 Brand Kit 归一为一个（colors/fonts 字段级、标量后者优先），单层应用、`provenance.brandKit` 只记一次。
- provenance：`base` 唯一最初来源；`overrides` 记录层顺序与各层实际写入/清空路径；`ignored` 所有 Adapter 共用（未知键、不可用颜色、非法品牌等）；`origins` 内部保留字段最终来源，最长前缀匹配用于校验错误 `origin` 标注（如 `palette.ink` 来自 `style_override`/`brand`，`chart.series[1]` 匹配 `chart.series`）。
- ResolvedStyle 兼容：`validation` 形状/判定不变，Issue 仅新增可选 `origin`；`provenance` 始终返回（缺省 `{}`）；provenance 不进入 spec、不参与渲染。

**验收结果**

| 项 | 结果 |
| --- | --- |
| 旧预设基线 | `preset-baseline.json` 48 组哈希全绿（styles/preset-samples 测试包含） |
| P1 回归 | 既有测试全部通过（全量 172 pass，其中新增 P2-A 11 项） |
| P2-A 黄金输入 | Legacy / Merge / Null / Priority / Provenance / Validation / Determinism / engine notes 全部通过 |
| 工程门禁 | `npx tsc --noEmit`、`node --test` 全量 21 个测试文件、`npm run verify`、`build --page-only` 全部通过 |

**下一步**：等待 P2-A 评审/提交确认；随后按序推进 P2-B（Adapter 链 + DeckStyle，逐 Adapter 迁移 + 新旧并行对照）与 P2-C0（3 个模板的读取能力 spike）。


---

## 10. P2-B 实施记录（已完成，待评审/提交）

**落点文件**

- 新增 `src/shared/style-adapters.ts`：
  - 严格识别：`isDeckStyleInput` / `classifyStyleInput` / `adaptStyleInput`（规则顺序：spec → override → deck-style → legacy override；字符串：预设名 → JSON 对象递归 → style.md 纯文本；数组/JSON 非对象 → invalid 沿用旧错误文案）。
  - `StyleInputAdapter` 统一接口 + `STYLE_INPUT_ADAPTERS` 注册表（顺序 `style-spec → deck-style → style-override → style-md`），新 Adapter 可沿用同一接口接入。
  - `adaptDeckStyle(obj, base)`：§5.1 映射表实现（background→bgContent、accent1→accent、accent2..6 ignored、ink→ink、surface/card→card、border→border、text/muted 按内容背景明暗选槽、fonts.title/body→font、fonts.latin/boxes/text/language/未知键 ignored）；非法色值 → ignored (invalid color) + 记录；返回 `{ override, compatibility, ignored }`。
  - DeckStyle 专属键判定：顶层 `boxes/text/language/fonts`（复数）、colors `background/accent1..6/surface`、fonts `latin`；带 `preset/name` 或仅有 legacy 键（`colors.accent` 等）不走 DeckStyle。
- 修改 `src/shared/design.ts`：`resolveStyle` 改为消费 `adaptStyleInput`（spec / override / deck-style / preset / markdown / invalid 分支），override 与 deck-style 共用 `resolveOverrideAdapted`（Brand Kit 归一化层 + 显式层，层名分别 `style_override` / `deck_style`）；DeckStyle compatibility 摘要进入 notes；provenance 记录 `deck_style` overrides + ignored。**未改** `style-spec.ts`、`fonts.ts`、`layouts.ts`、预设数据、其他旧行为。
- 新增 `tests/style-adapters.test.mjs`（7 用例）：
  1. 识别规则矩阵（不因有 `colors` 误判；`colors.text` 单独仍走 legacy；带 `preset` 的混合对象不走 DeckStyle；`fonts` 复数走 DeckStyle）；
  2. DeckStyle 浅底映射 + compatibility 摘要 + provenance overrides/ignored；
  3. DeckStyle 深底：`colors.text/muted` 走深底槽并同步内容页槽，校验通过、路径记录；
  4. 非法色值/未知字段 ignored + warning（不静默丢）；
  5. Adapter 注册表统一接口与优先级、registry 与统一入口等价；
  6. Legacy 并行对照：`{preset,colors,...}`/Brand Kit 与 `applyStyleLayers` 参考结果逐字段等价；完整 StyleSpec / 预设字符串 / JSON / style.md 分流不变；
  7. 带 preset 混合对象与纯 legacy `colors.text` 保持旧 warning 行为。

**验收结果**

| 项 | 结果 |
| --- | --- |
| 旧预设基线 | 48 组哈希全绿 |
| P1/P2-A 回归 | 既有测试全部通过（全量 179 pass，其中新增 P2-B 7 项） |
| 工程门禁 | `npx tsc --noEmit`、`node --test` 全量 22 个测试文件、`npm run verify`、`build --page-only` 全部通过 |

**下一步**：等待 P2-A + P2-B 评审/提交确认；随后 P2-C0（3 个代表模板的读取能力 spike，输出能力矩阵与第一版支持/不支持范围），再据 C0 结论冻结 P2-C。


---

## 11. P2-C0 实施记录（Spike 已完成，P2-C 范围冻结）

- 新增 `packages/pptx/benchmarks/style-extract-spike.mjs`：在内存中生成 3 个代表模板并逐项探测现有读取能力，输出 `benchmarks/.render/style-extract/c0-evidence.json`（gitignore）。
- 报告：`docs/pptx-style-p2-c0-report.md`（fixture 定义、能力矩阵、实测证据、第一版支持/不支持清单、置信度/fallback 校准规则、P2-C 测试重点）。
- `tests/harness.mjs`：`vendorOps()` 增加导出 `parseTheme` / `readThemeScheme` / `themePalette`（供 C0 与 P2-C 测试复用同一读取层）。
- **结论**：现有读取层足够；第一版支持 theme 颜色/字体、明确背景（含继承与归属）、solid fill/stroke、文本 run 字体/字号/颜色（含 theme 色引用与 lumMod/lumOff 解析后的最终 HEX）；渐变（虽可读但不消费）、图表/表格/图片样式、装饰/圆角/版式映射等记 unsupported；`dark-brand`（theme accent1 红 vs 实际形状琥珀色）与 `minimal-sparse`（零填充证据）验证了「实际使用证据优先 / 缺失走 fallback」的必要性。
- **P2-C 可开工**（范围已冻结，见报告 §4/§5）。


---

## 12. P2-C 实施记录（已完成，待评审/提交）

**落点文件**

- 新增 `src/shared/style-extract.ts`（纯函数）：`StyleExtractionEvidence` / `TemplateExtractionRecord` / `ExtractedField` / `ExtractedStyle` 类型 + `extractStyleFromEvidence(evidence, {templateRef})` 两阶段推断（不依赖 vendor 运行时，可单测）。
- 新增 `src/shared/style-extract-collect.ts`（读取层证据收集，C0 冻结范围）：theme（`parseTheme`）、slide 生效背景 + `<p:bg>` 归属（slide/layout/master）、shape solid fill/stroke、文本 run 字体/字号/颜色；alpha 颜色只计数、渐变/图表/表格/图片/其他填充只记 unsupported。
- 新增 `src/engine/style-template.ts`：`resolveTemplateStyleInput(styleInput, readBytes)` 把 `style: { template: "<ref>" }` 预处理成内部 marker `{ $templateStyle: payload }`（JSON 可序列化，页面侧同步 `runCheck` 可直接消费）；读不到/解析失败抛 `command.invalid`。
- `src/shared/style-adapters.ts`：新增 `kind: 'template' | 'template-ref'`（`TEMPLATE_STYLE_MARKER` / `TemplateStylePayload`）；marker → template 分支、未解析 `{template}` → template-ref（同步入口给出明确错误）。
- `src/shared/design.ts`：`resolveTemplateAdapted`（provenance `base.kind='template'`、`template`、`preset=fallbackPreset`、`extraction=record`；校验 issue 标注 `origin.layer='template'`；notes 追加 `模板风格提取：…` + `模板提取证据：…`）。
- `src/engine/index.ts`：`check` / `create` / `assets` 入口预处理 `style`；`create` 的 `templateRef` copy 分支允许 `style` / `style_template` 并给出明确 warning notes（不再静默忽略/直接拒绝），`pages/slides/content/theme/size` 仍拒绝。
- `src/shared/style-provenance.ts`：`extraction` 类型绑定 `TemplateExtractionRecord`。
- 新增 `tests/style-extract.test.mjs`（6 用例）；`tests/harness.mjs` vendorOps 增加 `collectTemplateEvidence` / `extractStyleFromEvidence` 导出（与引擎同源）。

**关键推断规则（与 C0 报告 §4.3 对齐）**

- `bgContent`：slide 生效背景众数；平局优先出现在非首页（内容页）的颜色 → `dark-brand` 取 `#FFFFFF` 而非封面深色；`bg` 取首张 slide 生效背景。
- `accent`：只看实际使用证据（fill 权重 2 + text×1，非中性色，排除 bg/bgContent/ink/inkOnLight），需 ≥2 次使用（fill≥1 或 text≥2）；与 `theme.accent1` 一致 → high，否则 medium；证据不足 → fallback 预设值（`theme.accent1` 仅作候选记录在 note/inferenceNotes）。
- `inkOnLight`：最高频文本色（保真优先，低对比也保留原值，交给 `validateStyleSpec` 报错；不自动改色、不 fallback 掩盖）。
- `ink`/`mutedOnLight`/`muted`：按对目标背景对比筛选；`muted` 优先低彩度灰；无证据走 fallback（fallback 文本色仅在 fallback 来源时按背景明暗保证可读）。
- `card`：低彩度且接近内容背景的重复表面 fill；`border`：solid stroke 众数；`accentSoft`：从提取到的 accent 派生浅色（derived；accent 为 fallback 时跟 fallback 预设）；`onAccent`：优先观察到的高可读（≥4.5）文本色 → 黑白对比规则（≥4.5）→ 低对比兜底。
- 字体：实际 run 字体频次优先（body=最高频；title=theme majorFont 若在实际文本中出现，否则次高频 observed，否则同 body），theme 字体仅交叉验证/缺省。
- 字号：保守聚类（body=众数，caption<h2 区间，h1>1.6×body，cover=max，number≥h2），不清晰/不满足阶梯 → fallback 预设 scale（不 clamp）。
- 整体 `confidence` = 关键角色（bgContent/inkOnLight/accent/bg）字段级置信度取 min；`provenance.extraction` 为唯一存放处。
- `chart.series`：仅当 fallback 预设自带 chart 且对提取的内容背景通过校验时带上，否则省略并记说明。
- 低对比模板：`light-corporate` 文本色改 `#FFFFFF` 的构造用例验证 → `palette.inkOnLight` 保留 `#FFFFFF`，validation error 报对比度；引擎 `create` 直接拒绝 `风格校验失败…palette.inkOnLight`。

**验收结果**

| 项 | 结果 |
| --- | --- |
| C0 fixtures | `light-corporate`：accent=`#2563EB`（非 theme `#C43E1C`）、card/border/fonts/scale 聚类、confidence medium；`dark-brand`：accent=`#FFB000`（非 theme `#C8102E`）、bgContent `#FFFFFF`、scale fallback、confidence medium；`minimal-sparse`：accent/card/border/accentSoft/scale 全 fallback、confidence low |
| 确定性 / 低对比 | 相同模板字节两次提取 spec/record/inferenceNotes 完全一致；低对比模板报错不静默改色 |
| 引擎端到端 | `check/create` 接受 `style:{template}`，notes 输出 `模板风格提取：…` / `模板提取证据：…` / `风格来源：模板 …（fallback 预设 …）`；`templateRef + style.template` copy 模式成功复制并输出「视觉风格提取自 X、文档结构来自 Y；copy 模式不重新应用」warning；未知键 `boxes` 记为 `忽略：boxes(template)` |
| 回归门槛 | 旧 6 预设 48 组基线哈希全绿；P1/P2 既有测试全部通过（全量 **185 pass**，新增 P2-C 6 项） |
| 工程门禁 | `npx tsc --noEmit`、`node --test` 全量 23 个测试文件、`npm run verify`、`build --page-only` 全部通过 |

**下一步**：P2-D（StyleTemplate 宿主设置闭环：`StyleTemplateV1` 读写校验、宿主设置迁移、`create/check({style_template})`、旧 IPC/sidecar 只读迁移、命令 schema 更新）。


---

## 13. P2-D 实施记录（已完成，待评审/提交）

**落点文件**

- 新增 `src/shared/style-templates.ts`（纯函数）：`StyleTemplateV1` schema、`parseStyleTemplateStore`（接受 array / `{templates}` / map；逐条校验并定位错误；旧 `styleSkill` 条目自动只读迁移）、`findStyleTemplate`（id 精确→name，忽略大小写；缺失/重名歧义/非法模板均报错并列出候选）、`upsertStyleTemplate`（校验 + slug/冲突后缀 + 限额 ≤50 条 / 单条 <32KB + 保留 `createdAt` 更新 `updatedAt` + 不删除其它条目）、`migrateLegacyStyleTemplate`（StyleSpec/覆盖 JSON 可迁移；纯文本 style.md → 报错且保留原数据，不伪装）。
- 新增 `src/engine/style-template.ts`：`resolveStyleTemplateStyleInput`（读取宿主设置 `styleTemplates` → 解析模板 → 校验 → 返回内部 marker `$styleTemplate`）。
- `src/shared/style-adapters.ts`：新增 `kind: 'style-template'`（`STYLE_TEMPLATE_MARKER` / `StyleTemplatePayload`）；override 适配记录 `explicitPreset`（供 style_template 组合判定优先级 warning）。
- `src/shared/design.ts`：新增 `resolveStyleTemplateAdapted`：
  - base = `template.style`；优先级 `preset → style_template → Brand Kit → 显式 StyleOverride`（显式最高）；
  - `style` 同时传入时只作为字段级覆盖层；`style` 为 `preset`/`style.md` 文本或 `style.preset` 字段 → 忽略并 warning（`已指定 style_template（优先级更高），忽略 style…`）；完整 StyleSpec / DeckStyle / `style:{template}` 与 style_template 同时使用 → 明确错误；
  - origins：模板字段标 `style_template`，覆盖层标 `style_override` / `brand`；校验错误可定位来源层；
  - provenance：`base` 继承模板 provenance.base（否则 preset/spec）、`styleTemplate: { id, name }`、`preset`、`brandKit`、`overrides`、`extraction`、`ignored`；notes 追加 `风格模板：<name>（<id>）`；来源摘要格式 `风格来源：预设 X · 风格模板 <name>（<id>） ← …`。
- `src/engine/index.ts`：`create` / `check` 新增 `style_template` 参数（args schema 已更新，`commands.json` / `api.json` 随构建重新生成）；`prepareStyleForDesign(ctx, style, style_template)` 统一预处理 `style:{template}` 与 `style_template`（宿主设置读取）；`create` copy 分支对 `style_template` 给出明确 warning（不静默忽略）。
- `src/shared/settings-store.ts`：新增 `rawSetting(key, fallback)` 读取未被 `normalizeSettings` 建模的原始设置键（如 `styleTemplates`）。
- `src/page/host.ts`：旧 Style Template IPC 标记 deprecated：
  - `listStyleTemplates` = 宿主设置模板 + 旧 localStorage 条目（只读合并，不删除旧数据）；
  - `saveStyleTemplate` = 先 `migrateLegacyStyleTemplate` 转换校验，成功后 `upsertStyleTemplate` 写宿主设置（`saveSettingsStrict({ styleTemplates })`）；纯文本 style.md 拒绝保存（不伪装成 StyleSpec）；
  - `loadStyleTemplate` = 宿主设置解析优先（缺失/无效有明确错误），旧 localStorage 只读兜底；
  - `.styleskill.json` sidecar 仅保留历史读写（P2 不新增 deck sidecar 写入）。
- `tests/harness.mjs`：`createHarness` 提供内存 settings store（`get`/`set` + `harness.setSettings`），供引擎读取宿主设置测试。

**验收结果**

| 项 | 结果 |
| --- | --- |
| 存储/校验 | 三种存储形态解析一致；非法 id/name/version/style、超 32KB、超 50 条均定位报错；非法风格拒绝保存；更新保留 createdAt |
| 解析/歧义 | id/name 忽略大小写解析；重名歧义列出候选；缺失列出可用模板；旧纯文本条目报「未导入/纯文本」且原数据不变 |
| 旧数据只读迁移 | 旧 styleSkill 完整 StyleSpec / 覆盖 JSON 自动迁移（含 `+custom` id）；不可解析保留原数据并提示；engine notes 标注「由旧 IPC styleSkill 只读迁移生成」 |
| 引擎端到端 | `create/check({ style_template })` 生效（notes 含 `风格模板：…` 与来源摘要、slide XML 写入模板配色 `#0F766E`）；优先级 `style_template → Brand Kit → 显式覆盖`（显式最高，`#222222` 胜出）；`style.preset`/预设字符串被忽略并 warning；copy 模式 warning |
| 错误路径 | 缺失 / 重名 / 非法模板 / 旧纯文本 / 与 `style:{template}` 冲突 全部明确报错 |
| 回归门槛 | 旧 6 预设 48 组基线哈希全绿；P1/P2 既有测试全绿（全量 **192 pass**，新增 P2-D 7 项） |
| 工程门禁 | `npx tsc --noEmit`、全量 24 个测试文件、`npm run verify`（commands.json/api.json 同步）、`build --page-only` 全部通过 |

**备注**：引擎 `PluginContext.settings` 为只读整包快照，因此模板写入由页面侧 `settings-store` 桥（`settings/set`）执行；引擎读取同一宿主设置键。P2 不做设置页 UI / 模板选择器（O-P2-5）。

**剩余**：P2-E 集成收尾（notes 摘要收口、SKILL 同步说明 `style_template` / `style:{template}` 用法、完整回归与旧基线复核）。


---

## 14. P2-E 实施记录（集成收尾，已完成）

- **SKILL 同步**（`skills/pptx/SKILL.md` 新增「第 1.6 步：复用已有风格（可选）」）：
  - `style_template` 用法（`pptx_check` / `pptx_create`，宿主设置持久化；缺失/重名/校验失败会明确报错并列出可用项，不自造模板名）；
  - 优先级 `预设 < style_template < Brand Kit < 显式 style 覆盖`；`style.preset` / 预设名字符串被忽略并 warning；`style_template` 不能与 `style:{template}` 同用；copy 模式明确 warning；
  - `style:{template:ref}` 模板提取用法、第一版提取范围（不提取渐变/图表/装饰/版式映射）、notes 输出（`模板风格提取` / `模板提取证据` / `风格来源：模板`）、低对比模板报错不自动改色；
  - `templateRef`（结构）与 `style.template`（视觉）分工说明。
- **create notes 摘要收口**（`src/engine/index.ts`）：`compactCreateNotes()` 在 notes 超过 20 行时优先保留核心行（`字体解析` / `风格来源` / `模板风格提取` / `模板提取证据` / `风格模板：` / `DeckStyle compatibility`），避免大量 warning 把来源摘要挤出。
- **新增 `tests/style-notes.test.mjs`**（3 用例）：预设 / 覆盖 / Brand Kit / DeckStyle / 模板提取 / style_template 六类路径的 notes 都带字体解析 + 风格来源（及各自特征行）；26 个未知字段触发截断时仍保留核心摘要（≤20 行）。
- **文档同步**：`docs/pptx-style-optimization-plan.md` 状态表把 P2 能力更新为已实现（指向本设计与 C0 报告）；P3 / T 仍保持“未实现”。

**最终验收（P2 全阶段）**

| 项 | 结果 |
| --- | --- |
| 测试 | 全量 **195 pass**（P1 161 + P2-A 11 + P2-B 7 + P2-C 6 + P2-D 7 + P2-E 3）；旧 6 预设 48 组基线哈希全绿 |
| 工程门禁 | `npx tsc --noEmit`、`node --test` 全量 25 个测试文件、`npm run verify`、`build --page-only` 全部通过 |
| 范围核对 | 未改 `style-spec.ts` validator/阈值、`fonts.ts` 解析、`layouts.ts` 几何、预设数据/视觉基线；未做 P3（参数化版式/TemplateGallery）与 T（主题输出）；S5-B 仍为外部宿主待验证事项 |
