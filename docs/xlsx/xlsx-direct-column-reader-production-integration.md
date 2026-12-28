# Direct Column Reader C2a 生产集成设计与风险评审

> 状态：设计评审材料；**未修改生产代码**。  
> 依据：benchmark-only C2a 已通过 20 次真实 WASM 性能测试与 735 帧完整 `Vec<u8>` parity；本文件只分析如何安全地把 C2a 接入生产 XLSX Engine。

---

## 0. 结论摘要

| 项目 | 结论 |
| --- | --- |
| C2a 是否值得进入生产集成 | 是；Numeric/Mixed/Strings 500K×20 分别 -68.54% / -53.08% / -37.90%（`wasmTotalMs` P50） |
| 最小改造范围 | 新增生产版 Direct Column Reader 模块；`export_relation.rs` 替换单帧构建入口；`build-wasm.mjs` 注入新模块；`chunks.rs` 只做共享格式读取的最小开放 |
| 不需要修改 | XRB1 协议、`xrb1` Encoder、TS XRB1 Decoder、Arrow、DuckDB、`wasm-worker.ts`、`wasm.rs` 导出 ABI、`export_relation_protocol.rs` |
| 当前阻塞 | ① Direct scanner 的异常语义/边界校验尚未按 C0 收紧；② Worker 生命周期存在跨 generation 清理竞态；③ 生产集成前需要补边界/损坏 fixture 与正式集成回归 |
| 回滚策略 | 保留 C0 为测试/benchmark 参考实现；生产 Direct Reader 用内部开关（非按文件大小、非自动错误回退）控制，回滚只切换读取器，不改 XCH2/XRB1/TS |

---

## 1. 当前生产调用链（代码事实）

### 1.1 TypeScript / Worker 侧

```text
xlsx.read (what=schema/profile/aggregate)
  commands/read.ts
    → analysis/service.ts analyzeAggregate / analyzeProfile / analyzeSchema
      → analyzer.ts materializeRelation()
        → analysis/export-relation.ts beginExportRelation()
          → engine.invoke('export_relation_begin')
        → analysis/export-relation.ts iterateExportRelationFrames()
          → engine.exportNext(exportId, maxBytes)
            → wasm.ts startWorkerEngine() 创建的 worker
              → wasm-worker.ts exportNext()
                → xlsx_export_next 二进制 ABI
                → copyPacked() 复制独立 Uint8Array 并 wasi_free
              → decodeXrb1Frame() (TS 纯协议 Decoder)
              → 可选 L2 XRL2 缓存落盘
```

代码依据：

- `packages/xlsx/src/engine/wasm.ts`：
  - `startWorkerEngine()` L150–406：主线程创建 `wasm-worker.mjs`，init 握手（`ready`/`init-failed`），请求超时、pending Promise、worker 退出/错误 `onDeath`、`shutdown()`；
  - `loadWasmEngineWithReason()` L609–683：主线程强制 worker（L652–666），worker 线程内允许进程内 WASI（L668–682）；
  - `resetWasmEngine()` L702–720，`killActiveWorkerForTest()` L723–729。
- `packages/xlsx/src/engine/wasm-worker.ts`：
  - `boot()` L44–170：加载 wasm、`WASI` preopen `/tmp` → `workDir`、JSON `call`、`exportNext()`、`copyPacked()`；
  - 消息循环 L172–230：`invoke` / `export_next` / `exportNext` 错误转为 `reply` / `export_next_reply`。
- `packages/xlsx/src/engine/analysis/export-relation.ts`：
  - `beginExportRelation()`、`iterateExportRelationFrames()`、`collectExportRelationWithFrames()`；
  - `iterateExportRelationFrames()` 负责 sequence/rowOffset 连续性、帧长与总行数校验；decoder 保持不变。
- `packages/xlsx/src/engine/sessions.ts`：
  - `ensureSession()` L54–78（单飞 open、LRU 2）、`closeEntry()` L139–151、`resetSessions()` L168–170。

### 1.2 Rust / WASM 侧

```text
wasm.rs call() / xlsx_export_next()
  → protocol::Engine / export_relation_protocol.rs
    → export_relation.rs handle_control('export_relation_begin'|'cancel'|'release')
    → export_relation.rs next_frame()
      → next_encoded_frame()
        → ensure_index_ready()                     L526–564
        → load_window_cells()                      L566–630
          → chunks::read_chunk(path, min..=max, false)
            → chunks.rs decode_cell / decode_column / sort
          → to_source_cell(CellRecord)             L510–524
        → xrb1::relation::build_relation_input()   relation.rs L274–402
        → FrameInput
        → set_frame_meta()                         L683–694
        → state.pending = Some(input)              L760
        → state.pending.take() + pending.clone()   L763–775
        → xrb1::encoder::encode_frame(&candidate)  encoder.rs
        → maxBytes 超限时 pending.slice_rows 二分  L788–876
        → ExportState 重新插回 thread_local MANAGER L882–909
```

代码依据：

- `packages/xlsx/rust/xlsx-engine/chunks.rs`：
  - XCH2 常量 L12–24；`decode_cell()` L106–179；`decode_column()` L192–208；`write_chunk()` L210–249；`read_chunk()` L251–348；
  - `read_chunk()` 解码全部选中列、`chunk.cells.sort_by_key(|cell| (cell.row, cell.column))` L343–345；
  - `read_chunk()` 其他调用方：`vendor/.../src/lib.rs:1142`（`read_range`，`with_rows=true`）、`find.rs:424`、`filter.rs:445`。
- `packages/xlsx/rust/xlsx-engine/export_relation.rs`：
  - `ExportState` L56–87：`columns/column_types/options/batch_rows/max_bytes/next_row/status/pending(Option<FrameInput>)/profile_*`；
  - `load_window_cells()` L566–630：读取 `SheetIndex.chunk_files`，`read_chunk(..., false)`，按窗口/选中列过滤，`to_source_cell`；
  - `next_encoded_frame()` L696–880：
    - 索引等待 L732–735；
    - 加载/关系构建 L736–760；
    - `pending` 所有权：`state.pending.take()` + `pending.clone()` L763–775；
    - `MaxBytesExceeded` 使用 `pending.slice_rows` 反复编码 L788–876；
    - `next_frame()` L882–909：成功后把 state 放回 `MANAGER`；`Err` 时 state 也放回，`next_row` 未推进、`pending` 为 `None`。
- `packages/xlsx/rust/xrb1/src/relation.rs`：
  - `ColumnBuilder` L127–270；`build_relation_input()` L274–402；
  - 严格类型、公式缓存事实、错误值、Mixed、styleIndex 伴随列逻辑均在此实现，是 C2a 语义基准。
- `packages/xlsx/rust/xlsx-engine/export_relation_protocol.rs`：
  - `export_dispatch()` L8–28（控制命令）；`export_next_frame()` L31–37（二进制 ABI 入口）。

### 1.3 Production 运行时安全门禁（上一轮已落地，本轮保留）

- `wasm.ts` 主线程强制 worker_threads；worker 缺失/初始化失败返回 `null` + `worker-unavailable` / `worker-init-failed` + detail（L142–224、L652–666）；
- `isMainThread=false`（资源 worker/测试）仍允许进程内 WASI（L668–682）；
- `WasmProbe` 返回 `reason + detail`（L685–699）；`wasmUnavailableLabel()`（L603–607），`__xlsxTest.wasmUnavailableDetail`；
- 测试：`tests/wasm-runtime-safety.test.mjs`（fail closed、取消/release/崩溃重建/reopen/多文件隔离）；
- 既有测试 `tests/export-relation-worker.test.mjs` 保留 worker 内进程内 WASI 路径。

---

## 2. C2a 目标生产调用链

目标：TS/Worker/ABI/FrameInput/Encoder/XRB1 协议全部不变，只替换 Rust 内部单帧构建路径。

```text
next_encoded_frame()
  → ensure_index_ready()                               (不变)
  → 新增 direct_reader::load_window_frame(paths, window, ...)
       ├─ 读取 SheetIndex.chunk_files 对应 XCH2 文件
       ├─ Direct Scanner 按列扫描 XCH2
       │    ├─ validity/typed values
       │    ├─ Utf8 StringBuffer { offsets, data }
       │    ├─ Mixed kinds/slots/bool bitmap/offsets/strings
       │    ├─ styleIndex 伴随列
       │    └─ side_records 按 (row, ordinal, seq) 合并
       └─ DirectFrame → into_frame_input() → FrameInput
  → set_frame_meta(&mut input, sequence, next_row, total_rows, max_bytes)
  → state.pending = Some(input)
  → pending.take() / slice_rows / encode_frame()        (全部复用现有逻辑)
  → 返回 XRB1 帧字节
```

关键边界：

1. **XCH2 文件格式与 `write_chunk` 不变**；
2. **XRB1 协议与 `xrb1::encoder::encode_frame` 不变**；
3. **TS Decoder / Arrow / DuckDB 不变**；
4. Direct Reader 只减少“XCH2 → CellRecord/SourceCell → ColumnBuilder”的 AoS 转换与逐格 String 分配；
5. DirectFrame → `FrameInput` 的兼容转换在 C2a 保留（strings 成本高，C2b 另行实验，不作为前置条件）；
6. 所有现有 `ExportState` 行为（maxBytes 缩行、cancel 终态、release、TTL、profile、错误映射）保持不变。

---

## 3. 文件和函数级改动清单

### 3.1 必须新增/修改（最小可行范围）

| 文件 | 改动 | 必要性 |
| --- | --- | --- |
| `packages/xlsx/rust/xlsx-engine/direct_reader.rs`（新增，生产模块） | 从 benchmark `rust/src/direct.rs` 提取生产实现：`StringBuffer`、`DirectColumnData`、`DirectColumn`、`DirectFrame`、`load_window_direct()`、`into_frame_input()/to_frame_input()` | 生产 Direct Reader 本体；benchmark 代码不能直接复制进生产，需去除计时/debug/测试 API 并补齐错误校验 |
| `packages/xlsx/rust/xlsx-engine/chunks.rs` | 最小开放 XCH2 共享常量/头/目录读取 helper（`CHUNK_MAGIC`、`HEADER_BYTES`、`DIR_ENTRY_BYTES`、`FLAG_*`、checked 读取函数、header/directory 校验）；**`write_chunk`/`read_chunk` 对外行为不变** | 避免 direct_reader 与现有 chunks 格式解析漂移；保持 `read_range/find/filter` 不受影响 |
| `packages/xlsx/rust/xlsx-engine/export_relation.rs` | `next_encoded_frame()` 内 L736–760 改为调用 `direct_reader` 构建 `FrameInput`；保留 `ensure_index_ready`、`set_frame_meta`、maxBytes `pending.slice_rows`、encode、profile 字段结构；建议 `profile_load_ns` = 直接扫描，`profile_relation_ns` = DirectFrame→FrameInput 转换 | 唯一生产接入点 |
| `packages/xlsx/scripts/build-wasm.mjs` | 在 source copy 后复制 `direct_reader.rs` 到 `buildDir/src/direct_reader.rs`；在 `lib.rs` 注入 `mod direct_reader;`；保留现有 anchors 断言和 `--bench-overlay` 分支隔离 | vendor submodule 不修改；生产 wasm 需要新模块 |
| `packages/xlsx/tests/` | 新增 direct-reader 生产路径回归：边界 fixture、损坏 chunk、maxBytes、cancel/release、L2 缓存、worker 生命周期 | 集成门禁 |

### 3.2 可选/预计少量修改

| 文件 | 建议 | 说明 |
| --- | --- | --- |
| `packages/xlsx/rust/xrb1/src/relation.rs` | **首版不需要行为修改**；仅可考虑把 `MAX_SAFE_INTEGER_F64`/`is_excel_error` 等既有语义常量/函数复用（`is_excel_error` 已 public；`MAX_SAFE_INTEGER_F64` 目前在 relation.rs 内部，direct 可直接引用同值或新增 `pub(crate)` 常量，无行为变化） | 不改变 Encoder；避免重写语义规则 |
| `packages/xlsx/src/engine/wasm.ts` | 保留上一轮 fail-closed 实现；**修复 §7 中的 worker generation/清理竞态**（见风险 W1/W2/W4） | Worker 生命周期安全先于或随 Direct Reader 集成 |
| `packages/xlsx/src/engine/wasm-worker.ts` | 首版不需要修改 | 只负责 worker 内 WASI 调用与二进制导出 |
| `packages/xlsx/src/engine/analysis/export-relation.ts` | 首版不需要修改 | sequence/rowOffset/maxBytes/decoder 校验不变；若生产 profile 需要暴露 `reader` 字段，可后续纯诊断添加，不参与语义 |

### 3.3 明确不修改的文件

- `packages/xlsx/rust/xrb1/src/{encoder.rs,column.rs,mixed.rs,side_table.rs,frame.rs}` 与 XRB1 协议；
- `packages/xlsx/src/engine/analysis/xrb1.ts`（TS Decoder）与 `xrb1-arrow.ts`（Arrow 构建）；
- `packages/xlsx/src/engine/analysis/duckdb.ts`（DuckDB 插入/查询）；
- `packages/xlsx/rust/xlsx-engine/wasm.rs`（`call` / `xlsx_export_next` 导出 ABI）；
- `packages/xlsx/rust/xlsx-engine/export_relation_protocol.rs`（控制命令桥）；
- `packages/xlsx/rust/xlsx-engine/export_relation.rs` 的 `next_frame` 状态机 / TTL / cancel/release 结构（只替换帧构建内部）。

### 3.4 已检查文件列表

- `packages/xlsx/rust/xlsx-engine/chunks.rs`
- `packages/xlsx/rust/xlsx-engine/export_relation.rs`
- `packages/xlsx/rust/xlsx-engine/export_relation_protocol.rs`
- `packages/xlsx/rust/xlsx-engine/wasm.rs`
- `packages/xlsx/rust/xrb1/src/relation.rs`
- `packages/xlsx/rust/xrb1/src/column.rs` / `encoder.rs` / `side_table.rs`（接口确认）
- `packages/xlsx/benchmarks/xlsx-materialization/rust/src/direct.rs`
- `packages/xlsx/benchmarks/xlsx-materialization/rust/src/frame_builder.rs`
- `packages/xlsx/benchmarks/xlsx-materialization/wasm-engine/bench_direct.rs`
- `packages/xlsx/benchmarks/xlsx-materialization/rust/src/pipeline.rs`（edge fixture / validate）
- `packages/xlsx/scripts/build-wasm.mjs`
- `packages/xlsx/src/engine/wasm.ts`
- `packages/xlsx/src/engine/wasm-worker.ts`
- `packages/xlsx/src/engine/sessions.ts`
- `packages/xlsx/src/engine/transport.ts`
- `packages/xlsx/src/engine/analysis/export-relation.ts`
- `packages/xlsx/src/engine/commands/read.ts`
- `packages/xlsx/src/engine/read.ts`
- `packages/xlsx/src/engine/wasm-read.ts`
- `vendor/genoffice/apps/sheets/native/xlsx-engine/src/{lib.rs,worksheet.rs,find.rs,filter.rs}`（只读调用链确认）

---

## 4. 数据结构与所有权转移

### 4.1 当前生产结构（C0）

```text
XCH2 file (header + directory + column payload)
  → chunks::read_chunk()
      → ChunkData {
          cells: Vec<CellRecord>,     // AoS: CellValue(String/String 分配)/formula/array_ref/style/rich
          rows: Vec<RowProperty>      // export 传 with_rows=false，空
        }
  → load_window_cells()
      → Vec<SourceCell>               // 二次 AoS：row/column/value/formula/style
  → build_relation_input(&window, &cells)
      → Vec<ColumnBuilder>            // SoA 构建器
      → ColumnData::{Float64/Int64/Bool/Utf8(Vec<Option<String>>)/Mixed(Vec<MixedValue>)}
      → FrameInput { columns: Vec<ColumnInput>, side_records: Vec<SideRecord>, ... }
  → set_frame_meta() + state.pending = Option<FrameInput>
  → pending.clone() → encode_frame(&candidate) → Vec<u8>
  → xlsx_export_next bytes → worker copyPacked → Uint8Array → JS
```

### 4.2 C2a Direct Reader 结构

```text
XCH2 file
  → direct_reader::load_window_direct(paths, window)
      ├─ 读 header/directory/payload 到局部 Vec<u8>
      ├─ borrow &[u8] 扫描每列 cell（不构造 CellRecord/SourceCell）
      ├─ builders: Vec<DirectColumnData>
      │    ├─ Null { row_count }
      │    ├─ Float64 { values: Vec<f64>, validity: Vec<u8>, valid_count }
      │    ├─ Int64 { values: Vec<i64>, validity, valid_count }
      │    ├─ Bool { values: bitset, validity, valid_count }
      │    ├─ Utf8 { strings: StringBuffer{offsets: Vec<u32>, data: Vec<u8>}, validity, filled_row }
      │    └─ Mixed { kinds, slots, bool_bitmap, offsets, strings, filled_row }
      ├─ style_columns: Vec<DirectColumnData::Int64>（全 valid 初始化 0）
      ├─ pending_sides: Vec<PendingSide> → 排序 (row, ordinal, seq) → side_records
      └─ DirectFrame { row_count, columns: Vec<DirectColumn>, side_records }
  → DirectFrame::into_frame_input()/to_frame_input()
      → FrameInput {
          columns: Vec<ColumnInput> {
             data: ColumnData::{... Utf8(Vec<Option<String>>), Mixed(Vec<MixedValue>)}
          },
          side_records
        }
  → 后续 set_frame_meta / pending / maxBytes slice / encode_frame 全部复用 C0
```

### 4.3 所有权/生命周期逐帧图

```text
export_relation::next_frame()
  │ state: ExportState 生命周期 = begin → release/TTL(60s)/max lifetime(600s)/worker crash
  │   └─ pending: Option<FrameInput>（仅在 maxBytes 缩行时跨 next 调用保留剩余帧）
  │
  ├─ ensure_index_ready(): session/runtime lock → SheetIndex.chunk_files
  ├─ paths: Vec<PathBuf>（本帧临时；路径克隆）
  ├─ input: FrameInput（本帧）
  │    ├─ DirectFrame（局部变量，转换后即可 drop）
  │    │    ├─ columns: Vec<DirectColumn>（拥有 values/validity/StringBuffer/Mixed buffers）
  │    │    ├─ side_records: Vec<SideRecord>（字符串 aux）
  │    │    └─ StringBuffer { offsets, data } 拥有连续 UTF-8 bytes
  │    └─ 转换产生的 Vec<Option<String>> / MixedValue::Utf8(String) / ColumnInput/name/SideRecord
  ├─ set_frame_meta(&mut input)
  ├─ state.pending = Some(input)
  ├─ pending = state.pending.take()
  ├─ candidate = pending.clone()       // 现有行为；编码成功后 pending drop
  ├─ encoded = encode_frame(&candidate) // 借 FrameInput，输出 Vec<u8>
  └─ Ok(frame): next_row 推进，frame 返回 wasm ABI；Err/slice 使用 pending/Fitted
```

### 4.4 内存与复制点（C2a 保持的兼容层）

| 位置 | C2a 状态 | 说明 |
| --- | --- | --- |
| XCH2 读取 | 每帧每 chunk 局部 `Vec<u8>`（benchmark `data_buf` 复用，但当前每 chunk resize） | 不长期持有 |
| Cell 值 | 不构造 `CellRecord`/`SourceCell` | 收益主来源 |
| Strings | `StringBuffer` 中 1 次连续字节写入 | 无逐字符串 `String`（扫描阶段） |
| DirectFrame → FrameInput | 每个 Utf8/Mixed 字符串重新 `String::from_utf8(slice.to_vec())`；`side_records.clone()`；`column.name.clone()` | C2a 的 25%–32% 转换开销（strings 500K：540.9ms）；属于为复用 Encoder 的兼容成本 |
| `encode_frame` | `&FrameInput` 借用；输出 `Vec<u8>` | 现有 Encoder 不改 |
| `pending.clone()` | 现有行为仍在 | 后续 P2 可单独优化；不阻塞 C2a |
| maxBytes shrink | `pending.slice_rows()` 克隆列数据并重新编码 | 现有行为；需回归测试 |
| worker 边界 | `wasi_free` 后复制到独立 `Uint8Array`，transfer 给主线程 | 无跨帧持有 wasm 视图 |

**结论**：首版生产集成应只做 `DirectFrame → FrameInput` 的兼容转换优化（例如消费式 `into_frame_input(self)` 以移动 `side_records`/names，避免额外 clone），不做 `StringBuffer` 直接 Encoder（C2b）以保证最小风险；C2b 独立实验。

### 4.5 生产必须确认的不变量

1. `StringBuffer.offsets` 长度 = `row_count + 1`，单调不降，最后偏移 = `data.len()`；
2. 空字符串（valid 且 bytes 长度 0）与 null（validity=0）必须区分；
3. `Mixed.offsets` 与 `MixedValue::Utf8` 的语义保持一致；
4. **每列 cell 行号必须按升序出现**：benchmark `direct.rs` 仅 `debug_assert!(row >= filled_row)`（L122），release 下若乱序会写错偏移/越界；生产必须在扫描前列顺序验证或对乱序回退/报错；
5. 累计 UTF-8 bytes 长度到 `u32` 偏移必须 checked（不能 `as u32` 静默截断）；
6. style columns 初始为 0 且全部 valid（与 C0 `style_columns` 初始 `Some(0)` 一致）。

---

## 5. 内存生命周期分析（逐阶段）

| 阶段 | 分配/拥有者 | 释放时机 | 风险/备注 |
| --- | --- | --- | --- |
| `begin_export` | `ExportState` 在 `MANAGER` thread_local 中 | release / idle 60s / lifetime 600s / worker 退出 | 仅元数据，无大缓冲 |
| `ensure_index_ready` | `SheetIndex` 在 `WorkbookSession` 的 runtime 中 | session close / worker 退出 / runtime 清理 | 索引/chunk 文件路径长期存在 |
| `load_window_direct` | `data_buf/directory` 局部；`DirectColumnData`、`StringBuffer`、`PendingSide` 局部 | 返回 DirectFrame 后由调用方拥有；转换完成后 drop | 每帧只覆盖 batch_rows（≤8192 行）；无跨帧缓存 |
| `DirectFrame → FrameInput` | 新分配所有 `ColumnData`（含每字符串 `String`）、`ColumnInput.name`、`SideRecord` clone | `DirectFrame` 可在转换后立即 drop；`FrameInput` 交给 `ExportState.pending` 或编码栈 | 首版需修复 `.expect` panic、`as u32`；可选 `into_frame_input` 移动 |
| `set_frame_meta` / `pending` | `ExportState.pending` 拥有 FrameInput | 成功编码且无剩余则 drop；maxBytes 缩小保留剩余 slices | `pending.clone()` 与 `slice_rows` 是现有峰值来源 |
| `encode_frame` | 输出 `Vec<u8>`；FrameInput 借用 | 帧返回后 `Vec<u8>` 经 wasm ABI 交给 worker 复制，随后 `wasi_free` | `export_next` 返回 0 时读 last_error |
| `xlsx_export_next` | `wasm.rs` `leak_exact` 返回 packed ptr/len | `wasm-worker.ts copyPacked()` 复制后 `free(ptr,len)` | 不会 transfer WASM memory view |
| cancel | `cancel_export` 置 `Cancelled`、`pending=None` | `pending` 立即 drop；当前正在执行的共享帧调用在返回后释放局部缓冲 | 不能中途抢占单线程同步调用；下一帧返回 cancelled 终态 |
| 错误 | `next_frame` 返回 `Err`；state 原样放回（`next_row` 未推进，`pending` 为 None） | 局部 Direct buffers 随栈 drop | 无“部分构建缓冲复用”；重试从下一帧重新读取 |
| worker crash | worker 内存整体消失；主线程 `shutdown()` 清理 sessions/runtimeDir | 新 worker 重建 | 见 §7 竞态风险 |
| `release` | 移除 `ExportState`（含 pending） | 立即 drop | 幂等（`existed` 标记） |

### 5.1 生产内存指标口径

- 当前 benchmark 的 `wasmLinearMemory*` 只是 `memory.buffer.byteLength` 观测高水位，**不能代表** allocator live bytes 或 JS Buffer/TypedArray 峰值；
- 生产验收需分三套：
  1. Rust allocator live/peak（独立 profiling 构建，不混入正式性能）；
  2. WASM 线性内存高水位与增长次数；
  3. JS `Buffer`/`Uint8Array`/`ArrayBuffer` 峰值（尤其 worker `copyPacked` 与主线程 `exportNext` 持有帧期间）；
- 连续导出/释放后需观察内存回落，避免 `StringBuffer`/FrameInput/export state 残留；`ExportState` 只有 pending 跨帧，`release` 必须释放。

---

## 6. 错误与取消语义分析

### 6.1 C0 错误边界（基准）

- `chunks::read_chunk` 的所有 I/O/格式/UTF-8/rich JSON 错误返回 `SidecarError`；
- `load_window_cells()` L617–618 统一映射为 `failure("export.session-lost", format!("读取 chunk 失败：{error}"))`；
- `build_relation_input` 错误在 `next_encoded_frame` L750–751 映射为 `export.encode-failed`；
- `maxBytes` 错误：`export.batch-too-small`（单行超限或找不到可放行数），并置 `StateStatus::Failed`、`terminal_emitted=true`；
- `sequence`/`rowOffset`/`totalRows` 的校验在 TS `iterateExportRelationFrames()` 中完成；
- `next_frame` 遇到错误返回 `Err`，state 被重新插回（`next_row` 不推进、`pending=None`），下一次调用可重试或由调用方 release。

### 6.2 Direct Reader 当前实现与 C0 的差异（必须在生产集成前修复）

| 场景 | C0 行为 | benchmark `direct.rs` 当前行为 | 生产要求 |
| --- | --- | --- | --- |
| 截断 header/directory/payload | `SidecarError::Io(...)` | 有 checked 截断检查，部分错误文案不同 | 保留同一错误 code/类别；统一文案或至少统一 code + 测试锁定 |
| 非法 UTF-8 value（任意 cell） | `decode_cell` 对选中列全部 cell 校验 | 仅 `in_window` 的 value 校验（L820–826）；窗口外跳过 | **全选中列校验**或与 C0 统一策略；不能静默跳过 |
| 非法 UTF-8 formula | `read_string` 始终校验 | 仅 `in_window && include_formula && len>0` 校验（L856–863） | 按 C0 校验 formula 字节（即使不导出公式文本） |
| 非法 UTF-8 array_ref | `read_string` 始终校验 | 仅 `read_bytes` 跳过（L868–871），不校验 UTF8 | 按 C0 校验（或明确 cache 信任策略并测试） |
| 非法 rich JSON | `serde_json::from_slice::<Vec<RichRun>>` 返回错误 | 仅跳过长度/字节（L882–885） | 需决策：严格校验（建议，rich 占比低）或明示信任；不能静默跳过格式错误 |
| trailing bytes / invalid value kind | `decode_column`/`decode_cell` 返回错误 | 有 trailing 检查（L966–968）、invalid kind 检查（L844–848） | 保留 |
| offset 下溢/溢出 | C0 部分 `offset_at - start` 未显式 checked | direct 使用 `offset_at(index) - start`（L1083）、`payload_start + end`（L1067）等未全部 checked | 生产两者都应 checked；至少 direct 不得 wrap/panic |
| `u32` offsets 溢出 | C0 每 cell 单独 String 无总 offset 限制 | direct `strings.data.len() as u32`（L123/295/309/380/400）静默截断 | 所有累计 offset 用 `u32::try_from`；超限返回错误 |
| `to_column_data` 非法 UTF8 | 不触发 | `String::from_utf8(...).expect(...)`（L600–602、L640–642）可 panic | 返回 `Result`，禁止 panic/abort worker |
| 列内行乱序 | `read_chunk` 全局 sort 后构建 | 假设列内行递增，仅 `debug_assert`（L122），release 可能越界/偏移错 | 扫描时校验单调性；非法则错误或按安全方式构造 |
| 单帧失败 | state 不变，next_row 不推进 | benchmark 直接返回错误；生产中需复现 C0 的 state 重插语义 | 局部缓冲 drop，不缓存部分帧 |
| 大 `count` 字段 | `Vec::with_capacity(count.min(1_048_576))` | 循环 count 次直到截断错误 | 需限制/防御异常 chunk（本地缓存可损坏） |
| 错误映射 | `读取 chunk 失败：...` → `export.session-lost` | benchmark `bench.direct-failed` | 生产必须包成与 C0 相同的 `sidecar_failure` |

**结论**：正常数据下 C2a 已有 735 帧逐字节 parity；但**损坏/非法 chunk 的错误语义尚未与 C0 对齐**。生产集成前必须把 direct scanner 的解析/校验与 C0 对齐并补 corrupted-cache 单测，否则会出现“C0 报错、Direct 静默掉格/panic”的风险。

### 6.3 取消/释放/重试

- **取消**：`export_relation_protocol.rs` 的 cancel 通过 worker 控制消息转到 `cancel_export()`（`export_relation.rs` L440–461）：若 `Running`，置 `Cancelled`、`pending=None`，返回 `cancelled:true`；下次 `next_frame` 发出 cancelled 终态帧（L709–716），再下次返回 `export.terminal`。
  - 当前 worker 内 WASM 单线程同步执行；`export_next` 运行期间，cancel 消息只能在当前帧返回后处理（**不能抢占正在执行的一帧**）。Direct Reader 不改变这一点；每帧有界（batchRows ≤8192），可接受但需在集成评审中明确“cancel 是帧间协作式，不是即时中断”。
  - `cancel` 置 `pending=None` 会释放当前待编码剩余 FrameInput；Direct Reader 局部缓冲随调用栈释放，无全局缓存；
- **release**：`release_export()` 移除 state 并返回 profile/released/existed；幂等；Direct Reader 不需要额外清理；
- **重试**：`next_frame` 在 `Err` 时把 state 原样放回，`pending=None`、`next_row` 未推进；下一请求重新构建该帧（Direct 局部缓冲不残留）；调用方也可 release 后重新 begin；
- **maxBytes**：Direct 生成完整 `FrameInput` 后仍走 `set_frame_meta` + `pending.slice_rows` 二分；需要回归 `maxBytes` 缩行、单行超限、`pending` 生命周期；
- **release 后 reopen / worker 重建**：state 在 worker thread_local 中；worker 退出全部丢失，新 worker 需重新 begin/open；TS `resetSessions()` 处理 session 缓存（见 §7 竞态）。

---

## 7. Worker 安全风险分析

### 7.1 已验证的安全事实

- **主线程 fail closed**：`wasm.ts` L652–666，`isMainThread` 时仅 `startWorkerEngine`；缺失返回 `worker-unavailable`，初始化失败返回 `worker-init-failed`，不调用 `createInProcessEngine`；
- **worker 线程内 in-process 保留**：L668–682，仅 `isMainThread=false`（资源 worker/测试）走 `createInProcessEngine`；
- **初始化超时后的迟到 ready 被忽略**：`startWorkerEngine` L173–224 在 `finish()` 中移除 `message/error/exit` listener 并 `settled=true`；超时后 `worker.terminate()`，迟到消息不再进入 Promise，也不会创建 engine；
- **崩溃 vs 请求完成竞态（单引擎内）**：message handler L272–304 先 `pending.delete(id)` + `clearRequest` 再 resolve/reject；`shutdown()` L251–271 先置 `alive=false`，`failAll()` 只拒绝仍在 pending 的请求并清空；后续迟到 reply 找不到 pending 被忽略；无同请求重复 resolve/reject 或悬挂 Promise；`onDeath` 两次（error+exit）由 `alive` 守卫去重；
- **P0 回归**：`tests/wasm-runtime-safety.test.mjs` 覆盖 fail closed、init-failed、错误、cancel、release 幂等、崩溃重建、reopen、多文件 session 隔离；全量 192 tests（191 pass/1 skipped）。

### 7.2 发现的问题与风险（未修改生产代码，仅评审建议）

| 编号 | 风险/问题 | 代码依据 | 严重度 | 修复建议 |
| --- | --- | --- | --- | --- |
| W1 | **旧 worker 异步退出会清掉新引擎 sessions / 发出虚假 engine-crashed**：`resetWasmEngine()` 清 `cached`/`activeWorker` 后异步 `terminate()`，但旧 engine 闭包中的 `alive` 仍为 true；退出触发 `onDeath → shutdown`，`shutdown` 无条件 `resetSessions()`（全局 Map）并 emit `engine-crashed`。若此时已创建新 engine/session，会被误清/误报 | `wasm.ts` L251–271、L305–316、L702–720 | 高（并发/重连） | 引入 engine generation/token：reset/切换实例时显式将旧闭包标记 dead 并抑制事件，或 `shutdown` 仅在 `engineRef === cached?.engine`/generation 匹配时调用 `resetSessions()`；旧 worker 退出只清理自己的 runtimeDir；必要时 await terminate 后再切新实例 |
| W2 | **runtime 临时目录在 worker 尚未退出时被删除**：`shutdown()` 先 `cleanupRuntimeDir(workDir)`（rmSync）再异步 `worker.terminate()`；`resetWasmEngine()` 异步 terminate 后立即 rmSync；start worker 失败也异步 terminate 后立即 rmSync。Windows 上 worker 可能仍持有 chunk/session 文件句柄，rmSync 失败被吞，目录泄漏；也可能删除 worker 仍在使用的文件 | `wasm.ts` L85–95、L251–271、L221–224、L645–665、L702–720 | 中高 | 先 `await worker.terminate()`（带超时/退出事件），再异步清理目录；捕获失败并重试或延后回收；记录 generation 对应目录，禁止清理正在使用的目录 |
| W3 | **切换 tempDir 时旧 worker/runtimeDir 未清理**：`loadWasmEngineWithReason` 发现 `cached?.key !== dir` 只 `cached=null`，未终止 `activeWorker`，也未清理 `activeRuntimeDir`；新实例覆盖全局 `activeWorker/activeRuntimeDir`，旧 worker 成为孤儿并占内存/文件 | `wasm.ts` L612–618、L638–655 | 中高 | 切换 key 前先执行完整 shutdown（按 generation，异步 terminate + 清理）；或将 worker/runtimeDir 按 engine 实例绑定，不依赖单一全局槽 |
| W4 | **`resetSessions()` 是全局状态**：任何旧 worker 退出都会清空所有 session 缓存，包括新 worker 正在打开的 session；`opening` Promise 也可能被清导致状态竞争 | `wasm.ts` L260–262、L702–720；`sessions.ts` L168–170 | 中（与 W1 同源） | 将 session 缓存按 EngineTransport 实例/代际隔离，或在旧代际退出时只清属于该代际的 session；测试 reset→立即新建→旧 worker exit 的时序 |
| W5 | **worker ready 后的 exit/error listener 注册小窗口**：`startWorkerEngine` 在 `ready` 后移除启动 listeners，随后 attach 永久 `error/exit`；若 worker 在 ready 后立即异常退出，理论上可能错过事件导致返回已死 engine（事件循环顺序通常安全，但非显式保证） | `wasm.ts` L173–224、L272–316 | 低 | 在等待 ready 前就注册一次性/永久生命周期守卫，或 ready resolve 前完成持久 listener 安装；初始化失败/退出用统一状态机 |
| W6 | **`postMessage` 失败仅拒绝单请求，不标记 engine dead**：catch 中删除 pending/reject，但 `alive` 仍为 true；若 worker 已失效，后续请求可能继续 post 直到 exit 事件到达 | `wasm.ts` L353–359、L387–398 | 低 | 统一走 `shutdown()`/标记 alive=false，避免半死状态 |
| W7 | **主线程 in-process WASI 已被禁止；worker 内 WASI 需要平台矩阵覆盖** | `wasm.ts` L654–682；`wasm-worker.ts` L44–58 | 低–中（环境覆盖） | 已加入 `.github/workflows/release.yml` 的 `xlsx-wasm-matrix`：Ubuntu Node 22/24 + Windows Node 22 + macOS Node 22，构建 pinned wasm 后运行 `wasm-runtime-safety` / `analysis-duckdb` / `analysis-inspect-query` 回归；主线程继续 fail closed |
| W8 | **runtime 目录清理失败静默吞掉**：`cleanupRuntimeDir()` catch 空；chunk cache 可达数百 MB，泄漏无观测 | `wasm.ts` L85–95 | 中（资源泄漏） | 记录 diagnostics/事件、重试或启动时清理过期 runtime-*；测试清理失败场景 |

### 7.2.1 Commit A 修复状态（Worker 生命周期）

已单独完成并验证 Worker generation 生命周期修复（未接入 Direct Reader、未修改 Rust/XRB1/TS 协议）：

- **W1/W4 已修复**：引入 `EngineGeneration`（id/key/worker/runtimeDir/alive/disposed/engineRef/pending/disposePromise）；`disposeGeneration()` 同步失效旧代、拒绝 pending、只 `resetSessions(gen.engineRef)`；旧 worker 后续 exit/error 因 generation 已 disposed 直接忽略，不再清空新 session 或发虚假 `engine-crashed`。
- **W2 已修复**：`cleanupRuntimeDir()` 改为异步、只在 `worker.terminate()` resolve 之后执行；`rm` 带重试，失败 fallback `rmSync`，仍失败则 emit `engine-cleanup-failed` 诊断事件，不再静默吞掉。
- **W3 已修复**：`loadWasmEngineWithReason()` 切换 tempDir 前捕获旧 generation 并 `await disposeGeneration(...)`（terminate → cleanup），不再留下孤儿 worker/runtimeDir。
- **W5 已修复**：worker 的 `message/error/exit` listener 从创建 worker 起常驻；用 booted/settled 状态机区分 boot 与 active，不存在 ready 后注册 listener 的窗口；超时后的迟到 ready 因 settled/disposed 被忽略。
- **W6 已修复**：`invoke`/`exportNext` 的 `postMessage` catch 会调用 `disposeGeneration()` 将 engine 标记 dead、拒绝 pending，后续请求返回 `engine.crashed`，不留半死状态。
- **W8 已修复**：清理失败通过 `engine-cleanup-failed` 事件暴露（含 dir/context/message/fallbackMessage）。
- **W7 保留约束**：主线程仍 fail closed；仅 `isMainThread=false`（worker_thread 内）保留进程内 WASI；CI 平台矩阵覆盖 Ubuntu Node 22/24、Windows Node 22、macOS Node 22（`xlsx-wasm-matrix`）。
- **会话淘汰并发修复**：`sessions.ts` 的 `ensureSession` 现在等待 LRU `evict`（close + 临时文件删除）完成后再返回，避免后台淘汰清理与新会话/release/tempDir 清理竞态。

新增回归（`tests/wasm-runtime-safety.test.mjs`）：
- reset → 立即创建新 engine → 新 session 可用；旧 worker 退出不广播 `engine-crashed`、不清新 session；
- tempDir 切换 → 旧 engine 请求拒绝、旧 runtime 目录清理、无孤儿 worker、新实例可 open；
- 既有 fail closed / init-failed / 错误 / cancel / release / 崩溃重建 / 多文件回归保持通过。

全量测试：**193 tests / 192 pass / 1 skipped / 0 fail**。

### 7.2.2 Commit B 完成记录（生产 Direct Reader 模块）

已新增 `packages/xlsx/rust/xlsx-engine/direct_reader.rs`，仍**未接入 `export_relation.rs`、未修改 `build-wasm.mjs` 生产构建**（提交 C 才接入）。

实现要点：

- **共享 XCH2 定义/解析**：`chunks.rs` 暴露 `CHUNK_MAGIC/HEADER_BYTES/DIR_ENTRY_BYTES/FLAG_*` 与 `parse_xch2_header()`、`read_xch2_directory_entry()`；`read_chunk` 改用这些 checked helper，`write_chunk`/`read_chunk` 行为保持兼容；
- **完整校验（不只扫描窗口/选中列）**：
  - 目录中 `[min_column, max_column]` 范围内所有列（含中间未选中列）都解析；
  - 所有单元格（含窗口外）都校验 value/formula/array_ref UTF-8、rich JSON（`Vec<RichRun>`）严格解析、截断、trailing bytes；
  - 列内行号严格递增；目录列号严格递增、offset 非递减且 bounded；所有 offset/len/row/ordinal 转换全部 `checked_*` / `u32::try_from` / `u16::try_from`；
  - 去除 `.expect()` / `.unwrap()` / `debug_assert!` / 静默 `as u32|usize|u16|u64`；
- **所有权消费接口**：`DirectFrame::into_frame_input(self) -> Result<FrameInput, SidecarError>`；当前保留 `Utf8`/`Mixed` 字符串分配转换（C2b 不在此提交）；
- **错误类别**：损坏 chunk 统一返回 `SidecarError::Io`，后续提交 C 映射为 `读取 chunk 失败` → `export.session-lost`，不引入 `bench.*` 码；非法窗口参数返回 `SidecarError::InvalidRequest`；
- **测试 harness**：benchmark crate 仅在 `#[cfg(test)]` 下通过 `#[path]` 只读纳入生产 `direct_reader.rs`（不影响生产构建/分发包），新增 `production_reader_tests.rs`；
- **新增测试**（`tests/direct-reader-production.test.mjs` + `cargo test` 5 项）：
  - 跨 chunk / 非对齐窗口 / 6 列类型 / 选项矩阵（formula/cached/error/style）Direct vs C0 XRB1 逐字节 parity；
  - 随机化差分：10 轮 × 3 组列选区（含未选中中间列）随机稀疏单元格/公式/错误/rich/style，逐字节 parity；
  - 单字节/截断/插入/删除变异差分 1500 次：C0 拒绝（含 C0 panic 分支）时 Direct 必须 `Io` 拒绝，不 panic；
  - C0 拒绝的损坏 XCH2：窗口外 value/formula/array_ref UTF-8、窗口外/未选中中间列 rich JSON、未选中中间列 UTF-8、trailing bytes、truncated payload、invalid directory offset；
  - Direct 更严格的结构化拒绝：重复/非单调行、递减 offset、截断 header/directory、错误 magic、空列请求；全部不 panic；
  - 静态检查：生产文件不含 panic/静默截断原语。

全量测试：**195 tests / 194 pass / 1 skipped / 0 fail**（含 Rust `production_direct_reader` 5 项）。

### 7.3 与 Direct Reader 的交互

- Direct Reader 不跨帧持有文件句柄/缓冲区；每帧 `load_window_direct` 局部 `File`、`data_buf` 在返回前关闭/释放（`direct.rs` L1005–1104）。因此 worker 崩溃/cancel 不会产生 Rust 侧未释放 DirectReader 资源（栈 unwind/drop 同步释放；WASM abort 时整个 worker 内存丢弃）；
- 需保持 `ExportState` 的 `pending` 只在 worker 实例内；worker crash 后旧 `ExportState` 随线程销毁，不能跨 worker 复用；`resetSessions()`/session 隔离问题（W1/W4）会直接影响 Direct Reader 集成后的 reopen/重建可靠性，应在集成前修复。

---

## 8. 测试计划与验收标准

### 8.1 已完成的验证（事实）

- Native edge fixture：6 列类型 × 4 组 `RelationOptions` × `batchRows=3` 非对齐窗口，348 帧 C0/C1/C2 字节一致（`benchmarks/.../rust/src/pipeline.rs` `edge_cells()` L451、`generate_edge_fixture()` L509、`validate_all()` L630）；
- WASM 完整逐字节 parity：numeric/mixed/strings 500K×20 各 245 帧（共 735 帧）C0 vs C2a `Vec<u8>` 逐帧相等；固定 FNV/encodedBytes 仅作低开销回归信号；
- 正式性能：500K×20 warmup 3 + 20 次，随机顺序，`wasmTotalMs` P50：C0/C2a = 1416.5/445.7（numeric）、2066.1/969.5（mixed）、2810.6/1745.5（strings）；
- Worker P0：`wasm-runtime-safety.test.mjs` 4 项（含 generation 隔离 / tempDir 切换 / runtime 目录清理）+ 既有 worker/engine-resilience/host-resilience 测试；
- 生产 Direct Reader（Commit B）：`direct-reader-production.test.mjs` 2 项 + Rust 5 项（边界 parity / 随机化 parity / 损坏类别 / 变异差分 / 非安全布局）；全量 195 tests（194 pass/1 skipped）。

### 8.2 生产集成前必须新增/通过的测试

1. **边界语义 fixture（不只用 500K）**：
   - 空字符串 vs null；
   - 数字/布尔/字符串 Mixed；
   - Unicode/emoji/长字符串；
   - 公式（cached/uncached/empty formula）、错误值、rich text、styleIndex；
   - 稀疏列、空行、跨 chunk 边界、非对齐窗口；
   - 重复/非连续列选择、缺失列、空列；
   - date1904/1900 与 summaryRows 排除、列裁剪、L2 XRL2 缓存往返。
2. **损坏/非法 XCH2 错误 parity**：
   - 截断 header/directory/payload/column/string/number/bool；
   - 非法 UTF-8（value/formula/array_ref/rich JSON）；
   - trailing bytes、invalid value kind、offset 越界/非单调、长度溢出/`u32` 溢出、行乱序；
   - 断言 C0 与 Direct 相同错误 code/类别，且不 panic/abort。
3. **生命周期/状态**：
   - maxBytes 缩行（多帧、单行超限、pending 剩余帧）；
   - cancel 后再 next 终态、cancel/release 幂等、release 后 reopen、错误后重试；
   - worker crash 后 pending export reject、重建后重新 begin/open；
   - `resetWasmEngine()` → 立即新建 engine/open 时旧 worker 退出不得清掉新 session（W1/W4 回归）；
   - 连续多文件导出、session LRU 淘汰。
4. **C2a 与 C0 生产路径对照**：
   - 生产 wasm 中通过内部开关切换 C0/Direct，完整逐帧字节 parity；
   - `build-wasm.mjs` 生产注入 anchors、wasm exports/size/sha 校验、无 benchmark-only 代码进入生产 wasm；
   - 全量既有测试 + 新测试，无临时文件/旧 worker 泄漏。

### 8.3 性能/资源验收

- 生产 Direct Reader 在 numeric/mixed/strings 500K×20 上复测：`wasmTotalMs`、`jsCallWallMs` 均不退化；P50/P90、失败样本、原始样本保留；
- 内存三口径：Rust allocator live/peak、WASM linear memory 高水位/增长次数、JS Buffer/TypedArray 峰值；连续多次导出并 release 后观察回落；
- 不以“线性内存低”替代 allocator/JS 内存结论；
- 禁止按文件大小在 C0/C2a 之间自动切换（无证据支持安全阈值；回滚只用显式内部开关）。

---

## 9. 回滚策略

1. **内部开关（非公开 spec、非按文件大小）**：
   - 集成提交提供构建/配置级 `reader` 开关（例如内部 setting/编译特性），默认走 Direct Reader；回滚时切换为 C0，不改变任何命令面/schema/XRB1 协议；
   - 不自动在 Direct 出错时静默回退 C0（避免同一导出混合两种语义）；错误按既有 `export.*` 语义暴露，由调用方重试/release/重开。
2. **保留 C0 作为测试/benchmark 参考**：
   - benchmark crate 的 C0 实现保留；生产测试中保留 C0 对照（`#[cfg(test)]` 或测试构建），长期不保留生产双路径；
   - 现有 735 帧 parity 与 edge fixture 必须作为 CI 门禁持续运行。
3. **回滚不涉及**：
   - 不改变 XCH2 文件格式（chunk cache 可继续由 C0/旧版本读取）；
   - 不改变 XRB1 协议/TS Decoder/Arrow/DuckDB；
   - 不需要数据迁移或修改用户 XLSX 文件。
4. **回滚验证**：开启 legacy C0 后 numeric/mixed/strings 500K 导出与现有 parity/生命周期测试通过；worker fail-closed 门禁继续生效。

---

## 10. 尚待解决问题与风险等级

| 编号 | 待解决问题 | 等级 | 处理时机 |
| --- | --- | --- | --- |
| R1 | Direct scanner 异常/损坏语义对齐 C0（UTF8/公式/array_ref/rich 校验、checked offset/u32、去 `.expect`、列内行序验证、错误映射/文案） | 已修复（Commit B，待提交 C 接入与生产验收） | 提交 C 把 `SidecarError::Io` 映射 `读取 chunk 失败` → `export.session-lost` 并做生产 wasm 全量 parity |
| R2 | Worker generation/清理竞态（W1/W2/W3/W4/W5/W6/W8） | 已修复（Commit A，W7 平台矩阵保留） | 维持回归门禁 |
| R3 | `MAX_SAFE_INTEGER_F64` 等语义常量共享方式 / `xrb1/relation.rs` 是否做最小 additive 改动 | 低 | 集成评审确认，无需行为修改 |
| R4 | C2a `to_frame_input()` 的 String/Vec/side_records 复制成本（strings 500K 540.9ms） | 已优化（C2b） | DirectFrame 直接编码 XRB1，不再构造 `Vec<Option<String>>`；`maxBytes` 缩行回退 FrameInput；字节 parity 通过 |
| R5 | rich JSON 是否必须严格解析（影响损坏 cache 的错误 parity） | 中（需决策） | 集成评审决定；建议严格校验（rich cell 占比低） |
| R6 | 生产 WASM 内存口径：allocator live bytes / JS Buffer 峰值尚未采集 | 中（不阻塞功能，阻塞内存安全结论） | P2 独立 profiling 专项 |
| R7 | 按列行序不变量依赖 engine writer 输出顺序 | 中（需验证/防御） | 集成前写断言/单测验证 writer；扫描端加防御 |
| R8 | Arrow / DuckDB 下游优化 | 低（独立项目） | P3 单独立项，不与 Direct 集成混提交 |
| R9 | Worker `cancel` 是帧间协作式，不能抢占正在运行的同步帧 | 低（既有行为） | 文档/SKILL/验收明确；不引入新的异步取消架构 |
| R10 | 生产打包体积/wasm 资源变化、构建 anchors 稳定性 | 低 | `verify.mjs`/`pack-wasm` 校验；benchmark overlay 不得进入 dist |

---

## 11. 推荐实施顺序

1. **先修 P0 Worker 生命周期边界（小提交）**：W1/W2/W3/W4（generation 隔离、terminate→cleanup、切换 tempDir 清理、resetSessions 归属），补时序回归测试；不改 C2a/协议。
2. **生产化 Direct Column Reader 模块（不接线或内部开关关闭）**：从 benchmark 提取 `direct_reader.rs`，补齐 R1（损坏校验、checked arithmetic、去 panic、列序验证、错误映射）并加 corrupted-cache/edge fixture 对照测试；验证 `chunks.rs` 其他调用方不变。
3. **最小接入 `export_relation.rs` + `build-wasm.mjs`**：接入 `next_encoded_frame`，保留 maxBytes/cancel/release/TTL/profile；构建生产 wasm（无 bench overlay 代码），跑全量测试与生产路径 C0/C2a 逐帧字节 parity。
4. **正式验收**：500K×20 numeric/mixed/strings 性能/内存/生命周期门禁；完成集成评审。
5. **后续独立专项（不阻塞）**：C2b 已完成；WASM allocator/JS Buffer 内存细分、Arrow/DuckDB 专项仍待做。

---

## 12. B-R5 关闭与 Commit C 实施记录（2026-12-25）

### 12.1 B-R5 真实引擎行序证据与结论

新增真实 XLSX 解析夹具（运行时生成，无二进制夹具）：
- `tests/helpers/row-order-fixture.mjs`：`ordered`（正常/稀疏/行内列乱序/跨 chunk）、`crossChunk`、`outOfOrderRows`（乱序 XML 行）、`duplicateCells`（重复单元格引用）；
- `tests/direct-reader-row-order.test.mjs`：驱动真实引擎 wasm 生成 XCH2 chunk 文件并解析检查。

实测结论（真实引擎 XLSX → XCH2 writer）：
1. **正常 XML 顺序**（含稀疏空行、行内列顺序 B→A、公式、跨 chunk 255/256）：单列内 row 严格递增，跨 chunk 同一列 `max(prev chunk) < min(next chunk)`；
2. **乱序 XML 行**（`row 5, row 2, row 10`）：引擎**不规范化**，chunk 列内保持原顺序（观测列 A rows `[4,1,9]`、列 B `[4,1]`）；
3. **重复单元格引用**：引擎保留两次单元格（观测 rows `[0,0,1]`），C0 语义为 stable sort 后最后一次写入生效；
4. **跨 chunk 乱序行**（row 260 → row 2 → row 300）：引擎索引按 chunk index 切换 flush/覆写同一 `sheet-0-chunk-*.bin`，导致先前 chunk 数据丢失（C0/Direct 之前就存在，属于引擎索引写入行为，Reader 无法恢复）。

因此选择 **方案 C（Direct Reader 内部兼容处理）**，不修改 `write_chunk` 排序（避免写入/索引成本与行为变化）：
- **快速路径**：保持严格列内递增检查与零 sort Direct 扫描；正常 500K 数据 `compatFallback=false`；
- **兼容慢路径**：仅在发现列内行号非递增（乱序行/重复行）时，对当前窗口重新执行同一套 Direct XCH2 解析/校验（不调用 C0 `read_chunk`、不是错误回退），按 C0 的 chunk 规则（目录范围项 >1 时 stable sort `(row,column)`；单列范围保持输入顺序）组装 `SourceCell` 并交给语义层 `build_relation_input`；保证值与 side record 顺序都与 C0 同形；
- 补充 Rust 差分：`production_direct_reader_compat_matches_c0_for_unsorted_and_duplicate_rows` 覆盖多列/单列目录、重复值/错误/公式/style、跨 chunk 重叠；
- 真实引擎夹具 `outOfOrderRows`/`duplicateCells` 在真实生产 Direct wasm 上输出正确值与公式 side record。

### 12.2 Commit C 代码改动

| 文件 | 改动 |
| --- | --- |
| `rust/xlsx-engine/direct_reader.rs` | `load_window_frame` / `load_window_frame_profiled` 生产入口；快速 Direct 扫描 + B-R5 兼容慢路径；阶段计时 `DirectProfile`；共享 XCH2 校验；无 panic 原语 |
| `rust/xlsx-engine/export_relation.rs` | 抽出 `window_chunk_paths`（C0/Direct 共用索引/锁/chunk 路径解析）；`#[cfg(feature="direct-reader")]` 仅替换帧读取/构建入口；`SidecarError::Io` → `读取 chunk 失败` → `export.session-lost`，`InvalidRequest` → `export.invalid-request`；release profile 追加 `direct` 阶段（旧 `loadMs/relationMs/encodeMs` 保留）；状态机/pending/maxBytes/cancel/release/TTL 未改 |
| `rust/xlsx-engine/chunks.rs` | Phase 2 C0 回滚路径加固：checked offset/len/cursor、checked_sub；正常输入行为与错误文案保持兼容 |
| `scripts/build-wasm.mjs` | 默认注入 `direct_reader.rs` + `mod direct_reader;` 锚点 + Cargo `direct-reader` feature；`--legacy-reader` 构建 C0 回滚产物；`--alloc-profile` 仅注入 profiling-only allocator 计数 overlay |
| `rust/xlsx-engine/...` 之外 | 新增/更新测试与验收脚本；生产导出 ABI、XRB1、TS Decoder、Arrow、DuckDB 均未改 |

构建级回滚开关（内部、非公开 spec、非按文件大小、不自动错误回退）：
```bash
# 默认 Direct 生产构建
node packages/xlsx/scripts/build-wasm.mjs
# C0 回滚构建（输出到指定路径，不覆盖 dist）
node packages/xlsx/scripts/build-wasm.mjs --legacy-reader --out .tmp/xlsx-engine-legacy.wasm
```

### 12.3 构建门禁与回滚验证

| 产物 | reader/features | 大小/gzip | sha256 | exports |
| --- | --- | --- | --- | --- |
| `dist/xlsx-engine.wasm`（生产 Direct） | `direct` / `single-thread,direct-reader` | 7,561,328 B（7.21 MiB）/ 2.30 MiB | `3befa48e3c2d2660dc1859283e459928d8781148a146b8db5e8887ac07dba024` | 9 个既有 ABI exports，无 bench-only/alloc-probe exports |
| `.tmp/xlsx-engine-legacy.wasm`（回滚 C0） | `legacy-c0` / `single-thread` | 7,491,623 B（7.14 MiB）/ 2.28 MiB | `76ec6b26decd61b3c7371a559b787aedc78517ae92bcfc1644b85f5a075cf90f` | 9 个既有 ABI exports |
| `.tmp/xlsx-engine-direct-alloc.wasm`（仅内存验收） | `direct` / + alloc counting overlay | 7.61 MiB raw / 2.33 MiB gzip | `d2205d9723ebfed8…` | 既有 ABI + `xlsx_alloc_*` / `xlsx_free_count`（不进 dist） |

- `wasm.lock.json` 重锚到 Direct 产物 sha/size/features；`node packages/xlsx/scripts/verify.mjs` 全部通过；
- 回滚路径验证：用 legacy wasm 替换 dist 临时跑 `export-relation-real` / `export-relation-direct` / `direct-reader-row-order` / `export-relation-worker` 共 10/10 通过后恢复 Direct 产物；
- 损坏 XCH2 错误映射测试 `tests/export-relation-direct.test.mjs`：真实 chunk 字符串破坏后 `xlsx_export_next` 返回 0n，`last_error` 为 `export.session-lost` + `读取 chunk 失败`，无 `bench.*`。

### 12.4 语义门禁

1. **生产 wasm 完整逐帧字节 parity（legacy C0 vs Direct，worker 流式传输逐帧 `Buffer.equals`）**：
   - numeric：245 帧 / 80,486,165 bytes / allEqual=true
   - mixed：245 帧 / 202,220,995 bytes / allEqual=true
   - strings：245 帧 / 266,527,856 bytes / allEqual=true
   - 合计 **735 帧完整字节相等**（结果见 `results/production-parity-500k-*.json`）；
2. Rust `production_direct_reader`：6 项测试通过（边界/随机化 parity、损坏、变异、兼容行序、非安全布局）；
3. B-R5 真实引擎测试 2 项通过；生产损坏映射测试 1 项通过；
4. 全量测试：**198 tests / 197 pass / 1 skipped / 0 fail**（含既有 maxBytes/pending/cancel/release/reopen/worker generation 生命周期）。

### 12.5 性能门禁（500K×20，warmup 3 + formal 20，随机顺序，seed 20261225）

结果文件：`results/production-bench-500k-{numeric,mixed,strings}-20runs.json`；所有轮次 failures=0，frames=245，各变体运行字节数一致。

| 数据集 | 变体 | wasm P50 / P95 (ms) | JS 端到端 P50 / P95 (ms) | wasm 节省 | JS 节省 |
| --- | --- | --- | --- | --- | --- |
| numeric | C0 | 1341.850 / 1679.310 | 1400.177 / 1746.195 | — | — |
| numeric | Direct | 429.528 / 669.933 | 458.922 / 746.980 | **67.99%** | **67.22%** |
| mixed | C0 | 2299.979 / 3385.436 | 2364.532 / 3457.582 | — | — |
| mixed | Direct | 1176.997 / 1844.716 | 1242.131 / 1912.763 | **48.83%** | **47.47%** |
| strings | C0 | 3612.743 / 3899.135 | 3679.268 / 4015.744 | — | — |
| strings | Direct | 2337.824 / 2908.056 | 2402.484 / 3032.836 | **35.29%** | **34.70%** |

Direct 阶段耗时 P50（ms，来自 release profile；`scanMs` 为流式解析+完整校验+列构建，校验与构建不可无额外遍历地拆分）：

| 数据集 | chunkIo | scan（含完整校验+构建） | 其中 richJson | sideSort | convert | encode | load 合计 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| numeric | 212.683 | 122.931 | 0 | 0.139 | 25.966 | 26.937 | 368.243 |
| mixed | 267.555 | 276.727 | 0 | 8.705 | 180.291 | 121.211 | 754.477 |
| strings | 338.544 | 679.848 | 0 | 0.167 | 480.433 | 165.652 | 1512.949 |

标注：`wasmTotalMs` 为 worker 内逐帧 `xlsx_export_next`（含 copyOut/free）累计；`jsCallWallMs` 为逐帧 worker IPC 端到端（生产调帧边界，不含 hash/解码/Arrow/DuckDB）；legacy C0 的 `relationMs` 仍单独计为 `build_relation_input`。生产完整校验/转换比旧 PoC C2a 单次 wasm 基准更高（mixed 969.5→1177.0ms、strings 1745.5→2337.8ms），未为追平 PoC 数字削减校验。

**Rich JSON 校验开销量化**：新增真实 rich fixture（100K×20，列 0 每行 2-run rich text = 100,000 rich cells；`results/production-memory-100k-rich.json`）：Direct P50 `richJsonMs=88.211ms`（约 0.88µs/rich cell；线性外推 500K rich cells ≈ 0.44s）；同次 `scanMs=160.745ms`、`convertMs=35.344ms`、`chunkIoMs=55.795ms`。

### 12.6 内存门禁（三套指标分开）

结果文件：`results/production-memory-500k-{numeric,mixed,strings}-20runs.json`（Direct alloc-profile 构建，20 次）；JS 峰值为单 worker 进程采样。

| 数据集 | WASM linear 高水位（run/session） | Rust allocator 峰值 | Rust live after export / release | 单轮累计 allocation | JS arrayBuffers / heap / RSS 峰值 |
| --- | --- | --- | --- | --- | --- |
| numeric | 5.00 MiB | 2.25 MiB | 390,035 / 389,867 B | 568 MiB / 55,617 次 | 7.62 / 5.55 / 143.07 MiB |
| mixed | 22.38 MiB | 14.14 MiB | 10,076,635 / 10,076,467 B | 1.36 GiB / 5,373,003 次 | 7.62 / 5.23 / 160.49 MiB |
| strings | 9.13 MiB | 5.57 MiB | 390,036 / 389,868 B | 1.57 GiB / 19,599,254 次 | 7.62 / 5.19 / 145.89 MiB |

口径说明：
- WASM linear 高水位是 `memory.buffer.byteLength` 观测值，不是 allocator live bytes；
- Rust allocator 来自 **profiling-only** `--alloc-profile` 构建的 `#[global_allocator]` 计数（不改生产 dist）；`live` 在 release 后回落，峰值包含 Direct 当前窗口缓冲/字符串池/FrameInput/anchor 临时分配；
- JS 峰值是 `process.memoryUsage()` 的 `arrayBuffers/external/heapUsed/rss`，不是 Rust allocator live；`external` 含 WASM/worker 资源，不可与 linear/allocator 混用。

### 12.7 未解决风险 / 说明

1. **跨 chunk 乱序 XML 行**（非正常 XML 顺序）：引擎索引会按 chunk 覆写导致早期 chunk 丢失；属于索引写入既有行为，Direct Reader 无法恢复，不纳入本次修复；
2. **validation 与 scan 的时间拆分**：流式 `walk_column` 将解析/校验/列构建交织以避免二次遍历，`scanMs` 包含完整校验；仅 rich JSON 单独计时；未为拆分而增加生产额外遍历；
3. **长同步 worker export 循环**：验收脚本最初尝试在单条 worker 消息内跑完全部帧，在混合 500K 上触发 Node v22 Windows WASI SIGSEGV（legacy C0 同样复现）；生产路径是逐帧 `export_next` worker IPC，验收脚本已改为严格逐帧路径；后续基准/宿主切不可将全量导出塞进单条同步 worker 消息；
4. **W7 平台矩阵**与 **C2b 字符串转换优化**已完成；WASM allocator live/peak、Arrow/DuckDB 优化仍为后续独立项；
5. `--alloc-profile` 仅用于内存度量，不改变生产产物；生产 dist 不含任何 allocator probe / benchmark-only 代码。

### 12.8 C2b：DirectFrame 直接编码 XRB1（不构造 `Vec<Option<String>>`）

- **实现**：`direct_reader::encode_direct_frame` 直接按 XRB1 v1 布局编码 Direct Column Buffers（offsets/data、mixed kinds/slots/bitmap/offsets/data），`export_relation` 快路径直接消费 `DirectFrame`；`maxBytes` 缩行与乱序兼容路径回退既有 `FrameInput` 逻辑；未改 XRB1 协议/TS Decoder/生产校验。
- **字节 parity**：新增 Rust 测试 `production_direct_reader_c2b_encoder_matches_xrb1_bytes`（6 列类型/选项矩阵/空窗口/跨 chunk），并与 legacy C0 生产 wasm 逐帧比对：
  - numeric 245 帧 / 80,486,165 B / allEqual=true
  - mixed 245 帧 / 202,220,995 B / allEqual=true
  - strings 245 帧 / 266,527,856 B / allEqual=true
- **实测（500K×20，同一脚本随机顺序；C2b wasm 为候选构建，对比 legacy C0）**：
  - numeric (5 runs): Direct P50 **375.398ms**（此前 429.528ms），C0 P50 1272.166ms，wasm 节省 70.49%
  - mixed (5 runs): Direct P50 **705.777ms**（此前 1176.997ms），C0 P50 2283.743ms，wasm 节省 69.10%
  - strings (10 runs): Direct P50 **1275.217ms**（此前 2337.824ms，-45.5%），C0 P50 4065.779ms，wasm 节省 68.64%
  - strings `convertMs` 从 480.433ms → **0**；linear memory run high-water 11,468,800 → **7,143,424 B**；
- **C2b 内存二次优化**：`encode_direct_frame` 改为先规划布局、一次性分配骨架帧后直接从 DirectFrame 写入（offsets/values/strings/mixed buffers 不再创建列级临时 Vec）；同一字符串 500K×20 对比：Direct P50 970.078ms → **918.538ms（-5.3%）**，`encodeMs` P50 32.507ms，WASM linear high-water 7,143,424 → **6,750,208 B**；逐帧字节 parity 保持 allEqual=true。
- **wasm 锚定**：`wasm.lock.json` 更新为最终 C2b 产物（7,574,509 B / sha256 `e1ea298249c73e52…`）；rollback 仍走 `build-wasm.mjs --legacy-reader`。

### 12.9 C2b 端到端验证与内存分层归因

**端到端基准（Route B，numeric 500K×20，同一 fixture，`benchmark-analysis-route-b.mjs --wasm`；结果见 `results/e2e-route-b-*-500k-numeric.json`）**

| 变体 | wasm sha256 | cold total / firstNext (ms) | hot total / next (ms) | decode (ms) | Arrow (ms) | DuckDB insert (ms) | hot profile load / convert / encode (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C0 legacy | `76ec6b26decd` | 22579.8 / 17350.2 | 6057.1 / 1669.1 | 109.1 | 956.4 | 3320.5 | 1298.3 / 165.2 / 31.8 |
| C2a Direct | `3befa48e3c2d` | 21864.7 / 17870.6 | 5025.8 / 647.7 | 109.3 | 936.9 | 3330.1 | 480.8 / 34.0 / 38.0 |
| C2b Direct | `e1ea298249c7` | **19876.6 / 16069.0** | **4961.7 / 603.3** | 106.2 | 966.0 | 3284.4 | **475.9 / 0 / 8.6** |

结论：
- C2b 的收益已传递到完整链路：hot end-to-end 6057.1 → 4961.7ms（-18.1%），其中导出 next 647.7→603.3ms（C2a→C2b -6.9%）；cold 也下降 ~2.7s（首次索引波动存在）。
- 下游 decode / Arrow / DuckDB insert 基本不变；C2b 后 hot 导出链路中 Arrow(966ms)+insert(3284ms) 已占 ~86%，编码器不再是瓶颈，不再继续微调 XRB1 编码。

**内存分层（`--alloc-profile` 独立构建，无 allocator 逻辑进入生产 dist；结果见 `results/production-memory-c2b-500k-*.json`）**

| 数据集 | Rust allocator 峰值 | 单轮累计分配 | 分配次数 | WASM linear 高水位 | JS arrayBuffers 峰值 | JS heap | 进程峰值 RSS |
| --- | --- | --- | --- | --- | --- | --- | --- |
| numeric | 2.25 → **1.01 MiB** | 568 → **177 MiB** | 55,617 → **25,479** | 5.00 → **4.06 MiB** | 7.62 → 7.64 MB | 5.55 → 5.57 MB | 143.07 → 146.71 MB |
| mixed | 14.14 → **11.38 MiB** | 1394 → **478 MiB** | 5,373,003 → **153,655** | 22.38 → **20.44 MiB** | 7.62 → 7.64 MB | 5.23 → 5.18 MB | 160.49 → 162.50 MB |
| strings | 5.57 → **2.88 MiB** | 1608 → **638 MiB** | 19,599,254 → **84,779（-99.6%）** | 9.13 → **6.44 MiB** | 7.62 → 7.64 MB | 5.19 → 4.39 MB | 145.89 → 140.47 MB |

结论：
- Rust 侧峰值/累计分配/分配次数显著下降，且 live-after-release 保持一致（~389KB），说明减少的是瞬时中间对象而非泄漏；
- JS Buffer/ArrayBuffer、heap 基本不变，未出现“Rust 省下、JS copyOut/Arrow 吃掉”的转移；copyOut/free 目前不是主要峰值来源，暂不改造；
- WASM linear 与 Rust allocator 下降明显，但进程峰值 RSS 基本不降（波动/噪声内），说明 RSS 主要由 Electron/Node worker/DuckDB 等底座占用主导；不能用 linear 数字替代 RSS 结论；
- 内存细分已验证 C2b 收益；Direct Reader 编码路径到此冻结，后续转向分析引擎整体与下游 Arrow/DuckDB/查询链路优化。
