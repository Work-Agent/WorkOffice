# Task A 生产优化验收报告（A1 / A2 / A3 / A4）

> **当前验收状态（W7 规则调整）**：核心跨平台 WASM CI 已通过 Ubuntu Node 22、Ubuntu Node 24、Windows Node 22；macOS Node 22 因 GitHub 托管 Runner 资源无法分配而未执行，按 CI 基础设施限制记录豁免，不属于测试失败。Task A 状态由「等待 W7 全部通过」调整为「**核心 CI 通过，macOS 基础设施豁免后可合并**」；W7 保留为跨平台验收项，macOS 结果保留为后续补充验证项，Runner 可用时补跑。

基线提交：`1dd7a32`（实验阶段）
实现提交：
- A1：`a748b51` `perf(xlsx): add direct Arrow construction for numeric and null columns`
- A2：`e834d97` `perf(xlsx): add direct Arrow construction for homogeneous mixed columns`
- A3：`01da15d` `docs(xlsx): evaluate raw bool bitmap Arrow path`（不修改生产代码）
- A4：`88799c6` `perf(xlsx): add transactional chunked DuckDB relation registration`
- Task B 设计：`c3fd3a7` `docs(xlsx): design Utf8 raw buffer Arrow integration`（仅设计）

约束核对：
- 插件版本保持 `0.3.18`，未单独升级/打包/发布；
- `wasm.lock.json` 未变（sha256 `e1ea2982...f9033c72af`，7,574,509B）；
- C2b Direct Reader / XRB1 协议 / Rust 编码路径 / WASM 分发方式未改；
- 未引入 Native Sidecar、二进制分发依赖；
- T3 查询结果转换未改；
- 全量测试：**257 tests / 256 pass / 1 skipped / 0 fail**；`tsc --noEmit` 通过。

## 1. A1：Float64 / Int64 / Null Arrow 直构

实现：`xrb1-arrow.ts` 中 Float64/Int64 直接使用 Decoder 的 `Float64Array`/`BigInt64Array` 构造 Arrow Vector；Null 使用 `arrow.makeData({type: new arrow.Null(), length})`，不再分配 `Array(n).fill(null)`；保留 rowFilter 复制回退与 validity/null 语义；Int64 全程保持 BigInt。

性能（`benchmark-production-arrow.mjs`，warmup 3 + formal 10，baseline `1dd7a32` vs A1，交替顺序）：

| Dataset | Variant | Arrow build P50 (P95) ms | IPC encode P50 ms | Total P50 (P95) ms | Peak RSS |
| --- | --- | --- | ---: | --- | ---: |
| numeric 100K×20 | baseline | 190.30 (238.71) | 23.48 | 208.80 (271.68) | 140.6MB |
| numeric 100K×20 | A1 | **24.82 (34.08)** | 28.27 | **53.55 (72.08)** | 146.5MB |
| numeric 500K×20 | baseline | 720.75 (777.52) | 67.34 | 788.09 (850.82) | 287.4MB |
| numeric 500K×20 | A1 | **85.27 (90.31)** | 85.41 | **168.75 (182.24)** | 286.5MB |

- 100K Arrow build **-87.0%**，总耗时 **-74.4%**；500K Arrow build **-88.2%**，总耗时 **-78.6%**。
- 正确性：全量 parity（schema/rowCount/null/numeric/Int64/IPC roundtrip）通过；`valuesShared=true`、validity 共享 ArrayBuffer；空批次、0 行、rowFilter、selected columns、duplicate names、多批次均通过测试 `tests/analysis-arrow-direct.test.mjs`（3 项）。
- 原始 JSON：`results/production-arrow-a1-numeric-{100000,500000}-{baseline,a1}.json`。

## 2. A2：纯型 Mixed 兼容扩展

实现：区分纯型 Mixed / 异质 Mixed；纯型 Float64/Int64/Null Mixed 走对应直构路径（TypedArray/Null Vector）；纯 Bool Mixed 保持既有路径（A3 单独评估）；异质 Mixed、error side record、mixedMode=utf8 语义保持不变；`inferMixedType` 逻辑未改。

- 正确性测试 `tests/analysis-arrow-mixed-direct.test.mjs`（3 项）覆盖纯 Float64/Int64/Bool/Null Mixed、异质 Mixed、Mixed+Null、error side record、类型推断边界、rowFilter、selected/duplicate name、IPC parity；全部通过。
- `types` 100K benchmark（baseline A1 `a748b51` vs A2）build 451.44ms vs 454.28ms（无显著收益，因为 `types` 仍以 Utf8/异质 Mixed fallback 为主，纯 Mixed 仅占少量列；无性能回归）；正确性通过。
- 原始 JSON：`results/production-arrow-a2-types-100000-{baseline,a2}.json`。

## 3. A3：Bool 原始 Bitmap 评估

结论：**不进入本轮生产实现**，提交评估报告 `docs/xlsx/xlsx-bool-raw-bitmap-assessment.md`。
- 当前 Decoder 将 Bool bitmap 展开为 `Uint8Array(0/1)`，`Xrb1ColumnarBatch` 不保留 frame 或 raw bitmap offset；
- 直接从 decoded 路径构造 Arrow Bool Vector 仍需重新 pack，不能称为零拷贝；
- 要共享 raw bitmap 需新增 Decoder raw view/raw frame 所有权机制，与 Task B 的 Utf8 raw view 生命周期耦合，按任务书准入条件仅交付评估报告，未扩大修改范围；
- A1/A2 未改变 Bool 生产行为。

## 4. A4：DuckDB 分块 IPC Insert + 事务原子注册

### 4.1 实现摘要

`src/engine/analysis/duckdb.ts`：
- 合并已有 Arrow RecordBatch 为多 RecordBatch Table，不重建 ColumnarBatch 大表；
- 双上限：`DEFAULT_REGISTRATION_CHUNK_ROWS = 50_000`、`DEFAULT_REGISTRATION_CHUNK_BYTES = 16 * 1024 * 1024`（允许 `DuckDbEngineOptions` 覆盖；来自 25K/50K、8MB/16MB 对比与 500K E2E 复测）；
- 单 RecordBatch 超过字节上限时独立成 chunk；schema 变化（Mixed 推断不同）时分 chunk 避免跨 schema 合并；
- 同一 engine 的 `registerRelation` 通过 promise queue 串行化（覆盖 precheck/BEGIN/DROP/Arrow build/group/IPC/INSERT/COMMIT/ROLLBACK/recovery/cleanup）；
- 事务原子替换：`BEGIN → DROP → INSERT chunks → COMMIT`；失败 `ROLLBACK` 后重建 connection；
- 恢复：关闭失效 connection → 同 AsyncDuckDB `connect()` → 读 (`SELECT 1`) + 写 (`CREATE/DROP TEMP TABLE`) 验证 → 若注册前存在旧表则验证旧表可读，否则验证无残留表；重建/验证失败调用 `failClosed`（`engine.duckdb-recovery-failed`，engine 不再可用）；后接原错误抛出；
- Worker 超时/崩溃沿用既有 fail-closed 路径；
- 修复 `arrowBytes`/`chunkIpcBytes` 在 IPC buffer transfer 后读取导致为 0 的问题（insert 前记录长度）；
- `registerRelation` 返回附加可观测字段：`chunks`、`chunkRows[]`、`chunkIpcBytes[]`、`stageMs`（prepare/arrowBuild/group/ipcEncode/drop/begin/insert/commit/rollback/recovery）。

### 4.2 注册基准（baseline `1dd7a32` vs A4；warmup 3 + formal 10，P50/P95）

| Dataset / Variant | Chunks | Chunk rows / IPC MB example | Arrow build | Group | IPC encode | Insert | Total wall P50 (P95) | Peak RSS (worker heap) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| numeric 100K baseline | 49 | 2048 rows/批（旧逐批） | n/a* | n/a* | n/a* | n/a* | 732.65 (764.85) | 402.4MB (74.6MB) |
| numeric 100K 25k-8mb | 5 | 24576 ×4 + 1696; 4.01MB ×4 + 0.28MB | 25.35 | 1.33 | 30.27 | 155.66 | 219.36 (428.20) | 421.9MB (68.2MB) |
| numeric 100K 25k-16mb | 5 | 同上 | 22.32 | 1.19 | 25.12 | 135.53 | 195.28 (241.59) | 422.5MB (68.2MB) |
| numeric 100K 50k-8mb | 3 | 49152 ×2 + 1696; 8.01MB ×2 + 0.28MB | 23.85 | 1.05 | 23.49 | 119.41 | 181.43 (214.28) | 427.1MB (68.1MB) |
| numeric 100K **50k-16mb** | 3 | 同上 | 22.12 | 1.12 | 24.90 | 107.24 | **164.36 (189.14)** | 436.8MB (68.1MB) |
| numeric 500K baseline | 245 | 2048 rows/批（旧逐批） | n/a* | n/a* | n/a* | n/a* | 3613.61 (4522.89) | 643.5MB (77.6MB) |
| numeric 500K 25k-8mb | 21 | 24576 ×20 + 8480; 4.01MB | 65.26 | 2.57 | 65.60 | 603.39 | 758.14 (885.95) | 774.6MB (68.3MB) |
| numeric 500K 25k-16mb | 21 | 同上 | 70.13 | 2.61 | 69.44 | 598.12 | 758.62 (842.40) | 774.8MB (67.9MB) |
| numeric 500K 50k-8mb | 11 | 49152 ×10 + 8480; 8.01MB | 70.42 | 3.15 | 69.44 | 544.62 | 721.69 (782.12) | 782.7MB (68.3MB) |
| numeric 500K **50k-16mb** | 11 | 同上；8.01MB ×10 + 1.38MB | 68.28 | 3.21 | 71.32 | 532.21 | **719.46 (811.02)** | 784.0MB (68.7MB) |
| mixed 100K baseline | 49 | 旧逐批 | n/a* | n/a* | n/a* | n/a* | 1555.30 (1986.47) | 467.0MB (68.8MB) |
| mixed 100K 50k-16mb | 3 | 49152+49152+1696；IPC 11.71MB×2+0.41MB | 717.10 | 1.06 | 28.87 | 170.78 | **925.13 (1266.00)** | 517.4MB (65.3MB) |
| strings 100K baseline | 49 | 旧逐批 | n/a* | n/a* | n/a* | n/a* | 4094.26 (5020.34) | 635.3MB (62.7MB) |
| strings 100K 50k-16mb | 4 | 30720×3+7840；IPC 15.61MB×3+3.99MB | 2070.88 | 0.87 | 42.43 | 300.07 | **2427.50 (2478.44)** | 734.3MB (62.3MB) |

\* baseline `1dd7a32 registerRelation` 不暴露分阶段计时/分 IPC 字节数组，按统一协议记为 `unavailable`，不填 0；总 wall/arrowBytes/worker 可用字段已记录。

- numeric 100K total wall **-77.6%**（732.65→164.36ms）；500K **-80.1%**（3613.61→719.46ms）；mixed 100K **-40.5%**；strings 100K **-40.7%**（剩余主要成本是 Utf8 Arrow 构建，Task B 设计目标）。
- 实际 IPC bytes 在字节上限内：strings 单 chunk ≤15.61MB < 16MB；mixed ≤11.71MB；numeric ≤8.01MB。单 batch 超限测试保证独立成 chunk、不循环拆分。
- 默认参数选择：100K/500K 下 50K+16MB wall 最优（500K 50K-16MB 719ms vs 25K-8MB 758ms），RSS 略高（500K 784MB vs 775MB）；在任务书初始候选范围内选择 **50K 行 / 16MB** 作为生产默认，并保留 options 可调；不能宣称 chunk 降低 RSS。
- 正确性：全部注册基准变体 schema/rowCount/SQL 聚合统计 parity 通过。

### 4.3 A4 正确性 / 原子性 / 并发 / 恢复测试

`tests/analysis-duckdb-registration.test.mjs`（7 项全部通过）：
1. 分块行数上限、字节双上限、单 batch 超限、excludedRows、`chunks/chunkRows/chunkIpcBytes/stageMs` 统计、同名替换不追加；
2. 真实中途 Insert 失败（Mixed 跨 chunk schema 不同导致第二次 insert DuckDB 异常）：旧表回滚恢复、无残留表、同 engine connection 重建后后续注册恢复、旧表/其它表可用；`engine.duckdb-connection-recovered` 记录；
3. 注册过程中本地 Arrow 构建失败（首个 chunk 已插入）：rollback/恢复、无部分表、后续注册成功；
4. 并发同名注册经 per-engine 锁串行化结果确定；不同表名并发无串扰；
5. connection 重建失败（模拟 `db.connect` reject）→ `engine.duckdb-recovery-failed`，`engine.alive=false`，后续操作 `engine.duckdb-closed`，新实例可恢复；
6. 空 Relation 拒绝（`relation.empty`）与 0 行批次可注册为 0 行表；
7. Worker 超时（timeoutMs=1）与注册进行中崩溃：fail closed、后续操作拒绝、新实例恢复。

实现细节补充：失败后同一 connection 的写路径可能已被 `_setThrew` 污染；A4 恢复策略关闭旧 connection 并在同一 `AsyncDuckDB` 新建 connection，验证读写/旧表后继续；若重建/验证失败则终止 worker 并 fail closed。

### 4.4 A4 生命周期 / 内存验证

`scripts/verify-production-lifecycle.mjs --expose-gc` → `results/production-lifecycle-a4.json`，**14 项检查全部通过**：
- Arrow numeric 直构与 ColumnarBatch TypedArray 共享 ArrayBuffer；IPC 编码输出独立可解析；丢弃 batch 后 TypedArray 可被 GC；
- 无 null 的 numeric fixture：frame 视图对象在 buildRelation 后可回收；Relation 存活期间 decoded payload 存活；Relation 释放后 payload 可回收；
- **B0 修正（重要）**：上述生命周期检查使用的是无 null numeric fixture，WeakRef 指向 frame 的 Uint8Array 视图对象而非底层 ArrayBuffer；当前 `xrb1.ts` 的 `validity = bytes.subarray(...)` 使任何带 null 的列保留整个 XRB1 frame ArrayBuffer（L2 缓存 bytes 同理）。B0 验证 `results/production-b0-validity-retention.json` 已确认：nullable Utf8/Float64 的 `validitySharesFrameBuffer=true`，Relation 存活时 frame buffer 存活；Relation 释放/GC 后可回收。该基线问题随后由 Task B0 决策并作为独立前置提交 `268abd1` 修复（decoder validity bitmap 复制到独立 buffer，未混入 Task A 提交）；修复后 `results/production-b0-validity-retention.json` 已确认 nullable Utf8/Float64 的 validity 不再引用 frame buffer。Task A 提交 `88799c6` 本身仍保留该基线行为，不能把“Relation 不保留 frame”推广到 nullable strings/mixed；这也是 E2E/注册内存观察的重要背景。
- `DuckDbEngine.registerRelation` 后不保留 JS Relation payload（WeakRef 释放），但 DuckDB 表仍可查询；
- LRU 容量 2 模拟：淘汰 Relation payload 释放、保留项存活；清空 cache 后全部释放；
- 3 次重复注册 + 2 次失败/恢复循环：无 WeakRef 泄漏；heapUsed 增长 0.39MB、arrayBuffers 增长 0.02MB（6 cycles，容忍噪声）；
- 注：本验证使用生产 `buildRelation/Arrow/DuckDbEngine` 与 LRU 语义模拟；未修改 `service.ts` 缓存实现；因 Relation 已验证不持有 frame，LRU 淘汰不会保留 frame。

### 4.5 真实 500K×20 E2E（全链路 Relation → XRB1 Decode → Arrow/IPC/Register → Query）

`benchmark-production-e2e.mjs`，baseline `1dd7a32` vs A4 50k-16mb；numeric warmup 3 + formal 10，mixed/strings warmup 1 + formal 3（500K strings 单轮成本高，原始样本全部记录，明确不同轮数）；每轮均重新 decode XRB1 frames + buildRelation + register + COUNT query，fixture generation 排除。

| Dataset | Variant | formal | Decode P50 | Relation build | Register P50 (P95) | Query P50 | E2E P50 (P95) | Peak RSS | Worker heap |
| --- | --- | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: |
| numeric 500K | baseline | 10 | 172.22 | 0.73 | 3246.89 (4287.98) | 8.64 | 3405.01 (4484.10) | 645.7MB | 77.6MB |
| numeric 500K | 50k-16mb | 10 | 145.56 | 0.29 | **641.83 (697.03)** | 3.64 | **802.88 (858.25)** | 760.7MB | 69.2MB |
| mixed 500K | baseline | 3 | 2282.10 | 44.52 | 10272.04 (11946.88) | 17.28 | 12659.86 (14279.35) | 858.4MB | 69.4MB |
| mixed 500K | 50k-16mb | 3 | 1709.88 | 38.99 | **4016.48 (4162.67)** | 3.15 | **5851.74 (5883.31)** | 1009.5MB | 62.8MB |
| strings 500K | baseline | 3 | 5145.58 | 0.42 | 18393.90 (19896.97) | 24.55 | 23576.45 (25035.83) | 1334.4MB | 62.7MB |
| strings 500K | 50k-16mb | 3 | 5153.13 | 0.36 | **10956.95 (11024.29)** | 3.15 | **16113.60 (16191.01)** | 1714.3MB | 62.5MB |

- E2E 收益：numeric **-76.4%**（3.41s→0.80s），mixed **-53.8%**（12.66s→5.85s），strings **-31.7%**（23.58s→16.11s）；strings 仍受现有 Utf8 JS 解码 + Arrow UTF8 Builder 限制（Task B 目标）。
- **内存注意**：E2E harness 将全部 XRB1 frames（strings 254MB）与当轮 Relation 同时驻留；chunk 50K/16MB 的峰值 RSS 高于 baseline（numeric +115MB、mixed +151MB、strings +380MB）。本结果证明 chunk 提升了速度但没有降低峰值 RSS；不把 RSS 下降作为验收条件，后续若需内存优化需评估 frame/Relation 生命周期、chunk 参数与 GC；当前保留该实测证据，不做虚假声明。
- 正确性：每个 variant 校验行数、DESCRIBE schema、前 5 行 sample parity；全部通过（基准各变体与 reference 一致）。
- 原始 JSON：`results/production-e2e-a4-{numeric,mixed,strings}-500000-{baseline,50k-16mb}.json`。

## 5. W7 CI 状态（核心门禁通过；macOS 基础设施豁免记录）

### 5.1 W7 验收规则（调整后）

W7 保留为跨平台验收项，但拆分为两个层次，不再把 macOS Runner 资源不可用作为无限期合并阻塞：

**第一层：必须通过的核心门禁（已满足）**

- Ubuntu Node 22；
- Ubuntu Node 24；
- Windows Node 22；
- `XLSX_REQUIRE_WASM=1`，矩阵构建 `pnpm build:xlsx` 要求 pinned WASM，不允许 WASM 构建失败或自动回退到非 WASM 实现；
- 三组 W7 测试全部通过：`tests/wasm-runtime-safety.test.mjs`、`tests/analysis-duckdb.test.mjs`、`tests/analysis-inspect-query.test.mjs`。

**第二层：macOS 跨平台补充验证**

- macOS Node 22 必须有真实执行结果才可判定通过/失败；
- 如果 Runner 因 GitHub 基础设施原因无法分配，可以记录基础设施豁免并保留为后续补充验证；
- 若 macOS 真正执行后出现测试失败，**不能**按基础设施问题豁免。

### 5.2 实际 CI 证据

`.github/workflows/release.yml` 的 `xlsx-wasm-matrix`（约第 276 行）定义 Ubuntu Node 22/24、Windows Node 22、macOS Node 22；W7 测试步骤（约第 348 行）运行上述三组测试。为获取真实结果，曾在临时 workflow-only 提交上启用特性分支触发（代码树与 `ba123ce` 一致，仅 workflow 触发条件不同；相关临时提交已从分支历史撤销，`.github/workflows/release.yml` 保持原触发条件和原矩阵，未为验收改动 CI 触发策略）。

Run `52228560152` 的真实结果：

| 平台 / Job | 结果 | 说明 |
|---|---|---|
| `Gates, then publish plugin zips on tags`（Ubuntu release gates） | **success** | typecheck/build/verify/README/test 全链路通过 |
| `xlsx wasm runtime (ubuntu-latest, Node 22)` | **success** | pinned WASM 构建 + W7 三组测试通过 |
| `xlsx wasm runtime (ubuntu-latest, Node 24)` | **success** | pinned WASM 构建 + W7 三组测试通过 |
| `xlsx wasm runtime (windows-latest, Node 22)` | **success** | pinned WASM 构建 + W7 三组测试通过 |
| `xlsx wasm runtime (macos-latest, Node 22)` | **cancelled（基础设施未完成）** | job 在托管 runner 队列等待约 15 分钟（`05:03:06Z` → `05:18:07Z`），未分配 runner、无 steps 执行即被取消；重试 `macos-14` job 同样无 runner/steps 立即取消 |

说明：macOS 未执行的原因是 GitHub 托管 macOS Runner 资源无法分配，不是代码/测试失败；Ubuntu/Windows 三个平台已实际完成 pinned WASM 构建与 W7 三组测试。

### 5.3 验收与合并结论

> W7 核心跨平台 WASM CI 已通过 Ubuntu Node 22、Ubuntu Node 24、Windows Node 22。macOS Node 22 因 GitHub 托管 Runner 资源无法分配而未完成执行，属于 CI 基础设施限制，不属于测试失败。鉴于其他平台的 WASM 构建与运行时测试均已通过，本次允许 Task A 有条件验收，不将 macOS Runner 资源不可用作为持续合并阻塞项。macOS 验证保留为后续补充验证项。

- **Task A 状态**：核心 CI 通过，macOS 基础设施豁免已记录；按「核心 CI 通过，macOS 基础设施豁免后可合并」执行有条件验收。
- **剩余风险**：macOS 上 Node.js / WASM / Worker / 文件访问等宿主交互尚未实际执行验证；后续 GitHub 托管 macOS Runner 可用（或接入可用 macOS runner）时必须补跑 `xlsx-wasm-matrix` 的 macOS Node 22 job，并保留真实结果；若补跑失败，按实际失败处理，不适用基础设施豁免。
- **CI 策略**：不为了 W7 验收修改 `release.yml` 的触发条件或 CI 矩阵；触发条件仍为 PR、main、tag、workflow_dispatch；当前缺口是 macOS Runner 资源可用性，不是业务代码或 WASM 构建逻辑。

## 6. 交付索引

- 代码提交：A1 `a748b51`、A2 `e834d97`、A3 `01da15d`（文档）、A4 `88799c6`、Task B 设计 `c3fd3a7`；
- 测试：`tests/analysis-arrow-direct.test.mjs`（3）、`tests/analysis-arrow-mixed-direct.test.mjs`（3）、`tests/analysis-duckdb-registration.test.mjs`（7），既有全套测试保持通过；
- 基准脚本：`benchmark-production-arrow.mjs`、`benchmark-production-registration.mjs`、`benchmark-production-e2e.mjs`、`verify-production-lifecycle.mjs`；
- 原始结果：`results/production-arrow-a1-*`、`production-arrow-a2-*`、`production-registration-a4-*`、`production-e2e-a4-*`、`production-lifecycle-a4.json`；
- 设计/评估：`docs/xlsx/xlsx-utf8-raw-buffer-design.md`（Task B）、`docs/xlsx/xlsx-bool-raw-bitmap-assessment.md`（A3）。
- 最终 Task A + Task B 合并验收报告：`docs/xlsx/xlsx-task-ab-final-acceptance-report.md`（提交范围、B2/B3/B4 实现、性能归因、兼容性/失败路径审计、分支差异摘要）。
