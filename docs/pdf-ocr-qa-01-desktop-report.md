# PDF OCR QA-01 桌面 WorkStudio 真机性能验收报告（FU-01）

> 分支：`feat/pdf-ocr-performance`
> 执行日期：2026-12-30
> 宿主：WorkStudio 0.6.46（真实 Electron 应用，源码构建产物 `out/main/index.js`）
> 脚本：`packages/pdf/scripts/qa/ocr-workstudio-desktop-bench.mjs`
> 原始数据：`packages/pdf/.cache/fu01/desktop-result.json`（本地产物，不提交）

---

## 1. 验收目标

在真实 WorkStudio 桌面宿主中验证 PDF OCR 升级后的性能与正确性，而不是仅依赖 Chromium headless + mock bridge：

- **真实 WorkStudio IPC**：PDF 页面 → `window.workStudio.command('pdf','pdf', ...)` → 插件 Engine 命令（`ocrCacheGet/Put/Stats/Clear`）；
- **真实渲染与识别**：PDF.js 页面渲染 → `OcrWorkerSession`（Tesseract.js Web Worker）→ 真实 `chi_sim + eng` 模型；
- **真实磁盘 Result Store**：L2 `ocr-cache/shards/...` 持久化到 WorkStudio `dataDir/plugins/data/pdf/ocr-cache`；
- **真实进程内存**：Electron `app.getAppMetrics()` 进程工作集 / 主进程 `process.memoryUsage()` / 页面 `performance.memory`；
- **重启恢复**：退出并重新启动 WorkStudio 进程后，同文档再次打开直接命中磁盘缓存；
- **手动强制 100 页**：对带不可见原生文本层的 100 页文档强制全量 OCR，绕过自动识别页数上限。

---

## 2. 运行环境

| 项目 | 值 |
| --- | --- |
| Host | WorkStudio 0.6.46 |
| Electron | 44.7.0 |
| Chromium | 152.0.7977.130 |
| 宿主 Node | 24.21.0 |
| 运行脚本 Node | v22.23.2 |
| 平台 | win32 / x64 |
| OCR 模型 | `tesseract.js` 5.1.0-284-g9c08，`chi_sim + eng` |
| 测试文档 | `ocr-acceptance.pdf` 拼接 40 页 / 100 页（100 页版带不可见原生文本层以跳过自动 pass） |

脚本在运行前会把当前构建的 PDF 插件同步到 `WorkStudio/out/plugins/pdf`（该目录被 WorkStudio `.gitignore` 忽略），然后以临时 data root 启动真实应用；每个场景的数据均来自实际落盘结果与进程指标。

---

## 3. 结果总览

### 3.1 自动 OCR 40 页（冷缓存，重启前）

| 指标 | 实测 |
| --- | --- |
| 端到端 pass 耗时（打开视图就绪 → 第 40 条 L2 写入） | **33,456 ms**（约 836 ms/页） |
| 结果状态 | `completed` 40 / 40，`accepted` 40 / 40 |
| Engine / 版本 | `tesseract.js` / `5.1.0-284-g9c08` |
| 文本抽检 | `设备验收单 设备编号: TL-410 验收结果: 合格` |
| 文本行合计 | 120 行（每页 3 行） |
| 缓存命中统计 | exact 0 / compatible 0 / miss 40 |
| L2 结果 | 40 条，115,350 bytes；38 个 shard（含 index.json） |
| Engine L1 内存 | 40 条，115,350 bytes |
| 主进程 RSS 峰值 / 结束 | 391.5 MB / 300.7 MB |
| Electron 全进程工作集峰值 / 结束 | 1,887.3 MB / 1,796.1 MB |
| Renderer（Tab）工作集峰值 / 结束 | 1,156.6 MB / 1,126.7 MB |
| Renderer JS heap 峰值 / 结束 | 18.3 MB / 13.6 MB |

### 3.2 重启 WorkStudio 后缓存命中 40 页

| 指标 | 实测 |
| --- | --- |
| 进程 | 完全退出并重新启动，同一 data root |
| 打开文档到 40 页缓存读取完成 | **709 ms** |
| 缓存命中 | exact 39 + compatible 1，miss 0 |
| 新增 L2 结果 | **0**（重启前后均 40 条 / 115,350 bytes） |
| 文本/状态 | 仍为 40 条 `completed` / `accepted`，文本一致 |
| Renderer JS heap 峰值 | 14.5 MB |

说明：首个页面以 `compatible` 命中，因为新进程尚未从任何结果中获得 Renderer 引擎版本号，兼容匹配返回既有结果并把版本写回内存；随后 39 页为 exact 命中。兼容命中不会改写原始结果，缓存身份与正确性保持。

### 3.3 手动强制 OCR 100 页

| 指标 | 实测 |
| --- | --- |
| 触发 | 人工打开「视图」标签页并点击「识别文字」（强制全量） |
| 点击到第 100 条 L2 写入 | **84,317 ms**（约 843 ms/页） |
| 结果状态 | `completed` 100 / 100，`accepted` 100 / 100 |
| 文本行合计 | 300 行 |
| 缓存命中统计 | 本轮 miss 100；累计 exact 39 / compatible 1 / miss 100 |
| 累计 L2 结果 | 140 条，403,740 bytes；108 个 shard |
| 本轮 Engine L1 内存 | 100 条，288,390 bytes |
| 主进程 RSS 峰值 / 结束 | 360.1 MB / 256.2 MB |
| Electron 全进程工作集峰值 / 结束 | 2,034.8 MB / 1,761.7 MB |
| Renderer（Tab）工作集峰值 / 结束 | 1,332.8 MB / 1,160.1 MB |
| Renderer JS heap 峰值 / 结束 | **54.2 MB / 39.3 MB** |

手动 OCR 100 页完成后执行 `ocrCacheClear { scope: 'memory' }`：L1 移除 100 条，L2 保持 140 条不变，统计结果符合内存/磁盘分离设计。

---

## 4. 与 QA-01 Chromium Headless 基线对比

| 场景 | Chromium headless（QA-01） | WorkStudio 桌面宿主（FU-01） | 差异说明 |
| --- | --- | --- | --- |
| 自动 40 页 pass | 27,693 ms | 33,456 ms | 桌面宿主多真实 IPC + L2 磁盘读写 + 完整 Electron 页面环境，约 +21% |
| 手动 100 页 pass | 74,375 ms | 84,317 ms | 约 +13%；每页仍约 0.8s，无超线性退化 |
| 40 页缓存命中 | 743 ms | 709 ms | 同量级（不同进程调度与统计点） |
| Renderer JS heap 峰值（40 页） | 17.4 MB | 18.3 MB | 接近 |
| Renderer JS heap 峰值（100 页） | 51.2 MB | 54.2 MB | 接近，无异常增长 |

桌面宿主实测确认：升级后的 Renderer Worker 复用、统一结果协议、L2 Result Store 与 IPC 缓存命令在真实 Electron 应用内按预期工作，未出现 Worker 泄漏或页面崩溃。

---

## 5. 发现与后续

1. **缓存命中路径正常**：重启后 40 页缓存全部命中，且不产生新的 L2 写入；`compatible` 1 页属于预期兼容策略。
2. **100 页强制 OCR 内存可控**：Renderer JS heap 峰值 54.2 MB、结束后回落至 39.3 MB；Electron 进程总工作集受 Chromium/GPU/宿主基线影响（空闲基线约 1.7 GB 工作集、Renderer 约 0.95 GB），OCR 增量处于合理范围。
3. **仍待后续项**：
   - `maxMemoryBytes` 目前仅记录、无硬限制；真实磁盘满 / 权限故障与多窗口 dataDir 并发锁仍属 FU-03 后续增强；
   - FU-06 的设置页缓存统计/清理 UI、`pdf.ocrJob` 助手暴露决策、Job 进度 UI 未在本轮实现；
   - FU-08 页面侧自适应尺度已接入，但 CJK / 表格 / 低分辨率质量基准集仍待补齐。
