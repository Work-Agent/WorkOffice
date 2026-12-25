---
name: xlsx-recovery
description: xlsx（含 inspect/query/diagnose）异常恢复策略（L3）：错误码诊断、重试与降级决策，覆盖 command.stale/timeout/too-large/unsupported/page-unavailable/not-found、analysis.* 分析语义错误、engine.duckdb-crashed/timeout、页面 live 回退、CSV 限制与公式缓存 warnings。执行中遇到错误、截断/降级或不确定是否该重试时加载。
---

# xlsx 异常恢复策略

> 命令参数与返回字段见对应的 L2 技能（`xlsx-read` / `xlsx-write` / `xlsx-analysis`），大表策略见 `xlsx-large-data`。
> 本技能只回答：**看到这个错误/降级时，下一步该做什么、能不能重试、要不要问用户。**

## 1. 总原则

1. **先看错误码和载荷**：`code`、`message`、`data.truncated`、`data.coverage`、`warnings`；
2. **不要盲目重试同一请求**：先判断是参数/口径问题、令牌过期、规模超限还是运行时崩溃；
3. **保留用户口径**：重读、缩小范围或修改 spec 时不要悄悄改变筛选/单位/分组；
4. **降级必须声明**：磁盘回退、采样、截断、跳过错误值都要在回复中写明；
5. 不因错误去用 `write`/`edit` 改 `.xlsx`，也不要在错误后编造命令名。

## 2. 命令层错误

| 错误码 | 含义 | 处置 |
| --- | --- | --- |
| `command.invalid` | 参数/spec/cursor/op 非法 | 读 message 修正参数；不要原样重试 |
| `command.not-found` | 文件/工作表/关系/资源不存在 | 先用 `xlsx.inspect` 或 `xlsx.read context/sheets` 核对名称/relation；不猜 |
| `command.stale` / `command.stale-index` | hash/cursor/docRev/structureEpoch 过期或文件变化 | 重新读取拿新令牌/cursor；修正请求后再执行，不重放旧写批 |
| `command.unsupported` | 当前通道/格式/区域不支持 | 页面 live 不支持已自动回退磁盘（检查 `live:'disk-fallback'`）；CSV 写格式/对象改另存 `.xlsx`；非平表 JOIN 需 flat 源；不要重复同一不支持调用 |
| `command.too-large` | 超过文件/格数/结果/exact 预算 | 缩小 `range`/列/行、改用分页/聚合抽样；或查看 `xlsx-large-data` 限额；分析可先 `schema` 再只读需要的列 |
| `command.timeout` | 页面/引擎请求超时 | 缩小范围或分批；单线程 wasm/DuckDB 超时会终止 worker；大表先预热/分页 |
| `command.page-unavailable` | 需要页面的 op 但文件未打开/页面失联 | 让用户打开文件/页面，或改用无页面可执行的 op；`objects` 不能绕过 |
| `lease.missing` / `lease.busy` | 页面租约缺失/被另一页面持有 | 重开目标页面，不要并发开两份编辑 |
| `command.password-required` | 加密工作簿 | 口令只能页面输入；之后只读，不尝试写盘 |
| `analysis.unit-unknown` | 数值列单位/口径未确认 | 用 `spec.overrides.columns` 提供 `unit` 或 `aggregatable:true`；或向用户确认；不要静默换算 |
| `analysis.not-numeric` / `analysis.not-aggregatable` | 列类型/角色不能做 sum/avg/median | 换数值列、改 op（count/min/max）或修正 overrides |
| `analysis.invalid-pivot` / `analysis.empty-pivot` / `analysis.pivot-max-columns` | pivot 参数/列值/列数问题 | 检查 measures alias、列维度、maxColumns；见 `xlsx-analysis-advanced` |
| `analysis.unknown-region` / `analysis.unknown-view` / `analysis.joins-require-flat-source` | 区域/视图/非平表源问题 | 重读 `schema.regions`；JOIN 源必须是 flat；见 `xlsx-analysis-advanced` |
| `engine.unavailable` | wasm/分析引擎不可用或资产缺失 | 检查插件构建资产；提示环境故障，不要编造数据 |
| `engine.timeout` | wasm/DuckDB 计算超时 | 缩小数据量/筛选；大表降低 exact/limit；重试一次前先缩规模 |
| `engine.duckdb-crashed` / `engine.worker-crashed` / `engine.duckdb-query-failed` / `engine.duckdb-insert-failed` | 分析 worker 崩溃或查询失败 | 服务层对 `engine.duckdb-crashed` 会自动重建并重试一次；仍失败则缩小范围/减少源，报告错误码；不要连续重试大查询 |
| `export.*` / `xrb1.*` | XRB1 导出协议异常 | 重试一次；持续失败报告错误码与文件规模现场 |

## 3. 页面 live 回退与数据完整性

出现以下信号时说明用了降级结果，必须在最终回复说明：

- `live-edits-not-included` / `live=disk-fallback` / `live:'disk-fallback'`：结果基于磁盘已保存版本，未包含页面未保存修改；页面不支持、快照超限（>20,000 格）、懒加载范围不足、跨文件 sources 或多 Sheet 未指定 sheet 时触发；如用户要看最新改动，提示先保存或缩小页面范围；
- `truncated=true` / `complete=false` / `nextCursor`：结果未读完，按 cursor 续读或缩小范围；**不能声称全部/完整**；
- `coverage.kind='sampled'` + `profile.sampled:<n>/<total>`：画像基于样本；需要精确时 `spec.exact:true`（受行数预算约束）或缩小范围；
- `coverage.kind='partial'` / `complete:false`：行数覆盖不完整，检查源文件/导出限制；
- `value.cached-formula:*` / `value.formula-uncached:*`：公式值来自文件缓存/无缓存；说明未重算；
- `value.skipped-error:*` / `value.skipped-type-mismatch:*`：聚合跳过了错误/类型不匹配值；报告跳过数量；
- `structure.unit-unknown:*` / `structure.duplicate-header:*`：结构存疑；必要时 `schema` 确认 overrides。

## 4. 重试与询问策略

- **可自动重试一次**：`engine.duckdb-crashed`（服务层已自动）、瞬时导出协议错误、网络/未就绪类短暂错误；重试前不要改变用户口径；
- **不可原样重试**：`command.stale`、`command.invalid`、`command.unsupported`、`analysis.*` 语义错误、`command.too-large`（必须改参数/规模）；
- **问用户**：只在口径/区域/单位确认会改变结果，或“读完/精确算”会显著改变耗时/预算时问；一次最多一张卡；
- 用户跳过或委托时采用主技能默认值并说明；不要编造用户没选的答案。


### 只读 SQL 分析错误（xlsx.inspect / xlsx.query / xlsx.diagnose）

| 错误码 | 含义 / 处置 |
| --- | --- |
| `analysis.invalid-sql` | SQL 非 SELECT/WITH、多语句、含 DDL/DML/ATTACH/COPY/PRAGMA/SET/外部文件表函数或语法保护失败；改写只读单条 SQL |
| `analysis.unit-unknown` / `analysis.not-aggregatable` / `analysis.not-numeric` | 查询与聚合共用语义门禁：数值聚合列单位未确认/不可聚合/非数值被阻断；通过 `overrides.columns` 提供 `unit` 或 `aggregatable:true` 确认后重试（结果会记录 `semantics.appliedOverrides/confirmations`） |
| `analysis.query-failed` | DuckDB 绑定/执行 SQL 失败（表/列名错误、类型不匹配等）；按 `inspect` 的 relation 与列 id（c*）修正，必要时先用 `schema`/`inspect` 核对 |
| `analysis.query-requires-flat-source` | 查询数据源不是 flat 区域；改用 flat 区域或 `xlsx.analyze` 的规范化视图 |
| `analysis.too-large` / `analysis.limit-too-large` | 结果超过行/字节/limit 预算；缩小结果集或分页/拆查询 |
| `analysis.batch-too-many-queries` | 批量 `queries` 条数超过 `xlsx.limits.analysisBatchMaxQueries`（默认 20）；拆成多批或合并到 GROUPING SETS / 单条 SQL |
| `analysis.batch-budget-exceeded` | 批量总行预算超过 `analysisBatchMaxTotalRows`（整体拒绝），或批量共享字节预算耗尽（该条失败隔离）；减小各条 limit/结果列或分页后重试 |
| `analysis.batch-query-failed:<name>:<code>` | 批量中某条运行时失败被隔离（其他条仍成功）；按 `results[].error` 修复该条后重试，`complete=false`/`partial=true` |
| `diagnose.anomaly-index-truncated:*` / `profile.anomaly-samples-truncated:*` | 异常计数仍完整（`quality.skippedRows`/`needsDiagnose` 可信），但结构化定位样例受内存预算截断（`diagnostics.complete=false`）；需在报告中说明定位样例不完整，可提高 `xlsx.limits.analysisAnomaly*Index*` 预算后重试 |
| `quality.unrelatedWarnings` | 不是错误：与当前 SQL 无关的列/表质量提示；不要因此反复 profile/range；只有 `quality.needsDiagnose=true` 才对 `affectedIssues[].column` 调一次 `xlsx.diagnose` |

## 提问建议

- 沿用 `xlsx` 主技能与 `xlsx-analysis` 的提问规则；恢复策略不新增无意义的“要不要重试”提问。
- 只有修复口径（单位/区域/汇总行）或继续读完/精确算会影响结果时才问；用户已给出的参数不要重复问。
