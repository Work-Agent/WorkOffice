# PDF OCR 后续任务执行报告（FU-01 / FU-03 ~ FU-09）

> 分支：`feat/pdf-ocr-performance`
> 分支：`feat/pdf-ocr-performance`。本报告记录 FU-01 桌面真机验收、FU-03 ~ FU-08 工程收口与 FU-09 评估结论；FU-06 的 UI 部分仍为后续项。

---

## 1. FU-02 提交拆分（已完成）

当前提交序列：

```text
7285377 docs(pdf): add OCR architecture baseline, audit and unified design
e0e650f feat(pdf): unify OCR protocol, worker session, result store, jobs and adaptive DPI
840b694 test(pdf): add Chromium OCR performance benchmark and QA-01 report
8880d0c test(pdf): add OCR cache/job boundary tests and fix resume consistency (QA-02)
c999971 refactor(pdf): remove legacy OCR viewer and ocrTexts write-back paths (QA-03)
```

功能实现、QA-01 / QA-02 / QA-03 清理已分开提交；FU-03..FU-05 见本次后续提交。

---

## 2. FU-03 崩溃 / 故障 / 并发 / 预算边界

新增测试：`packages/pdf/tests/ocr-reliability.test.mjs`（4 项，全部通过）。

| 场景 | 测试动作 | 结果 |
| --- | --- | --- |
| 真实进程崩溃恢复 | 子进程运行 Job（chunk=2，3 页），首 chunk 提交后强杀；新进程 `resume` | 已完成页不重复 OCR（marker 恰好 1/2/3 各一次）；Job completed |
| 磁盘写失败 | 用文件占位阻塞 `ocr-cache/shards`，L2 写入失败 | Job 仍完成（L1 可用、manifest 正常）；移除阻塞并清 L1 后 resume 通过 Store 校验自动补跑缺失页，L2 恢复 2 条 |
| 密码不落 manifest | 带 `password` 启动 Job | manifest JSON 不含密码字段与明文 |
| 单页超时预算 | 慢外部 OCR + `perPageTimeoutMs=120` | 约 1s 内失败，`pagesFailed[0].error` 为 timeout，未挂死 |
| 跨进程缓存写入 | 两个子进程并发 `ocrCachePut` 各 3 条（不同 identity） | 新增跨进程 `.write.lock` 串行化 shard 索引更新；最终 disk.entries=6，无丢条目 |

实现改动：

- `src/engine/ocr/store.ts`：
  - 新增 `withStoreWriteLock()`（`<dataDir>/ocr-cache/.write.lock`，`wx` 锁 + 超时清理），保护 L2 写入 / shard 索引持久化 / 清理；
  - 锁内重新从磁盘加载 shard 索引，避免多进程覆盖丢条目；
- `src/engine/ocr/job.ts`：支持 `WORKSTUDIO_PDF_OCR_JOB_CHUNK_SIZE` 环境变量（默认 20），用于崩溃恢复测试与更细粒度调度；
- 既有 QA-02 修复（resume Store 校验 / 并发 resume 锁 / fileFacts 重新 stat）保留。

补充闭环：

- `maxMemoryBytes` 已加入 Job 运行期检查：记录相对于 Job 启动基线的 JS heap 增量峰值（`usage.memoryBytes`，best-effort），超过预算即 `failed: memory-budget-exceeded`；新增 `ocr-reliability.test.mjs` 用例覆盖；
- 跨进程 Job resume 互斥：新增 `ocr-jobs/.<jobId>.resume.lock` 锁文件（`wx` + 超时清理 + 30s 等待上限），锁内重新加载最新 manifest；两进程并发 resume 同一 paused Job 时只执行一次 OCR，另一进程等待后走 Store 校验并返回 completed；新增 `ocr-reliability.test.mjs` 用例覆盖。

- 初始 manifest 写入失败清理：`startOcrJob` 在 `persistManifest` 失败时移除内存 runtime 并抛错，不留下不可恢复僵尸任务；新增占位 `ocr-jobs` 文件模拟存储不可写 → 失败 → 恢复后成功 start 的用例。

- Windows ACL 真实权限故障注入：新增 `ocr-reliability.test.mjs` 用例（`icacls /deny *S-1-1-0:(OI)(CI)(W)`）：
  - `ocr-cache/shards` 拒绝写 → Job 正常完成且仅 L1（disk 0）；恢复 ACL + 清 L1 后 resume 自动补齐 L2 2 条；
  - `ocr-jobs` 拒绝写 → start 抛出 EPERM/EACCES；恢复 ACL 后 start 正常完成。

仍未闭环（记录在案）：真实磁盘满（ENOSPC）需借助虚拟盘/配额环境，当前仍以写失败/目录占位模拟；`maxMemoryBytes` 为 JS heap 增量近似而非操作系统级硬隔离。

---

## 3. FU-04 加密与数据安全复核

已确认并新增守卫测试（`packages/pdf/tests/ocr-session.test.mjs`）：

- 页面宿主 `createOcrPass().dispose()` 在 `boot.data.encrypted === true` 时调用 `pdf.ocrCacheClear` 清理该文档指纹的 L1 内存缓存；
- Result Store 在 `putOcrResult(result, { encrypted: true })` 时在落盘前返回 `stored: 'l1'`，不写 L2 / shard 目录（已有 `ocr-cache.test.mjs` 运行时验证）；
- Job manifest 不持久化密码，状态 / 列表 / clone 均剥离密码（`ocr-reliability.test.mjs` 验证）；
- 密码不进入缓存 key / 文件名 / 日志（现有 store/job 实现与测试覆盖）。

新增真实加密 PDF 端到端用例（`packages/pdf/tests/ocr-cache.test.mjs`）：

- 使用 vendor 真实加密样本 `enc-r4-aes128.pdf`（密码 `s3cret`）；
- 错误密码被拒绝（`pdf.encrypted`）；
- 正确密码下 `pdf.read { ocr:true, forceOcr:true, password }` 走真实离线 tesseract-wasm 识别，返回 `Encrypted Edit Probe` / `Second paragraph for text comparison.`；
- `ocrCacheStats`：`memory.encrypted=1`、`disk.entries=0`、`disk.bytes=0`，且 `ocr-cache/shards` 目录未创建；
- `ocrCacheClear { scope:'memory' }` 后 `memory.encrypted=0` 且 disk 仍为 0。

建议桌面宿主发布前再人工检查一次缓存目录权限与真实加密 PDF 的 UI 交互流程（列为 FU-01 桌面验收入口）。

---

## 4. FU-05 QA-03 阶段 D/E 清理决策

本轮继续确认并完成可安全清理项：

1. **旧 `kind:'ocr'` worker 任务路径（Phase E，已删除）**：
   - 删除 `src/engine/text.ts` 中旧 `TextTask` 的 `kind:'ocr'` 分支、`ocrTask()` 函数与 switch 分支；
   - 删除 `src/engine/text-worker.ts` 对应 deadline 分支；
   - 当前 Engine OCR 统一走 `ocrInspect` + `ocrRecognize` → `ocr/service`，无旧调用；
   - 相关导入（`hasOfflineOcr` / `OFFLINE_OCR` / `resolveOcr`）同步清理。
2. **`recognizeImageBase64`（保留兼容导出）**：
   - 无生产调用方（host 使用 `OcrWorkerSession`），保留为 `viewer/ocr.ts` 的一次性薄包装，供潜在旧调用 / 调试；`ocr-session.test.mjs` 已固定其为会话包装；
   - 下一主版本可评估删除。
3. **`vendor/genoffice/apps/pdf/src/main/ocr.ts`（Phase D）**：
   - 仍为 upstream submodule 保留；本地构建入口（engine/index + engine/text + vite page）不引用；不修改 submodule；无需打包改动；
   - 已在 `docs/pdf-ocr-qa-03-legacy-report.md` 记录执行状态。
4. **旧 OCR i18n 键（已清理）**：删除旧 `OcrDialog` 后无引用的 `ocr` / `ocrHint` / `ocrFirstPage` / `ocrLastPage` / `ocrRangeInvalid` / `ocrStart` / `ocrBake` / `ocrBakeQueued` / `ocrCancel` / `ocrProgress` / `ocrCancelled` / `ocrUnavailable` / `ocrResult` / `ocrFailedPages` 中英文词条（`src/viewer/i18n.ts`）；活动页面使用上游 `i18n/strings.ts` 的新 OCR 词条不受影响。

---

## 5. 其他后续项状态

- **FU-01 桌面 WorkStudio 真实性能验收（已完成）**：
  - 新增 `packages/pdf/scripts/qa/ocr-workstudio-desktop-bench.mjs`，在真实 WorkStudio 0.6.46 / Electron 44.7.0 宿主中跑通真实 IPC + 真实 Tesseract.js Worker + L2 磁盘 Store；
  - 实测：自动 40 页 33,456 ms（40/40 accepted）、重启后缓存命中 40 页 709 ms（39 exact + 1 compatible，新增磁盘条目 0）、手动强制 100 页 84,317 ms（100/100 accepted，Renderer JS heap 峰值 54.2 MB）；详见 `docs/pdf-ocr-qa-01-desktop-report.md`。
- **FU-06 Job 命令面 / 设置页 UI（部分完成）**：
  - ✅ 已实现 `ocr.job.*` 设置（`maxPages` / `maxRuntimeMs` / `perPageTimeoutMs` / `maxCacheWriteBytes` / `maxMemoryBytes`），Engine `configureOcrJobs` 读取为默认预算，单次 `pdf.ocrJob start` 可覆盖；设置页沿用 `SETTINGS_FIELDS` 自动渲染相关字段；
  - ✅ 设置页新增「OCR 结果缓存」面板：实时统计（内存/磁盘条目与体积、shards、exact/compatible/miss 命中）与「刷新 / 清理内存 / 清理磁盘」操作；已在真实 WorkStudio 0.6.46 设置页验证渲染与 `pdf.ocrCacheStats` 调用；
  - ✅ 决策：`pdf.ocrJob` 保持 `expose.agent:false`（后台长任务/写缓存操作不对助手隐式暴露；助手侧使用 `pdf.read` / 自动 pass）；
  - ✅ 设置页新增「OCR 后台任务」面板：列出最近 Job（状态、完成页/总页、错误原因），支持刷新 / 暂停 / 继续 / 取消，每 3s 自动刷新；已在真实 WorkStudio 0.6.46 设置页用真实离线 OCR 完成 1 页 Job 验证；
  - 自动 pass 保留 Stop / Continue toast；FU-06 可闭环。
- **FU-07 Search 插件接入 OCR Store（已实现）**：
  - `resources.pdf.read {searchIndex:true}` 在文本层投影之外合并 **已持久化** 的 OCR 结果（`cachedOcrSearchSegments`，只读 L2，不触发 OCR 执行），按页补齐无文本层页面并附带 positions；
  - 文档内容变化指纹变化后自然 Miss（已测试）；加密 PDF 按策略无 L2 明文结果，不会进入投影；
  - 新增 `packages/pdf/tests/ocr-followup.test.mjs` 覆盖。
- **FU-08 设置化 DPI / 预处理（已完成）**：
  - ✅ 新增设置项 `ocr.adaptiveDpi` / `ocr.preprocess`（none / binarize），Engine 激活时注入 OCR render options，经 `ocrRecognize` worker 传入离线渲染与 `engineMetaFor`，写入 `render.preprocess` 与缓存 variant/configHash；环境变量仍兼容；
  - ✅ 页面侧接入同一 `ocr.adaptiveDpi`：宿主 `geomInfo` 计算尺度并标记 `renderer-adaptive-2048`，`createOcrPass().scaleFor` 透传到 `renderPageForOcr`，实际渲染尺度与缓存 variant 元数据一致；
  - ✅ 新增 `packages/pdf/scripts/qa/ocr-quality-bench.mjs` 与质量基准报告 `docs/pdf-ocr-quality-benchmark.md`：CJK 表单 3/3、拉丁表格 9/9（三种设置一致）；模糊低清样本仅默认设置保持 `BK-716` 识别，`binarize` / `adaptiveDpi` 出现字段识别回退，因此保持默认关闭并在设置提示中标注。
- **FU-13 非 OCR 旧 viewer 清理（已完成首轮）**：
  - 删除 `src/viewer/components/*`、`src/viewer/edit/*`（保留 active 的 `rasterize.ts`）、`compare-source.ts`、`hand-pan.ts`、`i18n.ts`、`idle.ts`、`night-mode-pref.ts`、`page-rules.ts`、`print.ts`、`styles.css`、`tokens.css`、`useVisibleSet.ts` 等无活动入口的旧 viewer 文件；
  - 活动入口仅保留 `viewer/genoffice/*`、`viewer/ocr.ts`、`viewer/pdf-document.ts`、`viewer/edit/rasterize.ts` 及 build/shared 测试入口所需的 `geometry/search/page-cache/spread/heading-outline/keyNav/view-state` 等。
- **FU-11 外部 OCR 协议扩展（已完成）**：
  - 外部协议 stdout 新增可选 `version` / `modelVersion` / `render`（dpi/scale/maxEdge/maxPixels/grayscale/preprocess）字段，旧外部命令不返回这些字段完全兼容；
  - `externalEngine` 校验并透传元数据，`ocrPage` / `text.ts` 将其合并进统一 `OcrEngineMeta` / `OcrRenderMeta`（进入缓存 variant / configHash 身份链）；Python adapter 输出 `render` 元数据；
  - 新增 `ocr-followup.test.mjs` 用例覆盖；详细协议注释在 `src/engine/ocr/types.ts`。
- **FU-10 加密 PDF 持久缓存（明确不做）**：
  - 维持加密 PDF 仅 L1 会话内存、不落 L2 的策略；加密文档的明文 OCR 结果落盘需要密钥派生/加密存储方案与额外威胁模型评审，当前版本不做，避免引入明文泄漏面。
- **FU-09 常驻 Worker 评估**：Chromium 实测 Worker 初始化约 300–480 ms（单 pass 仅一次），缓存命中 40 页耗时 743 ms；桌面 WorkStudio 实测 40 页冷 33.5 s、100 页 84.3 s、重启缓存命中 0.71 s，单 pass 复用已消除逐页创建成本；保持当前短生命周期 worker_thread / pass-scoped Web Worker 方案，待更大缓存未命中占比数据后再评估常驻化。

---

## 6. 验证

```bash
pnpm --filter @workstudio/plugin-pdf test        # 224 tests / 224 pass
pnpm --filter @workstudio/plugin-pdf typecheck
pnpm --filter @workstudio/plugin-pdf verify
pnpm --filter @workstudio/plugin-pdf build
pnpm verify:readme
pnpm --filter @workstudio/plugin-pdf qa:desktop -- --out <result.json>
```

桌面脚本要求同级 WorkStudio 仓库已构建（`out/main/index.js`）且可启动 Electron；会在运行前同步当前构建插件到 `WorkStudio/out/plugins/pdf`。
