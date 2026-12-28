# Task C2-A：Owned Raw Utf8 Column 独立 PoC 报告

生成日期：2026-12-28  
依据：`docs/xlsx/xlsx-task-c1-owned-raw-utf8-design.md`（C1.1）  
范围：**只验证独立 Owned Raw Utf8 Column**（raw view → canonical owned column → Arrow Utf8），**不接入 Relation/LRU/DuckDB 注册主链路**。

## 1. 实现内容

| 文件 | 说明 |
|---|---|
| `packages/xlsx/src/engine/analysis/owned-raw-utf8.ts` | `OwnedRawUtf8Column` 存储契约与 `buildOwnedRawUtf8Column` 独立构造器（BOM canonicalization、offsets/validity 独立复制、bit-packed LSB-first 规范化、`memoryBytes`、lease/source 校验） |
| `packages/xlsx/tests/owned-raw-utf8-c2a.test.mjs` | 4 项 PoC 测试：BOM/null/empty/Unicode/重复/长串 parity；无 null/零行/多 batch 独立存储；lease/非法结构 fail closed；Owned → Arrow Utf8 direct buffer 复用与 IPC parity |
| `packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-owned-raw-utf8.mjs` | C2-A 独立基准：materialized decode/Arrow vs raw skip decode + Owned Copy + Owned Arrow；分阶段计时与稳定/峰值内存 |
| `packages/xlsx/benchmarks/xlsx-materialization/results/production-c2a-owned-raw-utf8.json` | 100K/500K×20 strings 原始结果 |

约束保持：未修改 Relation、LRU、L2/L3 cache、QueryService、DuckDB 注册链路、XRB1/C2b/Rust、默认 feature flag；默认路径仍 materialized。

## 2. 正确性结果

- `tests/owned-raw-utf8-c2a.test.mjs`：4/4 通过；
- BOM 语义逐 cell 与默认 `TextDecoder` 一致：起始 BOM 剥离、连续 BOM 保留第二个、末尾 BOM 保留、null 保持 null、空串保持 valid 空串；
- validity：bit-packed LSB-first、`ceil(rowCount/8)`、尾部未使用 bit 清零、无 null 时 `validity=null`/`hasNulls=false`；
- Owned column 独立于 raw lease/frame：release/改写原 frame 后 owned 数据仍正确；
- 多 batch 各自独立 offsets/data/validity，不构造全表合并 buffer；
- Owned → Arrow Utf8：rows/schema/IPC roundtrip 与 materialized baseline 完全一致；Arrow `data.values`/`valueOffsets`/`nullBitmap` 复用 owned buffers（无额外字符串 Builder 复制）；
- 基准 correctness 采样校验：100K 检查 5,792 行、500K 检查 20,768 行，allPassed=true。

## 3. 性能与内存结果

基准：100K/500K×20 strings，warmup 1 + runs 2（均值），fixture frames 驻留对两个 variant 相同；C2-A 不含 Relation/LRU/DuckDB。

| rows×cols | variant | decodeMs | ownedCopyMs | materializeMs | arrowBuildMs | ipcEncodeMs | pipelineMs | ipcBytes | ownedRawBytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100K×20 | materialized baseline | 1004.284 | — | 1004.284 | 1779.420 | 37.041 | **2820.746** | 53,323,936 | 0 |
| 100K×20 | owned raw | 144.980 | 198.118 | 343.098 | 32.019 | 51.193 | **426.309** | 53,323,136 | 53,201,397 |
| 500K×20 | materialized baseline | 5154.231 | — | 5154.231 | 9635.550 | 167.570 | **14957.351** | 266,616,536 | 0 |
| 500K×20 | owned raw | 620.929 | 860.786 | 1481.715 | 86.179 | 227.493 | **1795.387** | 266,616,056 | 266,007,718 |

- Pipeline 降幅：100K **-84.89%**、500K **-88.00%**；
- `ownedCopyMs + ownedArrowBuildMs` vs `baselineMaterializeMs + baselineArrowBuildMs`：100K `230.137 → 2783.704`（-91.73%），500K `946.965 → 14789.781`（-93.60%）；
- 关键关系 `ownedCopyMs + ownedArrowBuildMs` 已包含复制成本，仍显著低于 string materialize + Arrow Builder；且 `decodeMs` 本身也因 raw skip 下降（100K 1004.284→144.980，500K 5154.231→620.929）。

### 内存（稳定态=Decode/Owned Copy 完成后；峰值=包含 Arrow/IPC 期间采样）

| rows | variant | stable heapUsed | stable arrayBuffers | stable RSS | peak RSS | peak arrayBuffers |
|---|---:|---:|---:|---:|---:|---:|
| 100K | baseline | 95.3 MB | 51.2 MB | 244.9 MB | 322.1 MB | 127.6 MB |
| 100K | owned | 9.6 MB | 101.8 MB | 293.2 MB | 323.4 MB | 128.6 MB |
| 500K | baseline | 441.4 MB | 255.4 MB | 807.3 MB | 1055.6 MB | 526.9 MB |
| 500K | owned | 12.7 MB | 507.9 MB | 1030.8 MB | 1064.5 MB | 537.3 MB |

- Owned 显著降低 JS heapUsed（字符串对象消失），但 `external/arrayBuffers` 增加（owned raw buffers 归属于 ArrayBuffer 外部内存）；稳定态 RSS 可能因 V8/GC 时机高于 baseline（500K 1030.8 vs 807.3），峰值 RSS 接近（500K 1064.5 vs 1055.6）。
- 结论需按 C1.1 口径理解：Owned Raw 不是“必然更省内存”的优化；C2-A 证明的是**时间成本显著下降、JS 堆字符串物化消除、owned buffers 可精确计量**；内存策略/Relation LRU 预算与峰值需在 C2-B 完整链路再校正。

## 4. C2-A 结论

- **通过 C2-A**：Owned Raw Column 的数据契约、BOM canonicalization、validity 物理布局、batch-level 独立存储、Owned → Arrow direct 与独立基准均成立；
- 关系式 `ownedCopyMs + ownedArrowBuildMs < materializeMs + arrowBuildMs` 在两规模均成立且幅度大；
- 下一步按路线进入 **C2-B：Relation 集成 PoC**（batch-level storage 接入、Owned 完全替换 JS String、DuckDB 注册/Query/Profile/Aggregate、内存 LRU 字节预算、在途查询/淘汰、E2E 性能/内存）；C2-B 第一阶段仍不实现 L2 owned reconstruction；C3 生产接入必须重新评审。
- 本报告不修改生产默认行为，不宣称 Relation-backed 生产链路已优化，也不宣称 RSS 必然下降。
