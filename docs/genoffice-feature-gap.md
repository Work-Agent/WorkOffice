# GenOffice 功能缺口（对照上游最新代码）

对照对象：**vendor 里的 GenOffice**（`vendor/genoffice`，pin `f444c55a`，2026-12-11）。
本文最初是拿本地 pin `f6c2358c`（2026-11-17）与上游 `f444c55a` 之间那 **221 个提交**做的对照，
那部分结论保留在 §9 当历史记录；**pin 现已对齐 `f444c55a`**，逐插件的当前进度见下面快照。

---

## 迁移进度快照（2026-12-17 同步）

一句话：**pin 已经跟上 `f444c55a`**（xlsx + pptx 整树、pdf renderer fork + 页面层），剩下的是 docx 的 fork 深度。

| 插件 | 目标态 | 现在在哪 | 距离 | 闸门 / 证据（可复跑） |
| --- | --- | --- | --- | --- |
| **xlsx** | 物化整树跟 pin + 新功能验收 | ✅ 已跟 pin（wasm 重锚 `bc3d5dd`，R3 审计完成） | **0** 项缺口 | `node packages/xlsx/scripts/audit-features.mjs` → ok 11 · 降级 1 · 缺 0；`docs/xlsx/xlsx-feature-status.md`；65 tests |
| **pptx** | 页面层跟 pin，AI 全不做 | ✅ 已跟 pin（`b0f3f26`），AI 已拆除（`f1bd04b`）；剩余兜底桩已清零（见优化方案 §4.1.2） | **0** 个缺的宿主成员 | `node packages/pptx/scripts/audit-host-surface.mjs` → 上游 281 / 实现 316 / 缺 0（真实现 290 · 兜底桩 26 = 21 AI + 5 宿主/shell）；`sync-upstream --check` 干净；`check-i18n`、`sync-i18n-shards --check` ok；120 tests |
| **docx** | 按功能切片跟 pin（不整树 rebaseline） | 🚧 已交付 **15 个功能入口 + 75 个 pin 切片 + 内核三接缝已切默认**（入口逐个核过：组件文件在，且 App/Ribbon 里有渲染点）；最新一批：文档级键位编辑与写回、字距字体面规则、粘贴为链接、样式集与自定义主题、公式剪贴板/MathType 域、表格样式条件层、AutoFormat 样式、Word 按键命令与文档键位层、显示公式自动换行、草稿视图与样式区、脚注分栏、可编辑权限区域、主题实时重着色、公式自动更正、标签纸创建/更新标签、批注撤销同步、扩展选择模式（F8）、文本框文字方向、段落底纹图案、超链接对话框（网页/本文档/邮件）、减小文件大小、更改大小写对话框、引文侧栏、水平线、脚注/尾注导航、粘贴为图片、页面设置统一对话框、项目符号和编号统一对话框、表格公式、标题折叠、插入文件、内核切默认、Zotero、链接与域、纵横混排·合并字符、自定义快捷键、中文版式-文档级、表格/行/单元格属性修订（`tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange` 收集 + 接受/拒绝回退）、脚注↔尾注转换（Convert Notes）、比较/合并文档（红线段落 docx）、脚注选项「应用于：本节」、边框底纹「应用于：表格」、调整宽度 / 标记目录项 / 日期和时间 / 首字下沉 / 分栏 / 带圈字符 / 大小和位置对话框 | 上游 630 文件 / 本地 582：一致 **224** · **有差异 294**（多为老 fork）· **仅上游 112**（`ai` 15 不做 → 实际 97） | `node packages/docx/scripts/audit-upstream.mjs`（加 `--list` 看清单）；477 tests · verify（13 commands） |
| **pdf** | 查看器 + GenOffice renderer fork + 页面侧编辑；证书签名 / AI 不做 | ✅ P1 六项 + 编辑层 + renderer fork Phase 0/1（标注/便签回复/表单/页操作/对比/附件/基础打印/OCR） | 上游 137 文件 / 同名已接 **47** / **未覆盖 90**（同名口径；3 个 `index.ts` 为假匹配；`src/editor/App.tsx`、`ocr-layer.tsx` 与引擎 wasm-path shim 已 fork，见 §6） | `node packages/pdf/scripts/audit-upstream-coverage.mjs`；187 tests |
| **壳（宿主）** | 11 项工单，先提 H1/H2 | ⏸ 工单未提交（等本仓功能面收口） | 11 项全未提 | 本文 §7；优化方案 §9 |

### 门禁现状（全仓）

```text
pnpm typecheck                          0 错误
docx 477 · pptx 120 · xlsx 65 · pdf 187  全部通过（合计 849）
docx verify（13 命令）· pptx verify（20 命令 / 8 agent / 8 page）· build 全绿
docx：sync-i18n-shards --check（i18n 分片 = 上游文案 + 插件自有键）
pptx：check-i18n / sync-i18n-shards --check / sync-upstream --check 三闸门干净
```

### 文案键距离（fork 深度的直接读数）

| 范围 | 本地 | 上游 | 差 |
| --- | ---: | ---: | --- |
| docx Ribbon | 1798（运行时 1871） | 1833 | 缺 0 · 本地独有 38（插件自有键） |
| docx app | 902 | 870 | 缺 0 · 本地独有 32（插件自有键） |
| pptx Ribbon | 1719 | 1621 | 多 98（插件自有键） |
| pptx app | 443 | 437 | 多 6（插件自有键） |
| pptx panes | 341 | 341 | 0 |

docx 两行已由 `packages/docx/scripts/sync-i18n-shards.mjs` 整份重生成补齐（见 §1），
之前的缺口（Ribbon 450 / app 273，图上更早的读数是 537/283）已归零；pptx 的「多」是 pin 跟随后的
正常形态（分片 = 上游文案 + 插件自有键，由 `sync-i18n-shards --check` 校验）。

### 下一步（按性价比）

| 顺序 | 事项 | 依据 |
| --- | --- | --- |
| 1 | docx **图形对象**（对齐/组合/排列） | ✅ 已交付对齐/组合 + 多选拖拽跟随（拖拽管线已接 `beginObjectDrag`） |
| 2 | docx **样式管理器的「写回另一个文件」** | ✅ 已交付：`writeDocxStyles` + File System Access / 下载兜底；不再等 `organizerOpen/organizerSave` |
| 3 | docx **多选拖拽跟随** | ✅ 已交付（`floatingObjectDragPlugin` 接上 `sharedDrawingDrag`/`objectDragFollower` 的 begin/move/drop） |
| 4 | docx **比较 / 合并文档**（红线段落 docx）/ **内核批次 4** | 比较/合并 ✅ 已交付（`CompareDocumentsDialog` + `runCompare` → 引擎 `compareDocuments` 生成红线段落 docx；有宿主 `openResultTab` 开新标签，否则另存/下载；写回当前文档未接）；内核批次 4 ✅ 已切默认：行盒 / 字体 / 表格三接缝默认走 next（`line-box.ts`、`font-seam.ts`、`table-layout`；`?layoutKernel=legacy` 回退）。上游 Word truth 评估：字体 130/130 通过（旧 39/130）、表格 autofit 76/76 通过（旧 18/76）、行盒 10 用例 0 差异；`scripts/eval-kernel-truth.mjs` 可复跑 |
| 5 | docx **表格属性修订回退**（`tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange`） | ✅ 已交付：物化上游 `prop-change-restore.ts` + `revisions.ts` 收集/接受/拒绝（拒绝回退旧属性，接受只标 resolved），6 条回归（`tests/tbl-prop-revisions.test.mjs` + 4 条前置映射） |
| 6 | docx **内核批次 4** | ✅ 已交付并切默认 next（字体/表格/行盒三接缝；Word truth 验证通过，`?layoutKernel=legacy` 可回退）；调整宽度、标记目录项、日期和时间、首字下沉、分栏、带圈字符、大小和位置对话框均已交付；链接/域编辑、纵横混排·合并字符、自定义快捷键、中文版式文档级、表格属性修订回退、脚注↔尾注转换、比较/合并文档、脚注按节、边框底纹应用于表格均已交付；表单域/控件上游 pin 也没有插入 UI（不做，见下表） |
| 7 | **H1 邮件合并数据源** / 宿主工单 **H2（本机字体索引）** | H1 ✅ 已交付（CSV/TSV/XLSX + 邮件选项卡）；H2 仍等宿主 |

---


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
node scripts/audit-genoffice-live.mjs --write

# 本地 vs 上游 UI 文案键（功能级；「缺」= 上游有本地没有）
node -e "
const fs=require('fs');const K=f=>new Set([...fs.readFileSync(f,'utf8').replace(/\r\n/g,'\n').matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map(m=>m[1]));
for (const [shard,up] of [['ribbon','vendor/genoffice/apps/docs/src/renderer/i18n/ribbon/zh.ts'],['app','vendor/genoffice/apps/docs/src/renderer/i18n/app/zh.ts']]) {
  const L=K('packages/docx/src/editor/i18n/'+shard+'/zh.ts'),U=K(up);
  console.log(shard,'本地',L.size,'上游',U.size,'缺',[...U].filter(k=>!L.has(k)).length,'本地独有',[...L].filter(k=>!U.has(k)).length)
}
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

| 范围 | 本地文案键 | 上游文案键 | 差 |
| --- | ---: | ---: | ---: |
| docx — Ribbon | 1798（运行时 1871） | 1833 | 缺 0 · **本地独有 38**（插件自有键） |
| docx — 对话框/提示（app） | 902 | 870 | 缺 0 · **本地独有 32**（插件自有键） |
| pptx — Ribbon | 1719 | 1621 | **多 98**（插件自有键，见下） |
| pptx — 对话框/提示（app） | 443 | 437 | **多 6**（插件自有键） |
| pptx — panes | 341 | 341 | 0 |
| pdf — 查看器 UI | 129 | 130 | **缺 1**（本地内联 zh/en 字典，不引 `@genoffice/i18n`） |
| xlsx | 物化上游整棵树 | — | 缺口 = pin 后上游新增（§5） |

口径：只数 `i18n/<分片>/zh.ts` 里的**字面键行**（两边都不含 `...ribbonCommonZh` 那 73 个共用词；
本地 ribbon 运行时是 1869 个键）。复跑：`node scripts/audit-genoffice-fork.mjs`（i18n 对账一节直接印「缺」）
与 `node packages/docx/scripts/sync-i18n-shards.mjs --check`。

四行的「多」都是正常状态：分片内容 = **上游文案 + 插件自有键**
（pptx Ribbon 98 条是打印顺序、录制音频、网格选项、表格布局等自加入口；docx Ribbon 36 条是形状库、
主题/配色、墨迹、水印、边框底纹、引文/索引那几簇）。docx 这两行在 2026-12-14 由
`packages/docx/scripts/sync-i18n-shards.mjs` 整份重生成后补齐：**Ribbon +559 键、app +285 键**，
23 个语言包一起跟到上游（此前非中英语言只有 1135/544 键，其余靠 en 回落），**缺 0**。

（本表原来的 docx 读数 1223 / 587 是更早提交上的快照，跟上游 1760 / 870 不同基，别再引用。）

> **「缺 0」只说明文案键集跟到上游，不等于 UI 入口齐**：本次补的 559 + 285 条在本地代码里
> **0 引用**（按字面量 `t('key')` 比对；原先 zh 键集 = `StringKey` 类型，没键就编不过），
> 要等对应功能切片把组件/对话框从上游物化后才会显示。真正会变的只有非中英语言：
> 老 UI 用到的 110（ribbon）+ 20（app）条从「en 回落」变成了真译文。

AI 文案：`i18n/ai` 分片不动（本地 68 / 上游 203——缺的 135 条是面板、起名、思维导图那批，按架构不做；
留着的 `aiCmd*`/`aiSum*` 是 agent/MCP 命令回执，不是聊天 UI）。ribbon/app 分片整份跟上游，
本次补的 559/285 条里没有 AI 面板键（`ribbonAi*` 9 条、`appAi*` 3 条本来就有）。

---

## 2. 应用与格式：整层能力没有

| 上游能力 | 规模 | 我们的情况 | 判断 |
| --- | ---: | --- | --- |
| `apps/whiteboard`（白板） | 14 个 TS 文件 | 无插件、`claims` 里也没有 | **确认缺**（上游 pin 之后新加的应用） |
| `apps/html`（HTML 文档） | 119 个 TS 文件 | 没有 HTML 文档插件；`html2docx` 已进 vendor 但需浏览器 DOM driver，尚未接线 | 确认缺（转换包未接） |
| `apps/markdown`（Markdown） | 106 个 TS 文件 | 无 | 确认缺（pin 时就存在） |
| `packages/hwp2docx`（韩文 `.hwp/.hwpx`） | — | **已接**：docx 插件认领 `.hwp/.hwpx`，导入为 `.docx` 副本 | 已有 |
| `packages/odf2ooxml`（`.odt/.ott`→docx、`.odp/.otp`→pptx） | — | **已接**：docx / pptx 插件各自认领并导入为 OOXML 副本（`.ods/.ots` 走 xlsx wasm 转换） | 已有 |
| `packages/pdf2docx`（PDF→DOCX/PPTX/XLSX） | — | **已接**：pdf 插件 `pdf.convert` 导出 docx/pptx/xlsx | 已有 |
| `packages/ppt2pptx`（`.ppt`→`.pptx`） | — | **已接**：pptx 插件认领 `.ppt`，导入为 `.pptx` 副本 | 已有 |
| `packages/html2docx` | — | vendor 已取；转换需要隐藏浏览器窗口（DOM 抽取），插件宿主未提供 driver | 确认缺（宿主阻塞） |
| `packages/doc2docx`（`.doc/.dot`→`.docx`） | — | **已接**（docx 插件打开旧版时转换） | 已有 |
| xlsx wasm `convert_workbook`（`.xls/.xlsb/.ods/.ots`→`.xlsx`） | — | **已接**：xlsx 插件认领并导入为 `.xlsx` 副本 | 已有 |

`scripts/setup-genoffice.mjs` 的 `SPARSE_PATHS` 现取 28 个路径（含上述转换包与 file-parse 夹具）；
`apps/html` / `apps/markdown` / `apps/whiteboard` 与 CLI 仍不进 vendor。

---

## 3. docx：缺的功能（按 Ribbon 入口归组）

`0` = 本地 `i18n/ribbon/zh.ts` 里该前缀的键数为 0（入口不存在），组件文件也对不上。

> **状态更新（2026-12-17）**：docx 没跟 pin，改走「**功能切片**」（原因见优化方案 §3.5：
> 数量众多的有差异文件里大量是老版本 fork，按依赖闭包物化会炸出 tsc 错误）。
> 截至本轮已交付 **58 个 pin 切片**，最新一批：**扩展选择模式（F8）**、**文本框文字方向**、**段落底纹图案**、**超链接对话框**（网页/本文档/邮件）、**减小文件大小**、
> **更改大小写对话框**、**引文侧栏**、**水平线**、**脚注/尾注导航**、**粘贴为图片**、
> **页面设置统一对话框**、**项目符号和编号统一对话框**、**表格公式**、**标题折叠**、**插入文件**。下表里对应的行已改判；仍未做的都注明了卡点。完整切片清单与后续候选见
> 优化方案 §3.5 / §13。

| 功能（用户看到的） | 上游证据 | 本地 | 判断 |
| --- | --- | --- | --- |
| **边框和底纹**（`BordersShadingDialog`、`ribbonBs*` 19 键、边框画笔） | 有 | **段落 + 单元格 + 表格 + 画笔均已实现**：段落用 `components/BordersShadingDialog.tsx` + `borders-shading.ts`；单元格用 `components/CellBordersShadingDialog.tsx` + `cell-borders-shading.ts`（逐边开关、线型/线宽/颜色、底纹、预览；表格设计选项卡与开始▸边框都按选区自动选范围），**对话框「应用于: 单元格 / 表格」**（表格：`tableBordersOf` 写 tblBorders 六边 + `tblFill`，9 条回归）；**边框画笔**本轮接线（取上游 `table-border-painter.ts` + `table-border-pens.tsx`：表格设计▸边框▸画笔，点/拖在离指针最近的边上画，两侧单元格同一条边，Esc/选区离开表格关闭），7 条回归 | **已交付** |
| **项目符号和编号**（`BulletsNumberingDialog`、13 键） | 有 | **已交付**：物化 `BulletsNumberingDialog` + `list-styles.ts`（内置/文档列表样式、预览、自定义卡片、新增/修改/删除列表样式）；3 个库下拉增加「项目符号和编号…」统一入口；库卡片自定义/重置、列表编号重新开始/继续；4 条回归 | **已交付** |
| **比较文档**（`CompareDocumentsDialog`、24 键：浏览/字符级/合并） | 有 | **已交付**：物化上游 `compare-request.ts` + `components/CompareDocumentsDialog.tsx`（两侧选文档/交换/修订者/比较设置/字符•字词级别/目标），`review-actions.ts` 的 `runCompare` 走 pin 引擎 `compareDocuments`（Combine 走 `keepRevisions`）生成红线段落 docx：宿主有 `openResultTab` 就开新标签，否则另存/下载副本（本地页面桥没有结果标签 API）；写回当前文档的 target 暂禁。旧段落级 diff 侧栏（`compare.ts` + `ComparePanel`）保留；4 条回归（`tests/compare-documents.test.mjs`） | **已交付（新文档目标）** |
| **交叉引用**（`Crossref`、24 键） | 有 | **已交付**：`CrossRefModal`（插入▸交叉引用）+ `editor/cross-reference.ts`；引用类型/引用到/插入为超链接 | 已交付 |
| **文档属性**（`PropertiesDialog`、23 键：摘要/自定义） | 有 | **已交付**：`components/PropertiesDialog.tsx` + `doc-properties.ts`（摘要/自定义/统计三页；保存走引擎 `SaveOptions.properties`，缺 docProps 部件由引擎连 content-type/rels 一起补），9 条回归测试 | **已交付** |
| **图标库**（`IconsDialog`、21 键、按类别分组） | 有 | **已交付**：物化上游 `icon-library/`（476 个 Fluent 图标，懒加载）+ `IconsDialog` + `insert-icons`（先栅格化再一次性插入），入口在插入▸插图；25 条文案取自上游 23 个语言包；4 条回归 | **已交付** |
| **自定义快捷键**（`CustomizeKeyboardDialog`） | 有 | **已交付**：`editor/key-overrides.ts`（键位归一化 / 事件→键位 / 平台显示 / 覆盖存储 / `chordOwner` 冲突检测 / `runKeyOverride` 窗口分派，24 个可改绑命令）+ 快捷键对话框改绑（按下捕获、Backspace 清除、占用提示、全部重置）+ App 窗口 keydown 接线（改绑后旧键位让路）；7 条回归 | **已交付** |
| **链接/域编辑**（`LinksDialog`、21 键：更新/断开/自动） | 有 | **已交付**：`editor/link-fields.ts`（收集 INCLUDETEXT/INCLUDEPICTURE/LINK 域与超链接、`w:fldLock` 锁定态；断开=unlinkFieldsXml / 去 mark；立即更新=标 `w:dirty`；**更改源**：`changeDocLinkSource` 改写域指令源参数 / 超链接 href，`LinksDialog` 加「更改源…」输入框）+ `LinksDialog`，入口插入 ▸ 链接 ▸「链接…」；5 条回归。文件源用路径文本输入（不依赖宿主文件选择器） | **已交付** |
| **公式选项**（`Eq`、20 键：断行/对齐/分数线） | 有 | **已交付**：`components/EquationOptionsDialog.tsx`（取上游，从 `MenuDialogs` 抽出）+ `editor/math-defaults.ts`；读 `doc.parsed.mathPr`，改过的值经 `SaveOptions.mathPr` 落 `settings.xml` 的 `m:mathPr`（引擎只写变了的字段）；`mathDefaultsCss()` 管显示式公式的对齐/边距/字体，`setMathLimits()` 管 n 元算子上下限；入口在插入▸公式下拉；6 条回归 | **已交付** |
| **排序**（`Sort`、20 键：按段落/表格排序） | 有 | **已交付**：`editor/sort-paragraphs.ts`（按上游移植，去掉修订分支）+ `components/SortDialog.tsx`（最多 3 键、类型/方向、标题行、分隔符、区分大小写），入口在开始▸段落与表格布局▸数据；7 条回归 | **已交付** |
| **样式管理器**（`StyleOrganizerDialog`；本地有 StylesPane/32 键） | 有 | **已交付（部分能力）**：样式窗格里新增「样式管理器…」——重命名（仅自定义样式）、删除（先把用它的文字退回默认样式，再摘掉定义）、从文件导入（`<input type=file>` 读另一个 .docx/.dotx，经引擎 `styleCopyUpserts` 拷进本文档，同名按 Word 语义先确认覆盖、父样式一起带过来）；写回本文档走 `pending` → 保存时 `upsertStyleXml`。**写回另一个文件**已交付：`writeDocxStyles` 生成目标字节，用 File System Access 选保存位置（不可用时下载副本），不再依赖宿主 `organizerOpen/organizerSave`；5 条回归 | **已交付** |
| **压缩图片**（`Reduce`、19 键） | 有 | **已实现**（`PictureDialogs.tsx` 的 `CompressDialog`：100/75/50/25% 重采样 + JPEG q0.85 / PNG 保透，入口在图片区「压缩图片」） | **已交付** |
| **自动更正符号/引号**（`Sp`、18 键） | 有 | **已交付**：开关 + 内置规则（引号/破折号/符号/序数/列表/句首大写）+ **自定义替换表**（`autocorrect-pref.ts` 存储、`autocorrect.ts` 的 `customReplace` 规则与纯函数 `customReplacementOf`，全/半角标点触发、整词/长词优先、CJK 可替换），对话框新增替换表区；5 条回归 | **已交付** |
| **脚注/尾注选项**（`FootnoteDialog`、17 键：位置/编号/应用于） | 有 | **已交付**：`components/FootnoteOptionsDialog.tsx` + `note-props.ts`（位置/编号格式/起始编号/编号方式写入 `word/settings.xml` 的 `w:footnotePr`/`w:endnotePr`；应用后重排正文上标编号），入口在引用▸脚注组；8 条回归。**应用于：本节**：`notePropsDelta`/`mergeSectionNoteProps`/`sectionNotePropsOf` 只把变了的编号字段写进光标所在节的 `sectPr`（尾节走 `SaveOptions.section`，其余节重写 sectPr；位置仍文档级），3 条回归。**脚注↔尾注转换**（Convert Notes：脚注全部→尾注 / 尾注全部→脚注 / 相互转换，`review-actions.ts` 的 `convertNotes` + `ConvertNotesDialog`，4 条回归，`tests/note-convert.test.mjs`）：标记换 kind/id、列表带 `origin` 迁移（引擎按 origin 取原部件字节）、编号重排，protected 块里的引用标记不动 | **已交付** |
| **筛选**（`Filter`、16 键） | 有 | **已交付**：邮件合并收件人筛选（`components/RecipientDialogs.tsx` 使用 `ribbonFilter*` 16 键：比较关系/比较对象/等于/不等于/包含/不包含/为空/不为空/与·或/小于·大于 等），在 MailMergeDialog 的「筛选收件人」入口 | **已交付** |
| **绘图网格**（`DrawingGridDialog`、15 键：显示网格线/间距） | 有 | **已实现**（`components/DrawingGridDialog.tsx` + `drawing-grid.ts`：读写 `word/settings.xml` 六项 `w:drawingGrid*`，视图网格按间距/每 n 条/原点绘制；15 键 23 语言） | **已交付**（本轮） |
| **邮件合并规则**（`Rules`、15 键：询问/一次/填充） + 收件人对话框 | 有 | **已交付**：`MailMergeDialog` 接上 `mail-merge/rules.ts`、`recipients.ts`、`RecipientDialogs.tsx`（编辑收件人 / 筛选排序 / ASK·FILLIN·IF·SKIPIF·NEXTIF·SET），预览用 `previewDocument`；数据源支持 CSV/TSV/XLSX | **已交付** |
| **引文目录 / 索引表**（`Toa`、`It` 共 53 键：标记索引项、引文类别） | 有 | **已交付**：`引用 › 目录` 新增「索引和目录…」——一个对话框四个页签（**目录 / 图表目录 / 索引 / 引文目录**），各自的格式选项（条目样式、制表符前导符、列数、类别、标题、排序）与生成/重建都在里面；「标记引文」（TA）与「标记索引项」（XE）的对话框也接上了，concordance 文件自动标记改用 `<input type=file>`（宿主没有 `pickDocx`）。此外「标记索引项」（本地内联输入框）与「插入索引」本来就有；本轮把 pin 的前置模块物化进来并跑绿（`toc-update` 重建基线 226→547 行、`index-tables`/`index-entry`/`table-formats`/`citations`）。**缺**：选项对话框（格式、列数、制表符前导符、样式）、图表目录（figures）、引文目录（TOA 标记）、concordance 自动标记。前置①②已就位（`toc-update` 重建基线；`reference-commands` + 8 个依赖物化，tsc 0）；**schema 卡点已解**：`docXeMark` 换成上游属性集（`switches`/`ta`/`taRuns`/`tc`/`linkBegin`/`linkEnd`/`locked`）+ `linkMarkPairing` 插件，convert 读写与 `.doc-ta-mark`/`.doc-tc-mark`/`.doc-link-mark` 的显示规则也补齐（顺带修好一处数据丢失：带开关的 XE、TA/TC 标记以前保存时会被丢掉）。UI 也接上了（本轮） | **已交付** |
| **题注**（`InsertCaption`、`Caption` 共 16 键） | 有 | **已交付**：`editor/caption.ts`（标签库：内置 3 + 自定义 + 文档已有；SEQ 编号格式 5 种；排除标签；章节号 `STYLEREF`；自动插入题注规则）+ 题注对话框重写（新建/删除标签、格式、章节号、位置、预览、自动题注面板）；表格/公式插入走 `withAutoCaption`；6 条回归 | **已交付** |
| **字体替换**（`FontSub`、11 键：永久转换） | 有 | **已交付（本轮）**：文件 ▸ 字体替换…（取上游 `FontSubstitutionDialog` + `font-substitutes.ts`）——本文档缺的字体逐个选替身（本机记住，注册成缺字体名下的 FontFace）、「永久替换」把文档里的字体名换成替身；编辑器持有的 run 立即换，样式/页眉/脚注/编号/主题在保存时按字节换（引擎 `writeFontConversions`），撤销/重做跟着历史步骤走（`FontConversionStep`）；6 条回归 | **已交付** |
| **断字**（`Hyph`、11 键：自动断字/区域） | 有 | **已交付**：`hyphenation.ts`（settings.xml 四项：`w:autoHyphenation`/`consecutiveHyphenLimit`/`hyphenationZone`/`doNotHyphenateCaps`，屏幕用 CSS 近似）+ `components/HyphenationDialog.tsx`，入口在布局▸页面设置▸断字；6 条回归。**手动断字**：`manual-hyphenation.ts`（hyphen 1.14.1 TeX 模式，en-us/en-gb/de/fr/es/pt/it/nl）+ `ManualHyphenationDialog`（逐词候选、断点按钮/方向键、插入 `w:softHyphen`）；2 条回归 | **已交付** |
| **对象对齐/排列**（`Obj`、`Arrange*` 共 26 键：旋转/组合/对齐对象） | 有 | **已交付**：`imageDropPages` + 拖拽注册点、`obstacle-plan.ts`（分组带边界）、上游 `object-align.ts`/`object-group.ts`/`arrange-target.ts`；UI：对齐 8 种 + 三基准、组合/取消组合；**多选拖拽跟随**（`floatingObjectDragPlugin` 按下/移动/松手三处接 `sharedDrawingDrag`/`objectDragFollower`，3 条回归）| **已交付** |
| **中文版式**（`AsianLayoutDialogs`、`ribbonAsian*`） | 有 | **已交付段落级 + 文档级**：段落三种属性（禁则/标点悬挂/文字对齐）+ 段落对话框「中文版式」页；**文档级「排版选项…」**（`editor/asian-typography.ts`：settings.xml `characterSpacingControl`（含假名压缩）/ `strictFirstAndLastChars` / `noLineBreaksBefore/After` 自定义禁则表；`AsianTypographyDialog`，布局 ▸ 断字 ▾ 入口；6 条回归）。**纵横混排 / 合并字符**（`editor/asian-layout.ts` + mark `eaLayout` + convert 往返 + `AsianLayoutDialog`，布局 ▸ 断字 ▾ 入口，4 条回归）也已交付 | **已交付** |
| **选择窗格**（`SelectionPane`） | 有 | **已交付**：物化上游 `page-objects`/`object-multi-select`/`SelectionPane`，入口在开始▸样式组（本地上游组件放在 Arrange 组，我们那组还没有）；点一项即选中，4 条回归 | **已交付** |
| **符号插入**（`SymbolDialog`） | 有 | **已交付**：上游 `SymbolDialog` + `editor/font-symbol.ts`（Symbol/Wingdings 1-3 五个符号字体，w:sym 的 F0xx 字符，`docSym` mark 往返已有）；插入▸符号 快捷网格 +「其他符号…」；对话框含字体下拉/字符网格/字符代码/特殊字符页；5 条回归 | **已交付** |
| **自动图文集**（`AutoTextDialog`） | 有 | **已交付**：本机条目（localStorage 存 PM fragment）+ **文档内 glossary**（引擎 `docxAutoTextEntries`/`docxAutoTextBody`）：`documentAutoText`/`insertDocumentAutoText`（单段行内插、多段按块插，保留原格式），对话框分组列出、文档条目不可删；9 条回归 | **已交付** |
| **表单域/控件**（`Forms`、`Pull` 类） | 上游 pin 也没有插入/编辑 UI（ribbon/app 0 键，只有引擎 `sdtShell` 与 `sdtCheckboxGlyphs`） | 已有能力：复选框点击切换（`editor/checkbox-toggle.ts`，w14:checkbox / FORMCHECKBOX 字形互换）+ 窗体保护模式可填表（`ProtectDialog` 窗体模式，`checkboxToggle.formsFill`） | **不做（上游无 UI；无内容控件模型）** |
| **文字效果**（`TextEffectsDialog`、`Tfx` 40 键：发光/映像/阴影/3D） | 有 | **已交付**：轮廓/发光/旧式效果 + **映像**（`w14:reflection`，三个预设、box-reflect 渲染）；并把编辑者设定的效果经 mark 的 `fxOwn` 真正写回 `w:rPr`（原来只写显示字段保存会丢），关掉即删元素；9 条回归。3D 文字引擎无模型 | **已交付** |
| **写作视图 / 故事视图**（`StoryFontPicker`、写作视图在 `feat(docs): the story view becomes a writing view`） | 有 | **已交付（本轮接线）**：物化上游 `editor/story-view.ts`（262→639 行：Focus、打字机滚动、Esc）与 `story-font.ts`、`components/StoryFontPicker.tsx`；App 里接回底部写作条（粗体/斜体/链接/列表/写作字体/修订开关/Focus/字数/Leave Story）、`story-chrome` 与 `.story-bar`/`.story-font-*`/`.story-dim` 样式、Esc 退出并回到进入前的视图；13 条回归（`tests/story-view.test.mjs`） | **已交付** |
| **垂直标尺**（`VerticalRuler`） | 有 | **已实现**（`components/VerticalRuler.tsx`：固定左侧条，跟随光标页，上下边距可拖拽/键盘调整；3 个新 app 键） | **已交付**（本轮） |
| **拼写检查对话框**（`SpellingDialog`） | 有 | 0 键（有 Preferences 里的开关与红色波浪线）；对话框需要 `window.desktop.spellIsMisspelled` / `spellSuggestions` 词条查询，WorkStudio 页面桥未提供（本地只有 Chromium 红线 + 右键建议） | **宿主阻塞** |
| **页码对话框**（`PageNumbersDialog`） | 有 | **已交付**：取上游 `PageNumbersDialog`，插入▸页码菜单打开；位置/对齐/首页显示接现有页眉页脚动作 | **已交付** |
| **语言/校对语言**（`LanguageDialog`、隐藏文字） | 有 | **已交付（本轮）**：取上游 `LanguageDialog` + `editor/proofing-language.ts` + `editor/language-detect.ts`；schema 的 `docTextStyle` 补 `lang`（JSON `{val,eastAsia,bidi}`）/`noProof` 两个属性，convert 双向读写 `Run.lang`/`w:noProof`（顺带修掉「只有语言/noProof 的 run 拿不到 docTextStyle mark、保存时语言静默丢失」）；`LanguageDetectExtension` 已注册（自动检测是偏好开关，默认关）；入口在审阅▸校对▸语言；9 条回归。隐藏文字：`FontDialog` 已有 `appHiddenText` 勾选（`vanish`/`vanishOwn`），无 Ribbon 独立开关 | **已交付** |
| **显示格式**（`RevealFormattingDialog`） | 有 | **已交付**：`components/RevealFormattingDialog.tsx`（读 `RibbonFormatState`，字体/段落两组），入口在开始▸样式组；5 条回归 | **已交付** |
| **表格 ↔ 文本互转**（`ConvertTableToTextDialog` / `ConvertTextToTableDialog`） | 有 | **已交付（本轮）**：取上游 `editor/table-convert.ts`（文本按分隔符切格、超出栏数续行；表格按分隔符/段落标记转回文本）+ 两个对话框（取上游同文件，去掉同文件的 Formula 对话框）；入口在表格工具 ▸ 布局 ▸ 数据；7 条回归 | **已交付** |
| **表格样式库**（`table-style-gallery`、Word 内置表格样式解析） | 有 | **已交付**：`editor/table-style-catalog.ts`（引擎 `BUILT_IN_TABLE_STYLES` 105 个 / 三组目录、`builtInTableStyleUpsert` 写回 `w:style` 原文、`loadBuiltInTableStyleInfos` 主题预览、`tableStyleCardPreview`）；画廊追加内置样式卡片，选中先写 styles.xml 再套 `tblStyleId`；5 条回归 | **已交付** |
| **表格属性修订回退**（`tblPrChange`/`tblGridChange`/`trPrChange`/`tcPrChange`） | 有 | **已交付**：物化上游 `editor/editor/prop-change-restore.ts`（`tblPrRestoreAttrs`/`trPrRestoreAttrs`/`tcPrRestoreAttrs`/`gridColTwips`）+ `extensions.ts`/`convert.ts` 双向属性 + `revisions.ts` 收集与接受/拒绝（拒绝把旧属性写回节点，接受只标 `resolved`；三张 `Record<kind,…>` 表补齐）；6 条回归 + 4 条前置映射（`tests/tbl-prop-revisions.test.mjs` / `tests/prop-change-restore.test.mjs`） | **已交付** |
| **调整宽度**（`FitText`） | 有 | **已交付**：`FitTextDialog`（布局▸断字▾▸调整宽度…）；`docTextStyle.fitText` 补进 schema/剪贴板/渲染，convert 双向读写 `Run.fitTextTwips`（引擎写 `w:fitText`）；2 条回归 | **已交付** |
| **日期和时间**（`DateTimeDialog`） | 有 | **已交付**：`DateTimeDialog`（插入▸域▾▸日期和时间…）；按语言列格式、可选全角、可选插入 DATE 域（带语言标记）；回归 1 条 | **已交付** |
| **标记目录项**（`MarkTocEntryDialog`） | 有 | **已交付**：`MarkTocEntryDialog`（引用▸索引▾▸标记目录项…）；走已有 `markTocEntry` + `docXeMark.tc`；回归 1 条 | **已交付** |
| **首字下沉**（`DropCapDialog`） | 有 | **已交付**：取上游 `editor/drop-cap.ts` + `DropCapDialog`（位置/行数/距正文/字体；插入▸首字下沉▾▸选项…）；`dropCap` JSON 带 `hSpace`，首字字体走 `setDropCapFont`；回归 1 条 | **已交付** |
| **页面设置**（`DocumentDialog`、字符网格、网格字体、装订线/默认页面设置） | 有 | **已交付**：物化上游 `components/DocumentDialog.tsx` + `char-grid.ts` + `GridFontDialog.tsx` + `design-default.ts`；覆盖页边距/镜像边距/装订线/顶部装订线、页眉页脚距边界、分栏、文档网格（行/字符）、网格字体、文字方向、取消尾注、应用于本节/后续/整篇、默认页面设置（新建空白文档应用）；`gutterAtTop` 写回 `settings.xml`；布局▸页面设置组入口；4 条回归 | **已交付** |
| **分栏**（`ColumnsDialog`） | 有 | **已交付**：取上游 `ColumnsDialog` + `ApplyToSelect` + 本地 `section-columns.ts`（等宽/不等宽宽度与间距/分隔线/应用于整篇·本节；布局▸分栏▾▸分栏…）；`sectionColGeom` 读取 live settings 并按 `colSep` 画分隔线；2 条回归 | **已交付** |
| **带圈字符**（`EncloseCharactersDialog`） | 有 | **已交付**：取上游 `editor/eq-layout.ts` + `EncloseCharactersDialog` + `docEqLayout` 节点/schema/渲染 CSS；convert 双向映射 `Run.eqLayout`（enclose/combine）；布局▸断字▾▸带圈字符…；回归 1 条 | **已交付** |
| **大小和位置**（`SizePositionDialog` / `ShapeSizeDialog`） | 有 | **已交付**：取上游 `editor/picture-props.ts` 几何部分 + `picture-bytes/picture-density` 与 `editor/shape-size.ts`；`SizePositionDialog`（图片宽高/缩放/旋转/对齐/绝对位置）与 `ShapeSizeDialog`（形状/文本框绝对/相对页边距尺寸）；布局▸排列▾▸大小和位置…；2 条回归 | **已交付** |
| **粘贴为链接**（`paste-link`） | 有 | **已交付**：物化 `paste-link`（复制令牌、跨文档书签握手、LINK 域结果插入）；宿主页桥实现链接源 offer/claim/标记通道；选择性粘贴加粘贴/粘贴链接模式与来源说明；3 条回归 | **已交付** |
| **样式集 / 自定义主题**（`custom-style-sets`、`style-set-previews`、`saved-themes`） | 有 | **已交付**：物化三模块；设计选项卡「样式集」画廊（当前/自定义/12 内置预览、套用/重置/另存/删除）；App 应用样式集 Upserts 并持久化自定义样式集；主题文件工具与宿主主题列表桩；3 条回归 | **已交付** |
| **公式剪贴板 / MathType 域**（`math-clipboard`、`DocMathTypeField`） | 有 | **已交付**：物化 `math-clipboard`（复制令牌/属性保留、书签重映射、剪贴板插件）；新增 `DocMathTypeField` 节点与内联公式 OLE 属性、convert 双向映射；App 登记文档源块；2 条回归 | **已交付** |
| **表格样式条件层 / AutoFormat**（`table-style-apply`、`autoformat-styles`） | 有 | **已交付**：物化 `table-style-apply`（按 tblLook 生成 styleFill/styleBorders、套用/清除自有格式、编辑后跟随）；schema/convert/渲染支持样式层；AutoFormat 日期样式与按格式定义标题样式接入自动更正 Enter；6 条回归 | **已交付** |
| **Word 按键命令与文档键位层**（`word-keys`、`hf-field-lock`、`doc-keymaps`） | 有 | **已交付**：物化 `word-keys`/`hf-field-lock`（域锁定/解锁/取消链接、上下域、标题升降、图文场、Go Back、单元格跳转）；字段 locked 属性与 convert 往返；App 注册 GoBackExtension 并绑定 Word 快捷键；物化 `doc-keymaps`（KCM 解析/写回、文档键位覆盖本机）；8 条回归 | **已交付** |
| **文档级键位编辑与写回**（`doc-keymaps` + `ShortcutsDialog`） | 有 | **已交付**：`ShortcutsDialog` 增加「保存到这台电脑 / 当前文档」目标；文档目标按 `doc-keymaps` 的 assign/remove/reset 改绑并屏蔽默认键位，保存时由 `file-actions` 写入 `keyCustomizations`、重开/存盘后重置脏标记；补齐本地命令的 FCI 别名；新增解析/写回/可分配限制回归（共 5 条，含 Customizations 保存往返） | **已交付** |
| **字距字体面规则**（`text-layout/font-rules/kerning`） | 有 | **已交付**：物化上游 `kerning.ts`（Word GPOS / legacy kern / 无字距分类、粗斜体差异、w14 OpenType 交互）；接入文档/样式/表格 CSS、run 级 kern、字体对话框属性写回、修订拒绝重算；`eval:kernels` 130/130 + 76/76；新增 `font-kerning.test.mjs` 6 条 | **已交付** |
| **公式自动换行**（`math-wrap`） | 有 | **已交付**：物化 `editor/math-wrap.ts`（顶层运算符断点、行规划、MathML 分行构造、ResizeObserver 重排）；受保护公式块写 `data-math-para` 并观察宽度；App 按 `mathPr` 更新规则并在换行后重排页面；4 条回归 | **已交付** |
| **草稿视图 / 样式区**（`draft-view`、`StyleArea`） | 有 | **已交付**：物化 `draft-view` + `style-area` + `StyleArea`；视图选项卡/状态栏草稿视图切换，隐藏页眉页脚/页边距/页码装饰；页面切片绘制草稿分页虚线；样式区宽度写入偏好（Preferences 可调，可拖拽调整）；4 条回归 | **已交付** |
| **脚注分栏**（`note-columns`） | 有 | **已交付**：物化 `note-columns`（栏数/栏宽/行盒/面积计算）；脚注和尾注选项新增「脚注栏数」（跟随节/1-4，兼容模式<15 固定 1），写回节 `footnoteColumns`；分页预览脚注区按 CSS 分栏渲染；3 条回归 | **已交付** |
| **可编辑权限区域**（`perm-regions`） | 有 | **已交付**：物化 `perm-regions`（只读保护下 `w:permStart` 开放区域可编辑、事务拦截、新段落继承、高亮/括号装饰）；schema/convert 携带 `permEditable`；App 识别开放区域并保持可编辑；3 条回归 | **已交付** |
| **批注撤销同步 / 可编辑状态**（`comment-undo-sync`、`editable`） | 有 | **已交付**：物化 `comment-undo-sync`（撤销删除批注恢复元数据、撤销新增再移除）与 `editable`（可编辑状态独立通知不置脏）；文档切换清理暂存；2 条回归 | **已交付** |
| **布局主题重着色**（`theme-retint`、`theme-retheme`、`theme-retheme-parts`） | 有 | **已交付**：物化三模块；切换主题字体/颜色时实时预览样式、重着色仍跟随主题的文本 run、按新主题重读正文/页眉页脚/脚注尾注并仅替换未手改的值；3 条回归 | **已交付** |
| **公式自动更正**（`equation-autocorrect`） | 有 | **已交付**：扩展 `autocorrect-pref` 数学词条/函数表；物化 `equation-autocorrect`（函数名直立化、`\alpha` 类词条替换、文本组保护、开关）；公式对话框输入时自动更正；3 条回归 | **已交付** |
| **标签纸 / 更新标签**（`label-sheet`） | 有 | **已交付**：物化 `label-sheet`（创建标签表、每标签 NEXT 域、Update Labels 同步第一张标签、合并结果拼页）；邮件合并对话框「创建标签页」按钮；邮件选项卡「更新标签」按钮；3 条回归 | **已交付** |
| **扩展选择模式**（`extend-selection`） | 有 | **已交付**：物化上游 `editor/extend-selection.ts`（F8 词→句→段→文档，Shift+F8 回退；模式内方向键/字符扩展，Esc 退出、编辑自动退出）；App 全局 keydown 接线；3 条回归 | **已交付** |
| **文本框文字方向**（`textbox-direction`） | 有 | **已交付**：物化上游 `editor/textbox-direction.ts`（横排/竖排/旋转 90°/270°/堆叠）；形状格式▸文本组下拉；渲染加 `doc-textbox-vert` 方向类与竖排 CSS；格式状态读选中框 `shapeVert`；3 条回归 | **已交付** |
| **底纹图案**（`shading-hatch`） | 有 | **已交付**：物化上游 `editor/shading-hatch.ts`（12 种 w:shd 阴影线 → CSS 重复线性渐变）；段落 attrs `shadingPattern` 经 convert 读写并保存；边框和底纹对话框加图案/图案色与预览；3 条回归 | **已交付** |
| **超链接编辑**（`LinkDialog`） | 有 | **已交付**：物化上游 `LinkDialog` + `editor/link-targets.ts`（网页或文件 / 本文档标题·书签·顶端 / 电子邮件，屏幕提示，编辑时预填并可移除；标题自动建隐藏书签）；替换旧内联 `LinkInsertModal`；3 条回归 | **已交付** |
| **减小文件大小**（`ReduceFileSizeDialog`） | 有 | **已交付**：物化上游 `reduce-pictures.ts` + `reduce-file-size.ts` + `ReduceFileSizeDialog`（220/150/96 ppi、删除裁剪、全部或仅所选图片、结果报告）；文件菜单入口；保存链路支持 `SaveTransform`；2 条回归 | **已交付** |
| **更改大小写**（`ChangeCaseDialog`） | 有 | **已交付**：物化上游 `ChangeCaseDialog`（句首/小写/大写/词首/切换/半角/全角 7 种）；开始▸更改大小写下拉加对话框入口，应用走 `applyCase`；2 条回归 | **已交付** |
| **引文侧栏**（`CitationsPane`） | 有 | **已交付**：物化上游 `CitationsPane`（源标题 + `citationText` 列表，点击在光标处插入引用）；引用选项卡新增引文侧栏开关；2 条回归 | **已交付** |
| **水平线**（`horizontal-line`） | 有 | **已交付**：物化上游 `insertHorizontalLine`（生成灰色 1.5pt VML 规则 `docInlineImage`）；边框和底纹对话框底部新增「横线…」；2 条回归 | **已交付** |
| **脚注/尾注导航**（`note-nav`） | 有 | **已交付**：物化上游 `note-nav`（`nextNoteRefPos`/`noteRefPos`/`noteRefNear`）；引用▸脚注组新增下一条脚注与显示备注按钮；2 条回归 | **已交付** |
| **粘贴为图片**（`paste-picture`） | 有 | **已交付**：物化上游 `paste-picture`（剪贴板 HTML/文本离屏渲染成 PNG，保留内联样式与 data 图、剔除脚本/远程图）；选择性粘贴在文本/HTML 内容时也提供图片形式；2 条回归 | **已交付** |
| **Zotero**（`ribbon-zotero-tab`、`ZoteroLibraryPane`、`ZoteroQuickCite`、`CitationsPane`） | 有 | 3 键（只有 Zotero 基础） | **已交付快速引用/文库面板**：`zotero/quick-cite.ts`（CSL_CITATION 域指令/簇/插入目标 + `citeFromZotero`）+ `zotero/auto-refresh.ts` + `ZoteroQuickCite` / `ZoteroLibraryPane`（References 组：快速引用 / 文库 / 打开时刷新）；引擎 `docx.zotero` 只读本地 API（`127.0.0.1:23119`）+ `zotero-detect`；5 条引擎回归 + 5 条 UI/域回归。**字处理集成**：`engine/zotero-wire.ts`（TCP 23116 帧协议）+ 引擎事件通道向页面转发 `Document_*`/`Field_*` 请求、页面回执写回，`addEditCitation`/`addEditBibliography`/`refresh`/`setDocPrefs`/`removeCodes` 全部接通；2 条集成回归（假 Zotero TCP 服务端往返） |

---

## 4. pptx：缺的功能

> **状态更新 3（2026-12-13，pin 跟随完成）**：pptx 页面层已对齐 vendor `f444c55a`，
> 本节下面那些「0 键 · 确认缺」的历史判断**已经失效**。逐文件实测（行尾归一后逐个比）：
> 上游 359 个渲染层文件 → 本地**逐字一致 227**、不同 83、缺 49；
> 不同的 83 里 51 个是 i18n 分片（上游文案 + 插件自有键），其余是 AI 拆除（`App.tsx` −475 行、
> `Ribbon` −131、`FileToolsDialogs` −45）与插件加的东西（`RibbonInsertTab` +31 = 图标库按钮）；
> 缺的 49 里 44 个是 `ai`/`i18n/ai`（不做），另 5 个是 `AiAskPopover`/`AudienceView`/
> `file-naming.ts`/`strings-ai.ts`（同样是 AI 或等宿主）。剩下的「不同」全部是
> AI 拆除与插件新增，**没有一个功能件走两套实现**（`RecordAudioDialog` 已回并上游）。
> 机械校验：`audit-host-surface.mjs` 上游用到 281 个 `slidesApi` 成员 / 我们实现 294 / 缺 0；
> `sync-upstream --check` 干净；`check-i18n` 与 `sync-i18n-shards --check` ok。
> AI 全删（面板、Ask 弹层、编辑队列、翻译、拼写检查、AI 起名、`AudienceView`）。
> 过程与决策见优化方案 §4.3.1。

pin 跟随后的实际状态（上游有 = 我们有）：

| 功能域 | 落点 |
| --- | --- |
| 形状/图片效果（3D、棱台、材质、光照、旋转、阴影/发光/映像/柔边） | `effects-actions.ts` + `effect-presets.ts` + `FormatPane` 效果页；棱台/光照/材质由 `pptx-render` 画 |
| 图片格式（校正/颜色/艺术效果/透明色/压缩/重设） | `picture-effects.ts` + `picture-format-actions.ts` + `picture-presets.ts` + `picture-projection.ts` |
| 切换库 + 切换声音 | `transition-options.ts` + `transition-sounds.ts` + `use-transition-sound.ts` + `TransitionCanvas` |
| SmartArt 深度编辑 | `RibbonSmartArtTab` + `SmartArtTextPane` + `SmartArtInlineEdit` + `smartart-design/convert/picture` |
| 动画（进入/强调/退出/路径、动画窗格、动画刷、Morph） | `anim-gallery.ts`、`anim-effect-options.ts`、`anim-draw.ts`、`anim-text.ts`、`MotionPath*`、`AnimationPane`、`morph-*` |
| 图表类型/格式/数据表 | `ChartTypeDialog`、`ChartDataDialog`、`chart-quick-layouts.ts`、`ChartBody` |
| 动作按钮 / 动作设置 | `ActionSettingsDialog` + `show-object-actions.ts` + `shared/action-buttons.ts` |
| 形状库（预设形状全集/箭头/星旗） | `ShapeGalleryPopover` + `insert-presets` + `draw-shape.ts` |
| 设置放映方式 / 自定义放映 | `SetUpShowDialog` + `CustomShowDialog`（`getShowSetup`/`setShowSetup` 随 pin 进 IPC） |
| 屏幕截图 / 插入对象 / 选择性粘贴 | `ScreenshotDialog`（取源仍要宿主，见下）/ `InsertObjectDialog` / `PasteSpecialDialog` + `PasteOptionsFloater` |
| 形状布尔（合并/拆分/相交/剪除） | 引擎 `pptx-render/merge-shapes.ts`（`polygon-clipping` 已在 `packages/pptx` 显式声明） |
| 颜色（主题色/变体/色相板） | `ThemeColorsDialog` + `VariantSwatch` + `theme-variants.ts` |
| 裁剪（按比例/填充/自动） | `CropOverlay` + `crop-frame.ts` + `CutoutDialog` |
| 墨迹橡皮（按笔型/分段） | `ink-erase.ts` + `ink-presets.ts` + `InkOverlay` |
| 备注页视图 / 重用幻灯片 / 同义词库 / 替换字体 / 参考线 / 对象排列 | `NotesPageView`、`ReuseSlidesPane`、`ThesaurusPane`（词表 `assets/thesaurus-en.txt` 随包）、`ReplaceFontsDialog`、`GuideLines`、`ReorderObjectsView` |
| 公式（二项式/泰勒展开等） | `EquationDialog` + 上游公式预设（`insert-presets`） |

插件自有（pin 跟随里**刻意保留**的，不是上游的东西）：

- **打印顺序「横向/纵向」**：`shared/print-html.ts` 是 fork（上游硬编码 row-first，没有这个选项），
  因此从 `sync-upstream` 的镜像清单里移除
- ~~绘图网格偏好~~：`grid-prefs.ts` + `GridSettingsDialog` 已删（死代码），网格用上游 `GridOptionsDialog`
- ~~录制音频~~：已回并上游（`RecordAudioDialog` + `narration/encode.takeAsWav`），
  自写的 `record-audio.ts` 删除

仍然不做 / 等宿主：

| 项 | 原因 |
| --- | --- |
| ~~共享会话（`SlideUpdate` 广播端）~~ | ✅ 已交付：插件 `<pluginId>/events` + `pptx.broadcast` + 页面 `applyRemoteOps` |
| 第二屏放映 / 自动全屏 / 交换显示器 | 宿主缺屏幕枚举 → H5（上游 `AudienceView` 因此删除） |
| ~~视频流式写盘~~ | ✅ 已交付：pptx 页面优先 `showSaveFilePicker` 直接写盘；无 File System Access 时退回内存分片 |
| 屏幕截图取源 | 宿主 `captureScreenSource` 返回 denied → H8 |
| 打印驱动参数（份数/双面/选机） | 宿主打印参数 → H9 |

> 页面桥的兜底桩已清零：剩余 26 个桩只有 21 个 AI（不做）与 5 个宿主/shell 项（`applyEditScript` `moveFile` `newFromTemplate` `renameFile` `saveAsTemplate`）
> （`applyEditScript`/`moveFile`/`renameFile`/`saveAsTemplate`/`newFromTemplate`/
> `showCharacterViewer`/`onReadOnly`/`onReadOnlyBlocked`/`reportCommandState`）。
> 已实现的大纲导入 / 只读投影 / 局部写 / 剪贴板 / 链接放映清单见优化方案 §4.1.2。

---

## 5. xlsx：缺的功能（= pin 之后上游新增）

xlsx 是「物化整棵上游树」，所以缺的就是 **pin 之后上游加的东西**（33 个新文件）。

> **状态更新（2026-12-13）**：pin 已升到 `f444c55a`，下表 33 个页面文件已随物化进树，
> 代码层面不再「缺」；剩下的是**运行期验收**（页面 op / 宿主 API / wasm 重锚）。
> 详见 `genoffice-optimization-plan.md` §5.0.1。

> **状态更新 2（2026-12-13，R3 验收）**：12 项都已验证「模块在树 + 从页面入口可达 + 接线符号出现」，
> 明细见 [`xlsx-feature-status.md`](./xlsx/xlsx-feature-status.md)（由 `packages/xlsx/scripts/audit-features.mjs`
> 从页面入口走 ESM 引用图生成，已挂进 `verify`；当前 **fork 66 / vendor f444c55a**）。11 项到位；1 项页面桥显式降级
> （**查询刷新**，需宿主联网取数）；**大筛选面板** 2026-12-16 改走 wasm `filter_rows`（page op `filterRows`，
> 见 `docs/xlsx/xlsx-feature-status.md`）。UI 手测清单见优化方案 §5.0.1。

> **状态更新 3（2026-12-15，真机手测验收）**：26 项 UI 断言在真实宿主（Electron + 安装到数据根的当前插件构建）
> 全过，明细与证据见 [`xlsx-feature-status.md`](./xlsx/xlsx-feature-status.md) 的「真机手测验收」一节（由 `audit-features.mjs --write`
> 一并生成）。手测过程中修掉两个真实缺陷：
> - **查询刷新入口缺失**：`queryConnections` 在 fork 的 `App.tsx` 里恒为 `[]`、`query-refresh:` 命令无处理器 →
>   页面桥的 `refreshWorkbookConnection` 降级桩永远调不到。现宿主适配器补了 `listWorkbookConnections`
>   （把引擎 `queries` 映成可刷新连接），`App.tsx` 加载连接并在 `query-refresh:` 上把降级原因显示到状态栏。
> - **图表/形状选中回传丢失**：fork 的 `App.tsx` 缺了注册 `setVisualSelectionListener` / `setChartDialogListener` /
>   `setVisualCommandListener` 的 `useEffect` → 点选图表不出现「图表设计」上下文选项卡，图表对话框（含
>   `chart-column-read` / `chart-series-fields` 字段读取）无从触发；已补回。
>
> 本地 **合并工作簿**（`merge-workbooks.ts`，commit `d6d5763`）已实现并在本轮手测通过（2 文件 → 两张表、同名去重、
> 单元格/合并区/样式/行高列宽随导入）。仍阻塞在宿主的只有打印系（`printWorkbook`/`exportPdf`/`duplex`）与
> 查询联网刷新（`refreshWorkbookConnection`）—— 页面侧给出显式降级提示；大筛选分页已改用 wasm `filter_rows`。

| 功能 | 上游证据 | 判断 | 现状 |
| --- | --- | --- | --- |
| **页面布局视图**（打印分页下的编辑） | `PageLayoutView.tsx`、`use-page-layout.ts` | 确认缺 | ✅ 手测过：小表渲染 `.page-layout-view` + iframe 版面；超全量预算的工作簿明确提示“过大”（与打印同源） |
| **拆分窗口 + 冻结窗格增强** | `sheet-split.ts`、`pinned-panes.ts` | 确认缺 | ✅ 手测过：拆分按钮开/关按下态切换 |
| **Excel 观感：滚动条/表头/选区描边** | `virtual-scrollbar`、`scrollbar-track`、`vertical-thumb-scroll`、`header-echo`、`selection-border`、`gridline-precision` | 确认缺 | ✅ 手测过：选区 2px 描边、表头回显重绘、小表虚拟滚动条 thumb 83% |
| **公式栏 + 函数输入预览**（正在输入的函数提示） | `formula-bar-surface.ts`、`function-formula-preview.ts` | 确认缺 | ✅ 手测过：插入函数对话框（函数表 + 参数签名）开合正常 |
| **GROUPBY / PIVOTBY 聚合** | `excel-365-aggregators.ts` | 确认缺 | ✅ 手测过：`=GROUPBY(...)` 甲19/乙8、`=PIVOTBY(...)` 列头与聚合值正确 |
| **数字分隔符 / 前导符号公式** | `number-separators.ts`、`leading-sign-formula*.ts` | 确认缺 | ✅ 手测过：de 语言 `15,68`→15.68；`+20*20`→公式 `=+20*20`=400 |
| **筛选面板（大数据量）** | `LargeFilterPanel.tsx` + `i18n/large-filter` | 确认缺 | ◐ 手测过：弹层显式显示「需要宿主索引整张表」，不崩；分页需宿主 `filterWorkbookRows` |
| **图表字段读取（列/系列）** | `chart-column-read.ts`、`chart-series-fields.ts` | 确认缺 | ✅ 手测过：选中图表→图表设计→选择数据读出系列名/数值区/分类区（修了选中回传） |
| **删除整字（字素簇）** | `delete-grapheme.ts` | 确认缺 | ✅ 手测过：`a👨‍👩‍👧` Backspace 一次 → `a` |
| **右键菜单二级/状态保持** | `context-submenu-switch.ts`、`context-reset.ts` | 确认缺 | ✅ 手测过：菜单弹出，二级子菜单 0.8s→1.4s 保持展开 |
| **表格筛选条件往返 / 查询刷新 / 双面打印** | `feat(sheets)` 提交（#3053 / #3101 / #3048） | 确认缺 | ◐ 手测过：查询刷新提示「需要宿主联网取数」；全部刷新不崩；双面打印随打印阻塞 |
| **单元格模式与画布尺寸/滚动跟随** | `cell-mode.ts`、`canvas-resize.ts`、`editor-scroll-follow.ts` | 确认缺 | ✅ 手测过：就绪/输入/编辑指示、窗口 resize 画布、编辑中滚轮编辑器跟随 |

---

## 6. pdf：功能与边界

本地是「查看器 + 页面侧编辑」（本地 zh/en 各 230+ 个 UI 键）。编辑层用本地重写实现，
**不 import 上游 renderer**；上游同名审计仍按文件名计，所以「编辑层未覆盖」不会因为本轮而下降。

| 功能 | 上游证据 | 判断 |
| --- | --- | --- |
| **打印套件**：书册/海报/多页合一/打印预览/页面设置/手动双面 | `PrintDialog` `PrintPreview` `PageSetupDialog` `ManualDuplexDialog` `print-imposition.ts`（#3090） | **部分**：打印对话框 + 预览 + 纸张/方向/缩放/逆序/灰度 + 奇偶页/手动双面 + **2/4 页合一 / 书册 / 海报栅格拼版**（引擎 `pdf.imposePrint`）；向量 / 命名打印机仍等 H7 |
| **标注 / 评论 / 墨迹 / 印章 / 测量** | `annotations` `CommentsPanel` `DrawLayer` `StampDialog` `MeasureScaleDialog` | **已交付（本地重写）**：高亮/下划线/删除线/波浪线、墨迹、矩形/椭圆/箭头、白块、黑框脱敏、便签 + 评论侧栏（导出 md/txt）、图章、测量（含比例换算）；保存时扁平化到页面内容流 |
| **表单填写** | `FormLayer` `form-detect` `static-form-fill` | **已交付**：AcroForm 字段读取 + 页面内输入 + 保存写回，可选扁平化；扫描件/扁平表单用文本框盖写 |
| **表单设计** | `FormDesignLayer` `form-catalog` `form-mark-target`（上游） + `shared/edit/form-design.ts` | **已交付**：文本 / 复选 / 下拉 / 单选 / 日期（按文本框写回）/ 签名字段（`/FT /Sig`）；必填 / 多行 / 最大长度 / 字号 / 对齐 / 已有字段移动删除 |
| **签名 / 证书** | `SignatureDialog` `CertSignDialog` `SignaturesDialog` | **部分**：手写/键入签名（作为页面内容）已交付；证书签名 / 数字时间戳不做（宿主能力） |
| **脱敏 / 保护** | `RedactionLayer` `redact-patterns` `ProtectionDialog` | **部分**：不透明黑框 + 邮箱/手机/身份证/银行卡/IP/Token 自动扫描已交付；加密 / 权限保护 / 内容流真删不做 |
| **文本编辑（按框选/移动/缩放并保持原样）** | `text-edit-preview` `seed-looks` `shape-hit` `useFontFamilies`（#3124） | **已接引擎**：`pdf.editText` → vendor `main/text-edit` + pdfium 真内容流；CJK 新字形使用 `hb-subset.wasm` 子集化 |
| **页面操作**：旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并 / 改尺寸 / 裁剪 / N-up / 拆页 / 替换页 | `blank-pdf` `annot-delete`（main） | **已交付（页面侧）**：在内存里重建工作文档并重映射标注；抽取=另存所选页；合并=追加 PDF；改尺寸 / 裁剪 / N-up 拼版 / 网格拆页 / 替换页由 `shared/edit/page-layout.ts` + pdf-lib 完成 |
| **文档属性 / Bates 编号** | `PropertiesDialog` `BatesDialog` `bates.ts` | **已交付**：标题/作者/主题/关键词/创建者；Bates 前缀/起始号/位数/位置/边距/页范围 |
| **图片插入 / 编辑** | `ImageDialogs` `ImageEditLayer` `image-bake` | **已交付**：PNG/JPEG 插入（保持比例、可移动缩放）；`pdf.editImages` 走 pdfium 内容流做 transform / replace / delete |
| **链接编辑** | `LinkDialog`（上游同名） + `applyPdfEdits` Link annotation | **已交付**：拖框后填 URL 或页内页码；保存为可点击链接 |
| **附件** | `AttachmentsPanel`（上游同名） + `shared/edit/attachments.ts` | **已交付（本地重写）**：列出 / 添加 / 导出 / 删除；保存副本时写入；同名添加视为替换 |
| **文档对比** | `ComparePanel`（上游同名） + `shared/edit/compare.ts` | **已交付**：选择另一份 PDF，逐页文本 diff、差异计数与片段、点击跳转；只读 |
| **已有注释读取 / 改删** | `annotation-catalog` / `note-threads`（上游） + `shared/edit/saved-annotations.ts` | **已交付**：评论侧栏列出并跳转；已有注释删除 / `/Contents` 修改按 rect + contents 匹配写回 |
| **评论线程 / 页边批注** | `note-threads` / `NoteMargin`（上游） | **已交付（新 renderer）**：页边卡片 + 真实 `/Text` + `/IRT` 回复；已有注释改删 |
| **OCR 写回** | `ocr-bake` / `ocr-layer`（上游） | **已交付**：`pdf.editTextInserts` + hb-subset 写不可见可搜索文本，拉丁 / CJK 均可 |
| **图片编辑** | `ImageEditLayer` / `ImageDialogs`（上游） | **已交付**：`pdf.editImages` 支持 insert / transform / replace / delete；`pdf.pagePreview` / `renderImagePng` 支持 ghost 预览；裁剪 / 抠图由 replaceImage 落盘 |
| **导出页面图片** | `main/export-images` | **已交付**：当前页/全部页、PNG/JPEG、1–3× 栅格；空白 PDF（`pdf.blank`）与压缩（`pdf.shrink`）已接 |
| **AI 选区 / 区域选择** | `AiRegionLayer` `region.ts` `selection-scope.ts`（#3164） | AI 助手入口 / 面板已从 fork UI 删除；底层 AI region helper 未再暴露入口 |
| **夜间模式 / 手形拖动偏好** | `night-mode-pref.ts` `hand-pan.ts` `draw-prefs.ts` | **已交付**（工具栏三态夜间 + 手型拖动；偏好进插件设置） |
| **页面规则 / 未读字符提示**（缺字形） | `page-rules.ts` `shared/unread-chars.ts` | **已交付**：表格线提取校正导出列边界；复制/导出提示无法解码字符数 |
| **PDF → Office 转换** | `packages/pdf2docx`（`convertPdfToDocx/Pptx/Xlsx`） | **已交付（引擎命令）**：`pdf.convert` 导出 docx / pptx / xlsx，本地 pdfium 抽取 + 版面重建；加密 PDF 带 `password`；扫描页保留整页图片并标注 warnings |
| **双页（spread）视图 / 标题式大纲** | `spread.ts` `heading-outline.ts` | **已交付**（双页按行翻页；无书签时用字号启发式生成大纲） |

> 本轮另外对齐了查看器的三处基础体验：键位表复用上游 `keyNav.ts`（空格/PageUp/PageDown 整屏滚动、←→ 按页步进、缩略图内 ↑↓ 按页）；阅读位置按「行内比例」还原（`view-state` 语义，换窗口/缩放仍回到原处）；CJK 部首/笔画码位折叠（`radicals` 表，搜索与复制都按页面实际汉字）。手动双面从提示条改为翻面步骤对话框（`ManualDuplexDialog`）。
>
> 编辑落盘：页面侧只写「另存副本」（`pdf.saveCopy`）；助手新增 `pdf.apply`（`ctx.fs.write` + `changed`，`baseHash` 防冲突，`dryRun` 可预演）。普通标注扁平化；便签 / 回复写成真实 `/Text` + `/IRT`；表单可保留可填或 flatten。
>
> 下一批 P1 工单拆解见 [`pdf-next-batch.md`](./pdf-next-batch.md)。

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

**当前 pin 已是 `f444c55a`**（xlsx 与 pptx 都已跟上，见 §5 与 §4）。下面这节保留的是
「从 `f6c2358c` 到 `f444c55a` 那 221 个提交」的量化结论——它解释了当初为什么必须升 pin，
以及为什么 docx 至今仍按功能切片推进而不是一次性 rebaseline。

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

**现在的位置（2026-12-13，pin `f444c55a`）**，用仓内工具复跑：

| 应用 | 工具 | 读数 |
| --- | --- | --- |
| slides | `node packages/pptx/scripts/audit-host-surface.mjs` | 上游 281 / 我们 294 / **缺 0**；`sync-upstream --check` 干净 |
| slides | `node packages/pptx/scripts/sync-upstream.mjs --check` | 无漂移（`DEFERRED_DRIFT` 已清空） |
| docs | `node packages/docx/scripts/audit-upstream.mjs` | 上游 630 / fork 582：一致 224 · 有差异 294 · **仅上游 112**（`ai` 15 不做） |
| sheets | `node packages/xlsx/scripts/audit-features.mjs` | ok 10 · degraded 2 · missing 0，见 `xlsx-feature-status.md` |
| pdf | `node packages/pdf/scripts/audit-upstream-coverage.mjs` | 同名未覆盖 **90**（同名命中 47，其中 3 个 `index.ts` 为假匹配；`src/editor` 已 fork App/ocr-layer；证书签名不做，其余见 §6） |

历史读数（升 pin 之前，仅供对照）：docs 460 fork / 714 上游（take 132 · conflict 154 ·
missing 243）；slides 247 / 360（125 · 69 · 109）；pdf 本地重写 64 / 138；xlsx 物化整树 + 97 fork。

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
| P1 | 就地补功能（docx / pptx / pdf） | ✅ docx：边框和底纹（段落+单元格）、文档属性、脚注/尾注选项、文字效果、排序、显示格式、断字、压缩图片、绘图网格、垂直标尺、**选择窗格**、**图标库**、**拼音指南**、**中文版式-段落级**、**AI 残留清理**；pptx：符号库、图片格式-校正/重新着色/重设、表格布局组、网格选项、录制音频；pdf 六项（打印对话框+预览+页面设置/手动双面、双页、标题式大纲、夜间+手形、表格线校正、缺字形提示） |
| P2 | 分批升 pin（xlsx → pptx → docx） | ✅ **xlsx**（`bc3d5dd` wasm 重锚；R3 审计 ok 10 · degraded 2）· ✅ **pptx**（`b0f3f26` 页面层对齐 + `f1bd04b` AI 拆除）· **docx 改走功能切片**（§3.5：按依赖闭包物化会炸 680 条 tsc 错误；已交付 4 片） |
| P3 | 宿主工单（11 项，优先 4） | 待提交 |
| P4 | 明确不做（证书签名 / 三个新应用 / pptx 布尔与 OLE）；转换包原列不做，**本轮已补接** doc2docx / odf2ooxml / ppt2pptx / hwp2docx / pdf2docx / xlsx convert_workbook，html2docx 仍缺浏览器 driver | 除 html2docx 外已接；pdf 页面侧编辑 / 附件 / 链接 / 对比已改到 P1 交付 |

分层原则不变：**能在当前 pin 上做的先做**（引擎已支持、只缺 UI），**必须升 pin 的单独成批**，
**需要宿主的只提工单**。分层依据（pin 的引擎到底支不支持）见优化方案的 §0 与 §3.1/§4.1/§5/§6。
