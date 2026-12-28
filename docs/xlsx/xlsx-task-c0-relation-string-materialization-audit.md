# Task C0：Relation-backed XLSX 分析链路 JS String 物化路径审计

生成日期：2026-12-28  
审计分支/基线：审计执行于 Task A+B 合并代码基线 `8a7a086`；当前 `main` @ `c99fe6d`（仅插件版本 `0.3.18→0.3.19` 的 manifest/README 变更，不改变分析代码；P0 检查在 `8a7a086` 同代码树执行）  
任务约束：只做代码审计、调用链梳理、性能定位与设计建议；**不修改生产代码、不修改 XRB1/C2b/Rust、不新增/改变测试结果**。

> 阅读说明：本文用 **[已验证事实]** 标识直接来自当前源码、测试或已归档基准 JSON 的结论；用 **[设计推测]** 标识尚未实现/未验证的后续设计建议。源码位置均为当前 `main` 文件行号。

## 0. 前置：合并后基线确认（P0）

| 检查 | 命令/证据 | 结果 |
|---|---|---|
| 分支状态 | `git status` / `git rev-parse HEAD` | 审计基线 `8a7a086`（Task A+B 合并）；当前 main 顶部 `c99fe6d` 仅版本文本变更；分析代码一致 |
| TypeScript | `pnpm --filter @workstudio/plugin-xlsx typecheck`（`sync-renderer` + `tsc --noEmit`） | 通过，exit 0 |
| WASM 强制模式 | `XLSX_REQUIRE_WASM=1 node packages/xlsx/scripts/ensure-wasm.mjs --require` | 通过；pinned cache 与固定版本一致 |
| 全量测试 | `node --test packages/xlsx/tests/*.test.mjs` | **283 tests / 282 pass / 1 skipped / 0 fail**（约 75.0s） |
| Task A 生命周期 | `verify-production-lifecycle.mjs --expose-gc` | 14/14 通过 |
| B0 validity | `verify-utf8-validity-retention.mjs --expose-gc` | 6/6 通过 |
| Task B 生命周期 | `verify-task-b-lifecycle.mjs --expose-gc` | 10/10 通过 |
| DuckDB LargeUtf8 | `verify-duckdb-large-utf8.mjs` | 7/7 通过 |
| 版本/WASM 约束 | `packages/xlsx/package.json` / `wasm.lock.json` | 审计基线版本 `0.3.18`；当前 main `c99fe6d` 统一升至 `0.3.19`（仅 manifest/README 文本，不改分析代码）；wasm sha256 `e1ea2982...f9033c72af`，7,574,509 B；未变 |
| 合并后性能基线 | 在 main 上重跑 `benchmark-production-b4-e2e.mjs --rows 100000,500000 --datasets numeric,mixed,strings --warmup 1 --runs 2`（临时输出目录） | 通过，量级与归档 `production-b4-e2e-*` 一致；numeric 波动属于测量噪声，不作为新收益结论 |

合并后重跑 B4 E2E p50（ms，临时输出目录，不覆盖归档结果）：strings 100K default/raw 3093.947/1505.758，500K 16379.140/7475.264；mixed 100K 989.717/694.603，500K 8006.455/2851.268；numeric 100K 233.714/206.897，500K 992.141/849.925。与已归档结果存在正常测量波动；本报告性能归因优先引用已归档的 `results/production-b4-*.json` 与 `production-arrow-b2-*.json`。

## 1. 当前 Relation-backed 完整调用链

### 1.1 XLSX → Decode → Relation

```text
WASM exportNext(exportId) → XRB1 frame bytes
  │
  ├─ 路径 A：fresh export（未命中 L2）
  │    export-relation.ts:146-188 iterateExportRelationFrames(options.decodeOptions?)
  │      → xrb1.ts decodeXrb1Frame
  │         - 默认/ B3 materialize：Utf8 → TextDecoder 逐 cell JS String[]
  │         - rawRegistrationPayload:true：rawUtf8:true + utf8Materialization:'materialize'
  │           （analyzer.ts:696-702；仍保留 JS String 批次，同时捕获 raw views）
  │    → analyzer.ts materializeRelation (527-764)
  │         ├─ payloadBuilder.captureBatch (registration-payload.ts:115-153)
  │         │    保留任务 lease 的 raw views；返回剥离 rawUtf8/rawFrameOwner 的 batch
  │         ├─ batches.push(clean batch)
  │         ├─ L2 writer 写原始 XRB1 frame bytes（cache.ts openWriter 120-155）
  │         └─ buildRelation (relation.ts:482-668)
  │              → Relation { columns, rowCount, batches, sideRecords, anomalyIndex, coverage, ... }
  │
  └─ 路径 B：L2 缓存命中（analyzer.ts:621-647）
       cache.getBytes → decodeCachedRelation (415-480)
         → decodeCachedRelationBatches (499-524) 逐 frame decodeXrb1Frame（默认 materialize）
         → buildRelation；不产生 Registration Payload（B0/B3 fallback）

Relation 后续：
  ├─ service.ts relationFor (786-835)
  │    → 内存缓存 cachedRelations LRU 2（126-145）只保存 Relation
  ├─ profile/aggregate/query：
  │    → relationFor/ materializeRelation → QueryService / DuckDbEngine.registerRelation
  │       duckdb.ts:774-791 逐 batch columnarBatchToArrowTable (xrb1-arrow.ts:663-720)
  │         - 有 B3 payload rawUtf8 时 applyRawUtf8Override (404-421) → makeRawUtf8Vector
  │         - 无 payload/缓存命中：materialize Utf8 走 vectorFromArray 字符串数组 Builder (638-653)
  │       → Arrow Table (duckdb.ts:749) → tableToIPC (752) → insertArrowIPC (757)
  │    → DuckDB SQL 执行（runProfile analyzer.ts:1145-1317；runAggregate 844-1053；query-service.ts:55-95）
  │    → duckdb.ts:452-500 解析查询结果行（受 maxRows/maxBytes 限制）
  ├─ diagnose：service.ts:4577-4716 读 Relation.anomalyIndex / sideRecords / columns 元数据
  ├─ 非平表磁盘分析：service.ts:1182-1223
  │    materializeRelation(__raw_region) → snapshotFromRelation (954-988)
  │      → relationColumnValues (relation.ts:729-762) 全量展开列值 → LiveSnapshot
  │      → transformRegionSnapshot → analyzeLiveSnapshot
  └─ Schema 预览：analyzer.ts:178-220 只导出 previewRows ≤100 行 →
       detectSchema (schema.ts:1015+) → buildGrid (245-306) 读取预览值/文本
```

### 1.2 已验证调用链事实

- **[已验证事实]** fresh export 的 B3 `rawRegistrationPayload` 路径仍以 `utf8Materialization:'materialize'` 解码（`analyzer.ts:696-699`），因此 Relation 批次仍创建完整 `Array<string|null>`；raw view 只是同时附加捕获，随后由 payload 持有，Relation 批次被剥离 raw 字段（`registration-payload.ts:115-153`）。
- **[已验证事实]** L2 缓存命中路径默认 materialize（`analyzer.ts:499-524`、`621-647`），且明确不返回 payload。
- **[已验证事实]** `cachedRelations` 内存 LRU（`service.ts:126-145`）保存的是 `Relation`；Relation 的 `batches` 在 `relation.ts:645` 整体保存，包含 materialized Utf8 JS String 数组。
- **[已验证事实]** B3 payload 不进入 Relation/LRU/L2；`service.ts` 在注册完成后通过 `finally` 释放 payload（`service.ts` relationFor/profile/aggregate/query 路径；`registration-payload.ts:176-...`）。
- **[已验证事实]** Flat XLSX 的 Query/Aggregate/Profile 执行器是 DuckDB SQL，不直接逐行读取 `Relation.batches[].columns[].values`；SQL 执行前只需把 Relation 注册为 DuckDB 表（`duckdb.ts:774-791`）。

## 2. 所有主要 JS String 物化点及源码位置

| 编号 | 阶段 | 源码位置 | 物化行为 | 是否当前必须 |
|---|---|---|---|---|
| M1 | XRB1 Utf8 列 Decode（默认/Relation 路径） | `xrb1.ts:244` (`TextDecoder`)、`338-347` (`decodeUtf8`)、`657-710`（Utf8 分支，`676-688` 创建 `new Array(rowCount)` 并逐 cell `TextDecoder.decode`） | 每列 `rowCount` 个 JS String/null；帧内 BOM 首字节由 `TextDecoder` 默认剥离 | Relation-backed 当前必须：`materializeRelation` 默认 decode 与 B3 fresh 均 materialize（`analyzer.ts:696-699`） |
| M2 | XRB1 Raw skip（非 Relation 生产路径） | `xrb1.ts:663-674`（无 String 逐 cell 校验）、`690-710`（raw view）、`712-746`（`values:null`/`utf8Materialized:false`） | 不创建 JS String，不调用 `TextDecoder`；输出 raw view | B1.1 可选 opt-in；当前仅 raw-only/B2 基准使用，B3 Relation 路径未启用（B4 已记录边界） |
| M3 | XRB1 side record aux | `xrb1.ts:875-930`（约 930 行 `decodeUtf8(aux,...)`） | formula/error/type-mismatch 的 aux 文本解码为 JS String | 独立于列字符串，数量受 sideRecords 限制；`buildAnomalyIndex` 依赖 `record.aux`（`relation.ts:405`） |
| M4 | Relation 构建 nullable 扫描 | `relation.ts:259-277`（`columnNullable` 对 utf8 执行 `column.values.some(v => v === null)`）；`relation.ts:197-205`（`columnIsNull` 拒绝 `values===null`） | 扫描整列 JS 数组判断 null | 不需要完整字符串，只需 null 位/validity；但当前接口限制必须 materialized |
| M5 | Relation 存储 | `relation.ts:482-668`（`buildRelation`；`589` nullable；`612-619` anomalyIndex；`645` `batches` 存入 Relation） | Relation 长期持有所有 batches 的 JS String 数组 | 当前：Query/Profile/Aggregate 的注册桥 & 非平表/预览/缓存需要；但 flat DuckDB SQL 执行本身不读 |
| M6 | Relation 展开数组 | `relation.ts:729-762`（`relationColumnValues` 创建新数组并逐行 push 值；utf8 分支拒绝 raw） | 全列复制为 JS 数组（字符串值重复引用/复制） | 仅被 `service.ts:954-988 snapshotFromRelation` 调用（非平表磁盘路径） |
| M7 | 非平表磁盘转换 | `service.ts:1182-1223`（`analyzeNonFlatDisk` → `snapshotFromRelation`），`service.ts:954-988` | 把 `__raw_region` Relation 全量展开为 LiveSnapshot 单元格，再 transform | 当前非平表语义需要完整值/文本；首版 Raw-backed 可保持 materialized fallback |
| M8 | Schema 预览 | `analyzer.ts:178-220`（`previewRange` 最多 100 行 + `exportAll` 默认 decode）；`schema.ts:205-237`（`gridCellValue/Text`）、`245-306`（`buildGrid` 读取所有预览 cell；utf8 raw 抛 `schema.raw-utf8-unsupported`） | 预览批次 Utf8 字符串 + GridCell value/text/rawText | 预览有界（≤100 行）；可用于 header/type/role 识别，当前需要文本 |
| M9 | 默认 Arrow Utf8 Builder | `xrb1-arrow.ts:638-653`（`new Array<string|null>(n)` + `String(value)` + `vectorFromArray`） | 无 raw override 时把 materialized Utf8 再复制/编码到 Arrow | 当前 cache/L2 hit fallback、CSV/live Relation 等需要；fresh B3 payload 可用 `applyRawUtf8Override` (404-421) 绕过 |
| M10 | DuckDB 查询结果 | `duckdb.ts:452-500`（`table.toArray()` → `row.toJSON()` → `normalizeValue` → `JSON.stringify` 计字节） | 查询结果行转 JS 对象/字符串，受 `maxRows/maxBytes` 限制 | 输出协议需要；不是输入列物化，规模受结果预算约束 |
| M11 | Result 文本/协议 | `analyzer.ts:795-812`（`renderTableText` `String(value)` + 20,000 截断）；`result-processor.ts:163-230`（统一结果协议组装） | 查询结果行转文本/JSON | 输出需要；规模受结果限制 |
| M12 | L2/L3 cache | L2：`analyzer.ts:388-413` JSON header、`696-722` 写原始 frame bytes；`cache.ts:120-185` 字节读写。L3：`cache.ts:187-202` JSON 序列化/反序列化查询结果 envelope | L2 不存 decoded strings；L3 存结果信封（行/字符串受预算） | L2 是原始 XRB1 bytes；L3 是查询结果缓存，不是列数组 |
| M13 | CSV/Live 其它 Relation Provider | `service.ts:2993-3158`（CSV `buildBatch` 创建 `Array<string|null>`）、`4812-4868`（live preview mixed values）、`4914-5108`（live relation strings） | 从既有 JS/CSV 文本行创建字符串数组 | 与 XRB1 Raw Utf8 无关的独立 Provider；Task C 首版不应仓促改动 |

### 2.1 重复物化/复制风险（已验证事实）

- **[已验证事实]** B3 Relation-backed 路径中，`materializeRelation` 仍逐帧 materialize JS String（M1），`buildRelation` 把这些 batches 直接存入 Relation（M5），内存 LRU 也保留该 Relation；这解释了 B4 的 `materializeMs` 未下降。
- **[已验证事实]** 非平表路径会再次 `relationColumnValues` 全列展开（M6/M7），属于额外整列 JS 数组复制；只影响非平表磁盘 Region 转换路径。
- **[已验证事实]** Schema 预览最多 100 行物化（M8），不是大表主瓶颈；但每条预览列仍有完整字符串解码。
- **[已验证事实]** B3 fresh export 同时解码字符串和捕获 raw views；没有重复调用 `TextDecoder` 两次，但 raw views 与物化 strings 同时存在到请求结束；payload release 后 payload 内部引用清空，Relation/LRU 只保留 strings。

## 3. 各算子的字符串依赖分析

> 关键结论：**[已验证事实]** 当前 flat XLSX Query/Profile/Aggregate 的算子执行在 DuckDB SQL 内，Relation 的 JS String 数组不直接参与 Filter/Sort/GroupBy/Aggregate；它们只在“注册为 Arrow/DuckDB 表”以及非平表/预览/诊断辅助路径被读取。

| 算子/阶段 | 源码位置 | 运行位置 | 当前字符串依赖 | Raw Utf8 可消费性判断 |
|---|---|---|---|---|
| Projection / SELECT | `sql-compiler.ts`（编译 SQL）、`query-service.ts:74-95`、`duckdb.ts:452-500` | DuckDB | 结果行输出字符串（受预算）；输入列在注册时转 Arrow | **[已验证事实]** 算子不读 Relation values；只需注册路径支持 raw Arrow（B2/B3 已有）；结果输出仍需字符串，规模受结果预算 |
| Filter / Equality / Inequality / IN / contains / startsWith | `sql-compiler.ts:240-310`（过滤字面量构造 SQL）；`duckdb.ts` 执行 | DuckDB | 过滤字面量是用户 spec 字符串；输入列经 Arrow | **[已验证事实]** 不需要 JS 逐行字符串；raw Arrow 直接进入 DuckDB，语义由同一 DuckDB VARCHAR 规则保证（B2/B3 parity 已测值/BOM/null/空串） |
| Sort / ORDER BY | `sql-compiler.ts`（orderBy 编译）；DuckDB 执行 | DuckDB | 无 JS 列值读取；结果排序在 DuckDB | **[已验证事实]** raw-backed 可沿用同一路径；不需要实现 JS 侧 UTF-8 compare |
| GroupBy / Count / Distinct / Aggregate | `sql-compiler.ts:353+`、`analyzer.ts:844-1053`、`query-service.ts` | DuckDB | 无 JS 列值读取；结果聚合值输出 | **[已验证事实]** DuckDB 消费 Arrow；raw-backed 不改变语义 |
| Profile | `analyzer.ts:1145-1317`：逐列 SQL（COUNT/MIN/MAX/node 等）+ `anomalyIndex` 样例 | DuckDB + Relation 元数据 | SQL 消费 DuckDB 表；错误样例读 `relation.anomalyIndex.items` / sideRecords aux；**不读列 values** | **[已验证事实]** 去掉 Relation JS String 不影响 profile 统计；`anomalyIndex` 仍需 sideRecords aux；需保证注册 Arrow 可消费 raw |
| Diagnose | `service.ts:4577-4716`；`relation.ts:368-470` | JS（元数据/索引） | 只读 `anomalyIndex`、`countsByColumn`、`sideRecords`、columns/coverage/lineage；`rawValue` 来自 side record `aux`（M3），不读 Utf8 列 values | **[已验证事实]** 列字符串数组不是 diagnose 必需；`sideRecords.aux` 是独立字符串物化点（可后续评估延迟解码） |
| Schema preview | `analyzer.ts:178-220`、`schema.ts:205-306` | JS | 读预览 batches 的 `gridCellValue/Text/rawText`，做 header/type/region 分类 | **[已验证事实]** 首版仍需 materialized strings（≤100 行）；不是大表瓶颈；可保留 fallback，不需要先改 |
| Non-flat transform | `service.ts:954-988, 1182-1223` | JS | `relationColumnValues` 全量展开 + `liveText` trim/regex/字符串转换 | **[已验证事实]** 当前依赖完整 JS 值；首版应保留 materialized 路径或仅 flat 场景 PoC |
| Result serialization | `duckdb.ts:452-500`、`analyzer.ts:795-812`、`result-processor.ts:163-230` | JS | 结果行转对象/JSON/文本，输出大小受 maxRows/maxBytes 和 text 截断限制 | **[已验证事实]** 输出字符串无法完全消除；不是输入整列物化，不作为 C 首要目标 |
| 语义校验 / 依赖分析 | `semantic-validator.ts:128-214`、`sql-dependencies.ts`、`sql-query.ts` | JS（schema 元数据/AST） | 只读 schema columns 元数据（id/name/type/role/unitUnknown 等）与 SQL AST；不读行值 | **[已验证事实]** 不受 Raw Utf8 存储影响；无需 ColumnAccessor 感知存储类型 |
| 质量报告 | `query-quality.ts:39-90,103-193` | JS（Relation 元数据/sideRecords） | 读 anomalyIndex、sideRecords、warnings；不读 Utf8 column values | **[已验证事实]** 不受列存储改造影响；`skippedRows` 仍需 sideRecords 精确行号 |
| Cache / LRU | `service.ts:126-145`、`analyzer.ts:621-647`、`cache.ts` | JS/磁盘 | 内存 LRU 存 Relation（当前含 materialized JS String 数组）；L2 存原始 XRB1 bytes；L3 存结果 JSON | **[已验证事实]** 若要 Raw-backed Relation 进 LRU/L2，必须解决所有权/内存预算/淘汰（当前 B0/B3 约束禁止直接把 raw owner/lease 塞入 Relation/LRU/L2） |

**关于 `compareUtf8` / 通用 ColumnValueAccessor 的审计意见**：**[已验证事实]** 当前 flat Query/Profile/Aggregate 的字符串比较、排序、分组、过滤全部由 DuckDB 执行，没有 JS 侧字符串算子需要 `compareUtf8`；`sql-compiler` 只处理用户过滤字面量和 schema 元数据。故 Task C 初版不应以“实现 JS 字节比较器”为主线，避免引入 Unicode/大小写/locale 语义漂移；优先解决“存储与生命周期上的 Raw-backed column + 注册 Arrow 直消费”。仅在非平表 transform/未来非 DuckDB 算子需要时再设计受限语义访问器。

## 4. 当前性能瓶颈排序（基于归档结果，不跨 harness 相加）

### 4.1 已验证数据

- **B4 E2E（500K×20 strings，已归档 `production-b4-e2e-strings-500000-*.json`，p50 ms）**：
  - default：`materializeMs=5162.859`，`registerWallMs=11393.518`（其中 `arrowBuildMs=9727.605`、`insertMs=1495.002`、`ipcEncodeMs=162.834`），`queryMs=4.163`，`e2eMs=16472.450`；
  - raw-payload：`materializeMs=5170.616`，`registerWallMs=1713.983`（`arrowBuildMs=241.775`、`insertMs=1312.059`、`ipcEncodeMs=130.358`），`queryMs=4.934`，`e2eMs=6887.876`。
- **B4 E2E（500K×20 mixed，raw-payload）**：`materializeMs=1773.073`、`arrowBuildMs=602.136`、`ipcEncodeMs=79.461`、`insertMs=698.641`、`e2eMs=3110.432`。
- **B2 raw-only strings（`production-arrow-b2-rows{100000,500000}.json`）**：default vs raw skip total 100K `2816.960→207.898`、500K `14872.787→935.774`；其中 decode `5312.701→693.045ms`（500K，-86.95%）、arrowBuild `9410.003→129.781ms`（-98.62%）、ipc `150.083→112.947ms`（-24.74%）。该基准是 raw-only skip，不等于 Relation-backed 生产路径。
- **validity-copy（`production-b4-validity-copy.json`）**：nullable Utf8 500K p50 `5273.402→5320.311ms`（均值口径约 +0.89%）；copy 数据量 500K×20 约 1.192MB；不是当前主瓶颈。

### 4.2 瓶颈排序（[已验证事实] 基于上述数据 + 调用链）

| 排序 | 当前 Relation-backed 默认路径（strings 500K） | 当前 Relation-backed B3 raw-payload 路径（strings 500K） |
|---|---|---|
| 1 | **Arrow Utf8 Builder fallback**：无 payload/缓存命中时 `arrowBuildMs≈9727.6ms`，占 default E2E ~59% | **Decode/materialize JS String**：`materializeMs≈5170.6ms`（其中 decode 字符串物化是主因；B2 同类 500K raw skip decode 仅 693ms），占 raw-payload E2E ~75% |
| 2 | **Decode JS String 物化**：Task A A4 500K strings decode p50 `5153.13ms`；B4 materialize `5162.859ms` | **DuckDB insert**：`insertMs≈1312.1ms` |
| 3 | **DuckDB insert**：`insertMs≈1495.0ms` | **Arrow build**：`arrowBuildMs≈241.8ms`（raw 直构/共享后） |
| 4 | IPC encode：`ipcEncodeMs≈162.8ms`（`tableToIPC` 完整复制仍存在） | IPC encode：`ipcEncodeMs≈130.4ms` |
| 5 | query/结果输出：`queryMs≈4.2ms`（结果 COUNT；更大结果受预算） | query/结果输出：`queryMs≈4.9ms` |

- **[已验证事实]** `materializeMs` 未下降（default 5162.859 vs raw 5170.616），因为 B3 fresh export 仍 materialize JS String；raw-payload 的 E2E 收益主要来自 register 内部 Arrow Builder 消除与 raw Arrow 直构。
- **[已验证事实]** 在 cache hit / L2 hit fallback（无 payload）路径，Utf8 重新走 `xrb1-arrow.ts:638-653` 的字符串数组 Builder，单项 `arrowBuildMs` 会退回到约 9.7s 量级（同 default 注册实测）；这是当前 cache 命中路径的重大性能缺口。
- **[设计推测/未单独测量]** Relation 中 JS String 数组的具体堆内存占用未在现有基准中独立拆分；B4 `materializeMs` 同时包含 decode、buildRelation 与 payload capture，不能把差值精确归因到单一函数。C2 PoC 必须单独计时 decode / buildRelation / payload/owned raw 构建。

## 5. Raw Utf8 可以直接消费的环节（已验证能力 / 候选）

### 5.1 已验证可直接消费 Raw Buffer 的环节

1. **XRB1 Decode → Raw view**：`xrb1.ts:663-710`（`rawUtf8:true` + `utf8Materialization:'skip'`）已验证无 String 校验 + raw offsets/data/validity；B1/B1.1 测试覆盖。
2. **Raw view → Arrow Utf8/LargeUtf8**：`xrb1-arrow.ts:404-593`（`makeRawUtf8Vector`/`applyRawUtf8Override`）已验证 direct share、BOM 压缩、rowFilter/selected/对齐回退、LargeUtf8、lease 检查；B2/B4 测试覆盖。
3. **Fresh export Registration Payload → DuckDB register**：`registration-payload.ts:103-174`、`duckdb.ts:774-791` 已验证 B3 raw payload 注册与 B4 E2E；payload 不进入 Relation/LRU，release 幂等。
4. **DuckDB SQL 执行（Query/Filter/Sort/GroupBy/Aggregate/Profile）**：算子不读 Relation JS values，输入只需 Arrow 表；DuckDB 引擎已验证 LargeUtf8 映射 `VARCHAR`（`verify-duckdb-large-utf8.mjs` 7/7）。
5. **Diagnose/质量统计的元数据读取**：`service.ts:4577-4716`、`query-quality.ts:39-90` 只读 `anomalyIndex`/`sideRecords`/columns 元数据，不读取 `Xrb1Utf8Column.values`；**[设计推测]** 若去掉 `columnNullable` 对 values 的依赖，diagnose/quality 可无需整列字符串数组。
6. **`columnNullable` 的 null 判断**：**[已验证事实]** 当前只用于判断是否存在 null（`relation.ts:259-277`），信息已在 `Xrb1Utf8Column.validity` / raw view validity 中存在；不需要字符串内容。**[设计推测]** 改读 validity/raw validity 即可解除这一处对 `values` 的强依赖。

### 5.2 目前不可直接替换为 Raw Buffer 的环节（必须保留 JS 或设计 fallback）

1. **Relation JS API / 旧消费者**：`relationColumnValues`（`relation.ts:729-762`）与 `snapshotFromRelation`（`service.ts:954-988`）要求完整值数组；非平表磁盘 transform 依赖字符串 trim/正则/转换（`service.ts:990-1180` 附近）。
2. **Schema 预览**：`schema.ts:205-306` 直接读 `values` 并做文本分类；预览最多 100 行，改为 materialize fallback 即可，不必先改。
3. **缓存命中/无 payload 的 Arrow fallback**：`xrb1-arrow.ts:638-653` 需要 materialized values；只有给 Relation 新增 owned raw column 或缓存 payload 才能绕过（后者违反当前不把 raw owner 放缓存约束）。
4. **Raw 列本身当前被 Relation 拒绝**：`relation.ts:197-205,269-277,743-748` 明确抛 `relation.raw-utf8-unsupported`；`xrb1.ts:712-746` 的 raw column `values:null` 不能直接放入现有 Relation。
5. **BOM 与默认字符串语义**：`xrb1.ts` 默认 `TextDecoder` 每个 cell 剥离首 BOM；raw bytes 保留 BOM；B2 通过列级 BOM 检测 + 复制压缩处理（`xrb1-arrow.ts:434-449`）。若 Relation 持有 raw bytes，不做 canonicalization 就会与默认 decoded strings 语义不一致（尤其 BOM、null/空串、offsets）；**[设计推测]** 必须在 Relation 边界明确 canonical 表示。
6. **Mixed 列**：B1.1 `skip` 只作用于 Utf8 列；Mixed 仍物化 `values` 数组（`xrb1.ts:742+`），`buildRelation`/schema 也读 mixed values；Task C 首版不应把 Mixed 纳入 Raw-backed 范围。
7. **CSV/Live Provider**：`service.ts:2950-3216`、`4812-5152` 从 JS 行值创建字符串数组，不是 XRB1 raw；首版不改。

## 6. 无法直接消费 Raw Utf8 的原因（按当前源码）

1. **数据模型限制**：`Xrb1ColumnBuffer` 的 Utf8 常规形态要求 `values: Array<string|null>`（`xrb1.ts:132-140`）；raw 形态 `values:null`（`xrb1.ts:145-157`）目前只允许走 B2/B3 raw-aware 路径，Relation/Schema 明确拒绝（`relation.ts:197-205,269-277,743-748`；`schema.ts:205-226`）。
2. **Relation 构建仍依赖 values 做 nullable 扫描**：`columnNullable` `column.values.some`（`relation.ts:269-277`）；这是唯一一处 `buildRelation` 内对 Utf8 值的全列扫描（`buildAnomalyIndex` 读 sideRecords aux，不读列 values）。
3. **非平表 Region 转换依赖全量 JS 值**：`service.ts:1182-1223` → `snapshotFromRelation` → `relationColumnValues`（`service.ts:954-988`、`relation.ts:729-762`）；该路径需要字符串文本用于 header/trim/正则/值转换，无法仅靠 offsets+bytes 直接完成而不设计新的文本语义访问器。
4. **Schema 预览依赖 JS 文本**：`schema.ts:205-306` `gridCellValue/Text/rawText` 做 header/type/region 判断；预览虽有界但当前仍依赖 materialized decode（`analyzer.ts:197-220`）。
5. **缓存/lifecycle 契约**：`cachedRelations` LRU 存 Relation（`service.ts:126-145`），L2 存 frame bytes，B0/B3 明确禁止把 raw owner/lease 直接放进 Relation/LRU/L2；如果 Relation 要长期持有 raw bytes，需要新的 owned raw column / 内存预算 / 淘汰语义，而不是复用 B1 `Xrb1RawFrameOwner/Lease`。
6. **L2 命中兼容**：`decodeCachedRelationBatches` 默认 decode（`analyzer.ts:499-524`）；缓存命中不产生 payload；若 Raw-backed Relation 需要从 L2 命中受益，需要重新定义缓存读取后的 owned raw 生成/复制策略。
7. **语义边界**：现有默认解码对每个 cell 做 TextDecoder（含 BOM 剥离、非法 UTF-8 拒绝）；raw 路径已按 B1.1 校验 UTF-8 并 B2 处理 BOM，但 Relation 若直接存 raw view 需保证所有路径（String 输出、Arrow、DuckDB）一致；不能把 UTF-8 字节比较直接替换现有 DuckDB/JS 字符串比较语义。

## 7. Raw-backed Relation 生命周期设计建议（[设计推测]，供 C1 评审）

> 当前约束：B0/B3 的已验证契约是“Relation/LRU/L2 不持有 Raw Frame/Owner/Lease；Fresh Export/Registration task 独立租约；缓存命中 fallback”。C1 若改变该约束必须先独立设计和评审，不能直接改生产代码。

### 7.1 推荐结构：Owned Raw Utf8 Column（与 Frame Owner 解耦）

```text
Relation.batches (或 Relation column storage)
  └─ Utf8 column storage 判别联合：
       ├─ MaterializedUtf8Column { values: (string|null)[] }   // 兼容旧路径/CSV/live/Mixed
       └─ OwnedRawUtf8Column {
             offsets: Uint32Array / Int32Array  (owned copy or canonical)
             data: Uint8Array                  (owned copy / canonical bytes)
             validity: Uint8Array | null       (owned copy)
             rowCount
             kind: 'raw-utf8'
          }
```

- **独立于 XRB1 frame owner/lease**：`OwnedRawUtf8Column` 持有自己的 ArrayBuffer（从 frame view 复制选定列 offsets/data/validity），不引用整个 frame，Relation 释放/LRU 淘汰可直接 GC；避免缓存生命周期与 frame 生命周期绑定。
- **BOM/语义 canonicalization（必须先定义）**：默认 decode 每个 cell 剥离首 BOM；建议 owned storage 采用与默认 decoded 语义等价的 canonical bytes（逐 cell 剥离单个首 BOM 并重算 offsets）或显式标记 BOM 变体并由消费者统一处理；null 行保持 validity bit=0、offsets 为空区间；空串与 null 严格区分。需要 C1 明确测试 parity。
- **内存/复制**：复制选定列而非整个 frame（特别是 selected columns 小时），只存 offsets/data/validity；`data` 是原始 UTF-8 字节（比 JS String 对象堆开销更可控，但需实测）；复制发生在 decode/buildRelation 阶段，需在 C2 量化复制时间与内存对比。
- **L2 缓存**：L2 继续存原始 XRB1 frames（已有设计）；L2 命中若启用 raw-backed，可从 frame bytes 复制选定列到 owned storage（不保留 frame subarray），或首版保持 materialized fallback；L3 查询结果缓存保持不变。
- **LRU 淘汰**：Relation 被淘汰时 owned buffers 随 Relation 释放；进行中的查询持有 Relation 引用，不受 LRU 淘汰影响；若引入全局 raw byte budget，需在 Relation 构造/缓存准入处计量并拒绝/回退 materialized。
- **并发/失败**：Owned raw 一旦构造完成不依赖 lease；decode/buildRelation 失败释放局部 buffers；不改变 B3 payload 注册路径（保留现有 B1/B2/B3 lease 契约作为 fresh 注册快速路径，C1 再评估是否复用 owned storage 与 payload 的关系）。

### 7.2 明确不推荐的方案

- **不推荐**把 `Xrb1RawFrameOwner`/`Xrb1RawFrameLease` 直接挂到 `Relation` / `cachedRelations` / L2 cache：会打破 B0/B3 已验证的生命周期边界，缓存淘汰与 frame 所有权复杂化。
- **不推荐**用 byte-compare 的 `compareUtf8` 替换现有 JS/DuckDB 字符串语义：当前 flat 算子均在 DuckDB；JS 侧仅非平表 transform/预览，涉及 Unicode/case/locale 规则，需单独语义设计。
- **不推荐**直接把 `Xrb1RawUtf8Column`（values:null）塞进 Relation：现有 `columnNullable`/`relationColumnValues`/Schema/Arrow fallback 都会拒绝或误用；必须先有明确存储抽象和 consumer 迁移清单。

### 7.3 首版 PoC 建议边界（C1/C2）

1. 只支持 flat XLSX Relation 的 Utf8 列（不含 Mixed、CSV/live）；
2. 保留现有 materialized path 作为 fallback（feature flag/默认安全回退）；非平表、schema preview、cache-hit fallback 可先继续 materialized；
3. `buildRelation` 中 `columnNullable` 改用 validity/raw validity；`buildAnomalyIndex` 继续使用 sideRecords aux（不读列 values）；
4. 注册 DuckDB 时若 Relation 含 OwnedRawUtf8Column，走 B2 raw Arrow direct（需将 owned raw 转换成 raw view/Arrow 输入，注意 lease/owner 既有约束或为 owned storage 提供只读适配器）；
5. L2/内存缓存、LRU 淘汰、BOM/null/空串 parity、selected columns、rowFilter excludedRows 纳入 PoC 验收；
6. C2 仅在 PoC 上比较 materialize/decode/register/E2E/内存；不直接改生产 Relation 主链路，C3 再决策。

## 8. 结论：是否继续 C1/C2

### 8.1 结论

- **建议继续 Task C1（设计阶段），并准备受限 C2 PoC；不建议直接进入生产 Relation 改造，也不建议把通用 `ColumnValueAccessor` + `compareUtf8` 作为首要架构改造。**
- 支持继续的依据（已验证事实）：
  1. B4 Relation-backed strings 500K：即使 B3 raw-payload 已把 register 内部 Arrow build 从 9.7s 降到 0.24s，`materializeMs` 仍约 5.17s（占 raw-payload E2E 约 75%）；同规模 B2 raw-only skip decode 仅 0.69s，说明 JS String 物化是当前最大剩余成本；
  2. cache/L2 fallback 无 payload 时 `arrowBuildMs` 退回约 9.7s 量级；若 Relation 持有 owned raw column，可同时改善 cache-hit 注册路径；
  3. flat Query/Profile/Aggregate 所有算子都在 DuckDB SQL 执行，不直接读 Relation JS String 数组；Relation 侧全量字符串依赖主要集中在 decode、nullable 扫描、非平表 snapshot、预览与 default Arrow fallback，可在 C1/C2 分阶段解耦；
  4. B1/B1.1/B2/B3/B4 已验证 raw view、UTF-8 校验、BOM/rowFilter/selected/对齐回退、payload lease/GC、LargeUtf8 DuckDB 语义，为“owned raw column”提供了可复用语义证据。
- 需要先解决/验证的风险（设计推测/未验证）：
  1. owned raw 复制成本与内存收益需 C2 实测（当前未单独测量 JS String 数组与 owned bytes 的净差异）；
  2. BOM canonicalization 与默认 TextDecoder 语义必须逐 cell parity；
  3. Relation/LRU/L2 的 owned storage 生命周期、内存预算、淘汰与并发查询隔离需要 C1 设计；
  4. 非平表 snapshot/preview、CSV/live、Mixed 必须保持 materialized fallback，不能借 Task C 扩大范围；
  5. `Xrb1RawUtf8Column` 与现有 Relation/Schema/Arrow fallback 的接口兼容必须通过新存储判别联合与明确 consumer 清单实现，避免隐式 `getValue` 逐行解码替代整列物化（否则只是把物化从批量移到逐行）。
- 因此：**C0 结论 = 继续 C1 设计与受限 C2 PoC；不直接在现有 Relation 主链路落地，不做通用 JS UTF-8 compare 重构；若 C1 无法闭环 owned raw 生命周期/BOM 语义/缓存预算，则暂缓生产接入。**

## 9. 未解决问题与建议下一阶段任务

### 未解决问题（C0 明确保留）

1. JS String 数组 vs owned raw bytes 的独立内存占用/复制成本尚未实测（现有 B4 E2E 只测整链 RSS/materializeMs）。
2. BOM canonicalization/默认 decode 语义在 owned raw column 中的具体表示尚未设计（需 C1 契约）。
3. Relation LRU 淘汰/并发查询/内存预算与 owned raw storage 的交互尚未设计（需 C1；当前 B0/B3 约束仍有效）。
4. 非平表 transform、schema preview、CSV/live 的长期 raw 化收益未评估；首版明确不纳入。
5. `sideRecords.aux`（formula/error/type-mismatch）仍是独立 JS String 物化点；是否值得延迟解码留给后续独立评估。
6. 两个已记录的非阻塞测试缺口仍在（`tableToIPC` 自身失败注入、service 级并发 cache eviction 注入）；不属 C0 范围，保持独立回归任务。

### 建议下一阶段任务

1. **C1（设计）**：产出 `docs/xlsx/xlsx-task-c1-owned-raw-relation-design.md`（或指定文档），只设计不改生产：
   - `OwnedRawUtf8Column` 判别联合/consumer 清单；
   - BOM canonicalization 与 default TextDecoder parity 规范；
   - Relation/LRU/L2/并发查询生命周期与内存预算/淘汰模型；
   - feature flag 与 materialized fallback 策略（非平表/preview/CSV/live/Mixed 保留）；
   - 注册 Arrow 路径复用（如何在不破坏 B1/B2/B3 owner/lease 契约下接入 owned raw）。
2. **C2（受限 PoC）**：仅 flat XLSX Utf8 列、简单 projection/filter/profile/aggregate/cache-hit 场景；同时测量 decodeMs / buildRelationMs / registerMs / E2E / 内存与 B4 基线；保持正确性 parity、BOM/null/空串/UTF-8 校验一致；不修改生产默认路径。
3. **C3 决策**：仅在 C2 证明性能收益明确、语义一致、生命周期可控后，才决定生产接入；否则保留 materialized 路径并正式暂缓 Task C。
