# 风格、方向与视觉规范

## 选风格（一次，1 分钟）

预设清单、场景推荐、视觉属性、artDirection 一律以 `ws pptx/pptx check <ref> --styles true` 实际输出为准（传 `style` 还会给当前风格三个方向）；SKILL 不维护第二份预设表，不自行推导未列出的配对。

流程：

1. 按内容/受众/场景判断 scene（business / finance / gov / tech / education / creative / health / print）；
2. 调用 `check --styles true` 取最新指南；
3. 看该 scene 的默认预设与备选预设（推荐排序，不是白名单）；
4. 结合 PresetGuide 的适合/避免场景、视觉特征、推荐版式判断；
5. 查看当前基准风格的三个 artDirection，必要时换方向；
6. 确定 preset 与方向后再写 outline/DeckPlan 和逐页内容；
7. 预设的 `layouts`/`layoutPreferences` 只是 advisory，27 个合法版式都可用。

稳定原则：先看受众与内容属性，不凭预设名猜效果；数据密集页优先可读性；正式/政务避免过度装饰；整份保持同一预设基调，个别页用 `tone/density/decor` 做节奏；用户有模板/品牌规范时按模板/Brand Kit，不自行挑预设；推荐不是限制。

降级：`check --styles` 失败时不要编造预设 ID/颜色 token/方向配对，可用已知合法预设作为临时 fallback 并告知用户动态指南暂不可用。

## 先给方向，再写整份（推荐）

同一内容先给 3 个方向，每个只出「封面 + 一页正文」样板，选定后再展开全 deck。直接取 `check --styles true --style <当前风格>` 输出里的 art directions（同一输入固定，`dir-1` 基准、`dir-2/3` 跨风格搭档）；字段形状以命令输出为准，不自己编造配对：

- 三个方向至少 tone/density/decor 与预设 token 多项不同，不要只换强调色；
- 样板只写封面 + 一页内容，不要先生成 20 页再挑；
- 用户选 `dir-2` 后把该方向参数写进每页（或整份统一 style，个别页再覆盖）；
- 用户明确给模板/品牌规范时跳过此步；指南不可用时按已知合法预设出样板并说明。

## 复用已有风格

- **StyleTemplate**：用户点名已保存模板时传 `style_template: "<id 或名称>"`（check/create 支持；找不到/重名/校验失败会直接报错并列出可用项，按精确 id 重试）。优先级：`预设 < style_template < Brand Kit < 显式 style 覆盖`；同时传 `style` 时只当字段级覆盖（`style.preset` 或字符串预设名会被忽略并 warning）。`style_template` 不能与 `style: { template: ... }` 同用；`templateRef` 复制模板结构时不会重新应用 `style_template`（会 warning）。
- **从模板文件提取风格**：`style: { template: "<模板 .pptx/.potx 的 ref>" }` 确定性提取配色/字体/字号（第一版不提取渐变、图表、装饰与版式映射；缺失角色用可信预设 fallback）。notes 给出 `模板风格提取`/`模板提取证据`/`风格来源`；对比度不达标直接报错，不自动改色，可显式 `style` 覆盖不合规槽位或换模板。
- `templateRef`（文档结构/母版）与 `style.template`（视觉规范）可同时用，notes 分别说明；copy 模式不重新应用提取风格（warning）。

## 受限覆盖与 Brand Kit

优先在预设上做受限覆盖，不写完整 StyleSpec：

```json
{ "preset": "consulting-navy", "colors": { "accent": "#0F766E" }, "font": { "title": "Georgia" }, "backgrounds": { "cover": "#123456", "content": "#F5F5F5" }, "chart": { "series": ["#2563EB", "#0F766E", "#D97706"] } }
```

覆盖会做对比度/字号/版式名校验，不达标直接报错（不静默改值）；notes 给字体解析结果（写入名称 vs 实际可用性 unknown）。需要完全自由排版时才用低层 `elements` 自己写颜色与坐标（见 `references/spec.md`）。`style` 传纯文本（style.md）只按里面色值做调色板检查，不改变配色。

Brand Kit（`brand.colors` 低于显式 `colors`，`logo` 放封面/章节/结尾右上角，`productImages` 在图片版式无 image 时兜底；只接受本地路径/file:// 或 data: URL）：

```json
{ "preset": "minimal-mono", "brand": { "name": "Acme", "colors": { "accent": "#E4572E", "bg": "#FBF7F0" }, "fonts": { "title": "Georgia", "body": "Arial" }, "logo": "./brand/logo.png", "productImages": ["./brand/product-1.jpg"] } }
```

## 设计底线（这些是缺陷，不是风格）

- 每页都是「色块 + 粗副标题 + 描述」列表；封面只有标题 + 副标题；
- 卡片左边细竖条/顶上色条、装饰角块、每页顶栏；
- 彩虹卡片（每项一个颜色）；强调色超过两个；
- 整页内容挤在上半页下半留空；正文默认 12pt 铺满；
- 用灰块假装照片或用无关通用图凑数；
- 一页里两段话说同一件事（副标题复述图表标题）；同一层级用不同字号。
