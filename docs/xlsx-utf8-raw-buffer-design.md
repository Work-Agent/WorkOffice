# XLSX Utf8 Raw Buffer 生产接入设计（Task B）

状态：**设计文档，未修改任何生产代码**。本设计基于实验提交 `1dd7a32`、Task A1/A2（Numeric/Null/纯型 Mixed 直构）与 A4（分块事务注册）现状，C2b Direct Reader / XRB1 协议冻结；插件版本保持 `0.3.18`，`wasm.lock.json` 不变。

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

> 以下为接口草案，用于评审所有权与调用边界；不是已实现代码。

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
| 1. 正常注册期间 | Relation 持有 decoded batches（和可选 raw views）；`registerRelation` 的 chunk 构建 Arrow Table，再 `tableToIPC` | frame 必须存活至 chunk IPC 编码完成；chunk 级 lease 与 Relation 级 lease 分离，避免提前释放 |
| 2. 注册成功后（Relation 仍在缓存） | 若 Relation 保留 raw view，frame 继续驻留；若 Relation 只保留 decoded strings，frame 可释放 | 第一版建议 Relation 不默认保留 raw frame；若保留，必须计算进 retainedMemory/LRU 预算 |
| 3. IPC 编码完成后 | IPC 是独立副本；Arrow chunk table/vectors 可丢弃；frame 引用由 Relation/其它 view 决定 | 丢弃 chunk table + release chunk lease；不保留 chunk 级 Arrow Table |
| 4. Relation 缓存命中 | 命中时复用 Relation；若含 raw view 则复用 frame 数据，避免重解码 | raw view 必须保持不可变；缓存命中不计为新的 frame owner；需监控 retained memory |
| 5. LRU 淘汰 | 淘汰 Relation 必须释放其持有的 raw view/lease；若无其它引用，frame/decoded payload 可回收 | 不做全局 frame 缓存/全局强引用；淘汰测试用 WeakRef/--expose-gc 验证无残留 |
| 6. Relation 显式释放 / resetAnalysis | 释放 Relation 全部 batches/raw views/sideRecords/anomalyIndex | 生命周期测试验证释放后 frame 与 decoded payload 均可回收 |
| 7. 注册失败与异常退出 | Task A4 会回滚事务、重建 connection/fail-closed；中间 chunk Arrow Table/IPC 与临时 lease 必须释放 | `try/finally` 释放 chunk lease；失败不改变已缓存 Relation 的 owner；不产生 frame 泄漏 |

结论：**在未修改 Relation/LRU 实现的前提下，第一版最安全的方案是 raw Utf8 view 仅作为 decode→Arrow/IPC 的短生命周期 lease，不进入 `cachedRelations` 的长期持有；若要在 Relation 长期保留 raw view，必须单独设计 owned raw column + 缓存预算/淘汰释放，并单独评审。**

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

1. **Decode 成本是否真正省掉**：若 Relation/语义层继续保留 JS String[]，raw view 只省 Arrow Builder 的 JS String→UTF8 二次编码与数组构建；只有进一步采用“raw/owned Utf8 列 + 语义层按需解码”才能省掉每 cell `TextDecoder`（实验 100K strings decode 约 1010ms 未计入 Arrow 阶段）。后者是更大的契约变更，需单独立项。
2. **Frame 保留 vs 复制策略**：共享单列视图会保留整个 frame；selected columns 很少/列跨度大时复制可能更省内存；需要预算阈值与实测。
3. **Relation/LRU 长期驻留**：若 raw view 存进 Relation，frame 生命周期延长到缓存淘汰；本设计第一版建议不进入长期缓存，后续需专门设计 owned raw column 与 LRU release。
4. **可变性防护**：JS TypedArray 不能运行时冻结；只能靠内部模块边界/只读契约/测试约束；若输入 frame 可能被外部修改，需提供 copy 保底。
5. **偏移/端序/对齐**：u32→Int32 共享仅在小端且 offsets<=Int32 max 时安全；其它情况复制/转换 LargeUtf8。
6. **DuckDB-Wasm LargeUtf8 语义**：需单独验证 DuckDB 列类型、查询与 Arrow LargeUtf8 映射；溢出路径不能默认使用。
7. **IPC 复制仍存在**：raw Utf8 直构不会消除 `tableToIPC` 完整复制；strings 直构后 IPC encode 可能成为最大阶段，后续可能需要在 Task B 之外另立 IPC 优化任务。
8. **与 Task A4 分块/事务/恢复的交互**：chunk 级 Arrow Table 必须不跨 IPC 编码/insert 保留；失败回滚/重建 connection 时释放 lease 与临时表；需新增失败生命周期测试。
9. **多 frame/多 page 并发**：worker transfer/owner 独立；不允许全局 owner 表；并发生成/释放需引用计数准确。
10. **API 兼容**：raw view 必须 opt-in；不得改变 `decodeXrb1Frame` 默认输出、既有 `Xrb1ColumnarBatch` 消费方、XRB1 协议或 `wasm.lock.json`。

## 10. 后续生产实施拆分建议（评审通过后）

| 阶段 | 内容 | 边界/门禁 |
| --- | --- | --- |
| B1 | Raw frame owner/lease + Decoder opt-in raw Utf8 view 接口 + 边界单元测试 | 不改默认 decode 输出；不接入 Relation 缓存；验证 offset/validity/null/empty/oom/overflow 拒绝 |
| B2 | `xrb1-arrow.ts` Utf8/LargeUtf8 直构 + rowFilter/selected/copy fallback + parity/IPC 测试 | 与 A1/A2 共存；不改变 Mixed 异质字符串化语义；可 feature flag 关闭回退旧路径 |
| B3 | Relation/register 集成与生命周期策略（第一版建议 ephemeral lease，不默认缓存 raw view；评估 owned raw column 方案） | A4 事务/锁/恢复路径集成；释放/LRU/失败无泄漏；单独评审缓存策略 |
| B4 | 100K/500K E2E + 内存/生命周期基准 + DuckDB LargeUtf8 验证 | 达到性能收益且无回归；Task A 与 Task B 独立提交/独立回滚 |

**Task B 当前完成标准：设计文档评审通过；生产 Decoder / Arrow Adapter / DuckDB 注册链路在评审通过前不得修改。**
