# GenOffice 功能差距清单

> 回答一个问题：**GenOffice 有、我们还没有 / 只做了一半 / 有代码但没接线**的功能。
>
> 基准：`vendor/genoffice @ f6c2358c`；上游完整仓库还包含
> `apps/{markdown,html,shell}` 与 `packages/{cli,pdf2docx,doc2docx,ppt2pptx,hwp2docx,html2docx,odf2ooxml,compound-file,file-parse,ai-search,...}`。
>
> 图例：`❌` 没有 · `⚠️` 部分 / 未接线 / 保真度不足 · `⛔` 架构上有意不做 · `✅` 已有。
>
> **不计入本清单**：WorkStudio 宿主职责（标签页、最近文件、窗口、主题、AI 凭证、通用文件管理）。
> 这些在 GenOffice 里属于 `apps/shell`，我们本来就交给 WorkStudio。

---

## 0. 结论摘要

| 优先级 | 差距 | 影响 |
| --- | --- | --- |
| P0 | **PDF 仍是只读查看器**；GenOffice PDF 是完整编辑器 + 转换器 | 用户不能改 PDF、不能填表/签名/批注/脱敏，也不能 PDF→Word/Excel/PPT |
| P0 | **套件缺转换与导入**：Markdown/HTML 应用、PDF→Office、`.xls/.ppt`/ODF/HWP 导入（`.doc/.dot` 已接） | 可打开 OOXML/PDF 与旧版 Word；GenOffice 还能打开更多格式并另存为 OOXML |
| P0 | **DOCX 邮件合并** 未实现 | Mailings 整块缺失；审阅窗格、修订选项、作者配色、按作者/显示批量接受拒绝已接 |
| P0 | **XLSX 剩余缺口已变成宿主契约问题**：加密、外部链接、Power Query、脱敏、EMF 复制仍需 WorkStudio 提供 IPC；模拟运算表/拼写检查/批注图片等已接线 | 见 §4.2 |
| P1 | **PPTX 打印机驱动参数**（份数/逐份/双面/选择打印机）仍需宿主打印契约 | `iframe.print()` 不支持；讲义 4/9、打印顺序、备注/方向/边框已生效 |
| P1 | **DOCX fork 仍落后上游**：71 个非 AI 源文件未同步（字体与部分交互/修订文件已改为 vendor 直取） | 主要是排版内核和部分批注交互；页面边框/水印/审阅窗格/故事视图已补 |
| P2 | **AI 原生能力**按设计删除 | 不影响 agent 命令编辑，但 `write_document` / `generate_mindmap` 等动作仍未接线 |
| P2 | **CLI / MCP / 全库搜索** | GenOffice 有 `genoffice` CLI、MCP server、SQLite 全文索引；我们只有插件命令 + Skill |

---

## 1. 套件层（跨格式 / 其他应用）

- [ ] ❌ **Markdown 应用**：Tiptap 块编辑器、`.md` 写回、Mermaid、数学、脚注、表格、源码窗格、`[[wiki links]]`、反链、标签、Frontmatter、关系图、大纲、斜杠菜单、选区 Ask AI。
- [ ] ❌ **HTML 应用**：实时预览、CodeMirror 源码、设计 brief、Restyle、元素点选改样式、双击改文案、全屏 Present、导出 PDF / Word。
- [ ] ❌ **PDF 转换器**：PDF → Word / Excel / PowerPoint（上游 `packages/pdf2docx`，含版面分析、表格、OCR、`rebuild-xlsx`、`rebuild-pptx`）。
- [ ] ❌ **Markdown → Word**（上游 Markdown 应用内置，本地导出）。
- [ ] ❌ **HTML → Word**（上游 `packages/html2docx`）。
- [x] ✅ **旧版 Word 导入**：`.doc/.dot`（`doc2docx`）——打开为源文件旁的 `.docx` 副本，编辑只写副本，原文件不变。
- [ ] ❌ **旧版 Excel / PowerPoint 导入**：`.xls`（`compound-file` + `file-parse`）、`.ppt`（`ppt2pptx`）。
- [ ] ❌ **ODF 导入**：`.odt/.ods/.odp/.ott/.ots/.otp`（`odf2ooxml`，打开为可编辑 OOXML 副本）。
- [ ] ❌ **Hancom 导入**：`.hwp/.hwpx`（`hwp2docx`）。
- [ ] ❌ **`genoffice` CLI**：`convert/create/merge/search/pdf/render/media/image/sheet/slides/txn/...`（`packages/cli`）。
- [ ] ❌ **MCP server**：stdio / HTTP MCP、文档/表格/幻灯片/PDF 工具、打开文档桥（`apps/shell/src/main/mcp`、`packages/cli/src/mcp`）。
- [ ] ⚠️ **全库全文搜索**：GenOffice 有本地 SQLite 索引 + CJK 分词 + TypeSafe Jev 重排 + Ask AI 引用；我们仓库只有旧的 `packages/search/dist` 产物，没有源码/入口。是否由 WorkStudio 宿主提供需确认。
- [ ] ⚠️ **语言包**：GenOffice 23 个 locale；DOCX 已补 `hu` / `tr`，XLSX / PPTX 仍缺。
- [ ] ⛔ **AI 面板 / BYOK / 登录 / provider 管理**：按架构从页面删除，由 WorkStudio 助手承担。
- [ ] ⛔ **Home / 最近文件 / 星标 / 多标签 / 窗口管理**：宿主职责。

---

## 2. PDF

现状：`packages/pdf` 是只读查看器（25 个 viewer 文件），上游 `apps/pdf/src/renderer` 有 94 个文件，
其中 87 个未进我们仓库。`docs/pdf-design.md` 也明确写了 **P2 文档级操作未实施**。

- [ ] ❌ **原位文本编辑**（Edit text mode、文本块框选、改写 content stream、原字体保持）。
- [ ] ❌ **页面操作**：旋转、删除、重排、插入空白页、抽取、合并、拆分。
- [ ] ❌ **注释 / 评论**：高亮、下划线、删除线、便签、回复、评论面板、线程。
- [ ] ❌ **表单**：AcroForm 填写、表单设计、静态表单识别与填充。
- [ ] ❌ **签名**：手写签名、图片签名、证书签名、签名字段、签名面板。
- [ ] ❌ **图章 / 印章**：预设图章、自定义图章、位置与外观。
- [ ] ❌ **真脱敏**：内容流级涂黑、正则批量脱敏、脱敏预览。
- [ ] ❌ **Bates 编号**：编号规则、位置、范围、预览。
- [ ] ❌ **附件**：查看 / 添加 / 导出附件。
- [ ] ❌ **文档比较**：文本差异、页面并排、变更定位。
- [ ] ❌ **测量**：比例尺、距离/面积/周长测量。
- [ ] ❌ **图片编辑**：替换、裁剪、旋转、导出、图片烘焙。
- [ ] ❌ **链接编辑**：新增/修改/删除链接、内部跳转目标。
- [ ] ❌ **保护 / 权限 / 密码**：打开密码之外的所有者密码、权限、加密保存、移除保护。
- [ ] ❌ **OCR 层 / OCR 烘焙**：上游有 OCR layer、`ocr-bake`、系统 OCR；我们只在 `pdf.read` 时调用外部 OCR，不写回、不建层。
- [ ] ❌ **自动保存**：我们只读，只有“另存副本”。
- [ ] ❌ **属性面板 / 高级打印**：文档属性编辑；我们的打印是基础栅格打印。
- [ ] ⛔ **PDF AI 问答 / 页面引用**：上游有内嵌 Ask AI；我们可由 agent 用 `pdf.read` 回答，但没有对应 UI。

---

## 3. DOCX

现状：fork 379 个文件，上游 476 个。**源码策略：能用 vendor 的不再 fork**——`@docs/*`
直接指向 `vendor/genoffice/apps/docs/src/renderer`。目前 `cross-cell-drag`、`dblclick-word`、
`outline-view`、`structural-headings`、`selection-highlight`、`story-view`、`story-revisions`、
`print-page-of-selection`、`track-changes-options` 和全部字体资源都直取 vendor。

例外：`PageBorderDialog`、`WatermarkDialog`、`TrackChangesOptionsDialog`、`StylesPane`、
`formatting-marks` 仍保留 fork，因为 vendor 版本直接使用 vendor 的 i18n Context，会绕过插件的
语言设置与本地状态；这些文件的 fork 是有意的集成层，不是重复搬运。

按这个口径，上游独有 115 个文件中：32 个字体资源、9 个文件已改为 vendor 直取，
剩余 **71 个非 AI 源文件**仍未同步，主要集中在排版内核和少量批注交互。
`docs/docx-genoffice-inventory.md` 需要由 `scripts/gen-genoffice-inventory.mjs` 重新生成。

### 3.1 整块功能（✅ 已补 / ❌ 仍缺）

- [ ] ❌ **邮件合并 / Mailings 选项卡**：选择 `.xlsx/.csv` 数据源、`MERGEFIELD`、记录预览、单文档输出、每记录一个 `.docx`、信封、标签。
- [x] ✅ **审阅窗格 `ReviewingPane`**：修订汇总、按插入/删除/格式筛选、按作者显示/隐藏、跳转、单条与批量接受/拒绝；页眉页脚/脚注/文本框的故事修订已汇总。
- [x] ✅ **修订选项 / 气球 / 标记模式**：`TrackChangesOptionsDialog`、按作者配色、气球宽度/位置/连接线、编辑/审阅/查看模式、批注/修订显示切换。`trackMoves` 已接：剪切/粘贴与拖放会记录 `w:moveFrom` / `w:moveTo`。
- [x] ✅ **按条件接受/拒绝修订**：按作者、当前显示、当前条目/全部、选区批量接受/拒绝均已接。
- [x] ✅ **打印当前选区**：打印对话框新增“当前选区”，只打印选中的 DOM 片段；另保留打开时定位光标所在页。
- [x] ✅ **完整页面边框对话框**：线型、颜色、宽度、艺术边框、阴影、偏移、整篇/当前节。
- [x] ✅ **完整水印对话框**：文字/图片水印、字体、颜色、缩放、透明度、方向、冲蚀。
- [x] ✅ **故事视图**：`story-view` 单栏纯文本视图已接；`story-revisions` 已把页眉/页脚/脚注/文本框修订汇总进审阅窗格，并支持逐条与批量接受/拒绝。
- [x] ✅ **结构标题 / 大纲细节**：已接 `OutlineViewExtension` 与 `structural-headings`，标题折叠/展开、无 Heading 样式的结构推断可用。

### 3.2 保真度 / 交互细节（✅ 已补 / ⚠️ 仍缺）

- [x] ✅ **页面边框**：完整对话框已接。
- [x] ✅ **水印**：完整对话框已接，文字与图片水印都能从 UI 设置。
- [x] ✅ **样式窗格**：当前样式、Select All Instances、Recommended/All/In use、Clear All Formatting 已接。
- [ ] ⚠️ **排版内核**：上游新增 `table-layout/*`、`text-layout/*`（CJK 断行、列宽、字体回退、行高因子）、`pagination-loop/pass/plan`；fork 仍是旧实现。
- [x] ✅ **字体包**：30 个字体资源 + `fonts.generated.css` 已补；`stand-in-boxes.json` 与新排版度量文件仍未接。
- [ ] ⚠️ **修订/批注细节**：作者配色、Show Markup 过滤、审阅窗格、`story-revisions`、move 记录已补；`comment-card`、`comments-mode`、`balloon-markers` 仍未同步。

### 3.3 AI / 语言包

- [ ] ❌ **agent 动作未接线**：`write_document`、`generate_mindmap`（SKILL 明确“仍不接线”）。
- [ ] ⛔ **AI 面板 / Ask AI / MindMapCard / AI 修订作者**：按架构删除。
- [x] ✅ **`hu` / `tr` 语言包**：DOCX 已补 app / ribbon / ai 三组；XLSX / PPTX 仍缺。

---

## 4. XLSX

现状和 DOCX 不同：XLSX 采用 **vendor 全量 + `src/editor` 只放改过的文件** 的构建期物化
（`scripts/sync-renderer.mjs`，`editor.manifest.json.removed = []`）。
所以“文件不在 `src/editor`”不等于没功能；缺口有两类：**fork 的 `App.tsx` / `ExcelShell.tsx`
没有 import 上游新组件**（物化树里的死代码），以及 **fork 覆盖的文件是上游旧快照**
（上游修好的行为被旧版本盖回去）。

审计口径：从 `build/sheets/src/renderer/main.tsx` 做 import 可达性分析 + 逐个 fork 文件与
`vendor/genoffice@f6c2358c` 比对。2026-08 这轮已把「只差接线」的部分补齐（下表 §4.1），
剩下的阻塞项是**宿主 IPC 契约**（§4.2）与少量未做的移植（§4.3）。

### 4.1 已接线（本轮修复，✅ 保留此处作为回归清单）

- [x] ✅ **Excel 365 函数**：`installExcel365Functions` —— `REGEXEXTRACT`/`REGEXREPLACE`（Excel 参数形状）、`REGEXTEST`、`PERCENTOF`；此前会 `#NAME?` 或参数错误。
- [x] ✅ **排序时公式引用修正**：`installSortFormulaRefs`（排序切断共享公式组时保留其余部分）。
- [x] ✅ **垂直对齐渲染**：`installVertAlignRender`（上下标 `vertAlign` 在画布上真正上/下移）。
- [x] ✅ **复制虚线动画空转**：`installCopyAnimationIdle`（genoffice#2246 的 1.6 GB 内存事故修复）。
- [x] ✅ **Ribbon 横向滚轮**：`scrollRibbonOnWheel`（genoffice#2334）。
- [x] ✅ **键盘快捷键整组**（`global-shortcuts.ts` 回落上游）：`Ctrl+Y` 重复上一操作、`Ctrl+Shift+Z`、`Ctrl+'` 复制上方公式、`Ctrl+Shift+'` 复制上方值、`Alt+↓` 数据验证下拉、`Ctrl+Backspace` 滚动到活动单元格、`F7` 拼写。
- [x] ✅ **区域选择语义**（`excel-shortcuts.ts` 回落上游）：`Ctrl+A` / `Ctrl+Shift+8` 当前区域、`Shift+Home` / `Ctrl+Shift+Home` / `Ctrl+Shift+End` 扩选到行首/表首/已用区末、`Ctrl+2/3/4` 加粗/斜体/下划线、`Ctrl+Shift+Enter`。
- [x] ✅ **增加/减少小数位**：`stepSelectionDecimals`（显式 “General” 格式记录不再让一次点击跳到 10 位）。
- [x] ✅ **编辑态格式化**：`cellEditorHoldsText` —— 单元格在编辑文字时，字体/字号等只作用于选中字符（`SetInlineFormat*`）。
- [x] ✅ **What-If 模拟运算表**：`DataTableDialog` + `data-table`（数据 › 模拟分析）。
- [x] ✅ **拼写检查**：`SpellingDialog` + `spell-check` + `spellcheck-pref`（Review ▸ 拼写、Proofing 开关、F7、批注框原生波浪线）。**真正拼写需要宿主暴露 `window.nativeSpell`（见 §4.2）**，否则对话框显示“不可用”。
- [x] ✅ **批注图片**：`note-insert-picture` 插入、`note-picture-actions` 移除、`note-hover-card` 悬浮卡、`NotePicturesPane` 待保存列表、`edit-journal.notePictures` 与保存计划（`collectNoteStates` 带上图片）。
- [x] ✅ **后台自动全量加载**：`autoFullLoadsAtOpen`（500k 存储格 / 2M 网格 / 4s 后静默转全量，滚动不再等 sidecar）。
- [x] ✅ **冻结行懒加载条带**：`loadFrozenRowStrip`（gendesk #680，冻结行滚动后不再空白）。
- [x] ✅ **打印/导出前结算公式**：`settleFormulas`（打印、导出 PDF、保存 CSV 都会等引擎算完）。
- [x] ✅ **未访问工作表的页面设置**：`ensureSheetFileState`（打印不再用默认纸张/丢手动分页符）。
- [x] ✅ **整簿导出 PDF**（headless `outPath`）：`workbookPrintPayload` 按顺序导出所有可见工作表，此前只导当前表。
- [x] ✅ **“显示公式”按下态 + 状态栏提示**：`showFormulas` 传进 `ExcelShell`，加 `.status-flag`。
- [x] ✅ **状态栏统计可见性规则**：`applyStatusBarVisibilityRules`（勾掉 COUNTA 不再连带隐藏求和/均值）。
- [x] ✅ **大纲栏重绘**：`paintLoop`（genoffice#2113，不再 60fps 常亮）。
- [x] ✅ **过滤按钮/表格套用提示**：`filter-toggle` 失败原因、已在表格内的提示、组合图 Series 切换保留形状。
- [x] ✅ **批注图片/评论区拼写**：批注输入框 `spellCheck` 跟随 Proofing 开关。
- [x] ✅ **回落上游的 6 个“纯旧快照” fork 文件**：`load-budget.ts`、`app-constants.ts`、`clear-selection-keyboard.ts`、`excel-shortcuts.ts`、`global-shortcuts.ts`、`table-design.ts`、`function-arguments-runtime.ts`（后两者视上游补充保留为 fork）。

### 4.1b 已接线（第二轮：把“上游旧快照”的 fork 覆盖退回 vendor）

原则：**能从上游直接取的就不 fork**。这轮删掉了 11 个无需本地改动的 fork 文件，
并把其中真正的上游修复接回来（`editor.manifest.json` 的 fork 数 127 → 104）。

- [x] ✅ **组合图（bar+line）每系列 plot group / 次坐标轴**：`ChartPanels.tsx` 回落上游——Select Data 与图表类型下拉支持逐系列“系列类型 / 次坐标轴”，行列切换保留 combo 形状。
- [x] ✅ **CSV 导出按显示格式**：`csv-export.ts` 合并上游 `patternOf`（条件格式图案优先、1904 基准位移、`#####` 溢出重渲染）+ 我们的 CSV 方言（分隔符/行尾/BOM）。
- [x] ✅ **允许编辑区域密码哈希**：`hashSheetPassword`（`AllowEditRangesDialog` 回落上游）——密码按 Excel legacy hash 写入，改写时保留本会话已知的哈希，未知哈希 fail closed。
- [x] ✅ **数据透视“显示值为”基字段 / 基项**：`PivotFieldPane`、`pivot-field-model`、`workbook-ops` 回落上游（stdDev/var 聚合、percentOf*/difference/rank 等模式可选；gateway `pivot-value-modes` 本来都支持）。
- [x] ✅ **公式缓存“不完整运行”保护**：`incompleteRuns` + `overlayBetraysCache` —— 引擎因缺函数跑不全时，保存不再把可疑值写回公式的 cached `<v>`（文件里 Excel 自己的结果保持权威）。
- [x] ✅ **打印边框 NONE 判定**：`print-html.ts` 回落上游——行/列默认边框的 `NONE` 标记不再当成实线打印。
- [x] ✅ **`####` 溢出校准**：`numfmt-fix.ts` 回落上游（`HASH_INSET_PX`，数字可借用单元格外边距，只有网格线是硬边界）。
- [x] ✅ **表格与文件表格重叠检查**：`workbook-ops.ts` 回落上游（`areasIntersect`/`fileTableArea`，建表/改名时正确报 `appTableOverlapsFile`）。
- [x] ✅ **状态栏统计**：单格选择不再打 sidecar；流式工作簿上“空 values 但需要重算”的场景不再留空白页脚。
- [x] ✅ **toast `info` 级别**（3s 停留 + 图标）与 `toast-bus` 类型。
- [x] ✅ **上游样式表**：`styles.css` 回落上游（补回 `.spell-*`、`.np-*`、`.status-flag` 等，拼写对话框与批注图片面板才有正确外观）。

### 4.1c 已接线（第三轮：无宿主依赖的快修）

- [x] ✅ **设置页语言 8 → 21 种**：`LocaleChoice`/`LOCALE_CHOICES`/设置页选项补齐（原生名称），`langFromSettings` 改用 SDK `normalizeLang`（修 `zh-Hant`/`in`/`iw`）。Univer 自带面板对 th/nl/ms/he/hi/cs 仍英文（已写进 hint）。
- [x] ✅ **图片粘贴回落上游**：网页「表格 + 图片」可粘成图片；Excel 来源按 `htmlIsFromExcel` 判成单元格（genoffice#2566）。
- [x] ✅ **CSV 导入上限可配**：`csv.importLimitMb`（默认 64MB）+ `getCsvImportLimit()`；`data-tools-actions.ts` 回落上游。
- [x] ✅ **空转入口说明原因**：启动 nudge 仍用 `selectWorkbook` 返回当前文件；用户从菜单「打开」改为提示 + 取消；「合并工作簿」提示需要文件选择器（宿主侧仍未提供）。
- [x] ✅ **`verify` 新 check**：21 语言 i18n 键集必须等于 zh。
- [x] ✅ **CSV 存公式提示**：首次保存含公式的 CSV 会话 → 状态栏 + toast「CSV 只保存值」（新键 `appCsvValuesOnly`）。
- [x] ✅ **CSV 会话命令闸**：格式/表格/图表/对象/批注/链接/保护/名称/页面设置/切片器 命中即解释原因，不再"改完存的时候丢掉"。
- [x] ✅ **`.tsv` 独立认领**：claims + `CSV_EXTS`/`isTsvPath` + 强制 `\t` 方言 + 另存为/新建 `.tsv` 用制表符；`verify` 增断言。
- [x] ✅ **保存路径 `liveFormulaCacheValues`**：逐格与文件缓存比对（50k 上限）+ 去重，修「网格里新输入的公式只存文本、依赖项留旧 `<v>`」；顺带给 `univer-state` 补 `externalOverlay` 占位。
- [x] ✅ **`parseAddressParts` 导出**（脱敏接线时复用）。

### 4.1d 已接线（第四轮：脱敏 / 隐藏选区）

- [x] ✅ **脱敏（隐藏选区不让 AI 看）**，整条链路：
  - 契约：`desktopApi.readWorkbookRedactions()`、保存请求 `redactionStates`（`null` = 不知道 → 保持部件原样）、`WorkbookRedactionsResult`（`absent` / `ok` / `unreadable`）。
  - 引擎：`src/engine/redactions.ts`（只解 `xl/gxRedactions.json` 一个条目，`rawZipEntries` + `inflateSync`）+ `xlsx.page` 只读 op `redactions` + `planCellEditsToXlsx` 的 `redactionStates` 位（紧随 `externalLinkOps`）。
  - 页面：打开时读一次（`ai/redact-load.ts` 的 fail-closed 语义）、`redact-menu` 右键项、`RedactDialog`、`buildMark`/`restoreCellFill` 底色、`redact-marks-shift` 结构位移、保存 tick 的 `redactionsPendingSave`、拼写检查 `isWithheld` 按标记过滤。
  - `verify` 新增「脱敏往返」：写 → 读回一致 → `null` 保存不抹标记 → 部件损坏报 `unreadable`。

### 4.2 仍缺 —— 需要宿主（WorkStudio）先给 IPC / preload

> **现在就能修的（不需要宿主）见 `docs/xlsx-fix-now.md`；宿主侧评审见 `docs/xlsx-host-review.md`。**
>
> 评审结论与逐项拆解见 **`docs/xlsx-host-review.md`**：这 9 项里**只有 3 项必须宿主做**
> （剪贴板 EMF、拼写引擎桥、跨窗口点选中继），另外 1 项（通用"打开其它文件"选择器）强烈建议做；
> 加密 / Power Query / 外部链接 / 脱敏 / CSV 上限都能在插件内完成（引擎有 Node、字节在引擎里）。
> `src/editor-shared/desktop-api.ts` 是**插件内部契约**，扩它不需要宿主配合。

- [ ] ❌ **工作簿密码 / 加密**（**插件可做**，约 4–6 天）：CFB 探测 + MS-OFFCRYPTO 解密/加密都放引擎；`EncryptedWorkbookPasswordDialog`、`ChangeWorkbookPasswordDialog` 仍为死代码。可复用 `vendor/.../compound-file` 与 `apps/docs/src/main/docx-encryption.ts`。
- [ ] ❌ **Power Query 连接 / 刷新**（**插件可做**，约 3–4 天，需安全评审）：gateway 已有 `xlsx-connections` / `xlsx-connection-refresh`；缺「引擎出网 fetch + SSRF 门」与页面写回（`QueriesDialog` 仍为死代码）。
- [ ] ❌ **外部链接面板**（**插件可做**，约 4–5 天，依赖「打开其它文件」选择器）：读写都在 gateway `xlsx-external-links`；`ExternalLinksPanel`、`external-links-flow`、`external-link-values`、`external-link-target` 仍为死代码。
- [ ] ❌ **复制为 EMF**（**需宿主**，0.5–1 天）：插件已在渲染器里生成 EMF 字节，只差宿主 preload 提供 `isCopyEmfAvailable` / `appendCopyEmf`（Electron `clipboard.writeBuffer('EnhancedMetafile')`，与 text/html 并列写入）。
- [ ] ❌ **跨簿引用点选**（**需宿主**，1–2 天）：页面对页面的定向消息通道（arm/cancel/selected/armed/cancelled），需授权与超时；`function-arguments-runtime.ts` 因此只能是旧版。
- [ ] ❌ **CSV 导入上限与进度卡**（**插件可做**，约 1 天）：上限落插件设置即可；`ImportProgressCard`、`import-progress` 接到 `data-tools-actions.ts` 的导入流程。
- [ ] ⚠️ **拼写检查真正生效**（**需宿主**，0.5 天）：UI 已接，只差 preload 暴露 `window.nativeSpell`（`webFrame.isWordMisspelled` / `getWordSuggestions`）。替代方案是插件内置 `nspell` + 词典（约 0.5 MB/语言）。
- [ ] ❌ **通用「打开其它文件」选择器**（**需宿主**，0.5–1 天，强烈建议）：我们这边 `selectWorkbook` / `selectWorkbooksForMerge` / `openWorkbooksForMerge` 都是 stub → **「合并工作簿」按钮目前是空操作**，外部链接「定位源」也做不了。

### 4.3 仍缺 —— 只差移植（未做）

- [ ] ⚠️ **保存路径上游增强（剩余部分）**：`save-actions.ts` 的 `liveFormulaCacheValues`（逐格与文件缓存比对、50k 上限、去重）仍是我们的简化版；外链值覆盖缓存与脱敏状态落盘随 §4.2 一起做。
- [ ] ❌ **切片器 / 时间线持久化**：上游把 `xl/slicers/*` + `xl/slicerCaches/*` 写进文件并在打开时恢复（`restoreSlicerPanels`）；需要 `WorkbookSlicerPart` 契约 + 我们引擎的保存/读取支持，目前切片器仍是会话内状态。
- [ ] ⚠️ **图表类型转换的 combo 守卫**：上游 `WorkbookVisuals.tsx` 的 `convertibleType` 认 bar+line combo；我们的 `desktop-api` 图表编辑契约与之不同（`seriesSet` 字段不一致），整文件覆盖过不了类型检查，需要先对齐契约。
- [ ] ⚠️ **图片/形状粘贴与图标绘制细节**：`picture-paste.ts`、`WorkbookVisuals.tsx` 仍有小差异（clipboard 同时带 table/text 时是否走图片粘贴、上下文菜单 Escape 关闭实现）。
- [ ] ❌ **`hu` / `tr` 语言包**：`i18n/app|dialogs/hu|tr` 在物化树里但没注册进 `strings-app.ts` / `strings-dialogs.ts`；设置页可选语言也只有 7 种（`auto,zh,en,ja,ko,fr,de,es`）。
- [ ] ⚠️ **大文件能力**：我们用 wasm 流式打开 + 无 wasm 回退整份字节（≤64 MB）；GenOffice 有原生 Rust 引擎 + 大文件/公式流式路径，超大表格能力仍需实测（自动全量加载已补）。
- [ ] ⚠️ **CSV 剩余缺口**：非 UTF-8 原编码写回（需决定是否引 `iconv-lite`）、大 CSV 流式读、CSV 公式注入防护（见 `docs/xlsx-csv.md` §8/§9）。`.tsv` 认领、不可表示入口拦截、存 CSV 公式提示已落地。
- [ ] ❌ **AI 命名文件**：`file-naming` / “Name with AI…” 未接线。
- [ ] ⛔ **AI 面板 / AI 公式生成 / 单元格引用问答**：按架构删除。

---

## 5. PPTX

现状：fork 247 个文件（含 19 个上游没有的本地文件）vs 上游 274 个；上游独有 46 个 =
AI 44（`ai/*` 20 + `i18n/ai/*` 23 + `AiAskPopover`）、`i18n/strings-ai.ts`、`file-naming.ts`。
其余缺口已在本轮补齐（插件侧可独立完成的项已清零，剩余为宿主项与明确不做的项，
见 **`docs/pptx-remaining-checklist.md`**）；拷贝策略是 **能 git 不 fork**：上游文件由
`node scripts/sync-upstream.mjs` 从 `vendor/genoffice` 直接物化（`--check` 可校验漂移）。

- [x] ✅ **【P0】打印版式生效**：`shared/print-html.ts` 换上游版本（handout4/9、`PrintOrder`、`printPageSizeIn`）；
      `PrintDialog` 增加 4/9 讲义与打印顺序；`page/host.ts` 的 `printSlides` 改用 `buildPrintDocumentHtml`
      生成整份文档再打印，layout / orientation / frame / notes / order 与预览一致。
- [x] ✅ **导出视频（MP4）**：`video-export/{encoder,export-video,frames,timeline,transitions}.ts` + `components/ExportVideoDialog.tsx` 直接取自上游 git（未 fork），
      1080p/720p、每页秒数、使用已保存计时与旁白、进度、取消均已接线；H.264 + AAC 由 WebCodecs 编码、`mp4-muxer` 封装，
      无 H.264 编码器时提示“不支持”。
      差异：上游只产 **MP4**（不产 WebM）；文件写入走 `page/host.ts` 的 `videoFileOpen/Write/Close` 分片聚合 + 下载（WorkStudio 暂无流式写盘 IPC），
      长 deck / 大分辨率会占内存，后续可换宿主流式接口（工单见 **`docs/pptx-host-side-plan.md` §4**）。
- [x] ✅ **幻灯片尺寸对话框**：Design 菜单现为 16:9 / 4:3 / A4 / A3 + 横向/纵向 + “自定义大小…” + “用于新演示文稿”；
      自定义对话框支持 mm / cm / in、1–56 英寸范围校验（`editor/slide-size.ts` + `components/SlideSizeDialog.tsx`，与上游同实现）；
      菜单用 `getSlideSize` 读真实 EMU 尺寸、`matchSlideSizePreset` 高亮，非预设 deck 也能改；
      “用于新演示文稿”落 localStorage（`ai-slides-default-size`），经 `newBlank(fitWidth, size)` 静默应用到新建空白 deck（不进 undo、不置脏）。
- [ ] ⚠️ **高级打印（仅剩宿主契约）**：插件侧已就绪——`listPrinters` / `printerOptions` / `print` 走宿主命令并做能力探测，
      宿主未提供时自动隐藏打印机设置、回退系统对话框；份数 / 逐份 / 双面 / 选机只等 WorkStudio 落地打印命令。
      讲义 4/9 与打印顺序已生效。宿主契约见 **`docs/pptx-host-side-plan.md` §1**（本仓库不改 WorkStudio）。
- [x] ✅ **导出图片**：PNG + JPG 均已支持（`export-render.tsx` 的 `renderSlidesToImageBase64`，JPG 先铺白底；`host.ts` 按 `format` 写扩展名/MIME）；文件菜单与 `export-images-jpg` 命令都可触发。
- [x] ✅ **画布字距保真**：上游 `canvas-kerning.ts` 已物化并在 `page/main.ts` 首帧前安装
      （Konva `Context` 的 `fontKerning` 钉成 `normal`），Constantia 等字体宽度与 PowerPoint 对齐。
- [ ] ❌ **AI 命名文件**：`file-naming` / “Name with AI…” 未接线。
      宿主侧工单（单轮 completion + 授权/脱敏）见 **`docs/pptx-host-side-plan.md` §3**。
- [x] ✅ **Draw 笔收藏夹**：上游 `ink-presets.ts` + `components/DrawTab.tsx` + `ink.ts`/`InkOverlay.tsx`
      （铅笔笔型、`strokeLayers` 颗粒）与 `icons.tsx` 全部物化；16 色 + 专用荧光笔色板、笔宽含 8/22/30、
      可增删笔槽，“笔收藏”持久化到 `aislides.inkPresets`。
- [ ] ⚠️ **观众窗口**：Document PiP 可手动拖到第二屏；缺“自动检测第二屏全屏 / 交换显示器”（需要宿主 screen API）。
      宿主侧工单见 **`docs/pptx-host-side-plan.md` §2**。
- [ ] ⛔ **AI 面板 / Ask AI / 提示词生成 deck / Restyle / 重排**：按架构删除，由 WorkStudio 助手 + `pptx.*` 命令承担。
- [x] ✅ **`hu` / `tr` 语言包**：上游 6 个翻译文件已物化并由 `withFallback` 并入 `strings-{app,panes,ribbon}`
      （缺键回退 en，多余键忽略），切 hu/tr 不再显示英文。

---

## 6. 建议落地顺序

1. **PDF 编辑 + 转换**：先页面操作/注释/表单/签名，再 PDF→Office；这是和 GenOffice 差距最大的一块。
2. **套件导入/转换**：`.xls/.ppt`、ODF、HWP、Markdown/HTML→Word（`.doc/.dot` 已完成）；能显著扩大可打开文件面。
3. **DOCX 邮件合并 + 排版内核**：邮件合并仍是整块缺失；排版内核影响分页/表格/字体，需要 golden 回归。
4. ~~**XLSX 入口接线**~~：已完成（模拟运算表、拼写检查、批注图片、快捷键、打印/导出、渲染保真等，见 §4.1）；剩下的是 §4.2 的宿主 IPC 契约（加密、外部链接、Power Query、脱敏）与 §4.3 的少量移植。
5. **DOCX 上游同步**：优先页面边框/水印完整对话框、打印选区、排版/字体，再处理审阅细节。
6. **PPTX 打印驱动参数（需宿主）**：份数/逐份/双面/选机要走 WorkStudio 打印契约；其余 PPTX 缺口（打印版式、视频、尺寸、JPG、讲义 4-9/顺序、字距、笔收藏夹、hu/tr）已完成。
7. **P2**：CLI / MCP / 全库搜索、Markdown/HTML 应用、`hu/tr`、AI-only 动作接线。

---

## 7. 证据与口径

| 来源 | 用途 |
| --- | --- |
| `vendor/genoffice @ f6c2358c` | 上游源码基准；`git ls-tree` 可看到完整 apps/packages |
| `docs/docx-genoffice-inventory.md` | DOCX 逐文件处置；`upstream-sync` 83 项即“上游有、fork 没有”（由 `node scripts/gen-genoffice-inventory.mjs` 生成） |
| `docs/docx-genoffice-inventory.csv` | 可脚本筛选的逐文件清单（同上，生成物） |
| `scripts/audit-genoffice-fork.mjs` | DOCX fork 与上游 diff / 闭包 / i18n 键集合 |
| `packages/xlsx/editor.manifest.json` | XLSX fork 覆盖清单；`removed: []` 表示不删上游文件 |
| `packages/xlsx/scripts/sync-renderer.mjs` | XLSX “vendor 全量 + fork 覆盖”的物化规则 |
| `packages/xlsx/build/sheets/src/renderer` | 物化后的真实页面树，可查死代码/未接线组件 |
| `git -C vendor/genoffice ls-tree HEAD apps/slides/src/renderer` | PPTX 上游文件清单（当前 sparse checkout 未取 apps/slides）；`-r --name-only` 与 fork 做 `comm` 即 §5 的 63 个差集 |
| `packages/pptx/src/page/host.ts:1894`（`printSlides`）vs 上游 `apps/slides/src/main/print-window.ts` | PPTX 打印版式未生效的证据（宿主只取 `pngsBase64`） |
| `packages/pptx/src/shared/ipc.ts:1247`（`PrintSlidesOp`） | 缺 `order` / 打印驱动参数 |
| `packages/pptx/scripts/sync-upstream.mjs` | 从 `vendor/genoffice` 直接物化上游文件（`--check` 校验漂移），落实“能 git 不 fork” |
| `docs/pptx-host-side-plan.md` | 需宿主（WorkStudio）的 PPTX 工单：打印驱动参数、观众窗口第二屏、AI 命名、视频流式写盘 |
| `docs/pptx-plugin-side-backlog.md` | 插件侧（不依赖宿主）的可执行清单：上游对齐 7 项（已全部完成）+ 质量路线图剩余 7 项 + 工程/体验 4 项 |
| `docs/pptx-upstream-drift.md` | `packages/pptx/scripts/audit-upstream-drift.mjs` 生成的上游漂移分诊表 |
| `docs/pptx-remaining-checklist.md` | 剩余清单总表：现在能做 / 等宿主 / 明确不做 / 已完成 |
| `docs/pdf-design.md` | PDF 只读边界与 P2 未实施 |
| `packages/pdf/src/viewer` vs `vendor/genoffice/apps/pdf/src/renderer` | PDF 25 vs 94 个文件 |
| `README.md`（本仓库 / GenOffice） | 产品能力、manifest、已知边界 |
