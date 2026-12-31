# PDF OCR 现状盘点（架构基线）

> 分支：`feat/pdf-ocr-performance`
> 基线：`main @ 5c586fb`（盘点时工作树仅新增本批文档，未改生产代码）
> 方法：静态代码走查 + 现有测试 + 定向微基准；所有关键结论附文件路径 / 函数 / 代码位置。
> 本轮仅固化基线，不修改生产代码、不删除历史模块、不新增依赖、不提交 Git。

---

## 0. 一句话结论

当前 PDF 插件存在 **两套独立 OCR 技术栈**：

1. **页面 / 查看器侧（Renderer）**：PDF.js 渲染 → Tesseract.js Web Worker（随包 `chi_sim + eng`）→ 结果只存在 React 内存 → 保存副本时烘焙成不可见文本层。
2. **引擎 / 助手侧（Engine / Node）**：PDF.js / PDFium 渲染 → 三级引擎回退（外部命令 → 随包 `tesseract-wasm` → 系统 `tesseract` CLI）→ 结果临时返回给调用方，不缓存、不写回。

两套栈共享 `dist/ocr/pdfium.wasm`、中英文模型文件和 `shared/layout` / `shared/ocr-text` 的数据形状，但 **运行时结果不互通、缓存不存在、Worker 生命周期各自独立**。

---

## 1. 两套技术栈对照

| 维度 | 页面 / 查看器侧 | 引擎 / 助手侧 |
| --- | --- | --- |
| 真实入口 | `src/editor/App.tsx`（GenOffice fork）自动 OCR / Ribbon「识别文字」 | `pdf.read { ocr:true, what: text\|blocks\|tables\|find }` |
| 适配层 | `src/viewer/genoffice/host.ts`（`window.pdfApi.ocrPage`） | `src/engine/text-client.ts` → `src/engine/text.ts` |
| OCR 引擎 | Tesseract.js 6.0.1 + `tesseract.js-core` 6.1.2（LSTM-only） | 外部命令 → 随包 `tesseract-wasm` → 系统 `tesseract` CLI |
| 渲染器 | PDF.js canvas（`renderPageForOcr`，约 2048px 长边） | 离线：PDFium wasm 灰阶；系统：`pdftoppm`/`mutool`/`gs` 216dpi |
| Worker / 进程 | 浏览器 Web Worker，**每次 `recognizeImageBase64` 新建并销毁** | 每个请求新建 `worker_thread`；任务内复用离线 session |
| 结果落点 | React state `ocrPages`（仅内存） | 返回值，无缓存 |
| 写回 PDF | ✅「保存 / 另存副本」烘焙不可见文本（`pdf.editTextInserts`） | ❌ 不写回 |
| 页面依赖 | 需要打开的查看器 | 不需要页面 |
| 业务用途 | 搜索 / 选区 / 标注 / 复制 / 导出 / 保存烘焙 | 无页面读扫描件、版面、`mode:"field"` 编号定位 |

---

## 2. 发布链路（真实运行代码）

### 2.1 页面侧调用链

```text
src/page/main.ts                         (?ref= → pdf.load → __pdfBoot → 启动 GenOffice 查看器)
  └─ src/viewer/genoffice/main.tsx       (唯一页面入口；import App from '@pdf-renderer/App')
       └─ build/pdf/src/renderer/        (vendor/genoffice + src/editor fork 物化产物)
            ├─ App.tsx                   (fork；自动 / 手动 OCR、保存烘焙)
            ├─ ocr-layer.tsx             (fork；渲染、识别编排、透明文本层)
            └─ ocr-bake.ts               (vendor；不可见文本插入计划)
```

关键流程：

1. **自动 OCR 触发**：`packages/pdf/src/editor/App.tsx:2714` 附近的 `useEffect` 在文档加载后调用 `startOcrPass(null)`（`App.tsx:2648`）。
2. **扫描页判定**：`runAutoOcr`（`src/editor/ocr-layer.tsx:224`）先读取搜索索引 `searchIndexCache`，用 `isScannedEntry` / `isScannedText`（`ocr-layer.tsx:169-171`）筛选：`text.replace(/\s/g, '').length < 8` 视为扫描页。
3. **排队规则**：从当前页开始按阅读顺序排队；`AUTO_OCR_PAGE_CAP = 40`（`ocr-layer.tsx:199`）限制单 pass 页数，超出返回 `pending` 可由用户「继续」；用户可 Stop；顺序执行，无并发。
4. **栅格化**：`renderPageForOcr`（`ocr-layer.tsx:174`）用 PDF.js 渲染到 canvas，`scale = min(4, max(1.5, 2048 / max(w,h)))`，`canvas.toDataURL('image/png')` 取 base64。
5. **宿主投影**：`window.pdfApi.ocrPage(png)` → `src/viewer/genoffice/host.ts:360`：
   - base64 → `Buffer` → `createImageBitmap` 只为了拿宽高；
   - 调用 `recognizeImageBase64(png, w, h, new AbortController().signal)`（`host.ts:367`）；
   - 返回 `PdfOcrLine[] | null`。
6. **识别**：`recognizeImageBase64`（`src/viewer/ocr.ts:183`）：
   - `new Worker(assets/ocr/worker.min.js)`；
   - `load`（`corePath=tesseract-core-lstm.wasm.js`、`lstmOnly: true`）→ `loadLanguage`（`chi_sim + eng`、`gzip: true`、`cacheMethod: 'none'`）→ `initialize`（`oem: 1`）；
   - `recognize` 超时 60s（`OCR_TIMEOUT`）；
   - `ocrPageOf` 转词/框，`confidence` 被固定写成 `1`（`viewer/ocr.ts:209`）；
   - `finally` 中 `worker.terminate()`。
7. **转为消费模型**：`buildOcrPageData`（`ocr-layer.tsx:131`）把归一化框按 `PageGeom` 投回 PDF 用户空间，生成 `PageEntry` + `OcrWord[]`；低置信度过滤常数为 `MIN_LINE_CONFIDENCE = 0.3`（`ocr-layer.tsx:33`）。
8. **内存消费**：`ocrPages: Map<number, OcrPageData>`（`App.tsx:1260`）；文档切换 / 重载时 `setOcrPages(new Map())`（`App.tsx:2714` 附近）。用途：
   - 搜索索引覆盖（`App.tsx:2626-2628`）；
   - `OcrTextLayer` 透明可选文本层（`ocr-layer.tsx:308`，在 `App.tsx:11058-11060` 挂载）；
   - AI 工具 `ocrText` 回调（`App.tsx:7182`；上游 AI 面板在 `src/viewer/genoffice/main.tsx:39` 默认关闭）。
9. **手动 OCR**：Ribbon「视图」按钮（`App.tsx:9484`）`onClick={() => startOcrPass(null, 0, Number.POSITIVE_INFINITY)}`，不设 40 页上限。
10. **保存烘焙**：`ocrBakeInserts`（`App.tsx:1331`）调用 `buildOcrBakeInserts`（`vendor/genoffice/apps/pdf/src/renderer/ocr-bake.ts:100`），在显示坐标按行分组，每行生成一条 `TextInsertInput{ invisible: true, color: [255,255,255] }`；保存请求中 `editsPayload.textInserts` 追加到用户插入文本之后（`App.tsx:4896-4899`）。
11. **写回引擎**：`host.ts:205-224` 调 `window.workStudio.command('pdf','pdf','editTextInserts', { base64, inserts })` → 引擎 `pdf.editTextInserts`（`src/engine/index.ts:817`）→ `applyTextInserts`（vendor `main/text-edit.ts`）：
    - PDFium 内容流写入；
    - `invisible` 时 `_FPDFTextObj_SetTextRenderMode(obj, 3)`（render mode 3，白填充防灰底可见；`vendor/.../main/text-edit.ts:2891-2897`）；
    - 字体子集化走 `dist/ocr/hb-subset.wasm`（`src/engine/wasm-path.ts`）；
    - 缺覆盖字体时返回 `skipped`（带原因），不抛错。
12. **写盘**：`boot.saveCopy(workingBytes)` 用宿主 save token 写副本，原 `ref` 不动。OCR 烘焙的 `skipped` 在 UI 上静默（`App.tsx` `noticeSkippedTextInserts` 只提示用户输入 insert）。

### 2.2 引擎 / 助手侧调用链

```text
pdf.read {what, ocr:true, ...}
  └─ src/engine/index.ts readPdf()                      (命令面 / 预算 / 错误码)
       └─ src/engine/text-client.ts runWorker(task)     (每请求新建 worker_thread)
            └─ src/engine/text.ts ocrTask(task)         (任务内循环目标页)
                 ├─ 外部命令 WORKSTUDIO_PDF_OCR_CMD → spawn(每页一次)
                 ├─ 随包 tesseract-wasm → openOfflineOcr(任务内一个 session)
                 └─ 系统 tesseract + 光栅化器 → spawn(每页各一次)
```

命令分支（`src/engine/index.ts:229` `readPdf`）：

- `context`：输出 `textLayer=`、`ocrAvailable=`、`ocrEngine=`（`index.ts:237-250`）；`installedOcr()` 走 `ocrAvailability(hasOfflineOcr(distRoot))`（`index.ts:214`）。
- `text`：单页；`ocr:true` 时 `ocrTextOf`（`text-client.ts:215`），返回文本 + `ocr conf=x.xx` 与 `warning`（`index.ts:262-281`）。
- `blocks` / `tables`：OCR 页数默认 5、上限 20（`limit` clamp 1..20，`index.ts:284-309`）；可 `format:"md"`；带 `docHash` cursor 续读。
- `find`：必须给 `page` 或 `fromPage`，页窗最多 20 页，否则 `pdf.ocr-budget`（`index.ts:312-340`）；支持 `literal` / `regex` / `field`；`mode:"field"` 仅允许 `ocr:true`（`index.ts:343`）。
- 没有任何 OCR 写回命令；`pdf.apply` 不接收 OCR 结果（`index.ts` `applyPdf` 只处理 ops/form/metadata/bates 等）。

执行与预算：

- `text-client.ts:54` `runWorker` 每次 `new Worker(new URL('./text.js', import.meta.url), { workerData: { task } })`；OCR 超时 `30s + 5s × maxPages`（`text-client.ts:55`）；完成后 `worker.terminate()`。
- `text.ts:553` `ocrTask`：
  - 解析引擎：`resolveOcr(hasOfflineOcr(dist))`（`text.ts:555`）。
  - **离线路径**：`bytes = readFile(task.path)` 一次；`withDocument` 用同一份字节建 PDF.js 文档；`readPage` 先 `getTextContent`，`entry.text.trim()` **非空**即复用原文，否则懒加载 `openOfflineOcr`（任务内只初始化一次），`session.recognize(pageNo, width, height)`（`text.ts:559-581`）。
  - **非离线路径**（外部命令 / 系统 CLI）：`readPage` 直接调用 `ocrPage({ pdfPath, page, widthPt, heightPt, langs, password? })`（`text.ts:565-567`），**不检查已有文本层**，每个目标页都会 OCR。
  - 错误处理：`text` 抛出；`find` 记录 `failedPages` / `warnings: ocr-failed:pN` 后继续。
  - 结果：`layout` 走 `buildDocumentLayout`（`shared/layout`），`find` 走 `findInEntry`（`text.ts:442`）；OCR `confidence` 是按页数等权的均值，`text` 页返回 `source` 与 `confidence`。
- `mode:"field"`（`text.ts:496`）：定位栏名命中所在行，要求栏名前无其它内容；取同行冒号后的第一个 token，若含数字且形如 `^[A-Z0-9](?:[A-Z0-9._/-]*[A-Z0-9])?$` 则 `field={status:'recognized', value}`；否则（有冒号或行尾为空）返回 `unrecognized` 并保留栏名命中矩形用于跳转高亮（`text.ts:496-515`）。

### 2.3 OCR 引擎解析（`src/engine/ocr/engine.ts`）

优先级写死在 `resolveOcr`（`engine.ts:308`）：

1. **外部命令** `WORKSTUDIO_PDF_OCR_CMD`：解析为空格分隔或 JSON argv 数组；`externalEngine`（`engine.ts:111`）每页 `spawn` 一次，stdin 写 `OcrPageInput` JSON，stdout 读 JSON；`OCR_TIMEOUT_MS = 30_000`、`MAX_OCR_OUTPUT = 16 MB`（`engine.ts:12-13`）。
2. **随包离线** `tesseract-wasm`：仅当 `hasOfflineOcr(dist)` 为真（`src/engine/ocr/assets.ts:15`）且没有外部命令时由 `ocrTask` 使用（`engine.ts:329-332`）。
3. **系统回退**：`tesseract` CLI（TSV `--psm 3`）且存在 `pdftoppm` / `mutool` / `gs` 之一（`engine.ts:334-355`）；光栅化 216dpi、45s 超时；每页分别 spawn 光栅化器与 tesseract；语言由 `WORKSTUDIO_PDF_OCR_LANGS` 覆盖，默认 `eng`（`engine.ts:209` 附近）。
4. 都不可用：`ocrAvailable=false`，原因写入 `availability.reason`；`ocr:true` 报 `pdf.ocr-unavailable`。

`resolveOcr` 结果按 `${offline}:${cmd}` 在进程内缓存（`engine.ts:308-314`），`resetOcrCache()` 可清（`engine.ts:23`）。

离线引擎细节（`src/engine/ocr/offline.ts`）：

- `openOfflineOcr`（`offline.ts:90`）一次会话初始化：读 `dist/ocr/pdfium.wasm`（约 4.4MB）、加载 `tesseract-core-lstm.wasm.js`（约 3.8MB）、把 `chi_sim/eng` gz 模型解压写入 wasm FS（原始约 7.7MB）。
- `renderGray`（`offline.ts:35`）：PDFium 灰阶渲染，`RASTER_SCALE = 2.5`、`MAX_PIXELS = 5_000_000`、`MAX_EDGE = 4096`（`offline.ts:11-13`）。
- 识别结果直接走 `ocrPageOf`（`shared/ocr-text.ts:58`），`confidence = MeanTextConf()/100`；`warnings`: `ocr-empty` / `ocr-low-confidence`（<0.55）（`offline.ts:145-160` 附近）。
- **不经过 `gateOcr`**（见 §7 复核结论）。

外部 / 系统路径（`src/engine/ocr/index.ts`）：

- `ocrPage`（`ocr/index.ts:19`）→ `gateOcr(result)`（`src/engine/ocr/policy.ts:22`）；
- 门控阈值：`MIN_CHARS=8`、`MIN_AVG_CONFIDENCE=0.55`、`MIN_LINE_CONFIDENCE=0.3`、`MIN_PAPER_SHARE=0.45`、`MIN_TEXT_COVERAGE=0.004`（`policy.ts:16-20`）；
- 不通过时返回空文本 + `figure` 块 + `ocr-rejected:*` warnings；通过后 `ocrLinesToItems` → `layoutOfItems`（与原生文本层共用版面重建）。

### 2.4 外部命令协议（`src/engine/ocr/types.ts`）

- 进程协议：stdin `{ pdfPath, page, widthPt, heightPt, langs, password? }` → stdout `{ engine?, lines:[{ text, confidence?, box:[x,y,w,h] }], paperShare? }`；退出码非 0 / 超时视为该页失败。
- `box` 归一化 0–1，左下原点。
- 密码只走 stdin；外部命令实现自行决定渲染方式与语言模型。
- 没有 `dpi`、`engineVersion`、`modelVersion`、`configHash` 字段。

---

## 3. 数据模型与结果存储

### 3.1 各类模型

| 类型 | 位置 | 字段与用途 | 坐标 / 置信度 |
| --- | --- | --- | --- |
| `OcrPageData` | `src/editor/ocr-layer.tsx` | `{ entry: PageEntry, words: OcrWord[] }`，`word` 含 `text/rect/spaceAfter` | `rect` 为 PDF 用户空间 `[x1,y1,x2,y2]`（经 `PageGeom` 转换）；**无置信度** |
| `PdfOcrLine` | `vendor/.../shared/ipc.ts:684` | `{ text, confidence, box, chars? }` | `box` 为归一化左下原点；当前 host 固定 `confidence = 1` |
| `OcrPage` | `src/shared/ocr-text.ts:27` | `{ entry, layout, words, rotation }` | `words[].rect` / `layout.blocks[].bbox` PDF 用户空间 |
| `OcrBox` / `OcrPageResult` | `src/engine/ocr/types.ts` | 行级外部协议结果 + 可选 `paperShare` | `box` 归一化左下原点；8 位 0–1 置信度（`confidence?`） |
| `PageEntry` | `src/shared/vendor.ts:31` | `{ text, lower, items[] }`，供搜索 / 标注 / AI 共用 | `items` 项带 PDF 用户空间 `x/y/w/h` |
| `PageLayout` | `src/shared/text-types.ts` | `{ page,width,height,columns,blocks[],source,confidence?,warnings? }` | `bbox` 未旋转未平移 PDF 用户空间 pt（含 CropBox 原点偏移与 UserUnit） |
| `FindHit` | `src/shared/text-types.ts` | 命中文本 / `rects` / `locator` / `source` / `confidence?` / `field?` | 同上 |
| `TextInsertInput` | `vendor/.../shared/ipc.ts:530` | `pageIndex/origin/text/fontSize/color/invisible?/rotate?...` | `origin` PDF 用户空间基线；`invisible` → render mode 3 |

### 3.2 坐标链路

- **Renderer**：`renderPageForOcr` 按显示方向（含 `geom.rot`）渲染 PNG → Tesseract 像素框 → `recognizeImageBase64` 用 `(x,y)=>(x/width, 1-y/height)` 归一化 → `buildOcrPageData` 的 `boxToDisp` + `dispToPdfRect(geom)` → PDF 用户空间。旋转页 / 页面来源偏移通过 `PageGeom`（`viewToPdf`）处理。
- **Engine 离线**：PDFium 渲染位图 → `toPdfPoint` 用 `FPDF_DeviceToPage` 采样建立仿射变换（考虑 CropBox 与固有旋转）→ `ocrPageOf` 输出 PDF 用户空间框；已有裁剪页回归测试（`tests/engine.test.mjs` `offline OCR finds a scan ...`，含 CropBox 测试）。
- **Engine 外部 / 系统路径**：`ocrLinesToItems(gate.lines, widthPt, heightPt)` 直接用 `nx * widthPt`、`ny * heightPt`（`policy.ts:55` 附近），**未加 `page.view` 的 `x1/y1` 原点偏移**；当前裁剪页测试只覆盖离线路径，这一路径的 CropBox 偏移存在未验证缺口（见 audit）。

### 3.3 结果存储现状

- **Renderer**：React state `ocrPages`（`App.tsx:1260`）；文档切换 / 重载清空（`App.tsx:2714-2717`）；无 `localStorage` / `IndexedDB` / 设置持久化（`src/shared/settings.ts` 无 OCR 键；`packages/pdf/src` 内 `localStorage` 仅用于侧栏宽度等 UI 偏好）。
- **Engine**：无 OCR 缓存。现有缓存仅：
  - `bytesCache`（PDF 字节，`src/engine/cache.ts`）；
  - `hashCache`（`engine/index.ts:194`，ref + size:mtime）；
  - `textCache`（**仅非 OCR 全文** `textOf`，ref + size:mtime，LRU 2，`text-client.ts:295-330`）；
  - `resolveOcr` 的引擎可用性解析缓存（进程内）。
- **持久化**：只有用户显式保存副本时，OCR 词框经烘焙变成 PDF 内不可见文本。属于**写回产物**，不是缓存，也不能保证与当前文件 / 模型版本一一对应。
- **插件数据目录**：`PluginScope.dataDir` / `tempDir` 由宿主提供（`node_modules/@work-studio/sdk/dist/scope.d.ts:44-48`），但 **pdf 插件当前完全未使用**（`grep dataDir packages/pdf/src` 为空）。xlsx 插件已有 `scope.dataDir/analysis-cache` 的原子写入 + 版本键 + 配额 LRU 先例（`packages/xlsx/src/engine/analysis/cache.ts`）。
- **设置**：仅 `locale` 与 `view.*`（`packages/pdf/src/shared/settings.ts:35-46`），无 OCR 语言 / 缓存配置；语言通过环境变量或固定 `OCR_LANGUAGES = ['chi_sim','eng']`。

---

## 4. 共享资产、模型与许可边界

`scripts/ocr-assets.mjs` 定义随包资产；`scripts/build.mjs:129-154` 复制：

| 资产 | 来源 | 大小（实测） | 使用方 |
| --- | --- | --- | --- |
| `dist/page/assets/ocr/worker.min.js` | tesseract.js 6.0.1 | 108.6 KB | 页面侧 Web Worker |
| `dist/page/assets/ocr/tesseract-core-lstm.wasm.js` | tesseract.js-core 6.1.2 | 3.8 MB | 页面侧 + 引擎离线（经 `offlineOcrAssets` 读取同一路径） |
| `dist/page/assets/ocr/chi_sim.traineddata.gz` | `@tesseract.js-data/chi_sim` 1.0.0 | 1.6 MB（解压 2.5 MB） | 页面侧 + 引擎离线 |
| `dist/page/assets/ocr/eng.traineddata.gz` | `@tesseract.js-data/eng` 1.0.0 | 2.8 MB（解压 5.2 MB） | 页面侧 + 引擎离线 |
| `dist/ocr/pdfium.wasm` | `@embedpdf/pdfium` 2.15.1 | 4.4 MB | 引擎离线 OCR、`pdf.convert`、文字编辑写回 |
| `dist/ocr/hb-subset.wasm` | harfbuzzjs 0.10.3 | — | 文本 / OCR 写回字体子集 |

- 页面侧 Tesseract.js Worker 初始化参数：`lstmOnly: true`、`corePath`、`langPath`、`gzip: true`、`cacheMethod: 'none'`、`oem: 1`、语言固定 `OCR_LANGUAGES`（`viewer/ocr.ts:73-89`）。
- 引擎离线初始化：`assets.ts` 把同一批资产路径拼为 `dist/ocr/pdfium.wasm` + `dist/page/assets/ocr/*`；无模型版本 / Tesseract 版本写入结果。
- 许可：Tesseract.js / core / 模型（Apache-2.0）、PDFium（BSD-3）、harfbuzzjs（MIT）；声明见 `scripts/ocr-NOTICE.txt`、`scripts/ocr-core-third-party.txt` 与 `dist/ocr/*-LICENSE.txt`。
- **Python Adapter（`scripts/ocr-adapter-tesseract.py`）**：PyMuPDF 光栅化 + 系统 tesseract CLI，文件头明确标注 DEV / LOCAL TEST ONLY（PyMuPDF AGPL，不进商业发布），只能通过 `WORKSTUDIO_PDF_OCR_CMD` 注入；本机 `.cache/ocr/` 是配套开发环境。**不属于发布主链路。**

---

## 5. 测试与验证链路

- 测试命令：`pnpm --filter @workstudio/plugin-pdf test`（先 build engine/shared，再 `node --test tests/*.test.mjs`）。
- 本轮实测：**187 tests / 187 pass / 0 fail，总耗时 58.46s**（本地 Windows，Node 22.23.2）。
- OCR 相关夹具与测试：
  - `tests/fixtures/ocr-acceptance.pdf`（1 页扫描件：「设备编号: TL-410」）；
  - `tests/fixtures/ocr-blurred-acceptance.pdf`（3 页，含可识别与模糊不可识别编号栏）；
  - `tests/engine.test.mjs:236` 离线引擎端到端（`context`→`text`→`find`→裁剪页坐标→文件未被修改）；
  - `tests/engine.test.mjs:277` `mode:"field"` 模糊编号返回 `unrecognized` + 栏名 locator；
  - `tests/engine.test.mjs:304` 外部命令覆盖内置引擎 + 协议断言；
  - `tests/ocr-text.test.mjs`（词框旋转 / 搜索 / 范围上限 20）；
  - `tests/ocr-bake.test.mjs`（行分组 / 坐标 / 字号）；
  - `tests/edit-apply.test.mjs:258`（旧 `ocrTexts` 不可见写回路径，仍被单测覆盖）；
  - `scripts/ocr-smoke.mjs` 端到端冒烟（`--fake` / 真实 / `--engine` / `--pdf`）。
- 本轮实测 OCR 相关测试耗时：离线 1 页端到端 `6126.8ms`；3 页模糊字段检索 `30378.1ms`（详见 `docs/pdf-ocr-performance-audit.md`）。

---

## 6. 未接线 / 遗留代码清单（与真实运行链路区分）

| 文件 / 符号 | 现状与证据 | 说明 |
| --- | --- | --- |
| `vendor/genoffice/apps/pdf/src/main/ocr.ts`（`ocrPagePng`，macOS Vision / Windows OCR helper） | 仅被 `build/pdf/src/main/pdf-main.ts:1714` 引用；本插件构建入口是 `src/engine/{index,text}.ts` + `vite` 页面，**未走 vendor main 入口** | 非当前发布运行链路；是否保留平台适配价值需单独评审 |
| `src/viewer/PdfPage.tsx` | 无活动入口引用；旧本地 viewer 残留（文档已声明旧 viewer 移除） | 含 OCR 文本层挂载 |
| `src/viewer/components/OcrDialog.tsx`、`src/viewer/components/OcrTextLayer.tsx` | 仅被旧 `PdfPage` / 旧 viewer 引用，无活动入口 | 旧 UI 残留 |
| `src/viewer/text-export.ts`（`extractDocument`，支持 `ocrPages`） | 仅被同目录 `viewer/export-image.ts` 引用（旧 viewer 链） | OCR 导出能力当前未接入 GenOffice 页面 |
| `src/viewer/ocr.ts:122 recognizePages` | 无任何调用方（`grep recognizePages` 仅定义处） | 已实现 **pass 级 Worker 复用** 的旧方案，评估复用见 audit |
| `packages/pdf/src/shared/edit/ocr-bake.ts` + `applyPdfEdits({ ocrTexts })`（`shared/edit/edit-apply.ts:1053`） | 仅 `tests/edit-apply.test.mjs:258` 覆盖；生产保存走 `pdf.editTextInserts`（`host.ts:205`） | 旧写回路径；删除前须核对测试 / 类型契约 |
| `src/viewer/genoffice/save-map.ts` 的 `ocrTexts` 字段 | 第 40 行声明、第 142 行 `const ocrTexts = []`、第 516 行条件展开，**全文件没有任何 push** | 无效协议字段；`host.ts:245/259` 仍会在存在时透传 `applyPdfEdits` |

---

## 7. 代码级复核结论（关键判断校验）

1. **页面侧确实是每页新建 Worker**：`recognizeImageBase64`（`viewer/ocr.ts:183`）`try{ worker = await startWorker(...) } ... finally { worker?.terminate() }`；`startWorker` 每次执行 `load` + `loadLanguage` + `initialize`。调用链 `App.tsx:2673 → host.ts:360 → recognizeImageBase64`，无任何复用。
2. **已有 `recognizePages` 做 pass 级复用，但不可直接替换**：它接收 `PDFDocumentProxy + pages + viewRotation + onPage`，内部自己渲染（2.5×，与 `renderPageForOcr` 的 ~2048px 不同）、自己检查原生文本层（任意非空 vs `<8`）、返回 `OcrPage` 而非 `PdfOcrLine[]`；没有 `runAutoOcr` 的 cap / pending / `PageGeom` 支持。可复用其「一次会话、错误时重置 worker、finally 终止」的结构。
3. **页面侧置信度链路断裂**：Tesseract.js 原始输出有 page / block / paragraph / line / word / symbol `confidence` 与 `version`（`node_modules/tesseract.js/src/index.d.ts`；`worker-script/utils/dump.js:80-87` 返回 `confidence` 与 `blocks`）；本项目 `OcrResult` 类型只声明 `text/bbox`（`shared/ocr-text.ts:13`），`ocrPageOf` 丢弃 confidence，`recognizeImageBase64` 固定写 `confidence: 1`（`viewer/ocr.ts:209`），导致 `buildOcrPageData` 的 `line.confidence < 0.3` 过滤实际恒不触发。
4. **Tesseract.js setup 失败降级语义有缺陷**：`startWorker` 抛普通 Error，`recognizeImageBase64` 只把 `OcrSetupError` 映射为 `null`，但 `OcrSetupError` 只定义 / 抛出于 `recognizePages`；因此 setup 失败返回 `[]` 而不是 `null`。`host.ts` 又原样返回 `[]`，`runAutoOcr` 会把 `[]` 当作「本页无文字」继续下一页（最多重试 40 页、每页重建失败 Worker），而不是 `noEngine` 结束。
5. **取消信号未传透页面侧 OCR**：`host.ts:367` 每次 `new AbortController().signal`，`runAutoOcr` 的 `opts.signal` 无法中止在途 `recognizeImageBase64` / Worker job；Stop 只能等当前页（最长 60s 超时）返回后在下一次循环检查生效。
6. **页面侧重复编解码开销**：`renderPageForOcr` 走 `canvas.toDataURL('image/png')` → base64；`host.ts:361-366` `atob` 一次 + `createImageBitmap`（只取尺寸）；`recognizeImageBase64` 再 `atob` 一次转 `Uint8Array` 并转移给 Worker。每页至少两份 PNG 字节与两次 base64 解码。
7. **引擎侧无跨请求缓存**：`text-client.ts` 每次新建 worker_thread（`runWorker:54-94`）；`ocrTask` 的离线 session 只在一个 task 内复用（`text.ts:557` `let session`），`finally` 关闭；`textCache` 只缓存非 OCR `textOf`。实测同一页重复 `pdf.read --ocr text` 两次耗时几乎相同（1716ms vs 1725ms，见 audit）。
8. **引擎离线路径绕过 `gateOcr`**：`offline.ts` 直接 `ocrPageOf` + `MeanTextConf` 警告，不调用 `policy.ts:22 gateOcr`；外部 / 系统路径经 `ocr/ocrPage` 走 `gateOcr`。同一扫描页在随包离线引擎与外部 / 系统引擎下可能得到不同接受 / 拒绝结果与不同置信度粒度。
9. **页面侧与引擎侧扫描页判定不一致**：
   - 页面：`isScannedText` = 非空白字符 `< 8`（`ocr-layer.tsx:169`）；
   - 引擎离线：`entry.text.trim()` 非空即复用文本层（`text.ts:572-574`，仅 1 个字符也会跳过 OCR）；
   - 引擎外部 / 系统：**完全不检查文本层**，目标页直接 OCR；
   - `context.textLayer` 探针：前 5 页累计非空白字符 ≥ 8 即 `present`（`text.ts:528-548`）。
10. **两套栈的引擎版本 / 模型版本未记录**：页面 `OcrImageLine` 无 version；`OcrResult` 未含 `version`（原始有）；引擎离线 `TessApi` 未声明 / 读取 `Version()`；外部协议无 version 字段；系统 CLI 未记录 `tesseract --version`。当前结果没有可校验的引擎 / 模型指纹。
11. **写回路径确认**：页面真实路径为 `buildOcrBakeInserts`（vendor renderer `ocr-bake.ts:100`）→ `textInserts` → `pdf.editTextInserts` → `applyTextInserts`（pdfium + `render mode 3` + hb-subset）；`shared/edit/ocr-bake.ts` / `ocrTexts` 的 pdf-lib 路径只有单测覆盖且 `save-map` 从未填充。
12. **Python adapter 不是发布链路**：只在 `WORKSTUDIO_PDF_OCR_CMD` 显式配置时作为引擎外部命令运行；页面侧完全不读取该环境变量，固定使用随包 Tesseract.js。
13. **存储设施现状**：`scope.dataDir` / `tempDir` 在 pdf 插件内零使用；跨入口持久化缓存需要新增（可参考 xlsx `AnalysisCache`）；`search` 插件不触发 OCR，只投影 `resources.read` 的文本层（`packages/search/README.md:54,90,101`；`resource.ts:158-167`）。
14. **`pdf.convert` 不调用 OCR**：`src/engine/convert.ts` 只做 pdfium 抽取 + 版面重建，扫描页由 `pdf2docx` 标 `scannedDocument` / warnings，未接 OCR。

---

## 8. 关键代码位置索引

| 主题 | 位置 |
| --- | --- |
| 页面 OCR 编排 | `packages/pdf/src/editor/App.tsx:2648`（`startOcrPass`）、`:1260`（`ocrPages`）、`:1331`（`ocrBakeInserts`）、`:9484`（手动按钮） |
| 页面 OCR 层 | `packages/pdf/src/editor/ocr-layer.tsx:131`（`buildOcrPageData`）、`:169`（`isScannedText`）、`:174`（`renderPageForOcr`）、`:199`（cap=40）、`:224`（`runAutoOcr`）、`:308`（`OcrTextLayer`） |
| 页面 OCR Worker | `packages/pdf/src/viewer/ocr.ts:73`（`startWorker`）、`:122`（旧的 `recognizePages`）、`:183`（`recognizeImageBase64`） |
| 页面宿主映射 | `packages/pdf/src/viewer/genoffice/host.ts:360`（`ocrPage`）、`:205-224`（`editTextInserts`） |
| 页面保存映射 | `packages/pdf/src/viewer/genoffice/save-map.ts:40/142/516`（未使用的 `ocrTexts`） |
| 烘焙算法 | `vendor/genoffice/apps/pdf/src/renderer/ocr-bake.ts:100`（`buildOcrBakeInserts`） |
| 写回内容流 | `vendor/genoffice/apps/pdf/src/main/text-edit.ts`（`invisible` → render mode 3，约 `:2891-2897`） |
| 引擎命令面 | `packages/pdf/src/engine/index.ts:229`（`readPdf`）、`:603`（`pdf.read` 定义）、`:817`（`pdf.editTextInserts`）、`:960`（lifecycle） |
| 引擎任务执行 | `packages/pdf/src/engine/text.ts:553`（`ocrTask`）、`:442`（`findInEntry`）、`:528`（`probeTextLayer`）、`:797`（worker 入口） |
| 引擎 Worker 客户端 | `packages/pdf/src/engine/text-client.ts:54`（`runWorker`）、`:191/215/231`（OCR 客户端）、`:295`（`textCache`） |
| 引擎解析 / 门控 | `packages/pdf/src/engine/ocr/engine.ts:308`（`resolveOcr`）、`policy.ts:22`（`gateOcr`）、`ocr/index.ts:19`（`ocrPage`） |
| 离线引擎 | `packages/pdf/src/engine/ocr/offline.ts:90`（`openOfflineOcr`）、`:35`（`renderGray`）、`assets.ts:15`（`hasOfflineOcr`） |
| 共享 OCR 结构 | `packages/pdf/src/shared/ocr-text.ts:4/27/58`、`shared/ocr-bake.ts`、`shared/text-types.ts` |
| 共享资产脚本 | `packages/pdf/scripts/ocr-assets.mjs`、`scripts/build.mjs:129-154`、`scripts/ocr-smoke.mjs`、`scripts/ocr-adapter-tesseract.py` |
| 测试 | `packages/pdf/tests/engine.test.mjs:236/277/304`、`ocr-text.test.mjs`、`ocr-bake.test.mjs`、`edit-apply.test.mjs:258` |

---

## 9. 本轮未做的事 / 边界

- 未修改任何生产代码与资产配置；
- 未删除未接线模块（需在后续工单中按引用 / 测试 / 类型契约单独确认）；
- 未新增依赖，未引入 SQLite / 新存储；
- 未改变 OCR 行为、阈值或对外协议；
- 未将 Python Adapter 接入发布链路；
- 未决定两套执行引擎是否合并；
- 未提交 Git；三份文档等待评审后进入实现阶段。

---

## 10. 后续执行更新（2026-12-30）

本清单为 OCR-004 ~ OCR-007 实施前的现状快照；后续已完成统一协议、Worker Session、Result Store、后台 Job、设置化 DPI/预处理、旧实现清理与桌面宿主验收：

- 旧 viewer OCR / `ocrTexts` 写回 / 旧 `kind:'ocr'` worker 路径已清理（QA-03、FU-05），详见 `docs/pdf-ocr-qa-03-legacy-report.md` 与 `docs/pdf-ocr-followup-report.md`；
- 当前架构与状态以 `docs/pdf-ocr-architecture-design.md`、`docs/pdf-ocr-followup-report.md`、`docs/pdf-ocr-qa-01-desktop-report.md`、`docs/pdf-ocr-quality-benchmark.md` 为准；
- 原第 6/7 节的未接线与缺陷条目保留作历史基线，不再代表当前代码状态。
