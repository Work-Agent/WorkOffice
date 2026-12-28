# GenOffice 优化方案（分插件 · 可执行版）

配套文档：[`genoffice-feature-gap.md`](./genoffice-feature-gap.md)（缺口事实与证据）、
[`architecture.md`](./architecture.md)（分层与 fork 策略）、各插件设计方案。

分工：**缺口事实**在 feature-gap；**怎么干、按什么顺序干、每步产出什么**在本文件。

---

## 0. 两条规则（先读）

| # | 规则 | 含义 | 反例（会被拒） |
| --- | --- | --- | --- |
| R1 | **先补当前 pin，后升级 pin** | 当前 `vendor/genoffice` 上能做的功能立即做；上游新代码等 pin 升级批次一起取 | 为了一个对话框先去改 submodule |
| R2 | **能 git 的不要 fork** | 当前 pin 里已有的实现一律从 `vendor/genoffice` 取（import / 物化），本地只写接缝；`vendor/**` 只读 | 把上游 400 行文件抄一遍再改 3 行 |

判定「当前 pin 有没有」的三步法（**不要只比 i18n 键名**，上游会改名）：

```text
① 组件/模块文件：vendor/genoffice/apps/<app>/src/renderer 里有没有对应文件
② 文案值：本地 i18n/{app,ribbon}/zh.ts 里搜「中文标签」，有标签基本就有入口
③ 调用链：菜单/按钮的 onClick 是否接到实现（grep 到组件里）
```

三步都缺 → 「确认缺」；有标签但没接线 → 「未接线」；有实现但深度不够 → 「部分」。

工作量口径：**S** ≤1 天 / **M** 2–5 天 / **L** 1–3 周 / **XL** >3 周。

---

## 1. 总体路线

```text
P0 解阻断点 ────► P1 当前 pin 补功能 ────► P2 分批升 pin ────► P3 宿主工单 ────► P4 不做
（已完成）        （docx / pptx / pdf）      （xlsx→pdf→slides→docs）  （4 项优先）
```

| 阶段 | 目标 | 关键判据 | 粗估 |
| --- | --- | --- | --- |
| P0 | 升级通道在编译层无阻断 | `bibliographyLine` / `SourceInfo` 解耦 | ✅ 已完成 |
| P1 | 用户可见功能补齐（不动 pin） | 每个插件「确认缺」清单减少 | 4–6 周 |
| P2 | 跟上上游主流 | `editor-diff` / `sync-upstream` / `audit-*` 指标改善 | 6–9 周 |
| P3 | 解锁已实现但被宿主卡住的功能 | 宿主 4 张工单交付 | 取决于宿主 |
| P4 | 范围收口 | 明确书面「不做」 | — |

阶段闸门（gate）统一在 §7；任何批次未过闸门不进入下一批。

---

## 2. 标准优化流程（所有插件通用的 7 步）

| 步 | 动作 | 产物 | 时间盒 |
| --- | --- | --- | --- |
| 1 取证 | 跑该插件的审计脚本 + 三步入口法 | 该功能一句话结论（缺 / 未接线 / 部分 / 已有） | ≤30 min |
| 2 判定 | 按 R1/R2 选实现路径：取上游 / 本地实现 / 等宿主 / 不做 | 工作单里「路径」字段 | ≤15 min |
| 3 设计 | 定落点文件、需要的引擎 API、i18n 键、是否新增 op | 半页改点说明（写在 PR 描述） | ≤1 h |
| 4 实现 | 优先复用引擎 op 与上游文件；本地只写接缝 | 代码 + 复用的上游出处注释 | M 级 1–3 天 |
| 5 接线 | Ribbon / 对话框 / App 状态 / 23 语言 i18n | 入口可用 | ≤半天 |
| 6 验证 | 纯逻辑抽函数 + `node --test`；跑闸门 | 测试 + 四色结果 | ≤半天 |
| 7 归档 | 更新 `genoffice-feature-gap.md` 状态；复跑审计脚本 | 文档 diff | ≤15 min |

**只在第 4 步写代码**；第 1–3 步结论写进工作单，避免「写完才发现上游已有」。

---

## 3. DOCX 明细

### 3.1 缺口清单（已用三步法复核）

| 功能域 | 缺口 | 判定 | 路径 | 量 | 优先级 |
| --- | --- | --- | --- | --- | --- |
| 段落格式 | 表格单元格「边框和底纹」对话框、边框画笔 | ✅ 都已交付：对话框（`CellBordersShadingDialog` + `cell-borders-shading.ts`，含「应用于: 单元格 / 表格」，表格级 `tblBorders` + `tblFill`，9 条回归）；**画笔**（取上游 `table-border-painter.ts` + `components/table-border-pens.tsx`，表格设计▸边框▸画笔，7 条回归） | 本地对话框 + 取上游画笔 | S（已完成） | P1-A |
| 表格 | 内置表格样式库（`table-style-gallery` + Word 样式解析） | ✅ 已交付（`table-style-catalog.ts`：105 个内置样式 + 写回 `w:style` + 预览，画廊卡片） | 本地实现（用引擎 `BUILT_IN_TABLE_STYLES` / `builtInTableStyleInfos`） | M | P1-B |
| 文档级 | 文档属性（摘要 / 自定义） | ✅ 已交付（`PropertiesDialog` + `doc-properties.ts`） | 本地实现；**pin 的 `saveDocx` 已有 `SaveOptions.properties`**（缺部件会补 content-type/rels），无需保存后补写 | M（已完成） | P1-A |
| 段落格式 | 文字效果（发光 / 映像 / 阴影 / 轮廓） | ✅ 已交付轮廓/发光/映像/旧式效果（对话框 + mark + `fxOwn` 写回）；3D 文字引擎无模型 | 本地实现（引擎已渲染并保存 `w14:textOutline`/`w14:glow`/`w14:reflection`/`w:outline…`） | M | P1-B |
| 页面 | 绘图网格 | ✅ 已交付（`DrawingGridDialog` + `drawing-grid.ts`） | 本地实现（settings.xml 六项 `w:drawingGrid*` + 视图网格） | S | P1-A |
| 视图 | 垂直标尺 | ✅ 已交付（`VerticalRuler.tsx`） | 本地实现（`line-metrics` + `pagination-gaps` 页跟随） | S | P1-A |
| 视图 | 选择窗格（图形列表 + 点击定位） | ✅ 已交付（物化上游 `page-objects`/`object-multi-select`/`SelectionPane` + 样式组按钮，4 条回归） | 取上游（pin `f444c55a`） | M（已完成） | P1-B |
| 视图 | 显示格式（Reveal Formatting） | ✅ 已交付（`RevealFormattingDialog`） | 本地实现（读 `RibbonFormatState`） | S（已完成） | P1-C |
| 插入 | 自动图文集（building blocks） | ✅ 已交付本机条目（`auto-text.ts` + `AutoTextDialog`，5 条回归）；文档内 glossary 未接，但**不用等 pin**：pin 引擎有 `glossary-autotext.ts`，上游同名文件（`editor/auto-text.ts`，114 行）已用它读文档内的 glossary | 本地实现（localStorage 存 PM fragment）；后续取上游 `editor/auto-text.ts` 替换（本地只要保留 i18n/对话框接缝） | S（本机已完成；glossary 取上游） | P1-C |
| 插入 | 图标库（按类别分组的矢量图标） | ✅ 已交付（物化上游 `icon-library` 476 个 Fluent 图标 + `IconsDialog` + `insert-icons`，4 条回归） | 取上游（pin `f444c55a`） | M（已完成） | P1-C |
| 编辑 | 排序（段落 / 表格，最多 3 键） | ✅ 已交付（`editor/sort-paragraphs.ts` + `SortDialog`） | 纯逻辑（PM 事务；按上游移植去掉修订分支） | M（已完成） | P1-B |
| 审阅 | 比较文档（并排 + 合并） | ✅ 已交付（新文档目标）：`CompareDocumentsDialog` + `compare-request.ts` + `runCompare`（引擎 `compareDocuments` / `keepRevisions` 生成红线段落 docx；宿主 `openResultTab` 或另存/下载；写回当前文档 target 暂禁），4 条回归；旧 `ComparePanel` 段落 diff 保留 | 取上游 `CompareDocumentsDialog`/`compare-request` + 引擎 `compareDocuments` | M–L（已完成） | P2 |
| 公式 | 公式选项（断行 / 对齐 / 分数线 / 数学字体 / 上下限位置） | ✅ 已交付：取上游对话框 + `math-defaults.ts`，落盘走 `SaveOptions.mathPr`（引擎只写变了的子字段） | 取上游（pin `f444c55a`） | M（已完成） | P1-C |
| 版式 | 中文版式（注音 / 纵横混排 / 合并字符…） | ✅ 全部已交付：段落级（`ParagraphAsianTab` + `paragraph-asian-typography`，4 条回归）+ 文档级「排版选项…」（`asian-typography.ts` + `AsianTypographyDialog`，6 条）+ 纵横混排 / 合并字符（`asian-layout.ts` + `AsianLayoutDialog`，4 条） | 本地实现（`AutoSpace` 等已有 + 上游文案） | L（已完成） | P2 |
| 版式 | 断字（自动断字 + 区域） | ✅ 已交付（`hyphenation.ts` + `HyphenationDialog`） | 本地实现（settings.xml 四项 + CSS 近似） | S（已完成） | P1-C |
| 样式 | 样式管理器（复制/删除/重命名/导入） | ✅ 已交付核心能力（重命名/删除/从文件导入）；「写回另一个文件」等宿主 `organizerOpen/organizerSave` | 取上游语义（引擎 `style-organizer`）+ 本地对话框 | M（已完成核心） | P1-C |
| 校对 | 校对语言（按选区设语言）、隐藏文字 | ✅ **已交付（本轮）**：`LanguageDialog` + `proofing-language.ts` + `language-detect.ts`（自动检测扩展已注册）+ schema `lang`/`noProof` + convert 双向读写；入口在审阅▸校对▸语言；9 条回归。隐藏文字在 `FontDialog`（`appHiddenText` 勾选，`vanish`/`vanishOwn`） | 功能切片（取上游） | S（已完成） | P1-A |
| 引用 | 索引 / 图表目录 / 引文目录（Table of Authorities） | ✅ 已交付：`IndexTablesDialog` 四个页签（目录/图表目录/索引/引文目录）+ 各自的格式选项与生成/重建；标记引文（TA）、标记索引项（XE）、concordance 自动标记（`<input type=file>`）；`positionsToPages` 提供页码 | 取上游（pin `f444c55a`）+ 本地适配 | M（已完成） | P1-C |
| 引用 | 脚注 / 尾注「选项」对话框 | ✅ 已交付（`FootnoteOptionsDialog` + `note-props.ts`，文档级 + 应用于本节 + `ConvertNotesDialog` 脚注↔尾注转换 4 条回归 + 按节 3 条回归） | 本地实现（settings.xml / sectPr `w:footnotePr`/`w:endnotePr`）+ 取上游 `convertNotes` 语义 | S（已完成） | P1-B |
| 已物化 | 8 个上游文件（`cross-cell-drag` `selection-highlight` `dblclick-word` `outline-view` `structural-headings` `story-revisions` `track-changes-options` `print-page-of-selection`）+ 本轮的 `story-view` | **已物化（pin 版本）**：放在 `src/editor/editor/` 与 `src/editor/`，调用点不再走 `@docs/*`（避免 HEAD 页面层的 store 增强与本地 fork 冲突）。`story-view.ts` 之前只是个 262 行的老 fork，本轮按 pin 原文重物化（639 行），写作视图才完整 | 保持本地副本；升级 pin 时再按上游 diff 合并 | — | 已完成 |
| 内核 | 批次 4（表格列宽 10 / 行内字体 20 / 分页 17 / 排版配套 13 / 新内核 2） | ✅ **已交付**：行盒 / 字体 / 表格三接缝默认切 next；`eval:kernels` 对上游 Word truth：字体 130/130、表格 autofit 76/76、行盒 10/10 一致；`?layoutKernel=legacy` 可回退 | Word truth（`scripts/eval-kernel-truth.mjs`） | XL（已完成） | P2 |
| 修订 | 表格属性修订回退（`tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange`） | ✅ **已交付（本轮）**：物化上游 `editor/editor/prop-change-restore.ts`（纯函数：旧属性 → 节点属性），`extensions.ts`/`convert.ts` 双向属性，`revisions.ts` 收集 + 接受/拒绝（拒绝回退旧属性，接受只标 resolved）；6 + 4 条回归 | 取上游（pin `f444c55a`） | M（已完成） | P2 |
| 清理 | AI 残留 | ✅ 已交付（`086d7f0`）：面板文案 97 键 × 23 语言包 + `main.tsx` 的 AI 偏好启动链；`ai/` 目录是 agent/MCP 的 ops 层，保留 | — | 已完成 | — |

### 3.2 等宿主 / 硬阻塞（不在本仓解）

| 项 | 卡点 | 处置 |
| --- | --- | --- |
| 邮件合并 UI（`MailMergePanel` + `ribbon-mailings-tab`） | 数据源由宿主 main 读取 | 工单 H1；本地已用「粘贴 CSV」兜住 |
| 本机字体索引 `docs:font-metrics` | 宿主未提供 | 工单 H2；当前降级用 `word-faces.json` |

> `prop-change-restore.ts`（表格属性修订回退）**不再卡在这里**（2026-12-15）：已物化上游文件并把 `tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange` 接入 `revisions.ts` 的收集/接受/拒绝，见 §3.1 与 §3.5。

### 3.3 批次

| 批次 | 内容 | 完成判据 |
| --- | --- | --- |
| docx-1 | 清 AI 残留 + 绘图网格 + 垂直标尺 + 9 文件（`dblclick-word`/`selection-highlight`） | ✅ **已交付**：删除 9 个死 AI 文件 + 21 条 ai 文案；绘图网格/垂直标尺各带回归；9 文件物化为 pin 版本（`仅 upstream 有` 56→55）。校对语言当时改成等 pin。 |
| docx-2 | 文档属性 + 表格单元格边框和底纹对话框 + 脚注/尾注选项 | ✅ **已交付**：`doc-properties.ts`/`PropertiesDialog`（9 条回归）、`cell-borders-shading.ts`/`CellBordersShadingDialog`（7 条）、`note-props.ts`/`FootnoteOptionsDialog`（8 条）；属性走引擎 `SaveOptions.properties`，脚注选项走 settings.xml |
| docx-3 | 排序 + 文字效果 + 选择窗格 + `cross-cell-drag`/`track-changes-options`/`print-page-of-selection` | ✅ **已交付**：排序（7 条）、文字效果（5 条）、选择窗格（4 条，物化上游 `page-objects`/`object-multi-select`/`SelectionPane`，commit `5d00894`）；9 个上游文件在 docx-1 已物化 |
| docx-4 | 图标库 + 自动图文集 + 显示格式 + 样式管理器 + 引文目录 + 断字 + 公式选项 | ✅ **已交付**：显示格式（5 条）、断字（6 条）、自动图文集（5 条）、图标库（`793a0e2`）、公式选项（6 条）、样式管理器（5 条：引擎 `StyleUpsert.remove` + `styleCopyUpserts` 够用）、目录/索引/引文（`8b9857b`：`IndexTablesDialog` 四页签 + 标记引文/索引项 + concordance）；只剩样式管理器「写回源文件」等宿主 |
| docx-5（P2） | 批次 4 接线：行盒 / 字体 / 表格三接缝 | ✅ **已交付**：三接缝默认 next；Word truth 字体 130/130（旧 39/130）、表格 autofit 76/76（旧 18/76）、行盒 10/10 一致；`?layoutKernel=legacy` 回退；7 条接缝回归 |
| docx-6（P2） | 表格属性修订回退（`tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange`） | ✅ **已交付**：`prop-change-restore.ts` 物化 + 两级（表/行·格）收集与接受/拒绝，6 条 + 4 条回归 |

### 3.5 与 pin 的距离（实测，2026-12-17）

工具：`node packages/docx/scripts/audit-upstream.mjs [--list|--json]`
（逐文件比 `vendor/genoffice/apps/docs/src/renderer/**` 与 `packages/docx/src/editor/**`）

| 分类 | 数量 | 说明 |
| --- | --- | --- |
| 上游文件总数 | 630 | `apps/docs` 渲染层 |
| 本地 fork 文件 | 582 | 其中 64 个本地独有（插件自有/分叉实现） |
| 一致 | 224 | 真正的镜像 |
| 有差异 | 294 | 我们的 fork（含插件自有改动）**或落后版本** |
| 仅上游有 | 112 | `ai/` 15 不做，其余 97 是潜在缺口/上游拆出的辅助模块 |

按目录（仅上游有 / 有差异）：`editor` 49/86、`components` 25/64、
根目录 20/37、`i18n/*` 0/76（三个语言包分片各 23 + `i18n` 根 7，键集不同）、`commands` 9/0
（上游把菜单命令抽成了 `commands/` 目录，我们的 fork 还散在 App 里）；另有 `ai` 15/13、
`mail-merge` 1/2、`text-layout` 0/7（`font-rules` 1/3）、`table-layout` 0/4。

键集距离（`node scripts/audit-genoffice-fork.mjs`）：`i18n/app/zh` 本地 902 / 上游 870
（缺 0，本地独有 32）；`i18n/ribbon/zh` 本地 1798 / 上游 1833（缺 0，本地独有 38；运行时 1871，
含 `...ribbonCommonZh` 摊开的 73 个共用词）；`i18n/ai` 不做（缺 135）。ribbon/app 分片已按
「上游原文 + 插件自有键」整份重生成，`packages/docx/scripts/sync-i18n-shards.mjs --check` 钉住等式。

**结论**：docx 与 pin 的距离远大于 pptx（pptx 当时 73 个 fork、83 处冲突）。docx 的
270 个「有差异」里有相当一部分是**老版本 fork**，所以「物化上游文件」不能像 pptx 那样
按依赖闭包一路拿——上游新文件会引用老 fork 里不存在的导出（实测：物化 132 个后
立刻 680 条 tsc 错误，主要集中在 `reference-commands`/`IndexTablesDialog`/
`DocumentDialog`/`LinksDialog`/`CompareDocumentsDialog`）。

所以 docx 的 pin 跟随要按 **功能切片** 推进，每片自洽且能单独跑绿：

| 片 | 内容 | 状态 |
| --- | --- | --- |
| 图标库 | `icon-library/`（476 个 Fluent 图标）+ `IconsDialog` + `insert-icons` | ✅ `793a0e2`（4 条回归） |
| 选择窗格 | `page-objects`/`object-multi-select`/`SelectionPane` | ✅ `5d00894`（4 条回归） |
| 拼音指南 | `phonetic-guide` + `PhoneticGuideDialog` + `phonetic-default-reading`（`pinyin-pro`） | ✅ `69cc3d5`（5 条回归） |
| 制表位 | `TabsDialog` + `components/tab-stops.ts`（位置/对齐/前导符/清除 + 文档默认制表位）；段落对话框底部「制表位…」 | ✅ 本轮（6 条回归；默认制表位 走 `SaveOptions.defaultTabStopTwips`） |
| 字体替换 | `FontSubstitutionDialog`（上游 `BordersShadingDialog.tsx` 中的导出）+ `font-substitutes.ts` + `convert-fonts.ts` + `font-conversion-history.ts`；文件 ▸ 字体替换… | ✅ 本轮（6 条回归；编辑器内转换 + 存盘字节转换 + 撤销/重做） |
| 突出显示修订 | `HighlightChangesDialog`（跟踪开关 / 跟踪移动 / 屏幕与打印标记）；审阅 ▸ 修订 ▸ 突出显示修订… | ✅ 本轮（6 条回归；打印时临时切显示模式，关掉还原） |
| 表格 ↔ 文本 | `editor/table-convert.ts`（取上游）+ `TableConvertDialogs` 的两个对话框 + 本地 `FormDialog`；表格工具 ▸ 布局 ▸ 数据 | ✅ 本轮（7 条回归；行级修订记录顺带补了 `activeTracking`/`revisionDateNow`/`withRowRecord`） |
| 图形对象（对齐/组合） | `object-align`/`object-group`/`arrange-target`（取上游）+ `extensions.ts` 的 `imageDropPages`/拖拽注册点 + `obstacle-plan.ts`（部分）；图片格式/形状格式 ▸ 排列 | ✅ 7 条回归（多选拖拽跟随见下） |
| 多选拖拽跟随 | `floatingObjectDragPlugin` 接 `sharedDrawingDrag`/`objectDragFollower` 的 begin/move/drop | ✅ 本轮（3 条回归，jsdom 真拖拽） |
| 自动图文集 glossary | 引擎 `docxAutoTextEntries`/`docxAutoTextBody` → `documentAutoText`/`insertDocumentAutoText`；对话框分组 | ✅ 本轮（+4 条回归） |
| 文字效果映像 | `text-effects` 的 `reflectionDecl`/预设、mark `textReflection`+`fxOwn`、convert 双向、对话框映像组 | ✅ 本轮（重写为 9 条回归，含 saveDocx 往返） |
| 表格样式库 | `table-style-catalog`（105 个内置样式目录/写回/预览）+ 画廊卡片 | ✅ 本轮（5 条回归） |
| 完整题注 | `caption.ts`（标签库/编号格式/章节号/排除标签/自动题注规则）+ 对话框重写 + 表格/公式插入走 `withAutoCaption` | ✅ 本轮（6 条回归） |
| 符号对话框 | 上游 `SymbolDialog` + `editor/font-symbol.ts`（符号字体 w:sym）+「其他符号…」 | ✅ 本轮（5 条回归） |
| 自动更正自定义替换表 | `autocorrect-pref` 存储 + `autocorrect` 的 `customReplace`/`customReplacementOf` + 对话框替换表区 | ✅ 本轮（5 条回归） |
| 自定义快捷键 | `editor/key-overrides.ts` + 快捷键对话框改绑 + App 窗口 keydown 分派/让路 | ✅ 本轮（7 条回归） |
| 中文版式（文档级） | `editor/asian-typography.ts`（settings.xml 标点压缩/严格禁则/自定义禁则表）+ `AsianTypographyDialog` | ✅ 本轮（6 条回归） |
| 中文版式：纵横混排 / 合并字符 | `editor/asian-layout.ts` + mark `eaLayout` + convert + `AsianLayoutDialog` | ✅ 本轮（4 条回归） |
| 链接与域 | `editor/link-fields.ts`（收集/断开/标 dirty + `changeDocLinkSource` 改源）+ `LinksDialog`（「更改源…」输入路径/URL） | ✅ 本轮（5 条回归） |
| 手动断字 | `manual-hyphenation.ts`（hyphen TeX 模式加载/断点/插入 softHyphen）+ `ManualHyphenationDialog` | ✅ 本轮（2 条回归） |
| Zotero 快速引用 / 文库 / 字处理集成 | `zotero/quick-cite.ts` + `auto-refresh.ts` + `ZoteroQuickCite` / `ZoteroLibraryPane` + 引擎 `docx.zotero` 本地 API / detect / `zotero-wire.ts` TCP 23116 + 事件回调 | ✅ 本轮（12 条回归） |
| 插入文件 | 物化 `editor/insert-file.ts` + `carried-nodes.ts`（整篇/书签范围/纯文本/链接到文件/脚注并入）+ `InsertFileRangeDialog` + Insert▸对象▸文件中的文字入口 | ✅ 本轮（4 条回归） |
| 标题折叠 | 物化 `editor/heading-collapse.ts`（折叠范围/分节符/表格例外/`w15:collapsed` 默认折叠）+ ContextMenu 子菜单 + ParagraphDialog「默认折叠」+ FindPanel 隐藏正文保留 + App 折叠刷新 | ✅ 本轮（4 条回归） |
| 表格公式 | 物化 `editor/table-formula.ts`（求值/函数/区域/书签/格式图片/编辑自动重算）+ FormulaDialog + Table Layout 数据组入口 + App blocks/重算接线 | ✅ 本轮（4 条回归） |
| 项目符号和编号统一对话框 | 物化 `components/BulletsNumberingDialog.tsx` + `list-styles.ts`；`ListDialogs`/`numbering-actions`/`list-presets` 对齐上游（列表样式增删改、库卡片自定义/重置、重新开始/继续）；三个列表下拉加统一入口 | ✅ 本轮（4 条回归） |
| 页面设置统一对话框 | 物化 `components/DocumentDialog.tsx` + `char-grid.ts` + `GridFontDialog.tsx` + `design-default.ts`：页边距/装订线/纸张/方向/分栏/文档网格/网格字体/文字方向/尾注抑制/布局页默认；布局页入口 + App 分节写回 + 默认页面设置生效到新建文档 | ✅ 本轮（4 条回归） |
| 更改大小写对话框 | 物化 `components/ChangeCaseDialog.tsx`；开始▸更改大小写下拉加对话框入口；App `applyCase` 写回 | ✅ 本轮（2 条回归） |
| 引文侧栏 | 物化 `components/CitationsPane.tsx` + `IconCitationsPane`；引用选项卡开关；App 侧栏列出源并在光标处插入引用 | ✅ 本轮（2 条回归） |
| 水平线 | 物化 `editor/horizontal-line.ts`（VML 规则 `docInlineImage`）；边框和底纹对话框「横线…」按钮 | ✅ 本轮（2 条回归） |
| 脚注/尾注导航 | 物化 `editor/note-nav.ts`；引用▸脚注组下一条脚注与显示备注按钮 | ✅ 本轮（2 条回归） |
| 粘贴为图片 | 物化 `editor/paste-picture.ts`；选择性粘贴提供图片形式（文本/HTML 离屏渲染 PNG） | ✅ 本轮（2 条回归） |
| 超链接对话框 | 物化 `components/LinkDialog.tsx` + `editor/link-targets.ts`：网页/文件、本文档标题·书签·顶端、邮件三页签，屏幕提示，标题隐藏书签；替换旧内联 `LinkInsertModal` | ✅ 本轮（3 条回归） |
| 减小文件大小 | 物化 `reduce-pictures.ts` + `reduce-file-size.ts` + `ReduceFileSizeDialog`；`save`/`saveOnce` 支持 `SaveTransform`，文件菜单入口 | ✅ 本轮（2 条回归） |
| 段落底纹图案 | 物化 `editor/shading-hatch.ts`；段落 `shadingPattern` attrs/convert/render；边框底纹对话框图案与图案色 | ✅ 本轮（3 条回归） |
| 文本框文字方向 | 物化 `editor/textbox-direction.ts`；形状格式文本组下拉；渲染方向类/CSS；格式状态 `shapeVert` | ✅ 本轮（3 条回归） |
| 扩展选择模式（F8） | 物化 `editor/extend-selection.ts`；F8/Shift+F8 逐级扩展/回退，模式内键盘扩展与 Esc 退出 | ✅ 本轮（3 条回归） |
| 草稿视图与样式区 | 物化 `editor/draft-view.ts` + `style-area.ts` + `StyleArea.tsx`；草稿分页规则、隐藏页面装饰、样式区宽度设置/拖拽 | ✅ 本轮（4 条回归） |
| 脚注分栏 | 物化 `note-columns.ts`；脚注选项栏数选择、节 `footnoteColumns` 写回、预览分栏渲染 | ✅ 本轮（3 条回归） |
| 可编辑权限区域 | 物化 `editor/perm-regions.ts`；schema/convert `permEditable`、只读保护开放区域可编辑与高亮 | ✅ 本轮（3 条回归） |
| 批注撤销同步 / 可编辑状态 | 物化 `comment-undo-sync.ts` + `editable.ts`；撤销恢复批注元数据、可编辑状态单独通知 | ✅ 本轮（2 条回归） |
| 布局主题重着色 | 物化 `theme-retint.ts` + `theme-retheme.ts` + `theme-retheme-parts.ts`；实时重设样式/文本 run/正文/页眉页脚/注释主题值 | ✅ 本轮（3 条回归） |
| 公式自动更正 | 扩展 `autocorrect-pref.ts` 数学词条；物化 `equation-autocorrect.ts` 并接入公式输入 | ✅ 本轮（3 条回归） |
| 标签纸 / 更新标签 | 物化 `mail-merge/label-sheet.ts`；创建标签页按钮、更新标签入口与布局节纸张 | ✅ 本轮（3 条回归） |
| 公式自动换行 | 物化 `editor/math-wrap.ts`；受保护公式块 `data-math-para`、ResizeObserver、App mathPr 规则重排 | ✅ 本轮（4 条回归） |
| 粘贴为链接 | 物化 `paste-link`；宿主链接源通道；选择性粘贴粘贴链接模式 | ✅ 本轮（3 条回归） |
| 样式集 / 自定义主题 | 物化 `custom-style-sets`/`style-set-previews`/`saved-themes`；设计页样式集画廊与保存/重置/删除 | ✅ 本轮（3 条回归） |
| 公式剪贴板 / MathType 域 | 物化 `math-clipboard`；`DocMathTypeField` 节点与 OLE 属性双向映射 | ✅ 本轮（2 条回归） |
| 表格样式条件层 | 物化 `table-style-apply`；schema/convert/渲染支持 styleFill/styleBorders 条件层 | ✅ 本轮（3 条回归） |
| AutoFormat 样式 | 物化 `autoformat-styles`；日期样式/按格式定义标题样式接入自动更正 Enter | ✅ 本轮（3 条回归） |
| Word 按键命令 / 文档键位层 | 物化 `word-keys`/`hf-field-lock`/`doc-keymaps`；字段锁定/跳转/大纲/图文场/Go Back，文档键位覆盖本机 | ✅ 本轮（8 条回归） |
| 文档级键位编辑与写回 | `ShortcutsDialog` 目标切换（本机/文档）；文档键位 assign/remove/reset、保存 `keyCustomizations`、FCI 别名 | ✅ 本轮（5 条回归） |
| 字距字体面规则 | 物化 `text-layout/font-rules/kerning.ts`；文档/样式/表格/run/FontDialog/修订拒绝接入；`eval:kernels` 130/130+76/76 | ✅ 本轮（6 条回归） |
| 表格属性修订回退 | `editor/editor/prop-change-restore.ts`（取上游）+ `tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange` 两级收集 + 接受/拒绝（拒绝回退旧属性） | ✅ 本轮（6 条 + 4 条前置回归） |
| 脚注↔尾注转换 | `review-actions.ts` 的 `convertNotes`（toEndnotes / toFootnotes / swap，标记换 kind、列表带 `origin`、编号重排、protected 块不动）+ `FootnoteOptionsDialog` 的 `ConvertNotesDialog` | ✅ 本轮（4 条回归） |
| 比较 / 合并文档 | 取上游 `compare-request.ts` + `CompareDocumentsDialog.tsx` + `runCompare`（引擎 `compareDocuments` 生成红线段落 docx；有 `openResultTab` 开新标签，否则另存/下载） | ✅ 本轮（4 条回归） |
| 脚注按节 / 边框底纹表格 | `notePropsDelta`/`sectionNotePropsOf` → 节 `sectPr`；`tableBordersOf` → `tblBorders` + `tblFill` | ✅ 本轮（3 + 2 条回归） |
| 调整宽度 / 日期和时间 / 标记目录项 | 取上游 `FitTextDialog`/`DateTimeDialog`/`MarkTocEntryDialog`；`docTextStyle.fitText` + `Run.fitTextTwips` 双向补齐 | ✅ 本轮（2+1+1 条回归） |
| 首字下沉 / 分栏 / 带圈字符 / 大小和位置 | 取上游 `DropCapDialog` + `editor/drop-cap.ts`；`ColumnsDialog` + `section-columns.ts`；`eq-layout.ts` + `EncloseCharactersDialog` + `docEqLayout`；`picture-props`/`shape-size` + `SizePositionDialog`/`ShapeSizeDialog` | ✅ 本轮（1+2+1+2 条回归） |
| 写作视图 | `editor/story-view.ts`（639 行，上游写作视图）+ `story-font.ts` + `StoryFontPicker` + App 底部写作条 | ✅ 本轮（13 条回归；Focus/打字机/写作字体/Esc 退出） |
| 比较文档 | `CompareDocumentsDialog` + `compare-request`（仅上游有）；本地段落级 diff 已交付（`compare.ts` + `ComparePanel`） | 部分：侧栏 diff 已有；并排/合并成修订文档待做 |
| 校对语言 | `LanguageDialog` + `proofing-language` + `language-detect`；引擎 pin 已有 `Run.lang`/`noProof` | ✅ 本轮（9 条回归；schema + convert 双向补齐） |
| 图形对象 | `object-align`/`object-group`/`arrange-target` | ✅ 本轮：`extensions.ts` 补 `imageDropPages` + 两个拖拽注册点、`obstacle-plan.ts` 取分组要用的部分；UI 在排列组（对齐 8 种 + 三基准、组合/取消组合）。剩：多选拖拽跟随（接 `beginObjectDrag`） |
| 中文版式 | `ParagraphAsianTab` + `paragraph-asian-typography` + schema 三个属性 | ✅ `93c6c1f`（4 条回归）；文档级「排版选项…」等 settings.xml 那批 |
| 公式选项 | `EquationOptionsDialog`（从上游 `MenuDialogs` 抽出）+ `math-defaults.ts` + `SaveOptions.mathPr` | ✅ 上一批（6 条回归） |
| 样式管理器 | 本地对话框 + `style-delete.ts`（取上游）+ 引擎 `style-organizer`；不做写回源文件（等宿主） | ✅ 上一批（5 条回归） |
| 目录/索引/引文 | 前置①：`toc-update` 取上游（226→547 行）+ `index-tables`/`index-entry`/`table-formats`/`citations`；前置②：`commands/reference-commands`（1175 行）+ `cross-reference`/`field-results`/`source-citations`/`number-refs`/`note-ref-fields`/`bookmark-range`/`field-switches`/`date-picture` | ✅ 完成：前置①②（`toc-update` 取上游 + `reference-commands` 及 8 依赖物化）+ schema（`docXeMark` 全属性 + `linkMarkPairing` + convert 读写 + CSS）+ UI（`IndexTablesDialog` 四页签、标记引文/标记索引项对话框、concordance 用 `<input type=file>`、`positionsToPages` 适配器） |

（`ai/` 明确不做，别把它算进缺口。）

### 3.4 docx 特有风险

- **保存链路**：pin `f444c55a` 的 `SaveOptions` 已经有 `properties` / `mathPr` / `styleUpserts`（`packages/docx-engine/src/patch.ts:502` 起），文档属性、公式选项、样式增删都直接走保存选项，**不需要**在保存后对字节补 `docProps/*.xml`。
- **i18n 23 语言**：任何新入口都要 23 个文件同步（`LangDicts` 强制齐全）；新增键用
  `node packages/docx/scripts/port-i18n-keys.mjs --group … --keys …` 单键插入，整批跟上游则跑
  `node packages/docx/scripts/sync-i18n-shards.mjs`（整份重生成，`--check` 已挂进 `verify`），再 typecheck 兜住语法。
- **fork 混用红线**：不要一半取上游、一半留本地（闭包一致才有意义）。

---

## 4. PPTX 明细

### 4.1 缺口清单（pin 跟随后已清空）

pptx 在 `b0f3f26` 整体对齐了 vendor `f444c55a`，本表原先按「`ribbonFx*` 107 键 → 0 入口」
列出的缺口**全部消失**：形状/图片效果、图片格式、表格设计、切换库与声音、SmartArt 编辑、
动画库、图表类型、动作设置、形状库全集、放映设置、屏幕截图、插入对象、选择性粘贴、
颜色变体、裁剪、墨迹橡皮、备注页视图、重用幻灯片、同义词库、替换字体、参考线、
对象排列、公式——现在都是上游实现（`effects-actions`/`picture-*`/`anim-*`/`smartart-*`/
`SetUpShowDialog`/`SetUpShow`/`ThesaurusPane` …）。

| 项 | 现状 |
| --- | --- |
| 与 pin 的机械校验 | `audit-host-surface.mjs` 缺 0 · `sync-upstream --check` 干净 · `check-i18n` ok |
| 逐文件实测 | 上游 359 个 TS/TSX 渲染层文件：一致 **227** · 不同 **83**（51 个 i18n 分片 + 15 个 components + 17 个根文件）· 缺 49（48 属 AI 拆除：`ai/` 21 + `i18n/ai` 24 + 起名/改写 3；1 个 `AudienceView` 等宿主 H4/H5） |
| 实现分歧 | **0**：`RecordAudioDialog` 已回并上游（`f1bd04b` 之后的收尾），自写 `record-audio.ts` 删除 |
| 插件自有（保留，不算缺口） | 上游没有的本地文件 7 个：在用的 `components/picture-icons.tsx`、`i18n/fallback.ts`、`lang.ts`、`redaction.ts`（`redact-actions` 用）、`shims/*` 3 个；另有 `print-html.ts` fork（打印顺序「横向/纵向」）与 `RibbonInsertTab` 的图标库按钮。原先无人引用的 5 份已删（§4.1.1） |
| 等宿主 | 共享会话（H4）· 第二屏（H5）· 流式写盘（H6）· 截图取源（H8）· 打印参数（H9） |

### 4.1.1 已清理（本轮）

pin 跟随后没人引用的 5 份本地文件已删除（删前逐条确认引用只命中自身）：

| 文件 | 为什么死 |
| --- | --- |
| `src/editor/grid-prefs.ts`（71 行） | 早前自写的网格偏好（localStorage）；App 用的是上游 `GridOptionsDialog`，上游 `use-grid-guides.ts` 自己存 app 偏好 |
| `src/editor/components/GridSettingsDialog.tsx`（107 行） | 只被自己那份 `grid-prefs` 引用，App 里没有渲染点 |
| `src/editor/idle.ts`（645 B） | 自写的空闲调度（`requestIdleCallback`），App 没有调用点 |
| `src/editor/preview-cache.ts`（2.6 KB） | 自写的首屏预览缓存，App 没接，上游已有自己的打开流程 |
| `src/editor/settings-hooks.ts`（423 B） | 自写的 `usePluginSettings`，App 直接用 `shared/settings-store` |

连带 `tests/grid-prefs.test.mjs`（3 条）一起删；pptx 回归 115 → **112**。
`use-grid-guides.ts` 里的 `ai-slides-grid-prefs` 只是存储键字符串，不受影响。
复核命令：`grep -rn "GridSettingsDialog\|grid-prefs\|scheduleIdle\|readPreview\|usePluginSettings" packages/pptx/src packages/pptx/tests`
现在只剩 `use-grid-guides.ts` 的存储键一处命中。

### 4.1.2 兜底桩清零（本轮）

`audit-host-surface.mjs` 修了口径（字面量里的真实现不再被当成桩），当前读数：
上游 281 / 实现 316 / **缺 0**；真实现 290 · 兜底桩 26（21 AI 不做 + 5 宿主/shell：
`applyEditScript` · `moveFile` · `renameFile` · `saveAsTemplate` · `newFromTemplate`）。
（`showCharacterViewer` / `reportCommandState` / `onReadOnly` / `onReadOnlyBlocked` 已改真实现契约。）

本轮实现（原 `stubs.*` 全部改为真实现）：

| 组 | 内容 |
| --- | --- |
| 大纲导入 | `importOutline`：选文件（txt/rtf/md/docx）→ 解析标题与要点 → 一页页插入（`shared/outline-import.ts` + `outline-rtf.ts` + `outline-docx.ts` + `outline-slides.ts`）；一个 undo 步 |
| 只读投影 | `getPageHeaderFooter`、`getThemeColors`、`getThemePalette`、`getTransitionInfo`（含切换声音）、`getNotesEquations`、`handoutPageTexts`、`notesPageFrames`、`notesPageTexts`、`listObjects`、`listReplaceableFonts`、`listStyleTemplates`/`loadStyleTemplate`/`saveStyleTemplate`、`loadStyleSidecar`/`saveStyleSidecar`、`masterGuides`、`inheritedGuides`、`getViewSettings`、`pictureEffectSource`、`imageThumbs`、`getComments`、`clipboardContents` |
| 局部写 | `deleteInk`、`replaceInk`、`addInkToSlides`、`editGroupMember`、`masterSetGuides`、`masterSetHandoutSetup`、`masterSetPlaceholder`（含 notes/handout 页面主版视图 `masterEnter(view)`）、`setTableCellMargins`、`setTableCellVert`、`setTextEffects`、`setThemeColors`、`replaceFont`、`setTransitionOptions`、`setTransitionSound`、`setViewSettings`、`applyTransitionToAll`、`applyPageHeaderFooter`、`setShowSetup`、`setCustomShows`、`setObjectsHidden`、`setObjectsLocked`、`setObjectOrder`、`moveObject`、`renameObject`、`distributeTable`、`editPictureOpacity`、`editPictureSrcRects`、`formatPicture`、`mergeShapes`、`convertToSmartArt`、`smartArtEdit`、`rerouteConnectors`、`equationLatex`、`insertEquation`、`insertImageUrl`、`replacePictureUrl`、`compressPictures`（canvas 重采样 + 本地 CRC） |
| 剪贴板/外部/链接放映 | `copySlides`、`pasteSlide`（含 picture 模式）、`repasteSlide`、`hasSlideClipboard`、`openObject`（嵌入对象 blob 打开）、`openActionFile`（URL 走宿主 `openExternal`）、`openLinkedDeck`/`activateLinkedDeck`/`closeLinkedDeck`/`getLinkedDeckSlides`/`keepLinkedDeckInk`（放映中读第二份演示） |

测试：`tests/outline-import.test.mjs`（3 条：大纲解析 / docx 大纲 / 插入幻灯片）、
`tests/host-surface.test.mjs`（新增 1 条：清单内成员不得再是纯兜底桩）。pptx 回归 112 → 120。

### 4.2 等宿主

| 项 | 卡点 | 处置 |
| --- | --- | --- |
| ~~`file-naming.ts`（AI 命名）~~ | 已随 AI 拆除：存副本时用当前文件名（无名用日期），用户仍可在保存框里改 | — |
| `shared/slide-update.ts` 广播端 | 宿主缺跨窗口广播 | 工单 H4（合并逻辑已在） |
| 屏幕截图 | 对话框已随 pin 进来（`ScreenshotDialog`），取源仍需 `captureScreenSource`（现返回 denied） | 工单 H8 |

### 4.3 批次

| 批次 | 内容 | 完成判据 |
| --- | --- | --- |
| pptx-1 | 表格设计 + 图片格式 + 放映设置 + 符号库 | ✅ 已随 pin 跟随交付（`b0f3f26`）：符号库、图片格式全套、表格设计全套（含单元格边距）、放映设置 |
| pptx-2 | 切换库 + 切换声音 + 动画库补全 + 颜色/主题变体 + 裁剪增强 | ✅ 已交付：`transition-options`/`transition-sounds`/`use-transition-sound`、`anim-*` 全套、`ThemeColorsDialog`/`VariantSwatch`、`CropOverlay`/`crop-frame` |
| pptx-3 | 3D/形状效果（棱台/阴影/发光/映像/材质/光照） | ✅ 已交付：`effects-actions.ts` + `effect-presets.ts` + 渲染侧 |
| pptx-4 | SmartArt 编辑 + 图表类型 + 动作设置 + 备注页视图 + 替换字体 + 录制音频 + 网格选项 | ✅ 全部随 pin 交付（`RibbonSmartArtTab`/`SmartArtTextPane`/`ChartTypeDialog`/`ActionSettingsDialog`/`NotesPageView`/`ReplaceFontsDialog`）；录制音频回并上游 `RecordAudioDialog`（`e4e3d8b`），网格用上游 `GridOptionsDialog`，本地旧的 `grid-prefs`/`GridSettingsDialog` 已删（§4.1.1） |
| pptx-5 | 形状库全集 + 重用幻灯片 + 同义词库 | ✅ 已交付（`ShapeGalleryPopover`/`insert-presets`、`ReuseSlidesPane`、`ThesaurusPane` 含词表资源） |
| pptx-6 | AI 拆除 | ✅ `f1bd04b`：面板/Ask/队列/翻译/拼写/AI 起名/草稿页全删（App −11.6k 字符），`menu-commands` 三个 AI 入口留签名空实现 |

### 4.3.1 与 pin 的距离（2026-12-13，**已跟上 `f444c55a`**；下面是当初的实测与决策记录）

下面是不做 pin 跟随时的实测与当时的决策记录（**结论已执行完毕**，见上面 §4.1/§4.3）。实测：

| 实测项 | 结果 |
| --- | --- |
| 页面层文件 | 174（fork 79 / 与上游一致 52 / 插件自有 43） |
| fork 上游有变 | 73；三方合并 83 处冲突：`App.tsx` 29、`Ribbon.tsx` 14、`ribbon-shared` 6、`shared/ipc.ts` 6、`main.tsx` 5、`styles.css` 5，其余 11 个文件各 1–3 处 |
| 冲突性质 | 与 xlsx 同构但更碎：上游把 AI 深度织进 App/Ribbon（生成页、name-with-ai、LocalPageResult…），我们删过，要逐处重做删除 |
| 物化镜像漂移 | 12 个文件（`sync-upstream.mjs` 的 `DEFERRED_DRIFT`）：动画 / 墨迹 / 打印三条链 |
| 依赖链（真正的成本） | `AnimatedSlide.tsx` 要上游 `animation-play.ts`（903 行 vs 我们 431）与 morph 一族；`DrawTab`/`InkOverlay` 要新版 ink；`PrintDialog` 要新版 `print-html`；`video-export/*` 四件套互相咬 |

**结论：顺序必须从页面桥开始，不是从组件开始。** 2026-12-13 又实测了一轮（走了一遍
「同步 12 个镜像 → 补模块 → 升 ipc → 改 App/Ribbon」），链条是**逐步放大的**：

| 阶段 | 做了什么 | tsc 错误 |
| --- | --- | --- |
| 1 | 同步 12 个 DEFERRED 镜像（动画/墨迹/打印） | 122 |
| 2 | 自动物化缺失的上游新模块（共 **40 个**：anim-draw / anim-text / anim-gallery / anim-effect-options / morph-plan / morph-text / show-ink / show-object-actions / linked-show / crop-frame / keep-ink / mesh+spatial transitions / picture-effects / selection-targets …） | 205 |
| 3 | 把 `shared/ipc.ts` 升到 HEAD（AnimationItem / TransitionKind / AudienceNavAction / 打印类型都变了） | 344 |
| 4 | 再升 App.tsx（29 处冲突）/ Ribbon.tsx（14 处） | 700（上游 App 还指望 106 个我们没实现的 `slidesApi` 方法） |

也就是说：**页面桥（`src/page/host.ts`）不先补，App/Ribbon 永远编不过**。实测宿主面
（新增 `scripts/audit-host-surface.mjs`，随时可复跑）：

```
上游 renderer 用到 slidesApi 281 个成员；我们的 page/host.ts 实现 121；缺 173
  页面侧要补 106 · 宿主能力 28 · 宿主事件 18 · AI（不做）21
```

**进度（2026-12-13）**

| 步骤 | 状态 | 证据 |
| --- | --- | --- |
| 1 页面桥补 106 个页面侧方法 | ✅ commit `9cade80`（`09e665b` 收拾桩遮蔽） | `audit-host-surface.mjs` 现在报「上游 281 / 我们 294 / 缺 0」；真实现 125（走 op + 事务）、兜底桩 169、桩被真实现覆盖 4（`addComment`/`deleteComment`/`pasteSlide`/`setNotes`） |
| 2 语言包跟到 f444c55a | ✅ commit `230752d` | 按「上游原文 + 插件自有键」重生成 69 个语言包（ribbon 426 / panes 43 / app 58 个新键），`check-i18n` ok |
| 3 物化 40 个新模块 + rebaseline 依赖它的 fork | ✅ `b0f3f26` | 约 40 个模块物化、`shared/ipc.ts` 落回、tsconfig 子路径补齐、monorepo 相对路径改 alias |
| 4 Ribbon/App 升级（AI 重删 + 自有入口接回） | ✅ `b0f3f26` | App/Ribbon 全量对齐 + AI 全删（舞台 AI 条、AI 面板、Ask 弹层、onNameWithAi/aiOpen/onAiPreset、Translate 组）；自有入口：表格布局组（厘米输入保留为 `PluginTableSizeField`）、版式重置、符号库；打印顺序「横向/纵向」让 `print-html.ts` 转为 **fork** |
| 5 i18n | ✅ 已并进步骤 2 | ~470 个新键按语言取上游 |
| 6 清 `DEFERRED_DRIFT` | ✅ `b0f3f26` | 12 条全清（print-html 改成 fork），`sync-upstream --check` 干净 |

**结果**：pptx 页面层与 vendor `f444c55a` 一致、AI 全移除，闸门全绿（tsc 0 · 112/112（当时）·
build · verify 19/8/8 · check-i18n · sync-i18n-shards · sync-upstream）。

**AI 的真正拆除（`f1bd04b`）**：pin 跟随那批只做到「能编译」，AI 骨架仍在。随后一批
把 App 的 AI 状态/逻辑/JSX 全部删掉（-11.6k 字符）、删除整棵 `ai/` 模块树、界面入口
（拼写检查按钮、右键翻译、Tools › 翻译对话框、AI 起名）一并清掉，`command` 表里三个
上游 AI 入口保留签名但为空实现（`menu-commands.ts` 是镜像，签名不能改）。同时删掉
Ribbon 里重复的表格布局组（上游那套已由 App 接通，我们那套没人传 props）。
`components/AudienceView.tsx` 也删了：它要第二窗口，等宿主 H4/H5。

**踩坑（CRCRLF）**：合并落回时对已含 CRLF 的文本再做 `\n → \r\n`，写出了 `\r\r\n`；
TS 把 `\r` 也当换行，于是报错行号翻倍、指向不存在的行（3013 行的文件报 5195 行）。
批量修了 52 个文件后定位才正常。写回脚本一律「先归一成 LF，再转 CRLF」。

**步骤 3-4 的施工记录（已合并）**：当时在分支 \`wip/pptx-pin-follow\`（\`affedfd\`）上逐项收尾——
55 个干净合并 + 12 个镜像 + 约 40 个模块物化 + ipc 落回 + 24 个冲突文件决策 +
App.tsx 的 AI 再删一遍；剩下的 95 个 tsc 错按 Ribbon 两个自有入口（\`onResetLayout\`/\`onOpenSymbol\`）、
App 三个对话框（符号/网格/录制音频）、\`FormatPane\` 的单位索引、\`PresenterView\` 的
\`renderSlidesToPngBase64\` 收掉。锚点清单只留在 git 历史里，不再当待办。

**当时定的施工顺序（已执行完，留作下次升 pin 的模板）**：

1. `src/page/host.ts` 先补页面侧方法（页面桥不先补，App/Ribbon 永远编不过）；
2. `shared/ipc.ts` + `shared/*` → 页面组件开始认新类型；
3. 物化新模块 + 逐个 rebaseline 依赖它们的 fork（`animation-play` / `action-context` /
   `slideshow-utils` / `show-keys` / `context-menu-items` …）；
4. `RibbonHomeTab` / `RibbonInsertTab` / `ribbon-shared` / `Ribbon` / `App`：AI 区块重删 +
   自有入口接回；
5. i18n 整份重生成，不逐键插；
6. 清 `DEFERRED_DRIFT`：`sync-upstream.mjs --check` 全绿即止。

**踩坑**：`port-i18n-keys.mjs` 一次插几十上百个键时，个别语言包会被写到 `} satisfies` 之后
（语法错误）。补大批键时不要用它逐键插，直接整份重生成 —— 已提升为正式工具
`packages/pptx/scripts/sync-i18n-shards.mjs`（`--check` 已挂进 `verify`：shard 与上游不一致就失败）。

本轮已交付（commit `2c7de43`，均在 `f6c2358c` 的页面层上）：
图片格式（校正 / 重新着色 / 重设）端到端打通（op 注册 + `slidesApi.setPictureAdjust`
+ `insertBlipNodes`/`removeBlipEffects`，8 条回归）、40 个 i18n 键按语言从上游补齐、
`node-zlib` shim 补 `inflateSync`/`inflateRawSync`、语言包移出镜像清单。
闸门（当时）：tsc 0 · 112/112 tests · build 通过 · `verify` ok（19 命令 / 8 agent / 8 page）·
check-i18n ok · `sync-upstream --check` ok（12 项显式排期）；当前读数见 §8.1。

### 4.4 pptx 特有风险

- **元素 id**：保存后必须重新 `openPptx`，旧 `sourceId` 不可复用（设计文档已列）。测试里同样适用：`pic_2` 这类 id 只在一次 parse 内有效。
- **渲染回归**：效果类改动要有截图对照（`benchmarks/.render` + `visual.mjs`）。
- **物化清单**：新增「从上游取」的文件要加进 `scripts/sync-upstream.mjs` 的 `files` 表，`--check` 才管得住。
  上游 pin 里没有的文件（本轮 `symbols.ts` / `SymbolDialog.tsx`）放本地 fork，并在文件头注明出处；
  `components/icons.tsx`、`i18n/{app,panes,ribbon}/{hu,tr}.ts` 是物化文件，**不能加东西**（会让 `--check` 报漂移）——
  新增图标放本地 `components/picture-icons.tsx`，新增文案的 hu/tr 走 runtime 回落 en（`scripts/port-i18n-keys.mjs` 默认跳过这两个语言）。
- **i18n 21 语言**：新入口必须同步 21 个必须齐全的语言包；文案一律用 `node scripts/port-i18n-keys.mjs --group ribbon --keys a,b,c` 从上游取，不手抄。
- **vendor 被外部切走的征兆**：`sync-upstream --check` 一次报出 18 个漂移（含 `print-html.ts` / `ink.ts` / `AnimatedSlide.tsx` / `hu` / `tr`），说明 submodule 被切到了 pin 之后；
  本地 `src/editor` 是 pin 的 fork，缺 pin 之后 109 个渲染层文件与新的 IPC 面，直接 `sync-upstream` 物化 HEAD 会让编辑器层编译失败（`anim-text` / `group-members` / `transition-options` 等找不到）。
  此时应把 gitlink 还原到 pin（`git -C vendor/genoffice checkout f6c2358c`）而不是局部物化。

---

## 5. XLSX 明细

xlsx 是「物化整棵上游树 + 只 fork 改过的文件」，当前 `editor-diff --check` 一致（66 个 fork，vendor `f444c55a`）。
R0/R1 之后它的缺口**不再来自 pin 落后**（上游新文件已随物化源进来）：剩下的是 R2 的宿主 API
（大筛选 `filterWorkbookRows` / 连接刷新 / 双面打印 `duplex`，页面桥显式降级）与 R3 的手测清单。

> 下面 §5.0 的勘测读数（97 个 fork / 上游新增 33 个文件）是升 pin **之前**的现状，留作历史依据。

### 5.0 实测：这条线是 L，不是 M（2026-12-13 勘测，未动 pin）

按下面 §5.2 走到第 ② 步（升 pin）后停下，原因是实测成本比表里的「换物化源」高一个量级：

| 实测项 | 结果 |
| --- | --- |
| fork 的真实基线 | **≈ 上游 2026-10-20（`37fc82e2`）**，不是 pin `f6c2358c`。97 个 fork 里只有 26 个能对 pin 干净三方合并 |
| pin → `f444c55a` 的语义变更 | 60 个 fork 文件（44 个 i18n shard + 16 个代码文件） |
| 三方合并冲突 | **67 处**：`App.tsx` 29、`ExcelShell.tsx` 10、`shared/desktop-api.ts` 11、`main.tsx` 9、`csv-export.ts` 5、其余 3 |
| 冲突性质 | 不只是「上游加了功能」：`App.tsx` 里 681 / 217 / 106 行是上游 AI 规划器与 `handleSend`，我们删过 → 每处都要重做删除并重新对齐；`desktop-api` 还要决定新增宿主 API（大筛选 `filterWorkbookRows`、双面打印 `duplex`、`getNumberLocale`、连接刷新）是页面桥实现还是显式不支持 |
| i18n shard | 我们的 shard 被重排/删键（24 app + 4 dialog 键），上游又新增 18 + 6 键 → 只能按上游重新生成，不能合并（本轮已试出「上游原样 + 插件自有 3 键」的口径） |
| 并行会话 | 同一工作区若有会话在跑 docx，会 `git -C vendor/genoffice checkout f6c2358c` 把 pin 拉回（实测 reflog 一会儿一次）；升 pin 与它互踩 |

结论：xlsx 这条线实际是 **L**（三个大文件重接缝 + 12 项功能验收），并且第一步不是升 pin，
而是**先把 fork 基线对齐到 pin**。建议把 §5.2 拆成：

| 批次 | 内容 | 判据 |
| --- | --- | --- |
| xlsx-R0 | 先只把 fork 基线从 `37fc82e2` 对齐到 pin `f6c2358c`（接上游修复，不升 pin、不动功能） | `tsc` / `tests` 绿；`editor-diff --check` 97 一致 |
| xlsx-R1 | 升 pin 到 `f444c55a` + 重新物化 + wasm 重锚（先让旧功能在新上游上跑通，不接新功能） | `verify` 全绿；`XLSX_REQUIRE_WASM=1` 可构建 |
| xlsx-R2 | `App.tsx` / `ExcelShell.tsx` / `shared/desktop-api.ts` 接缝重做：页面桥补 4 个宿主 API 或明确不支持 | 无 `as any` 兜底；宿主 API 清单补进 `xlsx-design.md` |
| xlsx-R3 | 下面表格里的 12 项功能逐项验收（页面布局视图、拆分窗口、大筛选、GROUPBY…） | 表格逐行打勾 |
| 前置 | 升 pin 必须是**独占窗口**（其它插件批次不要同时跑），提交顺序：只含该批次的 vendor + 包改动 | submodule 不再被拉回 |

可复用的勘察脚本（临时写在 `.tmp/`，未入库）：`r1-rebaseline.mjs`（三方合并到 `.tmp/r1/out`）、
`xlsx-bestbase.mjs`（按「差异最小」在上游历史里找每个文件的基线）、`xlsx-resolve.mjs` / `xlsx-decide.mjs`
/ `r1-apply.mjs`（按决策表解冲突）、`r0-i18n.mjs`（按「上游原文 + 插件自有键」重生成 shard）。

#### 5.0.1 实际执行结果（2026-12-13）

**R0（已交付，commit `2174a56` / `2008306` / `049b003`）**

- fork 真实基线确认在上游 `37fc82e2`（2026-10-20）；以「每个文件在 pin 祖先里差异最小的提交」为
  base 做三方合并：61 个文件上游有变，49 个干净合并，12 个需决策（最大的是 `App.tsx` 26 处）
- 结果：58 个 fork 对齐到 pin；8 个合并后与上游一致（陈旧 fork）删除；
  i18n shard 全部按 pin 原文重新生成，只补插件自有 3 键，`dialogs` 整份回落 vendor
- **fork 97 → 68**；`verify.mjs` 的 i18n 键集校验改成「fork 缺目录时读物化视图」

**R1（已交付，commit `50577e6`）**

- R0 之后再升 pin：冲突从 **67 处降到 7 个文件 25 处**（`App.tsx` 9、`ExcelShell` 4、
  `main` 4、`csv-export` 5、`WorkbookVisuals` 1、`plan-operations` 1、`ipc-channels` 1），
  全部按「AI 区块继续删 / 宿主接缝取我们的 / 上游新面取上游」的决策表解掉
- `WorkbookVisuals.tsx` 合并后与上游一致 → 删除，**fork 67**；页面 shim 补 `randomUUID`，
  宿主桥补 `isCopyEmfAvailable`/`appendCopyEmf` 显式不支持
- 闸门（vendor `f444c55a`）：`tsc` 0 · `node --test` 51/51 · vite build 过 · `verify` 11/11 ·
  `editor-diff --check` 66 一致（`i18n/locale.tsx` 合并后与上游一致，回落 vendor）

> **踩坑（重要）**：`tsc` 读的是**物化视图** `build/sheets/src`，改完 `src/editor` 不跑
> `sync-renderer.mjs` 就 `npx tsc --noEmit`，检的是**过期副本**，会给出假绿。本次 R1 的
> App.tsx 就是因为这个先绿后红（"both" 决策留下的重复声明没被真的编译到）。
> 一律用包脚本：`pnpm --filter @workstudio/plugin-xlsx typecheck`（= sync + tsc）。

**R1 附加：wasm 重锚（已完成，commit 见下）**

- Rust 由 `mise install rust@1.99.1` 安装；本机没有 MSVC 链接器，所以 host 用
  `1.99.1-x86_64-pc-windows-gnu` + mingw-w64（WinLibs UCRT，`--scope user`，winget 装）
- `node scripts/build-wasm.mjs` 用 pin `f444c55a` 的源码重编成功（`rust/xlsx-engine/wasm.rs`
  的 ABI 错位断言全部命中，协议版本仍是 `1`）：`2a36a39c…` / 7,359,561 字节
- `wasm.lock.json` 重锚：`vendor: f444c55a`、`builtWith` 写清 gnu host + mingw，
  不再带 `url`/`zipEntry`（这份产物还没进任何发布包，`auto` 先命中 `.cache/`，否则源码编）
- 验证：`XLSX_ENGINE_WASM=fetch … --require` 过 · `verify` 11/11 · `smoke.mjs` 全过
  （含 wasm 流式打开/写入/重开）· `node --test` 51/51

**本机复现（2026-12-14）**：lock 里的 `2a36a39c…` 是 12-13 那次构建的产物，锁里没有 url，本机也没有它的
缓存（`.cache` 里唯一一条文件名是 `8d700c…`、内容 sha 实际是 `a8f47cf3…`，已删）。按 lock 的 recipe 重编
（rustup `1.99.1-x86_64-pc-windows-gnu` + MSYS2 mingw gcc 14.2）得到 **`257115eb…` / 7,361,929 字节**，
连编两次一致（本地确定性没问题），但与 lock 字节不同（差 2.3 KB，路径/工具链世代不同所致）。
`verify` 对 `source=built` 只校验自洽，所以闸门照样绿；`ensure-wasm` 会打一行「与固定版本不一致，先沿用」。
要对齐 lock 只能拿到那次构建的产物；**不要**为了让本地变绿去 `--update-lock`（会把哈希绑死在这台机器上）。
需要强制重编时：`XLSX_ENGINE_WASM=build node packages/xlsx/scripts/ensure-wasm.mjs`。

**仍未做**

- **R2 宿主 API（阻塞）**：`refreshWorkbookConnection`（查询联网刷新）/ `duplex` 与打印系
  （`printWorkbook` / `listPrinters` / `exportPdf`）在页面桥仍是显式降级 stub，等宿主实现；
  大筛选 `filterWorkbookRows` 已改走 wasm `filter_rows`（page op `filterRows`，2026-12-16）；
  `getNumberLocale` 已用「插件设置的语言」代替（`main.tsx` 调 `setNumberSeparators`）。
  页面侧已保证**每个降级都有可读提示**（见下面手测第 5/6 条）。
- **R3 功能验收（静态 + 真机手测均已完成）**：
  - 静态：`packages/xlsx/scripts/audit-features.mjs` 从页面入口走 ESM 引用图，逐项判「模块在树 / 可达 /
    接线符号 / 宿主 API / 文案」，已挂进 `verify` —— **11 项 ok + 1 项页面桥显式降级**。
  - 真机手测（2026-12-15）：把当前构建装到临时数据根，用 Electron + Playwright 驱动真 UI + 真实夹具
    （公式/合并/查询连接/大表 autoFilter），**26 项断言全过**；明细与证据见
    `docs/xlsx/xlsx-feature-status.md` 的「真机手测验收」（由 `audit-features.mjs --write` 生成）。原 8 条手测结果：
    1. 页面布局视图（`.page-layout-view` + iframe 版面）+ 拆分窗口（按下态开关）—— ✅
    2. 选区 2px 描边（设备像素 2）· 表头回显重绘 · 小表虚拟滚动条 thumb 83% —— ✅（网格线精度为超宽表路径，仅接线验证）
    3. 插入函数对话框（函数表 + 参数签名）；`=GROUPBY(A2:A6,B2:B6,SUM)` → 甲19/乙8；`=PIVOTBY(...)` → 列头与聚合值正确 —— ✅
    4. 插件语言 de：`15,68` → 15.68（显示 15,68）；`+20*20` → 公式 `=+20*20` = 400 —— ✅
    5. 大表列筛选：弹层 `role=alert` 显示「大筛选面板需要宿主索引整张表」—— ◐ 降级提示正常
    6. 数据 ▸ 刷新查询（有连接时）/ 查询对话框刷新按钮：提示「刷新查询需要宿主联网取数」；全部刷新（透视表）提示「工作簿中没有透视表」不崩 —— ◐ 降级提示正常
    7. 插入柱形图 → 点选出现「图表设计」→ 选择数据对话框读出 系列名「数量」、数值 `'数据'!$B$2:$B$6`、分类 `'数据'!$A$2:$A$6` —— ✅
    8. `a👨‍👩‍👧` Backspace 一次 → `a`；右键菜单弹出 + 「数字格式」二级子菜单保持展开 —— ✅
  - 手测顺手修掉两个 fork 丢了接线的缺陷：
    - **查询刷新入口**：`queryConnections` 恒为 `[]`、`query-refresh:` 无处理器 → 宿主适配器补 `listWorkbookConnections`
      （引擎 `queries` → 可刷新连接），`App.tsx` 加载连接并处理 `query-refresh:`（把降级原因显示到状态栏）。
    - **图表/形状选中回传**：`App.tsx` 缺注册 `setVisualSelectionListener` / `setChartDialogListener` /
      `setVisualCommandListener` 的 `useEffect` → 选中图表不出现上下文选项卡、图表对话框打不开；已补回。
  - **合并工作簿（本地实现）**：`packages/xlsx/src/editor/merge-workbooks.ts`（commit `d6d5763`）已落地；
    手测：2 个源文件 → 新表「来源一」+ 同名去重「数据 (2)」，单元格/合并区/样式/行高列宽随导入，公式转值。
- **其它插件**：docx / pdf 在新 pin 下 `tsc` 仍 0 错误；pptx 剩 1 个图表 kind 联合不一致
  （§4.1「图表类型」批次），已补两条 `paths` 映射（commit `762fdee`）


| 功能 | 上游证据 | 量 | 依赖 |
| --- | --- | --- | --- |
| 页面布局视图 | `PageLayoutView.tsx`、`use-page-layout.ts` | M | 换物化源 |
| 拆分窗口 + 冻结窗格增强 | `sheet-split.ts`、`pinned-panes.ts` | S–M | 换物化源 |
| Excel 观感（滚动条/表头/2px 选区/网格线精度） | `virtual-scrollbar` `scrollbar-track` `vertical-thumb-scroll` `header-echo` `selection-border` `gridline-precision` | M | 换物化源 |
| 公式栏 + 函数输入预览 | `formula-bar-surface.ts`、`function-formula-preview.ts` | S–M | 换物化源 |
| GROUPBY / PIVOTBY | `excel-365-aggregators.ts` | S | 换物化源 + 引擎 |
| 数字分隔符 / 前导符号公式 | `number-separators.ts`、`leading-sign-formula*.ts` | S | 换物化源 |
| 大筛选面板 | `LargeFilterPanel.tsx` + `i18n/large-filter` | M | 换物化源 |
| 图表字段读取 | `chart-column-read.ts`、`chart-series-fields.ts` | S | 换物化源 |
| 删除整字 / 右键二级菜单 / 滚动跟随 | `delete-grapheme` `context-submenu-switch` `context-reset` `editor-scroll-follow` | S | 换物化源 |
| 表格筛选往返 / 查询刷新 / 双面打印 | `feat(sheets)` 提交（#3053/#3101/#3048） | M | 换物化源 + 引擎 |

（「依赖」列的「换物化源」是升 pin 前的口径，R0/R1 已做完；上表 12 项现在 **10 项已接线 + 2 项页面桥显式降级**，见 `audit-features.mjs` 与 `docs/xlsx/xlsx-feature-status.md`。）

### 5.1 边界（不是缺口，写清楚避免返工）

- 加密工作簿**只读**（保存/另存/apply 明确拒绝）；
- CSV 的 legacy 编码统一写 UTF-8（UTF-16 已按源编码回写）；`.tsv` **支持**；
- 超大工作簿的排序/移动区域不可用（整份字节进内存）；
- 透视表布局编辑限制（上游模型未覆盖）；
- 合并工作簿需要宿主文件选择器 → 工单 H3。

### 5.2 优化流程（xlsx 特有）

```text
① node packages/xlsx/scripts/editor-diff.mjs --check     # 现状基线
② git -C vendor/genoffice fetch --depth 1 origin <new-sha>（需批准）
   父仓库更新 gitlink → node scripts/setup-genoffice.mjs（sparse 复核）
③ node packages/xlsx/scripts/sync-renderer.mjs           # 物化新上游树
④ node packages/xlsx/scripts/ensure-wasm.mjs --refresh?  # 引擎源码变化 → 重锚 wasm.lock.json
⑤ node packages/xlsx/scripts/editor-diff.mjs --check     # fork 清单应仍一致
⑥ pnpm --filter @workstudio/plugin-xlsx test / verify
⑦ 新功能逐项手测（页面布局视图、GROUPBY…）→ 更新文档
```

---

## 6. PDF 明细

PDF 是「GenOffice renderer fork + 本地查看器/编辑层」（pin 上 137 个上游 TS 文件里同名已接 47，未覆盖 90；其中 3 个 `index.ts` 为同名假匹配；`src/editor/App.tsx`、`ocr-layer.tsx` 与引擎 wasm-path shim 已 fork）。

| 功能 | 判定 | 路径 | 量 | 优先级 |
| --- | --- | --- | --- | --- |
| 打印预览 + 页面设置（纸张/方向/缩放/手动双面 / 2·4 页合一） | **已交付**（`PrintDialog` + `PrintPreview`；书册/海报/向量拼版仍缺，需 main / H7） | 本地实现：`shared/print.ts` 版式 + `viewer/print.ts` 栅格输出 | M | P1-A |
| 双页（spread）视图 | **已交付** | `viewer/spread.ts` + `App.tsx` 行排布（适合宽度按整行、翻页按行） | S | P1-A |
| 标题式大纲 | **已交付** | `viewer/heading-outline.ts`（无书签时兜底，侧栏标注「自动生成」） | S | P1-A |
| 夜间模式 / 手形拖动 | **已交付** | `viewer/night-mode-pref.ts`（auto/on/off）+ `viewer/hand-pan.ts`，偏好进插件设置 | S | P1-B |
| 页面规则 / 未读字符提示 | **已交付** | `viewer/page-rules.ts` + `shared/rule-geom.ts`（表格线校正导出列边界）、`shared/unread-chars.ts`（复制/导出提示） | S | P1-B |
| 查看器 UI 语言 | **已交付**（zh/en 各 230+ 键，新功能全部双语文案；其余语种按 en 回落） | `viewer/i18n.ts` | S–M | P1-C |
| **标注 / 评论 / 墨迹 / 图章 / 测量 / 形状 / 脱敏 / 图片 / 签名** | **已交付**（本地重写，扁平化落盘） | `shared/edit/annotations.ts`（模型 + 命中/移动/缩放）、`viewer/edit/EditLayer.tsx`（手势覆盖层）、`edit-apply.ts`（pdf-lib 绘制） | L | P1-D |
| **表单填写** | **已交付**（AcroForm 读 + 页面内输入 + 写回；可选 flatten） | `shared/edit/form-detect.ts`、`viewer/edit/FormLayer.tsx`、`FormFieldsDialog` | M | P1-D |
| **表单设计** | **已交付**（文本 / 复选 / 下拉 / 单选） | `shared/edit/form-design.ts`、`FormDesignDialog`、`formfield` 工具 | L | P1-D |
| **页操作**：旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并 | **已交付**（内存重建 + 标注页号重映射；保存副本时落盘） | `shared/edit/page-ops.ts`（PagePlan）、`applyPdfEdits`（原地摘/插页，保留页对象） | L | P1-D |
| **链接编辑** | **已交付**（Link annotation） | `viewer/edit/LinkDialog.tsx` + `edit-apply.ts` | S | P1-D |
| **文档对比** | **已交付**（逐页文本 diff，只读） | `shared/edit/compare.ts`、`viewer/edit/ComparePanel.tsx`、`compare-source.ts` | M | P1-D |
| **已有注释读取** | **已交付**（只读；删除/修改需 main） | `shared/edit/saved-annotations.ts`、CommentsPanel | S–M | P1-D |
| **评论线程 / 页边批注** | **部分**（本地回复 + 已有 `/IRT` 缩进；页边卡片/写回缺） | CommentsPanel、`flattenCommentThreads` | M | P1-D |
| **OCR 写回** | **部分**（拉丁不可见文本；CJK 跳过） | `shared/edit/ocr-bake.ts` + `applyPdfEdits` | M | P1-D |
| **图片编辑** | **部分**（插入 + 覆盖式替换；裁剪/抠图缺） | `ImageInsertDialog` + EditLayer | M–L | P1-D |
| **导出页面图片** | **已交付**（当前/全部，PNG/JPEG，1–3×） | `viewer/export-image.ts` + `ExportImagesDialog` | S | P1-D |
| **文档属性 / Bates / 自动脱敏** | **已交付** | `shared/edit/{metadata,bates,redact-patterns}.ts` + 各自对话框 | M | P1-D |
| **助手写回** | **已交付** | `pdf.apply`（页操作 / 表单 / Bates / 属性；`baseHash`、`dryRun`、`target`）+ `pdf.read what:"forms"` | M | P1-D |

范围外/宿主（**页面不写原文件；证书签名与内容流真删不做**）：

| 能力 | 数量 | 原因 |
| --- | --- | --- |
| 证书 / 数字签名、加密 / 权限保护 | 11 / 3 | 需要宿主 / main 的证书与加密能力 |
| 文本重排（保持原字体与行内位置） | 10 | 需字体子集化（main `font-subset`）；本地用白块 + 文本框覆盖 |

| 向量打印（`print-to-pdf`） / 书册 · 海报 | 1 | 宿主 → 工单 H7 |

### 6.1 本轮交付（P1-A/B/C）

| 项 | 落点 | 回归 |
| --- | --- | --- |
| 打印对话框（页码范围 / 奇偶子集 / 纸张 / 方向 / 缩放 / 逆序 / 灰度 / 手动双面 / 预览） | `shared/print.ts`（版式纯函数）、`viewer/print.ts`（`@page` + 每张纸一页）、`components/PrintDialog.tsx`、`components/PrintPreview.tsx` | `tests/print.test.mjs`（范围、奇偶、sizing、纸张、版式、预览矩形） |
| 双页视图 | `viewer/spread.ts`（复用上游 `@pdf/renderer/spread`，本地只加页码→行号/行首尾） + `App.tsx` 行排布 | `tests/spread.test.mjs`（成行、按行翻页、边界） |
| 标题式大纲 | `viewer/heading-outline.ts`（复用上游启发式，本地只做节点形状转换） | `tests/heading-outline.test.mjs` |
| 夜间模式 / 手型工具 | `viewer/night-mode-pref.ts`、`viewer/hand-pan.ts`、设置项 `view.nightMode` / `view.handPan` | 手测：深色主题下自动开启；手型拖动不误触链接 |
| 页面规则（表格线） | `shared/rule-geom.ts` + `viewer/page-rules.ts`（operator list）+ `layout/tables.ts` 列边界校正 | `tests/rule-geom.test.mjs`、`tests/layout.test.mjs`（列漂移 + 回退） |
| 缺字形提示 | `shared/unread-chars.ts`（计数 + 修复语义） | `tests/unread-chars.test.mjs` |
| 手动双面提示 | `components/ManualDuplexDialog.tsx`（翻面步骤 + 继续/完成） | 手测：奇数面后弹窗、继续打偶数面 |
| 键盘语义 | `viewer/keyNav.ts`（复用上游键位表：空格/PageUp/PageDown 整屏、←→ 按页、缩略图内 ↑↓ 按页） | `tests/key-nav.test.mjs` |
| 阅读位置精确还原 | `viewer/view-state.ts`（行内比例，跨窗口/缩放） | `tests/view-state.test.mjs` |
| CJK 部首 / 笔画折叠 | `shared/radicals.ts`（复用上游表）+ `layout/page-entry.ts`、搜索/抽取查询 | `tests/radicals.test.mjs` |

设置页嵌套键改为「带整份父对象」写补丁：宿主的 `settings/set` 是浅合并，否则改 `view.nightMode`
会把同级的 `defaultZoom` / `remember` 抹掉。

### 6.1.5 编辑层（P1-D，本地重写）

| 项 | 落点 | 回归 |
| --- | --- | --- |
| 标注模型（高亮/下划线/删除线/波浪线/墨迹/矩形/椭圆/箭头/白块/脱敏/便签/文本框/图章/签名/图片/测量） | `shared/edit/annotations.ts`（坐标存 PDF user space，命中/移动/缩放/页号重映射） | `tests/annotations.test.mjs` |
| 编辑状态（撤销/重做、表单值、页操作重映射） | `shared/edit/edit-state.ts`（纯 reducer） | `tests/edit-state.test.mjs` |
| 页操作计划（旋转/删除/重排/插空白/抽取/合并） | `shared/edit/page-ops.ts`（PagePlan + pageMap） | `tests/page-ops.test.mjs` |
| 落盘（标注矢量绘制 / 表单写回 / Bates / 属性 / 页重建） | `shared/edit/edit-apply.ts`（pdf-lib；原地摘插页保留书签指向） | `tests/edit-apply.test.mjs`（页数/旋转/属性/表单/文本抽取/Bates/CJK 栅格回退） |
| 页面手势与工具条 | `viewer/edit/EditLayer.tsx`、`EditToolbar.tsx`、`FormLayer.tsx`、`CommentsPanel.tsx`、`EditDialogs.tsx`、`PageOpsDialog.tsx` | `typecheck` + `build:page`；手测（拖选/移动/缩放/双击改字） |
| 自动脱敏 / 测量 / 编号 | `redact-patterns.ts`、`measure.ts`、`bates.ts`、`text-wrap.ts` | `tests/redact-patterns.test.mjs`、`tests/edit-layout.test.mjs` |
| 附件 | `shared/edit/attachments.ts`、`viewer/edit/AttachmentsPanel.tsx` | `tests/attachments.test.mjs`（列表 / 提取 / 删除 / 添加 / 同名替换 / 页操作保留） |
| 链接 | `viewer/edit/LinkDialog.tsx`、`edit-apply.ts`（Link annotation） | `tests/links.test.mjs`（URL / 页内目标 / 归一化 / 缺目标告警） |
| 对比 | `shared/edit/compare.ts`、`viewer/edit/ComparePanel.tsx`、`compare-source.ts` | `tests/compare.test.mjs`（相同 / 增删 / 页数差 / 空白归一 / 行移动 / 截断） |
| 已有注释 | `shared/edit/saved-annotations.ts`、`CommentsPanel` | `tests/saved-annotations.test.mjs`（markup / note / text / stamp / ink / Link 过滤 / 截断） |
| 表单设计 | `shared/edit/form-design.ts`、`FormDesignDialog` | `tests/form-design.test.mjs`（四种字段 / 重名 / 空名 / 页操作） |
| 多页合一 | `shared/print.ts`（planSheets nup） + PrintDialog | `tests/print.test.mjs`（2/4 页、单元格边界、reverse） |
| 线程 / OCR | CommentsPanel、`ocr-bake.ts` | `tests/annotations.test.mjs`（线程缩进）、`tests/ocr-bake.test.mjs`、`tests/edit-apply.test.mjs`（OCR 文本） |
| 导出图片 | `viewer/export-image.ts` + `ExportImagesDialog` | 手测：当前/全部、PNG/JPEG、栅格倍率 |
| 助手写回 | `pdf.apply` + `pdf.read what:"forms"`（ops/merge/form/metadata/bates 用 JSON 字符串） | `tests/engine.test.mjs`（写回/另存/dryRun/baseHash/表单/页操作） |

页面层已按 docx/pptx/xlsx 的策略 fork GenOffice renderer（Phase 0/1），宿主差异收敛在 `viewer/genoffice/host.ts`；普通编辑仍在 `shared/edit/*`，便签 / 回复写成真实 `/Text` + `/IRT`。`pdf-lib` 只在进入编辑 / 保存 / 合并时动态加载（主包不增加解析成本）。

### 6.2 优化流程（pdf 特有）

```text
① node packages/pdf/scripts/audit-upstream-coverage.mjs   # 同名未覆盖 90 的分布（renderer fork 已计入）
② 只挑「renderer/ 页面侧」项 → 不碰 main/ 与 preload/
③ 实现（本地重写风格：纯函数 + 组件，不引上游 400 行文件）
④ pnpm --filter @workstudio/plugin-pdf typecheck / test / verify
⑤ OCR 相关改动额外跑 pnpm --filter @workstudio/plugin-pdf ocr:smoke
⑥ 复跑审计：同名未覆盖数只减不增（换名实现不计入；语义在 §6.1.5 对照）
```

> 下一批 P1 工单拆解（附件 / 对比 / 链接 / 已有注释 / 线程 / OCR 写回 / 图片编辑 / 表单设计 / 拼版）见
> [`pdf-next-batch.md`](./pdf-next-batch.md)。

---

## 7. 阶段闸门（每批必须全绿）

```bash
# 通用
pnpm typecheck && pnpm test
pnpm --filter @workstudio/<pkg> build && pnpm --filter @workstudio/<pkg> verify

# 插件专属
node scripts/audit-genoffice-fork.mjs                  # docx：功能项增加；“仅 upstream 有”仅在清理死文件时会上升（按文件计数，见 §8）
pnpm --filter @workstudio/plugin-docx compare:kernels  # docx：新旧并排差异
pnpm --filter @workstudio/plugin-docx eval:kernels     # docx：对照上游 Word truth（字体/表格）
pnpm --filter @workstudio/plugin-pptx verify           # pptx：19 命令 + 物化一致
node packages/xlsx/scripts/editor-diff.mjs --check     # xlsx：fork 清单一致
node packages/pdf/scripts/audit-upstream-coverage.mjs  # pdf：未覆盖只减不增
pnpm --filter @workstudio/plugin-pptx bench            # 涉及渲染时
```

不通过时的处置：**单文件 revert 优先**，不改共享代码；pin 升级类失败则回退 gitlink
（`git -C vendor/genoffice checkout <old-sha>` + 父仓库还原），并记录失败原因再排期。

---

## 8. 度量与看板

### 8.1 当前读数（2026-12-17，全部可复跑）

> 读数来源：下表的数字都是**跑仓内脚本/测试得到的**（每条写了命令）。只有两类不是脚本可测、
> 来自提交记录与文档判断：「功能入口是否已交付」（按文件存在 + App/Ribbon 里的渲染点核过）
> 与「工单是否提交」（本仓没有工单系统）。

| 指标 | 采集方式 | 当前 | 目标 |
| --- | --- | --- | --- |
| pin | `git -C vendor/genoffice rev-parse --short=8 HEAD` | `f444c55a` | 保持对齐（R1：先补当前 pin，升级单独成批） |
| pptx 页面桥缺口 | `node packages/pptx/scripts/audit-host-surface.mjs` | 上游 281 / 实现 316 / **缺 0**（真实现 286 · 兜底桩 30；剩余 30 = 21 AI 不做 + 9 宿主/shell） | 保持 0 |
| pptx 镜像漂移 | `node packages/pptx/scripts/sync-upstream.mjs --check` | 干净（`DEFERRED_DRIFT` 已清空） | 保持 |
| pptx i18n 分片 | `node packages/pptx/scripts/sync-i18n-shards.mjs --check` | 与上游一致（插件自有键 ribbon 98 / app 6 / panes 0） | 保持 |
| docx 与 pin 的距离 | `node packages/docx/scripts/audit-upstream.mjs` | 上游 630 / fork 582：一致 **224** · 有差异 294 · 仅上游 **112**（`ai` 15 不做） | 切片推进，先把「仅上游」压到 ≤150 |
| docx 功能切片 | 本文 §3.5 | 已交付 **75 片**（前 26 片 + 链接与域 / 表格属性修订回退 / 中文版式：纵横混排·合并字符 / 自定义快捷键 / 中文版式文档级 / 脚注↔尾注转换 / 比较·合并文档 / 脚注按节 / 边框底纹表格 / 调整宽度 / 日期和时间 / 标记目录项 / 首字下沉 / 分栏 / 带圈字符 / 大小和位置 / 链接更改源 / 手动断字 / Zotero 快速引用·文库与字处理集成 / 插入文件 / 标题折叠 / 表格公式 / 项目符号和编号统一对话框 / 页面设置统一对话框 / 更改大小写对话框 / 引文侧栏 / 水平线 / 脚注·尾注导航 / 粘贴为图片 / 超链接对话框 / 减小文件大小 / 段落底纹图案 / 文本框文字方向 / 扩展选择模式 / 草稿视图与样式区 / 脚注分栏 / 可编辑权限区域 / 批注撤销同步·可编辑状态 / 布局主题重着色 / 公式自动更正 / 标签纸·更新标签 / 公式自动换行 / 粘贴为链接 / 样式集·自定义主题 / 公式剪贴板·MathType 域 / 表格样式条件层 / AutoFormat 样式 / Word 按键命令·文档键位层 / 文档级键位编辑与写回 / 字距字体面规则）+ 内核批次 4 切默认；剩：拼写检查等宿主；表单域/控件不做 | 见 §8.2 |
| docx i18n 键集 | `node scripts/audit-genoffice-fork.mjs` | `i18n/app/zh` 本地 902 / 上游 870（缺 0，本地独有 32）· `i18n/ribbon/zh` 本地 1798 / 上游 1833（缺 0，本地独有 38）· `i18n/ai` 不做 | 已对齐；新入口照 `sync-i18n-shards.mjs` 重生成 |
| xlsx 功能缺口 | `node packages/xlsx/scripts/audit-features.mjs` | ok 11 · 降级 1 · 缺 0（大筛选走 wasm `filter_rows`；剩查询刷新/打印等宿主） | 保持缺 0 |
| pdf 未覆盖 | `node packages/pdf/scripts/audit-upstream-coverage.mjs` | 上游 137 / 同名已接 47 / 未覆盖 **90**（3 个 `index.ts` 为假匹配；renderer fork 已计入；证书签名不做） | 同名口径保持；可做项清零 |
| 回归条数 | `node --test packages/<p>/tests/*.test.mjs` | docx **477** · pptx **120** · xlsx **65** · pdf **187**（合计 849） | 每个新入口 ≥1 条，保持全绿 |
| 闸门 | `pnpm typecheck` + 各包 `verify` | tsc 0 · docx verify 13 命令 · pptx verify 20/8/8 · build 全绿 | 每批合并前全绿 |
| 宿主工单 | 本文 §9 | 11 项，**已提交 0 项**（P3） | 先提 H1/H2 |

### 8.2 进度看板（每插件一行）

| 插件 | 阶段 | 状态 | 证据 |
| --- | --- | --- | --- |
| xlsx | R0 重基线 → R1 升 pin → wasm 重锚 → R3 审计 | ✅ 完成 | `50577e6` · `bc3d5dd` · `e0cbeba`/`f3ff864` · `docs/xlsx/xlsx-feature-status.md` |
| pptx | 页面桥 → ipc → 物化模块 → Ribbon/App → i18n → 清 `DEFERRED_DRIFT` → AI 拆除 → 重复组去重 → 桩不遮蔽真实现 | ✅ 完成 | `b0f3f26` · `f1bd04b` · `7c13e11` · `09e665b` · 本文 §4.3 |
| pdf | P1-A 查看器六项 → P1-D 编辑层（本地重写）→ 助手 `pdf.apply` → GenOffice renderer fork Phase 0/1 | ✅ 完成（renderer fork 主线已起） | 本文 §6 / §6.1 |
| docx | 就地补功能（P1-B/C）→ 功能切片跟 pin | 🚧 进行中：**已交付 15 个功能入口**（§13 首表）+ **75 个 pin 切片**（选择窗格 / 图标库 / 拼音指南 / 中文版式-段落级 / 公式选项 / 样式管理器 / 目录索引引文 / AI 清理 / 写作视图 / 校对语言 + 边框画笔 / 制表位 / 字体替换 / 突出显示修订 / 表格↔文本 / 图形对象对齐·组合 / 多选拖拽跟随 / 自动图文集 glossary / 文字效果映像 / 表格样式库 / 完整题注 / 符号对话框 / 自动更正替换表 / 自定义快捷键 / 中文版式文档级 / 纵横混排·合并字符 / 链接与域 / 表格属性修订回退 / 脚注↔尾注转换 / 比较·合并文档 / 脚注按节 / 边框底纹表格 / 调整宽度 / 日期和时间 / 标记目录项 / 首字下沉 / 分栏 / 带圈字符 / 大小和位置 / 链接更改源 / 手动断字 / Zotero 快速引用·文库与字处理集成 / 插入文件 / 标题折叠 / 表格公式 / 项目符号和编号统一对话框 / 页面设置统一对话框 / 更改大小写对话框 / 引文侧栏 / 水平线 / 脚注·尾注导航 / 粘贴为图片 / 超链接对话框 / 减小文件大小 / 段落底纹图案 / 文本框文字方向 / 扩展选择模式 / 草稿视图与样式区 / 脚注分栏 / 可编辑权限区域 / 批注撤销同步·可编辑状态 / 布局主题重着色 / 公式自动更正 / 标签纸·更新标签 / 公式自动换行 / 粘贴为链接 / 样式集·自定义主题 / 公式剪贴板·MathType 域 / 表格样式条件层 / AutoFormat 样式 / Word 按键命令·文档键位层 / 文档级键位编辑与写回 / 字距字体面规则）+ 内核批次 4 已切默认 next（字体 130/130、表格 76/76、行盒 10/10 Word truth；`?layoutKernel=legacy` 回退）；剩：拼写检查（需宿主 API）；表单域/控件上游无插入 UI（不做） | 本文 §3.3 · §3.5 · §13 |
| 壳 | 11 项宿主工单 | ⏸ 未提交 | 本文 §9 |

看板约定：状态只有五种——未开始 / 进行中 / 待闸门（代码完成、闸门未全绿）/ 完成 / 不做（写明理由）。

---

## 9. 壳（宿主）工单

| # | 能力 | 解锁什么 | 现状兜底 | 优先级 |
| --- | --- | --- | --- | --- |
| H1 | 邮件合并数据源（选 `.xlsx`/`.csv` → 表头+行） | docx Mailings 2 个组件 | 粘贴 CSV（已实现） | 高 |
| H2 | 本机字体索引 `docs:font-metrics` | docx 字高/行距精度 | `word-faces.json` 降级 | 高 |
| H3 | 文件选择器（`openFile`） | xlsx 打开其它文件 / 合并工作簿 | 文件菜单 + 拖拽 | 中 |
| H4 | 跨窗口广播端（SlideUpdate） | pptx 共享会话 | 单窗口可用 | 中 |
| H5 | 屏幕枚举 / 第二屏放映 | pptx 自动全屏、交换显示器 | Document PiP 手动拖 | 中 |
| H6 | 流式写盘 IPC | pptx 视频导出内存占用 | 关闭时一次性下载 | 中 |
| H7 | `print-to-pdf` / `print-file` | pdf 向量打印 | 栅格 150–200 DPI | 中 |
| H8 | `captureScreenSource` | pptx 屏幕截图 | 返回 denied | 低 |
| H9 | 打印驱动参数（份数/双面/选机） | pptx 打印高级项 | 只探测能力 | 低 |
| H10 | 页面关闭前保存确认 | xlsx 脏态兜底 | 自动保存 + 恢复副本 | 中 |
| H11 | 工作区外部修改通知 | 四插件冲突提示 | `baseHash` 保存时报 stale | 低 |

工单模板：

```text
标题：宿主能力：<能力名>
影响：<插件 / 功能 / 用户可见后果>
现状兜底：<现在怎么绕>
需要的 API：<签名草案 + 返回结构>
验收：<能跑通的具体场景>
优先级：高/中/低   关联：本章编号
```

---

## 10. 排期建议（按依赖排序，不按插件）

> **实际执行情况（2026-12-13）**：下表是开工时按「不按插件、按依赖」排的；
> 执行顺序被两件事改写了——① xlsx 的升 pin 是全局动作，先做掉（`50577e6`）；
> ② pptx 页面层随之整体跟 pin（`b0f3f26`），于是 pptx 下面 5 个批次一次清空；
> docx 因为「有差异文件多为老 fork」不能整树物化，改成按功能切片（§3.5），
> 已完成 8 片（含 AI 清理）。pdf 的 P1-A 查看器在更早一轮交付，P1-D 编辑层与 `pdf.apply` 在 2026-12-14 这一轮补上。

| 周 | docx | pptx | xlsx | pdf | 壳 |
| --- | --- | --- | --- | --- | --- |
| 1 | 清 AI 残留 + 绘图网格 + 垂直标尺（✅ docx-1） | 表格设计 + 放映设置 + 符号库 | — | 双页 + 标题式大纲 | 提 H1/H2 |
| 2 | 文档属性 + 单元格边框对话框 | 图片格式（链路打通） | — | 打印预览 + 页面设置 | — |
| 3 | 排序 + 文字效果 | 切换库 + 声音 | — | 夜间模式 + 手形 | H1 验收 |
| 4 | 选择窗格 + 3 个上游文件移植 | 动画库 + 颜色/主题变体 | — | 页面规则/未读字符 | — |
| 5 | 脚注选项 + 断字 | 3D/形状效果（棱台+阴影+发光） | 换物化源（升 pin 预演） | 语言补齐 | H2 验收 |
| 6 | 图标库 + 自动图文集 + 显示格式 | SmartArt 编辑 | xlsx 新功能验收 | — | — |
| 7+ | 批次 4（需语料） | 形状库全集（取上游） | — | — | H3/H4 |

说明：xlsx 的升 pin 是**全局动作**，一旦执行会同时影响其他插件；安排在 docx/pptx/pdf 的 P1 主体之后，
避免一处升级把三条线同时打断。

---

## 11. 风险与回滚

| 风险 | 触发点 | 缓解 | 回滚 |
| --- | --- | --- | --- |
| pin 升级打爆多条线 | 执行 P2 | 先只升 gitlink 跑四插件 typecheck；分批改 fork | `git -C vendor/genoffice checkout <old>` + 父仓库还原 |
| wasm lock 失配 | xlsx 升 pin | `ensure-wasm` + `XLSX_REQUIRE_WASM=1` | 保留旧 `wasm.lock.json` 副本 |
| i18n 23 语言语法错 | 新增入口 | 脚本插入 + typecheck 兜 | 单文件 revert |
| fork 混用 | 改 docx 页面层 | 闭包一致原则；不混路径 | revert 文件 |
| 元素 id 失效 | pptx 保存后继续编辑 | 保存后重新 `openPptx` | — |
| 渲染回归 | pptx 效果类 | `bench` + `visual` 截图对照 | revert 单文件 |

---

## 12. 工作单模板（功能类）

```text
标题：<插件>：<功能名>
① 取证：审计脚本输出 / 三步入口法结论（缺 / 未接线 / 部分 / 已有）
② 判定：R1/R2 → 路径（取上游 / 本地实现 / 等宿主 / 不做）
③ 设计：落点文件 + 需要的最小引擎 API + i18n 键（是否复用现有）+ op（是否新增）
④ 实现：复用的上游出处（文件:行）或自研说明
⑤ 接线：入口位置（Ribbon/菜单/快捷键）
⑥ 验证：抽出纯函数 + 回归测试名；闸门结果（typecheck/build/test/verify）
⑦ 归档：feature-gap 状态、审计指标变化、遗留项
量：S/M/L/XL    依赖：<批次>
```

---

## 13. P1 收口：已交付与剩余（快照 2026-12-17）

已交付（当前 pin，不动 submodule）：

| 插件 | 功能 | 落点 | 回归 |
| --- | --- | --- | --- |
| docx | 边框和底纹（单元格） | `cell-borders-shading.ts` + `CellBordersShadingDialog.tsx` | 7 |
| docx | 文档属性（摘要/自定义/统计） | `doc-properties.ts` + `PropertiesDialog.tsx`（保存走引擎 `SaveOptions.properties`） | 9 |
| docx | 脚注/尾注选项（文档级） | `note-props.ts` + `FootnoteOptionsDialog.tsx`（settings.xml `w:footnotePr`/`w:endnotePr`） | 8 |
| docx | 脚注↔尾注转换（Convert Notes） | `review-actions.ts` 的 `convertNotes` + `FootnoteOptionsDialog.tsx` 的 `ConvertNotesDialog`（标记换 kind、列表带 origin、编号重排） | 4 |
| docx | 脚注选项应用于本节 | `notePropsDelta` / `mergeSectionNoteProps` / `sectionNotePropsOf` → 节 `sectPr` | 3 |
| docx | 比较 / 合并文档 | `compare-request.ts` + `CompareDocumentsDialog.tsx` + `runCompare`（引擎 `compareDocuments` 生成红线段落 docx） | 4 |
| docx | 边框和底纹应用于表格 | `tableBordersOf` → `tblBorders` + `tblFill` + 对话框 scope 选择 | 2 |
| docx | 调整宽度 / 日期和时间 / 标记目录项 | `FitTextDialog` / `DateTimeDialog` / `MarkTocEntryDialog`（+ `fitText` convert 往返） | 2+1+1 |
| docx | 首字下沉 / 分栏 / 带圈字符 / 大小和位置 | `DropCapDialog` + `editor/drop-cap.ts`；`ColumnsDialog` + `section-columns.ts`；`EncloseCharactersDialog` + `docEqLayout`；`SizePositionDialog`/`ShapeSizeDialog` | 1+2+1+2 |
| docx | 表格公式 / 标题折叠 / 插入文件 | `editor/table-formula.ts` + `FormulaDialog`；`editor/heading-collapse.ts`；`editor/insert-file.ts` + `InsertFileRangeDialog` | 4+4+4 |
| docx | 项目符号和编号统一对话框 | `components/BulletsNumberingDialog.tsx` + `list-styles.ts` + 列表样式增删改/自定义库卡片 | 4 |
| docx | 页面设置统一对话框 | `components/DocumentDialog.tsx` + `char-grid.ts` + `GridFontDialog.tsx` + `design-default.ts`；布局页入口、分节写回、默认页面设置 | 4 |
| docx | 更改大小写对话框 | `ChangeCaseDialog.tsx` + Home 下拉入口 + App `applyCase` | 2 |
| docx | 引文侧栏 | `CitationsPane.tsx` + 引用选项卡开关 + App 侧栏插入引用 | 2 |
| docx | 水平线 | `editor/horizontal-line.ts` + 边框底纹「横线…」按钮 | 2 |
| docx | 脚注/尾注导航 | `editor/note-nav.ts` + 引用脚注组下一条/显示备注 | 2 |
| docx | 粘贴为图片 | `editor/paste-picture.ts` + 选择性粘贴图片形式 | 2 |
| docx | 超链接对话框 | `LinkDialog.tsx` + `editor/link-targets.ts` + 三页签/隐藏书签 | 3 |
| docx | 减小文件大小 | `reduce-pictures.ts` + `reduce-file-size.ts` + `ReduceFileSizeDialog` + `SaveTransform` | 2 |
| docx | 段落底纹图案 | `editor/shading-hatch.ts` + paragraph `shadingPattern` + dialog pattern UI | 3 |
| docx | 文本框文字方向 | `editor/textbox-direction.ts` + Shape Format dropdown + render classes/CSS | 3 |
| docx | 扩展选择模式 | `editor/extend-selection.ts` + App F8/Shift+F8 and extend keydown handling | 3 |
| docx | 草稿视图与样式区 | `editor/draft-view.ts` + `style-area.ts` + `StyleArea.tsx` + Preferences field | 4 |
| docx | 脚注分栏 | `note-columns.ts` + Footnote Options columns + preview CSS columns | 3 |
| docx | 可编辑权限区域 | `editor/perm-regions.ts` + schema/convert permEditable + protection routing | 3 |
| docx | 批注撤销同步 / 可编辑状态 | `editor/comment-undo-sync.ts` + `editor/editable.ts` | 2 |
| docx | 布局主题重着色 | `theme-retint.ts` + `theme-retheme.ts` + `theme-retheme-parts.ts` | 3 |
| docx | 公式自动更正 | `equation-autocorrect.ts` + autocorrect math lists | 3 |
| docx | 标签纸 / 更新标签 | `mail-merge/label-sheet.ts` + Mail Merge/Mailings entries | 3 |
| docx | 公式自动换行 | `editor/math-wrap.ts` + protected formula node view + App wrap reflow | 4 |
| docx | 粘贴为链接 | `editor/paste-link.ts` + host link-source channel + Paste Special modes | 3 |
| docx | 样式集 / 自定义主题 | `custom-style-sets.ts` + `style-set-previews.ts` + `saved-themes.ts` + Design gallery | 3 |
| docx | 公式剪贴板 / MathType 域 | `editor/math-clipboard.ts` + `DocMathTypeField` + OLE attrs | 2 |
| docx | 表格样式条件层 | `editor/table-style-apply.ts` + styleFill/styleBorders schema/convert/render | 3 |
| docx | AutoFormat 样式 | `editor/autoformat-styles.ts` + autocorrect Enter rules | 3 |
| docx | Word 按键命令 / 文档键位层 | `editor/word-keys.ts` + `hf-field-lock.ts` + `doc-keymaps.ts` | 8 |
| docx | 文档级键位编辑与写回 | `ShortcutsDialog` document target + `file-actions` keyCustomizations + `doc-keymaps` helpers | 5 |
| docx | 字距字体面规则 | `text-layout/font-rules/kerning.ts` + doc-style/convert/FontDialog/revisions wiring | 6 |
| docx | Zotero 快速引用 / 文库 / 字处理集成 | `zotero/quick-cite.ts` + `auto-refresh.ts` + `ZoteroQuickCite`/`ZoteroLibraryPane` + 引擎 TCP 23116 事件桥 | 12 |
| xlsx | 大筛选面板（wasm filter_rows） | `engine/wasm-read.ts` + page op `filterRows` + 页面桥转发 | 2 |
| docx | 文字效果（轮廓/发光/旧式） | `editor/text-effects.ts` + `TextEffectsDialog.tsx` | 5 |
| docx | 排序（段落/表格） | `editor/sort-paragraphs.ts` + `SortDialog.tsx` | 7 |
| docx | 显示格式 | `RevealFormattingDialog.tsx` | 5 |
| docx | 断字 | `hyphenation.ts` + `HyphenationDialog.tsx`（settings.xml 四项 + CSS 近似） | 6 |
| docx | 自动图文集（本机条目） | `auto-text.ts` + `AutoTextDialog.tsx` | 5 |
| pptx | 表格布局组（行列/合并/单元格大小/文本版式） | 随 pin 交付：上游表格设计选项卡 + 本地 `PluginTableSizeField`（厘米输入） | — |
| pptx | 网格选项（间距/显示/对齐网格/参考线/智能参考线） | 上游 `GridOptionsDialog` + `use-grid-guides`（App 已接；本地 `grid-prefs`/`GridSettingsDialog` 已删，见 §4.1.1） | —（原 3 条 grid-prefs 测试已随死代码删除） |
| pptx | 录制音频 | 上游 `RecordAudioDialog`（已回并，`e4e3d8b`；自写 `record-audio.ts` 已删） | — |
| docx | 中文版式（段落级） | `ParagraphAsianTab` + `paragraph-asian-typography` + `docParagraph` 三个属性（kinsoku / topLinePunct / textAlignment） | 4 |
| docx | 拼音指南 | `editor/phonetic-guide.ts` + `PhoneticGuideDialog`（取上游）+ 字体组按钮；读音默认值走 `pinyin-pro` | 5 |
| docx | 公式选项 | `EquationOptionsDialog`（从上游 `MenuDialogs` 抽出）+ `math-defaults.ts`；落盘走 `SaveOptions.mathPr` | 6 |
| docx | 目录和索引（四个页签） | `IndexTablesDialog` + `commands/reference-commands`；标记引文/标记索引项/concordance；`positionsToPages` 供页码 | 3（域标记）+ 手测（对话框）|
| docx | 样式管理器 | 本地对话框 + `style-delete.ts`（取上游）：重命名 / 删除 / 从文件导入；写回本文档走 `pending`+`upsertStyleXml` | 5 |
| docx | 图标库 | `icon-library/`（476 个 Fluent 图标）+ `IconsDialog` + `insert-icons`（取上游）+ 插入选项卡按钮 | 4 |
| docx | 选择窗格 | `editor/page-objects.ts` + `object-multi-select.ts` + `SelectionPane.tsx`（取上游）+ Ribbon 样式组按钮 | 4 |
| pptx | pin 跟随 + AI 拆除 | 页面层对齐 `f444c55a`；AI 面板/Ask/队列/翻译/起名全删 | — |

剩余（按原因分类：等宿主 / 可做未开工 / 不做）：

| 项 | 原因 |
| --- | --- |
| — | ~~docx 表格属性修订回退~~ 已交付（`prop-change-restore.ts` + `tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange` 收集与接受/拒绝，2026-12-15） |
| — | ~~docx 校对语言 / 隐藏文字~~ 校对语言已交付（`LanguageDialog`，9 条回归）；隐藏文字在 `FontDialog`（`appHiddenText`） |
| — | ~~docx 内核批次 4~~ 已切默认 next（行盒 / 字体 / 表格；Word truth 字体 130/130、表格 76/76、行盒 10/10；`?layoutKernel=legacy` 回退；`eval:kernels` 可复跑） |
| docx 表单域/控件 | 上游 pin 也没有插入/编辑 UI（0 键）；本地已有复选框切换 + 窗体保护填表 → 不做 |
| docx 拼写检查对话框 | 等宿主 `spellIsMisspelled`/`spellSuggestions` 词条查询（WorkStudio 页面桥未提供）；现有 Chromium 红线 + 右键建议 |
| docx 样式管理器「写回源文件」 | 引擎 `styleUpserts` 只能写回本文档；「另存到另一个文件」需要宿主写回通道 → 等宿主 |
| — | ~~docx 引文目录（TOA）~~ 已交付（`8b9857b`，`IndexTablesDialog` 四页签） |
| — | ~~docx 公式选项（断行/分数线）~~ 已交付（`SaveOptions.mathPr` 只写变了的子字段） |
| — | ~~docx 样式管理器（删除/重命名/导入）~~ 已交付（`StyleUpsert.remove` + `styleCopyUpserts`） |
| — | ~~docx 图标库~~ 已交付（`793a0e2`，476 个 Fluent 图标 + 对话框） |
| — | ~~docx 选择窗格~~ 已随 pin 交付（commit `5d00894`） |
| — | ~~docx 比较文档「并排 + 合并成修订文档」 / 中文版式（文档级排版选项）~~ 比较/合并文档（新文档目标）与中文版式已交付；写回当前文档 target 未接 |
| ~~pptx 3D/棱台/材质/光照~~ | 已随 pin 跟随交付：`setEffects` 之外的效果走 `effects-actions.ts` + `effect-presets.ts`（上游同款） |
| ~~pptx 图片艺术效果/压缩~~ | 已交付：`picture-effects.ts` + `picture-format-actions.ts`（上游同款） |
| ~~pptx 切换声音~~ | 已交付：`transition-sounds.ts` + `use-transition-sound.ts` |
| ~~pptx 自定义放映设置~~ | 已交付：`SetUpShowDialog` + `CustomShowDialog`（`getShowSetup`/`setShowSetup` 已随 pin 进 IPC） |
| ~~pptx SmartArt 深度编辑~~ | 已交付：`RibbonSmartArtTab` + `SmartArtTextPane` + `SmartArtInlineEdit` + `smartart-*` 五个模块 |
| ~~pptx 备注页视图 / 替换字体 / 重用幻灯片 / 同义词库 / 选择窗格~~ | 已随 pin 跟随交付（`b0f3f26`）：`NotesPageView`/`ReplaceFontsDialog`/`ReuseSlidesPane`/`ThesaurusPane`/`SelectionPane` 都在 App 里渲染 |
| pdf 打印拼版（书册/海报/多页合一）、证书签名、内容流真删 | 需 main 侧或宿主能力（H7 等）；页面侧编辑 / 便签回复 / 表单 / 页操作 / 对比 / 附件 / OCR 已交付 |
| xlsx 剩余：查询刷新 / 打印系等宿主能力 | R3 真机手测 26 项全过（见 `docs/xlsx/xlsx-feature-status.md`）；本地合并工作簿已实现并验收；大筛选已走 wasm `filter_rows`。剩 `refreshWorkbookConnection`（查询刷新）/ `duplex` / 打印与导出 PDF 等宿主能力（页面桥显式降级，均有可读提示） |
| 宿主 11 项工单 | P3，另行提交 |

### 13.1 剩余可执行候选（按插件，2026-12-17 盘点）

**为什么目前候选集中在 docx**：四个插件里只有 docx 还在按“功能切片”跟 pin（整树 rebaseline 会炸 tsc）；
pptx / xlsx 页面层已经整树对齐 pin，pdf 是“本地重写 ≈ 上游已覆盖、按文件名审计有噪音”。
其它插件不是没有功能，而是当前 pin 下没有“物化上游切片”这类可执行缺口，剩下的主要卡宿主。

#### docx

审计读数：仅上游 112 个文件中 `ai/` 15 个不做 → 97 个候选；其中包含上游拆出的布局/分页辅助模块
（本地已有 `next-pagination/` 同名实现）、i18n/命令重构中间层，以及需要宿主能力的拼写/语法项。
按当前 pin 可直接落地、且用户可见的候选取这里（每片仍按“独立物化 + 本地接缝 + 回归”交付）：

| 优先级 | 候选切片 | 上游依据 | 说明 / 预估 |
| --- | --- | --- | --- |
| — | P2 / P3 可执行项已清空 | — | 切片 66→75：P2 粘贴为链接 / 样式集与自定义主题 / 公式剪贴板 / 表格条件样式与 AutoFormat / Word 按键与文档键位层；P3 文档级键位编辑与写回 / 字距字体面规则均已交付（2026-12-17，docx 477 条回归，verify 13 commands） |

> 其余仅上游文件：`ai/*` 15 个不做；`spell-*` / `grammar-*` / `closed-story-spelling` / `proof-stories` 等 11 个卡宿主拼写与语法 API；`commands/*` 9 个是上游命令层拆分，本地功能已由 App/Ribbon 直连覆盖；`text-layout/*`、`table-layout/*` 与分页/布局辅助模块已有本地 `next-pagination/` 与渲染层等价实现（审计同名口径差异，不单列切片）。

#### 其它插件 / 壳

| 插件 | 当前缺口读数 | 可执行项 | 阻塞 / 不做 |
| --- | --- | --- | --- |
| **pptx** | 页面层已整树跟 pin；上游 281 个宿主成员 / 实现 316 / 缺 0；页面桥剩余兜底桩 26 = 21 AI + 5 宿主/shell（`applyEditScript` / `moveFile` / `newFromTemplate` / `renameFile` / `saveAsTemplate`）；`sync-upstream --check` 干净 | **无上游切片可做**（功能件没有两套实现） | 第二屏/屏幕枚举、截图取源、打印驱动参数、本地模板库（`newFromTemplate` / `saveAsTemplate`）等宿主能力；AI 不做 |
| **xlsx** | 整树物化跟 pin；`audit-features` → ok 11 · 显式降级 1 · 缺 0；R3 真机手测 26 项全过 | **无上游切片可做**（pin 后 33 个页面文件已全在树）；可选本地 backlog 只有非迁移项（加密只读、CSV legacy 编码、超大表排序/移动限制等，均已在 README 记录） | `refreshWorkbookConnection`（查询刷新）、`printWorkbook`/`exportPdf`/`listPrinters`/`duplex`（打印系）等宿主 API，页面桥显式降级；大筛选已改走 wasm `filter_rows` |
| **pdf** | 同名未覆盖 90 是口径噪音（含 `main/`、内部协议、本地换名实现）；用户可感知功能：标注/评论线程/表单填写与设计/页操作/属性/Bates/脱敏/签名（扁平化）/图片/链接/附件/对比/OCR 写回/打印预览/双页/大纲/转换已交付 | 可选兼容项：旧 `shared/edit` 路径的 CJK OCR 文本写回（页侧新路径已支持 CJK；旧路径目前只写拉丁，需字体子集兜底）；其余无明确未完成切片 | 证书/数字签名、加密/权限保护、内容流真删脱敏、保持原字体文本重排（复杂字体）、向量/系统打印、真替换图片对象、自动保存（与“只写副本”边界冲突）需宿主/main 或明确不做 |
| **壳（宿主）** | B1–B8 硬阻塞；11 项宿主工单中 H1/H3/H4/H6/PDF 标题/比较选文件/样式写回等 L0 已有替代路径并交付 | 无（L0 已在插件侧清完） | L1/L2：打印/PDF 输出管线、第二屏/屏幕枚举、截图取源、关闭前保存确认、外部修改通知、任意路径/多目录写出、字体索引、xlsx 查询刷新/宿主索引；需 WorkStudio / SDK 排期 |
| **其它应用** | `apps/html` 119 文件、`apps/markdown` 106 文件、`apps/whiteboard` 14 文件本仓无插件；`html2docx` 已进 vendor | 无（不在四插件范围；`html2docx` 需要宿主隐藏浏览器 DOM driver） | 新应用不在迁移范围；`html2docx` 等宿主 driver |
