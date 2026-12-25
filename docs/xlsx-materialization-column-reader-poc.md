# XCH2 Direct Column Reader PoC 评估报告

## 1. 背景与主线

当前生产热路径是 XCH2 二进制列式 chunk，而不是 JSON：

```text
XCH2 → read_chunk(CellRecord AoS) → load_window_cells(SourceCell AoS)
     → build_relation_input(ColumnBuilder SoA) → XRB1
     → TS Decoder → Arrow → DuckDB
```

PoC 聚焦消除 XCH2 到 ColumnBuilder 之间的 AoS/SoA 反复转换。生产 `chunks.rs`、`export_relation.rs`、XRB1 协议、TS Decoder、Arrow、DuckDB 均未修改。

## 2. 实现矩阵

| 实现 | 路径 | 说明 |
| --- | --- | --- |
| C0 | `chunks::read_chunk` → `Vec<SourceCell>` → `xrb1::build_relation_input` → `encode_frame` | 当前完整基线（不含 `pending.clone()`） |
| C1 | `chunks::read_chunk` → `FrameBuilder` 直接消费 `CellRecord`（跳过 `Vec<SourceCell>`，字符串 move） → `encode_frame` | 诊断对照 |
| C2 | `DirectScanner`：XCH2 直接扫描 → Direct Column Buffers → `StringBuffer { offsets, data }`；跳过 formula/array_ref/rich 内容；无全局 sort；side records 按 `(row, column, seq)` 合并 | Direct Buffers 构建阶段（未含转换/编码） |
| C2a | XCH2 → Direct Column Buffers → 现有 `FrameInput` 转换 → 现有 XRB1 Encoder | **完整导出**（转换和编码全部计入） |

关键语义：公式存在/缓存事实、错误值、Mixed、空串 vs null、styleIndex、类型不匹配、稀疏缺失行、跨 chunk/非对齐窗口全部保持；C0/C1/C2a 通过 XRB1 字节级 parity 验证。

## 3. 测试口径与计时定义

### Native

- Windows x64，`cargo 1.99.1`，release。
- warmup 3 + 正式 10 次；输出 P50/P90/min/max。
- 数据为运行时生成的确定性 XCH2 chunk，不提交二进制夹具。

### WASM

- benchmark-only overlay：`build-wasm.mjs --bench-overlay`，输出到 `.build/`，不进入 `dist/`/插件包。
- 真实 `WorkbookSession`、真实 `ensure_parser` 生成的 `chunk_files`、真实 `chunks::read_chunk`，运行时生成真实 XLSX。
- **与生产一致通过 worker_threads 运行 WASI**（见 §5.1 SIGSEGV 定位）。
- 代表性数据：numeric 500K×20、mixed 100K/500K×20、strings 100K/500K×20。
- 所有 C0/C1/C2a 的 `xrb1Fnv1a64` 与 `encodedBytes` 均逐字节一致。

### WASM 输出口径（已统一）

| 字段 | 定义 |
| --- | --- |
| `wasmTotalMs` | WASM 内完整导出真实墙钟时间：逐帧计时之和（含 window/path lookup 与帧内导出工作；不含 `prepare_sheet`/index wait，不含 benchmark-only hash） |
| `wasmPhaseSumMs` | 非重叠顶层阶段耗时之和：C0=`chunkRead+aos+columnBuild+encode`；C1=`chunkRead+columnBuild+encode`；C2=`columnBuild`；C2a=`columnBuild+frameInputConvert+encode` |
| `phaseOverheadMs` | `wasmTotalMs - wasmPhaseSumMs`（frame loop/window/path lookup 等未归入相位的导出开销） |
| `xrb1HashMs` | benchmark-only FNV-1a hash 校验耗时，不计入 `wasmTotalMs` / `wasmPhaseSumMs` |
| `handlerWallMs` | wasm handler 总耗时（含 `prepare_sheet`、导出、hash、JSON 构造；首次调用另含 `indexWaitMs`） |
| `jsCallWallMs` | 主线程发起请求到 worker 返回结果的实际耗时（含 worker 往返、序列化、hash） |
| `wasmLinearMemory*` | `memory.buffer.byteLength` 的观测高水位（64KiB pages）；**不是** allocator live bytes，也**不是** JS Buffer/TypedArray 峰值 |
| 嵌套指标 | C2/C2a 的 `directFileIoMs` / `directScanMs` / `directSideSortMs` 是 `columnBuildMs` 内部细分，**不可再加到 phase sum** |

## 4. Native 结果

### mixed 500K×20（9.84M 实际存储单元格，1954 chunks，163.4MB）

Fixture：字符串 2,632,758 格 / 49.2MB；公式 107,955；错误 83,333；rich 11,585；style 738,096；空串 20,990。

| 阶段 P50 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| chunkRead | 1758.5 ms | 1609.2 ms | — | — |
| AoS → SourceCell | 933.7 ms | — | — | — |
| Column/Direct 构建 | 424.7 ms | 513.0 ms | 440.3 ms | 444.1 ms |
| FrameInput 转换 | — | — | — | 223.8 ms |
| XRB1 encode | 146.8 ms | 153.3 ms | — | 134.9 ms |
| **完整 Export P50** | **3306.8 ms** | **2265.4 ms** | — | **803.2 ms** |
| 完整 Export P90 | 3556.3 ms | 2502.7 ms | — | 900.4 ms |
| 变化 | 基线 | -31.5% | — | **-75.71%** |

### numeric 500K×20（10M 单元格，130.5MB）

| 阶段 P50 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| chunkRead | 1549.9 ms | 1468.2 ms | — | — |
| AoS → SourceCell | 855.6 ms | — | — | — |
| Column/Direct 构建 | 171.8 ms | 423.2 ms | 258.7 ms | 255.2 ms |
| FrameInput 转换 | — | — | — | 27.9 ms |
| XRB1 encode | 37.7 ms | 47.1 ms | — | 34.9 ms |
| **完整 Export P50** | **2621.8 ms** | **1937.2 ms** | — | **317.5 ms** |
| 变化 | 基线 | -26.1% | — | **-87.89%** |

### 分配统计（mixed 500K×20，独立 `alloc-count` 构建）

| 指标 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| allocation count | 5,590,903 | 2,980,853 | **144,558** | 2,830,568 |
| allocated bytes | 6.91 GB | 5.66 GB | **273 MB** | 1.11 GB |
| peak live bytes | 9.17 MB | 3.72 MB | **1.51 MB** | 4.64 MB |

C2a 的兼容转换仍保留明显收益（相对 C0：bytes -84%、peak live -49%）；但 `to_frame_input()` 为每个字符串重建 String，使分配次数反弹到 2.83M，是 C2b 的直接依据。

## 5. 真实 WASM 结果

### 5.1 SIGSEGV 定位结论（重要）

复现与二分结果：

- Native Rust 操作真实 1954 个 chunk、C0/C1/C2a 完整 500K mixed 导出均正常；
- 纯 WASM benchmark crate（不含 XLSX Engine）在 Node WASI 下跑真实 chunk C0 正常；
- **在 Node v22 Windows 主线程直接实例化 WASI 时**，C0/生产 `export_relation` 路径在大型 mixed 数据上触发 signal 11；
- **改用 `worker_threads`（与生产 `wasm.ts`/`wasm-worker.ts` 一致）后，500K×20 mixed 的 C0/C1/C2a 全部完成并通过字节级 parity**；
- Debug wasm 在主线程同一窗口可通过，说明与 runtime/内存布局敏感相关，而不是 C0 语义或 chunk 数据错误；
- Release no-LTO 在主线程仍崩溃，排除单一 LTO 误编译。

结论：**生产默认的 worker_threads WASI 路径已验证可安全完成 500K mixed 导出**；真正风险在 Node 主线程直接运行 WASI 的 in-process fallback / 非 worker 测试路径，需后续补回归/规避（建议生产保持强制 worker，不让大文件走主线程 in-process 回退）。当前 benchmark harness 已改为 worker_threads 路径，并已用真实 500K mixed/strings 验证。

### 5.2 numeric 500K×20（真实 XLSX 44.6MB，初测 warmup 3 + 10 次）

`openMs=7438.6`，首次 index wait=`17094.4ms`（单独记录，不计入热导出）。

| 指标 P50 / P90 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| **wasmTotalMs** | **1392.9 / 1453.3** | 1279.3 / 1315.9 | —（build 370.7） | **436.7 / 449.1** |
| wasmPhaseSumMs | 1390.6 / 1451.0 | 1277.0 / 1313.7 | 369.7 / 384.8 | 435.5 / 447.9 |
| phaseOverheadMs | 2.3 | 2.3 | 1.0 | 1.2 |
| chunkRead | 974.3 | 1003.7 | — | — |
| aosConvert | 168.3 | — | — | — |
| columnBuild | 152.3 | 217.2 | 350.9 | 370.0 |
| frameInputConvert | — | — | — | 24.8 |
| encode | 35.2 | 35.7 | — | 31.6 |
| xrb1HashMs（benchmark-only） | 100.1 | 98.3 | — | 96.8 |
| jsCallWallMs | 1534.3 / 1597.1 | 1379.1 / 1413.2 | 371.9 / 387.0 | 534.6 / 547.8 |

- **C2a vs C0：wasmTotal P50 降低 68.65%**（1392.9 → 436.7 ms）。
- Parity：`xrb1Fnv1a64=54165725f205677e`，`encodedBytes=80,486,165` 一致。
- WASM linear memory 观测高水位：9.3MB（同一实例；非 allocator live bytes）。

### 5.3 mixed 500K×20（真实 XLSX 70.5MB，初测 warmup 3 + 10 次）

`openMs=9053`，首次 index wait=`22479.5ms`。

| 指标 P50 / P90 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| **wasmTotalMs** | **2090.1 / 2179.9** | 1774.1 / 1915.9 | —（build 586.9） | **1010.8 / 1065.7** |
| wasmPhaseSumMs | 2087.0 / 2176.5 | 1771.5 / 1913.0 | 585.7 / 606.6 | 1008.7 / 1063.7 |
| phaseOverheadMs | 3.1 | 2.6 | 1.2 | 2.1 |
| chunkRead | 1314.5 | 1268.8 | — | — |
| aosConvert | 201.1 | — | — | — |
| columnBuild | 401.7 | 312.9 | 606.6 | 635.7 |
| frameInputConvert | — | — | — | 220.8 |
| encode | 154.5 | 181.9 | — | 162.4 |
| xrb1HashMs（benchmark-only） | 247.8 | 247.7 | — | 245.8 |
| jsCallWallMs | 2555.3 / 2672.8 | 2110.2 / 2278.5 | 594.2 / 616.3 | 1341.8 / 1424.7 |

- **C2a vs C0：wasmTotal P50 降低 51.64%**（2090.1 → 1010.8 ms），达到 ≥50% 阶段门槛。
- Parity：`xrb1Fnv1a64=4bba01f03cadaf60`，`encodedBytes=202,220,995` 一致。
- WASM linear memory 观测高水位：25.3MB。
- C2a 内部细分（单次样本）：`directFileIo 274.8ms + directScan 311.0ms + directSideSort 9.7ms`（嵌套在 columnBuild 中）；`frameInputConvert 217.7ms` 是次要大头。

### 5.4 strings 500K×20（真实 XLSX 69.6MB，初测 warmup 2 + 5 次）

`openMs=12356.8`，首次 index wait=`35172.3ms`。

| 指标 P50 / P90 | C0 | C1 | C2 | C2a |
| --- | ---: | ---: | ---: | ---: |
| **wasmTotalMs** | **2812.4 / 2870.6** | 2218.7 / 2276.2 | —（build 974.9） | **1786.8 / 1815.6** |
| wasmPhaseSumMs | 2808.4 / 2866.6 | 2215.7 / 2273.3 | 973.6 / 1079.1 | 1784.8 / 1813.4 |
| chunkRead | 1808.1 | 1697.2 | — | — |
| aosConvert | 263.4 | — | — | — |
| columnBuild | 544.8 | 312.6 | 974.9 | 1023.7 |
| frameInputConvert | — | — | — | **569.7** |
| encode | 224.7 | 207.8 | — | 217.4 |
| xrb1HashMs（benchmark-only） | 330.1 | 329.3 | — | 323.3 |
| jsCallWallMs | 3921.2 / 3978.4 | 2747.9 / 2808.4 | 977.0 / 1083.6 | 2297.7 / 2351.6 |

- **C2a vs C0：wasmTotal P50 降低 36.47%**（2812.4 → 1786.8 ms）。
- Parity：`xrb1Fnv1a64=ae645b74ade906bc`，`encodedBytes=266,527,856` 一致。
- WASM linear memory 观测高水位：11.9MB。
- **C2a 的 FrameInput 转换占 569.7ms（约 32% of C2a total）**，是高字符串密度未达 50% 的主因，C2b 实验依据充分。

### 5.5 mixed / strings 100K×20（5 次，补充）

| 数据集 | C0 wasmTotal P50 | C2a wasmTotal P50 | 下降 | C2a 转换 P50 | Parity |
| --- | ---: | ---: | ---: | ---: | --- |
| mixed 100K | 371.9 ms | 191.7 ms | 48.45% | 41.6 ms | hash `daeea33b3984466d` / 40,444,214B |
| strings 100K | 550.6 ms | 332.1 ms | 39.68% | 104.1 ms | hash `c3359c2dc926debe` / 53,305,496B |

（此前的 100K 5 次结果 54.7%/41.3% 包含 benchmark-only hash 在 wasmTotal 内；新口径已将 hash 单列，以 `wasmTotalMs` 为准。）

### 5.5 正式性能门禁：三类 500K×20 均 warmup 3 + 20 次（随机/交替顺序）

- `--variants c0,c2a --warmup 3 --runs 20 --seed 20261225`；每轮随机打乱 C0/C2a 顺序并保存 `runOrders` 与全部原始样本；
- 失败样本记录在 `failures`；三组均 `failures=[]`；
- 性能构建不开启 allocator profiling；正式验收数据独立于 Native alloc-count。

| 数据集 | C0 wasmTotal P50/P90 | C2a wasmTotal P50/P90 | C2a 相比 C0 | C2a 转换 P50 | JS 端到端 P50（C0/C2a） | 线性内存高水位 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| numeric 500K×20 | 1416.5 / 1462.5 ms | **445.7 / 449.2 ms** | **-68.54%** | 23.6 ms | 1557.8 / 545.4 ms | 9.3 MB |
| mixed 500K×20 | 2066.1 / 2104.0 ms | **969.5 / 1002.1 ms** | **-53.08%** | 208.6 ms | 2528.2 / 1317.1 ms | 25.3 MB |
| strings 500K×20 | 2810.6 / 2872.7 ms | **1745.5 / 1781.9 ms** | **-37.90%** | **540.9 ms** | 3884.5 / 2267.7 ms | 11.9 MB |

明细（P50）：
- numeric：C0 preEncode 1378.4 + encode 36.8；C2a preEncode 411.2（含 convert 23.6）+ encode 31.6；`xrb1HashMs` 单列 ~99/96.6ms；`phaseOverheadMs` 均约 1–3ms 且非负。
- mixed：C0 preEncode 1907.6 + encode 152.0；C2a preEncode 810.9（含 convert 208.6）+ encode 157.9；`xrb1HashMs` ~249/244ms。
- strings：C0 preEncode 2575.8 + encode 229.1；C2a preEncode 1537.7（含 convert 540.9）+ encode 209.2；`xrb1HashMs` ~329/325ms；转换占 C2a `wasmTotal` 约 31%。

原始样本：`results/wasm-500k-{numeric,mixed,strings}-20runs.json`。

### 5.6 全量逐帧完整字节 parity（独立 Parity Mode）

` --parity-only` 在独立运行模式下不产出性能成绩，按帧构建 C0 与 C2a 的完整 XRB1 字节数组并直接执行 `Vec<u8> == Vec<u8>` 比较（不是仅靠 hash），逐帧释放内存，不保存整份 200MB+ 输出。

| 数据集 | 帧数 | 逐帧完整字节比较 | encodedBytes | parityElapsedMs | 结果文件 |
| --- | ---: | --- | ---: | ---: | --- |
| numeric 500K×20 | 245 | 全部相等（firstMismatchFrame=null） | 80,486,165 | 2230.0 | `wasm-parity-500k-numeric.json` |
| mixed 500K×20 | 245 | 全部相等 | 202,220,995 | 3778.9 | `wasm-parity-500k-mixed.json` |
| strings 500K×20 | 245 | 全部相等 | 266,527,856 | 6745.0 | `wasm-parity-500k-strings.json` |

FNV-1a64 + encodedBytes 继续保留在性能 Benchmark 中作为低开销回归信号；严格语义证明由上述独立模式提供。

### 5.7 P0 生产运行路径安全门禁（已落地）

`src/engine/wasm.ts` 已固化：
- 主线程 **强制 worker_threads**；`wasm-worker.mjs` 缺失或 worker 初始化失败返回 `null` + `worker-unavailable` / `worker-init-failed` 及 detail，**不再静默回退主线程进程内 WASI**；
- 已在 worker 线程内（`isMainThread=false`，如资源 worker）仍允许进程内 WASI（该线程已隔离主线程）；
- worker 失败/崩溃时清理 runtime 临时目录、提交待决请求错误、复位 sessions，并可按明确策略重建；
- `probeWasm` 返回失败 reason + detail；错误消息使用 `wasmUnavailableLabel()` 输出 reason/detail；`__xlsxTest` 暴露 `wasmUnavailableDetail`。

新增 `tests/wasm-runtime-safety.test.mjs` 覆盖：
1. 主线程 worker 产物缺失 → fail closed + runtime 目录清空；
2. 主线程 worker init-failed → fail closed + 可诊断 detail；
3. worker 路径错误请求隔离、取消、release 幂等、worker 崩溃检测与重建、reopen、连续两个大文件导出行数/session 隔离。

当前全量测试结果：**192 tests / 191 pass / 1 skipped / 0 fail**（含既有 export-relation-worker、engine-resilience、analysis-schema-analyzer 回归）。

## 6. 结论与下一步

1. **C2a 正式门禁通过**：真实 WASM 500K×20（warmup 3 + 20 次，随机顺序）：
   - numeric -68.54%（1416.5 → 445.7ms）；
   - mixed -53.08%（2066.1 → 969.5ms）；
   - strings -37.90%（2810.6 → 1745.5ms）。
2. **严格语义门禁通过**：三类 500K×20 各 245 帧，C0/C2a 完整 XRB1 字节逐帧 `Vec` 相等，共 735 帧、549MB 输出；性能 benchmark 仅保留 FNV/encodedBytes 作为回归信号。
3. **P0 运行路径安全已固化**：主线程 worker 缺失/初始化失败 fail closed；worker 崩溃、取消、release、reopen、多文件连续导出已有回归测试；生产默认 worker 路径通过 500K mixed/strings 验证。
4. **计时与内存口径统一**：`wasmTotalMs` 是 WASM 内逐帧累计耗时（非端到端墙钟，不含 benchmark-only hash）；`wasmPhaseSumMs` 为非重叠顶层阶段之和；`phaseOverheadMs` 非负且可解释；`jsCallWallMs` 才是 JS/worker 端到端；`wasmLinearMemory*` 是 `memory.buffer.byteLength` 观测高水位，不代表 allocator live bytes 或 JS Buffer 峰值。
5. **C2b 已实施**：`DirectFrame` 直接编码 XRB1（不再构造 `StringBuffer → Vec<Option<String>>`），500K×20 strings Direct P50 2337.8ms → 1275.2ms（-45.5%），XRB1 逐帧字节 parity 通过；`maxBytes` 缩行回退 `FrameInput`。
6. **尚未完成的独立专项**：WASM allocator live bytes / JS Buffer 峰值；Arrow 构建；DuckDB 插入；生产合入评审。继续冻结生产 `chunks.rs` / `export_relation.rs` / XRB1 协议，不在本轮合入 Direct Reader。

## 7. 下一任务清单

1. **C2b 最小原型（仅 strings）**：Direct Column Buffers 直接按现有 XRB1 字节布局编码，不创建 `Vec<Option<String>>`；门槛：与 C0 逐字节一致、相比 C2a 完整导出降低 ≥15%、WASM 内存不明显增长；不成为 C2a 集成前置条件。
2. **WASM 内存细分专项**：独立 profiling 构建统计 allocator live bytes / peak；JS Buffer/TypedArray 峰值单独采样。
3. **Arrow 独立专项**：审计 XRB1 frames → TS Decoder → `columnarBatchToArrowTable` → Arrow IPC 构建，建立分阶段基准。
4. **DuckDB 独立专项**：审计 `insertArrowFromIPCStream` 调用链、batch 粒度与对象构造，建立分阶段基准。
5. **生产集成评审准备**：汇总 C2a 的 `chunks.rs` / `export_relation.rs` / `xrb1/relation.rs` 最小改造范围、回滚策略、与生产 worker 生命周期/缓存的衔接；评审通过前不合入。
