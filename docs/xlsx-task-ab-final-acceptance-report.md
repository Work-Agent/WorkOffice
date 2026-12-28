# Task A + Task B 最终验收报告（P0 交付闭环）

生成日期：2026-12-28  
验收范围：Task A（A1/A2/A3/A4）+ Task B（B0/B1/B1.1/B2/B3/B4）+ W7 验收规则与文档  
当前分支：`feat/file-analysis` → 目标合并分支：`main`  
基线：`1dd7a32`（Task A 实验阶段基线）；`main` merge-base：`45c729c5ed8b57731e9df248a9cfbc7358317995`

> **验收结论**：Task A + Task B 的实现、测试、生命周期、性能和兼容性已形成可审计闭环；P0 允许进入 Task A/Task B 合并评审。W7 核心门禁（Ubuntu Node 22/24、Windows Node 22）已通过，macOS Node 22 按基础设施豁免保留为后续补充验证（详见 Task A 报告 §5）。本报告不把 Relation-backed 路径的 JS String 物化宣称为已消除，也不宣称峰值 RSS 下降。

## 1. 完整提交列表与 commit range

### 1.1 Task A + Task B 提交范围

范围：`1dd7a32..d83cd0e`（17 个提交；本报告文档提交不改变代码验收范围）。

| 阶段 | Commit | 说明 |
|---|---|---|
| A1 | `a748b51` | perf(xlsx): add direct Arrow construction for numeric and null columns |
| A2 | `e834d97` | perf(xlsx): add direct Arrow construction for homogeneous mixed columns |
| A3 | `01da15d` | docs(xlsx): evaluate raw bool bitmap Arrow path（不进入生产实现） |
| A4 | `88799c6` | perf(xlsx): add transactional chunked DuckDB relation registration |
| B 设计 | `c3fd3a7` | docs(xlsx): design Utf8 raw buffer Arrow integration |
| Task A 报告 | `a736671` | docs(xlsx): add Task A production optimization acceptance report |
| B0 | `cbf2da8` | docs(xlsx): revise B0 raw UTF-8 lifecycle design |
| B0 fix | `268abd1` | fix(xlsx): detach decoded validity bitmap from XRB1 frame |
| B1 | `fbff7ad` | feat(xlsx): add opt-in raw Utf8 frame view with owner lease |
| B0/B1 状态 | `89b8976` | docs(xlsx): record B0 validity fix and B1 implementation status |
| B1.1 | `68f720c` | feat(xlsx): skip Utf8 string materialization in raw view mode |
| B0 测试补强 | `c42b784` | test(xlsx): compare copied validity bitmap with raw frame bytes |
| B2 | `c6f58f6` | feat(xlsx): build Arrow Utf8/LargeUtf8 vectors from raw XRB1 views |
| B3 | `b5dfd9c` | feat(xlsx): wire temporary registration payload through relation register |
| B4 | `ba123ce` | test(xlsx): add B4 e2e lifecycle and LargeUtf8 verification |
| W7 规则 | `2e9baa1` | docs(xlsx): record W7 core CI pass and macOS infrastructure waiver |
| P0 失败路径补强 | `d83cd0e` | test(xlsx): cover payload decode failure and concurrent registration |

Task A + Task B 切片 diff：`1dd7a32..d83cd0e`，**82 files changed, +43,360 / -151**。

### 1.2 当前分支相对目标合并分支 `main` 的差异摘要

- `main..feat/file-analysis`：**47 commits ahead**（本报告提交后为 48）；merge-base `45c729c5...`；
- 全分支 diff（`main...HEAD`）：**385 files changed, +167,867 / -591**（包含 `feat/file-analysis` 上此前全部特性，不只 Task A/B）；
- 分类摘要（文件数 / 增删行）：
  - `packages/xlsx/src/engine/analysis`：20 files，+17,353 / -0
  - `packages/xlsx/src (other)`：63 files，+8,029 / -464
  - `packages/xlsx/tests`：73 files，+16,028 / -2
  - `packages/xlsx/benchmarks`：160 files，+104,581 / -0
  - `packages/xlsx/rust`：19 files，+6,650 / -6
  - `packages/xlsx (other)`：27 files，+6,833 / -109
  - `docs`：13 files，+6,972 / -0
  - `.github`：1 file，+76 / -0
  - `root scripts`：6 files，+1,172 / -9
  - `repo other`：3 files，+173 / -1
- 约束核对：版本保持 `0.3.18`；`wasm.lock.json` 未变；C2b Direct Reader / XRB1 协议 / Rust 编码路径 / WASM 分发方式未改；未引入 Native Sidecar；未改 `@work-studio/sdk`、宿主或 `vendor/genoffice`。

## 2. B2 / B3 / B4 实现报告

### 2.1 B2：Arrow Utf8/LargeUtf8 直构（`c6f58f6`）

- **实现文件**：`xrb1.ts`（判别联合 `utf8Materialized`、raw 列）、`xrb1-arrow.ts`（`makeRawUtf8Vector`、`resolveUtf8ArrowEncoding`、`ArrowUtf8BuildInfo`、`rawUtf8` 覆盖选项）、`raw-frame.ts` / `utf8-validation.ts`（B1/B1.1 前置）。
- **能力**：
  - `utf8Materialized:false` 列直接从 raw view 的 offsets/data/validity 构造 Arrow Utf8/LargeUtf8 Vector，不再进入 `vectorFromArray` 字符串数组 Builder；
  - BOM 按列检测：无 BOM 列直接共享；有 BOM 列整列复制压缩，逐 cell 剥离一个首 BOM（与默认 `TextDecoder` ignoreBOM=false 语义一致），null 行不复制原始区间；
  - `rowFilter` 复制重排 offsets/data/validity；`selected columns` 支持子集/重排并按 ordinal 绑定；
  - 对齐/端序不满足直接共享时复制回退；`utf8Type: auto | utf8 | large`，Int32 溢出显式转 LargeUtf8 或抛 `xrb1-arrow.utf8-offset-overflow`；
  - 创建 Vector 前检查 `raw.lease.active`；release 后已有 Table/Vector 可 IPC，新 Vector 抛 `xrb1-arrow.lease-released`；
  - `ArrowColumnInfo.utf8` 记录 `encoding/direct/copied/offsetsShared/dataShared/validityShared/bomCompacted/rowFiltered/largeUtf8Fallback/sourceMaxOffset/outputMaxOffset/leaseActive`。
- **测试**：`tests/arrow-raw-utf8-b2.test.mjs`（8 项）覆盖值 parity、IPC roundtrip、BOM、rowFilter/selected、对齐回退、null 非零 raw 区间、LargeUtf8/溢出决策、`rawFrameCopy`、lease 生命周期；`tests/duckdb-large-utf8.test.mjs`（1 项）验证 DuckDB-Wasm LargeUtf8 语义。
- **基准**：`benchmark:production:utf8`（raw-only skip vs default materialize）与 B3/B4 E2E；结果见 §4。
- **边界**：B2 只新增 raw-aware Arrow 路径；默认 materialize 路径、Mixed 语义、Relation 缓存与 DuckDB 注册调用链未变；`tableToIPC` 仍是完整复制，不宣称全链路零拷贝。

### 2.2 B3：Registration Payload / Relation / Register 集成（`b5dfd9c`）

- **新增**：`registration-payload.ts`（`RelationRegistrationPayload`、`MaterializedRelationHandle`、`RegistrationPayloadBuilder`、`releaseRegistrationPayloads`、`validateRegistrationPayloadForRelation`）。
- **生命周期**：
  - fresh export 的 `materializeRelation({ rawRegistrationPayload:true })` 同一次 decode 产生 Relation + 临时 payload；
  - 每个 frame owner 由 decoder 创建；payload 通过 `owner.retain()` 创建注册任务自己的 lease/view，并释放 decoder 初始 lease；每个 owner 仅保留任务 lease；
  - 返回给 Relation 的 batch 剥离 `rawUtf8`/`rawFrameOwner`，Relation / 内存 LRU / L2 缓存均不持有 raw；
  - L2/内存缓存命中第一版明确 fallback：无 payload，走既有 JS String/Arrow Builder 路径；
  - payload `release()` 幂等，释放任务 lease、清空内部 maps/owners/leases；`released` 后拒绝注册；不强制 detach 已存在 Vector 的 buffer。
- **校验与错误码**：`relation.registration-payload-released`、`relation.registration-payload-mismatch`；校验 relationName、batch 数量、Utf8 列 ordinal/rowCount/raw view 完整性。
- **注册/服务接入**：
  - `ArrowAdapterOptions.rawUtf8` 按 ordinal 将 materialized Utf8 列覆盖为 raw-aware 直构；
  - `DuckDbEngine.registerRelation(relation, payload?)` 在进入 A4 锁/事务前校验 payload；按 batch index 使用 `payload.rawUtf8ByBatch[i]`，excludedRows rowFilter 与 raw override 共存；A4 分块/事务/rollback/recovery/fail-closed 逻辑未改；
  - `QueryService.registerRelations(relations, payloads?)`、`analyzer.registerRelations(..., payloads?)` 支持对齐 payload 数组；
  - `service.ts` profile/aggregate/query 路径传递 payload；query cache 命中、异常、批量隔离、JOIN payload 对齐均由 `try/finally` 幂等释放；CSV/live/diagnose 无 payload 走原路径。
- **测试**：`tests/analysis-registration-payload.test.mjs`（5 项）覆盖 handle/lease/Relation 剥离/L2 fallback/release 幂等、register parity（BOM/null/空串/excludedRows）、QueryService/analyzer 传递、fresh export decode 失败释放 task lease 与导出资源、并发同名 payload 注册串行安全。
- **重要边界**：Relation-backed fresh export 仍使用 `rawUtf8:true + utf8Materialization:'materialize'`，因为 Relation 语义层/缓存仍依赖 JS String 批次；B3 未宣称消除 Relation 路径的字符串物化；`utf8Materialization:'skip'` 仅用于 raw-only/B2。

### 2.3 B4：E2E / 生命周期 / validity-copy / DuckDB LargeUtf8（`ba123ce`）

- **新增脚本/结果/测试**：
  - `benchmark-production-b4-e2e.mjs` → `results/production-b4-e2e-*.json` / manifest；
  - `benchmark-validity-copy.mjs` → `production-b4-validity-copy.json`；
  - `verify-task-b-lifecycle.mjs`（`--expose-gc`）→ `production-b4-lifecycle.json`；
  - `verify-duckdb-large-utf8.mjs` → `production-b4-duckdb-large-utf8.json`；
  - `tests/duckdb-large-utf8.test.mjs`。
- **结果摘要**：
  - E2E strings 100K/500K E2E p50 分别下降 54.14%/58.18%，mixed 下降 34.16%/43.96%，numeric 在噪声内无回归；收益主要来自 register 内部 Arrow Utf8 Builder 消除（arrowBuild -96.07%~-97.52% strings、-72.38%~-80.00% mixed）；`materializeMs` 未下降，Relation 路径仍物化字符串；
  - validity-copy：500K×20 nullable Utf8 p50 5273.402→5320.311ms（均值口径约 +0.89%，copy 约 1.19MB）；nullable Float64 绝对 +15.2ms（短基准相对波动较大）；非 nullable 对照有 ±3% 噪声；未观测数量级回归；
  - 生命周期 10/10：Relation 不含 raw 字段、任务 lease 独立、payload raw Arrow parity、release 后已有 IPC 可用、release 后新 Vector 拒绝、Relation 存活时 frame 可 GC、L2 fallback 无 payload、失败 mismatch finally release、engine 保持可用；
  - DuckDB-Wasm LargeUtf8 7/7：DuckDB v1.4.3 导入为 VARCHAR，与 Utf8 列类型一致；null/空串/Unicode/BOM/numeric sum parity。
- **边界**：B4 未改生产逻辑；不宣称 RSS 下降；不宣称 Relation JS String 物化已消除；IPC 编码仍是完整复制。

## 3. 最终测试与 TypeScript 检查报告（P0 重新执行）

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `pnpm --filter @workstudio/plugin-xlsx typecheck`（`sync-renderer` + `tsc --noEmit`） | **通过**，退出码 0 |
| 全量测试 | `node --test tests/*.test.mjs` | **283 tests / 282 pass / 1 skipped / 0 fail / 0 cancelled**，约 64.1s |
| Task A 生命周期 | `node --expose-gc .../verify-production-lifecycle.mjs` | **14/14 通过** |
| B0 validity | `node --expose-gc .../verify-utf8-validity-retention.mjs` | **6/6 通过** |
| Task B 生命周期 | `node --expose-gc .../verify-task-b-lifecycle.mjs` | **10/10 通过** |
| DuckDB LargeUtf8 | `node .../verify-duckdb-large-utf8.mjs` | **7/7 通过** |
| B2 单元测试 | `tests/arrow-raw-utf8-b2.test.mjs` | 8/8 通过 |
| B3 单元测试 | `tests/analysis-registration-payload.test.mjs` | 5/5 通过 |
| B1/B1.1/B0 测试 | `xrb1-raw-utf8-view` / `xrb1-raw-utf8-no-materialize` / `xrb1-validity-detach` | 4 + 5 + 2 通过 |

备注：1 个 skipped 为既有环境相关跳过项，非本次改动新增失败。

## 4. 最新性能对比报告（按阶段/归因分层）

> 不同基准使用不同 harness 与 fixture，不能跨 harness 直接相加；以下分项列出，并明确每层优化来源。原始 JSON 位于 `packages/xlsx/benchmarks/xlsx-materialization/results/`。

### 4.1 JS String 物化消除（raw-only：B1.1 + B2）

`benchmark:production:utf8`，strings 20 列，raw skip direct vs default materialize，3 formal + 1 warmup 均值 ms：

| 数据集 | 模式 | decodeMs | arrowBuildMs | ipcEncodeMs | totalMs | 总降幅 |
|---|---|---:|---:|---:|---:|---:|
| 100K×20 | default | 928.515 | 1858.706 | 29.739 | 2816.960 | — |
| 100K×20 | raw skip direct | 150.396 | 29.261 | 28.241 | 207.898 | -92.62% |
| 500K×20 | default | 5312.701 | 9410.003 | 150.083 | 14872.787 | — |
| 500K×20 | raw skip direct | 693.045 | 129.781 | 112.947 | 935.774 | -93.71% |

- 阶段降幅（100K/500K）：decodeMs -83.80%/-86.95%；arrowBuildMs -98.43%/-98.62%；ipcEncodeMs -5.04%/-24.74%。
- 归因：该基准走 raw-only skip 路径，收益 = **JS String 物化消除（decode）+ Arrow Utf8 Builder 消除（arrow）+ 直接共享 offsets/data/validity**；IPC `tableToIPC` 仍完整复制（IPC 字节 ~53.3MB / ~266.6MB），不是零拷贝链路。
- 注意：该路径不是当前 Relation-backed 生产路径；B3 生产路径仍 materialize JS String。

### 4.2 Relation-backed 生产 E2E：default vs B3 raw-payload（B4）

`benchmark:production:b4-e2e`，100K/500K×20，warmup 1 + runs 2，p50 ms：

| 数据集 | default E2E | raw-payload E2E | E2E 降幅 | default/raw register wall | default/raw arrowBuild | materialize delta | 峰值 RSS 默认/raw MB |
|---|---:|---:|---:|---:|---:|---:|---:|
| strings 100K | 3302.062 | 1514.299 | **-54.14%** | 2220.339 / 397.892 | 1928.220 / 75.788 | +15.378 | 647.79 / 633.25 |
| strings 500K | 16472.450 | 6887.876 | **-58.18%** | 11393.518 / 1713.983 | 9727.605 / 241.775 | +7.757 | 1697.65 / 1701.89 |
| mixed 100K | 1132.144 | 745.442 | **-34.16%** | 815.383 / 410.865 | 618.367 / 170.815 | +96.621 | 544.15 / 533.54 |
| mixed 500K | 5550.639 | 3110.432 | **-43.96%** | 3923.540 / 1404.154 | 3010.968 / 602.136 | +139.472 | 1307.56 / 1267.19 |
| numeric 100K | 223.889 | 220.557 | -1.49% | 178.050 / 181.600 | 24.388 / 19.919 | +26.088 | 490.66 / 493.15 |
| numeric 500K | 851.858 | 860.117 | +0.97% | 700.197 / 690.157 | 67.624 / 59.359 | +16.349 | 1220.53 / 1184.63 |

- 归因：B3 raw-payload 收益主要是 **register 内部 Arrow Utf8 Builder/UTF-8 拷贝消除与直接共享**；`materializeMs` 未下降（B3 fresh export 仍 materialize 字符串）；numeric 差异为噪声视为无回归。
- 内存：B4 记录 peaks（RSS/heap/external/arrayBuffers/worker heap）；**不把 RSS 下降作为验收条件**，strings 500K 峰值 RSS 略升，numeric/mixed 部分下降，未发现数量级泄漏回归。

### 4.3 Task A 阶段与 A4 注册/E2E

- **A1 numeric Arrow 直构**（`benchmark:production:arrow`，warmup 3 + formal 10）：
  - 100K×20 build 190.30→24.82ms（-87.0%），total 208.80→53.55ms（-74.4%）；
  - 500K×20 build 720.75→85.27ms（-88.2%），total 788.09→168.75ms（-78.6%）；
  - 共享 `Float64Array`/`BigInt64Array` 与 validity ArrayBuffer；A2 types 无显著收益且无回归（451.44 vs 454.28ms）。
- **A4 分块注册**（`benchmark:production:registration`）：
  - numeric 100K wall 732.65→164.36ms（-77.6%）；500K 3613.61→719.46ms（-80.1%）；
  - mixed 100K 1555.30→925.13ms（-40.5%）；strings 100K 4094.26→2427.50ms（-40.7%）。
  - 50K 行/16MB 双上限；IPC bytes numeric ≤8.01MB、mixed ≤11.71MB、strings ≤15.61MB（A4 结果）。
- **A4 E2E**（`benchmark:production:e2e`，500K×20）：
  - numeric 3405.01→802.88ms（-76.4%）；mixed 12659.86→5851.74ms（-53.8%）；strings 23576.45→16113.60ms（-31.7%）。
- **B0 validity-copy 开销**（`benchmark:production:validity-copy`，baseline `1dd7a32` vs current，3 runs + 1 warmup）：
  - nullable Utf8 500K×20 p50 5273.402→5320.311ms（均值口径约 +0.89%，copy 1.192MB）；
  - nullable Float64 500K×20 154.173→169.386ms（绝对 +15.2ms，短基准相对波动约 +10%）；
  - 非 nullable 对照 500K +2.95%，说明小幅噪声；未观测数量级回归。
- **Layer 归因总结**：
  - **消除 JS String 物化**：B1.1/B2 raw-only benchmark（decodeMs -83.8%~-86.95%）；B3 Relation-backed 生产路径尚未消除。
  - **减少 Arrow Builder 编码**：A1/A2 numeric/mixed 直构；B2/B3 Utf8 raw 直构（register arrowBuild -72%~-97.5%）。
  - **减少 Buffer 复制**：B1/B2 offsets/data/validity 直接共享（无 BOM/rowFilter 时）；IPC `tableToIPC` 仍完整复制；rowFilter/BOM/LargeUtf8 显式复制回退。
  - **减少 DuckDB 注册成本**：A4 分块事务注册 + B3 raw payload 注册（B3/B4 register wall strings 500K 11393.518→1713.983ms，-84.96%）。
  - **不声明**：峰值 RSS 降低、Relation 语义层脱离 JS String、全链路零拷贝。

## 5. 兼容性与失败路径审计

### 5.1 Task A 与 Task B 兼容性

| 审计点 | 结论 | 证据 |
|---|---|---|
| A1/A2 Arrow 路径与 B2 Raw Utf8 Vector | 兼容：列类型分派互不覆盖；`rawUtf8` override 仅作用于 materialized Utf8 列，numeric/mixed 仍走 A1/A2 直构/既有路径 | `analysis-arrow-direct`（4）、`analysis-arrow-mixed-direct`（3）、`arrow-raw-utf8-b2`（8）、全量 283 测试 |
| B0 validity 脱离 frame 与默认 Decode 语义 | 兼容：validity 复制到独立 buffer，值与 validity 字节 parity 保持；默认 Decode 输出契约不变 | `xrb1-validity-detach`（2）、`xrb1-raw-utf8-no-materialize` 默认 parity、`verify-utf8-validity-retention` 6/6 |
| B1/B1.1 Owner/Lease 与 B2/B3 实际使用 | 兼容：Decode 初始 lease 仅归 decode；任务通过 `owner.retain()` 创建独立 lease；release 幂等；已有 Vector 可 IPC、新 Vector 拒绝；跨 owner/越界拒绝 | `xrb1-raw-utf8-view`（4）、`xrb1-raw-utf8-no-materialize`（5）、`arrow-raw-utf8-b2` lease 用例、`verify-task-b-lifecycle` 10/10 |
| B3 注册失败/并发/重试与重复释放/过早释放 | 设计上安全：payload 无进入缓存；`release()` 幂等；service/profile/aggregate/query 在 `finally` 释放；`executeReadOnlyQueries`/`executeAggregateWithDuck` 注册完成即释放；engine 注册锁覆盖完整事务；独立任务应各自持有 payload/lease | A4 失败/恢复/并发测试 4 项、`analysis-registration-payload` 5 项（含新增 decode 失败释放、并发同名 payload 注册）、`verify-task-b-lifecycle` 10/10 |
| B4 缓存淘汰是否影响正在使用的 Raw Buffer | 无路径：`cachedRelations` LRU 只保存 Relation；materialize 已从 batch 剥离 rawUtf8/rawFrameOwner；payload 不进入 LRU/L2；L2/内存命中 fallback 无 payload；注册/查询使用独立 IPC/DuckDB 表；Release 只由请求 `finally` 控制 | 代码 invariant（`service.ts` cachedRelations/relationFor、`analyzer.ts` captureBatch/strip、`registration-payload.ts`）；`production-lifecycle-a4` 14/14（LRU 模拟/释放）；`production-b4-lifecycle` 10/10（L2 fallback/frame GC）；**残余测试缺口**：未做 service 级并发 “缓存淘汰 + 查询进行中” 注入测试；由于 cache 不持有 raw，风险低，但若未来引入 cache-owned raw column 必须新增该测试 |

### 5.2 失败路径测试审计（对应 P0 三个重点）

| 失败路径 | 当前覆盖 | 结论/残余风险 |
|---|---|---|
| Decode 失败释放正确资源 | 新增 `analysis-registration-payload` 用例：第一帧捕获 payload 后第二帧损坏，断言 task lease activeLeaseCount 归零且 `export_relation_release` 被调用；materialize catch 释放 payloadBuilder/abort writer/release export | 已覆盖；通过 |
| Arrow 构建失败 Lease 处理 | B2 release 后新 Vector 抛 `xrb1-arrow.lease-released`；B1.1 释放后拒绝新 raw view；B4 lifecycle release 后已有 IPC 可用/新 Vector 拒绝；raw view 输入校验拒绝非法 offsets/data | 已覆盖 lease 语义与主要校验；未单独注入 “第 1 列 Vector 已构建、第 2 列抛错” 的局部失败；错误为局部对象作用域，无共享状态，残余风险低 |
| IPC 编码失败资源泄漏 | A4 注册失败（Insert/Arrow 构建/Worker 超时/connection recovery fail）覆盖 rollback/recover/fail-closed；IPC table/bytes 为局部变量；payload 由 finally 释放 | 未单独注入 `tableToIPC` 本身抛出失败的测试；现有代码无跨调用保留 IPC 临时对象，残余测试缺口需记录 |
| DuckDB 注册失败可恢复 | A4：Insert 失败 rollback 恢复旧表/无残留/新 connection；本地 Arrow 构建失败仍 rollback/recover；recovery fail closed；Worker 超时/崩溃新实例恢复；B4 mismatch/finally release + engine 可用 | 已覆盖并通过（`analysis-duckdb-registration` 7 项，`verify-task-b-lifecycle`） |
| 同名 Relation 并发注册安全 | A4 并发同名串行化结果确定、不同表名无串扰；新增 B3 并发同名 payload 注册（两个独立 payload，engine 锁串行，各自释放，查询结果一致） | 已覆盖并通过；同一 payload 不应被两个独立并发任务共享（B0 契约：每任务独立 `retain()`/payload） |
| Cache eviction 是否影响正在执行查询 | Task A lifecycle LRU 模拟 14 项；B3 L2 命中 fallback 无 payload；B4 lifecycle L2 fallback/frame GC；代码 invariant：cache 只存 Relation，不含 raw | 无 cache-owned raw 失效路径；未做 service 级并发淘汰注入测试，作为残余测试缺口记录 |
| Raw View 释放后非法创建新 Vector | B1.1 跨 owner/release 校验；B2 `xrb1-arrow.lease-released`；B4 lifecycle 释放前 raw view 再建 Vector 拒绝 | 已覆盖并通过 |

## 6. 结论与合并建议

- **P0 结论**：Task A + Task B 已完成最终验收材料闭环；代码兼容性、lease 生命周期、B3 注册失败/并发、B4 性能与 LargeUtf8 语义均有可重复测试与结果归档；最新全量测试 283/282/1 skipped/0 fail，TypeScript 通过。
- **已知边界**：
  1. Relation-backed fresh export 仍 materialize JS String；B1.1 skip 仅用于 raw-only/B2；P2 才考虑 Relation 语义层跳过字符串物化（需单独立项，不直接改 Relation）。
  2. `tableToIPC` 仍是完整复制；不宣称全链路零拷贝；P3 评估 IPC/内存瓶颈。
  3. 峰值 RSS 不保证下降；B4 只记录实测。
  4. W7 macOS Node 22 执行因 GitHub 托管 Runner 不可用而豁免，保留后续补跑；真实执行失败不适用豁免。
  5. 未单独注入 `tableToIPC` 失败与 service 级并发 cache eviction 的失败测试；当前代码 invariant 下无已知泄漏/失效路径，但作为后续若修改相关链路时的优先补测项。
- **合并建议**：Task A + Task B 可按 W7 核心门禁通过 + macOS 基础设施豁免条件进入合并评审；合并评审重点核对本报告 §1 提交范围、§2 实现边界、§5 失败路径残余缺口，不在 P0 阶段启动 P2 Relation 重构或 P3 IPC 优化。
