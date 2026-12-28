# XLSX Arrow / DuckDB 下游性能实验报告（T1 / T2 / T3）

状态：实验完成，生产链路未改动，C2b Direct Reader / XRB1 协议冻结；插件版本保持 `0.3.18`，`wasm.lock.json` 未变。
实验代码位于 `packages/xlsx/benchmarks/xlsx-materialization/downstream/`，CLI 位于
`packages/xlsx/benchmarks/xlsx-materialization/scripts/run-downstream-benchmark.mjs`；
原始 JSON 位于 `packages/xlsx/benchmarks/xlsx-materialization/results/downstream-*.json`。

## 0. 实验口径与环境

- 数据集：benchmark 自生成确定性 XRB1 frames（`tests/helpers/xrb1-encoder.mjs` + 生产 Decoder），不依赖 WASM / XLSX 文件；每数据集固定 100,000 行 × 20 列，XRB1 帧大小固定 2048 行（生产默认不改）。
- 类型：
  - `numeric`：20 × Float64；
  - `mixed`：Int64/Float64/Utf8/Bool/Mixed（含 error side record）；
  - `strings`：20 × Utf8（null/空串/Unicode/长文本/重复串）；
  - `types`：Float64/Int64/Bool/Null/Utf8/Mixed（含纯型 Mixed 与异质 Mixed）；
  - 专项正确性夹具另含空串/null、Unicode/emoji、长字符串、重复串、Int64 极值、bool 跨字节位图、Mixed 全部 kind。
- 每个 Variant：warmup 3 + formal 10，P50/P95 与 10 轮原始样本均写入 JSON；执行顺序、GC 状态、冷/热状态记录在每个 JSON 的 `run` / `extra` 中。
- 环境：Node `v22.23.2`，Windows x64，8 CPU，Apache Arrow `17.0.0`，`@duckdb/duckdb-wasm` `1.32.0`（DuckDB `v1.4.3` MVP），`--expose-gc`。
- 本阶段未使用 C2b WASM 产物；JSON 中 `environment.wasm` 明确标记 `status: "not-used"`（不填 0）。
- 无法采集字段按 `status: "unavailable"` 或 `not-applicable` 记录：例如 DuckDB worker 内部 `ipcReadMs` 无法从 `insertArrowFromIPCStream` 单绑定中拆分；T3 `EXPLAIN ANALYZE` 仅作为 SQL 执行时间探针。

复现命令：

```bash
node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/run-downstream-benchmark.mjs \
  --suite all --rows 100000 --cols 20 --batch-rows 2048 --warmup 3 --runs 10 \
  --datasets numeric,mixed,strings,types --merge-datasets numeric \
  --t2-datasets numeric --t3-datasets numeric \
  --chunk-rows 10000,25000,50000,100000 --transaction-chunk-rows 25000,50000
```

## 1. T1：Arrow 构建 / IPC 编码 / 直接构造

### 1.1 拆分计时（`arrowBuildMs` / `arrowIpcEncodeMs` / `arrowTotalMs`，单位 ms，P50）

| Dataset | Variant | arrowBuild p50 | IPC encode p50 | total p50 | total p95 | 正确性门禁 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| numeric | baseline | 192.290 | 23.969 | 217.072 | 252.003 | pass（self + IPC roundtrip） |
| numeric | numericDirect | **25.145** | 29.042 | **51.989** | 77.987 | pass |
| mixed | baseline | 933.619 | 27.498 | 962.341 | 1097.430 | pass |
| mixed | numericDirect | 673.529 | 25.521 | 697.379 | 739.048 | pass |
| mixed | utf8Direct | 405.908 | 26.080 | 430.959 | 472.188 | pass |
| mixed | directAll | **155.549** | 28.984 | **184.652** | 204.848 | pass |
| strings | baseline | 2087.489 | 38.638 | 2126.729 | 2203.855 | pass |
| strings | utf8Direct | **22.083** | 53.174 | **75.257** | 91.598 | pass |
| strings | utf8LargeDirect | 71.046 | 50.373 | 123.961 | 158.583 | pass |
| types | baseline | 735.621 | 25.646 | 760.948 | 870.252 | pass |
| types | numericDirect | 508.622 | 24.173 | 532.308 | 551.442 | pass |
| types | utf8Direct | 458.990 | 25.306 | 484.842 | 577.304 | pass |
| types | directAll | **155.437** | 27.088 | **185.952** | 219.518 | pass |

主要观察：

- **Numeric/Null/Bool/Int64 直构**：arrowBuild P50 从 192ms 降到 25ms（-86.9%），总耗时 217ms → 52ms（-76.1%）。`Float64Array` / `BigInt64Array` 的底层 ArrayBuffer 与 Arrow Vector 共享（`valuesShared=true`、`validityShared=true`）；Null 列直接构造 Null Vector，不创建 `Array(n).fill(null)`。
- **Mixed/Types**：单独 `numericDirect` 在 mixed 上只快约 27.5%，因为 Utf8 与异质 Mixed 列逐列回退到生产 `columnarBatchToArrowTable` 会重复建 Table；`directAll`（numeric direct + raw Utf8 + raw Bool + Mixed 回退）降到 184.65ms（-80.8%）。异质 Mixed 仍保留生产字符串化实现，语义完全一致；纯型 Mixed（如纯 Float64）走直构。
- **Utf8 原始 Buffer 直构**：strings 的 arrowBuild 从 2087ms 降到 22ms（-98.9%），总耗时 2126.7ms → 75.3ms（-96.5%）。`offsets`、UTF-8 `data`、`validity` 的底层 ArrayBuffer 均与 XRB1 frame 共享（`offsetsShared/valuesShared/validityShared=true`），null 与空字符串保持区分，Unicode/长串/重复串/rowFilter 过滤路径均通过字节级 parity。
- **LargeUtf8**：逻辑值与 UTF-8 bytes 等价，但必须构造 `BigInt64Array` offsets（复制），IPC 字节从 53.3MB 增至 61.3MB（+15%），总耗时 124.0ms，慢于 Utf8 直构（75.3ms），但相对 baseline 仍 -94.2%。建议仅在 XRB1 offsets 超过 Int32 上限时作为溢出回退，不默认替换 Utf8。
- **Bool**：生产 Decoder 把 bool bitmap 展开为 `Uint8Array(0/1)`，从 decoded 路径直构仍需重新 pack（不是零拷贝）；从 XRB1 raw frame 直构可直接共享原始 bitmap（`directAll` 中已验证 `valuesShared=true`）。
- **重要边界**：`tableToIPC` 始终把 Vector buffer 复制到新的 IPC buffer（完整 payload 复制）；上述“共享”只针对 IPC 之前的 Arrow Vector 构造。strings 直构后 IPC encode（~53ms）反而成为新的最大阶段，证明后续若继续优化需要单独审视 IPC 编码/Arrow stream writer，而不是继续改 XRB1 编码器。
- **内存观察（T1）**：strings direct 的进程 RSS / `arrayBuffers` 峰值没有下降（实测 330MB / 102MB vs baseline 291MB / 77MB），原因是实验循环更快、IPC 序列化仍有完整 buffer 复制与 GC 节奏差异；JS heap 略降（104.5MB vs 117.2MB）。当前数据不支持“Arrow 直构会降低进程峰值 RSS”的结论，需按对象生命周期与阶段内存继续观察。
- **额外潜在收益未计入 T1**：生产 strings 在 `decodeXrb1Frame` 中会把每个字符串解码成 JS String（本次 fixture 构建阶段实测 decode 约 1010ms），raw Utf8 直构若接入生产 Decoder，可进一步跳过每 cell 的 `TextDecoder` + JS String 分配；该收益尚未计入上表 Arrow 阶段。

### 1.2 T1.4 Table 合并实验（numeric，100K×20，单位 ms，P50）

| 策略 / chunkRows | chunks | actualChunkRows | groupMs | mergeMs | arrowBuildMs | ipcEncodeMs | totalMs | P95 total | sharedPayloadBuffers |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 当前逐 2048 批（baseline） | 49 | 2048 × 48 + 1696 | - | - | 192.290 | 23.969 | 217.072 | 252.003 | - |
| existing 10K | 10 | 10240 × 9 + 7840 | 1.037 | - | n/a（复用已有） | 15.289 | **16.263** | 25.992 | **true** |
| existing 25K | 4 | 26624 × 3 + 20128 | 1.305 | - | n/a | 29.137 | 32.194 | 56.379 | true |
| existing 50K | 2 | 51200 + 48800 | 0.826 | - | n/a | 16.814 | **17.699** | 23.104 | true |
| existing 100K | 1 | 100000 | 0.781 | - | n/a | 17.622 | **18.511** | 28.324 | true |
| rebuild 10K | 10 | 10240 × 9 + 7840 | - | 17.431 | 160.332 | 13.296 | 190.071 | 311.085 | false |
| rebuild 25K | 4 | 26624 × 3 + 20128 | - | 15.482 | 138.055 | 9.779 | 161.852 | 207.914 | false |
| rebuild 50K | 2 | 51200 + 48800 | - | 14.613 | 149.731 | 8.904 | 176.749 | 219.239 | false |
| rebuild 100K | 1 | 100000 | - | 16.307 | 166.592 | 8.301 | 194.824 | 263.938 | false |

结论：

- **合并已有 RecordBatch**（`new arrow.Table(schema, existingRecordBatches)`）是真正的零拷贝：共享所有 payload buffer，groupMs < 1.4ms；把 49 个 IPC 合成 1~10 个 IPC 后，IPC 编码从 23.97ms 降到 15.3~17.6ms，且 IPC 字节略降（16.354MB → 16.304MB；因为 schema 重复减少）。
- **从 ColumnarBatch 重建大表**会把 decoded 列重新复制一遍，merge + build + IPC 合计 ~162~195ms，基本抵消 chunk 带来的 IPC 收益；因此生产若做 chunk，必须基于已有 Arrow RecordBatch 合并/流式写 IPC，而不是把 decoded ColumnarBatch 再拼成大表。
- existing 25K 的 IPC encode 29.1ms / P95 56.4ms 是明显离群/波动（其他 chunk 15~18ms），不足以证明 25K 是性能拐点；选择 chunk 时应结合 T2 的 Insert 结果和内存预算，而不是仅看 IPC 编码。
- XRB1 帧大小（2048）与 DuckDB Insert chunk（10K/25K/50K/100K）完全独立；本实验没有改 XRB1 默认 batchRows。

## 2. T2：DuckDB Insert 专项

固定同一份 100K×20 numeric 的 prebuilt Arrow RecordBatches；每个 formal run 重新 `tableToIPC` + insert（IPC buffer 按 transfer 语义每次新建，不能复用/读取已 detach 的 buffer）。Arrow baseline build 单独测量（不混入 insert 计时）：
**T2 进程内 arrowBuild P50 = 332.803ms，P95 = 383.884ms**（与 T1 的 192ms 有进程/GC/顺序差异；所有 T2 结论基于同进程相对比较）。

### 2.1 Insert 变体（单位 ms，P50/P95）

| Variant | IPC chunks | prep: group p50 | prep: IPC encode p50 | drop p50 | begin/commit p50 | insert p50 | totalInsert p50 | totalInsert p95 | totalPipeline p50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| current-2048 | 49 | n/a | 30.283 | 9.894 | n/a | 406.011 | 413.598 | 497.638 | 441.860 |
| chunk-10000 | 10 | 1.170 | 23.184 | 3.260 | n/a | 219.900 | 222.293 | 261.043 | 244.504 |
| chunk-25000 | 4 | 0.697 | 20.725 | 3.523 | n/a | 143.357 | 147.048 | 176.235 | 168.525 |
| chunk-50000 | 2 | 0.573 | 18.411 | 3.682 | n/a | 117.542 | 123.305 | 146.799 | 141.256 |
| chunk-100000 | 1 | 0.588 | 21.744 | 3.781 | n/a | **100.604** | **103.895** | 120.889 | 125.255 |
| chunk-25000-tx | 4 | 0.664 | 22.077 | 2.259 | 3.880 / 1.759 | 107.619 | 117.918 | 132.499 | 140.699 |
| chunk-50000-tx | 2 | 0.635 | 19.730 | 2.691 | 2.880 / 1.574 | **90.375** | **96.823** | **110.368** | **119.663** |
| chunk-50000-no-drop-fresh | 2 | 0.751 | 21.051 | 0 | n/a | 130.453 | 130.453 | 154.453 | 151.337 |

注：`groupMs` 在 `current-2048` 为 `not-applicable`；其余精确 P50 已列出（0.573~1.170ms）。

结论：

- **批大小是当前 DuckDB Insert 的主导变量**：从每 2048 行 49 次 insert（406.0ms）变为每 100K 行 1 次 insert（100.6ms），insert 时间 **-75.2%**，totalInsert **-74.9%**，含 IPC 构建的 totalPipeline 从 441.9ms 降到 125.3ms（**-71.7%**）。chunk 10K 也已有显著收益（-46.3%），说明固定 RPC/每批解析开销确实存在。
- **事务的影响**：显式 `BEGIN/COMMIT` 的 begin+commit 约 4.5~6.2ms；`chunk-50000-tx` 的 totalInsert（96.8ms）低于非事务 `chunk-50000`（123.3ms），但样本有顺序/缓存/GC 波动，且 `chunk-25000-tx`（117.9ms）与非事务 `chunk-25000`（147.0ms）方向一致，支持“单事务减少多次隐式提交开销”的假设；但生产引入事务的首要理由是**原子性**，不是速度。
- **表准备路径**：`dropTable` p50 约 2~4ms（current 变体首次 9.9ms 为异常值/冷态）；`no-drop-fresh` 没有带来稳定收益（130.5ms vs 123.3ms），不值得为省 drop RPC 引入额外表名管理。
- **IPC 读取拆分限制**：DuckDB-Wasm 1.32.0 只暴露 `insertArrowFromIPCStream` 一个 worker binding，无法在 worker 内直接拆分 IPC parse 与 DuckDB table insert。JSON 中记录了：
  - `ipcReadProxyMs`（主线程 `arrow.tableFromIPC` 代理，约 12~23ms/chunk 集合，不是 DuckDB-Wasm 内部值）；
  - `duckdbWorkerIpcReadMs: {status: "unavailable", reason: ...}`；
  - `workerRoundtripBaselineMs`（`db.ping()` P50 约 0.09ms 在 T3 记录/同量级）用于参考 worker RPC 基线。
- **内存**：各变体峰值 RSS 约 540~631MB（current 540MB，chunk-100000 631MB，其余约 602~631MB；进程级包含 fixture、Arrow tables、IPC、DuckDB worker）；DuckDB worker heap peak 约 66~74MB；fixture retained data 估算 15.5MB。**Chunk 100K 没有降低峰值 RSS，反而在本次采样中最高**；生产实现应使用**按行 + 按字节双上限**的 chunk（例如 25K~50K 行或 IPC ~8~16MB 内），不能声称 chunk 一定降低 RSS。
- **正确性**：所有 T2 insert 变体均通过 schema、行数（100,000）、SQL 聚合统计语义 parity 检查；统一类型语义测试（500×20 types fixture）验证了 null/空串、Int64 极值、Unicode/长串、Mixed 语义；额外 temporal probe 验证 Arrow `Timestamp<MILLISECOND>` 与 `Date32<DAY>` 经 DuckDB-Wasm 导入后值保持（当前 XRB1 Arrow adapter 尚无 temporal 类型，属于 DuckDB 导入能力探针）。

### 2.2 事务 / 失败语义（硬门禁实验结果）

结果文件：`results/downstream-t2-transaction-semantics.json`，全部核心门禁通过：

| 场景 | 结果 | 说明 |
| --- | --- | --- |
| 中途失败回滚 | pass | 旧表在 `BEGIN; DROP; insert good; insert bad` 后 `ROLLBACK` 恢复（oldRowsBefore=1, oldRowsAfter=1） |
| 失败后同连接写路径 | **发现风险** | `_setThrew` 异常路径后同一 connection 无法再次 insert（`connectionWritableAfterRollback=false`）；需新 connection 或重建 worker |
| 事务提交成功替换 | pass | 100,000 行完整提交 |
| 事务中旧表可见性 | pass | 第二 connection 在未提交事务期间仍看到旧快照；回滚后旧表可读 |
| 无事务中途失败 | pass（风险确认） | 留下 4,096 行部分表；同一 connection 查询也异常，但新建 connection 可读到 partial 数据 |
| 同名表重复注册 | pass | 事务 drop+recreate，第二次注册行数=50,000，不追加到第一次 100,000 |
| 并发同名注册 | pass（串行化） | 朴素并发事务：1 成功 1 失败；JS 串行化 mutex：2 成功、最终为后注册结果；不同表名并发：2 成功 |
| Worker 超时/崩溃恢复 | pass | 未提交事务随 worker 丢失，新引擎健康但原内存 DB 丢失，必须重建/重载 |
| 直接 Arrow 数据源 | 不支持 | `registerFileBuffer` + `read_arrow()` 失败；`insertArrowTable` 内部仍 `tableToIPC`，且在本 harness 中走 bundled Arrow 路径触发异常，不可当作无 IPC 直通 |

**生产原子性建议**：任何 Arrow insert 失败后必须 fail closed；回滚后可尝试在同一 `AsyncDuckDB` 上关闭旧 connection 并重建 connection（实验证明新 connection 仍可读写且保留旧表），若重建失败或 worker 已超时/崩溃则终止引擎并在下次查询重建/重载。并发注册必须要有 per-engine 串行化或独立 staging + 事务原子 swap，不能依赖单 connection 的并发 `BEGIN`。

## 3. T3：查询套件（固定已物化 numeric 100K×20）

口径：

- 固定一份已物化 Relation（`orders`，100K×20）与 `dim` 表；导入/IPC 构建/物化时间全部排除在 query timing 外。
- **cold**：每轮新建 DuckDB engine + 重新 materialize 固定 IPC + 建 dim，然后在同一 fresh engine 上按确定性随机顺序执行 6 条查询各一次（每个 query 10 个 formal cold 样本；3 轮 warmup engine + 10 轮 formal engine）。
- **hot**：单个已物化 engine，每个 query warmup 3 + formal 10。
- 计时链路：`workerQueryIpcMs` = `bindings.runQuery` roundtrip（DuckDB 执行 + worker Arrow IPC 编码 + buffer transfer）；`arrowResultParseMs` = JS `RecordBatchReader + new Table`；`toArrayMs` / `toJsonMs` / `normalizeValueMs` / `jsonStringifyMs` / `jsonByteLengthMs` 分开计时；`workerRoundtripBaselineMs` 为 `db.ping()` P50 = 0.086ms。
- `duckdbSqlExecutionMs` 来自 hot 状态下独立 `EXPLAIN ANALYZE` 的 `Total Time`（3 次探针中位数）；它包含 profiling 开销且不等于 worker roundtrip，仅作执行时间参考；`arrowResultReturnMs` 派生字段（worker - SQL）在部分 query 上被 0 截断，JSON 保留原始各阶段，不做过度推断。

| Query | cold worker p50 | cold E2E p50 | hot worker p50 (P95) | hot E2E p50 (P95) | SQL EXPLAIN p50* | Arrow parse p50 | JS materialize p50 | JSON p50 | rows / bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| summary | 30.207 | 31.287 | 20.909 (34.444) | 22.038 (35.330) | 23.2 | 0.762 | 0.048 | 0.014 | 1 / 114 |
| group100 | 41.776 | 45.281 | 23.635 (32.715) | 25.696 (36.241) | 22.4 | 0.739 | 1.193 | 0.344 | 200 / 13,146 |
| topN | 58.579 | 59.638 | 34.412 (50.231) | 35.400 (51.273) | 36.9 | 0.798 | 0.095 | 0.022 | 20 / 640 |
| quantile | 19.381 | 20.204 | 10.662 (13.519) | 11.464 (14.333) | 9.3 | 0.703 | 0.034 | 0.010 | 1 / 50 |
| window | 57.656 | 58.975 | 25.283 (33.186) | 26.484 (34.529) | 34.6 | 0.731 | 0.387 | 0.085 | 100 / 5,810 |
| joinDim | 121.890 | 123.102 | 76.274 (98.383) | 77.103 (99.271) | 83.1 | 0.704 | 0.074 | 0.016 | 13 / 530 |

\* `EXPLAIN ANALYZE` 探针 P50 在 summary/quantile 上高于 `workerQueryIpcMs`（profiling 开销/波动），因此不能把差值当作精确 Arrow 返回耗时；真实结论是：

- **SQL / worker roundtrip 是当前查询主导成本**：hot worker 10.7~76.3ms，cold worker 19.4~121.9ms（冷启动涉及数据/元数据 cache 预热；joinDim 最重 76~122ms）。
- **查询结果 JS 物化成本当前很小**：`arrowResultParse` 约 0.7~0.8ms；`jsMaterialize`（toArray/toJSON/normalize 合计）0.03~1.19ms（group100 最大 1.19ms）；JSON stringify+bytes 0.01~0.34ms。结果集都很小（1~200 行，≤13KB）；不能据此外推大结果集查询，后续大结果应继续用 T3 分阶段指标监测。
- 所有 6 个 query 的 cold/hot 结果与 reference 规范化结果完全一致；有序 query 在全部 formal run 中排序结果稳定。

## 4. 决策建议（进入生产改造前）

按“实测收益 / 正确性风险 / 内存影响 / 实施成本”排序：

| 优先级 | 建议 | 实测收益 | 风险/成本 |
| --- | --- | --- | --- |
| P1 | **T1 Float64/Int64/Bool/Null + 纯 Mixed 直构**（仅改 `xrb1-arrow.ts`，不动 XRB1/AST/DuckDB） | numeric Arrow build 192→25ms（-86.9%）；types/mixed 配合 Utf8 直构才有完整收益 | 低~中：需要严格保持 rowFilter/selected/duplicate name/mixed auto 语义与 null bitmap/endianness；TypedArray 共享后生命周期归 ColumnarBatch；已有 5 项测试 + T1 全量 parity |
| P1 | **T1 Utf8 原始 offsets/data 直构**（独立 PoC/后续独立提交，需 Decoder 提供 raw buffer 只读视图） | strings Arrow build 2087→22ms（-98.9%），total 2127→75ms（-96.5%）；潜在额外收益：跳过 TS Decode 的每 cell `TextDecoder`/JS String（本次 decode 约 1010ms 未计入） | 中~高：需定义 raw frame/Arrow buffer 所有权（Table/IPC 编码前必须保持 frame 存活；IPC 仍复制）；Int32 offset 溢出走 LargeUtf8（复制 BigInt64 offsets）；rowFilter 复制路径；与生产 `xrb1.ts` 公共类型兼容设计；必须保持 null/空串/UTF-8 bytes parity |
| P1 | **T2 分块 IPC Insert（仅合并已有 Arrow RecordBatch，不重建大表）+ 事务/原子性** | insert 406→100.6ms（-75.2%）；totalInsert 413.6→103.9ms（-74.9%）；chunk 50K + 单事务 totalInsert 96.8ms | 中~高：需要 per-engine 注册串行化、事务失败后 connection 重建/fail closed、原子替换/旧表可见性语义；chunk 需行+字节双上限；不能保证峰值 RSS 下降（本次 chunk100k 631MB vs current 540MB）；不建议先做 rebuild 大表（无收益） |
| P2 | **T3 查询结果转换优化** | 当前查询套件中 JS 物化/JSON 仅 0.03~1.5ms，SQL/roundtrip 主导；暂无明显收益 | 低优先级；保留分阶段指标，等大结果集/跨文件查询出现再做 |

**明确不推荐**：

- 不继续优化 C2b Direct Reader 编码器（已冻结，编码器不再是瓶颈）。
- 不把 `insertArrowTable` 当成无 IPC 直通；不假设 `read_arrow(registerFileBuffer)` 可用（已实测不支持）。
- 不通过改变 XRB1 帧大小来“顺便”增大 Insert 批次；帧大小与 DuckDB chunk 独立控制。
- 不把 RSS 下降作为硬性验收条件；本阶段 T1 direct strings 与 T2 chunk100k 都出现了峰值 RSS 不降的情况，需按阶段峰值、对象生命周期、分配量分别验收。
- 不在本次实验基础上自动修改生产数据链路；生产改造应按上述 P1 项拆成独立提交，分别附带正确性测试与 benchmark 复测。

## 5. 结果文件索引

- `downstream-run-manifest.json`：本次完整运行的 args / environment / 所有 variant 摘要。
- T1（13 个 timing 结果 + 8 个 merge 结果）：`downstream-t1-<dataset>-<variant>.json`、`downstream-t1-numeric-merge-<existing|rebuild>-<rows>.json`。
- T2：`downstream-t2-numeric-<variant>.json`（8 个 timing variant）、`downstream-t2-transaction-semantics.json`、`downstream-t2-type-semantics.json`。
- T3：`downstream-t3-numeric-<query>.json`（6 个 query，各含 cold/hot 原始样本与分阶段计时）。
- 原型与测试：`benchmarks/xlsx-materialization/downstream/*.mjs`、`tests/downstream-arrow-prototypes.test.mjs`（5 项）、`tests/downstream-duckdb-semantics.test.mjs`（2 项）。
