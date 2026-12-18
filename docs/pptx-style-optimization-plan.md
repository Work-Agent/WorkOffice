# PPTX 风格系统优化方案（设计稿）

> 分支：`wip/pptx-style-optimization` · 状态：待评审
> 目标：让 PPTX 插件在**不照抄 GenOffice、不引入插件内 AI** 的前提下，覆盖更多场景，同时保持输出可控、可测、可复现。

---

## 1. 先定设计判断：我们要解决什么问题

三个现状决定了不能直接照搬 GenOffice：

| 约束 | 现状 | 对风格设计的影响 |
| --- | --- | --- |
| 插件内没有 AI | pptx 的 AI 面板/工具已按架构拆除，生成由**外部 agent** 通过 `pptx.check/create/read/render/review` 驱动 | GenOffice 的「每份 deck 一次 LLM 生成 DeckStyle」不能作为默认路径 |
| 生成质量靠版式兜底 | 25 个固定版式把坐标算好；低层坐标由模型写容易重叠/溢出 | 不能把「自由容器 + 全命名样式」当默认作者面，否则放大模型出错率 |
| 无字体目录、无宿主 AI | `fontCatalog` 是空桩；字体靠静态安全表强映射 | 不能承诺任意设计字体；字体必须「写得出来、量得准、落得下」三处一致 |

由此得到设计原则：

1. **单一风格数据模型**：无论内置预设、品牌/模板派生、agent 自定义，最后都归一化成同一份可校验的 `StyleSpec`；版式、检查、渲染只认它。
2. **版式优先，容器可选**：默认走高质量版式（几何由引擎保证）；需要特殊版式时再走「受控容器/低层 elements」逃生通道。
3. **能派生就不手写**：企业场景优先从已有模板/主题**抽取**风格（品牌保真），而不是让模型凭空编风格。
4. **校验前置，不靠 prompt**：对比度、字号阶梯、字体可用性、颜色越界由代码守住；模型只负责选/覆盖，不负责保证合法。
5. **不保留名不副实的入口**：`style.md`、Style Templates、模板库、`skeleton` 要么闭环生效，要么删掉/标注清楚，不留死功能。

---

## 2. 方案对比：为什么选「混合式 StyleSpec」

| 方案 | 做法 | 优点 | 问题 | 结论 |
| --- | --- | --- | --- | --- |
| A. 只扩充固定预设 | 6 → 10+ 套预设 | 成本最低、质量稳定 | 场景总有长尾；品牌/特殊主题无法表达；同质化 | 作为**默认层**，不够 |
| B. 照抄 GenOffice | 每份 deck 模型生成 DeckStyle JSON + 命名样式 + 容器 + 字体菜单 + AI 编排 | 表达力最强 | 插件无 AI；字体能力缺失；默认自由度过高会放大出错；与现有版式体系割裂 | **不作为主路径** |
| C. 混合式（推荐） | `StyleSpec` 统一模型：内置预设 + 模板/品牌派生 + 校验型自定义；版式优先，容器作为可选逃生通道 | 覆盖场景、质量可控、复用现有资产、无 AI 依赖 | 需要先冻结 schema 与校验规则 | ✅ 采用 |

GenOffice 值得借鉴的三件事（用最小代价吸收）：

- **命名式语义**：页面写 `style/accent` 而不是散落 hex —— 我们用 `StyleSpec` 暴露语义名给容器/低层 spec 使用。
- **模板派生**：从已有 deck 的主题/字体抽风格，而不是只靠预设。
- **风格模板复用**：保存「风格 + 版面骨架」下次再用。

GenOffice 不照搬的三件事：

- 不引入 `language` 长文作为唯一风格来源（我们的版式是结构化的，长文不可执行）。
- 不默认开放任意 `text/boxes` 命名样式（先由 `StyleSpec` 派生有限集合）。
- 不把字体下载目录、AI 分阶段生成搬进插件。

---

## 3. 目标数据模型：`StyleSpec v1`

```ts
interface StyleSpec {
  v: 1
  id: string                 // 'consulting-navy' | 'brand-acme' | 'custom-...'
  label: string
  source: 'builtin' | 'brand' | 'derived' | 'custom'
  /** 场景标签：给 check 清单分组、给 agent 选型用 */
  scenes?: Array<'business' | 'gov' | 'finance' | 'tech' | 'education' | 'creative' | 'health' | 'print'>
  /** 语义配色槽位（与现有版式 token 一致，不新造第二套） */
  palette: {
    bg: string; bgContent: string
    ink: string; inkOnLight: string
    muted: string; mutedOnLight: string
    accent: string; accentSoft: string
    card: string; border: string; onAccent: string
  }
  /** 字体角色（保留现有 2 角色；值可以是「主字体」，由解析器落地） */
  font: { title: string; body: string }
  /** 6 级字号阶梯；校验 ordering（cover ≥ h1 ≥ number ≥ h2 ≥ body ≥ caption） */
  scale: { cover: number; h1: number; number: number; h2: number; body: number; caption: number }
  radius: number
  decor: 'line' | 'block' | 'none'
  /** 建议版式（advisory；校验名字必须存在） */
  layouts: string[]
  /** 可选：人类可读的设计说明（不进执行） */
  notes?: string
}
```

关键决定：

- **不新增第二套配色命名**。GenOffice DeckStyle 的 `colors/backgrounds/fonts/text/boxes` 表达力更通用，但我们的版式只认这 11 个语义槽位；保留槽位 = 现有 25 个版式、`presetColors`、off-palette 检查、颜色覆盖全部零改动。提供 **DeckStyle 兼容映射**（`background→bg`、`text→ink`、`surface→card`、`accent1→accent`…）而不是替换内部模型。
- **字体用「解析后落盘」策略**：`parseStyleSpec` 之后执行 `resolveFonts(spec, available)`：有宿主字体目录就查表；否则命中静态安全表；每次 `check/create` 的 notes 返回 `字体已解析：Inter → Arial`（并真的写进 pptx）。内置预设的字体名也改为真实可落地的组合，避免「写着 Helvetica Neue 实际产出 Arial」。
- **`style.md` 废止为校验别名**：不再保留“半生效”状态。传字符串时：能解析成 JSON 就走 StyleSpec；纯文本只按“取色校验”处理并在 notes 明确「不参与设计」；SKILL 里不再推荐手写 style.md。

---

## 4. 风格的三种来源（统一的 `resolveStyle` 管线）

```
输入 style →
  ├─ 字符串：内置预设 id / 中文名 ──────────────→ StyleSpec(builtin)
  ├─ 字符串：JSON 文本或对象（StyleSpec / DeckStyle / {preset,colors}）→ 归一化 + 校验
  ├─ { template: <ref> }：从 pptx 抽取主题/字体 → StyleSpec(derived)
  ├─ styleTemplates 里保存的名字 → StyleSpec(custom, 带可选 skeleton)
  └─ Brand Kit 覆盖层（colors/fonts/logo/productImages）→ 覆盖在任意 StyleSpec 之上
```

### 4.1 内置预设（6 → 10）

先补 4 个空白场景（详见 §5 的 token 表）：
`corporate-light`（浅色商务）、`gov-red-gold`（政务红金）、`premium-gold`（黑金高端）、`tech-light`（浅色科技）。
默认仍为 `consulting-navy`；每个预设加 `scenes` 标签。

### 4.2 模板/品牌派生：`styleFromTemplate`

场景：企业有现成 `.pptx/.potx` 模板，希望“沿用我们的配色/字体”。  
引擎已有 `readThemeScheme` / `themePalette` / `parseTheme` 等能力，设计为：

1. 读 `ppt/theme/theme1.xml` 的 `clrScheme`（dk1/lt1/dk2/lt2/accent1-6/hlink）与 major/minor 字体；
2. 按规则映射到 11 槽位：`bgContent=lt1`、`inkOnLight=dk1`、`bg=dk2`（无则 dk1 调暗）、`accent=accent1`、`accentSoft=accent1+浅化`、`card≈lt2`、`border≈lt2`、`muted≈dk2 调浅`、`onAccent` 按对比度选黑/白；
3. 读母版/主题背景与首屏强调色做校正（可选）；
4. 输出 `StyleSpec(source:'derived')` + notes（哪些槽位是推导的、字体解析结果）；
5. 结果可直接用于高层版式：高层版式只依赖 11 槽位，不依赖模板母版本身 —— 保色保字但不保版式（版式仍由我们 25 个版式保证质量）。

> 与 GenOffice 的差异：GenOffice 是让模型设计风格或复制模板文件；我们的派生是**确定性抽取**，可测试、可解释，且与品牌一致性好。

### 4.3 自定义 StyleSpec（agent 生成 / 用户编辑）

允许外部 agent 传完整 `StyleSpec` JSON（适合特殊主题、发布会、非标场景）。`parseStyleSpec` 强校验：

- 11 槽位必须齐全或能由 `{preset, colors}` 合并得到；全部 `#RRGGBB`（可含 alpha 的槽位单独允许）；
- 对比度：`ink/bg ≥ 4.5`、`inkOnLight/bgContent ≥ 4.5`、`onAccent/accent ≥ 4.5`、`muted/bg ≥ 3`、`mutedOnLight/bgContent ≥ 3`；不达标 → 报错并指出角色名（不允许静默产出不可读页面）；
- `scale` 必须满足 ordering，clamp 到 `[10, 96]`（cover ≤ 96，避免 400pt 的不可控值）；
- `layouts` 必须都在 `LAYOUT_NAMES` 中；
- 未知键给 warning 不报错（向前兼容）。

---

## 5. 新增 4 个内置预设（token 草案）

| id | 名称 | 场景 | 关键 token |
| --- | --- | --- | --- |
| `corporate-light` | 清爽商务 | 方案/周报/对外提案/打印 | 白+浅灰底，`#2563EB` 强调；Helvetica/Arial + 雅黑；radius 8；decor line |
| `gov-red-gold` | 政务红金 | 政务/党建/国企/正式大会 | 米白底 `#FFF7EE`，`#C8102E` 红 + 深红字；Georgia + 雅黑；radius 4；decor line |
| `premium-gold` | 黑金高端 | 年报/融资/高端发布 | 墨黑底 `#12100C`，`#C9A227` 金；Georgia + 雅黑；radius 2；decor line |
| `tech-light` | 浅色科技 | 产品文档/技术方案（亮场/打印） | 浅蓝白底，`#4F46E5` 靛蓝；Inter→Arial + 雅黑；radius 12；decor block |

（完整 palette/scale 值在实施阶段写入 `shared/styles.ts`；同时把 6 个旧预设的字体名统一成可落地组合，或保留名牌但由解析器落盘并报告。）

---

## 6. 版式策略：保持「版式优先」，容器作为逃生通道

现状：`engine/build.ts` 直接 `parseDeckSpec`，没有调用 vendor 的 `expandDeckLayout`，所以低层页面写 `row/column` 会被丢；同时高层页面只能选 25 个版式。

设计决定：

1. **高层版式继续是主路径**（默认）：保证几何与密度，不让模型算坐标。
2. **可选容器路径（Phase 3）**：`build.ts` 接 `expandDeckLayout`；同时由 `StyleSpec` 自动派生一份 `DeckStyle` 注入，这样容器页可以写
   `"style":"title" / "textStyle":"body" / "fill":"accent"` 等**有限命名集合**（由 StyleSpec 的 11 槽 + 6 字号 + card/box 自动生成），不需要 agent 手写完整 DeckStyle。
   - 限制：容器深度 ≤2；容器页只允许使用派生的文本/盒样式；超过就报清晰错误。
   - 位置：`layout: "custom"` 或页面同时带 `elements` 时才走容器路径，避免默认失控。
3. **版式库补缺口（P2）**：如果某场景用容器频率高，沉淀成新固定版式（如 `org_chart`、`process_steps`、`pricing_table`），比让 agent 每次手写更稳。

---

## 7. 复用闭环：Style Template / Skeleton / 模板库

| 功能 | 现状 | 设计决定 |
| --- | --- | --- |
| Style Template 保存/加载 | IPC 已实现（localStorage）；无 UI 入口；AI 面板删除后没人调用 | 存到插件设置 `settings.styleTemplates`（宿主托管、跨页面/profile 持久），`pptx` check/create 支持 `style_template` 名称；UI 是否暴露另定 |
| `.styleskill.json` sidecar | 上游 AI 草案用；我们已实现 localStorage 版 | 采用 StyleSpec：存同目录 sidecar 或插件设置；若保留 IPC 则按 ref 存宿主设置，不再用 localStorage 假装持久 |
| 版面骨架 skeleton | `pptx.check({skeleton:true})` 仅打印文本；模板可带 skeleton | Phase 3：`StyleSpec.chrome?` 或 `template.layout` 只用于**高层版式的标题/logo 槽位微调**（可选），不整页接管坐标 |
| `.potx` 模板库（TemplateGalleryDialog） | UI 在，`newFromTemplate/saveAsTemplate` 仍为桩（按钮死） | 明确二选一：① 实现（宿主 saveFile token + `.potx` + 缩略图）；② 本轮先从 UI 摘掉/禁用入口并写进 backlog。**不允许留死按钮** |

---

## 8. 选型与方向（agent 体验）

- `pptx.check({styles:true})` 输出：
  - 按 `scenes` 分组的 10 个预设（id / 中文名 / 适用内容 / 关键色 / 字体）；
  - 「自定义/派生」用法两行示例（StyleSpec JSON、`{template}`）；
  - 当前字体解析状态（哪些字体将被替换）。
- `artDirection` 改为「基准 → 对比搭档」映射表（明/暗、冷/暖、装饰/留白配对），保证任意基准都给出 3 个真差异方向；现有 6 预设的配对结果保持稳定或显式更新测试。
- `SKILL.md`：更新场景表；新增「自定义 StyleSpec」；明确 `style.md` 不再推荐；写清容器页只在 Phase 3 开放。

---

## 9. 质量守卫（代码兜底，不靠 prompt）

1. `shared/style-spec.ts`：`parseStyleSpec` / `resolveFonts` / `mergeBrand` / `fromDeckStyle`（兼容映射）/ `toDeckStyle`（供容器路径注入）。
2. `tests/styles.test.mjs`：
   - 全部预设：槽位齐全、hex 合法、对比度阈值、scale ordering、layouts 存在、id/label 唯一、中英文名可解析；
   - 自定义 StyleSpec：非法输入报错信息可定位（哪个槽位/哪条对比度）；未知键 warning；
   - 预设 × 代表版式（cover/content/data/closing 各一）构建不抛错，off-palette 通过；
   - `styleFromTemplate`：用 fixture pptx 断言映射结果与 notes。
3. 现有 `art-direction.test.mjs`、`layout-params.test.mjs` 同步更新；`pptx.check`/`create` notes 能复跑。
4. 视觉抽查：新预设各 1 组 cover+content 样板（benchmarks/.render），人工确认后再冻结 token。

---

## 10. 分阶段实施（每阶段可独立交付、可回退）

| 阶段 | 内容 | 改动文件 | 验收 |
| --- | --- | --- | --- |
| **P0 设计冻结** | 冻结 `StyleSpec v1`；写校验/字体解析；把现有 6 预设改为 StyleSpec 数据（行为不变） | `shared/style-spec.ts`、`styles.ts`、测试 | 现有测试全绿，`presetsGuide` 输出不变（除新增说明） |
| **P1 预设扩容** | 6→10 + `scenes` + 字体落地策略 + `artDirections` 配对 + `SKILL.md` | `styles.ts`、`art-direction.ts`、`SKILL.md`、测试 | 场景矩阵全覆盖；`artDirections` 对每个预设 3 方向互异 |
| **P2 派生与自定义** | `styleFromTemplate`；接受自定义 StyleSpec/DeckStyle 兼容；`check/create` 走统一 `resolveStyle`；`check styles` 输出版本化清单；styleTemplates 迁移到插件设置 | `design.ts`、`style-spec.ts`、`engine/build.ts`、`engine/index.ts`、`shared/check.ts`、host settings | 模板派生/自定义样例通过校验并能建出 deck；坏风格给出可定位错误 |
| **P3 容器与模板** | `build.ts` 接 `expandDeckLayout` + StyleSpec→DeckStyle 注入（仅 custom/容器页）；`.potx` 模板库二选一（实现或摘除入口）；skeleton 可选接入 | `engine/build.ts`、`host.ts`、`App.tsx` 入口处理 | 容器页样式名生效且不越界；无死 UI 入口 |
| **P4 字体与体验** | 宿主字体目录（H2 相关）就绪后把 `fontCatalog` 接真数据；视觉回归抽查；`SKILL` 反模式补强 | `host.ts`、字体解析、benchmarks | 字体名与实际落盘一致；无静默替换 |

每阶段结束跑：`tsc --noEmit` · `node --test packages/pptx/tests/*.test.mjs` · `verify` · `build`（engine+page）。

---

## 11. 明确不做 / 风险

- **不引入**插件内 AI 生成风格、字体下载目录、GenOffice 的 `language` 长文风格源。
- **不默认开放**任意 `text/boxes` 命名样式与容器；只作为可选逃生通道。
- **风险：字体**——内置预设当前写的 Helvetica Neue/Inter/Georgia 与实际落地（静态安全表）不一致；P1 就要统一，不等宿主字体目录。
- **风险：兼容**——旧 agent 传 `style.md` / `{preset,colors}` / Brand Kit 必须继续可用；P2 保留旧入参解析并与 StyleSpec 合并。
- **风险：范围膨胀**——P3 容器是最大不确定项；若 P2 反馈不需要自由版式，P3 只做「补固定版式」不做容器。

---

## 12. 设计评审记录（讨论中，未拍板）

> 记录时间：2026-12-15 · 分支 `wip/pptx-style-optimization` · 状态：待讨论
> 目的：先对齐“什么样的设计更合理”，再决定实施；以下问题不预设结论。

### 12.1 关键讨论点（可能修订前面方案）

1. **三种“风格”其实混在一起，先定边界**
   - 生成风格（`StyleSpec`/预设 token，写显式色值进元素）
   - 编辑器主题（`THEME_PRESETS` 8 主题 × 4 变体，重写 `theme*.xml`）
   - 模板母版（`.potx`/`templateRef` 复制）
   - 现状：生成稿是显式 hex，Design 页签换主题对它基本不生效；两套主题互不联通。
   - 待讨论：生成稿是否改用 **OOXML 主题槽位引用**（把预设写进 clrScheme，元素用主题色）？
     - 好处：换主题/变体对生成稿生效，一份风格 = 一个主题，品牌替换容易
     - 代价：版式/引擎要改显式 hex → 槽位引用；off-palette 检查、templateRef 语义要重定义；显式确定性依赖主题不被改

2. **风格来源的主路径**
   - 预设：默认、稳定；长尾不够
   - 模板派生（从已有 pptx 抽主题/字体）：企业/品牌价值最高，确定性可测
   - 自定义 StyleSpec（agent 生成）：有“AI 通用脸”、对比度/层级不合格风险；GenOffice 能这么做是因为有独立 style 生成调用 + 设计指南 + 重试 + 字体映射，我们靠 SKILL + 校验兜不住审美
   - 待讨论：自定义风格是必须能力还是伪需求？是否改为「预设 + 模板派生 + 受限槽位覆盖」就够？

3. **表达力边界（11 槽是否够）**
   - 缺分页型背景（封面/内容/章节/结尾只有 `bg`/`bgContent`）
   - 缺第二强调色/语义色（positive/negative、图表色）
   - 字体只有 `title`/`body`，缺 Latin 与 CJK 分角色（GenOffice 有 `latin`）
   - 字重/字距/行距写死在版式代码里，预设改不了气质
   - 待讨论：保持极简 token，还是只加“确实会被版式消费”的 1–2 个字段（原那么该重做）

4. **版式优先 vs 容器布局（原 P3 可能不做）**
   - 原方案想把 vendor `row/column` 容器当逃生通道
   - 重新评估：容器把排版决策又交回模型，削弱“坐标由代码算”的护城河；真正的长尾版式（组织架构、流程步骤、价格矩阵）沉淀为**参数化固定版式**更好测
   - 修正倾向：放弃容器路线，改为补 3–4 个参数化固定版式；低层 `elements` 继续做唯一逃生通道

5. **字体策略**
   - A 立刻诚实：预设改用跨平台安全组合（Arial/Georgia/微软雅黑），输出与检查一致
   - B 保留名牌 + 构建时解析并报告（Inter→Arial）
   - C 等宿主字体目录（H2）后接真数据/嵌入字体
   - 待讨论；当前倾向 A + 保留 Brand Kit 品牌字体通道

6. **复用闭环取舍**
   - Style Template（token + 可选骨架）：没有 AI 面板后调用链断了；要么做成 `create({style_template})` 读插件设置，要么暂不做
   - skeleton：固定版式下标题/logo 位置已稳定，价值仅剩“低层 elements 页不漂移”，可后置
   - `.potx` 模板库：与 `templateRef` 复制已有 pptx 重叠；要么补齐，要么从 UI 摘掉死按钮（不允许留死入口）

7. **可能精简的路线（对比原 §10 五阶段）**
   - 第 1 块：预设 6→9/10 + 分页背景/latin 字体等必要字段 + 字体诚实 + artDirection + SKILL
   - 第 2 块：模板派生 `styleFromTemplate`（与 `templateRef` 分工写清）
   - 第 3 块：清死功能 + 校验（style.md 明确化、对比度/字号/布局名校验、check 分组输出、StyleTemplate/模板库二选一）
   - 自定义全量 StyleSpec、容器布局、skeleton pinning 暂缀，等有真实失败案例再补

### 12.2 待拍板问题清单

| # | 问题 | 选项 / 备注 | 我的倾向 | 状态 |
| --- | --- | --- | --- | --- |
| Q1 | 主要用户场景是 agent 生成新 deck，还是人编辑已有 deck？ | 决定要不要动主题/显式色那一层 | 先确认场景优先级 | 待定 |
| Q2 | 生成风格要不要迁到 OOXML 主题槽位引用，让 Design 页签换主题对生成稿生效？ | 显式 hex（现状，确定性）/ 主题槽位（互通但改造成本高） | 倾向主题槽位，需确认编辑器预期 | 待定 |
| Q3 | 模板派生 vs 自定义 StyleSpec，先做哪个？ | 可先只做一个 | 先模板派生；自定义暂缓或只受限覆盖 | 待定 |
| Q4 | 容器布局是放弃、改补固定版式吗？ | 接 `expandDeckLayout` / 参数化固定版式 + 低层 elements | 放弃容器，改补固定版式 | 待定 |
| Q5 | 字体选 A（立刻安全字体）还是 B（名牌 + 报告解析）还是 C（等宿主）？ | 见 12.1-5 | A + Brand Kit 通道 | 待定 |
| Q6 | 自定义 StyleSpec 接收格式？ | 只收 StyleSpec / 同时兼容 GenOffice DeckStyle 键 | 两套都收，内部统一（若做） | 待定 |
| Q7 | TemplateGallery / Style Templates | 实现 `.potx` 库 / 摘掉入口只做 token 式 Style Template | 二选一，不留死按钮 | 待定 |

> 议题 1（Q1/Q2）可能影响方案整体结构；建议先定它，其余（Q3–Q7）可随后逐项拍板。
