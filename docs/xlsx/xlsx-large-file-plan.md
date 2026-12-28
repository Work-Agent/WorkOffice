# xlsx 大工作簿方案设计（当前 500K 行，架构预留 1M 行）

> ⚠️ 后续决策更新：native sidecar / 原生二进制路线已彻底取消（不作为可选、诊断或发布依赖）。大文件能力统一走 WASM 主线，详见 [`xlsx-large-file-v2-plan.md`](./xlsx-large-file-v2-plan.md)。本文中涉及 sidecar 的 Phase 3 / 平台二进制内容仅作历史设计记录。

> 状态：设计稿（待评审）
> 适用版本：`@workstudio/plugin-xlsx` ≥ 0.3.19
> 关联文档：[`xlsx-design.md`](./xlsx-design.md) · [`architecture.md`](../architecture.md) · [`host-sdk-blockers.md`](../host-sdk-blockers.md)

---

## 0. 约束（硬约束，所有阶段不得违反）

1. **不改 `@work-studio/sdk`**：不改任何 SDK 类型/契约，不需要 SDK 发版；只用现有 `PluginScope` / `PluginContext` / `PluginContribution.events` / `WorkStudioBridge`（`subscribe` / `onUpdate` / `command`）。
2. **不改 WorkStudio 宿主**（`main` / `preload` / `shell`）：引擎与宿主 main 同进程、拥有完整 Node 权限（`docs/docx-comm-protocol.md:19`、`docs/pdf-design.md:325`），`node:fs` / `node:worker_threads` / `node:child_process` 可用；崩溃/超时通知复用已有 `scope.events.emit` → `<pluginId>/events`（`engine/index.ts:31,146-153` 已有先例）与页面 `window.workStudio.subscribe('xlsx','events')`（`page/agent.ts:77-89`）。
3. **不改 `vendor/genoffice` submodule**：Rust 侧改动只通过 `scripts/build-wasm.mjs` 的「副本 + 锚点断言」机制（脚本头 `build-wasm.mjs:4-10`）或本仓库 `packages/xlsx/rust/xlsx-engine/wasm.rs`；JS 侧 gateway 改动走已有 fork 模式 `packages/xlsx/src/genoffice/**`。
4. **所有改动落在 `packages/xlsx/**`**（+ 根目录 `scripts/pack.mjs`、`scripts/verify.mjs`、`packages/xlsx/tests/**`、`packages/xlsx/scripts/**`）。

---

## 1. 背景与目标

### 1.1 背景

- 问题现象：50 万行 / 87 MB 的 `.xlsx` 打开导致软件卡住 / 闪退。
- 已落地修复（提交 `691dc51`，已验证）：TS 整包解析预算（`read.ts:45-49`，8 MB / 15 万格）+ 大文件读投影（`read-wasm.ts`）+ wasm 调用移入 `worker_threads`（`wasm-worker.ts`）+ 无页面 apply 拒绝 + 工作区检索不解析。
- 但按上层 GenOffice 设计（独立原生的流式引擎 + 渲染端窗口化）逐行核对，本仓库适配层仍有缺口，且 1000K 行规模会撞到若干硬限制（见第 2 节）。

### 1.2 目标

| 阶段 | 目标文件 | 目标 |
| --- | --- | --- |
| **当前（500K）** | 50 万行 / ~21 MB – 100 MB | 打开不卡死/闪退；首屏可读；滚动/查找/筛选可用；编辑保存可用；崩溃/超时可恢复；主进程不整份吞吐文件 |
| **未来（1M）** | 100 万行（≈ Excel 单表上限 1,048,576 行）× 10–20 列 / 100–300 MB | 保持上述体验；保存走流式补丁；临时磁盘/内存有预算；明确拒绝超限操作而不是卡死 |

### 1.3 非目标

- 不做多工作簿合并/文件夹打开（插件域仍为单文件，见 `xlsx-design.md` §0）。
- 不引入宿主新能力（打印、字体索引、外部修改通知等见 `host-sdk-blockers.md`，另立项）。
- 不改渲染交互（沿用 vendor 渲染层的窗口化与性能补丁）。

### 1.4 规模量化（设计依据）

Excel 单表上限 1,048,576 行 × 16,384 列，因此行数天然封顶，真正放大的是单元格数、sheet XML 解压体积与临时磁盘。

| 形态 | 单元格 | sheet XML 解压后（约 35–45 B/格） | zip 体积参考 |
| --- | --- | --- | --- |
| 500K × 10 | 5.0M | ~180–230 MB | ~20–80 MB |
| 1M × 10 | 10.5M | ~350–450 MB | ~40–120 MB+ |
| 1M × 20 | 21M | ~700–900 MB | ~100–300 MB+ |

---

## 2. 现状代码盘点

### 2.1 已具备的能力（500K 可用的基础）

| 能力 | 代码位置 |
| --- | --- |
| TS 整包解析预算（8 MB / 15 万格） | `engine/read.ts:45-49,56-100,104-112`；`commands/read.ts:96-119` |
| 大文件读投影（context/sheets/range/formulas/find/audit） | `engine/read-wasm.ts`（range 截 5000 格、sheets 20 行/6000 字符、find 分页、formula 截 2000） |
| `layout`/`format` wasm 优先、超预算不回退 TS | `engine/read-layout.ts:64-100` |
| wasm 在 worker 线程 + 独立 runtime 目录 + worker 崩溃只失败单请求 | `engine/wasm.ts:130-240`、`wasm-worker.ts:1-11`、`engine/wasm-worker.ts` |
| 流式哈希 / copyFile 落会话文件（不整份读） | `engine/hash.ts:9-20`、`engine/csv-source.ts:165-177`、`engine/sessions.ts:80-96` |
| 工作区 index 返回 note、grep 走 wasm find | `engine/resource.ts:88-140` |
| 无页面 apply 拒绝 `command.too-large` | `engine/read.ts:100-112`（经 `loadView`） |
| 页面流式打开（`meta + range`，不读整份字节） | `page/main.ts:189-230`、`page/bridge.ts:180-245`、`engine/commands/page.ts:150-260` |
| vendor 渲染层窗口化/大表补丁（随 `sync-renderer.mjs` 继承） | `univer-sync.ts:2240`（90k 分批）、`:4633-4642`（±80 行/±8 列）、`:4088-4091`（10 万格协议上限）、`:2927-2934`（重算阈值）；`app-constants.ts:67-91`；`load-budget.ts` |

### 2.2 500K 仍需修的缺口

| 编号 | 缺口 | 代码证据 |
| --- | --- | --- |
| G1 | worker 崩溃/重置后 `sessions.ts` 缓存不复位 → 旧 `sessionId` 永久 `Unknown workbook session.` | `wasm.ts:193-203`（只清 `cached`）、`sessions.ts:47-52,61-74`、`index.ts:160` 仅在 deactivate 清 |
| G2 | 渲染端崩溃恢复开关从未被置位；`reopenWorkbook` 不重建会话；`file.path` 缺失导致恢复直接 false | `workstudio-host.ts:798-799`（空实现 / 返回 currentFile）、`univer-sync.ts:2250-2257,2341,2287-2289`、`workstudio-host.ts:216-246`（无 `path` 字段） |
| G3 | 引擎错误被永久降级为 `rangeSource='local'`，流式会话下降级读到空占位 → 空白网格 | `workstudio-host.ts:507-514,836-843`、`page/main.ts:213-215` |
| G4 | `invoke` 无请求超时/取消；worker 串行处理，一个长请求堵全部 | `wasm.ts:214-235`、`wasm-worker.ts:105-114`、`wasm.rs:19-22` |
| G5 | `read_range` 的 `mode` / `foreground` / `preloadPlan` 在适配层丢失 | 渲染端 `univer-sync.ts:1630-1636,2370-2376,6513-6521`；宿主 `workstudio-host.ts:811-826`；桥 `bridge.ts:193`；`page.ts:257`；`wasm-read.ts:120-135,211-222`；Rust `protocol.rs:41-53,578-601`、`types.rs:544-552` |
| G6 | `open` 未传 `progressive: true`；wasm 单线程构建 `THREADS=false` 导致 progressive 恒关，首次读表内联整表索引 | `sessions.ts:91-96`；`protocol.rs:32-40`（默认 false）；`build-wasm.mjs:39`；`lib.rs:186,335,398`；`index_scheduler.rs:117-176` |
| G7 | 主进程整份读/整份解析旁路：redactions（每次开页）、links、queries、pivots、audit；`readExternalLinkUsage` 仍 `parseWorkbook` | `redactions.ts:35-53`、`links.ts:44-47,~275`、`queries.ts:15-30`、`pivots.ts:30-52`、`read-wasm.ts:326`、`App.tsx:5580` |
| G8 | 加密/CSV/草稿恢复整份进内存且缺少前置上限 | `crypto.ts:16,43,67-99`（`forgetUnlocked` 零调用）、`csv-source.ts:120-133`、`page/main.ts:163-181,22,199` |
| G9 | 渲染端未接的宿主 API：row outline 空实现、findWorkbookCells 空实现、无宿主侧 range 上限校验、`status` 无 `degraded` | `workstudio-host.ts:953-958,968`、`page.ts:257`、`page.ts:170-190`（文档 `xlsx-design.md:522` 声称有） |
| G10 | 大文件测试只覆盖 16 万格（16000×10），未覆盖 500K/87MB 级与崩溃/超时/透传 | `tests/large-file.test.mjs:38-39` |

### 2.3 1M 行会撞到的硬限制（架构必须现在预留）

| 编号 | 限制 | 位置 | 1M 行影响 |
| --- | --- | --- | --- |
| L1 | `MAX_FILE_BYTES = 150 MB` 硬拒 | `ref.ts:25,88-89` | >150 MB 文件直接打不开 |
| L2 | 保存路径整表 JS 解析/重建（`baselineOf` + `planCellEditsToXlsx`） | `page.ts:433,535`、`gateway.ts:23-65` | 1M 行 sheet XML 数百 MB，V8 字符串上限/主进程内存爆 |
| L3 | `streamPatches: []` 从不使用；返回值整份回读 + 双份比对 | `archive.ts:59,62`、`shared/zip-raw.ts:20-50` | 1M 行保存内存 2–3× 输出体积 |
| L4 | `MAX_EXTRACTED_ENTRY_BYTES = 500 MB`（非流式补丁 entry） | `archive.rs:29,162-169` | 1M×20 列 sheet XML 可能超 500 MB → 必须走 `stream_patch`（`stream_patch.rs:1-20` 注释即为此设计） |
| L5 | saveCommit 把所有 chunk 合并为一整块 `Uint8Array` | `page.ts:340-365` | 300 MB 输出再 +300 MB 内存 |
| L6 | wasm 单线程、无 progressive、无真取消 | `build-wasm.mjs:39`、`wasm.rs:19-22` | 1M 行首次索引按 500K/21MB≈18s 线性外推约 1–4 分钟，且不可取消 |
| L7 | wasm32 线性内存上限 4 GB、与宿主 main 同进程余量小 | `wasm-worker.ts` | 保存/重算/大 JSON 易触顶 |
| L8 | 页面查找/错误检查 `MAX_SCAN_CELLS = 400_000` 截断 | `editor/workbook-search.ts:31`、`lazy-find.ts:931`、`error-checking.ts:75` | 10.5M 格只覆盖 ~4% |
| L9 | 引擎查找 `MAX_FIND_MATCHES=100k`、`FIND_TIME_BUDGET=8s`；项目 `findProjection` 轮询 20×250ms | `find.rs:14,17`、`read-wasm.ts:238-277` | 1M 行查找必须游标续页，超时不能静默截断 |
| L10 | 会话 LRU 2 + 每表 4096 chunk（256 行/块）+ 保存临时文件 | `sessions.ts:37`、`lib.rs:69`（CHUNK_ROW_COUNT）、`csv-source.ts:165-177` | 临时磁盘可达 GB 级 |
| L11 | 渲染端预算（完整加载 1M 格 / 10M grid、重算 64MB / 2M 格、自动全量 500k/2M） | `app-constants.ts:67-91`、`univer-sync.ts:2927-2934` | 1M×10=10.48M 已超 `FULL_LOAD_MAX_GRID_CELLS=10M`（应拒绝，需文案与测试） |
| L12 | CSV 物化上限 64 MB、页面直读上限 64 MB | `ref.ts:27`、`csv-source.ts:128-133`、`page/main.ts:22,199` | 1M 行 CSV 必须前置拒绝，不能半路 OOM |
| L13 | 引擎预算：`STORED_CELL_COUNT_BUDGET=2M`、`DISK_THRESHOLD=32MB`、`PREFETCH_CACHE_BUDGET=256MiB`、`COLUMN_CACHE_BYTES=96MB` | `workbook.rs:656`、`shared_strings.rs:4`、`index_scheduler.rs:256`、`filter.rs:11` | 需验证 1M 行下计数/磁盘分页/预取缓存行为 |

---

## 3. 总体架构

### 3.1 分层

```text
┌──────────────────────────── 渲染进程（插件页面，vendor 渲染层）────────────────────────────┐
│ Univer Sheets（窗口化 ±80 行/±8 列、90k 分批、load-perf-patches、full-load 预算）            │
│   │ window.desktopApi.*（页内宿主适配：src/editor/workstudio-host.ts）                      │
│   ▼
│ page/bridge.ts + page/main.ts + page/agent.ts（→ window.workStudio.command('xlsx','xlsx','page')）│
└───────────────────────────────────────┬──────────────────────────────────────────────────┘
                                        │ 页面命令（已有通道）
┌───────────────────────────────────────▼──────────────────────────────────────────────────┐
│ 插件引擎（dist/engine.js，与宿主 main 同进程；commands/page.ts 单入口）                      │
│  · 租约/令牌 state.ts   · 读投影 read.ts / read-wasm.ts / read-layout.ts                   │
│  · 读资源 resource.ts   · 写 gateway.ts / archive.ts / recalc.ts                           │
│  · 会话 sessions.ts（(ref,version) → sessionId，LRU）                                      │
│  · 预算与限制 limits.ts（新增）                                                             │
│  · 随机读 zip：shared/zip-raw.ts（新增 fs 随机读）                                          │
│  · Transport 抽象（新增）：engine/transport.ts                                              │
│       ├─ WasmWorkerTransport（默认降级 / 小表）：wasm.ts + wasm-worker.ts + xlsx-engine.wasm │
│       └─ NativeSidecarTransport（1M 主线）：sidecar.ts + dist/native/<platform>/xlsx-sidecar │
└───────────────────────────────────────┬──────────────────────────────────────────────────┘
                                        │ JSON-line / worker postMessage
┌───────────────────────────────────────▼──────────────────────────────────────────────────┐
│ Rust 引擎（vendor GenOffice xlsx-engine，未改动语义；Rust 补丁仅经 build-wasm 锚点/本仓 wrapper）│
│  open / read_range / find_cells / filter_rows / recalc_cells / save_archive(stream_patches)  │
│  256 行分块索引 · 三档调度 · sharedStrings 32MB 磁盘分页 · 进程/线程隔离                     │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 关键设计决策

| 决策 | 内容 | 理由 |
| --- | --- | --- |
| D1 Transport 抽象先行 | Phase 0 就引入 `EngineTransport`（`invoke(request, opts) / close() / events`），`wasm.ts` 作为其一实现；sidecar 只是第二个实现 | 500K 现在的修复不返工；1M 只需插新实现 |
| D2 当前 500K 留在 wasm worker，1M 切换原生 sidecar | wasm 保留为「无原生二进制/小表」降级；**大文件阈值以上若 wasm 单线程无 progressive 则明确拒绝**（避免“能打开但索引几分钟”） | 单线程 wasm 无法提供 progressive/后台索引/可取消/进程隔离（`lib.rs:186,335`） |
| D3 体积策略分层 | 取消按 zip 体积一刀切拒；**按路径**设上限：整份进内存的路径（TS 解析/JS 保存/加密/CSV/草稿）保留小上限；流式读/流式保存按磁盘与内存预算放行 | 1M 行文件 100–300 MB，体积本身不是问题，整份进内存才是 |
| D4 保存必须双轨 | 小 sheet / 现有测试继续 replacement；超过阈值（解压 >64–128 MB 或涉及超大 sheet）走 `save_archive.streamPatches`（Rust 已实现 `stream_patch.rs`） | 1M 行 JS 无法持有整表 XML（`stream_patch.rs:1-20` 注释） |
| D5 读/写都不整份吞吐 | 读：`fs.open` 随机读 zip；写：`save_archive` 按路径+流式补丁，输出不回读整份；分块上传边收边写盘 | 主进程常驻内存不随文件大小线性增长 |
| D6 能力位诚实上报 | `meta/degraded` 明确 `single-thread-full-index` / `cancel-unavailable`；`status` 返回 `degraded` 与上限；`sheet.progressive` 透传引擎真值 | 渲染端按真值选路径（`App.tsx:5411` 用 `sheet.progressive`） |
| D7 错误分层与可恢复性 | 错误码区分 `engine.crashed` / `engine.timeout` / session-lost / `command.too-large` / `command.unsupported`；仅真正不可用才降级本地 | 修复 G1/G2/G3 的“一崩永崩” |

---

## 4. 详细设计

### 4.1 生命周期与崩溃自愈（G1/G2/G3）

**现状问题链**：worker 崩 → `cached=null` 但 `sessions.entries` 留旧 sessionId → 新 worker 每请求 `Unknown workbook session.` → `readWasmRange` 包成 `command.invalid` → 宿主 `noteReadFallback` 永久 `rangeSource='local'` → 空占位网格；渲染端恢复开关依赖 `onSidecarCrashed`（空实现）且 `state.file.path` 为空。

**设计**：

1. `sessions.ts` 缓存与引擎实例绑定：
   - 导出 `resetSessions()`（已有）并在 `wasm.ts onDeath`、`resetWasmEngine`、sidecar 退出处理里调用；
   - 更彻底：把 `entries/opening` 挂到每个 `WasmEngine`/`EngineTransport` 实例上（弱引用/闭包持有），实例销毁即失效。
2. 事件契约（新增，复用 `<pluginId>/events`）：
   ```ts
   // 引擎 → 页面（scope.events.emit，需 try/catch：资源 worker 线程无 scope）
   scope.events.emit('sidecar-crashed', {
     reason: 'crash' | 'timeout' | 'kill',
     message?: string,
     engine: 'wasm' | 'sidecar',
   })
   ```
   - 页面侧：`page/agent.ts`（或新建 `page/host-events.ts`）在现有 `onUpdate` 里增加独立分支（**不改** `event==='request'` 过滤），调用已注册的 `onSidecarCrashed` 回调。
3. `workstudio-host.ts`：
   - `onSidecarCrashed(cb)` 保存/移除回调（vendor `App.tsx:1503-1504` 会注册 `noteSidecarCrash`）；
   - `reopenWorkbook(path)`：清 `rangeReads`、`rangeSource='engine'`、重新 `bridge.meta()` → `fileFromMeta()`，返回重建后的 file；
   - `fileFromMeta` / `buildWorkbookFile` 补 `path: options.data.ref`（只放 ref，不放绝对路径），满足 `univer-sync.ts:2287-2289` 的 `state.file.path` 判据；
   - `noteReadFallback` 分层：可恢复错误（`engine.crashed` / `engine.timeout` / session-lost）**不**置 `rangeSource='local'`，直接抛给渲染端触发 `recoverSidecarSession`；仅 `command.unsupported` 等真降级才改本地。
4. `wasm-read.ts:224-229`：`readWasmRange` 保留引擎错误码（不要把 `engine.*` / `Unknown workbook session.` 统一包成 `command.invalid`）。

**测试**：`tests/crash-recovery.test.mjs`：模拟 worker 退出/`resetWasmEngine` 后同一 ref 再读成功；断言事件发布；断言可恢复错误不触发本地降级。

---

### 4.2 超时、取消与回收（G4）

**现状**：`wasm.ts:214-235` 无超时；`wasm-worker.ts` 串行同步；`wasm.rs:19-22` 单线程 Cancel 只能命中下一请求；`state.ts:194` 的 30s 是引擎→页面方向。

**设计**：

```ts
// engine/transport.ts
export interface EngineRequestOptions {
  timeoutMs?: number
  cancellable?: boolean
}
export interface EngineTransport {
  readonly kind: 'wasm' | 'sidecar'
  invoke<T>(request: Record<string, unknown>, opts?: EngineRequestOptions): Promise<T>
  openSession(file: { ref: string; hash: string; path: string }): Promise<SessionInfo>
  // ...
}
```

- 预算表（`limits.ts`，可被 `scope.settings.get('xlsx.engineTimeouts')` 覆盖）：

| command | 默认预算 | 备注 |
| --- | --- | --- |
| `open` | 60 s | 1M 行元数据扫描 |
| `read_range`（wasm 非 progressive） | 180 s | Phase 2 sidecar 后收紧至 30 s |
| `find_cells` / `filter_rows` | 120 s | 引擎内部已有 8 s 时间片，靠游标续页 |
| `read_formula_cells` | 60 s | |
| `recalc_cells` / `save_archive` | 180 s | |

- 超时动作（wasm）：`worker.terminate()` → `cached=null` → `resetSessions()` → `cleanupRuntimeDir()` → 拒绝所有 pending（`code:'engine.timeout', retryable:true`）→ 发 `sidecar-crashed{reason:'timeout'}`。
- sidecar：先发 `Cancel{targetRequestId}`（`protocol.rs:83-86` 已有），宽限期后再 `kill`；`close` 不因超时被跳过。
- `sessions.ts` 在飞 `opening` Promise：由 `failAll`/terminate 收尾，`finally` 里 `opening.delete(key)`。
- 启动就绪超时保持 30 s（`wasm.ts:130-160`）；启动失败回退（wasm 进程内实现仅作测试兜底，生产走 worker）。

**测试**：注入永不返回的 fake worker → 断言预算内 reject `engine.timeout`、旧 worker 被终止、下一请求在新 worker 成功。

---

### 4.3 协议字段透传与 range 上限（G5/G9）

**设计**：

1. 全链路透传渲染端请求字段（`mode: 'wait'|'viewport'|'status'`，`foreground`，`preloadPlan`）：
   - `workstudio-host.ts:811-826 readWorkbookRange`：不裁剪字段，`invokeRead` 带上；`RangeCache` key 改为
     `` `${sheetId}:${mode ?? 'wait'}:${foreground ? 1 : 0}:${JSON.stringify(range)}` ``；`mode==='status'`、`preloadPlan`、未 `indexingComplete/metadataReady` 一律不缓存。
   - `page/bridge.ts:193`：`range(sheetId, request)` 透传整个对象。
   - `engine/commands/page.ts:257`：校验 `mode` 枚举；计算 `rows*cols`，超过 `MAX_RANGE_CELLS = 100_000`（与 `univer-sync.ts:4088-4091` 对齐）直接 `invalid('command.invalid', …)`；校验边界（`0 ≤ start ≤ end`，`row < 1_048_576`，`col < 16_384`）。
   - `engine/wasm-read.ts:211-222`：`readWasmRange(battery, sheetId, bounds, { mode, foreground })` 在请求体带 `mode`（camelCase 值）、`foreground`；新增 `wasmPreloadPlan()` 走 `{ command:'read_range', preloadPlan: true, … }`（`protocol.rs:578-585` → `read_preload_plan`）；侧车/引擎不支持时返回 `command.unsupported`，渲染端已有 `preloadGridRanges` 兜底（`univer-sync.ts:6538`）。
2. 渲染端补齐（全部在插件内）：
   - `workstudio-host.ts:958 readWorkbookRowOutline`：接引擎 `{command:'read_row_outline', sessionId, sheetId}`（`protocol.rs:75-82`），失败回退空。
   - `workstudio-host.ts:953 findWorkbookCells`：接引擎 `find_cells` 分页（与大文件 find 同源）。
   - `page.ts:170-190 status`：返回 `degraded`（wasm 时 `['cancel-unavailable','single-thread-full-index']`）与 `limits`（`maxRangeCells`、`maxFindMatches` 等），兑现 `docs/xlsx/xlsx-design.md:522` 的承诺。

---

### 4.4 progressive 与 Transport：500K → 1M 的演进（G6/L6/L7）

**设计**：

1. **立即可做**：`sessions.ts:91-96` open 请求加 `progressive: true`（Rust `protocol.rs:32-40` 默认 `false`；GenOffice `sheets-main.ts` 始终传 true）。wasm 下因 `THREADS=false`（`lib.rs:186,335`）仍得到 `progressive=false`，无副作用；sidecar 上线即生效。
2. **Wasm 降级保护（500K 过渡期）**：`limits.ts` 定义 wasm 可承接范围（默认：文件 ≤ 100 MB 且 单元格 ≤ 2,000,000 且行数 ≤ 200,000；可配置）。超出且 sidecar 不可用 → 打开即 `command.too-large`（文案：需要完整引擎/安装插件完整版），**不进入**“打开后索引几分钟”。同时 `status/meta` 返回 `degraded:['single-thread-full-index']`。
3. **Sidecar 主线（1M 必需，Phase 3）**：
   - `engine/sidecar.ts`：`child_process.spawn` `dist/native/<platform>-<arch>/xlsx-sidecar[.exe]`，stdin/stdout 行 JSON（`main.rs` 协议见 `protocol.rs`，含 `Cancel`、`RecalcWorker`、`THREADS=true`）；解析/组装/取消/退出监听；stderr 保留最近 8 KB 供诊断。
   - 路径查找：`dist/native/<platform>-<arch>/`，缺失→回退 wasm；`verify.mjs` 断言产物存在与协议版本一致。
   - 会话：`sessions.ts` 的 `materialize` 对普通 xlsx 仍 `copyFile`；对超大文件可配置「只读直连源文件」（用 `(path, size, mtime, hash)` 失效判定，避免 2× 磁盘拷贝）；LRU 对大文件降为 1。
   - 打包：`scripts/pack.mjs` 支持 `dist/native/**` 随包 + sha256 自证（参照现有 wasm 自证块 `pack.mjs:134-153`）；平台矩阵先 Windows x64，再扩 macOS/Linux。
   - 降级策略：sidecar 启动失败/被杀 → 重试一次 → 失败则回退 wasm（受 wasm 上限约束，超限则明确拒绝并提示）。
4. **备选（仅当不能分发原生二进制）**：单线程 wasm 增量索引补丁（`build-wasm.mjs` 锚点补丁：`index_scheduler.rs demand(sheet, until_row)` 解析到请求 chunk + 前瞻即返回；`lib.rs` Wait 模式在 `!THREADS` 下返回 `indexingComplete=false`、`sheet.progressive=true`）。仅解决“首屏慢”，不解决保存/查找/并发/进程隔离，故 1M 不以此为唯一方案。

**测试**：`tests/engine-transport.test.mjs`（两种 transport 同一组契约用例：open/read_range/status/find/filter/cancel/crash/restart）；sidecar 下 1M 行 gated 基准见第 6 节。

---

### 4.5 读路径去整份读写（G7/G8）

1. **`shared/zip-raw.ts` 新增随机读**（保留内存版 `rawZipEntries` 供 `driftedEntries` 小文件用）：
   ```ts
   export interface ZipPartIndex {
     name: string; method: number;
     compressedOffset: number; compressedSize: number; uncompressedSize: number;
   }
   export async function listZipPartsFromPath(path: string): Promise<Map<string, ZipPartIndex>>
   export async function readZipPartFromPath(path: string, part: string): Promise<Uint8Array | null>
   ```
   实现：`fs.open` → 读尾部 `min(size, 22 + 0xFFFF + 64KB)` 找 EOCD（遇 zip64 → 明确回退/报错并记日志）→ 读中央目录 → 按需读 local header + 压缩段（`fflate.inflateSync` 解压目标 part）→ 关闭 fd。
2. **替换调用点**：
   - `redactions.ts:35-53` → 只读 `xl/gxRedactions.json`；结果按 `(ref, hash)` 做 2 项 LRU 缓存（页面每次打开都会调，`App.tsx:5580`）。
   - `links.ts:44-47` → 只读 workbook/rels/externalLink 部件。
   - `queries.ts:15-30` → 只读 `xl/connections.xml` 及 rels。
   - `pivots.ts:30-52` → 只读传入的 pivotTable/pivotCache/slicer 部件（inflate 仅目标 entry）。
   - `read-wasm.ts:326 auditProjection` → `listZipPartsFromPath`。
   - `links.ts:readExternalLinkUsage`：**去掉 `parseWorkbook`**。大文件分支走引擎：`wasmFormulaCells`（或 `find_cells('[')` 分页）收集含 `[n]` 的公式；小文件保留原路径；无 wasm/超预算 → `command.too-large`（提示改用页面面板），不再主进程整包解析。
3. **内存/生命周期治理**：
   - `crypto.ts`：`unlockPath` 前置体积上限；`unlocked` 加容量/LRU；`page.ts` 的 `detach`/`close`/`saveCommit` 调 `forgetUnlocked`（现零调用，`crypto.ts:43`）。
   - `csv-source.ts:sourceOf`：先 `stat` 预检（超限直接 `command.too-large`），再物化；`PAGE_PARSE_BYTES`（`ref.ts:27`）前移检查。
   - `page/main.ts:163-181` 草稿恢复：`draft.byteLength > MAX_INLINE_BYTES` 时丢弃草稿并提示，不 `parseWorkbook`。
   - `page/main.ts:189-230` 非流式回退整份字节（`bridge.bytes()` 分块）仅用于 ≤64MB 且 wasm 不可用的场景，保持上限。

---

### 4.6 保存路径流式化（L2/L3/L4/L5）

**当前路径**：`page.ts saveCommit`（拼整块）→ `baselineOf` 整份读 → `planSaveRequest`（`createBufferEntrySource(Buffer.from(baseline))` + `planCellEditsToXlsx`，`gateway.ts:23-65`）→ `saveViaWasm`（`streamPatches: []`、结果 `readFile` 整份回读、`driftedEntries` 双份比对）→ 写盘。

**设计（分两档）**：

- **档 1（500K 当前，保留现有语义）**：小/中表继续 `replacement` 路径；但把「整份读基线」改为 `save_archive` 直接读源路径 / 或按需读（Phase 1 可先做最少改动：`baselineOf` 已走 `copyFile` 的会话文件？保存仍读整份；500K/87MB 可接受，但要加内存保护与超时）。
- **档 2（1M 必需，Phase 4）**：
  1. **行补丁规划器**（新 fork：`packages/xlsx/src/genoffice/xlsx-gateway/src/gateway/sheet-row-patch.ts`）：
     - 输入 `edits/structuralOps`（以及必要上下文：styles/sharedStrings），输出
       ```ts
       { part: string; program: { rows: Array<{ row: number; cells: Array<{ col: number; xml: string }> }> } }
       ```
       行的 `xml` 为最终序列化 `<c>`（与 Rust `stream_patch.rs` 的 `CellUpsert` 契约一致：`col` 1-based 升序、行 1-based 升序）。
     - 触发条件：目标 sheet XML 解压预计 >64–128 MB，或表行数/单元格数超过阈值（`limits.ts`），或 replacement 字符串将超过安全上限。
  2. **`archive.ts`**：把 `streamPatches` 从 `[]` 填为补丁程序临时文件路径（`StreamPatchEntry` 见 `protocol.rs:109-118` / `archive.rs:59`）；仍传 replacements/removals/additions；结果按文件路径返回，不 `readFile` 整份回读。
  3. **流式校验**：`driftedEntries` 增加「文件到文件」版本：读两侧中央目录，逐 entry 流式比较压缩流（chunk 读，不整份进内存）；或对小文件保留内存版。
  4. **分块上传**：`saveBegin/saveChunk/saveCommit` 契约不变，但 `saveCommit` 不合并成大数组：收到 chunk 顺序写临时文件（或落盘后交给 `save_archive`）。
  5. **无法用行补丁表达的超限操作**（整表样式/删大量行/重排/超出 `MAX_PATCHED_CELLS = 4M`，`stream_patch.rs:54`）→ `command.too-large`，提示改用更小范围导出。
  6. Rust 限制对齐：`MAX_EXTRACTED_ENTRY_BYTES = 500 MB`（`archive.rs:29`）只管非流式补丁 entry；`MAX_ROW_BYTES = 64 MB`、`MAX_CELL_XML_BYTES = 4 MB`（`stream_patch.rs:49-51`）；超限明确报错。

**测试**：`tests/save-streaming.test.mjs`：构造超阈值 sheet（可用较小阈值覆盖），断言走 streamPatches、未改 entry 压缩流逐字节不变（复用 `driftedEntries` 语义）、`file-to-file` 校验一致；1M gated 保存基准。

---

### 4.7 预算与拒绝矩阵（`engine/limits.ts`）

```ts
// 实现位置：packages/xlsx/src/engine/limits.ts
export interface XlsxLimits {
  // 协议/结构
  maxRangeCells: 100_000                   // 与渲染端 MAX_RANGE_CELLS 对齐
  maxFindMatches: 100_000                  // 与 find.rs 对齐
  maxRows: 1_048_576                       // Excel 结构上限
  maxColumns: 16_384
  // wasm 降级（无 sidecar 时）：当前目标 500K/87MB 必须能走 wasm
  wasmMaxBytes: 150 * 1024 * 1024          // 与 MAX_FILE_BYTES 一致
  wasmMaxCells: 25_000_000                 // P2-2：覆盖 1M×20；实测峰值 RSS ~712MB
  wasmMaxRows: 1_048_576
  // 整份进内存的路径
  maxUnlockBytes: 100 * 1024 * 1024
  maxCsvSourceBytes: 64 * 1024 * 1024
  // 超时（每命令；wasm/ sidecar 共用，可经设置覆盖）
  timeouts: { open: 60_000; readRange: 180_000; find: 120_000; filter: 120_000; formulas: 60_000; recalc: 180_000; save: 180_000; default: 120_000 }
}
// 其余阈值（TS 解析 8 MiB/15 万格、PAGE_PARSE_BYTES 64 MiB、MAX_INLINE 64 MiB）
// 继续留在各自模块；Phase 3 sidecar 上线后再收紧 wasmMax*。
```

- 所有上限通过 `scope.settings.get('xlsx.limits', defaults)` 可覆盖（**不改 SDK**：`PluginScopeSettings` 已存在）。
- `tierOf(size)` 扩展：`normal(≤64MB) | oversized(≤1GiB) | huge(>1GiB 拒绝)`（与现有 `readOnlyOversized` 兼容迁移）。
- 操作/上限矩阵（用于实现与测试）：

| 操作 | 500K×10（5M 格） | 1M×10（10.5M 格） | 1M×20（21M 格） |
| --- | --- | --- | --- |
| 打开 / 滚动 / 编辑 | ✅ | ✅（sidecar） | ✅（sidecar） |
| 保存 | ✅ replacement | ✅ streamPatches | ✅ streamPatches（必须） |
| 筛选 / 查找 | ✅ filter_rows / find_cells 分页 | ✅ 游标续页 | ✅ 游标续页 |
| 用户主动完整加载 | ❌ 超 1M 格 / 10M grid → 拒绝（`appFullLoadTooLarge`） | ❌ grid 10.48M > 10M → 拒绝 | ❌ 拒绝 |
| 公式重算 | ❌ 超 64MB/2M 格 → 用缓存值 | ❌ | ❌ |
| 打印 / PDF / CSV 导出 / 排序 / 移动 / 替换 | 需完整加载 → 超限拒绝并提示 | 拒绝 | 拒绝 |
| 页面错误检查 | 需改引擎分页 | 引擎分页 | 引擎分页 |
| 无 sidecar（仅 wasm） | ≤ wasm 上限则打开，否则明确拒绝 | 拒绝并提示安装完整引擎 | 拒绝 |
| 加密 > 100MB / CSV > 64MB / 草稿 > 64MB | 明确拒绝 | 拒绝 | 拒绝 |

---

### 4.8 渲染端接线与 1M 行验证（G9/L8/L9/L11）

1. **查找**：`lazy-find.ts` / `error-checking.ts` 在流式大表上改为调用引擎 `find_cells`（经宿主/页面桥），分页游标（`complete/nextCursor`），不再受 `MAX_SCAN_CELLS = 400_000`（`workbook-search.ts:31`）静默截断；`read-wasm.ts:238-277 findProjection` 对齐 `find.rs` 的 8s 时间片/100k 上限，输出 `complete/nextCursor/truncated`，不把轮询超时当完整结果。
2. **行分组**：接 `read_row_outline`（4.3）。
3. **1M 行渲染**：验证 vendor 大表补丁在 1,048,576 行下的表现：
   - `installSparseRowGeometry()`（≥10 万行且无筛选时复用统一几何缓存，`load-perf-patches.ts`）；
   - `installRangeThemeVisibilityGate()`（≥10 万行不预建整表行可见性缓存）；
   - `installHeaderUnhideDebounce()`；
   - `streamed-column-width.ts`；
   - 已知边界：带筛选/隐藏行时 `installSparseRowGeometry` 走 Univer 原生路径（大表筛选后滚动成本需实测）。
4. **预算边界**：`FULL_LOAD_MAX_GRID_CELLS=10,000,000`（`app-constants.ts:80`）在 1M×10=10.48M 即触发拒绝（预期行为）；`RECALC_MAX_FILE_BYTES=64MB`/`RECALC_MAX_GRID_CELLS=2M`（`univer-sync.ts:2927-2934`）自动关重算；确认 `workbookCellCounts`（`load-budget.ts:31-44`）在 Rust 超 `STORED_CELL_COUNT_BUDGET=2M` 不报精确计数时按包围盒计算并给出正确提示。

---

### 4.9 错误码与事件

| 码/事件 | 触发 | 可恢复 | 前端表现 |
| --- | --- | --- | --- |
| `engine.crashed` / 事件 `sidecar-crashed` | worker/sidecar 退出 | 是（一次） | 触发 `recoverSidecarSession` 自动重建会话并重试读 |
| `engine.timeout` | 请求超预算 | 是 | 提示+重试；引擎已回收重建 |
| session-lost（`Unknown workbook session.`） | 引擎重建/session 过期 | 是 | 清缓存重 open 一次 |
| `command.too-large` | 超体积/格数/补丁上限 | 否 | 明确文案（具体限制值与建议） |
| `command.unsupported` | 引擎不支持该 op | 否 | 降级路径（本地/缓存值） |
| `engine.unavailable` | wasm/sidecar 不可用 | 否（看提示） | `status.degraded` 说明原因 |

---

## 5. 分阶段实施计划

### Phase 0（0.3.19，止血，先交 500K）
- G1/G2/G3 崩溃自愈链路（4.1）+ G4 超时与回收（4.2）+ G5/G9 透传/上限/status（4.3）+ G6 的 `progressive:true`（4.4.1）；
- 引入 `EngineTransport` 抽象（wasm 实现），为 sidecar 预留；
- `limits.ts` 雏形 + **wasm 降级上限**（4.7，先在侧车未上线时保护 500K 过渡）；
- 验收：现有 `tests/large-file.test.mjs` + 新增 crash/timeout/transport 契约测试通过；16 万格与 50 万行夹具的手工/基准冒烟通过。

### Phase 1（0.3.19 后续/0.3.20，去整份读写）
- `zip-raw.ts` 随机读 + 替换 5 处（4.5）；`readExternalLinkUsage` 去 `parseWorkbook`；
- redactions 缓存、unlocked LRU/`forgetUnlocked`、CSV 预检、草稿上限；
- 渲染端接线：`read_row_outline`、`findWorkbookCells`；
- 验收：打开 87MB 文件主进程不再整份 `readFile`（可用日志/断点或内存断言）；链接/脱敏/查询/透视回归测试通过。

### Phase 2（0.3.20，500K 体验收敛）
- 查找/错误检查走引擎分页（4.8.1）；`findProjection` 游标/完整性；RangeCache、preloadPlan 生效；
- 500K/87MB 基准脚本与 gated 用例（第 6 节）；`verify.mjs`/`pack.mjs` 自证断言；
- 验收：50 万行/87MB — 打开至首屏可用（含首次索引）≤ 目标值（建议：meta ≤ 10s、首屏 ≤ 30s，wasm 降级下；sidecar 后首屏 ≤ 2s）；主进程事件循环滞后 <100ms；峰值 RSS 记录入基准。

### Phase 3（0.3.21，1M 前提：原生 sidecar 主线）
- `EngineTransport` 增加 `NativeSidecarTransport`（4.4.3）；打包/校验/回退；取消/超时/重启；LRU/直连源文件策略；磁盘预算与清理；
- 放开体积上限（`limits.ts` 分层，wasm 仍受降级上限）；
- 验收：1M 行/300MB `open/meta` ≤ 15s，首屏 ≤ 2s，杀 sidecar 自动恢复一次，临时目录关闭后清理。

### Phase 4（0.3.22，1M 编辑保存 + 渲染门禁）
- 4.6 档 2：行补丁规划器 + `streamPatches` + 流式校验 + 分块落盘；
- 4.8.3 1M 行渲染验证与补丁；4.7 矩阵全量文案/i18n；`exportCsv`/打印拒绝提示；
- 验收：1M×10 与 1M×20 保存 ≤ 20–30s、内存不随表大小线性增长、未改 entry 逐字节一致、拒绝路径全部有明确提示。

---

## 6. 测试与基准

### 6.1 自动化测试（`packages/xlsx/tests/`）

| 文件 | 覆盖 |
| --- | --- |
| `large-file.test.mjs`（扩展现有） | 16 万格现状 + 新增 500K gated（`XLSX_LARGE_TEST=1`）：wasm 投影/apply 拒绝/index note/grep/find/range 上限 |
| `crash-recovery.test.mjs`（新） | worker 退出/重置、sessions 复位、事件发布、可恢复错误不降级、reopenWorkbook 重建 |
| `engine-timeout.test.mjs`（新） | 超时→terminate→回收→下一请求成功；预算可配 |
| `page-transport.test.mjs`（新） | `mode/foreground/preloadPlan` 透传、`MAX_RANGE_CELLS`、RangeCache key、status degraded |
| `zip-random-read.test.mjs`（新） | 随机读只读目标 entry；zip64 回退；大无关 entry 不整份读 |
| `external-links.test.mjs` / `redactions`（扩展） | 改随机读后输出等价；1M 分支不调用 `parseWorkbook` |
| `save-streaming.test.mjs`（新，Phase 4） | 超阈值走 `streamPatches`；I1（未改 entry 压缩流逐字节不变）；流式校验一致 |
| `transport-contract.test.mjs`（新，Phase 3） | wasm 与 sidecar 同组契约用例（open/range/status/find/filter/cancel/crash/restart） |

### 6.2 基准与门禁

- `packages/xlsx/scripts/generate-large-xlsx.mjs`：流式生成 50 万 / 100 万行 xlsx（不能自己 OOM；参考 `tests/large-file.test.mjs` 的 `largeWorkbook()` 与 vendor `generate-large-xlsx.ts`）。
- `packages/xlsx/scripts/benchmark-large-xlsx.mjs`：输出 open / 首屏 range / 连续滚动 / find / filter / 保存耗时，主进程 RSS、worker/sidecar RSS、临时磁盘峰值。
- `verify.mjs`：`dist/wasm-worker.mjs`、`xlsx-engine.wasm` sha 与 `xlsx-engine.json` 协议版本、`dist/native/**`（Phase 3 起）存在性/哈希断言；`pack.mjs` 保持 build.json/distHash/wasm sha 自证。
- CI：日常跑单测+verify；`XLSX_LARGE_TEST=1` 与 benchmark 在 nightly/发布前跑，记录基线并设回归阈值。

---

## 7. 发布与回退

- 版本节奏：0.3.19（Phase 0+1）→ 0.3.20（Phase 2）→ 0.3.21（Phase 3）→ 0.3.22（Phase 4）；每步 `pnpm build:xlsx && pnpm verify:xlsx && pnpm test:xlsx`，打包后 `verify:zips`。
- 回退开关（`scope.settings`，无需改代码）：`xlsx.engine.forceWasm`、`xlsx.limits.*` 覆盖、`xlsx.transport`；失败时回退 wasm（受降级上限）而不是崩溃。
- 灰度：Phase 3 起原生二进制先 Windows 单平台；无二进制平台自动走 wasm 降级。

---

## 8. 风险登记

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 先放大体积上限但 sidecar 未上线 → 打开后索引数分钟 | 体验退化 | 顺序强制：Phase 0 先上 wasm 降级上限；Phase 3 才放开 |
| Rust 锚点补丁随 vendor 升级失效 | 构建失败/行为漂移 | `build-wasm.mjs` 锚点断言 fail loud + 1M gated 用例 |
| 1M 保存 JS 侧行补丁规划与 gateway 语义偏差 | 丢样式/公式 | 复用 gateway 的单元格序列化/样式解析；用现有 save-parity 测试对照；超限明确拒绝 |
| 原生 sidecar 打包体积/签名/杀软/平台矩阵 | 分发成本 | 保留 wasm 降级；平台分阶段；pack 自证 |
| 临时磁盘/内存预算 | GB 级占用 | `limits.ts` 磁盘预算+预检；LRU/直连源文件；关闭清理 |
| 渲染端 1M 行未知性能问题 | 卡顿 | Phase 4 实测 + 可回退到拒绝超大行的明确提示 |
| 崩溃事件与 agent `request` 事件冲突 | 误处理 | 独立 `event: 'sidecar-crashed'` 分支，不改既有过滤 |

---

## 9. 附录

### 9.1 主要改动文件清单

- **引擎**：`src/engine/limits.ts`(新)、`transport.ts`(新)、`sidecar.ts`(新，Phase 3)、`wasm.ts`、`wasm-worker.ts`、`sessions.ts`、`wasm-read.ts`、`commands/page.ts`、`commands/read.ts`、`read.ts`、`read-wasm.ts`、`read-layout.ts`、`links.ts`、`redactions.ts`、`queries.ts`、`pivots.ts`、`crypto.ts`、`csv-source.ts`、`gateway.ts`、`archive.ts`、`recalc.ts`、`resource.ts`、`index.ts`
- **共享**：`src/shared/zip-raw.ts`
- **页面**：`src/page/main.ts`、`bridge.ts`、`channel.ts`、`agent.ts`
- **页内宿主适配（fork）**：`src/editor/workstudio-host.ts`、`lazy-find.ts`、`error-checking.ts`、`i18n/app/*.ts`（文案）
- **gateway fork**：`src/genoffice/xlsx-gateway/src/gateway/sheet-row-patch.ts`(新，Phase 4)
- **构建/打包/测试**：`scripts/build-wasm.mjs`（仅备选增量索引时）、`scripts/build.mjs`、`scripts/pack.mjs`、`scripts/verify.mjs`、`rust/xlsx-engine/wasm.rs`（仅备选时）、`packages/xlsx/scripts/generate-large-xlsx.mjs`、`benchmark-large-xlsx.mjs`、`packages/xlsx/tests/**`

### 9.2 关键常量速查

| 常量 | 值 | 位置 |
| --- | --- | --- |
| TS 解析预算 | 8 MiB / 150,000 格 | `engine/read.ts:45-49` |
| 文件上限（现状） | 150 MiB | `engine/ref.ts:25` |
| 页面直读/物化上限 | 64 MiB | `engine/ref.ts:27`、`page/main.ts:22` |
| chunk 行数 / range 等待 | 256 行 / 750 ms | `lib.rs:69,73` |
| 预取 cache / 行延迟阈值 | 256 MiB / 4096 行 | `index_scheduler.rs:256`、`lib.rs:76` |
| sharedStrings 磁盘分页阈值 | 32 MiB | `shared_strings.rs:4` |
| 存储格计数预算 | 2,000,000 | `workbook.rs:656` |
| 查找上限 / 时间片 | 100,000 / 8 s | `find.rs:14,17` |
| 筛选列缓存 / 分页 | 96 MiB / 200 行 | `filter.rs:11,10` |
| 归档 entry 数 / 解压上限 | 10,000 / 500 MiB | `archive.rs:19,29` |
| stream patch 限制 | 4M 格 / 64 MiB 行 / 4 MiB 格 | `stream_patch.rs:49-54` |
| 渲染端 range 上限 / 分批 | 100,000 / 90,000 格 | `univer-sync.ts:4088-4091,2240` |
| 渲染端窗口 | ±80 行 / ±8 列 | `univer-sync.ts:4633-4642` |
| 完整加载上限 | 1M 格 / 2M 存储格 / 10M grid | `app-constants.ts:67-80` |
| 重算上限 | 64 MiB / 2M 格 | `univer-sync.ts:2927-2928` |

### 9.3 关联文档

- `docs/xlsx/xlsx-design.md` §7（大文件现状与实测）
- `docs/host-sdk-blockers.md` §0.1（L0/L1/L2 分档口径）
- `docs/genoffice-optimization-plan.md`、`docs/xlsx/xlsx-feature-status.md`

---

## 10. 实施进度

### Phase 0（已完成，0.3.19）

| 项 | 落点 | 测试 |
| --- | --- | --- |
| 引擎传输抽象（为 sidecar 预留） | `src/engine/transport.ts`；`WasmEngine extends EngineTransport` | 编译/契约测试 |
| 预算与超时集中（可 `xlsx.limits` 覆盖） | `src/engine/limits.ts` | `tests/engine-resilience.test.mjs` |
| 崩溃自愈：worker 死亡/重置 → `resetSessions()` + `sidecar-crashed` 事件 | `src/engine/wasm.ts`（`shutdown`/`onDeath`/`resetWasmEngine`） | 同上「崩溃自愈」 |
| 请求超时：按命令预算终止 worker → `engine.timeout` → 回收重建 | `src/engine/wasm.ts:invoke` | 同上「超时」 |
| 可恢复错误判定（共享） | `src/shared/engine-errors.ts` | `tests/host-resilience.test.mjs` |
| `read_range` 透传 `mode/foreground/preloadPlan` + 10 万格/行列上限 | `page/bridge.ts`、`engine/wasm-read.ts`、`editor/workstudio-host.ts`、`packages/xlsx/src/engine/commands/page.ts` | `tests/page-transport.test.mjs`、`tests/host-resilience.test.mjs`、`tests/engine-resilience.test.mjs` |
| 渲染端恢复闭环：`onSidecarCrashed` 接 `xlsx/events`；`reopenWorkbook` 重建；`file.path=ref`；可恢复错误不永久降级 | `editor/workstudio-host.ts` | `tests/host-resilience.test.mjs` |
| `open` 始终传 `progressive: true` | `engine/sessions.ts` | wasm 无副作用；sidecar 生效 |
| wasm 降级上限（超限 `command.too-large`）+ `status.degraded/limits` | `engine/read.ts:pageMeta`、`engine/commands/page.ts` | `tests/engine-resilience.test.mjs` |
| 草稿恢复体积上限（64MB，超限丢弃并清草稿） | `page/main.ts` | 代码审查 |
| 测试钩子（不进入 commands.json） | `engine/index.ts` 导出 `__xlsxTest` | 上述测试 |

### Phase 1（已完成；大文件拒绝策略已由 Phase 2 的 wasm 扫描替换）

已完成：
- `shared/zip-raw.ts`：新增随机读（`openZipReader` / `listZipPartsFromPath` / `readZipPartFromPath` / `readZipPartTextFromPath`）、流式部件读取（`openZipPartStream`）、文件到文件 I1 比对（`driftedEntriesFromPaths`）；支持 ZIP64 extra/EOCD（Rust `large_file(true)` 输出可读）。
- `redactions.ts`：随机读 + `(path,size,mtime)` 2 项 LRU 缓存；`queries.ts` / `pivots.ts` / `read-wasm.ts:auditProjection` / `links.ts:readExternalLinks` 随机读（已解锁加密包/zip64 回退旧路径）。
- `links.ts:readExternalLinkUsage`：大文件走引擎 `find_cells` 分页找含 `[n]` 的公式（不再 `parseWorkbook`）；小文件保持整包解析基线。
- `crypto.ts:unlockPath` 体积上限（默认 100MB）+ `unlocked` LRU 2；`page.ts detach` 调 `forgetUnlocked`。
- `csv-source.ts:sourceOf` 先按源体积预检（默认 64MB）；`page/main.ts` 草稿恢复上限 64MB。
- `recalc.ts`：保存前重算体积上限（默认 64MB，`maxRecalcBytes`），超限保留缓存值并提示 `recalc-skipped:…`。

### Phase 2（已完成）

- 引擎协议补齐：`page.ts` 新增只读 op `findCells` / `rowOutline`；`wasm-read.ts` 增加 `wasmFindCells`（`lookIn` 校验/分页上限）与 `wasmRowOutline`。
- 宿主接线：`workstudio-host.ts` 的 `findWorkbookCells` / `readWorkbookRowOutline` 接入 `bridge.findCells` / `bridge.rowOutline`（渲染端 `sidecar-find` 的流式查找不再拿到空结果；行分级/折叠大纲可用）。
- `read-wasm.ts:findProjection`：扫描未完成/时间片用尽时显式标记 `(incomplete)` 与 `data.complete=false`，不再静默当完整结果。
- 基准与生成器：`scripts/generate-large-xlsx.mjs`（流式写 zip，生成器不 OOM）、`scripts/benchmark-large-xlsx.mjs`、`tests/large-file-perf.test.mjs`（`XLSX_LARGE_TEST=1` gated）。
- 实测（本机 500K×4，2,000,000 格，9.6 MB zip）：生成 4.5s、`meta` 3.4s、首个窗口 `read_range` 5.6s、滚动 3 次 17ms、`xlsx.read find` 2.9s、`audit` 4ms、`apply` 拒绝 25ms、RSS 165MB（wasm worker）。

### Phase 3（已完成代码与测试；原生二进制需带 Rust 工具链构建）

- `engine/transport.ts`：`EngineTransport` 抽象（`kind` / `invoke(opts.timeoutMs)` / `close?`）。
- `engine/sidecar.ts`：原生 sidecar 实现（stdio JSON 行协议，`open/read_range/find_cells/filter_rows/read_formula_cells/recalc_cells/save_archive/cancel/close`）：
  - 二进制解析：`XLSX_SIDECAR_PATH` 环境变量（测试/诊断，`.mjs` 用 node 启动）或 `dist/native/<platform>-<arch>/xlsx-sidecar[.exe]`；
  - 超时：先 `cancel{targetRequestId}`（reader 线程插队），cancel 5s 无响应才回收进程；
  - 崩溃：`engine.crashed` + `sidecar-crashed` 事件（宿主清缓存/复位会话/通知页面恢复）；`Unknown workbook session.` 映射 `engine.session-lost`；
  - 无二进制或启动失败自动回落 wasm worker。
- `wasm.ts`：加载顺序 sidecar → wasm worker → 进程内；`activeEngineKind/engineKindNow/engineDegradedReasons`；`resetWasmEngine` 关闭 sidecar 并清会话。
- `pageMeta` / `status`：`engine: 'wasm' | 'sidecar'`，`degraded` 按真实形态上报；体积上限分层（wasm 150MB / sidecar 1GiB，可经 `xlsx.limits` 覆盖）；wasm 降级上限仅约束 wasm。
- 构建/校验：`scripts/build-sidecar.mjs`（无 cargo 默认 skip，`--require` 失败；产物 `dist/native/...` + `sidecar.json` 自证）、`package.json` 增 `build:sidecar`、`verify.mjs` 增 sidecar 产物校验（存在时核对 sha256）。`scripts/pack.mjs` 的 `dist/**` 遍历自动包含原生二进制。
- 测试：`tests/sidecar-transport.test.mjs`（假 sidecar 脚本走同一协议：open/read_range/findCells/rowOutline、超时→cancel→后续请求成功、崩溃→`engine.crashed`+回调、错误码映射）+ `tests/fixtures/fake-sidecar.mjs`。
- 说明：仓库不签入编译产物；Windows/macOS/Linux 发布前分别在对应平台执行 `build:sidecar` 并按现有流程签名。

### Phase 4（已完成：纯单元格编辑的流式保存；复杂编辑回落 gateway）

- `engine/stream-save.ts`：当目标 sheet XML 解压 > `maxInlinePatchPartBytes`（默认 64MB）且请求只包含纯值/公式单元格编辑（无样式/富文本/结构操作等）时：
  - 流式扫描 sheet XML 保留被编辑单元格原有 `s` 样式索引；检测到共享公式则回落旧路径；
  - JS 只生成行补丁 JSON（`StreamPatchProgram`），`save_archive.stream_patches` 交 Rust 逐行拼接；单次补丁格上限 `maxStreamPatchCells`（4M，与 Rust 对齐）；
  - `driftedEntriesFromPaths` 文件到文件逐块校验未改条目压缩流不变（I1）；
  - 输出原子 `copyFile`+`rename` 落盘（大文件不再整份读入 `ctx.fs.write` 字节），哈希用流式 `sha256File`。
- `zip-raw.ts` 支持 ZIP64（Rust `large_file(true)` 输出）；`page.ts` 保存输出/体积上限改用 `maxFileBytes()`（wasm 150MB / sidecar 1GiB 分层）。
- 测试：`tests/save-streaming.test.mjs`（流式路径：样式保留、公式/数值写入、I1 未改条目逐字节不变、跳过重算提示、不走 `ctx.fs.write`；回落路径：清空格仍走 gateway + `ctx.fs.write`）。

### 仍留待后续（明确边界）

- 复杂保存（样式/富文本/结构操作/合并/条件格式/清空格/共享公式）仍走 gateway 整表路径（受 `MAX_EXTRACTED_ENTRY_BYTES=500MB` 与 V8 字符串上限约束）；1M 规模下的复杂编辑需要继续把 planner 下沉/流式化。
- 渲染端错误检查（`error-checking.ts`）仍按 `MAX_SCAN_CELLS=400k` 的 range 扫描（流式查找已走引擎 `find_cells`）；如需 1M 全覆盖错误检查，应同样改走引擎分页。
- 原生 sidecar 的编译/签名/三平台分发未在本环境执行（代码路径与假 sidecar 契约测试已就绪；无二进制时安全回落 wasm）。
- 临时磁盘配额仅做到「引擎重置/崩溃清 runtime 目录 + 单文件上限」，尚无全局磁盘预算告警。
- 大 CSV（>8MB 或 >15 万格）已支持：物化基线走 wasm 流式 `meta/range/find/read`（不再报 `文件 > 8MB` 整包解析错误；实测 17.7MB / 30 万行×6 列可打开）；但 CSV 物化（JSZip 生成基线）与 wasm 首读仍耗时较长（17.7MB 约 `meta 13s + 首窗口 8.5s`），超大 CSV（接近 64MB 源上限）后续可考虑流式物化到临时文件/原生 CSV 扫描；流式大 CSV 的「写回 CSV」需要完整加载（否则明确 `command.too-large`，可另存 xlsx）。
- 1M×10 / 1M×20 gated 基准未纳入本机实测（生成器与架构支持；500K 基线与预算断言已跑通）。

### 打开进度 UI（已完成）与大 CSV 排序入口修正

- 打开进度 UI：
  - 引擎新增 `src/engine/open-progress.ts`：通过既有 `xlsx/events` 广播 `open-progress`（`prepare` / `materialize-csv-read` / `materialize-csv-write` / `engine-open` / `engine-ready`）；CSV 物化直接复用 `csvToXlsxBufferForOpen({ onProgress })`，事件按 ~100ms/2% 节流，不刷爆通道；
  - 启动早期（React 挂载前）`page/index.html` 提供进度卡片（标题/进度条/百分比/阶段/已用秒数），`page/main.ts` 订阅 `open-progress` 按 ref 认领并映射到 22%→88%，同时显示已用时间；
  - React 挂载后 `App.tsx` 的 `workbook-opening-screen` 复用同一组样式显示阶段进度（准备/模型/视图/首屏/索引）与已用秒数；`src/editor/main.tsx` 以 `queuedWorkbookAtBoot={true}` 启动覆盖层，消除首帧空白；
  - i18n 23 个语言 shard 新增 `appOpeningStage*` / `appOpeningElapsed` 等键。
- 大 CSV 排序：流式会话里点击 Ribbon 升序/降序或自定义排序「确定」时，`App.tsx` 在 `sheet.command.sort-range` 拦截 `workbookTooLarge`/`rangeTooLarge`，用 `src/shared/csv-sort-request.ts` 还原 `{ keys, hasHeader }`（快捷排序带表头探测），直接走引擎 `sortSave` 排序并另存副本，不再落到「此操作需要完整加载」死路弹窗；源文件不变。
- 测试：`tests/open-progress.test.mjs`（CSV/XLSX 进度事件与节流、排序请求解析/表头探测、UI 接线静态锁）；`tests/page-routing.test.mjs` 修正为按事件名等待 `request`（新增的进度事件不再干扰计数）。

### 首屏预览 / 原地排序（WPS 式）/ 文件名泄漏修正

- **首屏先出前几百行**：CSV 物化时保留前 600 行 `preview`；`pageMeta` 后 `prewarmWasmIndex` 在 wasm worker 后台建索引，`wasmRange` 在索引未完成时直接返回 preview（`indexingComplete:false`），页面立即可见前 600 行，随后按 250ms 轮询切回真实结果；`EngineTransport.background` 区分 worker/sidecar 与进程内同步 WASM（进程内回退不预热、不阻塞）。测试：`tests/csv-sort-inplace.test.mjs`。
- **原地排序（不产生副本文件）**：`sortSave` 支持 `inPlace:true` —— 在源 CSV 同目录写临时副本（`.sorttmp`）→ 前后哈希校验（期间被外部改动则 stale 取消）→ 原子 `rename` 覆盖源文件 → 更新租约哈希/哈希缓存；有未保存修改（`lease.dirty`）时拒绝。宿主 `sortCsvInPlace` 按新哈希重新取 meta 重建 file，App 复用加载覆盖层并订阅 `xlsx-open-progress` 显示重新物化进度；排序对话框「确定」与 Ribbon 快捷排序都走原地排序（不再弹另存副本对话框）；原「另存为排序副本」保留为显式可选按钮。
- **文件名泄漏**：引擎 `pageMeta` 曾把 Rust `meta.name`（临时会话文件名 `session-<safeRef>-<hash>.xlsx`，其中 `%E8…` 是 URL 编码中文被 safeRef 换成 `_` 的产物）覆盖真实文件名。现改为 `...meta` 后再写 `name: file.name`，宿主 `fileFromMeta` 优先 `options.data.name`；UI 不再出现 `session-TEST_E8_AE…orders.csv-…` 这类临时名。

### 排序撤销 / 排序耗时压缩（原生 zlib 基线）

- **可撤销的原地排序**：`sortSave inPlace` 在排序前把原 CSV 备份到插件临时区（同 ref 最多 3 层），回执带 `undoToken`；新 op `sortUndo` 用备份原子恢复源文件并同步租约/哈希缓存；宿主 `sortCsvUndo` 刷新 meta/模型。UI 排序完成后顶部出现持久撤销提示条（「撤销排序」），`Ctrl+Z`/工具栏撤销也会优先触发排序撤销；有未保存修改或排序后文件被改时明确拒绝。
- **CSV 基线写入改用 Node 原生 zlib**：新增 `src/engine/csv-xlsx.ts`（复用同一套 `csvGridShape`/`csvRows`/`worksheetXmlChunks` 语义，仅归档器换成原生流式 deflateRaw + crc32 + 手写 ZIP 结构），替代 JSZip 的 JS deflate。实测 5.1MB / 10 万行 CSV：物化写阶段 3.65s → 2.08s；排序后重建 meta 4.1s（原 5.8s 级），撤销后（缓存命中）meta 2.2s；原地排序 2.3s。
- **排序过程真实进度**：原地排序通过 `open-progress` 的 `sort` 阶段（读块/归并 rows/totalRows，按 120ms 节流）驱动覆盖层进度条；标题区分「正在排序当前文件… / 正在撤销排序…」。
- 测试：`tests/csv-sort-inplace.test.mjs` 增加撤销恢复原字节/原 hash、非法/过期令牌拒绝、dirty 拒绝撤销。

### 排序拦截提示修正（未保存修改判定）

- 现场：大 CSV 上弹出「当前工作簿有未保存修改，请先保存后再排序。」并挡住排序。
- 排查：该提示来自 App 侧排序前置保护；原实现只看 React 状态 `pendingEdits`，在重载/恢复边界可能滞后，且大 CSV 流式会话本身不支持直接「保存为 CSV」（会报需完整加载），导致提示变成死路。
- 修正：
  - 前置判断改为读取当前状态实时 `journalSize(lazyWorkbookRef.current.editJournal)`；实时 journal 为空时自动清掉滞后的 `pendingEdits` 并继续排序；
  - 确有未保存修改时改为确认对话框：「放弃修改并排序」/「取消」，说明会丢弃未保存修改并从磁盘重载排序结果；
  - 引擎 `sortSave inPlace` 接受显式 `discardEdits: true` 才放行 dirty 租约；撤销排序仍有未保存修改时给出准确文案「请先保存后再撤销排序」。

### 快捷排序把表头一起排序（修复）

- 现场：大 CSV 排序后第 1 行变成数据（如 `O0000004…`），原表头被当成一行数据排到了末尾。
- 原因：Ribbon 快捷升序/降序走 Univer `FRange.sort()`，固定传 `hasTitle: false`，页面按第二行数值/数据形态推断表头。旧实现用选区列宽做分母；整表/整行选区会带出右侧空列（如 11 列数据 + 15 个空列），首行文本数 11 < ceil(26/2)=13，被误判为「无表头」。此外单列全是文本（订单号）时第二行没有数值证据也会漏判。
- 修正：`looksLikeCsvHeaderRow` 只统计「首行非空文本」的候选列，不再被尾部空列稀释；证据除数值/布尔外补充日期、订单编码（字母+数字）、前导零数字等数据形态文本（且首行本身不像数据）。自定义排序对话框默认 `hasHeader=true` 的逻辑不变。
- 已排序文件可用顶部「撤销排序」恢复原文件后再重新排序。

### 小文件排序只排单列 / 排序对话框不识别标题（修复）

- 现场：
  - 选中小表的一列点排序，只有这一列被重排，右侧其它列不跟着动；
  - 自定义排序对话框里「数据包含标题」已勾选，但主/次关键字仍只显示「列 H」而不是表头文字「折扣率」，且下拉列表只有当前单列。
- 原因：
  - Ribbon 快捷排序走 Univer `FRange.sort()`，只对当前选区排序，不会像 WPS/Excel 那样先提示是否扩展到相邻数据区；
  - `sortColumnOptions` 固定拼接 `列 {字母}`，从未读取选区首行的表头文本；
  - 自定义排序列清单也只看当前选区（单列时只有一列）。
- 修正：
  - 新增 `src/shared/sort-range-prompt.ts`：连续数据区扩展（先在选区内收掉空白边，再向上下左右扩到边界）、表头探测、表头文本提取；
  - 快捷排序（`sort:asc/desc`）与原生 `sheet.command.sort-range` 未显式指定表头时弹 WPS 式「排序警告/排序选项」：可切换「扩展选定区域（整行一起排序）」/「以当前选定区域排序（只排选中的列）」并勾选「数据包含标题」；确认后带 `__hasTitleChosen` 再执行，不再被启发式覆盖；
  - 自定义排序对话框（ExcelShell SortDialog）同样加入范围单选项；列清单同时提供当前选区与扩展后整表两套列，勾选「数据包含标题」时下拉显示真实表头文字（如「折扣率」），取消勾选回退「列 H」；大 CSV 流式会话强制整行排序并注明原因；
  - 表头启发式补充：整表带尾部空列不再稀释分母；纯文本列（姓名/城市）默认按表头处理，首行本身像数据（订单号/日期）才判无表头；
  - AI/程序化 `sort_range` 执行期间跳过该弹窗，避免自动化流程被拦截。
