# P1：Owned Raw Utf8 1M×20 规模与真实内存校准报告

生成日期：2026-12-28  
范围：**仅 500K/1M×20 strings 的 Owned 规模、真实内存（frames 从磁盘逐帧流式读取，不在进程中长期驻留）与 256 MiB 超限 fallback 验证**。  
约束：不修改 Owned 核心实现、不修改缓存架构、不改变默认配置（默认仍 `materialized`）；仅新增 benchmark 脚本、fixture 生成选项与结果。

## 1. 方法与边界

- 基准入口：`node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-owned-raw-utf8-scale.mjs --rows 500000,1000000 --cols 20 --batch-rows 2048 --variants baseline-default,owned-raw-utf8,owned-raw-utf8-512m,owned-raw-utf8-fallback-256m`
- Fixture：确定性 `strings` 20 列；**先写入临时 frames 文件，fake engine 每帧从磁盘读取**，不保留全量 frames 数组；每个 variant 在**独立子进程**中运行，避免前一次 V8/allocator 高水位污染内存峰值。
- 稳定态：materialize 完成后等待事件循环清理 `setImmediate` + 两次 `global.gc()` 后采样；峰值：5ms 采样器 + 每帧边界采样。
- `materializeMs` 包含 fake engine 的磁盘 `frameReadMs`（500K 0.64–0.70s，1M 1.43–1.86s；两 variant 均有）；不是纯 CPU decode 基准。
- 正确性：各 variant 的 `DESCRIBE` 与查询 `COUNT/COUNT(DISTINCT)/MIN/MAX` 与 baseline 逐值一致（summary 中 `allPassed=true`）。
- 运行环境存在系统负载波动；同一组 500K/1M 数据来自同一轮基准进程调度；性能/内存绝对值用于规模决策，不作为精细 SLA。

## 2. Exact Owned bytes 与 256/512 MiB 预算距离

| rows | ownedRawBytes (bytes) | MiB | 相对 256 MiB 预算 | 相对 512 MiB 预算 |
|---|---:|---:|---:|---:|
| 500K | 266,007,718 | 253.685 | **剩余 +2.315 MiB**（2,427,738 B） | — |
| 1M | 532,015,237 | 507.369 | **超出 -251.369 MiB**（263,579,781 B） | **剩余 +4.631 MiB**（4,855,675 B） |

结论：

- 500K 已非常接近 256 MiB 默认单 Relation 预算（仅剩 2.315 MiB，约 0.9% headroom）；
- 1M×20 strings 的 Owned canonical buffers 约 507.37 MiB，**必然超过默认 256 MiB**，触发整 Relation materialized fallback；
- 将预算提高到 512 MiB 可容纳该 1M fixture，但只剩 4.631 MiB（约 0.9%）headroom；更宽/更长文本/BOM 等数据可能超过 512 MiB，生产应按实际 `ownedRawBytes` 选择预算，不应假定 512 MiB 永远足够；
- **本轮不调整默认 256 MiB / 512 MiB，也不改 Owned 核心**；把该结果作为后续部署预算配置依据。

## 3. 性能与增长曲线（同轮变体；E2E = materialize + register + query）

| rows | variant | materializeMs | registerWallMs | queryMs | e2eMs | Arrow buildMs | ownedRawBytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| 500K | baseline-default | 11628.1 | 22770.9 | 285.5 | **34684.4** | 19224.5 | 0 |
| 500K | owned-raw-utf8（默认 256 MiB） | 3787.3 | 3629.9 | 405.3 | **7822.5** | 213.4 | 253.685 MiB |
| 1M | baseline-default | 22159.0 | 46512.8 | 592.6 | **69264.4** | 39446.1 | 0 |
| 1M | owned-raw-utf8-512m（显式 512 MiB） | 7690.2 | 6181.2 | 769.0 | **14640.5** | 331.8 | 507.369 MiB |
| 1M | owned-raw-utf8-fallback-256m（默认 256 MiB） | 25546.7 | 46973.2 | 712.9 | **73232.8** | 40546.7 | 0（fallback materialized + warning） |

- 500K：Owned E2E 相对 baseline **-77.4%**（8.82s 节省）；
- 1M（512 MiB 预算）：Owned E2E 相对 baseline **-78.9%**（54.6s 节省），Arrow 构建 39.45s → **0.332s**；
- 500K → 1M 增长：Owned bytes 2.00×、E2E 1.87×（7.82→14.64s）、materialize 2.03×、register 1.70×；baseline E2E 2.00×（34.68→69.26s）；规模增长基本线性；
- 256 MiB fallback 1M：E2E 73.23s，比 baseline 69.26s **+5.7%**（materialize +15.3%，register 基本同量级）；fallback 会先构建部分 Owned（到预算超限）再回退 materialized，存在可观测的额外成本，但结果正确并带 `relation.owned-raw-fallback:budget` warning。

## 4. 真实内存（frames 不驻留；稳定态 + 峰值）

### 4.1 稳定态（materialize 完成 + 事件循环 settle + GC 后）

| rows | variant | heapUsed | external | arrayBuffers | RSS | RSS 增量（相对 pass 前） |
|---|---:|---:|---:|---:|---:|---:|
| 500K | baseline-default | 445.06 MB | 3.43 MB | 1.22 MB | **730.03 MB** | +466.47 MB |
| 500K | owned-raw-utf8 | **16.35 MB** | 255.92 MB | 253.71 MB | **552.68 MB** | **+288.18 MB** |
| 1M | baseline-default | 876.96 MB | 4.62 MB | 2.41 MB | **1179.58 MB** | +913.74 MB |
| 1M | owned-raw-utf8-512m | **19.75 MB** | 509.60 MB | 507.39 MB | **844.57 MB** | **+559.67 MB** |
| 1M | fallback-256m | 877.07 MB | 4.62 MB | 2.41 MB | **1127.70 MB** | +859.66 MB |

- 在 frames 不长期驻留的真实生产形态下，Owned 稳定态 RSS **低于** materialized baseline：500K 552.68 vs 730.03 MB（-177.35 MB），1M 844.57 vs 1179.58 MB（-335.01 MB）；
- baseline 稳定内存随行数增长主要体现为 JS heap（445.06 → 876.96 MB，1.97×）；Owned 主要为 canonical external/arrayBuffers（255.92 → 509.60 MB，1.99×）；
- fallback 稳定态与 baseline 同量级（heap 877.07 MB），因为最终持有的是 materialized JS String。

### 4.2 峰值内存（整个 materialize + register + query 采样）

| rows | variant | peak RSS | peak heapUsed | peak external | peak arrayBuffers |
|---|---:|---:|---:|---:|---:|
| 500K | baseline-default | 1120.25 MB | 465.00 MB | 78.03 MB | 107.03 MB |
| 500K | owned-raw-utf8 | **881.48 MB** | 34.81 MB | 511.62 MB | 509.26 MB |
| 1M | baseline-default | 1854.94 MB | 905.15 MB | 79.76 MB | 108.76 MB |
| 1M | owned-raw-utf8-512m | **1437.98 MB** | 41.70 MB | 1021.02 MB | 1018.81 MB |
| 1M | fallback-256m | 1820.27 MB | 902.52 MB | 536.66 MB | 523.62 MB |

- Owned 事务在提交前必须保留 raw inputs（rawInputs/raw lease）以支持回退，因此构建期外部内存峰值约为 **2× ownedRawBytes**：1M 约 1021 MB external/arrayBuffers（raw frames ~508 MB + owned canonical ~507 MB）；这是真实峰值特征，不等于 Relation 稳定占用（稳定为 ~507 MiB external）；
- 即使有此峰值，1M Owned-512m 峰值 RSS（1438 MB）仍低于 baseline register Arrow 构建峰值（1855 MB）；
- 1M fallback 峰值 RSS 1820 MB，接近 baseline 峰值 1855 MB；**没有超过 baseline 峰值，但存在明显二次峰值**（见下）。

## 5. 256 MiB fallback 过程与二次峰值

1M 默认 256 MiB 预算的 fallback 运行：

- `peakPendingOwnedRawBytes` = **256.656 MiB**，超过预算 0.656 MiB：当前按**整帧构建后再检查预算**，预算判定粒度为一帧，允许一帧范围内的暂时超限（2048 rows，约 1.1 MiB）；随后立即整 Relation fallback；
- 构建阶段 timeline 峰值（frame 255）：RSS **830.0 MB**、external **536.7 MB**、arrayBuffers **523.6 MB**、heap ~31 MB；
- 预算超限后 partial owned 引用被丢弃并被 GC（frame 270：external 289.6 MB、arrayBuffers 287.4 MB），随后 raw frames 继续累积（rawInputs 保留至提交/回退完成），到 frame 488 时 external ~515 MB；
- fallback 开始物化 JS String 时，raw frames 仍被 rawInputs 持有，heap 从 ~20 MB 上升到 ~889 MB；整体峰值出现在 fallback 阶段：RSS **1820.27 MB**、heap **902.52 MB**、external 536.66 MB；
  - 相对构建阶段 RSS 峰值 ~830 MB，fallback 二次峰值 **+990 MB**（约 +119%）；
  - 峰值构成：materialized 字符串（~877 MB heap）+ 仍存活的 raw frames（~508 MB external）+ 引擎/Node；
- fallback 完成并释放 raw inputs + GC 后：稳定 external 回落至 **4.62 MB**、arrayBuffers 2.41 MB、RSS 1127.70 MB；无帧长期保留；
- 结果正确（与 baseline 查询/DESCRIBE 一致）且 warning `relation.owned-raw-fallback:budget` 存在；无崩溃/无部分 Relation 提交；
- 结论：**fallback 不产生超过 baseline 的绝对峰值，但会有显著的二次峰值阶段**（比构建阶段高约 1 GB RSS）；如果部署严格限制内存峰值，256 MiB 预算下处理 1M 表时应预期该峰值，或通过提高 per-relation budget 走 Owned 成功路径（507 MiB 稳定 + ~1 GB 构建峰值 external），或保持默认 materialized。

## 6. 结论与建议

- **P1 规模验证通过**：1M×20 Owned 在显式 512 MiB 预算下正确完成，E2E 14.64s vs baseline 69.26s（-78.9%），增长曲线线性；
- **默认 256 MiB 不应直接覆盖 1M×20 strings**：500K 只剩 2.315 MiB headroom，1M 超出 251.369 MiB 并回退；fallback 正确但无性能收益（+5.7% E2E）且存在明显二次峰值；
- **不调整默认预算/不改核心**：保持 `256 MiB / 512 MiB` 默认与 materialized 默认；生产若需对 1M×20 开启 Owned，应按实际 `ownedRawBytes` 显式提高 `analysisOwnedRawMaxBytesPerRelation`（该 fixture 需 >507.37 MiB，512 MiB 仅剩 4.63 MiB；建议预留更充足余量并同步确保 `analysisOwnedRawCacheMaxBytes >= per-relation budget`）；
- **内存结论更新**：在 frames 不长期驻留的真实形态下，Owned 稳定态与峰值 RSS 均低于 baseline（本 fixture）；但 Owned 构建期 external 峰值约为 2× owned bytes，且预算超限 fallback 有二次峰值；不能简单宣称“RSS 总是更低”，需结合预算与回退路径；
- 未做：L2 Owned reconstruction、默认切换、全局 memory admission control、核心/缓存改造（均不在本次任务范围）。
