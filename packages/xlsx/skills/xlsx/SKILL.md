---
name: xlsx
description: 处理单个 Excel 工作簿的读取、写入、数据分析、大文件与恢复；按任务读取 references 下的任务知识。适用于 .xlsx/.xlsm/.xltx/.csv/.tsv；禁止用 write/edit 改表格，PDF/Word/PPT 不在本技能范围。
version: 2.0.0
tags:
  - xlsx
  - spreadsheet
  - data-analysis
capabilities: [xlsx.guide, xlsx.read, xlsx.inspect, xlsx.query, xlsx.diagnose, xlsx.analyze, xlsx.locate, xlsx.create, xlsx.apply]
---

# Excel 工作簿处理

## 何时使用 / 何时不用

- 使用：读取、修改、新建或分析单个 Excel 工作簿；多阶段任务（如读取 → 分析 → 写新工作簿）统一由本技能组织；大文件、截断、降级或错误恢复也由本技能路由到对应参考。
- 不使用：PDF、Word、PowerPoint 等非电子表格文档；目录批量转换或跨文件写入；用户已给出完整命令参数且无需判断的机械调用。
- 禁止用 `write` / `edit` 修改 `.xlsx`；所有写入走 `xlsx.create` 或 `xlsx.apply`。

## 工作流

1. 识别文件 ref 与用户目标，判断是否为大文件或多阶段任务，并按「任务路由」读取当前阶段所需参考；复杂任务可组合多份参考，不一次加载全部。
2. 按参考中的工作流与命令选择执行；先 `ws --help xlsx` 核对命令，不猜未知命令或参数。
3. 分析走硬规则链路：`xlsx.inspect` → 必要时确认口径 → 只读 SQL `xlsx.query` → 检查 `data.quality`（`affectedWarnings` / `needsDiagnose`）→ 仅按需 `xlsx.diagnose`；`unrelatedWarnings` 不追查。
4. 写前先 `xlsx.guide` 查 op，取基线令牌后提交 `xlsx.apply`；新建用 `xlsx.create`；完成后复读/检查回执并如实汇报降级、采样或截断。

## 任务路由

| 任务 | 读取资源 |
| --- | --- |
| 查看工作表/单元格/结构/公式/格式/版式，查找与 `xlsx.locate`；修改变更/新建/排序/写报告 | `references/read-write.md` |
| SQL 查询、汇总、分组、画像、异常排查、结构化 `xlsx.analyze` | `references/analysis.md` |
| 跨文件 JOIN、pivot、日期分桶、多区域非平表、复杂 spec | `references/analysis.md` + `references/analysis-advanced.md` |
| 大文件、百万行/千万格、分页 `range`、采样/exact、缓存与超时 | `references/analysis.md` + `references/large-data.md` |
| 文件损坏、结构异常、错误码、页面不可用、降级与重试决策 | `references/recovery.md` |

- 常规分析禁止用 `range` 抽样估算全量；`xlsx.analyze` 的 `schema/profile/aggregate` 是兼容/高级路径，非必要不优先；多文件只读分析用 `xlsx.inspect` / `xlsx.query` 的 `sources`（或 `xlsx.analyze` 的 `sources[].ref` + `joins`），写入只落当前 `ref`。

## 命令选择

- 先 `ws --help xlsx` 核对；未列出的命令不要猜；只按任务目标选命令。
- 读取/定位：`ws xlsx/xlsx read <ref> --what <what>`、`ws xlsx/xlsx locate <ref> --locator <locator>`；写入：`ws xlsx/xlsx guide <ref>` → `ws xlsx/xlsx apply <ref> --commands '[...]'`；新建用 `ws xlsx/xlsx create <ref>`。
- 分析：`ws xlsx/xlsx inspect <ref>` → `ws xlsx/xlsx query <ref> --sql 'SELECT ...'` → 按需 `ws xlsx/xlsx diagnose <ref> --cols <c*>`；兼容结构化分析用 `ws xlsx/xlsx analyze <ref> --what schema|profile|aggregate`。

## 提问建议

### 判断规则

- 用户已给出 sheet / range / 列 / 筛选 / 分组 / 单位口径 / 输出目标，或 `inspect` 的 `questions` 为空时，不提问直接执行。
- 仅当缺失信息会改变命令入参或结果时问：`needsConfirmation` / blocking `confirmations`、多区域或视图歧义、`unitUnknown` 或单位混用、要求「全部/完整」但结果 `sampled`/`truncated`/未读完、写入/覆盖目标不明确、高级 spec 的 JOIN 键或 pivot 维度不明确。
- 先尝试 `inspect` / `read` / `layout` / `query.quality` / `profile` 自行确认；一次最多 4 题、每题 2–6 个选项，`option.value` 用稳定英文标识；用户跳过采用默认值并在回复说明。

### 必须确认

| 何时问 | 题干 | 选项（value → 展示 → 说明） | 缺失时的后果 |
| --- | --- | --- | --- |
| 表头/汇总行/数据区不确定（`confirmations`） | 采用哪个表头/汇总行口径？ | `recognized` → 采用识别结果 · `header_rows` → 指定表头行 · `exclude_summary` → 排除汇总行 · `override` → overrides 修正 | 错列或重复计数 |
| 多区域/视图未指定或有歧义 | 读取/分析哪个区域或视图？ | `primary` → 主区域默认视图 · `region` → 指定区域 id/range · `sheet_range` → 指定 sheet+range · `view` → 规范化视图（如 melted） | 范围或口径不同 |
| 数值列 `unitUnknown` 或单位混用且要做 `sum/avg/median` | 该列单位/口径如何确认？ | `as_is` → 按原单位确认可聚合 · `describe_only` → 只描述不聚合 · `convert` → 提供单位换算 | `analysis.unit-unknown` 或量纲错误 |
| 用户要求「全部/完整」但结果采样/截断/未读完 | 继续读完/精确算还是先按当前结果？ | `next_page` → 继续读完下一页（按 nextCursor） · `exact` → 改用 exact（受预算约束） · `current` → 先按当前样本并标注覆盖度 | 不能声称完整 |
| 写入/覆盖目标或高级口径不明确 | 采用哪个目标/口径？ | `current` → 当前工作簿/位置 · `new_sheet` → 新建工作表 · `new_file` → 新建工作簿 · `custom_keys` → 指定 JOIN 键/连接 · `truncate` → pivot 按上限截断 | 写错位置、结果膨胀或列不完整 |

### 默认值

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| 表头与汇总行 | `inspect`/`schema` 识别的 `headerRows` / `excludedRows`（默认排除汇总行） | 防重复计数 |
| 区域与视图 | `primaryRegionId` + 默认视图（matrix→melted 等） | 主区域优先 flat |
| 公式值 | 文件缓存值，不重算 | 汇报标注缓存风险 |
| 单位缺失 | 按原值报告并注明未确认，不自行换算 | 防量纲错误 |
| 采样/分页 | 按 `coverage` / `nextCursor` 如实汇报 | 不把样本或截断当全量 |

### 不要问

- 能从 `xlsx.inspect` / `xlsx.read` / `layout` / `query.quality` / `schema` 直接读到的信息。
- 用户已经明确给出的区域、列、筛选、分组、度量、单位或输出目标。
- 只影响观感或不改变命令入参的问题。

## 默认值

| 参数 | 默认值 | 使用说明 |
| --- | --- | --- |
| 表头与汇总行 | `inspect`/`schema` 识别的 `headerRows` / `excludedRows`（默认排除汇总行） | 缺参、跳过或委托时采用 |
| 区域与视图 | `primaryRegionId` + 默认视图（flat→flat，matrix→melted 等） | 多区域未指定时采用 |
| 公式值与单位 | 公式用文件缓存值不重算；单位缺失按原值报告不换算 | 结果中注明缓存/单位风险 |
| 采样/分页/读取 | 按 `coverage` / `nextCursor` 汇报；sheet 默认首张有数据的表，range 从 A1 起；大表 >50,000 行采样 256 行并标注 sampled | 大表分页见 `references/large-data.md` |
| JOIN/pivot/写入/页面回退 | JOIN 默认 `inner`；pivot 上限默认 200；写报告新建工作簿/说明表；>20,000 格用磁盘并带 `live-edits-not-included` | 显式要求再改，不把磁盘结果说成页面数据 |

采用默认值时须在回复中说明采用了哪些默认口径。

## 异常与恢复

| 失败形态 | 处置 |
| --- | --- |
| `command.stale` / `command.stale-index` / `command.page-unavailable` | 令牌过期重读取新基线，不重放旧写批；页面未打开先让用户打开，`objects` 组不能绕过 |
| `command.too-large` / `command.timeout` / `engine.duckdb-crashed` | 缩小范围/列/行/limit 或改分页/聚合采样；崩溃由服务层重建重试一次，仍失败则缩小规模并报告错误码 |
| `analysis.unit-unknown` / `analysis.not-numeric` / `analysis.not-aggregatable` | 用 `overrides.columns` 提供 `unit`/`aggregatable` 或换列/换 op；不要绕过硬算 |
| `analysis.invalid-sql` / `analysis.query-failed` / `analysis.query-requires-flat-source` | 改写只读单条 SELECT/WITH；按 `inspect` relation/列 id 修正；非 flat 用规范化视图或 flat 源 |
| `live-edits-not-included` / `truncated=true` / `complete=false` / `nextCursor` | 说明结果基于磁盘或未读完；按 cursor 续读或缩小范围，不得声称全部/完整 |

完整错误码与重试/降级策略见 `references/recovery.md`。

## 边界与禁止

- 只处理单个表格文件：`.xlsx` / `.xlsm` / `.xltx` / `.csv` / `.tsv`；旧版 `.xls/.xlsb/.ods/.ots` 首次读/打开时转为同目录 `.xlsx` 副本；加密工作簿只读。
- 禁止用 `write` / `edit` 改 `.xlsx`；写入走 `xlsx.create` 或 `xlsx.apply`；一批 ≤200 条，一条被拒整批回滚。
- CSV 为单表 + 值：`xlsx.apply` 只接受 cells 值类 op 与行列增删；格式/合并/对象/多表整批被拒（`command.unsupported`），需要格式请另存/新建 `.xlsx`。
- SQL 只允许只读单条 `SELECT/WITH`，禁止 DDL/DML/ATTACH/COPY/PRAGMA/SET/多语句/文件表函数；不编造数据或命令名；降级、采样、截断、跳过错误值必须如实声明；参考文件只提供知识与策略，不授予命令权限。

## 参考资源

- `references/read-write.md`：读取（`layout` / `format` / `find` / `range` / `xlsx.locate`）与写入（`xlsx.guide` / `xlsx.create` / `xlsx.apply`、令牌、排序、CSV）时读取。
- `references/analysis.md`：`xlsx.inspect` → `xlsx.query` → 按需 `xlsx.diagnose`、兼容 `xlsx.analyze`、overrides 与采样时读取；普通分析不足时继续读 `references/analysis-advanced.md`。
- `references/large-data.md`：大文件、分页 `range`、采样/exact、缓存预算、页面 live 回退与超时时读取。
- `references/recovery.md`：遇到错误码、异常、结构损坏、截断/降级或不确定是否重试时读取。
- `examples/read-workbook.md` / `examples/analyze-workbook.md` / `examples/transform-workbook.md`：读取、分析、写入与新建报告示例。
