# PDF OCR 性能与质量基线审计

> 对应工单：OCR-001（架构清理与完整基线）
> 分支：`feat/pdf-ocr-performance`，基线 `main @ 5c586fb`
> 配套：现状见 [`pdf-ocr-inventory.md`](./pdf-ocr-inventory.md)；演进设计见 [`pdf-ocr-architecture-design.md`](./pdf-ocr-architecture-design.md)
> 本轮只做审计与设计，未修改生产代码、未新增依赖、未改变 OCR 行为、未提交 Git。

---

## 0. 审计环境与方法

- 环境：本地 Windows 桌面开发机；Node `v22.23.2`；仓库依赖版本按 `packages/pdf/package.json`（Tesseract.js `6.0.1`、`tesseract.js-core` `6.1.2`、`@tesseract.js-data/*` `1.0.0`、`@embedpdf/pdfium` `2.15.1`、`pdfjs-dist` `6.2.108`）。
- 方法：
  1. 静态走查真实入口（`src/page/main.ts` → GenOffice fork；`src/engine/index.ts` / `text.ts` / `text-client.ts` / `ocr/*`）；
  2. 运行现有测试并记录耗时（`pnpm --filter @workstudio/plugin-pdf test`、`node --test packages/pdf/tests/engine.test.mjs`、`node --test .../ocr-text.test.mjs packages/pdf/tests/ocr-bake.test.mjs`、`node packages/pdf/scripts/ocr-smoke.mjs --fake`）；
  3. 定向微基准（临时脚本，不进入仓库）：
     - **Tesseract.js 基线**：在 Node 下用与页面相同的 `tesseract.js 6.0.1` + `tesseract-core-lstm.wasm.js` + `chi_sim/eng` gz 模型，对 `tests/fixtures/ocr-acceptance.pdf` 渲染出的 `2000×1000 PNG` 做一次 Worker 初始化 + 两次连续 `recognize({blocks:true, text:true})`，测量初始化 / 首识别 / 稳定识别 / 终止耗时，并检查原始输出置信度字段；
     - **Engine 基线**：`dist/engine.js` 在进程内 `activate` 后，用同一 fixture 测 `context`、两次相同 `pdf.read {ocr:true, what:'text', page:1}`、一次 `blocks`、`ocr-blurred-acceptance.pdf` 的 1 页与 3 页 `mode:"field"` 检索耗时。
- 说明与限制：
  - Node 下 Tesseract.js 走 Node worker，与 Chromium Web Worker 的绝对耗时会有差异，但「初始化 vs 单页识别」的数量级和比例可作工程参考；页面侧结论以代码路径（每页新建 Worker）为主要证据，耗时数字为辅助证据。
  - 未做真实 100～500 页文档的端到端跑测；文中的 100 页推算由上述单页数据线性外推，标注为**估算**。

---

## 1. 基线数据

### 1.1 测试基线

| 项目 | 结果 |
| --- | --- |
| `pnpm --filter @workstudio/plugin-pdf test` | **187 tests / 187 pass / 0 fail / 0 skipped**，总耗时 **58463 ms（约 58.5s）** |
| `engine.test.mjs` · 离线 OCR 1 页端到端（`offline OCR finds a scan ...`） | **6126.8 ms**（含 `context` + `text` + `find` + 裁剪页 `find` + `open`，多次 OCR 请求） |
| `engine.test.mjs` · 3 页模糊编号字段（`OCR field search keeps a highlight ...`） | **30378.1 ms**（对同一 3 页文档执行两次 OCR 检索：`mode:"field"` 与普通查询；每次请求重新初始化 worker + 离线会话） |
| `engine.test.mjs` · 外部 fake 命令覆盖内置引擎 | 1809.3 ms |
| `ocr-smoke.mjs --fake` | 约 3.48s（进程启动 + 引擎导入 + fake OCR 协议链路） |

### 1.2 Tesseract.js 页面侧微基准（本机 Node worker）

输入：`ocr-acceptance.pdf` 第 1 页，2.5× 渲染 → `2000×1000` PNG；语言 `chi_sim + eng`；`oem=1`、`lstmOnly`、`gzip`、`cacheMethod:'none'`。

| 指标 | 实测 |
| --- | --- |
| Worker 创建 + core 加载 + 双语言模型加载 + 初始化 | **989 ms** |
| 首次 `recognize`（同一 Worker） | **705 ms** |
| 第二次 `recognize`（同一 Worker） | **502 ms** |
| `worker.terminate()` | < 1 ms（记录为 0） |
| 原始 `Page.confidence` | 90（Tesseract 0–100 标度） |
| 原始 `Page.version` | `5.1.0-284-g9c08` |
| 行级 / 词级置信度是否存在 | 是；样本词 confidence 76～96，且存在 `lines[].confidence` |
| 两次识别文本一致性 | 一致 |

**直接结论**：一次 Worker 初始化约等于 1.5～2 页稳定识别耗时。当前页面路径每页都付一次初始化，单页成本 ≈ `989 + 502~705 ≈ 1490~1690 ms`；复用后单页边际成本 ≈ `500~700 ms`。

> 估算（非实测，仅供量级判断）：100 页扫描件当前 ≈ 150～170s；Worker 复用后 ≈ 1s + 100×0.5～0.7s ≈ 51～71s，约 2.3～3× 改善。40 页自动 pass 当前 ≈ 60～68s，复用后 ≈ 21～29s。真实浏览器耗时需在 OCR-002 中用页面实测验证。

### 1.3 Engine 微基准

| 调用 | 耗时 | 说明 |
| --- | --- | --- |
| `import dist/engine.js` | 266 ms | 插件激活基线，不触发 OCR 模型加载 |
| `pdf.read context`（1 页 fixture） | 496 ms | 元数据 + 文本层探针 + OCR 可用性 |
| `pdf.read text page:1 ocr:true` 第 1 次 | **1716 ms** | 新 `worker_thread` + PDF.js 加载 + `openOfflineOcr`（pdfium/core/模型）+ 渲染 + 识别 |
| 同上第 2 次（相同页面 / 相同参数） | **1725 ms** | 与第 1 次几乎相同 → **确认无任何跨请求缓存** |
| `pdf.read blocks page:1 ocr:true` | 1279 ms | 又一次完整初始化 + 版面重建 |
| `blurred fixture find page:1 mode:"field"` | **1983 ms** | 单页请求（含一次完整初始化） |
| `blurred fixture find fromPage:1 limit:20 mode:"field"` | **4082 ms** | 同一次请求内 3 页；边际约 `(4082-1983)/2 ≈ 1050 ms/页`，截距约 `~930 ms/请求` |

**直接结论**：

- 引擎侧一次 OCR 请求的固定初始化成本约 **0.9～1.0s**，单页边际识别约 **1.0～1.05s**（模糊页较慢；清晰页约 0.3～0.8s）。
- 同一文档、同一页在连续两次命令中重新支付全部初始化 + 识别成本（1716ms/1725ms）。
- 一个 3 页字段测试要跑两次 OCR 命令，就出现 30s 级测试耗时，主要来自重复初始化与 3 页模糊识别。
- 现有 `text.js` worker 每次启动也会重新加载 PDF.js 模块、打印/OCR 相关 chunk。

### 1.4 资产体积（影响加载 / 初始化的直接成本）

| 资产 | 大小 |
| --- | --- |
| `tesseract.js/dist/worker.min.js` | 108.6 KB |
| `tesseract-core-lstm.wasm.js` | 3.8 MB |
| `chi_sim.traineddata.gz` | 1.6 MB（解压后 2.47 MB） |
| `eng.traineddata.gz` | 2.8 MB（解压后 5.20 MB） |
| `pdfium.wasm`（`dist/ocr`） | 4.4 MB |
| `hb-subset.wasm` | 随引擎产物（文本写回用） |

每次页面 Worker 初始化都会加载 3.8MB core + 解压 7.67MB 模型到 wasm FS；`cacheMethod: 'none'` 明确关闭 Tesseract.js 的语言缓存；每次引擎离线 session 初始化会加载 4.4MB pdfium wasm + 3.8MB core + 解压 7.67MB 模型。

---

## 2. A. Renderer Worker 生命周期审计

### A1. 每页新建 / 销毁 Worker（高优先级，证据确凿）

调用链：`runAutoOcr` → `opts.ocrPage(png)`（`editor/App.tsx:2673`）→ `window.pdfApi.ocrPage`（`viewer/genoffice/host.ts:360`）→ `recognizeImageBase64`（`viewer/ocr.ts:183`）。

```ts
// viewer/ocr.ts:192-218（节选）
let worker: Worker | undefined
try {
  worker = await startWorker(signal)     // load + loadLanguage + initialize
  const response = await workerJob(worker, 'recognize', ...)
  ...
} finally {
  worker?.terminate()
}
```

- `startWorker`（`viewer/ocr.ts:73`）每次都执行：`new Worker(worker.min.js)` → `load(corePath..., lstmOnly)` → `loadLanguage(['chi_sim','eng'], gzip, cacheMethod:'none')` → `initialize(oem:1)`。
- `runAutoOcr` 对扫描页是**顺序**调用 `ocrPage`，因此 worker 无法在页间复用；每个扫描页都重复 core + 模型初始化。
- 页面侧自动 pass 的 40 页上限（`ocr-layer.tsx:199`）只限制页数，不减少单页成本。

**根因**：`PdfAiDeps.ocrPage(png)` 是「单图函数」形状；宿主层为了无状态，把 Worker 创建/销毁放进了每次调用。旧实现 `recognizePages` 已经证明 pass 级复用是可行的，但未被接入。

### A2. 重复栅格化 / base64 / 位图拷贝开销

每页当前存在以下多余工作：

1. `renderPageForOcr`（`ocr-layer.tsx:174-196`）用 `canvas.toDataURL('image/png').split(',')[1]` 生成 PNG base64（PNG 编码 + base64 膨胀 ~33%）；
2. `host.ts:361-366` 把 base64 `atob` 成 `Uint8Array`，再 `createImageBitmap(new Blob(...))`，**只为了读取 `bitmap.width/height`**，然后 `bitmap.close()`；
3. `recognizeImageBase64`（`viewer/ocr.ts:189-191`）再 `atob` 同一个 base64 一次，生成第二份 `Uint8Array` 并 transfer 给 Worker；
4. `renderPageForOcr` 未在结束后显式清零 canvas（依赖 GC）；也未接受 `AbortSignal` 取消渲染；渲染参数未设置 `annotationMode` / `background`（默认）。

单页至少两次 PNG 字节拷贝 + 两次 base64 解码 + 一次额外 ImageBitmap 分配；对大尺寸页面是可见的 CPU/内存开销，但不是首要矛盾（Worker 初始化更大）。

### A3. 取消 / 超时 / 异常路径

| 问题 | 证据 | 影响 |
| --- | --- | --- |
| 取消信号被丢弃 | `host.ts:367` 每次 `new AbortController().signal`；`runAutoOcr` 的 `opts.signal` 未传入 | 用户点 Stop 后，当前页 OCR 仍跑完（最长到 `OCR_TIMEOUT = 60s`），`runAutoOcr` 在 `await opts.ocrPage(png)` 之后才检查 `signal.aborted`（`ocr-layer.tsx:286-290` 附近） |
| setup 失败误判为「空页」 | `recognizeImageBase64` 只在 `error instanceof OcrSetupError` 时返回 `null`，但 `OcrSetupError` 仅在 `recognizePages` 内定义/抛出；`startWorker` 抛普通 Error → 被 catch 后 `return []`（`viewer/ocr.ts:211-216`）。`host.ts` 原样返回 `[]`；`runAutoOcr` 对 `lines = []` 走 `buildOcrPageData` → `null` → `attempted++` 继续下一页（`ocr-layer.tsx:289-301`） | 资源缺失 / Worker 启动失败时不会以 `noEngine` 结束，而是对每个扫描页重复尝试创建 Worker（自动 pass 最多 40 次），白耗时间 |
| 超时后 worker 状态 | `workerJob` 超时只清理监听并 reject，不直接 terminate；由调用方 `finally` 终止 | `recognizeImageBase64` 有 `finally` 终止，正常；未来若改成持久 Worker，必须在超时 / 失败时显式重建 Worker，否则超时任务可能污染后续请求 |
| 原生文本页重复检查 | 页面侧 `runAutoOcr` 已用搜索索引筛过扫描页；旧 `recognizePages` 内还会再 `getTextContent` 一次 | 旧实现迁移时需避免重复抽文本 |

### A4. 置信度链路断裂（质量问题，同时影响过滤性能）

- Tesseract.js 原始结果确实带：`Page.confidence`、`Block.confidence`、`Paragraph.confidence`、`Line.confidence`、`Word.confidence`、`Symbol.confidence`，以及 `Page.version`、`oem`、`psm`（`node_modules/tesseract.js/src/index.d.ts:143-226`；`worker-script/utils/dump.js:80-87` 在 `output.blocks` 时返回 `api.GetJSONText().blocks` 并把 `confidence`、`version` 放入 Page）。
- 本机实测该链路真实带值：Page 90；词样本 96/93/91/76…；存在 `line.confidence`；`version=5.1.0-284-g9c08`。
- 但本项目模型把它丢掉了：
  - `OcrResult`（`src/shared/ocr-text.ts:13-17`）只声明 `words: { text, bbox }`；
  - `ocrPageOf`（`shared/ocr-text.ts:58`）只读取 `word.text` / `word.bbox`，不读行/词 confidence 与 version；
  - `recognizeImageBase64` 返回 `confidence: 1`（`viewer/ocr.ts:209`）；
  - `buildOcrPageData` 的 `if (line.confidence < MIN_LINE_CONFIDENCE) continue`（`ocr-layer.tsx:134`）因此永不生效；
  - `PdfOcrLine.chars` 也没有 confidence 字段。
- 结果：页面侧无法区分 76 分与 96 分识别，也无法把页面置信度传回助手 / 缓存 / 校验；质量门控与「人工核对」策略只在引擎侧部分存在。

### A5. 旧 `recognizePages` 复核（恢复旧实现 vs 新 Worker Manager）

旧实现（`viewer/ocr.ts:122-170`）实际具备：

- 一次 `recognizePages` pass 内懒启动一个 Worker，跨页复用；
- 页间先 `getTextContent`，有文本则 `native` 跳过；
- 渲染使用 `RASTER_SCALE = 2.5`、`MAX_OCR_PIXELS = 5_000_000`、`MAX_OCR_EDGE = 4096`，带 `AnnotationMode.DISABLE`、白底、`AbortSignal` 可取消渲染；
- 识别时 `output: { text: true, blocks: true }`；
- 任意页识别异常时 `worker.terminate(); worker = undefined; outcome = 'failed'`，下一页自动重建；
- 最终 `finally { worker?.terminate() }`；
- 但：无置信度（同样走 `ocrPageOf`），setup 失败抛 `OcrSetupError` 由外层处理；输入是 `PDFDocumentProxy` + `viewRotation`，自己渲染，与当前 fork `runAutoOcr` 的 `renderPageForOcr`（~2048px 显示方向）和 `PageGeom` 坐标不同；返回 `OcrPage` 而非 `PdfOcrLine[]`；不支持 cap / pending / 手动无限模式；`recognizePages` 当前无调用方。

方案对比：

| 维度 | 方案 A：直接恢复 `recognizePages` | 方案 B：抽取 pass 级 OCR Session + host 会话管理 |
| --- | --- | --- |
| 改动范围 | 需要把 App/fork 的自动 OCR 改走旧 viewer 文档对象与渲染参数，或重写适配层 | 保留 `runAutoOcr` / `PageGeom` / cap / pending，只把「Worker 创建与识别调用」下沉为可复用 session；`host.ts` 暴露 `begin/recognize/dispose` 或缓存一个空闲 Worker 管理器；旧 `recognizePages` 改为薄适配器或后续清理 |
| 行为一致性 | 渲染分辨率（2.5× vs ~2048px）、文本层判定（任意非空 vs `<8`）、旋转坐标路径不同，回归风险高 | 渲染 / 分类现状不变，仅改变 Worker 生命周期，风险低 |
| 取消 / 超时 | 旧实现有渲染取消，但无当前 host 的 signal 透传问题（因为直接调用） | 需新增 signal 透传到 host → Worker job，属于明确可测改动 |
| setup 失败语义 | 旧实现正确抛 `OcrSetupError`，但需要映射到新 `runAutoOcr` 的 `noEngine` | 顺带修复 `recognizeImageBase64` 失败返回 `[]` 的缺陷，统一返回 `null` |
| 长期能力 | 仍缺置信度、引擎版本、缓存接入；需二次改造 | session 可作为后续置信度、版本、缓存、并发的统一挂点 |
| 风险 | 中～高（多处行为漂移） | 低～中（新增 session 生命周期与空闲回收需测试） |

**建议**：选 **方案 B**，但复用旧实现已经验证过的结构（懒启动、错误重建、finally 释放、`OcrSetupError` 语义），不要整段照搬旧函数的渲染与坐标。最小实现路径：

1. 在 `viewer/ocr.ts` 抽出 `OcrWorkerSession { recognize(bytes, signal), dispose() }`（内部仍是现有 `workerJob` 协议）；
2. `host.ts` 维护会话（默认按文档 / pass 复用；可选空闲超时自动 terminate；`dispose` 在文档切换 / 页面卸载时调用）；
3. fork 的 `App.tsx` / `ocr-layer.tsx` 把 `runAutoOcr` 的 `ocrPage` 回调换成 session 的 `recognize`，并把 `AbortSignal` 传下去；
4. 保留 `recognizeImageBase64` 作为兼容薄包装（内部创建一次性 session）或删除前确认无调用；
5. 修复 setup 失败返回 `null`（让 `runAutoOcr` 以 `noEngine` 结束，不再 40 次重试）。

### A6. 资源泄漏评估

- 现状（每页一次性 Worker）：正常 / 异常 / 取消都会走 `finally { worker?.terminate() }`，不存在跨页累积 Worker；但失败 setup 场景会重复创建失败 Worker 直到 pass 上限。
- 旧 `recognizePages`：正常 / 失败 / 取消都在 `finally` 终止；异常页会主动终止并置空，下一页重建，未发现逻辑泄漏。
- 若改为持久 Worker：**必须**补三点，否则会引入泄漏或脏状态——① 空闲超时 `terminate`（建议 30～60s 或随文档关闭立即释放）；② 超时 / Worker error 后强制销毁并重建；③ 页面卸载 / 插件 deactivate 兜底清理。

---

## 3. B. Engine Worker / 进程生命周期审计

### B1. 每请求新建 `worker_thread`

- `text-client.ts:54-94`：`new Worker(new URL('./text.js', import.meta.url), { workerData: { task } })`，收到一条消息或超时 / 错误立即 `worker.terminate()`。
- 所有 OCR 请求（`ocrTextOf` / `ocrLayoutOf` / `ocrFindInPdf`）都走这条路径；OCR deadline = `30s + 5s × maxPages`（`text-client.ts:55`）。
- 每次新 worker 都要重新加载 `text.js`（PDF.js legacy build + layout + vendor 搜索 + OCR 模块），不能复用 PDF.js document / 模块实例 / 引擎 session。
- 非 OCR 的 `textOf` 有进程内 `textCache`（`text-client.ts:295`，key=`size:mtime`，LRU 2），但 **OCR 分支没有缓存**。

### B2. 离线引擎 session 仅在单 task 内复用

`text.ts:553-581`：

```ts
const bytes = useOffline ? await readFile(task.path) : undefined
let session
const readPage = async (doc, pageNo) => {
  ...
  session ??= await openOfflineOcr(dist, bytes, task.password)
  return session.recognize(pageNo, width, height)
}
...
} finally { session?.close() }
```

- 一个 `ocrTask` 内多页共享一次 `openOfflineOcr`（好）；
- 但不同请求（例如 `pdf.read find` 的相邻页窗、页面与助手先后识别同一文档）完全不复用：重新读整个 PDF 字节、重建 PDF.js 文档、重建 pdfium wasm 实例、重新加载 tesseract core、重新解压模型；
- 本机实测同一页 `text` 两次 1716ms / 1725ms 验证了这一点；
- `openOfflineOcr` 同时把整个 PDF 字节复制进 wasm heap（`offline.ts:104-118`），大文档（100～500 页）请求开销更高；且每个请求只覆盖一个 20 页或更小页窗。

### B3. 外部命令路径

- `externalEngine.recognize`（`engine/ocr/engine.ts:111-131`）每页 `spawn` 一次 `WORKSTUDIO_PDF_OCR_CMD`，stdin 写入 JSON、stdout 读回；
- 超时 30s / 输出上限 16MB（`engine.ts:12-13`）；单页失败 → 该页失败；
- 开发用 `ocr-adapter-tesseract.py` 在此之上还有：每页 `pymupdf.open` 重读 PDF、`Matrix(3,3)` 216dpi 渲染、`subprocess.run(tesseract.exe ... tsv)` 启动系统 tesseract（timeout 120s）。作为本地测试链路可接受，但不能作为商业性能基准；
- 该路径**不跳过已有文本层的页**（`text.ts:565-567` 直接调用 `ocrPage`），并且没有引擎版本 / DPI / 渲染参数回传。

### B4. 系统 CLI 路径

- `tesseractEngine.recognize`（`engine/ocr/engine.ts:249` 起）每页：
  1. `rasterize` 依次尝试 `pdftoppm` / `mutool` / `gs`（每次 45s 超时），输出 216dpi PNG 到临时目录；
  2. `tesseract <img> stdout -l <langs> --psm 3 tsv`（30s 超时）；失败时若 langs≠eng 再退回 `eng` 重试；
  3. 解析 TSV 词框并按行列合并。
- 每页至少 2 个进程 spawn（光栅化器 + tesseract），临时目录创建 / 清理；多页请求串行叠加。
- `resolveOcr` 首次会对 `tesseract` 和 `pdftoppm` / `mutool` / `gs` 各做一次 `spawnSync(command, ['--version'], { timeout: 1500 })`（`commandExists`），结果进程内缓存；每次插件进程重启会再付一次探测成本（若系统命令不存在，spawnSync 直到 ENOENT，通常很快；若命令存在但挂起，最多每个 1.5s）。
- 同样**不检查已有文本层**。

### B5. 页面分类 / 文本层保护在三条后端间不一致

| 路径 | 是否检查已有文本层 | 判定规则 | 后果 |
| --- | --- | --- | --- |
| 页面侧自动 OCR | 是（整份搜索索引逐页） | `isScannedText`: 非空白字符 `< 8`（`ocr-layer.tsx:169`） | 页面上仅有 1～7 个字符（如页码）仍会 OCR |
| 引擎离线（随包 wasm） | 是（每页 `getTextContent`） | `entry.text.trim()` 非空即用文本层（`text.ts:572-574`） | 只有 1 个字符的页会被跳过 OCR，与页面侧不一致 |
| 引擎外部命令 / 系统 CLI | **否** | 无 | 对已有文本层的页也强制 OCR，浪费且可能用识别结果替代原文 |
| `pdf.read context` 的 `textLayer` | 前 5 页累计 | 非空白字符累计 ≥ `MIN_TEXT_CHARS=8` 即 `present`（`text.ts:528-548`） | 是文件级探针，不是逐页分类；与上述逐页规则也不等价 |

附加问题：`text.ts:572` 命中文本层时返回 `confidence: undefined`、`warnings: []`，而其他页是 OCR 结果；下游 `ocrTask` 把它们统一按 `source: 'ocr'` 聚合（`text.ts:676`），来源标记也不精确。混合页（既有文字又有大面积扫描图）当前没有区域级处理，只是按整页文本长度决定整页是否 OCR。

### B6. 质量门控与置信度在三条后端间不一致

| 路径 | 行级置信度 | 页面置信度 | 门控 |
| --- | --- | --- | --- |
| 页面 Tesseract.js | 原始有，**被丢弃**（host 固定 1） | 原始有，被丢弃 | `MIN_LINE_CONFIDENCE=0.3` 因恒为 1 失效 |
| 引擎离线 tesseract-wasm | 原始 Tesseract JSON 有，`ocrPageOf` 丢弃 | `MeanTextConf()/100` | **绕过 `gateOcr`**；仅 `ocr-empty` / `<0.55` 的 `ocr-low-confidence` 警告，仍保留结果 |
| 引擎外部命令 | 协议可选 `confidence` | 按行文本长度加权 | `gateOcr`：过滤行 <0.3；字数 <8、平均 <0.55、paperShare<0.45、coverage<0.004 → `ocr-rejected:*` 返回空 |
| 引擎系统 CLI | TSV 词级 confidence → 行加权 | 同样加权 | 同外部命令 |

- 引擎 `ocrTask` 对 `layout` 的页面总置信度按**页数等权平均**（`confidenceWeight += 1`），不是按文本量加权；`find` 命中置信度是**整页置信度**，不是命中词/行的置信度（`text.ts:631-642`）。
- 引擎离线路径未捕获 Tesseract 版本（`TessApi` 未声明/调用 `Version()`），外部协议也没有 version 字段；页面侧虽有原始 `data.version` 但未传出。

### B7. 外部 / 系统路径的坐标偏移缺口（未被测试覆盖）

- 离线路径：`toPdfPoint` 通过 `FPDF_DeviceToPage` 采样，考虑 CropBox 与固有旋转（`offline.ts:72-89`）；`tests/engine.test.mjs` 的裁剪页断言只走离线引擎。
- 非离线路径：`ocrPage` 传入的是 `width = x2-x1`、`height = y2-y1`，`ocrLinesToItems` 生成 `x = nx * width`、`y = ny * height`（`policy.ts:55` 起），**没有加 `page.view` 的 `x1/y1` 偏移**。对 CropBox 原点非 `(0,0)` 的页面，外部 / 系统路径的框会整体偏移。当前无对应测试。

### B8. 缓存缺失导致的重复成本汇总

- 页面侧：`ocrPages` 关闭 / 重载即失；同一文档再次打开重新 OCR；
- 引擎侧：同一页重复 `pdf.read --ocr` 全部重算（实测 1716/1725ms）；
- 跨入口：用户先看过后助手再查，或助手先查后用户打开，均重复 OCR；
- 搜索插件：`resources.read {searchIndex:true}` 只投影原生文本层（`engine/resource.ts:158-167`），不查 OCR 结果，也不触发 OCR；
- 保存烘焙只在用户保存副本后把 OCR 文本写进 PDF，不能当作跨入口缓存或中间态缓存（原始文件未保存时不存在该文本层）。

---

## 4. C. 预算 / 超时 / 限制现状表

| 约束 | 位置 | 当前值 | 备注 |
| --- | --- | --- | --- |
| 页面自动 OCR 单 pass 页数 | `AUTO_OCR_PAGE_CAP`（`editor/ocr-layer.tsx:199`） | 40 | 可 Stop / 继续（pending）；手动「识别文字」不设上限 |
| 页面 Worker 识别超时 | `viewer/ocr.ts:9` | 60s | 取消信号当前未透传 |
| 页面渲染 DPI / 像素 | `renderPageForOcr`（`ocr-layer.tsx:174`） | 长边 ~2048px；scale 1.5～4 | 与旧 `recognizePages`（2.5×，≤5M px / ≤4096 边）不一致 |
| 引擎 OCR 查找页窗 | `index.ts:312-340` | 必须 `page` 或 `fromPage`；≤20 页 | 无页窗时报 `pdf.ocr-budget` |
| 引擎 OCR 版面页窗 | `index.ts:284-309` | 默认 5、最大 20 页 | `blocks/tables` |
| 引擎 OCR text | `index.ts:262-281` | 单页 | `targets.length !== 1` 报错 |
| 引擎外部命令超时 / 输出 | `engine/ocr/engine.ts:12-13` | 30s / 16MB | 每页一次 spawn |
| 系统光栅化超时 | `engine/ocr/engine.ts:180` 附近 | 45s | 每次尝试一种工具 |
| 引擎 text worker deadline | `text-client.ts:55` | OCR `30s + 5s × maxPages`；普通 20s | 每请求新建 worker |
| 离线渲染上限 | `ocr/offline.ts:11-13` | 2.5×；≤5M px；≤4096 边 | 灰阶 |
| 共享 `MAX_OCR_PAGES = 20` | `shared/ocr-text.ts:4` | 20 | `parseOcrRange` 使用；旧 viewer 对话框/工具路径；当前生成了 `ocr-budget` 的语义相近硬编码 |
| Python adapter | `scripts/ocr-adapter-tesseract.py` | 3× 渲染；tesseract timeout 120s | DEV / LOCAL TEST ONLY |

---

## 5. D. 置信度全链路审计

### 5.1 原始可得数据（Tesseract.js 6.0.1 实测）

- `Page`：`blocks`、`confidence`（0–100）、`oem`、`psm`、`version`、`text`；
- `Block` / `Paragraph` / `Line` / `Word` / `Symbol`：均带 `confidence` 与 `bbox`；
- 本机实测：Page 90、词 76～96、行置信度存在、版本 `5.1.0-284-g9c08`；
- 这些字段在 `output.blocks: true` 时随 `GetJSONText()` 返回（`worker-script/utils/dump.js:80-87`），但项目类型 `OcrResult` 未声明，`ocrPageOf` 未读取。

### 5.2 各阶段保留情况

| 阶段 | 位置 | 保留内容 | 丢失内容 |
| --- | --- | --- | --- |
| Tesseract.js 原始输出 | `viewer/ocr.ts` `workerJob('recognize')` | Page blocks / words / bbox / text | 类型上被截断为 `OcrResult`（无 confidence/version/line 结构） |
| 转 `OcrPage` | `shared/ocr-text.ts:58 ocrPageOf` | text / bbox / word separator / rotation | 行/词/块/页 confidence、Tesseract version |
| 转 `PdfOcrLine` | `viewer/ocr.ts:203-211` | text / box / chars | `confidence` 硬编码 `1` |
| 页面消费 | `editor/ocr-layer.tsx:131 buildOcrPageData` | `OcrPageData`（entry + words） | 任何置信度、引擎 / 模型版本；`MIN_LINE_CONFIDENCE` 形同虚设 |
| 保存烘焙 | `vendor/renderer/ocr-bake.ts` → `pdf.editTextInserts` | 可见文本行 + 不可见标记 | 不写置信度 / 版本元数据 |
| 引擎离线 | `engine/ocr/offline.ts` | `MeanTextConf()/100` 页面置信度；warnings `ocr-empty` / `<0.55` | 行 / 词级 confidence（`ocrPageOf` 丢弃）、Tesseract version |
| 引擎外部命令 | `engine/ocr/engine.ts:111` + `policy.ts:22` | 行级 `confidence?`、`paperShare?`、engine 字符串 | 无 version / dpi / 渲染参数；无固定要求哪些 backend 必须报告 confidence |
| 引擎系统 CLI | `engine/ocr/engine.ts:249` + `policy.ts:22` | TSV 词级 confidence → 行加权；无 paperShare | 无 `tesseract --version` 记录 |
| 引擎下游 | `text.ts` + `text-types.ts` | `PageLayout.confidence`、`FindHit.confidence`（整页均值） | 命中级置信度、质量原因（除 warnings）、区块级置信度 |

### 5.3 统一质量门控要解决的具体问题（供 OCR-003）

1. 恢复 Tesseract.js 原始行 / 词 / 页置信度与版本（保留，不固定为 1）。
2. 区分并分别存储：词置信度、行置信度（缺失时可从词加权计算）、页级统计（均值 / 长度加权均值 / 低置信度占比等），不能只保留一个页均值。
3. 低置信度结果不应简单丢弃：应保留行并标记质量状态 / `needsReview`，由消费方（搜索 / 字段 / 展示）按策略降级，避免现有 `ocr-rejected` 直接清空导致丢失可定位的栏名矩形。
4. 共享门控规则：页面侧与引擎侧使用同一套阈值与降级语义；不同 backend 按能力（是否有 paperShare / 词置信度 / 版本）显式声明，缺能力时不得静默跳过检查。
5. 引擎离线路径也要经过统一门控（当前绕过）。
6. 为缓存提供 `engineVersion` / `modelVersion` / `configHash`（当前全部缺失）。

---

## 6. 问题 → 工单映射

| 问题 | 证据 | 对应工单 |
| --- | --- | --- |
| 页面每页新建 Worker / 初始化 core+模型 | `viewer/ocr.ts:183-218`；微基准 989ms 初始化 vs 502ms 稳定识别 | OCR-002 |
| 页面取消不透传、setup 失败返回 `[]`、base64 重复解码 | `host.ts:367`；`viewer/ocr.ts:211-216`；`host.ts:361-366` | OCR-002 |
| 引擎每请求新 `worker_thread` / 离线 session 不跨请求复用 | `text-client.ts:54`；`text.ts:557`；实测 1716/1725ms | OCR-002（引擎侧评估）/ OCR-006 |
| 页面置信度丢失、门控失效、离线绕过 gate、门控语义不一致 | `viewer/ocr.ts:209`；`shared/ocr-text.ts:13/58`；`offline.ts`；`policy.ts:22` | OCR-003（+ OCR-004 存字段） |
| 页面 / 引擎扫描页判定不一致、非离线路径无文本层保护 | `ocr-layer.tsx:169`；`text.ts:572`；`text.ts:565` | OCR-003 |
| 两套结果模型 / 坐标 / 版本不统一 | §3、§5 | OCR-004 |
| 无跨入口缓存与持久化 | `text-client.ts:295` 仅非 OCR；pdf 未用 `dataDir` | OCR-005 |
| 40 / 20 页预算只覆盖单次请求，缺后台全文任务调度与断点 | `ocr-layer.tsx:199`；`index.ts:284-340` | OCR-006 |
| CJK 空格 / 表格 / 固定 DPI | `ocr-text.ts` separator 规则；`offline.ts:11-13`；`policy.ts` | OCR-007（依赖 001/004） |
| 外部 / 系统路径裁剪页坐标偏移 | `policy.ts` 直接 `nx*widthPt`；测试仅覆盖离线 | OCR-003 / OCR-004 一并修复并补测试 |

---

## 7. 建议的验证方式（下一阶段工单验收基线）

1. **功能回归基线**：保持 `pnpm --filter @workstudio/plugin-pdf test` 187+ 全绿；OCR 夹具验收（`ocr-acceptance.pdf` / `ocr-blurred-acceptance.pdf`）断言文本、命中、`field.status`、locator 不变。
2. **页面侧性能**：在真实页面环境（Chromium/Electron 插件页）对同一份 N 页扫描件记录：
   - 每页 `recognize` 耗时、Worker 初始化耗时（埋点或 `performance.now()`）；
   - 自动 pass 总耗时 / Stop 延迟；
   - 100 页 / 40 页 cap 场景前后对比；验收目标：pass 内 Worker 只初始化 1 次，取消在 1 个页面内生效。
3. **引擎侧性能**：同一 fixture `pdf.read --ocr text/find` 重复请求：
   - 冷启动（无缓存）与缓存命中耗时；
   - 3 页 / 20 页请求的每页边际耗时；
   - 目标：缓存命中不触发 OCR 引擎调用；同请求内 session 复用；跨请求复用可配置且不改变单次预算保护。
4. **质量回归**：置信度传递（词 / 行 / 页）、门控拒绝 / 保留语义、`field` 识别与人工核对提示；新增坐标回归（CropBox 非零原点在外部 / 系统 / 页面路径一致）。
5. **稳定性**：Worker / session 空闲回收、异常重建、并发请求去重、超时 / 取消、进程重启后缓存恢复与版本失效。

---

## 8. 需评审确认的决策点（详见架构设计文档）

1. Renderer 复用范围：仅在单次自动 pass 内复用，还是跨 pass / 文档级空闲池；Worker 数量（1 vs 并发 N）。
2. 引擎侧是否引入常驻 OCR worker_thread / 任务队列（只复用离线 session 与 PDF 文档，不合并执行引擎）。
3. OCR Result Store 的存储技术路线：内存 LRU + `scope.dataDir` JSON 文件（先） vs SQLite（延后）；缓存默认开关与配额。
4. 统一质量门控的阈值与「低置信度保留 + 标记」策略是否改变当前 `ocr-rejected` 行为（如需兼容，先以版本 / 开关隔离）。
5. 后台全文 OCR 任务的入口 / 命令面、总页数与时间预算、与 40/20 交互预算的关系、断点状态存放位置。
6. 加密 PDF 的缓存策略（是否缓存、如何避免密码入库 / 进日志）。
