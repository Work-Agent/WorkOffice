# Task C1：Owned Raw Utf8 Column 设计

生成日期：2026-12-28  
状态：**C1 设计文档（待评审）**  
前置输入：`docs/xlsx/xlsx-task-c0-relation-string-materialization-audit.md`（C0，已归档）  
约束：本阶段**只做设计，不启动 C2 编码，不修改生产代码/测试/XRB1/C2b/Rust**；设计对象是 **Relation 的 Utf8 列存储表示与生命周期**，不是通用 JS 字符串计算引擎。

> 结论先行：采用显式 `RelationStorageMode`（默认 `materialized`，opt-in `owned-raw-utf8`）；启用时以 `OwnedRawUtf8Column` **完全替换**对应 Utf8 列的 JS String 数组，不并存两份数据；Owned Raw 独立拥有 offsets/data/validity，不携带 `Xrb1RawFrameOwner/Lease`；在构建 Owned Column 时完成 BOM canonicalization；Layer LRU 增加按字节预算淘汰，L2 仍存 XRB1 frames，L3 格式不变；首版只支持 flat XLSX 普通 Utf8 列，其余消费者明确 fallback。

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

### 2.1 判别联合

建议在 Relation 层引入两种显式存储（不改变 XRB1 协议层 `Xrb1RawUtf8Column` 的 decode 语义；decode raw 列在 Relation 边界被转换）：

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
  readonly ordinal: number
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
  /** 独立复制的 validity（1=valid，0=null；无 null 列可 null） */
  readonly validity: Uint8Array | null
  readonly maxOffset: number
  /** offsets.byteLength + data.byteLength + (validity?.byteLength ?? 0) */
  readonly memoryBytes: number
}
```

说明：

- **不再有 `raw: Xrb1Utf8RawView` 字段**：`OwnedRawUtf8Column` 不引用 `Xrb1RawFrameOwner/Lease`；decode 产生的 `Xrb1RawUtf8Column.raw` 只作为构建 Owned Column 的输入，不进入 Relation。
- `encoding/offsets` 宽度：canonical `maxOffset <= 0x7fffffff` 用 `utf8` + `Int32Array`；否则显式 `large_utf8` + `BigInt64Array`（与 B2/B4 LargeUtf8 语义一致；受内存预算约束通常不会在 500K 场景触发）。首版 C2 范围只验证普通 `utf8`，`large_utf8` 保留契约与 B2/B4 parity。
- `validity` 独立复制，避免 B0 之前的隐式 frame 持有；`columnNullable`/`columnIsNull` 直接读 validity（或 raw 构建时已计算 `hasNulls`），不再需要 `values` 数组。
- `memoryBytes` 用于 Relation/LRU 字节预算，必须精确等于 owned buffers 的字节总数（同进程不再另存副本）。

### 2.2 是否完全替换对应 JS String 数组？（核心决策）

**是。C1 明确采用“按 Relation 级模式替换”，而不是在旧 JS String 数组旁挂一份 Raw Buffer。**

规则：

1. `RelationStorageMode='owned-raw-utf8'` 只用于 flat XLSX fresh/ L2 构建路径；在该路径中，每个**普通 Utf8 列**都转换为 `OwnedRawUtf8Column`，该列的 `Array<string|null>` 不创建并立即丢弃（即 decode 阶段直接 `rawUtf8:true, utf8Materialization:'skip'`）。
2. 同一 Relation 内同一列不允许同时存在 `values: string[]` 与 `data: Uint8Array`。非 Utf8 列（Numeric/Bool/Int64/Null/Mixed）保持既有存储：Numeric/Bool/Int64 为 typed array；Mixed 仍为 materialized 值。
3. 因为 `utf8Materialization:'skip'` 只跳过 Utf8 列，Mixed 列（B1.1 既有语义）仍物化其混合值，不受 Task C 改变。
4. 如果某个 Utf8 列无法转换（预算超限、能力不支持等），**整 Relation 回退 materialized**（所有 Utf8 列都走旧路径），不产生“部分列 owned + 部分列 materialized”的混合状态作为 C1/C2 交付语义；回退需要记录 warning/诊断，且不能留下未释放 owned buffers。
5. **禁止双份**：C2/PoC 需要断言 `OwnedRawUtf8Column.values === null` 且 Relation 不持有 `Xrb1RawFrameOwner/Lease`；同时通过内存/GC 测试确认没有隐藏的 String 数组副本（例如 decode 不得先 materialize 再转 owned；如果发生，视为 PoC 失败并修正流程）。

### 2.3 与现有 `Xrb1RawUtf8Column` / `Xrb1ColumnBuffer` 的关系

- `xrb1.ts` 协议层继续保留 `Xrb1RawUtf8Column { utf8Materialized:false; values:null; raw: Xrb1Utf8RawView }`，作为 decode raw-only 能力（B1.1/B2 既有契约不破坏）。
- Relation 层新增 `OwnedRawUtf8Column`（无 `raw`，有 canonical offsets/data/validity），在设计评审后由实现阶段把 Relation 的批次列类型扩展为 `RelationColumnBuffer`（或等价判别联合）；不应把 `Xrb1RawUtf8Column` 直接塞入 Relation。
- 这是一次 Relation 内部存储适配，不改变 XRB1 导出协议/帧布局/`Xrb1ColumnarBatch` 对外默认 decode 输出；未开启 feature flag 时默认 decode 仍 materialize。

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
4. validity 独立复制（`new Uint8Array(sourceValidity)` 或按 canonical rowCount 生成同 bit 语义的独立 bitmap；无 null 则 `null`）；
5. `memoryBytes` 精确计算；返回不可变元数据对象（typed arrays 本身 JS 无法真正冻结，但契约禁止写入）。
6. 失败（越界/溢出/预算/非法输入）抛结构化错误并释放局部 buffers；Relation 层按 §5 fallback 规则处理。

### 3.3 Arrow 侧语义

- 因 canonical data 已无 cell 起始 BOM，Arrow 构建不再需要 B2 的 BOM scan/逐 cell 压缩（`xrb1-arrow.ts:434-449` 逻辑在 owned path 不重复执行）；owned path 直接使用 canonical offsets/data/validity 构造 Arrow Utf8/LargeUtf8。
- 默认 B2/B3 materialized/BOM 路径保持现有逻辑不变；C2 必须逐 cell 对比 owned Arrow 与默认 materialized 的字符串结果（含上表所有 BOM 组合、null/空串、Unicode、重复/长串）。

---

## 4. Consumer 清单与 fallback 边界

> 首版原则：flat XLSX 普通 Utf8 走 Owned Raw；其它消费者明确 fallback，不追求统一改造。

| 消费者 | 首版策略 | 具体边界/实现约束（设计契约） |
|---|---|---|
| Decode（flat XLSX fresh） | **支持 Owned Raw 构建** | 仅当 `RelationStorageMode==='owned-raw-utf8'` 且 flat 普通 Utf8 场景：`decodeXrb1Frame(..., { rawUtf8:true, utf8Materialization:'skip' })`；随后立即构建 Owned Column，丢弃 raw view；不创建 JS String[] |
| Relation 构建 | **支持 Owned Raw** | `buildRelation` 接受 raw column → 转 Owned；`columnNullable`/`columnIsNull` 改用 validity 或 raw validity，不读 `values`；`buildAnomalyIndex` 继续读 sideRecords.aux（不读列 values）；Relation 存 Owned column；`columnNullable` 不再抛 `relation.raw-utf8-unsupported`（owned 场景） |
| Flat XLSX Arrow 注册 | **支持 Owned Raw** | `DuckDbEngine.registerRelation` / `columnarBatchToArrowTable` 新增 Owned column 分支：直接以 canonical offsets/data/validity 构造 Arrow Utf8/LargeUtf8；无 BOM scan；支持 rowFilter/excludedRows 复制压缩、selected 列按 ordinal、对齐回退、null/空串；`ArrowColumnInfo.utf8` 扩展标注 `storage:'owned-raw-utf8'`（可选诊断字段） |
| Flat XLSX Query / Filter / Sort / GroupBy / Aggregate / Profile | **支持 Owned Raw** | 算子仍全部由 DuckDB SQL 执行，不在 JS 侧新增字符串比较器；输入经 Arrow 注册；结果协议/Result Processor 保持不变；查询结果与 baseline 完全一致作为验收门槛 |
| Diagnostics / Query Quality | **保持现有路径** | 只读 `anomalyIndex`、`sideRecords`、columns/coverage/lineage（`service.ts:4577-4716`、`query-quality.ts:39-90`）；不读 Utf8 values；`sideRecords.aux` 独立字符串物化保持现状（后续单独评估） |
| Schema Preview | **Materialized fallback** | `analyzer.ts:178-220` 预览导出/`schema.ts:205-306` 保持默认 materialize；不给 `detectSchema` 输入 Owned Raw（当前显式拒绝 raw）；最多 100 行，不是主瓶颈 |
| 非平表 Region 转换 | **Materialized fallback** | `analyzeNonFlatDisk`（`service.ts:1182-1223`）调用 `materializeRelation` 强制 `materialized`；`snapshotFromRelation`/`relationColumnValues` 不改语义 |
| CSV Provider | **Materialized fallback** | `service.ts:2950-3216` 保持字符串数组/现有 `buildRelation` 路径 |
| Live Snapshot Provider | **Materialized fallback** | `service.ts:4812-5152` 保持 mixed/字符串数组路径 |
| Mixed 列 | **Materialized fallback** | B1.1 skip 只作用于 Utf8；Mixed 列继续 materialize values；`buildRelation`/Schema/Anomaly 对 Mixed 既有路径不变 |
| `relationColumnValues` | **仅测试/兼容，非生产 flat 路径** | 对 Owned column 明确抛结构化错误或仅在显式 debug helper 中按需 materialize；平表 Query/Profile/Aggregate 不调用它；非平表已 fallback materialized |
| L2 Cache | **保持 XRB1 frames 字节存储** | L2 不存 Owned/raw column/owner/lease；命中时按 §6 策略从 frame bytes 复制构建 Owned 或 fallback materialized |
| L3 Cache | **不改格式** | 继续存查询结果 JSON envelope；不新增 Raw Column 持久化协议 |
| Registration Payload（B3） | **默认模式保留；Owned 模式不启用** | 见 §7：owned 模式的关系已有 Relation 级 Owned storage，不再为该 Relation 创建/传递 B3 临时 payload，避免双份 raw 生命周期/内存；materialized 模式 B3 行为完全不变 |

**明确不做**：不为 CSV/live/Mixed/非平表/Schema 预览强行统一 Owned storage；不为 flat Query 引入 JS `compareUtf8`/通用 accessor；不改变 `Xrb1ColumnarBatch` 默认 decode 输出契约。

---

## 5. Relation / LRU 内存预算与淘汰

### 5.1 字节计量

- 单列：`column.memoryBytes = offsets.byteLength + data.byteLength + (validity?.byteLength ?? 0)`；
- 单 Relation：`relation.ownedRawBytes = sum(OwnedRawUtf8Column.memoryBytes)`（仅统计 owned Utf8；materialized 列不计入该字段）；
- 缓存总计：`cachedOwnedRawBytes = sum(relation.ownedRawBytes)`（LRU 内）；预算同时约束条目数（既有 `MAX_CACHED_RELATIONS=2`）与 owned 字节数。

### 5.2 初始预算参数（设计建议，需 C1 评审 + C2 校准）

建议在 `limits()` / Analysis 选项增加可覆盖配置（具体常量名/值实现阶段确认；不发生效前不改生产）：

| 配置 | 建议初始默认 | 说明 |
|---|---:|---|
| `analysisRelationStorageMode` | `'materialized'` | 默认关闭 owned；opt-in |
| `analysisOwnedRawMaxBytesPerRelation` | 256 MiB（待 C2 校准） | 单个 Relation 的 Owned Raw 上限；超过则整个 Relation 回退 materialized；需覆盖 500K×20 strings 目标数据规模（C2 实测校准） |
| `analysisOwnedRawCacheMaxBytes` | 512 MiB（待 C2 校准） | `cachedRelations` LRU 中所有 Owned Raw 字节上限；与 MAX_CACHED_RELATIONS=2 同时生效 |
| hard data budget behavior | 回退 + warning | 不静默截断/不半成品存储；回退需显式诊断（如 `relation.owned-raw-fallback:budget`，不改变既有错误码契约） |

> 数值不是生产承诺；C2 必须针对 100K/500K、内存峰值与 DuckDB memory limit 512MB 校验后确认。默认开启前必须由 C3 决策。

### 5.3 构建期超预算与回退

1. 构建 Owned Raw 时累计 `ownedRawBytes`；若预计/实际超过 per-relation 上限：
   - 丢弃已创建的 owned buffers（不进入 Relation）；
   - 从当前 raw views（此时仍在 decode 生命周期内）将 Utf8 列 materialize 为 JS String 数组（使用默认 `TextDecoder` 逐 cell 语义，或重新以 materialize 模式解码当前 frame；优先避免重复导出）；
   - 返回 materialized Relation，并记录显式 warning/diagnostic；不保留任何 owned buffer/owner/lease；
   - 若回退本身失败，按既有错误语义 fail closed（不能产生半 Relation/泄漏）。
2. 预算检查必须在 Relation 被写入 `cachedRelations` 之前完成；超预算 Relation 不作为 owned 缓存项。
3. 不在 C1/C2 首版做“部分列 owned、部分列 materialized”的混合预算切分；保持 Relation 级模式简单可回退。

### 5.4 LRU 淘汰与在途查询安全

- `cachedRelations` 现有 LRU 容量 2（`service.ts:126-145`）；扩展为 **条目数 + owned 字节预算** 双约束：插入新 Relation 时，循环淘汰最旧项直到 `size <= 2 && cachedOwnedRawBytes <= budget`；若单项本身超 per-relation 预算，已在 §5.3 回退 materialized，不进入 owned 缓存。
- **在途查询不持有可被淘汰释放的 lease**：查询开始时通过局部变量捕获 `Relation` 强引用；LRU `delete` 只移除缓存 map 引用，不会使在途 Relation/owned buffers 失效；最后一个引用释放后由 JS GC 回收 buffers。**不需要也不引入 owner/lease 给 LRU/cache**。
- 缓存命中（内存 LRU）直接复用 Relation 的 Owned column 注册 DuckDB；不会重新 decode/materialize。缓存淘汰后新请求重新 materialize（或将来 L2 rehydrate）。
- 并发/失败：`materializeRelation` 失败释放局部 owned buffers；`registerRelation` 失败不释放 Relation（不变）；无 lease 共享/跨任务释放问题。
- 需要诊断字段：`relation.lineage`/结果 diagnostics 可记录 `storageMode`、`ownedRawBytes`、`fallbackReason`（不改变既有输出字段语义；可选新增字段设计阶段评审）。

---

## 6. L2 Cache 命中构建策略

### 6.1 既有行为（已验证事实）

- L2 缓存内容：XRB1 原始 frames + header（`analyzer.ts:388-413,696-722`；`cache.ts:120-185`）；不是 decoded Relation/JS strings。
- L2 命中：`decodeCachedRelationBatches` 当前默认 materialize decode（`analyzer.ts:499-524,621-647`），不产生 B3 payload，走 materialized fallback。

### 6.2 Owned 模式下 L2 命中设计

当 `RelationStorageMode==='owned-raw-utf8'` 且 L2 命中：

1. 从 L2 读取符合上限的 frame bytes（加载进内存的 frame/cache bytes 只作为临时输入）；
2. 逐 frame 以 `rawUtf8:true, utf8Materialization:'skip'` 解码（与 fresh owned 路径一致）；
3. 为选定普通 Utf8 列构建 `OwnedRawUtf8Column`：**必须复制 canonical offsets/data/validity 到独立 buffers**，禁止把 L2 bytes 的 `subarray` 直接存入 Owned column；
4. 累计 `relation.ownedRawBytes` 并应用 §5 预算/回退；超预算回退 materialized（可从 raw views materialize 或改为默认 decode，优先避免重复读盘）；
5. 构建完成后丢弃临时 frame/cache views（不保留 L2 bytes 引用到 Relation/LRU），Relation 只持有 owned buffers；
6. 若 L2 损坏/解析失败，沿用既有删除缓存并 fallback 重新导出的错误处理（不改变缓存正确性策略）。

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
4. 非 schema/preview 的完整 Relation 构建（`materializeRelation` fresh 或 eligible L2 hit）；
5. 预算与转换成功；否则整 Relation 回退 materialized 并记录原因。

### 7.3 回退/回滚

- **运行时回退**：`RelationStorageMode` 默认 materialized；单 Relation owned 构建失败/超预算 → materialized fallback + warning，无半成品、无资源泄漏；测试必须覆盖预算超限/转换失败 fallback。
- **版本回滚**：关闭 flag 即完全走旧路径；没有新缓存格式、没有新文件、没有协议变更，不需要清 L2/L3 缓存；若有新诊断字段变化只影响结果展示，不破坏旧字段。
- **与 B3 payload 的关系**：owned 模式下 fresh export **不创建 B3 Registration Payload**（因为 Relation 自身已持 owned storage；registerRelation 直接消费 Owned column）；materialized 模式继续使用 B3 payload 路径，B0/B1/B2/B3 契约完全不变。需要避免同一请求同时创建 owned copies 与 B3 task lease/views 造成双份 raw/生命周期混用。

---

## 8. C2 PoC 实验方案与验收指标（尚未启动）

> 本节只定义 PoC 计划，**不实现代码**；C1 评审通过后单独开启 C2 任务。

### 8.1 PoC 范围（最小可验证切片）

- 单个 Flat XLSX；一个或多个普通 Utf8 列；无 Mixed、无非平表转换、无 CSV/live。
- 数据规模：100K×20、500K×20（与 B4 对齐）；fixture 覆盖 null、空串、Unicode 多字节（含 emoji）、重复字符串、长字符串、BOM 组合、单列与多列。
- Variants（同 fixture/harness 对比）：
  - **Baseline**：当前 B4 生产路径（materialize decode → Relation → B3 raw payload / Arrow，或明确记录当前 default production path）；
  - **Experimental**：`RelationStorageMode='owned-raw-utf8'`（decode raw skip → build OwnedRawUtf8Column canonical copy → Relation 只持 owned → Arrow owned direct → DuckDB register/query）；
  - 可选对照：`materialized` 无 payload 路径，用于单独看 Arrow Builder fallback。
- 不改变生产默认值、不接入生产命令默认路径、不改缓存格式；PoC 通过独立脚本/测试或 flag 开关实现。

### 8.2 必须分阶段记录的时间指标

现有 B4 `materializeMs` 是粗粒度总指标，C2 必须拆开：

| 指标 | 定义 |
|---|---|
| `decodeMs` | `decodeXrb1Frame` 纯 decode 时间（raw skip vs materialize 分别测） |
| `ownedCopyMs` | 从 raw view 构建 OwnedRawUtf8Column（canonicalization/copy）时间 |
| `materializeMs` | Decode + Owned 构建（或 decode+materialize）的 total；不能只报一个粗粒度值 |
| `relationBuildMs` | `buildRelation`（metadata/provenance/anomalyIndex/nullable）时间 |
| `arrowBuildMs` | `columnarBatchToArrowTable` / owned Arrow 构建时间（区分 share/copy） |
| `ipcEncodeMs` | `tableToIPC` 时间与 IPC bytes |
| `registerMs` | `registerRelation` total（含 Arrow+IPC+insert；记录 stageMs） |
| `queryMs` / `e2eMs` | DuckDB 查询与完整链路 total |
| 内存 | 峰值 RSS、heapUsed/external/arrayBuffers；Owned Raw bytes 汇总；**不得把峰值 RSS 下降作为唯一验收条件**，需分别报告复制成本与最终内存 |
| 缓存场景 | 内存 LRU 命中 / L2 命中 / 未命中的构建/注册时间与内存 |

### 8.3 正确性硬门槛（查询结果完全一致）

C2/PoC 必须以“**查询结果与 materialized baseline 逐值一致**”为硬门槛，不能只比较 Arrow buffer：

1. **Decoder/Relation 值**：BOM 上表全部组合、null vs 空串、Unicode 多字节、重复/长串、offsets 边界；相对默认 `TextDecoder` 逐 cell parity；
2. **Arrow Utf8 / LargeUtf8**：schema、null bitmap、utf8 bytes、IPC roundtrip；B2 已有 raw path 测试复用；
3. **DuckDB 查询结果**：至少覆盖投影、WHERE equality/IN/contains/startsWith、ORDER BY（含 null ordering）、GROUP BY/COUNT/DISTINCT、聚合/Profile；结果 rows/schema/类型/顺序与 baseline 完全一致；
4. **缓存**：fresh / memory LRU hit / L2 hit 三种路径结果一致；
5. **生命周期/并发**：Owned column 不持有 frame/owner/lease；丢弃 Relation 后 GC 可回收 owned buffers；LRU 淘汰不影响在途查询（在途强引用）；超预算 fallback materialized 语义一致且无泄漏；同请求失败路径释放局部 buffers；并发查询/注册同表名遵循 A4 现有注册锁语义；
6. **双份存储检查**：owned 模式 fresh decode 不创建 `Array<string|null>`（可通过测试/诊断计数断言与内存对照）；`OwnedRawUtf8Column.values===null`；不创建 B3 payload；不保留 `Xrb1RawFrameOwner/Lease`；
7. **默认模式回归**：flag off 时现有 283 项测试、生命周期脚本、B4 基线结果不回归。

### 8.4 C2 决策门槛（进入 C3 前必须满足）

- 正确性硬门槛全部通过（含查询结果完全一致）；
- `ownedCopyMs` 小于被消除的 JS String decode/Builder 收益，且 `materializeMs`/`registerMs`/E2E 相比 baseline 有明确改善（不能只把成本从一个阶段搬到另一个阶段）；
- Owned Raw 内存（owned buffers + 峰值）不高于合理基线，且无泄漏/无 frame 长期保留；
- LRU 预算/淘汰/在途查询/L2 命中/fallback 均通过；
- 若收益不明显或生命周期/语义风险无法闭环，则 **不进入 C3 生产接入**，保留 materialized 路径并正式记录暂缓。

---

## 9. 需要 C1 评审确认的开放问题

1. **预算默认值**：256 MiB/Relation、512 MiB LRU 总量是否合适？是否应与 DuckDB `analysisMemoryLimitMb` 联动/独立配置？需 C2 实测校准。
2. **Owned 模式与 B3 payload 的关系**：C1 建议 owned 模式不创建 B3 payload；确认是否需要保留“owned 只用于缓存/Relation、register 仍走 B3 payload”的替代方案（会引入双份 raw 生命周期，不推荐）。
3. **L2 命中策略**：是否首版即从 L2 frames 复制构建 Owned，还是先保持 L2 hit materialized fallback、只优化 fresh? C1 建议先实现/验证 fresh + 内存 LRU，L2 owned reconstruction 作为 C2 第二对照项（避免扩大首版风险）。
4. **Owned column 在 Relation 类型中的具体位置**：扩展 `Xrb1ColumnBuffer`/`Xrb1ColumnarBatch.columns` 还是新增 `RelationColumnBuffer` 包装层？需确保不改变 `Xrb1ColumnarBatch` 默认 decode 输出协议；建议 Relation 层内部适配、协议层不感知 owned。
5. **诊断/warning 字段**：新增 `storageMode/ownedRawBytes/fallbackReason` 字段的兼容性与是否进入结果协议（C1 默认不动 unified result 协议；可放 diagnostics/内部 lineage 可选字段）。
6. **LargeUtf8**：C2 是否包含 2GB 逻辑溢出 path？C1 建议保留契约但 C2 只验证普通 Utf8（与 B2/B4 LargeUtf8 既有验证互补）。

---

## 10. C1 交付结论

- **C1 设计选择**：`OwnedRawUtf8Column` 作为 Relation 级独立 owned 存储，**完全替换**启用列的原 JS String 数组；BOM canonicalization 在构建 Owned Column 时一次性完成；独立于 `Xrb1RawFrameOwner/Lease`。
- **缓存策略**：Relation LRU 可持有 Owned Column 但必须有 per-relation + cache 字节预算与淘汰 fallback；L2 保持 XRB1 frames 存储并在 owned 模式下复制 canonical columns（或将 L2 owned reconstruction 放 C2 第二对照）；L3 格式不变。
- **首版范围**：flat XLSX 普通 Utf8 → Owned Raw → Arrow 注册 → DuckDB Query/Profile/Aggregate；Schema 预览、CSV/live、Mixed、非平表、Diagnose 元数据路径保持 materialized/既有行为。
- **Feature flag**：默认 `materialized`；C2 仅显式开启 `owned-raw-utf8`；关闭即可回滚，不改变协议/缓存格式。
- **下一步**：完成 C1 评审并确认 §9 开放问题；通过后单独立项 C2 受限 PoC，按 §8 指标与硬门槛验收；**C1 阶段不启动 C2 编码、不修改生产代码。**
