---
name: pptx
description: 编辑与新建工作区里的 .pptx（PowerPoint 演示文稿）。七个命令：pptx.guide / pptx.read / pptx.check / pptx.assets / pptx.render / pptx.create / pptx.apply。编辑只发生在已打开的页面里；禁止用 write/edit 改 .pptx。
---

## 七个命令（`command` 工具或 `bash`）

| 命令 | 用途 |
| --- | --- |
| `pptx.guide {ref, group?, op?}` | 命令目录：七组 op 名 → 组内 schema → 单条 schema。**改已有 deck 之前先调它** |
| `pptx.read {ref, what, slide?, query?}` | 读：`context` / `outline` / `slides` / `slide` / `notes` / `comments` / `charts` / `tables` / `theme` / `audit` / `find` |
| `pptx.check {ref, styles? \| outline? \| pages? \| length? \| audit? \| skeleton?}` | 检查，不产字节：风格清单 / outline 校验 / pages 对账 / 长度契约 / 几何审计 / 版面骨架 |
| `pptx.assets {ref, pages, style?}` | 素材计划：每页需要什么图、已有/缺失、有没有图注 |
| `pptx.render {ref, slides?, scale?}` | 页面已打开时，把页面渲染成 PNG，写在 deck 同目录 `-pN.png`；先看再修 |
| `pptx.create {ref, pages?, slides?, style?, content?, size?, length?}` | **新建**：`ref` 必须尚不存在。`pages` = 设计稿（推荐） |
| `pptx.apply {ref, commands, baseHash?, docRev?, dryRun?}` | 提交一批命令（≤200），**文件必须已在页面里打开**；一条被拒 = 整批回滚 |

`bash` 写法（参数一律字符串，对象/数组用 JSON 文本）：

```text
ws pptx/pptx guide file:///w/a.pptx
ws pptx/pptx apply file:///w/a.pptx --commands '[{"op":"setText","target":{"slide":0,"el":"e_3"},"text":"新文案"}]'
```

**编辑只在已打开的页面里发生**：`pptx.apply` 见到 `command.page-unavailable` 时，
先用宿主的 `open(ref)` 工具把文件打开（与点侧栏同一入口），再重发同一批命令。
不要改走 `write` / `edit`，也不要另找后台写通道。

宿主另有 `copy(from, to)`：字节级复制资源，**沿用模板时先用它**再改文案。

## 新建：没有模板也能做，关键是"内容 → 风格 → 版式"

三种入口，按需求挑：

1. **工作区里有设计好的模板** → `copy` 一份再改（`findReplace` 换词 + 逐页 `setText`）。模板的母版/版式/图片/配色全保留。
2. **没有模板、要能交付** → **设计稿**（默认）：先按内容选风格预设，再逐页写"版式 + 内容"。**坐标由引擎算**，你只写内容和版式名。
3. **只要文字骨架** → `slides` / Markdown `content`。白底两段文字，只适合草稿。

**不要因为"没有模板"就退回文字稿。** 风格来自预设或 style.md，版式来自版式库，两者都不需要模板文件。

### 第 1 步：按内容选风格（一次，1 分钟）

`pptx_check({styles:true})` 列出全部预设。选择依据是**内容形态**，不是个人审美：

| 内容 | 预设 | 理由 |
| --- | --- | --- |
| 汇报 / 复盘 / 商业分析 | `consulting-navy` | 深蓝 + 单一琥珀强调色，数据可信感强 |
| 产品发布 / 技术方案 / 路演 | `tech-dark` | 暗场投影，亮青强调 |
| 品牌 / 市场 / 内容策划 | `editorial-warm` | 暖白纸感 + 衬线标题，图多不脏 |
| 学术 / 内部评审 / 制度说明 | `minimal-mono` | 无装饰，信息密度优先 |
| 培训 / 产品介绍 / 团队分享 | `fresh-teal` | 青绿 + 大圆角，亲和 |
| 发布会 / 招商 / 竞选 | `bold-red` | 主张优先，超大标题 |

要自己的配色就传 `{ preset: "consulting-navy", colors: { accent: "#E4572E", bg: "#101820" } }`，
或干脆用低层 `elements` 自己写颜色（见文末）。

### 第 2 步：写 outline（一次）

```json
{
  "core_hook": "毛利跌了 40%，货量却在涨",
  "pages": [
    { "title": "The 40% squeeze", "type": "cover", "layout": "cover_typography_hero",
      "brief": "主标题 + 时间段副标题 + 汇报人", "image_queries": [] },
    { "title": "Where the margin went", "type": "content", "layout": "three_column_cards",
      "brief": "三张卡：燃油 +31%、工资 +18%、即期运价 -22%，每张一条来源",
      "image_queries": ["container port cranes at dawn"] }
  ]
}
```

`pptx_check({outline})` 会在这些情况直接 **error**：`core_hook` 缺失、`type`/`layout` 不在版式库、
brief 出现 `XX%`/`TBD`/`lorem`、**连续两页同版式**。先改到 0 error 再写页面。

### 第 3 步：逐页写"版式 + 内容"（一页一个对象）

```json
{
  "layout": "three_column_cards",
  "type": "content",
  "title": "Where the margin went",
  "kicker": "成本结构",
  "items": [
    { "value": "+31%", "title": "燃油", "note": "2024 vs 2022" },
    { "value": "+18%", "title": "人力", "note": "2024 vs 2022" },
    { "value": "-22%", "title": "即期运价", "note": "2024 vs 2022" }
  ],
  "footnote": "来源：公司年报 2024、Drewry WCI"
}
```

引擎按版式算出所有坐标：卡片等宽、内边距、数字与说明的层级、强调线、来源行位置。

- `items` 的数量决定栏数（2 / 3 / 4 项都支持）；`items[].value` 是**大数字**，`items[].title` 是卡片标题，`items[].note` 是说明（可多行）
- 文字类页面用 `body`（字符串数组，每项一条项目符号）
- 不要为了"信息全"把 8 条挤进一页：一页一个结论，多的拆页
- 需要图就传 `image`（见下节），版式会用它

### 第 3.5 步：先看素材计划

```text
pptx_assets({ ref, pages, style: "consulting-navy" })
```

返回每页 `requiresImage / images / missing / warnings`。`missing: true` 的页要么补
`image` / `images`，要么改用无图版式；不要带着缺图直接 create。

### 第 4 步：先 check 再 create

```text
pptx_check({ pages, outline, style: "consulting-navy", length: "12" })
pptx_create({ ref, pages, style: "consulting-navy", length: "12" })
open(ref)                                                  # render/apply 需要页面
pptx_render({ ref })                                       # 每页 PNG，写在 deck 同目录
pptx_check({ audit: true })                                # 几何审计
```

`length` 是长度契约：可以传 `"12"`、`"10-14"`、`"15分钟"`，或
`{ mode: "pages", targetPages: 12 }`。用户指定页数时必须传；`create` 会拒绝
与契约不符的页数（正文含封面/结尾，附录另算）。没给 `length` 时按场景默认，
并在回复里说明。

`strictAssets: true` 时，缺图页会直接拒绝 create；默认只回 warning（notes 里列缺图页）。

`pptx_check({pages, outline, style})` 检查的是**展开后真正会落盘的那一页**：echo 的 `title/type/layout` 与 outline 不符 → error；页面文本缺 outline 标题、outline 计划了图但页面没图 → warning；颜色不在预设调色板 → warning。

先看 `pptx_render` 出的 PNG（封面、正文、数据页至少各一张），再按下面的顺序修：

1. 阻断项：溢出、重叠、对比度不足、字体回退、图片裁切过度、页数不符；
2. 建议项：留白不足、版式重复、焦点不明确、标题过长。

审计有 finding 就 `pptx_apply` 把 `→` 后面的 op 原样提交。**最多两轮修**，只修客观缺陷。

`pptx_check` 在有页面时读的是**已保存的基线**：页面里有未保存改动就先保存，或提交后再查。

## 视觉评审（`pptx_render` 之后）

这一步不是像素 diff，也不是找“和上次变了没有”；是看“这页哪里不好、该改什么”。

1. `pptx_render({ ref })` 出 PNG；至少看封面、一页正文、一页数据、结尾。
2. 按这 6 条评审：
   - 标题是不是观点，不是主题；
   - 一页是不是只有一个结论；
   - 文字密度是否过高；
   - 是否有明确视觉焦点（图/图表/大数字/色块）；
   - 图片/图表是否与结论相关、裁切是否合理；
   - 版式是否有节奏，不像连续复制。
3. 输出问题清单，不要只写“感觉不好”：

```json
{
  "page": 2,
  "severity": "blocking | polish",
  "issue": "三栏卡片数字和说明挤在一起",
  "fix": { "kind": "geometry | text | color | structure", "op": "setTransform" }
}
```

4. `fix.kind` 决定路径：
   - `geometry` / `text` / `color`：用 `pptx_apply` 微调；
   - `structure`：回到 outline/pages 重写这一页，不要硬用 apply 堆形状。
5. 只修 `blocking` 和明确收益的 `polish`；改完只重渲染改动页，再复评。最多两轮。

不要为了“让 diff 通过”而改页面；也不要因为“看起来没变”就跳过评审。
版式由内容和结论决定，不要套固定“好页面样本”。

## 版式库（25 种，`layout` 只能取这些）

| 版式 | 用在什么内容上 | 必需字段 |
| --- | --- | --- |
| `cover_typography_hero` | 纯文字封面，靠字号和留白立住 | `title`，建议 `subtitle`/`kicker` |
| `cover_dark_minimal` | 暗色极简封面，一个强调块 | `title` |
| `cover_split_color` | 左文右色块，色块里放关键数字 | `title`，`items[0].value` 可选 |
| `cover_magazine` | 杂志式大标题 + 细线 | `title` |
| `cover_split_image` | 左文右图（需要 `image`） | `title` + `image` |
| `cover_full_image_overlay` | 全屏图 + 暗蒙版（需要 `image`） | `title` + `image` |
| `section_divider` | 章节页：大号章节号 + 标题 + 副标题 | `title`，`items[0].value` 可选 |
| `three_column_cards` | 三个并列点 / 三条成本 / 三种方案 | `items` 2–4 项 |
| `agenda` | 议程：编号 + 条目 + 说明 | `items` 2–6 项 |
| `quote` | 引用页：大引号 + 引文 + 出处 | `title`（引文），`subtitle`（出处） |
| `image_grid` | 2–4 张图 + 图注 | `images` 2–4 个，`items[].title` 作图注 |
| `team_grid` | 团队页：首字母 + 姓名 + 角色 | `items` 2–4 项 |
| `before_after` | 左右对比 + 中间箭头 | `items` 2 项 |
| `kpi_cards_row` | 一排 KPI + 一句结论 | `items` 2–4 项，`body` 可选 |
| `chart_with_insight` | 柱状图 + 右侧洞察；值必须可解析为数字 | `items` 2–4 项（`value` 为数字/百分比），`body` 可选；加 `nativeChart: true` 生成 PowerPoint 原生图表 |
| `data_table` | 三列表格（项目 / 数值 / 说明），形状摆出 | `items` 1–8 行；`body` 前三行作表头；加 `nativeTable: true` 生成 PowerPoint 原生表格 |
| `hero_big_number` | 一个关键数字 + 支撑论据 | `items[0].value`，`body` |
| `two_column_comparison` | 对比（之前/之后、我方/对手） | `items` 2 项 |
| `two_by_two_grid` | 四个并列要点 | `items` 4 项 |
| `timeline_horizontal` | 3–5 步流程 / 时间线 | `items` 3–5 项 |
| `left_text_right_image` | 图文并排（需要 `image`） | `body` + `image` |
| `full_image_text_overlay` | 整图 + 底部文字带（需要 `image`） | `title` + `image` |
| `title_and_bullets` | 纯项目符号页 | `body` |
| `closing_thank_you` | 居中致谢 | `title`，建议 `subtitle` |
| `closing_cta` | 结尾行动号召 + 按钮 | `title`，`items[0].value` 是按钮文字 |

**不写 `layout`** 时会按内容自动挑（首页封面 / 末页结尾 / 3 项→三栏 / 2 项→对比 / 1 个 value→大数字 / 图+正文→图文 / 其余→项目符号）。自动挑能跑，但**显式写版式更稳**，也才好让 outline 校验版式变化。

## 风格 = 色 + 字 + 尺度 + 装饰规则

预设已经写好 6 套 token。想在预设上改一两个色：

```json
{ "preset": "editorial-warm", "colors": { "accent": "#C2410C", "bg": "#FBF7F0" } }
```

有 Brand Kit 时，可以覆盖品牌色和字体（`brand.colors` 是 lower priority，显式 `colors` 优先）：

```json
{
  "preset": "minimal-mono",
  "brand": {
    "name": "Acme",
    "colors": { "accent": "#E4572E", "bg": "#FBF7F0" },
    "fonts": { "title": "Georgia", "body": "Arial" },
    "logo": "./brand/logo.png",
    "productImages": ["./brand/product-1.jpg", "./brand/product-2.jpg"]
  }
}
```

`logo` 会放在封面/章节/结尾右上角；`productImages` 会在图片版式没给
`image` / `images` 时作为后备。它们都只接受本地路径、`file://` 或 `data:` URL。

要完全自定义（自定义配色/字号），两条路：

1. 传 `style` 为 style.md 文本（只做调色板检查），版式仍按默认预设上色；
2. 或用**低层 `elements`** 自己写颜色与坐标（见文末），此时 `layout` 不生效。

## 图片

`image` 支持四种来源，按优先级用：

1. **本地文件**：`"image": "./assets/hero.png"`（相对 deck 所在目录）或 `"file:///D:/w/assets/hero.png"` 或绝对路径
2. **网络图片**：`"image": "https://…/hero.jpg"`（≤20 MB）
3. **内联**：`"image": "data:image/png;base64,…"`（小图标可以，大图别用）
4. 没有真图就**不要放图**：版式会自动退回不带图的变体（`cover_split_image` → `cover_split_color`），不会画灰块

`image_grid` 用 `images` 数组（2–4 个），`items[].title` 作为图注；
其他版式用单张 `image`。有图时补 `imageCaption` / `footnote`，否则 `pptx_check` 会报素材 warning。

图片按 **cover 居中裁剪**，永不拉伸；盒子比例越接近原图，裁掉的越少。裁掉超过一半会回一条 warning。

## 改已有 deck（七组命令，用 guide 取 schema）

所有 `apply` 都在页面里执行（一个事务、一个 undo 步）。下面按组列 op：

| 组 | 例子 |
| --- | --- | --- |
| `text` | ✅ | `setText` `setFont` `setParagraphFormat` `insertEquation` |
| `element` | ✅ | `setTransform` `setFill` `setStroke` `groupElements` `alignElements` `setEffects` |
| `insert` | 部分 | `addElement` `addTable` `addChart` `addSmartArt` `addConnector`；图片/媒体需页面 |
| `table` | ✅ | `setTableCell` `tableMerge` `tableStructure` `setTableRowHeight` `setTableStyle` |
| `slide` | ✅ | `addBlankSlide` `deleteSlide` `moveSlide` `setBackground` `setNotes` `addAnimation` |
| `deck` | ✅ | `setSlideSize` `findReplace` `applyTheme` `addSection` `setSections` |
| `chart` | ✅ | `editChart`（高层字段，内部映射 setChart） |

注意：`addPicture` / `addMedia` / `addModel3d` / `pasteElements` / `setAnimations` 这些
依赖页面内素材或剪贴板的 op 也走同一条页面通道——页面没开就整批被拒。

三步循环：`pptx_read({what:"context"})` 取 `s_*` → `pptx_guide({group|op})` 取 schema →
`pptx_apply({commands})`，改完 `pptx_check({audit:true})`。

## 复用上一次的风格

`pptx_check({ skeleton: true })` 打印这张 deck 的**版面骨架**（背景、标题框盒位与字号、
品牌图槽、装饰形状）。和预设一起留在工作区，下次生成时按同样的盒位写页面，
标题和 logo 就不会逐页漂移。

## 低层 `elements`（精确控制 / 预设外的设计）

画布 **1280×720 px** 整数，原点左上，`x/y/w/h` 必填，**数组顺序 = z-order**。
页数 ≤60，每页 ≤48 元素、≤8 张图。三种元素：

- `text {type,x,y,w,h,paragraphs,valign?}`
- `shape {type,shape,x,y,w,h,fill?,stroke?:{color,widthPt},paragraphs?,valign?,flipH?,flipV?}`
  —— `shape` ∈ rect roundRect ellipse triangle rightArrow leftArrow upArrow downArrow chevron diamond parallelogram trapezoid hexagon pentagon pie donut star5 heart cloud line lineArrow
- `image {type,x,y,w,h,url}`

段落 `{runs:[…], align?, lineSpacingPct?, spaceBeforePt?, spaceAfterPt?, bullet?}`；
run `{text, sizePt?, bold?, italic?, color?, font?}`。

文本框**零内边距、按真实字体度量自动长高**（不会缩）；越界元素被 clamp；
背景色写成整页矩形即可，引擎会提升成原生背景。全字段见同目录 `spec.md`
（设计流程全文见 `design.md`）。

## 设计底线（这些是缺陷，不是风格）

- 每页都是"色块 + 粗副标题 + 描述"的列表；封面只有标题 + 副标题
- 卡片左边一条细竖条 / 顶上一条色条；装饰角块；每页都挂一条顶栏
- 彩虹卡片（每项一个颜色）；强调色超过两个
- 整页内容挤在上半页，下半页空着；正文默认 12pt 铺满
- 用灰块假装照片；用无关的通用素材图凑数
- 一页里两段话说同一件事（副标题复述图表标题）
- 同一层级用不同字号

## 铁律

- **禁止**对 .pptx 用 `write` / `edit` —— 会写成假文件
- 一批 ≤200 条；一条被拒整批回滚，按回执 `index` + `code` 修那一条后**整批重发**
- `target.slide` 用 `s_*` 或 0-based 索引；`target.el` 用 `e_*`。能用 id 就别用数字
- 结构命令（增删页、插入/删除行）会移动后面的索引；跨批修改请重新 `read`
- **插入 slide 后不要在同一批里编辑新页**：整批先校验，新页还不存在。拆两批
- `command.stale` = 文件被外部改过 → 重新 `read`，不要重放旧批次
- `command.stale-index` = 页面模型已变（`docRev` 不符）→ 重新 `read` 后再发
- `command.page-unavailable` = 文档没打开 → 先 `open(ref)`，再重发；**不要**回退别的写路径
- `command.timeout` = 页面 30 秒没回执 → 先 `read` 确认状态再重试，别连发
- `command.too-large` = 批 >200 条或文件 >64 MB → 拆批 / 压缩
- 只有回执里有 `applied` + `hash` 才算真的改了；**要内容用 `pptx.read`**
- 不要自己拼"撤销"；撤销是页面的模型历史 / 引擎快照
- 坐标是 EMU（1 in = 914400，1 pt = 12700，1 px@96dpi = 9525）；`pages` 用 px，op 用 EMU
- 默认 16:9 页 = 12192000 × 6858000 EMU
- 表格是整块：`setTableCell` 按 `row/col`；图表用 `editChart`，不要用低层 `setChart`
- **目录里没有的 op 都不存在**；不要臆造批注/脚注/页眉页脚这类 op

## 素材计划

写 pages 之前先列每页需要什么素材；没有计划就会退化成"文字 + 卡片"。

每页至少写：

- `role`：hero / support / background / icon / chart / table / none；
- `aspect`：1:1 / 4:3 / 16:9 / full-bleed；
- `source`：brand / local / search / generate / none；
- `mustHave`：缺了这张图，这页还成不成立；
- `fallback`：`none` 时改用什么构图（大数字 / 色块 / 引用 / 纯排版）。

规则：

- 品牌资产、工作区本地文件优先；其次生成/公开素材；
- 没有真图就不要放图，改用排版、色块、图形或大数字；**不要用灰块或无关 stock photo 凑数**；
- 图片必须与页面结论相关；宁可无图，不要凑图；
- 记录来源与许可；品牌/客户素材不跨用户复用。

## 提问建议

### 1. 判断规则

- 用户这句话已经明确页数/时长/模板/素材/气质时，不要提问，直接执行。
- 先用 `ls` / `read` / `ws --help` 查工作区、模板、品牌资产、已有 deck；能查到的不问。
- 只有下面「必须确认」表里的信息缺失，且不同取值会改变 `copy` / `create` 的入参时才提问。
- 一次任务最多一张卡，一张卡最多 4 题，每题 2–6 个选项；优先只问 1–2 题。
- 用户「跳过」或「帮我决定」= 采用「默认值」表里的取值，并在回复里说明。
- 同一轮不重复问；用户已答过的参数不再问。
- 内容与页数冲突时，在新一轮用一张卡给 A/B/C 选项。

### 2. 必须确认

| 何时问 | 题干 | 选项（value → 展示 → 说明） | 缺失时的后果 |
| --- | --- | --- | --- |
| 用户没说长度 | 这份 deck 你想要多长？ | `short` → 6–8 页 → 约 10 分钟 · `medium` → 10–14 页 → 约 15–20 分钟 · `long` → 18–24 页 → 约 30 分钟 · `custom` → 自定义 → 输入页数或时长 | 结构/版式/密度不匹配 |
| 工作区没有模板且用户没提 | 有没有品牌母版/模板？ | `existing` → 有 `.pptx` 模板 → 用 copy · `brand-kit` → 有品牌资产无母版 → Brand Kit · `none` → 没有 → 内置预设 · `draft` → 先做草稿 → 文字稿 | 用错路径，品牌不一致 |
| 没有可用素材且页面计划需要图 | 图片和数据素材怎么处理？ | `provided` → 用户提供 · `generate` → 生成/公开素材 · `no-image` → 不用图 → 文字/图形 · `decide` → 你决定 → 用默认值 | 页面退回纯文字或假图 |
| 场景不明确 | 想要什么气质？ | `consulting` → 克制可信 · `product` → 科技暗色 · `editorial` → 温暖叙事 · `minimal` → 极简 · `brand` → 按品牌 VI | 风格与场合不匹配 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| `length` | 汇报 10–12 页；路演 6–8 页；培训 18–24 页 | 场景默认，回复里说明 |
| `template` | 无品牌模板时用 `consulting-navy` + from-scratch | 最稳的通用风格 |
| `materials` | 品牌/本地资产优先；没有就不用图，用文字/色块/形状 | 不用假照片 |
| `tone` | 按场景推断，默认 `consulting` | 不打断用户 |
| `density` | `normal` | 可读性优先 |

### 4. 不要问

- 文件名、保存位置：从工作区与用户这句话推断。
- 命令怎么调：`ws --help` 与命令描述里已有。
- 能从 `ls` / `read` / `ws --help` 查到的东西。
- 用户已经说过的参数。
- 已有预设能推断的色板/字体。
- 同一轮已经答过的问题。
