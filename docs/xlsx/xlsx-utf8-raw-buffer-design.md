# XLSX Utf8 Raw Buffer 生产接入设计（Task B）

状态：**设计文档，未修改任何生产代码**。本设计基于实验提交 `1dd7a32`、Task A1/A2（Numeric/Null/纯型 Mixed 直构）与 A4（分块事务注册）现状，C2b Direct Reader / XRB1 协议冻结；插件版本保持 `0.3.18`，`wasm.lock.json` 不变。

> **B0 修订与实施状态（2026-12-28）**：本版在初稿基础上补齐三项必须澄清的设计问题：① Registration Payload 如何穿过 Decode→Relation→LRU→Register；② 现有 Decoder `validity` 子视图隐式持有 frame 的核实；③ Owner/Lease 多引用、幂等释放与异常退出语义。
>
> **后续已批准并实施的前置/B1 提交（独立于 Task A）**：
> - `268abd1` `fix(xlsx): detach decoded validity bitmap from XRB1 frame`：B0 推荐的 validity bitmap 复制到独立 buffer 已独立实现；`results/production-b0-validity-retention.json` 已更新为 detached 验证结果。
> - `fbff7ad` `feat(xlsx): add opt-in raw Utf8 frame view with owner lease`：B1 Raw Frame Owner/Lease + Decoder `rawUtf8`/`rawFrameCopy` opt-in view 已实现并通过单元测试；**默认 decode 输出/Arrow Utf8/Relation/DuckDB/缓存均未改变**。
> - B1.1（Raw 模式真正跳过 String 物化 + 无 String UTF-8 校验 + View 校验补强）：已实现并通过测试；新增 opt-in `utf8Materialization:'skip'`（必须配合 `rawUtf8:true`），输出显式 `Xrb1RawUtf8Column`（`values:null`、`utf8Materialized:false`、`raw` view），默认 materialize 契约不变。非 raw-aware 消费者（Relation/Schema/当前 Arrow Adapter）对未物化列显式 fail closed。
> - B2（Arrow Utf8/LargeUtf8 直构 + BOM/rowFilter/selected/对齐复制回退 + parity/IPC/生命周期测试）：已实现并通过测试；新增 `xrb1-arrow.ts` 生产路径与 `benchmark:production:utf8` 分阶段基线（`results/production-arrow-b2-*.json`）。B2 不改 Relation/LRU、注册调用链或 DuckDB。
> - B3（Registration Payload + Relation/register 集成 + 生命周期 finally 释放）：已实现并通过测试；`materializeRelation` fresh export 返回 `MaterializedRelationHandle`，Relation/LRU 不携带 raw；`DuckDbEngine.registerRelation`/`QueryService`/`analyzer.registerRelations`/service profile/aggregate/query 接入临时 payload；缓存命中 fallback。B3 未改 Relation/LRU 策略、A4 事务/锁/恢复逻辑或 Decoder 默认输出。
> - B4（100K/500K E2E、validity-copy 开销统计、生命周期/GC/失败释放验证、DuckDB-Wasm LargeUtf8 语义验证）：已完成并通过；结果见 `results/production-b4-*.json`。B4 不宣称降低峰值 RSS，也不改变 Relation-backed 路径仍 materialize JS String 的现状。

## 0. B0：生命周期与调用链修订（评审前置）

### 0.1 现状核实：Utf8 `validity` 确实可能隐式持有整个 frame

代码事实：
- `xrb1.ts` 的 `sliceBuffer`（约 417-426 行）对非空缓冲区直接返回 `bytes.subarray(offset, offset + length)`；`validity = sliceBuffer(...)`（约 495 行）因此是输入 XRB1 frame `ArrayBuffer` 的子视图。
- 已解码列中：Float64/Int64/Bool 的 `values` 是复制/展开后的 TypedArray；Utf8 的 `values` 是逐 cell 解码后的 JS String[]、offsets 是复制的 Uint32Array、raw data 不保留；Mixed 没有 `validity`；但**任意带 null（validity 非空）的列都会通过 `validity` 子视图引用整个 frame ArrayBuffer**。
- `buildRelation` 把 decoded batches 存入 `Relation.batches`，因此带 null 的 Relation 会通过 `validity.buffer` 保留整个 XRB1 frame（包括未选中列/非 Utf8 区段）。
- L2 缓存路径（`analyzer.ts` `decodeCachedRelation` / `decodeCachedRelationBatches`）：从缓存读取的整块 `bytes` 被切成 frame `subarray` 后 decode，validity 子视图还会把整块 L2 缓存 buffer 作为底层 ArrayBuffer 保留到 Relation 释放。这是现有基线的真实行为，不是 Task B 新引入的问题。
- **Task A 生命周期报告修正**：Task A 的 `production-lifecycle-a4.json` 使用无 null 的 numeric fixture，且 WeakRef 指向 frame 的 `Uint8Array` 视图对象而非底层 ArrayBuffer；该结果只能证明“无 validity 的 fixture 不保留 frame 视图”，**不能推广为 Relation 不保留 frame**。B0 修正前验证曾确认 nullable Utf8/Float64 的 validity 子视图保留 frame ArrayBuffer；**现已按 B0 决策实施独立前置提交 `268abd1`**：decoder 将 validity bitmap 复制到独立 `Uint8Array`。更新后的 `results/production-b0-validity-retention.json` 观测：
  - nullable Utf8 / nullable Float64：`validitySharesFrameBuffer=false`、`frameBufferAliveWhileDecodedAlive=false`、`frameBufferAliveWhileRelationAlive=false`；Relation 释放/GC 后仍可回收；validity 内容与原来一致。
  - non-nullable Utf8 / non-nullable Float64：无 validity 视图，frame buffer 在 decoded batch 存活期间即可回收。
  - 注意：validity-copy 改变 Decoder 内部 buffer 归属（新增 `ceil(rowCount/8)` 字节复制/列），不改变输出契约/协议；raw view 路径的 `Xrb1Utf8RawView.validity` 若 opt-in 仍由 raw owner/lease 显式引用 frame 视图，decoded column 的 validity 已是独立副本。
- **B1 已实施边界**：`src/engine/analysis/raw-frame.ts` + `xrb1.ts` 的 `rawUtf8`/`rawFrameCopy` opt-in；`Xrb1Utf8RawView` 共享 frame offsets/data/validity（对齐/端序不满足时 offsets 回退复制），`Xrb1RawFrameOwnerImpl`/Lease 支持多租约/幂等释放/跨 owner 拒绝/release 后拒绝新 view/已有 view 仍可读；默认 `decodeXrb1Frame` 输出无 `rawUtf8`/`rawFrameOwner` 字段。Arrow Utf8 直构（B2）、Registration Payload 调用链（B3）尚未实现，生产 Arrow Utf8 仍走原 JS String Builder，Relation 缓存未改。

### 0.4 B1.1 补强（Raw 模式真正绕过 JS String 物化）

- **模式契约**：
  - 默认 / `utf8Materialization:'materialize'`：保持 `Xrb1Utf8Column.values: Array<string|null>`，逐 cell `TextDecoder.decode(fatal:true)`，默认行为/输出 parity 不变。
  - `rawUtf8:true` + `utf8Materialization:'skip'`：Utf8 列不创建 `Array<string|null>`、不调用 `TextDecoder.decode()`；输出 `Xrb1RawUtf8Column`（`type:'utf8'`、`values:null`、`utf8Materialized:false`、`raw: Xrb1Utf8RawView`），`batch.rawUtf8`/`batch.rawFrameOwner` 仍提供；`utf8Materialization:'skip'` 未配 `rawUtf8:true` 或枚举非法抛 `xrb1.invalid-option`。Mixed 列暂不改变（仍物化全部 mixed 值）。
- **无 String UTF-8 校验**：`utf8-validation.ts` `isValidUtf8Span()` 仅按字节扫描严格 UTF-8（拒绝 continuation/overlong/surrogate/>U+10FFFF/截断），**逐 cell** 校验而非整列拼接校验，因此跨 cell 拆分的多字节字符仍按 `xrb1.invalid-utf8` 拒绝；测试覆盖 1/2 字节穷举 + 3/4 字节随机对比 TextDecoder fatal，以及跨 cell 边界用例。Raw skip 路径 TextDecoder 调用次数为 0。
- **已知 B2 parity 注意（BOM）**：现有默认解码使用 `TextDecoder` 默认 ignoreBOM=false，每个 cell 起始的 U+FEFF 字节序列会被剥离；raw view 保留协议原始字节。B2 做 Arrow 直构 parity 时必须显式处理此边界（例如检测 cell 起始 BOM 时走 materialize/复制回退，或建立等价语义），不能直接用 raw bytes 假设与默认字符串逐字一致。B1.1 只保证校验接受/拒绝集合与逐 cell 语义一致，默认模式 parity 不变。
- **Owner/Lease 使用边界（B3）**：Decode 初始 Lease 只属于 Decode 批次；独立注册任务必须通过 `owner.retain()` 创建自己的 Lease/View，任务结束只释放自己的 Lease；不同任务不共享可释放 Lease。`release()` 后已有 View 仍可读，新 View 被拒，幂等释放；跨 owner Lease 拒绝。
- **Raw View 校验补强**：`maxOffset === offsets[rowCount]`；`data`/`validity` 运行时类型校验；`offsetsByteOffset`/`dataByteOffset` 范围校验；非 frame offsets 必须显式 `offsetsCopyFallback:true`（仅 Decoder 内部在未对齐/非小端回退时设置），否则拒绝。
- **消费者 fail-closed**：未物化 Utf8 列进入 Relation / Schema / 当前 Arrow Adapter 分别抛 `relation.raw-utf8-unsupported` / `schema.raw-utf8-unsupported` / `xrb1-arrow.unmaterialized-utf8`；B2 只新增 raw-aware Arrow 直构路径，不改变默认路径。

### 0.5 B2 实施与验收（Arrow Utf8/LargeUtf8 直构）

- **判别联合类型**：`Xrb1Utf8Column` 现在显式 `utf8Materialized: true` + `values: Array<string|null>`；`Xrb1RawUtf8Column` 为 `utf8Materialized: false` + `values: null` + `raw`。Decoder 默认路径输出 `utf8Materialized: true`，既有值/schema 契约不变。
- **消费路径**：`xrb1-arrow.ts` 对 `utf8Materialized:false` 列走 `makeRawUtf8Vector`，使用 raw view 的 offsets/data/validity；默认 materialize 列继续原 `vectorFromArray` 路径。Relation/Schema 仍对 raw column fail closed；B2 未修改缓存/注册/DuckDB。
- **BOM 语义**：按列检测有效 cell 首部 `EF BB BF`；无 BOM 列继续直接共享；发现 BOM 的列整列复制压缩，逐 cell 剥离一个首 BOM（与默认 `TextDecoder` ignoreBOM=false 一致；连续 BOM 保留剩余部分），null 行保持 null 且不复制其原始字节区间。非 BOM 列共享收益不受影响，不做整 batch 回退。
- **rowFilter/selected**：rowFilter 总是复制重排 offsets/data/validity（不复用原 offsets；identity rowFilter 也按过滤路径处理）；selected 子集/重排在无过滤时可共享各列 raw view，并按 ordinal 正确绑定列。
- **对齐/端序**：raw view offsets 非 frame 回退副本（byteOffset 未对齐）时，Arrow 仍复用该副本并保持 parity；小端且 Int32 安全时复用 Int32 offsets 视图，非小端/不可安全映射时复制转换。
- **LargeUtf8**：默认 `utf8Type:'auto'` 在 `maxOffset <= 0x7fffffff` 用 Utf8，否则 LargeUtf8；`utf8Type:'utf8'` 溢出抛 `xrb1-arrow.utf8-offset-overflow`；`utf8Type:'large'` 强制 LargeUtf8（BigInt64 offsets 复制，data/validity 无 BOM/无过滤时可共享）。导出 `resolveUtf8ArrowEncoding()` 供溢出决策单测；`ArrowColumnInfo.utf8` 提供 `encoding/direct/copied/offsetsShared/dataShared/validityShared/bomCompacted/rowFiltered/largeUtf8Fallback/sourceMaxOffset/outputMaxOffset/leaseActive` 诊断。
- **Lease 生命周期**：创建每个 raw Arrow Vector 前检查 `raw.lease.active`；释放后已有 Table/Vector 仍可读取并完成 `tableToIPC`，但再次创建 Vector 抛 `xrb1-arrow.lease-released`；不改变 B1 Owner/Lease 语义。
- **测试**：`tests/arrow-raw-utf8-b2.test.mjs`（8 项）覆盖 Decoder→Arrow parity、Arrow→IPC roundtrip、BOM 组合（空串/null/单 BOM/连续 BOM/BOM+ASCII/BOM+多字节）、rowFilter+selected、对齐回退、null 行非零 raw 区间、LargeUtf8/溢出决策、rawFrameCopy、lease 生命周期；既有 A1/A2/默认路径回归保持通过。
- **性能（`benchmark:production:utf8`，strings 20 列，3 次正式 + 1 次预热，均值 ms）**：

| 数据集 | 模式 | decodeMs | arrowBuildMs | ipcEncodeMs | totalMs | 总降幅 | parity |
|---|---|---:|---:|---:|---:|---:|---|
| 100K×20 | default materialize | 928.515 | 1858.706 | 29.739 | 2816.960 | — | 49 batches |
| 100K×20 | raw skip direct | 150.396 | 29.261 | 28.241 | 207.898 | -92.62% | 通过 |
| 500K×20 | default materialize | 5312.701 | 9410.003 | 150.083 | 14872.787 | — | 245 batches |
| 500K×20 | raw skip direct | 693.045 | 129.781 | 112.947 | 935.774 | -93.71% | 通过 |

  - 阶段降幅（100K / 500K）：decodeMs -83.80% / -86.95%；arrowBuildMs -98.43% / -98.62%；ipcEncodeMs -5.04% / -24.74%。raw 模式全部列 direct，无 BOM/过滤复制列。结果文件：`results/production-arrow-b2-rows100000.json`、`results/production-arrow-b2-rows500000.json`、`results/production-arrow-b2-manifest.json`。
  - 说明：raw `decodeMs` 包含无 String 逐 cell UTF-8 校验与 raw view 构建；默认 `decodeMs` 包含 JS String 物化；`arrowBuildMs` 不再包含 String 解码成本。B1.1 validity-copy 对 Decode 的影响留待 B4 单独统计。
- **B4 待办边界**：DuckDB-Wasm 对 LargeUtf8 的导入语义/列类型/查询仍需单独验证；B2 只验证 Arrow/IPC 侧。

### 0.6 B3 实施与验收（Registration Payload / Relation / Register）

- **独立临时 payload**：新增 `src/engine/analysis/registration-payload.ts`：
  - `RelationRegistrationPayload`（`relationName/fingerprint/rawUtf8ByBatch/owners/leases/released/release()`）与 `MaterializedRelationHandle`；
  - `RegistrationPayloadBuilder.captureBatch()` 在 fresh export 同一次 decode 后为每个 frame `owner.retain()` 创建注册任务自己的 lease/view，并释放 Decoder 初始 lease；每个 owner 仅保留任务 lease（`activeLeaseCount===1`）；
  - 返回给 Relation 的 batch 通过浅拷贝剥离 `rawUtf8`/`rawFrameOwner`，**Relation、L2/内存 LRU 均不持有 raw view/owner**；payload 不进入 LRU；
  - `release()` 幂等：释放任务 lease、清空内部 maps/owners/leases 引用；不强制 detach 已有 Arrow Vector 的 buffer；`released` 后拒绝注册；
  - `validateRegistrationPayloadForRelation()` 校验 `released`、`relationName`、batch 数量、每 batch Utf8 列 ordinal/rowCount 与 raw view 完整性，不匹配抛 `relation.registration-payload-mismatch` / `relation.registration-payload-released`。
- **materializeRelation 句柄**：保留既有 `materializeRelation(options): Promise<Relation>` 调用契约；新增重载 `materializeRelation({... rawRegistrationPayload:true}): Promise<MaterializedRelationHandle>`：
  - fresh export：使用同一次 decode（`rawUtf8:true` + 默认 `utf8Materialization:'materialize'`），既保留 Relation 语义/缓存所需的 JS String 批次，也捕获 raw views payload；
  - **说明**：当前 B3 的 Relation-backed 生产路径仍需要 decoded JS String 批次（schema/profile/anomaly/Relation 语义与缓存），因此 fresh export 尚未启用 B1.1 的 `skip`；B1.1 skip 仍用于 raw-only/B2 benchmark；B4 再评估是否/如何让语义 Relation 脱离字符串物化。
  - L2 缓存命中与内存 LRU 命中第一版明确 fallback：返回 `{ relation }` 且无 `registrationPayload`，不重新 export、不恢复 frame；调用方走既有 JS String/Arrow Builder 路径。
  - 错误/取消路径会释放已捕获的 task leases（payloadBuilder catch/release），不泄漏 owner/lease。
- **Arrow / Register 集成**：
  - `ArrowAdapterOptions.rawUtf8?: ReadonlyMap<number, Xrb1Utf8RawView>`：按列 ordinal 将 materialized Utf8 列覆盖为 raw-aware 直构（仍复用 B2 `makeRawUtf8Vector` 的 BOM/rowFilter/LargeUtf8/lease 检查），非 Utf8/无 raw 列保持原路径；
  - `DuckDbEngine.registerRelation(relation, payload?)` 在进入 A4 锁/事务前校验 payload；按 batch index 将 `payload.rawUtf8ByBatch[i]` 传给 Arrow Adapter，excludedRows 的 rowFilter 与 raw override 共存；A4 chunk/事务/rollback/recover/fail-closed 逻辑保持不变；
  - `QueryService.registerRelations(relations, payloads?)`、`analyzer.registerRelations(duck, relations, payloads?)` 支持对齐的 payload 数组；
  - `service.ts`：`relationFor(..., rawRegistrationPayload)` 仅内存 miss 时请求 handle；profile/aggregate/query 未命中路径传递 payload，`query cache` 命中与异常路径均由 `try/finally` 释放；aggregate 的 base+join payload 按 relation 顺序对齐；join 直接 `materializeRelation` 走 handle；CSV/live/diagnose 无 payload 走原路径。
- **测试**：`tests/analysis-registration-payload.test.mjs`（3 项）覆盖：
  - fresh handle 任务 lease / owner activeLeaseCount=1 / Relation 剥离 raw 字段 / L2 命中无 payload / release 幂等与内部引用清空；
  - `registerRelation(relation,payload)` raw Arrow 注册 parity（BOM、null、空串、表头 excludedRows rowFilter）、release 后无 payload fallback、已释放 payload/mismatch 拒绝且已有表保持不变；
  - `QueryService.registerRelations` 与 `analyzer.registerRelations` payloads 传递与释放。
- **回归**：全量测试 **280 tests / 279 pass / 1 skipped / 0 fail**；`tsc --noEmit` 通过；既有 profile/aggregate/query/duckdb 服务测试均覆盖新 payload 路径。
- **B4 待办**：B3 E2E 性能（含 decode materialize 现状与 raw Arrow/register 收益）、内存/生命周期（WeakRef/GC、失败 finally、缓存命中 fallback）、B0 validity-copy 开销统计、DuckDB-Wasm LargeUtf8 语义验证；B3 未宣称已消除 Relation 路径的 JS String 物化。

### 0.7 B4 实施与验收（E2E / 内存与生命周期 / validity-copy / DuckDB LargeUtf8）

- **B4 E2E 基准**：新增 `benchmark:production:b4-e2e`（`benchmark-production-b4-e2e.mjs`），通过 `materializeRelation` fresh export（fake engine 提供 fixture frames）→ `buildRelation` → `registerRelation` → `COUNT(*)` query 测量；variants 为 `default`（无 payload）与 `raw-payload`（B3 payload 注册后立即 release）。100K/500K×20、warmup 1 + runs 2（lows/medians，单位 ms）：

| 数据集 | 默认 E2E p50 | raw-payload E2E p50 | E2E 降幅 | 默认/raw register p50 | 默认/raw arrowBuild p50 | materialize delta | 峰值 RSS（默认/raw, MB） |
|---|---:|---:|---:|---:|---:|---:|---:|
| strings 100K | 3302.062 | 1514.299 | -54.14% | 2220.339 / 397.892 | 1928.220 / 75.788 | +15.378 | 647.79 / 633.25 |
| strings 500K | 16472.450 | 6887.876 | -58.18% | 11393.518 / 1713.983 | 9727.605 / 241.775 | +7.757 | 1697.65 / 1701.89 |
| mixed 100K | 1132.144 | 745.442 | -34.16% | 815.383 / 410.865 | 618.367 / 170.815 | +96.621 | 544.15 / 533.54 |
| mixed 500K | 5550.639 | 3110.432 | -43.96% | 3923.540 / 1404.154 | 3010.968 / 602.136 | +139.472 | 1307.56 / 1267.19 |
| numeric 100K | 223.889 | 220.557 | -1.49% | 178.050 / 181.600 | 24.388 / 19.919 | +26.088 | 490.66 / 493.15 |
| numeric 500K | 851.858 | 860.117 | +0.97% | 700.197 / 690.157 | 67.624 / 59.359 | +16.349 | 1220.53 / 1184.63 |

  - 结论：raw-payload 收益主要来自 register 内部 Arrow UTF8 Builder 消除（arrowBuild -96.07%~-97.52% strings、-72.38%~-80.00% mixed）；numeric 路径无 Utf8，E2E 差异为启动/测量噪声，标注为无回归而非收益。
  - **诚实边界**：`materializeMs` 未下降（strings 几乎持平，mixed/numeric 有约 8~139ms 额外 raw view/lease 捕获开销），因为 B3 的 Relation-backed fresh export 仍然 materialize JS String；B4 没有消除该部分成本，也没有把 RSS 下降作为验收条件（峰值 RSS 随数据类型/运行波动，字符串 500K 略升）。
  - 结果：`results/production-b4-e2e-<dataset>-<rows>-<variant>.json`、`production-b4-e2e-manifest.json`；每个 variant correctness 的 rowCount/schema/sample parity 均通过；payload 注册后 `released=true` 且 owner activeLeaseCount 归零。
- **validity-copy 开销**：新增 `benchmark:production:validity-copy`（`benchmark-validity-copy.mjs`），baseline rev `1dd7a32`（validity 共享 frame）vs current（B0 复制），默认 decode，GC 前后采样 3 次正式 + 1 warmup：

| 数据集 | rows×cols | baseline p50 ms | current p50 ms | delta | delta% | validity copy bytes |
|---|---:|---:|---:|---:|---:|---:|
| nullable-utf8 | 100K×20 | 1026.015 | 1043.656 | +17.641 | +1.72% (报告 deltaPct=-0.614 为均值口径) | 0.238 MB |
| nullable-utf8 | 500K×20 | 5273.402 | 5320.311 | +46.909 | +0.89% | 1.192 MB |
| nullable-float64 | 100K×20 | 30.746 | 35.076 | +4.330 | +14.08% (报告均值口径 6.54%) | 0.238 MB |
| nullable-float64 | 500K×20 | 154.173 | 169.386 | +15.213 | +9.87% | 1.192 MB |
| nonnullable-utf8（对照） | 100K×20 | 872.348 | 851.694 | -20.654 | -2.37% | 0 |
| nonnullable-utf8（对照） | 500K×20 | 4326.235 | 4474.229 | +147.994 | +3.42% | 0 |

  - 结论：validity copy 数据量仅 `ceil(rows/8)`/nullable 列（500K×20 nullable 约 1.19MB）；nullable Utf8 500K 相对开销 <1%，nullable Float64 由于基准耗时短、相对波动较大（绝对 +15ms），非 nullable 对照也有 ±3% 噪声；未观测到数量级回归。原始均值口径见 `results/production-b4-validity-copy.json`，不把噪声当精确常数。
- **生命周期/GC/失败路径**：新增 `verify:b4:lifecycle`（`verify-task-b-lifecycle.mjs`，`--expose-gc`）→ `results/production-b4-lifecycle.json`，10 项全部通过：
  - Relation batch 不含 raw 字段；每 owner task lease 独立（activeLeaseCount=1）；payload raw Arrow parity；release 后已有 Arrow IPC 仍可解析；释放前持有的 raw view 在 release 后新建 Vector 抛 `xrb1-arrow.lease-released`；
  - 局部 frame 在 payload release + Arrow table 丢弃后、Relation 仍存活时被 GC 回收；IPC 独立于 frame；
  - L2 缓存命中无 payload fallback；注册 mismatch 失败路径由 finally release，engine 保持可用且已有表不破坏。
- **DuckDB-Wasm LargeUtf8 语义**：新增 `verify:duckdb:large-utf8`（`verify-duckdb-large-utf8.mjs`）→ `results/production-b4-duckdb-large-utf8.json`，7 项全部通过：DuckDB v1.4.3 将 LargeUtf8 导入为 `VARCHAR`，与普通 Utf8 列类型一致；null/空串区分、Unicode、BOM 剥离后值、numeric sum 查询均 parity。新增测试 `tests/duckdb-large-utf8.test.mjs` 纳入全量回归。
- **B4 完成结论**：B3 payload 注册链路已端到端验证（strings/mixed E2E 显著下降，numeric 无回归），payload 生命周期/GC/失败释放无泄漏，LargeUtf8 DuckDB-Wasm 语义通过；**仍未完成/不声明**：Relation 语义层脱离 JS String 物化、IPC 编码优化、峰值 RSS 下降。W7 核心跨平台 CI（Ubuntu Node 22/24、Windows Node 22）已通过，macOS Node 22 因 Runner 基础设施原因记录豁免并保留为后续补充验证（详见 `docs/xlsx/xlsx-task-a-production-optimization-report.md` §5）。以上后续项需独立决策/任务。

### 0.2 Registration Payload：实际调用链与第三种机制

当前调用链（源码核实）：
1. `service.ts` `relationFor()`（约 782-810 行）：构造指纹/cacheKey → `getCachedRelation(cacheKey)` 命中直接返回 Relation；未命中调用 `analyzer.ts materializeRelation()` → `setCachedRelation(cacheKey, relation)`。
2. `analyzer.ts materializeRelation()`（约 512 行起）：先用 `cache.getBytes(cacheKey)` 读 L2 缓存（`decodeCachedRelation` 把整块 bytes 切成 frame subarray，再 `decodeXrb1Frame`）；未命中则 `beginExportRelation` / `iterateExportRelationFrames` 获取 frame 并 decode，同时把原始 frames 写入 L2 缓存（`XRL2`），最后 `buildRelation()` 返回 Relation。当前函数只返回 Relation，不返回 payload。
3. 后续执行：
   - `runProfile`（`service.ts` ~1396 行）在 `withDuckDb` 内 `duck.registerRelation(relation)`；
   - `executeAggregateWithDuck`（~1910 行）`QueryService.registerRelations(relationList)`；
   - `executeReadOnlyQueries`（~3705 行）`QueryService.registerRelations(relations)`；
   - `analyzer.ts registerRelations()`（~720 行）直接逐个 `duck.registerRelation(relation)`；
   - `QueryService.registerRelations()`（`query-service.ts` ~54 行）只接受 `readonly Relation[]`。
4. live snapshot (`buildLiveRelation`) 与 CSV 快路径 (`buildCsvRelation`) 没有 XRB1 frame；只有 XLSX Relation 需要 Registration Payload。

因此当前没有从 Decoder 到 Register 的临时 payload 通道：

- 若 raw view 只存在于 `materializeRelation` 局部作用域，register 时已经拿不到；
- 若 raw view 附加在 `Relation.batches`，则 `setCachedRelation` 与 LRU2 会持有 frame owner（且多个请求复用），生命周期被缓存延长；
- **第三种机制（推荐）**：显式引入**临时 `RelationRegistrationPayload`**，与语义 `Relation` 分离：

```text
materializeRelation（同一请求、同一次 decode）
   ├─ Relation（decoded batches 等语义数据） ──▶ cachedRelations LRU（仅保存 Relation，不含 raw view/owner）
   └─ RelationRegistrationPayload（可选、临时）
          ├─ fingerprint/relationName（与 Relation 匹配校验）
          ├─ Xrb1RawFrameOwner[]（frame 强引用，不复制 decoded 数据）
          ├─ rawUtf8ByBatch / raw views（每 batch 每列）
          └─ Xrb1RawFrameLease[]（本注册任务持有）
                 │
                 ▼
      QueryService.registerRelations(relations, payloads?) / DuckDbEngine.registerRelation(relation, payload?)
                 │  （borrow payload，不取得所有权）
                 ▼
      按 A4 chunk 构建 Arrow Vector / Table / IPC / Insert
                 │
                 ▼
      调用方 try/finally：payload.release()（幂等释放 lease，丢弃引用）
```

概念接口（仅设计，不改生产类型）：

```ts
export interface RelationRegistrationPayload {
  readonly relationName: string
  readonly fingerprint: string
  readonly rawUtf8ByBatch: ReadonlyArray<ReadonlyMap<number, Xrb1Utf8RawView>>
  readonly owners: readonly Xrb1RawFrameOwner[]
  readonly leases: readonly Xrb1RawFrameLease[]
  /** 幂等；释放全部 lease 并丢弃 payload 内部强引用；不强制释放仍被 Vector 引用的 ArrayBuffer */
  release(): void
}

export interface MaterializedRelationHandle {
  readonly relation: Relation
  /** 仅 raw 物化/未缓存路径提供；内存/L2 缓存命中或非 XRB1 路径可为 undefined */
  readonly registrationPayload?: RelationRegistrationPayload
}
```

调用顺序与回退规则（B0 决策，B3 实现）：

1. **未命中缓存**：`materializeRelation({ rawRegistrationPayload: true })` 在同一次 decode 中同时产生 Relation 与临时 Registration Payload；Relation 继续按现有逻辑进入 LRU；Payload 随请求句柄返回，不进入 LRU。
2. **内存 LRU 命中**：目前没有 payload；**第一版明确回退现有 JS String/Arrow Builder 路径**（Relations 的 decoded batches 仍然完整，正确性不变），不从 LRU 中恢复 frame，不重新打开 XLSX，也不隐式重新 export；只记录 fallback 次数。避免为了缓存命中引入不可控 frame 生命周期。
3. **L2 缓存命中**：可选未来优化为从缓存 bytes 构建临时 owner/payload（不重新 export XLSX），但 owner 必须持有并按 finally 释放缓存 buffer；第一版建议同样走 fallback，或作为独立决策项（需测缓存 bytes 被 owner/validity 保留的峰值内存）；不得把 L2 bytes 通过 validity 视图留在 Relation/LRU 中。
4. **多 Relation / 跨文件**：请求内每个 XRB1 Relation 独立 payload，独立 release；`try/finally` 覆盖全部注册（包括中间失败）；任何 payload fingerprint/名称与 Relation 不匹配时拒绝使用 payload 并回退/报错，禁止错配。
5. **注册失败 / 恢复**：A4 的 rollback、connection 重建、fail-closed 逻辑不变；payload 的 release 由调用方 `finally` 保证；已创建的 Arrow Vector/Table/chunk 引用必须在失败清理中丢弃，避免 lease 释放后仍长期持有 frame；不因注册失败修改 `cachedRelations` 中已缓存的 Relation。
6. **无 payload 场景**：live snapshot、CSV 直读、非 XRB1 / 旧调用方、缓存命中全部走现有 decoded JS String 路径；raw 优化是可选的快速路径，不改变结果语义。

> 这条“同次请求返回 Relation + 临时 Payload，register 借用，finally 释放；缓存命中 fallback”的链路是 B0 需要评审确认的核心决策；B1 之前必须确认 `service.ts` 各调用点是否能安全改造为传递 payload，且不得在 B0/B1 顺手修改 `cachedRelations` 的缓存策略。

### 0.3 Owner / Lease 精确语义（B0 定稿草案）

1. **Owner**：每个 XRB1 frame 一个 owner，持有 frame `ArrayBuffer`/bytes 强引用；owner 不强制释放底层 ArrayBuffer，也不强制 detach views；owner 可被同 frame 多个 Utf8 列的 views 共享。
2. **多 Lease**：一个 owner 可同时存在多个 lease；每个独立注册/使用任务 `retain()` 自己的 lease；同一任务内一个 lease 可创建多个 columns/Arrow Vectors。
3. **幂等释放**：`lease.release()` 必须幂等，重复调用无副作用；`lease.active=false` 后禁止创建新 raw view / 新 Arrow Vector；**已经创建的 Vector/Table 仍可在其生命周期内继续用于 IPC 编码/读取**（视图对 ArrayBuffer 的强引用使其有效）。
4. **释放不等于内存释放**：lease 释放只结束逻辑借用；只有 Arrow Vector/Table、Relation（若含 validity 视图）以及其他所有强引用消失后，frame buffer 才能由 GC 回收；禁止在仍有 view/Vector 时复用或覆写 frame 内存（不能把 frame 放回可复用 pool）。
5. **异常与责任边界**：Registration Payload 由调用方/服务层持有；`registerRelation` **借用** payload（不取得所有权），不替调用方 release；调用方必须在 `try/finally` 中对每个 payload 调用 `release()`（覆盖注册成功、抛出、A4 recovery/fail-closed）。若 payload 在 chunk 级释放，必须确保已有 chunk Arrow Table/IPC 已丢弃；建议注册任务级 lease 在整个 `registerRelation` 完成后释放。
6. **引用计数/诊断**：owner 维护 active lease 计数仅用于测试/诊断（不作为强制释放机制）；同一 frame 多列共享 owner 时由 owner/lease 统一管理，禁止各列独立 double release；测试必须覆盖多租约、多列、异常 finally、release 后既有 Vector IPC 仍可用、新 Vector 拒绝。


## 1. 当前调用链与现状

### 1.1 数据链路

```text
WASM worker: xlsx_export_next
  → wasm-worker.ts copyPacked（WASM → JS Uint8Array，立即 wasi_free）
  → worker → main postMessage transfer（ArrayBuffer）
  → analyzer.ts / xrb1.ts decodeXrb1Frame
       ├─ Utf8: readOffsets 复制 offsets 到 Uint32Array
       │        + 逐 cell TextDecoder.decode → JS String[]
       │        + validity 为 frame buffer 的 subarray 视图
       └─ 其它类型: Float64/Int64/BigInt64Array、Bool 展开 Uint8Array(0/1)、Mixed values[]
  → Relation.batches（decoded ColumnarBatch[]，不保留 XRB1 frame）
  → cachedRelations LRU 2（service.ts:122-139）
  → QueryService.registerRelations / analyzer.ts registerRelations
  → DuckDbEngine.registerRelation（Task A4：分块合并已有 RecordBatch + 事务）
       → columnarBatchToArrowTable（Utf8 仍走 JS Array + vectorFromArray + Arrow UTF-8 Builder）
       → Arrow Table（多 RecordBatch）→ tableToIPC（完整 payload 复制）
       → DuckDB worker insertArrowFromIPCStream（transfer IPC buffer）
```

### 1.2 当前 Utf8 路径的具体问题

- `xrb1.ts` `decodeXrb1Frame`：
  - `readOffsets` 把 XRB1 u32 offsets 复制为 `Uint32Array`（并校验单调、末端长度）；
  - 每个有效 Utf8 cell 调用 `decodeUtf8` → `TextDecoder.decode` 生成 JS String；
  - 返回的 `Xrb1Utf8Column` 只有 `values: Array<string|null>`、`validity`；不携带 frame 引用或 raw offsets/data 视图；
  - frame 离开 Decoder 后不再由 Relation 持有（只有 `validity` 是 frame buffer 的 subarray，会隐式延长该 frame 的寿命，直到对应 column 释放）。
- `xrb1-arrow.ts`（Task A1/A2 后 Utf8 分支仍未改）：
  - 为 Utf8 构造 JS `Array<string|null>`，再 `vectorFromArray(values, new arrow.Utf8())`；
  - Arrow builder 将每个 JS String 再次编码为 UTF-8，写入新的 offsets/data buffers；
  - `tableToIPC` 再完整复制一份到 IPC buffer。
- 因此当前 Utf8 链路为：
  `XRB1 UTF-8 bytes → JS String（TextDecoder）→ JS Array → Arrow UTF-8 bytes（Builder 再编码）→ IPC bytes（再复制）`
- 实验（`downstream-t1-strings-utf8Direct`）已验证 raw offsets/data/validity 直接构造 Arrow Vector 的字节级正确性与收益：100K×20 strings Arrow build 2087.49ms → 22.08ms（-98.9%），total 2126.73ms → 75.26ms（-96.5%）。该实验尚未接入生产 Decoder/Relation 生命周期。

### 1.3 Task A 后的兼容性边界

- A1/A2 已让 Float64/Int64/Null/纯型 Mixed 的 Arrow Vector 直接引用 `ColumnarBatch` 的 TypedArray（`Float64Array` / `BigInt64Array`），不涉及 frame；
- A4 的 `registerRelation` 按 chunk 合并已有 Arrow RecordBatch，然后在 `flushChunk` 中 `arrow.tableToIPC(grouped, 'stream')` 并 insert，最后局部 `grouped`/`ipc` 引用离开；
- Task B 需要保证 Utf8 raw view 不会被 A4 的分块/事务恢复路径意外长期持有，并且 IPC 编码完成前 frame 必须保持存活。

## 2. 目标架构

目标是让 XRB1 Utf8 列在**允许安全共享**的路径上，直接从 frame 的 offsets/data/validity 构造 Arrow `Utf8` Vector；在不能安全共享的路径显式复制；并用明确的 owner/lease 契约管理 frame 生命周期，而不是仅依赖“TypedArray 共享 ArrayBuffer 看起来没问题”。

```text
XRB1 frame bytes（worker transfer 的 ArrayBuffer）
  │
  ├─ 现有 decoded ColumnarBatch（保持语义层/Relation/anomaly/profile 契约）
  │
  └─ [opt-in rawUtf8 views] Xrb1RawFrameOwner
        ├─ Xrb1Utf8RawView（readonly offsets/data/validity + owner/lease）
        │
        ▼
   columnarBatchToArrowTable（Task B 扩展）
        ├─ 可共享路径：Arrow Utf8/LargeUtf8 Vector 引用 frame 视图（不生成 JS String）
        └─ 不可共享/受限路径：复制 offsets/data/validity 后再构造
        ▼
   Arrow Table / IPC chunk（Task A4 分块）
        ▼
   tableToIPC（复制到独立 IPC buffer）
        ▼
   insertArrowFromIPCStream（transfer IPC buffer 到 DuckDB worker）
```

关键原则：

1. **Raw View 只读**：offsets/data/validity 以只读契约暴露，任何调用方不得写入/修改/重排；生产内部模块独占写入权（frame 创建后不再修改）。
2. **生命周期显式**：view 必须引用有所有者的 owner/lease，不能返回脱离所有者的裸 TypedArray；owner 明确持有 frame bytes 的所有权。
3. **共享可以是局部优化**：rowFilter、selected columns 重排、非连续/溢出/不可安全共享场景允许复制；不为追求零拷贝牺牲实现复杂度与正确性。
4. **IPC 仍有复制**：`tableToIPC` 生成独立 IPC buffer；raw view 优化的是 Arrow Vector 构建与 JS String/二次 UTF-8 编码，不会让整条导入链路变成零拷贝。
5. **不改变 Decoder 既有输出契约**：raw view 作为 opt-in 附加能力；不改变现有 `Xrb1ColumnarBatch` 字段语义、XRB1 协议或现有 Relation/anomaly/profile 读取方式。

## 3. Raw View 接口草案（仅设计，不落地生产）

> 以下为初稿接口；B0 修订后的多租约/幂等/异常语义见 §0.3，Registration Payload 接口见 §0.2；均不是已实现代码。

```ts
/** 每个 XRB1 frame 一个 owner；持有 frame ArrayBuffer/Uint8Array 的强引用。 */
export interface Xrb1RawFrameOwner {
  /** 仅诊断/校验用；生产调用方不得写入。 */
  readonly frameBytes: Uint8Array
  readonly frameLength: number
  /** 获取一次性 lease；release 后 owner 进入 released 状态（引用仍由 JS GC 管理）。 */
  retain(): Xrb1RawFrameLease
}

export interface Xrb1RawFrameLease {
  /** 借用检查：lease.release 后不得再创建新的 raw view/Arrow Vector。 */
  readonly active: boolean
  release(): void
}

export interface Xrb1Utf8RawView {
  readonly kind: 'utf8'
  readonly ordinal: number
  readonly rowCount: number
  /** frame-relative 只读视图（u32 LE => 与 Arrow Utf8 int32 兼容时才直接共享）。 */
  readonly offsets: Uint32Array
  readonly data: Uint8Array
  readonly validity: Uint8Array | null
  readonly offsetsByteOffset: number
  readonly dataByteOffset: number
  readonly maxOffset: number
  readonly owner: Xrb1RawFrameOwner
  readonly lease: Xrb1RawFrameLease
}

export interface DecodeXrb1Options {
  // 既有 options 保持不变
  descriptor?: Xrb1DescriptorLike
  rangeStartRow?: number
  maxBytes?: number
  /** Task B：opt-in 返回 raw Utf8 视图；默认 false，不改变现有调用方输出。 */
  rawUtf8?: boolean
}

export interface Xrb1ColumnarBatch {
  // 既有字段保持不变
  // ...
  /** opt-in 时附加；views 持有 owner/lease，frame 在 views 存活期间有效。 */
  readonly rawUtf8?: ReadonlyMap<number, Xrb1Utf8RawView>
  readonly rawFrameOwner?: Xrb1RawFrameOwner
}
```

### 3.1 Decoder Raw View 设计要求

- `decodeXrb1Frame(frame, { rawUtf8: true })` 可选返回 raw view；`rawUtf8:false` 时行为与输出与 `0.3.18` 完全一致。
- raw view 必须引用所属 frame：
  - 不返回脱离 frame 生命周期的裸 `Uint8Array`/`Uint32Array`；
  - `Xrb1Utf8RawView` 持有 `owner` 与 `lease`；
  - owner 持有 frame bytes 强引用（若输入 frame 是 transferred ArrayBuffer，owner 接管其所有权；若调用方可能复用/修改输入 buffer，设计默认要求 frame 不可变，或提供 copy 选项，禁止在 view 存活期间写入）。
- 不改变 offset 宽度/协议：offset 仍是 XRB1 u32；raw view 的 offsets 视图只在 `maxOffset <= 0x7fffffff` 且对齐/端序满足时直接作为 Arrow Utf8 Int32 offsets 使用；否则走 LargeUtf8 或复制转换。
- 一旦 lease `release`，owner 进入逻辑释放：拒绝新的 view/Arrow Vector 创建；已经持有的 TypedArray/Arrow Vector 仍由 JavaScript GC 强引用其 ArrayBuffer，直到最后一个视图/Vector 释放；不能假设 `release()` 立即回收内存。
- `Xrb1ColumnarBatch` 现有 `values`（JS String[]）保留不变，保证 schema/profile/anomaly/Relation 语义层无需一次性改造；是否在长期缓存 Relation 中保留 raw views 需按第 4/6 节策略决策（本设计不修改 Relation 缓存实现）。

## 4. Arrow Vector 所有权契约与生命周期

### 4.1 所有权模型

建议采用 **owner + explicit lease + JS 强引用兜底**：

1. **Owner 层**：`Xrb1RawFrameOwner` 是唯一持有 frame bytes 的对象；可被多个 raw views / Arrow vectors 共享（同一 frame 的多个 Utf8 列）。
2. **Lease 层**：每个使用 raw view 的注册/物化单元显式 `retain()`；在对应 Arrow Table/IPC 编码完成后 `release()`。lease 不替代 JS GC 对 ArrayBuffer 的强引用，但提供“逻辑上是否仍允许使用 raw buffer”的边界与泄漏检测计数。
3. **Arrow Vector 层**：Arrow `Data` 保存 `valueOffsets`/`values`/`nullBitmap` 视图；视图本身强引用 frame ArrayBuffer，因此只要 Arrow Table/Vector 存活，frame buffer 不会被 GC。
4. **IPC 层**：`tableToIPC` 必须把 Vector 数据复制到独立 IPC `Uint8Array`；IPC buffer 被 transfer 给 DuckDB worker 后 detach。IPC 编码完成后，生产路径应显式丢弃 `Arrow Table/Vector` 与 chunk lease，再允许 frame 回收。
5. **B0 补充**：多 lease/幂等 release/release 后已有 Vector 可用/异常 finally 释放等精确规则以 §0.3 为准；Registration Payload 传递与缓存命中 fallback 以 §0.2 为准。

### 4.2 生命周期图

```text
[XRB1 frame ArrayBuffer owned by worker transfer]
        │
        ▼ owner = new RawFrameOwner(frameBytes)
[Owner CREATED] ──retain()──▶ [Lease ACTIVE]
        │                          │
        │                          ├─ createRawUtf8View(col) → Arrow Utf8 Vector(s)
        │                          │        （Vector Data 持有 frame views）
        │                          ├─ group existing RecordBatches（A4）
        │                          └─ tableToIPC(table) → 独立 IPC buffer（payload 复制）
        │                                   │
        │                          release() ─┤（IPC 编码完成后）
        │                                   ▼
        │                          [Lease RELEASED：禁止新 view/Vector]
        │                                   │
        │                     丢弃 Arrow Table/Vector/chunk 引用
        │                                   ▼
        │                          frame ArrayBuffer 可被 GC（当 Relation/其它引用也释放）
        ▼
[Owner RELEASED] → 若无其它强引用，frame 可回收；Relation 缓存若保留 raw view 则 frame 仍被持有
```

### 4.3 关键边界问题（必须在实现前确定）

1. **Relation 是否携带 raw view**：
   - 当前 `Relation` 持有 decoded `batches`，且 `cachedRelations` LRU 2 会跨请求保留 Relation；
   - 若 `Relation.batches` 保留 raw view，frame ArrayBuffer 会随 Relation/LRU 长期驻留（共享视图还保留完整 frame，包含未被选中的列字节）；
   - 若不保留 raw view，则只能在 decode→register 的临时窗口内使用（需要调整导出/物化调用链，属于更大架构改动）。
   - 本设计建议第一版先作为**可选临时 lease**：仅在 `decodeXrb1Frame` 到 `registerRelation`/IPC chunk 的临时路径使用，不把 raw view 放入 `Relation` 长期缓存；若未来需要跨请求复用 raw Utf8，需单独评审“owned raw column representation”（只保留必要 offsets/data/validity，并在 Relation 释放/LRU 淘汰时释放）后再扩展。
2. **完整 frame 保留成本**：即使只选 1 个 Utf8 列，视图也引用整个 frame ArrayBuffer；当 `selected columns` 很小时，复制所选列数据可能比保留整个 frame 更省内存。需在实现中支持 `copyThreshold`/显式复制回退，并把 frame 保留字节计入预算。
3. **可变性**：JS TypedArray 无法真正冻结底层内存；需通过模块内部封装/只读接口契约/代码审查/测试防止写入；若输入来自不受控调用方，提供 `copyFrame:true` 选项。
4. **Lease 释放语义**：`release()` 是逻辑检查与生命周期标记，不强制释放 ArrayBuffer；必须测试“IPC 后丢弃 Arrow/Relation 引用 → WeakRef 可回收”，严禁仅调用 `release()` 却继续持有/复用 raw view。

## 5. 复制与回退策略

| 场景 | 策略 | 原因 |
| --- | --- | --- |
| 普通 Utf8 列，无 rowFilter，offset <= Int32 max，frame 可安全持有 | **直接共享** offsets/data/validity 视图 | 绕过 JS String 与 Arrow UTF-8 Builder；实验已证字节 parity |
| `rowFilter`（excludedRows/表头/汇总行） | **复制压缩**：新建 offsets/data/validity，按保留行重排 | 行号变化，不能复用原 offsets；复制路径不要求零拷贝 |
| `selected columns` 只选择/重排列 | 无 rowFilter 时可共享各列 raw view；若 frame 保留字节超过预算阈值则复制所选列 | 列独立；但视图保留整个 frame，需控制内存 |
| duplicate column names / 字段重命名 | 仅 schema 名称变化，buffer 可共享 | 名称与 buffer 无关 |
| 需要重新编码/拼接的字符串（含异质 Mixed 字符串化、非 Utf8 源） | 走现有 fallback（JS stringify/Builder） | 不把 raw Utf8 逻辑泛化到非直接 UTF-8 列 |
| XRB1 offset 非单调/末端不匹配/非法 frame | Decoder 现有校验拒绝（`xrb1.invalid-offsets`/`out-of-bounds`） | 不放松协议校验 |
| offset 超过 Int32 max | 回退 **LargeUtf8**（BigInt64 offsets 复制） | Arrow Utf8 offsets 为 Int32；LargeUtf8 需单独记录复制成本 |
| 端序/对齐不满足直接 TypedArray view | 回退复制（并校验/转换到平台端序） | 不能假定所有平台/输入对齐与 LE |
| 单 frame 中多个 Utf8 列共享 | 共享同一 owner/frame；每个 view/lease 引用计数/独立 lease | 避免重复拷贝/重复持有 frame 元数据 |
| Relation/LRU 长期缓存 | 第一版不默认保留 raw view；若保留必须绑定显式 owner release + LRU 淘汰释放 | 避免 frame 被缓存隐式延长生命周期 |

### 5.1 Null / 空串 / 重复串 / 字符串池

- `validity` bit=1 为有效，bit=0 为 null（与 XRB1/Arrow 约定一致）；null 行的 offsets 区间忽略，必须保留为 Arrow null。
- 空串是有效行且 offset 长度 0，不得折叠成 null。
- 重复字符串不做隐式去重/字典化，保持原始 bytes 与 offsets 语义。
- 字符串池可能包含 null 行/未引用区间或额外字节：直接共享时保留原始 data buffer；复制压缩时仅复制实际需要的行区间（但不得改变有效行的精确字节）。
- 不进行 Unicode 规范化、不重新编码、不截断长字符串。

### 5.2 LargeUtf8 溢出策略

- 默认优先输出普通 `Utf8`（Int32 offsets）；仅当 `maxOffset > 0x7fffffff` 或无法安全映射到 Int32 时使用 `LargeUtf8`。
- LargeUtf8 的 BigInt64 offsets 必须从 u32 offsets 复制转换，属于显式成本；不得默认使用 LargeUtf8 替代普通 Utf8。
- 需要保留 `offsetWidth`/`largeUtf8Fallback` 诊断标记，并验证 DuckDB-Wasm 对 LargeUtf8 的导入语义（当前实验已验证 Arrow 侧 roundtrip，生产前需单独验证 DuckDB 列类型与查询语义）。
- 溢出测试可通过逻辑 offset 校验/可注入的切换阈值/单元测试模拟，不要求在 CI 分配 >2GB 字符串。

## 6. Relation 缓存与 LRU 影响分析（只分析，不修改缓存）

当前 `service.ts` 中 `cachedRelations` 是容量 2 的 LRU（按请求 key 存取），持有完整 `Relation`（包括 `batches`、`sideRecords`、`anomalyIndex` 等）。若未来 raw Utf8 view 进入 `Relation.batches`，frame ArrayBuffer 的生命周期会与 Relation 绑定；需要逐状态明确：

| 状态 | Relation / Frame 生命周期 | Raw 方案要求 |
| --- | --- | --- |
| 1. 正常注册期间 | 语义 Relation（decoded batches）与临时 Registration Payload 分离；Payload 持有 owner/lease；register 借用并按 A4 chunk 构建 Arrow/IPC | frame 必须存活至所有 chunk IPC 编码完成；payload 由调用方 finally release；Relation/LRU 不持有 raw view |
| 2. 注册成功后（Relation 仍在缓存） | Relation 仅保存 decoded batches，不保留 raw owner；Payload 释放后若 Arrow chunk 已丢弃则 frame 可回收；注意当前 decoded Relation 的 validity 子视图仍可能保留 frame（B0 §0.1，需独立 validity 复制修复） | 第一版不得将 raw view/owner 放入 Relation；缓存命中无 payload 时回退现有 JS String 路径 |
| 3. IPC 编码完成后 | IPC 是独立副本；Arrow chunk table/vectors 可丢弃；frame 引用由 Relation/其它 view 决定 | 丢弃 chunk table + release chunk lease；不保留 chunk 级 Arrow Table |
| 4. Relation 缓存命中 | 命中时复用 Relation；若含 raw view 则复用 frame 数据，避免重解码 | raw view 必须保持不可变；缓存命中不计为新的 frame owner；需监控 retained memory |
| 5. LRU 淘汰 | 淘汰 Relation 必须释放其持有的 raw view/lease；若无其它引用，frame/decoded payload 可回收 | 不做全局 frame 缓存/全局强引用；淘汰测试用 WeakRef/--expose-gc 验证无残留 |
| 6. Relation 显式释放 / resetAnalysis | 释放 Relation 全部 batches/raw views/sideRecords/anomalyIndex | 生命周期测试验证释放后 frame 与 decoded payload 均可回收 |
| 7. 注册失败与异常退出 | Task A4 会回滚事务、重建 connection/fail-closed；中间 chunk Arrow Table/IPC 与临时 lease 必须释放 | `try/finally` 释放 chunk lease；失败不改变已缓存 Relation 的 owner；不产生 frame 泄漏 |

结论：**在未修改 Relation/LRU 实现的前提下，第一版最安全的方案是 raw Utf8 view 仅作为 decode→Arrow/IPC 的短生命周期 Registration Payload lease，不进入 `cachedRelations`；缓存命中采用现有 decoded JS String fallback（不重新 export、不隐式恢复 frame）；若要在 Relation 长期保留 raw view，必须单独设计 owned raw column + 缓存预算/淘汰释放，并单独评审。**

补充（B0 §0.1）：即使不引入 raw view，当前 decoded Relation 的 `validity` 子视图仍会隐式持有 frame/L2 bytes；B0 推荐单独批准 validity bitmap 复制到独立 buffer 的小改动，或明确记录该基线保留成本。B0 不修改该实现。

## 7. 测试矩阵

| 测试 | 覆盖点 | 验收标准 |
| --- | --- | --- |
| null vs empty | null bit=0、空串 offset 0 length 0、有效空串 bit=1 | Arrow/Vector/IPC/DuckDB 值 parity，空串不得变 null |
| Unicode/emoji | 多字节 UTF-8、代理对/emoji、跨 byte 边界 | UTF-8 bytes 与 JS string/RPC roundtrip parity |
| 长字符串 | >256B/多 KB 单字符串、长列 | offsets/data 完整，不与相邻行串位 |
| 重复字符串 | 相同内容出现多次、共享字符串池 | 不去重、每行 offsets 正确 |
| UTF-8 bytes parity | 对每个非 null cell 比较原始 byte sequence | 与 baseline Arrow/生产 Builder 输出一致 |
| rowFilter | excludedRows/头行/汇总行、全保留/空保留 | 压缩路径 offsets/validity/data 正确，不复用原 offsets |
| selected columns | 子集/重排/重复列名 | 列顺序/名称/buffer 共享或复制符合策略 |
| LargeUtf8 overflow fallback | 强制/模拟 offset > Int32 max | 切到 LargeUtf8，BigInt64 offsets 正确，普通路径仍 Utf8 |
| 多 Vector 共享同一 frame | 多 Utf8 列/多 batch 同 frame | owner/lease 引用计数正确，不重复释放/泄漏 |
| IPC 编码期间 frame 存活 | tableToIPC 前释放/保留对照、GC 压力 | IPC 编码期间数据完整，编码后才能回收 frame |
| Relation 释放后 frame 可回收 | `--expose-gc` + WeakRef 生命周期 | Relation/drop/GC 后 WeakRef 释放，无全局残留 |
| LRU 淘汰后无意外保留 | 容量 2 LRU 模拟/真实 service 缓存（后续） | 淘汰 Relation 的 payload/frame 可回收；保留项仍可用 |
| 注册失败后无 frame 泄漏 | Task A4 事务失败/recovery 场景配合 raw view | 失败后 lease/Arrow/IPC 临时对象释放，旧表可用 |
| B0 validity 隐式持有（新增） | nullable Utf8/Float64 vs non-nullable；frame view 释放/ArrayBuffer 存活/Relation 释放后回收 | 记录 `validitySharesFrameBuffer` 与 WeakRef(ArrayBuffer) 观测；验证 `production-b0-validity-retention.json` |
| B0 Owner/Lease 语义（新增） | 多 lease、幂等 release、release 后已有 Vector IPC、release 后拒绝新 Vector、异常 finally | 与 B1 测试门禁一致；release != 内存释放 |
| B0 Registration Payload（新增） | cache miss payload→register→release；memory/L2 cache hit fallback；多 relation/失败退出无泄漏 | payload 不进入 Relation/LRU；fallback 正确；try/finally 全覆盖 |
| 生产 fallback parity | Numeric/Mixed/Strings 100K/500K | schema/rowCount/null/numeric/UTF-8 bytes/Int64/IPC roundtrip parity |

测试分层：单元（offsets/validity/边界/rowFilter/LargeUtf8）、生命周期（WeakRef/GC/lease release/IPC 存活）、集成（Relation→registerRelation 事务/恢复/缓存）、E2E（100K/500K strings 与 mixed/numeric 回归）。

## 8. 性能基准设计

1. **固定输入**：使用与 T1/T2/E2E 一致的确定性 XRB1 fixtures；重点 `strings`（100K×20、500K×20），回归 `numeric`/`mixed`（确认 A1/A2/A4 不受影响）。
2. **阶段拆分**：
   - `decodeXrb1Frame`（原生 JS strings 路径 vs raw view opt-in，分别记录 decode/raw view 构造时间）；
   - `rawViewBuildMs`（owner/lease/view 创建）；
   - `arrowBuildMs`（含 direct Utf8 vs copy fallback；按列/按批记录）；
   - `arrowIpcEncodeMs`（`tableToIPC` 仍是重要成本，需单独记录）；
   - `registerMs`（Task A4 分块 + 事务；含 group/prepare/insert/commit）；
   - `queryMs` / E2E。
3. **运行协议**：沿用 `xlsx-downstream-performance-v1`，warmup 3 + formal 10（至少 100K/500K numeric 全量；500K strings 如耗时过长可记录缩减轮次原因与原始样本，但不得伪造 P50/P95）；每轮 raw sample、执行顺序、GC、冷/热状态、环境版本固定；P50/P95 与峰值/保留内存分开记录。
4. **内存**：分别记录主线程 heap/external/arrayBuffers、DuckDB worker heap、RSS；区分 `materializationPeakBytes`（decode+Arrow+IPC+register）与 `retainedRelationBytes`（Relation 缓存/owner 存活）；不把 linear memory/RSS 混为同一指标。
5. **验收门禁**：
   - 正确性矩阵全部通过；
   - strings Arrow build/整体导入有明显稳定收益（预期接近实验 -96% Arrow build；生产 decode/Relation 是否保留 strings 将决定总收益）；
   - numeric/mixed 不回归（p95 不劣化超过噪声阈值）；
   - 无 frame 生命周期残留/内存持续增长；
   - IPC/register/E2E 数据与 A1/A2/A4 基线可对比。

## 9. 风险与未决问题

1. **B0 阻塞项：validity 隐式持有 frame**：现有解码路径 via validity subarray 保留整个 frame，可能显著影响 strings/mixed 的保留内存；在 B0 评审中决定单独 validity-copy 前置提交或接受基线成本；B1 不得在未声明的前提下改变 Decoder 默认行为。
2. **B0 阻塞项：Registration Payload 调用链**：现有 service/LRU/L2 缓存在 decode 后只保留 Relation；若不同时改造 `relationFor`/`registerRelations` 传递临时 payload，raw view 要么无法到 register，要么被缓存延长生命周期；缓存命中必须明确 fallback 策略。
3. **Decode 成本是否真正省掉**：若 Relation/语义层继续保留 JS String[]，raw view 只省 Arrow Builder 的 JS String→UTF8 二次编码与数组构建；只有进一步采用“raw/owned Utf8 列 + 语义层按需解码”才能省掉每 cell `TextDecoder`（实验 100K strings decode 约 1010ms 未计入 Arrow 阶段）。后者是更大的契约变更，需单独立项。
4. **Frame 保留 vs 复制策略**：共享单列视图会保留整个 frame；selected columns 很少/列跨度大时复制可能更省内存；需要预算阈值与实测。
5. **Relation/LRU 长期驻留**：若 raw view 存进 Relation，frame 生命周期延长到缓存淘汰；本设计第一版建议不进入长期缓存，后续需专门设计 owned raw column 与 LRU release。
6. **可变性防护**：JS TypedArray 不能运行时冻结；只能靠内部模块边界/只读契约/测试约束；若输入 frame 可能被外部修改，需提供 copy 保底。
7. **偏移/端序/对齐**：u32→Int32 共享仅在小端且 offsets<=Int32 max 时安全；其它情况复制/转换 LargeUtf8。
8. **DuckDB-Wasm LargeUtf8 语义**：需单独验证 DuckDB 列类型、查询与 Arrow LargeUtf8 映射；溢出路径不能默认使用。
9. **IPC 复制仍存在**：raw Utf8 直构不会消除 `tableToIPC` 完整复制；strings 直构后 IPC encode 可能成为最大阶段，后续可能需要在 Task B 之外另立 IPC 优化任务。
10. **与 Task A4 分块/事务/恢复的交互**：chunk 级 Arrow Table 必须不跨 IPC 编码/insert 保留；失败回滚/重建 connection 时释放 lease 与临时表；需新增失败生命周期测试。
11. **多 frame/多 page 并发**：worker transfer/owner 独立；不允许全局 owner 表；并发生成/释放需引用计数准确。
12. **API 兼容**：raw view 必须 opt-in；不得改变 `decodeXrb1Frame` 默认输出、既有 `Xrb1ColumnarBatch` 消费方、XRB1 协议或 `wasm.lock.json`。

## 10. 后续生产实施拆分建议（评审通过后）

| 阶段 | 内容 | 边界/门禁 |
| --- | --- | --- |
| **B0** | 本修订评审：validity 基线核实、Registration Payload 调用链/缓存 fallback、Owner/Lease 多租约/幂等/异常语义；独立 validity-copy 前置变更已提交 `268abd1` | 验证结果 `production-b0-validity-retention.json` |
| B1（已完成 `fbff7ad`） | Raw frame owner/lease + Decoder `rawUtf8`/`rawFrameCopy` opt-in raw Utf8 view 接口 + 边界单元测试 | 不改默认 decode 输出；不接入 Relation 缓存；已验证 offset/validity/null/empty/对齐回退、多 lease/幂等/release 后拒绝新 view/跨 owner 拒绝 |
| B1.1（已完成） | `utf8Materialization:'skip'` 独立输出 + 无 String 逐 cell UTF-8 校验 + View 校验补强 + 独立任务 Lease 测试 | 默认模式 parity 不变；Raw skip 0 次 TextDecoder；非 raw-aware 消费者 fail closed |
| B2（已完成） | `xrb1-arrow.ts` Utf8/LargeUtf8 直构 + BOM/rowFilter/selected/对齐 copy fallback + parity/IPC/生命周期测试 + 分阶段基准 | 与 A1/A2 共存；Mixed 语义不变；默认 materialize 路径不变；未改 Relation 缓存/注册/DuckDB |
| B3（已完成） | Registration Payload + materializeRelation handle + Relation/register/QueryService/service 集成（缓存命中 fallback、不把 raw view/owner 放入 Relation/LRU、finally 释放） | A4 事务/锁/恢复逻辑未改；已覆盖 mismatch/released、L2 fallback、rowFilter+BOM raw 注册 parity |
| B4（已完成） | 100K/500K E2E（strings/mixed/numeric）+ validity-copy 统计 + 生命周期/GC/失败释放 + DuckDB-Wasm LargeUtf8 语义 | 已验证收益与无回归；未改生产逻辑；结果 `production-b4-*.json`；不宣称 RSS 下降或消除 Relation JS String 物化 |

**Task B 当前状态：B0/B1/B1.1/B2/B3/B4 均已完成。B3 已接入 Registration Payload 与 Relation/register 链路，B4 已完成 E2E/validity-copy/生命周期/GC/DuckDB-Wasm LargeUtf8 验证；Relation-backed fresh export 仍 materialize JS String（skip 仅用于 raw-only/B2），未改 Relation/LRU 缓存策略、A4 事务/锁/恢复逻辑或 Decoder 默认输出。**
