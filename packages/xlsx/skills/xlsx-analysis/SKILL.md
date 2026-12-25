---
name: xlsx-analysis
description: xlsx 数据分析主链路（xlsx.inspect → 只读 SQL xlsx.query → 按需 xlsx.diagnose），并兼容旧 xlsx.analyze 的 schema/profile/aggregate：表头/汇总行/区域识别、列类型角色/单位/口径、查询级 quality（affectedWarnings/unrelatedWarnings/skippedRows/coercedRows）、按需异常定位、coverage/lineage/warnings、页面 live 回退、overrides 会话与采样。用户要对工作簿做结构识别、汇总、统计、分组、画像、趋势、口径核对或异常排查时加载；跨文件 SQL/JOIN/透视、多区域视图见 xlsx-analysis-advanced，大表与分页见 xlsx-large-data，报错恢复见 xlsx-recovery。
---

# xlsx 数据分析（主流程）

> 基础命令、令牌、CSV、版式与写批约定见 `xlsx` 主技能。本技能讲分析主链路 `xlsx.inspect` → 只读 `xlsx.query` → 按需 `xlsx.diagnose`，以及兼容的 `xlsx.analyze` / 旧 `xlsx.read --what schema/profile/aggregate`。
> 复杂查询配方（JOIN / pivot / having / 日期分桶 / caseWhen / 多区域视图 / 错误码）按需加载 `xlsx-analysis-advanced`；
> 大表限额、`range` 分页、采样与缓存预算加载 `xlsx-large-data`。

## 1. 主流程：inspect → query → 按需 diagnose

```text
xlsx.inspect（一次拿全 Sheet/relation、表头、数据区、列 id/类型/角色/单位、预览质量与确认项）
  → Agent 理解字段语义，必要时确认口径（单位/表头/区域）
  → xlsx.query（Agent 生成只读 SELECT/WITH SQL；表名=relation，列名=列 id c0/c1…）
  → 读取 data.execution / data.quality / data.coverage
       ├─ complete=true、coverage.kind=exact、needsDiagnose=false → 直接汇报并停止
       ├─ affectedWarnings 有单位/口径等语义提示 → 在报告里说明，不追 profile
       └─ needsDiagnose=true 或用户要求定位 → xlsx.diagnose（只传 affectedIssues/cols）
```

**硬规则（防止把质量告警当阻断）**：

- 只要 SQL 已执行且返回 `complete=true`、`coverage.kind='exact'`，且 `quality.needsDiagnose=false`，**必须结束分析并汇报**；
  不得因为 `quality.unrelatedWarnings`、`structure.unit-unknown` 等提示去反复 `profile`、`find`、切分 `range` 或二分定位。
- `quality.unrelatedWarnings` 是与当前 SQL 无关的列/表告警，直接忽略，不要在回复里当作当前结果的问题；
- 只有 `quality.needsDiagnose=true`（当前 SQL 实际用到 `affectedIssues` 的类型不匹配/错误/跳过单元格）时，才做一次
  `xlsx.diagnose({ cols: 'c8' })` 定位；定位后用一句话说明影响，不要把同一个异常反复扫描。
- SQL 只允许只读单条 `SELECT/WITH`；禁止 DDL/DML/多语句/文件表函数（`analysis.invalid-sql`）；结果有 limit/字节上限，`truncated=true` 或 `complete=false` 时不得声称全量。
- 不要用 `range` 抽样估算聚合；多个分组/指标可在一条 SQL 用 `GROUPING SETS`，或 `xlsx.query({ queries: [...] })` 批量复用同一批关系。
- 兼容的 `xlsx.analyze`（`what=schema/profile/aggregate`、结构化 `spec`、`overrides`、`pivot` 等）仍可用：仅在需要列画像/分布、复杂结构化 spec、非平表区域或旧调用兼容时使用；常规汇总/分组/JOIN 优先 `xlsx.query`。

## 2. `inspect`：一次获取可分析数据模型

```text
ws xlsx/xlsx inspect <ref> [--sheet <表名>] [--range A1:K500001]
```

- 轻量结构发现：只导出预览窗口（默认 100 行）识别 schema，**不默认扫描全表做 profile**；
- `data.sheets[]` 每个 Sheet 返回：`name` / `relation`（SQL 表名）/ `range` / `headerRows`（1-based）/ `summaryRows` /
  `dataRange` / `rowCount`（数据行）/ `columns[]`（`id`=SQL 列名 `c0`、`col` 列字母、`name` 表头、`type`、`relationType`、`role`、
  `unit`、`aggregatable`、`unitUnknown`、`typeMismatchCount`/`errorCount`/`formulaCount` 预览计数）；
- `columns[].countsPreviewOnly=true` 表示该计数只来自预览窗口（大表后续异常由 `query.quality` 在实际导出路径统计）；
- 多 Sheet 一次返回；多文件/多源传 `sources`（数组或 JSON 字符串，`[{ name, ref?, sheet?, range?, overrides? }]`），
  返回的 `sheets[].relation` 即源别名；
- 先看 `needsConfirmation` / `confirmations` / `questions` 决定是否向用户确认口径；有页面租约且快照可用时优先使用页面 live（`source:'page'`/`live:'page'`），跨文件 sources/多 Sheet 未指定 sheet/非 flat/快照超限时回退磁盘并带 `live-edits-not-included`。

## 3. `query`：只读 SQL 分析

```text
ws xlsx/xlsx query <ref> --sql 'SELECT "c0" AS region, SUM("c1") AS total FROM "Sales" GROUP BY "c0"'
ws xlsx/xlsx query <ref> --sql '...' --limit 1000
ws xlsx/xlsx query <ref> --queries '[{"name":"a","sql":"..."},{"name":"b","sql":"..."}]'
```

- 表名来自 `inspect.sheets[].relation` 或 `sources[].name`；列名使用内部列 id（如 `"c8"`）；缺列/表/类型错误返回 `analysis.query-failed`，非法 SQL 返回 `analysis.invalid-sql`；
- 跨文件/跨 Sheet：`sources` 定义关系后直接 SQL JOIN（例如 `orders o JOIN stores s ON o."c4" = s."c0"`）；
- 结果字段：`data.rows`/`columns`/`rowCount`/`truncated`/`complete`/`sql`、`execution { engine, durationMs, limit, truncated, referencedRelations, referencedColumns }`（T3 前不返回伪 `scannedRows`）、
  `coverage`（含 `excludedRows` / `effectiveScannedRows` / `effectiveTotalRows`）、`dependencies { status, complete, byRelation, byRole }`、
  `semantics { status, complete, blocking, issues, appliedOverrides, confirmations }`、`lineage` 和 `quality`：
  - `quality.affectedWarnings`：经 DuckDB 执行计划确认、当前 SQL 实际依赖的关系/列相关告警（如 `relation.column-type-mismatch:c8:1`）；
  - `quality.unrelatedWarnings`：当前 SQL 未使用的列/关系告警（如未用的 `stores.c7`），**不要追查**；
  - `quality.affectedIssues[]`：相关列的实际 `typeMismatchCount`/`errorCount`/`skippedRows`；
  - `quality.skippedRows`/`skippedCells`：按实际执行路径统计被跳过（严格类型下变 NULL）的行/单元格；`coercedRows` 为实际转换行数（当前严格类型为 0）；
  - `quality.needsDiagnose`：是否建议按需定位（仅当引用列存在跳过/错误）；`complete=true` 且为 false 时直接汇报；
  - `dependencies` 由 AST 作用域/CTE/子查询解析得到，按 `measure/projection/filter/groupBy/join/having/orderBy/window` 分类；派生表列回溯到真实 relation（不会把 CTE 名当字段）；
  - **语义门禁与 aggregate 一致**：SQL 的 `SUM/AVG/MEDIAN` 数值聚合也会在 `EXPLAIN`/执行前经过统一 Semantic Validator；`unitUnknown` → `analysis.unit-unknown`、`aggregatable:false` → `analysis.not-aggregatable`、非数值 → `analysis.not-numeric`；
    必须通过 `overrides.columns`（如 `unit` 或 `aggregatable:true`）明确确认后才放行，并在 `semantics.appliedOverrides/confirmations` 记录；`COUNT/MIN/MAX` 等不按数值度量阻断；CASE WHEN/FILTER 等条件维度不误判；
- `complete` 只看 coverage 完整性与结果是否截断，与 quality 解耦；`coverage.scannedRows/totalRows` 是数据源范围行数，扣除 `excludedRows` 后见 `effectiveScannedRows/effectiveTotalRows`；DuckDB 实际扫描行数当前 `capabilities.scanRows.status='unavailable'`，不要用源行数冒充；
- 结果默认上限 `xlsx.limits.analysisMaxResultRows`（默认 10000，可用 `limit` 调小）；有 `truncated=true` 时在回复中说明并缩小/分页，不要当作完整结果；
- 页面 live 参与 SQL 查询：有页面租约且快照覆盖当前工作表/请求范围（≤20,000 格）时，`inspect/query/diagnose` 将 liveSnapshot 物化为同一 Relation 后走 QueryService/ResultProcessor，结果 `source:'page'`/`live:'page'` 并带 `docRev`/`structureEpoch`，未保存修改会参与 SQL；
- 页面不支持、快照超限、懒加载范围不足、跨文件 sources、多 Sheet 未指定 sheet 或非 flat 时自动回退磁盘，结果 `live:'disk-fallback'` 且必须带 `live-edits-not-included`；明确说明结果基于磁盘已保存版本。

## 4. `diagnose`：按需诊断

```text
ws xlsx/xlsx diagnose <ref> --sheet <表名> --cols c8 [--issue typeMismatch|error|all] [--limit 100]
```

- 只对指定列（推荐 `quality.affectedIssues[].column`）定位异常单元格，**不要用它做整表 profile**；
- 读取 Relation 统一异常索引（非重新扫描/重新识别类型）；返回 `data.issues[]`：`type`（typeMismatch/error）、`column`、`name`、`row`（1-based Excel 行）、`rowIndex`（0-based 绝对行）、`address`、`value/rawValue`、`rawValueTruncated`、`expectedType`、`actualType`、`normalizedValue`、`coercible`、`disposition`、`locator`；
  以及 `columns[]` 计数（完整）、`totalIssues`、`truncated`、`diagnostics { complete, truncated, storedCount, totalCount, omittedCount, budget, reason? }`、`coverage`；
- 样例索引受内存预算限制：`diagnostics.complete=false` / warning `diagnose.anomaly-index-truncated:*` 表示计数仍完整但定位样例不全，必须在报告中说明，不能假称已定位全部异常；
- `locator` 可直接传给 `xlsx.locate` 在页面定位；诊断结果说明异常是否影响当前聚合（跳过/错误）即可。

## 5. 兼容 `xlsx.analyze`：`schema` / `profile` / `aggregate`

以下结构化能力继续保留（旧 `xlsx.read --what schema/profile/aggregate` 也兼容），用于列画像、复杂 spec、非平表区域或旧调用：
## 6. `schema`：结构与列语义

```text
ws xlsx/xlsx analyze <ref> --what schema --sheet <表名>
```

返回关键字段：

- 顶层：`schemaVersion`、`planVersion`、`primaryRegionId`、`sheetId`、`sheetName`、`range`、
  `columns[]`、`headerRows`、`summaryRows`、`excludedRows`、`confidence`、`evidence`、`warnings`、
  `questions`、`confirmations`、`appliedOverrides`；
- `regions[]`：`id`、`sheet`、`kind`、`range`、`headerRange?`、`headerRows`（**1-based 绝对行**）、
  `dataRange?`、`dataRowCount`、`dataColumnCount`、`columns[]`、`excludedRows[{row, reason, score, evidence}]`、
  `summaryBlocks[{range, kind, provenance}]`、`views[{id, kind, default, sourceRanges}]`、`matrix?`、
  `confidence`、`evidence`、`warnings`、`needsConfirmation`、`confirmations[{id, blocking, question}]`、`questions`；
- `columns[]`：`id`（稳定内部列 ID，如 `c0`）、`sourceColumn`、`name`、`type`、`role`、`unit?`、
  `aggregatable`、`unitUnknown?`、`nullable?`、`styleColumnOrdinal?`。

约定：

- `regions[].headerRows` 是 1-based；`overrides.headerRows` / `summaryRows` 使用 **0-based 绝对工作表行号**；
- `type` 常见值：`number` / `int64` / `string` / `boolean` / `date` / `empty` / `mixed`；
- `role` 常见值：`dimension` / `measure` / `id` / `time` / `text` / `auxiliary`；
- `unitUnknown: true` 的数值列默认禁止 `sum/avg/median`，除非在 overrides 里提供 `unit` 或 `aggregatable: true`；
- `aggregatable: false` 的列（比率/ID/文本等）拒绝 `sum/avg/median`；
- `needsConfirmation` / blocking `confirmations` / `questions` 是向用户确认口径的依据（见主技能提问建议）；
- 默认排除表头与汇总行（`excludedRows` 回显在结果里）；只有用户明确要求时才 `includeSummaryRows: true`。

### 多区域与规范化视图

`schema.regions[].kind` 可能是：
`flat` / `matrix` / `key-value` / `repeated-cards` / `outline-list` / `text` / `summary-only` / `unknown`。

默认视图：
`flat→flat`、`matrix→melted`（行维度/列维度/度量）、`key-value→fields`、`repeated-cards→records`、
`outline-list→outline`、`text→text`；非平表区域会先转成规范化 flat 表再复用分析管线。

在 `profile` / `aggregate` 的 `spec` 里可选择：
```json
{ "region": "Sheet1!A1:F20 或区域 id", "view": "melted" }
```
未知区域/视图分别报 `analysis.unknown-region` / `analysis.unknown-view`；JOIN 只支持 flat 区域。

## 7. `overrides`：固定口径与会话记忆

```json
{
  "overrides": {
    "headerRows": [0, 1],
    "summaryRows": [10, 11],
    "columns": {
      "c3": { "name": "金额", "role": "measure", "unit": "万元", "aggregatable": true }
    }
  }
}
```

- `headerRows`：0-based 绝对行号数组；`summaryRows`：0-based 绝对行号数组或 `"none"`；
- `columns` 的 key 可写内部列 ID（`c3`）、`sourceColumn` 数字字符串或当前列名；可覆盖 `name` / `role` / `type` / `unit` / `aggregatable`；
- `overrides` 可放在 `spec.overrides`（或 `spec` 顶层 passthrough），也可放在 `sources[].overrides`（多源时各源独立）；
- 用户确认过的 overrides 按 `(ref, hash)` 在会话内记住（30 分钟 TTL / LRU 32）：后续 `schema/profile/aggregate` 自动沿用，结果回显 `appliedOverrides` 与 `planVersion`；
- 文件 hash 变化或缓存失效自动清除；要清空当前文件口径传 `spec: { resetOverrides: true }`（或 `overrides: null`）；
- 修改口径后重新 `schema` / `aggregate` 校验；不要绕过 `analysis.unit-unknown` 硬算。

## 8. `profile`（按需画像）：列画像

```text
ws xlsx/xlsx analyze <ref> --what profile --sheet <表名> --cols 'A,C:E'
```

`cols` 支持 A1 列选择（`"A,C:E"`）或内部列 ID/列名；`spec` 可选。

返回数据：
- 顶层：`relation`、`rowCount`、`scannedRows`、`sampled`、`columns[]`、`planVersion?`、`appliedOverrides?`；
- 每列：`id`、`name`、`type`、`role`、`rowCount`、`nonNull`、`nonEmpty`、`nullCount`、`blanks`、
  `blankRatio`、`distinctCount`、`distinctCapped`、`min`、`max`、`topValues[{value,count}?]`、
  `numeric? {min,max,sum?,mean?,sampled}`、`date? {min,max}`（ISO 日期）、`formulaCells`、
  `errors? [{address,value,locator?}]`、`typeMismatch`、`provenance`。

采样：
- 大表默认超过 50,000 行自动确定性分层采样 256 行（`coverage.kind='sampled'`，warning `profile.sampled:<n>/<total>`）；
- `spec.sample: "auto"` 或 `spec.sample: N` 显式采样；`spec.exact: true` 强制精确，受 `analysisProfileExactMaxRows`（默认 200,000 行）预算约束，超预算报 `command.too-large`；
- `sample` 与 `exact` 互斥（`command.invalid`）；
- 高基数且 distinct 被截断时 warning `profile.high-cardinality:<col>:<n>`；
- `profile` 不改源表；错误单元格的 `locator` 可直接传给 `xlsx.locate`。

## 9. `aggregate`（结构化兼容）：结构化聚合（基础 spec）

```text
ws xlsx/xlsx analyze <ref> --what aggregate --sheet <表名> --spec '<JSON>'
```

`spec` 可传对象或 JSON 字符串；常用字段：

```json
{
  "from": "可省略，默认当前 sheet/主关系",
  "groupBy": ["c0", { "col": "c1", "bucket": "month", "as": "month" }],
  "measures": [
    { "col": "c2", "op": "sum", "as": "total" },
    { "col": "*", "op": "count", "as": "rows" }
  ],
  "where": [{ "col": "c0", "op": "eq", "value": "华东" }],
  "having": [{ "col": "total", "op": "gt", "value": 100 }],
  "orderBy": [{ "col": "total", "direction": "desc" }],
  "limit": 1000,
  "overrides": { "columns": { "c2": { "unit": "元", "aggregatable": true } } }
}
```

字段与别名：

- 列可用内部 ID（`c0`）、列名（`region`）或 `关系.列`（`Orders.c0`）；重名时用限定写法；
- `groupBy`：列名或 `{ column|col, bucket?: year|quarter|month|week|day, alias|as? }`；
  默认输出别名是列 ID（如 `c0`），建议显式 `as` 便于汇报；
- `measures[].op|agg`：`sum` / `avg` / `median` / `min` / `max` / `count` / `countDistinct`；`column: "*"` 配合 `count` 可计数行；
  建议每个度量显式 `alias|as`；`orderBy` / `having` 可引用度量 alias；
- 过滤 `where` / `having` 支持 `eq/ne/gt/gte/lt/lte/in/notIn/isNull/isNotNull/contains/startsWith/between`
  （别名 `blank/notBlank/nin`；`in/notIn` 用 `values` 或数组 `value`；`between` 用 `[min,max]`）；
- `having` 可引用度量 alias 或分组维度（pivot 生成列规则见高级技能）；
- `limit` 默认 1000、上限 10,000；`offset` 可配；结果有下一页时返回 `data.nextCursor`，续读放进 `spec.cursor`（保持相同 spec/limit；冲突 `command.invalid`，内容哈希变化 `command.stale`）；
- `spec` 还可带 `sources` / `joins` / `pivot` / `region` / `view` / `includeSummaryRows` / `resetOverrides` / `sample` / `exact`（作用域见高级/大表技能）。

### 语义校验与 warnings

`sum/avg/median` 遇到以下情况直接失败（错误码）：

| 错误码 | 原因 | 修复 |
| --- | --- | --- |
| `analysis.not-numeric` | 列不是数值类型 | 换数值列或修正 overrides.type |
| `analysis.unit-unknown` | 数值列 `unitUnknown=true` | overrides 提供 `unit` 或 `aggregatable:true` |
| `analysis.not-aggregatable` | 列标记不可聚合 | 确认口径后 overrides `aggregatable:true`，或改 `min/max/count` |

聚合结果可能带 warnings：
- `value.cached-formula:<col>:<n>` / `value.formula-uncached:<col>:<n>`：公式值来自文件缓存/无缓存；
- `value.skipped-error:<col>:<n>` / `value.skipped-type-mismatch:<col>:<n>`：错误值/类型不匹配被跳过；
- `aggregate.high-cardinality-group:<n>`：分组数高（结果需检查 `truncated`/`nextCursor`）；
- `live-edits-not-included`：页面 live 不可用已回退磁盘；
- `structure.*` / `profile.*` / `aggregate.pivot-*`：结构或采样/透视相关提示。

### 结果信封与覆盖度

分析类 `read` 结果包含：
- 公共令牌：`ref`、`what`、`hash`、`size`、`text`、`data`、`source`（`page` / `disk` / `wasm` / `ts`）、`docRev?`、`structureEpoch?`；
- 分析字段：`warnings`、`coverage { kind:'exact'|'sampled'|'partial', scannedRows?, totalRows?, complete }`、`lineage`、`truncated?`、`elapsedMs?`、`cached?`；
- `aggregate.data`：`rows`、`columns`、`rowCount`、`totalRows`、`truncated`、`select`、`sql`、`spec`、`excludedRows`、`from`、`lineage`、`pivot?`、`nextCursor?`；
- `lineage` 包含关系、列、provenance、过滤/分组/度量、SQL 与排除行，可用于解释结果来源；
- 页面 live 优先：已打开页面且快照完整覆盖请求范围/整表（≤20,000 格）时结果 `source:'page'` / `live:'page'`（含未保存修改，带 `docRev`/`structureEpoch`）；
  超过上限、懒加载页面只加载了预览窗口（`loadedRange` 不覆盖）、跨文件 sources 或页面不支持时回退磁盘，并强制带 `live-edits-not-included` warning（`live:'disk-fallback'`）。

## 10. 汇报与写报告

汇报聚合/画像时必须说明：
- 工作簿/工作表/区域、关系名、分析视图（如 melted）；
- 扫描/总行数、`coverage.kind`、是否采样或 `truncated`、未读完的 `nextCursor`；
- 排除的表头/汇总行（`excludedRows`）与 overrides 口径（尤其单位）；
- 公式使用缓存值、错误/类型不匹配跳过数量等 warnings；
- 不要把 `source:'page'` 的未保存结果与磁盘结果混在一起；跨表对比要分别说明来源与时间点。

要落报告：不要改源文件；用 `xlsx.create` 新建工作簿（或 `xlsx.apply` 新建工作表），在「说明」表记录源 hash、区域、排除行、筛选/分组/度量与覆盖度，写后 `xlsx.read` 复读校验。

## 提问建议

### 1. 判断规则

- 用户已在问题里给出区域/列/筛选/分组/单位口径，或 `inspect` 的 `questions` / `schema.questions` 为空时，不提问直接算；
- 只有 `needsConfirmation` / blocking `confirmations`、多区域歧义、`unitUnknown` / 单位混用、或“全部/完整”与截断冲突时提问；
- 先尝试用 `inspect` / `query.quality` / `profile` / `layout` / `range` 自己确认，再问用户；
- 一次最多一张卡、4 题、每题 2–6 选项；用户跳过采用默认值并在回复里说明。

### 2. 必须确认

| 何时问 | 题干 | 选项示例 | 缺失时的后果 |
| --- | --- | --- | --- |
| `schema` 表头/汇总行/数据区不确定（`confirmations`） | 采用哪个表头/汇总行口径？ | 采用识别结果 / 指定 headerRows / 排除汇总行 / `overrides` 修正 | 错列或重复计数 |
| 多个区域同样可信且用户未指定 | 分析哪个区域/视图？ | `primaryRegionId` / 其他 region id / 指定 `sheet + range` / 规范化视图 | 分析到无关区域 |
| 数值列 `unitUnknown` 或单位混用，用户要做 `sum/avg/median` | 该列单位/口径如何确认？ | 按原单位（确认可聚合）/ 不聚合只描述 / 提供单位换算 | `analysis.unit-unknown` 或量纲错误 |
| 用户要求“全部/完整”，结果 `sampled/truncated` | 继续精确/读完还是先按当前结果？ | 继续读完下一页 / 改用 exact / 先按当前样本 | 不能声称完整 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| 表头与汇总行 | `schema` 识别的 headerRows / excludedRows（默认排除汇总行） | 防重复计数 |
| 区域与视图 | `primaryRegionId` + 默认视图 | 主区域优先 flat |
| 公式值 | 文件缓存值，不重算 | 并标注缓存风险 |
| 单位缺失 | 按原值报告并注明未确认，不自行换算 | 防量纲错误 |
| 采样/分页 | 按返回的 `coverage` / `nextCursor` 如实汇报 | 不把样本当全量 |

### 4. 不要问

- 能从 `inspect` / `query.quality` / `profile` / `context` / `sheets` / `layout` 直接读到的信息；
- 用户已明确给出的区域、列、过滤条件、分组、度量或输出目标；
- 只是为了更保险但不改变命令输入的问题。
