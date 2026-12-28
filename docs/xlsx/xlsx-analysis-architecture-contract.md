# XLSX 分析架构边界与接口契约（冻结稿）

状态：**冻结 v1（2026-12-25）；实施进展：T1/T2/T3/T4/T1.5/T5/T6/T7 全部完成**  
适用范围：`@workstudio/plugin-xlsx` 分析能力（`inspect / query / diagnose / analyze`）。  
本文件冻结**职责边界、接口契约、统一结果协议与实施拆分**；在任务实施前不改动命令、SQL 执行器与 Relation 物化层。若与 `docs/xlsx/xlsx-analysis-inspect-query-design.md` 的实现细节冲突，以本契约为准并回写设计文档。

---

## 1. 总原则

```text
一套数据分析内核
  ├── Schema 检测
  ├── Relation Provider（XLSX/CSV → Relation）
  ├── Semantic Validator（统一语义/口径校验）
  ├── Query Service（统一 SQL 执行）
  ├── Result Processor（统一结果/覆盖度/质量协议）
  ├── Diagnostic Service（按需异常定位）
  └── Unified Cache（L1/L2/L3）

两种分析表达方式
  ├── SQL            → xlsx.query
  └── AnalysisSpec   → xlsx.analyze aggregate（编译为 SQL）

三种工作流程
  ├── 结构理解       → xlsx.inspect
  ├── 数据分析       → xlsx.query / xlsx.analyze aggregate
  └── 异常诊断       → xlsx.diagnose（按需，不默认执行）
```

- `xlsx.analyze` 不废弃：保留 `schema / profile / aggregate` 的结构化、高级与兼容能力；
- `inspect / query / diagnose` 是 Agent 常规快速路径；
- 两套入口**不得演化成两套执行引擎**：物化、语义校验、DuckDB 执行、结果处理、缓存必须单一实现。

### 1.1 责任主体矩阵

| 层 / 模块 | 责任主体 | 负责 | 不负责 |
| --- | --- | --- | --- |
| Excel 语义与导出 | `xlsx-engine WASM` / CSV 基线 / `export-relation` / `xrb1` | XLSX/CSV 解析、工作表/区域/表头/汇总行、公式缓存、错误与 side record、原始坐标/行号、稳定 `Relation` | 用户意图、SQL 生成、口径确认、查询级告警归属 |
| Schema / Relation | `schema.ts` / `relation.ts` / `analyzer.ts`（materialize） | Schema 检测、列类型/角色/单位、`Relation` 构建、统一异常索引（待 T5） | 执行 SQL、选择分析口径、返回结果协议 |
| Semantic Validator | `semantic-validator.ts`（待 T4，从 `analyze aggregate` 语义校验抽出） | 按统一规则校验列类型、单位、可聚合性、聚合操作；返回阻断错误或告警与确认记录 | DuckDB 执行、SQL 语法守卫、异常定位 |
| Query Service | `query-service.ts`（待 T2，统一 `query` 与 `aggregate` 执行） | SQL 预检/绑定/执行、资源边界、依赖提取接入、DuckDB worker 生命周期 | Excel 语义、Schema 识别、单位口径判定 |
| Result Processor | `result-processor.ts`（待 T2） | 统一组装 `success/complete/coverage/execution/dependencies/quality/data` | 解析数据、执行 SQL、二次扫描数据 |
| Diagnostic Service | `diagnose`（服务层 + Relation 异常索引） | 读取 `Relation` 异常索引，按查询依赖列/指定列返回 locator 与影响说明；不重扫数据 | 全表画像、SQL 聚合、单位校验 |
| 命令适配层 | `commands/analysis-tools.ts`、`commands/read.ts`、`index.ts` | 参数解析、命令目录、页面租约回退标记、统一返回包装 | 业务规则、SQL 解析、质量推导 |
| Agent | 模型 + 技能 | 理解需求、必要时确认口径、选择入口/relation/列、生成 SQL 或 `AnalysisSpec`、依据 `quality.needsDiagnose` 决定是否 diagnose、汇报 | 充当解析器/质量扫描器/SQL 调度器；追查 `unrelatedWarnings` |
| 技能策略层 | `skills/xlsx*` | 强制快速路径、停止规则、错误处置、渐进式加载 | 提供计算能力 |

---

## 2. 冻结的命令职责边界

### 2.1 `xlsx.inspect`

**定位**：让 Agent 知道数据是什么，不负责证明所有数据都没有问题。

冻结契约：

- 一次返回所选范围内全部 Sheet/关系（多文件通过 `sources` 一次提交）；
- 只复用解析阶段已有元数据 + 有界预览（默认 100 行）做 Schema 检测与预览质量计数；
- **不得**为返回完整信息重新扫描整表；**不得**计算/返回全表 `distinct/min/max/topValues` 画像；
- **不得**因为支持多文件就默认物化全部文件；`sources` 仅做结构/预览检查，查询时再按 SQL 实际引用物化；
- 预览质量必须显式标记 `preview: { rows, complete, basis: 'preview'|'full' }`，列计数带 `countsPreviewOnly`（未覆盖全表时）；
- 完整数据异常以 `query.quality` / `diagnose` 为准；`inspect` 不产生阻断性数据质量结论；
- 页面有租约时走磁盘，明确 `live: 'disk-fallback'` + `live-edits-not-included`。
- **T1.5 实施记录**：CSV inspect 使用 `csvInspectPreview` 只扫描文本行列并保留前 100 行，不生成 XLSX 基线、不打开 wasm 会话；XLSX inspect 仍走有界预览导出；多源 query 在 token 过滤后才解析/物化对应 source（未引用坏源不触碰）；结果标注 `preview.rows/complete/basis` 与 `countsPreviewOnly`。

### 2.2 `xlsx.query`

**定位**：Agent 用只读 SQL 做分析的主入口；表达方式是 SQL，执行底座是统一 Query Service。

冻结契约：

- 输入 `{ ref, sql | queries?, limit?, sources?, overrides? }`；
- 只读单语句（`SELECT` / `WITH`）；支持多表 JOIN、CTE、子查询、`GROUPING SETS`、表达式/窗口函数；
- 安全边界按 §3 执行；
- 语义校验按 §4 执行：**query 不得绕过统一 Semantic Validator**；
- 所有关系来自本次请求注册的 Relation（`sources` / 主工作簿按需关系）；不得访问未注册表、系统表或外部文件/网络；
- 结果由统一 Result Processor 输出 §5 协议；`quality` 基于查询**全部实际依赖列**（度量、过滤、分组、JOIN、HAVING、ORDER BY、CTE/子查询/表达式），不只聚合列；
- 页面有租约时当前阶段仍磁盘执行并明确标记；页面 live 统一物化列为 P2，不阻塞 P0。

### 2.3 `xlsx.diagnose`

**定位**：只回答“当前查询相关列（或用户指定列）异常具体在哪里”。

冻结契约：

- 输入 `{ ref, sheet?, range?, cols?, issue?, limit? }`；
- 只读取 `Relation` 的统一异常索引（§6），**不得重新扫描/重新识别类型**；
- 返回异常列表：`relation/column/name/row(1-based)/rowIndex(0-based)/address/value/actualType/expectedType/coercible/disposition/locator`；
- 不计算整列分布/画像；不执行 SQL 聚合；
- 未被 `quality` 标记为相关、用户也未指定的列，不默认诊断；
- 输出计数、截断信息与覆盖度。

### 2.4 `xlsx.analyze`（兼容 / 高级入口）

冻结契约：

- `schema`：完整 `DetectedSchema` 契约与多区域/view 模型；与 `inspect` 共用同一 Schema 检测核心；
- `profile`：整列画像/采样/exact/错误样例；与 `diagnose` 共用同一 Relation 异常索引，不使用独立类型识别；
- `aggregate`：结构化 `AnalysisSpec` 经编译器生成 SQL，再走统一 Query Service 与 Result Processor；保留 pivot/caseWhen/日期分桶/多区域规范化视图/JOIN/sources/overrides；
- 语义校验不得独立实现第二套：与 `query` 共用 Semantic Validator（§4）；
- 保留旧 `xlsx.read --what schema/profile/aggregate` 转发兼容；
- 不新增与 SQL 临时查询重复的第三套聚合入口；新增分析能力默认加在统一内核/Query Service 上。

---

## 3. SQL 安全与资源隔离契约（P0，T1）

安全不能只依赖关键词黑名单；冻结为四层门禁：

1. **AST 解析 + 语法白名单**
   - 只接受单条 `SELECT` / `WITH ... SELECT` 语句；
   - 禁止多语句、DDL/DML、`COPY`、`ATTACH/DETACH`、`PRAGMA`、`SET`、`INSTALL/LOAD`、事务控制、`EXPLAIN/SHOW/DESCRIBE` 等；
   - 禁止文件/网络/扩展/系统表函数（`read_csv*`、`read_parquet`、`read_json*`、`glob`、`httpfs`、`sqlite_scan`、`duckdb_*` 等）；
   - 解析失败/不支持语法 fail closed。
   - 实施时选择纯 JS SQL AST 解析器（PoC 评估许可证、SQL 覆盖与包体积后再定，不引入 native sidecar），并将 AST 适配器封装在独立模块。
2. **对象白名单**
   - AST 解析出的表引用/CTE/子查询只能绑定本次请求注册的 Relation 名；系统表、未注册表、跨库引用直接拒绝；
   - 禁止 `SELECT ... INTO` 等写表变体。
3. **DuckDB 环境隔离**
   - 独立 worker + `:memory:` + `enable_external_access=false`；
   - 禁止扩展自动加载/网络/文件访问；
   - 只注册本次请求 Relation，不共享跨请求表空间。
4. **资源上限**
   - 执行超时（worker 终止策略沿用）；
   - 设置/验证 DuckDB memory limit 与单请求预算；
   - 结果行数上限（`analysisMaxResultRows`，可调小）、字节上限（`analysisMaxResultBytes`）、有界包裹查询；
   - 批量 `queries` 限制条数与总预算；
   - 错误映射统一：`analysis.invalid-sql` / `analysis.query-failed` / `analysis.query-requires-flat-source` / `analysis.limit-too-large` / `engine.timeout` 等。

验收：攻击性 SQL 语料集（嵌套/CTE/特殊函数/多语句/注释混淆/字符串/标识符/文件函数/系统表/扩展加载尝试）全部被结构化拒绝；合法复杂 SELECT/CTE/GROUPING SETS 通过。

### 3.1 T1 实施记录（已完成，commit `5f3f495`）

- PoC 结论：`pgsql-ast-parser` 与 `node-sql-parser` 均无法解析 DuckDB 实际语料中的 `GROUPING SETS` / `TRY_CAST` / `QUALIFY` / `GROUP BY ALL`，因此未引入第三方依赖，改为实现只读 `SELECT/WITH` 的轻量 AST 解析器（`sql-ast.ts`）；
- 交付三个独立能力：`parseSql(sql) → AST`、`validateSqlAst(parsed) → 语法/操作白名单`、`resolveSqlAst(ast, registeredRelations) → 基础表/列绑定`；
- 服务层执行前调用 `resolveSqlAst` 强制关系白名单；表函数全部拒绝；危险函数按名称/前缀（`read_*`、`*_scan`、`duckdb_*`、`pragma_*`、`getenv`、`set_config` 等，含 schema 限定调用）拒绝；
- DuckDB 分析引擎新增默认内存上限 `analysisMemoryLimitMb=512`（`SET memory_limit`）；超时/行/字节限制沿用；
- 当前不支持 `PIVOT/UNPIVOT` 表语法（明确 `analysis.invalid-sql`，需改写为条件聚合/GROUP BY）。

---

## 4. 统一语义校验契约（P1，T4；规则先冻结）

**语义校验独立于 SQL 表达方式**：`query` 与 `aggregate` 都必须经过同一个 Semantic Validator。

```text
SQL ─────────┐
             ├─→ Semantic Validator ─→ 通过 → Query Service → DuckDB
AnalysisSpec ┘                       └→ 阻断/需确认 → 错误或确认流程
```

冻结规则（与现有 `aggregate` 行为对齐，扩大到 SQL 路径）：

| 场景 | 规则 |
| --- | --- |
| 列类型/单位明确 | 允许；记录已应用 overrides/确认 |
| `sum/avg/median` 等数值聚合遇到 `unitUnknown=true` | 默认**阻断** `analysis.unit-unknown`；仅在本次请求/会话 `overrides` 明确提供 `unit` 或 `aggregatable:true`（记录确认信息）后放行 |
| `aggregatable=false` 的列用于 `sum/avg/median` | 阻断 `analysis.not-aggregatable`；需确认 override |
| 非数值列用于 `sum/avg/median` | 阻断 `analysis.not-numeric` |
| `count/countDistinct/min/max` | 允许非数值；仍需有效列引用 |
| 非 flat 源用于 JOIN/查询 | 阻断 `analysis.query-requires-flat-source` / `analysis.joins-require-flat-source` |
| 未确认/阻断项 | 不执行 SQL，不返回“成功结果” |

- SQL 通过 AST 识别聚合调用与列引用（含表达式/CTE/子查询）后交给校验器；无法静态判定列来源时按 fail closed 或保守依赖策略处理（见 §5.3）；
- 输出包含 `semantics: { appliedOverrides, confirmations, warnings, blocking }`（可并入统一结果或 data 兼容字段）；
- `aggregate` 与 `query` 对同一列/同一操作必须给出一致结论，纳入交叉测试。

### 4.1 T4 实施记录（已完成，commit `ba0479b`，新快速路径门禁已启用）

- 新增 `semantic-validator.ts`：`validateAggregateColumn` 为 query/aggregate 共享单一规则核心；`validateQuerySemantics` 基于 AST `aggregateCalls` 校验 query；
- query/aggregate 均在执行前强制语义门禁：`unitUnknown` → `analysis.unit-unknown`、`aggregatable:false` → `analysis.not-aggregatable`、非数值 → `analysis.not-numeric`；`COUNT/MIN/MAX` 不按数值度量阻断；
- `overrides.columns` 的 `unit`/`aggregatable:true` 放行并在 `semantics.appliedOverrides/confirmations` 记录；
- 条件聚合（`CASE WHEN`/比较/`IF`）中非 `role=measure` 条件列不按聚合度量误判，数值度量列仍受单位/可聚合门禁；
- 统一语义校验先于 DuckDB `EXPLAIN`/执行运行，错误码不被 DuckDB 类型错误覆盖。

---

## 5. 统一结果协议（冻结，P0，T2/T3）

`query` 和 `analyze aggregate` 的最终结果都由 **Result Processor** 生成同一结构（保留旧字段别名做兼容）：

```json
{
  "success": true,
  "complete": true,
  "coverage": {
    "kind": "exact",
    "scannedRows": 500000,
    "totalRows": 500000,
    "excludedRows": 0,
    "complete": true
  },
  "execution": {
    "engine": "duckdb",
    "durationMs": 1250,
    "scannedRows": 500000,
    "limit": 10000,
    "truncated": false
  },
  "dependencies": {
    "complete": true,
    "byRelation": {
      "orders": ["c4", "c8", "c10"]
    },
    "byRole": {
      "measure": ["orders.c8"],
      "filter": ["orders.c10"],
      "groupBy": ["stores.c2"],
      "join": ["orders.c4", "stores.c0"],
      "having": [],
      "orderBy": ["stores.c2"]
    }
  },
  "semantics": {
    "blocking": false,
    "appliedOverrides": [],
    "confirmations": [],
    "warnings": []
  },
  "quality": {
    "affectedWarnings": [],
    "unrelatedWarnings": [],
    "globalWarnings": [],
    "affectedIssues": [],
    "unrelatedIssues": [],
    "coercedRows": 0,
    "skippedRows": 0,
    "needsDiagnose": false
  },
  "data": {
    "rows": [],
    "columns": []
  },
  "lineage": {}
}
```

### 5.1 字段语义（严格区分，不得混用）

- `success`：执行流程完成并返回数据（不代表数据质量完美）；阻断错误以 CommandError 抛出；
- `complete`：`coverage.complete && !execution.truncated && coverage.kind === 'exact'`（批量查询为全部子查询 complete）；**数据质量 warning 不改变 `complete`**；
- `coverage`：是否覆盖预期数据范围（扫描行/总行/排除行数/是否 exact）；详细排除行数组保留在 `lineage.excludedRows`；
- `execution.truncated`：结果行/字节被结果上限截断，不代表源数据不全；
- `coercedRows`：实际执行路径中发生类型转换的记录数（当前严格类型路径为 0；若后续引入显式 coerce 必须在此统计）；
- `skippedRows`：实际执行路径中因类型不匹配/错误等未参与当前查询计算的记录数（按查询依赖列与关系实际 side record 统计）；
- `needsDiagnose`：当前查询相关列存在实际跳过/错误、建议定位时为 true；`complete=true` 且 `needsDiagnose=false` 时 Agent 必须停止分析；
- `quality.affectedWarnings` / `unrelatedWarnings`：按 `dependencies` 划分；顶层 `warnings` 只含 affected/global，不混入 unrelated；
- `execution.durationMs`：新规范字段；旧 `elapsedMs` 作为兼容别名保留到下一个大版本。
- **T2/T3 实施记录（commits `dfe6d80` / `d344792`）**：
  - 新增 `query-service.ts` / `result-processor.ts`；query 与 aggregate（含 pivot 预检）共用 QueryService 与 Result Processor；
  - 结果统一包含 `resultProtocol/capabilities/dependencies/semantics/quality`；未完成/未知能力显式 `status/complete/reason`，不伪造空数组/0/false；
  - **扫描口径冻结**：`coverage.scannedRows/totalRows` 为数据源范围行数（含 `excludedRows`）；`coverage.excludedRows` 为排除行数；`coverage.effectiveScannedRows/effectiveTotalRows = 范围行 - excludedRows`；DuckDB 实际扫描行数无法准确取得，因此 **不返回** `execution.scannedRows`，`capabilities.scanRows.status='unavailable'` 并说明口径；
  - T3 新增 `sql-dependencies.ts` 基于 AST 作用域解析 CTE/子查询回溯真实 Relation 列，输出 `byRelation` 与 `byRole`（measure/projection/filter/groupBy/join/having/orderBy/window）；`dependencies.complete=false` / `quality.complete=false` 时明确标 partial 与原因，不以空结果掩盖；
  - query 与 aggregate 编译 SQL 共用同一依赖与质量计算；aggregate 的多关系 coverage 统计所有引用 Relation；query 词法依赖路径已从主逻辑移除。

### 5.2 查询依赖分析契约（P0，T3）

- **目标**：覆盖查询实际依赖的**所有列**，而不仅是聚合列；
- **主来源**：SQL AST 解析 + 绑定/作用域解析（FROM/JOIN 别名、CTE、子查询、USING、表达式、HAVING、ORDER BY、窗口函数等）；
- **辅助校验**：DuckDB `EXPLAIN` 绑定预检与计划表集合（用于确认引用关系与合法性；计划位置列 `#0/#2` 不作为可靠列名主映射）；
- **角色分类**：`measure / filter / groupBy / join / having / orderBy`；同一列可出现在多个角色；
- **不完整/无法静态解析**：保守回退为“该引用 relation 的全部列均为依赖”，并设置 `dependencies.complete=false`；宁可在 `affectedWarnings` 多报，不允许漏报；无法确定引用关系时 fail closed。
- **质量计算**：`skippedRows/skippedCells/coercedRows/affectedIssues/affectedWarnings` 只按 `dependencies.byRelation` 统计（排除表头/汇总行），与 `aggregate` 共用同一质量计算器。

验收：包含 JOIN、WHERE、GROUP BY、HAVING、ORDER BY、CTE、子查询、表达式、窗口函数的 SQL 均能列出完整依赖角色；未使用列的告警只进 `unrelatedWarnings`。

---

## 6. Relation 异常索引契约（P1，T5）

当前 `Relation.sideRecords` 保留原始 `kind/flags/columnOrdinal/rowOffset/absoluteRow/aux`（用于血缘/协议），但不足以直接支撑统一定位/转换判断。冻结新增**派生异常索引**（在 Relation 构建时由同一套类型识别结果生成，不修改 XRB1 线协议、不重扫数据）：

```ts
interface RelationAnomaly {
  relation: string
  columnId: string          // c8
  columnName: string        // 实付金额
  kind: 'typeMismatch' | 'error'
  row: number               // 1-based Excel 绝对行
  rowIndex: number          // 0-based 绝对行（兼容迁移）
  address: string           // I117
  expectedType: string      // number / string / date...
  actualType: string        // string / error...
  rawValue: string
  normalizedValue: unknown  // 可转换时的归一化值（不可转换则 null）
  coercible: boolean
  disposition: 'included' | 'skipped' | 'coerced' | 'blocked'
  locator: string
}
```

- `query.quality`、`diagnose`、`profile` 共用该索引与计数，不各自重新识别类型；
- `diagnose` 不重新导出关系：优先读取已构建 Relation/缓存索引；若索引来自缓存需能反序列化或按同一缓存计划重建，禁止全表重新类型推断；
- 表头/汇总行计入原始 `provenance`（血缘）但**不计入**数据质量告警、异常索引与画像计数（已修复）；
- 兼容迁移：`diagnose.issues[].row` 从当前 0-based `absoluteRow` 迁移为 1-based `row`，同时提供 `rowIndex`；测试与技能同步。
- **T5 内存预算实施约束（已完成，commit `3e6a88a`）**：
  - 异常计数永远完整保存（不因预算丢弃计数；`skippedRows/needsDiagnose` 仍须准确）；
  - 结构化样例索引设内存预算（条数上限 + 估算字节上限 + `rawValue` 最大长度截断 + `normalizedValue` 仅保存必要可归一化结果 + 异常样例返回 limit）；
  - 预算不足时显式返回 `diagnosticsComplete=false` / `truncated=true` / `omittedCount` 与原因，不得静默丢弃或伪装完整。
- **T7 实施记录（commit `4eb739c`）**：
  `xlsx.inspect / xlsx.query / xlsx.diagnose` 在页面租约下优先请求页面 liveSnapshot，
  经 `buildLiveRelation` 物化为与磁盘相同的 `Relation`（含统一 `anomalyIndex`），再走同一 `QueryService` / `executeReadOnlyQueries` / `ResultProcessor` / `buildQueryQuality` / `validateQuerySemantics`；
  结果 `source:'page'`/`live:'page'` 并带 `docRev`/`structureEpoch` 与页面 hash，未保存修改参与 SQL；
  页面不支持/懒加载范围不足/快照超 20,000 格/跨文件 sources/多 Sheet 未指定 sheet/关系不在快照内/非 flat 时，自动回退磁盘并带 `live-edits-not-included`（`live:'disk-fallback'`）；
  `test/analysis-page-live-query.test.mjs` 覆盖 live SQL/inspect/diagnose/batch、令牌与回退 warning。
- **T6 实施记录（commit `63c5f6f`）**：
  批量 `queries` 顶层返回 `resultProtocol/success/complete/partial/results/summary/budget/capabilities/warnings`，每条子结果保持统一协议；
  limits 新增 `analysisBatchMaxQueries`（20）/ `analysisBatchMaxTotalRows`（100,000）/ `analysisBatchMaxTotalBytes`（16MB）；
  请求级 SQL AST 安全、limit 与总行预算校验整体拒绝（`analysis.invalid-sql` / `analysis.batch-too-many-queries` / `analysis.batch-budget-exceeded`），
  运行时子查询错误按条隔离（`success=false` + `error` + `analysis.batch-query-failed:<name>:<code>`，顶层 `partial=true`）；
  子查询按 SQL+limit+关系指纹复用 L3 查询缓存（含 batch↔single 跨入口），共享字节预算造成的截断不写缓存；
  `execution.resultBytes` 暴露实际结果字节；`test/analysis-batch-cache.test.mjs` 覆盖协议/预算/失败隔离/缓存/GROUPING SETS。
- **T5 实施记录**：`Relation` 新增 `anomalyIndex { items, countsByColumn, totalCount, storedCount, omittedCount, truncated, diagnosticsComplete, memoryBytes, budget, reason? }`；
  `RelationAnomaly` 提供 `row(1-based)/rowIndex(0-based)/address/expectedType/actualType/rawValue/rawValueTruncated/normalizedValue/coercible/disposition/locator`；
  `query.quality`/`diagnose`/`profile` 共用该索引；预算参数来自 `xlsx.limits.analysisAnomalyIndexMaxItems / analysisAnomalyIndexMaxBytes / analysisAnomalyRawValueMaxChars`；
  预算不足时告警 `diagnose.anomaly-index-truncated:*` / `profile.anomaly-samples-truncated:*`，但计数与 `skippedRows`/`needsDiagnose` 仍精确。

---

## 7. 执行底座与缓存契约

- **统一 Query Service**（T2）：
  ```text
  query SQL ─┐
             ├─→ Semantic Validator → Query Service → DuckDB → Result Processor
  aggregate ─┘  (AnalysisSpec → SQL Compiler)
  ```
- `query` 与 `aggregate` 的 SQL 都通过同一个 `execute(plan)` 接口执行；`aggregate` 不再自行拼装执行/结果/质量逻辑；
- Relation Provider 统一负责：按内容哈希 + Range/Sheet/Overrides/列裁剪计划物化、L2 复用、按需注册表；
- **实施状态**：T2 QueryService/ResultProcessor、T3 依赖/质量、T4 语义门禁、T6 批处理/缓存预算、T7 页面 live 统一物化均已落地；全部任务完成。
- 缓存统一归 Analysis Service：
  - L1 结构缓存（DetectedSchema + preview 元数据）；
  - L2 Relation 缓存（按计划/列裁剪/内容哈希）；
  - L3 结果缓存（按关系指纹 + SQL/spec + 参数 + 引擎版本）；
  - CSV 物化基线缓存（`analysis-cache/csv-baseline/`，按内容 hash 持久化，最多 4 份 / 128MB；`clearAnalysisCache` 一并清理）；
  - wasm 会话键与 CSV 基线内存缓存按规范化绝对路径/编码 URL 对齐，避免同一 CSV 不同 `file://` 写法重复 open/物化；
  - 缓存是派生层，损坏/失效自动重算，不影响正确性；
- 批处理（P1，T6，已实施）：`queries` / `GROUPING SETS` 复用已注册关系；关系注册顺序与失败边界可观测；批量结果每个子查询均含统一结果协议；顶层 `summary/budget/capabilities` 可审计；请求级安全/预算失败整体拒绝，运行时子查询失败按条隔离；
- 页面 live（P2，T7，已实施）：live snapshot 经 `buildLiveRelation` 物化为同一 `Relation`，inspect/query/diagnose 复用同一 Query Service/Result Processor/质量/语义逻辑；页面回退（unsupported/懒加载/超限/跨文件/多 Sheet/非 flat）显式带 `live-edits-not-included`。

---

## 8. 现状与契约差距（供拆分任务）

| 契约项 | 当前状态 | 差距 |
| --- | --- | --- |
| inspect 职责 | ✅ T1.5 完成：XLSX/CSV inspect 只做有界预览（100 行）；CSV 走 `csvInspectPreview` 不生成 XLSX 基线/不打开 wasm 会话；多源 query 只物化 SQL 引用源 | 无（大 CSV 行/列统计仍顺序扫描文本，后续可复用缓存元数据） |
| SQL 安全 | ✅ T1 完成：AST parse/validate/resolve + 关系白名单 + 危险函数/表函数拒绝 + memory_limit 512MB + 有界查询 | PIVOT/UNPIVOT 语法暂不支持（明确错误） |
| 统一 Query Service / Result Processor | ✅ T2 完成：query/aggregate 共用 QueryService 与 ResultProcessor；统一协议与能力状态 | 无（T5 异常索引接入后可统一异常对象） |
| 依赖分析 | ✅ T3 完成：AST 作用域/CTE/子查询回溯真实 Relation + 多角色 byRole + 同形质量计算；query/aggregate 共用 | 递归 CTE 列来源保守 partial；复杂表达式条件列按条件语义处理 |
| 语义校验 | ✅ T4 完成：共享 Semantic Validator；query/aggregate 同规则阻断；条件聚合不误判；overrides 确认记录 | 无 |
| Relation 异常索引 | ✅ T5 完成：`RelationAnomaly` 统一索引 + 内存预算 + 诊断不完整报告；`row` 1-based、`rowIndex` 0-based；query/diagnose/profile 复用 | 无（异常样例超预算时明确 `diagnosticsComplete=false`，计数仍完整） |
| 统一结果协议 | ✅ T2/T3 完成：query/aggregate 同形协议；覆盖度/质量/语义/能力状态一致 | 无 |
| 批处理/缓存复用 | ✅ T6 完成：批量顶层统一协议 + summary/budget；条数/总行/总字节预算；运行时失败按条隔离；子查询 L3 缓存跨 batch↔single 复用；GROUPING SETS 验收 | 无（共享字节预算导致的截断不写缓存） |
| 页面 live | ✅ T7 完成：inspect/query/diagnose 在页面租约下将 liveSnapshot 物化为同一 Relation 并走 QueryService/ResultProcessor；schema/profile/aggregate/range 既有 live 能力保留 | 无（页面不支持/超限/跨文件/多 Sheet/非 flat 明确回退磁盘并带 warning） |

---

## 9. 独立实施任务拆分（每个任务独立可复审/可回滚）

> 约束：不同时修改命令层、SQL 执行器与 Relation 物化层；每个任务单独通过类型检查、单测、verify 与回归门禁。

### T0（本任务）冻结架构边界与接口契约
- 交付：本契约文档；
- 验收：边界/职责/结果协议/差距/任务拆分评审通过；不修改运行时代码。

### T1（P0）SQL AST 安全与资源隔离 —— ✅ 已完成（`5f3f495`）
- 范围：独立 `sql-query` 模块（AST adapter + 白名单）+ DuckDB 资源限制接入；不改 Relation/命令语义；
- 验收：恶意 SQL 语料全部拒绝；合法复杂 SELECT 通过；超时/内存/行/字节上限测试；`verify` + 全量测试。

### T1.5（P0/P1）inspect 有界性与多源惰性 —— ✅ 已完成（`cd5ce76`）
- 范围：inspect/预览元数据复用；确保多源 inspect 不物化全表；不强改 Relation 物化；
- 验收：大表 inspect 不触发全表 profile/物化；`countsPreviewOnly/preview.complete` 契约测试；多源只预览不预物化。

### T2（P0）统一 Query Service 与 Result Processor —— ✅ 已完成（`dfe6d80`）
- 范围：抽取统一执行/结果处理接口，`query` 与 `aggregate` 同时适配；不新增命令；
- 验收：两入口同协议字段一致（`complete/coverage/execution/dependencies/quality`）；现有行为/测试兼容；统一缓存/预算复用测试。

### T3（P0）SQL 依赖与查询级质量 —— ✅ 已完成（`d344792`）
- 范围：AST 作用域/角色分类 + 绑定/EXPLAIN 辅助；接入 Result Processor 质量计算；
- 验收：JOIN/WHERE/GROUP BY/HAVING/ORDER BY/CTE/子查询/表达式/窗口函数依赖全覆盖；无关列不进入 affected；保守回退测试。

### T4（P1）统一 Semantic Validator —— ✅ 已完成（`ba0479b`，已作为 query 快速路径门禁）
- 范围：抽出共享语义校验器，query/aggregate 同时接入；支持 overrides/确认记录；
- 验收：同列同操作两入口结论一致；单位未知/不可聚合/非数值阻断矩阵测试；确认后放行并记录 `semantics`。

### T5（P1）Relation 异常索引与 diagnose/profile 复用 —— ✅ 已完成（`3e6a88a`）
- 范围：Relation 构建派生 `RelationAnomaly` 索引；query/diagnose/profile 共用；不重扫；迁移 1-based row + rowIndex；
- 验收：异常地址/值/类型/coercible/disposition/计数一致；表头/汇总行不计入数据质量；diagnose 不触发重新物化/全表 profile。

### T6（P1）聚合批处理与缓存复用 —— ✅ 已完成（`63c5f6f`）
- 范围：`queries` 批量预算/失败隔离/统一结果；GROUPING SETS/缓存命中验收；
- 验收：多分组一次扫描/复用关系；截断/预算/失败边界清晰；性能基线对比。

### T7（P2）页面 live 数据统一物化 —— ✅ 已完成（`4eb739c`）
- 范围：live snapshot → Relation → Query Service/Result Processor；页面租约回退规则；
- 验收：未保存修改参与 SQL 且令牌语义一致；超限/跨文件回退带明确 warning。

---

## 10. 已确认决策与实施结果

1. **SQL AST 解析器**：`pgsql-ast-parser` / `node-sql-parser` PoC 不满足 DuckDB 真实方言；已采用自研只读 AST 解析器，无新增依赖（T1）。
2. **query 语义阻断默认值**：已按与 aggregate 对齐执行：`unitUnknown` 的数值聚合默认阻断，overrides/确认放行并记录（T4）。
3. **`row` 字段迁移**：T5 实施时以 1-based `row` + 0-based `rowIndex` 为准，同步测试与技能。

---

## 11. 冻结后的实施纪律

- 先完成 T1/T2/T3/T4/T5 的内核收敛，再考虑新增 Agent 命令或页面 live；
- 任何新分析能力必须指定属于 SQL 表达、AnalysisSpec 表达还是内核能力，不允许再复制第二份 Schema/Relation/语义校验/质量统计；
- 每项任务必须有独立回归测试与回滚边界；禁止把命令、SQL 执行器、Relation 物化混在一个大提交里。
