---
name: xlsx-large-data
description: xlsx 大表与流式读取策略（L3）：1M×20 限额（150MB / 2500 万格 / 1,048,576 行）、xlsx.inspect + 只读 SQL xlsx.query（limit/字节上限、GROUPING SETS/批量 queries、查询级 quality）、range 分页 cols/maxRows/where/cursor 与续读、截断规则、profile 采样与 exact 预算、aggregate limit/cursor 分页、页面 live 快照 20000 格上限与磁盘回退、三层缓存与超时/错误处理。处理大文件、长表、分页读取或性能相关分析时加载；命令参数见 xlsx-read / xlsx-analysis，错误码见 xlsx-recovery。
---

# xlsx 大表与流式读取

> 基础命令/令牌见 `xlsx`；读取参数见 `xlsx-read`；分析主链路见 `xlsx.inspect` / `xlsx.query` / `xlsx.diagnose` 与 `xlsx-analysis`；高级 SQL/JOIN/pivot/多区域见 `xlsx-analysis-advanced`；错误码见 `xlsx-recovery`。

## 1. 大工作簿限额（全部可由 `xlsx.limits` 设置覆盖）

| 约束 | 默认值 | 位置/说明 |
| --- | --- | --- |
| 单文件上限 | 150 MB | `maxFileBytes` |
| wasm 打开规模 | 25,000,000 格 / 1,048,576 行 | `wasmMaxCells` / `wasmMaxRows`（覆盖 1M×20 含表头） |
| 无 wasm 回退读 | 64 MB | `DEFAULT_MAX_BYTES` |
| 分块保存阈值 | >8 MB 走 `saveBegin/saveChunk/saveCommit` | 页面/引擎保存路径 |
| `range` 分页 | 默认 500 行，单页 ≤5,000 格 | `range-pagination.ts` |
| `aggregate` 结果分页 | 默认 1,000 行，上限 10,000 行 | `analysisMaxResultRows` |
| 分析结果字节上限 | 4 MB | `analysisMaxResultBytes` |
| `profile` 自动采样 | >50,000 行自动采 256 行；`exact` 上限 200,000 行 | `analysisProfile*` |
| `pivot` 展开列 | 默认最多 200 列 | `analysisPivotMaxColumns` |
| 分析缓存 | 128 MB / 1,000 条 / 30 天 | L1 结构 + L2 Relation + L3 查询 |
| Owned Raw 分析存储（opt-in） | 默认 `materialized`；显式 `owned-raw-utf8` 才启用 | `analysisRelationStorageMode`（仅 flat XLSX fresh）；单 Relation 预算 `analysisOwnedRawMaxBytesPerRelation`（256 MB，超限回退 materialized）；LRU retention budget `analysisOwnedRawCacheMaxBytes`（512 MB，非硬上限） |
| 引擎超时 | 打开 60s / readRange 180s / exportNext 120s / analysis 60s | `timeouts` |

实测参考（1M×20，约 2000 万格）：首次 cold（schema+profile+aggregate）约 96s，峰值 RSS 约 712 MB；hot 查询约 9ms。超过阈值优先缩小 `range`/筛选或只分析所需列。

## 1.1 大表分析首选：inspect → SQL query

- 大表先 `xlsx.inspect`（只读预览识别结构，不扫全表 profile），再用 `xlsx.query` 写只读 SQL 聚合/JOIN；不要为了一次汇总反复 `profile` 或切 `range` 二分；
- `xlsx.query` 结果默认上限 `analysisMaxResultRows`（10000，可用 `limit` 调小），底层会包裹有界查询；`truncated=true` / `complete=false` 时在回复说明，不要把截断当全量；
- 多个分组/指标在同一 SQL 用 `GROUPING SETS`，或用 `queries` 批量一次执行，避免重复扫描；只读 SQL 结果与关系物化走同一 L1/L2/L3 缓存；
- `data.quality.unrelatedWarnings` 是当前 SQL 未用列/表的告警，不影响查询，不要为它去 `profile` 或拆分 `range`；只有 `quality.needsDiagnose=true` 时按 `affectedIssues` 调一次 `xlsx.diagnose`；
- 大表默认走磁盘（页面快照 >20,000 格回退），结果带 `live-edits-not-included`；`xlsx.analyze` 的 profile/aggregate 采样/分页规则仍适用于兼容路径。

## 2. `range` 分页与投影

```text
xlsx.read({ ref, what: "range", sheet, range?: "A1:Z50000",
  cols?: "A,C,E:G", maxRows?: 500, where?: "nonEmpty", cursor?: "..." })
```

参数：

- `cols`：列选择，如 `"A,C,E:G"`，按输入顺序输出（不受 range 原列序限制）；
- `maxRows`：每页行数（默认 500；同时受单页 5,000 格预算约束，实际 `pageRows=min(maxRows, floor(5000/cols数))`）；
- `where`：`all` / `formula` / `error` / `blank` / `nonEmpty` / `number` / `text`；
  - 带 `where` 时按**行窗口**过滤：返回命中单元格列表 `data.cells: [{ ref, row, column, text }]`（每页最多 `pageRows` 个源行中的命中项）；
  - 不带 `where` 时返回 `data.rows: [{ row, cells: [{ ref, text }] }]`；
- `cursor`：上次结果的 `data.nextCursor`；续读时必须保持 `sheet/range/cols/where/maxRows` 一致；
  - 参数与 cursor 冲突 → `command.invalid`；文件 hash 变化 → `command.stale`；需要重新读；
  - 还有下一页时 `data.complete=false` + `data.nextCursor`，`text` 末尾也会提示 `nextCursor=…`；
- 默认没有 `where` 时也受页格数限制，大表不要一次传整表范围；
- 首行仍有 `hash=… size=…` 令牌与 `docRev`/`structureEpoch`（有页面时）。

规则：
- 出现「已截断 / 还有 N 行 / `complete=false`」必须继续缩小范围或按 `cursor` 续读；**没读完不许说“全部/所有/完整”**；
- 汇报时注明读取的 sheet/range/cols、命中条件、扫描/命中数、是否完整、是否来自页面 live 或磁盘；
- 只需要少量列时先用 `cols` 投影，避免宽表放大格数超限。

## 3. 页面 live 快照与磁盘回退

- 页面有租约（已打开工作簿）且区域/范围快照 ≤ **20,000 格** 时，`range`（带高级分页参数）、`inspect/query/diagnose` 与 `schema/profile/aggregate` 优先用页面 live 快照（含未保存修改）；`query` 在 live 快照物化的 Relation 上走同一 QueryService/ResultProcessor：
  - 结果 `source:'page'`、`live:'page'`，带 `docRev` / `structureEpoch`；
  - live `range` cursor 绑定 `docRev`/`structureEpoch`，页面编辑后旧 cursor 返回 `command.stale`；
- 超过 20,000 格、流式大表、懒加载页面只加载了预览窗口（`loadedRange` 不覆盖请求范围/完整表）、多 Sheet 未指定 sheet、页面不支持的操作（例如多源/跨文件 JOIN）回退磁盘：
  - 必须带 warning `live-edits-not-included`（以及 `live:'disk-fallback'`），并在回复里明确结果基于磁盘已保存版本、未包含页面未保存修改；
  - 普通 `range` / `find` 越出 `loadedRange` 或页面搜索结果不完整时也会回退磁盘，不会返回空行或假 0 命中；
- 不要为了绕过回退去强行开小范围猜数据；也不要把磁盘结果说成页面当前数据。

## 4. 大表分析：采样、分页与缓存

- `profile`：>50,000 行默认分层采样 256 行（确定性首尾+均匀），`coverage.kind='sampled'` + warning `profile.sampled:<n>/<total>`；
  - 需要精确画像传 `spec.exact: true`（受 200,000 行预算约束，超预算 `command.too-large`）；
  - `spec.sample: N | "auto"` 可显式采样；`sample` 与 `exact` 互斥（`command.invalid`）；
  - 采样结果必须标注“基于样本”，`numeric.sampled` / `coverage` 会说明；
- `aggregate`：默认 `limit=1000`（上限 10000）；高基数分组会 warning `aggregate.high-cardinality-group:<n>` 并给 `nextCursor`；
  - 续读把 `data.nextCursor` 传入 `spec.cursor`，保持相同 spec/limit（cursor 绑定查询 fingerprint/hash；冲突 `command.invalid`，文件 hash 变化 `command.stale`）；
  - 不要用大 `limit` 一次性拉全量明细；需要明细用分页 `range`，聚合用分组 + 分页；
- 只读 SQL（`xlsx.query`）在独立 DuckDB-Wasm worker 中下推执行，经只读单语句守卫（禁止 DDL/DML/多语句/文件表函数且 `enable_external_access=false`）；兼容结构化 `xlsx.analyze` 的 `where` 也尽量下推减少扫描/结果；
- 缓存是派生性能层（L1 结构、L2 Relation `XRL2`、L3 查询）：
  - 命中时结果 `cached=true`；缓存损坏/失效会自动重算，不影响正确性；
  - 1M×20 默认因 `analysisCacheMaxBytes=128MB` 跳过 L2 Relation 写盘（内存预算保护），需 L2 命中可调高 `xlsx.limits.analysisCacheMaxBytes`；
  - Owned Raw Utf8 存储默认关闭（`materialized`）；仅当显式设置 `xlsx.limits.analysisRelationStorageMode='owned-raw-utf8'` 时在 flat XLSX fresh 路径启用（降低 JS heap/Arrow 构建时间，但增加 arrayBuffers/external，需按内存预算评估）；预算字段要求正安全整数，非法值回落默认；超 per-relation 预算/ L2 命中会回退 materialized 并带 `relation.owned-raw-fallback:budget|l2-cache-hit` warning；配置变更建议重启进程生效，无需清理 L2/L3，不自动迁移已有内存 Relation 缓存；
  - Owned 内存模型：构建期 external 峰值可能接近 2× ownedRawBytes；预算超限 fallback 不是峰值内存保护，1M×20 strings 默认 256MiB 预算会 fallback 且实测峰值 RSS 约 1820MB（较构建阶段 +990MB）、E2E 比 baseline 慢约 5.7%；1M×20 strings 实测 ownedRawBytes 约 507.369MiB，512MiB 预算仅剩 4.631MiB，不要据此给出统一预算数字；确认数据规模/预算与内存余量再启用，否则保持 materialized；详见 docs/xlsx/xlsx-owned-raw-utf8-deployment-guide.md；
  - 页面 live 分析结果的缓存 hash 纳入快照内容哈希；
- 分析结果 `coverage.kind` 可能是 `exact` / `sampled` / `partial`；`complete=false` 或 `truncated=true` 必须如实说明，不要声称全量。

## 5. 性能与错误处理

- 大表优先：先 `context`/`sheets` 看 used 范围与行列数 → `schema` 查结构（预览窗口只读前 100 行，schema 会把 flat 主区域扩展回完整数据范围供物化）→ 只 `profile` 需要的列（`cols`）→ `aggregate` 下推过滤/分组，少读明细；
- 导出与物化按 XRB1 批次流式传输（默认 2048 行/批，Rust `exportNext` 支持 `maxBytes` 收缩）；`materializeRelation` 逐帧消费并流式写 L2，不把全部帧堆内存；
- 超时/崩溃：
  - `command.timeout` / `engine.timeout`：缩小范围/列/行数或降低 `exact`/limit；单线程 wasm/DuckDB 无法中断时超时会终止 worker；
  - `engine.duckdb-crashed`：分析引擎崩溃，下一次请求自动重建并重试一次；连续失败检查文件规模/内存；
  - `command.too-large`：超过文件/格数/结果/exact 预算；拆分分析或调整 `xlsx.limits`；
  - `command.stale`：cursor 或 `baseHash` 过期/文件变化；重新读取再继续；
  - `export.*` / `xrb1.*`：导出协议异常，重试一次；持续失败报告错误码现场；
- 大表读取/保存可能卡数十秒：页面使用工作线程与进度状态（open-progress），不要重复并发发同一大文件命令；
- 未读完的分页/采样/截断结果在写报告时记录 `nextCursor`/coverage/truncated 状态，避免下一位读者误当全量。

## 提问建议

### 1. 判断规则

- 沿用 `xlsx` 主技能与 `xlsx-analysis` 的提问规则；大表场景只在规模/完整性取舍会改变结果或耗时预算时问；
- 先看 `context`/`sheets`/`schema` 的 used 范围、行数、表大小，再决定是否需要问用户。

### 2. 必须确认

| 何时问 | 题干 | 选项示例 | 缺失时的后果 |
| --- | --- | --- | --- |
| 用户要求“全部/完整/精确”，但结果已采样或分页未读完 | 继续读完/精确算，还是先按当前结果？ | 继续读完所有页 / 改用 exact（受预算）/ 先按样本结论 | 不能声称全量或可能超时/超预算 |
| 用户要读整张大表但未指定列/范围，格数可能超限 | 先读哪些列/范围？ | 只读关键列 / 指定 sheet+range / 先 schema 取样 | `command.too-large` 或耗时很长 |
| 页面有未保存修改，但快照超过 20,000 格只能回退磁盘 | 接受磁盘结果还是先保存/缩小页面范围？ | 按磁盘结果并标注 / 先保存 / 缩小范围重试 | 结果不含未保存修改 |
| 分析结果被高基数/limit 截断，用户需要完整分组 | 是否分页续读全部组？ | 继续拉下一页 / 先看 Top N / 增加筛选 | 结论只覆盖部分分组 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| 大表画像 | 默认自动采样（>50k 行采 256 行），标注 sampled | 控制耗时/内存 |
| 读大表 | 先 `schema` + 必要列/范围，再分页 `range` | 避免超格数与超时 |
| 聚合结果 | `limit=1000` 分页，结果截断给 warning | 防一次返回过大 |
| 页面 live 回退 | 超过 20,000 格用磁盘并带 `live-edits-not-included` | 保证可用并明确差异 |

### 4. 不要问

- 能从 `context` / `sheets` / `layout` / `schema` 得到的行数、范围、列类型；
- 用户已经限定的 sheet/range/列/筛选/排序；
- 只是提醒“可能较慢”但不改变执行参数的问题。
