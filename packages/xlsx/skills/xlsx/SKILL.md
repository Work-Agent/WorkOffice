---
name: xlsx
description: 读写工作区里的单个 .xlsx / .xlsm / .xltx / .csv 工作簿的技能总入口（7 个命令：xlsx.guide / xlsx.read / xlsx.analyze / xlsx.locate / xlsx.create / xlsx.apply / xlsx.page）。按任务渐进式加载：读表用 xlsx-read，写/排序/公式/新建用 xlsx-write，schema/profile/aggregate 分析用 xlsx-analysis，多文件 JOIN/pivot 用 xlsx-analysis-advanced，大表分页/采样/性能用 xlsx-large-data，报错恢复用 xlsx-recovery。禁止用 write/edit 改 .xlsx。
---

## 渐进式加载（先读这里）

本技能只放**全局边界、真实命令总表、令牌规则与路由**；具体命令细节和特殊执行策略按需读取同目录兄弟技能（在 `available_skills` 找到对应 `<location>`，用 `read` 读取其 `SKILL.md`；不要一次全部加载）：

| 任务 | 加载技能 | 内容 |
| --- | --- | --- |
| 读表、看结构/范围、查值、公式、查找、格式、版式、隐藏行列、`xlsx.locate` | `xlsx-read` | 读取类命令规范与返回字段 |
| 新建工作簿、`xlsx.apply` 写入、排序、公式写回、CSV 写入限制 | `xlsx-write` | 写入类命令、令牌与回滚 |
| `schema` / `profile` / `aggregate`、口径确认、单位、overrides、coverage/warnings | `xlsx-analysis` | 分析主流程与基础 spec（命令 `xlsx.analyze`） |
| 跨 Sheet / 跨文件 JOIN、多 CSV 星型模型、pivot、日期分桶、多区域规范化视图、复杂 spec | `xlsx-analysis-advanced` | 高级分析配方与语义 |
| 大工作簿、百万行/千万格、分页 `range`、采样/exact、缓存预算、页面 live 回退 | `xlsx-large-data` | 大表查询策略与限额 |
| 任意错误码、超时、stale、页面不可用、降级、重试与恢复 | `xlsx-recovery` | 诊断与恢复决策表 |

路由规则：

- 简单读/写先看本技能总表即可；按任务读取一个主能力技能；
- 执行中发现大表、复杂分析或错误时，再按需加载对应**策略技能**；
- **分析汇总禁止用 `range` 抽样估算**：必须用 `xlsx.analyze`（引擎内部编译 SQL 执行，不暴露任意 SQL）；
- 多文件（如 4 个独立 CSV 星型模型）用 `xlsx.analyze` 的 `spec.sources[].ref` + `joins`，不要逐表 `read` 明细；
- 本插件只有一个文件范围：写操作只落当前 `ref`；分析可只读引用其它工作簿/CSV 作为 `sources`。

## 范围

- 只处理**单个表格文件**：`.xlsx` / `.xlsm` / `.xltx` / `.csv` / `.tsv`；不支持目录、批量转换、跨文件写入；
- 旧版 `.xls/.xlsb/.ods/.ots` 首次读/打开时由引擎转成同目录 `.xlsx` 副本，原文件不改；
- 加密工作簿只读；保存 / 另存 / `apply` 一律拒绝；
- **禁止用 `write` / `edit` 改 `.xlsx`**；所有写入走 `xlsx.create` 或 `xlsx.apply`。

### `.csv` 通用约束

- 单表 + 值：`xlsx.read` / `xlsx.analyze` 可用；`xlsx.apply` 只接受 cells 组值类 op 与行列增删，格式/合并/对象/多表整批被拒（`command.unsupported`），需要格式请另存/新建 `.xlsx`；
- 保存按源方言写回（分隔符 / 行尾 / BOM），不要自己拼 CSV 文本；`xlsx.create` 可建单表 `.csv`。

## 助手命令（7 条）

| 命令 | 用途 | 详细规范 |
| --- | --- | --- |
| `xlsx.guide({ ref })` | 查四组 op 目录与 schema；写前必调 | `xlsx-write` |
| `xlsx.read({ ref, what })` | 读原始内容：`context/sheets/range/formulas/find/audit/layout/format`（兼容保留旧分析 what） | `xlsx-read` |
| `xlsx.analyze({ ref, what, sheet?, range?, cols?, cursor?, spec? })` | 分析：`what=schema/profile/aggregate`；结构化 `spec` 透传，支持 overrides/joins/sources[].ref/pivot/median 等 | `xlsx-analysis` |
| `xlsx.locate({ ref, locator })` | 在已打开页面定位查找/错误/画像 locator | `xlsx-read` |
| `xlsx.create({ ref, sheets? \| rows? \| csv? })` | 新建文件（ref 必须不存在） | `xlsx-write` |
| `xlsx.apply({ ref, commands, baseHash?, docRev?, structureEpoch?, dryRun? })` | 按序执行一批 op（≤200），一条被拒=整批回滚 | `xlsx-write` |
| `xlsx.page` | 页面内部通道；助手不要直接调用 | 内部 |

`bash` 写法：`ws xlsx/xlsx <action> <ref> --arg value`，对象/数组用 JSON 字符串。例如：

```text
ws xlsx/xlsx read file:///w/a.xlsx --what range --sheet 数据 --range A1:F20
ws xlsx/xlsx analyze file:///w/a.xlsx --what schema --sheet 数据
ws xlsx/xlsx analyze file:///w/a.xlsx --what aggregate --sheet 数据 --spec '{"groupBy":[{"col":"c0","as":"region"}],"measures":[{"col":"c1","op":"sum","as":"total"}]}'
ws xlsx/xlsx apply file:///w/a.xlsx --commands '[{"op":"set_cell","sheet":"数据","address":"B2","value":9}]'
```

宿主把命令挂成工具时可能是 `xlsx_read` / `xlsx_analyze` 形式；同一命令的不同调用路径。

## 令牌与写前基线（全局规则）

- 读命令（`xlsx.read` / `xlsx.analyze`）结果首行是固定令牌：`hash=… size=…`；有页面时还有 `docRev` / `structureEpoch`；
- 写批里含 A1 坐标 / 结构类命令要 `structureEpoch`，内容型命令（fill/copy/sort/find）要 `docRev`；从**最近一次**读结果首行取；
- 写成功回执带新令牌；文件变化/旧令牌报 `command.stale` / `command.stale-index`，重读后再写；
- `xlsx.apply` 在页面打开时走页面事务，无页面时走引擎网关；`objects` 组需要页面打开（否则 `command.page-unavailable`）。

## 提问建议

### 1. 判断规则

- 用户已经明确给出 sheet / range / 行列 / 口径 / 输出目标时，不要提问，直接执行。
- 只有「必须确认」表里的信息缺失，且不同取值会改变命令结果时才问。
- 先尝试用 `xlsx.read` / `xlsx.analyze schema` / `layout` 自己确认；一次任务最多一张提问卡，最多 4 题，每题 2–6 个选项。
- 用户「跳过 / 帮我决定」= 采用「默认值」表，并在回复里说明采用了哪些默认口径。

### 2. 必须确认

| 何时问 | 题干 | 选项示例 | 缺失时的后果 |
| --- | --- | --- | --- |
| `schema` 返回 `needsConfirmation=true`、blocking `confirmations`，或表头/汇总行/数据区不确定且用户未指定口径 | 这份表按哪个区域/表头口径分析？ | 采用识别结果 / 把首行当表头 / 排除汇总行 / 指定区域 | 汇总可能重复计数或错列 |
| 多区域表有多个同样可信的候选区域，用户未说分析哪块 | 要分析哪个区域？ | `primaryRegionId` / 其他区域 id / 指定 sheet+range | 可能分析到无关块 |
| 数值列 `unitUnknown=true` 或单位混用，而用户要求 `sum/avg/median` | 该列单位和口径怎么处理？ | 按原单位求和 / 标记为不可聚合 / 提供单位换算口径 | 分析被 `analysis.unit-unknown` 拒绝或口径错误 |
| 用户要求「全部/完整」但结果 `truncated` / `sampled` / 分页未读完 | 是否继续读完剩余页/精确计算？ | 继续读完 / 先按当前样本给结论 | 不能声称完整 |

### 3. 默认值（用户跳过 / 没提及时用）

| 入参 | 默认值 | 理由 |
| --- | --- | --- |
| 表头与汇总行 | 采用 `schema` 识别的 `headerRows` 与 `excludedRows`（默认排除汇总行） | 避免把合计当明细 |
| 多区域选择 | `schema.primaryRegionId` | 主区域优先 flat 且面积最大 |
| 公式值 | 使用文件缓存值，不重算并标注缓存风险 | 引擎不保证重算 |
| 区域/视图 | 区域默认视图（flat→flat，matrix→melted 等） | 规范化后再聚合 |
| 单位不清 | 按原值报告并注明未确认，不自行换算 | 防量纲错误 |
| 分页/采样 | 按返回的 `coverage` / `nextCursor` 如实汇报 | 不把样本当全量 |

### 4. 不要问

- 能从 `context` / `sheets` / `layout` / `schema` / `profile` / `grep` 得到的信息；
- 用户已经给出的区域、列、筛选条件、分组、度量或输出目标；
- 只是为了让回答更保险、但不改变命令参数的问题。
