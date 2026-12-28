# Task C1：Owned Raw Utf8 Column 设计

生成日期：2026-12-28  
状态：**C1.1 设计修订版（已根据评审意见收敛，待确认后关闭 C1）**  
前置输入：`docs/xlsx/xlsx-task-c0-relation-string-materialization-audit.md`（C0，已归档）  
约束：本阶段**只做设计，不启动 C2 编码，不修改生产代码/测试/XRB1/C2b/Rust**；设计对象是 **Relation 的 Utf8 列存储表示与生命周期**，不是通用 JS 字符串计算引擎。

> 结论先行：采用显式 `RelationStorageMode`（默认 `materialized`，opt-in `owned-raw-utf8`）；启用时以 `OwnedRawUtf8Column` **完全替换**对应 Utf8 列的 JS String 数组，不并存两份数据；Owned Raw 独立拥有 offsets/data/validity，不携带 `Xrb1RawFrameOwner/Lease`；在构建 Owned Column 时完成 BOM canonicalization；Layer LRU 增加按字节预算淘汰，L2 仍存 XRB1 frames，L3 格式不变；首版只支持 flat XLSX 普通 Utf8 列，其余消费者明确 fallback。

## 0. C1.1 评审修订摘要

本次仅修订设计文档，不启动 C2、不修改生产代码。根据 C1 评审意见补齐四个实现边界，并正式关闭原 §9 的 6 个开放问题：

1. **Relation 构建事务与 fallback 生命周期**：新增 §5.1 事务状态机/不变量/失败分类；Owned Relation 在全部 batch 构建成功前不进入缓存；raw inputs 在事务提交或 fallback 完成前不释放；预算超限可 fallback materialized，数据完整性错误 fail closed，内存分配失败按既有错误语义处理，Arrow 构建失败不自动回退。
2. **LRU 预算与存活内存边界**：新增 §5.2 指标定义，明确 512 MiB 是 **LRU retention budget**，不是进程硬上限；区分 `cachedOwnedRawBytes` / `liveOwnedRawBytes` / `pendingOwnedRawBytes` / `peakOwnedRawBytes`；首版不引入额外全局生命周期/admission 机制，C2 通过 RSS/external/arrayBuffers/并发实验观测；必要时再独立设计。
3. **validity 物理布局**：明确 bit-packed LSB-first（`validityFormat:'bit-packed-lsb'`），bit 顺序、`ceil(rowCount/8)` 长度、尾部未使用 bit 清零、无 null 归一化为 `null`、`hasNulls` 与 validity 单一事实来源、Arrow 可直接复用 bitmap 的规则。
4. **Batch-level Owned Column**：明确 `OwnedRawUtf8Column` 是 **batch-level** 存储，Relation 是 ownership aggregation/cache accounting 边界，不构造全表合并 buffer；每个 batch 独立 offsets/data/validity/rowCount/memoryBytes。

同时调整 C2 计划：拆分为 **C2-A（Owned Column 独立 PoC）** 与 **C2-B（Relation 集成 PoC）**；C2 第一阶段不实现 L2 owned reconstruction，先验证 fresh + 内存 LRU。

---

## 1. 背景与不可变前提

### 1.1 C0 已确认的事实

- Flat XLSX 的 Filter / Sort / GroupBy / Distinct / Aggregate / Profile 均在 DuckDB SQL 执行；Relation JS String 数组不直接参与这些算子（`sql-compiler.ts:240-360`、`analyzer.ts:844-1053,1145-1317`、`query-service.ts:55-95`、`duckdb.ts:452-500,745-791`）。
- Relation-backed strings 500K×20 的当前主要成本：默认路径 Arrow Utf8 Builder `arrowBuildMs≈9727.6ms`；B3 raw-payload 路径 `materializeMs≈5170.6ms`（主要仍为 decode JS String 物化）与 DuckDB insert `≈1312.1ms`；B2 raw-only skip decode 500K 为 `≈693.0ms`。
- B3 Registration Payload 是**短生命周期任务级资源**：fresh export 捕获 raw views → `registerRelation` 借用 → 调用方 `finally` release；不进入 Relation/LRU/L2（`registration-payload.ts:103-174`、`service.ts` relationFor/profile/aggregate/query）。
- B0/B3 已验证契约：Relation/LRU/L2 不持有 Raw Frame Owner/Lease；`Xrb1RawFrameOwner/Lease` 不能直接进入 Relation 缓存。
- Relation 当前全量字符串消费者集中在：`columnNullable`（`relation.ts:259-277`）、`relationColumnValues`（`relation.ts:729-762`）→ 非平表 `snapshotFromRelation`（`service.ts:954-988,1182-1223`）、Schema 预览（`schema.ts:205-306`）、默认 Arrow Utf8 Builder fallback（`xrb1-arrow.ts:638-653`）。

### 1.2 C1 设计原则

1. **Owned Raw Utf8 Column 是存储形式，不是字符串计算引擎**：不设计通用 `ColumnValueAccessor` / `compareUtf8`，不把 UTF-8 字节比较冒充 JS/DuckDB 字符串语义。
2. **单份存储**：启用 Owned Raw 的列不得同时保留 `Array<string|null>` 与 raw buffer。
3. **独立所有权**：Owned Raw 不依赖 XRB1 frame、`Xrb1RawFrameOwner`、`Xrb1RawFrameLease` 或 L2 字节 view；由 Relation 自身拥有并在 GC 时回收。
4. **默认安全回退**：默认 `materialized`；opt-in 后任何预算/能力边界不满足均可回退 materialized，不破坏既有语义。
5. **首版范围严格限制**：只支持 flat XLSX 普通 Utf8；Mixed、CSV/live、非平表、Schema 预览、LargeUtf8 超限等保留/回退既有路径。
6. **不改变既有协议与契约**：XRB1 协议、C2b/Rust、B0/B3 payload lease 契约、DuckDB SQL 语义、缓存 L2/L3 格式、版本/WASM 分发均不变。

---

## 2. 数据契约：Utf8 列存储与 Owned Raw Utf8 Column

### 2.1 判别联合（batch-level OwnedRawUtf8Column）

建议在 Relation 内部层引入两种显式存储（不改变 XRB1 协议层 `Xrb1RawUtf8Column` 的 decode 语义；decode raw 列在 Relation 边界被转换）：

```ts
export type RelationStorageMode = 'materialized' | 'owned-raw-utf8'

export interface MaterializedUtf8Column {
  readonly storage: 'materialized-utf8'
  readonly type: 'utf8'
  readonly ordinal: number
  readonly rowCount: number
  readonly hasNulls: boolean
  readonly values: Array<string | null>
  readonly validity: Uint8Array | null
}

export interface OwnedRawUtf8Column {
  readonly storage: 'owned-raw-utf8'
  /** 与 XRB1/Relation 列元数据兼容的字段 */
  readonly type: 'utf8'
  /** batch 内列序号（与 ColumnarBatch 列 ordinal 一致） */
  readonly ordinal: number
  /** 本 batch 的行数（不是整个 Relation 的总行数） */
  readonly rowCount: number
  readonly hasNulls: boolean
  /** 关键不变量：与 OwnedRaw 二选一，绝不与 raw 并存 */
  readonly values: null
  readonly utf8Materialized: false
  /** Arrow/VARCHAR 规范字节表示 */
  readonly encoding: 'utf8' | 'large_utf8'
  /** 已 canonicalize 的 offsets；utf8 → Int32Array；large_utf8 → BigInt64Array */
  readonly offsets: Int32Array | BigInt64Array
  /** 已 canonicalize 的 UTF-8 bytes（独立 ArrayBuffer，Canonical BOM 已处理） */
  readonly data: Uint8Array
  /** 独立复制的 validity；物理布局固定为 bit-packed LSB-first，无 null 必须为 null */
  readonly validity: Uint8Array | null
  readonly validityFormat: 'bit-packed-lsb'
  readonly maxOffset: number
  /** offsets.byteLength + data.byteLength + (validity?.byteLength ?? 0) */
  readonly memoryBytes: number
}
```

说明：

- **不再有 `raw: Xrb1Utf8RawView` 字段**：`OwnedRawUtf8Column` 不引用 `Xrb1RawFrameOwner/Lease`；decode 产生的 `Xrb1RawUtf8Column.raw` 只作为构建 Owned Column 的输入，不进入 Relation。
- `encoding/offsets` 宽度：canonical `maxOffset <= 0x7fffffff` 用 `utf8` + `Int32Array`；否则显式 `large_utf8` + `BigInt64Array`（与 B2/B4 LargeUtf8 语义一致；受内存预算约束通常不会在 500K 场景触发）。首版 C2 范围只验证普通 `utf8`，`large_utf8` 保留契约与 B2/B4 parity。
- **validity 物理布局（新增明确契约）**：
  - `validityFormat` 恒为 `'bit-packed-lsb'`；每个 bit 对应一行，bit 顺序 LSB-first：
    `valid[row] = ((validity[row >> 3]! >> (row & 7)) & 1) === 1`；
    1 = valid，0 = null；
  - `validity` 长度必须精确等于 `Math.ceil(rowCount / 8)`；最后一个 byte 中超出 `rowCount` 的未使用 bit 必须为 0；
  - 无任何 null 行时：`validity === null` 且 `hasNulls === false`；存在 null 时：`validity` 非 null 且 `hasNulls === true`；
  - `hasNulls` 必须与 `validity` 单一事实来源一致（构建时由同一 `countNulls`/同一 bit 扫描得到；Relation nullable 检查、Arrow nullBitmap 构建不得使用另一套判断）；
  - Arrow 构建在无 rowFilter 时可直接复用该 validity 作为 Arrow `nullBitmap`（Arrow 同为 LSB bit-packed 布局）；有 rowFilter/selected 过滤时复制重排 bitmap；
  - `memoryBytes` 计入 `validity.byteLength`，用于 Relation/LRU 字节预算。
- `validity` 独立复制，避免 B0 之前的隐式 frame 持有；`columnNullable`/`columnIsNull` 直接读 validity，不再需要 `values` 数组。
- `memoryBytes` 必须精确等于 owned buffers 的字节总数（同进程不再另存副本）。

### 2.2 是否完全替换对应 JS String 数组？（核心决策）

**是。C1 明确采用“按 Relation 级模式替换”，而不是在旧 JS String 数组旁挂一份 Raw Buffer。**

规则：

1. `RelationStorageMode='owned-raw-utf8'` 只用于 flat XLSX fresh（C2 第一阶段）及后续评估通过的 L2 构建路径；在该路径中，每个 batch 的每个**普通 Utf8 列**都转换为该 batch 的 `OwnedRawUtf8Column`，该列的 `Array<string|null>` 不创建并立即丢弃（即 decode 阶段直接 `rawUtf8:true, utf8Materialization:'skip'`）；不构建 Relation 级全表合并大 buffer（见 §2.4）。
2. 同一 Relation 内同一列不允许同时存在 `values: string[]` 与 `data: Uint8Array`。非 Utf8 列（Numeric/Bool/Int64/Null/Mixed）保持既有存储：Numeric/Bool/Int64 为 typed array；Mixed 仍为 materialized 值。
3. 因为 `utf8Materialization:'skip'` 只跳过 Utf8 列，Mixed 列（B1.1 既有语义）仍物化其混合值，不受 Task C 改变。
4. 如果某个 Utf8 列无法转换（预算超限、能力不支持等），**整 Relation 回退 materialized**（所有 Utf8 列都走旧路径），不产生“部分列 owned + 部分列 materialized”的混合状态作为 C1/C2 交付语义；回退需要记录 warning/诊断，且不能留下未释放 owned buffers。
5. **禁止双份**：C2/PoC 需要断言 `OwnedRawUtf8Column.values === null` 且 Relation 不持有 `Xrb1RawFrameOwner/Lease`；同时通过内存/GC 测试确认没有隐藏的 String 数组副本（例如 decode 不得先 materialize 再转 owned；如果发生，视为 PoC 失败并修正流程）。

### 2.3 与现有 `Xrb1RawUtf8Column` / `Xrb1ColumnBuffer` 的关系

- `xrb1.ts` 协议层继续保留 `Xrb1RawUtf8Column { utf8Materialized:false; values:null; raw: Xrb1Utf8RawView }`，作为 decode raw-only 能力（B1.1/B2 既有契约不破坏）。
- **Relation 内部存储位置（C1 决策）**：新增 Relation 内部 `RelationColumnBuffer` 判别联合（可放在 Relation 层/独立模块），包含 `Xrb1ColumnBuffer` 既有关联形态 + `OwnedRawUtf8Column`；**不修改 XRB1 协议类型 `Xrb1ColumnarBatch.columns: Xrb1ColumnBuffer[]` 的默认 decode 输出契约**，由 `materializeRelation` / `buildRelation` 内部适配为 Relation 批次列（或使用内部包装类型）。不应把 `Xrb1RawUtf8Column` 直接塞入 Relation。
- 这是一次 Relation 内部存储适配，不改变 XRB1 导出协议/帧布局/`Xrb1ColumnarBatch` 对外默认 decode 输出；未开启 feature flag 时默认 decode 仍 materialize。

### 2.4 Batch-level 存储层级（新增 C1.1 明确）

**`OwnedRawUtf8Column` 是 batch-level 存储；Relation 是 ownership aggregation 与 cache accounting 边界。**

```text
Relation
  ├─ ownedRawBytes = Σ batch.ownedColumn.memoryBytes
  ├─ Batch 0
  │    ├─ Column 0: Numeric
  │    ├─ Column 1: OwnedRawUtf8Column { offsets, data, validity, rowCount, memoryBytes }
  │    └─ Column 2: Bool
  ├─ Batch 1
  │    ├─ Column 0: Numeric
  │    ├─ Column 1: OwnedRawUtf8Column { offsets, data, validity, rowCount, memoryBytes }
  │    └─ Column 2: Bool
  └─ Batch N ...
```

- 每个 batch 的 Owned Utf8 Column 独立持有 offsets/data/validity/rowCount/memoryBytes；与现有 `Relation.batches: Xrb1ColumnarBatch[]` 的 batch 划分一一对应；
- **不构造全表合并 offsets/data/validity 大 buffer**，不引入额外的全表合并复制；Arrow 注册、rowFilter/excludedRows、L2 reconstruction 都按 batch 处理；
- `Relation.ownedRawBytes` 为各 batch 各 kept Owned Column `memoryBytes` 的求和；缓存预算按 Relation 汇总计；
- 每个 batch 的 `ordinal` 为 batch 内列顺序（与 `ColumnarBatch` 列 ordinal 一致），`rowOffset`/source range 由 batch/Relation 既有元数据提供；`rowCount` 仅指该 batch 行数，不能误当 Relation 总行数。

---

## 3. BOM Canonicalization（语义硬边界）

### 3.1 默认语义基线（已验证事实）

默认 `decodeXrb1Frame` 使用 `TextDecoder('utf-8', { fatal: true })` 对每个有效 cell 独立 decode（`xrb1.ts:244,338-347,676-688`），因此每 cell 起始一个 `EF BB BF` 被剥离，其余保留：

| 原始 cell 字节 | 默认字符串语义 |
|---|---|
| `EF BB BF` + `abc` | `abc` |
| `abc` + `EF BB BF` | `abc\uFEFF`（保留末尾 BOM） |
| 连续两个 BOM + `abc` | `\uFEFF` + `abc`（只剥离第一个） |
| 空 cell | `""` |
| null（validity=0） | `null`，不是 `""` |

### 3.2 Canonicalization 实现位置

**在构建 `OwnedRawUtf8Column` 时一次性完成，而不是在 Arrow 构建/注册时反复判断。**

新增内部构造器（实现阶段再落代码，C1 只定契约）建议命名：`buildOwnedRawUtf8Column`（建议新模块 `src/engine/analysis/owned-raw-utf8.ts`）：

输入：`Xrb1Utf8RawView` + `ordinal` + `rowCount` + `validity`（来自 decode 的独立 validity 或 raw validity；raw view 必须 active、在同一构建调用内完成，不保存 view/lease）。

步骤：

1. 校验 rowCount/offsets/data/validity 边界与单调性；`maxOffset` 与 data 长度一致。
2. 逐输出行重建 canonical offsets 与 data：
   - null 行：validity bit=0，offsets 长度为 0（start=cursor），**不复制**该行在原 raw view 中可能存在的字节区间（与 B2 压缩路径 null 处理一致）；
   - 有效行：`start=offsets[row]`、`end=offsets[row+1]`；若 `end-start >= 3` 且字节为 `EF BB BF`，则 `start += 3`（仅剥离一个首 BOM）；将 `data[start:end]` 复制到 owned data 尾部；记录新 offsets；
   - 空串有效行：validity bit=1、offsets 重复、不写数据；严格区分 null 与空串；
   - 字符内容不再解码成 JS String；UTF-8 合法性已由 B1.1 `isValidUtf8Span` 逐 cell 校验；
3. offsets 宽度选择：canonical 结束后 `maxOffset <= 0x7fffffff` → `new Int32Array`（`encoding:'utf8'`）；否则 `new BigInt64Array`（`encoding:'large_utf8'`）。**offset 数值语义与 canonical data 字节一致**；
4. validity 独立复制并按 bit-packed LSB-first 规范化：
   - 长度 `Math.ceil(rowCount/8)`；`bit(row)=(validity[row>>3]>>(row&7))&1`，1=valid、0=null；
   - 尾部未使用 bit 清零；null 行不复制其原始字节区间；
   - 若扫描无 null 行，归一化为 `validity=null`、`hasNulls=false`；否则 `validity` 独立 `Uint8Array`、`hasNulls=true`；
   - `hasNulls` 与 validity 由同一事实来源派生，禁止 Relation/Arrow/nullable 各自独立推断。
5. `memoryBytes` 精确计算（含 validity）；返回不可变元数据对象（typed arrays 本身 JS 无法真正冻结，但契约禁止写入）。
6. 失败分类与资源释放按 §5.1：数据结构/UTF-8/offset 完整性错误 fail closed，不混同预算 fallback；预算超限才允许 materialized fallback；临时分配失败按既有错误语义释放局部资源；详见 §5.1。

### 3.3 Arrow 侧语义

- 因 canonical data 已无 cell 起始 BOM，Arrow 构建不再需要 B2 的 BOM scan/逐 cell 压缩（`xrb1-arrow.ts:434-449` 逻辑在 owned path 不重复执行）；owned path 直接使用 canonical offsets/data/validity 构造 Arrow Utf8/LargeUtf8。
- 默认 B2/B3 materialized/BOM 路径保持现有逻辑不变；C2 必须逐 cell 对比 owned Arrow 与默认 materialized 的字符串结果（含上表所有 BOM 组合、null/空串、Unicode、重复/长串）。

---

## 4. Consumer 清单与 fallback 边界

> 首版原则：flat XLSX 普通 Utf8 走 Owned Raw；其它消费者明确 fallback，不追求统一改造。

| 消费者 | 首版策略 | 具体边界/实现约束（设计契约） |
|---|---|---|
| Decode（flat XLSX fresh） | **支持 Owned Raw 构建** | 仅当 `RelationStorageMode==='owned-raw-utf8'` 且 flat 普通 Utf8 场景：`decodeXrb1Frame(..., { rawUtf8:true, utf8Materialization:'skip' })`；随后立即构建 Owned Column，丢弃 raw view；不创建 JS String[] |
| Relation 构建 | **支持 Owned Raw（事务式）** | `materializeRelation`/`buildRelation` 按 §5.1 事务流程：raw column → batch-level Owned；`columnNullable`/`columnIsNull` 改用 validity，不读 `values`；`buildAnomalyIndex` 继续读 sideRecords.aux；只有整个事务提交成功才构造 Relation/进入缓存；`columnNullable` 不再抛 `relation.raw-utf8-unsupported`（owned 场景） |
| Flat XLSX Arrow 注册 | **支持 Owned Raw** | `DuckDbEngine.registerRelation` / `columnarBatchToArrowTable` 新增 Owned column 分支：直接以 canonical offsets/data/validity 构造 Arrow Utf8/LargeUtf8；无 BOM scan；支持 rowFilter/excludedRows 复制压缩、selected 列按 ordinal、对齐回退、null/空串；`ArrowColumnInfo.utf8` 扩展标注 `storage:'owned-raw-utf8'`（可选诊断字段） |
| Flat XLSX Query / Filter / Sort / GroupBy / Aggregate / Profile | **支持 Owned Raw** | 算子仍全部由 DuckDB SQL 执行，不在 JS 侧新增字符串比较器；输入经 Arrow 注册；结果协议/Result Processor 保持不变；查询结果与 baseline 完全一致作为验收门槛 |
| Diagnostics / Query Quality | **保持现有路径** | 只读 `anomalyIndex`、`sideRecords`、columns/coverage/lineage（`service.ts:4577-4716`、`query-quality.ts:39-90`）；不读 Utf8 values；`sideRecords.aux` 独立字符串物化保持现状（后续单独评估） |
| Schema Preview | **Materialized fallback** | `analyzer.ts:178-220` 预览导出/`schema.ts:205-306` 保持默认 materialize；不给 `detectSchema` 输入 Owned Raw（当前显式拒绝 raw）；最多 100 行，不是主瓶颈 |
| 非平表 Region 转换 | **Materialized fallback** | `analyzeNonFlatDisk`（`service.ts:1182-1223`）调用 `materializeRelation` 强制 `materialized`；`snapshotFromRelation`/`relationColumnValues` 不改语义 |
| CSV Provider | **Materialized fallback** | `service.ts:2950-3216` 保持字符串数组/现有 `buildRelation` 路径 |
| Live Snapshot Provider | **Materialized fallback** | `service.ts:4812-5152` 保持 mixed/字符串数组路径 |
| Mixed 列 | **Materialized fallback** | B1.1 skip 只作用于 Utf8；Mixed 列继续 materialize values；`buildRelation`/Schema/Anomaly 对 Mixed 既有路径不变 |
| `relationColumnValues` | **仅测试/兼容，非生产 flat 路径** | 对 Owned column 明确抛结构化错误或仅在显式 debug helper 中按需 materialize；平表 Query/Profile/Aggregate 不调用它；非平表已 fallback materialized |
| L2 Cache | **保持 XRB1 frames 字节存储** | L2 不存 Owned/raw column/owner/lease；C2 第一阶段 L2 命中保持 materialized fallback；第二对照再评估从 frame bytes 复制构建 Owned（见 §6） |
| L3 Cache | **不改格式** | 继续存查询结果 JSON envelope；不新增 Raw Column 持久化协议 |
| Registration Payload（B3） | **默认模式保留；Owned 模式不启用** | 见 §7：owned 模式的关系已有 Relation 级 Owned storage，不再为该 Relation 创建/传递 B3 临时 payload，避免双份 raw 生命周期/内存；materialized 模式 B3 行为完全不变 |

**明确不做**：不为 CSV/live/Mixed/非平表/Schema 预览强行统一 Owned storage；不为 flat Query 引入 JS `compareUtf8`/通用 accessor；不改变 `Xrb1ColumnarBatch` 默认 decode 输出契约。

---

## 5. 构建事务、LRU 预算与失败分类

### 5.1 Relation 构建事务（新增 C1.1 核心修订）

Owned Relation 的构建必须是显式事务式流程；**在全部 batch 的 Owned Columns 构建完成并提交前，不允许把任何部分结果写入 `cachedRelations`/Relation 缓存，也不能释放 fallback 可能仍需要的原始输入（raw frames/raw views/owner lease）。**

```text
BEGIN OwnedRelationBuild
  ├─ 逐 frame 拉取 raw-only batch（decode: rawUtf8:true + utf8Materialization:'skip'）
  │    ├─ 把本 frame 的 raw batch（含 raw views）登记到事务 rawInputs 并保持 owner/lease active
  │    ├─ 为每个 batch 的普通 Utf8 列构建 batch-level OwnedRawUtf8Column（canonical BOM/copy）
  │    ├─ 累计 pendingOwnedRawBytes；累计 ownedRawBytes
  │    └─ 若预算超限/允许 fallback 的失败 → ABORT Owned Build（进入 fallback materialized）
  ├─ 全部 batch 成功 → buildRelation（nullable 用 validity；anomalyIndex 用 sideRecords.aux）
  ├─ 校验 relation 完整性/预算 → COMMIT Owned Relation
  │    ├─ 释放/丢弃 rawInputs 引用与事务 lease（Owned buffers 已独立拥有）
  │    └─ 返回 Owned Relation，仅调用方返回后才 setCachedRelation
  └─ ABORT Owned Build
       ├─ 释放本事务已建的全部 partial Owned buffers（清空引用、记录诊断）
       ├─ 对允许 fallback 的失败：从本事务仍存活的 rawInputs/raw views
       │   在**同一次 export 内** materialize Utf8 列（不重新导出、不释放后取数据）
       ├─ 继续完成后续 frame 的 materialized 构建（必要时对后续 raw view 直接 materialize）
       ├─ 释放 rawInputs/事务 lease；提交 Materialized Relation（带 fallback warning）
       └─ 对不可 fallback 的失败：释放全部局部资源与 rawInputs/lease，fail closed

不变量：
- rawInputs（raw frame/owner/lease）在 COMMIT 或 fallback 完成之前始终有效；
- partial Owned buffers 不进入 Relation/cache，不在 abort 后继续引用；
- 事务失败/回退不产生半 Relation、不泄漏 lease、不把损坏数据静默改写成 materialized。
```

**raw inputs 可用性规则：**

- Decode 使用 raw-only 时产生的 `Xrb1RawFrameOwner`/`Xrb1RawFrameLease` 由本次 `OwnedRelationBuild` 事务持有；owner 强引用 frame bytes，lease 保持 active；事务期间不得释放（不同于 B3 payload 的短生命周期注册任务）。
- 如果实现选择先 `owner.retain()` 创建事务自己的 lease/view，也必须保证事务持有的 view/lease 覆盖整个构建/回退窗口；raw view 只用于构建 Owned Column 和 fallback materialization，**不存入 Relation**。
- 事务 COMMIT 后：owned buffers 已复制且独立，释放 rawInputs 引用并 `release()` 事务 lease（或交回 decoder 所有权释放），raw frame 可被 GC；不把 raw view/owner/lease写入 Relation/LRU。
- 事务 ABORT 后：先释放 partial owned buffers（或清零引用），再使用仍活跃的 rawInputs 做 fallback materialization；fallback 成功后释放 rawInputs/lease。若 fallback 失败，释放 rawInputs/lease 后按失败分类抛出；不得重复释放（`release()` 幂等）。
- **不重新导出/不二次 decode 优先**：fallback 的既有 rawInputs/raw views 已包含校验过的 bytes；优先在同一 export 内从 raw view materialize 字符串（语义与默认 TextDecoder 一致，逐 cell BOM 剥离），避免重新 `exportNext`/重复 frame 传输。若实现无法从 raw view 直接 materialize（例如所有权边界不允许），必须明确记录会重新 decode 的成本/风险并在 C2 验证，不得静默丢弃已有 rawInputs 后再取数据。
- 事务的 `pendingOwnedRawBytes`（未提交）与 `cachedOwnedRawBytes`（LRU 已提交）分开统计；事务未提交前不计入缓存预算，但 C2 需作为峰值内存观测项。

**失败分类（C1.1 明确）**

| 失败类型 | 处理 | 禁止行为 |
|---|---|---|
| 预算超限（per-relation 或可回退预算检查） | 允许 fallback materialized：ABORT Owned、释放 partial owned buffers、用仍有效 rawInputs 同 export materialize、返回 materialized Relation + warning（如 `relation.owned-raw-fallback:budget`）；不进入 owned LRU | 不得把部分 owned 结果/缓存提交；不得泄漏 buffers/lease |
| 数据结构损坏 / UTF-8 非法 / offset 越界 / offsets 非单调 / 非法列/帧 | **fail closed**：释放 partial owned buffers 与 rawInputs/lease、release export，抛出原始结构化错误码（如 `xrb1.invalid-utf8`/`xrb1.invalid-offsets`/`xrb1.invalid-column` 等） | 不得把数据错误降级为“能力不支持”并 materialized fallback 掩盖；不得返回部分 Relation；不得吞掉错误 |
| 临时内存分配失败（OOM / ArrayBuffer 分配抛错） | 释放局部 owned/raw 资源，按既有错误语义处理；不保证 fallback 一定成功（fallback 本身也需分配） | 不得无限重试/吞异常；不得留下半成品 |
| Arrow 构建失败（注册阶段 `columnarBatchToArrowTable` / Owned Arrow 能力不满足） | **不自动把 Relation 转成 materialized**；让 `registerRelation` 按既有错误契约失败（A4 rollback/recovery 逻辑处理）；除非后续独立评审确认是 Owned 路径能力缺口，才由调用方/新事务重建 materialized Relation | 不得在注册失败时悄悄修改 Relation 存储/mutate 缓存中的 Relation；不得绕过 A4 fail-closed |
| 事务 COMMIT 后缓存插入失败/淘汰 | 按 LRU/缓存现有语义处理（不影响已返回 Relation；owned buffers 由引用管理） | 不得因缓存失败使 Relation/buffers 失效 |

- 事务对象只能在 `materializeRelation` 成功返回后交给 `cachedRelations`；`service.relationFor` 继续在 `materializeRelation` 返回后 `setCachedRelation`（不在构建中提前写入）。
- 每次 abort/fallback 需要记录内部诊断（storageMode、fallbackReason、pending/owned bytes、释放状态），不改统一结果协议（见 §7/§9）。

### 5.2 字节计量与内存指标边界（新增 C1.1 修订）

**指标定义（明确区分，避免混淆）：**

| 指标 | 定义 | 用途/边界 |
|---|---|---|
| `cachedOwnedRawBytes` | 当前 `cachedRelations` LRU map 中所有已提交 Owned Relation 的 `sum(ownedRawBytes)` | LRU retention budget（建议初始 512 MiB） |
| `pendingOwnedRawBytes` | 正在构建、尚未提交的 Owned 事务累计 owned buffers 字节；abort 后归零 | 峰值观测/构建期预算；不进入 cache budget |
| `liveOwnedRawBytes` | 进程内所有仍被强引用的 Owned Relation 的 owned buffers 总和，包括在途查询/被淘汰但仍被查询持有的 Relation | 需要额外生命周期跟踪才能精确；**首版不强制引入 Owner/Lease/全局计数器**；C2 用 RSS/external/arrayBuffers/并发实验观测 |
| `peakOwnedRawBytes` | C2 期间采样到的 live+pending Owned buffers 峰值（若不能精确统计则标 unavailable 并给 RSS/内存采样，不伪造数值） | C2 内存验收观测项 |

- **512 MiB（建议值）是 LRU retention budget，不是进程内存硬上限。** 当两个 Owned Relation 在缓存中、其中一个被在途查询持有，新 Relation 淘汰旧项后：`cachedOwnedRawBytes` 会下降，但 `liveOwnedRawBytes` 可能保持高位直到在途查询释放强引用。C1 不为此引入复杂生命周期管理；C2 必须通过 RSS、heapUsed、external、arrayBuffers 和并发查询实验测量实际峰值。
- 如果 C2 发现并发/淘汰导致实际内存不可控，再单独设计全局 admission control/内存预算；不把该机制提前混入 C1/C2。
- 单列/Relation 统计：
  - 单列：`column.memoryBytes = offsets.byteLength + data.byteLength + (validity?.byteLength ?? 0)`；
  - 单 Relation：`relation.ownedRawBytes = sum(batch-level OwnedRawUtf8Column.memoryBytes)`（仅 owned Utf8；materialized 列不计入该字段）；
  - LRU 总预算同时约束条目数（既有 `MAX_CACHED_RELATIONS=2`）与 `cachedOwnedRawBytes`。

### 5.3 初始预算参数（C1 决策：PoC 初始值，非生产承诺）

| 配置 | C1 决策 | 阶段 |
|---|---|---|
| `analysisRelationStorageMode` | 默认 `'materialized'`；C2 仅显式 opt-in `'owned-raw-utf8'` | C1 确认 |
| `analysisOwnedRawMaxBytesPerRelation` | 保留 PoC 初始建议 `256 MiB`（不作为生产承诺；C2 实测校准） | C2 |
| `analysisOwnedRawCacheMaxBytes` | 保留 PoC 初始建议 `512 MiB`（LRU retention budget，不是进程硬上限；C2 校准） | C2 |
| 超预算行为 | 允许 fallback materialized + 内部诊断 warning；不静默截断/不提交部分 Owned | C1 确认 |
| 全局 admission control / 进程硬上限 | 首版不做；C2 观测后若不可控再独立设计 | 后续 |

### 5.4 LRU 淘汰与在途查询安全

- `cachedRelations` 现有 LRU 容量 2（`service.ts:126-145`）；扩展为 **条目数 + `cachedOwnedRawBytes` retention budget** 双约束：插入新 Relation 时，循环淘汰最旧项直到 `size <= 2 && cachedOwnedRawBytes <= budget`；若单项本身超 per-relation 预算，已在 §5.1 回退 materialized，不进入 owned 缓存。
- **在途查询不持有可被淘汰释放的 lease**：查询开始时通过局部变量捕获 `Relation` 强引用；LRU `delete` 只移除缓存 map 引用，不会使在途 Relation/owned buffers 失效；最后一个引用释放后由 JS GC 回收 buffers。**不需要也不引入 owner/lease 给 LRU/cache**。
- 缓存命中（内存 LRU）直接复用 Relation 的 Owned column 注册 DuckDB；不会重新 decode/materialize。缓存淘汰后新请求重新 materialize（C2 第一阶段不启用 L2 owned reconstruction；见 §6）。
- 并发/失败：`materializeRelation` 失败按事务 abort 释放局部 buffers；`registerRelation` 失败不释放/不修改 Relation（不变，见 §5.1 Arrow failure 行）；无 lease 共享/跨任务释放问题。
- 诊断字段：先放内部诊断（`storageMode`、`ownedRawBytes`、`fallbackReason`、`cacheRetentionBudget` 等）；**不修改统一结果协议**；C2 评估是否需要对外可见。

## 6. L2 Cache 命中构建策略

### 6.1 既有行为（已验证事实）

- L2 缓存内容：XRB1 原始 frames + header（`analyzer.ts:388-413,696-722`；`cache.ts:120-185`）；不是 decoded Relation/JS strings。
- L2 命中：`decodeCachedRelationBatches` 当前默认 materialize decode（`analyzer.ts:499-524,621-647`），不产生 B3 payload，走 materialized fallback。

### 6.2 L2 命中策略（C1 决策：C2 第一阶段不实现 Owned reconstruction）

- **C2 第一阶段**：L2 命中保持现有 **materialized fallback**（`decodeCachedRelationBatches` 默认 decode）；只验证 fresh + 内存 LRU 的 Owned 路径，避免同时引入 L2 frame 读取/raw decode/Owned copy/缓存命中生命周期/fallback 多条变量。
- **C2 第二阶段（再评估）**：若 C2-A/C2-B 证明 Owned 路线收益与生命周期可行，再评估 L2 命中 Owned reconstruction：
  1. 从 L2 读取 frame bytes 作为临时输入；
  2. 逐 frame 以 `rawUtf8:true, utf8Materialization:'skip'` 解码；
  3. 构建 batch-level `OwnedRawUtf8Column` 时**必须复制 canonical offsets/data/validity 到独立 buffers**，禁止把 L2 bytes 的 `subarray` 直接存入 Owned column；
  4. 累计 `relation.ownedRawBytes` 并应用 §5.1/§5.3 事务预算与 fallback；
  5. 完成后丢弃临时 frame/cache views，不保留 L2 bytes 引用到 Relation/LRU；
  6. 若 L2 损坏/解析失败，沿用既有删除缓存/fallback 重新导出策略。
- L2 仍只存原始 XRB1 frame bytes，不存 Owned/raw column/owner/lease；L3 继续保持 JSON 结果格式，不变。

### 6.3 L3 / 持久化约束

- L3 查询结果缓存继续用 JSON envelope（`cache.ts:187-202`），不引入 Owned Raw 持久化格式；
- 不改变 L2 `XRL2` 协议/header 版本；L2 只存 frame bytes；
- 版本/失效策略：L2 key 仍由 contentHash + relation plan + relation cache version 决定；若 C3 需要改变语义需升级版本号/缓存版本，C1 不预设破坏性格式变更。

---

## 7. Feature Flag、诊断与回退机制

### 7.1 模式与开关

```ts
export type RelationStorageMode = 'materialized' | 'owned-raw-utf8'
```

- **默认**：`'materialized'`（与当前生产行为逐字节/逐语义一致，不需要数据迁移）。
- **opt-in 路径（仅 C2/C3 评审通过后）**：
  - 内部/测试入口：`AnalysisCommandOptions.relationStorageMode` 或 `materializeRelation` 选项；
  - 运行前 PoC：可通过 benchmark 脚本/环境变量显式覆盖（C2 只在实验入口打开，不改默认 CLI/命令默认值）；
  - 正式接入 C3 决策后再决定是否暴露用户配置；本设计不改变当前默认行为。
- **不修改** XRB1 协议选项的默认值：`decodeXrb1Frame` 默认仍 materialize；owned 模式内部显式传 `rawUtf8:true + utf8Materialization:'skip'`。

### 7.2 触发 owned 的精确条件（全部满足）

1. mode === `'owned-raw-utf8'`；
2. XLSX flat 区域 / flat Relation 路径（非平表、CSV、live、Schema 预览不触发）；
3. 列协议类型为 `utf8`（Mixed 不触发；styleIndex/数值列保持既有 typed array）；
4. 非 schema/preview 的完整 Relation 构建（C2 第一阶段：`materializeRelation` fresh；L2 hit 见 §6.2）；
5. 预算与转换成功；否则整 Relation 回退 materialized 并记录原因。

### 7.3 回退/回滚

- **运行时回退**：`RelationStorageMode` 默认 materialized；仅预算超限（按 §5.1 失败分类）→ materialized fallback + warning；数据完整性错误/临时分配失败/Arrow 构建失败按各自失败语义处理（不一律 fallback）；测试必须覆盖预算超限 fallback、数据错误 fail closed、分配失败释放局部资源。
- **版本回滚**：关闭 flag 即完全走旧路径；没有新缓存格式、没有新文件、没有协议变更，不需要清 L2/L3 缓存；若有新诊断字段变化只影响结果展示，不破坏旧字段。
- **与 B3 payload 的关系**：owned 模式下 fresh export **不创建 B3 Registration Payload**（因为 Relation 自身已持 owned storage；registerRelation 直接消费 Owned column）；materialized 模式继续使用 B3 payload 路径，B0/B1/B2/B3 契约完全不变。需要避免同一请求同时创建 owned copies 与 B3 task lease/views 造成双份 raw/生命周期混用。

---

## 8. PoC 分阶段计划与验收指标（C1.1 修订，尚未启动）

> 本节只定义计划，不实现代码；C1.1 评审确认后按顺序单独立项。C2 拆分两阶段，避免把 Owned Column 语义问题与 Relation/LRU/DuckDB 集成问题混在一起排查。

### 8.1 阶段划分

| 阶段 | 范围 | 不做什么 |
|---|---|---|
| **C1.1** | 本设计文档修订：事务生命周期、LRU 预算边界、validity 布局、batch-level 存储、开放问题决策 | 不修改生产代码、不启动 C2 |
| **C2-A：Owned Column 独立 PoC** | `raw view → buildOwnedRawUtf8Column`、BOM canonicalization、null/empty/Unicode/BOM parity、offsets/validity/尾部 bit 正确性、Arrow Utf8 构建、memoryBytes 统计；独立测试/基准 | 不接入生产 Relation 缓存、不接入 DuckDB 注册/Query 主链路、不改默认行为 |
| **C2-B：Relation 集成 PoC** | Relation batch-level storage、Owned 完全替换 JS String、DuckDB 注册与 Query/Profile/Aggregate、内存 LRU 字节预算、在途查询/淘汰、E2E 性能/内存；独立实验入口/flag | 第一阶段不做 L2 Owned reconstruction；不改默认生产路径；不纳入 Mixed/CSV/live/非平表/预览 |
| **C2 第二阶段（可选）** | 若 C2-A/B 通过：再评估 L2 hit Owned reconstruction、更多边界（并发/预算压力等） | 未通过前不做 |
| **C3** | 生产接入决策：仅当正确性/性能/生命周期硬门槛全部通过才考虑生产实现 | 不自动开启默认 |

### 8.2 PoC 范围（C2-A/C2-B）

- 单个 Flat XLSX；一个或多个普通 Utf8 列；无 Mixed、无非平表转换、无 CSV/live。
- 数据规模：100K×20、500K×20（与 B4 对齐）；fixture 覆盖 null、空串、Unicode 多字节（含 emoji）、重复字符串、长字符串、BOM 组合、单列与多列。
- Variants（同 fixture/harness 对比）：
  - **Baseline**：当前 B4 生产路径（materialize decode → Relation → B3 raw payload / Arrow；如比较无 payload fallback 需单独标注）；
  - **Experimental（C2-A）**：独立 Owned Column 构造 + Arrow Utf8 构建，与 materialized 字符串/Arrow 对比；
  - **Experimental（C2-B）**：`RelationStorageMode='owned-raw-utf8'`（decode raw skip → build batch-level OwnedRawUtf8Column canonical copy → Relation 只持 owned → Arrow owned direct → DuckDB register/query）。
- 不改变生产默认值、不接入生产命令默认路径、不改缓存格式；PoC 通过独立脚本/测试或 flag 开关实现。

### 8.3 必须分阶段记录的时间指标

现有 B4 `materializeMs` 是粗粒度总指标，C2 必须拆开：

| 指标 | 定义 |
|---|---|
| `decodeMs` | `decodeXrb1Frame` 纯 decode 时间（raw skip vs materialize 分别测） |
| `ownedCopyMs` | 从 raw view 构建 batch-level OwnedRawUtf8Column（BOM canonicalization/offsets/data/validity 复制）时间 |
| `materializeMs` | Decode + Owned 构建（或 decode+materialize）的 total；不能只报一个粗粒度值 |
| `relationBuildMs` | `buildRelation`（metadata/provenance/anomalyIndex/nullable/validity）时间；事务提交流程时间 |
| `arrowBuildMs` | Owned Arrow / materialized Arrow 构建时间（区分 share/copy、rowFilter/selected fallback） |
| `ipcEncodeMs` | `tableToIPC` 时间与 IPC bytes |
| `registerMs` | `registerRelation` total（含 Arrow+IPC+insert；记录 stageMs） |
| `queryMs` / `e2eMs` | DuckDB 查询与完整链路 total |
| 内存 | 稳定态（Relation 构建完成后）：heapUsed/external/arrayBuffers/rss + ownedRawBytes；峰值态（Decode、Owned Copy、Arrow、IPC、DuckDB 注册）：上述指标峰值 + `pendingOwnedRawBytes`/`peakOwnedRawBytes`（无法精确统计时显式标 unavailable，不伪造）；分别对比 materialized/owned，不假设 Owned 一定更省内存 |
| 缓存场景 | 内存 LRU 命中 / 未命中的构建/注册时间与内存（C2 第一阶段不含 L2 hit；第二阶段另补） |

### 8.4 正确性硬门槛（查询结果完全一致）

C2-A/C2-B 必须以“**查询结果与 materialized baseline 逐值一致**”为硬门槛，不能只比较 Arrow buffer：

1. **C2-A Owned Column**：
   - BOM 上表全部组合（起始 BOM、末尾 BOM、连续 BOM、空串、null）、Unicode 多字节/emoji、重复/长串、offsets 边界；
   - `validity` bit-packed LSB-first 布局精确校验（bit 顺序、长度 `ceil(rowCount/8)`、尾部未使用 bit 为 0、无 null 时 `null`、`hasNulls` 与 bitmap 一致）；
   - `values===null`、无 frame/owner/lease 引用、独立 buffers、memoryBytes 精确等于实际字节；
   - Arrow Utf8/LargeUtf8 schema/nullBitmap/utf8 bytes/IPC roundtrip；Batch-level 多 batch 各自独立 offsets/data/validity。
2. **C2-B Relation 集成**：
   - DuckDB 查询结果：投影、WHERE equality/IN/contains/startsWith、ORDER BY（含 null ordering）、GROUP BY/COUNT/DISTINCT、聚合/Profile；rows/schema/类型/顺序与 baseline 完全一致；
   - fresh / memory LRU hit 行为一致（C2 第一阶段 L2 hit 保持 materialized fallback，另行回归现有 fallback 行为）；
   - Relation 中 Owned 列完全替代 JS String 数组（`values===null`；不创建 B3 payload；无隐藏字符串数组/无 frame owner/lease）；
   - 事务测试：预算超限 abort 后 materialized fallback 语义一致、partial owned buffers 释放、rawInputs/lease 释放、无半 Relation/泄漏；数据结构损坏（非法 UTF-8/offset 越界/单调性错误）fail closed；临时分配失败释放局部资源；Arrow 构建失败不自动回退/不 mutate Relation；
   - 生命周期/并发：丢弃 Relation 后 GC 可回收 owned buffers；LRU 淘汰不影响在途查询（强引用），在途查询结束后内存可回收；缓存淘汰/并发查询压测无失效；
   - 默认模式回归：flag off 时现有 283 项测试、生命周期脚本、B4 基线结果不回归。

### 8.5 C2 决策门槛（进入 C3 前必须满足）

C2 必须证明的不是“某个单点更快”，而是完整链路收益且没有把成本搬到另一阶段：

- **正确性硬门槛全部通过**（含查询结果完全一致、事务/失败路径、LRU/在途/并发生命周期）；
- **性能关系**：`ownedCopyMs + ownedArrowBuildMs < stringMaterializeMs + arrowBuilderMs`，并比较 `decodeMs`、`materializeMs`、`registerMs`、`e2eMs` 的完整链路；不能只拿 `ownedCopyMs` 对比 `decodeMs`；IPC/DuckDB 注册成本照常计入；
- **内存**：Owned Raw 稳态（Relation 构建完成）与峰值（Decode/Owned Copy/Arrow/IPC/注册）均与 materialized 基线对比报告；不预设 Owned 一定更省内存；无泄漏/无 frame 长期保留；LRU retention budget 与在途查询峰值有实测数据；
- **L2**：第一阶段不启用 Owned reconstruction；若后续要启用需在第二阶段单独验收（缓存命中结果/生命周期/内存）；
- 若收益不明显、或 `ownedCopyMs+arrowBuildMs` 抵消收益、或生命周期/语义/内存风险无法闭环，则 **不进入 C3 生产接入**，保留 materialized 路径并正式记录暂缓。

## 9. C1 开放问题最终决策（C1.1 收敛）

| 原开放问题 | C1 最终决策 | 处理阶段 |
|---|---|---|
| 1. 预算默认值 256 MiB/Relation、512 MiB LRU | 保留为 **PoC 初始参数**，不作为生产承诺；C2 实测校准；512 MiB 明确是 LRU retention budget，不是进程硬上限 | C2 校准 |
| 2. Owned 模式与 B3 payload | **Owned 模式不创建 B3 Registration Payload**；Relation 自身持有 owned storage，注册直接消费 Owned column；materialized 模式 B3 行为完全不变 | C1 确认 |
| 3. L2 Owned reconstruction | **C2 第一阶段不实现**，只验证 fresh + 内存 LRU；若第一阶段通过，C2 第二阶段再评估 L2 reconstruction | C2 第二阶段 |
| 4. Relation 内部存储位置 | 新增 Relation 内部 `RelationColumnBuffer` 判别联合（batch-level OwnedRawUtf8Column），**不修改 XRB1 协议类型/默认 decode 输出**；协议层不感知 owned | C1 确认 |
| 5. 诊断字段 | 先放内部诊断（storageMode/ownedRawBytes/pending/fallbackReason 等），**不修改统一结果协议**；是否外显由 C2 评估 | C2 评估 |
| 6. LargeUtf8 | **保留类型契约**；C2 第一阶段只验证普通 Utf8；LargeUtf8 继续由 B2/B4 既有测试覆盖，不在 C2 首版扩大验证范围 | C1 确认 |

### 仍未解决、留给 C2 实测的问题

- Owned Raw 与 JS String 的实际内存对比（堆/外部/arrayBuffers/RSS；稳定态与峰值态）需 C2 实测，不能预设 Owned 一定更省内存；
- `ownedCopyMs` 与 `ownedArrowBuildMs` 是否真正小于 `stringMaterializeMs + arrowBuilderMs` 需 C2 数据验证；
- L2 Owned reconstruction 的收益/生命周期/内存需 C2 第二阶段决定；
- 并发查询/淘汰下 `liveOwnedRawBytes` 峰值是否需要在未来引入全局 admission control，需 C2 并发实验数据决定；
- Arrow 构建失败若确认为 Owned adapter 能力问题，后续是否提供显式重建 materialized 的恢复路径需另行评审（C1 不允许自动回退/静默转换）。

## 10. C1.1 交付结论

- **C1.1 修订完成**：补齐事务式构建/失败分类、LRU retention budget 与 live/pending 指标边界、validity bit-packed LSB-first 契约、batch-level Owned storage 层级；并正式收敛原 6 个开放问题。
- **核心设计**：`OwnedRawUtf8Column` 是 batch-level 独立 owned 存储，启用时**完全替换**对应 Utf8 列 JS String 数组；BOM canonicalization 在构建 Owned Column 时一次性完成；不携带 `Xrb1RawFrameOwner/Lease`；不引入通用字符串计算引擎。
- **生命周期**：Relation 构建以事务管理 rawInputs 与 partial owned buffers；预算超限可 fallback materialized，数据完整性错误 fail closed，分配失败按既有错误语义，Arrow 构建失败不自动回退；成功提交前不进入缓存。
- **缓存策略**：关系 LRU 可持有 Owned Column，按 `cachedOwnedRawBytes` retention budget + 条目数淘汰；在途查询通过强引用安全；512 MiB 不是进程内存硬上限；L2 保持 frames 存储，C2 第一阶段 L2 hit 保持 materialized fallback；L3 格式不变。
- **Feature flag**：默认 `materialized`；C2 仅显式开启 `owned-raw-utf8`；关闭即可回滚，不改变协议/缓存格式。
- **下一步**：确认 C1.1 四项修订后关闭 C1；随后按 **C2-A（Owned Column 独立 PoC）→ C2-B（Relation 集成 PoC）→ C3（生产接入决策）** 顺序单独立项。**C1.1 不启动任何 C2 编码。**
