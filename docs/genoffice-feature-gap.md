# GenOffice 功能缺口（对照上游最新代码）

对照对象：**上游工作副本 `D:\DevProgram\genoffice`**（`f444c55a`，2026-12-11），
本地 pin 是 `f6c2358c`（2026-11-17）。**中间 221 个提交**。

这份文档只回答一件事：**上游有、我们没有的「功能」**。不列代码差异、不列文件行数。

## 0. 怎么判定的（可复跑）

三条互相独立的证据，缺一条不下"确认缺"的结论：

| 证据 | 怎么取 |
| --- | --- |
| 上游有这个功能 | 上游组件/模块文件存在，且 `i18n/{ribbon,app}/zh.ts` 里有对应文案键（键名 = 功能名） |
| 本地没有这个功能 | 本地同名组件不存在，**且**本地对应 i18n 前缀键数为 0（UI 入口不存在） |
| 本地有基础版 | 本地有该前缀的键，但上游新增了一大块（标"部分"） |

```bash
# 上游新增文件 / 各应用覆盖（文件级下界）
node scripts/audit-genoffice-live.mjs --upstream D:/DevProgram/genoffice --write

# 本地 vs 上游 UI 文案键（功能级）
node -e "
const fs=require('fs');const K=f=>new Set([...fs.readFileSync(f,'utf8').matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map(m=>m[1]));
const L=K('packages/docx/src/editor/i18n/ribbon/zh.ts'),U=K('D:/DevProgram/genoffice/apps/docs/src/renderer/i18n/ribbon/zh.ts');
console.log('本地',L.size,'上游',U.size,'缺',[...U].filter(k=>!L.has(k)).length)
"
```

判定口径的限制：文案键缺失 ≠ **入口不存在**。上游会改名（如项目符号的 `ribbonBn*` 在本地叫 `ribbonList*`/`ribbonBulletLibTitle`），
**只比键名会把已有功能算成缺失**。正确做法是看三样东西：组件文件 → 文案**值**（中文标签）→ 调用链
（菜单/按钮的 `onClick` 是否接到实现）。

### 0.1 两条工作规则（本项目）

1. **顺序：先补当前 pin，后升级 pin**。当前 pin 上能做的功能就先做（上游文件在当前 pin 不可用时允许本地实现）；
   需要上游新代码的，等 pin 升级批次一起取，不在升级前重复造一遍。
2. **能 git 的不要 fork**。上游在**当前 pin** 里就有的实现，一律从 `vendor/genoffice` 取（直接 import 或物化），
   本地只写接缝；`vendor/**` 只读，不改、不 checkout 到别的提交。

> 本轮教训：按规则 1，「项目符号和编号」查下来发现**功能已在**（只差统一对话框），说明按 i18n 键名判定的
> “确认缺” 会有假阴性；涉及实现前先按上面三步核一遍入口。

## 1. 数字先摆出来（UI 功能面）

| 范围 | 本地文案键 | 上游文案键 | 缺 |
| --- | ---: | ---: | ---: |
| docx — Ribbon | 1103 | 1760 | **764** |
| docx — 对话框/提示（app） | 576 | 870 | **306** |
| pptx — Ribbon | 773 | 1621 | **946** |
| pptx — 对话框/提示（app） | 279 | 437 | **164** |
| pdf — 查看器 UI | 129 | 130 | **1** |
| xlsx | 物化上游整棵树 | — | 缺口 = pin 后上游新增（§5） |

这些键里 AI 相关只有 2 个（`slides-ribbon`），**不是"AI 没做"造成的**。

---

## 2. 应用与格式：整层能力没有

| 上游能力 | 规模 | 我们的情况 | 判断 |
| --- | ---: | --- | --- |
| `apps/whiteboard`（白板） | 14 个 TS 文件 | 无插件、`claims` 里也没有 | **确认缺**（上游 pin 之后新加的应用） |
| `apps/html`（HTML 文档） | 119 个 TS 文件 | 只取 `html2docx` 转换，没有 HTML 文档插件 | 确认缺（pin 时就存在） |
| `apps/markdown`（Markdown） | 106 个 TS 文件 | 无 | 确认缺（pin 时就存在） |
| `packages/hwp2docx`（韩文 `.hwp`） | — | vendor 没取，插件不认 `.hwp` | 确认缺 |
| `packages/odf2ooxml`（`.odt/.ods/.odp`） | — | vendor 没取 | 确认缺 |
| `packages/pdf2docx`（PDF→DOCX） | — | vendor 没取 | 确认缺 |
| `packages/ppt2pptx`（`.ppt`→`.pptx`） | — | vendor 没取 | 确认缺 |
| `packages/html2docx` | — | vendor 没取 | 确认缺 |
| `packages/doc2docx`（`.doc`→`.docx`） | — | **已用**（docx 插件打开旧版时转换） | 已有 |

`scripts/setup-genoffice.mjs` 的 `SPARSE_PATHS` 只取了 16 个包 + 4 个 apps，上面这些包根本没进 vendor。

---

## 3. docx：缺的功能（按 Ribbon 入口归组）

`0` = 本地 `i18n/ribbon/zh.ts` 里该前缀的键数为 0（入口不存在），组件文件也对不上。

| 功能（用户看到的） | 上游证据 | 本地 | 判断 |
| --- | --- | --- | --- |
| **边框和底纹**（`BordersShadingDialog`、`ribbonBs*` 19 键、边框画笔） | 有 | **段落与单元格都已实现**：段落用 `components/BordersShadingDialog.tsx` + `borders-shading.ts`；单元格用 `components/CellBordersShadingDialog.tsx` + `cell-borders-shading.ts`（逐边开关、线型/线宽/颜色、底纹、预览；表格设计选项卡与开始▸边框都按选区自动选范围），另有 7 条回归测试；缺「应用于：表格」与画笔式逐边点选 | **已交付（单元格对话框）** |
| **项目符号和编号**（`BulletsNumberingDialog`、13 键） | 有 | **已有等价实现**：3 个库下拉（项目符号/编号/多级）+ 5 个对话框（定义新项目符号/编号格式/多级列表、设置编号值、调整缩进）+ 继续/重新开始编号；只缺 Word 那种**统一对话框** | **已有（不是缺）** |
| **比较文档**（`CompareDocumentsDialog`、24 键：浏览/字符级/合并） | 有 | 0 键 | 确认缺 |
| **交叉引用**（`Crossref`、24 键） | 有 | 3 键（只有极简入口） | **部分** |
| **文档属性**（`PropertiesDialog`、23 键：摘要/自定义） | 有 | **已交付**：`components/PropertiesDialog.tsx` + `doc-properties.ts`（摘要/自定义/统计三页；保存走引擎 `SaveOptions.properties`，缺 docProps 部件由引擎连 content-type/rels 一起补），9 条回归测试 | **已交付** |
| **图标库**（`IconsDialog`、21 键、按类别分组） | 有 | 0 键 | 确认缺 |
| **链接/域编辑**（`LinksDialog`、21 键：更新/断开/自动） | 有 | 0 键 | 确认缺 |
| **公式选项**（`Eq`、20 键：断行/对齐/分数线） | 有 | 0 键 | 确认缺 |
| **排序**（`Sort`、20 键：按段落/表格排序） | 有 | **已交付**：`editor/sort-paragraphs.ts`（按上游移植，去掉修订分支）+ `components/SortDialog.tsx`（最多 3 键、类型/方向、标题行、分隔符、区分大小写），入口在开始▸段落与表格布局▸数据；7 条回归 | **已交付** |
| **样式管理器**（`StyleOrganizerDialog`；本地有 StylesPane/32 键） | 有 | 32 键（样式窗格在） | **部分**：缺"管理器/样式集" |
| **压缩图片**（`Reduce`、19 键） | 有 | **已实现**（`PictureDialogs.tsx` 的 `CompressDialog`：100/75/50/25% 重采样 + JPEG q0.85 / PNG 保透，入口在图片区「压缩图片」） | **已交付** |
| **自动更正符号/引号**（`Sp`、18 键） | 有 | 0 键（改走 AutoCorrectDialog 一部分） | 部分 |
| **脚注/尾注选项**（`FootnoteDialog`、17 键：位置/编号/应用于） | 有 | **已交付（文档级）**：`components/FootnoteOptionsDialog.tsx` + `note-props.ts`（位置/编号格式/起始编号/编号方式写入 `word/settings.xml` 的 `w:footnotePr`/`w:endnotePr`；应用后重排正文上标编号），入口在引用▸脚注组；8 条回归。缺「应用于：本节」与脚注↔尾注转换 | **部分（本轮交付）** |
| **筛选**（`Filter`、16 键） | 有 | 0 键 | 确认缺 |
| **绘图网格**（`DrawingGridDialog`、15 键：显示网格线/间距） | 有 | **已实现**（`components/DrawingGridDialog.tsx` + `drawing-grid.ts`：读写 `word/settings.xml` 六项 `w:drawingGrid*`，视图网格按间距/每 n 条/原点绘制；15 键 23 语言） | **已交付**（本轮） |
| **邮件合并规则**（`Rules`、15 键：询问/一次/填充） + 收件人对话框 | 有 | 0 键（面板也缺，见迁移清单 §2.2） | 确认缺 |
| **引文目录 / 索引表**（`Toa`、`It` 共 53 键：标记索引项、引文类别） | 有 | 0 键 | 确认缺 |
| **题注**（`InsertCaption`、`Caption` 共 16 键） | 有 | 7 键 | 部分 |
| **字体替换**（`FontSub`、11 键：永久转换） | 有 | 5 键 | 部分 |
| **断字**（`Hyph`、11 键：自动断字/区域） | 有 | **已交付**：`hyphenation.ts`（settings.xml 四项：`w:autoHyphenation`/`consecutiveHyphenLimit`/`hyphenationZone`/`doNotHyphenateCaps`，屏幕用 CSS 近似）+ `components/HyphenationDialog.tsx`，入口在布局▸页面设置▸断字；6 条回归 | **已交付** |
| **对象对齐/排列**（`Obj`、`Arrange*` 共 26 键：旋转/组合/对齐对象） | 有 | 0 键 | 确认缺 |
| **中文版式**（`AsianLayoutDialogs`、`ribbonAsian*`） | 有 | 0 键 | 确认缺 |
| **选择窗格**（`SelectionPane`） | 有 | 0 键 | 确认缺 |
| **符号插入**（`SymbolDialog`） | 有 | 0 键 | 确认缺 |
| **自动图文集**（`AutoTextDialog`） | 有 | **已交付（本机条目）**：`components/AutoTextDialog.tsx` + `auto-text.ts`（新建存选区、插入、删除；条目存 PM fragment JSON 到 localStorage，插入不丢格式），入口在插入▸文本组；5 条回归。缺文档内 glossary 部件（等 pin） | **部分（本轮交付）** |
| **表单域/控件**（`Forms`、`Pull` 类） | 有 | 0 键 | 确认缺 |
| **文字效果**（`TextEffectsDialog`、`Tfx` 40 键：发光/映像/阴影/3D） | 有 | **已交付（轮廓/发光/旧式效果）**：`components/TextEffectsDialog.tsx` + `editor/text-effects.ts` 的值换算（引擎已渲染并保存 `w14:textOutline`/`w14:glow`/`w:outline|emboss|imprint|shadow`），入口在开始▸字体组；5 条回归。缺映像与 3D 文字（引擎无模型） | **部分（本轮交付）** |
| **写作视图 / 故事视图**（`StoryFontPicker`、写作视图在 `feat(docs): the story view becomes a writing view`） | 有 | 文件已搬（`story-view.ts` 未接线） | **部分**：代码在，入口没有 |
| **垂直标尺**（`VerticalRuler`） | 有 | **已实现**（`components/VerticalRuler.tsx`：固定左侧条，跟随光标页，上下边距可拖拽/键盘调整；3 个新 app 键） | **已交付**（本轮） |
| **拼写检查对话框**（`SpellingDialog`） | 有 | 0 键（有 Preferences 里的开关） | 确认缺 |
| **自定义键盘/快捷键**（`CustomizeKeyboardDialog`） | 有 | 0 键 | 确认缺 |
| **页码对话框**（`PageNumbersDialog`） | 有 | 部分（页眉页脚区里有） | 部分 |
| **语言/校对语言**（`LanguageDialog`） | 有 | 0 键；引擎 pin 的 `Run` 没有 `w:lang`/`w:noProof` 模型（上游 pin 之后才加） | **等 pin**（P2 升级批次） |
| **显示格式**（`RevealFormattingDialog`） | 有 | **已交付**：`components/RevealFormattingDialog.tsx`（读 `RibbonFormatState`，字体/段落两组），入口在开始▸样式组；5 条回归 | **已交付** |
| **表格样式库**（`table-style-gallery`、Word 内置表格样式解析） | 有 | 3 键（`ribbonGroupTableStyles` / 套用 / 移除） | **部分**：能套用/移除，缺内置样式 gallery 与样式解析 |
| **Zotero**（`ribbon-zotero-tab`、`ZoteroLibraryPane`、`ZoteroQuickCite`、`CitationsPane`） | 有 | 3 键（只有 Zotero 基础） | **部分**：缺快速引注/库面板/刷新 |

---

## 4. pptx：缺的功能

> **状态更新 2（2026-12-13，pin 跟随完成）**：pptx 页面层已与 vendor `f444c55a` 对齐，
> **AI 全部移除**（App/Ribbon 的 AI 面板、Ask 弹层、AI 起名、Translate 组；`ai/` 只留
> 最小替身），12 项物化镜像与 `DEFERRED_DRIFT` 全部清空，`sync-upstream --check` 干净。
> 保留的插件自有能力：图片格式（校正/重新着色/重设）、符号库、表格布局组（厘米输入）、
> 绘图网格、录制音频、打印顺序「横向/纵向」（`print-html.ts` 是 fork）。
> 闸门：全仓 tsc 0 · pptx 112/112 · build · verify 19/8/8 · check-i18n · sync-i18n-shards。
> 明细见优化方案 §4.3.1。

| 功能（用户看到的） | 上游证据 | 本地 | 判断 |
| --- | --- | --- | --- |
| **形状/图片效果（3D、棱台、材质、光照、旋转）** | `ribbonFx*` 107 键、`Fx` 面板 | 0 键 | **确认缺** |
| **图片格式（校正/颜色/艺术效果/透明色/压缩/重设）** | `ribbonPic*` 105 键 | **校正（亮度/对比度 5×5）、重新着色（灰度/黑白阈值/褐色/冲蚀/双色调）与「重设图片」已实现**：写原生 `<a:lum>` / `<a:grayscl>` / `<a:biLevel>` / `<a:duotone>`，页面自定义 op `setPictureAdjust`（顺手修好原来空转的「透明度」，`editPictureOpacity` 之前没有页面映射） | **部分（本轮交付）**：艺术效果、饱和度/色温、设置透明色、压缩图片要用 pin 之后才有的 `formatPicture`（像素级重编码）→ 等 pin |
| **幻灯片切换库 + 切换声音** | `ribbonTrans*` 83 键、`TransitionCanvas`、`use-transition-sound` | 14 键（基础切换） | **部分**：缺切换库大半 + 声音 |
| **SmartArt 深度编辑**（添加助理/项目符号、文本窗格、内联编辑、新选项卡） | `RibbonSmartArtTab`、`SmartArt*Pane/InlineEdit`、67 键 | 27 键（能插入） | **部分**：缺编辑 |
| **动画库（更多进入/强调/退出/路径）** | `ribbonAnim*` 55 键 | 42 键 | 部分 |
| **表格设计（分布行列/边框底纹/单元格边距/设计选项卡）** | `ribbonTd*` 55 键、`ribbonTbl*` 19 键、`ribbonCell*` 13 键 | 43 键（插入表格/尺寸/7 个内置样式/RTL + **本轮表格布局组**：插入/删除行列、合并向右/向下/拆分、平均分布行列、行高列宽（cm）、单元格垂直对齐，活动单元格来自编辑/右键点选） | **部分（本轮交付布局组）**：缺单元格边距与「选择行/列/表格」 |
| **图表类型/格式（组合、层级、散点等）** | `ribbonChart*` 54 键 | 27 键 | 部分 |
| **动作按钮 / 动作设置** | `ActionSettingsDialog`、`ribbonAction*` 47 键 | 0 键 | 确认缺 |
| **形状库（更多预设形状/箭头/星旗）** | `ribbonPath*` 89 键 | 5 键 | **部分（差距很大）** |
| **设置放映方式**（循环、自定义放映、排练计时、显示选项） | `SetUpShowDialog`、`ribbonSetupShow*` 17 键 | 0 键；Ribbon 里有位置但包在 `DisabledBig`（**禁用态**） | 确认缺；**等 pin**：`getShowSetup` / `setShowSetup`（读写在 `presentation.xml` 的 `<p:showPr>`）是 pin 之后才有的 pptx-ops op，pin 的引擎里没有对应函数，按 R1 不在升级前重造 |
| **屏幕截图**（插入 → 截图） | `ScreenshotDialog`、`ribbonScreenshot*` 8 键 | 0 键 | 确认缺 |
| **插入对象（OLE）** | `InsertObjectDialog`、`ribbonObject*` 8 键 | 0 键 | 确认缺 |
| **选择性粘贴（图片/HTML/对象）** | `PasteSpecialDialog`、`ribbonPasteFormat*` 7 键 | 2 键 | 部分 |
| **符号库** | `SymbolDialog`、`ribbonSym*` 7 键 | **已实现**（`components/SymbolDialog.tsx` + `symbols.ts` 按上游移植；7 个子集 + 最近使用；插在文本编辑光标处，23 个语言包文案取上游） | **已交付** |
| **形状布尔（合并/拆分/相交）** | `ribbonMerge*` 6 键 | 0 键 | 确认缺 |
| **颜色（色相板/主题变体）** | `ribbonHue*` 19 键、`VariantSwatch`、`ThemeColorsDialog` | 0 键 | 部分（主题色有基础） |
| **裁剪（按比例/填充/自动）** | `ribbonCrop*` 9 键、`CropOverlay` | 1 键 | 部分 |
| **墨迹橡皮（按笔型/分段擦除）** | `ribbonEraser*` 5 键 | 1 键 | 部分 |
| **录制音频 / 备注页视图 / 重用幻灯片 / 同义词库 / 替换字体 / 参考线设置 / 网格设置 / 幻灯片排列视图** | `RecordAudioDialog`、`NotesPageView`、`ReuseSlidesPane`、`ThesaurusPane`、`ReplaceFontsDialog`、`GuideLines`、`GridOptionsDialog`、`ReorderObjectsView` | **录制音频 + 网格选项已交付**（录制音频：`record-audio.ts` + `RecordAudioDialog.tsx`，麦克风 → PCM WAV → `addMediaBytes`；网格选项：`grid-prefs.ts` + `GridSettingsDialog.tsx`）（`grid-prefs.ts` + `GridSettingsDialog.tsx`：网格间距按「每厘米 n 个网格」、显示网格、对象与网格对齐、显示绘图参考线、智能参考线；对齐网格把网格线并入 `snap.ts` 的吸附目标，偏好落 localStorage），入口在视图▸显示▸网格设置；其余组件仍缺 | **部分（网格选项本轮交付）** |
| **公式（二项式/泰勒展开等高级结构）** | `ribbonEq*` | 12 键 | 部分 |

本轮（P1-A 第一批）实际交付与遗留：

- 交付：符号库（插入选项卡「符号」）、图片格式的校正 / 重新着色 / 重设图片（图片工具选项卡「调整」组）。
- 顺手修掉：图片「透明度」菜单此前调 `editPictureOpacity`，页面侧没有对应实现（Proxy 直接返回 null，点击无反应）。

P1-A 第二批（表格布局 + 网格选项）：

- 交付：表格布局组（表格设计选项卡内：插入/删除行列、合并向右/向下/拆分、平均分布行列、行高列宽（cm）、单元格垂直对齐）；网格选项对话框（视图▸显示▸网格设置：每厘米网格数、显示网格、对象与网格对齐、显示绘图参考线、智能参考线）。
- 落点：`editor/table-layout-actions.ts`（组合 op）、`components/Ribbon.tsx` 的表格组、`editor/grid-prefs.ts` + `components/GridSettingsDialog.tsx`、`SlideCanvas` 的网格吸附目标。
- 未做（有明确理由，见优化方案 §4.1/§4.3）：设置放映方式（引擎 op 在 pin 之后）；图片格式的艺术效果/压缩（`formatPicture` 在 pin 之后）；3D/棱台/材质（`setEffects` 只到阴影/发光/映像/柔边）；切换声音（`setTransition` 无 sound 字段）；单元格边距（无 op）。

---

## 5. xlsx：缺的功能（= pin 之后上游新增）

xlsx 是「物化整棵上游树」，所以缺的就是 **pin 之后上游加的东西**（33 个新文件）。

> **状态更新（2026-12-13）**：pin 已升到 `f444c55a`，下表 33 个页面文件已随物化进树，
> 代码层面不再「缺」；剩下的是**运行期验收**（页面 op / 宿主 API / wasm 重锚）。
> 详见 `genoffice-optimization-plan.md` §5.0.1。

> **状态更新 2（2026-12-13，R3 验收）**：12 项都已验证「模块在树 + 从页面入口可达 + 接线符号出现」，
> 明细见 [`xlsx-feature-status.md`](./xlsx-feature-status.md)（由 `packages/xlsx/scripts/audit-features.mjs`
> 从页面入口走 ESM 引用图生成，已挂进 `verify`；当前 **fork 66 / vendor f444c55a**）。10 项全到位；2 项页面桥显式降级：
> **大筛选面板**（缺宿主 `filterWorkbookRows`：需要主进程把整表索引后按列分页）、
> **查询刷新**（缺宿主 `refreshWorkbookConnection`：需要宿主联网取数）。
> 两者都会在弹层里显示明确原因，不会抛 TypeError。UI 手测清单见优化方案 §5.0.1。

| 功能 | 上游证据 | 判断 | 现状 |
| **页面布局视图**（打印分页下的编辑） | `PageLayoutView.tsx`、`use-page-layout.ts` | 确认缺 | 代码已进树，待验收 |
| **拆分窗口 + 冻结窗格增强** | `sheet-split.ts`、`pinned-panes.ts` | 确认缺 | 代码已进树，待验收 |
| **Excel 观感：滚动条/表头/选区描边** | `virtual-scrollbar`、`scrollbar-track`、`vertical-thumb-scroll`、`header-echo`、`selection-border`、`gridline-precision` | 确认缺 | 代码已进树，待验收 |
| **公式栏 + 函数输入预览**（正在输入的函数提示） | `formula-bar-surface.ts`、`function-formula-preview.ts` | 确认缺 | 代码已进树，待验收 |
| **GROUPBY / PIVOTBY 聚合** | `excel-365-aggregators.ts` | 确认缺 | 代码已进树；需引擎 wasm 重锚后才有意义 |
| **数字分隔符 / 前导符号公式** | `number-separators.ts`、`leading-sign-formula*.ts` | 确认缺 | 代码已进树；宿主未提供 `getNumberLocale`（默认 en-US 分隔符） |
| **筛选面板（大数据量）** | `LargeFilterPanel.tsx` + `i18n/large-filter` | 确认缺 | 代码已进树；需宿主 API `filterWorkbookRows` |
| **图表字段读取（列/系列）** | `chart-column-read.ts`、`chart-series-fields.ts` | 确认缺 | 代码已进树，待验收 |
| **删除整字（字素簇）** | `delete-grapheme.ts` | 确认缺 | 代码已进树，待验收 |
| **右键菜单二级/状态保持** | `context-submenu-switch.ts`、`context-reset.ts` | 确认缺 | 代码已进树，待验收 |
| **表格筛选条件往返 / 查询刷新 / 双面打印** | `feat(sheets)` 提交（#3053 / #3101 / #3048） | 确认缺 | 代码已进树；双面打印需宿主参数（工单 H9） |
| **单元格模式与画布尺寸/滚动跟随** | `cell-mode.ts`、`canvas-resize.ts`、`editor-scroll-follow.ts` | 确认缺 | 代码已进树，待验收 |

---

## 6. pdf：缺的功能

本地是只读查看器（本地 zh/en 各 129 个 UI 键）。缺的**用户功能**：

| 功能 | 上游证据 | 判断 |
| --- | --- | --- |
| **打印套件**：书册/海报/多页合一/打印预览/页面设置/手动双面 | `PrintDialog` `PrintPreview` `PageSetupDialog` `ManualDuplexDialog` `print-imposition.ts`（`feat(pdf): a print dialog with booklet, poster, multiple, preview...` #3090） | **部分（本轮交付）**：打印对话框 + 预览 + 纸张/方向/缩放/逆序/灰度 + 奇偶页与手动双面；书册/海报/多页合一需 main 侧拼版（等 H7） |
| **文本编辑（按框选/移动/缩放并保持原样）** | `text-edit-preview` `seed-looks` `shape-hit` `useFontFamilies`（#3124） | 确认缺（属"编辑"层） |
| **AI 选区/区域选择** | `AiRegionLayer` `region.ts` `selection-scope.ts`（#3164） | 确认缺（AI 不做，但"选区"本身是通用能力） |
| **夜间模式 / 手形拖动偏好** | `night-mode-pref.ts` `hand-pan.ts` `draw-prefs.ts` | **已交付**（工具栏三态夜间 + 手型拖动；偏好进插件设置） |
| **页面规则 / 未读字符提示**（缺字形） | `page-rules.ts` `shared/unread-chars.ts` | **已交付**：表格线提取校正导出列边界；复制/导出提示无法解码字符数 |
| **标注/评论/墨迹/盖章/测量** | `annotations` `CommentsPanel` `NoteMargin` `DrawLayer` `StampDialog` `MeasureScaleDialog` | 确认缺（范围外，见迁移清单 §5） |
| **表单填写/设计** | `FormLayer` `FormDesignLayer` `form-detect` | 确认缺 |
| **签名/证书** | `CertSignDialog` `SignatureDialog` `SignaturesDialog` `SignDropOverlay` | 确认缺（宿主） |
| **脱敏/保护** | `RedactionLayer` `redact-patterns` `ProtectionDialog` `protection-gate` | 确认缺（宿主） |
| **附件 / Bates 编号 / 文档对比 / 属性** | `AttachmentsPanel` `BatesDialog` `ComparePanel` `PropertiesDialog` | 确认缺 |
| **双页（spread）视图 / 标题式大纲** | `spread.ts` `heading-outline.ts` | **已交付**（双页按行翻页；无书签时用字号启发式生成大纲） |

> 本轮另外对齐了查看器的三处基础体验：键位表复用上游 `keyNav.ts`（空格/PageUp/PageDown 整屏滚动、←→ 按页步进、缩略图内 ↑↓ 按页）；阅读位置按「行内比例」还原（`view-state` 语义，换窗口/缩放仍回到原处）；CJK 部首/笔画码位折叠（`radicals` 表，搜索与复制都按页面实际汉字）。手动双面从提示条改为翻面步骤对话框（`ManualDuplexDialog`）。

---

## 7. 壳（WorkStudio 宿主 / shell）：上游新增的用户功能

上游 `feat(shell)` / `feat(home)` / `feat(ui)` / `feat(ai)` 在 pin 之后新增（**宿主侧，不在我们四个插件里**）：

| 功能 | 上游提交 |
| --- | --- |
| 每个平台的 Tab 键行为、Windows `Ctrl+W` 关窗、Mac `⇧⌘H` 替换 | #3085 |
| Home 选项卡常驻、打开文件后停留 Home | #3178 |
| 文件夹内批量加星标 | #3179 |
| 从最近/搜索/会话恢复里排除文件夹 | #2906 |
| Ask 输入框 `@` 提及知识库文件；星标文件作为知识库 | #2866 / #2865 |
| 全局度量单位设置（所有编辑器跟随） | #2848 |
| Ribbon 卡片化（sheets 风格，灰底浮起） | #3083 |
| OpenAI 模型选择器（列出 key 可达的 chat 模型）、MiniMax M4 / H3-Image | #3162 / #3148 / #2656 |
| Docs / PDF 的 AI 选区请求与区域选择 | #3164 |

这些需要宿主（WorkStudio）配合，我们插件侧最多只能"跟着用"。

---

## 8. 结论

1. **差距的性质**：不是"我们实现得差"，而是**上游在 24 天里把四个编辑器各推进了一大截**——
   docs 新增 243 个渲染层文件、slides 109 个、sheets 33 个、pdf 13 个；还多了一个白板应用。
2. **判断可信度**：标"确认缺"的两处证据都缺（上游组件 + 本地该前缀 0 键）；
   标"部分"的本地有基础但差在功能深度。
3. **已修正的两处初判**：docx「表格样式库」、pptx「表格设计」不是完全缺，而是只做到一半。
4. **执行方案见 §10**，版本影响见 §9。

---

## 9. pin 偏低到什么程度（量化）

本地 pin `f6c2358c`（2026-11-17）↔ 上游 `f444c55a`（2026-12-11），**221 个提交**。
分三层看，结论很不均匀。

### 9.1 包 API：几乎全兼容（不是瓶颈）

我们四个插件从 14 个 `@genoffice/*` 包 import 了 **500+ 个符号**，逐个到上游 HEAD 核对：

| 包 | 我们导入 | HEAD 消失 | 说明 |
| --- | ---: | ---: | --- |
| docx-engine | 187 | **1** | `bibliographyLine`（被 `citationText` 取代）——**我们在用** |
| pptx-engine | 41 | 0 | 上游删了 4 个（`buildColorMap`/`collectExplicitColors`/`recolorXml`/`remapDeckColors`），我们**没用** |
| xlsx-gateway | 119 | 0 | 导出面只增 |
| pptx-render 34 / ui 31 / pipelines 20 / font-metrics 13 / i18n 11 / agent-core 11 / electron-utils 9 / ai-provider 6 / doc2docx 3 / zip-gate 2 / project-store 1 | 141 | 0 | `i18n`、`zip-gate` 导出面**一字未动** |

导出面变化以加法为主：docx-engine `+244`、pptx-engine `+307`、electron-utils `+29`、ui `+17`、
pptx-render `+3`、font-metrics `+1`。

**→ 升级 pin 的“编译级成本” = 1 个符号 + 1 个类型**：`bibliographyLine`（被 `citationText` 取代）与 `SourceInfo`（变成引擎内部类型，不再从包根导出），
共涉及 4 个文件（`ribbon-references-tab.tsx` / `App.tsx` / `Ribbon.tsx` / `file-actions.ts`）。
**已在 P0 解掉**（见 §10.1）。

### 9.2 页面层 fork：这才是真成本

| 应用 | 我们 fork | 上游 HEAD | 可直接取 `take` | 需合并 `conflict` | 未实现 `missing` |
| --- | ---: | ---: | ---: | ---: | ---: |
| docs | 460 | **714** | 132 | **154** | **243** |
| slides | 247 | **360** | 125 | **69** | **109** |
| pdf | 本地重写（64 文件） | 138 | — | 0 | 121 |
| xlsx | 物化整树 + 97 fork | 385 | 升级 = 换物化源 | 0 | 33（新功能） |

复跑：`node scripts/audit-genoffice-drift3.mjs --app docs|slides|pdf --head D:/DevProgram/genoffice`

### 9.3 引擎实现：符号在，修 bug 拿不到

上游改了大量我们依赖的实现：docx-engine 226 文件、pptx-engine 179、pptx-ops 74、pptx-render 47、
pipelines 51、xlsx-gateway 28。`fix(docs)` 41 个、`fix(sheets)` 20 个、`fix(pdf)` 12 个——这些修复我们都没有。

### 9.4 升级的机械改动（成本很低，已核对）

| 项 | 改动 |
| --- | --- |
| `scripts/setup-genoffice.mjs` | `SPARSE_PATHS` 上游**没有新增包**；只有 `apps/whiteboard` 是新增 app（要白板才加） |
| submodule | `shallow = true`：`git -C vendor/genoffice fetch --depth 1 origin <sha>` + 父仓库更新 gitlink |
| wasm | `packages/xlsx/wasm.lock.json` 要重锚（引擎源码变了） |
| 物化文件 | `sync-upstream --check` 会报 24 个漂移，需按新上游重跑 |
| i18n | 重跑 `check-i18n`；上游键集是超集，本地 overlay 要补 |

**一句话：pin 低不是"技术上过期"，是"功能与修复落后"；升级的机械成本很低，贵在 fork 合并。**

---

## 10. 执行方案

分插件明细、优化流程（SOP）、批次排期、闸门、度量与工作单模板已独立成文：

→ **[`genoffice-optimization-plan.md`](./genoffice-optimization-plan.md)**

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 解升级阻断点（`bibliographyLine` / `SourceInfo`） | ✅ 已完成 |
| P1 | 当前 pin 上补功能（docx / pptx / pdf，不动 pin） | 进行中。已交付：docx 边框和底纹（段落+单元格）、文档属性、脚注/尾注选项、文字效果、排序、显示格式、断字、压缩图片、绘图网格、垂直标尺、AI 残留清理；pptx 符号库、图片格式-校正/重新着色/重设、表格布局组（插入/删除行列、合并拆分、平均分布、行高列宽、垂直对齐）、网格选项（间距/显示/对齐网格/参考线/智能参考线）；pdf 六项（打印对话框+预览+页面设置/手动双面、双页、标题式大纲、夜间+手形、表格线校正、缺字形提示） |
| P2 | 分批升 pin（xlsx → pdf 挑 → slides → docs） | 未开始 |
| P3 | 宿主工单（11 项，优先 4） | 待提交 |
| P4 | 明确不做（pdf 编辑层 / 三个新应用 / 转换包 / pptx 布尔与 OLE） | 已确认 |

分层原则不变：**能在当前 pin 上做的先做**（引擎已支持、只缺 UI），**必须升 pin 的单独成批**，
**需要宿主的只提工单**。分层依据（pin 的引擎到底支不支持）见优化方案的 §0 与 §3.1/§4.1/§5/§6。
