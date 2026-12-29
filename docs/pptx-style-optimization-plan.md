# PPTX 风格系统优化方案（v2 · 评审收敛稿）

> 分支：`wip/pptx-style-optimization` · 状态：评审已收敛，待实施
> 定位：不是「给 PPTX 增加更多风格预设」，而是**建立一套可复用、可校验、可扩展的 PPTX 视觉设计系统**。
> 上一版（v1 §1–11 + §12 待拍板问题）保留在 git 历史中；本稿把 §12 的七个问题拍板并重新收敛范围。

---

## 0. 评审结论一览

| # | 议题 | 结论 |
| --- | --- | --- |
| Q1 | 主要使用场景 | **Agent 生成新 deck 优先**；人编辑已有 deck 是编辑器主题/模板的事，不混进生成风格 |
| Q2 | OOXML 主题槽位 | **混合式**：`StyleSpec` 独立，默认写显式 hex，主题输出作为可选模式 + 独立实验 |
| Q3 | 风格来源 | **内置预设 + 模板派生 + 受限覆盖（StyleOverride）**；全量自定义 StyleSpec 暂不作为对外主入口 |
| Q4 | 容器布局 | **放弃**；改补参数化固定版式；低层 `elements` 保留为唯一逃生通道 |
| Q5 | 字体 | **A + Brand Kit**：预设字体立刻诚实化；报告兼容性风险，不承诺字体可用 |
| Q6 | DeckStyle 兼容 | **兼容输入格式，不兼容其设计语义**；经 Input Adapter 归一化，无法映射的字段显式 warning |
| Q7 | 模板管理 | **StyleTemplate 保留并简化；TemplateGallery 本轮从 UI 移除**；`templateRef` 保留 |

---

## 1. 三个概念彻底分离

原方案最大的问题不是技术实现，而是把三个不同层次的东西放进了同一个 `StyleSpec`。

| 层次 | 负责什么 | 数据模型 | 独立性 |
| --- | --- | --- | --- |
| 生成设计 | 新生成 PPT 的配色、字体、字号、装饰、版式风格 | `StyleSpec` | 独立 |
| 编辑器主题 | 编辑器主题色、主题变体、`theme*.xml` 定义 | `ThemeSpec`（现状 `editor/themes.ts` 的 `THEME_PRESETS` + `theme-variants.ts`） | 独立 |
| 文档模板 | 母版、版式、占位符、Logo、页眉页脚 | `templateRef` / `.potx` | 独立 |

三者可以相互转换或组合，但**不能互相替代**，各自通过适配层连接：

```
StyleSpec ──(Palette/Color Resolver)──→ PPTX Writer
StyleSpec ──(Theme Adapter，可选)────→ OOXML clrScheme
TemplateRef ─(模板复制/母版继承)─────→ 输出文档结构
styleFromTemplate（按模板抽取视觉规范）─→ StyleSpec(derived)
```

要避免的典型事故：

- 「换编辑器主题把生成稿的品牌色改掉」→ 默认 `explicit` 输出，主题切换不影响生成稿。
- 「使用企业模板后生成版式被母版覆盖」→ `templateRef` 只复用文档结构；生成页的几何由版式引擎负责。
- 「`accent1` 就是品牌主色」→ 见 §4 颜色角色推断。

---

## 2. 统一风格层：`StyleSpec v1`（收敛版）

`StyleSpec` 只表达视觉规范，**不依赖某个版式，也不依赖 OOXML**。

```ts
interface StyleSpec {
  v: 1
  id: string
  label: string
  source: 'builtin' | 'derived' | 'brand' | 'custom'
  scenes?: Array<'business' | 'gov' | 'finance' | 'tech' | 'education' | 'creative' | 'health' | 'print'>
  /** 11 个语义槽位（与现有版式 token 一致，不新造第二套） */
  palette: {
    bg: string; bgContent: string
    ink: string; inkOnLight: string
    muted: string; mutedOnLight: string
    accent: string; accentSoft: string
    card: string; border: string; onAccent: string
  }
  /** 分页型背景角色（新增，可选；缺省回落到 bg / bgContent，旧版式零改动） */
  backgrounds?: {
    cover?: string; content?: string; section?: string; closing?: string
  }
  /** 字体：当前保留 2 角色；latin/cjk 拆分仅在 Writer 确认正确处理字体区域后再开放 */
  font: { title: string; body: string }
  /** 6 级字号阶梯，校验 ordering + clamp [10, 96] */
  scale: { cover: number; h1: number; number: number; h2: number; body: number; caption: number }
  /** 数据可视化配色（新增，可选；缺省回落单 accent） */
  chart?: { series: string[] }
  radius: number
  decor: 'line' | 'block' | 'none'
  /** 建议版式（advisory；名字必须存在于 LAYOUT_NAMES） */
  layouts: string[]
  /** 派生来源的置信度/推断说明 */
  confidence?: 'high' | 'medium' | 'low'
  inferenceNotes?: string[]
  notes?: string
}
```

冻结前的修正原则：

1. **只加「确实会被版式消费」的字段**。本轮只加 `backgrounds`（分页型背景）与 `chart.series`（图表配色），且两者都可选。
2. **`radius` 暂不拆** `card/button/tag`；等版式真的出现需求再拆。
3. **`font.latin` / `font.cjk` 暂不开放**：先确认 PPTX Writer 能正确写 `<a:latin>/<a:ea>` 字体区域，再决定是否拆分；否则维持 title/body 两角色。
4. **`designLanguage`（density/typography/composition/decoration）暂不进 Schema**：字段必须真被固定版式消费才有意义，否则只是给 Agent 读的装饰。先用 3 个不同视觉方向的版式样板验证价值，再考虑纳入 v2。
5. 字号阶梯 ordering 只是数值合法性，不等于排版质量 → 必须配合版式实际渲染测试（§9）。

### 2.1 校验规则（代码兜底）

- 11 槽位齐全（或可由 base + override 合并得到）；hex 合法。
- 对比度：`ink/bg ≥ 4.5`、`inkOnLight/bgContent ≥ 4.5`、`onAccent/accent ≥ 4.5`、`muted/bg ≥ 3`、`mutedOnLight/bgContent ≥ 3`；`chart.series` 额外校验彼此可区分性（不仅是与背景对比度）。
- `scale` ordering 满足 `cover ≥ h1 ≥ number ≥ h2 ≥ body ≥ caption`，clamp `[10, 96]`。
- `layouts` 全部命中 `LAYOUT_NAMES`。
- 未知键 → warning 不报错（向前兼容）。
- **不把「合法」当「好看」**：校验只守住下限；审美质量由预设/模板派生 + 视觉回归样板兜底。

### 2.2 `style.md` 降级

不再保留「半生效」状态：传字符串时，能解析为 JSON 就走 StyleSpec；纯文本只按取色校验处理，`notes` 明确「不参与设计」；SKILL 不再推荐手写 style.md。

---

## 3. 输入层：适配 + 优先级

三层风格来源（RESTRICTED OVERRIDE 是「预设/派生的增量」，不是独立风格）：

| 来源 | 能力 | 优先级（阶段） |
| --- | --- | --- |
| Builtin Preset | 内置经过视觉验证的预设（6 → 9/10 套） | P0 |
| Derived Style | `styleFromTemplate` 从现有 PPTX 确定性提取 | P2 |
| StyleOverride | 在 base 上做受限槽位覆盖 | P2 |
| StyleTemplate | 保存复用某次验证过的 StyleSpec | P2 |
| Brand Kit | 品牌色/字体/logo 覆盖层 | 已有 |

### 3.1 `StyleOverride`（而非 Custom StyleSpec）

```jsonc
{
  "preset": "corporate-light",
  "colors": { "accent": "#0F766E" },
  "font": { "title": "Arial" }
}
```

- 保留验证过的视觉基础，Agent 不需要理解完整设计系统，也不会因漏 token 产生不完整风格。
- 定义名：`StyleOverride`。完整 `StyleSpec` 仅作为**内部规范**与模板派生的输出格式，不作为外部 Agent 主输入协议。
- 合并优先级（低 → 高）：
  `builtin preset → style_template → explicit style override → Brand Kit override`

### 3.2 兼容输入适配（Q6）

```
External Input ─┬─ StyleSpec（内部/派生）
                ├─ StyleOverride { preset, colors, font? }
                ├─ Legacy { preset, colors }
                └─ GenOffice DeckStyle
                        ↓
                 Input Adapter → Normalized StyleSpec → Validation → Rendering
```

- 兼容**输入格式**，不兼容 DeckStyle 的完整设计语义。
- 无法映射的字段（如 `boxes`、复杂文本样式、任意装饰定义）**必须显式列出**，不能假装兼容：
  ```
  DeckStyle compatibility:
  - colors.background → palette.bg
  - colors.accent1    → palette.accent
  - fonts.body        → font.body
  - boxes.card        → ignored (unsupported)
  ```
- 静默丢弃关键设计信息 = 不允许。

---

## 4. 模板派生：`styleFromTemplate`

企业有现成 `.pptx/.potx`，希望沿用配色/字体时走这条。**确定性抽取**、可测试、可解释。

### 4.1 颜色角色推断（不能把 `accent1` 直接当品牌主色）

```
PPTX Template ─┬─ Theme Colors (clrScheme)
               ├─ Theme Fonts (major/minor)
               ├─ Master Background
               ├─ Layout Background
               └─ Repeated Accent Colors（页面/母版上实际高频出现的色）
                        ↓
                Style Extraction
                        ↓
      Primary / Secondary / Background / Text / Surface → StyleSpec(derived)
      + confidence + inferenceNotes（哪些直接提取、哪些推断）
```

注意：`accent1` 不一定是最主要品牌色；`dk1` 不一定适合做深色背景；`lt1` 不一定是内容页背景；模板可能有多个母版/主题与局部覆盖。

### 4.2 与 `templateRef` 的分工

| 功能 | `styleFromTemplate` | `templateRef` |
| --- | --- | --- |
| 继承配色 | 是 | 是 |
| 继承字体 | 是 | 是 |
| 继承母版 | 否 | 是 |
| 继承占位符 | 否 | 是 |
| 继承页面结构 | 否 | 是 |
| 生成独立风格 | 是 | 否 |

一句话：**`styleFromTemplate` 抽视觉规范，`templateRef` 复用原始文档结构。**

现有能力可复用：`readThemeScheme` / `themePalette` / `parseTheme`（`shared/read.ts` 已接 `parseTheme`）。

---

## 5. 颜色输出：显式 vs 主题槽位（混合式）

**不要**在业务版式里直接引入 OOXML 主题引用。而是在 `StyleSpec` 与 Writer 之间加一层颜色解析器：

```
StyleSpec → Color Resolver ┬─ Explicit HEX（默认）
                           └─ Theme Slot（可选）
                                  ↓
                              PPTX Writer → OOXML
```

```ts
type ColorOutputMode = 'explicit' | 'theme'
```

- `explicit`（默认）：所有颜色写显式值。生成结果确定、不依赖主题状态、off-palette 检查简单、视觉回归可复现。
- `theme`（可选，独立实验）：写 `schemeClr`/主题槽位引用，供 Design 页签/品牌主题替换联动。

约束：

1. **主题系统不能反过来成为 `StyleSpec` 的数据源**。
2. 主题模式下仍必须基于**最终解析颜色**执行对比度校验（tint/shade 会改实际值）。
3. off-palette 检查需识别主题引用并解析到实际色。
4. 图表 / 形状 / 文本的主题引用机制不同，不要假设一套映射通吃。
5. 做成独立实验项（见 §11），**不阻塞 P0–P3**。

---

## 6. 版式策略：三层版式体系，放弃默认容器

核心优势不是布局数量多，而是**模型只描述内容和版式选择，几何由代码负责**。开放默认容器等于把坐标规划、对齐、空间分配、溢出控制、视觉关系重新交回模型，削弱架构可靠性。

| 层 | 路径 | 说明 |
| --- | --- | --- |
| L1 默认 | 固定版式 | 现有 25 个版式，几何由引擎控制（`shared/layouts.ts`） |
| L2 扩展 | 参数化固定版式 | 结构化参数覆盖 org_chart / process_steps / pricing_table / roadmap 等 |
| L3 逃生 | 低层 `elements` | 仅用于固定版式覆盖不了的特殊需求，明确承担更高排版责任 |

规则：

1. **不接 `expandDeckLayout` / 不做默认容器**。`layout: "custom"` + 自由 elements 不作为常规路径。
2. **L2 按实际失败案例驱动，不一次性全开发**：先统计 Agent 生成失败的页面类型，再决定加什么（如组织架构被拆成普通卡片 → `org_chart`；多阶段流程拥挤 → `process_steps`；多方案比较表格错位 → `pricing_table`）。每个新能力都是**参数化组件**，不是新的自由布局语言。
3. **低层 elements 不能绕过 `StyleSpec`**：优先用语义 token（`fill: "accent"`、`stroke: "border"`），由引擎解析，保证与高层版式视觉一致。
4. `skeleton` 固定版式下价值有限，后置。

---

## 7. 字体策略：A + Brand Kit 通道

| 层次 | 字体 | 处理方式 |
| --- | --- | --- |
| 默认安全字体 | Arial / Georgia / Calibri / 微软雅黑 等 | 直接使用 |
| 品牌指定字体 | 企业自有字体（Brand Kit） | 允许指定，报告兼容性风险 |
| 未来字体目录 | 宿主实际可用字体（`fontCatalog`，H2） | 接真数据后再做解析 |

- 当前没有真正的字体目录 → 不向 Agent 暴露无法保证的字体能力。
- 三个环节必须用同一套解析结果：**`check` 预览 / `create` 实际写入 / `review` 验证字体**。禁止出现 check=Arial / create=Helvetica Neue / review=其他。
- **写入字体名 ≠ 字体在用户设备可用**：检查报告区分「写入字体名称」与「字体实际可用性」，不静默替换。
- 静态安全表（`shared/fonts.ts`）继续作为兜底；内置预设里的 `Helvetica Neue` / `Inter` / `PingFang SC` 在 P0/P1 统一为可落地组合，并由 `notes` 报告 `Inter → Arial`。

---

## 8. 复用闭环

### 8.1 StyleTemplate：保留，简化

```ts
interface StyleTemplate {
  id: string
  name: string
  style: StyleSpec
  version: 1
}
```

- 解决「下次生成继续用上次验证过的视觉风格」；**暂不加 skeleton**。
- 调用：`pptx.create({ style_template: "company-default" })`；与 `style` 同时存在时按 §3.1 优先级覆盖，并在接口文档/notes 写清。
- 持久化走**宿主设置**（`host.settings`），不再用 localStorage 假装跨 profile 持久化。现状 `ipc.ts` 有 `saveStyleTemplate / listStyleTemplates / loadStyleTemplate` 与 `.styleskill.json` sidecar，需一并收敛到 StyleSpec。

### 8.2 TemplateGallery：本轮从 UI 移除或禁用入口

- `.potx` 完整生命周期（文件选择、导入、缩略图、解析、新建、保存、更新管理）未实现，`newFromTemplate/saveAsTemplate` 是桩。
- 不能留死按钮：本轮摘掉/禁用入口并记入 backlog；保留 `templateRef`；等模板管理有明确需求再独立设计。

---

## 9. 质量守卫与验收

### 9.1 测试

1. `shared/style-spec.ts`（新增）：`parseStyleSpec` / `resolveFonts` / `mergeBrand` / `applyStyleOverride` / `fromDeckStyle`（带 warnings）/ `fromTemplate`。
2. `tests/styles.test.mjs`：
   - 全部预设：槽位齐全、hex 合法、对比度、scale ordering、layouts 存在、id/label 唯一、中英文名可解析；
   - StyleOverride / 非法输入报错可定位（哪个槽位/哪条对比度）；未知键 warning；
   - 预设 × 代表版式（cover/content/data/closing）构建不抛错、off-palette 通过；
   - `styleFromTemplate`：fixture pptx 断言映射结果、confidence、inferenceNotes；
   - DeckStyle 适配：断言 warning 列表包含被忽略字段。
3. `art-direction.test.mjs`、`layout-params.test.mjs` 同步更新；`check/create` notes 可复跑。
4. **样式校验 + 版式实际渲染测试两类都要**，后者更重要。

### 9.2 视觉回归不只比像素

同时检查：① OOXML 结构；② 元素边界与重叠；③ 文本溢出；④ 颜色与字体；⑤ 最终渲染图片。因为字体渲染、LibreOffice 与 PowerPoint 环境差异会导致像素截图不稳定。

### 9.3 验收项

| 验收项 | 重点 |
| --- | --- |
| 风格一致性 | 同一 StyleSpec 下不同版式保持一致 |
| 跨页一致性 | 封面/内容/章节/结束页视觉协调（`backgrounds` 生效） |
| 品牌保真 | 模板提取后主色与字体不丢失 |
| 解析确定性 | 相同输入产生相同 StyleSpec |
| 字体诚实性 | check / create / review 字体信息一致 |
| 主题兼容性 | 显式颜色不受编辑器主题意外影响 |
| 版式稳定性 | 内容变化不导致几何溢出 |
| 回归稳定性 | 旧预设生成效果不发生意外变化 |

---

## 10. 实施阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| **P0** | 统一 `StyleSpec`（现有 6 预设数据化，行为不变）；`backgrounds`/`chart.series` 可选字段；校验（对比度/字号/布局名/hex）；字体诚实化（预设字体名改可落地组合 + 解析报告）；`style.md` 明确降级 | **已完成并冻结**（§13） |
| **P1** | 预设 6 → 10 + `scenes`；PresetGuide；`artDirection` 基准→对比搭档映射 + 8 场景推荐；`check({styles:true})` 动态指南；`SKILL.md` 动态选型（S5-A） | **已完成**（`docs/pptx-style-p1-design.md`）；S5-B 待宿主验证 |
| **P2** | `provenance` + `StyleOverride` 合并核心；Adapter 链 + DeckStyle；`styleFromTemplate`（C0 spike + 两阶段提取）；StyleTemplate 宿主设置闭环；集成收尾 | **已完成（P2-A–E）**（`docs/pptx-style-p2-design.md` §9–§14、`docs/pptx-style-p2-c0-report.md`） |
| **P3** | 按真实失败案例补参数化固定版式（org_chart / roadmap）；视觉回归样板（gate:style + 覆盖矩阵 + L4）；移除 TemplateGallery 死入口；check/create 容量与参数提示；P3-D 收尾 | **已完成**（见 `docs/pptx-style-p3-design.md` §8；T 实验独立分支未混入） |
| **T（独立实验）** | `ColorOutputMode: 'theme'`：Theme Adapter + 主题引用解析 + off-palette 支持；不阻塞 P0–P3 | 未实施（独立实验） |

暂缓 / 取消：容器布局（取消）、全量自定义 StyleSpec 外露（暂缓）、字体目录（等 H2）、`designLanguage`（待样板验证）、skeleton pinning（暂缓）。

每阶段结束跑：`tsc --noEmit` · `node --test packages/pptx/tests/*.test.mjs` · `verify` · `build`（engine+page）。

---

## 11. 明确不做

- 不做插件内 AI 生成风格；不引入字体下载目录；不引入 GenOffice `language` 长文风格源。
- 不默认开放任意 `text/boxes` 命名样式与自由容器。
- 不留名不副实的入口（TemplateGallery 死按钮、半生效 style.md）。

### 风险

- **字体**：预设写的名牌与实际落盘不一致 → P0 就统一，不等宿主字体目录。
- **兼容**：旧 Agent 传 `style.md` / `{preset, colors}` / Brand Kit 必须继续可用（并入 Adapter）。
- **范围膨胀**：模板派生的颜色角色推断可能过度拟合单一母版 → 用 confidence/notes + 多 fixture 测试兜底。
- **主题实验**：`theme` 模式可能影响确定性 → 保持显式默认，实验不阻塞主线。

---

## 12. 拍板记录（已定）

| 议题 | 最终决策 |
| --- | --- |
| O1 产品方向 | 专业、统一、可交付优先；保留视觉差异化扩展空间，P0/P1 不引入 `designLanguage` |
| O2 图表范围 | P0 打通 `chart.series` 统一链路；暂不扩大图表版式范围 |
| O3 主题联动 | 默认 explicit；主题槽位作为独立实验，不承诺 Design 页签联动 |

**批准：启动 P0。**

P0 完成后的检查点（成立才进入 P1）：

1. 六套旧预设是否真正保持视觉兼容（`tests/fixtures/preset-baseline.json` 哈希回归）；
2. 字体是否实现 check / create / review（渲染同源）一致；
3. 新 `StyleSpec` 是否真正成为所有生成路径的统一入口。

---

## 13. P0 实施记录

状态：**已完成并冻结（不再扩大 P0）**。P1/P2 的实施记录分别见 `docs/pptx-style-p1-design.md` 与 `docs/pptx-style-p2-design.md`（C0 报告 `docs/pptx-style-p2-c0-report.md`）；P3 与 T 实验仍属目标架构、未实现。

（`shared/style-spec.ts` + 校验 + 字体统一 + `backgrounds` + `chart.series` + style.md 语义 + 回归测试）

P0 清单（0/7 → 7/7）：

- [x] 建立 `shared/style-spec.ts`：统一 `StyleSpec` 数据结构、解析与校验（`parseStyleSpec` / `validateStyleSpec` / `normalizeHex` / `chartSeriesColors`）。
- [x] 现有 6 个预设数据化：加 `v: 1` / `source: 'builtin'`，字体名改为可落地安全名（写出的字体名与改造前完全一致）。
- [x] 字体统一解析：`resolveFontEntry` / `resolveFonts` / `resolveFont` / `describeFonts` 为唯一入口，check 与 create notes 共用同一份解析报告。
- [x] 接入 `backgrounds`：cover / content / section / closing 四角色（`full_image_text_overlay` 归 cover），缺省回落 `bg` / `bgContent` 旧行为。
- [x] 接入 `chart.series`：非原生柱状图按系列色确定性循环；原生图表通过 `addChart.colorScheme` 写入；缺省保持旧行为。
- [x] 明确 `style.md` 兼容语义：能被 JSON 解析的字符串按对象走适配器；纯文本只做调色板检查并在 notes 标注「不参与设计」。
- [x] 建立回归测试：`tests/styles.test.mjs`（Schema / 旧预设哈希基线 / 字体 / backgrounds / chart 端到端 / style.md）。

### 实施中的关键决定（与评审约束对齐）

- **不静默 clamp**：`scale` 超出 `[10, 96]` 或阶梯顺序错误 → 报错（`style error: scale.cover`），值原样保留。
- **对比度下限与实际预设对齐**：`ink/bg`、`inkOnLight/bgContent` ≥ 4.5；`muted` ≥ 3；`onAccent/accent` 定为 **3**（`editorial-warm` 3.68、常见品牌橙 3.68，原生预设不能因为合法但低于 4.5 就改色）。
- **兼容适配与严格校验分离**：旧输入（预设名字符串、`{preset, colors}`、`brand`、style.md）仍可用；不可用颜色/未知键 → warning 并忽略（`notes` 可见）；新的 `backgrounds` / `chart` / `scale` 覆盖非法 → error。
- **校验错误的两个出口**：`check` 输出 `error style: <path>: <message>` 并继续展示页面；`create` 直接 `command.invalid`（`风格校验失败：…`）。
- **字体诚实性**：`available` 在 P0 恒为 `'unknown'`（未接宿主 `fontCatalog`）；Brand Kit 未收录字体按原名写入并标 `status: 'unknown'`，不再静默替换成 Arial。
- **旧低层元素字体检查不回退**：`unsafeFontsOf` 只扫用户手写的低层 `elements`，不再误报版式生成（已解析）的字体。
- **`create` 返回 `notes`**：现在包含展开提示（字体解析 / 覆盖 warning / 未知版式），与 `check` 同源。

### 验收命令（P0 结束时已跑）

- `npx tsc --noEmit`
- `node --test` 全量 18 个测试文件（144 个用例，含 `tests/styles.test.mjs` 22 个）
- `npm run verify`（upstream / i18n / engine 产物 / 清单一致）
- `node scripts/build.mjs --page-only`（page bundle）

### 遗留到 P1/P2

- P1：预设 6 → 9/10、`scenes`、`artDirection` 配对、`check styles` 分组、SKILL 场景表。
- P2：`styleFromTemplate`（颜色角色推断）、`StyleOverride` 规范化外露、DeckStyle Adapter、StyleTemplate 宿主设置闭环。
- P3：参数化固定版式、视觉回归、移除 TemplateGallery 死入口。
- T：`ColorOutputMode: 'theme'` 独立实验。
