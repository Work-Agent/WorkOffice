# PDF OCR QA-02：缓存、恢复、取消与异常边界测试报告

> 分支：`feat/pdf-ocr-performance`
> 交付物：边界测试 `packages/pdf/tests/ocr-boundary.test.mjs` + 既有 `ocr-cache.test.mjs` / `ocr-job.test.mjs` 回归 + 本报告
> 约束：只补测试与修复验收中发现的问题；不扩展 OCR 功能范围。

---

## 1. 结论

**通过。** 新增 7 项边界集成测试，覆盖缓存兼容边界、provenance 保留、文档变化、Job 恢复一致性、并发恢复、文档运行中变化、取消与配额；结合既有 `ocr-cache.test.mjs`（5 项）与 `ocr-job.test.mjs`（3 项），全部通过。

本轮验收发现并修复了 **2 个真实实现缺陷**（均属于测试暴露的问题，未改变对外协议）：

1. **运行中修改文档未被 Job 检测**：`service.fileFacts()` 此前使用调用方 `PdfFile` 上缓存的 `size/mtimeMs`，Job 只持有启动时的 `PdfFile` 快照，运行期间文件变化不会刷新事实缓存，`stale-document` 失效。
   - 修复：`fileFacts()` 每次按 `file.path` 重新 `stat()` 取实际 `size/mtimeMs` 作为缓存键；修改后 hash 变化可被 Job 下次 chunk 边界检测。
2. **Job 恢复只相信 manifest / 并发恢复可能重复启动**：
   - 修复：新增 `ocrPagesCoverage()`（inspect + 页面分类 + Result Store 查询，必要时运行时校验 `pagesDone` 是否真实存在），恢复前用 Result Store / 文本层的实际状态校正 `manifest.pagesDone`；新增 per-job `resumeLocks` 串行化并发 resume，保证同一 Job 不会被同时启动两次。

---

## 2. 覆盖矩阵与结果

运行：

```bash
pnpm --filter @workstudio/plugin-pdf test
# 或只跑边界：
node packages/pdf/tests/build.mjs --engine-only && node packages/pdf/tests/build.mjs --shared-only
node --test packages/pdf/tests/ocr-boundary.test.mjs
```

### 2.1 缓存兼容 / provenance（`ocr-boundary.test.mjs` #1、#2）

| 检查项 | 测试动作 | 预期 | 结果 |
| --- | --- | --- | --- |
| 同页不同 DPI | 存 Renderer 结果（dpi=150），以 offline（dpi=216）请求 | Exact miss → Compatible hit；保留原 engine/render/quality/warnings | ✅ |
| 同页不同模型版本 | 请求 engine version/modelVersion 不同 | Compatible hit；原始 modelVersion 不被覆盖 | ✅ |
| 同页不同预处理 | 请求 render.preprocess 不同（binarize vs raw） | Compatible hit；原始 render 保留 | ✅ |
| `exactOnly` | 不同 variant + `exactOnly:true` | Miss | ✅ |
| 严格质量要求 | `acceptLowConfidence:false` 查询低置信度结果 | Miss（不误用低质量结果） | ✅ |
| 原样 variant | 同 engine/render 请求 | Exact hit | ✅ |
| 语言变化 | identity languages `['eng']` | Miss | ✅ |
| 页面旋转变化 | identity rotate +90° | Miss | ✅ |
| CropBox 变化 | identity cropBox 原点变化 | Miss | ✅ |
| MediaBox / 页尺寸变化 | identity width +1pt | Miss | ✅ |
| 页码变化 | identity pageIndex 变化 | Miss | ✅ |
| 兼容命中 provenance | 跨引擎命中后检查字段 | engine/render/quality/warnings 与写入时完全一致 | ✅ |

### 2.2 文档内容变化（`ocr-boundary.test.mjs` #3）

| 场景 | 测试动作 | 预期 | 结果 |
| --- | --- | --- | --- |
| 同路径、同页数、内容变化 | 修改 fixture 字节（同 1 页）后重写同一路径 | 旧缓存 Miss；`pdf.read --ocr` 返回新内容；旧指纹 `ocrCachePut` 返回 `stale-document-fingerprint` | ✅ |

### 2.3 后台任务恢复与缓存写入一致性（`ocr-boundary.test.mjs` #4、#5、#6）

| 异常场景 | 模拟方式 | 预期 | 结果 |
| --- | --- | --- | --- |
| 结果写入成功，manifest 未更新 | 已完成 Job 的结果留在 Store；构造 manifest `pagesDone=[]`；改用“一调用即失败”的 OCR 命令 | resume 通过 Store 命中全部页，不调用 OCR；状态 completed | ✅ |
| manifest 更新成功，结果缺失 | 清空 Store；构造 manifest `pagesDone=[1,2,3]` | resume 校验发现缺失 → 重跑 3 页 → completed 且 Store 补齐 | ✅ |
| 结果写入失败（cache disabled）+ manifest done | 禁用缓存运行 Job → manifest completed、Store 0 条；重新启用缓存后 resume | 校验发现结果缺失 → 重跑并写入 Store；completed | ✅ |
| 两次恢复同时触发 | 同一 paused manifest，`Promise.all` 并发两次 `resume wait:true` | 两次均返回 completed；OCR 命令只被调用 3 次（无重复执行） | ✅ |

### 2.4 运行中变化 / 取消 / 配额 / 加密（`ocr-boundary.test.mjs` #7 + `ocr-cache.test.mjs`）

| 场景 | 模拟方式 | 预期 | 结果 |
| --- | --- | --- | --- |
| 文档变化发生在任务执行期间 | 22 页 Job 首个 chunk 运行中修改源文件 | 当前 chunk 结果保留；下一 chunk 边界检测文档 hash 变化 → status failed / `stale-document`；`pagesDone < 22`；已存结果仍可查询 | ✅ |
| 取消与单页完成同时发生 | 22 页 Job 运行中 cancel | cancel 在 chunk 边界返回 cancelled；已完成页保留在 Store，数量不少于 `pagesDone` | ✅ |
| 缓存配额耗尽 | Store `maxBytes=1`；Job 完成；清 L1 后 resume | Job 不崩溃且 completed；`disk.bytes <= maxBytes`；Store 校验发现结果被淘汰 → resume 重识别缺失页并写入 | ✅ |
| 加密 PDF 默认不落 L2 | 构造 `/Encrypt` PDF，调用 `ocrCachePut` | 返回 `stored: 'l1'`；Store memory.encrypted=1、disk.entries=0、不生成 shards 目录；内存可按 fingerprint 清除 | ✅（既有 `ocr-cache.test.mjs`） |
| 失败结果不缓存 / 空结果策略 | `status='failed'` put | `skipped: failed-status`，磁盘 0 条 | ✅（既有 `ocr-cache.test.mjs`） |
| 缓存损坏 / 索引重建 / 并发写 | 并发 5 put、破坏一条 JSON、删除 index.json | 损坏条目按 miss 删除；索引重建后仍可命中；并发写无损坏 | ✅（既有 `ocr-cache.test.mjs`） |
| 取消后已完成结果可读 | Job 完成后再 cancel | 终态仍 completed（不会被取消），Store 条目保持 | ✅（既有 `ocr-job.test.mjs`） |

---

## 3. 验收中的修复与影响

| 修复 | 位置 | 影响 | 回归 |
| --- | --- | --- | --- |
| `fileFacts` 每次重新 `stat` 源文件 | `src/engine/ocr/service.ts` | Job 运行中内容变化可检测为 `stale-document`；缓存 put 也能识别文件已被外部修改 | 既有 cache/job 测试 + 边界 #7 |
| 恢复前验证 Store/文本层覆盖 | `src/engine/ocr/service.ts` `ocrPagesCoverage`、`src/engine/ocr/job.ts` `verifyDonePages` | manifest 漂移（少记/多记 done）、配额淘汰、cache disabled 后恢复均以实际 Store 状态为准 | 边界 #4/#5/#6/#7 |
| 并发 resume 串行化 | `src/engine/ocr/job.ts` `resumeLocks` | 同一 Job 两次并发 resume 不重复执行 OCR | 边界 #6 |
| `pagesDone` 校正后恢复状态机 | `src/engine/ocr/job.ts` `resumeOcrJobInner` | completed 但 Store 缺失时重新进入补页；缺失页回填 pending | 边界 #5/#6/#7 |

---

## 4. 仍未闭环 / 后续建议

1. **进程级崩溃测试**：当前“数据库/结果/mantifest 不一致”通过篡改 manifest、禁用 cache、清理 Store 模拟；尚未做真实 `kill -9`（Windows 强杀）中途退出后重启的测试。建议后续在桌面宿主或独立 Node 脚本中补一次真实崩溃恢复冒烟。
2. **文件系统故障注入**：磁盘写满、权限不足、manifest 写入失败尚未用故障注入测试（目前以“cache disabled / 模拟 manifest 漂移”等价覆盖恢复逻辑）。Store 写入失败已有 `disk-write-failed` 返回路径，但 Job 层未单测。
3. **`perPageTimeoutMs` / `maxMemoryBytes`**：
   - `perPageTimeoutMs` 当前作为 batch worker 超时（`min(剩余总预算, perPageTimeoutMs × batch.length)`），不是严格的单页硬超时；
   - `maxMemoryBytes` 仅记录在 manifest 预算中，尚未做进程内存硬限制。
4. **多进程并发**：Engine single-writer 假设宿主单主进程；多窗口/多进程同时写同一 `dataDir` 的文件锁未测试（当前宿主模型下通常不会发生）。
5. 旧实现清理仍按 QA-03 单独处理，不混入本轮。

---

## 5. 测试命令与基线

```bash
pnpm --filter @workstudio/plugin-pdf test
# 本轮新增：
node --test packages/pdf/tests/ocr-boundary.test.mjs
# 重点相关既有：
node --test packages/pdf/tests/ocr-cache.test.mjs packages/pdf/tests/ocr-job.test.mjs
```
