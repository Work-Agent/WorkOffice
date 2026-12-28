# Task C2-B：Owned Raw Utf8 Relation 集成 PoC 报告

生成日期：2026-12-28  
依据：`docs/xlsx/xlsx-task-c1-owned-raw-utf8-design.md`（C1.1）与 C2-A 报告  
范围：**opt-in `relationStorageMode:'owned-raw-utf8'`** 的 flat XLSX fresh → Relation → Arrow → DuckDB → Profile/Aggregate/Query 链路；**默认仍为 `materialized`**；C2 第一阶段**不启用 L2 owned reconstruction**。

## 1. 结论先行

- C2-B PoC **通过正确性/生命周期/性能/内存观测门槛**，具备进入 **C3 生产接入评审**的条件；
- 但 **不建议直接把 Owned 设为默认**：Owned 降低 JS heap 与时间成本，同时增加 `arrayBuffers/external` 与稳定态/峰值 RSS（尤其大批量长字符串）；生产接入前需在 C3 评估内存准入/配置暴露/L2 策略；
- 默认 materialized 路径与既有 B3 raw payload 路径保持不变；全量测试 **295 tests / 294 pass / 1 skipped / 0 fail**（含新增 C2-B 8 项）。

## 2. 实现范围

| 模块 | 改动 |
|---|---|
| `src/engine/analysis/owned-raw-utf8.ts` | C2-A 构造器基础上增加 owned 判别 helper、pending/peak 观测与 256MiB/512MiB 初始预算常量 |
| `src/engine/analysis/relation.ts` | 新增 `RelationStorageMode` / `RelationColumnBuffer` / `RelationBatch`；`Relation.batches` 可承载 batch-level `OwnedRawUtf8Column`；`columnIsNull`/`columnNullable` 使用 owned validity；拒绝 raw view/lease 进入 Relation；`relationColumnValues` 对 owned 显式抛 `relation.owned-raw-unsupported`；内部诊断字段 `storageMode`/`ownedRawBytes`/`ownedRawFallbackReason`（仅 opt-in 路径出现） |
| `src/engine/analysis/xrb1-arrow.ts` | 新增 `makeOwnedUtf8Vector`：直接从 canonical owned offsets/data/validity 构造 Arrow Utf8/LargeUtf8（无 BOM scan、无 String Builder）；支持 direct 共享、rowFilter 复制重排、`utf8Type`/溢出校验；`ArrowUtf8BuildInfo` 新增 `storage:'owned-raw-utf8'`，`leaseActive:null`；owned 结构非法 fail closed `xrb1-arrow.owned-raw-invalid` |
| `src/engine/analysis/analyzer.ts` | `materializeRelation` 新增 opt-in `relationStorageMode` / `ownedRawMaxBytesPerRelation`；事务式构建：raw skip decode → batch-level Owned、raw lease 保持至提交/回退、成功提交前不返回；预算超限整 Relation fallback materialized + warning `relation.owned-raw-fallback:budget`；数据/UTF-8 错误 fail closed；owned 模式与 B3 payload 互斥；L2 命中保持 materialized fallback（`l2-cache-hit`）；不修改 XRB1 默认 decode |
| `src/engine/analysis/service.ts` | `AnalysisCommandOptions` 增加 `relationStorageMode` / `ownedRawMaxBytesPerRelation` / `ownedRawCacheMaxBytes`；Profile/Aggregate/Query（含 JOIN）传递 storage options；owned 模式不创建 B3 payload；内存 LRU 同时约束条目数（2）与 `cachedOwnedRawBytes` retention budget（默认 512MiB）；缓存 key 区分 owned 模式；`analysisRelationCacheStats` 暴露 cached/pending/peak 观测（exact live/peak 显式 `null`/reason，不伪造） |
| `src/engine/index.ts` | `__xlsxTest` 增加 `relationCacheStats` 与仅测试用 `analysisWithOptions`（不改变命令默认面） |
| benchmarks | 新增 `benchmark-production-c2b-e2e.mjs` 与 `benchmark:production:c2b-e2e`；结果写入 `results/production-c2b-e2e-*.json` |
| tests | 新增 `tests/owned-raw-utf8-c2b.test.mjs`（5 项，组件/事务/Arrow/DuckDB 级）与 `tests/owned-raw-utf8-c2b-service.test.mjs`（3 项，真实 xlsx + dist + service/LRU/并发） |

## 3. 正确性与生命周期验证

### 3.1 组件/事务测试（5 项，全部通过）

- Owned Relation 完全替换 Utf8 JS String：`values===null`、`raw===undefined`、batch 不携带 `rawUtf8/rawFrameOwner`；所有 decode raw owner 在提交后 `activeLeaseCount===0`；
- nullable/provenance/anomaly 基于 owned validity 正确；
- Arrow owned direct：`storage='owned-raw-utf8'`、`direct=true`、offsets/data/validity buffers 共享、`bomCompacted=false`；rowFilter 复制路径值保持；
- DuckDB SQL parity（投影/排序含 null ordering/WHERE equality/IN/contains/startsWith/GROUP BY/COUNT/DISTINCT/MIN/MAX/AVG/excludedRows）与 materialized baseline 逐值一致；
- `runProfile` 与 `runAggregate` 结果与 baseline 一致；
- 预算超限 fallback：整 Relation 回退 materialized、owned bytes=0、warning、raw lease 释放、查询结果与 baseline 一致；
- owned 与 B3 payload 冲突拒绝；L2 命中保持 materialized fallback、无 raw 字段、值正确；
- 非法 UTF-8 第二帧 fail closed 为 `xrb1.invalid-utf8`，已捕获的第一帧 raw lease 与 export 均释放，不降级 fallback；
- Arrow 构建失败 `xrb1-arrow.owned-raw-invalid` 不自动 fallback/不 mutate Relation；A4 fail-closed 保持。

### 3.2 Service 级测试（3 项，全部通过）

- 真实 `.xlsx` 经 `analyzeProfile` / `analyzeAggregate` / `analyzeQuery`：`relationStorageMode:'owned-raw-utf8'` 结果与 materialized 逐值一致；`cachedOwnedRawBytes>0`；
- LRU owned 字节预算：两个 owned Relation 各占 `B`，预算 `B` 时 `entries=1` 且 `cachedOwnedRawBytes=B`；并发请求结果均完整，淘汰不影响在途强引用 Relation；
- service 级预算超限回退：结果一致、warning 存在、`cachedOwnedRawBytes=0`、pending=0。

## 4. 性能结果（100K/500K×20 strings；warmup 1 + runs 2 均值）

基准入口：`node --expose-gc packages/xlsx/benchmarks/xlsx-materialization/scripts/benchmark-production-c2b-e2e.mjs --rows 100000,500000 --cols 20 --datasets strings --variants baseline-default,baseline-raw-payload,owned-raw-utf8`  
结果：`results/production-c2b-e2e-summary.json` + 6 个 variant JSON + 2 个 manifest。  
说明：运行环境存在波动（多次实测同量级但绝对值有差异）；fixture frames（100K=53.3MB、500K=266.5MB）在两个 variant 中同等驻留，包含在内存绝对值内；`phaseProbe` 为单次冷启动拆分观测，生产链路以 `materializeMs/registerWallMs/e2eMs/stageMs` 为准。

### 4.1 完整链路（E2E）

| rows | variant | materializeMs | registerWallMs | queryMs | e2eMs | ownedRawBytes | 相对 baseline-default |
|---|---:|---:|---:|---:|---:|---:|---:|
| 100K | baseline-default | 1396.793 | 2871.802 | 43.921 | **4312.517** | 0 | — |
| 100K | baseline-raw-payload (B3) | 2168.354 | 535.987 | 50.703 | **2755.044** | 0 | -36.1% |
| 100K | owned-raw-utf8 | 506.214 | 426.634 | 48.894 | **981.741** | 50.74MB | **-77.2%** |
| 500K | baseline-default | 8684.191 | 17192.589 | 263.933 | **26140.713** | 0 | — |
| 500K | baseline-raw-payload (B3) | 8702.985 | 2864.704 | 275.168 | **11842.858** | 0 | -54.7% |
| 500K | owned-raw-utf8 | 2270.923 | 2719.497 | 361.952 | **5352.370** | 253.68MB | **-79.5%** |

- Owned 相对 **B3 raw-payload 当前生产路径**：100K -64.4%，500K -54.8%；
- `register` 内 Arrow 构建（stage `arrowBuildMs`）：500K baseline-default 14872.059ms → B3 399.787ms → owned **107.689ms**；IPC/insert 成本仍计入（不宣称零拷贝）；
- 查询耗时主导于 DuckDB SQL/worker roundtrip，Owned 不改变 SQL 语义与结果协议。

### 4.2 Phase 拆分（单次冷启动 probe；非生产计时）

| rows | variant | decodeMs | ownedCopyMs | relationBuildMs |
|---|---:|---:|---:|---:|
| 100K | baseline materialized | 1452.465 | — | 2.484 |
| 100K | owned | 183.561 | 215.724 | 0.917 |
| 500K | baseline materialized | 8152.303 | — | 4.043 |
| 500K | owned | 1456.213 | 3333.441 | 3.419 |

生产链路门槛用 `materializeMs + arrowBuildMs` 比较：
- 500K：owned `2270.923 + 107.689 = 2378.612ms` vs baseline-default `8684.191 + 14872.059 = 23556.250ms`（-89.9%），vs baseline-raw-payload `8702.985 + 399.787 = 9102.772ms`（-73.9%）；
- 100K：owned `506.214 + 30.165 = 536.379ms` vs baseline-default `1396.793 + 2461.618 = 3858.411ms`（-86.1%），vs B3 `2168.354 + 101.492 = 2269.846ms`（-76.4%）。

### 4.3 内存（稳定态=materialize 完成后；峰值=含 register/query 采样）

| rows | variant | stable heapUsed | stable arrayBuffers | stable RSS | peak RSS | peak arrayBuffers |
|---|---:|---:|---:|---:|---:|---:|
| 100K | baseline-default | 100.8MB | 70.7MB | 556.3MB | 663.2MB | 137.7MB |
| 100K | baseline-raw-payload | 101.8MB | 70.7MB | 559.4MB | 644.1MB | 121.7MB |
| 100K | owned | **15.8MB** | 121.4MB | 607.0MB | 694.2MB | 172.2MB |
| 500K | baseline-default | 447.5MB | 265.4MB | 1463.3MB | 1660.7MB | 376.7MB |
| 500K | baseline-raw-payload | 449.7MB | 265.4MB | 1441.1MB | 1618.0MB | 291.0MB |
| 500K | owned | **19.0MB** | 521.5MB | 1698.1MB | 1882.9MB | 543.5MB |

- Owned 显著降低 JS `heapUsed`（字符串对象消失）；但 `arrayBuffers/external` 增加（owned canonical buffers + 等量驻留 fixture frames），稳定态/峰值 RSS 高于 baseline；**不宣称 Owned 更省 RSS**；
- `pendingOwnedRawBytes` 在提交后归零；`peakPendingOwnedRawBytes` = ownedRawBytes（100K 53.2MB / 500K 266.0MB）；exact `liveOwnedRawBytes`/`peakOwnedRawBytes` 按 C1 口径未引入全局强引用计数，显式 `null`/reason，不伪造数值；
- LRU retention budget 是缓存保留预算，不是进程硬上限；并发/淘汰由强引用保证安全；C3 前需评估硬内存压力与外部内存统计。

## 5. 已知边界与未做事项

- 首版只覆盖 flat XLSX fresh 普通 Utf8；Mixed/CSV/live/非平表/Schema 预览保持 materialized fallback；
- L2 命中在 C2 第一阶段保持 materialized fallback（`relation.owned-raw-fallback:l2-cache-hit`）；L2 owned reconstruction 留待 C2 第二阶段/后续；
- 不实现通用 `ColumnValueAccessor`/`compareUtf8`；Owned 仅作为 Relation 存储表示，SQL 全部由 DuckDB 执行；
- `relationColumnValues` 对 owned 显式抛 `relation.owned-raw-unsupported`（非生产 flat 路径）；
- 当前无生产 CLI/Agent 默认开关变化；C2-B 仅通过内部/service options 与 PoC benchmark 显式 opt-in。

## 6. C2-B 验收结论与下一步

- **通过 C2-B PoC**：正确性（SQL/Profile/Aggregate 与 baseline 完全一致）、事务/失败/lease 生命周期、LRU 字节预算/并发安全、完整链路性能关系与内存观测均闭合；
- **建议进入 C3 生产接入评审**，但不自动设为默认；C3 决策至少需明确：
  1. 是否暴露用户/配置开关及默认策略（materialized 保持默认或按阈值自动切换）；
  2. placement：fresh-only 还是 L2 owned reconstruction（第二阶段）；
  3. 内存准入/硬上限是否需要独立设计（当前仅 LRU retention budget）；
  4. 大表 RSS 较高场景的降级策略与可观测性字段是否外显；
- 未通过 C3 前保留 materialized 默认路径，不回退/删除 C2-A/C2-B PoC 资产。
