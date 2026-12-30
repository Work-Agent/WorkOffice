---
name: pptx
description: 编辑与新建工作区里的 .pptx（PowerPoint 演示文稿）。十个命令：pptx.guide / pptx.read / pptx.check / pptx.assets / pptx.render / pptx.review / pptx.insertImage / pptx.replaceImage / pptx.create / pptx.apply。编辑只发生在已打开的页面里；禁止用 write/edit 改 .pptx。
---

## 命令（`bash` 里写成 `ws pptx/pptx <action> <ref> --arg value`）

| 命令 | 用途 |
| --- | --- |
| `pptx.guide {ref, group?, op?}` | 命令目录：七组 op 名 → 组内 schema → 单条 schema。**改已有 deck 之前先调它** |
| `pptx.read {ref, what, slide?, query?}` | 读：`context` / `outline` / `slides` / `slide` / `notes` / `comments` / `charts` / `tables` / `theme` / `audit` / `find` |
| `pptx.check {ref, plan? \| outline? \| pages? \| styles? \| length? \| audit? \| quality? \| skeleton?}` | 检查，不产字节：风格清单 / outline 校验 / pages 对账 / 长度契约 / 几何审计 / 版面骨架 |
| `pptx.assets {ref, pages, style?}` | 素材计划：每页需要什么图、已有/缺失、有没有图注 |
| `pptx.render {ref, slides?, scale?, out?}` | 页面已打开时，把页面渲染成 PNG（默认落 `.workstudio/tmp/pptx/<hash>/pNN.png`）；先看再修 |
| `pptx.review {ref, verdicts, round?}` | 视觉评审回执，绑定当前 deck 版本 |
| `pptx.insertImage {ref, slide?, image, box?, fit?, name?, descr?}` | 往页面插图：`image` 收 URL / `file://` / 相对 deck 目录的路径 / data URL，字节由插件取，**不要自己写 base64** |
| `pptx.replaceImage {ref, slide?, element, image}` | 换掉已有图片元素的字节，位置与裁切不变 |
| `pptx.create {ref, pages?, slides?, style?, content?, size?, length?}` | **新建**：`ref` 必须尚不存在。`pages` = 设计稿（推荐） |
| `pptx.apply {ref, commands, baseHash?, docRev?, dryRun?}` | 提交一批命令（≤200），**文件必须已在页面里打开**；一条被拒 = 整批回滚 |

`bash` 写法（参数一律字符串，对象/数组用 JSON 文本）：

```text
ws pptx/pptx guide file:///w/a.pptx
ws pptx/pptx apply file:///w/a.pptx --commands '[{"op":"setText","target":{"slide":0,"el":"e_3"},"text":"新文案"}]'
ws pptx/pptx insertImage file:///w/a.pptx --slide 1 --image "https://…/a.jpg" \
  --box '{"x":0,"y":0,"cx":10692000,"cy":7308000}' --fit contain
```

宿主如果把插件命令直接挂成工具，名字会是 `pptx_insertImage` 这种下划线形式；
**这个宿主没有那种工具时，就用上面的 `ws` 写法**——两条路是同一个命令。

**编辑只在已打开的页面里发生**：`pptx.apply` 见到 `command.page-unavailable` 时，
先用宿主的 `open(ref)` 工具把文件打开（与点侧栏同一入口），再重发同一批命令。
如果 `open` 返回了页面、`read` 也能读到内容，但 `render` / `apply` 仍报 page-unavailable，
那是**页面与插件失联**（插件被重载/停用过，或页面崩溃了）：让用户关闭该文件的标签页
再重新打开，不要反复 `open`（只会聚焦同一个旧标签页），也不要改走 `write` / `edit`。

宿主另有 `copy(from, to)`：字节级复制资源，**沿用模板时先用它**再改文案。

## 更新现有模板

用 `pptx.create` 的 `templateRef` 复制模板到新文件。打开副本，用 `pptx.apply` 更新指定页。用 `pptx.locate` 和搜索命中的 `locator` 在打开页跳转。保存后渲染并评审每张改动页。交付检查可传 `requiredSlides`（逗号分隔的从零开始的页索引）。

## 新建：没有模板也能做，关键是"内容 → 风格 → 版式"

三种入口，按需求挑：

1. **工作区里有设计好的模板** → `copy` 一份再改（`findReplace` 换词 + 逐页 `setText`）。模板的母版/版式/图片/配色全保留。
2. **没有模板、要能交付** → **设计稿**（默认）：先按内容选风格预设，再逐页写"版式 + 内容"。**坐标由引擎算**，你只写内容和版式名。
3. **只要文字骨架** → `slides` / Markdown `content`。白底两段文字，只适合草稿。

**不要因为"没有模板"就退回文字稿。** 风格来自预设（或 `{ preset, colors, … }` 覆盖），版式来自版式库，两者都不需要模板文件。`style.md` 纯文本不是设计源：只按里面的色值做调色板检查，不参与配色/版式。

### 第 1 步：按内容选风格（一次，1 分钟）

**预设清单、场景推荐、预设视觉属性和 artDirection，一律以 `pptx_check({styles:true})` 的实际输出为准**（传 `style` 时还会给出当前风格的三个方向）。SKILL 不维护第二份预设表，不自行推导未列出的配对关系；新增预设不需要改 SKILL。

选型流程：

1. 按任务内容、受众、使用场景判断属于哪个 **scene**（`business` / `finance` / `gov` / `tech` / `education` / `creative` / `health` / `print`）。
2. 调用 `pptx_check({styles:true})` 取最新风格指南。
3. 先看该 scene 的**默认预设**和**备选预设**（推荐排序，不是白名单）。
4. 结合 PresetGuide 的**适合场景 / 避免场景 / 视觉特征 / 推荐版式**判断。
5. 查看**当前基准风格的三个 artDirection**，必要时换方向（见第 1.5 步）。
6. 确定 preset 与方向后，再写 outline 和逐页内容。
7. 预设的 `layouts` / PresetGuide 的 `layoutPreferences` 只是**推荐版式（advisory）**，不是限制：`LAYOUT_NAMES` 里的合法版式都可以用，选非推荐版式不报错。

稳定的选择原则（不依赖动态输出，也不能被动态输出替代）：

- 先看受众和内容属性，不凭预设名字猜效果（`check styles` 里有视觉特征与关键色/字体）；
- 数据密集型页面优先可读性（表格/图表/数字对齐），装饰克制；
- 正式汇报/政务/制度材料避免过度装饰；创意/发布可接受更强对比；
- 整份 deck 保持同一预设/同一风格基调，个别页只用 `tone/density/decor` 做节奏变化；
- 用户给了模板/品牌规范时按模板或 Brand Kit 走，不自行挑预设；
- **不要把推荐变成限制**：scene default 是首选建议，alternatives 是可选替代，均不是完整白名单；可按品牌/用户明确要求/内容需要选其他合法预设。

**降级**：如果 `pptx_check({styles:true})` 调用失败，不要凭空编造预设 ID、颜色 token 或方向配对——可以使用已知合法的预设（如 `consulting-navy`）作为临时 fallback，并明确告知用户动态风格指南暂不可用；指南恢复前不得自创新预设定义。

要自己的配色就传 `{ preset: "<合法预设 id>", colors: { accent: "#E4572E", bg: "#101820" } }`，
或干脆用低层 `elements` 自己写颜色（见文末）。

### 第 1.5 步：先给方向，再写整份（推荐）

同一份内容先给 **3 个方向**，每个方向只出「封面 + 一页正文」样板，让用户选；选定后再展开全 deck。
三个方向由当前基准风格实际生成，**直接取 `pptx_check({styles:true, style})` 输出里的「当前风格的 art directions」**（`artDirections()` 的真实结果；同一输入固定，`dir-1` 是基准，`dir-2/3` 是跨风格搭档）。字段形状示意（实际 `style/tone/density/decor/differences` 以命令输出为准，本文件不维护配对表）：

```text
- dir-1 稳妥可信 ｜ style <当前基准预设> ｜ tone light ｜ density normal ｜ decor <基准装饰>
    差异：基准方向……
- dir-2 高对比 ｜ style <对比搭档> ｜ tone dark ｜ density normal ｜ decor <搭档装饰>
    差异：明暗 dark；强调色/底色/圆角/字体等具体变化（见输出）
- dir-3 留白编辑感 ｜ style <留白搭档> ｜ tone light ｜ density airy ｜ decor none
    差异：密度 airy；装饰 none；强调色/底色/圆角/字体等具体变化（见输出）
```

- 不要自己编造 preset 配对或方向参数；用命令输出的 `style/tone/density/decor` 与 `differences`；
- 三个方向本来就有可解释的视觉差异（至少 tone/density/decor 与预设 token 多项不同），不要只换强调色；
- 样板只写封面 + 一页内容，不要先生成 20 页再让用户挑；
- 用户回「dir-2」后，把该方向的四个参数写进每一页（或整份统一用该 `style`，个别页再覆盖）；
- 用户明确给了模板/品牌规范时跳过这一步，按模板走；
- 指南不可用时的降级同第 1 步：不编造方向，直接按已知合法预设出样板并说明。

### 第 1.6 步：复用已有风格（可选）

- **已保存的风格模板（StyleTemplate）**：用户点名要用之前保存的风格模板时，传 `style_template: "<id 或名称>"`（`pptx_check` / `pptx_create` 都支持，模板存在宿主设置里）。找不到 / 重名 / 校验失败会直接报错并列出可用项——按报错用精确 id，不要自造模板名。
  - 优先级：`预设 < style_template < Brand Kit < 显式 style 覆盖`；同时传 `style` 时只把 `style` 当字段级覆盖（`style.preset` 或 `style` 传预设名字符串会被忽略并 warning）。
  - `style_template` 不能与 `style: { template: ... }` 同时用；用 `templateRef` 复制模板结构时不会重新应用 `style_template`（会明确 warning）。
- **从已有模板文件提取视觉风格**：`style: { template: "<模板 .pptx/.potx 的 ref>" }`（`pptx_check` / `pptx_create` 都可用）会确定性提取配色 / 字体 / 字号（第一版不提取渐变、图表、装饰与版式映射；缺失角色用可信预设 fallback）。
  - notes 会给出 `模板风格提取：…（confidence …；fallback 预设 …）`、`模板提取证据：…` 与 `风格来源：模板 …`；完整推断见 spec.inferenceNotes。
  - 模板自身对比度不达标会直接报 `风格校验失败`（不自动改色、不静默替换品牌色）：显式传 `style` 覆盖不合规槽位，或换模板。
  - `templateRef`（文档结构/母版）与 `style.template`（视觉规范）可以同时用，notes 会分别说明来源；copy 模式下不重新应用提取风格（warning）。

### 第 2 步：写 DeckPlan（先规划整份汇报，再写页面）

**先规划、再生成**：DeckPlan 说明整份汇报的目标、议程/章节树、每部分篇幅预算、每页要表达的核心观点/证据/结论；不能用「先写 14 页再补结构」。

`pptx_check({plan})` / `pptx_check({plan, pages})`（可选）与 `pptx_create({plan, pages})` 使用同一套校验：

```json
{
  "v": 1,
  "goal": "说明全年经营结果并给出 2026 年增长规划",
  "coreHook": "守住会员基本盘，提升渠道与促销效率",
  "agenda": [
    { "id": "annual", "title": "年度经营成绩", "pageBudget": { "min": 3, "target": 4, "max": 5 } },
    { "id": "member", "title": "会员增长与价值", "pageBudget": { "min": 2, "target": 3, "max": 4 } }
  ],
  "pages": [
    { "id": "p1", "title": "封面", "type": "cover", "pageRole": "cover", "layout": "cover_typography_hero", "brief": "封面标题与副标题", "contentDensity": "low" },
    { "id": "s1", "title": "年度经营成绩", "type": "content", "pageRole": "section", "agendaId": "annual", "layout": "section_divider", "brief": "章节标题与说明", "contentDensity": "low" },
    { "id": "c1", "title": "华东和华南贡献主要营业额", "type": "data", "pageRole": "data", "agendaId": "annual", "layout": "kpi_cards_row",
      "keyMessage": "华东和华南是全年营业额主要贡献区域", "evidence": ["华东营业额：550.4 万元", "华南营业额：420.6 万元"], "takeaway": "下一年度优先保障核心客户和渠道资源", "brief": "区域营业额对比", "contentDensity": "medium" }
  ]
}
```

硬规则（不通过会阻断）：
- 叶子议程（无子议程）必须有**章节入口**（该议程下 `pageRole:"section"` 页，或标题与议程同名的页面）+ 至少一张**实质内容页**（`content`/`data`），议程覆盖率必须 100%；
- `content`/`data`/`section` 页必须归属存在的 `agendaId`，不能有孤立页；章节顺序必须与 `agenda` 顺序一致，不能回跳；
- 议程可用 `parentId` 表达两级章节树（Part → 二级章节）；`pageBudget` 为 `{min,target,max}`：>max error、<min error、<target warning；章节页计入对应议程预算，cover/agenda/closing/appendix 不计入；用户指定页数仍以 `length` 为最高优先级；
- `content`/`data` 页必填 `keyMessage`（不能只是标题复述）、`evidence`（至少 1 项）、`takeaway`、`brief`、`contentDensity`；
- 实际页面必须通过 `planPageId` 与 `plan.pages[].id` 稳定对账（按顺序 1:1，页数/顺序/标题/type/layout/agendaId 一致）；实际页面可见文本必须包含该页的 `keyMessage`、全部 `evidence`、`takeaway`，只有标题没有论据/结论会报「内容未落实 DeckPlan」；
- 内容与版式适配（P1-A）：`contentDensity:high` 配低密度版式、计划证据数或实际 items/images 超出所选版式容量 → 在 plan/plan+pages 检查中报 error 并给出保留/丢弃数与改版式/拆页建议（不再只 warning）；
- 旧 `outline` 仍兼容（用于旧流程/导入），新流程以 DeckPlan 为规划源。
- 最终整份质量门禁：`pptx_check({ plan, pages, style, quality: true })` 汇总 DeckPlan 覆盖、原始排版格式、样式/版式参数、页面内容阻断、长度契约（并带 warning 计数/建议）；只有通过后才交付；
- 文本容量预测：`pptx_check({ pages, style, fit: true })` 输出预计占用行数/可容纳行数/超出量与处理建议（warning，不自动改写/缩小字号）；
- 图表规范：`nativeChart: true` 默认不写图表内部标题（避免与页面标题重复）；需要内部标题时显式给 `chartTitle`（不得与页面标题相同）；图表页建议在 evidence/body/footnote 说明系列名称、单位/数据口径与时间范围（缺失会在 plan+pages 中给 warning）。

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

版式参数（可选，页级，三个都只影响这一页）：

| 参数 | 取值 | 作用 |
| --- | --- | --- |
| `density` | `airy` / `normal` / `dense` | 内容盒按画布中心缩放（±6–8%）；全出血封面/全图不动 |
| `tone` | `light` / `dark` | 用同一预设的深/浅 token 互换（深色页不必换风格） |
| `decor` | `none` / `line` / `block` | 覆盖预设的装饰线/色块 |
| `align` | `left` / `center` / `asymmetric` | 只动标题：居中 / 贴左并收窄到 68%（刻意失衡） |
| `imageRatio` | `1:1` / `4:3` / `16:9` / `full-bleed` | 单图版式（如 `left_text_right_image`）的图位比例 |
| `imageTint` | `#RRGGBB` / `#RRGGBBAA` | 图片色调蒙层（建议带 alpha，如 `#0E1A2B66`）；对每张图叠同尺寸色块 |
| `imageStyle` | `{duotone:[#RRGGBB,#RRGGBB]}` / `{brightness:-1..1, contrast:-1..1}` | **原生**双色调与亮度/对比度，写进 OOXML，PowerPoint 与预览一致 |

```json
{ "layout": "three_column_cards", "density": "dense", "tone": "dark", "decor": "none" }
```

一页最多一个参数变化；整份 deck 别频繁切 `tone`（读者会晕）。非法取值 `pptx_check` 会提示并忽略。

图片处理示例（`imageStyle` 对整页所有图片生效，墨迹除外）：

```json
{ "layout": "left_text_right_image", "image": "https://…/plant.jpg",
  "imageStyle": { "duotone": ["#0E1A2B", "#FFB000"], "contrast": 0.1 } }
```

- 品牌照片去色：`{ "duotone": ["#0E1A2B", "#FFB000"] }`（深色→浅色映射，颜色取自品牌）；
- 压暗背景图：`{ "brightness": -0.2, "contrast": 0.05 }`；
- 需要“半透明色块蒙层”而不是双色调时用 `imageTint`。

- `items` 的数量决定栏数（2 / 3 / 4 项都支持）；`items[].value` 是**大数字**，`items[].title` 是卡片标题，`items[].note` 是说明（可多行）
- 文字类页面用 `body`（字符串数组，每项一条项目符号）
- 不要为了"信息全"把 8 条挤进一页：一页一个结论，多的拆页
- 需要图就传 `image`（见下节），版式会用它；想让它按页检索，就在页面里给 `imageQueries: ["检索词"]`（camelCase，和 `image` 同级）——`pptx_assets` 会把它们当 `queries` 回给你

### 第 3.5 步：先看素材计划

```text
pptx_assets({ ref, pages, style: "consulting-navy" })
```

返回每页 `requiresImage / images / missing / hasCaption / queries / warnings`。
`queries` 来自页面上的 `imageQueries`；`missing: true` 且有 queries 的页，按下面的顺序找图：

```text
web_search({ query })                 # 1. 先找文章页（topic 类主题用 site 限定到权威站）
browser_open / browser_extract        # 2. 从文章里抽图：alt 当图注，pageUrl 当来源
web_image_search({ query, site })     # 3. 文章里抽不到才用图片搜索
read(<候选缩略图>)                    # 4. 看候选 → 选定后看全尺寸
```

结果里带 `★` 的是设置里的偏好站点（权威媒体/官网），优先从它们的文章取图；
没有 `★` 也能用，只是图注里要把站点写清楚。

三者都拿不到就**改用无图版式**，不要带着缺图 create，更不要编 URL。

### 第 3.6 步：往已有 deck 里插图（模板/改稿场景）

**能插。** 图片走两条路，都不需要你手写 base64（`ref` 必须已在页面里打开）：

```text
# bash / ws 写法
ws pptx/pptx insertImage file:///w/a.pptx --slide 0 --image "https://…/a.jpg" \
  --box '{"x":"0px","y":"0px","cx":"1280px","cy":"480px"}' --fit contain
ws pptx/pptx replaceImage file:///w/a.pptx --slide 2 --element e_ab12 --image "assets/p02.jpg"

# 宿主义把命令挂成工具时（没有这种工具就只能用上面两行）
pptx_insertImage({ ref, slide: 0, image: "https://…/a.jpg",
                   box: { x: "0px", y: "0px", cx: "1280px", cy: "480px" }, fit: "contain" })
pptx_replaceImage({ ref, slide: 2, element: "e_ab12", image: "assets/p02.jpg" })
```

- `image` 接受 **URL / `file://` / 相对 deck 目录的路径 / data URL**；网络图由插件下载（带 SSRF 与 20MB 限制）。
- `box` 的数字是 EMU，也可以写 `"640px"`、`"5cm"`；**不传就居中占画布 80%**。
- `fit: "contain"`（默认）按图片比例内接、不拉伸；`fit: "fill"` 直接填满框（可能变形）。
- 元素 id 用 `pptx_read({ what: "slides" })` 取；插入后要微调位置/裁切用 `pptx_apply`（`setTransform` / `setPictureSrcRect`）。

**不要**试图用 `addPicture` op 直接塞 base64：它被标成不适合模型（1MB 级 base64），所以不在 op 目录里。
也不要因为 insert 组里看不到图片 op 就下结论"插不了图"——入口就是上面这两条命令。

### 第 4 步：先 check 再 create

```text
pptx_assets({ ref, pages, style })                  # 素材计划：queries / missing
pptx_assets({ ref, pages, visual: "web", pick: [...] })  # 记下入选素材（visionApproved: true）
pptx_check({ pages, outline, style: "consulting-navy", length: "12" })
pptx_create({ ref, pages, style: "consulting-navy", length: "12" })
open(ref)                                                  # render 需要页面
pptx_render({ ref })                                       # PNG 落 .workstudio/tmp/pptx/<hash>/
read(<render 返回的 page.ref>)                               # 真看图：封面/正文/数据/结尾
pptx_check({ audit: true })                                # 几何审计
pptx_review({ ref, verdicts: [...] })                      # 视觉评审回执（绑定当前版本）
pptx_apply({ ref, commands: [...] })                       # 有阻断项时：版本变 → 回 render 重评
pptx_check({ ref, deliver: true })                         # 无回执 / 回执过期 → 拒绝
```

四个卡口（不是建议，是命令行里硬编的）：

- `visual` 没定 + 有图版式 → `create` 记 warning，`strictAssets: true` 时直接拒；
- `visual` 是 `web`/`stock` 时，页面里的图必须来自 `assets --pick`，否则 `create` 报 `asset.unverified`；
- `pick` 里 `visionApproved` 不是 `true` → `assets` 报 `asset.unconfirmed`；
- 没 render 就 `review` → `visual.not-rendered`；apply 后没重评就 `check --deliver` → `visual.stale-review`。

`pick` 每项建议带 `source` 和 `license`：`source` 取 `local` / `brand` / `web` / `stock` / `generated` / `graphic` / `provided`；
不填时按 `visual` 和图片地址推断（`web` 图→`web`，data URL→`provided`，本地路径→`local`）。
`license` 记录许可或使用限制（如 `CC BY 4.0` / `internal only`）；`web`/`stock` 图仍必须有 `domain` + `pageUrl`。

渲染产物**不落在 deck 旁边**：默认写进工作区隐藏目录 `.workstudio/tmp/pptx/<8位hash>/pNN.png`
（`out: "beside"` 才写到 deck 旁的 `-render/`）。这些文件不进资源树，也不该用 `open` 打开。
`read` 一个 PNG 会得到图像本身（视觉模型）；用返回的 `pages[].ref` 去读，不要拼路径。

`length` 是长度契约：可以传 `"12"`、`"10-14"`、`"15分钟"`，或
`{ mode: "pages", targetPages: 12 }`。用户指定页数时必须传；`create` 会拒绝
与契约不符的页数（正文含封面/结尾，附录另算）。没给 `length` 时按场景默认，
并在回复里说明。

`strictAssets: true` 时，缺图页会直接拒绝 create；默认只回 warning（notes 里列缺图页）。

`pptx_check({pages, outline, style})` 检查的是**展开后真正会落盘的那一页**（若传 `plan`，每页需带与计划一致的 `planPageId`；`pptx_check({plan, pages})` 还会校验内容落实）：echo 的 `title/type/layout` 与 outline 不符 → error；页面文本缺 outline 标题、outline 计划了图但页面没图 → warning；颜色不在预设调色板 → warning。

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
3. 输出问题清单，不要只写“感觉不好”，并用 `pptx_review` 提交：

```json
pptx_review({ ref, round: 1, verdicts: [
  { "page": 2, "severity": "blocking", "issue": "三栏卡片数字和说明挤在一起",
    "fix": { "kind": "geometry", "op": "setTransform" } },
  { "page": 0, "severity": "ok" }
] })
```

- `page` 是 0-based，**必须覆盖本次渲染过的每一页**；
- `severity`: `ok` / `polish` / `blocking`；
- 回执绑定当前 deck 版本：`apply` 之后字节变了，就必须重新 `render` + `review`；
- 最后用 `pptx_check({ ref, deliver: true })` 收尾：没回执、回执过期、还有 `blocking`、
  渲染页没覆盖全，或网络素材缺出处（`asset.provenance`），都会被直接拒，并告诉你缺什么。
- 交付时 `deliver` 会回 `images: [{page, image, domain, pageUrl, query, caption}]`：
  **回复里的图注就按它写**（`图源：<站点>《标题》`），不要自己重新描述图片来源。

4. `fix.kind` 决定路径：
   - `geometry` / `text` / `color`：用 `pptx_apply` 微调；
   - `structure`：回到 outline/pages 重写这一页，不要硬用 apply 堆形状。
5. **机械规则**：只有 `blocking` 才触发 `pptx_apply`；`advisory`（warning）不触发重写。
   `pptx.check` 的 `blocking:` 行 = 不可交付（对比度/空文本/文字超限/字体回退/图片裁切过度），
   `warning:` 行 = 建议。改完只重渲染改动页，再复评；**最多两轮**，两轮后仍有 blocking 就停下来
   报告问题，不要继续堆形状。

不要为了“让 diff 通过”而改页面；也不要因为“看起来没变”就跳过评审。
版式由内容和结论决定，不要套固定“好页面样本”。

## 版式库（27 种，`layout` 只能取这些）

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
| `org_chart` | 组织架构 / 团队层级 / 汇报关系（三层层级 + 连接线） | `params.items`（单根、总节点 ≤12、深度 ≤3） |
| `roadmap` | 项目路线 / 里程碑 / 多阶段交付计划 | `params.phases`（2–5 阶段，每阶段 1–4 项） |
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

### 参数化版式（`page.params` 独立对象）

参数化版式的语义内容写在 `page.params`（**不要**塞进 `items/body`，也不要写坐标）；校验在 `pptx_check({pages})`、`pptx_check({outline})`（带完整 params 时）与 `pptx_create` 共用：缺失/超限/类型错误 → **error 并带字段路径**（如 `params.items[0].children[0].name`），未知字段 → warning，**不会静默截断/丢弃**。给固定版式传 `params` 只会 warning 忽略。

**`org_chart`（组织架构 / 汇报关系）**

适用：3 层或 5 人以上、需要表达汇报关系与层级的组织架构/团队结构；不适用：≤4 人简单平铺（用 `team_grid`）、并列要点/成本项（用 `three_column_cards`）、超过 12 节点或 3 层（拆页）。注意 `three_column_cards` / `team_grid` 超过 4 项会静默截断——不要用它们装组织架构。

```json
{
  "layout": "org_chart",
  "type": "content",
  "title": "区域运营组织架构",
  "params": {
    "items": [
      {
        "name": "陈静", "role": "总经理", "note": "区域运营",
        "children": [
          { "name": "李航", "role": "销售总监", "children": [{ "name": "王敏", "role": "华东经理" }, { "name": "赵磊", "role": "华南经理" }] },
          { "name": "周婷", "role": "运营总监", "children": [{ "name": "孙博", "role": "交付经理" }, { "name": "吴倩", "role": "客服经理" }] }
        ]
      }
    ]
  }
}
```

边界示例：最小 1 个根节点 `{"params":{"items":[{"name":"独任","role":"负责人"}]}}`；最大 12 节点 / 3 层（`role`/`note` 可省略，省略会汇总为一条 notes 并按紧凑布局呈现）。

错误示例（会被 `check`/`create` 拒绝，不会生成缺内容的页面）：
- 13 个节点或 4 层：`params.items: org_chart 节点总数 13 超出上限（≤12 节点），建议拆页或改用 three_column_cards`；
- 2 个根节点：`params.items: org_chart 只支持 1 个根节点（当前 2 个）；请合并为单一根节点或拆页`；
- 节点缺姓名：`params.items[2].name: 必填非空字符串`。

**`roadmap`（项目路线图 / 里程碑）**

适用：2–5 个阶段、每阶段 1–4 项交付物/要点的路线图、里程碑或实施计划；不适用：3–5 步单线流程（用 `timeline_horizontal`，注意它只保留前 5 步且不会报错）、并列要点（用 `three_column_cards`，≤4 项）、6 个阶段以上请拆页。`roadmap` 超限会报错，不会静默截断阶段或条目。

```json
{
  "layout": "roadmap",
  "type": "content",
  "title": "实施路线图",
  "params": {
    "phases": [
      { "name": "启动", "period": "2026 Q1", "items": ["需求调研", "架构设计", "试点团队"] },
      { "name": "试点", "period": "2026 Q2", "items": ["核心功能", "A/B 验证", "反馈收集"] },
      { "name": "推广", "period": "2026 Q3", "items": ["全量上线", "培训体系", "指标看板"] }
    ]
  }
}
```

`name` / `period` / `items` 中已提供但为空字符串或纯空白都按非法内容报 error（可选字段请直接省略）。

边界示例：2 个阶段、每阶段 1 项且省略 `period`：`{"params":{"phases":[{"name":"启动","items":["立项"]},{"name":"上线","items":["发布"]}]}}`（省略 period 会汇总为 notes，列头仅显示阶段名）；最大 5 阶段 × 每阶段 4 项。

错误示例（会被 `check`/`create` 拒绝，不会生成缺内容的页面）：
- 6 个阶段：`params.phases: roadmap 阶段数 6 超出上限（最多 5 个阶段），建议拆页或改用 timeline_horizontal`；
- 某阶段 5 项：`params.phases[1].items: roadmap 阶段条目数 5 超出上限（每阶段 ≤4 项），建议拆页或合并条目`；
- 空条目：`params.phases[0].items[1]: 不能为空`；
- 未知字段：warning 并忽略（如 `params.phases[0].owner`）。

**不写 `layout`** 时会按内容自动挑（首页封面 / 末页结尾 / 3 项→三栏 / 2 项→对比 / 1 个 value→大数字 / 图+正文→图文 / 其余→项目符号）。自动挑能跑，但**显式写版式更稳**，也才好让 outline 校验版式变化。

**版式建议是 advisory**：`check({styles:true})` 里的 `推荐版式（advisory，不是限制）` 与预设的 `layouts` 只是建议排序；上表任何合法版式都可以用，选了不在推荐列表里的版式不会报错（只有不存在的版式名才会被 check 报错）。

## 风格 = 色 + 字 + 尺度 + 装饰规则

预设清单与每套的色/字/尺度/装饰 token 以 `pptx_check({styles:true})` 输出为准（不要在 SKILL 里维护静态表）。想在预设上改一两个色：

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

要改风格，优先在预设上做受限覆盖（不写完整 StyleSpec）：

1. `style: { preset: "consulting-navy", colors: { accent: "#0F766E" }, font: { title: "Georgia" }, backgrounds: { cover: "#123456", content: "#F5F5F5" }, chart: { series: ["#2563EB", "#0F766E", "#D97706"] } }`；
   覆盖会做对比度/字号/版式名校验，不达标直接报错（不静默改值），`notes` 里会给出字体解析结果（写入名称 vs 实际可用性 unknown）；
2. 需要完全自由排版时才用**低层 `elements`** 自己写颜色与坐标（见文末），此时 `layout` 不生效；
3. `style` 传纯文本（style.md）只会按里面的色值做调色板检查，不改变配色。

## 数字与文本排版规范（P0-A 硬规则）

- 数字与中文单位/量词之间必须有一个半角空格：`550.4万元` → `550.4 万元`、`2025年` → `2025 年`、`第1季度` → `第 1 季度`、`10–20人` → `10–20 人`；`44.9%` 保持不加空格；`Q1`/`VIP5`/`SKU-001`/日期/时间/电话/编号/URL/email/路径不拆分。
- 普通数量/金额/人数等整数 ≥4 位加千分位：`1200万元` → `1,200 万元`、`10000人` → `10,000 人`；年份（`2025 年`）、日期、电话/账号/编号、百分比不加千分位。
- 中英文在明确语言边界加空格：`AI技术` → `AI 技术`、`2025年度AI发展` → `2025 年度 AI 发展`；保护区（URL/email/路径/行内代码/产品编码）原样保留。
- `pptx_create` / `pptx_apply` 会自动规范化文本并在 notes/回执写修改数量与示例；`pptx_check({pages})` 检查**原始输入**是否符合规范，未规范化报 `blocking` 且不自动修复（先改输入或让 create 规范化后复查）。
- 直接编辑器 UI 内的手工输入插件无法拦截，由 `pptx_check` / 几何审计检测。
- `pptx_check({audit:true})` 额外做实际文字区域检查（blocking）：标题孤字/孤立单位、实际文字碰撞（基于字形墨迹区域而非容器矩形）；既有旧版式问题登记在 `docs/pptx-typography-layout-known-issues.md`。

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
- `command.page-unavailable` = 文档没打开，或页面已与插件失联（插件被重载过）→ 先 `open(ref)`；
  仍不行就让用户关闭该标签页重开；**不要**反复点 open，也不要回退别的写路径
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
| 没有可用素材且页面计划需要图 | **主视觉图片用哪种方式获取？**（首轮就问，与长度/气质同一张卡） | `web` → 网络真实图片 → 先检索文章再抽图，带出处 · `ai` → AI 生成 → 需宿主配图像模型，没有就退回图形 · `graphic` → 纯图形设计 → 图表/大数字/色块 · `provided` → 我自己提供 → 放进工作区后按路径引用 | 最后才问 → 已建好的 deck 只能返工；或模型开始凭记忆编图片 URL |
| 场景不明确 | 想要什么气质？ | `consulting` → 克制可信 · `product` → 科技暗色 · `editorial` → 温暖叙事 · `minimal` → 极简 · `brand` → 按品牌 VI | 风格与场合不匹配 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| `length` | 汇报 10–12 页；路演 6–8 页；培训 18–24 页 | 场景默认，回复里说明 |
| `template` | 无品牌模板时用 `consulting-navy` + from-scratch | 最稳的通用风格 |
| `materials` | 默认 `graphic`：不靠照片，先立住版式；用户选了 `web`/`ai` 再补图 | 不返工，不摆灰图 |
| `tone` | 按场景推断，默认 `consulting` | 不打断用户 |
| `density` | `normal` | 可读性优先 |

### 4. 硬规则（违反任何一条，宁可交付无图版式）

1. **图片 URL 只能来自两处**：`web_image_search` / `browser_extract` 的候选，或用户明确给的路径。不得凭记忆写 `https://images.unsplash.com/photo-…` 这类地址——你无法确认它指向什么。
2. **有图页必须真的看过**：先看候选缩略图选图，再看全尺寸确认（水印/模糊/裁切）。工具回 `visionAvailable=false`（当前模型无视觉）时，**不得**把候选放进有图页，直接改无图版式并说明。
3. **看图用 `read`，不要用文字猜**：`browser_read` 的 markdown、`alt` 文本只能当筛选线索，不能当“已确认”。
4. **`check --audit` 通过不等于检查通过**：没 render、没看图，就只能说“已完成，未做视觉核对”。
5. **图注必须带来源**（`图源：<站点>《标题》`）；网图只适用于内部使用。

### 5. 不要问

- 文件名、保存位置：从工作区与用户这句话推断。
- 命令怎么调：`ws --help` 与命令描述里已有。
- 能从 `ls` / `read` / `ws --help` 查到的东西。
- 用户已经说过的参数。
- 已有预设能推断的色板/字体。
- 同一轮已经答过的问题。
