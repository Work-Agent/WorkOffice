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

判定口径的限制：文案键缺失 = **入口不存在**，但个别可能是上游改名；标"部分"的只说明本地有基础，
不保证与上游同水平。**抽查过的项在"判断"列注明。**

## 1. 数字先摆出来（UI 功能面）

| 范围 | 本地文案键 | 上游文案键 | 缺 |
| --- | ---: | ---: | ---: |
| docx — Ribbon | 1084 | 1760 | **779** |
| docx — 对话框/提示（app） | 573 | 870 | **309** |
| pptx — Ribbon | 773 | 1621 | **946** |
| pptx — 对话框/提示（app） | 279 | 437 | **164** |
| pdf — 查看器 UI | 78 | 130 | **52** |
| xlsx | 物化上游整棵树 | — | 缺口 = pin 后上游新增（§4） |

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
| **边框和底纹**（`BordersShadingDialog`、`ribbonBs*` 19 键、边框画笔） | 有 | 0 键 | **确认缺** |
| **项目符号和编号**（`BulletsNumberingDialog`、13 键：多级列表/继续编号/重设） | 有 | 0 键 | 确认缺 |
| **比较文档**（`CompareDocumentsDialog`、24 键：浏览/字符级/合并） | 有 | 0 键 | 确认缺 |
| **交叉引用**（`Crossref`、24 键） | 有 | 3 键（只有极简入口） | **部分** |
| **文档属性**（`PropertiesDialog`、23 键：摘要/自定义） | 有 | 0 键 | 确认缺 |
| **图标库**（`IconsDialog`、21 键、按类别分组） | 有 | 0 键 | 确认缺 |
| **链接/域编辑**（`LinksDialog`、21 键：更新/断开/自动） | 有 | 0 键 | 确认缺 |
| **公式选项**（`Eq`、20 键：断行/对齐/分数线） | 有 | 0 键 | 确认缺 |
| **排序**（`Sort`、20 键：按段落/表格排序） | 有 | 0 键 | 确认缺 |
| **样式管理器**（`StyleOrganizerDialog`；本地有 StylesPane/32 键） | 有 | 32 键（样式窗格在） | **部分**：缺"管理器/样式集" |
| **压缩图片**（`Reduce`、19 键：按目标分辨率重采样） | 有 | 0 键 | 确认缺 |
| **自动更正符号/引号**（`Sp`、18 键） | 有 | 0 键（改走 AutoCorrectDialog 一部分） | 部分 |
| **脚注/尾注选项**（`FootnoteDialog`、17 键：位置/编号/应用于） | 有 | 0 键 | 确认缺 |
| **筛选**（`Filter`、16 键） | 有 | 0 键 | 确认缺 |
| **绘图网格**（`DrawingGridDialog`、15 键：显示网格线/间距） | 有 | 0 键 | 确认缺 |
| **邮件合并规则**（`Rules`、15 键：询问/一次/填充） + 收件人对话框 | 有 | 0 键（面板也缺，见迁移清单 §2.2） | 确认缺 |
| **引文目录 / 索引表**（`Toa`、`It` 共 53 键：标记索引项、引文类别） | 有 | 0 键 | 确认缺 |
| **题注**（`InsertCaption`、`Caption` 共 16 键） | 有 | 7 键 | 部分 |
| **字体替换**（`FontSub`、11 键：永久转换） | 有 | 5 键 | 部分 |
| **断字**（`Hyph`、11 键：自动断字/区域） | 有 | 0 键 | 确认缺 |
| **对象对齐/排列**（`Obj`、`Arrange*` 共 26 键：旋转/组合/对齐对象） | 有 | 0 键 | 确认缺 |
| **中文版式**（`AsianLayoutDialogs`、`ribbonAsian*`） | 有 | 0 键 | 确认缺 |
| **选择窗格**（`SelectionPane`） | 有 | 0 键 | 确认缺 |
| **符号插入**（`SymbolDialog`） | 有 | 0 键 | 确认缺 |
| **自动图文集**（`AutoTextDialog`） | 有 | 0 键 | 确认缺 |
| **表单域/控件**（`Forms`、`Pull` 类） | 有 | 0 键 | 确认缺 |
| **文字效果**（`TextEffectsDialog`、`Tfx` 40 键：发光/映像/阴影/3D） | 有 | 0 键 | 确认缺 |
| **写作视图 / 故事视图**（`StoryFontPicker`、写作视图在 `feat(docs): the story view becomes a writing view`） | 有 | 文件已搬（`story-view.ts` 未接线） | **部分**：代码在，入口没有 |
| **垂直标尺**（`VerticalRuler`） | 有 | 0 键 | 确认缺 |
| **拼写检查对话框**（`SpellingDialog`） | 有 | 0 键（有 Preferences 里的开关） | 确认缺 |
| **自定义键盘/快捷键**（`CustomizeKeyboardDialog`） | 有 | 0 键 | 确认缺 |
| **页码对话框**（`PageNumbersDialog`） | 有 | 部分（页眉页脚区里有） | 部分 |
| **语言/校对语言**（`LanguageDialog`） | 有 | 0 键 | 确认缺 |
| **显示格式**（`RevealFormattingDialog`） | 有 | 0 键 | 确认缺 |
| **表格样式库**（`table-style-gallery`、Word 内置表格样式解析） | 有 | 3 键（`ribbonGroupTableStyles` / 套用 / 移除） | **部分**：能套用/移除，缺内置样式 gallery 与样式解析 |
| **Zotero**（`ribbon-zotero-tab`、`ZoteroLibraryPane`、`ZoteroQuickCite`、`CitationsPane`） | 有 | 3 键（只有 Zotero 基础） | **部分**：缺快速引注/库面板/刷新 |

---

## 4. pptx：缺的功能

| 功能（用户看到的） | 上游证据 | 本地 | 判断 |
| --- | --- | --- | --- |
| **形状/图片效果（3D、棱台、材质、光照、旋转）** | `ribbonFx*` 107 键、`Fx` 面板 | 0 键 | **确认缺** |
| **图片格式（校正/颜色/艺术效果/透明色/压缩/重设）** | `ribbonPic*` 105 键 | 0 键 | 确认缺 |
| **幻灯片切换库 + 切换声音** | `ribbonTrans*` 83 键、`TransitionCanvas`、`use-transition-sound` | 14 键（基础切换） | **部分**：缺切换库大半 + 声音 |
| **SmartArt 深度编辑**（添加助理/项目符号、文本窗格、内联编辑、新选项卡） | `RibbonSmartArtTab`、`SmartArt*Pane/InlineEdit`、67 键 | 27 键（能插入） | **部分**：缺编辑 |
| **动画库（更多进入/强调/退出/路径）** | `ribbonAnim*` 55 键 | 42 键 | 部分 |
| **表格设计（分布行列/边框底纹/单元格边距/设计选项卡）** | `ribbonTd*` 55 键、`ribbonTbl*` 19 键、`ribbonCell*` 13 键 | 14 键（插入表格/尺寸/7 个内置样式/RTL） | **部分**：插入与样式有，设计选项卡那套全缺 |
| **图表类型/格式（组合、层级、散点等）** | `ribbonChart*` 54 键 | 27 键 | 部分 |
| **动作按钮 / 动作设置** | `ActionSettingsDialog`、`ribbonAction*` 47 键 | 0 键 | 确认缺 |
| **形状库（更多预设形状/箭头/星旗）** | `ribbonPath*` 89 键 | 5 键 | **部分（差距很大）** |
| **设置放映方式**（循环、自定义放映、排练计时、显示选项） | `SetUpShowDialog`、`ribbonSetupShow*` 17 键 | 0 键；Ribbon 里有位置但包在 `DisabledBig`（**禁用态**） | 确认缺（占位入口已存在） |
| **屏幕截图**（插入 → 截图） | `ScreenshotDialog`、`ribbonScreenshot*` 8 键 | 0 键 | 确认缺 |
| **插入对象（OLE）** | `InsertObjectDialog`、`ribbonObject*` 8 键 | 0 键 | 确认缺 |
| **选择性粘贴（图片/HTML/对象）** | `PasteSpecialDialog`、`ribbonPasteFormat*` 7 键 | 2 键 | 部分 |
| **符号库** | `SymbolDialog`、`ribbonSym*` 7 键 | 0 键 | 确认缺 |
| **形状布尔（合并/拆分/相交）** | `ribbonMerge*` 6 键 | 0 键 | 确认缺 |
| **颜色（色相板/主题变体）** | `ribbonHue*` 19 键、`VariantSwatch`、`ThemeColorsDialog` | 0 键 | 部分（主题色有基础） |
| **裁剪（按比例/填充/自动）** | `ribbonCrop*` 9 键、`CropOverlay` | 1 键 | 部分 |
| **墨迹橡皮（按笔型/分段擦除）** | `ribbonEraser*` 5 键 | 1 键 | 部分 |
| **录制音频 / 备注页视图 / 重用幻灯片 / 同义词库 / 替换字体 / 参考线设置 / 网格设置 / 幻灯片排列视图** | `RecordAudioDialog`、`NotesPageView`、`ReuseSlidesPane`、`ThesaurusPane`、`ReplaceFontsDialog`、`GuideLines`、`GridOptionsDialog`、`ReorderObjectsView` | 组件文件均无 | **确认缺** |
| **公式（二项式/泰勒展开等高级结构）** | `ribbonEq*` | 12 键 | 部分 |

---

## 5. xlsx：缺的功能（= pin 之后上游新增）

xlsx 是「物化整棵上游树」，所以缺的就是 **pin 之后上游加的东西**（33 个新文件）：

| 功能 | 上游证据 | 判断 |
| --- | --- | --- |
| **页面布局视图**（打印分页下的编辑） | `PageLayoutView.tsx`、`use-page-layout.ts` | 确认缺 |
| **拆分窗口 + 冻结窗格增强** | `sheet-split.ts`、`pinned-panes.ts` | 确认缺 |
| **Excel 观感：滚动条/表头/选区描边** | `virtual-scrollbar`、`scrollbar-track`、`vertical-thumb-scroll`、`header-echo`、`selection-border`、`gridline-precision` | 确认缺 |
| **公式栏 + 函数输入预览**（正在输入的函数提示） | `formula-bar-surface.ts`、`function-formula-preview.ts` | 确认缺 |
| **GROUPBY / PIVOTBY 聚合** | `excel-365-aggregators.ts` | 确认缺 |
| **数字分隔符 / 前导符号公式** | `number-separators.ts`、`leading-sign-formula*.ts` | 确认缺 |
| **筛选面板（大数据量）** | `LargeFilterPanel.tsx` + `i18n/large-filter` | 确认缺 |
| **图表字段读取（列/系列）** | `chart-column-read.ts`、`chart-series-fields.ts` | 确认缺 |
| **删除整字（字素簇）** | `delete-grapheme.ts` | 确认缺 |
| **右键菜单二级/状态保持** | `context-submenu-switch.ts`、`context-reset.ts` | 确认缺 |
| **表格筛选条件往返 / 查询刷新 / 双面打印** | `feat(sheets)` 提交（#3053 / #3101 / #3048） | 确认缺 |
| **单元格模式与画布尺寸/滚动跟随** | `cell-mode.ts`、`canvas-resize.ts`、`editor-scroll-follow.ts` | 确认缺 |

---

## 6. pdf：缺的功能

本地是只读查看器（78 个 UI 键 / 上游 130）。缺的**用户功能**：

| 功能 | 上游证据 | 判断 |
| --- | --- | --- |
| **打印套件**：书册/海报/多页合一/打印预览/页面设置/手动双面 | `PrintDialog` `PrintPreview` `PageSetupDialog` `ManualDuplexDialog` `print-imposition.ts`（`feat(pdf): a print dialog with booklet, poster, multiple, preview...` #3090） | **确认缺**（本地只有基础栅格打印） |
| **文本编辑（按框选/移动/缩放并保持原样）** | `text-edit-preview` `seed-looks` `shape-hit` `useFontFamilies`（#3124） | 确认缺（属"编辑"层） |
| **AI 选区/区域选择** | `AiRegionLayer` `region.ts` `selection-scope.ts`（#3164） | 确认缺（AI 不做，但"选区"本身是通用能力） |
| **夜间模式 / 手形拖动偏好** | `night-mode-pref.ts` `hand-pan.ts` `draw-prefs.ts` | 确认缺 |
| **页面规则 / 未读字符提示**（缺字形） | `page-rules.ts` `shared/unread-chars.ts` | 确认缺 |
| **标注/评论/墨迹/盖章/测量** | `annotations` `CommentsPanel` `NoteMargin` `DrawLayer` `StampDialog` `MeasureScaleDialog` | 确认缺（范围外，见迁移清单 §5） |
| **表单填写/设计** | `FormLayer` `FormDesignLayer` `form-detect` | 确认缺 |
| **签名/证书** | `CertSignDialog` `SignatureDialog` `SignaturesDialog` `SignDropOverlay` | 确认缺（宿主） |
| **脱敏/保护** | `RedactionLayer` `redact-patterns` `ProtectionDialog` `protection-gate` | 确认缺（宿主） |
| **附件 / Bates 编号 / 文档对比 / 属性** | `AttachmentsPanel` `BatesDialog` `ComparePanel` `PropertiesDialog` | 确认缺 |
| **双页（spread）视图 / 标题式大纲** | `spread.ts` `heading-outline.ts` | 确认缺 |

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

## 8. 结论与建议

1. **差距的性质**：不是"我们实现得差"，而是**上游在 24 天里把四个编辑器各推进了一大截**——
   docs 新增 243 个渲染层文件、slides 109 个、sheets 33 个、pdf 13 个；还多了一个白板应用。
2. **最该先做的三件**（按"用户感知 ÷ 成本"）：
   - docx：**边框和底纹 / 项目符号编号 / 比较文档**（本地 0 入口）+ 表格样式库补全（现在只能套用/移除，没有 Word 内置样式库）；
   - pptx：**表格设计 + 图片格式 + 3D/形状效果**（演示文稿的观感三件套）；
   - pdf：**打印套件**（书册/海报/预览/页面设置）和**双页视图**——只读定位下也完全可用。
3. **不必做**：pdf 的标注/表单/签名/脱敏/文本编辑（要改"只读"定位 + 宿主能力），
   whiteboard/html/markdown 三个应用（不在 Office 四件套范围），5 个转换包（除非用户要旧格式导入）。
4. **判断可信度**：标"确认缺"的两处证据都缺（上游组件 + 本地该前缀 0 键）；
   标"部分"的本地有基础但差在功能深度，需要按文件逐个核对上游实现再定工作量。
   本文修正过两处初判：docx「表格样式库」、pptx「表格设计」不是完全缺，而是只做到一半。
