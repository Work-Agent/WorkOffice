# xlsx 大文件处理引擎 V2 实施方案（WASM 主线）

> 状态：可执行方案（待评审 / 待实施）
> 定位：`docs/xlsx/xlsx-large-file-plan.md` 与 `docs/xlsx/xlsx-large-table-ops-plan.md` 的后续架构升级
> 核心决策：**以现有 Rust → WASM 引擎为唯一计算引擎；完全不做 native sidecar（不作为可选、实验或诊断路径），插件不携带任何平台原生二进制**
> 适用包：`@workstudio/plugin-xlsx`

---

## 0. 约束（硬约束，不得违反）

1. **不改 `@work-studio/sdk`**：不新增 SDK 类型/契约，不要求 SDK 发版。
2. **不改 WorkStudio 宿主**（main / preload / shell）。
3. **不改 `vendor/genoffice` submodule**：Rust 改动只通过：
   - `scripts/build-wasm.mjs` 的「源码副本 + 锚点断言」机制；或
   - 本仓库 `packages/xlsx/rust/xlsx-engine/wasm.rs`。
4. **所有插件改动落在 `packages/xlsx/**`**（以及根 `scripts/pack.mjs`、`scripts/verify.mjs`、`docs/**`）。
5. **发布产物保持纯 wasm，彻底排除 native sidecar**：不实现、不构建、不发布、不探测原生 sidecar；不产生 `dist/native/**`；不要求 Windows/macOS/Linux 平台原生二进制、不要求平台签名矩阵。历史 sidecar 传输/构建脚本/测试/限额/校验分支已在本轮清除，不参与 V2 路由、回退与发布校验。
6. **不破坏既有契约**：`xlsx.page` op、页面桥、宿主 API、现有小表路径、CSV 原地排序/撤销行为保持兼容；新增字段一律可选。

---

## 1. 背景与当前基线

### 1.1 已具备能力

- Rust 引擎已编译为单文件 `dist/xlsx-engine.wasm`（`wasm32-wasip1`，reactor ABI：`call/wasi_alloc/wasi_free/memory`），由 `node:worker_threads` 承载，`node:wasi` 已把插件临时目录 preopen 到 `/tmp`。
- 已具备大文件基础链路：
  - `engine/limits.ts`：体积/格数/超时预算，可通过 `xlsx.limits` 覆盖；
  - `engine/wasm.ts` / `wasm-worker.ts`：worker 隔离、超时 terminate、崩溃事件、实例重置；
  - `engine/sessions.ts`：按 `(ref, version)` 的会话缓存、临时文件物化、LRU；
  - `engine/wasm-read.ts` / `read-wasm.ts`：range/find/formulas/rowOutline 投影；
  - `shared/zip-raw.ts`：ZIP 随机读、ZIP64、文件到文件 I1 校验；
  - `engine/stream-save.ts`：简单值/公式编辑走 Rust `stream_patches`；
  - `engine/csv-sort.ts` + `sortSave`/`sortUndo`：大 CSV 外部归并、原地排序、撤销；
  - `engine/open-progress.ts` + 页面启动屏：进度事件。
- 实测基线（500K×4，2M 格，约 9.6MB zip）：`meta` 3.4s、首个窗口 5.6s、滚动 17ms、find 2.9s、RSS 165MB。

### 1.2 仍需解决的核心问题

1. **单线程 wasm 一次调用阻塞完整索引**：`open` / 首次 `read_range` 内部整表建索引，没有首屏、没有真实进度、取消只能等下一次请求。
2. **索引进度模型不真实**：目前 preview 用前 600 行 CSV 缓存替代索引结果，`indexedThroughRow` 不能表达非连续覆盖；跳到远处行会读不到目标区域。
3. **1M 行保存/排序仍受整表 JS 解析与字符串上限约束**：复杂保存回落 gateway 整表路径；XLSX 大表排序（M1b）尚未实现（此前设计曾依赖 native sidecar，现正式取消该路线，统一走 WASM）。
4. **缺少统一长任务调度/资源预算/持久缓存**：index/find/filter/sort/save 各自为政，内存与临时磁盘没有统一上限。

### 1.3 非目标

- 不做多工作簿合并、文件夹批处理。
- 不引入云端/远程计算服务。
- 不改变页面 Univer 的交互与窗口化逻辑（沿用 vendor 渲染层）。
- 第一阶段不承诺完整 Excel 结构语义的排序（Table/公式/合并/CF/DV 等先明确拒绝或受限支持）。

---

## 2. 目标与验收指标

### 2.1 功能目标

| 能力 | 目标 |
| --- | --- |
| 打开 | `open/meta` 只读元数据并快速返回；首屏不等待全表索引 |
| 浏览/滚动 | 前台 range 优先解析目标窗口，后台继续建索引 |
| 查找/筛选 | 分块扫描、游标续页、进度/取消、完整结果标志 |
| 排序 | XLSX 大表在 wasm 内完成规划 + 外部归并 + 流式重写；支持原地排序与另存副本；结构不支持时明确拒绝 |
| 保存 | 大表编辑走 Rust 流式 writer/patch；输出事务化：临时文件 → 校验 → 原子替换 |
| 缓存 | 同一内容文件第二次打开复用 chunk 索引；缓存可重建、可失效、有配额 |
| 失败保护 | 超时/取消/崩溃/磁盘不足时原文件不变，错误明确，不留下半成品或临时垃圾 |

### 2.2 体验与资源指标（初版目标，Benchmark 后校准）

| 指标 | 500K 行 | 1M×10 | 1M×20 |
| --- | --- | --- | --- |
| `meta` 返回 | ≤ 1.5s | ≤ 2.5s | ≤ 3s |
| 首屏出现（有无 preview 都算） | ≤ 1s | ≤ 1.5s | ≤ 2s |
| 前台单步 P95 耗时 | ≤ 50ms | ≤ 50ms | ≤ 50ms |
| 取消响应（停止后续 step） | ≤ 100ms | ≤ 100ms | ≤ 100ms |
| 完整索引（后台） | ≤ 15s | ≤ 35s | ≤ 70s |
| 大表排序（简单值区） | ≤ 20s | ≤ 45s | ≤ 90s |
| 峰值主进程/wasm 内存 | 记录基线，设预算上限 | 预算内 | 预算内 |
| 缓存命中后首屏 | ≤ 300ms | ≤ 500ms | ≤ 800ms |

> 所有指标都必须同时记录 P50 / P95 / P99 与最坏单步耗时；不达到目标时优先调优/降级（明确拒绝），不静默卡死。

---

## 3. 核心架构决策

| 决策 | 内容 | 理由 |
| --- | --- | --- |
| D1 WASM 主线 | 大表解析/索引/查找/筛选/排序/写出都在 Rust → WASM 内完成；JS 只做调度、I/O 协调与协议 | 性能优于纯 JS 解析；单文件跨平台；无原生 sidecar 分发成本 |
| D2 协作式分段，不是假分段 | 所有长操作都必须保存可恢复状态，在 `step(budget)` 内只做有界工作并返回 | 单线程 wasm 无法被 JS 抢占，只能在安全点协作让出 |
| D3 单实例串行调度 | 同一 wasm 实例同一时刻只执行一个 step；前台 range 优先于后台索引；不做同会话并发写 | 避免状态竞争；实现简单可靠 |
| D4 现有版本模型复用 | 复用 `baseHash`、`docRev`、`structureEpoch`、`editJournal`、lease、draft | 不引入平行的 WorkbookVersion 体系 |
| D5 WASI 文件系统直接用 | 临时文件/chunk/run 直接写 preopen 的 `/tmp`（宿主映射到插件临时目录） | 当前是 Node/Electron 插件，非浏览器环境；无需 OPFS/Storage Adapter trait |
| D6 缓存是派生性能层 | 缓存可随时丢弃/重建；源 xlsx 永远是正确性来源 | 缓存过期/损坏不影响数据正确性 |
| D7 保存先行 | W3 流式保存基础设施先于 W2 排序完成 | 排序的最终输出依赖可靠的流式 writer/事务/校验 |
| D8 小表快路径保留 | 小工作簿继续使用现有 wasm 同步路径与 Univer 编辑路径 | 不为大表架构牺牲小表交互延迟 |
| D9 受限排序先行 | 第一阶段只支持普通矩形值区的 Value Sort；复杂结构明确拒绝 | 不静默破坏公式/Table/合并/CF/DV |
| D10 资源预算前置 | W1 就引入内存/磁盘/任务预算，不等最后优化 | 索引从第一天起就会增长内存和临时磁盘 |

---

## 4. 总体架构

```text
┌──────────────────────── 插件页面（Univer / ExcelShell）───────────────────────┐
│ range / find / filter / sort / save / open-progress 事件                     │
└──────────────────────────────┬───────────────────────────────────────────────┘
                               │ xlsx.page (commands/page.ts)
┌──────────────────────────────▼───────────────────────────────────────────────┐
│ 插件引擎（Node/Electron main）                                                │
│                                                                              │
│  Task Scheduler (JS) ────────────────────────────────────────────────────┐   │
│   · 任务队列 / 优先级（foreground > user query > background index）       │   │
│   · 自适应 step 调度 / 取消 / 超时 / 进度节流 / 资源记账                  │   │
│   · EngineTransport.invoke() → worker_threads → node:wasi                 │   │
│                                                                          │   │
│  Read Coordinator         Mutation/Writer Coordinator                     │   │
│   · sessions / snapshots   · ChangeSet / save pipeline                    │   │
│                                                                          │   │
│  Resource Manager                                                        │   │
│   · limits.ts 预算 / 内存水位 / 临时磁盘配额 / 实例回收                    │   │
│                                                                          │   │
│  Storage Layout (WASI preopen /tmp)                                       │   │
│   · runtime/<instance>/session/   临时会话文件、run、输出临时文件           │   │
│   · index-cache/<schema>/<hash>/  持久 chunk 索引缓存（可 LRU/清理）        │   │
└──────────────────────────────┬───────────────────────────────────────────────┘
                               │ JSON request/response（step-based）
┌──────────────────────────────▼───────────────────────────────────────────────┐
│ Rust Core / WASM（单文件 xlsx-engine.wasm，跨平台）                           │
│  ZIP 随机读/流式解压 · XML pull 解析 · Workbook Metadata · Chunk Index       │
│  Range / Find / Filter · External Sort · Streaming Writer · Patch Writer      │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 单实例协作模型

- 一个 wasm 实例（一个 `node:worker_threads` worker）同一时刻只处理一个 step。
- 前台 `read_range` 到达时：
  1. 若目标范围已覆盖：直接读 chunk 返回；
  2. 未覆盖：调度器把后台索引任务暂停在安全点，优先执行针对目标范围的 `index_step`（带 `targetRange`），覆盖后立即返回 range；
  3. 无前台任务时，调度器继续推进后台全表索引。
- 取消：设置 JS 侧 task 状态为 cancelled，不再调度后续 step；当前 step 按最大预算（≤100ms）返回后释放。
- 超时/崩溃：沿用 `wasm.ts` 的 terminate + `resetSessions` + `cleanupRuntimeDir` 机制。

### 4.2 与现有模块的关系

| 现有模块 | V2 变化 |
| --- | --- |
| `engine/transport.ts` | 保持 `EngineTransport` 接口，增加 task 相关可选方法/字段；仍默认 kind=`wasm` |
| `engine/wasm.ts` / `wasm-worker.ts` | worker 内增加请求级调度循环？调度在 `wasm.ts` 侧实现，worker 仍一次 `call` 一个 step |
| `engine/wasm-read.ts` | `wasmRange` 支持 `pending/coverage`；预览不再伪造 `indexedThroughRow` |
| `engine/sessions.ts` | session 元数据带 `coverage` 与 `engineBuildId`；缓存键使用内容 hash |
| `engine/stream-save.ts` | 扩展为通用流式保存协调器，复用 Rust writer/patch |
| `engine/limits.ts` | 增加 task/内存/磁盘/排序预算 |
| `engine/open-progress.ts` | 统一转发 `task-progress`（兼容现有 `open-progress`） |
| `rust/xlsx-engine/wasm.rs` + `build-wasm.mjs` | 新增/透传 task step 协议；核心补丁走副本 + 锚点断言 |
| `engine/commands/page.ts` | 新增 `sortPlan`、`sortSave` 的 XLSX 分支（或新 op）、保存/续传兼容字段 |

---

## 5. 协议设计

### 5.1 两类路径

1. **快路径**（小表、已覆盖 range、元数据）：保留现有同步 JSON 调用，如 `open` 元数据、小范围 `read_range`、`read_formula_cells`、`recalc_cells` 等。
2. **任务路径**（可能超过预算的操作）：统一任务协议 `task_begin / task_step / task_cancel / task_release`，或兼容现有命令加可选 `taskId/budget`。

建议实现为**兼容扩展**：不删除现有命令；长操作支持 step 模式，旧调用不传 task/budget 时仍按旧语义一次性完成（受超时限制）。

#### 5.1.1 Task 协议

```jsonc
// task_begin
{
  "version": 1,
  "requestId": "req-1",
  "command": "task_begin",
  "sessionId": "session-...",
  "type": "index" | "find" | "filter" | "sort" | "save",
  "params": { /* 与对应操作相同的参数 */ }
}
// → { "taskId": "...", "status": "queued" }

// task_step
{
  "version": 1,
  "requestId": "req-2",
  "command": "task_step",
  "taskId": "...",
  "budget": { "rows": 512, "bytes": 2097152, "ms": 30 },
  "targetRange": { "startRow": 0, "endRow": 99, "startColumn": 0, "endColumn": 10 } // 可选：前台优先
}
// → {
//   "taskId": "...",
//   "status": "running" | "completed" | "cancelled" | "failed",
//   "phase": "metadata" | "shared-strings" | "rows" | "merge" | "write" | "finalize",
//   "progress": { "processed": 1024, "total": 500000, "percentage": 0.2 },
//   "coverage": { ... },          // index 任务返回
//   "result": { ... },            // completed 时返回
//   "error": { "code": "...", "message": "..." }
// }

// task_cancel / task_release
{ "command": "task_cancel", "taskId": "..." }
{ "command": "task_release", "taskId": "..." }
```

长操作（`index/find/filter/sort/save`）内部统一实现 `step(budget)`；`open/read_range` 快路径可内部复用同一状态机，但不强制暴露为任务。

#### 5.1.2 兼容性

- 现有 `open/read_range/find_cells/filter_rows/read_formula_cells/recalc_cells/save_archive` 请求字段全部保留；
- 新增字段一律可选；
- `wasm-contract.ts` 只增加可选字段，不删除/改名现有字段；新增 `coverage` 的同时保留 `indexingComplete`、`indexedThroughRow`（明确其含义为连续覆盖/兼容字段）。

### 5.2 Budget 与自适应时间片

```ts
interface StepBudget {
  rows?: number       // 硬上限，例如 512
  bytes?: number      // 当前 XML/输出缓冲硬上限，例如 2 MiB
  cells?: number      // 可选
  ms?: number         // 目标时间片
}
```

- 初始目标时间片：**20–50ms**（不采用 8–12ms，避免 JSON/调度往返收益倒挂）；
- 每次 step 后记录耗时，按最近若干次 P95 自适应：
  - `<10ms` 上调 row/byte 预算；
  - `10–40ms` 保持；
  - `40–70ms` 下调；
  - `>70ms` 强制减半；
- 固定硬上限（如最多 512 行 / 2MB 字节 / 最大 100ms 检查点间隔），防止超长行或超长字符串让单次 step 失控；
- 每个 step 在安全点（行边界、单元格边界、chunk 写入完成处）检查预算并返回，不依赖 JS 抢占。

### 5.3 错误与事件

| 码/事件 | 触发 | 行为 |
| --- | --- | --- |
| `engine.task-cancelled` | 用户/调度器取消 | 清理临时文件/释放任务，源文件不变 |
| `engine.timeout` | 单 step/总任务超预算 | terminate worker → reset sessions → 可重试错误 |
| `engine.crashed` | worker 死亡 | 现有事件链路；页面恢复提示 |
| `command.too-large` | 体积/行/格/临时空间超限 | 明确限制值与建议，不开始写入 |
| `command.unsupported` | 排序结构不支持等 | 返回 `SortPlan.warnings/supported=false` 或明确错误 |
| `engine.invalid-request` | 协议参数非法 | 不创建任务/文件 |
| 进度事件 | 长任务 step | 通过现有 `open-progress` 通道转发，节流 ≥80–100ms |

---

## 6. W1：协作式增量索引

### 6.1 前提：可行性 Spike（先做，不通过不进入大改）

必须验证上游引擎能否**真正保存/恢复**以下状态：

1. ZIP entry 的流式解压状态；
2. XML pull parser 的 reader 状态；
3. 当前 `<row>` / `<c>` / sharedStrings 解析状态；
4. chunk writer 已写位置与目录状态；
5. 遇到超长行、超大 shared strings 时是否能在安全点返回。

验收：

- 用 500K 行 / 1M 行 fixture，分段索引结果与一次性索引逐 chunk 等价（值/样式索引/公式索引/隐藏行/行高考验）；
- 单步 P95 满足预算，超长单行不会卡死超过硬上限；
- 若上游解析器无法保存状态：切换备选方案（见 6.6），不硬包伪 `index_step`。

### 6.2 `open` 快速元数据

`open` 目标：

- 只解析 workbook.xml、rels、sharedStrings 目录/必要头信息、sheet 元数据/维度；
- 返回 session、sheets、styles、coverage（初始通常为空或 metadata only）；
- 不解析整张 sheet 行数据；
- `progressive: true` 始终传递。

`wasm.ts` / `wasm-read.ts` 不能再用「前 600 行 CSV preview」伪装任意 range；预览只允许：
- 命中 CSV 物化预览缓存且请求范围确实在预览范围内；或
- 由新的 foreground 索引步骤返回的真实目标窗口。

### 6.3 索引覆盖模型

按 sheet、按 chunk（建议 256/512 行）管理覆盖：

```ts
interface IndexCoverage {
  complete: boolean
  contiguousThroughRow: number        // 从 0 连续覆盖到的最后一行；没有则 -1
  indexedRanges: Array<{ startRow: number; endRow: number }>
  indexedChunks?: string              // 可选：chunk 位图/区间压缩编码
  phase: 'metadata' | 'shared-strings' | 'rows' | 'finalize'
  progress?: { processed: number; total?: number; percentage?: number }
}
```

- 远处跳转会先解析目标 chunk，可能出现 `indexedRanges = [0..255, 500000..500255]`；
- `contiguousThroughRow` 只表示前缀连续区，不能再用它推断中间已覆盖；
- `read_range` / `find` / `filter` 判断覆盖时使用区间/chunk 集合；
- 兼容旧字段：`indexingComplete` 映射 `complete`；`indexedThroughRow` 保留但文档注明为 legacy/前缀语义，不再用于新逻辑。

### 6.4 前台/后台调度策略

1. 前台 range 请求 → 计算目标行范围 → 若未覆盖，创建/恢复 foreground index task，带 `targetRange`；
2. 调度器优先逐步执行 foreground task 直到覆盖目标（每步后立即检查是否已覆盖并返回）；
3. 前台空闲时推进该工作簿的后台全表索引；
4. 用户切换 sheet/滚动：重新计算前台目标，必要时暂停旧后台任务（按 sheet 分任务）；
5. 同一时刻同一 session 只允许一个修改/写任务；索引只读任务可被前台抢占；
6. 索引 step 与 find/filter/sort 的读扫描共享同一套解析器/chunk 读取实现，避免两套解析逻辑漂移。

### 6.5 取消与超时

- JS 调度器持有任务状态；用户取消后不再调度下一步，当前 step 最多运行到预算边界；
- 总任务超时走现有 `wasm.ts` terminate/reset 路径；
- 取消/失败必须清理本次任务产生的未完成 run/chunk 临时文件（按 taskId 命名或标记）。

### 6.6 备选（可行性不通过时）

- 方案 A：在 `build-wasm.mjs` 副本中新增流式行 reader 模块（复用上游元数据/语义），只对上游无法流式化的部分做最小替换；
- 方案 B：保留上游一次性解析用于小/中表，另做「解压到临时 raw XML + JS/Rust 分块扫描」的大表路径；但必须保证排序/保存/读取同一语义，不长期维护两套 XLSX 语义实现；
- 不采用「伪分段」（整表解析完再分段返回）。

---

## 7. W1.5：Chunk Store、临时目录与持久缓存

### 7.1 目录布局

WASI preopen 映射：宿主 `workDir` → guest `/tmp`。

```text
<pluginTemp>/
├── runtime/
│   └── <instance-id>/                 # wasm 实例/会话临时区（reset/crash/close 清理）
│       ├── session-<ref>-<hash>.xlsx  # 会话副本（现有 sessions.ts）
│       ├── runs/                      # 排序外部归并 run（task 级清理）
│       └── out/                       # 流式保存/排序临时输出
└── index-cache/
    └── v<schemaVersion>-<engineBuildId>/
        └── <contentSha256>/
            ├── manifest.json
            └── sheet-<sheetId>/
                ├── directory.bin      # row→chunk/offset/rowCount
                ├── checkpoints.bin    # 可选：同进程/续扫 checkpoint
                └── chunks/
                    ├── 000001.bin
                    ├── 000002.bin
                    └── ...
```

- 缓存目录必须在 `runtime/` 之外，避免现有 `cleanupRuntimeDir` 在实例重置时误删持久缓存；
- 所有目录必须由宿主确保存在，不能在 Rust 侧假设插件 tempDir 已创建。

### 7.2 文件身份与缓存 Key

- 源文件身份优先使用 **内容 SHA-256**（现有 `hashOfFile`/`sha256File` 流式哈希，`pageMeta` 打开时本来就需要 hash）；
- `size + mtime` 只作为 `hashOfFile` 的快速记忆化缓存，不能单独决定持久缓存命中；
- 如确实要减少打开等待，可增加快速筛选（size + mtimeNs + ZIP 中央目录摘要），但：
  - 缓存命中后仍需校验内容 hash 或至少校验 ZIP 中央目录 CRC/size；
  - 排序/保存等写操作必须使用强校验版本；
- 缓存目录 key 组成：
  ```ts
  interface CacheKeyParts {
    contentSha256: string
    engineBuildId: string     // wasm sha256 + protocolVersion + cache schemaVersion
    sheetId: string
  }
  ```
- 移到其他路径、文件名变化的相同内容文件仍可命中缓存。

### 7.3 缓存内容与格式

- **Workbook metadata**：sheet/rels/styles/维度等小体积数据，可持久化；
- **Sheet directory**：row→chunk 映射、chunk 文件偏移、行范围、压缩方式、行属性范围；
- **Chunk 文件**：每个 chunk 保存可重建 range/find/filter/sort 所需的序列化结果（建议压缩存储；可按需存原始 row XML 片段或紧凑 cell 记录，Benchmark 决定）；
- **不持久化**：完整 Cell JS/WASM 对象图、查询结果缓存、临时解析器状态；
- 关键点：持久缓存**不依赖在 DEFLATE 压缩流中间随机 seek**。第一次顺序解析时写出 chunk 文件，后续随机访问直接按 directory 读 chunk。`checkpoints.bin` 只用于同一顺序扫描的续扫优化，不是跨进程随机读前提。

### 7.4 一致性与生命周期

`manifest.json` 至少包含：

```ts
interface IndexCacheManifest {
  schemaVersion: number
  engineBuildId: string
  contentSha256: string
  createdAt: number
  lastAccessAt: number
  sheetCount: number
  completedChunks: number
  cacheBytes: number
  chunks: Record<string, { rows: number; bytes: number; checksum: string }>
}
```

规则：

- manifest 写入采用「临时文件 → rename」原子写；
- chunk 读取校验 checksum/长度，损坏/版本不匹配直接废弃该 sheet/workbook 缓存并重建；
- 缓存命中后只作为读加速；源文件/版本变化立即失效；
- 配额：`maxIndexCacheBytes`，LRU 淘汰最小访问时间的 workbook 缓存；关闭/空闲/超配额触发清理；
- 缓存清理失败不阻塞主流程；
- 测试必须覆盖：同路径同大小同 mtime 内容变化、缓存损坏、schema 升级、跨路径移动命中。

### 7.5 OPFS / Storage Adapter 决策

当前插件运行在 Node/Electron 主进程 + wasm worker，WASI 已提供临时文件系统：

- **不引入 OPFS/IndexedDB**；
- **不先抽象 Rust `TempStorage trait`**；
- JS 侧仅提供 `TempStore` 约定（路径分配、配额检查、清理、原子提交 helper），Rust 使用相对 `/tmp` 路径直接读写；
- 若未来新增浏览器/沙箱宿主，再增加 `TempStorage` 适配层。

---

## 8. W3：流式保存 / Mutation Engine（优先于 W2）

### 8.1 复用现有链路

现有资产：

- `stream-save.ts`：JS 规划单 sheet 纯值/公式行补丁；
- Rust `save_archive` + `stream_patches`：行级替换、逐字节保留未改区域；
- `shared/zip-raw.ts`：`driftedEntriesFromPaths` 文件到文件 I1 校验；
- `state.ts` lease：`docRev`、`structureEpoch`、`baseHash`、dirty。

升级方向：

1. 不另起一套与现有编辑/保存平行的 V2 模型；将 `ChangeSet` 作为**大文件引擎侧操作的序列化协议**引入；
2. 保留小表/简单编辑现有路径，复杂保存逐步下沉到 Rust writer；
3. 所有大保存输出都走事务流水线。

### 8.2 ChangeSet（最小可用子集）

第一阶段只定义可由引擎安全流式应用的 op：

```ts
type ChangeOp =
  | { op: 'setCell'; sheetId: string; row: number; column: number; value: unknown; formula?: string }
  | { op: 'clearCell'; sheetId: string; row: number; column: number }
  | { op: 'setStyle'; sheetId: string; row: number; column: number; style: unknown }
  | { op: 'rowPermutation'; sheetId: string; range: Range; order: number[] }
  // 结构增删/合并/CF/DV 等后续按需扩展
```

- 第一阶段大表保存优先支持：值/公式/样式索引可表达的行级 patch + 排序行置换；
- 无法表达的复杂操作继续回落现有 gateway 路径；若 gateway 也会超内存，则明确 `command.too-large`，不允许静默丢样式；
- ChangeSet 提交时记录 `{ baseHash, docRev, structureEpoch }`，Rust/JS 两侧任一校验不匹配即拒绝（`command.stale`）。

### 8.3 保存事务流水线

```text
校验 snapshot/hash/lease/structureEpoch
  → 规划 ChangeSet / patch 程序（估算 temp bytes）
  → 在目标同目录创建临时输出文件（同文件系统保证 rename 原子性）
  → 流式读取源 ZIP + raw copy 未改 entry（正确处理 ZIP64/CRC/偏移）
  → 流式重写受影响 entry（Node zlib / Rust writer）
  → 完成中央目录
  → 重新打开临时输出校验结构/关键元数据
  → driftedEntriesFromPaths I1 校验（未改 entry 压缩流一致）
  → 计算 sha256（流式）
  → 原子 rename 替换目标（Windows 重试/明确错误；失败回滚删除临时文件）
  → 更新 hash 缓存/租约/回执
```

- 任意步骤失败/取消/worker 崩溃：原文件不变，临时输出清理；
- 输出体积/补丁格数/临时磁盘超限在执行前拒绝；
- 保留现有保存回执字段并增加 `notices`、`tempBytes`、`elapsedMs`。

### 8.4 与现有 `stream-save` 的演进

1. 保持 `tryStreamPatchSave` 现有测试行为；
2. 把更多复杂保存（多 sheet 简单编辑、清空格、结构行置换）纳入 Rust 流式 writer；
3. JS 只负责把 `editJournal`/保存请求转换成 ChangeSet/行补丁，**避免 JS 读取/拼接整份 sheet XML 字符串**；
4. 保存成功后刷新 sessions/index cache 的版本，旧缓存自然失效（或按新 hash 建新缓存）。

---

## 9. W2：WASM 内 XLSX 大表排序

### 9.1 排序规划 `sort_plan`

执行前必须返回规划结果：

```ts
interface SortPlan {
  supported: boolean
  warnings: string[]
  sheetId: string
  range: { startRow: number; endRow: number; startColumn: number; endColumn: number }
  hasHeader: boolean
  stable: boolean
  keys: Array<{
    column: number
    direction: 'asc' | 'desc'
    type: 'auto' | 'number' | 'text' | 'date'
  }>
  estimatedRows: number
  estimatedCells: number
  estimatedTempBytes: number
  formulaPolicy: 'reject' | 'values'
  unsupportedReasons?: string[]
}
```

检查项：

- 行数/格数/临时磁盘预算；
- 是否与合并单元格、Excel Table、自动筛选、条件格式、数据验证、数组公式、共享公式、超链接等冲突；
- 是否含公式：第一版默认 `reject`；可选 `values` 模式（按缓存值排序并写为值，需用户显式确认）；
- 排序范围是否完整覆盖数据区、是否含表头、是否扩展相邻列；
- 稳定排序标记（默认稳定：相同 key 按原行号保持顺序）；
- 返回 `supported=false` 时，上层显示明确原因，不调用执行。

### 9.2 排序数据语义

- 支持类型：数值、文本、日期/时间（按 Excel 序列或原格式解析）、布尔、空值、错误值；
- 比较规则与列类型自动判定规则需写入文档并对拍测试；大小写/数字文本/空值位置/Mixed 类型策略明确；
- `SortRecord = { key: SortKey, originalRow: u32 }`，排序稳定；
- 行级属性（行高/隐藏/样式）：第一阶段要么随行置换并在 plan 中说明，要么检测到非默认行属性时拒绝；不能默默只移 cell 导致行高错位；
- 只支持一个连续矩形区域；跨 sheet/多区域排序明确拒绝。

### 9.3 执行策略

1. `sort_plan` 通过后创建 sort task；
2. 扫描排序列（利用 chunk index），生成 key+rowIndex；
3. 小规模：内存排序；中规模：分块排序；大规模：外部归并写 Sorted Runs（WASI `/tmp/runs`）；阈值根据 Benchmark 以**字节/格数**为主，不仅按行数；
4. K 路归并生成行置换；
5. 通过流式 writer 重写 worksheet XML：按有序行号从 chunk/源文件读取并写出；未改 ZIP entry raw copy；
6. 输出走 W3 事务流水线（临时文件 → 重新打开校验 → I1 校验 → 同目录 rename）；
7. 每一步按 task budget 分段返回 progress，支持取消/超时；
8. 原地排序：仅当无未保存修改且 snapshot 校验通过；否则要求另存副本或走保存流程（与现有 CSV 行为一致）。

### 9.4 输出与 I1

- 未改 entry 的压缩数据与元数据原样复制（正确处理 ZIP64、CRC、偏移、中央目录重建）；
- 修改过的 sheet XML 使用流式写入与压缩，不整份进内存；
- 校验必须验证输出可被重新打开（metadata/sheet/cell 抽样）且未改 entry I1 一致；
- 排序完成后更新 `docRev`/hash/lease，并清理 run 临时文件。

---

## 10. Resource Manager 与内存治理

### 10.1 `limits.ts` 新增预算

建议字段（全部可通过 `xlsx.limits` 覆盖）：

```ts
interface XlsxLimitsV2 {
  // 现有字段保留...
  maxTaskRows?: number            // 单任务扫描/排序行上限
  maxTaskCells?: number
  maxSortRows?: number
  maxSortCells?: number
  maxSortTempBytes?: number
  maxTempDiskBytes?: number
  maxIndexCacheBytes?: number
  maxActiveChunkBytes?: number
  maxPendingOutputBytes?: number
  maxWasmMemoryBytes?: number
  maxConcurrentHeavyTasks?: number
  indexStepRows?: number
  indexStepBytes?: number
  indexStepMs?: number
  cacheSchemaVersion: number
}
```

### 10.2 生命周期与回收

- 普通查询复用当前 wasm 实例；
- 关闭工作簿：close session、清理 session 临时文件、释放 WorkbookContext；
- 大型排序/保存完成后检查 `memory.buffer.byteLength` 高水位；超过阈值则终止并重建 worker/实例（回收 wasm 线性内存）；
- 长时间空闲（如 5–10 分钟无会话）回收实例；
- 缓存按 `maxIndexCacheBytes` LRU 清理；临时 run 在任务完成/失败/取消后立即清理；
- 连接终止时清理 runtime 目录，保留独立 index-cache（按配额清理）；
- 注意：`worker_threads.resourceLimits` 主要限制 V8 heap，不等同于 wasm 线性内存上限；应用层必须监控和主动回收。

### 10.3 背压与拒绝

- 同时只允许 `maxConcurrentHeavyTasks` 个长任务；超出排队或明确拒绝；
- 内存/磁盘预算不足时在 `task_begin`/`sort_plan`/保存规划阶段拒绝，不在执行 80% 后失败；
- 所有超限错误包含：实际值、限制值、建议（缩小范围/导出 CSV/关闭其他工作簿）。

---

## 11. Operation Planner 与策略选择

第一版先做 `sort_plan` 与 `save_plan`（保存规划可复用 `save` 前校验），后续再抽通用 planner：

| 规模/资源评估 | 策略 |
| --- | --- |
| 小表 | 现有内存/Univer/wasm 路径 |
| 中表 | wasm 分块索引/内存排序 |
| 大表 | wasm 外部归并排序 + 流式读写 |
| 超预算 | 明确拒绝并给建议 |
| 结构不支持 | `supported=false` + 原因列表 |

阈值应通过 Benchmark 根据 **估算字节/格数/临时空间/内存** 决定，而不是只按行数；估算逻辑使用 sheet 元数据（dimension/rowCount/columnCount/解压体积估算）。

---

## 12. 与现有机制的关系

| 现有机制 | 处理方式 |
| --- | --- |
| `baseHash` | 排序/保存/快照校验使用；源变化返回 `command.stale` |
| `docRev` | 每次变更推进；后台任务提交结果时校验快照 |
| `structureEpoch` | 结构增删/排序后推进；旧索引/任务失效或重映射 |
| `editJournal` | 页面侧未保存编辑来源；保存时转换为 ChangeSet/补丁；大 CSV 原地排序已有 dirty 保护沿用 |
| dirty lease / `reportLease` | 保存/排序提交前校验，禁止覆盖未保存修改（除非显式 discard） |
| `sessions.ts` LRU | 会话副本与索引缓存分离；大文件可调低会话 LRU，缓存由独立配额管理 |
| `open-progress` 事件 | 新任务 progress 复用同一事件通道，保持页面启动屏兼容 |
| 现有 `wasm.ts` 超时/崩溃 | 任务化后仍由 transport 层兜底 terminate/reset/事件 |

---

## 13. 实施阶段与验收门禁

### P0-0：可行性 Spike（已完成原型验证）

交付（原型已落地，正式集成在 P0-1）：

- [x] 在 `build-wasm.mjs` 副本中注入 `rust/xlsx-engine/worksheet_step.rs`（anchor：
      `worksheet.rs` 末尾 `include!("worksheet_step.rs")`），新增内部命令
      `spike_index_step` / `spike_end`（由 `wasm.rs` 拦截，不改变现有协议版本与导出）；
- [x] 验证单线程 WASM 从原始 sheet XML 的 byte offset 分段解析、在 `</row>` 安全边界返回、
      下一步从 offset 续跑；复用上游 `CellBuilder`/`flush_chunk`/`chunks` 写入 WASI `/tmp`；
- [x] 覆盖行预算、字节预算中途停止、非连续/尾部 offset、chunk 文件落盘、`spike_end` 显式清理；
- [x] 实测结果（本机，WASM 单线程 worker，`maxRows=256`）：
  - 500K×4：raw sheet XML 72,222,505 bytes，Node zlib 流式物化 0.55s；1954 步，
    总计 7.45s，单步 P50 3.19ms / P95 5.78ms，1954 个 chunk；
  - 1M×4：raw sheet XML 145,000,312 bytes，物化 1.11s；3907 步，总计 18.08s，
    单步 P50 3.85ms / P95 8.68ms，3907 个 chunk；
  - 结果与整表行数/格数/首尾单元格一致；
- [ ] 还需在 P0-1 完成：完整语义接入（sharedStrings/样式/公式/合并/CF/DV 等 decorations 的
      独立 metadata 扫描）、正式 `IndexCoverage` 协议与 Task Scheduler、索引缓存/内容 hash、
      以及决定 raw XML 临时文件 vs 可恢复 inflate 状态（1M×20 raw XML 可达 ~900MB，
      需纳入临时磁盘预算，或改为持久化 inflate/chunk 流）。

**结论**：通过。上游流式解析器 + 现有 `CellBuilder/flush_chunk` 可在单线程 WASM 下按
byte-offset 分段执行；不需要原生 sidecar；采用 Node `zlib` 流式物化 raw sheet XML（原生
C++ 解压）+ WASM 行解析是一个可行架构，P0-1 在此原型上接入正式会话/Task 协议与完整语义。
测试：`tests/incremental-index-spike.test.mjs`（2000×4、字节预算续跑；可用
`XLSX_SPIKE_ROWS/COLS` 跑 500K/1M 基准）。

### P0-1：Task Scheduler + W1 增量索引

交付：

- [ ] `EngineTask` 最小调度器（index/find/filter/sort/save + 取消/超时/进度节流）；
- [ ] `open` 快速元数据（不整表索引）；
- [ ] `index_step` 真分段 + `IndexCoverage`（区间/chunk）；
- [ ] `read_range` 前台优先 + 目标范围按需解析；修正大面积 preview 语义；
- [ ] `find_cells`/`filter_rows` 分块游标；
- [ ] 基础资源预算（step/内存/任务并发）；
- [ ] `open-progress` 进度接入页面；小表路径不回归。

验收：

- 500K/1M 首屏、跳转、取消、P95 时间片达标；
- 后台索引中跳转 500K 行仍先返回目标窗口；
- 取消后源文件 hash 不变、无临时残留；
- 现有 `tests/*.test.mjs` 全绿。

### P0-2：Chunk Store + 持久缓存 + Resource Manager

交付：

- [ ] chunk/directory/manifest 格式与原子写；
- [ ] 缓存 key = content sha + engineBuildId；损坏/过期重建；
- [ ] 独立 cache 目录、LRU/配额/清理；
- [ ] 内存高水位回收策略；
- [ ] 缓存命中/失效/损坏/移动/内容替换测试。

验收：

- 同文件二次打开首屏命中缓存；
- 同路径同大小同 mtime 内容替换无法误命中；
- 删除/损坏缓存后自动重建，结果与无缓存一致；
- 缓存超配额自动淘汰，不无限增长。

### P1-1：W3 流式保存 / Mutation Writer

交付：

- [ ] 大表保存经过 Rust 流式 writer/patch（值/公式/样式/行置换渐次）；
- [ ] ChangeSet 协议 + snapshot/hash/docRev/structureEpoch 校验；
- [ ] 事务流水线：临时输出 → 校验 → I1 → 原子 rename；
- [ ] 失败/取消/崩溃原文件不变，临时文件清理；
- [ ] 简单编辑现有 `stream-save` 回归。

验收：

- 1M×10/1M×20 简单编辑保存成功且内存不线性增长；
- 未改 entry 压缩流逐字节一致（I1）；
- 保存中 kill worker 原文件 hash 不变；
- 现有保存/格式/公式测试全绿。

### P1-2：W2 XLSX 大表排序

交付：

- [ ] `sort_plan`（结构兼容/预算/类型/稳定/公式策略）；
- [ ] 外部归并排序 + 行置换 + 流式重写 + 事务输出；
- [ ] 原地排序 / 另存副本 / 取消 / 进度 / 撤销策略（与 CSV 对齐或明确说明差异）；
- [ ] 公式/Table/合并/CF/DV 等不支持结构明确拒绝；
- [ ] XLSX 排序对拍测试（小表 vs 大表引擎）。

验收：

- 500K/1M 简单值区排序结果与对照组一致（值/样式/顺序稳定）；
- 取消/临时空间不足/结构不支持/公式区均正确处理且不损坏原文件；
- 性能目标达成或给出明确范围限制与提示。

### P2：性能与扩展

- [ ] `wasm-opt -O3`/SIMD/bulk-memory 对比 Benchmark，只保留有收益项；
- [ ] 大 range 响应二进制/紧凑编码评估；
- [ ] 多独立 wasm worker 实例并行（按 sheet/独立任务）评估；
- [ ] Operation Planner 自动阈值（由 Benchmark 决定）；
- [ ] 极端文件/长时间稳定性/内存泄漏压测；
- [x] 清理历史 legacy sidecar 路由/脚本/测试与发布校验（`engine/sidecar.ts`、`scripts/build-sidecar.mjs`、`dist/native` 相关分支）——已清除。

---

## 14. 测试与基准计划

### 14.1 自动化测试文件（建议）

| 文件 | 覆盖 |
| --- | --- |
| `tests/engine-task.test.mjs`（新） | task_begin/step/cancel/release、状态机、预算/自适应、进度节流 |
| `tests/incremental-index.test.mjs`（新） | 分段索引等价性、非连续覆盖、前景抢占、超长行/sharedStrings |
| `tests/index-cache.test.mjs`（新） | key 版本、内容替换失效、损坏重建、LRU/配额、跨路径命中 |
| `tests/xlsx-sort-plan.test.mjs`（新） | 结构检查、类型/稳定/公式策略、预算拒绝 |
| `tests/xlsx-sort-engine.test.mjs`（新） | 小/大表对拍、样式/行属性/多键/取消/临时不足/I1 |
| `tests/save-streaming.test.mjs`（扩展） | 多 sheet/样式/行置换、事务失败、worker 崩溃、Windows rename 失败模拟 |
| `tests/large-file-perf.test.mjs`（扩展） | 500K/1M×10/1M×20 gated、P50/P95/P99、首屏/取消/缓存命中 |
| `tests/wasm-contract.test.mjs`（新/扩展） | 协议字段兼容、错误码、版本/ABI 自证 |

### 14.2 专项场景清单

正确性：

- 公式/样式/合并区/Table/筛选/CF/DV/隐藏行/行高：排序与保存不得静默破坏；
- 共享公式、数组公式、跨表引用：默认拒绝或按显式策略处理；
- 保存输出用独立 XLSX 实现重新打开校验；
- 稀疏 sheet、空 sheet、超大单行、超长文本、海量 sharedStrings。

交互/取消：

- 1M 行打开后首屏出现立即取消后台索引；
- 索引中连续切换 sheet；
- 后台索引中跳到远处行；
- 排序/保存中途取消；
- 多用户请求并发/排队与 stale 校验。

资源/故障：

- 同路径同大小同 mtime 内容替换；
- 缓存损坏/版本不匹配；
- 临时磁盘耗尽 → 预检拒绝或执行失败回滚；
- 排序/保存中 kill worker：原文件不变、临时清理；
- 连续打开/关闭 10 次 + 排序/保存后 wasm 内存高水位稳定。

### 14.3 基准与门禁

- 生成器与脚本：现有 `scripts/generate-large-xlsx.mjs`、`benchmark-large-xlsx.mjs` 扩展 1M×10 / 1M×20；
- 指标：meta/首屏/滚动/find/filter/sort/save 耗时、P50/P95/P99 step 耗时、主进程 RSS、worker/wasm 内存、临时磁盘峰值、缓存命中率；
- CI：日常单测 + verify；`XLSX_LARGE_TEST=1` nightly/发布前跑并记录基线；
- 每次 wasm 构建更新 `xlsx-engine.json`（sha/protocol/exports），`verify.mjs` 校验产物与 lock；pack `distHash` 保持自证。

---

## 15. 风险登记与回退

| 风险 | 影响 | 缓解/回退 |
| --- | --- | --- |
| 上游解析器无法真正分段 | W1 无法实现真增量 | 先做 P0-0 Spike；备选自建流式 reader 或保留一次性解析 + 明确大文件限制 |
| 单步超长行/字符串失控 | 界面卡顿、取消超时 | 字节/单元格硬预算 + 检查点；超长单行拒绝或单独同步处理 |
| WASM 线性内存只增不减 | 主进程内存增长 | 高水位重建实例/worker；关闭 session 释放；预算拒绝 |
| 索引缓存误命中/损坏 | 显示旧数据 | 内容 hash + engineBuildId + chunk checksum；缓存只是派生层 |
| 外部归并临时盘不足 | 排序失败 | `sort_plan` 预估 tempBytes；执行前拒绝；失败清理 run |
| 排序破坏 Excel 结构 | 文件损坏 | 第一阶段只做受限 Value Sort；结构冲突/公式默认拒绝 |
| 流式保存破坏未改 entry | 文件损坏 | I1 校验 + 输出重开抽查 + 临时文件原子替换 |
| Windows rename 覆盖失败 | 保存失败 | 同目录临时文件、重试策略、明确错误、原文件保持 |
| 大任务 JSON 往返开销 | 分段收益下降 | 20–50ms 片长、进度节流、后续二进制协议评估 |
| 多任务竞争同一会话 | 状态不一致 | 单 wasm 实例串行 step；快照版本校验；同会话写任务互斥 |

回退开关（可通过设置/环境覆盖）：

- `xlsx.limits.*` 收紧/放宽预算；
- 大表路径失败时回退既有网关/TS 路径（受体积/格数上限保护）；
- 关闭新流式排序/保存功能时保留现有小表排序与 gateway 保存；
- **不保留 native sidecar 任何可选路径**（包括诊断/实验开关）；历史 sidecar 代码/脚本/测试已清除，不作为回退方案。

---

## 16. 文件改动地图

### 新增（建议）

- `src/shared/task-types.ts`：Task/Progress/Budget/Error 公共类型；
- `src/engine/task-scheduler.ts`：JS 侧任务队列、优先级、step 调度、取消/超时/进度；
- `src/engine/index-cache.ts`：缓存目录/manifest/校验/LRU/清理；
- `src/engine/stream-writer.ts` 或扩展 `stream-save.ts`：保存/排序共享流式事务 writer 协调；
- `src/shared/sort-plan.ts`：SortPlan 类型/校验；
- `rust/xlsx-engine/wasm.rs`：task ABI/协议适配（通过 build-wasm 副本）；
- `scripts/build-wasm.mjs`：新增补丁锚点（流式解析/step/index/sort/writer）与产物校验；
- `tests/engine-task.test.mjs`、`tests/incremental-index.test.mjs`、`tests/index-cache.test.mjs`、`tests/xlsx-sort-plan.test.mjs`、`tests/xlsx-sort-engine.test.mjs` 等。

### 修改

- `src/engine/limits.ts`：新预算与超时；
- `src/engine/wasm.ts` / `wasm-worker.ts`：step 调用、生命周期回收、任务状态；
- `src/engine/sessions.ts`：引擎版本/coverage/缓存目录接入；
- `src/engine/wasm-read.ts` / `read-wasm.ts`：coverage-aware range/find/filter、preview 修正；
- `src/engine/commands/page.ts`：`sortPlan`/XLSX `sortSave`/保存事务/进度；
- `src/engine/stream-save.ts` / `archive.ts`：Rust 流式写入扩展；
- `src/engine/open-progress.ts`：task 进度事件；
- `src/editor/workstudio-host.ts` / `page/bridge.ts`：新 op/进度/错误文案透传；
- `src/editor/App.tsx` / `ExcelShell.tsx` / i18n 23 语言：排序规划提示、进度/取消、拒绝原因；
- `scripts/verify.mjs`、`scripts/pack.mjs`：wasm 产物/协议/worker 校验；移除/禁止 native sidecar 构建、打包与校验分支（不产生 `dist/native/**`）；
- `docs/xlsx/xlsx-large-file-plan.md`、`docs/xlsx/xlsx-large-table-ops-plan.md`：同步状态与边界。

---

## 17. 待确认问题（实施前拍板）

1. 上游 Rust 引擎的 ZIP/XML 解析器是否支持跨 `call` 状态保存？需要 P0-0 实测结论。
2. 时间片初值/硬上限与前台抢占策略（20–50ms 或 30–80ms）需按目标机器实测。
3. 持久缓存内容选「压缩 row XML 片段」还是「紧凑 cell 记录」？需按 1M 基准与磁盘占用决定。
4. XLSX 排序第一阶段：行高/隐藏行/样式索引是否随行移动？建议明确写成支持矩阵；不支持的属性检测到就拒绝或警告。
5. 公式排序策略：第一版默认拒绝是否满足业务？是否需要 `values` 显式模式。
6. 1M 目标是否要求完整索引在多少秒内完成？是否需要多 wasm 实例并行（先 Benchmark 再决定）。
7. 索引缓存默认目录/配额/清理策略与工作区临时目录权限确认。
8. Windows 原子 rename 覆盖目标文件的失败处理策略需结合现有 `saveCommit` 行为验证。

---

## 18. 最小启动包（如果只能先做三件事）

1. **P0-0 流式解析可恢复性 Spike**：决定整个方案可行性；
2. **P0-1 最小 Task Scheduler + 真增量索引 + 前台优先 + 资源预算**：先解决打开/跳转等待和取消；
3. **P0-2 Chunk Store + 缓存 manifest/配额**：为后续排序/保存提供可靠存储基础。

排序和复杂保存随后建立在这三件基础之上；不先做通用大平台、不先承诺完整 Excel 结构语义、**不把 native sidecar 重新拉回路线（彻底排除，无可选形态）**。
