# pdf（PDF · `.pdf`）

`pdf` 做三件事：**打开 PDF 看、读它的文本与版面、在页面里编辑并另存副本**。

- **查看 + 编辑**：标注（高亮 / 下划线 / 删除线 / 波浪线 / 墨迹 / 形状 / 便签 / 文本框 / 图章 / 签名 / 图片 / 测量 / 脱敏）、AcroForm 填写、页操作（旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并）、文档属性与 Bates 编号。
- **页面不写原文件**：页面上的编辑只落在内存与「另存副本」（`pdf.saveCopy`）；助手可用 `pdf.apply` 显式写回（带 `baseHash` 校验）。
- **不做**目录与集合：`resources.pdf` 的 `ls` / `find` 恒为空。
- **不做**整份抽出到资源层：`read` 只给元数据，抽全文必须走页面通道。

| 项 | 值 |
| --- | --- |
| 包 | `@workstudio/plugin-pdf` `0.3.19` |
| 宿主契约 | `@work-studio/sdk` `^0.2.0` |
| 实现方案 | [`docs/pdf-design.md`](../../docs/pdf-design.md)（命令与资源 / 页面通道 / 字节预算 / 文本抽取 / 验收） |
| 未完成的边界与宿主缺口 | [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §6 |

## 安装与启用

```jsonc
{
  "exports": { "./workstudio": "./dist/engine.js" },
  "workstudio": {
    "id": "pdf",
    "label": "PDF 文档",
    "pages": {
      "content": "dist/page/index.html",
      "settings": "dist/page/settings/index.html"
    },
    "claims": [{ "extensions": ["pdf"], "priority": 100 }],
    "skills": ["skills/pdf"]
  }
}
```

- 认领 `pdf`，priority 100；同一扩展名只能有一个插件生效。
- 安装方式见主 [`README.md`](../../README.md#开发)；zip 自包含，装完**重启 WorkStudio**。
- OCR 的三级引擎里，`tesseract-wasm` 与语言模型随包分发；外部命令 / 系统 tesseract 需要本机自备。

## 命令（17 条）

| 命令 | 通道 | 作用 |
| --- | --- | --- |
| `pdf.read` | 助手 | `context / outline / pages / text / blocks / tables / forms / find`；`blocks/tables` 默认 JSON（`format:"md"` 换 Markdown）；扫描件 `ocr:true` 走离线 OCR；找编号用 `mode:"field"` |
| `pdf.convert` | 助手 | PDF → Office：`to: docx / pptx / xlsx`；`target` 省略时写同目录同名文件；本地 pdf2docx 管线（pdfium 抽取 + 版面重建）；加密 PDF 带 `password`；扫描页保留为整页图片并在 `warnings` / `pageResults` 标注 |
| `pdf.convertBytes` | 页面 | PDF → Office（当前工作字节，返回新字节；Ribbon「PDF 转换」走这里并另存副本） |
| `pdf.apply` | 助手 | 改 PDF：页操作 / 表单 / Bates / 文档属性；`ops` `merge` `form` `metadata` `bates` 都是 JSON 字符串；`target` 另存、`baseHash` 防冲突、`dryRun` 只报告 |
| `pdf.load` | 页面 | 元数据 + hash；≤16 MB 直接把字节一起给 |
| `pdf.chunk` | 页面 | 大文件按范围读（4 MB/块、预取 3 块、一次性预分配拼装，避免 2× 峰值） |
| `pdf.saveCopy` | 页面 | 另存副本：宿主 `saveFile` 签 token + 页面当前字节 |
| `pdf.editText` | 页面 | 文字编辑：`bytes + edits` 交给引擎 pdfium 重写内容流，返回新字节（不落盘） |
| `pdf.validateTextEdits` | 页面 | 文字编辑预检：返回匹配结果 / bounds / reason |
| `pdf.editTextInserts` | 页面 | 插入文本 / OCR 不可见文本：pdfium + hb-subset，返回新字节 |
| `pdf.editImages` | 页面 | 图片内容流编辑：insert / transform / replace / delete |
| `pdf.listPageImages` | 页面 | 列出页面内的图片对象（图片编辑模式） |
| `pdf.pageImagePng` | 页面 | 把已有图片对象渲染成 PNG（ghost 预览） |
| `pdf.pagePreview` | 页面 | 渲染去掉指定图片 / 文字的页面区域（图片编辑覆盖层） |
| `pdf.shrink` | 页面 | 压缩 PDF：Flate 重压 + 大图降采样，返回新字节与统计 |
| `pdf.blank` | 页面 | 生成 A4 空白 PDF 字节 |
| `pdf.imposePrint` | 页面 | 按打印版式生成拼版 PDF（多页 / 书册 / 海报） |

资源层 `resources.pdf`：`ls / find` 恒为空（没有目录与集合）；`read` 只给这一个文件的元数据
（页面打开时订阅 `workspace/<ref>`，snapshot 就是 `read`，所以不能在这里抽全文）；`grep` 走文本检索；
`open` 交给页面。

## 数据与安全

- 页面侧保证：页面不写 `ref`；`verify.mjs` 断言 `events !== true`（不需要页面队列）且 `claims` 只有 `pdf`。
- 页面唯一的写是 `pdf.saveCopy`，且目标必须在工作区内，需要宿主签发的 `saveFile` token。
- 助手写入只走 `pdf.apply`（改 PDF）与 `pdf.convert`（导出到新的 Office 文件）：`ctx.fs.write` + `ctx.changed`，`baseHash` 不一致即拒写；页操作与标注在写盘前一次性应用。
- 加密 PDF：`pdf.read` 可带 `password`；页面打开时由查看器收口令，**不落盘**。
- 上限（源码常量）：

| 约束 | 值 | 常量 |
| --- | --- | --- |
| 可打开的 PDF | 128 MB | `MAX_PDF_BYTES` |
| `load` 内联字节 | 16 MB | `INLINE_BYTES` |
| 分块大小 / 单块上限 | 4 MB / 8 MB | `CHUNK_BYTES` / `MAX_CHUNK_BYTES` |
| OCR 查找页窗 | 必须给 `page` 或 `fromPage`，最多 20 页 | 引擎入口 |
| 另存/保存冲突 | `baseHash` 不一致即拒 | `command.stale` |

超过 128 MB 直接拒绝打开，**不静默截断**。

## OCR（离线，三级回退）

顺序写死在 `src/engine/ocr/engine.ts`：

1. **显式外部命令**：`WORKSTUDIO_PDF_OCR_CMD`（自备引擎 / 脚本，stdin-in / stdout-out）；
2. **插件离线引擎**：`tesseract-wasm`（`chi_sim` / `eng` 模型随包，`scripts/ocr-assets.mjs` 就位）；
3. **系统 tesseract + 光栅化器**：`pdftoppm` / `mutool` / `gs` 之一，输出 TSV 词框。

语言用 `WORKSTUDIO_PDF_OCR_LANGS` 覆盖。三条都不可用时 `ocr:true` 报 `pdf.ocr-unavailable`，
**不会静默返回空文本**。

- **`ocr` 与 `forceOcr` 分离**：`ocr:true` 仅在页面缺少足够文本层时识别（已有文本层优先复用，`< 8` 非空白字符视为文本不足）；`forceOcr:true` 才跳过文本层强制识别。页面侧 Ribbon「识别文字」对应强制识别，自动 OCR 按页面分类执行。
- **统一结果协议（OCR-004）**：`OcrPageResult` 分 identity（文档内容指纹 + 页 + 几何 + 语言 + 坐标规范）与 variant（引擎 / 版本 / DPI / 预处理 / 配置指纹）两层；词 / 行 / 页置信度带 `confidenceSource`，低置信度结果保留并标 `needsReview`。
- **跨入口结果缓存（OCR-005）**：Engine 持有 Result Store（L1 内存 LRU + `scope.dataDir/ocr-cache` 按 identity 分片的 JSON + shard 轻量索引）；读取按 **Exact Hit → Compatible Hit → Miss**，不同引擎 / DPI 但 identity 与质量满足要求时可复用，并保留原始来源；**加密 PDF 默认不写 L2**（仅可选 L1 会话内存，关闭文档清除）。缓存是派生数据，设置项 `ocr.cache.enabled` / `ocr.cache.ttlDays` 可关闭 / 调整，失败结果不入持久缓存。
- **页面 Worker（OCR-002）**：一次自动 / 手动 OCR pass 复用一个 Tesseract.js Web Worker（懒启动、页间复用、pass 结束销毁）；Stop 会取消当前页渲染与识别并销毁 Worker；引擎不可用时以 `noEngine` 结束而非逐页重试。
- **全文任务（OCR-006，内部命令）**：`pdf.ocrJob` 支持 start / status / list / pause / resume / cancel；manifest 落 `dataDir/ocr-jobs`，结果逐页写 Result Store；Job 取消 / 失败不删除已完成结果，文档变化标记 `stale-document`，恢复跳过已完成页；预算含 `maxPages` / `maxRuntimeMs` / `perPageTimeoutMs` / `maxCacheWriteBytes` / `maxMemoryBytes`。
- **质量与 DPI 优化（OCR-007）**：CJK / 标点 / 行尾连字符规则共享；`WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI=1` 启用页面尺寸自适应尺度（结果进入 `render` 元数据与缓存 variant）；`WORKSTUDIO_PDF_OCR_PREPROCESS=binarize` 可选二值化预处理。`ocr.retainLowConfidence` 可切换低置信度保留输出的默认策略。

```bash
pnpm --filter @workstudio/plugin-pdf ocr:smoke   # 端到端冒烟：三级引擎都试一遍
```

第三方组件与许可声明见 `scripts/ocr-NOTICE.txt`、`scripts/ocr-core-third-party.txt`。

## 页面与设置

`?ref=` → `pdf.load` → 注入 `__pdfBoot` → 启动 PDF.js 查看器；主题跟随 `shell/appearance`。
`plugin://pdf/settings`（`dist/page/settings/index.html`）由插件自渲染，值存在 `plugins/pdf/settings.json`：

| 键 | 说明 |
| --- | --- |
| `locale` | 查看器语言（词典只有中 / 英；`auto` 跟随系统） |
| `view.defaultZoom` | 默认缩放（如 `fitWidth`） |
| `view.defaultSidebar` | 默认侧栏（`none` / 缩略图 / 大纲） |
| `view.defaultSpread` | 默认页排布（`single` / `double`） |
| `view.nightMode` | 夜间阅读（`auto` 跟随界面主题 / `on` / `off`） |
| `view.handPan` | 手型工具（拖动平移，不动文字选择） |
| `view.remember` | 按文件自动保存阅读状态（缩放 / 侧栏 / 页排布 / 旋转 / 页码） |

默认值与归一化在 `src/shared/settings.ts`，设置页与查看器共用。

查看器键位与上游 `keyNav.ts` 一致：空格 / PageUp / PageDown 整屏滚动，←→ 按页（双页模式按行），
缩略图侧栏内有焦点时 ↑↓ 按页，Home / End 到首尾；Ctrl/Cmd+P 打开打印对话框。
阅读位置按「行内比例」记忆，换窗口尺寸或缩放后仍回到原处。

## 编辑（页面侧）

顶部 Ribbon 按 GenOffice 分七个选项卡：**开始 / 注释 / 编辑 / 页面 / 视图 / 填写表单 / 表单设计**；
进入注释、编辑、填写表单或表单设计即切到编辑模式。编辑只改内存里的「工作字节」，
保存时一次性 `applyPdfEdits`（pdf-lib）再走「另存副本」，原文件不动。

| 工具 | 说明 |
| --- | --- |
| 选择 / 移动 / 缩放 | 单击选中，拖角缩放；Delete 删除；Ctrl+Z / Ctrl+Shift+Z 撤销重做 |
| 高亮 / 下划线 / 删除线 / 波浪线 | 拖框；高亮默认 40% 不透明 |
| 手写 / 形状 / 箭头 / 白块 / 脱敏 | 拖拽绘制；脱敏框保存为不透明黑块 |
| 便签 / 文本框 / 图章 / 签名 / 图片 / 测量 | 点按放置；双击文本继续编辑；测量支持单位与参照比例 |
| 表单 | AcroForm 字段在页面原位输入；保存写回，或勾选「扁平化表单」 |
| 表单设计 | 文本 / 复选 / 下拉 / 单选字段：命名后在页面上拖框放置，保存副本时创建 |
| 页操作 | 旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并；在内存重建并重映射标注 |
| 属性 / Bates | 标题作者等元数据；页边连续编号（前缀 / 起始号 / 位数 / 位置） |
| 链接 | 拖框后填 URL 或页内页码；保存为可点击的 Link annotation |
| 文档对比 | 主工具栏选择另一份 PDF，逐页文本 diff、差异计数与片段、点击跳转 |
| 导出页面图片 | 当前页 / 全部页，PNG / JPEG，1–3× 栅格 |
| 附件 | 列出 / 添加 / 导出 / 删除；同名添加视为替换；保存副本时写入 |
| 评论线程 | 本次评论可回复；已有注释按 `/IRT` 缩进（页边批注未做） |
| OCR 写回 | OCR 结果可写成不可见可搜索文本（仅拉丁字符；CJK 需字体子集） |
| 自动脱敏 | 邮箱 / 手机 / 身份证 / 银行卡 / IP / Token 扫描，确认后加黑框 |

普通标注保存时扁平化到页面内容流；便签 / 回复走真实 `/Text` 注释（保留 /IRT 线程），
CJK 文本按行渲染成位图嵌入（标准字体只覆盖拉丁字符）。评论侧栏可导出 `.comments.md` / `.comments.txt`，并列出文件里已有的
markup / note / text / stamp / ink 注释（只读，点击跳转）。

## 目录与产物

```text
src/
├─ engine/index.ts      definePlugin：7 命令 + resources.pdf
├─ engine/{load,meta,ref,resource,text,text-client,cache,convert}.ts
├─ engine/ocr/          OCR 三级引擎与模型资产
├─ page/{main,channel}.ts      页面入口与命令通道
├─ editor/              GenOffice PDF renderer fork（App.tsx / ocr-layer.tsx 等覆盖文件）
├─ viewer/              PDF.js 查看器（渲染 / 大纲 / 搜索 / 打印 / 双页 / 夜间 / 手型 / 文本导出 / OCR）
│  ├─ components/Ribbon.tsx  GenOffice 风格 Ribbon（开始/注释/编辑/页面/视图/填写表单/表单设计）
│  ├─ genoffice/        GenOffice renderer 入口 + window.pdfApi 适配层
│  └─ edit/             编辑层（页面覆盖层 / 表单 / 评论 / 页操作 / 对话框 / 行内文本编辑）
└─ shared/              页面与引擎共用的纯逻辑（chunk / settings / pdf-types / …）
   └─ edit/             标注模型 / 编辑状态 / 页操作计划 / 文本排版 / 脱敏规则 / 落盘（pdf-lib）
editor.manifest.json  renderer fork 清单（vendor 树 / 覆盖文件 / 移除文件）
scripts/{build,gen-commands,sync-renderer,verify,ocr-assets,ocr-smoke,audit-upstream-coverage}.mjs
build/pdf/src        sync-renderer 物化的 vendor renderer + src/editor（构建时重建，不进 git）
tests/*.test.mjs        chunk / engine / layout / geometry / search / text / print / spread / heading-outline / rule-geom / unread-chars / ocr-text / …
src/page/public/icon.svg  插件图标
```

```text
dist/engine.js        definePlugin（没有页面队列）
dist/page/**          ?ref= 页面 + 设置页 + pdfjs 静态资源
commands.json / api.json / api.d.ts
```

## GenOffice renderer fork（Phase 0/1）

PDF 原先走「本地重写 UI」；从本阶段起按 docx / pptx / xlsx 的同一策略 fork renderer：

- **vendor**：`vendor/genoffice/apps/pdf/src`
- **物化**：`scripts/sync-renderer.mjs` 把 vendor 整棵树复制到 `build/pdf/src`，再用
  `src/editor` 覆盖；`editor.manifest.json` 记录 vendor 来源与 fork 文件。
- **入口**：唯一入口就是 GenOffice renderer；旧 viewer 已移除。
- **host**：`src/viewer/genoffice/host.ts` 把 `__pdfBoot` 投影成上游的 `window.pdfApi`；
  主题 / 语言 / 字体探针走 WorkStudio 设置，未接能力返回明确错误。

Phase 0 已跑通：打开、PDF.js 渲染、翻页 / 缩放 / 缩略图 / 大纲、另存副本。
Phase 1 已接：markups、drawings、便签 / `/IRT` 回复、已有注释改删、stamps、formValues、
表单字段设计 / 已有字段移动删除、文本内容流编辑（`pdf.editText` / pdfium）、可见文本插入、拉丁 OCR 不可见文本、
旋转 / 删除 / 重排 / 空白页、附件、元数据、图片插入、文本对比、基础系统打印。
仍未接：CJK / 新字体子集化的文本重排、图片 transform / replace、静态表单填充记录、书签保存、
证书 / 加密 / 权限、拼版 / 书册打印、空白 PDF 创建、压缩；Office 转换已由 `pdf.convert`（pdf2docx / pdf2pptx / pdf2xlsx）接入。

## 构建 / 测试

```bash
pnpm --filter @workstudio/plugin-pdf build
pnpm --filter @workstudio/plugin-pdf typecheck
pnpm --filter @workstudio/plugin-pdf test      # 先构建 engine + shared
pnpm --filter @workstudio/plugin-pdf verify    # 契约校验 + 旧面扫描 + OCR 资产自查
pnpm --filter @workstudio/plugin-pdf audit:upstream  # 上游覆盖审计（写 .tmp-docs/pdf-upstream-coverage.md）
```

## 限制与已知缺口

- 上游 `apps/pdf` 是完整 PDF 编辑器（pin `f444c55a` 137 个 TS 文件）。GenOffice renderer fork 已接标注 / 便签回复 / 表单 / 页操作 / 对比 / 附件 / 基础打印 / OCR；旧查看器已移除，页面只有 GenOffice renderer。文字编辑 / 图片编辑 / OCR 写回已走引擎 pdfium 真内容流（含 hb-subset）。证书签名、加密/权限、向量/命名打印机仍缺。
  逐组对照见 [`docs/genoffice-feature-gap.md`](../../docs/genoffice-feature-gap.md) §6；上游同名审计按文件名计（`src/editor/App.tsx`、`ocr-layer.tsx` fork 已计入；本地换名实现仍不计）。
  明确不做：证书/数字签名、CJK 新字形的完整重排（已有 pdfium 内容流编辑 + hb-subset，仍不保证复杂字体）、可逆脱敏（黑框覆盖后不可还原）。上游 AI 面板已从 fork UI 删除。多语言 UI 仍只有 zh / en（其余按 en 回落）。
- 打印是页面栅格（150–200 DPI），支持 2 / 4 页合一；书册 / 海报与原文件向量打印
  需要宿主 `print-to-pdf`（工单 H7）。
- `pdf.convert` 输出上限 64 MB；扫描页没有平台 OCR 引擎时按整页图片保留（`scannedDocument` / `warnings` 会标注）；
  导出是生成新文件，不写回原 PDF。
- 「页面规则」只用于导出时校正表格列边界，不在界面上画表格线。
- 编辑保存会**扁平化普通标注**（写进页面内容流），不生成可再编辑的注释字典；
  便签 / 回复例外：写成真实 `/Text` 注释并保留 `/IRT` 线程。表单可保留可填或勾选「扁平化表单」。
- 加密 PDF 可以阅读；保存编辑会提示先另存为未加密副本。
- 页操作会保留页对象与书签指向；删除页会让指向它的书签失效。合并 / 抽取按页复制，不复制目标文档的书签树。
- 文本抽取一期只保证「能取到文本」；版面重建（行 / 栏 / 表）以代码与测试为准。
- 搜索需要页面拿到整份字节（PDF.js 的要求），所以大文件的打开成本主要是拼装，不是解析。
- UI 只有 zh / en；上游是多语资源。

## 故障排查

| 症状 | 错误码 | 原因 | 处置 |
| --- | --- | --- | --- |
| 打开被拒 | `pdf.encrypted` | 文档有打开口令 | `pdf.read` 带 `password`；页面里由查看器收口令 |
| 打开被拒 | `pdf.corrupt` | 字节不是可用 PDF / 结构损坏 | 换一份源文件；`pdf.read` 的 audit 结果可定位 |
| 打不开 | `command.too-large` | >128 MB | 拆分或先压缩，插件不静默截断 |
| 抽不到文本 | — | 没有文字层（扫描件） | `ocr:true`；三级引擎都缺时报 `pdf.ocr-unavailable` |
| OCR 报错 | `pdf.ocr-unavailable` | 外部命令 / wasm / 系统 tesseract 都不可用 | `pnpm --filter @workstudio/plugin-pdf ocr:smoke` 定位，必要时装 `pdftoppm` |
| OCR 报错 | `pdf.ocr-budget` | `find` 没给页窗 | 带 `page` 或 `fromPage`（最多 20 页） |
| 另存被拒 | `command.stale` | 文件被外部改过 | 重新打开再另存 |
| 页面打不开 | `command.page-unavailable` | `load` / `chunk` 没有对应页面 | 由宿主打开 `?ref=` 页面后再调 |

## 依赖与许可

PDF.js（Apache-2.0）、`tesseract-wasm` 与 OCR 语言模型随包分发，第三方声明见
`scripts/ocr-NOTICE.txt` / `scripts/ocr-core-third-party.txt`；页面层版面重建与 `pdf.convert` 转换器来自
GenOffice（`pdf2docx` / `docx-engine` / `pptx-engine` / `font-metrics`，Apache-2.0，见 `NOTICE` 与
`vendor/genoffice/LICENSE`）。插件代码 Apache-2.0。
