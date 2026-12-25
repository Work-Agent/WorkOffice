---
name: xlsx-analysis
description: xlsx 数据分析主流程（xlsx.analyze 的 schema → profile → aggregate）：表头/汇总行/区域识别、列类型角色/单位/置信度/确认项、overrides 会话记忆、profile 采样与画像、结构化 AnalysisSpec 聚合、coverage/lineage/warnings、分组分页与页面 live 快照。用户要对工作簿做表头口径识别、汇总、统计、分组、画像、趋势或口径核对时加载；透视/pivot 展开、多区域矩阵、同/跨文件 JOIN（多 CSV 星型模型）、sources[].ref、日期分桶见 xlsx-analysis-advanced，大表与分页见 xlsx-large-data，报错恢复见 xlsx-recovery。
---

# xlsx 数据分析（主流程）

> 基础命令、令牌、CSV、版式与写批约定见 `xlsx` 主技能。本技能讲 `xlsx.analyze` 的 `schema` / `profile` / `aggregate`（旧 `xlsx.read --what schema/profile/aggregate` 仍兼容，但新调用统一用 `xlsx.analyze`）。
> 复杂查询配方（JOIN / pivot / having / 日期分桶 / caseWhen / 多区域视图 / 错误码）按需加载 `xlsx-analysis-advanced`；
> 大表限额、`range` 分页、采样与缓存预算加载 `xlsx-large-data`。

## 1. 工作流（先看结构再取数）

```text
context / sheets / layout（看有哪些表、范围、隐藏行列、合并表头）
  → schema（确认表头、数据区、汇总行、列类型/角色/单位、置信度与待确认项）
  → profile（可选：列质量、空值、去重、topValues、错误单元格定位）
  → aggregate（结构化分组/度量/过滤/排序/分页）
  → 汇报：范围 + 排除行 + 覆盖度 + warnings + 单位
```

不要用 `range` 导出整表再自己心算聚合；不要让模型估算总和。多文件分析用 `aggregate` 的 `sources[].ref`（见 `xlsx-analysis-advanced`），所有读取只读不写盘。

## 2. `schema`：结构与列语义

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

## 3. `overrides`：固定口径与会话记忆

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

## 4. `profile`：列画像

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

## 5. `aggregate`：结构化聚合（基础 spec）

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

## 6. 汇报与写报告

汇报聚合/画像时必须说明：
- 工作簿/工作表/区域、关系名、分析视图（如 melted）；
- 扫描/总行数、`coverage.kind`、是否采样或 `truncated`、未读完的 `nextCursor`；
- 排除的表头/汇总行（`excludedRows`）与 overrides 口径（尤其单位）；
- 公式使用缓存值、错误/类型不匹配跳过数量等 warnings；
- 不要把 `source:'page'` 的未保存结果与磁盘结果混在一起；跨表对比要分别说明来源与时间点。

要落报告：不要改源文件；用 `xlsx.create` 新建工作簿（或 `xlsx.apply` 新建工作表），在「说明」表记录源 hash、区域、排除行、筛选/分组/度量与覆盖度，写后 `xlsx.read` 复读校验。

## 提问建议

### 1. 判断规则

- 用户已在问题里给出区域/列/筛选/分组/单位口径，或 `schema.questions` 为空时，不提问直接算；
- 只有 `needsConfirmation` / blocking `confirmations`、多区域歧义、`unitUnknown` / 单位混用、或“全部/完整”与截断冲突时提问；
- 先尝试用 `schema` / `profile` / `layout` / `range` 自己确认，再问用户；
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

- 能从 `schema` / `profile` / `context` / `sheets` / `layout` 直接读到的信息；
- 用户已明确给出的区域、列、过滤条件、分组、度量或输出目标；
- 只是为了更保险但不改变命令输入的问题。
