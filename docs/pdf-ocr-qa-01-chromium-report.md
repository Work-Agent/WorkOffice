# PDF OCR QA-01：Chromium 40 / 100 页真实性能验收报告

> 分支：`feat/pdf-ocr-performance`
> 环境：Windows（`win32`）、Node `v22.23.2`、Google Chrome `159.0.8154.113`（headless=new）
> 交付物：验收工具 `packages/pdf/scripts/qa/ocr-chromium-bench.mjs` + 本报告
> 约束：本任务只做验收与记录，不扩展 OCR 功能范围。

---

## 1. 结论

**通过（Chromium 真实页面基线）。** 在真实 Chromium + 构建后的插件页面中：

- 40 页自动 OCR 与 100 页手动强制 OCR **单 pass 均只初始化 1 个 Tesseract.js Worker**，页间持续复用；
- 中途 Stop 到 Worker `terminate` 的实测延迟 **2.1 ms**，停止后不再产生新的 OCR 页；
- 40 页缓存命中 pass 耗时 **743 ms**，**不触发页面渲染、不触发 Worker 识别、不新建 Worker**；
- 单页识别异常后 Session 能重建 Worker 并继续后续页面（8 页中 7 页成功，第 1 页失败不阻塞后续）；
- Worker 初始化失败（noEngine）只尝试 1 次，不再逐页重试；
- 模糊页面低置信度结果（页置信度 0.47）被保留并标记 `low-confidence` / `needsReview`，不丢弃。

仍建议在正式桌面 WorkStudio 宿主中补一次人工冒烟（非 headless / 真实 IPC / 真实 engine store），详见 §5 限制。

---

## 2. 验收方法（可复现）

工具：`packages/pdf/scripts/qa/ocr-chromium-bench.mjs`

```bash
pnpm --filter @workstudio/plugin-pdf build
pnpm --filter @workstudio/plugin-pdf qa:chromium -- --out <result.json>
# 单场景调试
node packages/pdf/scripts/qa/ocr-chromium-bench.mjs --only auto40,manual100
```

实现方式：

1. 用本机 Chrome headless 打开 **构建后的真实插件页面** `dist/page/index.html?ref=...`；
2. 通过 `Page.addScriptToEvaluateOnNewDocument` 注入 mock `window.workStudio` 桥：
   - `pdf.load` / `pdf.chunk` 提供 PDF 字节与 sha256；
   - `pdf.ocrCacheGet` / `pdf.ocrCachePut` 提供与 Engine 协议一致的页面内存缓存（按 identity canonical JSON 键；返回 exact / compatible / miss；保留原始 result）；
   - 其他 bridge 调用返回轻量默认值；
3. 页面内 instrumentation（mock 脚本）：
   - 包装 `window.Worker`：只统计 `/assets/ocr/` Worker（排除 PDF.js worker），记录构造、terminate、`load`/`loadLanguage`/`initialize`/`recognize` 时间；可注入首帧识别 error 或构造失败；
   - 包装 `HTMLCanvasElement.prototype.toBlob` 统计页面 OCR 栅格化次数与时间；
   - 记录 `cacheGet` / `cacheGetHits` / `cachePut` 与每次 OCR 消息的起止时间；
4. 夹具：
   - `scan40.pdf`：复制 40 页 `tests/fixtures/ocr-acceptance.pdf`（扫描页，无文本层），触发自动 OCR；
   - `scan100-force.pdf`：100 页同扫描页 + 每页一条不可见原生文本标记（抑制自动 OCR），随后点击 Ribbon「视图 → 识别文字」触发 `forceOcr` 全 100 页单 pass；
   - `scan40-force.pdf` / `scan8.pdf`：用于缓存/异常场景；
   - `blurred.pdf`：`tests/fixtures/ocr-blurred-acceptance.pdf`（3 页，含模糊编号页）。
5. 指标口径：
   - `workerInitMs`：OCR Worker 构造 → `initialize` resolve；
   - `recognizeMs`：`recognize` postMessage → resolve 的逐页耗时；avg / p50 / p95 / min / max；
   - `passSpanMs`：首个渲染/识别动作到最后一个 `ocrCachePut` 的内部跨度；
   - `manualClickToDoneMs`：点击「识别文字」到测试轮询观察到完成的墙钟时间（含轮询间隔）；
   - `peakUsedJSHeapMB`：运行期间 `performance.memory.usedJSHeapSize` 采样峰值（仅 JS heap，见 §5 限制）；
   - `stopToTerminateMs`：点击 Stop 的 `performance.now()` 到 OCR Worker `terminate()` 被调用的时间差。

---

## 3. 实测结果

### 3.1 场景总表

| 场景 | 页面 | Worker 构造 / terminate | Worker init | OCR 次数 | 渲染次数 | 识别 avg / p95 | 内部跨度 | JS heap 峰值 | 关键结果 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |
| `auto40` 自动 OCR | 40 | 1 / 1 | 387.7 ms | 40 | 40 | 644.9 / 766.3 ms | 27,693 ms | 17.4 MB | 单 pass 单 Worker，cap 40 内完成 |
| `manual100` 手动强制 | 100 | 1 / 1 | 359.7 ms | 100 | 100 | 666.9 / 1052.2 ms | 74,375 ms（点击到完成轮询 81,836 ms） | 51.2 MB（结束 34.8 MB） | 100 页连续单 Worker，无持续增长迹象 |
| `cacheHit40` 缓存命中 | 40 | 1 / 1（仅首 pass） | 330.8 ms（首 pass） | 40（仅首 pass） | 40（仅首 pass） | 564.0 / 639.1 ms（首 pass） | 首 pass 24,284 ms；**命中 pass 743 ms** | 17.9 MB | 第二次 pass `cacheGetHits=40`，`workerRecognizes/workerConstructs/canvasBlobs` 均不增加 |
| `stop` 中途 Stop | 40 | 1 / 1 | 303.8 ms | 4 次触发（3 页完成） | 4 | 593.2 / 679.2 ms（已完成 3 页） | — | 13.5 MB | **Stop → Worker terminate = 2.1 ms**；停止后 cachePut 稳定在 3 |
| `errorRecovery` 单页异常 | 8 | 2 / 2 | 351.0 / 331.7 ms | 8（第 1 页注入失败） | 8 | 587.1 / 674.6 ms（后 7 页） | 5,115 ms | 13.3 MB | 第 1 页失败后销毁并重建 Worker，后续 7 页继续成功 |
| `setupFail` 初始化失败 | 8 | 构造尝试 1 / 0 | — | 0 | 1 | — | — | 11.3 MB | 只尝试创建 1 次，未逐页重试；`ocrRunning` 正常收尾 |
| `lowConfidence` 模糊页面 | 3 | 1 / 1 | 300.1 ms | 3 | 3 | 3296.7 / 3961.7 ms | 10,416 ms | 11.6 MB | 第 2 页（index 1）`quality=low-confidence`、页置信度 0.47、`ocr-low-confidence` 警告、5 行 `needsReview`；共 7 行 `needsReview` |

> `cacheHit40` 缓存命中率：第二次 pass 40/40 = **100%**（mock 页面内存缓存，identity 与协议一致）。
> `manual100` 持续运行中 JS heap 峰值 51.2 MB、结束 34.8 MB，未显示逐页线性增长；WASM/进程内存未计入 JS heap，见 §5。

### 3.2 低置信度结果明细（`lowConfidence`）

| 页（0-based） | quality | pageConfidence | needsReview 行数 | warnings |
| ---: | --- | ---: | ---: | --- |
| 0 | accepted | 0.89 | 1 | — |
| 1 | low-confidence | 0.47 | 5 | `ocr-low-confidence` |
| 2 | accepted | 0.90 | 1 | — |

说明：页面侧已恢复 Tesseract.js 原始置信度；低置信度行保留并标记 `needsReview`，页面级质量状态为 `low-confidence`，不再像旧链路那样统一视为 1。

### 3.3 与 Node 微基准（首轮审计）对比

| 指标 | Node 微基准（首轮） | Chromium 实测（本轮） |
| --- | ---: | ---: |
| Tesseract.js Worker 初始化 | 约 989 ms | 约 300–480 ms |
| 单页稳定识别 | 约 502–705 ms | 约 560–1050 ms（40/100 页场景） |
| 每页独立新建 Worker（修复前） | 每页付一次初始化 | 单 pass 仅 1 次初始化 |

Node 与 Chromium 进程/线程模型不同，绝对值只作量级参考；Chromium 数据直接证明 **OCR-002 的单 pass Worker 复用、Stop 终止、异常重建、noEngine 不重试** 在真实页面生效。

---

## 4. 对照验收清单

| 验收重点 | 结果 | 证据 |
| --- | --- | --- |
| 40 页连续 OCR Worker 复用 | ✅ | `auto40`: 1 construct / 1 terminate / 40 recognize |
| 40 页耗时与内存稳定 | ✅ | 27.7s 内部跨度，JS heap 峰值 17.4 MB |
| 100 页连续 OCR | ✅ | `manual100`: 1 Worker / 100 recognize / 100 render；峰值 51.2 MB、结束 34.8 MB |
| 100 页不出现持续内存增长 | ✅（JS heap 口径） | 见 §3 表；WASM/进程 RSS 待桌面端补充 |
| 中途 Stop | ✅ | `stopToTerminateMs = 2.1 ms`，`cachePut` 不再增加 |
| 单页异常 Session 重建 | ✅ | `workerConstructs=2`，7/8 页成功 |
| 初始化失败不逐页重试 | ✅ | `workerConstructAttempts=1`、无 cachePut、无 recognize |
| 缓存命中跳过渲染与 OCR | ✅ | 40 页命中 pass 743 ms，`workerRecognizes`、`canvasBlobs`、`workerConstructs` 零增量 |
| 低置信度保留并标记待复核 | ✅ | 第 2 页低置信度 + 7 行 `needsReview` 保留 |
| 记录总耗时 / 初始化 / 单页 avg·p95 / 峰值内存 / 命中率 / Stop 延迟 / 渲染与执行次数 | ✅ | §3 表 |

---

## 5. 限制与后续建议

1. **测试宿主是 mock bridge 的真实插件页面**，不是完整桌面 WorkStudio 进程：
   - 页面渲染、`runAutoOcr`、`OcrWorkerSession`、Tesseract.js Worker、contract 生成、`ocrCacheGet/Put` 协议路径均运行真实构建产物；
   - Engine 侧的磁盘分片缓存、加密默认不落 L2、后台 Job 等不在本浏览器夹具范围，由 QA-02 / Engine 测试覆盖。
2. **内存口径**：仅记录 `performance.memory.usedJSHeapSize`（JS heap）；WASM 线性内存（Tesseract core + 模型约数 MB）与 Chromium 进程 RSS 未计入。后续如需进程级内存，可在桌面宿主用系统监控采样。
3. **headless 环境**：Chrome headless 无 GPU/合成开销，可能与实际 Electron 窗口有差异；建议发布前在桌面 WorkStudio 中补一次 40 / 100 页人工冒烟。
4. **100 页夹具**：使用 100 页复制扫描页 + 不可见原生文本抑制自动 OCR，再通过真实「识别文字」按钮触发 `forceOcr` 单 pass；页面渲染与 OCR 均为真实执行。
5. 本轮未修改功能范围；运行验收脚本仅新增 `packages/pdf/scripts/qa/ocr-chromium-bench.mjs` 与 `qa:chromium` 脚本。

---

## 6. 原始数据

完整逐场景 JSON（含逐页 `recognizeMs`、Worker 动作、缓存结果摘要、夹具 SHA-256）通过以下命令生成：

```bash
pnpm --filter @workstudio/plugin-pdf qa:chromium -- --out docs/pdf-ocr-qa-01-chromium-results.json
```

本轮原始数据保存在本地 `packages/pdf/.cache/qa-chromium.json`（gitignored），报告中的关键数值均来自该文件。
