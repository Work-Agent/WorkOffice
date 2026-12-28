# xlsx 大表格分析设计（结构 / 维度 / 画像 / 聚合下推）

> 状态：设计已落地（P0~P2-3 完成；实现进度与实测结果见 `xlsx-export-relation-design.md` §14~§30）
> 适用范围：`@workstudio/plugin-xlsx`（单文件，见 [`xlsx-design.md`](./xlsx-design.md) §0）
> 关联文档：[`xlsx-design.md`](./xlsx-design.md) · [`xlsx-large-file-plan.md`](./xlsx-large-file-plan.md) · [`host-sdk-blockers.md`](../host-sdk-blockers.md) · [`architecture.md`](../architecture.md)

---

## 0. 目标与非目标

### 0.1 目标

把大表格分析拆成四层，并给每一层的结论加**证据、置信度、覆盖度**：

```text
L0 结构（Structure）  表区 / 表头 / 明细区 / 汇总区 / 矩阵 / 元数据线索
L1 模型（Schema）     列角色：维度 | 度量 | ID | 时间 | 文本 | 辅助 + 粒度 + 来源/新鲜度
L2 访问（Access）     schema / profile / 分页 range（cursor）/ 聚合下推 aggregate
L3 派生（Derived）    筛选→分组→聚合→透视→物化（新表/报告）+ 血缘 + 定位
```

具体要交付的能力：

1. **先看结构再看数据**：模型不再靠 `range` 整表 dump 猜表头/猜列含义；任意布局（平表/矩阵/标签-值表单/重复卡片/大纲/混合）统一识别为区域与规范化视图（§2.9）。
2. **维度可判定、可验证、可覆盖**：每个判定带 `confidence` / `evidence[]` / `warnings[]`；低置信度时给出待确认问题；用户可通过 overrides 固定口径。
3. **大表不整份读**：结构用自描述元数据 + 分层抽样；聚合在引擎内下推；所有读取带 `complete` / `cursor` / `coverage`。
4. **派生可追溯**：聚合/汇总结果返回 `excludedRows`、扫描行数、过滤/分组/度量参数与源区域定位；写回不静默改源文件。
5. **提示词与命令面一致**：SKILL 先 `schema`→`profile`→`aggregate`/`range`，按置信度与覆盖度说话。
6. **时延目标（1 分钟）**：对大文件的常见分析（结构识别 + 读已有直接数据/汇总区 + 必要的现场维度聚合）目标在 **1 分钟内**得到可用结果；范围、前提与不能承诺的部分见 §3.7。
7. **语义与成本分开**：分析语义是“维度 × 直接数据 → 间接数据”；读文件里已有的直接数据（输入值、汇总区、公式/透视缓存）与现场对明细重新聚合是两个成本层级，不能混为一谈（§1.3）。

### 0.2 非目标（本期不做）

- 跨文件 / 目录 / 批量分析（插件域仍是单文件，见 `xlsx-design.md` §0）；多文件另行立项。
- 改 SDK / 宿主 / `vendor/genoffice` submodule（Rust 改动只经 `scripts/build-wasm.mjs` 的副本+锚点机制，同 `xlsx-large-file-plan.md` §0）。
- 替代页面编辑器 / 新建前端 UI；页面仍是唯一写字节方。
- 完整公式重算器；分析默认使用文件里的值/缓存值，并显式标注缓存/未重算风险。
- 数据透视表全量编辑器（只读定义/输出区识别；刷新仍走页面既有能力）。

### 0.3 边界：SDK / 宿主 / 打包（不改 SDK）

本设计 **不改 `@work-studio/sdk`、不改 WorkStudio 宿主、不直接改 `vendor/genoffice` submodule**；所有改动落在 `packages/xlsx/**` + 文档/测试/脚本。

| 能力 | 现状 | 需要改 SDK？ |
| --- | --- | --- |
| `xlsx.read` 新 `what`/参数（`spec` 不声明、透传） | `definePlugin.commands` 插件自声明；`commands.json` 由 `pnpm build:xlsx`（`scripts/build.mjs` 的 `buildPlugin`）重新生成；`packages/xlsx` **没有** `gen:commands` 脚本（`gen:commands` 仅 docx/pdf/pptx 有） | 否 |
| 结果新字段 `warnings/coverage/nextCursor/views/plan` | 命令返回值插件自定 | 否 |
| worker / wasm / 文件读写 / 超时 | 现有 wasm 调用在 `wasm-worker` 串行执行；`WasmEngine.invoke` 目前**不支持** `timeoutMs`/取消。硬超时/取消按 `xlsx-large-file-plan.md` G4 在插件侧实现（改 `wasm.ts`/`wasm-worker.ts`/`state.ts`，不改 SDK/宿主）；TS 路径重计算需分片让出事件循环或移入 worker | 否 |
| 进度事件 | `scope.events.emit` + `events: true` 已有 | 否 |
| 设置项 / 临时目录 | `scope.settings`、`scope.tempDir` 已有 | 否 |
| 页面 live 读取 | 复用现有 `xlsx.page` 通道与租约；当前页面只支持 `context/meta/range/formulas/find`，新 `what` 在 Phase 3 前遇租约必须回退磁盘并带 `live-edits-not-included` warning | 否 |
| 物化报告 | 现有 `xlsx.create` + `xlsx.apply`（工作区内） | 否 |

**未来才可能碰宿主的触发点**（属 L1/L2，当前设计不做）：多文件/目录写出、宿主级大表索引、宿主命令全局超时或超大 IPC 响应的硬限制；详见 [`host-sdk-blockers.md`](../host-sdk-blockers.md)。

---

## 1. 数据模型

### 1.1 四层与不变量

| 层 | 产物 | 关键不变量 |
| --- | --- | --- |
| L0 结构 | `Structure`：regions、dataRange、headerRows、excludedRows、summaryBlocks、layout | 明细区与汇总区分离；每个区域带 confidence 与 evidence |
| L1 模型 | `Schema`：columns[].role/type/key/unit/provenance、grain | 维度与度量分开；低置信度不猜成确定结论 |
| L2 访问 | `profile` / `range`（cursor）/ `aggregate` | 不静默截断；返回 `coverage`；大表下推/抽样都标明 |
| L3 派生 | `DerivedNode` / 报告 sheet / 响应里的 lineage | 源文件只读；每个数可回溯到区域/列/过滤条件 |

**数据不是“直接/间接”两类，而是带三个属性**：

```ts
interface CellProvenance {
  kind: 'literal' | 'formula' | 'pivot' | 'external-link' | 'generated' | 'mixed' | 'summary-block'
  /** 值是否为文件缓存（公式/外链缓存），分析用的是缓存值而非重算值 */
  cached?: boolean
  freshness: 'fresh' | 'cached-unknown' | 'external-unreachable' | 'unknown'
}

/** 列级来源统计：不要用 cell 级 CellProvenance 承载列级比例 */
interface ColumnProvenance {
  kind: CellProvenance['kind']
  cachedRatio?: number
  literalRatio: number
  formulaRatio: number
  cachedFormulaCells?: number
  freshness: CellProvenance['freshness']
}
```

- **输入汇总区**（文件里已有）：`summaryBlocks[].provenance` 可标 `summary-block`（或按来源 `pivot`/`formula`/`literal`），默认从明细聚合中**排除**，但可作为“对照基线”。
- **输出汇总区**（分析生成）：同工作簿新 sheet 可写公式（需页面/引擎重算后才有缓存值）；新建报告工作簿写静态快照并标 `generated`（见 §4.1），不写回源工作表。

### 1.2 通用结果信封

`xlsx.read` 现有字段保持兼容（首行 `hash=… size=…` 是 write 基线令牌）：

```ts
interface AnalysisEnvelope<T> {
  ref: string
  what: 'schema' | 'profile' | 'aggregate'
  hash: string
  size: number
  text: string           // 人读投影（带截断/警告标记）
  data: T               // 机读结果
  source: 'wasm' | 'ts' | 'page' | 'disk'
  warnings: AnalysisWarning[]
  coverage: Coverage
  truncated?: boolean
  nextCursor?: string
}

interface AnalysisWarning {
  code: string           // 稳定码，如 structure.low-confidence
  message: string
  paths?: string[]       // 区域/单元格定位
  suggestion?: string
}

interface Coverage {
  kind: 'exact' | 'sampled' | 'partial'
  scannedRows?: number
  totalRows?: number
  scannedCells?: number
  totalCells?: number
  ratio?: number
  complete: boolean
}
```

页面有租约（未保存修改）时的规则：

1. `schema/profile/aggregate` 优先走页面 live（Phase 3 起，小表/完整加载表）。
2. 页面不支持（流式大表）时回退磁盘投影，但**必须**带
   `warnings: [{ code: 'live-edits-not-included', message: '结果基于磁盘已保存版本，未包含页面内未保存修改' }]`，并在 `text` 顶部注明；不静默当作最新。

### 1.3 直接数据、间接数据与“现场派生”（语义 vs 成本）

| 概念 | 内容 | 读取/计算成本 |
| --- | --- | --- |
| **维度** | 用来分组/筛选/切片的轴：周期、地区、产品、字段键、层级路径 | 来自 `schema`（元数据 + 探测/抽样），秒级 |
| **直接数据** | 文件里存的输入单元格值；**已有的汇总区/公式缓存值/透视输出**（汇总区是直接数据，但语义上是二手结果） | 读汇总区/缓存值：秒级；读明细窗口：毫秒级；**本期只读透视输出区单元格缓存值，不解析 pivot cache 定义/记录（Phase 4 可选）** |
| **间接数据** | 通过维度对直接数据做筛选/分组/聚合/对比/派生得到的结论与结果表 | 若文件里已有对应汇总/透视输出缓存 → 读缓存（快）；**否则需现场执行一遍公式/聚合扫描明细**（成本取决于引擎，见 §3.7） |

所以“汇总走公式计算”与“现场派生”并不矛盾：

- 公式/透视**早已写好且结果已缓存** → 属于直接数据，不需要重扫明细；
- 问了一个文件里没有的维度组合/过滤/派生指标（如“按大区×品类×季度看同比”）→ 无论走公式重算、透视刷新还是引擎聚合，本质都是**现场对明细执行一次公式/聚合**；这一步才受全表扫描成本约束。

`CellProvenance` 负责把这个区别标出来（literal/formula/pivot/external/generated + cached/freshness）；`aggregate` 结果的 `lineage` 与 `coverage` 负责声明“这是读缓存还是现场算的、扫了多少行”。

---

## 2. 维度识别（核心）

> 用户问题：“如何确认这个文件的维度？”
> 答案分三件事：**① 定位数据区与边界 ② 判定列角色 ③ 交叉验证 + 低置信度确认**。
> 先拿文件自描述元数据，再用排版/格式信号，最后才用内容抽样启发式；任何一步都不盲猜。

### 2.1 可用信号（按可信度排序）

| 级别 | 信号 | 来源 | 用途 |
| --- | --- | --- | --- |
| A 权威 | Excel Table：`name / range / headerRowCount / totalsRowCount / columns[]` | wasm meta `sheet.tables` | 直接给出表区、表头行数、汇总行数、列名 |
| A 权威 | 透视表：`pivotRanges / pivotTables` | wasm meta | 标记透视输出区，不当明细 |
| A 权威 | 定义名称 / 打印区域（`_xlnm.Print_Area` 等） | wasm meta `definedNames`、`sheet.printArea` | 候选区域；不强制当数据区 |
| B 强信号 | AutoFilter 范围（含表头行）；筛选条件 | `read_range` 返回的 `autoFilter` / `autoFilterColumns`（sheet 级） | 表头行、区域边界 |
| B 强信号 | 冻结窗格 `freeze.ySplit/xSplit` | wasm meta | 顶部冻结行/左侧冻结列是表头候选 |
| B 强信号 | 合并区、数字格式（日期/货币/百分比）、单元格样式（加粗/填充/边框）、隐藏行列、行分组 outlineLevel | `read_range`（cells/rows/merges/styles）+ meta | 多级表头、汇总行、维度/度量类型、辅助列 |
| C 内容 | 抽样类型分布、空值率、去重基数、单调递增整数、文本模式、表头关键词、单位标注 | 分层抽样的若干窗口 | 无元数据时的列角色判定 |
| D 用户 | `spec.overrides`（range/headerRows/summaryRows/columns 角色） | 调用方输入 | 最高优先级，confidence=1、`evidence:['user-override']` |

**关键**：`WasmSheetMeta`/`wasm-contract.ts` 目前只声明了读投影用到的少数字段；本设计第一步就是把引擎已经返回、但宿主未类型化/未使用的字段补上：

```ts
interface WasmTableInfo {
  name?: string
  range: WasmMergedRange
  headerRowCount: number
  totalsRowCount?: number
  columns?: string[]
}
interface WasmSheetMeta {
  // ……现有字段保持不变……
  hidden?: boolean
  veryHidden?: boolean
  freeze?: { xSplit: number; ySplit: number } | null
  outlineLevelRow?: number
  outlineLevelCol?: number
  outlineSummaryBelow?: boolean
  outlineSummaryRight?: boolean
  tables?: WasmTableInfo[]
  pivotRanges?: WasmMergedRange[]
  pivotTables?: Array<{ path?: string; outputRef?: string }>
  comments?: unknown[]
  printArea?: string
  printTitles?: string
  sourceXmlBytes?: number
  progressive?: boolean
}
interface WasmWorkbookMeta {
  definedNames?: Array<{ name: string; formula: string; sheetIndex?: number }>
  date1904?: boolean
}
```

**元数据双路径（必须同时做）**：小表走 TS 全量视图（`loadView()` → `parseSheetLikeWorkbook()`）时，当前 `src/shared/xlsx-parse.ts` 只解析 `mergeCell/cellXfs/cols/row(hidden/width)`，**没有** `tables/pivotRanges/pivotTables/freeze/definedNames/printArea/autoFilter/outlineLevel/date1904`。因此 Phase 0a 必须扩展 `src/shared/xlsx-parse.ts` / `src/shared/workbook.ts`，或在 schema 阶段对可用 wasm 的小表显式读取 `wasmMeta()`；两条路径必须产出同一份 `SheetMetaView`。

- wasm 不可用、TS 未解析到元数据或 CSV（无 Table/Pivot/definedNames）：给出 `warning: structure.meta-unavailable`（CSV 记为正常 flat 回退，不误报），相关判定降级为 B/C 信号而非权威。
- 行分组/隐藏属性：大表不能假设 `read_range` 稀疏读会返回全表行属性；引擎已有 `read_row_outline` 命令，宿主 `wasm-read.ts` 需补包装，不可用时只保留探测行属性并 warning `structure.row-outline-partial`。

### 2.2 区域切分（Step 1）

> 本节与 §2.3–§2.7 描述的是平表/矩阵为主的判定基线；**通用布局管线（原子块 → 多标签原型 → 规范化视图）见 §2.9，它把这里的轴线/表头/汇总/矩阵判定作为适配器原语复用**。

输入：`sheet meta` + 少量探测读（不读整表）。

1. **自描述优先**：
   - 每个 `tables[]` → 一个 `flat` 区域；`headerRows` 由 `headerRowCount` 决定，数据区 = table range 去掉表头与底部 `totalsRowCount` 行。`confidence=0.97`，`evidence=['table:<name>']`。
   - `pivotRanges[]` / `pivotTables[]` → `summary-block`（`provenance.kind='pivot'`），默认排除出明细区。
2. **无 Table 时探测**（预算：每 sheet 最多 `SCHEMA_PROBE_CALLS = 6` 次 `read_range`、`SCHEMA_PROBE_CELLS = 25_000` 格；精确上限 `SCHEMA_EXACT_CELLS = 50_000`）：
   - 顶带：前 `min(30, rows)` 行 × 前 `min(200, cols)` 列（≤ 6,000 格）；
   - 底带：最后 `min(30, rows)` 行 × 前 `min(200, cols)` 列（≤ 6,000 格）；
   - 中带：按稀疏行读 `rows` 参数（引擎协议支持 `rows: number[]`，宿主 `wasm-read.ts` 需补包装；Rust 约束：≤512 行、严格递增、必须落在 `range` 内）取最多 64 个等距行 × 前 200 列（≤ 12,800 格）；
   - 合计最坏 24,800 格（预算 25,000）；每个 `read_range` 窗口按返回格数计费，超预算截断并 warning `structure.probe-budget`。
   - 探测读同时带回 sheet 级 `autoFilter`、与探测范围相交的 `merges`、行属性（hidden/outlineLevel）；跨全表行属性通过 `read_row_outline` 获取（宿主需包装；不可用时只保留探测行属性并 warning `structure.row-outline-partial`）。
   - 若返回 `indexingComplete:false` / `metadataReady:false`，按预算等待/重试一次；仍不完整则返回 `coverage.kind='partial'` + warning `engine.indexing-incomplete`，不得把未索引部分当作空。
3. **切分规则**（确定性）：
   - **纵向切分**：找全空列（所有探测行都空）作为 gutter；连续 ≥1 列全空把 sheet 切成左右并排区域（上限 8 个，超出只保留最大的 8 个并 warning）。
   - **横向切分**：连续 ≥2 个全空行把区域切成上下块；单个空行不切（数据里允许空行），除非在顶带/底带作为边界。
   - **最小区域**：`(rows>=2 && cols>=2)` 或命中 Table/名称区/autoFilter；否则丢弃并记录 diagnostics。
   - **优先级**：Table > autoFilter 范围 > 名称区/打印区域 > 密度最大的探测块；其余标 `secondary:true`、置信度 -0.2。
   - 若底带/中带探测到数据但顶带全空：把首个非空探测行作为区域起点候选，warning `structure.region-top-unknown`。
4. **边界不足时**：`valueRowCount/valueColumnCount`（引擎返回的值单元包围盒）作为初值；若探测发现区域外仍有密集数据，扩展并在 warning 中说明。

### 2.3 表头识别（Step 2）

对每个区域的前 `min(5, region.rows)` 行做判定：

```text
score(row r as header):
  +0.40  该行非空单元格里字符串占比 >= 0.6，且下方 5 行（数据候选）中
         至少 50% 非空格为数值/日期/布尔（类型发生“字符串 -> 数值”切换）
  +0.20  与上方行之间有格式/结构分隔：加粗/填充/底部边框、或 r 是区域首行
  +0.15  r 行存在跨列合并（多级表头强信号）
  +0.15  autoFilter 起始行 == r
  +0.15  Table header 区间包含 r（权威，直接 0.97 不走打分）
  +0.10  freeze.ySplit 指向 r+1（顶部冻结行数）
  -0.30  该行大部分是数值/日期（更像数据）
  -0.20  该行与下一行内容高度重复（不像表头）
```

- 取 score 最高且 ≥0.6 的连续行作为 `headerRows`；**只有一行**通常是平表；若 `r+1` 也满足 header-like 且（r 行有跨列合并 或 r+1 行是子标签），合并为**多级表头**，列名为 `父/子` 路径。
- 合并单元格填充：表头内的合并区把左上角文本填到整个合并范围，再按列取“路径 + 叶名”。
- 表头清洗：去首尾空白；重名追加列字母后缀（`金额(B)`）并 warning `structure.duplicate-headers`；空表头用列字母（`列C`）并 warning；表头里出现数字/日期时降分并 warning。
- **没有表头**：所有候选 score <0.6 → `headerRows=[]`，列名用列字母（`A/B/C…`），`headerConfidence=0.3`，warning `structure.header-not-detected`（提示词要求先抽样/问用户，不允许默认第 1 行就是表头）。
- 多级表头歧义：若 `r+1` 同时“像子表头”又“像数据”（例如全是短文本但下一行是数值）→ 取单行表头 + warning `structure.header-ambiguous` + `needsConfirmation`。

### 2.4 明细区与汇总行/汇总区识别（Step 3）

> 这是“维度确认”里最容易出错的一步：汇总区常混在明细里，直接聚合会**重复计数**。

对区域内的行（小表全扫；大表扫顶/底各 30 行 + 64 个稀疏采样行；全表行属性经 `read_row_outline` 获取，不可用时退化为探测行属性 + warning）：

```text
summaryRowScore(row):
  +0.98  Table totalsRowCount 覆盖的行（权威）
  +0.80  行中任一公式匹配 /^(=|\+)?\s*(SUBTOTAL|AGGREGATE)\s*\(/i
  +0.75  最左 1~3 列中的标签文本匹配：
         ^(合\s*计|总\s*计|小\s*计|汇\s*总|总\s*和|平\s*均|total|subtotal|grand\s*total|sum)\b  (忽略大小写)
         且该行其余列以数值/公式/空为主（不是一条普通记录）
  +0.60  行内公式主要是 SUM/SUMIF/COUNTIF 且行位于连续数据块尾部/分组边界
  +0.50  样式：加粗 +（顶部/双底边框 或 与数据行不同的填充）
  +0.50  outline：紧跟在连续 outlineLevel>0 的分组之后、自身 outlineLevel 较低的行
  +0.40  与前一行之间有空行 / 位于数据块末尾
  -0.40  该行各列填充方式与普通明细记录一致（含非数值字段、无汇总公式/标签）
```

- score ≥0.65 → 列入 `excludedRows: [{ row, reason: 'subtotal'|'total', score, evidence }]`；
  `subtotal` 与 `total` 用标签/是否位于末尾区分。
- **按列看汇总区**：若右侧/下方存在独立块（被空行或空列隔开），或者与 `pivotRanges` 相交：
  - 命中 `pivotRanges` → `summaryBlocks: [{ range, kind:'pivot-output', provenance:'pivot' }]`；
  - 有标题 + 若干合计值/公式 → `summaryBlocks: [{ range, kind:'input-summary', provenance:'formula'|'literal' }]`；
  - 只有文本/批注 → `summaryBlocks: [{ range, kind:'notes', provenance:'literal' }]`。
- 汇总区/被排除行**始终出现在 schema 输出里**；`aggregate` 返回 `excludedRows`，默认不参与聚合。
- 例外：`spec.includeSummaryRows: true` 时允许纳入，但返回 `warnings: ['aggregate.summary-rows-included']`。
- 交叉验证（“确认”的第二层）：如果存在 `input-summary` 与明细区，且其合计列可映射到某个度量列 → 对明细重算同口径合计并比较：
  - 差 ≤ 1e-6（或相对误差 ≤ 1e-4）→ `evidence` 追加 `summary-match:<range>`，相关置信度 +0.1；
  - 不匹配 → warning `structure.summary-mismatch`（可能漏行/单位不一致/口径不同/缓存值过期），提示词要求先核对再下结论。
  - **成本限定**：精确重算仅在可精确扫描明细时做（小表 TS 或 Phase 2 下推）；大表无下推时只用汇总区作基线提示，不对采样结果判 `summary-mismatch`，改为 `structure.summary-unverified`（coverage=sampled）。

### 2.5 方向：平表还是矩阵（Step 4）

| 判据 | 权重 |
| --- | --- |
| 顶带（数据区上方/表头区）在数据列方向有 ≥2 个非空标签（如月份/季度/产品） | 0.35 |
| 左侧（首列或前若干列）在数据行方向有 ≥2 个行标签 | 0.35 |
| 内部区域数值密度 ≥ 0.7 | 0.20 |
| 顶带标签重复/有跨列合并/像成员值（月份、地区、产品名）而不是字段名 | 0.10 |

- score ≥0.7 → `kind:'matrix'`：输出 `rowDimensions`（左侧列）、`columnDimensions`（顶带行）、`measure`（内部体）。
  - 矩阵不是逐行记录：直接 `groupBy` 列头会被错误当成一个字段。
  - `aggregate` 对 matrix 使用规范化视图 `melted`（`spec.view:'melted'`，不传时用区域默认视图；等价 unpivot/melt：输出 `(行维度…, 列维度, measure)`）；`spec.layout` 不再作为 matrix 必传条件（兼容旧值 `layout:'matrix'` 映射到 `melted`）。若视图缺失或无法展开，拒绝并说明原因。
- 否则 `kind:'flat'`。
- 一个 sheet 可以同时有 1 个主区域 + 若干 summary/note 块；`schema` 默认把 `primary`（最大数据区/Table）排第一。

### 2.6 列角色分类（Step 5）

样本：小表（走 TS 全量视图且 ≤ `SCHEMA_EXACT_CELLS = 50_000`）用全列；大表用分层样本行（前 32 + 后 32 + 64 等距），样本格数上限 `SCHEMA_SAMPLE_CELLS = 26_000`（128 行 × 最多 200 列 = 25,600，超出按列截断并 warning）。样本排除 `excludedRows`。

每列收集：

```ts
interface ColumnSignals {
  headerText: string                    // 清洗后的表头
  numberFormat?: string                 // 样本中最常见的数字格式（来自 styles）
  typeCounts: { number; text; boolean; date; error; blank; formula }
  nonEmpty: number
  distinctSample: number                // 样本内去重（Set 上限 512，超出标 capped）
  distinctRatio: number
  blankRatio: number
  numericRatio: number
  dateRatio: number                     // 数字格式为日期/时间 或 可解析日期文本
  formulaRatio: number
  monotonicInt: boolean                 // 严格递增整数（1..n 或等差）
  codeLike: boolean                     // 前导零 / 字母数字混合 / UUID 等
  avgTextLen: number
  unit?: { unit?: string; scale?: number; isRate?: boolean }  // 从表头与格式解析
  hidden: boolean
}
```

判定顺序（返回首个命中，并记录 evidence）。**role 与 type 分离，全文统一用下表映射**（§3.2 的 `ColumnSchema`/`RelationColumn` 与 §7.2 用例同此口径；`keyText` 不是 role/type 值，高基数短文本仍为 `dimension`/`category` + `key` 标记）：

| 优先级 | 条件 | role | type | aggregatable / 默认聚合 | 置信度基线 |
| --- | --- | --- | --- | --- | --- |
| 1 | 隐藏列或 `blankRatio >= 0.98`（且非 Table 列） | `helper` | `empty` | false | 0.90（隐藏）/0.80（空） |
| 2 | 日期格式 / `dateRatio >= 0.8` / 表头含日期关键词 | `time` | `date`（附粒度 day/month/quarter/year） | false | 0.85 |
| 3 | `codeLike` / 表头含 ID 关键词 / （`numericRatio≥0.95` 且 `distinctRatio≥0.98` 且 `monotonicInt`） | `id` | `id`（`key:true`） | false（可 countDistinct） | 0.80–0.90 |
| 4 | `numericRatio >= 0.8` 或货币/百分比格式 | `measure` | `number` | true；率/百分比/单价/得分 → `avg`，其余 → `sum` | 0.70–0.90 |
| 5 | 文本且 `distinctRatio <= 0.5`（或 distinct ≤ 50）或布尔 | `dimension` | `category` / `boolean` | false | 0.70–0.85 |
| 6 | 文本高基数（`distinctRatio > 0.95` 且 `avgTextLen >= 30`） | `text` | `text`（只能过滤/查找/计数，默认不做分组维度） | false | 0.70 |
| 7 | 文本高基数但短（编码/名称类） | `dimension`（可 `key:true`） | `category`（可用于过滤；分组会 warning 高基数） | false | 0.60 |
| 8 | 以上都不满足 / 样本太少 | `unknown` | `unknown` | false | <0.60 + warning `structure.column-ambiguous` |

关键词词典（中英双语，命中加分并写入 evidence）：

- 度量：`金额|数量|销量|单价|价格|收入|成本|利润|费用|余额|税额|得分|分数|比例|率|占比|amount|price|qty|quantity|revenue|cost|profit|total|balance|rate|ratio|percent|score`
- 时间：`日期|时间|年月|月份|年度|季度|周|date|time|month|quarter|year|day|timestamp`
- ID/编码：`编号|编码|序号|代码|工号|学号|条码|id$|_id|code|sku|key|no\.?$`
- 单位解析：表头括号 `(万元)`/`（元）`/`(%)` 或数字格式里的 `¥`/`$`/`%`/`万` → `unit`、`scale`、`isRate`；同列样本数字格式不一致 → warning `column.mixed-units`，不自动换算。

补充规则：

- **同名不同义/重复表头**已由 Step 2 去重；分类后仍出现重名 → 保留后缀并 warning。
- **混合类型**：数值列里混入文本（如 `N/A`、`-`、`1,234`）→ 仍可判 measure，但记录 `typeMismatch` 比例与 warning `column.type-mismatch`；聚合时非数值/错误值跳过并计数。
- **公式列**：样本里 `formulaRatio > 0` → `provenance.kind` 标 `formula` 或 `mixed`；列仍可为 measure/dimension，但聚合结果带 `value.cached-formula` warning（用的是缓存值）。无缓存公式判定：cell 有 `formula` 且无缓存 `value`（Rust `CellRecord.value: Option<CellValue>`）→ 聚合跳过并计 `value.formula-uncached`；错误值按字符串集合 `#DIV/0!|#N/A|#VALUE!|#REF!|#NAME?|#NUM!|#NULL!|#SPILL!|#CALC!` 识别，不把错误当文本或 0。
- **辅助列**：隐藏/`helper` 列默认不参与默认建议，但显式 `groupBy/measures/where` 指定时允许并 warning。
- **列数上限**：每区域默认分析前 200 列；超出记 `columnsTruncated:true` 并 warning；用户可显式 `cols` 指定超出的列。

### 2.7 粒度与键（Step 6）

```text
candidateKeys = 列 role ∈ {id, time, dimension} 且 (key===true 或 (distinctRatio>=0.99 且 blankRatio<0.01))
if 为空:
  取前 3 个 category/date（role=dimension|time）列组合，在样本上计算组合去重率
grain = {
  candidateKeys,
  uniqueRatio,            // 样本内唯一组合占比
  duplicateSampleRows,    // 重复样本行数
  sampled: true/false,
  exact: 仅小表全量时为 true
}
```

- `uniqueRatio < 0.5` 且无候选键 → warning `structure.grain-unclear`（一行可能不是一条记录 / 需要合并键）。
- 不把“序号”列当业务键（`id` 角色仍标 key，但提示词要求确认其语义）。

### 2.8 置信度、确认协议与覆盖

**区域置信度** = 表头/边界/汇总排除三项的加权最小值（各子分数先 `clamp(0,1)`，再按固定 warning 扣分表：`header-ambiguous`/`low-confidence`/`grain-unclear`/`summary-mismatch` 各 -0.15，`sampling-mismatch` -0.1，`meta-unavailable` -0.15，最低 0）：

- Table / autoFilter 命中：≥0.9；
- 内容启发式命中且交叉验证一致：0.75–0.9；
- 有 `header-ambiguous` / `low-confidence` / `grain-unclear` / `summary-mismatch` 任一：≤0.65；
- 无表头且内容混杂：≤0.5。

**输出 `needsConfirmation` + `questions[]`（最多 3 条）**，阻断与非阻断必须分开（否则会把“单位待确认”误当整个聚合不可用）：

```json
{
  "needsConfirmation": true,
  "confirmations": [
    { "id": "header", "blocking": true, "question": "第 1~2 行是否为多级表头（大区/月份）？" },
    { "id": "summary", "blocking": true, "question": "底部第 5001 行（合计）是否从明细聚合中排除？" },
    { "id": "unit:C", "blocking": false, "question": "C 列（单价）默认按平均值聚合，确认吗？" }
  ],
  "questions": [
    "第 1~2 行是否为多级表头（大区/月份）？",
    "底部第 5001 行（合计）是否从明细聚合中排除？",
    "C 列（单价）默认按平均值聚合，确认吗？"
  ]
}
```

- `blocking:true`（结构/表头/汇总边界不可判定）→ 无 overrides 时 `aggregate` 拒绝 `command.invalid`；
- `blocking:false`（单位未知、默认聚合口径、高基数分组）→ 仅拒绝对应列的 `sum/avg` 或带 warning 继续，**不阻断整个 `aggregate`**（例如 weekly-report 的 `records/items` 仍可聚合，仅对 `unitUnknown` 列拒绝 sum/avg）。

**确认路径**：

1. `schema` 自带 `evidence` 与 `confidence`，模型先读；
2. `confidence < 0.7` 或存在 `structure.*` warning → 提示词要求先做一次小范围抽样核对（如 `range` 读表头 2 行 + 首尾 3 行）或直接向用户问 `questions` 中关键 1~2 个；
3. 用户答复通过 `spec.overrides` 回传（`{range, headerRows, summaryRows, columns:{A:{role,agg}}}`），后续 `schema/profile/aggregate` 沿用（同 `(ref, hash, planVersion)` 的会话缓存记住本次 overrides；缓存有 TTL/条数上限，hash 变化/文件改动/进程重启即失效；响应必须回显 `appliedOverrides` 与 `planVersion`，避免隐藏状态）；
4. `aggregate` 结果永远回显 `excludedRows` 与 `coverage`，让用户能验证“它到底用了哪些行”。

**自检（不需要用户）**：

- 汇总区对照（§2.4）一致/不一致；
- 表头行数变化时数据区类型一致性（字符串行 vs 数值行）；
- 采样与边缘窗口（顶/底）类型分布是否一致；不一致 → warning `structure.sampling-mismatch`；
- 日期范围/数值极值异常（如负金额、未来日期）只作为 warning 提示，不擅自清洗。

### 2.9 通用布局识别与规范化（不按布局硬编码）

> 周报堆叠只是**一个例子**。真实工作簿是自由 2D 画布：平表、多级表头、交叉矩阵、
> 标签-值表单（报销单/参数表）、重复卡片/块状记录（周报/巡检记录）、缩进大纲、
> 并排多表、汇总块、大片说明文字，甚至同一 sheet 混合多种。设计不能为每种布局写分支，
> 而要：**统一把任意布局解析成“区域 → 布局原型 → 规范化视图（Canonical View）”，
> 之后 profile / aggregate / 维度判定全部只面对规范化视图，不再关心原排版。**

#### 2.9.1 通用管线（四步）

```text
任意 sheet
  ↓ A 原子块（Blocks）     ：内容连通域；合并区视为整体；空行/空列/边框/样式带是分隔信号
  ↓ B 特征（Features）      ：尺寸/密度/类型/文字行结构/合并/相对样式/重复模板/轴线候选/公式
  ↓ C 布局原型打分（多标签）：flat-table / matrix / key-value / repeated-cards /
  │                          outline-list / text / summary / mixed（可多标签 + 子块分解）
  ↓ D 通用抽取原语 + 适配器：轴线/表头、标签-值绑定、重复单元切分、列表/层级、数值归一、汇总排除
  ↓
规范化视图 Relations（统一结构）+ 原始行（lossless）+ 每格 locator + 抽取计划 Plan
```

这套管线覆盖：平表 = 轴线抽取器的一个实例；矩阵 = 双轴 + melt；周报块 = 重复单元切分 +
标签值/列表抽取；报销单 = 单记录标签值；大纲 = 层级/缩进抽取；说明文字 = lines 视图。
**后续分析引擎只认识视图，不认识“周报”。**

#### 2.9.2 A. 原子块切分（与内容语义无关）

输入：探测/采样得到的单元格占用 + 合并区 + 相对样式信息（小表用 TS 全量，大表用
顶/底带 + 稀疏行探测，预算同 §2.2）。

1. 非空单元格（含合并区展开）构成图；四邻接（上下左右相邻）连通 → 一个 `Block`；
   合并区强制连通；带边框且相邻的区块可作软连接（置信度 +0.1）。
2. 全空行 / 全空列作为硬分隔（并排表、上下卡片自然切开）；大表探测看不到的
   中间分隔不影响“主块 + 抽样块”判定，但记 `coverage.sampled`。
3. 后处理：两个相邻块列跨度一致、模板相似（同表头/同字段集）且中间只有单空行 →
   默认为**同一表的空行断裂**（合并并记 warning `structure.blank-gap-merged`）还是
   独立块，由原型分决定（重复卡片：保持切开；平表：合并）。无法确定时保留切开 + 提问。
4. 保留 `Block { id, range, occupiedRows, occupiedCols, merges, styleBands }`，
   块内无内容行列不算入 `range`（但保留相对定位）。

> **样式用“相对信号”不用绝对颜色**：与块内众数样式相比，是否加粗/有填充/边框不同/
> 字号更大/居中/合并——不写死“绿底”。字体颜色/主题色仅作弱证据（主题可变）。

#### 2.9.3 B. 特征向量（块级，文本/语言无关优先）

```ts
interface BlockFeatures {
  rows: number; cols: number; cells: number; density: number      // 非空占包围盒比例
  effectiveCols: number                                             // 有内容的列数（含低密度稀疏列）
  typeMix: { number: number; text: number; bool: number; date: number; error: number; formula: number; blank: number }
  numericDensity: number            // 数值格/非空格
  merges: { count: number; rowSpan: number; colSpan: number; titleLike: number }  // 跨多列的合并行
  styleBands: { headerLikeRows: number[]; totalLikeRows: number[]; titleLikeRows: number[] }
  lineStats: { avgTextLen: number; maxTextLen: number; multilineCells: number; numberedLines: number; kvLines: number }
  repetition: { rowTemplateScore: number;   // 行与行之间“列模式+类型”相似度（平表高）
               blockTemplateScore: number;  // 子块之间模板相似度（重复卡片高）
               repeatedUnitCount: number }
  axes: { topBandLabels: number; leftBandLabels: number; headerRowScore: number; headerColScore: number }
  formulas: { ratio: number; sumLikeRows: number; subtotalRows: number }
  hierarchy: { outlineLevels: number; indentVariation: number; bulletLines: number }
}
```

多语言：关键词（合计/小计、编号、周报…）只做加分项；结构/类型/重复/样式/位置是主信号，
中文/英文/无关键词的表都能判。

#### 2.9.4 C. 布局原型（多标签，不互斥）

| 原型 | 判定主信号（均为相对/结构信号） | 典型产物视图 |
| --- | --- | --- |
| `flat-table` | 行模板相似度高；有列头带（表头行 × 列）；数据区每行一条记录；列类型稳定 | `main`（一记录一行）；可选 `melted` |
| `matrix` | 顶带与左带都有标签（双轴）；内部数值密度高；行/列模板分别重复 | `melted`（维度轴 + 度量）；`matrix` 原貌 |
| `key-value` | 单记录表单：标签格与值格成对（同行左右或同列上下，含合并块）；无重复行模板；字段数有限 | `fields`（key/value/locator）；`records`（单行） |
| `repeated-cards` | 多个子单元共享模板（标题 + 字段/列表/自由文本）；子单元可由空行、边框、标题样式切分 | `records`（一块一行）；`items`（一条目一行）；`fields`（长表） |
| `outline-list` | 缩进/outlineLevel/编号层级明显；行文本分层；数值列少 | `items`（level/path/text/value）；`records`（继承层级路径） |
| `text` | 几乎全为文本/说明，无轴/无重复结构 | `lines`（text/row/col/locator） |
| `summary` | 合计/总计/透视输出/KPI 小块：命中汇总信号（§2.4）、公式 SUBTOTAL、或被 `pivotRanges` 命中 | `values`（标签/值/公式）；默认可作基线不参与明细 |
| `mixed` | 同一块内子区域原型不同（平表 + 右侧汇总；卡片含小表） | 子区域各自原型 + 各自视图；父块只聚合视图 |

打分规则：每个原型得到 0..1 分（加权证据），≥0.6 即保留标签；最高分为 `kind`，
其余进 `archetypes[]`；两个高分原型相差 <0.15 → `mixed` 或 `needsConfirmation`。

**子块分解**：若块内存在“重复子块”（`blockTemplateScore ≥0.6` 且子块数 ≥2，例如多个周报、
多张巡检卡）或“不同列跨度的子区域”（并用空列/空行隔开），先将块拆为子块，
子块各自走原型打分与抽取；父块仅作容器。这样周报、卡片、多张并排表、平表+汇总都能统一处理。

#### 2.9.5 D. 通用抽取原语（所有布局共用）

这些原语不依赖具体业务或特定布局，原型适配器只是按不同顺序组合它们：

1. **轴线/表头带**（flat/matrix/outline）：对行/列候选带做 header-likeness 打分（类型从文本→数值/日期的切换、样式差异、合并、autoFilter/freeze/Table）；支持多级表头填充展开（`父/子`）。同 §2.3。
2. **重复单元切分**（flat 的行周期性；cards 的块重复）：按“行模板/块模板相似度”找周期；模板指纹 = 每列类型 + 样式带 + 合并模式 + 标签模式（不含具体值）。也支持按空行/边框/标题样式切块。
3. **标签-值绑定**（key-value / cards / 字段区）：
   - 同格 `标签：值`（全/半角冒号，或值在括号内）；
   - 相邻格：左标签右值、上标签下值；合并单元格的左上角为标签/标题，其余为正文；
   - 同列连续 `标签:值` 行；
   - 带复选框/TRUE-FALSE 的布尔字段。
   每对输出 `{key, value, keyLocator, valueLocator, confidence}`；值文本不丢失。
4. **列表/条目**（cards / outline / text）：编号模式（`1、` `1.` `1)` `（1）` `•` `-` `a)` 等）、缩进/outline 层级、续行归并；输出 `{index, level, text, locator}`。
5. **标题/周期/语义头**（cards / outline / sections）：合并标题/加大字号/填充行/首个非空行；解析日期、日期范围、期间（周/月/季/年）与常见报告名——**通用日期/范围解析器，不写死“周报”**；解析不出就保留原文 + warning。
6. **数值/日期/单位归一**（所有原型）：本地化数字（千分位/小数逗号）、百分比、货币、日期序列值（含 date1904）、常见空值记号（`-`、`N/A`、`无`）；括号数值（如 `组名（8）`）只提取 `value` 并标 `unitUnknown:true`，**单位与聚合语义由用户/规则确认，不猜**。
7. **层级重构**（outline / 合并嵌套）：outlineLevel / 缩进量 / 编号深度 / 合并层级 → `level` 与 `path[]`；可向下填充父级。
8. **汇总/合计识别**（所有原型）：复用 §2.4 的公式/标签/样式/位置信号；输出排除行/区与基线对照。
9. **内部分隔文本**（可选，低优先）：同一列多行出现一致的 `|` / Tab / 多空格分隔且列数稳定 → 建议 `inline-table` 子视图（confidence 低，需确认，不默认启用）。
10. **无损原文**：任何未匹配规则的内容进 `rawLines` / `raw` 视图，带 locator；**绝不丢弃**。

#### 2.9.6 统一中间表示：规范化视图（Canonical Views）

所有原型都产出同一形状的视图；`profile / aggregate / 维度判定 / 写报告` 只对视图操作：

```ts
interface RelationColumn {
  name: string                      // 视图列名（如 `periodStart`, `地区`, `itemText`, `fields.风险`）
  role: 'dimension' | 'measure' | 'text' | 'id' | 'time' | 'helper' | 'unknown'
  type: 'number' | 'date' | 'category' | 'id' | 'text' | 'boolean' | 'empty' | 'unknown'
  aggregatable: boolean
  defaultAgg?: AggKind
  unit?: string; scale?: number; isRate?: boolean; unitUnknown?: boolean
  confidence: number; evidence: string[]
  /** 来自哪个抽取绑定：column / labelKey / axis / field / derived */
  origin: string
}

interface RelationView {
  id: string                        // `main` | `records` | `items` | `fields` | `lines` | `melted` | ...
  label: string
  kind: 'table' | 'records' | 'items' | 'fields' | 'lines' | 'matrix' | 'raw'
  isDefault?: boolean               // aggregate 不传 view 时用此视图
  columns: RelationColumn[]
  rowCount: number                  // 全量/抽样可估算，带 coverage
  /** 行数据不内联在 schema 里（大表），只给描述；范围描述用 sourceRanges */
  sourceRanges: string[]
  lineage: string[]                 // 如 `cards:5`, `fields:kv`, `axis:row=1`
  confidence: number
  warnings: AnalysisWarning[]
}
```

行数据在 `profile` / `aggregate` 时按视图抽取（可下推/分页），schema 只返回视图结构。
行的每一格带 locator（源单元格/区域 + 格内行号），因此任何数字都能回到原文。

**各原型的默认视图**（示例）：

| 实例 | `kind` | 视图 |
| --- | --- | --- |
| 普通销售表 | `flat` | `main`（列 = 表头字段） |
| 地区×月份销售矩阵 | `matrix` | `melted`（地区, 月份, 值） |
| 单张报销单（标签-值） | `key-value` | `fields`（字段, 值）；`records`（单行） |
| 周报堆叠（截图） | `repeated-cards` | `records`（一块一行：period/title/fields/itemCount）；`items`（period/heading/itemText）；`fields`（recordId/key/value） |
| 缩进工作大纲 | `outline-list` | `items`（level/path/text）；`records`（路径列展开） |
| 说明文字 sheet | `text` | `lines` |
| 平表 + 右侧汇总块 | `mixed`/子块 | 平表子块 `main` + 汇总子块 `summary` |

#### 2.9.7 维度/度量在通用模型里的定义

维度与度量不再由布局定义，而由**规范化视图的列属性**定义：

- **维度**：可用于分组/筛选的列（category / date / id / hierarchy path / key-value 的标签）；
- **度量**：带聚合语义的数值列（数字类型或可解析为数字 + 单位/格式信号）；
- **不确定数值**：`unitUnknown:true`（如 `（8）`、`（40）`）→ 仍是 `measure` 候选，但
  `aggregatable:false` 除非用户确认单位/口径；对它们 sum/avg 返回 `command.invalid` + 提问；
- 判定器就是 §2.6 的列分类器（类型/基数/格式/单位/表头或字段键），**对平表列、矩阵轴列、
  卡片字段列、大纲路径列一视同仁**；字段名来自各原型抽取结果（表头、label 键、轴标签、
  item 层级），不再假设“第一行就是表头”。

这样，“确认维度”就变成：**确认规范化视图（Plan/Views）→ 确认列角色与单位**；
任何布局都适用。

#### 2.9.8 抽取计划（Plan）与确认/覆盖

`schema` 为每个区域返回可序列化的 **Plan**（抽取绑定的可读快照），模型/用户能精确看到
“它是按什么结构抽取的”，也能只改其中一项：

```ts
interface LayoutPlan {
  archetype: string                 // 主原型
  childPlans?: Array<{ range: string; plan: LayoutPlan }>   // mixed / 子块
  headerBand?: { rows: number[]; columns: number[] }        // 轴线/表头带
  recordUnits?: { mode: 'row'|'block'|'single'; range?: string; count?: number }
  bindings: {
    title?: { range: string }
    labelValue?: Array<{ key: string; keyCell: string; valueCell: string }>
    axes?: { rowBand?: string; colBand?: string; body?: string }
    items?: { mode: 'numbered'|'bullet'|'line'; range?: string }
    hierarchy?: { levels: number[]; path?: string }
    summary?: Array<{ range: string; reason: string }>
  }
  views: string[]
  confidence: number
  evidence: string[]
}
```

通用确认机制：`needsConfirmation` 来自低置信度的 Plan 绑定（轴线不清、重复单元边界不清、
标签值匹配率低、单位未知、多个原型分数接近…），`questions` 直接指向 Plan 字段；每个确认项带 `blocking`（结构/边界不清为 true；单位/口径为 false）。
`spec.overrides` 也升为 Plan 补丁：

```ts
interface LayoutOverrides {
  region?: string
  archetype?: string
  headerRows?: number[]
  recordUnits?: { mode?: 'row'|'block'|'single'; pattern?: 'blank-gap'|'title-row'|'border' }
  labelValue?: { separator?: string; adjacent?: 'right'|'below' }
  units?: Record<string, { unit?: string; scale?: number; agg?: AggKind }>   // 如 { 'CMP 连接平台': { agg: 'sum', unit: 'h' } }
  columns?: Record<string, { role?: ColumnRole; agg?: AggKind }>
  includeViews?: string[]
}
```

`overrides` 与 §3.1 的 `SchemaSpec.overrides` 是同一份 `LayoutOverrides`（`units` 的键按规范化视图的列 key 优先；重名表头仅在不歧义时按 header 名匹配，否则 warning `structure.ambiguous-column-key`）。
通用确认机制区分阻断/非阻断：`confirmations[].blocking`（结构/边界不清为 true；单位/口径待确认为 false）；仅 `blocking` 才阻断整体聚合。
同 `(ref, hash, planVersion)` 缓存 Plan（含用户 overrides；TTL 与条数有上限；hash 变化/文件改/进程重启失效）；响应回显 `planVersion` 与 `appliedOverrides`，旧 cursor/plan 失效。

#### 2.9.9 通用性对照（同一套管线如何覆盖不同样例）

| 样例 | 管线输出 |
| --- | --- |
| 截图周报堆叠 | 5 个重复子块 → `repeated-cards` → `records`/`items`/`fields` 视图；标题解析 period；括号数字 `unitUnknown` → 提问 |
| 单张报销单（标签-值互晒/上下） | `key-value` → `fields` + `records` 视图 |
| 平表 + 右侧汇总块 | 两个子块 → `flat` + `summary`（`mixed` 容器） → 汇总不参与明细聚合 |
| 地区×月份交叉表 | `matrix` → `melted` 视图（地区, 月份, 值） |
| 缩进/多级大纲 | `outline-list` → `items` 带 `level/path`，可汇总到各级 |
| 并排多张表 | 空列切分 → 多 `RegionSchema`（均 `flat`） |
| 表单里的多行说明 | `text`/`raw` 视图保留，不丢原文 |
| 带多级表头/小计行的脏平表 | `flat` + 表头带/小计行绑定（§2.3/§2.4） |

验收不要求为每种布局写枚举分支，而要求：**每个样例的 Plan + Views 能被正确识别，且
后续 `profile/aggregate` 只依赖视图**；新增一种新布局只需要补抽取原语/权重，不改分析引擎。

### 2.10 与原生 Office 的对照（参考架构）

| 能力 | 原生 Excel 的做法 | 本设计的对应件 |
| --- | --- | --- |
| 读取已有结果 | 单元格公式 + 缓存值；打开时只重算脏格，大模型可切手动计算 | `CellProvenance.cached` + `value.cached-formula` warning；默认不重算，只用缓存值并声明 |
| “任意维度”重组 | PivotTable：**一次刷新建透视缓存**（字段字典/记录/聚合），之后拖拽行列/筛选在缓存上重组；缓存可随文件保存，过期需刷新 | `views` + `plan`（规范化视图）+ `aggregate` 下推；已有 `pivotRanges/pivotTables` 识别为汇总输出区，读其单元格缓存值作基线；pivot cache 定义/记录解析为 Phase 4 可选，本期不承诺 |
| 1M 级查询 | Power Query → Data Model（VertiPaq 列存、字典编码、分区）+ DAX 度量；内存换速度 | 引擎侧 `aggregate_rows` 流式哈希聚合 + 字典化分细；sidecar/列式方向对应 `xlsx-large-file-plan.md` |
| 表格范围与汇总行 | Excel Table 结构化引用限数据体；totalsRow 不计入明细 | `SheetMetadata.tables`（headerRowCount/totalsRowCount）+ `excludedRows` / `resolvePivotSource` 同样的“剔除汇总行”语义 |
| 公式重算代价 | 多线程计算、依赖图、避开整列引用/易失函数；大表常需手动算 | 分析仅用缓存值；`recalc` 保持限预算，不在 1M 大表上承诺全量重算 |

**结论**：Excel 也不是对新维度“免费现场算”；它靠 **缓存值 + 透视缓存/列存 + 手动/增量计算** 分层。
本设计同构：先读直接数据/已有汇总（快）；新维度现场聚合走向引擎下推（§3.7），不把二者混为一谈。

> 可参考实现与规范见 §11（仓内/vendor 优先，其次外部开源与 OOXML 规范）。

---

## 3. 命令面与数据结构

保持插件现有词汇：**读仍走 `xlsx.read`**（新增 `what`），不新增第二套读命令；写仍走 `xlsx.apply` / `xlsx.create`。

### 3.1 `xlsx.read` 扩展

`what` 枚举扩展为：

```ts
'context' | 'sheets' | 'range' | 'formulas' | 'find' | 'audit' | 'layout' | 'format'
| 'schema' | 'profile' | 'aggregate'
```

新增参数（`index.ts` 声明 + `commands.json` 由 `pnpm build:xlsx` 重新生成）。**SDK `ArgSpec` 只支持 string/number/boolean/locator/enum，不能声明数组/对象；声明过的参数宿主按 `typeof` 严格校验**：

| 参数 | 类型 | 适用 what | 说明 |
| --- | --- | --- | --- |
| `cols` | `string`（`A,C,E:G`） | `range` / `profile` | 只取/只画像这些列；数组形态只能放在 `spec.cols`（`spec` 不声明）或写成逗号/区间字符串 |
| `maxRows` | `number` | `range` | 本次最多返回行数（默认 500 行且 ≤5000 格；`limit` 不作为 range 别名） |
| `where` | `'all' \| 'formula' \| 'error' \| 'blank' \| 'nonEmpty' \| 'number' \| 'text'` | `range` | 过滤单元格（命中格式，非整行） |
| `cursor` | `string`（不透明） | `range` | 上次结果的 `nextCursor`；不能与冲突参数同用 |
| `limit` | `number` | `profile/aggregate`（以及既有 `find/formulas`） | 行/组数上限；range 用 `maxRows` |
| `range` | `string` | 全部 | 显式区域；不给则用 `schema` 推导的 `dataRange` |
| `spec` | 对象或 JSON 字符串（**不声明**，透传） | `schema/profile/aggregate` | 结构化参数（见下） |

`spec`（对象；接受 JSON 字符串自动解析，与 `xlsx.apply.commands` 同风格）：

```ts
interface SchemaSpec {
  sheet?: string                     // 目标 sheet（不给用 active/首个）
  range?: string
  headerRows?: number[]            // 0-based（相对 sheet），覆盖自动判定
  summaryRows?: number[] | 'none'  // 排除行覆盖
  includeSummaryRows?: boolean
  includeHiddenSheets?: boolean
  includeHiddenColumns?: boolean
  maxColumns?: number              // 默认 200
  overrides?: LayoutOverrides      // 与 §2.9.8 同一份补丁结构（含 units/columns/archetype 等）
}

interface ProfileSpec {
  sheet?: string
  region?: string                   // schema 返回的 region id
  view?: string                     // schema.regions[].views[].id
  range?: string
  cols?: string[] | string
  sample?: number | 'auto'          // 样本行数上限；auto = 内部分层策略
  exact?: boolean                   // 尽量精确（大表无下推时回退 413/too-large）
}

interface AggregateSpec {
  sheet?: string
  table?: string                    // Excel Table 名
  region?: string                   // 区域 id（schema 返回）或 A1 range
  layout?: 'flat' | 'matrix' | 'key-value' | 'repeated-cards' | 'outline-list' | 'text' | 'mixed'  // 弃用/兼容旧值；优先用 view（matrix 旧 layout:'matrix' 映射到 melted）
  /** 选择区域下某个规范化视图（schema.regions[].views[].id）；不传用该区域默认视图。
   *  例如周报块：records / items / fields；矩阵：melted；平表：main。 */
  view?: string
  where?: Array<{ col: string; op: WhereOp; value?: unknown }>
  groupBy?: Array<{ col: string; bucket?: 'year'|'quarter'|'month'|'week'|'day' }>
  measures: Array<{ col: string; agg: AggKind; as?: string }>
  pivot?: { rows: string[]; cols: string[]; measure: string }
  having?: Array<{ col: string; op: WhereOp; value?: unknown }>
  orderBy?: Array<{ col: string; dir?: 'asc' | 'desc' }>
  limit?: number                    // 默认 1000，最大 10000
  offset?: number
  includeSummaryRows?: boolean
  sampled?: boolean                 // 大表无下推时允许显式抽样估算（默认 false → too-large）
}
type AggKind = 'sum' | 'count' | 'countDistinct' | 'avg' | 'min' | 'max'
type WhereOp = 'eq'|'ne'|'in'|'nin'|'gt'|'gte'|'lt'|'lte'|'between'|'contains'|'startsWith'|'endsWith'|'blank'|'notBlank'
```

### 3.2 `schema` 结果

```ts
interface SchemaResult {
  sheets: Array<{
    name: string
    id: string
    hidden: boolean
    veryHidden: boolean
    extent: { rows: number; columns: number; usedRange?: string }
    tables: Array<{ name?: string; range: string; headerRowCount: number; totalsRowCount: number; columns?: string[] }>
    pivotRanges: string[]
    autoFilter?: string
    freeze?: { rows: number; cols: number }
    printArea?: string
    namedRanges: Array<{ name: string; formula: string; sheetScoped?: boolean }>
  }>
  regions: RegionSchema[]
  primaryRegionId?: string
  planVersion: string               // Plan/overrides 缓存版本；响应回显
  appliedOverrides?: LayoutOverrides // 回显本次生效的 overrides（含会话缓存命中的）
  warnings: AnalysisWarning[]
}

interface RegionSchema {
  id: string                        // 稳定 id：`<sheet>!<A1range>` 或 `t:<table>`
  sheet: string
  kind: 'flat' | 'matrix' | 'key-value' | 'repeated-cards' | 'outline-list' | 'text' | 'summary-only' | 'mixed' | 'unknown'
  range: string                     // 整块（含表头/汇总行）
  headerRange?: string
  headerRows: number[]              // 1-based Excel 行号
  dataRange?: string                // 明细区（不含表头/汇总行）
  dataRowCount: number
  dataColumnCount: number
  columns: ColumnSchema[]
  excludedRows: Array<{ row: number; reason: 'total'|'subtotal'|'title'|'blank'|'note'; score: number; evidence: string[] }>
  summaryBlocks: Array<{ range: string; kind: 'input-summary'|'pivot-output'|'notes'; provenance: string }>
  matrix?: { rowDimensions: ColumnRef[]; columnDimensions: ColumnRef[]; measure: ColumnRef }
  archetypes: Array<{ kind: string; score: number; evidence: string[] }>
  /** 可序列化的抽取计划（§2.9.8）：结构、绑定、视图名与置信度 */
  plan: LayoutPlan
  /** 规范化视图（§2.9.6）：profile/aggregate 只对视图操作 */
  views: RelationView[]
  /** repeated-cards 的便捷快照（可选；结构以 views 为准，行数据由 profile/aggregate 现取；仅小表且硬上限 50 行） */
  records?: Array<Record<string, unknown>>
  grain: { candidateKeys: string[]; uniqueRatio: number; duplicateSampleRows: number; sampled: boolean; exact: boolean }
  provenance: { literalRatio: number; formulaRatio: number; cachedFormulaCells: number; pivots: number }
  confidence: number                // 0..1
  evidence: string[]                // `table:Sales`, `autoFilter:A1:J100`, `numFmt:14`, `sample:96% numeric`
  warnings: AnalysisWarning[]
  needsConfirmation: boolean
  confirmations?: Array<{ id: string; blocking: boolean; question: string }>
  questions?: string[]
}

interface ColumnSchema {
  col: string                       // 列字母
  index: number                     // 0-based
  header: string                    // 清洗后的列名（多级用 `/`）
  role: 'dimension' | 'measure' | 'text' | 'id' | 'time' | 'helper' | 'unknown'
  type: 'number' | 'date' | 'category' | 'id' | 'text' | 'boolean' | 'empty' | 'unknown'
  key?: boolean
  aggregatable: boolean
  defaultAgg?: AggKind
  unit?: string
  scale?: number
  isRate?: boolean
  hidden?: boolean
  distinctSample?: number
  distinctRatio?: number
  blankRatio?: number
  numericRatio?: number
  dateRatio?: number
  formulaRatio?: number
  typeMismatchRatio?: number
  provenance: ColumnProvenance
  confidence: number
  evidence: string[]
}
```

**`schema` 输出体量上限（避免把 schema 当明细导出）**：`RegionSchema` 不内联行数据；`records?` 仅小表且 ≤50 行；`plan.bindings.labelValue` ≤200 条；`views` 只描述结构与 `sourceRanges`；`schema.data` 序列化体积 > 512KB 时裁剪非必要绑定并 warning `schema.output-truncated`。

`text` 投影（人读，D 级截断约定：任何省略都带标记）：

```text
hash=… size=…
# schema: 数据
sheets=1
primary=数据!A1:J16000 kind=flat header=1 data=A2:J15999 rows=15999 cols=10 conf=0.94
columns:
- A 日期        role=time type=date          conf=0.93  日期格式; sample 100% date
- B 地区        role=dimension type=category conf=0.88  distinct=6/128; 重复值
- C 金额(元)    role=measure type=number     conf=0.91  96% numeric; 默认 sum; 表头关键词: 金额; unit=元
…
excludedRows: 16000 合计 (total, 0.90)
summaryBlocks: F1:H5 input-summary (formula)
grain: keys=[A,B,E] unique=0.998 (sampled)
warnings:
- profile.sampled: …（或 structure.low-confidence: …）
```

### 3.3 `range` 分页与投影参数

- **默认（不传 `where`）**：输出仍以制表符行呈现，`cols` 仅保留指定列（按输入顺序/列序）并带表头行；`data` 为 `{ source, complete, nextCursor?, rows: Array<{ row: number; cells: Array<{ ref, text }> }> }`。
- **传 `where` 时**：返回命中单元格列表 `data.cells: Array<{ ref, value, formula? }>`（与 GenOffice `sheet read --where` 对齐），不返回整行网格；`text` 只做摘要/定位（不再同时承诺 TSV 整行）。`where:'formula'` 走公式索引/扫描（wasm 用 `read_formula_cells` 结果按 range 过滤并分页；索引未完成则 `complete:false` + warning `engine.indexing-incomplete`）。
- `maxRows`：默认 500（≤5000 格）；`nextCursor` 为不透明 base64 JSON：`{v:1,sheet,range,startRow,cols,where,lastRow,hash,docRev?,structureEpoch?}`；服务端校验 `hash`（live 模式还有 `docRev/structureEpoch`）与边界不变（变了 → `command.stale` 提示重读）。**游标只做不透明/校验，不是加密签名，不宣称防篡改**；如需防伪另加 HMAC。
- 截断必须可续：只要还有行未返回，`data.complete=false` 且带 `nextCursor`；`text` 末尾写 `…(truncated, nextCursor=…)`，禁止只写“已截断”让调用方无路可走。
- 大表（wasm 路径）同样实现 `cols/maxRows/where/cursor`，窗口估算按“返回格数 ≤ `MAX_RANGE_CELLS=5000`（可提升到 10000，需与渲染端对齐）”切行。
- 小表 TS 路径与 wasm 路径返回同形 `data`（`source` 区分），并有 parity 测试。

### 3.4 `profile` 结果

```ts
interface ProfileResult {
  sheet: string
  region?: string
  range: string
  rowCount: number                  // 明细区总行数（来自 schema）
  coverage: Coverage                // exact / sampled
  columns: Array<{
    col: string
    header: string
    role: ColumnRole
    type: ColumnType
    nonEmpty: number
    blanks: number
    blankRatio: number
    typeCounts: { number: number; text: number; boolean: number; date: number; error: number; formula: number }
    distinct?: number                 // 精确时给；采样时给 distinctSample + capped
    distinctCapped?: boolean
    topValues?: Array<{ value: string; count: number }>   // 最多 10，采样时为近似
    numeric?: { min: number; max: number; sum?: number; mean?: number; sampled: boolean }
    date?: { min: string; max: string; granularity?: 'day'|'month'|'quarter'|'year' }
    formulaCells?: number
    errors?: Array<{ address: string; value: string }>    // 最多 20（示例）
    typeMismatch: number
    provenance: ColumnProvenance
    warnings: AnalysisWarning[]
  }>
  grain: RegionSchema['grain']
  warnings: AnalysisWarning[]
  truncated?: boolean
}
```

- 精确画像条件：小表 TS 全量；或大表在 Phase 2 有适配器下推（`profile_rows` / 等价）时全量扫描。否则**采样**并在 `coverage.kind='sampled'`、warning `profile.sampled`。注意：`aggregate_rows` 的 `rows` 参数受稀疏行 ≤512 限制，只能用于采样，不能替代精确全表 `profile_rows`；若 Phase 2 未实现 `profile_rows`，大表 `exact:true` 只能回 `command.too-large` 或显式降级采样。
- 采样策略：`first 32 + last 32 + 64 evenly spaced rows`（避开 excludedRows）；列 > 200 时按 `cols` 或前 200 列。
- 数值列采样时 `numeric.sum/mean` 标 `sampled:true`，不允许在回复里当成精确总额；精确总额用 `aggregate`。
- 公式/错误计数：采样时同样标 `sampled:true`；错误单元格给样例地址（locator 可直接用于 `xlsx.locate`）。

### 3.5 `aggregate` 结果

```ts
interface AggregateResult {
  sheet: string
  region?: string
  range: string
  layout: string                    // 主原型（flat/matrix/key-value/repeated-cards/outline-list/...）
  view?: string                     // 实际使用的视图 id
  columns: Array<{ name: string; role?: string; source?: string }>
  rows: Array<Array<string | number | boolean | null>>
  totalGroups: number
  totalGroupsApproximate?: boolean   // 下推无法精确返回组数时
  truncated: boolean
  nextCursor?: string                 // 分组结果分页（规则 9）
  planVersion?: string
  appliedOverrides?: LayoutOverrides
  scannedRows: number
  coverage: Coverage
  applied: {
    where?: AggregateSpec['where']
    groupBy?: AggregateSpec['groupBy']
    measures?: AggregateSpec['measures']
    pivot?: AggregateSpec['pivot']
    bucket?: string[]
  }
  excludedRows: RegionSchema['excludedRows']
  lineage: {
    ref: string
    hash: string
    regionRange: string
    engine: 'wasm' | 'ts' | 'pushdown'
    excludedRowsHash?: string
    notes: string[]
  }
  warnings: AnalysisWarning[]
}
```

语义规则（必须写进实现与测试）：

1. **默认区域** = `schema.primaryRegion.dataRange`；仅当存在 `confirmations[].blocking === true`（结构/边界不可判定）且无 overrides 时，`aggregate` 拒绝 `command.invalid` 并提示先 `schema`/确认（防误算）。`blocking:false`（如 `unitUnknown`）不阻断整个聚合，只影响对应列的聚合。
2. **排除汇总行**：默认排除 `excludedRows` 与 `summaryBlocks`；回显到 `excludedRows`。
3. **空值/错误/类型不符**：`sum/avg` 跳过非数值与错误并计数（`warnings` 里给 skipped 数量）；`count` 默认计非空，`countDistinct` 忽略空；不把错误值当 0。
4. **公式列**：用缓存值并 warning `value.cached-formula`（`cached:true`）；若单元格无缓存值（`<f>` 无 `<v>`）→ 按空/不可计算，计入 skipped 并 warning `value.formula-uncached`。
5. **日期分桶**：`bucket` 支持 year/quarter/month/week/day，按工作簿 `date1904` 正确换算序列日期；无法解析的日期值归入 `null` 桶并在 warnings 计数。
6. **矩阵**：默认使用 `melted` 视图（`spec.view:'melted'`；兼容旧 `layout:'matrix'` 作为别名）按 `(rowDims…, colDim values…)` 展开；列维度展开上限 `AGG_PIVOT_MAX_COLUMNS=200`，超出截断并 warning；矩阵的 `input-summary` 行列（合计/总计行/列）仍按标签/位置识别并排除。
7. **分页**：分组结果按 `orderBy` 排序后 `limit/offset` 切片；`totalGroups` 为未切片前组数（若下推无法返回总组数则标注 `totalGroupsApproximate`）。
8. **高基数维度**：`groupBy` 一个 `distinctRatio > 0.9` 且样本 distinct > 500 的列 → 允许但 warning `aggregate.high-cardinality-group`；结果 `truncated` 更可能为 true，提示先过滤/分桶。
9. **输出上限**：结果行 ≤ `AGG_MAX_ROWS=10000`、每行/单元格长度受限；超限 `truncated:true` + `nextCursor`（分组结果分页）。分组基数上限 `AGG_MAX_GROUPS=100000`（下推/JS 共用）：超限时按 `orderBy + limit` 返回 Top-N（`truncated:true` + warning `aggregate.group-limit`，`totalGroupsApproximate:true`）或拒绝 `command.too-large`；不承诺 spill。
10. **禁止在响应里塞原始明细**：`aggregate` 只返回聚合/样本；需要明细用 `range` 分页（`aggregate.includeSourceRows` 不支持）。
11. **非平表布局（§2.9）**：所有聚合都先落到区域的规范化视图（`spec.view`；不传用默认视图）。`flat` 用 `main`；`matrix` 用 `melted`；`key-value`/`repeated-cards` 用 `records`/`items`/`fields`。`unitUnknown:true` 的列（如无单位括号数值）默认 `aggregatable:false`，未通过 overrides 确认单位/口径时对其做 `sum/avg` 拒绝 `command.invalid` 并提示确认；解析失败的 period/标题保留原文并 warning，不补造。
12. **非平表大表**：下推 `aggregate_rows` 只理解 flat 数值列；`records/items/fields/lines` 等 TS 抽取视图在大表上无下推路径 → 只允许小表精确；大表仅 `sampled:true` 显式抽样或 `command.too-large`（不纳入 1 分钟精确承诺）；大矩阵 `melted` 下推为 Phase 4 可选。

### 3.6 执行路径选择（同一命令两种引擎）

| 场景 | 判定 | 结构/画像 | 聚合 |
| --- | --- | --- | --- |
| 小表 | `tsParseBudget.exceeded === false` | TS 全量视图（准确） | TS 全量内存计算（快） |
| 大表 + wasm 可用 | `exceeded === true`，wasm 可用 | meta + 探测读 + 分层抽样 | Phase 2：Rust `aggregate_rows` 下推；无下推时：`sampled` 显式抽样 或 `command.too-large` |
| 大表 + 非 flat 视图（`records`/`items`/`fields`/`lines`） | 无抽取下推 | 仅小表精确；大表 `sampled:true` 显式抽样或 `command.too-large` | 同左；不纳入 1 分钟精确承诺 |
| 大表 + wasm 不可用 | 引擎不可用 | 直接失败 `engine.unavailable`（可附可获得的 meta 摘要作为错误说明）；不返回半成品、不触发 TS 整包解析 | `command.too-large` / `engine.unavailable` |
| 有页面租约 | `leaseOf(ref)` | Phase 3：页面 live（小表/完整加载表）；否则磁盘 + `live-edits-not-included` warning | 同左；写回仍走页面命令 |

**下推（Phase 2）**：新增 Rust 命令（经 `scripts/build-wasm.mjs` 副本 + 锚点注入，不改 submodule）：

```text
请求：{ command:'aggregate_rows', sessionId, sheetId, bounds, rows?:number[],
        date1904?: boolean,
        columns?: Array<{ column:number; type:'number'|'date'|'text'|'id'|'boolean'|'unknown'; numFmt?: string }>,
        filters?: FilterCriteria, groupBy?: [{column, bucket?}],
        measures?: [{column, agg, as?}], having?, orderBy?, limit?, offset?,
        maxGroups?: number }   // 给 rows 时为抽样模式（≤512 行）
响应：{ rows:[[...]], columns:[...], scannedRows, totalRows, complete,
        groupsTotal?, totalGroupsApproximate?, truncated?, nextCursor?,
        skipped:{nonNumeric, errors, blank, formulaUncached}, formulaCellsUsed, groupsDropped? }

profile_rows（大表精确画像，Phase 2 可选但承诺前必须实现）：
请求：{ command:'profile_rows', sessionId, sheetId, bounds, columns?: number[], maxDistinct?: number }
响应：{ scannedRows, totalRows, complete, columns:[{ column, nonEmpty, blanks, typeCounts, distinct?,
        distinctCapped?, topValues?, numeric?, date?, formulaCells?, errors?, typeMismatch }] }
```

- **列类型/格式必须显式传递**（或由引擎按 session styles 解析）：Rust `CellValue` 是 untagged String/Number/Bool，日期实际是数字 + `numFmt`；不传列类型/数字格式/`date1904` 就无法正确做日期分桶、百分比/单位归一和 JS/Rust parity。错误值按错误字符串集合识别；公式无缓存值（`formula` 且无 `value`）计 `formulaUncached`。
- `rows` 仅用于抽样（稀疏行 ≤512、严格递增、落在 bounds 内）；精确大表画像需要单独的 `profile_rows`，未实现时 Phase 2 只能返回采样 + warning 或 `command.too-large`。
- JS/Rust 语义 parity 必须覆盖：字符串 `where`（大小写/前后缀/本地化数字）、空值/错误/公式无缓存、`countDistinct` 哈希口径、日期跨年/`date1904`、NaN/除零、`having`/`orderBy` 稳定排序。
- 复用引擎的 chunk 索引与类型转换；`sum/count/countDistinct/avg/min/max` 先做；`median` 需要保留值数组，列为后续/不承诺。
- 结果只回聚合，不整表回传；内存访问顺序按 chunk，不新建整表数组。
- 未重建 wasm 前：`wasm-read.ts` 捕获“未知命令/不支持”→ 走 fallback（有预算的小/中表 JS 窗口聚合；超预算按 `sampled` 或 `too-large`），并在 `warnings` 标 `aggregate.pushdown-unavailable`。
- 同批次可选的性能优化：用现有 `filter_rows` 的 `page`（值计数分页）做 `countDistinct/topN` 的精确路径，无需改 Rust；但跨列 group-by 仍需要新命令。

**超时/取消**：分析请求的超时/取消**依赖 `xlsx-large-file-plan.md` G4**（`EngineRequestOptions.timeoutMs`）；当前 `WasmEngine.invoke` 无超时参数、`wasm-worker` 串行同步，Phase 0a 必须先实现/合入 G4（改 `wasm.ts`/`wasm-worker.ts`，超时 terminate+回收 session/worker，或按 G4 方案），并在 `state.ts` 给页面请求按 what 设置超时（不能固定 30s 卡死 aggregate 60s）。默认预算：`schema 10s`、`profile 30s`、`aggregate 60s`、`range/find 10s`（可被 `scope.settings.get('xlsx.analysis.timeouts')` 覆盖）；超时返回 `engine.timeout` + 建议缩小范围/改用采样。

- **计时口径**：上述预算从会话已 `open` 且索引可用后开始计；首次冷 `open`/索引按 large-file-plan 的 `open`/`read_range` 预算单独计（如 open 60s、首 range 30s），不计入 `schema ≤10s`；冷启动慢时返回 `open` 耗时说明或 `coverage.partial`，不把未索引部分当空。
- **TS 路径**：`analysis/*` 的布局/画像/聚合重计算不得同步阻塞主进程：小表（≤`SCHEMA_EXACT_CELLS`）可同步但受预算限制，超出走分片让出事件循环或 worker；`TS_PARSE_MAX_CELLS=150_000` 仍是整包解析上限。

### 3.7 1 分钟分析时延目标与预算

**定义**：从助手/用户发起分析到得到可用结果（`schema` → 必要的 `profile`/`aggregate`/`range` → 结论），目标 **≤ 60 秒**；其中单次命令预算：`schema ≤ 10s`、`profile ≤ 30s`、`aggregate ≤ 60s`、`range/find ≤ 10s`、报告物化 ≤ 10s。**预算口径**：均指会话已 `open` 后的命令耗时；冷 `open`/首次索引单列（见 §3.6），端到端 60s 目标不含冷 open（冷启动场景须在结果里说明实际 open 耗时）。

**两条路径，两种保证**：

| 场景 | 1 分钟内能否出结果 | 前提 / 原因 |
| --- | --- | --- |
| 读已有直接数据（汇总区/公式缓存/透视输出） + `schema` + 少量 `range`/`find` | ✅ 可以（秒级） | 不扫全表；只需要维度/表头探测与汇总区读取 |
| 采样画像（`profile` 采样）、小窗口明细 | ✅ 可以（秒级） | 只读分层样本；带 `coverage.kind='sampled'` 与 warning |
| 中等大表（≈ ≤50 万行 / ≤100 MB / ≤5M 格）的精确聚合 | ⚠️ 目标 10–40s，需引擎下推已实现 | 现有 wasm 实测：50 万行/5M 格冷 open≈6s + 首次 range≈12s（另计）；聚合必须下推，不能回传明细 |
| 1M 行 × 10–20 列（100–300 MB）的**新维度**精确聚合/多维度汇总 | ❌ 当前不承诺 1 分钟 | 需同时具备：`aggregate_rows` 下推 + 原生 sidecar（大文件计划 Phase 3，wasm 单线程/无 progressive/不可取消/4GB 上限）+ 放开 `MAX_FILE_BYTES=150MB` + 单趟多度量 + 仅缓存值；即使齐备，60s 是待基准验证的目标而非保证 |
| TS/JS 整包解析 | ❌ 不可行 | 实测 5M 格 ≈332s / 2.7GB；设计上 8MB/15 万格预算直接拒 |
| 公式全量重算 1M 行 | ❌ 不承诺 | 受限 `RECALC_MAX`（64MB/2M 格）；分析只用缓存值并声明 |

**达成 1 分钟的必要条件（按依赖顺序）**：

1. `aggregate_rows` / `profile_rows` 引擎下推（Phase 2）——单趟扫描同时算多个度量，不把明细 JSON 回传宿主；精确大表画像必须实现 `profile_rows`（不能拿 `aggregate_rows.rows` 代替全量）；
2. 流式聚合实现：按 chunk 增量累加哈希组；组基数上限 `AGG_MAX_GROUPS=100000`（与 §3.5 规则 9 一致；Top-N×`orderBy+limit` 或拒绝，不承诺 spill），`countDistinct` 内存预算；
3. 原生 sidecar（依赖 `xlsx-large-file-plan.md` Phase 3）：1M 大文件主路线；wasm 仅作小/中表与降级；
4. 体积限制分层（同大文件计划 D3）：流式路径放开上限（如 1GiB），整份进内存路径保持小上限；
5. 超时/取消/崩溃恢复（G1/G4）：超时回收、可取消、worker/sidecar 崩溃只失一个请求；
6. 缓存值语义：公式结果用文件缓存值并标 `value.cached-formula`；无缓存公式跳过并计数；
7. 复用已有汇总输出区：读 `summaryBlocks` 范围内的单元格缓存值（含透视输出区，秒级）；pivot cache 定义/记录解析为 Phase 4 可选，未实现前不承诺直接读 pivot cache。

**硬基线（待基准验证后写死）**：`1M×10、SSD、无重算、单次 groupBy+多度量、sidecar` 下 `aggregate ≤ 60s`；不达标则默认输出 `sampled` 估算或明确拒绝，不用“看似精确”的后果。未达条件的场景必须在 `warnings`/`coverage`/`text` 里说明是基于样本还是基于缓存值。

排查：若宿主的插件命令存在全局超时/大响应限制，需另开工单（L1，非 SDK）；本设计保持聚合响应小、长任务在插件 worker 内超时自管。

---

## 4. 物化、报告与血缘

### 4.1 原则

1. **源文件只读**：分析命令不写任何字节；要物化必须显式调用 `xlsx.create` / `xlsx.apply`。
2. **默认写新文件**：报告工作簿用 `xlsx.create` 新建（单文件域内，父目录存在、目标不存在）。
3. **写当前工作簿**：仅当用户明确要求；小表可无页面 `apply`，大表按现有约束需打开页面（`xlsx.apply` 无页面会 `command.too-large`）。
4. **公式/快照分场景（不在新建报告里写跨簿公式）**：
   - **写当前源工作簿的新 sheet**：可写公式（`SUMIF`/`COUNTIF`/`AVERAGEIF`/`SUBTOTAL`），引用同工作簿源区域；需页面/引擎重算后才有缓存值；未重算读取时必须带 `value.formula-uncached` warning；
   - **新建报告工作簿（`xlsx.create`）**：汇总表写**静态值快照**（provenance `generated`，带 lineage/coverage），不得写引用源工作簿的外部公式（无法计算/无缓存值）；
   - 透视类结果在无页面场景写成静态值并标注“快照，刷新需重算/重开页面”；不要伪造透视表对象。
5. **血缘写进报告**：报告的「说明」表（或首表头部）固定列出来源 `ref`、`hash`、区域/表头/排除行、过滤/分组/度量、引擎、`coverage`、生成时间。响应里同样返回 `lineage`。
6. **不改源数据**：清洗类分析另存「清洗结果」表/工作簿，原表保留，日志逐行可回溯。

### 4.2 报告工作簿模板（分析类）

沿用 GenOffice `data-cleaning` / `data-analyst` 的技能结构，落到 WorkOffice 单文件：

| sheet | 内容 |
| --- | --- |
| `说明` | 来源/哈希/区域/表头/排除行/引擎/覆盖度/警告/单位口径 |
| `结论` | 3–5 条结论（观察 + 数字 + 依据；适合模型写入文本） |
| `汇总` | 聚合结果（groupBy/measures/pivot）；新建报告工作簿写静态值快照（标 `generated`/lineage）；仅写当前源工作簿新 sheet 时写公式并声明缓存状态 |
| `明细(可选)` | 抽样/筛选后的明细快照（标注行数上限与覆盖度） |
| `规则/日志(可选)` | 清洗/筛选规则与每步影响行数 |

---

## 5. 模块与文件清单（全部在 `packages/xlsx/**` + 文档/脚本）

### 5.1 新增

| 路径 | 职责 |
| --- | --- |
| `src/engine/analysis/types.ts` | 上述所有 TS 接口（Schema/Profile/Aggregate/警告/覆盖度/spec） |
| `src/engine/analysis/limits.ts` | 分析预算常量（`SCHEMA_PROBE_CELLS=25_000`、`SCHEMA_SAMPLE_CELLS=26_000`、`SCHEMA_EXACT_CELLS=50_000`、`AGG_MAX_ROWS=10_000`、`AGG_MAX_GROUPS=100_000`、`AGG_FALLBACK_MAX_CELLS=200_000`、超时），后续可并入 engine/limits.ts |
| `src/engine/analysis/layout/blocks.ts` | 纯函数：原子块（内容连通域/合并区/空行空列分隔/样式带）、子块分解 |
| `src/engine/analysis/layout/features.ts` | 纯函数：块特征向量（相对样式、类型分布、行/块模板相似度、重复计数、轴线候选） |
| `src/engine/analysis/layout/archetype.ts` | 多标签原型打分（flat/matrix/key-value/repeated-cards/outline-list/text/summary/mixed）+ 子块分解 |
| `src/engine/analysis/layout/primitives.ts` | 通用抽取原语：轴线/表头、重复单元切分、标签-值绑定、列表/层级、日期/数值/单位归一、汇总排除 |
| `src/engine/analysis/layout/extract.ts` | 原型适配器：从块 + 原语产出规范化视图（RelationView）与行提取器（可下推/分页） |
| `src/engine/analysis/layout/plan.ts` | LayoutPlan 生成/应用 overrides/序列化/缓存键；置信度与 questions |
| `src/engine/analysis/structure.ts` | 平表/matrix 专门逻辑收归为适配器（flat/matrix 原语组合）；保留表头/汇总/矩阵函数供适配器调用 |
| `src/engine/analysis/classify.ts` | 纯函数：列角色打分、单位解析、粒度/键推断、置信度聚合 |
| `src/engine/analysis/sample.ts` | 采样器：从 TS view 或 wasm `read_range`（含稀疏 `rows`）取探测/样本格，预算控制 |
| `src/engine/analysis/profile.ts` | 画像计算（精确/采样/下推三路适配），统计与 warning 生成 |
| `src/engine/analysis/aggregate.ts` | spec 校验、schema 对齐、默认聚合/矩阵 melt、下推调用、JS fallback |
| `src/engine/analysis/render.ts` | `text` 投影渲染（截断/警告标记）与 cursor 编解码 |
| `src/engine/analysis/cursor.ts` | range/aggregate 游标（base64 JSON + hash/docRev/structureEpoch 校验；不宣称防篡改，防伪需 HMAC） |
| `src/shared/analysis-spec.ts` | spec 的轻量校验/归一（引擎与单测共用，不依赖 Node API） |
| `tests/helpers/analysis-fixtures.mjs` | 生成夹具工作簿（见 §7） |
| `tests/schema.test.mjs` · `tests/profile.test.mjs` · `tests/range-cursor.test.mjs` · `tests/aggregate.test.mjs` · `tests/schema-large.test.mjs` | 回归 |
| `scripts/benchmark-analysis.mjs`（可选） | 大表 schema/profile/aggregate 耗时与调用次数基准 |
| `rust/xlsx-engine/aggregate.rs`（Phase 2） | 下推实现（副本注入，不在 submodule） |

### 5.2 修改

| 路径 | 改动 |
| --- | --- |
| `src/engine/index.ts` | `xlsx.read` 的 `what` 枚举/参数声明与 summary；运行 `pnpm build:xlsx` 重生成 `commands.json` |
| `src/engine/commands/read.ts` | 路由新 what；保留 token 首行；**新 what 在页面租约下遇 `command.unsupported` 一律回退磁盘**（带 `live-edits-not-included` warning，按 `lease.dirty` 决定是否强调）；挂 warnings/coverage/nextCursor |
| `src/engine/read.ts` | TS 路径的 schema/profile/aggregate + range 新参数；导出的投影复用 |
| `src/engine/read-wasm.ts` | wasm 路径同形投影；探测/稀疏行读取；range cursor/cols/where |
| `src/engine/wasm-read.ts` | 补 `WasmSheetMeta/WorkbookMeta` 字段透传；稀疏 `rows` 支持；新增 `read_row_outline`、`aggregate_rows`/`profile_rows` 包装与不支持兜底；超时选项 |
| `src/shared/xlsx-parse.ts` / `src/shared/workbook.ts` | TS 小表路径补齐 tables/pivotRanges/pivotTables/freeze/definedNames/printArea/autoFilter/outlineLevel/date1904，与 wasm meta 同形（或统一经 `SheetMetaView` 合并） |
| `src/engine/wasm.ts` / `src/engine/wasm-worker.ts` / `src/engine/state.ts` | 实现/接入 G4：`invoke(req,{timeoutMs})`、超时 terminate/回收 worker 与 session、页面请求按 what 可配置超时（30s → 60s+） |
| `src/engine/wasm-contract.ts` | 扩展类型（tables/pivot/freeze/definedNames/hidden/outline/printArea/date1904） |
| `src/engine/read-layout.ts` | 复用/抽取样式与数字格式解析，供 classify 使用（避免重复实现） |
| `src/page/agent.ts` / `page/bridge.ts` / `commands/page.ts` | Phase 3：页面 live 支持（小表）；不支持时返回 `command.unsupported` 让引擎带 warning 回退 |
| `scripts/build-wasm.mjs` | Phase 2：注入 `aggregate.rs` 与 protocol 锚点；失败要响亮；重编后按既有流程处理 `wasm.lock.json`（不在本仓伪造哈希，见 `genoffice-optimization-plan.md` R1 附加） |
| `skills/xlsx/SKILL.md` | 目标态提示词（§8） |
| `README.md` / `packages/xlsx/README.md` | 命令面与边界更新（`pnpm build:xlsx` 后 `pnpm verify:readme`） |
| `scripts/verify.mjs` / `audit-features.mjs` | 断言新 what/参数与 `commands.json` 对齐；可选把分析原语计入审计清单 |
| `src/engine/resource.ts`（可选） | 资源检索对超大表可返回 schema 摘要 note（仍不整包解析） |

依赖方向：`analysis/*` 的判定/校验/渲染为纯函数（无 IO、可单测）；IO 与引擎调用留在 `sample.ts` / `read*.ts` / `commands/read.ts`。页面/渲染层不改交互。

---

## 6. 分阶段实施与验收

> 每阶段独立可合并；每阶段结束跑 `pnpm build:xlsx`（生成 `commands.json`/`dist`）→ `pnpm --filter @workstudio/plugin-xlsx typecheck && test && verify` → 根目录 `pnpm verify:readme`；**不得再写 `pnpm gen:commands`（xlsx 无该脚本）**。

### Phase 0a — 元数据双路径 + flat/matrix `schema` + range 分页（最小闭环）

范围：

1. 扩展 `wasm-contract.ts` 类型；把 meta 里的 tables/pivots/freeze/definedNames/hidden/outline/printArea 接到 engine 投影；同时补齐 TS 小表路径（`xlsx-parse.ts`/`workbook.ts`）的同类元数据或显式 `wasmMeta()`，统一 `SheetMetaView`；包装 `read_row_outline` 与 `read_range` 稀疏 `rows`。
2. 实现 flat/matrix 结构层（§2.2–§2.8）：区域切分、表头/多级表头、汇总行/汇总区识别、matrix 判定、列角色 canonical 分类、grain、canonical `views`（flat `main`、matrix `melted`、汇总块 `values`）、`plan` 基本快照与 confirmations（阻断/非阻断）。
3. `xlsx.read { what:'schema', spec? }`；`range` 增加 `cols/maxRows/where/cursor` 并在大/小两条路径同形返回；页面租约下新 what 遇 `command.unsupported` 回退磁盘并带 `live-edits-not-included`。
4. 预算/超时基础：`limits.ts` 固定常量（§5.1）、G4 超时/取消接入（或明确作为合入前置）、页面请求按 what 可配置超时；新错误/警告码与 i18n 文案（只影响 agent 文本与日志，无页面改动）。
5. 回归测试 + 夹具（Phase 0a：clean-table / messy-header / side-by-side / matrix / pivot-sheet / errors-cache / units / no-header / large-analysis 基础）；`commands.json` 重生成；SKILL 目标态暂不启用。

验收（全部通过才进入 Phase 0b/1）：

- `schema` 在 Phase 0a 夹具上：表区/表头/明细区/排除行/矩阵/汇总区判定与断言一致；`confidence/evidence/confirmations/questions` 存在；
- 含 Table 的夹具**零单元格探测**即得出表头/汇总行（TS 与 wasm 两条路径都有 parity 测试；wasm 不可用时给 `structure.meta-unavailable` 降级说明，不假装权威）；
- `range` 大文件分页：2 页覆盖全部行、无重复无遗漏、`complete` 正确、hash 变化后旧 cursor → `command.stale`；`where` 返回 `data.cells` 列表；大小路径 `data` 同形；
- 大文件 `schema` 的 wasm `read_range` 调用次数 ≤ `SCHEMA_PROBE_CALLS`、探测格数 ≤ `SCHEMA_PROBE_CELLS`（25,000）、采样格数 ≤ `SCHEMA_SAMPLE_CELLS`（26,000），不触发 TS 整包解析（日志/断言）；
- 有页面租约时新 what 回退磁盘必须带 `live-edits-not-included` warning；
- `pnpm build:xlsx` 后 `typecheck/test/verify/verify:readme` 全绿；`editor-diff --check` 干净（本阶段不碰 `src/editor`）。

### Phase 0b — 通用布局与规范化视图（实验性，独立验收）

范围：

1. 实现 `analysis/layout/*`（§2.9）：`blocks.ts`、`features.ts`、`archetype.ts`、`primitives.ts`、`extract.ts`、`plan.ts`；覆盖 `key-value`、`repeated-cards`、`outline-list`、`text`、`summary`、`mixed` 原型与子块分解，产出 Plan/Views。
2. 与 `classify.ts`/`sample.ts`/`render.ts`/`cursor.ts` 衔接；`aggregate/profile` 只面向规范化视图。
3. 新原型默认受 feature flag（如 `xlsx.analysis.layout.experimental`）或低置信度强制确认保护；不把未经 golden corpus 验证的布局用于默认自动聚合。
4. 建立**独立 golden corpus**（至少包含非实现者编写的真实/脱敏样例），并记录结构识别的 precision/recall 或人工复核结果；自造夹具仅作回归补充。

验收：

- Phase 0b 夹具（weekly-report / kv-form / outline / mixed-sheet）与 golden corpus 的 `kind/archetypes/plan/views` 与预期一致；错误样例必须落到 `unknown` + 问题 + 不自动聚合，不得硬猜；
- 每个 `profile/aggregate` 只依赖 `views`（不直接读原布局）的行为有测试；
- 不回归 Phase 0a 的结构/range 验收；
- `confidence/evidence/confirmations` 存在且 blocking 语义正确（weekly-report 的 `unitUnknown` 为 `blocking:false`，不阻断 `records/items` 聚合）。

### Phase 1 — `profile`（统计与覆盖度）

1. `profile.ts`：精确（TS）/采样（wasm）；统计类型、空值、基数（Set 上限）、topN、数值区间、日期范围、错误/公式计数、类型不符；支持 `ProfileSpec` 的 `sheet/region/view`；
2. `xlsx.read { what:'profile', spec }`，与 schema 共用区域、视图与排除行；
3. 警告/覆盖度语义（`profile.sampled`、`value.cached-formula`、`column.type-mismatch`、`profile.distinct-approximate`）；
4. 精确大表画像依赖 Phase 2 的 `profile_rows`；未实现时 `exact:true` 明确 `command.too-large` 或降级采样（不得把 `aggregate_rows.rows` 当全量）；
5. 测试与（可选）基准脚本。

验收：

- 小表精确画像与夹具真值逐项一致；
- 大表采样画像带 `coverage.kind='sampled'` 且 `warnings` 明确；采样行数 ≤ 预算；
- 混合类型/错误值/日期/百分比/单位夹具覆盖；
- 与 `schema` 的列角色一致（parity 测试）。

### Phase 2 — `aggregate`（JS 窗口 + Rust 下推）

1. `aggregate.ts`：spec 校验、默认区域、阻断/非阻断确认、排除行、where/groupBy/measures/pivot/having/orderBy/limit/offset、矩阵默认 `melted` 视图、结果信封与 lineage；`AGG_MAX_GROUPS=100000` 超限语义；
2. JS fallback：小表 TS 全量；中等表（≤ `AGG_FALLBACK_MAX_CELLS = 200_000`）按窗口 `read_range` 流式聚合；超出且无下推 → `sampled:true` 显式抽样或 `command.too-large`；非 flat 大表只允许抽样/拒绝；
3. Rust `aggregate_rows`（副本注入 + 锚点；`build-wasm.mjs` 重建；`wasm-read.ts` 包装 + 不支持兜底），协议按 §3.6 带列类型/`numFmt`/`date1904`/分页/组上限；`profile_rows` 用于精确大表画像（若不实现则正文必须保持“大表 exact 只采样/拒”的口径）；
4. 超时预算与取消（G4 超时回收；schema/profile/aggregate/page 各自可配置）；
5. 测试：聚合真值、过滤/分桶/去重计数/平均/求和的空值与错误/无缓存公式跳过、矩阵 melt、分页与 `totalGroups`、`AGG_MAX_GROUPS` 超限、无下推 fallback、JS/Rust parity 契约。

验收：

- 夹具上所有 agg 结果与手算真值一致；`excludedRows` 回显；`coverage` 正确；
- 无页面大表（> 200k 格）：`sampled:false` 返回 `command.too-large`（不静默抽样）；`sampled:true` 返回估算并标 sampled；
- 有下推 wasm 时：50 万行夹具的 `aggregate` 不改主进程整包解析、结果 `complete:true`、耗时/调用数记录进基准；wasm 重建产物通过 `verify`；
- 旧 wasm（未含新命令）自动走 fallback 并带 `aggregate.pushdown-unavailable` warning（不得报错崩掉）；
- 精确大表画像（若承诺）：`profile_rows` 与真值一致；未实现时 `exact:true` 明确降级/拒；
- JS/Rust parity：同一夹具下 where/group/bucket/having/orderBy/countDistinct 结果与 skipped 计数一致；
- 时延（**目标/基准，非无条件断言**）：`schema` 在 50 万行夹具上 ≤10s（会话已 open 预热；冷启动另记）；`aggregate` 单次 ≤60s 为目标，未达标必须记录到基准并返回 `sampled`/明确降级，不得伪称精确；1M 行 gated 基准在 sidecar 就绪后验证（§3.7）。

### Phase 3 — 物化/报告 + 页面 live + 提示词落地

1. 报告工作簿模板生成（`xlsx.create` + `xlsx.apply`；小表无页面也可；大表提示需打开页面）；新建报告写静态值快照（`generated` + lineage），仅写入当前源工作簿新 sheet 时写公式并声明重算/缓存状态；
2. 页面侧对 `schema/profile/aggregate` 的 live 支持（小表/完整加载表）；不支持时统一回退磁盘 + `live-edits-not-included`；
3. SKILL.md 切换到 §8 目标态提示词；README/commands 更新；verify/audit 更新；
4. 端到端用例：脏表 → schema → 用户确认 overrides → profile → aggregate → 生成报告工作簿 → `xlsx.read` 复读校验（静态快照无 `formula-uncached`；若同簿写公式则带缓存状态）。

验收：

- 端到端脚本/测试生成报告且报告内「说明」含完整血缘；
- 有页面未保存修改时，结果带 `live-edits-not-included`（或 live 一致），不静默过期；
- `verify:readme` 通过；SKILL 中提到的每个命令/参数在 `commands.json` 存在（可加静态断言）；
- 端到端时延（不含模型文案、热会话且不含冷 open）：5–50 万行夹具的 `schema → profile(采样) → 1 次 aggregate → 报告` 总耗时目标 ≤60s；门禁断言各命令超时/降级正确与耗时不回归，耗时写入基准（单命令上限见 §3.7，不把各上限相加当硬断言）。

### Phase 4（可选）— 体验与深度

- 矩阵 melt 下推 / pivot cache 定义与记录读取进入 schema（行/列/值字段映射；本期仅读输出区缓存值）；
- `filter_rows` 值计数复用为 `countDistinct/topN` 精确路径；
- 1M 行 sidecar 适配（依赖 `xlsx-large-file-plan.md` Phase 3）；届时按 §3.7 验证 1M×10 单次聚合 ≤60s 的硬基线，未达标则保持“采样估算或明确拒绝”的降级。
- 浏览器/页面内分析面板（非本期必须）。

---

## 7. 测试与基准

### 7.1 夹具（`tests/helpers/analysis-fixtures.mjs`，纯 zip/XML 生成，参考 `large-file.test.mjs`）

| 夹具 | 覆盖点 |
| --- | --- |
| `clean-table.xlsx` | Excel Table 元数据（表名/表头/列名/totalsRowCount）、autoFilter、冻结首行、ID/日期/类别/金额/百分比列、隐藏辅助列、底部合计公式行 |
| `messy-header.xlsx` | 标题合并行、空行、两行多级表头（跨列合并）、数据中间小计行、底部总计、右侧注释块 |
| `side-by-side.xlsx` | 空列隔开的两块独立表；小块为汇总块 |
| `matrix.xlsx` | 行列双轴矩阵（月份 × 产品，内部数值 + 合计行列） |
| `pivot-sheet.xlsx` | pivotRanges/pivotTables 元数据 + 输出区；明细区另表 |
| `errors-cache.xlsx` | `#DIV/0!`、文本混入数值列、公式无缓存、外部链接缓存/不可达（引用现有 external-links 夹具） |
| `units.xlsx` | `金额(万元)`、`单价（元）`、`率%`；同列混合单位 |
| `no-header.xlsx` | 纯数据无表头；第一行是数据（验证不盲猜表头） |
| `weekly-report.xlsx` | `repeated-cards`（§2.9 样例）：合并标题行（`2026/11/30周报`，绿底加粗）+ 多行文本块（`组名（8）`、`1、…`、`是否有风险&沟通事宜：无`）+ 空行分隔 5 块；含跨周、单周范围与未解析标题变体 |
| `kv-form.xlsx` | `key-value`：单张报销单/参数表（标签-值同行左右与同列上下、三合并标题、复选框值）→ `fields/records` 视图 |
| `outline.xlsx` | `outline-list`：缩进/outlineLevel 多级工作大纲 + 少量数值列 → `items` 带 `level/path` |
| `mixed-sheet.xlsx` | 同一 sheet：平表 + 右侧汇总块 + 下方说明文字 → 子块分解（`flat` + `summary` + `text`） |
| `large-analysis.xlsx`（gated `XLSX_LARGE_TEST=1`） | 10 万~50 万行生成器；验证探测预算、采样、下推/超时、主进程不解析整包 |

### 7.2 用例矩阵（示例断言）

- **结构**：`schema.regions[0].kind/headerRows/dataRange/excludedRows`；`table` 夹具 `confidence≥0.9` 且 `evidence` 含 `table:`（TS/wasm 两路一致）；`messy-header` 排除小计/总计行；`no-header` `headerRows=[]` + warning；`matrix` `kind='matrix'` + `rowDimensions/columnDimensions`；`side-by-side` 产出 2 个区域且按面积排序；`weekly-report` `kind='repeated-cards'`、5 个 `records`、`items/fields` 数与原文一致、`unitUnknown=true`、`needsConfirmation=true` 且 `unitUnknown` 为 `blocking:false`；`kv-form` `kind='key-value'`；`outline` `kind='outline-list'`；`mixed-sheet` 产出多个子块/视图；所有夹具均输出可校验的 `plan` 与 `views`；未识别布局落到 `unknown` + 问题，不硬猜。
- **golden corpus**：独立样例（非实现者自造）做人工/黄金标注的结构回归与 precision/recall 统计；自造夹具仅作回归补充。
- **角色**：日期→`role=time/type=date`；ID 单调整数/前导零→`role=id/type=id（key）`；金额→`role=measure/type=number` + `sum`；百分比/单价→`measure` + `avg`；隐藏列→`helper`；长文本高基数→`text`；高基数短文本→`dimension` + `key`；混合类型→`measure` + `column.type-mismatch`；单位解析。
- **确认**：`needsConfirmation=true` 时 `questions` 非空且 `confirmations` 区分 `blocking`；`blocking:true` + 无 overrides 时 `aggregate` 拒；`blocking:false`（如 `unitUnknown`）只影响对应列；`spec.overrides` 后 confidence=1、`evidence=['user-override']`、角色/区域按覆盖生效；同 `(ref,hash,planVersion)` 后续 `aggregate` 沿用并回显 `appliedOverrides`；hash 变化失效。
- **range**：`cols` 只返回指定列；`where='formula'` 仅公式格；传 `where` 时 `data.cells` 为列表而非网格；`maxRows` + `nextCursor` 两页无重无漏；大/小路径同形；改文件后旧 cursor 报 `command.stale`；live 模式 `docRev/structureEpoch` 变化也报 stale。
- **profile**：精确模式 `nonEmpty/型别计数/distinct/min/max/topValues` 与真值一致；采样模式 `coverage.kind='sampled'` + warning；错误单元格样例地址可用 `xlsx.locate` 定位。
- **aggregate**：`where+groupBy+sum/avg/count/countDistinct` 与手算一致；汇总行不计入且出现在 `excludedRows`；空值/错误/无缓存公式跳过计数正确；公式缓存值 warning；`bucket:'month'` 跨年正确（含 date1904 夹具）；矩阵默认 `melted` 视图（兼容 `layout:'matrix'` 别名）结果正确；`limit/offset/totalGroups/truncated/nextCursor`；`AGG_MAX_GROUPS` 超限语义；高基数组 warning；仅 `blocking:true` 未确认时拒绝；非平表视图（`weekly-report` 的 `records`/`items`、`kv-form` 的 `records`、`outline` 的 `items`）聚合正确，`unitUnknown` 未确认时仅拒对应列 sum/avg；非平表大表返回 sampled 或 `command.too-large`。
- **性能/预算**：大夹具 `schema` 探测调用数 ≤ `SCHEMA_PROBE_CALLS`（6）、探测格数 ≤ `SCHEMA_PROBE_CELLS`（25,000）、采样格数 ≤ `SCHEMA_SAMPLE_CELLS`（26,000）；不调用 `loadView`；`aggregate` 未下推时超过 fallback 阈值不会整包解析（mock/spy 断言）；超时/取消按 G4 回收并返回 `engine.timeout`。

### 7.3 基准与门禁

- `scripts/benchmark-analysis.mjs`（大夹具）：输出 open / schema / profile / aggregate 耗时、wasm `read_range` 调用数、主进程 RSS、worker RSS、临时磁盘峰值；把基线写进 `docs/xlsx/xlsx-feature-status.md` 或本文附注。
- 1 分钟基准与门禁（§3.7）：**硬门禁**只断言预算/降级语义——超时返回 `engine.timeout`、不静默整包解析、`complete/coverage/truncated` 正确、未达条件返回 sampled/拒绝；**性能目标**由基准脚本记录并与基线比较：读已有直接数据/汇总区 + `schema` 目标 ≤10s（热会话；冷 open 另记）；50 万行夹具 `schema` 目标 ≤10s、单次 `aggregate`（下推）目标 ≤60s（未达标必须记录并返回降级，不伪装成精确）；端到端 `schema→profile(采样)→aggregate→报告` 目标 ≤60s（不含模型文案/冷 open，各单命令上限不相加当硬断言）；1M×10 单次聚合在 sidecar 就绪后目标 ≤60s（否则保持 sampled/拒绝降级）。
- 日常 CI：`pnpm build:xlsx` → `typecheck` + `test` + `verify`，根目录 `verify:readme`；`XLSX_LARGE_TEST=1` 与基准在 nightly/发布前跑并设回归阈值。
- 涉及 wasm 重建时：按既有流程重编并验证 `xlsx-engine.json` 协议版本/哈希；不为了让本地闸门变绿伪造 `wasm.lock.json`。

---

## 8. 提示词优化（SKILL.md）

### 8.1 优化原则

1. **命令词汇少而稳**：只在 `xlsx.read` 增 3 个 `what` + `spec`，不引入一堆新命令；SKILL 用“何时用哪个 what”的决策表。
2. **先结构后数据**：模型的第一反应不是 `range` 整表，而是 `schema` → 决定是否需要 `profile`/`aggregate`/`range`。
3. **强制说清置信度与覆盖度**：低置信度要抽样核对或提问；截断/采样/缓存值必须在结论里体现。
4. **反例显式化**：汇总行重复计数、矩阵列头当字段、默认首行是表头、把采样当全量、把缓存值当重算值。
5. **短句 + 可执行步骤**：每条规则一句祈使句，不写长篇背景；工作流按编号。

### 8.2 目标态提示词（`packages/xlsx/skills/xlsx/SKILL.md` 增量，Phase 3 落地）

frontmatter `description` 改为：

```md
---
name: xlsx
description: 读写工作区里的单个 .xlsx（Excel 工作簿）。命令：xlsx.guide 查 op、xlsx.read 读（含 schema/profile/aggregate/range 分页）、xlsx.create 新建、xlsx.apply 提交命令批。分析表格先看结构再取数。禁止用 write/edit 改 .xlsx。
---
```

在现有「三步循环」「四组命令」之间插入/替换以下章节：

```md
## 分析表格（先看结构，再看数据）

### 决策表：什么时候用哪个读法

| 你要做的事 | 用 |
| --- | --- |
| 还不知道表头/数据区/有哪些列、列是维度还是度量 | `xlsx.read { what: "schema" }`（先做） |
| 看列的类型/空值/去重/公式/错误/数值范围 | `xlsx.read { what: "profile" }` |
| 分组求和/平均/去重计数/透视/Top-N | `xlsx.read { what: "aggregate", spec }` |
| 看某几行/某几列的具体值 | `xlsx.read { what: "range", range, cols, maxRows, where, cursor }` |
| 看合并区/行高列宽/隐藏行列 | `xlsx.read { what: "layout" }` |
| 看样式/数字格式/边框 | `xlsx.read { what: "format" }` |
| 找公式/找文本/结构诊断 | `formulas` / `find` / `audit` |

### 硬规则

1. **先 schema**：任何分析/汇总前先 `xlsx.read { what: "schema" }`；大表绝不先 `range` 整表。只信 `schema.regions[].dataRange` / `columns[].role`，不要把整页 used range 当明细。
2. **汇总行必须排除**：`excludedRows` / `summaryBlocks`（合计、小计、总计、Total、Subtotal、透视输出区）默认不参与聚合；回答里说明排除了哪些行/区。只有用户明确要求才 `includeSummaryRows: true`，并说明已包含。
3. **低置信度先确认**：`confidence < 0.7`、`needsConfirmation: true` 或出现 `structure.*` warning 时，先用 `range` 读表头 1~2 行 + 首尾 3 行核对，或就 `questions` 里最关键的一条问用户；看 `confirmations[].blocking`：`blocking:true`（结构/边界不清）不做自动聚合，`blocking:false`（单位/口径待确认）只影响对应列。不要猜；用户答复后用 `spec.overrides` 固定口径（`range/headerRows/summaryRows/columns/units`）再做后续分析。
4. **矩阵不是明细**：`kind: "matrix"`（行列表头都是维度）时，不能把列头（月份/产品）当字段名；做聚合用默认 `melted` 视图（`spec.view: "melted"`），或先向用户说明矩阵结构。
5. **大表先画像、分页读**：`profile` 看统计；明细用 `range` 的 `cols`/`maxRows`/`where`/`cursor` 分页。看到 `complete: false` / `truncated: true` / `nextCursor` 就继续翻页或缩小范围；**没读完不许说“全部/所有/完整”**。
6. **聚合下推**：分组/汇总用 `aggregate`，不要自己心算几十万行，也不要为了汇总去逐页读全表。结果要检查 `coverage`：`kind: "sampled"` 或 `complete: false` 时，结论必须写明“基于样本/部分行（扫描 N / 共 M 行）”。
7. **公式用缓存值要声明**：warnings 有 `value.cached-formula` / `value.formula-uncached` / 外部链接不可达时，说明结论基于文件里的缓存值（未重算）；不要把缓存值说成实时计算结果。
8. **单位与口径**：`unit`/`scale` 不一致或 `column.mixed-units` 时不要自行换算；按原单位汇报并注明，必要时问用户。百分比/单价/率默认 `avg`，金额/数量默认 `sum` 但用户口径优先。
9. **覆盖与分页**：`nextCursor` 原样回传（不要自己造/改）；文件被改动会回 `command.stale`，重新 `schema`/读取，不要复用旧游标或旧 hash。
10. **页面未保存修改**：结果带 `live-edits-not-included` 时说明“基于磁盘已保存版本”；需要包含未保存修改时先让用户保存或打开页面。
11. **写回隔离与快照/公式**：分析不改源文件；要落报告就新建工作簿（`xlsx.create` + `xlsx.apply`，写「说明」表记录来源 hash/区域/排除行/过滤/分组/度量/覆盖度），新建报告里的汇总写**静态值快照**（不要写跨簿外部公式）；仅当写入当前源工作簿新 sheet 且引擎/页面可重算时才写公式，并说明缓存状态。写前用最近一次 `read` 首行的 hash/token，写后复读校验。无页面时大表写不进去会回 `command.too-large`，不要改用 `write` 绕。
12. **不猜数据**：结构不清楚、被截断、样本不足或列是 `unknown` 时，直接说“不确定/数据不足”，不要补造行、列、单位或结论。
13. **非平表布局**：先看 `schema` 的 `kind` / `archetypes` / `views` / `plan`，**不要自己判“这不是表格所以不能分析”或硬套列表头**。矩阵用 `melted` 视图；`key-value`/`repeated-cards` 用 `records` / `items` / `fields` 视图（`aggregate { spec: { view: "items" } }`）；`outline-list` 用 `items` 的 `level/path`；`text` 只看 `lines`/原文。抽取的字段含义/单位不确定（如括号内数值）先问用户，不要自动求和；汇报时保留源块范围/单元格定位。周报堆叠只是 `repeated-cards` 的一个实例。
14. **小预算探索**：先读直接数据——`schema` 的 `summaryBlocks`、已有汇总/透视输出、公式缓存值；只有回答需要文件里没有的维度组合时才调 `aggregate`，一次只算必要口径（多度量合并成同一次调用），不要对同一大表反复多种 groupBy 全量重算；返回 `coverage.kind:"sampled"` 或 `command.too-large` 时先告知用户口径/限制，别编造精确数字。

### 分析工作流

1. `xlsx.read { what: "schema", sheet? }` → 看 `regions`（kind/dataRange/headerRows/excludedRows/columns[].role）/ `confidence` / `warnings` / `questions`。
2. 需要看分布/质量 → `xlsx.read { what: "profile", spec }`。
3. 低置信度或结构复杂 → 用 `range` 抽样核对，或就 `questions` 问用户；用户答复后带 `spec.overrides` 重跑 `schema`。
4. 算数 → `xlsx.read { what: "aggregate", spec: { where, groupBy, measures, pivot?, orderBy?, limit? } }`。
5. 需要看明细 → `xlsx.read { what: "range", range: dataRange, cols, maxRows, cursor }`。
6. 要交付文件 → 新建报告工作簿（`xlsx.create` + `xlsx.apply`），把结果与「说明」写进去，再 `xlsx.read` 复读校验。
7. 回复：3–5 条结论，每条 = 观察 + 数字（带 `sheet!区域`/单元格定位）+ 依据/建议；附上 `coverage`、排除行、缓存值/单位等注意事项。数据不足就直说。
```

补充：错误/警告处置表（放到「当命令失败」旁）：

| 错误/警告 | 下一步 |
| --- | --- |
| `command.too-large`（aggregate/profile exact） | 缩小 `range`/`cols`；或显式 `sampled: true` 并说明是估算；或打开页面 |
| `structure.low-confidence` / `header-ambiguous` / `grain-unclear` | 抽样核对表头/首尾行；或向用户确认；带 overrides 重跑 |
| `structure.summary-mismatch` | 先核对：是否漏行/多行、单位不同、汇总口径不同、缓存值过期；不要直接下结论 |
| `profile.sampled` / `coverage.kind=sampled` | 结论标注基于样本（N/M 行）；要精确就缩小范围用 `aggregate` 或开页面 |
| `value.cached-formula` / `value.formula-uncached` | 说明基于文件缓存值/未计算；必要时让用户在页面重算 |
| `live-edits-not-included` | 说明基于磁盘版本；需要最新就让用户保存 |
| `command.stale` | 重新读（schema/range），不要复用旧 cursor/hash |
| `aggregate.high-cardinality-group` | 先 `where` 过滤或对日期分桶，再分组 |

### 8.3 当前可立即生效的提示词增量（命令面尚未扩展时）

在 Phase 0a 落地前，先把「先看结构 + 不猜表头/汇总行 + 截断/覆盖」的行为加到现有 SKILL（用现有命令实现）：

```md
## 大表格与数据分析（现有命令下的做法）

- 拿到工作簿先 `xlsx.read { what: "context" }` 和 `sheets`，看工作表清单、used 范围、行/列数、隐藏行列；不要直接 `range` 整表。
- 判断结构：`layout` 看合并区/行高列宽（多级表头、标题行信号）；`sheets` 读每表前 20 行做预览；`format` 看表头/汇总行样式（加粗/填充/边框）与数字格式（日期/货币/百分比）。
- 表头与明细边界：用 `range` 只读前几行（如 A1:Z5）+ 首尾少数行确认；不要把第一行默认当表头；合并表头要展开理解；不确定就问用户。
- 汇总行/汇总区（合计/小计/总计/Total/Subtotal/透视输出区/右侧独立汇总块）**不能当明细参与聚合**；在回复里列明排除了哪些行/区域。
- 读取受 5000 格/5000 字符等上限截断时，输出会带“已截断/还有 N 行”；必须缩小范围（拆行/拆列）继续读；没读完不能说“全部/所有”。
- 需要统计时，先 `formulas`/`audit`/`profile`（若可用）了解公式与结构，再对已确认区域分段计算；结论必须注明基于哪个区域、读了多少行、是否截断、是否用了公式缓存值。
- 公式列与外部链接：说明结果基于文件缓存值（未重算）；外部链接不可达时不要编造值。
- 单位（元/万元/%）不清或混用时不要自行换算；按原单位报告并注明。
- 写回：不改源文件；新建报告工作簿（`xlsx.create` + `xlsx.apply`），写「说明」表记录来源 hash、分析区域、排除行、筛选/分组/度量/覆盖度，写完复读校验。
```

### 8.4 为什么这样改（对模型行为的影响）

| 原行为 | 优化后 |
| --- | --- |
| 直接 `range` 读大表 → 被截断/超时 → 凭片段下结论 | `schema` 先给区域/角色/排除行 → 只读需要窗口；截断必续页或标覆盖 |
| 把合计行/小计行当明细 → 重复计数 | 默认排除并回显 `excludedRows`；不一致时警告 |
| 把矩阵列头（月份）当字段名 | `kind='matrix'` + 默认 `melted` 视图（`spec.view:'melted'`），视图缺失时明确拒绝误算 |
| 默认第一行是表头 | 表头置信度 + 无表头兜底 + 低置信度确认问题 |
| 把采样统计说成全量 | `coverage.kind='sampled'` + 强制在结论标注 |
| 公式缓存值当实时结果 | `value.cached-formula` warning + 提示词强制说明 |
| 在回复里心算/复述整表 | `aggregate` 下推，结论只带数字+定位+覆盖度 |

---

## 9. 风险与回滚

| 风险 | 影响 | 缓解 | 回滚 |
| --- | --- | --- | --- |
| 启发式认错表头/汇总行 | 聚合口径错 | 权威元数据优先 + 置信度/证据 + 汇总区交叉校验 + overrides/提问；默认不破坏性写 | 关闭启发式（仅用元数据+用户 overrides），退回现有 `range` 行为 |
| 采样偏差 | 结论偏差 | 分层采样（顶/底/等距）+ 采样即标 `sampled` + 精确走 `aggregate`/下推 | 提高采样量或强制 exact/拒绝 |
| Rust 锚点随 vendor 升级失效 | 构建失败/下推缺失 | 锚点断言 fail loud；无下推自动 fallback + warning | 不注入补丁即回退纯 JS 路径；保留旧 wasm 产物 |
| wasm.lock 哈希不一致 | 闸门噪音 | 按既有重编/锁流程单独批次；记录构建环境；不为变绿伪造锁 | 保留旧锁与旧 wasm，仅本仓 JS 路径先上线 |
| 长分析请求无超时/取消 | 主进程/worker 卡死 | **Phase 0a 前置：**接入/实现 `xlsx-large-file-plan.md` G4（`invoke(req,{timeoutMs})`、超时 terminate/回收 worker/session）；页面请求超时按 what 可配（不能固定 30s）；TS 路径分片/worker | 设置项关闭分析命令或降级采样；超时返回 `engine.timeout` |
| 布局识别过拟合/误判（尤其自定义卡片/混合布局） | 结论口径错 | 通用布局放 Phase 0b 实验开关 + golden corpus + `unknown` 降级 + blocking 确认；默认只用权威元数据/flat 路径 | 关闭实验布局，仅保留 flat/matrix + overrides |
| schema 输出过大或隐藏 overrides 状态不一致 | 上下文压力/结果不可复现 | schema 体量上限（§3.2）+ 响应回显 `planVersion/appliedOverrides` + 缓存 TTL/失效；cursor 绑定 hash/docRev | 调低 limits；关闭会话 overrides 缓存，要求每次显式传 |
| 输出过大/Markdown 爆炸 | 上下文压力 | limit/truncated/nextCursor/文本截断标记；aggregate 不回明细 | 调低 limits 常量 |
| 页面未保存修改与磁盘不一致 | 结论过期 | Phase 3 live 优先；否则显式 `live-edits-not-included` | 仅磁盘模式（带 warning） |
| SKILL 过长/规则被忽略 | 模型仍乱读 | 决策表 + 短硬规则 + 反例；`xlsx.guide` 摘要同步提示；测试提示词与实际输出字段一致 | 回退旧 SKILL 并使用 `xlsx.read` 现状 |

---

## 10. 结论

- **可执行的最小闭环是 Phase 0a**：先把元数据双路径（wasm + TS 小表）、flat/matrix 结构层与 `schema` 做出来，同时把 `range` 做成真正可分页（cursor + cols/maxRows/where）——不需要改 Rust/宿主/SDK，但需接入 G4 的 JS 侧超时/取消与页面新 what 回退；通用布局识别放 Phase 0b 独立验收。
- **维度确认不是“猜列名”**：是 `权威元数据 → 排版/格式信号 → 抽样内容打分 → 交叉验证（汇总区/采样一致性） → 低置信度提问/overrides` 五步，并把 `confidence/evidence/warnings/questions` 作为契约输出。
- **大表格分析的核心是“下推 + 覆盖度 + 血缘”**：`profile`/`aggregate` 给出 `coverage` 与 `excludedRows`，未重算缓存与采样都显式声明，结论可回溯到区域/单元格。
- **1 分钟是分层目标**：读已有直接数据/汇总区与采样始终秒级；中等大表精确聚合靠引擎下推；1M 新维度精确聚合靠 sidecar+下推+基准验证，不承诺未达条件的结果（§3.7）。
- **不改 SDK**：新增命令面/结果字段全部在插件包内（§0.3），需运行 `pnpm build:xlsx` 重生成 `commands.json`（xlsx 无 `gen:commands`）；超时/取消需改插件侧 `wasm.ts/wasm-worker.ts/state.ts`（G4），页面新 what 回退需改 `commands/read.ts`。
- **提示词只是把上述契约翻译成行为**：`schema` 先行、汇总行排除、低置信度确认、矩阵不误当明细、截断必续页、采样/缓存/单位必须说明、写回隔离。

---

## 11. 参考资料

### 11.1 仓内 / `vendor/genoffice`（优先）

| 主题 | 位置 | 用处 |
| --- | --- | --- |
| 结构元数据（tables/表头/汇总行/pivot/autoFilter/freeze/outline/definedNames） | `vendor/genoffice/apps/sheets/native/xlsx-engine/src/types.rs`、`protocol.rs` | `schema` 的权威信号来源 |
| 透视表定义/缓存/分组/布局/值模式 | `vendor/genoffice/packages/xlsx-gateway/src/gateway/xlsx-pivot.ts`、`src/domain/{pivot-engine,pivot-layout,pivot-grouping,pivot-filters,pivot-value-modes}.ts`；`packages/xlsx/src/engine/pivots.ts` | 维度字典、分组、subtotal/总计、刷新语义 |
| 透视刷新与源区（排除汇总行） | `vendor/genoffice/apps/sheets/src/renderer/{pivot-actions,pivot-source,pivot-field-model}.ts` | 规范化视图/源区/排除行参考 |
| GROUPBY / PIVOTBY 语义 | `vendor/genoffice/apps/sheets/src/renderer/excel-365-aggregators.ts`、`packages/xlsx-gateway/src/gateway/future-functions.ts` | 聚合/表头/总计/排序语义 |
| 公式计算/缓存/依赖 | `vendor/genoffice/apps/sheets/native/xlsx-engine/src/{recalc.rs,formula_dependencies.rs,shared_formulas.rs}`；`apps/sheets/src/renderer/{formula-closure,formula-cost,formula-cached-fallback,calc-options}.ts` | 缓存值 vs 重算、依赖与预算 |
| 流式索引/筛选/查找/稀疏读 | `vendor/genoffice/apps/sheets/native/xlsx-engine/src/{lib.rs,index_scheduler.rs,filter.rs,find.rs,preload_ranges.rs,shared_strings.rs}`；`packages/xlsx/src/engine/{wasm-read.ts,read-wasm.ts,wasm-contract.ts}` | 分块/磁盘分页/稀疏行/值计数/掩码/游标（聚合下推基础） |
| 区域能力与表格 | `vendor/genoffice/apps/sheets/src/renderer/{table-actions,file-tables,univer-sync,workbook-readers}.ts` | 表格/pivot/filter 状态读取 |
| 统计/工作流/分页引用 | `vendor/genoffice/packages/cli/src/commands/sheet.ts`（`--stats/--cols/--max-rows/--where`；**当前 sparse 检出不包含 cli 包，上游完整仓库路径**）、`src/formats/xlsx.ts`、`src/formats/xlsx-check.ts`；`skills/recommended/{data-analyst,data-cleaning,financial-statement-analysis,survey-analyst,kpi-dashboard}/SKILL.md`；`packages/agent-core/src/{attachments-skill,knowledge-base-skill}.ts` | profile 形状、体检、分析工作流、分页+locator 引用 |
| 大文件约束/测试基线 | `docs/xlsx/xlsx-large-file-plan.md`、`docs/xlsx/xlsx-design.md`、`docs/host-sdk-blockers.md`、`packages/xlsx/tests/{large-file,filter-rows,layout,pivot-definition}.test.mjs` | limits/transport/sidecar/实测数据 |

### 11.2 外部开源实现与规范

| 方向 | 参考 | 看什么 |
| --- | --- | --- |
| 公式引擎 | IronCalc（GenOffice 已在用）、HyperFormula | 依赖图、增量重算、区域聚合函数、公式成本 |
| 电子表格/透视 | LibreOffice Calc（DataPilot/透视缓存）、Apache POI、OpenXML SDK | 透视缓存/刷新、源区与汇总行、OOXML 结构 |
| 流式列式聚合 | DuckDB、Apache Arrow / DataFusion、ClickHouse | 哈希聚合、字典编码、内存预算与 spill、Top-N/高基数限制 |
| 列存分析模型 | Power Pivot / VertiPaq 公开资料、Microsoft DAX 文档 | 字典编码、列存压缩、分区、度量 |
| Excel 行为与限制 | Microsoft 365 文档：Calculation modes / dependency / performance tips、PivotTable cache & refresh、Power Pivot 数据模型、Excel 规格限制（1,048,576 行） | 缓存值/手动计算/透视缓存复用/刷新代价 |
| 文件规范 | ECMA-376 / ISO 29500 OOXML：`pivotCacheDefinition`、`pivotCacheRecords`、`worksheet`（`autoFilter`/`tableParts`/`mergeCells`）、`sharedStrings` | 读已有透视缓存与结构元数据的权威定义 |

---

## 12. 评审修复清单（本轮闭环记录）

> 来源：对 v1 设计稿的技术评审（可行性/契约/仓库事实核对）。状态：**文档已修** = 本设计稿已改口径；**实现待做** = 属于后续 Phase 的代码/测试交付。

| ID | 评审问题 | 修复落点 | 状态 |
| --- | --- | --- | --- |
| R1 | TS 小表路径缺 tables/pivot/freeze/definedNames/printArea/autoFilter/date1904，Table “零探测”验收不成立 | §2.1 元数据双路径；§5.2 补 `xlsx-parse.ts`/`workbook.ts`；Phase 0a 验收 TS/wasm parity | 文档已修；实现待 Phase 0a |
| R2 | 超时/取消依赖未落地的 G4；wasm worker 串行；`invoke` 无 timeout；页面固定 30s 与 aggregate 60s 冲突；TS 路径同步阻塞 | §0.3、§3.6、§3.7 计时口径；§5.2 补 `wasm.ts`/`wasm-worker.ts`/`state.ts`；§9 风险 | 文档已修；G4 接入/实现待 Phase 0a |
| R3 | 探测/采样预算算术不成立（6000 vs 24,800；8000 vs 25,600）；稀疏 rows ≤512 约束；缺 `read_row_outline`；未处理 indexing 未完成 | §2.2、§2.4、§2.6、§5.1（25,000/26,000）、§7.2；§5.2 `wasm-read.ts` 包装 `read_row_outline` | 文档已修；实现待 Phase 0a |
| R4 | ArgSpec 不支持 `string[]`/对象；xlsx 无 `gen:commands`；门禁缺 `build` | §0.3、§3.1（`cols` 仅 string，数组放 `spec.cols`）、§5.2、§6 门禁（`pnpm build:xlsx`）、§10 | 文档已修 |
| R5 | 新建报告工作簿写跨簿公式不可行（无引用/无缓存值） | §1.1、§4.1（快照 vs 同簿公式）、§4.2、§8.2 规则 11、Phase 3 验收 | 文档已修；实现待 Phase 3 |
| R6 | 契约不一致：role/type 双词汇、`ColumnProvenance`、`summaryBlock` 形状、`AggregateResult.nextCursor`、`ProfileSpec/SchemaSpec`、range `where` 输出、maxRows/limit、cursor 防篡改、schema 体量 | §1.1、§2.6/2.7、§2.9.8（`LayoutOverrides`）、§3.1–§3.5、§5.1、§7.2 | 文档已修；实现随各 Phase |
| R7 | `needsConfirmation` 阻断 aggregate 与 weekly-report/`unitUnknown` 验收自相矛盾 | §2.8 `confirmations[].blocking`；§2.9.8；§3.5 规则 1；§7.2 | 文档已修；实现待 Phase 0a/0b |
| R8 | 下推协议缺列类型/numFmt/date1904、`profile_rows`、`AGG_MAX_GROUPS`、JS/Rust parity、非平表大表口径 | §3.6 请求/响应/profile_rows/parity；§3.5 规则 9/12；§3.7；Phase 2；§5.1 | 文档已修；实现待 Phase 2 |
| R9 | Phase 0 范围过大（通用布局识别研究型工作）；自造夹具过拟合 | §6 拆 Phase 0a/0b；§7.2 golden corpus；§9 增加布局风险回滚 | 文档已修 |
| R10 | 页面租约下新 what 无回退；Phase 0a 遇打开页面直接抛错 | §0.3 现状说明；§1.2 规则；§5.2 `commands/read.ts`；Phase 0a 验收 | 文档已修；实现待 Phase 0a |
| R11 | 大表无下推时汇总区交叉验证会误报 `summary-mismatch` | §2.4 成本限定（大表无下推 `summary-unverified`） | 文档已修 |
| R12 | 置信度/打分无归一化与扣分口径 | §2.8 固定 clamp/扣分表 | 文档已修 |
| R13 | 错误/无缓存公式判定规则未定义 | §2.6 补充规则（错误字符串集合、`formula && !value`）；§3.5/§3.6 | 文档已修 |
| R14 | `range where` 输出形态冲突；`where:'formula'` 大表无分页方案 | §3.3 默认网格 vs `where` 列表；`read_formula_cells` 过滤/分页 | 文档已修；实现待 Phase 0a |
| R15 | 矩阵聚合接口三处矛盾（§2.5 / §3.5 / §8.2） | §2.5、§3.5 规则 6、§3.1 `layout` 标注、§8.2 规则 4、§8.4 | 文档已修 |
| R16 | 时延验收矛盾（schema 10s vs open 6s+range 12s；单命令上限相加 >60s；门禁 vs 目标不清） | §3.6/§3.7 计时口径/目标；§6 Phase 2/3；§7.3 硬门禁 vs 性能目标 | 文档已修 |
| R17 | 承诺直接读 pivot cache 但阶段计划未含 | §1.3、§2.10、§3.7 条件 7、Phase 4 标注本期仅读输出区缓存值 | 文档已修 |
| R18 | 新增 `AGG_MAX_GROUPS=100k` 未进 limits/语义 | §3.5 规则 9、§3.7、§5.1、Phase 2 | 文档已修 |
| R19 | 参考路径 `vendor/genoffice/packages/cli/...` 当前 sparse 检出不存在 | §11.1 标注上游完整仓库路径 | 文档已修 |
| R20 | schema 输出无上限；overrides 会话缓存隐藏状态 | §2.8/§2.9.8（TTL/失效/回显）；§3.2 体量上限；§9 风险 | 文档已修 |

**实现阶段仍需优先确认的前置（不在本轮文档改动范围）**：

1. `xlsx-large-file-plan.md` G4 是否已落地；未落地则 Phase 0a 必须先实现/接入 `wasm.ts`/`wasm-worker.ts`/`state.ts` 的超时回收与页面按 what 超时。
2. 引擎 `read_range` 稀疏 `rows`、`read_row_outline`、`profile_rows`/`aggregate_rows` 的宿主包装与协议字段（列类型/numFmt/date1904）需与 Rust 实现同步提交。
3. Phase 0a 开始前确认 `commands.json` 由 `pnpm build:xlsx` 生成并纳入 verify 流程（不引入不存在的 `gen:commands`）。
