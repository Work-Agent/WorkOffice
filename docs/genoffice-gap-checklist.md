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
| P0 | **DOCX 邮件合并 + 审阅窗格** 未实现 | Mailings 整块缺失；修订只能逐条接受/拒绝，没有审阅面板/气球/标记模式 |
| P0 | **XLSX 工作簿密码/加密、外部链接、模拟运算表、Power Query、拼写检查** 入口未接线 | 上游组件在 vendor 里，但 fork 的 `App/ExcelShell` 没有挂载 |
| P1 | **PPTX 导出视频、A4/A3/自定义尺寸、高级打印、JPG 导出** | 演示文稿交付形态少一截 |
| P1 | **DOCX fork 落后上游**：83 个非 AI 文档文件未进 fork | 排版/字体/分页/页面边框/水印/打印选区等持续落后 |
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
- [ ] ⚠️ **语言包**：GenOffice 23 个 locale；我们 21 个，缺 `hu` / `tr`（DOCX、XLSX、PPTX 都缺）。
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

现状：fork 368 个文件，上游 476 个；**126 个上游独有，其中 83 个是非 AI 文档功能**
（见 `docs/docx-genoffice-inventory.md` 的 `upstream-sync`）。另有 172 个文件有差异、
11 个是“本地只是旧快照”的 `fork-stale`。

### 3.1 整块缺失（上游有，fork 完全没有）

- [ ] ❌ **邮件合并 / Mailings 选项卡**：选择 `.xlsx/.csv` 数据源、`MERGEFIELD`、记录预览、单文档输出、每记录一个 `.docx`、信封、标签。
- [ ] ❌ **审阅窗格 `ReviewingPane`**：修订/批注汇总、按类型筛选、跳转。
- [ ] ❌ **修订选项 / 气球 / 标记模式**：`TrackChangesOptionsDialog`、颜色按作者、气球边距/宽度/行、编辑/审阅/查看模式、批注/修订显示切换。
- [ ] ❌ **按条件接受/拒绝修订**：按作者、下一条、所选、当前显示。
- [ ] ❌ **打印当前选区**（`print-page-of-selection.ts`）。
- [ ] ❌ **完整页面边框对话框**：线型、颜色、宽度、艺术边框、阴影、偏移、应用范围。
- [ ] ❌ **完整水印对话框**：图片水印、字体、颜色、缩放、透明度、方向、冲蚀。
- [ ] ❌ **故事视图**（`story-view`、`story-revisions`）：页眉/页脚/脚注/文本框等“故事”集中编辑与修订视图。
- [ ] ⚠️ **结构标题 / 大纲细节**：fork 有基础大纲与 TOC 插入/更新，但上游 `structural-headings` 等重构未同步。

### 3.2 有但不完整 / 保真度不足

- [ ] ⚠️ **页面边框**：现有 Ribbon 只有“方框开/关”，没有上游完整对话框。
- [ ] ⚠️ **水印**：现有只有文字预设 + 自定义文字；`set_watermark` op 支持图片/字体/缩放等，但 UI 没接。
- [ ] ⚠️ **样式窗格**：缺“应用样式 / 当前样式 / 只显示使用中 / 选中所有实例”等上游增强。
- [ ] ⚠️ **排版内核**：上游新增 `table-layout/*`、`text-layout/*`（CJK 断行、列宽、字体回退、行高因子）、`pagination-loop/pass/plan`；fork 仍是旧实现。
- [ ] ⚠️ **字体包**：上游新增 Aptos、Bookman Old Style、Cambria Cyrillic、Century Gothic、David、Kristen ITC、Bengali/Cordia/Sarabun、Balanced Space 等 32 个资产；fork 没有。
- [ ] ⚠️ **修订/批注细节**：`revision-filters`、`story-revisions`、`comment-card`、`comments-mode`、`balloon-markers` 等上游重构未进 fork。

### 3.3 AI / 数据

- [ ] ❌ **agent 动作未接线**：`write_document`、`generate_mindmap`（SKILL 明确“仍不接线”）。
- [ ] ⛔ **AI 面板 / Ask AI / MindMapCard / AI 修订作者**：按架构删除。
- [ ] ❌ **`hu` / `tr` 语言包**。

---

## 4. XLSX

现状和 DOCX 不同：XLSX 采用 **vendor 全量 + `src/editor` 只放改过的文件** 的构建期物化
（`scripts/sync-renderer.mjs`，`editor.manifest.json.removed = []`）。
所以“文件不在 `src/editor`”不等于没功能；真正的缺口是 **fork 的 `App.tsx` / `ExcelShell.tsx`
没有 import 上游新组件**，这些组件在物化树里是死代码。

- [ ] ❌ **工作簿密码 / 加密**：打开加密工作簿、设置密码、修改密码、移除密码。
      （`EncryptedWorkbookPasswordDialog`、`ChangeWorkbookPasswordDialog` 均未接线）
- [ ] ❌ **外部链接面板**：查看/更新/断开外部引用、改数据源、定位源工作簿。
      （`ExternalLinksPanel`、`external-links-flow` 未接线）
- [ ] ❌ **What-If 模拟运算表**：单变量/双变量数据表。
      （`DataTableDialog`、`data-table` 未接线）
- [ ] ❌ **Power Query 连接 / 刷新**：查询连接列表、刷新、取消、截断提示。
      （`QueriesDialog`、导入进度未接线）
- [ ] ❌ **拼写检查**：检查/忽略/全部忽略/学习/替换/全部替换。
      （`SpellingDialog` 未接线）
- [ ] ❌ **导入进度卡**：CSV/查询导入进度与取消。
      （`ImportProgressCard`、`import-progress` 未接线）
- [ ] ⚠️ **批注图片**：已有 `NotePicturesPane` 只读列表；缺 `note-picture-actions` 的插入/移除/悬浮卡。
- [ ] ❌ **隐藏选区不让 AI 看**：`redact-*`（菜单、范围位移、底色、动作）未接线。
- [ ] ❌ **Excel 365 函数**：`excel-365-functions` 未接线。
- [ ] ❌ **排序时公式引用修正**：`sort-formula-refs` 未接线（排序后引用可能错位）。
- [ ] ⚠️ **垂直对齐渲染**：`vert-align-render` 未接线，渲染保真度落后上游。
- [ ] ❌ **AI 命名文件**：`file-naming` / “Name with AI…” 未接线。
- [ ] ⚠️ **大文件能力**：我们用 wasm 流式打开 + 无 wasm 回退整份字节（≤64 MB）；GenOffice 有原生 Rust 引擎 + 大文件/公式流式路径，超大表格能力仍需实测。
- [ ] ⚠️ **CSV 剩余缺口**：非 UTF-8 原编码写回、`.tsv` 独立认领、CSV 会话 UI 禁用不可表示入口、大 CSV 流式读、存 CSV 时公式提示、CSV 公式注入防护（见 `docs/xlsx-csv.md` §8/§9）。
- [ ] ⛔ **AI 面板 / AI 公式生成 / 单元格引用问答**：按架构删除。

---

## 5. PPTX

现状：fork 229 个文件 vs 上游 274 个；上游独有 63 个，主要是 30 个 i18n、20 个 AI、
5 个 video-export、4 个组件。整体比 DOCX 接近，但仍有明确缺口。

- [ ] ❌ **导出视频**：MP4/WebM、分辨率 1080p/720p、每页秒数、使用已保存计时与旁白、进度、取消。
      （上游 `video-export/{encoder,export-video,frames,timeline,transitions}.ts` + `ExportVideoDialog`）
- [ ] ⚠️ **幻灯片尺寸**：已有 16:9 / 4:3；缺 A4 / A3 / 自定义宽高 / 纵向 / mm-cm-in 单位 / “用于新演示文稿”。
- [ ] ⚠️ **高级打印**：已有基础打印；缺份数、逐份、双面（长边/短边）、选择打印机、系统打印对话框、讲义 4/9 版式、打印顺序。
- [ ] ⚠️ **导出图片**：已有 PNG；缺 JPG 选项。
- [ ] ❌ **画布字距保真**：`canvas-kerning.ts` 未引入，部分字体（如 Constantia）与 PowerPoint 字宽有偏差。
- [ ] ❌ **AI 命名文件**：`file-naming` / “Name with AI…” 未接线。
- [ ] ⚠️ **观众窗口**：Document PiP 可手动拖到第二屏；缺“自动检测第二屏全屏 / 交换显示器”（需要宿主 screen API）。
- [ ] ⛔ **AI 面板 / Ask AI / 提示词生成 deck / Restyle / 重排**：按架构删除，由 WorkStudio 助手 + `pptx.*` 命令承担。
- [ ] ❌ **`hu` / `tr` 语言包**。

---

## 6. 建议落地顺序

1. **PDF 编辑 + 转换**：先页面操作/注释/表单/签名，再 PDF→Office；这是和 GenOffice 差距最大的一块。
2. **套件导入/转换**：`.xls/.ppt`、ODF、HWP、Markdown/HTML→Word（`.doc/.dot` 已完成）；能显著扩大可打开文件面。
3. **DOCX 邮件合并 + 审阅窗格**：两块完整产品功能，用户可见度最高。
4. **XLSX 入口接线**：工作簿密码、外部链接、模拟运算表、Power Query、拼写检查；工作量主要是把上游组件接回 fork 的 `App/ExcelShell`。
5. **DOCX 上游同步**：优先页面边框/水印完整对话框、打印选区、排版/字体，再处理审阅细节。
6. **PPTX 导出视频 + 尺寸/打印/JPG**。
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
| `git -C vendor/genoffice ls-tree HEAD apps/slides/src/renderer` | PPTX 上游文件清单（当前 sparse checkout 未取 apps/slides） |
| `docs/pdf-design.md` | PDF 只读边界与 P2 未实施 |
| `packages/pdf/src/viewer` vs `vendor/genoffice/apps/pdf/src/renderer` | PDF 25 vs 94 个文件 |
| `README.md`（本仓库 / GenOffice） | 产品能力、manifest、已知边界 |
