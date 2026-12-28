# XLSX → Relation 流式导出协议设计（`export_relation` / XRB1 v1）

> 状态：设计稿（Phase 0.5 前置；已按协议评审修订：状态机、ABI、Mixed、Side Table、schemaHash、TTL、maxBytes、测试分层）
> 适用范围：`@workstudio/plugin-xlsx`（`packages/xlsx/**` + `docs/**`）
> 关联：
> - [`xlsx-analysis-design.md`](./xlsx-analysis-design.md)（分析语义层，后续按本文修订）
> - [`xlsx-large-file-v2-plan.md`](./xlsx-large-file-v2-plan.md)（WASM 主线、无 native sidecar）
> - [`xlsx-large-table-ops-plan.md`](./xlsx-large-table-ops-plan.md)（编辑/排序/保存仍归 xlsx-engine）
> - `packages/xlsx/scripts/benchmark-analysis-duckdb.mjs`（Phase 0 基准，Route A）
> - `packages/xlsx/src/engine/analysis/xrb1.ts`（TS 纯协议 Decoder，独立于 Arrow/DuckDB）
> - `packages/xlsx/tests/helpers/xrb1-encoder.mjs` + `tests/xrb1-codec.test.mjs`（独立参考 Encoder/Decoder 夹具）

---

## 0. 结论与边界

1. **`export_relation` 是 XLSX Engine 的数据读取能力，不是分析能力。**
   只负责把工作表区域高效、可恢复、保留必要 Excel 语义地导出为二进制批次；
   **不做筛选、聚合、JOIN、分组、SQL、排序**。这些属于 DuckDB / 语义层。
2. **三层职责不要合并**：

```text
XRB1           = xlsx-engine（Rust/WASM） ↔ TS 宿主之间的传输协议
ColumnarBatch  = TS 内部的数据抽象（typed arrays + sparse side records；不依赖 Arrow）
Arrow          = DuckDB 的数据接入格式（Relation Adapter 之后的独立适配层）
```

3. 最终职责划分：

| 模块 | 唯一职责 | 不负责 |
| --- | --- | --- |
| Rust → WASM `xlsx-engine` | XLSX 解析、索引、chunk 读取、流式导出 XRB1 批次、编辑/保存 | SQL、聚合、业务语义识别 |
| TS XRB1 Decoder | 校验帧/解码为 ColumnarBatch（纯协议，可独立单测） | Arrow、DuckDB、语义识别 |
| TS Semantic / Relation 层 | 区域/表头/汇总行识别、列类型与角色、日期/单位/公式缓存语义、缓存与血缘 | 原始字节解析 |
| Arrow Adapter | ColumnarBatch → Arrow RecordBatch/IPC | 协议解析 |
| DuckDB-Wasm Worker | SQL、筛选、聚合、JOIN、窗口、Profile | XLSX 解析/保存、Excel 语义 |
| Agent / Operation | 生成结构化 `AnalysisSpec`、解释结果、产出报告操作 | 任意 SQL、直接写 XLSX/DuckDB 文件 |

4. 数据事实来源不变量：**XLSX 原文件是唯一事实来源；Relation 是可重建派生视图；DuckDB 是临时计算环境；报告/修改只经现有 `xlsx.create` / `xlsx.apply`。**
5. 第一版**不引入** native sidecar、Rust Arrow/Parquet 依赖、`xlsx.read` 命令面改动；**不实现 Parquet 缓存**（先验证 XRB1 → Typed Arrays → Arrow → DuckDB）。

---

## 1. 背景：Phase 0 实测结论

Phase 0（Route A：`xlsx.page range` JSON 分块 → TS Arrow → DuckDB；Windows，Node v22，DuckDB-Wasm 1.32.0 MVP）：

| 规模 | meta | 物化总耗时 | 其中 JSON range | Arrow 构建 | DuckDB 插入 | 最慢查询 |
| --- | --- | --- | --- | --- | --- | --- |
| 10 万×20 | 5.5s | 11.9s | 10.8s | 0.32s | 0.66s | 0.11s |
| **50 万×20** | **7.7s** | **61.5s** | **56.9s（92.5%）** | **1.48s** | **2.85s** | **0.26s** |
| 100 万×10 | 8.6s | 67.0s | 62.1s | 0.96s | 3.64s | 0.38s |

- 瓶颈是 XLSX Engine → 主进程的 JSON 窗口协议；
- 50 万×20 首 chunk ≈19.6s（含首次索引），后续 244 chunk 的 JSON 读取 ≈37.3s；
- 冷索引成本独立存在，Phase 0.5 必须将「冷索引导出」与「热索引导出」分开计时；
- **不要为了热导出 10s 目标提前把 chunk 缓存改成二进制**：先测现有 `chunks.rs` 的 `serde_json` 解码占比，再决定是否迁移 chunk 存储，避免同时承担 XRB1 与 chunk 迁移两份复杂度。

---

## 2. 非目标（第一版）

- 不在 Rust 中实现公式重算、筛选、聚合、JOIN、SQL；
- 不支持跨工作簿导出、目录枚举、写回工作簿；
- 不支持断点续传/跨 Worker 恢复未完成导出（只支持取消、释放、从头重导出）；
- ~~不承诺 1M×20（`wasmMaxCells = 12_000_000` 会拒绝 2000 万格）~~ → P2-2 已放开到 25,000,000 格并完成 1M×20 基准；
- 不实现 progressive/partial 导出语义（第一版 `partial` 必须为 0，见 §5.1）；
- 不修改现有 `xlsx.read` 命令面（Phase 0.5 只做内部原型/基准/独立协议测试）。

---

## 3. 总体数据流

```text
┌────────────────────────────────────────────────────────────────────┐
│ xlsx-engine WASM Worker（独立，已有 wasi worker）                   │
│  session/chunk cache（现有索引）                                    │
│  export_relation_begin → descriptor                                │
│  xlsx_export_next(exportId, maxBytes) → XRB1 binary frame          │
│  export_relation_cancel / release                                  │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ Uint8Array（transferable）按批拉取
┌──────────────────────────────▼─────────────────────────────────────┐
│ 主进程 / Relation Adapter（TS）                                     │
│  xrb1.ts：校验 + 解码 → ColumnarBatch（typed arrays，不依赖 Arrow）  │
│  Semantic Layer：表头/汇总行/列角色/单位/日期/公式缓存/错误值        │
│  Arrow Adapter：ColumnarBatch → RecordBatch/IPC                    │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ Arrow IPC / 注册 buffer
┌──────────────────────────────▼─────────────────────────────────────┐
│ DuckDB-Wasm Worker（独立 Worker + 独立 WASM，独立生命周期/缓存）      │
│  register relation · SQL compiler · profile/aggregate/join/window  │
└────────────────────────────────────────────────────────────────────┘
```

第一版保留现有 `call(ptr,len)` JSON 控制通道（begin/cancel/release），只把数据批次改为新的二进制 ABI；不把整批数据塞 JSON，也不修改已有 `read_range` 语义。

---

## 4. 导出接口

### 4.1 逻辑接口（TS 内部 API，非插件命令面）

```ts
interface ExportRelationRequest {
  sessionId: string
  sheetId: string
  /** 0-based，闭区间；显式给出，不隐式猜 used range */
  range: { startRow: number; endRow: number; startColumn: number; endColumn: number }
  /** 只导出这些列（0-based 源列号）；缺省 range 内全部列 */
  columns?: number[]
  /** 严格类型模式（第一版唯一模式）；缺省该列用 mixed */
  columnTypes?: Array<{ column: number; type: 'float64' | 'int64' | 'bool' | 'utf8' | 'mixed' }>
  options: {
    /** 是否在 side table 携带公式文本 */
    includeFormula: boolean
    /** 公式缓存值是否进入主值列；false 时主值列 null，但 side table 仍记录公式与“文件存在缓存值”的事实 */
    includeCachedValue: boolean
    /** 错误值是否进入 side table（值列统一 null） */
    preserveErrors: boolean
    /** 是否输出逐源列的 styleIndex 伴随系统列 __styleIndex_c{sourceColumn}（i64；Excel 样式逐单元格，不能按行共享） */
    includeStyleIndex: boolean
    /** auto = 用 workbook 的 date1904；本协议只回显，不转换日期 */
    dateSystem: 'auto' | '1900' | '1904'
  }
  batchRows?: number       // 默认 2048，上限 8192
  maxBytes?: number        // 单帧上限，默认 4 MiB，硬上限 16 MiB，最小 1 KiB
}

interface ExportRelationDescriptor {
  exportId: string         // 不透明 ASCII token
  sheetId: string
  sheetName: string
  range: ExportRelationRequest['range']
  encoding: 'xrb1'
  exportAbiVersion: 1
  date1904: boolean
  columnCount: number      // 实际导出的列数（数据列 + 可选的逐源列 styleIndex 伴随列）
  totalRows: number        // range.endRow - range.startRow + 1
  columns: Array<{
    ordinal: number        // 批次内列序（0-based）
    sourceColumn: number   // 源工作表列号（0-based）
    name: string           // 'c0' 风格占位名；语义层之后覆盖为用户可见名
    type: 'null' | 'float64' | 'int64' | 'bool' | 'utf8' | 'mixed'
    system?: 'styleIndex'
  }>
  batchRows: number
  maxBytes: number
  indexing: { complete: boolean; indexedThroughRow: number | null }
  warnings: string[]
}

interface ExportRelationBatch {
  exportId: string
  sequence: number
  rowOffset: number        // 相对 range.startRow
  rowCount: number
  done: boolean            // = header.flags.last（派生字段，权威在 header）
  frame: Uint8Array        // XRB1 完整帧（含 header）；解码后即可释放
}
```

调用顺序：`begin → next × N → release`；提前结束用 `cancel` 或直接 `release`。

约束：

- **pull 模式**：一次只请求一帧；引擎每次有界工作（`batchRows` / `maxBytes`），不一次性生成全部数据；
- 批次带 `sequence / rowOffset / rowCount / last`，消费方可断言连续无漏行；
- Rust 导出状态只保存游标与参数，不缓存整表，内存与总行数无关；
- `begin` 只校验 session/sheet/range/columns 与参数、创建状态并返回 descriptor，**不强制建立全表索引**；首次 `next` 沿用现有 `read_range` 语义（当前单线程 WASM 会同步完成该表索引），因此 cold 计时自然落在 `firstNextMs`，hot（同 session 第二次导出）不再付索引成本；
- `range` 越界（超过 sheet 的 `rowCount`/`columnCount`）直接报 `export.range-out-of-bounds`，不做静默裁剪；
- **重要事实**：上游 `CellValue` 只有 `String / Number(f64) / Boolean`；Excel 数值单元格精度由 OOXML/引擎自身 f64 决定。`int64` 编码用于真实 64 位整数输入（如 `__styleIndex`、后续整数来源或 TS 构造的测试帧）；数值单元格转为 `int64` 仅当声明 `int64` 且值为有限整数且落在 ±(2^53−1) 内，否则进入 side table `type-mismatch`，**不静默转 f64/丢精度**。文本单元格 `"9007199254740993"` 保持 `utf8` 原样。

### 4.2 WASM ABI

保持现有 ABI 兼容：

```text
现有：
  memory
  _initialize()
  wasi_alloc(len) -> ptr
  wasi_free(ptr, len)
  call(ptr, len) -> i64        // JSON request/response，不变
  xlsx_protocol_version() -> u32   // 仍为 1（JSON 契约不变）

新增（由 build-wasm overlay 编入）：
  xlsx_export_abi_version() -> u32   // = 1；宿主据此判断导出能力
  xlsx_export_next(exportIdPtr: *const u8, exportIdLen: usize, maxBytes: u32) -> u64
  xlsx_export_last_error() -> u64
```

`xlsx_export_next` 返回值规则（冻结）：

| 返回值 | 含义 |
| --- | --- |
| `0n` | ABI 层致命错误，没有有效帧；原因通过 `xlsx_export_last_error()` 取（UTF-8 JSON `{code,message}`，同样由 `wasi_free` 释放；无错误时返回 0） |
| 非零且合法的 `ptr/len` | 一帧 XRB1 数据，包括正常数据帧、业务错误帧、取消帧、空数据集完成帧 |

硬性 ABI 规则：

1. `ptr`、`len` 各自不得超过 `u32::MAX`；`len >= 64`；
2. `ptr + len` 必须在当前 WASM linear memory 范围内；
3. `frameBytes <= maxBytes`（`maxBytes` 由宿主传入并被引擎 clamp 到 `[1 KiB, 16 MiB]`）；
4. 组合值按 `(ptr as u64) << 32 | len as u64` 打包；JS 侧用 `BigInt` 读取后显式拆分 `Number(v >> 32n)` / `Number(v & 0xffffffffn)`，不得用 `Number(v)` 直接转换；
5. 宿主必须对每个非零返回值恰好调用一次 `wasi_free(ptr, len)`（复制之后）；`0n` 不算缓冲区；
6. 空数据集返回合法完成帧（`status=0, last=1, rowCount=0`），不得用 `0n` 表示正常结束；
7. `0n` 的致命错误不得伪装成 XRB1 业务错误帧。
8. **`last_error` 生命周期（冻结）**：
   - 单实例单槽（wasm 实例内 thread_local/Engine 状态），只由 `xlsx_export_next` 的 `0n` 分支写入；
   - 每次 `xlsx_export_next` 开始前清空旧值；返回非零帧后保持为空；
   - `xlsx_export_last_error()` 读取**不清空**（幂等）；值保持到下一次 `xlsx_export_next` 开始、或 wasm 实例 reset/worker 重建；
   - 控制命令（begin/cancel/release）不写 `last_error`；宿主必须在 wasm worker 内**紧邻** `0n` 返回读取并复制，不能跨请求依赖旧错误（其他请求理论上可能随后调用 next 覆盖）；
   - `last_error` 返回的缓冲区同样用 `Box<[u8]>`/`wasi_free` 同一分配器，宿主复制后按返回的 `ptr/len` 恰好释放一次；无错误返回 `0n`。

控制命令仍通过现有 `call` JSON：

- `export_relation_begin`：`{ version:1, requestId, command:'export_relation_begin', sessionId, sheetId, range, columns?, columnTypes?, options, batchRows?, maxBytes? }` → `result = ExportRelationDescriptor`
- `export_relation_cancel`：`{ command:'export_relation_cancel', exportId }`
- `export_relation_release`：`{ command:'export_relation_release', exportId }`
- 响应格式沿用 `Response { version, requestId, ok, result?, error? }`。

Worker 协议扩展（必须，否则二进制帧到不了主进程）：

```ts
// 主 → worker
{ type: 'export_next', id, exportId, maxBytes }
// worker → 主
{ type: 'export_next_reply', id, ok: true, data: Uint8Array }  // transfer list 携带 buffer
{ type: 'export_next_reply', id, ok: false, code, message }
```

worker 内部：`ptr/len ← xlsx_export_next(...)` → 从 `memory.buffer` 复制到独立 `Uint8Array` → `wasi_free(ptr, len)` → `postMessage(..., [buffer])`。`0n` 时调用 `xlsx_export_last_error()` 取错误再 reject。进程内回退引擎（`createInProcessEngine`）同步实现同名接口。`EngineTransport` 增加可选 `exportNext(exportId, maxBytes, opts?)`。

### 4.3 导出状态机与错误码

```text
idle → running → completed
              ↘ cancelled
              ↘ failed
任意非终态/终态 → released（释放资源；release 幂等）
```

状态与帧语义（唯一权威规则）：

| 场景 | status | flags.last | rowCount | 下一状态 |
| --- | --- | --- | --- | --- |
| 普通数据帧 | 0 | 0 | > 0 | running |
| 最后一帧数据 | 0 | 1 | > 0 | completed |
| 空数据集完成 | 0 | 1 | 0 | completed |
| 错误帧 | 1 | 1 | 0 | failed |
| 取消帧 | 2 | 1 | 0 | cancelled |

规则：

- `last=1` 后**不允许**再取数据；状态转终态；
- 错误帧/取消帧只返回一次；之后对同一 exportId 再调 `next` 返回 `status=1,last=1` 的 `export.terminal` 错误帧（不改变终态）；
- 状态保留到 `release` 或 Idle TTL 清理（§7）；不允许依赖隐式自动释放；
- `release` 幂等：已释放再 release 返回成功；对终端状态 release 直接释放；
- `cancel` 对 running 生效（下一帧返回 cancelled 帧）；对终态是幂等 no-op；对不存在/已释放 exportId 报 `export.unknown-id`；
- 控制命令 `begin` 失败走 JSON error；`next` 中的业务错误走 XRB1 错误帧（`status=1`，`data` 区为 UTF-8 JSON `{code,message}`，`columnCount=0`）；ABI 致命错误走 `0n` + `last_error`。

稳定错误码：

- `export.invalid-request`
- `export.unknown-id`
- `export.expired`
- `export.terminal`
- `export.cancelled`
- `export.session-lost`
- `export.range-out-of-bounds`
- `export.batch-too-small`
- `export.encode-failed`
- `export.oom`

**取消语义的诚实声明**：当前 wasm 单线程构建无法在单次调用中途抢占；`export_relation_cancel` 只能作用于**批次之间**。每批工作有界（`batchRows` / `maxBytes`），取消延迟上界约等于一个批次耗时；真正中途取消依赖 V2 Task Engine，不在第一版承诺。

---

## 5. XRB1 二进制批次格式（v1，冻结候选）

所有整数均为**小端**；字符串 UTF-8；所有区段起始偏移按 8 字节对齐（填充计入 `frameBytes`，不计入 `bufBytes` 有效长度）。
帧自包含：`header(64) + columnDirectory(columnCount×96) + data + sideTable`。

### 5.1 Frame Header（固定 64 字节）

| Offset | Size | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | `magic` | ASCII `XRB1`（`58 52 42 31`） |
| 4 | 2 | `version` | = 1 |
| 6 | 2 | `flags` | bit0 `last`；**其余位必须为 0**（第一版 Decoder 拒绝任何未知非零位） |
| 8 | 4 | `status` | 0=ok，1=error，2=cancelled；其余非法 |
| 12 | 4 | `frameBytes` | 整帧字节数，必须等于实际 len 且 ≤ maxBytes |
| 16 | 4 | `headerBytes` | = 64 |
| 20 | 4 | `sequence` | 从 0 递增 |
| 24 | 4 | `rowOffset` | 相对导出 range 起始行的 0-based 行偏移 |
| 28 | 4 | `rowCount` | 本帧行数（status!=0 时必须为 0） |
| 32 | 4 | `columnCount` | 本帧列数（status==0 时 = descriptor.columnCount；status!=0 时为 0） |
| 36 | 4 | `columnDirOffset` | = 64（status!=0 时为 0） |
| 40 | 4 | `dataOffset` | 相对帧起点，8 字节对齐；status!=0 时指向错误 JSON |
| 44 | 4 | `dataBytes` | data 区有效字节数 |
| 48 | 4 | `sideOffset` | 0 表示无 side table；否则相对帧起点、8 字节对齐 |
| 52 | 4 | `sideBytes` | side table 有效字节数 |
| 56 | 4 | `schemaHash` | §5.4 规范计算的 FNV-1a 32 |
| 60 | 4 | `reserved` | = 0，Decoder 必须拒绝非 0 |

说明：

- `flags.partial`（V2 progressive）**不进入第一版语义**：bit1 保留但第一版必须为 0；Decoder 拒绝未知 flag 位。V2 再定义 partial 的数据完整性/重试规则；
- `maxBytes` 限制 `frameBytes`（含 header/directory/data/side/padding）；引擎不会产出超过它的帧；
- `status!=0`：`last=1`、`rowCount=0`、`columnCount=0`、`columnDirOffset=0`、`sideOffset=0`、`sideBytes=0`，`data` 区为 UTF-8 JSON `{code,message}`。

### 5.2 Column Directory（每列固定 96 字节）

从 `columnDirOffset` 开始，共 `columnCount × 96` 字节：

| Offset | Size | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 4 | `ordinal` | 批次内列序（必须 == 目录索引） |
| 4 | 1 | `type` | 0=Null, 1=Float64, 2=Int64, 3=Bool, 4=Utf8, 5=Mixed；其余 v1 非法 |
| 5 | 1 | `flags` | bit0 `hasValidity`；bit1 `hasNulls`；bit2 `systemStyleIndex`；其余必须 0 |
| 6 | 2 | `reserved` | 0 |
| 8 | 4 | `rowCount` | 必须 == header.rowCount |
| 12 | 4 | `reserved2` | 0 |
| 16 | 4 | `validityOffset` | 相对帧起点；无位图=0；必须 8 字节对齐 |
| 20 | 4 | `validityBytes` | 有位图时必须 == `ceil(rowCount/8)` |
| 24 | 32 | `bufOffset[0..7]` | 8 个缓冲区相对帧起点的偏移（u32 小端；未用=0；非零必须 8 字节对齐） |
| 56 | 32 | `bufBytes[0..7]` | 8 个缓冲区有效字节数 |
| 88 | 8 | `reserved3` | 0 |

`validity` 位图：LSB 优先，bit=1 表示非空；`rowCount=0` 时可无位图。`flags.hasNulls` 仅提示，Decoder 以 validity/kind 为准（`hasNulls=1` 却无 validity 非法）。

各 `type` 的缓冲区布局：

| type | buf0 | buf1 | buf2 | buf3 | buf4 |
| --- | --- | --- | --- | --- | --- |
| `Null` | — | — | — | — | — |
| `Float64` | `rowCount × f64`（空位填 0） | — | — | — | — |
| `Int64` | `rowCount × i64`（二补码 LE） | — | — | — | — |
| `Bool` | 位图 `ceil(rowCount/8)`（bit=1 true） | — | — | — | — |
| `Utf8` | `(rowCount+1) × u32` offsets（`offsets[0]=0`，非降，`offsets[rowCount]=bufBytes[1]`） | UTF-8 bytes | — | — | — |
| `Mixed` | `kind[rowCount]` u8 | 8 字节数值槽 `rowCount × 8B` | bool 位图 `ceil(rowCount/8)` | `(rowCount+1) × u32` offsets | UTF-8 bytes |

`Mixed.kind`：

| kind | 类型 | 数据存储 |
| --- | --- | --- |
| 0 | Null | 无（主值视为 null） |
| 1 | Float64 | buf1 对应 8 字节按 IEEE754 f64 解释 |
| 2 | Int64 | buf1 对应 8 字节按二补码 i64 解释（JS 解码为 BigInt，不损失精度） |
| 3 | Bool | buf2 位图 bit=1 true |
| 4 | Utf8 | buf3 offsets + buf4 UTF-8 bytes |
| 5 | Error | 主值视为 null，必须配套 side table `error` 记录 |

规则：

- `Mixed` 列必须 `flags.hasValidity=0`（空值由 `kind=0` 表达）；Decoder 若发现 Mixed 带 validity 则拒绝；
- 非 Mixed 列中，`Null` 类型整列 null；`hasValidity=1` 时逐行按位图；`hasValidity=0` 时全部非空；
- 空字符串与 NULL 必须可区分：`Utf8` 空字符串 = validity bit=1 且 `offsets[i]==offsets[i+1]`；NULL = validity bit=0；
- `includeStyleIndex=true` 时为**每个选中源列**追加一个伴随系统列：`name=__styleIndex_c{sourceColumn}`、`sourceColumn` 与数据列相同、固定 `type=Int64`、`flags.systemStyleIndex=1`，排在所有数据列之后（ordinal = dataColumnCount + j）；值来自 `CellRecord.styleIndex` 或默认 0；Excel 样式是逐单元格的，不能按行共享一个 style 列；
- 第一版不产出 `Date32/TimestampMs`；日期由语义层结合 `date1904` + `__styleIndex_c{sourceColumn}` + `meta.styles[].numberFormat` 转换；
- 字符串不截断：批次边界永远按完整单元格切分，不允许切 UTF-8 字节流。

### 5.3 严格类型模式与 Side Table

**严格类型模式（第一版唯一模式）**：`columnTypes` 是强约束，来自语义层，不由引擎猜；`mixed` 是逃生通道。

| 声明类型 | 接受的原始值 | 不接受时的行为 |
| --- | --- | --- |
| `float64` | 有限 f64 数字 | 字符串/布尔 → 主值 null + `type-mismatch`（aux=原始文本/`true`/`false`） |
| `int64` | 有限整数且 \|v\| ≤ 2^53−1 的 f64 数字；真实 i64 | 非整数/超安全范围/字符串 → null + `type-mismatch`（aux=原始值文本） |
| `bool` | 布尔 | 数字/字符串 → null + `type-mismatch` |
| `utf8` | 字符串 | 数字/布尔 → null + `type-mismatch`（不隐式 stringify） |
| `mixed` | 任意 | 逐格写入 Mixed 编码；错误值主值 null + side `error` |
| `null` | 仅空 | 任何值都进 `type-mismatch` |

**Side Table 结构**（`sideOffset` 指向；`sideBytes==0` 表示无记录）：

```text
SideHeader (16 bytes):
  0  2  sideVersion = 1
  2  2  sideFlags = 0
  4  4  recordCount
  8  4  auxBytes
  12 4  reserved = 0

Records (recordCount × 16 bytes):
  0  1  kind: 1=formula, 2=error, 3=type-mismatch
  1  1  flags: 按 kind 定义（见下）
  2  2  columnOrdinal   // 批次内列序（0-based）
  4  4  rowOffset       // 相对本帧起始行的 0-based 偏移
  8  4  auxOffset       // 相对 aux 区起点
  12 4  auxLen

Aux bytes: 按记录顺序拼接的 UTF-8 文本
```

`kind=1`（formula，文件事实与调用选项分离）：

- `flags.bit0`：aux 是公式文本（`includeFormula=true` 且公式存在时置 1；否则 auxLen=0）；
- `flags.bit1`：`cachedValueExists`（**文件事实**：OOXML 中存在缓存 `<v>`）；
- `flags.bit2`：`cachedValueExported`（**本次导出事实**：`includeCachedValue=true` 且缓存值已写入主值列）；
- 组合语义：`includeCachedValue=false` 且文件有缓存 → 主值 null，`cachedValueExists=1, cachedValueExported=0`（**不是** `formula-uncached`）；文件本就无缓存 → 两 bit 均 0；
- 一个公式单元格只产生一条 `formula` 记录；公式错误值（缓存值是错误）另加一条 `error` 记录。

`kind=2`（error）：

- `flags.bit0`：aux 是错误码文本（如 `#DIV/0!`、`#N/A`）；
- `preserveErrors=true`：主值列对应位置为 null（不得当字符串或 0），并产生该记录；
- `preserveErrors=false`：主值列为 null，且不产生 error 记录（`includeFormula` 仍可产生 formula 记录）。

`kind=3`（type-mismatch）：

- `flags.bit0`：aux 是原始值文本（数字用最小往返十进制/Rust `to_string()` 规范；布尔 `"true"`/`"false"`）；
- 仅在严格类型模式发生；主值列 null。

校验规则：`rowOffset < rowCount`；`columnOrdinal < columnCount`；`auxOffset+auxLen <= auxBytes`；flags 未定义位必须 0；aux 必须是合法 UTF-8；kind 非 1/2/3 非法。

### 5.4 schemaHash（冻结规则）

FNV-1a 32：`offset=0x811c9dc5`，`prime=0x01000193`（对每个字节 `h ^= b; h = (h * prime) >>> 0`）。

按 `columns` 升序（ordinal 0..n-1）逐个追加字节序列：

```text
u32le ordinal
u32le sourceColumn
u8    typeCode (0 null,1 float64,2 int64,3 bool,4 utf8,5 mixed)
u8    systemCode (0 none, 1 styleIndex)
u32le nameUtf8Len
nameUtf8 bytes
```

- 字符串统一 UTF-8；不依赖 JSON 序列化（避免 Rust/JS 转义差异）；
- 32 位只用于协议一致性检查，不作为安全校验；未来版本可加更强 schema 标识；
- 宿主在 `begin` 拿到 descriptor 后计算并缓存期望值，每帧校验 `header.schemaHash`，不一致直接拒绝 `export.schema-mismatch`。

---

## 6. 内存所有权与 ABI 规则

1. **Host → Guest**：控制请求走现有 `wasi_alloc` + 写 JSON + `call(ptr,len)`，调用后 `wasi_free`（现状不变）。
2. **Guest → Host 二进制帧**：
   - `xlsx_export_next` 把帧编码进 `Vec<u8>`，`into_boxed_slice()` 后按 `(ptr<<32)|len` 返回；
   - **所有权在返回时转移给宿主**；guest 不得在宿主释放前复用/修改该分配；
   - 宿主在 wasm worker 内把帧复制到独立 `Uint8Array`，立即 `wasi_free(ptr,len)`；不得把 `new Uint8Array(memory.buffer, ptr, len)` 视图 transfer 出 worker；
   - 每次非零返回恰好 free 一次；`0n` 无缓冲区；
   - 帧与 `last_error` 都必须由与 `wasi_free` 匹配的分配器分配（`Vec<u8>::into_boxed_slice` → `Box<[u8]>`，`wasi_free` 按精确 `ptr/len` 重建 `Box<[u8]>`）；不得用其他分配器/截断长度返回。
3. **致命错误**：`xlsx_export_next` 返回 `0n` 后，宿主调用 `xlsx_export_last_error()`（返回 packed ptr/len UTF-8 JSON；无错误时 0），复制后 `wasi_free`，以 `engine.*`/`export.*` 错误拒绝；该错误不能当作正常业务帧。
4. **导出状态归属**：状态保存在 wasm 实例内（`Engine`/thread_local），不超过实例生命周期：
   - worker 崩溃/terminate/timeout → 所有导出状态失效；
   - `close(sessionId)` / reset → 自动释放该 session 的导出；
   - 宿主 `wasm.ts` shutdown 清 pending 请求时一并 reject `exportNext`；
   - 不需要跨实例恢复；重新 `begin` 即可重建。
5. **解码校验顺序**：宿主/Decoder 必须按 §5 规则校验 `magic/version/length/offsets/alignment/rowCount/columnCount/schemaHash/UTF-8`；任一失败报错，不进入 Arrow/DuckDB。

---

## 7. 导出状态与资源管理（Rust 侧）

```rust
struct ExportState {
    export_id: String,
    session_id: String,
    sheet_id: String,
    sheet_index: usize,
    range: CellRange,
    columns: Vec<usize>,
    column_types: Vec<ExportColumnType>,
    options: ExportOptions,
    batch_rows: usize,
    max_bytes: usize,
    next_sequence: u32,
    next_row: usize,
    total_rows: usize,
    status: ExportStatus,     // Running | Completed | Cancelled | Failed
    created_at_ms: u64,
    last_used_at_ms: u64,
    pending_cancel: bool,
}
```

- 每个导出只保存游标与参数，不缓存整份已编码数据；
- **Idle TTL（冻结规则）**：
  - `createdAt`、`lastUsedAt`（每次 begin/next/cancel/release 更新）；
  - **Idle TTL = 60s** 无操作则释放；**最大生命周期 = 10min**；
  - 终态（completed/cancelled/failed）保留短暂状态（同样受 Idle TTL），之后释放；
  - 清理时机：在每次 `begin` / `next` / `cancel` / `release` 开头**同步顺带清理**过期状态；**不依赖后台定时器/线程**（WASM 单线程环境）；
  - 过期后再访问返回 `export.expired`（同时删除状态）。
- 并发限制：同引擎最多 4 个活跃导出；同 session 的导出串行；`next` 期间不执行其他任务；
- **`maxBytes` 自适应不得重复读取/解码 chunk**：
  1. 按 `batchRows` 从 chunk 读取并填充列缓冲区一次（内存上界 ≈ 一个 batch 或一个 256 行 chunk 的解码结果）；
  2. 在已填充的列缓冲区上编码 XRB1；若超 `maxBytes`，**只缩小本批编码行数**（二分/按字节预算回退），不重新读取 chunk、不重新 JSON 解码；
  3. 若单行仍超过 `maxBytes` → 返回 `status=1` 错误帧 `export.batch-too-small`；
  4. `maxBytes` 包含 header/directory/data/side/padding；默认 4MiB、clamp [1KiB,16MiB]；单字符串/单行需受 `maxBytes` 约束。
- **取消/失败后**：下一次 `next` 返回一次 `status=cancelled/error` 帧（`last=1`）；随后状态终态；再 `next` 返回 `export.terminal` 错误帧；`release` 幂等释放；
- **索引未完成（未来 V2 progressive）**：第一版 `flags.partial` 恒 0；当前单线程构建首次访问同步建完索引；V2 再定义 partial 语义，不得把未索引部分当空。

### 7.1 Rust 代码落点（不改 vendor submodule）

| 文件 | 职责 |
| --- | --- |
| `packages/xlsx/rust/xlsx-engine/export_relation.rs` | 核心：ExportState、begin/next/cancel/release、chunk → 列缓冲 → XRB1 编码、TTL 清理 |
| `packages/xlsx/rust/xlsx-engine/export_relation_protocol.rs` | 在 `protocol.rs` 模块内 `impl Engine` 桥接（访问私有 `sessions`），导出控制命令 JSON 处理 |
| `packages/xlsx/rust/xlsx-engine/wasm.rs` | 导出 `xlsx_export_abi_version` / `xlsx_export_next` / `xlsx_export_last_error`；控制命令拦截 |
| `packages/xlsx/scripts/build-wasm.mjs` | 锚点断言 + include 注入（lib.rs / protocol.rs / wasm.rs）+ `chunks.rs` XCH2 二进制缓存覆盖；manifest 记录导出符号；wasm.lock 流程 |
| `packages/xlsx/rust/xlsx-engine/chunks.rs` | XCH2 二进制列式 chunk 缓存（同 `write_chunk`/`read_chunk` 接口；Phase 0.5 性能实测后引入） |

实现注意：

- 初始版本复用上游 `chunks::read_chunk`（JSON 列缓存）；Phase 0.5 实测 500k×20 热导出 `loadMs=13.7s / next=14.2s`（约 96.5%）在 chunk JSON 解码后，已按实测结论用仓库内 `rust/xlsx-engine/chunks.rs` 覆盖为 **XCH2 二进制列式 chunk 缓存**（同接口；`read_range/find/filter` 共用），热导出 `loadMs` 降到 1.38s；
- `WorkbookSessions`/`WorkbookSession`/`IndexState.chunk_files`/`chunks::read_chunk` 在 `lib.rs` 根模块可被 include 的 `export_relation.rs` 访问；`Engine.sessions` 在 `protocol.rs`，通过 include 到 `protocol.rs` 的桥接模块访问；
- 不引入 Arrow/Parquet crate；保持 `MAX_WASM_BYTES = 12MB` / gzip 4MB 预算；
- 协议版本：`xlsx_protocol_version()` 保持 1；新增 `xlsx_export_abi_version() -> 1`；`wasm.ts` 启动能力探测（有导出符号才启用分析通道，旧 wasm 降级 Route A 并 warning `analysis.export-unavailable`）。

---

## 8. TS 宿主侧落点与模块分层

| 文件 | 改动 |
| --- | --- |
| `src/engine/analysis/xrb1.ts` | **纯协议**：常量、类型、`computeSchemaHash`、`decodeXrb1Frame`（校验 + 解码为 ColumnarBatch；不 import Arrow/DuckDB） |
| `src/engine/analysis/xrb1-arrow.ts`（后续） | `toArrowRecordBatch(ColumnarBatch)`；DuckDB 适配 |
| `src/engine/analysis/export-relation.ts`（Phase 1） | begin/next/release 封装、pull 循环、schemaHash/sequence/rowOffset 连续性校验、取消/释放 |
| `src/engine/transport.ts` | `EngineTransport` 增加可选 `exportNext(exportId, maxBytes, opts?)` |
| `src/engine/wasm-worker.ts` | 二进制导出消息分支；复制 + `wasi_free` + transfer |
| `src/engine/wasm.ts` | worker/进程内实现 `exportNext`；纳入 pending/超时/shutdown reject；能力探测 |
| `src/engine/wasm-contract.ts` | 补 meta 字段类型（见下）；不改变现有读投影字段 |
| `src/engine/sessions.ts` | 导出状态与 session 生命周期绑定（close/invalid 时释放/失效） |

TS `ColumnarBatch` 定义（Decoder 输出，含源行号便于 lineage）：

```ts
interface ColumnarBatch {
  sequence: number
  rowOffset: number           // 相对 range.startRow
  sourceStartRow: number | null  // 提供 rangeStartRow 时 = range.startRow + rowOffset
  rowCount: number
  done: boolean               // = header.flags.last
  status: 'ok' | 'error' | 'cancelled'
  error?: { code: string; message: string }
  schemaHash: number
  columns: ColumnBuffer[]     // typed arrays，无逐 cell 对象
  sideRecords: SideRecord[]   // kind/flags/columnOrdinal/rowOffset/aux
}

type ColumnBuffer =
  | { ordinal; type: 'null'; rowCount: number }
  | { ordinal; type: 'float64'; rowCount: number; values: Float64Array; validity: Uint8Array | null }
  | { ordinal; type: 'int64'; rowCount: number; values: BigInt64Array; validity: Uint8Array | null }
  | { ordinal; type: 'bool'; rowCount: number; values: Uint8Array; validity: Uint8Array | null } // 0/1
  | { ordinal; type: 'utf8'; rowCount: number; values: Array<string | null> } // null 与 '' 区分
  | { ordinal; type: 'mixed'; rowCount: number; kinds: Uint8Array; values: Array<number | bigint | boolean | string | null> }
```

**元数据现状核对**：上游 Rust `WorkbookMetadata`/`SheetMetadata` 已经序列化 `date1904`、`definedNames`、`tables`、`pivotRanges`、`pivotTables`、`freeze`、`printArea`、`outlineLevelRow/Col` 等；当前缺口是 `wasm-contract.ts` 未类型化、TS 小表解析路径（`xlsx-parse.ts`）未补齐同形字段。Phase 1 补契约 + TS parity，不需要先改 Rust 元数据。

**Decoder 性能目标**：解码使用 `DataView`/typed arrays/`TextDecoder`，禁止逐 cell JS 对象；Mixed 之外保持列式 typed arrays；`xrb1.ts` 不依赖 Arrow，Arrow 构建在独立模块（Arrow 版本变化不污染协议层）。

---

## 9. DuckDB 接入边界与 Wrapper 修正项

- DuckDB 只接收 Relation（Arrow IPC / 注册 buffer；第一版不做 Parquet 缓存），不解析 XLSX、不读会话文件、不访问任意工作区路径；
- 第一版执行限制：`threads=1`、可配置 `memory_limit`、查询超时、结果行/字节上限、`enable_external_access=false`、只允许已注册 relation；
- **必须修复 Phase 0 暴露的两个 Wrapper 问题**：
  1. **pending Promise 不 settle**：包装层维护 `pending: Map<id,{resolve,reject}>`；Worker terminate/exit/error/超时/重置时统一 reject（`exportNext` 同样纳入）；
  2. **错误路径 `_setThrew is not defined`**：专项覆盖非法 SQL、PRAGMA、类型错误、内存超限、取消、terminate 后重启；结构化 Spec 编译 + 参数校验避免用户可控 SQL 触发；必要时评估 builds/版本；
- 记录 MVP/EH/COI 选择、wasm 体积（MVP ≈37.5MB）、启动时间（≈1.5s）到基准与预算。

---

## 10. Phase 0.5：Route B 接口原型与验收

### 10.1 实施顺序（按协议先行拆分）

| 阶段 | 任务 | 完成标准 |
| --- | --- | --- |
| 0.5.1 | 冻结 ABI 与 XRB1 v1 协议 | 本文 Header/Directory/Mixed/Side Table/状态码/schemaHash 无歧义；参考 Encoder/Decoder 可用 |
| 0.5.2 | 独立 Rust Encoder | 固定测试数据（或等价 Rust 单测）生成合法 XRB1 帧，字节与 TS 参考 Encoder 一致 |
| 0.5.3 | 独立 TS Decoder | `xrb1.ts` 不依赖 WASM/Arrow/DuckDB，完整解码并拒绝非法帧；单测全绿 |
| 0.5.4 | WASM 二进制 ABI | `exportNext` 指针/长度/复制/free/transfer/`0n`+`last_error` 正确；BigInt 拆分测试 |
| 0.5.5 | 真实 XLSX 接入 | 与 Route A/源单元格逐批对拍；语义夹具通过 |
| 0.5.6 | Arrow/DuckDB 导入 | ColumnarBatch → Arrow → DuckDB 导入/查询正确；**不做 Parquet 缓存** |
| 0.5.7 | 性能测试 | cold/hot 分开，分阶段统计；与 Route A 对比 |
| 0.5.8 | 稳定性测试 | 取消、超时、崩溃、pending reject、TTL、release、泄漏回归 |

原则：**先写独立 Decoder 与参考 Encoder，再接 WASM**；不要同时调 Rust、WASM、Worker、Arrow、DuckDB。

### 10.2 交付物

1. 协议与参考实现：`src/engine/analysis/xrb1.ts`（Decoder + constants + schemaHash）；`tests/helpers/xrb1-encoder.mjs`（独立参考 Encoder，不复用 Decoder 代码计算 hash）。
2. 测试：`tests/xrb1-codec.test.mjs`（见矩阵），通过 esbuild 单独打包 TS Decoder，不启动 WASM/DuckDB。
3. Rust `export_relation` 原型 + `wasm-worker` 二进制通道 + `wasm.ts exportNext`；重编 `xlsx-engine.wasm` 并按既有流程更新 `wasm.lock.json`（不伪造 hash）。
4. 基准脚本扩展：`benchmark-analysis-duckdb.mjs --route b`；同 session cold/hot 两轮 + 分阶段计时，至少分别记录：

   | 指标 | 目的 |
   | --- | --- |
   | chunk JSON 解码耗时 | 判断是否需要改二进制 chunk |
   | CellRecord → ColumnBuffer 耗时 | 判断列式转换成本 |
   | XRB1 编码耗时 + Encoder 吞吐量（MB/s） | 判断 Rust Encoder 成本 |
   | WASM 内存分配耗时 | 判断分配策略 |
   | WASM → TS 复制耗时（worker transfer） | 判断跨边界复制成本 |
   | TS Decoder 耗时 | 判断解码是否成为新瓶颈 |
   | Arrow 构建耗时 | 判断 Arrow Adapter 成本 |
   | DuckDB 插入耗时 | 确认计算引擎仍不是瓶颈 |
   | begin / firstNext / steadyNext / 查询 / RSS / 峰值 / 临时盘 | cold vs hot 与整体预算 |

   独立保留 **Rust Encoder 吞吐量（MB/s）**，避免未来凭总耗时猜测 chunk 格式是否需要迁移。
5. 对拍夹具：
   - 性能：50 万×20（主）、10 万×20、100 万×10 回归；
   - 语义：小夹具（公式有缓存/无缓存/`includeCachedValue=false`、错误值、日期 1900/1904、重复表头/空表头、汇总行、混合类型列、样式/隐藏列、中文/emoji/空字符串）；
   - 数值精度：`0.1`、`1.20`（数值 1.2 + style 显示）、`00123`（文本）、`9007199254740993`（文本；int64 帧测试 ≥2^53 精度）、`9223372036854775807`、`-9223372036854775808`、`1E3`、空字符串 vs NULL、Excel Error。
6. Worker 隔离回归：DuckDB terminate/crash/超时不影响 xlsx 导出；xlsx worker 崩溃后重新 begin 可重建；pending 请求被 reject 不泄漏。

### 10.3 测试矩阵（协议测试必测）

| 类别 | 必测项目 |
| --- | --- |
| 帧结构 | 空帧（rowCount=0 列目录完整）、单列/多列、非法 offset/长度/对齐、frameBytes 不一致、magic/version/reserved 非 0 |
| 状态 | data/last/empty-completion/error/cancel/terminal/unknown-id/expired；`last=1` 后再 next；cancel/release 幂等 |
| 类型 | Null/Float64/Int64/Bool/Utf8/Mixed；Mixed 全 kind（含 i64/bool/error）；严格模式 type-mismatch |
| 数值精度 | 0.1、1.20 显示 vs 数值、00123 文本、2^53±、i64 min/max、NaN/Inf 处理（拒绝/错误值） |
| 字符串 | 中文、emoji、混合中英、超长字符串、空字符串 vs NULL、偏移跨越批次不切字符、非法 UTF-8 拒绝 |
| 空值 | 全 NULL 列、混合 NULL、hasValidity/hasNulls 一致性 |
| Excel 语义 | 公式缓存存在但 `includeCachedValue=false`（flags 区分）、无缓存公式、错误值、公式错误、styleIndex、date1904 |
| Side Table | 记录越界、flags 非法位、aux 越界/非法 UTF-8、columnOrdinal/rowOffset 越界、多条同格记录 |
| 边界 | maxBytes 恰好/超限、单行超 maxBytes、batchRows 变化、大 rowCount 拒绝 |
| 生命周期 | worker terminate、session close、WASM reset、TTL 清理（同步触发） |
| 稳定性 | 随机损坏帧/Fuzz（任何输入不得 panic/无限循环/越界读；只允许抛结构化 Xrb1Error）；基于结构字段的定向变异（offset/length/recordCount/buffer 重叠） |
| 确定性 | 相同输入连续编码 100 次输出字节完全一致（Rust/JS） |
| 极端 Side Table | 单列公式密集、同一单元格多条 side record、aux 区大量 UTF-8 文本 |
| maxBytes 回退 | 首次编码超限失败；在已解码列缓冲上 slice_rows 后成功；行连续无遗漏、不重复读取 |
| 逐字节 golden | `tests/fixtures/xrb1/*.xrb`：JS 参考 Encoder == Rust Encoder == 可被 TS Decoder 解码 |

### 10.4 验收指标（Phase 0.5 目标，待实测校准）

| 指标 | 目标/判据 |
| --- | --- |
| 正确性 | 同夹具 XRB1 解码结果与 Route A/源单元格真值逐批一致；side table 公式/错误/类型异常数量与位置一致 |
| 语义保留 | `date1904`、`styleIndex`、公式缓存事实/导出事实、错误码、原始文本可恢复；无逐 cell 元数据对象 |
| 性能（hot） | 500k×20 同 session 第二轮 `begin→last` ≤ **10s**（目标，不含冷索引）；Arrow 构建 + DuckDB 插入 ≤ 5s；若 hot 仍 >10s 且瓶颈在 chunk JSON 解码，**再**评估二进制 chunk 改造 |
| 性能（cold） | 单独记录首次索引时间（当前基线 ≈19.6s）；cold 与 hot 分别报告，不混淆 |
| 内存 | 单批 `maxBytes` 有界；500k×20 工作流峰值 RSS 不高于 Route A（≈676MB），不随总行数线性增长（DuckDB 表本身除外） |
| 取消/释放 | cancel 后下一帧 `status=2`；release 幂等；TTL 同步清理有效；worker terminate 后 pending reject |
| 隔离 | 现有 DuckDB/xlsx 隔离用例全过；xlsx 导出与 DuckDB 查询互不阻塞 |
| 构建/分发 | `build-wasm --require` 通过，导出符号进 manifest，`wasm.lock.json` 流程合规；wasm 体积不超预算 |

### 10.5 Go/No-Go

- **Go 进入 Relation Layer/Phase 1**：协议矩阵与语义对拍通过 + hot 导出达标或明确瓶颈在 chunk 解码且有下一步计划；
- **No-Go/返工**：XRB1 仍受限于 `chunks` JSON 解码且无改善，或单批内存/复制不可控 → 先把 chunk 存储改二进制列式（仍属 xlsx-engine 数据读取层，不引入 SQL）。

---

## 11. 风险与开放问题

| 风险 | 影响 | 缓解/下一步 |
| --- | --- | --- |
| chunk 缓存格式（已由 XCH2 二进制替换） | JSON 解码曾占热导出 96.5% | 已按实测切换 XCH2；`read_range/find/filter/export` 全量回归通过；后续可再加 delta/字典压缩 |
| 上游 `CellValue::Number(f64)` | 数值单元格本身精度上限 f64；不能凭空恢复 >2^53 整数 | 文本保持 utf8；int64 严格模式不静默转换；数值精度测试覆盖 |
| 共享/数组公式、富文本 | 公式文本/side table 语义不完整 | 复用 `CellRecord.formula/array_ref`；语义夹具验证并记录策略 |
| NumberFormat/日期识别 | 引擎不解析样式，语义层需 styleIndex | 逐源列 `__styleIndex_c*` + meta.styles；验证内置日期格式；不凭显示文本猜类型 |
| 混合类型/错误值 | 列类型错配 | 严格模式 + Mixed + side table type-mismatch/error |
| 批次多次复制 | wasm→worker JS→main→DuckDB 拷贝 | 每批 ≤ maxBytes 可控；先测峰值；后续可考虑 Arrow IPC 直出或 worker 直连减拷贝 |
| 取消不是即时 | 单线程 wasm 无法抢占 | 批次有界 + 文档声明；真取消依赖 V2 Task Engine |
| 旧 wasm 无导出符号 | 分析直接失败 | `xlsx_export_abi_version` 能力探测 + 降级/明确报错 |
| duckdb-wasm 错误路径/取消 bug | 异常 SQL 崩溃/挂起 | pending reject、结构化 Spec、专项错误用例、版本锁定 |
| 1M×20 被 `wasmMaxCells` 拒绝 | P2-2 已放开至 25M 格，1M×20 通过（冷 96.3s / 峰值 RSS 711.5MB） |

---

## 12. 与其他文档的同步（后续）

- `docs/xlsx/xlsx-analysis-design.md`：删除 Rust `aggregate_rows/profile_rows` 与 sidecar 依赖，改为 `export_relation → Relation Layer → DuckDB SQL`；保留 L0/L1 语义、coverage/lineage、overrides；
- `docs/xlsx/xlsx-large-file-v2-plan.md`：D1 改为「xlsx-engine 文件引擎 + DuckDB 分析引擎」双引擎职责；补双 Worker/目录/预算隔离；
- `docs/xlsx/xlsx-large-table-ops-plan.md`：注明排序/去重/保存仍归 xlsx-engine，分析统计归 DuckDB；
- `packages/xlsx/skills/xlsx/SKILL.md`：等命令面/语义层落地后再切换，不提前写不存在的 `schema/profile/aggregate` 流程。

---

## 13. Phase 0.5 下一步执行清单

1. 评审冻结本文 §5 的 Header（64B）/Directory（96B）/Mixed/Side Table/schemaHash/状态机/错误码；
2. 落地 `src/engine/analysis/xrb1.ts` + `tests/helpers/xrb1-encoder.mjs` + `tests/xrb1-codec.test.mjs`（独立协议测试先行）；
3. 实现 Rust `export_relation` 原型（Flat range、Float64/Int64/Bool/Utf8/Mixed、严格模式、side table、pull batches、cancel/release、Idle TTL、maxBytes 不重读）；
4. 扩展 `wasm-worker` 二进制消息 + `wasm.ts exportNext` + `0n`/`last_error` + pending reject；
5. 扩展基准脚本：同 session cold/hot 两轮 + 分阶段计时 + Route A 对拍；
6. 补语义/数值精度/UTF-8/Fuzz/生命周期测试；
7. 跑 50 万×20 主基准，按 §10.4/§10.5 出 Go/No-Go；
8. 通过后再进入 Relation Layer / RelationSet / 三层缓存 / SQL Compiler（Parquet 缓存届时再评估）。

---

## 14. Phase 0.5 实现进度（滚动更新）

### 0.5.1 协议冻结候选（完成）

- 规范：本文 §5；
- TS 纯 Decoder：`src/engine/analysis/xrb1.ts`；
- 独立 JS 参考 Encoder：`tests/helpers/xrb1-encoder.mjs`；
- 协议单测：`tests/xrb1-codec.test.mjs`（含非法帧矩阵、Fuzz 1500 轮）。

### 0.5.2-A 纯 Rust Encoder（完成）

`packages/xlsx/rust/xrb1/`（零外部依赖，不依赖 XLSX Engine / Session / Chunk / WASM）：

| 文件 | 职责 |
| --- | --- |
| `src/frame.rs` | 常量、LE 写读辅助、FNV-1a 32 |
| `src/column.rs` | ColumnInput/ColumnData、validity、各类型 buffer、schema_hash |
| `src/mixed.rs` | Mixed kind 与 buffer 编码 |
| `src/side_table.rs` | SideRecord/SideKind、aux 拼接与确定性编码 |
| `src/encoder.rs` | FrameInput、状态帧、ok 帧布局/对齐、maxBytes 校验、`slice_rows` |
| `src/fixtures.rs` | 与 JS 参考 Encoder 相同的测试夹具定义 |
| `examples/encode_fixtures.rs` | 输出全部夹具帧，供 Node 侧实时对拍 |
| `tests/parity.rs` | golden 逐字节、确定性 100 次、maxBytes/slice、极端 side table、非法输入 |

### 0.5.2-B Rust / JS 逐字节对拍（完成）

- 共享 golden：`packages/xlsx/tests/fixtures/xrb1/*.xrb`（basic / mixed / side-table / empty-completion / error-frame / cancelled-frame / dense-side）；
- Node 测试：`tests/xrb1-rust-parity.test.mjs`
  - JS 参考 Encoder == golden；
  - TS Decoder 解码 golden 正确；
  - 若本机有 cargo：实时运行 Rust `encode_fixtures`，Rust 输出 == golden 且可被 TS Decoder 解码（无 cargo 时跳过该用例）。

验证命令：

```bash
cargo test --manifest-path packages/xlsx/rust/xrb1/Cargo.toml
node --test packages/xlsx/tests/xrb1-codec.test.mjs packages/xlsx/tests/xrb1-rust-parity.test.mjs
```

### 0.5.2-C 真实 XLSX Chunk 集成（完成，含直接 WASM ABI 验证）

- `packages/xlsx/rust/xrb1/src/relation.rs`：`SourceCell` → `RelationWindow` → `FrameInput`（严格类型、公式缓存事实/导出选项、错误值、Mixed、空字符串 vs NULL、逐源列 styleIndex）；
- `packages/xlsx/rust/xlsx-engine/export_relation.rs`：ExportState/管理（Idle TTL、maxBytes 缩行不重读、cancel/release/terminal）、`chunks::read_chunk` → `CellRecord` → `xrb1`，含 `WorkbookSession.date_1904`（build-wasm 锚点注入）；
- `packages/xlsx/rust/xlsx-engine/export_relation_protocol.rs`：`export_relation_begin/cancel/release` 控制命令桥（include 进 protocol.rs 访问私有 sessions）；
- `packages/xlsx/rust/xlsx-engine/wasm.rs`：`xlsx_export_abi_version` / `xlsx_export_next` / `xlsx_export_last_error`（0n + last_error 生命周期）；
- `packages/xlsx/scripts/build-wasm.mjs`：注入 xrb1 模块、export_relation 模块与 date_1904 字段，要求导出符号并更新 `wasm.lock.json`；
- Node 集成测试 `tests/export-relation-real.test.mjs` + 夹具 `tests/helpers/export-relation-fixture.mjs`：
  - 真实 XLSX：混合/严格类型/公式缓存/无缓存/公式错误/错误值/空串 vs NULL/布尔/中文 emoji/styleIndex/共享公式展开/date1904 与 dateSystem 覆盖；
  - `maxBytes` 缩行多帧、连续行无遗漏、每帧 ≤ maxBytes；
  - cancel/terminal/release 幂等、未知导出 `0n` + `last_error` 幂等读取与成功 next 清空；
  - 解码使用纯 TS `xrb1.ts`。

### 0.5.4 主进程 ↔ worker 二进制通道（完成）

- `wasm-worker.ts`：`export_next` 消息 → `xlsx_export_next` → 复制独立 `Uint8Array` → `wasi_free` → transfer 回复；`0n` 时同轮读取 `last_error` 并抛结构化错误；
- `wasm.ts`：worker / 进程内版都实现 `exportAbiVersion()` + `exportNext()`；纳入 pending 表、超时、shutdown 统一 reject；
- `limits.ts`：新增 `timeouts.exportNext`（默认 120s）；`timeoutForCommand('export_relation_next')`；
- `src/engine/analysis/export-relation.ts`：begin/cancel/release/iterate/collect 封装 + sequence/rowOffset/帧长校验；
- `tests/export-relation-worker.test.mjs`：worker 路径、maxBytes 覆盖、cancel、`exportNext` 超时 pending reject + 重启恢复、进程内回退路径。

### 0.5.6/0.5.7 Arrow/DuckDB 导入与冷热基准（完成）

- `scripts/benchmark-analysis-route-b.mjs`：同 session cold/hot 两轮，分阶段记录
  begin / exportNext / Rust profile（load/relation/encode）/ TS Decode / Arrow 构建 / DuckDB 插入 / 查询 / RSS；
- `xrb1-arrow` 转换暂放基准脚本 helper（apache-arrow 仍为 devDependency，未进插件运行时包）；
- **chunk 缓存优化（实测驱动）**：优化前 hot `next=14.24s`，Rust profile `loadMs=13.75s (96.5%)`、`relationMs=216ms`、`encodeMs=40ms`；据此新增 `rust/xlsx-engine/chunks.rs`（XCH2 二进制列式缓存，build-wasm 副本覆盖），全量测试通过后热导出 `loadMs=1.38s`、`next=1.72s`。

**500k×20 实测（本机，Route B vs Route A）**：

| 指标 | Route A（JSON range） | Route B（优化前） | Route B（XCH2 后） |
| --- | --- | --- | --- |
| 物化/next 总耗时 | 61.5s | hot 14.24s | **hot 1.72s** |
| 其中 load/JSON | 56.9s | 13.75s | 1.38s |
| Rust encode | — | 40ms | 31ms |
| TS decode | — | — | 107ms |
| Arrow 构建 | 1.48s | 1.23s | 0.96s |
| DuckDB 插入 | 2.85s | 3.95s | 3.19s |
| hot 端到端（next+decode+arrow+insert） | — | — | **≈6.0s** |
| 冷索引（firstNext，含索引） | ~19.6s（首 range） | 23.9s | **20.9s** |
| 工作流峰值 RSS | 675.7MB | 502MB | 547.7MB |

- 500k×20 hot 端到端 ≈6.0s，达到 Phase 0.5 的 ≤10s 目标；冷索引仍是独立成本（约 20.9s），与设计预期一致；
- `scripts/benchmark-analysis-duckdb.mjs` 保持 Route A；`benchmark-analysis-route-b.mjs` 为 Route B；
- 稳定性：取消/终态/`last_error`/pending reject/worker 重启/进程内回退/真实语义夹具/协议 Fuzz 全部有测试。

### 下一步

- **Phase 1**：Relation Layer / RelationSet / schema/profile 语义识别 / 三层缓存 / SQL Compiler；
- 将 Arrow Adapter 从基准 helper 提升为正式模块（决定 apache-arrow 运行时依赖与打包体积）；
- 1M×20 限额/索引改造独立立项；页面 live 与 `schema/profile/aggregate` 命令面落地后再更新 SKILL。

---

## 15. Phase 1 基础设施进度（滚动更新）

### 15.1 Arrow Adapter（完成）

- `src/engine/analysis/xrb1-arrow.ts`：`columnarBatchToArrowTable` / `columnarBatchToArrowIPC` / `BuiltArrowBatch`；
  - 支持 Null/Float64/Int64(BigInt)/Bool/Utf8/Mixed（auto 推断同型或 utf8）；
  - 显式 Arrow 类型，空串 vs NULL 区分；混合/重复列名自动去重；
  - 状态帧（error/cancelled）拒绝转 Arrow；
- 运行时依赖显式加入 `apache-arrow@17.0.0`（与 `@duckdb/duckdb-wasm` 一致）；
- 测试：`tests/xrb1-arrow.test.mjs`。

### 15.2 Relation Layer / RelationSet（完成）

- `src/engine/analysis/relation.ts`：
  - `Relation` 模型：稳定内部列 ID `c{sourceColumn}`、用户可见 `name`、type/role/unit/nullable、style 伴随列 ordinal、provenance（formula/cached/error/type-mismatch）、coverage、excludedRows、warnings、lineage、decoded `batches` + `sideRecords`；
  - `buildRelation()`：从 export descriptor + 解码批次构建；基础语义分类（日期关键词/style numFmt、ID、measure、text、dimension、helper）、单位解析 `(万元)/(元)`、混合列类型推断（异质 → `unknown` + warning）；
  - `RelationSet`：按名称注册/查找/去重/清空；`relationColumn` / `relationColumnValues`。
- 测试：`tests/analysis-relation-cache-sql.test.mjs`。

### 15.3 三层缓存基础设施（完成）

- `src/engine/analysis/cache.ts`：
  - `structureCacheKey(contentHash, v)` / `relationCacheKey(contentHash, v)` / `queryCacheKey(relationHash, normalizedSpec, engineVersion, v)`；
  - `AnalysisCache`：内容寻址文件缓存（`<key>.bin`）、原子 temp+rename 写入、mtime LRU 字节配额 prune、JSON/bytes 读写、坏 JSON 当未命中并删除、`invalidateContentHash()` 批量失效 L1/L2、`clear/stats/listKeys`；
  - 目录由调用方传入（通常 `scope.dataDir`，与 wasm runtime 目录分离）。

### 15.4 SQL Compiler（完成）

- `src/engine/analysis/sql-compiler.ts`：
  - 结构化 `AnalysisSpec` → SQL：`from / joins(inner|left) / where / groupBy / measures(sum|avg|min|max|count|countDistinct) / orderBy / limit / offset`；
  - 表名必须来自已注册 Relation，列必须匹配唯一内部 ID 或唯一可见名；支持 `relation.column` 限定与跨 JOIN 列；歧义/未知列/未知关系报结构化错误；
  - SQL 标识符双引号转义 + 字符串字面量单引号转义；limit 硬上限 10000；JOIN/measures 数量上限；仅内部生成 SQL，不接受原始 SQL；
  - 错误码：`analysis.unknown-relation/column/ambiguous-column/invalid-spec/...`。
- 测试：`tests/analysis-relation-cache-sql.test.mjs`。

### 下一步

- 将 Relation Layer + 缓存 + SQL Compiler 接入 DuckDB 独立 Worker 与 `schema/profile/aggregate` 内部编排；
- 页面 live / 命令面 / SKILL 仍待语义层稳定后再切换；1M×20 独立立项。

---

## 16. Phase 2 DuckDB 接入与 schema/profile/aggregate 内部编排（滚动更新）

### 16.1 DuckDB 独立分析引擎（完成）

- `src/engine/analysis/duckdb.ts`：
  - 独立 `worker_threads` + 独立 WASM 实例（`duckdb-node.cjs` + `duckdb-node-mvp.worker.cjs` + `duckdb-mvp.wasm`）；
  - `DuckDbEngine.create({ timeoutMs, maxResultRows, maxResultBytes, memoryLimitMb, assetsDir })`；
  - 每个请求带超时 + 死亡监听（worker error/exit/terminate 时 pending reject；超时直接终止独立 worker，不拖累 xlsx）；
  - `query()` 结果行/字节限额 + `truncated` + BigInt/Normalize + 列类型；
  - `insertArrowIPC()` / `registerRelation()`：按 Relation 稳定内部列 ID 建表，过滤 `excludedRows`（表头/汇总行）并剔除 styleIndex 系统列；
  - `SET enable_external_access=false`（失败记 warning）；`maximumThreads:1`；
  - 资产解析：`dist/duckdb/` 优先，dev/test 回退 node_modules；
- 构建/分发：
  - `@duckdb/duckdb-wasm@1.32.0` 移入运行时依赖；
  - `scripts/build.mjs` 复制 `dist/duckdb/{duckdb-node.cjs,duckdb-node-mvp.worker.cjs,duckdb-mvp.wasm,manifest.json}`；
  - `scripts/verify.mjs` 校验 manifest/version/size/sha256；
- 测试：`tests/analysis-duckdb.test.mjs`（注册关系排除汇总行、SQL Compiler 查询、结果截断、超时终止 worker 与重建）。

### 16.2 Schema 识别基线（完成）

- `src/engine/analysis/schema.ts`：
  - 表头行识别（首行启发式 + 低置信度问题/确认项，不硬猜）；
  - 汇总行关键词识别（合计/小计/总计/汇总/total/subtotal/sum）；
  - 列名（空/重复自动去重 + warning）、类型推断（number/boolean/string/unknown + mixed warning）、角色/单位、style 日期识别；
  - `overrides`（headerRows/summaryRows/columns name/role/type/unit）→ `appliedOverrides` + confidence=1；
  - 输出 `confidence/evidence/warnings/questions/confirmations/excludedRows`；
  - `exportColumnTypeForSchema()` 映射到导出严格类型。

### 16.3 内部编排（完成）

- `src/engine/analysis/analyzer.ts`：
  - `detectAnalysisSchema()`：预览导出（默认 100 行，includeStyleIndex）→ `detectSchema` → L1 `AnalysisCache` 落盘/命中；
  - `materializeRelation()`：按 schema 严格类型导出完整范围 → `buildRelation`（`excludedRows`/provenance/lineage/excluded style 列）；
  - `registerRelations()`：将 Relation/RelationSet 注册到 DuckDB；
  - `runAggregate()`：结构化 spec → SQL Compiler → DuckDB → 信封（`data.sql/rows/columns/select/spec/truncated`、`warnings`、`coverage`、`lineage`、`text`）；
  - `runProfile()`：逐列 COUNT/COUNT(DISTINCT)/MIN/MAX/null + provenance → 信封；
  - `schemaEnvelope()`：schema 同形信封；
- 测试：`tests/analysis-schema-analyzer.test.mjs`（表头/汇总行/角色/单位/override、无表头不硬猜、真实 XLSX → schema(cache) → Relation → DuckDB → aggregate/profile 端到端）。

### 下一步

- 接入 `xlsx.read` 的 `schema/profile/aggregate` 命令面与页面 live/磁盘回退、`spec` overrides 透传；
- L2 Relation 数据缓存（Arrow IPC/Parquet 按 contentHash+planVersion）与 L3 查询缓存；
- 多 Sheet JOIN 的 schema 级区域识别与列关系发现；命令面稳定后再切换 SKILL。

---

## 17. Phase 2 命令面接入（滚动更新）

### 17.1 `xlsx.read` 扩展（完成）

- `what` 新增 `schema | profile | aggregate`（`src/engine/index.ts` 声明同步到 `commands.json` / `api.json` / `api.d.ts`）；
- `spec` 不声明、原样透传（对象或 JSON 字符串）；也接受顶层 `sheet/range/limit/cols` 等透传字段；
- 新增声明参数 `cols`（字符串，如 `A,C:E`）；
- `src/engine/analysis/service.ts`：
  - `parseSpec`：spec JSON 解析 + 顶层缺省补全；
  - Schema overrides 归一：支持 Excel 列字母 key（`C` → 源列 2）、`summaryRows:'none'`；
  - Aggregate spec 别名归一：`col/agg/as` ↔ `column/op/alias`、`where` 的 `nin/blank/notBlank/between` 映射；
  - 列选择：`A,C,E:G` / 数组 / 内部 id / 列名 → Relation 列；
  - L1 结构缓存（`AnalysisCache`，目录 `scope.dataDir/analysis-cache`，key 含 `contentHash/sheet/range/preview/overrides`）；
  - L3 结果缓存：aggregate/profile 结果按 `relationFingerprint + normalizedSpec + engineVersion` 缓存，命中回 `cached:true`；
  - 单进程 DuckDB 实例串行队列：超时/死亡后自动重建；`deactivate` / `__xlsxTest.resetAnalysis` 关闭；
  - 页面有租约时分析类读回退磁盘，附加 `warnings: ['live-edits-not-included']` 与 `live=disk-fallback`；
- `src/engine/commands/read.ts`：分析分支返回统一 `data`（含 `what/text/warnings/coverage/lineage/truncated/cached/source`）。

### 17.2 测试

- `tests/analysis-read-command.test.mjs`：通过真实 `dist/engine.js` 覆盖：
  - schema 识别 + 缓存命中 + overrides；
  - profile 列选择/画像/结果缓存/未知列拒绝；
  - aggregate JSON spec / 别名 / groupBy / orderBy / lineage / limit 上限 / 缓存命中；
  - 页面租约下回退磁盘并标 `live-edits-not-included`。

### 17.3 仍需后续

- `range` 分页参数（`cols/maxRows/where/cursor`）与 `aggregate` 的 `pivot`/日期分桶；
- 页面 live 分析（Phase 3，小表/完整加载表）；
- L2 Relation 数据落盘缓存；
- `xlsx-analysis-design.md` 中的多区域/非平表 schema（matrix / repeated-cards / key-value）与 `schema.regions/views` 完整形态；
- `wasm.lock.json` note 更新、benchmark 脚本死代码清理。

---

## 18. `range` 分页与投影参数（完成）

- 新增 `src/engine/range-pagination.ts`（TS 小表与 wasm 大表共用）：
  - `cols`：`A,C,E:G` 列字母/区间，保留输入顺序并去重；超出 range 拒绝；
  - `maxRows`：默认 500，硬上限 5000 行；单页同时受 5000 格预算约束（`pageRows = min(maxRows, floor(5000/cols.length))`）；
  - `where`：`all / formula / error / blank / nonEmpty / number / text`，按行窗口分页，返回命中 `data.cells: [{ ref, value, formula? }]`，text 为摘要/定位行；
  - `cursor`：不透明 `base64url(JSON)`，含 `v/sheet/range/cols/where/nextRow/lastRow/hash`；hash 变化 `command.stale`，sheet/range/cols/where 冲突 `command.invalid`；
  - 默认（无 where）输出 `data: { source, sheet, range, cols, complete, truncated, nextCursor?, rows: [{ row, cells: [{ ref, text }] }] }`；
  - 截断文本保留「超过上限，已截断，nextCursor=…」可续读约定；
- `read.ts` TS 路径与 `read-wasm.ts` wasm 投影共用该模块，返回同形 text/data；
- 页面租约下带 `cols/maxRows/where/cursor` 的 range 暂回退磁盘并标 `live-edits-not-included` / `live=disk-fallback`；
- `xlsx.read` 声明参数新增 `maxRows` / `where` / `cursor`（`cols` 已有），`commands.json` / `api.*` 重生成；
- 测试 `tests/range-pagination.test.mjs`：
  - 小表 TS：`cols/maxRows` 分页续读合流、cursor 冲突（cols/range）与跨文件 hash 过期；
  - 小表 TS：`where`（number/error/text/blank/formula）；
  - 大表 wasm：同一套参数、`where text`、默认 500 行/5000 格截断与 `nextCursor`。

---

## 19. L2 Relation 落盘缓存（完成）

- 缓存键：`cache.ts` 新增 `relationPlanCacheKey(contentHash, planKey, version)`：
  `relation-<contentToken>-<sha256(planKey)前16>-v1`；
  `invalidateContentHash` 原有前缀匹配同样覆盖该键（删除文件对应 L1/L2 缓存）；
- 二进制格式（`XRL2`）：
  - 12B 头（magic `XRL2` + version u32 + headerLen u32）；
  - JSON header：`descriptor` 最小必要字段（sheetId/sheetName/range/date1904/totalRows/maxBytes/columns）+ `frameCount`；
  - 后续逐帧 `[u32 frameLen][原始 XRB1 frame]`；
- `materializeRelation({ cache })`：
  - planKey 纳入 `contentHash/sheetId/range/columns(name/type/role/unit)/headerRows/summaryRows/excludedRows/includeSummaryRows/includeStyleIndex`；
  - 命中：按当前 `relationName/ref` 重建 Relation（frame 解码校验 sequence/rowOffset/done/rowCount），不调用导出引擎；
  - 未命中：完整导出时捕获原始帧，`coverage.complete` 才写盘（不缓存 partial）；缓存损坏/不匹配删除并按 miss 重新导出；
  - 写缓存失败不影响本次分析结果（派生性能层）；
- 测试：
  - `analysis-schema-analyzer.test.mjs`：stub engine 验证命中不触发导出、换 relationName 重建一致、sideRecords 一致、损坏缓存自动重导出覆盖；
  - `analysis-read-command.test.mjs`：服务层确认 `analysis-cache/relation-*.bin` 落盘。

---

## 20. aggregate 扩展：having / 日期 bucket / pivot（完成）

- SQL Compiler（`sql-compiler.ts`）：
  - `groupBy` 支持字符串或 `{ column, bucket?, alias? }`；
  - `bucket: year|quarter|month|week|day`：
    - 按 Relation 的 `source.date1904` 选用 `1899-12-30`（1900 系统，<60 修正 1900-02-29 假闰日）或 `1904-01-01` 基准；
    - `TRY_CAST` 非数值安全返回 null；输出 `strftime` 字符串；
  - `having`：复用过滤语法，可引用 select alias（展开为度量/维度表达式）；
  - `AnalysisMeasure.caseWhen`：条件聚合 `CASE WHEN ... THEN ... END`（支持多列 AND 与 NULL）；
  - `date1904` 从 `Relation.source.date1904` / CompilableRelation 读取；
- `service.ts`：
  - 归一化 `groupBy.bucket`、`having`（支持 `between`/`nin`/`blank`/`notBlank` 别名）；
  - `pivot` 编排：先用 preflight GROUP BY 查询列维度 distinct 值（上限 200，超出 warning `aggregate.pivot-columns-truncated`），再把指定度量 alias 展开为多个 `caseWhen` 度量列；
  - pivot 结果在 `data.pivot` 回显 `{ rows, cols, measure, generatedColumns, truncatedColumns }`，保留原 spec 到 `data.spec`/`lineage.spec`；
  - 对基础度量 alias 的 having 明确拒绝（`analysis.invalid-pivot`）；
- 测试：
  - `tests/analysis-aggregate-extras.test.mjs`：日期 month/year 分桶、having（度量 alias/维度/where+between）、pivot（单列展开、生成列、缓存命中、maxColumns 截断 warning、缺失度量 alias 拒绝）；
  - `tests/analysis-relation-cache-sql.test.mjs`：1904 日期基准、bucket/having/caseWhen SQL 与非法 bucket 错误码。

---

## 21. Phase 3 页面 live 分析（完成）

- 页面侧（`src/page/agent.ts`）：
  - `readFromPage` 新增 `schema/profile/aggregate` 与高级 `range`（带 `cols/maxRows/where/cursor`）的快照模式；
  - `buildLiveSnapshot()` 从页面 live 模型解析目标 sheet/range（支持 `spec.sheet/range`、loadedRange、sheet 尺寸、knownAddresses），枚举地址调用 `handle.readCells`，过滤空白格，返回 `{sheetId,sheetName,range,cells}`；
  - 快照上限 20,000 格；超出/无线索/不支持时返回 `command.unsupported`，主进程回退磁盘并标 `live-edits-not-included`。
- 主进程（`src/engine/commands/read.ts`）：
  - 有租约时分析类与高级 range 先请求页面；收到 `liveSnapshot` 后走 live 分析/分页，不再强制磁盘回退；
  - live 结果 `source:'page'`、`live:'page'`、附 `docRev/structureEpoch`，无 `live-edits-not-included`；
  - 高级 range 的 cursor `hash` 绑定 `fileHash|docRev|structureEpoch`，页面编辑推进令牌后旧 cursor 返回 `command.stale`；续读时主进程从 cursor 解出 sheet/range 供页面取快照；
  - 页面 `command.unsupported` 时回退磁盘并保留 `live-edits-not-included` / `live=disk-fallback`。
- 分析服务（`src/engine/analysis/service.ts`）：
  - `analyzeLiveSnapshot()`：live cells → 合成 XRB1 ColumnarBatch → `detectSchema` → 类型化 Relation（provenance/sideRecords/excludedRows）→ DuckDB `runProfile/runAggregate`；
  - 支持 schema overrides、profile cols、aggregate where/groupBy/bucket/having/pivot 等全部现有语义；
  - 聚合执行逻辑抽为 `executeAggregateWithDuck()`，磁盘与 live 共用。
- 测试 `tests/page-live-analysis.test.mjs`：
  - live schema/profile/aggregate（表头/角色/分桶聚合）与页面令牌；
  - live range 分页 + cursor 续读 + docRev 变化 stale；
  - 页面 `command.unsupported` 回退磁盘 warning。

---

## 22. P0 语义补齐：Schema regions / 单位确认 / 公式错误 warnings（完成）

- Schema 输出对齐（`schema.ts`）：
  - 新增 `schemaVersion:1`、`planVersion:'1'`、`primaryRegionId`、`regions: SchemaRegion[]`；
  - 单区域平表投影：`id/sheet/kind/range/headerRange/headerRows(1-based)/dataRange/dataRowCount/dataColumnCount/columns/excludedRows(1-based total)/summaryBlocks/views/confidence/evidence/warnings/needsConfirmation/confirmations/questions`；
  - 列新增 `aggregatable:boolean` 与 `unitUnknown?:true`；`unitUnknown` 同时写 warning `structure.unit-unknown:<id>` 与非阻断确认项 `unit:<id>`；
  - Schema 缓存命中校验 `schemaVersion===1`，旧缓存自动失效重算；
- Relation 同步：
  - `RelationColumn` / `RelationColumnOverride` 新增 `aggregatable/unitUnknown`，默认推导与 Schema 一致；materialize 与 page live 均透传；
- 聚合语义校验（`service.ts`）：
  - `sum/avg` 校验列类型必须 number/int64（否则 `analysis.not-numeric`）；
  - `unitUnknown:true` 拒绝 `sum/avg`（`analysis.unit-unknown`），overrides `{unit}` 或 `{aggregatable:true}` 确认后放行；
  - 其他不可聚合角色拒绝 `analysis.not-aggregatable`；
- 公式/错误 warnings（`analyzer.ts`）：
  - `runAggregate` / `runProfile` 统一追加：
    - `value.cached-formula:<col>:<n>`
    - `value.formula-uncached:<col>:<n>`
    - `value.skipped-error:<col>:<n>`
    - `value.skipped-type-mismatch:<col>:<n>`（排除 excludedRows 后统计）；
- 测试：
  - `analysis-aggregate-extras.test.mjs`：`schema P0`（regions/1-based/unitUnknown/拒绝与 override 确认放行）；
  - `analysis-read-command.test.mjs`：schema regions 字段 + aggregate 公式/错误 warnings；
  - 既有测试补 `金额(元)` 单位/显式 override 以符合新口径。

---

## 23. P1-1 多区域 / 非平表 Schema + 规范化视图（完成）

- `schema.ts` 改为网格化多区域识别：
  - 预览网格按空行切分纵向块、块内按空列切分横向块；空白分隔的多段单/双列文本合并为 `repeated-cards`；
  - 区域类型：`flat / matrix / key-value / repeated-cards / outline-list / text / summary-only / unknown`；
  - 主区域优先 flat 且面积最大，`primaryRegionId` 指向主区域；`regions[]` 公开 1-based 行号/视图/矩阵元信息，`regionModels[]` 保存内部列模型与原始列；
  - 保留样式日期识别、overrides、unitUnknown/aggregatable、summary/total 排除。
- 区域与视图解析：
  - `resolveSchemaRegion(schema, region?, view?)`：支持区域 id / A1 range / `sheet!A1range`，view 校验（`analysis.unknown-region` / `analysis.unknown-view`）；
  - 默认视图：flat `main`、matrix `melted`、key-value `fields`、repeated-cards `records`、outline-list `outline`、text `text`。
- 规范化视图执行：
  - `service.ts` 支持 `spec.region/spec.view`；非平表区域从磁盘原始区域导出或页面 live 快照转换为规范化 flat 快照（矩阵 melt、键值 fields、卡片 records、大纲 outline、文本 text），再复用现有 schema/profile/aggregate/DuckDB 管线；
  - 转换后的表头行通过 overrides 固定，矩阵/键值度量自动标注 `aggregatable:true`；
  - flat 区域继续走既有 L2/L3 缓存；非平表区域按视图实时转换。
- 测试 `tests/schema-multiregion.test.mjs`：
  - 并排 flat + key-value 区域、primary 选择、region/profile/aggregate/未知 region/view 拒绝；
  - matrix 识别、melt 后 profile/aggregate；
  - repeated-cards 与 outline-list 识别、规范化聚合。

---

## 24. P1-2 多 Sheet 分析 / JOIN（完成）

- `service.ts`：
  - `spec.sources` 支持数组/对象定义关系别名：`{ name, sheet, range?, region?, view?, overrides?, includeSummaryRows? }`；
  - 基表来源解析：`spec.from` 命中 `sources` 时使用其 sheet/range/override；否则保持原 sheet 选择逻辑；
  - `aggregate` 解析 `spec.joins`：逐关系 `buildSource → detectAnalysisSchema → resolveSchemaRegion → materializeRelation`，要求 JOIN 关系为 flat 区域（否则 `analysis.joins-require-flat-source`）；
  - 多 Relation 注册到 DuckDB 并执行同一 SQL Compiler JOIN（inner/left、跨源 where/groupBy/measures/pivot）；
  - 多源语义校验 `validateAggregateSemanticsMulti`：按 `relation.column` 解析对应 Schema，校验数值类型/单位确认/可聚合；
  - 查询缓存 key 纳入各 JOIN 关系的 `schemaFingerprint`，避免不同 joined 数据串缓存；
  - 页面 live 快照暂不支持跨 Sheet JOIN：抛 `command.unsupported`，主进程自动回退磁盘分析并标 `live-edits-not-included`；
  - 非平表主区域 + JOIN 明确拒绝 `analysis.joins-require-flat-source`；
- 测试 `tests/analysis-joins.test.mjs`：
  - 按 Sheet 名 inner join、跨源分组聚合、缓存命中、lineage referencedRelations；
  - left join 保留未匹配行（null 分组）；
  - `sources` 别名/range 与 `sources[].overrides` 单位确认；跨源 `unitUnknown` 拒绝与修复；
  - 缺失 joined sheet 报错。

---

## 25. P1-3 查询能力补齐（完成）

- `profile`（`analyzer.ts` + `service.ts`）：
  - `spec.sample: 'auto' | N` 确定性分层采样（first/last/evenly-spaced；`profile.sampled` warning；`coverage.kind='sampled'`/complete=false）；
  - `spec.exact:true` 强制精确，行数 >200k 返回 `command.too-large`；`sample` 与 `exact` 互斥；
  - 列结果新增：`nonEmpty/blanks/blankRatio/distinctCapped`、`topValues`（非数值列 top10）、`numeric {min,max,sum,mean,sampled}`、`date {min,max}`（按 1900/1904 序列换算）、`formulaCells`、`errors [{address,value,locator}]`（最多 20）、`typeMismatch`；
  - `distinctCount > 1000` 追加 `profile.high-cardinality:<col>:<n>`；
  - profile 查询缓存 key 纳入 `sample/exact/region/view`，避免采样与精确结果互串；
- `aggregate` 分页与高基数：
  - `spec.cursor` 不透明游标 `{v, offset, limit, hash}`；hash 绑定 relation/schema 指纹 + 规范化 spec（排除 offset）；limit/offset 冲突或 spec 变化返回 `command.invalid`；
  - 查询内部取 `limit+1` 判断是否有下一页，返回 `data.nextCursor`、`truncated`，text 追加 `nextCursor=...`；SQL 回显恢复为请求 limit；
  - 高基数分组（≥500 行结果或仍有 nextCursor）追加 `aggregate.high-cardinality-group` warning；
  - 页面 live 聚合分页 cursor hash 纳入快照内容哈希；
- `pivot` 增强：
  - `pivot.measure` 支持字符串或 alias 数组，多度量同时展开；
  - `pivot.cols` 支持 `{ col, bucket }`，日期分桶作为 pivot 列（caseWhen bucket 条件）；
  - 生成列可用作 `having` / `orderBy`；预检结果排序稳定，截断 warning 保留；
- 大表预览范围修复：
  - `detectAnalysisSchema` 预览窗口截断时，将 flat 主区域扩展回完整 `source.range`（并更新 region id/dataRange），修复 >100 行表物化只导出前 100 行的问题；
- 测试 `tests/analysis-query-extras.test.mjs`：
  - profile 采样/精确/互斥校验、topValues/numeric/date/errors/locator 样例与缓存隔离；
  - aggregate 分组 cursor 三页合流、limit/spec 冲突、520 组高基数 warning；
  - pivot 多度量 + 日期 bucket 列 + having/orderBy 生成列。

---

## 26. P1-4 Overrides 会话记忆 / 缓存维护 / xlsx.limits 配置（完成）

- Overrides 会话记忆（`service.ts`）：
  - `overrideSessions: Map<ref\0hash, {overrides, updatedAt}>`，TTL 30 分钟、LRU 上限 32；
  - 请求携带 overrides 时与已有会话合并（headerRows/summaryRows/columns 合并，新值覆盖旧值）；
  - 后续未带 overrides 的 `schema/profile/aggregate/live` 自动应用会话口径；
  - `spec.resetOverrides: true`（或 `overrides: null`）清空当前 `(ref, hash)` 会话；
  - `invalidateAnalysisCache(contentHash)` 同时清理该 hash 的 overrides 会话；`resetAnalysisService` / `resetOverrideSessions` 清理全部；
  - `profile/aggregate` 结果回显 `planVersion` 与 `appliedOverrides`（含缓存命中路径）；schema 原有字段保持；
- 缓存维护入口（`service.ts` 导出 + `__xlsxTest` 暴露）：
  - `analysisCacheStats()`：`{ dir, maxBytes, entries, bytes }`；
  - `clearAnalysisCache()`：清空缓存目录条目；
  - `invalidateAnalysisCache(contentHash)`：失效 L1 结构 + L2 Relation 缓存与 overrides 会话，返回删除数；
- `xlsx.limits` 分析配置（`limits.ts`）：
  - `analysisMaxResultRows`（默认 10,000）
  - `analysisMaxResultBytes`（默认 4MB）
  - `analysisCacheMaxBytes`（默认 128MB）
  - `analysisPivotMaxColumns`（默认 200；同时约束 pivot.maxColumns 与默认展开上限）
  - `analysisProfileSampleThreshold`（默认 50,000）
  - `analysisProfileAutoSampleRows`（默认 256）
  - `analysisProfileExactMaxRows`（默认 200,000）
  - `timeouts.analysis` 继续控制分析查询超时；
- 测试 `tests/analysis-p1-4.test.mjs`：
  - overrides 会话跨 schema/profile/aggregate 生效与回显、resetOverrides 清空；
  - limits 覆盖 profile auto 采样阈值/样本数与 pivot 最大列数（含超限拒绝）；
  - cacheStats maxBytes、invalidate 清理缓存+会话、clear 后 entries=0。

---

## 27. P1-5 稳定性 / 错误路径 / 大文件测试任务（完成）

- DuckDB 错误路径（`duckdb.ts`）：
  - 统一映射 `_setThrew is not defined` 等 MVP 异常为可读错误：`engine.duckdb-query-failed` / `engine.duckdb-insert-failed`，不向调用方泄露内部异常名；
  - Arrow IPC 写入前校验非空、长度与 continuation 标记，损坏输入直接拒绝；
  - worker 崩溃（`adapter.onDeath`）立即标记引擎 `closed`、记录 `deathReason`、追加 `engine.worker-crashed` warning；pending 请求以 `engine.duckdb-crashed` reject；后续查询返回 `engine.duckdb-closed`；
  - `close()` 幂等清理：超时/崩溃后跳过会悬挂的 `conn.close()`，对 conn/adapter/db 清理加超时保护，避免测试/宿主进程挂起；
  - 新增 `crashWorkerForTest()` 诊断钩子。
- 分析服务恢复（`service.ts`）：
  - `withDuckDb` worker 崩溃（`engine.duckdb-crashed`）自动重建并重试一次；
  - 超时（`engine.timeout`）终止隔离 worker，下一次请求自动重建新引擎；
  - `__xlsxTest` 暴露 `killAnalysisDuckDb` / `timeoutAnalysisDuckDb` 供回归验证；
  - 错误聚合（未知列 / 非数值 sum / 单位未确认）在进入 DuckDB 前或编译期拒绝，不污染后续分析。
- 大文件 gated 测试独立任务：
  - 新增 `scripts/run-large-test.mjs`，以 `XLSX_LARGE_TEST=1` 运行 `tests/large-file-perf.test.mjs`；
  - `packages/xlsx/package.json` 新增 `test:large`，根 `package.json` 新增 `test:xlsx:large`；
  - 支持 `XLSX_LARGE_ROWS` / `XLSX_LARGE_COLS` 覆盖规模。
- 测试：
  - `analysis-duckdb.test.mjs`：非法 SQL/非法聚合/损坏 Arrow/截断 Arrow 错误映射与恢复；worker 崩溃 reject pending + 标记不可用 + 新实例恢复；
  - `analysis-resilience-p15.test.mjs`：worker 被杀后服务自动重建；连续超时后恢复；未知列/非数值聚合错误清晰且不破坏后续分析。

---

## 28. P2-1 端到端分析基准 / 大文件回归 / 缓存治理（完成）

- 端到端基准 `scripts/benchmark-analysis-e2e.mjs`（`pnpm benchmark:analysis:e2e`）：
  - 通过正式 `dist/engine.js` 的 `xlsx.read` 执行 `schema → profile → aggregate`；
  - `cold`：全新 wasm 会话 + 空 `AnalysisCache`；
  - `hot`：同进程缓存命中（记录 schema/profile/aggregate `cached`）；
  - `l2`：`resetAnalysis` 清 DuckDB/内存 relation 后换新 aggregate spec（L3 miss，验证 L2 Relation 盘缓存复用）；
  - 输出各阶段耗时、RSS 峰值、缓存分层统计、count/sum 结果校验；
  - 500k×20 实测（`.tmp/analysis-p2-1-500k-20.json`）：
    - cold 总计 64.3s：schema 30.0s（首次索引+预览）、profile 30.0s（20 列画像）、aggregate 4.35s；
    - hot 总计 6ms（L1/L2/L3 全部命中，cached=true）；
    - L2 命中（新 DuckDB + L2 Relation + 新查询）8.8s；
    - 峰值 RSS 527.6MB；count=500000 / sum=24999750000 校验通过；
- 大文件 gated 分析回归：
  - `tests/large-file-perf.test.mjs` 在 `XLSX_LARGE_TEST=1` 下追加 `schema/profile/aggregate + 热缓存` 校验（`XLSX_ANALYSIS_LARGE_ROWS/COLS` 可调）；
  - `scripts/run-large-test.mjs` / `test:large` / 根 `test:xlsx:large` 作为独立大文件任务入口；
- L2 缓存治理：
  - `AnalysisCache` 新增 `maxEntries` 与 `ttlMs`，prune 同时按 TTL、条目数、字节配额淘汰；
  - `analysisCacheStats()` 返回 `maxEntries/ttlMs/byKind`（structure/relation/query 条目数与字节数）；
  - `xlsx.limits` 新增 `analysisCacheMaxEntries`（默认 1000）、`analysisCacheTtlMs`（默认 30 天）；
  - 测试补充 maxEntries/TTL 淘汰与 stats byKind。

---

## 29. P2-2 1M×20 大表专项（完成）

- 限额放开：
  - `xlsx.limits.wasmMaxCells`: `12_000_000` → `25_000_000`，覆盖 1M×20（含表头约 2000 万格）；
  - `wasmMaxRows` 仍为 1,048,576，1M 行 + 表头可打开；
- 正确性修复（多批 relation）：
  - `buildRelation` coverage 判定由「所有 batch.done」修正为「行数匹配 + 全部 status=ok + 最后一帧 done」；
  - 修复多帧导出（>batchRows）时 coverage 误报 partial、并导致 L2 缓存被跳过的问题；
- 内存预算 / 导出 backpressure / L2 流式缓存：
  - L2 Relation 缓存改为**流式写盘**：`AnalysisCache.openWriter()` 分块写临时文件 + 原子 rename，不再把全部 XRB1 frame 收集到数组后一次性复制；
  - `materializeRelation` 逐帧消费 `iterateExportRelationFrames`，边解码边写入缓存；
  - 预估缓存体积 `rows × cols × 9 + 256KB` 超过 `analysisCacheMaxBytes` 时直接跳过 L2 写入（避免无意义磁盘写与内存占用）；1M×20 默认跳过，可通过 `xlsx.limits.analysisCacheMaxBytes` 调整；
  - 缓存格式 header 支持 `frameCount=0` 的流式帧解析，兼容原 `XRL2` 格式；
- 1M×20 端到端基准（`.tmp/analysis-p2-2-1m-20.json`）：
  - cold 总计 96.3s：schema 55.9s、profile 34.6s、aggregate 5.76s；
  - hot 总计 9.3ms（L1/L3 全部 cached=true）；
  - resetAnalysis 后新查询 12.4s（默认缓存预算跳过 L2，重新导出 relation）；
  - 峰值 RSS 711.5MB（500k×20 为 527.6MB）；
  - 正确性：count=1,000,000 / sum=49,999,500,000 与期望一致；
- 测试：
  - `analysis-schema-analyzer.test.mjs` 增加 `batchRows:2` 多批导出断言 `coverage.complete=true`；
  - `analysis-relation-cache-sql.test.mjs` 增加 `openWriter` 分块提交/abort 无残留测试。

---

## 30. P2-3 交付与工程化（完成）

### 30.1 第三方许可证与 NOTICE
- 插件包新增 `LICENSE`（Apache-2.0 全文）与 `NOTICE`（插件自声明 + 三方组件说明）；
- `third-party/` 随包分发完整文本：
  - `duckdb-wasm-LICENSE.txt`（DuckDB-Wasm 1.32.0 / MIT，Copyright 2018-2025 Stichting DuckDB Foundation）
  - `apache-arrow-LICENSE.txt`、`apache-arrow-NOTICE.txt`（apache-arrow 17.0.0，Apache-2.0）
  - `genoffice-NOTICE.txt`（GenOffice/xlsx-sidecar，Apache-2.0）
  - `rust-crates.txt`（xlsx-engine WASM 直接 Rust 依赖与许可证标识）
- `packages/xlsx/scripts/verify.mjs` 新增「第三方许可与声明」检查，防止 NOTICE/许可文件缺失或不一致。

### 30.2 自包含打包修复与 zip 资产校验
- **关键修复**：`@duckdb/duckdb-wasm` 的 `duckdb-node.cjs` 与 `duckdb-node-mvp.worker.cjs` 运行时
  裸 require `apache-arrow`；此前 zip 只带 dist/（无 node_modules），安装到 WorkStudio 后首次
  profile/aggregate 会报 `Cannot find module 'apache-arrow'`。
  - `scripts/build.mjs` 的 `copyDuckDbAssets()` 改为用 esbuild 将两个 CJS 入口连同 Apache Arrow
    打包为自包含产物（`duckdb-node.cjs` ~718KB，`duckdb-node-mvp.worker.cjs` ~1.70MB，`duckdb-mvp.wasm` 不变）；
  - `manifest.json` 记录新产物的版本/体积/sha256；
  - `verify.mjs` 与 `analysis-duckdb.test.mjs` 增加回归断言：脱离 node_modules 的隔离 `assetsDir`
    能启动并执行查询，且 CJS 产物不再包含外部 `require("apache-arrow")`。
- `scripts/pack.mjs`：
  - zip 纳入 `NOTICE` / `LICENSE` / `third-party/**`；
  - 打包前校验 `dist/duckdb/manifest.json` 版本与 3 个资产的体积/sha256，不一致直接拒绝打包；
- `scripts/install.mjs`：安装目录同步复制 `NOTICE`、`LICENSE`、`third-party/`；
- `scripts/verify-zips.mjs`：
  - xlsx zip 必含 `dist/wasm-worker.mjs`、`dist/duckdb/manifest.json` + 3 资产、`NOTICE/NOTICE/LICENSE/third-party/**`；
  - 校验 duckdb manifest 版本（对照 package.json `@duckdb/duckdb-wasm`）、每个资产的 size/sha256 与 zip 条目字节一致，
    并拒绝 manifest 中未校验的额外文件；
  - 校验 NOTICE 含 DuckDB-Wasm / Apache Arrow / xlsx-engine WASM 声明；
  - 支持 `--allow-dirty`（本地脏树自测，发布默认仍拒绝）与 `--only id1,id2`（单插件校验）。
- 实测（当前构建）：`xlsx-0.3.20.zip` 255 条目 / 19.0MB（含 7 个分层技能目录，见 §34），`verify-zips --only xlsx --allow-dirty` 通过。

### 30.3 WorkStudio 宿主 Electron 实测
新增 `scripts/verify-host-p2-3.mjs`，在隔离 data root 与真实 Electron 进程中验证（无需改宿主）：

| 场景 | 结果 |
| --- | --- |
| 冷启动 | 预装当前 `packages/xlsx` 构建，WorkStudio 启动后 xlsx 激活 `ready`（0.3.20） |
| 分析链路 | 经真实宿主命令通道执行 `xlsx.create` → `xlsx.read schema/profile/aggregate`，结果正确（west=20 / east=15） |
| 缓存落盘 | 分析缓存写入宿主注入的 `plugins/data/xlsx/analysis-cache`（非 workspace 外路径） |
| 崩溃恢复 | 强制终止 Electron 进程树后用同一 data root 重启：xlsx 仍 ready、工作簿可读、缓存仍保留 |
| 卸载清理 | 安装同布局非内置探针插件并写入 data/tmp 标记，`remove(purgeData:true)` 后 `installed/data/tmp` 三处目录全部清空 |

> 说明：xlsx 是宿主内置插件，宿主默认禁止直接卸载内置 id；卸载清理用同内容非内置探针包验证宿主
> `PluginStore.remove(removeData=true)` 对安装副本 / 插件数据 / 临时目录的清理语义。

### 30.4 文档与残余清理
- `packages/xlsx/README.md`：补齐数据分析章节、限额表、产物清单（duckdb / NOTICE / third-party）、许可与打包自检说明；
- `packages/xlsx/skills/xlsx/SKILL.md`：命令表补齐 `xlsx.locate` / `xlsx.page`，修正命令数量、重复标题层级与分析字段说明；
- `docs/xlsx/xlsx-analysis-design.md`：状态更新为设计已落地（P0~P2-3）；
- 源码/脚本无残留调试 TODO（仅保留 `src/editor/App.tsx` 中继承自 GenOffice 的 slicer 持久化 TODO）。

---

## 31. 渐进式技能（Progressive Skill Loading）

原单文件 `skills/xlsx/SKILL.md` 同时承载基础读写与全部分析能力，分析细节不足且上下文利用率低。
利用 WorkStudio 插件技能清单 `workstudio.skills[]` 支持多个技能目录、pi 只在任务匹配时读取 `SKILL.md` 的机制，
拆为 1 个主技能 + 3 个按需加载的兄弟技能（同一插件、命令面与授权不变）：

| 技能目录 | 名称 | 加载时机 | 内容 |
| --- | --- | --- | --- |
| `skills/xlsx` | `xlsx` | 所有 xlsx/csv 任务 | 渐进式路由表、命令/令牌、CSV 约束、版式/格式/隐藏行列、基础 range、写批/排序/公式/新建、常见错误、通用「提问建议」 |
| `skills/xlsx-analysis` | `xlsx-analysis` | 做 schema/profile/aggregate 分析 | 三步工作流、schema 多区域/视图字段、overrides 会话、profile 采样与字段、aggregate 基础 spec、语义校验/warnings/coverage/lineage、live vs 磁盘汇报、分析「提问建议」 |
| `skills/xlsx-analysis-advanced` | `xlsx-analysis-advanced` | JOIN/pivot/多区域/高级 spec | `sources`+`joins`、日期 1900/1904 分桶、过滤/having/排序、`caseWhen`、`pivot` 展开与限制、多区域规范化视图、overrides 复杂配方、错误码/排障 |
| `skills/xlsx-large-data` | `xlsx-large-data` | 大表/分页/性能 | 限额表（150MB / 25M 格 / 1M 行等）、range 分页 `cols/maxRows/where/cursor`、截断与续读、页面 live 20,000 格与回退、采样/exact/聚合分页、缓存预算、超时与错误处理、大表「提问建议」 |

- 主技能描述声明路由关键词，主技能正文有「按需加载」表；模型先读主技能，只有命中任务才用 `read`
  读取对应 `<location>` 的 `SKILL.md`，避免一次把全部分析说明注入上下文；
- 每个技能都有 `## 提问建议`（满足宿主 fail-closed 闸门），分析技能给出场景特定的必须确认/默认值/不要问；
- `package.json` 的 `workstudio.skills` 列出 4 个目录；`pack.mjs` / `install.mjs` 原样复制全部技能目录；
- `verify.mjs` 增加「渐进式技能」检查（目录清单、frontmatter name/description、唯一性、提问建议、路由与关键字段）；
- 新增 `tests/skill-progressive.test.mjs` 锁定技能结构、路由与字段覆盖，防止后续分析能力新增时只改代码不改技能；
- 实测打包后 zip 含 4 个技能；后续 §34 扩展为 7 个分层技能目录并经宿主 Electron 冷启动验证。

---

## 32. 修复任务 P0：跨文件分析源 + 页面懒加载回退

### 32.1 跨文件分析源 `spec.sources[].ref`
- `SourceDef` 新增 `ref`（`file` 为别名）；`sources[].ref` 可指向工作区内另一个 xlsx/csv 文件（只读），省略 `ref` 时沿用主 `ref`（保持同工作簿多 Sheet 兼容）；
- `ref` 解析支持 `file://`、绝对路径、相对主文件目录的路径；非本地协议/缺失/非法扩展名沿用 `assertXlsxFile` 校验；
- `analyzeAggregate` 对主源与每个 join 源分别 `sourceIdentity`（`assertXlsxFile` + `hashOfFile`）→ 独立 `buildSource` / `detectAnalysisSchema` / `materializeRelation`；
- 所有关系注册进 DuckDB 后由编译后的结构化 SQL 执行 JOIN/过滤/聚合；模型只收到聚合结果行；
- 缓存 key 纳入所有源的 `contentHash + schemaFingerprint`：任一源变化使 L3 查询缓存失效；跨文件分析固定走磁盘并在页面租约下带 `live-edits-not-included`；
- 兼容修复：全字符串的两列维度 CSV（如 `客户ID,地区`）增加表头关键词弱信号，避免被误判成 `key-value` 导致 JOIN 报 `analysis.joins-require-flat-source`；
- 实测 `D:/A_TEST` 4 张表（订单 50 万行 + 客户/商品/门店）一次 aggregate 完成 4 文件 JOIN，返回 7 个区域全量 GMV/订单数/客单价，`coverage.kind='exact'`、`scannedRows=500001`，耗时约 65s（首次含 CSV 物化/索引/导出）。

### 32.2 页面懒加载 / 流式模型回退
- `page/agent.ts` 新增 `assertLiveRangeLoaded`：
  - lazy/streaming 页面只有 `loadedRange` 内的单元格可信；请求范围越界、目标 sheet 不是当前加载 sheet、没有 `loadedRange` 时抛 `command.unsupported`；
  - `buildLiveSnapshot` 整表分析（未显式传 range）必须 `loadedRange` 覆盖工作表完整 used extent，否则回退磁盘，避免只看预览 160 行却当 50 万行全量；
  - 页面 `find` 结果 `truncated` / `incompleteSheets` 非空时对懒加载模型抛 `command.unsupported`，不再返回误导性的 `hits=0`；
  - 普通 `range` / `formulas` 越界同样回退；
- `commands/read.ts`：`range` / `find` 的 `command.unsupported` 纳入磁盘回退；回退结果带 `live=disk-fallback`、`data.live='disk-fallback'` 与 `live-edits-not-included` warning；
- 新增测试：
  - `tests/analysis-joins.test.mjs`：3 个独立 CSV 跨文件 JOIN（含相对路径、3 源会话、lineage、源文件变化缓存失效、缺失文件报错）；
  - `tests/page-lazy-fallback.test.mjs`：懒加载页面越界 range / 不完整 find / 整表 schema 返回 unsupported，显式小范围仍走 live 快照；
  - `tests/page-live-analysis.test.mjs`：普通 range/find 页面 unsupported 回退磁盘并带 warning。

---

## 33. 优化清单（完成）

### 33.1 `median` 度量与用户 `caseWhen`
- `MeasureOp` 白名单新增 `median`（DuckDB `MEDIAN(...)`）；`sum/avg/median` 统一做数值/单位/可聚合校验；
- 修复 `normalizeAggregateSpec` 丢弃用户自填 `measures[].caseWhen` 的问题：现在保留并规范化条件列表（支持 `bucket`），用户可直接写条件聚合；
- 实测真实 4 表查询返回按门店区域的 `客单价中位数`（如华东 `307.23`、华南 `308.23`、华北 `315.32`），`coverage.kind='exact'`、`scannedRows=500001`。

### 33.2 聚合列裁剪（只导出被引用列）
- `materializeRelation` 新增 `selectSourceColumns`；`analyzeAggregate` 从 `measures/groupBy/where/having/orderBy/joins.on/pivot` 收集列引用，
  每个源只导出实际用到的源列（解析不到引用时回落完整导出，保持错误语义）；
- L2 Relation 缓存 key 与进程内 relation 缓存 key 纳入「列集合」，裁剪缓存与完整缓存隔离；
- 列裁剪对超过 10,000 格的关系生效（小表保留完整列以确保 `value.*` 语义 warnings 不丢失）；
- 真实 4 表查询中导出列：`orders` 11→5 列（`c2,c3,c4,c8,c10`）、`customers` 9→1 列（`c0`）；`stores`/`products` 为小表保留完整列；
  首次 4 文件 JOIN 全量聚合约 60.5s（裁剪前约 65.1s）；结果与裁剪前一致；
- 新增测试：
  - `tests/analysis-query-extras.test.mjs`：`median` / `caseWhen` / 非数值拒绝；
  - `tests/analysis-schema-analyzer.test.mjs`：`selectSourceColumns` 只产出指定列，完整导出不会误命中裁剪 L2 缓存。

---

## 34. 命令拆分与 L1/L2/L3 分层技能（完成）

### 34.1 拆分 `xlsx.analyze`
- 新增独立命令 `xlsx.analyze`：`args = { ref, what: schema|profile|aggregate (required), sheet?, range?, cols?, cursor? }`，`spec` 继续透传；
- `xlsx.read` 回归原始读取：`context/sheets/range/formulas/find/audit/layout/format`；旧 `what=schema/profile/aggregate` 保留兼容转发；
- 两条路径共享 `commands/read.ts` 的 `read()` 实现与页面 live/磁盘回退逻辑，命令总数 6→7；
- `commands.json` / `api.json` / `api.d.ts` 重新生成，`verify.mjs` 命令对齐检查通过。

### 34.2 技能分层（L1 入口 + L2 能力 + L3 策略）
`workstudio.skills` 扩展为 7 个目录（各自 `SKILL.md`，适配 WorkStudio 仅允许读取技能主文件的约束）：

| 层 | 技能 | 职责 |
| --- | --- | --- |
| L1 | `xlsx` | 范围/CSV 全局约束、7 条真实命令总表、令牌、路由表、通用提问建议 |
| L2 | `xlsx-read` | `xlsx.read` 全部读取 what + `xlsx.locate`、版式/格式/隐藏行列/分页基础 |
| L2 | `xlsx-write` | `xlsx.guide`/`xlsx.create`/`xlsx.apply`、四组 op、令牌/dryRun/回滚、排序公式、CSV 写入限制 |
| L2 | `xlsx-analysis` | `xlsx.analyze` 的 schema/profile/aggregate 主流程、overrides/采样/coverage/warnings/lineage |
| L3 | `xlsx-analysis-advanced` | 多文件/多 Sheet JOIN、sources[].ref、pivot、日期分桶、caseWhen、多区域视图、复杂 spec |
| L3 | `xlsx-large-data` | 1M×20 限额、range 分页、采样/exact、aggregate 分页、live 回退、缓存预算 |
| L3 | `xlsx-recovery` | 错误码诊断、重试/降级/询问决策、CSV/页面/超时/引擎崩溃与 warnings 处理 |

- 主技能路由表明确 6 个扩展技能；第二层按能力选择，第三层按执行条件（大表/复杂分析/报错）加载；
- 各技能都有 `## 提问建议`，L2/L3 不重复全局范围与令牌；
- 新增 `tests/analysis-command-split.test.mjs` 验证 `xlsx.analyze`、`xlsx.read` 兼容一致性；
- `verify.mjs` / `tests/skill-progressive.test.mjs` / 宿主 Electron 实测同步校验 7 个技能目录与 `xlsx.analyze` 命令。

---

## 35. 技能路由评测与调优（完成）

### 35.1 评测工具
- `packages/xlsx/tests/fixtures/skill-routing-cases.json`：28 条 golden prompt，覆盖 7 个技能的正向/边界/负向路由（读、写、分析、跨文件 JOIN、大表、恢复、禁止抽样当全量等）；
- `scripts/eval-skill-routing.mjs`：离线 description 路由评测。
  - 读取 `workstudio.skills` 生成与宿主一致的 `<available_skills>`（name + description）；
  - 让模型只输出需要先读取的技能 JSON；
  - 支持 `pi` CLI（默认，读本机 `PI_PROVIDER`/`PI_MODEL` 或 `--provider/--model`）与 OpenAI-compatible API runner；
  - 输出 `routeHit` / `firstHit` / `forbiddenRuns` / 平均选择数 / 额外技能数 / byGroup / mismatches / 逐次结果；
  - 支持 `--repeats`、`--concurrency`、`--only`、`--out`、`--dry-run`。
- `scripts/analyze-skill-routing.mjs`：真实 session JSONL 分析。
  - 解析 WorkStudio 导出的 session JSONL，按用户 turn 统计：读取的 `skills/*/SKILL.md`、`ws xlsx/xlsx` 命令 action/what、是否使用 `xlsx.analyze`、是否 legacy `xlsx.read schema/profile/aggregate`、分析意图 turn 但只用 range/find 抽样的误路由、错误码与 `live-edits-not-included`/截断降级；
  - 输出 session 汇总与逐 turn 报告（`--verbose` / `--out`）。
- 根脚本：`pnpm eval:skill-routing`、`pnpm analyze:skill-routing <session.jsonl>`。

### 35.2 基线（旧插件会话）
对用户提供的旧会话 `分析4张星型模型数据表-20261224-1745.jsonl` 分析（报告 `.tmp/skill-routing/session-baseline-20261224.json`）：
- 2 个分析意图 turn，`xlsx.analyze` 调用 0 次，analysis 命令命中率 0%；
- 两轮均只用 `xlsx.read range/find` 抽样，`rangeSamplingMisuseTurns=2`；
- 仅读取旧技能 `xlsx`（1 次）与 `text-editor`，没有加载分析/高级/大表/恢复技能；
- 错误码：`command.unsupported`、`command.page-unavailable`（2）、`command.invalid`，另有 2 轮截断/回退信号。

### 35.3 离线路由评测与 description 调优
- 模型：`tencent-tokenhub / deepseek/deepseek-flash`（同现场会话）；
- 调优前（3 次重复）：`routeHit=84/84 (100%)`、`firstHit=79/84 (94%)`、`forbidden=4`、`avgSelected=1.81`、`avgExtra=0.60`；
  - 主要混淆：分析 description 含“透视”抢走 pivot 路由；负向用例把 `xlsx-read` 当必禁项造成误报。
- 调整：
  - `xlsx-analysis` description 明确“透视/pivot、多区域矩阵、跨文件 JOIN 见 xlsx-analysis-advanced”，不再把“透视”作为本技能触发词；
  - `xlsx-analysis-advanced` description 把“透视/pivot 展开、多区域矩阵/键值/卡片规范化视图”提前为触发词；
  - golden 用例区分“必须包含技能”和“禁止技能”（仅保留真正禁用的负向用例）。
- 调优后（3 次重复）：`routeHit=84/84 (100%)`、`firstHit=81/84 (96.4%)`、`forbidden=0`、`avgSelected=1.73`、`avgExtra=0.49`；
  - 7 组 routeHit 均 100%；firstHit：read/write/large/recovery 100%，advanced 92%，analysis 87%。
- 报告产物：`.tmp/skill-routing/eval-tuned-r3b.json`。

