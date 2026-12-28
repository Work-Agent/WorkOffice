# XLSX 分析链路重构：inspect → 只读 SQL query → 按需 diagnose

> 实施进展（2026-12-25）：T1 SQL AST 安全、T2 统一 Query Service/Result Processor、T3 AST 依赖/质量、T4 统一 Semantic Validator、T1.5 inspect 有界/CSV 轻量预览均已落地；当前结果协议见 `docs/xlsx/xlsx-analysis-architecture-contract.md`（本文件保留背景与初版设计）。

## 1. 背景：一次 80 次工具调用的营业额汇总

对 `各门店营业额汇总-20261225-1348.jsonl`（149 条消息）的离线分析：

- 工具调用：`bash` 80 次（`xlsx.analyze` 60 次、`xlsx.read` 19 次、`ls` 1 次）、`read` 7 次、`ask` 1 次；
- 其中 `profile` 43 次（整表 1 次、分段 2 次、二分定位 40 次），`aggregate` 14 次，`read range` 19 次；
- 真正完成 4 文件星型模型营业额聚合只需要 1 次 `inspect` + 1 次 SQL query（口径确认 1 次）。

根因不是单个工具不好用，而是职责边界缺失：

1. **质量告警无差别返回**：`aggregate` 把整张关系所有列的 `structure.*` / `relation.column-type-mismatch:*` 混入顶层 warnings；
2. **告警计数把表头行算进数据**：`Relation` 的 `provenance` 统计了全部导出帧 side record，`relation.column-type-mismatch:c8:1`
   实际来自表头文字（如“实付金额”落在数值列），数据行本身没有异常；Agent 因而用 `profile` 二分 50 万行找不存在的脏单元格；
3. **没有查询级质量协议**：Agent 无法知道 `stores.c7` 的告警与当前 SQL 无关，也无法知道当前 SQL 实际跳过/转换了多少行；
4. **结构发现与诊断被做成必经步骤**：`schema` 每次只给一个 Sheet，Agent 逐表 `read context` / `schema` / `profile`，
   把数据质量扫描当成了分析前置门槛。

## 2. 目标架构

```text
第一层 表格理解   xlsx.inspect    一次返回全部 Sheet/relation/列语义/预览质量/确认项
第二层 SQL 分析   xlsx.query      只读 SELECT/WITH 由 DuckDB 执行；返回查询级 quality
第三层 按需诊断   xlsx.diagnose   只定位 affectedIssues / cols 指向的异常单元格
兼容/高级能力     xlsx.analyze    保留 schema/profile/aggregate、结构化 spec、pivot、多区域视图
```

原则：**底层能力分离，Agent 主流程简单；正常路径 2–3 次逻辑交互；质量检查是 SQL 分析的辅助能力，不是前置门槛。**

硬规则写入技能（`xlsx` / `xlsx-analysis`）：

> SQL 已返回 `complete=true`、`coverage.kind='exact'` 且 `quality.needsDiagnose=false` 时，Agent 必须结束分析并汇报；
> 不得因 `quality.unrelatedWarnings` 或语义提示（如 `structure.unit-unknown`）反复 `profile`、`find`、切分 `range` 或二分定位。

## 3. 命令契约

### 3.1 `xlsx.inspect`

```text
xlsx.inspect({ ref, sheet?, range?, sources? })
```

- 轻量结构发现：每个 Sheet 只导出预览窗口（默认 100 行）识别 schema，不默认扫描全表 profile；
- 一次返回工作簿全部 Sheet（可 `sheet` 过滤）；多文件/多源用未声明的 `sources` 数组/JSON 字符串一次合并；
- 每个 Sheet：

```json
{
  "name": "Sales",
  "id": "sheet-1",
  "relation": "Sales",
  "source": "file:///...",
  "range": "A1:C121",
  "headerRows": [1],
  "summaryRows": [],
  "dataRange": "A2:C121",
  "rowCount": 120,
  "columns": [
    {
      "id": "c1",
      "col": "B",
      "name": "金额(元)",
      "type": "number",
      "relationType": "number",
      "role": "measure",
      "unit": "元",
      "aggregatable": true,
      "typeMismatchCount": 0,
      "errorCount": 0,
      "formulaCount": 0,
      "countsPreviewOnly": true
    }
  ],
  "preview": { "rows": 100, "complete": false, "basis": "preview" },
  "needsConfirmation": false,
  "warnings": ["structure.unit-unknown:c5"]
}
```

- `preview.complete=false` 时列计数只是预览窗口统计，明确标 `countsPreviewOnly=true`；完整数据异常由 `xlsx.query` 的实际导出/执行路径统计；
- 顶层 `relations` 是关系摘要列表（`name/source/sheet/range/rowCount`），供 SQL FROM/JOIN 使用；
- 有页面租约时走磁盘并带 `live-edits-not-included` / `live:'disk-fallback'`（与既有分析一致）。

### 3.2 `xlsx.query`

```text
xlsx.query({ ref, sql, limit?, sources?, overrides? })
xlsx.query({ ref, queries?: [{ name?, sql, limit? }], limit?, sources? })
```

SQL 约束（`analysis.invalid-sql`）：

- 单条语句、只读 `SELECT` / `WITH`；禁止 DDL/DML（INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/REPLACE/TRUNCATE/MERGE 等）、
  `ATTACH` / `DETACH` / `COPY` / `PRAGMA` / `SET` / 事务 / `INTO` / `EXPLAIN` / `SHOW` 等；
- 禁止文件/网络/外部扫描表函数（`read_csv` / `read_json` / `read_parquet` / `glob` / `parquet_scan` 等），
  配合 DuckDB `SET enable_external_access=false`；
- 结果由程序包裹有界查询 `SELECT * FROM (sql) AS "__ws_query" LIMIT limit+1`，再受 `analysisMaxResultRows`（默认 10000，可调小）
  与 `analysisMaxResultBytes`（默认 4MB）约束；`truncated=true` 时 `complete=false`；
- 表名来自 `inspect.sheets[].relation` / `sources[].name`；列名使用内部列 id（`"c0"`、`"c8"` 等）；
- 支持 `GROUPING SETS` 一次扫描多分组；`queries` 批量在同一个 DuckDB 会话中复用已注册关系，减少重复物化与扫描。

返回结构（单条查询）：

```json
{
  "success": true,
  "complete": true,
  "rows": [{ "region": "华东", "revenue": 520 }],
  "columns": ["region", "revenue"],
  "rowCount": 1,
  "truncated": false,
  "sql": "SELECT ...",
  "executedSql": "SELECT * FROM (\nSELECT ...\n) AS \"__ws_query\" LIMIT 10001",
  "execution": {
    "engine": "duckdb",
    "engineVersion": "v1.4.3",
    "elapsedMs": 12.3,
    "scannedRows": 500152,
    "totalRows": 500152,
    "relations": [{ "name": "orders", "rowCount": 500001, "complete": true, "referenced": true }],
    "referencedRelations": ["orders", "stores"],
    "referencedColumns": { "orders": ["c4", "c8", "c10"], "stores": ["c0", "c2"] },
    "limit": 10000,
    "truncated": false
  },
  "coverage": { "kind": "exact", "scannedRows": 500152, "totalRows": 500152, "complete": true },
  "quality": {
    "affectedWarnings": ["structure.unit-unknown:c8"],
    "unrelatedWarnings": ["structure.unit-unknown:c5", "relation.column-type-mismatch:c7:1"],
    "globalWarnings": [],
    "affectedIssues": [],
    "unrelatedIssues": [{ "relation": "stores", "column": "c7", "name": "营业面积(㎡)", "typeMismatchCount": 1, "errorCount": 0, "skippedRows": 1 }],
    "skippedRows": 0,
    "skippedCells": 0,
    "coercedRows": 0,
    "needsDiagnose": false
  },
  "lineage": { "...": "relations/columns/sql" }
}
```

`quality` 规则：

- **依赖提取**：优先用只读 SQL 词法解析 `FROM/JOIN` 关系与别名，识别 `alias.column`、未限定列名、`*` / `alias.*`；
  DuckDB `EXPLAIN (FORMAT json)` 作为 SQL 合法性预检与 fallback（计划里的位置列 `#0/#2` 或空投影不作为主映射依据）；
- **affected vs unrelated**：只看实际依赖的 relation/column；`stores.c7` 未被当前 SQL 使用 → `unrelatedWarnings`，
  不出现在顶层 `warnings` / `text`；`orders.c8` 被 `SUM` 使用 → 进入 `affectedWarnings`；
- **实际执行统计**：`skippedRows` / `skippedCells` / `coercedRows` 来自实际物化关系 side record（排除表头/汇总行）与查询依赖列，
  不是用 warning 字符串数量反推；当前严格类型路径下类型不匹配/错误单元格被跳过（NULL），`coercedRows=0`；
- **needsDiagnose**：仅当引用列存在实际跳过/错误单元格时置 true；否则即使 `unrelatedWarnings` 非空也返回 false；
- 顶层 `warnings` = `affectedWarnings` + `globalWarnings` + DuckDB 引擎警告 + `extraWarnings`/`live-edits-not-included`；不再无差别返回整表告警。

### 3.3 `xlsx.diagnose`

```text
xlsx.diagnose({ ref, sheet?, range?, cols?, issue?: 'all'|'typeMismatch'|'error', limit? })
```

- 只物化指定列（`cols` 支持 A1 列选择/列名/`c*` id），从 side record 提取实际数据行的异常，排除表头/汇总行；
- 返回 `issues[]: { type, relation, column, name, row, address, value, locator }`、`columns[]` 计数、`totalIssues`、`truncated`、`coverage`；
- `locator` 可直接交 `xlsx.locate`；不执行 DuckDB profile 查询，不做整表画像。

## 4. 质量计数修正：表头/汇总行不再产生假告警

- `Relation` 的 `provenance` 保持原始导出帧 side record 计数（供诊断/血缘追溯），但 `relation.warnings` 中的
  `relation.column-errors:*` / `relation.column-type-mismatch:*` 改为只统计实际进入关系的数据行（排除 `excludedRows`）；
- `runProfile` 的 `typeMismatch` 字段与 `errors` 一样排除 `excludedRows`；
- 因此表头文字（如“实付金额”落在数值列）不再触发 `typeMismatch=1` 假告警；数据行真实异常仍会被检测并进入 `quality.affectedIssues` / `xlsx.diagnose`；
- 兼容 `xlsx.analyze aggregate` 的 warnings 也同步受益。

## 5. 缓存、性能与页面回退

- L1 结构缓存保存 `DetectedSchema`（含 `preview` 轻量质量统计）；L2 Relation 缓存按内容哈希 + 列裁剪计划复用；L3 查询缓存按关系指纹 + SQL + limit 复用；
- 大表 SQL 查询按 SQL 标识符 token 做列裁剪（总格数 ≥10,000 时），避免导出未用列；`SELECT *` 回落完整列；
- `sources` 中未被当前 SQL token 引用的关系不物化（`inspect` 仍返回全部定义源）；
- 页面有租约时 `inspect/query/diagnose` 走磁盘并带 `live-edits-not-included`，不会把磁盘结果伪装为 live；
- 仍保留的边界：`xlsx.engine` session LRU 上限为 2，4 个外部 CSV 源连续 `inspect` 后查询可能重新打开部分 CSV 基线；
  `inspect` 只做预览，不做整表 profile；`xlsx.analyze` 的结构化 spec / pivot / 非平表视图能力不变。

## 6. SQL 安全边界

- 只读单语句守卫 + DuckDB `enable_external_access=false` + `maxRows/maxBytes` + 有界包裹查询；
- 禁止 DDL/DML/ATTACH/COPY/PRAGMA/SET/事务/外部文件表函数/多语句；
- 错误映射：非法 SQL → `analysis.invalid-sql`；DuckDB 绑定/执行错误 → `analysis.query-failed`；
  非 flat 源 → `analysis.query-requires-flat-source`；超限 → `analysis.invalid-limit` / `analysis.limit-too-large`；
- 之前的“结构化 AnalysisSpec 不暴露任意 SQL”约束在兼容 `xlsx.analyze` 路径继续成立；`xlsx.query` 的新路径以只读白名单守卫替代完全禁止 SQL，满足用户要求的 SQL 生成能力同时保持只读与资源边界。

## 7. 验证

- 新增 `tests/analysis-inspect-query.test.mjs`（6 项）：
  - `inspect` 多 Sheet/列语义/预览计数/不触发 profile；
  - `query` 查询级 quality（相关 vs 无关、skippedRows、coercedRows、complete、limit 截断、GROUPING SETS、批量 queries、L3 缓存）；
  - 只读 SQL 守卫（DML/多语句/PRAGMA/文件表函数/缺失表列错误映射）；
  - 多文件 `sources` 一次 inspect + SQL JOIN；
  - `diagnose` 只定位指定列异常；
  - 表头行不产生假 `typeMismatch` 告警（`needsDiagnose=false`）。
- 全量测试与 `verify` 通过；技能 7 目录、10 条命令、路由评测保持不变（命令拆分/渐进技能测试同步扩展）。
