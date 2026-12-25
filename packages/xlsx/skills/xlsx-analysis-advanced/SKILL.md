---
name: xlsx-analysis-advanced
description: xlsx 高级分析与透视：只读 SQL（xlsx.query）多表/跨文件 JOIN 与 GROUPING SETS、批量 queries，以及兼容 xlsx.analyze 的 pivot 展开、多区域矩阵/键值/卡片规范化视图（melted/fields/records）、sources[].ref 跨文件星型模型、日期分桶、where/having/orderBy、caseWhen 条件聚合、overrides 复杂配方、分析错误码。需要跨文件 JOIN、透视/pivot、复杂 spec 或多区域非平表分析时加载；基础主流程见 xlsx-analysis，大表分页见 xlsx-large-data，错误恢复见 xlsx-recovery。
---

# xlsx 高级分析查询配方

> 前置：先读 `xlsx-analysis` 的主流程（inspect → query → 按需 diagnose）、查询级 quality、口径与汇报约定；本技能补充高级 SQL 与兼容结构化 spec。
> 常规 JOIN/汇总优先用 `xlsx.inspect` 获取 relation 与列 id，再用 `xlsx.query` 写只读 SQL；需要 pivot/多区域规范化/旧 spec 时再用 `xlsx.analyze`。

## 0. 只读 SQL（`xlsx.query`）：多源 JOIN 与批量聚合

```text
ws xlsx/xlsx inspect <ref> --sources '[{"name":"orders","ref":"file:///w/订单.csv"},{"name":"stores","ref":"file:///w/门店.csv"}]'
ws xlsx/xlsx query <ref> --sources '[{"name":"orders","ref":"file:///w/订单.csv","overrides":{"columns":{"c8":{"unit":"元"}}}},{"name":"stores","ref":"file:///w/门店.csv"}]' \
  --sql 'SELECT s."c2" AS region, SUM(o."c8") AS revenue, COUNT(*) AS n
         FROM "orders" o JOIN "stores" s ON o."c4" = s."c0"
         WHERE o."c10" IN (\'已完成\', \'已退货\')
         GROUP BY s."c2" ORDER BY revenue DESC'
```

- `sources` 支持数组或 JSON 字符串；`ref` 可跨文件只读（相对主文件目录或 `file://`），省略 `ref` 表示主工作簿内 Sheet；关系名用 `name`；
- SQL 中列名用 `inspect.columns[].id`（`c0`/`c8`…），表名/关系名用 `sources[].name` 或 Sheet 名；
- **一次扫描多分组**：在同一条 SQL 用 `GROUPING SETS`（例如按区域、门店类型、门店、总计），或 `xlsx.query({ queries: [{ name, sql }] })` 一次执行多条并复用已注册关系；
- 批量 `queries`：每条子结果都含统一协议（`resultProtocol/success/complete/coverage/execution/dependencies/semantics/quality/capabilities`），顶层返回 `success/complete/partial/results/summary/budget/capabilities`；请求级 SQL 安全/limit/条数/总行预算校验整体拒绝（`analysis.invalid-sql` / `analysis.batch-too-many-queries` / `analysis.batch-budget-exceeded`），运行时子查询错误按条隔离（失败条 `success=false` + `error{code,message}` + warning `analysis.batch-query-failed:<name>:<code>`，其他条仍返回）；子查询结果进入 L3 查询缓存（重复 SQL/跨单条与批量复用），共享字节预算导致的截断不写缓存；
- `sources[].overrides` 可修正单位/角色/表头；查询级 quality 只把当前 SQL 依赖列的 warning 列入 `affectedWarnings`，未用列（如 `stores.c7`）只在 `unrelatedWarnings`，不要追查；
- JOIN 只支持 flat 区域（非平表报 `analysis.query-requires-flat-source`）；SQL 只读 SELECT/WITH，禁止 DDL/DML/多语句/文件表函数（`analysis.invalid-sql`）；
- 查询结果 `dependencies` 由 AST 作用域/CTE/子查询+角色分析产生，`execution.referencedRelations`/`referencedColumns` 与其一致；`SUM/AVG/MEDIAN` 与 `xlsx.analyze aggregate` 共用统一语义门禁（`unitUnknown`/不可聚合/非数值阻断，需 overrides 确认）；
- `quality` 覆盖 measure/filter/groupBy/join/having/orderBy/window 全部依赖列；`dependencies.complete=false` / `quality.complete=false` 时必须说明依赖分析不完整，不能声称无异常。

## 1. 多 Sheet / 多文件 JOIN（`sources` + `joins`）

`xlsx.analyze` 的 `ref` 是主文件；多源时必须先定义 `sources`，每个源可带 `ref` 指向**另一个工作区 xlsx/csv 文件（只读）** 或省略 `ref` 沿用主工作簿里的 sheet；每个源各自识别 schema、可覆盖 range/region/view/overrides：

同工作簿多 Sheet：

```json
{
  "sources": [
    { "name": "Orders", "sheet": "订单", "range": "A1:F1000" },
    {
      "name": "Customers",
      "sheet": "客户",
      "range": "A1:D500",
      "overrides": { "columns": { "c2": { "name": "地区" } } }
    }
  ],
  "from": "Orders",
  "joins": [
    {
      "relation": "Customers",
      "type": "inner",
      "on": [{ "left": "Orders.c0", "right": "Customers.c0" }]
    }
  ],
  "groupBy": [{ "col": "Customers.c2", "as": "region" }],
  "measures": [{ "col": "Orders.c3", "op": "sum", "as": "amount" }]
}
```

跨文件（4 个独立 CSV 星型模型）——调用 `xlsx.analyze({ ref, what: "aggregate", spec })`，其中 `ref` 可写 `file://`、绝对路径或相对主文件目录的文件名，全部只读：

```json
{
  "ref": "file:///D:/A_TEST/订单明细表_orders.csv",
  "what": "aggregate",
  "spec": {
    "sources": [
      { "name": "orders", "ref": "file:///D:/A_TEST/订单明细表_orders.csv",
        "overrides": { "columns": { "c8": { "unit": "元", "aggregatable": true } } } },
      { "name": "customers", "ref": "客户表_customers.csv" },
      { "name": "products", "ref": "商品表_products.csv" },
      { "name": "stores", "ref": "门店表_stores.csv" }
    ],
    "from": "orders",
    "joins": [
      { "relation": "stores", "type": "inner", "on": [{ "left": "orders.c4", "right": "stores.c0" }] },
      { "relation": "customers", "type": "inner", "on": [{ "left": "orders.c2", "right": "customers.c0" }] },
      { "relation": "products", "type": "inner", "on": [{ "left": "orders.c3", "right": "products.c0" }] }
    ],
    "where": [{ "col": "orders.c10", "op": "eq", "value": "已完成" }],
    "groupBy": [{ "col": "stores.c2", "as": "区域" }],
    "measures": [
      { "col": "orders.c8", "op": "sum", "as": "GMV" },
      { "col": "*", "op": "count", "as": "订单数" }
    ],
    "orderBy": [{ "col": "GMV", "direction": "desc" }]
  }
}
```

- `sources` 支持数组形态 `[{ name, ref?, sheet?, range?, region?, view?, overrides?, includeSummaryRows? }]`
  或对象形态 `{ Orders: { ref?, sheet: "订单", ... } }`；`file` 可作为 `ref` 别名；
- 省略 `ref` = 主 `ref` 的同一工作簿；跨文件源按 `ref` 解析（相对路径相对主文件目录；不支持 http/其它协议；文件不存在报 `command.not-found`）；跨文件源只读且不参与写回；
- **多文件星型分析禁止用 `range` 抽样估全量**：一次 `aggregate` 把 4 个文件放进 `sources` + `joins`，由引擎解析 CSV/XLSX 后编译 SQL 执行；总行数与 `coverage` 来自实际扫描，结果 `lineage` 会包含各源文件 ref/hash；
- 默认关系名 = sheet 名；定义了 `sources` 后建议始终用别名并在 `from` 指定主关系（`from` + 限定列 `Orders.c3`）；
- 每个源独立识别 schema/单位/列 ID：先看目标表的 `schema`（或让 aggregate 的 `analysis.unit-unknown` 报错指出列）再给对应 `sources[].overrides`，不要拿主表列 ID 猜其它文件；
- 任一源文件内容变化会使缓存指纹/查询缓存失效；跨文件分析总是走磁盘（页面 live 快照只覆盖当前主文件）并带 `live-edits-not-included`；
- `joins[].type`：`inner` 或 `left`；`on` 多条件为 AND；最多 8 个 join；
- JOIN 列必须限定关系名（`关系.列`）；未限定的列若在多源都出现会报 `analysis.ambiguous-column`；
- **JOIN 只支持 flat 区域**；任一源不是 flat 或主区域非 flat → `analysis.joins-require-flat-source`；先对非平表区域用 `region/view` 或先整理为平表；
- 跨源度量同样校验 `analysis.not-numeric` / `analysis.unit-unknown` / `analysis.not-aggregatable`；
  单位/可聚合口径按源给 `sources[].overrides`，不要用全局 overrides 猜另一个源的列；
- 页面 live 快照不支持多源 JOIN / 跨文件 sources 时回退磁盘，结果会带 `live-edits-not-included`；不要因此改回 `range` 抽样。

## 2. 日期分桶（1900 / 1904）

```json
{
  "groupBy": [{ "col": "c0", "bucket": "month", "as": "month" }],
  "measures": [{ "col": "c1", "op": "sum", "as": "amount" }]
}
```

- `bucket` 支持 `year` / `quarter` / `month` / `week` / `day`；
- 按工作簿日期系统自动换算：1900 系统修正 1900-02-29 之前序列（serial < 60）；1904 系统按 1904-01-01 基准；
- `pivot.cols` 也支持 `{ col, bucket }`；`caseWhen` 条件也可带 `bucket`；
- `profile` 的 `date.min/max` 已是 ISO 字符串；日期列在 schema 中通常识别为 `time`/`date` 角色；
- 分组输出别名默认是 `列ID_工具`（如 `c0_month`），用 `as` 显式命名。

## 3. 过滤、having、排序

```json
{
  "where": [
    { "col": "c0", "op": "in", "values": ["华东", "华南"] },
    { "col": "c2", "op": "between", "value": [100, 500] }
  ],
  "having": [{ "col": "total", "op": "gt", "value": 200 }],
  "orderBy": [{ "col": "total", "direction": "desc" }]
}
```

- `where` 作用在明细列，`having` 可引用输出度量 alias 或分组维度；
- 支持操作：`eq` `ne` `gt` `gte` `lt` `lte` `in` `notIn`（别名 `nin`）`isNull`（别名 `blank`）
  `isNotNull`（别名 `notBlank`）`contains` `startsWith` `between`；
- `in` / `notIn` 用 `values` 或数组 `value`；`between` 用 `[min, max]`（展开为 gte+lte）；
- `boundary`/字段缺失/不支持的操作分别报 `command.invalid` / `command.unsupported`；`endsWith` 尚未支持（`command.unsupported`）；
- `orderBy` 可写字符串或 `{ col|column, direction|dir: asc|desc }`；可引用输出 alias 或 groupBy 维度；
- 列名/关系不存在报 `analysis.unknown-column` / `analysis.unknown-relation`；重复输出别名 `analysis.duplicate-alias`。

## 4. 条件聚合 `caseWhen`

```json
{
  "groupBy": [{ "col": "c0", "as": "region" }],
  "measures": [
    { "col": "c1", "op": "sum", "as": "east_sales",
      "caseWhen": [{ "col": "c0", "value": "华东" }] },
    { "col": "c1", "op": "sum", "as": "east_2024",
      "caseWhen": [{ "col": "c0", "value": "华东" }, { "col": "c2", "value": 2024 }] }
  ]
}
```

- `caseWhen` 是数组，多个条件 AND；可带 `bucket`（时间值条件按日期桶比较）；
- 条件聚合度量同样校验列类型/单位/可聚合；`countDistinct` 等操作可用；
- 与 `pivot` 的自动展开不同，`caseWhen` 手工定义固定列，适合稳定报表。

## 5. `pivot` 透视展开

```json
{
  "groupBy": [{ "col": "c1", "as": "category" }],
  "measures": [
    { "col": "c2", "op": "sum", "as": "sales" },
    { "col": "c3", "op": "sum", "as": "qty" }
  ],
  "pivot": {
    "rows": [{ "col": "c1", "as": "category" }],
    "cols": [{ "col": "c0", "bucket": "month" }],
    "measure": ["sales", "qty"],
    "maxColumns": 50
  }
}
```

- `pivot.rows` 与 `pivot.cols` 必填，`cols` 可带 `bucket`；`measure` 是 `measures` 里的 alias 或 alias 数组；
- 引擎先预检列维度 distinct 值，再生成条件聚合列；生成列名规则：`${alias}_${值1}_${值2}…`
  （bucket 值带前缀/格式化；实际以 `data.pivot.generatedColumns` 为准）；
- 默认最多 200 列（`xlsx.limits.analysisPivotMaxColumns`），超过时截断并 warning `aggregate.pivot-columns-truncated:<n>><max>`，`data.pivot.truncatedColumns=true`；`maxColumns` 不能超过配置上限 → `analysis.pivot-max-columns`；
- 无可用列值时 `analysis.empty-pivot`；`pivot.measure` 不存在于 measures 或 measures 缺 alias → `analysis.invalid-pivot`；
- 生成列可用于 `having` / `orderBy`（例如 `sales_2024_03`）；不能用 `having` 引用被 pivot 展开的基础度量 alias（`analysis.invalid-pivot`）；
- 对基础度量 alias 的 `orderBy` 在 pivot 后无法直接排序，会被丢弃并 warning `aggregate.pivot-orderby-dropped`；请改对生成列排序或先不带 pivot 排序；
- 结果回显 `data.pivot = { rows, cols, measure, generatedColumns, truncatedColumns }`；pivot 与缓存兼容，重复调用应有 `cached=true`。

## 6. 多区域 / 非平表规范化

`schema` 返回的 `regions[]` 与 `regionModels` 已按空行/空列切块并识别形态：

| `kind` | 默认 `view` | 规范化后列（示例） |
| --- | --- | --- |
| `flat` | `flat` | 原表列 `c*` |
| `matrix` | `melted` | 行维度、列维度、度量值（行/列双轴展开为明细） |
| `key-value` | `fields` | 字段、值（字段：值表单） |
| `repeated-cards` | `records` | 每张卡片一条记录，保留块范围/定位 |
| `outline-list` | `outline` | 层级路径 + 文本/值（缩进大纲） |
| `text` / `summary-only` | `text` | 文本块 / 汇总说明，不建议当明细聚合 |

使用方式：

```json
{
  "region": "Sheet1!A5:F30",
  "view": "melted",
  "groupBy": [{ "col": "c0", "as": "行维度" }],
  "measures": [{ "col": "c2", "op": "sum", "as": "值" }]
}
```

- `region` 可传区域 id 或区域 range/起始 A1 地址（如 `"Sheet1!A5:F30"` 或 `"A5"`）；
- `view` 可传 `id` 或 `kind`（如 `melted` / `fields` / `records` / `outline` / `text`）；
- 不传时默认主区域（`primaryRegionId`）+ 默认视图；
- 规范化会保留原始区域/单元格定位与 provenance（`lineage` 可追溯）；
- 多区域聚合一次只选一个区域；跨区域比较请分别跑 aggregate 或先各自整理成平表（同工作簿可用 `sources` + `joins`，但必须 flat）；
- 未知 region/view 分别报 `analysis.unknown-region` / `analysis.unknown-view`；矩阵识别误判可用 overrides 固定表头/汇总行后重跑。

## 7. overrides 复杂配方

```json
{
  "overrides": {
    "headerRows": [0],
    "summaryRows": [18, 19],
    "columns": {
      "c0": { "name": "日期", "type": "date", "role": "time" },
      "c1": { "name": "区域", "role": "dimension" },
      "c2": { "name": "含税金额", "role": "measure", "unit": "元", "aggregatable": true },
      "c3": { "name": "单价", "unit": "元/件", "aggregatable": false }
    }
  }
}
```

- 行号是 **0-based 绝对工作表行号**；`summaryRows: "none"` 表示不排除任何汇总行；
- 列 key 按内部 ID / sourceColumn / 当前列名匹配；修改 `name` 后后续 token 可用新列名；
- `unit` 有值即可让 `analysis.unit-unknown` 放行；`aggregatable: true` 也可显式确认口径；
- 非平表区域自动注入的 overrides 不需要用户重复填写；`appliedOverrides` 回显实际生效项；
- 清空会话口径：`spec: { resetOverrides: true }` 或 `overrides: null`；
- 会话 overrides 绑定 `(ref, hash)`，文件变化/缓存失效自动清除；需要跨源不同口径放 `sources[].overrides`。

## 8. 分析错误码与排障

| 错误码 | 原因 / 处置 |
| --- | --- |
| `analysis.not-numeric` | `sum/avg/median` 用在非数值列；改列或修正 overrides.type |
| `analysis.unit-unknown` | 数值列单位未确认；overrides 给 `unit` 或 `aggregatable:true` |
| `analysis.not-aggregatable` | 列被标为不可聚合；确认口径后 overrides 或改 `min/max/count` |
| `analysis.invalid-pivot` | pivot 缺 measures/alias、measure 不在 measures、having 引用基础度量 alias；按 pivot 规则改 spec |
| `analysis.empty-pivot` | pivot 列维度没有可展开值；检查区域/列/筛选 |
| `analysis.pivot-max-columns` | pivot.maxColumns 超过配置上限（默认 200）；调小或调 `xlsx.limits.analysisPivotMaxColumns` |
| `analysis.unknown-region` / `analysis.unknown-view` | region/view 写错或该区域无此视图；先重读 schema |
| `analysis.joins-require-flat-source` / `analysis.query-requires-flat-source` | JOIN 源不是 flat；对非平表先选 flat 区域或用 `xlsx.analyze` 规范化视图 |
| `analysis.invalid-group-by` / `analysis.invalid-spec` / `analysis.duplicate-alias` | 分组/别名/spec 结构非法；检查 groupBy/alias |
| `analysis.invalid-limit` / `analysis.limit-too-large` | limit 非整数或超过上限 10000；改小或分页 |
| `analysis.unknown-column` / `analysis.unknown-relation` / `analysis.ambiguous-column` | 列/关系不存在或跨源重名；用 `关系.列` 限定 |
| `analysis.invalid-sql` / `analysis.query-failed` | SQL 非只读/多语句/禁止函数，或 SQL 语法/表/列/类型错误；按 inspect 的 relation/列 id 修正只读 SQL |
| `analysis.invalid-filter` / `command.unsupported` | 过滤操作/值类型不支持（如 `endsWith`）；换操作或 where 简化 |
| `analysis.invalid-join` / `analysis.too-many-joins` / `analysis.too-many-measures` | JOIN 结构/数量或在度量超上限（默认 join≤8、measures≤64）；拆分或修正 |
| `command.invalid` / `command.stale` / `command.too-large` / `command.timeout` / `command.unsupported` | 参数非法 / cursor或hash过期 / 超预算 / 超时 / 页面live不支持（回退磁盘或缩小范围） |
| `engine.duckdb-*` / `engine.timeout` / `engine.worker-crashed` | 分析引擎故障或超时；重试（崩溃会自动重建一次），大表按 `xlsx-large-data` 降规模 |

常见 warning：`value.cached-formula`、`value.formula-uncached`、`value.skipped-error`、`value.skipped-type-mismatch`、
`aggregate.high-cardinality-group`、`aggregate.pivot-orderby-dropped`、`aggregate.pivot-columns-truncated`、
`profile.sampled`、`profile.high-cardinality`、`live-edits-not-included`、`structure.*`。
结果有 `truncated` / `nextCursor` / `coverage.kind!='exact'` 时不得在回复里说“全部/完整”。

## 提问建议

### 1. 判断规则

- 沿用 `xlsx` 主技能与 `xlsx-analysis` 的提问规则；只有高级语义缺口且会改变 spec 输入时才问；
- 先读 `schema` / `profile` 查清区域、列 ID、单位与视图，能自己确认的不问。

### 2. 必须确认

| 何时问 | 题干 | 选项示例 | 缺失时的后果 |
| --- | --- | --- | --- |
| 多源 JOIN 的关联键/连接类型不明确且有多个候选列 | 用哪组键/连接方式？ | 指定 left/right 列 / inner / left join | 结果多对多膨胀或缺行 |
| 多区域非平表选择哪个区域/视图会改变口径 | 按哪个区域/规范化视图分析？ | 区域 id / 指定 range / 默认视图 / 指定视图 | 聚合错块或错列 |
| pivot 列维度 distinct 超过上限需截断，或需自定义 `maxColumns` | 是否截断还是换维度？ | 按上限截断 / 调高 maxColumns / 换列维度 | 生成列不完整 |
| 高级 spec 依赖的业务口径（例如是否排除某类汇总）无法从 schema 判定 | 是否把该规则写入 overrides？ | 排除 / 纳入 / 指定行 | 结果口径不确定 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| JOIN 类型 | `inner`（用户明确左连接/保留主表才用 `left`） | SQL 常见默认；如需保留未匹配主表要明示 |
| 多源/多区域选择 | `from` 主关系 / `primaryRegionId` | 与 `schema` 主区域一致 |
| pivot 列上限 | 配置上限（默认 200），超出截断并 warning | 防结果列爆炸 |
| 规范化视图 | 区域默认视图（matrix→melted 等） | 与主流程一致 |

### 4. 不要问

- 能从 `schema` / `profile` / `context` / `layout` 得到的列、区域、类型；
- 用户已经明确给出的 join 键、区域、度量或输出列；
- 仅影响列名但不影响口径的 `as` 别名（自行取语义化别名并回显）。
