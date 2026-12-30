---
name: pptx
description: 编辑或新建 .pptx 演示文稿时使用：模板改稿、风格选型、DeckPlan 规划、版式生成、排版校验与视觉评审交付；非 pptx 文件、纯文字草稿或只需解释概念时不用。
version: 1.0.0
tags: [pptx, presentation, slides]
capabilities: [pptx.guide, pptx.read, pptx.locate, pptx.check, pptx.assets, pptx.render, pptx.review, pptx.insertImage, pptx.replaceImage, pptx.create, pptx.apply]
---

# PPTX 演示文稿

## 何时使用 / 何时不用

- 使用：编辑/新建/改稿 `.pptx`（含 `.pptm/.potx/.ppt/.odp` 导入副本）；套用模板或品牌规范；按内容生成整份演示文稿；检查排版/版式/内容质量；渲染评审和交付前检查。
- 使用：用户给出主题或数据，需要从风格、DeckPlan、版式、素材到页面的一体化产出。
- 不使用：非演示文稿任务；用户只要纯文字草稿或一段 Markdown（按普通文本处理）；只需解释 PPT 概念而不读写文件。
- 不使用：用户只问命令用法——先查 `ws --help pptx` 或 `references/`，不要创建文件。

## 工作流

1. **确认文件与入口**：已有 `.pptx` 且要改稿 → `read --what context`；有模板 → 宿主 `copy` 后再改（或 `create --templateRef`）；无模板 → 设计稿路径，不要退回纯文字稿。编辑只发生在已打开的页面里；禁止用 `write`/`edit` 改 `.pptx`。
2. **定风格**：调用 `check --styles`（传 `style` 可取当前风格三个 artDirection），按 scene/受众选择 preset；需要方向样板时先出「封面 + 一页正文」3 个方向让用户选；已有 StyleTemplate/Brand Kit/品牌模板优先。详见 `references/style.md`。
3. **先规划 DeckPlan**：先写 `plan`（goal/coreHook/agenda/pages），再写 pages；议程覆盖 100%、无孤立页、实质页必须有 keyMessage/evidence/takeaway/brief/contentDensity；实际页面用 `planPageId` 对账。`outline` 只兼容旧流程。详见 `references/planning.md`。
4. **选版式与素材**：按内容显式选 `layout`（27 种，见 `references/layouts.md`）；有图先 `assets` 列素材计划并确认 `visual`/`pick`，无真图改用无图版式，严禁编图片 URL 或写 base64。
5. **写 pages 并检查**：先 `check --plan ... --pages ... --style ... --quality true`；可选 `--length`、`--fit true`；有 blocking 先改输入（`check` 不自动修复），不要带错生成。详见 `references/planning.md`。
6. **生成与看图**：`create --ref <新文件>` 后 `open` 页面 → `render` 出 PNG → `read` 真正查看封面/正文/数据/结尾 → `check --audit true`；按阻断项用 `apply` 修，最多两轮客观缺陷。
7. **视觉评审与交付**：用 `review` 提交覆盖本次渲染页的 verdict（`ok`/`polish`/`blocking`）；`apply` 后必须重新 render+review；交付前 `check --deliver true`。详见 `references/assets.md`。
8. **改已有 deck**：`read --what context/slides` 取 `s_*`/`e_*` → `guide` 取 schema → `apply` 事务提交；跨批结构修改重新 read。详见 `references/editing.md`。

## 命令选择

| 任务 | 命令 |
| --- | --- |
| 查 op/命令 schema（改已有 deck 前） | `ws pptx/pptx guide <ref> --group <group>` / `--op <op>` |
| 读上下文/页面/检索 | `ws pptx/pptx read <ref> --what <context|slides|slide|outline|find|audit>` |
| 定位并跳转 | `ws pptx/pptx locate <ref> --locator <locator>` |
| 检查/风格/规划/质量门禁 | `ws pptx/pptx check <ref> --styles true` / `--plan ... --pages ... --quality true` / `--audit true` |
| 素材计划与入选记录 | `ws pptx/pptx assets <ref> --pages ... --visual <web|local|...> --pick ...` |
| 新建/写入 | `ws pptx/pptx create <new-ref> --pages ... --style ...`；`ws pptx/pptx apply <ref> --commands '[...]'` |
| 页面渲染与评审 | `ws pptx/pptx render <ref>` → `ws pptx/pptx review <ref> --verdicts '[...]'` |
| 插图/换图 | `ws pptx/pptx insertImage <ref> --slide ... --image ...`；`replaceImage <ref> --element ... --image ...` |

先 `ws --help pptx` 核对命令；未列出的命令不要猜。宿主若把命令直接挂成工具，使用同一命令地址的宿主形式即可；页面与 Agent 走同一命令地址。

### 版式快速选择（共 27 种）

- 封面/章节/结尾：`cover_typography_hero`、`cover_dark_minimal`、`cover_split_color`、`cover_magazine`、`cover_split_image`、`cover_full_image_overlay`、`section_divider`、`closing_thank_you`、`closing_cta`。
- 并列/对比/卡片：`three_column_cards`（2–4 项）、`two_column_comparison`（2 项）、`two_by_two_grid`（4 项）、`team_grid`（2–4 项，小团队）、`before_after`、`timeline_horizontal`（3–5 步）、`agenda`、`quote`、`hero_big_number`。
- 数据/图文：`kpi_cards_row`、`chart_with_insight`（加 `nativeChart:true` 原生图表）、`data_table`（加 `nativeTable:true` 原生表格）、`image_grid`、`left_text_right_image`、`full_image_text_overlay`、`title_and_bullets`。
- 参数化版式：`org_chart`（`page.params`，单根、总节点 ≤12、深度 ≤3；≤4 人平铺用 `team_grid`）、`roadmap`（`page.params.phases`，2–5 阶段×每阶段 1–4 项；3–5 步单线用 `timeline_horizontal`）。`params` 缺字段/超限报错带路径，不静默截断；固定版式传 `params` 只 warning。完整示例/错误见 `references/layouts.md`。

## 提问建议

### 判断规则

- 用户已明确页数/时长/模板/素材/气质，或能从 `ls`/`read`/`ws --help` 查到的，不问。
- 只有下表信息缺失且不同取值会改变 `copy`/`create` 入参时才问；能取默认值就取默认值。

### 必须确认

| 何时问 | 题干 | 选项（value → 展示 → 说明） | 缺失时的后果 |
| --- | --- | --- | --- |
| 用户未说长度 | 这份 deck 想要多长？ | `short` → 6–8 页 → 约 10 分钟 · `medium` → 10–14 页 → 约 15–20 分钟 · `long` → 18–24 页 → 约 30 分钟 · `custom` → 自定义 → 输入页数或时长 | 结构/密度不匹配 |
| 无模板且用户未提 | 有没有品牌母版/模板？ | `existing` → 有 .pptx 模板 → copy · `brand-kit` → 只有品牌资产 → Brand Kit · `none` → 没有 → 内置预设 · `draft` → 先做草稿 → 文字稿 | 路径/品牌不一致 |
| 无可用素材且需要图 | 主视觉图片怎么来？ | `web` → 网络真图 → 检索文章抽图带出处 · `ai` → AI 生成 → 需宿主图像模型 · `graphic` → 纯图形 → 图表/大数字/色块 · `provided` → 用户提供 → 工作区路径 | 返工或编造 URL |
| 场景不明确 | 想要什么气质？ | `consulting` → 克制可信 · `product` → 科技暗色 · `editorial` → 温暖叙事 · `minimal` → 极简 · `brand` → 按品牌 VI | 风格不匹配 |

### 默认值

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `length` | 汇报 10–12 页；路演 6–8 页；培训 18–24 页 | 未给时按场景取，回复说明 |
| `template` | 无模板用 `consulting-navy` + 从零设计 | 有模板/Brand Kit 优先 |
| `materials` | `graphic`（不依赖照片） | 用户选 web/ai 再补图 |
| `tone` | `consulting` | 按场景推断 |
| `density` | `normal` | 可读性优先 |

### 不要问

- 用户消息已给出的参数；能从工作区文件或 `ws --help` 直接确认的信息；只影响观感、不影响正确性的选择。

## 默认值

缺失参数、用户委托或未指定时采用上表默认值；实际使用了哪些默认值要在回复中说明。`length` 未给时按场景默认；`template` 有模板/Brand Kit 时按模板走，不套默认预设；`materials` 默认为 `graphic` 时不要硬找无关照片。

## 异常与恢复

| 失败形态 | 处置 |
| --- | --- |
| `command.page-unavailable` | 先用宿主 `open(ref)` 打开；仍失败则是页面失联，让用户关闭该标签页重开，不反复 open、不改走 write/edit。 |
| `command.stale` / `command.stale-index` | 重新 `read` 取最新状态，再重发修改；不要重放旧批次。 |
| `command.timeout` / `command.too-large` | 前者先 read 确认后重试；后者拆批（每批 ≤200）或压缩文件（≤64MB）。 |
| `check` 报 blocking/`plan`/`layout` 错误 | 按字段路径改输入（`check` 不自动修复）；版式参数错误读 `references/layouts.md`，内容/计划错误读 `references/planning.md`。 |
| 素材/交付卡口拒绝（asset.unverified / asset.unconfirmed / visual.stale-review 等） | 按回执补齐 `assets --pick`（visionApproved+source/license）或重新 render+review；未看图只说明“未做视觉核对”。 |

## 边界与禁止

- **禁止**对 `.pptx` 用 `write`/`edit`；只能通过 `create`/`apply`/`insertImage`/`replaceImage` 与已打开页面写入；改文件前先读/查看。
- `apply` 每批 ≤200 条，一条被拒整批回滚；`target.slide` 用 `s_*`/0-based，`target.el` 用 `e_*`；跨批结构修改重新 read；插入 slide 不要同批编辑新页。
- 不要编造图片 URL、base64、预设 ID、版式名、命令或 op；目录/命令手册里没有的不要臆造。没有真图改用无图版式。
- 不自动改写用户文案、不静默缩小字号、不为了过门禁删内容；最多两轮客观缺陷修复，两轮后仍有 blocking 停止报告。
- 不做像素 diff 门禁；旧 48 组预设 hash/旧版式允许项与 P0/P1/P3 冻结规则不放宽；不新增第 28 个版式或未被要求的视觉参数。
- 不把业务文案、路径或用户数据写进产出的文档/示例；不声称未做的视觉核对或未运行的检查。

## 参考资源

- `references/planning.md`：写 DeckPlan/outline、质量门禁（quality/fit）、排版规范与图表规范时读取。
- `references/layouts.md`：选版式、`page.params`、参数化版式边界与页面参数示例时读取。
- `references/style.md`：风格预设/artDirection、StyleTemplate/Brand Kit、style 覆盖与设计底线时读取。
- `references/assets.md`：素材计划、图片插入/替换、视觉评审 verdict 与交付卡口时读取。
- `references/editing.md`：改已有 deck 的 op 组、低层 `elements`、批处理与错误示例时读取。
- `references/design.md` / `references/spec.md`：需要完整设计流程与低层字段参考时按需读取。
- `examples/deckplan-pages.md`：DeckPlan+pages 最小可运行示例。
- `examples/org-chart.md` / `examples/roadmap.md`：参数化版式输入示例。
- `examples/review-deliver.md` / `examples/template-edit.md`：评审交付与模板改稿流程示例。
