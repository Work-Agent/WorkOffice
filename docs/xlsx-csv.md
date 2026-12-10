# xlsx 补充方案：CSV / TSV 支持

> 补充 [`xlsx-design.md`](./xlsx-design.md)。那份文档把范围锁在
> `.xlsx / .xlsm / .xltx`，本方案只回答一个问题：**怎样让同一套 xlsx 插件
> 打开、编辑并保存 `.csv`，同时不破坏现有 xlsx / 流式 / wasm / 租约语义。**

状态：**C1 + C2 已落地**。`.csv` 现在真的能双击打开、编辑、Ctrl+S 写回同一个文件：
`claims` 加了 `csv`（独立一条，priority 90），引擎把 CSV 物化成 XLSX 基线走原有读路，
保存序列化回 CSV 文本；方言（分隔符 / 行尾 / BOM）从源文件识别并原样写回。
C3（编码写回、TSV、不可表示入口的 UI 禁用、大文件流式）未开始。
落地细节、验收结果与剩余缺口见 §8。

---

## 0. 结论

做两条腿，先小后大：

| 阶段 | 内容 | 是否改 claims |
| --- | --- | --- |
| **C1 数据工具** | 把编辑器已有的“导入 CSV / 导出 CSV”接到 WorkStudio 宿主上（原先 `desktopApi.exportCsv` / `confirmCsvSave` 是 `stub`，**现已落地**） | 否 |
| **C2 原生 CSV 会话** | `.csv` 作为可打开、可编辑、可保存的文档：`claims` 加 `csv`，引擎把 CSV 物化成临时 XLSX 基线，页面沿用现有 CSV 会话逻辑，保存回 CSV | 是 |
| **C3 方言与批量** | 保存原编码 / 分隔符 / 换行；TSV；大文件流式；CSV 注入防护开关 | 视情况 |

核心手法只有一句：**CSV 进来先物化成 XLSX 基线，出去时再序列化回 CSV。**
这样 Univer 页面、`xlsx.read`、`xlsx.apply`、wasm 范围读、保存计划全部复用，
不需要在页面里再写一套 CSV 表格模型。

已经存在、应当复用的部件（不要再造）：

| 能力 | 现有位置 |
| --- | --- |
| CSV 解码（BOM / UTF-8 / UTF-16 / GB18030 等） | `@genoffice/xlsx-gateway/gateway/csv-import` 的 `decodeCsvBuffer` |
| 分隔符嗅探、`sep=` 行、引号 / 换行解析 | 同上的 `resolveImportDelimiter` / `parseCsv` |
| 数字识别（保留 `007`、长 ID 文本） | 同上的 `isNumericCell` |
| CSV → XLSX（单表、流式写 worksheet XML） | `gateway/csv-import-xlsx` 的 `csvToXlsxBufferForOpen` |
| 页面侧 CSV 会话（`csvPath` / `emptyCsv`） | `src/editor/save-actions.ts`、`App.tsx`、`src/editor-shared/desktop-api.ts` |
| CSV 输出（显示值、引号、CRLF） | `src/editor/csv-export.ts` 的 `csvField` / `csvFromDisplayRows` |
| 页面保存请求 / 租约 / CAS | `xlsx.page {op:'save'}`、`src/engine/state.ts` |

结论：**缺的不是 CSV 解析，而是“CSV 文档身份”和“引擎侧基线”这两层胶水。**

---

## 1. 现状核对

### 1.1 认领与守卫

- `packages/xlsx/package.json`：

  ```json
  "claims": [{ "extensions": ["xlsx", "xlsm", "xltx"], "priority": 100 }]
  ```

- `src/engine/ref.ts`：`XLSX_EXTS = {'.xlsx','.xlsm','.xltx'}`，`assertExt()`
  对 `.csv` 直接 `invalid`；`assertXlsxFile()` 是资源、命令、页面通道的共同入口。
- `scripts/verify.mjs` 把 claims 写死成 `['xlsm','xlsx','xltx']`，并断言
  `package.json` 被拒绝；加 `.csv` 后必须同步改。

### 1.2 打开链路只认 ZIP

- `src/page/main.ts`：`meta.source !== 'wasm'` 时走 `bridge.bytes()` 取整份字节，
  再 `parseWorkbook(bytes)`（`src/shared/xlsx-parse.ts`，内部 `unzipSync`）。
- `src/engine/read.ts` 的 `loadView()` 直接 `readFile(file.path)` 后
  `parseWorkbook`；`projectRead()` 的 `audit` 也直接读原文件。
- `src/engine/wasm-read.ts` 的 `wasmSession()` 把 `file.path` 的字节写进 wasm
  临时区；CSV 字节不是 ZIP，`wasm open` 会失败。
- `src/engine/commands/page.ts` 的 `open/chunk` 直接对 `file.path` 做切片；
  `save` / `draft` / `saveAs` 也直接读原文件当基线。
- `src/engine/recalc.ts`、`src/engine/read-layout.ts` 同样把 `file.path`
  当成 XLSX 基线。

也就是说：**所有读路径都假设“磁盘文件 = XLSX 包”**。这是本次改造的主战场。

### 1.3 页面其实已经有 CSV 会话

Renderer fork 里已经有一整套 CSV 文档逻辑，只是插件宿主没接：

- `WorkbookFile.csvPath` / `emptyCsv`（`src/editor-shared/desktop-api.ts`）；
- `handleSave` 在 `mode === 'save' && state.file.csvPath !== undefined` 时：
  1. 每个文件问一次 `confirmCsvSave()`；
  2. 要求 `preloadComplete`；
  3. 用 `serializeActiveSheetCsv()` 把当前表序列化成文本；
  4. 把 `csvContent` 放进 `saveWorkbookEdits` 请求；
- AutoSave / 崩溃恢复在 `csvPath` 存在时主动停跑（`App.tsx` 的
  `shouldRunSaveTick({ isCsv: true })`）；
- `CELL("filename")` 用 `csvPath`，不是转换后的临时副本；
- 空 CSV 有 `emptyCsvNotice` 空表提示。

插件宿主原先把这些入口做成了空实现（**C1 已把前两条接上，第三行仍待 C2**）：

```ts
// src/editor/workstudio-host.ts —— C1 之后
// exportCsv / confirmCsvSave 已接线，见 §8；剩下的是 CSV 会话字段
buildWorkbookFile() // 仍没有把 csvPath / emptyCsv 填进 WorkbookFile
```

所以 **C2 的页面侧大部分是“接线”，不是重写**。

---

## 2. 方案选择

| 方案 | 做法 | 问题 | 结论 |
| --- | --- | --- | --- |
| A. 页面自己解析 CSV | 页面用 `parseCsv` 建 `SheetLike[]`，直接启动 Univer | 保存请求仍需要 XLSX 基线；无页面 `apply` 无法工作；重复一套类型推断 | 否 |
| B. 引擎物化 XLSX 基线（推荐） | CSV 字节 → 文本 → 单表 XLSX 基线（内存/临时区），之后全走现有 xlsx 通路 | 多一次转换与一份基线内存 | **采用** |
| C. 只做导入/导出菜单 | 保持 claims 不变，只有 Data 菜单里的 CSV 导入/导出 | 不能双击打开 `.csv`，不满足“支持 csv 格式” | C1 先做，C2 补全 |

方案 B 的关键边界：

- 物化只发生在**引擎**，页面永远只看到 XLSX 字节/元数据；
- 磁盘上的权威文件始终是 `.csv`，基线是**派生缓存**，可随时丢弃重建；
- 文件哈希 / CAS / 租约仍以 CSV 原文件为准，不以基线为准。

---

## 3. 目标与非目标

### 3.1 目标（C2）

- `.csv` 可以被 WorkStudio 双击打开，标签、标题、脏态、关闭语义与 `.xlsx` 一致；
- 编辑后 `Ctrl+S` 写回**同一个 `.csv`**，不产生隐式 `.xlsx`；
- `xlsx.read` 对 CSV 返回 `context / sheets / range / formulas / find / audit`；
- `xlsx.apply` 在无页面时也能改 CSV（单表、值类 op）；
- `xlsx.create` 可以新建 `.csv`；
- “另存为”支持 CSV ↔ XLSX 双向；
- 导出当前表为 CSV（C1 接线后即可用）。

### 3.2 非目标（C2 不做）

- 多工作表 CSV（CSV 没有 sheet 概念；会话强制单表）；
- 样式 / 合并 / 行高列宽 / 条件格式 / 数据验证 / 图表 / 透视表 / 批注的持久化；
- CSV 公式语义（公式只在会话里存在，写回时变成显示值）；
- 大文件流式打开（v1 强制全量加载，见 §6.7）；
- 旧编码（GB18030 等）写回（v1 统一 UTF-8，见 §6.8）；
- `.tsv` 独立认领（C3；但引擎内部从第一天支持 `\t`）；
- 目录批量转换、跨文件合并。

---

## 4. 数据流

### 4.1 打开

```text
.csv 字节
  │  decodeCsvBuffer()            ← 复用 gateway（BOM / UTF-16 / GB18030 / UTF-8）
  ▼
文本
  │  resolveImportDelimiter()     ← 复用 gateway（sep= / 引号 / 单列正文保护）
  │  csvToXlsxBufferForOpen()     ← 复用 gateway（单表、流式 worksheet XML）
  ▼
XLSX 基线（内存缓存 + 可选临时文件）
  │  page meta / range            ← 现有 wasm 或 TS 通路
  ▼
Univer 页面（WorkbookFile.csvPath 已设置）
```

页面启动仍按现有 `?ref=` 流程：

1. `xlsx.page {op:'status'}`：返回 CSV 原文件体积 / 哈希；
2. `xlsx.page {op:'meta'}`：CSV 时**强制** `source:'ts'`（不走 wasm 流式），
   返回物化基线的 `sheets`、`csvPath`、`csvDialect`、`emptyCsv`；
3. 页面 `bridge.bytes()` → `open/chunk`：引擎返回**物化基线**的切片
   （`meta.baselineSize` 用于页面的 64 MB 直读上限；CSV 源体积不能代替它）；
4. `parseWorkbook(基线)` 得到 `SheetLike[]`，`window.__xlsxBoot` 带上 CSV 字段；
5. 宿主 `buildWorkbookFile()` 把 `csvPath` / `csvDialect` / `emptyCsv` 放进
   `WorkbookFile`，renderer 自动进入 CSV 会话模式。

为什么强制 `source:'ts'`：CSV 保存需要 `preloadComplete`（renderer 现有逻辑），
流式会话不会全量装载，`Ctrl+S` 会永远卡在“需要完整加载”。CSV 本身是文本，
物化成基线后走整份字节最稳；大文件用上限挡掉（§6.7）。

### 4.2 保存（页面在）

```text
Univer 显示网格
  │  serializeActiveSheetCsv(sheet, state, csvDialect)   ← 现有函数加方言参数
  ▼
CSV 文本（≤ MAX_CSV_EXPORT_CHARS）
  │  saveWorkbookEdits({ ..., csvContent, csvDialect })
  ▼
宿主 saveWorkbookEdits（CSV 分支）
  │  bridge.save({ csvText, csvDialect, baseHash })
  ▼
xlsx.page {op:'save'}
  │  令牌 + baseHash CAS（对磁盘 CSV 哈希）
  │  编码为字节（v1 UTF-8(+BOM)）
  ▼
ctx.fs.write(csv ref)
  │  rememberHash / ctx.changed
  ▼
回执 { ref, hash, size, at }
  │  宿主 refreshAuthoritativeBytes() 重新取物化基线、刷新 options.data.sheets
  ▼
renderer 重开同一 session（沿用 save-actions 现有流程）
```

要点：

- **不跑** `planCellEditsToXlsx` / `recalc` / `saveViaWasm`：CSV 的保存产物是文本，
  没有 ZIP 可组包；显示值已由 Univer 算好。
- 保存仍走 `xlsx.page` 令牌 + `baseHash`，外部改动会 `stale`，不会覆盖。
- `csvText` 大于 8 MB 时复用现有 `saveBegin/saveChunk/saveCommit`，由宿主先
  `TextEncoder` 成 UTF-8 字节，页面 op 带 `format:'csv'`；引擎在 commit 时跳过
  `assertXlsxPackage`，只做体积/CAS/写入。
  （若不想动分块协议，v1 也可以把 `save` 的文本上限压到 8 MB，C3 再分块。）

### 4.3 保存（无页面 / agent）

```text
xlsx.apply(ops)
  │  sourceOf(file) → 物化 XLSX 基线
  │  buildSaveRequest(view, ops) → planSaveRequest → xlsx bytes
  ▼
XLSX 结果字节
  │  parseWorkbook() → 单表单元格值
  │  serializeCsv(values, source.dialect)
  ▼
CSV 文本 → ctx.fs.write(csv ref)
```

无页面路径必须做**可表示性检查**（§6.5）：CSV 会话只接受值类与行列增删 op，
遇到 `sheets` 组、`objects` 组、格式/合并/行高列宽等不可表示 op 时整批拒绝，
返回 `command.unsupported` 并提示“请另存为 .xlsx”。

### 4.4 另存为矩阵

| 源 → 目标 | `.csv` | `.xlsx` |
| --- | --- | --- |
| **xlsx** | 导出当前表副本；**会话仍留在原 xlsx**（copy 语义），提示“CSV 是当前表的快照” | 现有行为：切到新 xlsx ref |
| **csv** | 切到新 csv ref；`csvPath` 指向新文件 | 写 xlsx 并切到 xlsx ref；清掉 `csvPath` / `csvDialect` |

`xlsx → csv` 不切换会话是刻意的：切过去以后页面模型仍是带样式/公式的 xlsx，
再把会话当 CSV 会丢能力；导出副本最符合“另存一份给别的系统”。

### 4.5 哈希与 CAS 口径

| 值 | xlsx | csv |
| --- | --- | --- |
| 权威文件 | 磁盘 xlsx | 磁盘 csv |
| `hash` / `baseHash` | `sha256(磁盘字节)` | `sha256(磁盘 csv 字节)` |
| 物化基线 | 磁盘字节本身 | `decode → csvToXlsxBufferForOpen` 的结果 |
| `status.size` | 磁盘体积 | 磁盘 csv 体积 |
| `open.size` | 磁盘体积 | **物化基线体积**（`chunk` 的 EOF 用它） |
| `chunk` 切片来源 | 磁盘文件 | 物化基线缓存 |
| 保存产物 | xlsx | csv 文本 |

`open` 返回的 `hash` 仍是**磁盘 CSV 哈希**，`chunk` 用它做 stale 校验；只有
`size` 和实际切片来自基线。这样 `bridge.hash()` / `baseHash` 不会漂移。

---

## 5. 方言（delimiter / newline / BOM / encoding）

新增共享模块 `src/shared/csv.ts`（页面与引擎都能 import）：

```ts
export type CsvDelimiter = ',' | ';' | '\t'
export type CsvNewline = '\r\n' | '\n' | '\r'
export type CsvEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'legacy'

export interface CsvDialect {
  delimiter: CsvDelimiter
  newline: CsvNewline
  bom: boolean
  encoding: CsvEncoding
}

export function csvField(text: string, delimiter: CsvDelimiter): string
export function csvFromRows(rows: readonly (readonly string[])[], dialect: CsvDialect): string
export function detectCsvDialect(text: string): Pick<CsvDialect, 'delimiter' | 'newline'>
```

实现要点：

- 引号：字段包含 `delimiter`、`"`、`\n`、`\r` 时整体加引号，内部 `"` → `""`；
  字段内换行统一成 `\n`（与现有 `csvField` 一致）。
- 分隔符：优先 `sep=` 行，否则 `resolveImportDelimiter()`；`.tsv` 固定 `\t`。
- 换行：取文中第一个出现的 `\r\n` / `\n` / `\r`；新文件默认 `\r\n`。
- BOM：源有 UTF-8 BOM 则保存保留；v1 新文件写 UTF-8 BOM（Excel 友好）。
- 编码：`decodeCsvBuffer()` 负责读；v1 写统一 UTF-8（§6.8）。
- 数字：读入时沿用 `isNumericCell`（前导零、`+86`、>15 位整数保持文本）；
  写回时单元格值 `String(value)`，布尔写 `TRUE` / `FALSE`（与 Excel 一致），
  `null` / `undefined` 写空串。

页面侧改动：

- `src/editor/csv-export.ts` 的 `csvField` / `csvFromDisplayRows` 改为从
  `@xlsx/shared/csv` 引用，`serializeActiveSheetCsv()` 增加 `dialect` 参数；
- `WorkbookFile` 增加可选 `csvDialect`（`src/editor-shared/desktop-api.ts` 的
  `workbookFileSchema`），宿主从 `meta` 填；
- `handleSave` 里调用 `serializeActiveSheetCsv(..., state.file.csvDialect)`；
- `saveAs` 需要 CSV 文本时同样使用该方言。

---

## 6. 关键设计

### 6.1 物化基线

新增 `src/engine/csv-source.ts`：

```ts
export interface Source {
  kind: 'xlsx' | 'csv'
  hash: string            // 磁盘文件哈希（CAS 用）
  size: number            // 磁盘文件体积
  baseline: Uint8Array    // xlsx 路径 = 原字节；csv 路径 = 物化基线
  dialect?: CsvDialect
  empty?: boolean
  text?: string           // 仅 csv：解码后的文本（可丢弃，按需）
}

export async function sourceOf(file: XlsxFile): Promise<Source>
export async function baselineOf(file: XlsxFile): Promise<Uint8Array>
export function isCsvPath(path: string): boolean

// xlsx 结果字节 → CSV 文本（无页面 apply / saveAs 用；只取单表值）
export function csvFromXlsx(bytes: Uint8Array, dialect: CsvDialect): string

// CSV 的 audit 投影（替代 ZIP 条目检查）
export function csvAuditText(source: Source): string
```

- 缓存键：`(file.ref, sourceHash)`，LRU 2（与 wasm session 预算一致）；
  保存后 hash 变，自然失效；`deactivate` 时清空。
- 基线超过 `PAGE_PARSE_BYTES`（64 MB）时直接 `command.too-large`，
  不把页面拖进浏览器内存。
- 单表：`csvToXlsxBufferForOpen(text, sheetName)`；`sheetName` 取文件名去扩展名，
  清洗非法字符、截断 31 字符、空名回落 `Sheet1`。
- 空 CSV：gateway 返回 `empty:true` + 合法空白工作簿；`meta.emptyCsv = true`。

### 6.2 把“读磁盘”集中到一处

现有 `readFile(file.path)` 出现在 7 处，全部改成 `sourceOf(file).baseline`：

| 文件 | 位置 |
| --- | --- |
| `src/engine/read.ts` | `loadView()`、`projectRead()` 的 audit |
| `src/engine/wasm-read.ts` | `wasmSession()` 的字节提供者 |
| `src/engine/recalc.ts` | `baselineOf()`、`pageRecalc` 的临时文件 |
| `src/engine/read-layout.ts` | 经 `wasmSession` / `loadView`，无需直接改 |
| `src/engine/commands/page.ts` | `save` / `draft` / `saveAs` / `open/chunk` |
| `src/engine/commands/apply.ts` | `headless()` 的 baseline |
| `src/engine/commands/create.ts` | seed 保持 xlsx；CSV 目标另走分支 |

`wasmSession()` 建议改成：

```ts
export async function wasmSession(
  file: { ref: string; path: string },
  hash: string,
  bytes: () => Promise<Uint8Array> = () => readFile(file.path).then(b => new Uint8Array(b)),
): Promise<WasmSession | null>
```

所有调用方传 `() => baselineOf(file)`；默认值保持现有测试/诊断兼容。

### 6.3 `open` / `chunk`

- `open`：`sourceOf(file)`，返回
  `{ ref, name, size: baseline.byteLength, hash: source.hash, tier, format }`；
- `chunk`：先校验 `args.hash === source.hash`（stale），再从 `source.baseline`
  切片；`eof` 用基线长度，不用 `file.size`；
- 基线缓存命中时不再重复解码/转换；未命中时只转换一次（`open` 会预热）；
- `status` 仍返回磁盘 CSV 体积与 `format:'csv'`，供标签/资源面板显示；
- `open` / `meta` 额外返回 `baselineSize`（物化基线体积）。页面启动的
  `MAX_INLINE_BYTES` 守卫对 CSV 必须用 `baselineSize`，不能用 CSV 源体积——
  20 MB 的 CSV 可能物化成 80 MB 的 XLSX。基线超过 `PAGE_PARSE_BYTES` 时
  引擎在 `open` 阶段就拒绝。

### 6.4 页面 meta

CSV 时 `pageMeta()` 不走 `wasmMeta()`，返回：

```json
{
  "ref": "file:///w/data.csv",
  "name": "data.csv",
  "size": 1234,
  "hash": "<sha256(csv bytes)>",
  "tier": "normal",
  "source": "ts",
  "format": "csv",
  "csvPath": "C:\\w\\data.csv",
  "csvDialect": { "delimiter": ",", "newline": "\r\n", "bom": true, "encoding": "utf-8" },
  "emptyCsv": false,
  "sheets": [{ "id": "sheet-1", "name": "data", "cells": {} }],
  "active": "data"
}
```

XLSX 时只多一个 `format:'xlsx'`（可选），其余不变。

`src/page/main.ts` 把 `format / csvPath / csvDialect / emptyCsv` 放进
`window.__xlsxBoot.data`；`src/editor/workstudio-host.ts` 的
`buildWorkbookFile()` / `fileFromMeta()` 原样带进 `WorkbookFile`。

### 6.5 可表示性：CSV 不保存什么

CSV 只有“单表 + 值”。v1 分两层：

**页面（人操作）**

- 允许编辑：值、公式（保存为显示值）、行列增删、复制/移动/排序/填充；
- 允许但提示：格式、合并、行高列宽、隐藏行列——保存时只写值，文件里不保留；
- 明确禁用（CSV 会话）：新增/删除/重命名/复制工作表、图表/透视表/条件格式/
  数据验证/批注/图片等对象入口。入口禁用属于 C3 的 UI 细化；C2 至少保证
  “保存不会静默丢结构”：保存前如果检测到多表或对象，走
  `confirmCsvSave()` 的“另存为 .xlsx”分支，而不是直接写 CSV。

**引擎（无页面 / agent）**

- 白名单：`cells` 组的值类 op、`structure` 组的行列增删；
- 拒绝：`sheets` 组、`merge_cells` / `unmerge_cells`、`format_range`、
  `set_row_height` / `set_col_width` / `set_rows_hidden` / `set_cols_hidden`、
  `objects` 组；
- 拒绝码：`command.unsupported`，消息里给出“CSV 只保存单表值；请另存为 .xlsx”
  与第一个越界 op 的名称/下标；
- `set_formula` 允许，但保存前用 `recalcFormulaValues()` 更新缓存值，再序列化
  显示值；重算失败时保留原缓存值并在 `notices` 里说明。

建议在 `src/tools/catalog.ts` 给 op 加 `csv: true | false`（默认 `true`），
页面与引擎共用同一张表，避免两处白名单漂移。

### 6.6 保存通路

`src/engine/commands/page.ts` 的 `save` 增加两种 CSV 载荷（互斥）：

```ts
// 1) 页面快路径：renderer 已经序列化好
{ csvText: string, csvDialect: CsvDialect, baseHash?: string }

// 2) 兼容/无页面：仍交保存请求，引擎自己转换
{ request: XlsxSaveRequest, baseHash?: string }
```

处理顺序：

1. `verifyLease`（现有）；
2. `sourceOf(file)` 拿 `kind / hash / dialect`；
3. `csvText` 路径：校验长度 ≤ `MAX_CSV_EXPORT_CHARS`，按方言编码；
   `request` 路径：`baselineOf` → `planSaveRequest` → xlsx bytes →
   `csvFromXlsx(bytes, dialect)`；
4. `baseHash` CAS（对磁盘 CSV 哈希）；
5. `ctx.fs.write`、`rememberHash`、`ctx.changed`；
6. 回执 `{ ref, hash, size, at, applied }`；
7. 基线缓存按新 hash 自动失效。

`saveAs`：

- 目标扩展 `.csv`：接受 `csvText` 或 `request`/`bytes`（后者转 CSV），
  跳过 `assertXlsxPackage`，写目标；
- 目标 `.xlsx`：现有路径；如果源是 CSV，则把物化基线作为 baseline 走 plan，
  写 xlsx；
- 回执里带 `path`（磁盘绝对路径），宿主用它更新 `csvPath`。

`saveBegin/saveChunk/saveCommit`：

- 新增可选 `format:'csv'`；`saveCommit` 时若 `format==='csv'` 或目标扩展是
  `.csv`，跳过 `checkBytes()` 的 XLSX 包断言，只做体积/CAS/写入；
- 宿主在 `csvText` > 8 MB 时先 `TextEncoder.encode()` 再走分块。

### 6.7 页面宿主接线（C2 的重点）

`src/editor/workstudio-host.ts`：

- `buildWorkbookFile()`：

  ```ts
  ...(options.data.csvPath ? { csvPath: options.data.csvPath } : {}),
  ...(options.data.csvDialect ? { csvDialect: options.data.csvDialect } : {}),
  ...(options.data.emptyCsv ? { emptyCsv: true } : {}),
  ```

- `fileFromMeta()`：同样从 `meta.csvPath` / `meta.csvDialect` / `meta.emptyCsv` 带；
- `saveWorkbookEdits()` 开头加 CSV 分支：

  ```ts
  if (typeof rawRequest?.csvContent === 'string')
    return saveCsvSession(rawRequest.csvContent, rawRequest.csvDialect)
  ```

  `saveCsvSession()`：
  1. `needBridge().save({ csvText, csvDialect, baseHash: currentHash })`；
  2. 更新 `currentHash / version / lastReceipt / options.data.size`；
  3. `currentBytes = null`，调用现有 `refreshAuthoritativeBytes()` 重新取
     物化基线并刷新 `options.data.sheets`（保证保存后的 reopen 不回退旧值）；
  4. `options.onDirty(false)`、`onReceipt`。

- `saveAsToFile()` 按 §4.4 矩阵分支：
  - 目标是 `.csv` 且源是 xlsx：用请求里的 `csvContent` 写副本，**不改**
    `options.data.ref`；
  - 目标是 `.csv` 且源是 csv：写新文件并切 ref，更新 `csvPath`；
  - 目标是 `.xlsx` 且源是 csv：现有路径，写完后清掉 `csvPath` / `csvDialect`；
- `exportCsv()`（**C1 已落地**）：`shell/native.saveFile` 拿 `save:` token →
  `xlsx.page {op:'exportCsv'}` → `ctx.fs.write`（UTF-8 + BOM）→ 返回
  `{ canceled:false, path:<文件名> }`；取消回 `{canceled:true}`。
  `handleExportCsv()` 原有的多表提示继续生效；公式提示见 §8 C1 的已知缺口；
- `confirmCsvSave()`：v1 返回 `'csv'`（保持 CSV 身份），由页面显示一次性
  提示；C3 接入宿主确认框后再给 `'xlsx'` / `'cancel'` 选项。

`src/editor/save-actions.ts`：

- `csvContent` 的生成条件扩展为：
  `mode !== 'recovery' && (state.file.csvPath !== undefined || mode === 'save-as')`；
  即 xlsx 的“另存为”也带一份当前表 CSV，供宿主在用户选 `.csv` 时使用；
- 序列化时传 `state.file.csvDialect`；
- 非 CSV 会话的 Save As 选 `.csv` 时，若 `!preloadComplete`，提示“先完整加载
  再导出 CSV”，不阻塞原 xlsx 保存。

`src/editor-shared/desktop-api.ts`：

- `workbookFileSchema` 增加 `csvDialect`（可选，`.strict()` 下必须显式加）；
- `saveWorkbookEdits` 请求已有 `csvContent`，无需新字段；
- 若走分块，`saveWorkbookEdits` 请求无需改，分块协议在宿主内部。

`src/editor/App.tsx`：

- `CELL("filename")` 已用 `csvPath`，无需改；
- `readFromPage`（`src/page/agent.ts`）的 context 标题对 CSV 输出
  `# workbook.csv` 并带 `format / delimiter / encoding`；
- CSV 会话的空表提示已有 `emptyCsvNotice`。

### 6.8 编码写回策略

- 读：`decodeCsvBuffer()` 已覆盖 UTF-8 / UTF-8 BOM / UTF-16 LE/BE / GB18030 /
  Shift_JIS / Big5 / EUC-KR / Windows-1252，并在多候选间打分。
- 写 v1：**统一 UTF-8**；源有 BOM 或新文件默认带 UTF-8 BOM。理由：
  - Node 内置 `TextEncoder` 只支持 UTF-8；
  - 反向编码 GB18030/Shift_JIS 需要额外依赖（`iconv-lite`），v1 不引；
  - 源编码记录在 `csvDialect.encoding`，页面状态栏显示“原编码：GB18030 /
    保存为 UTF-8”，避免用户误以为字节完全不变。
- C3：引入 `iconv-lite`（或宿主编码 API），按 `csvDialect.encoding` 写回；
  同时增加设置 `csv.writeEncoding: 'preserve' | 'utf-8'`。

### 6.9 体积与流式

- `MAX_FILE_BYTES` 保持 150 MB（xlsx）；
- CSV 源单独上限 `CSV_SOURCE_MAX_BYTES = 32 MB`（可调），物化基线必须
  ≤ `PAGE_PARSE_BYTES`（64 MB）；超限直接 `command.too-large`，消息里建议
  “用 Data › 从文本/CSV 导入到新工作簿，或先拆分文件”；
- v1 强制全量加载，换取 `preloadComplete` 与保存一致性；
- C3 若要支持大 CSV：
  - 页面仍可流式读基线（`source:'wasm'` + `meta` + `range`），
  - 保存不再依赖 Univer 全量网格，而是把 `request` 交给引擎：
    `baseline → plan → xlsx → csv`，这样未加载区域也能写回；
  - 需要处理“公式/显示值”和“内存”两件事，单独评估。

### 6.10 自动保存 / 恢复副本

Renderer 现有 `isCsv` 守卫已经保证：

- AutoSave 不跑（避免静默把 xlsx 语义压平成 CSV）；
- 30 s 崩溃恢复副本不跑；
- 手动 `Ctrl+S` 才写 CSV。

插件侧不要绕过这个守卫；`src/page/main.ts` 的草稿恢复逻辑对 CSV 会话
应直接跳过（`draftStatus` 返回 `exists:false` 即可，或按 `csvPath` 判断）。
如果未来要做 CSV 恢复副本，草稿应是“CSV 文本 + 方言”，不能用 `.xlsx` 草稿，
否则恢复出来会丢 `csvPath`。

---

## 7. 文件级改动清单

### 7.1 引擎 / 共享

| 文件 | 改动 |
| --- | --- |
| `package.json` | `claims` 增加 `csv`（C2）；C3 再加 `tsv` |
| `scripts/verify.mjs` | claims 期望值、单文件守卫样本、CSV 页面通道断言 |
| `src/engine/ref.ts` | 新增 `CSV_EXTS` / `isCsvPath()`；`assertXlsxFile` → `assertSheetFile`（接受 csv）；体积上限分支 |
| `src/engine/csv-source.ts` | **新增**：解码、方言、物化基线、缓存、`sourceOf` / `baselineOf` |
| `src/shared/csv.ts` | **新增**：`CsvDialect`、`csvField`、`csvFromRows`、`detectCsvDialect` |
| `src/engine/read.ts` | `loadView` / audit 用基线；CSV audit 文本；`context` 首行补 `format/delimiter/encoding` |
| `src/engine/wasm-read.ts` | `wasmSession` 接受字节提供者；所有调用传 `baselineOf` |
| `src/engine/recalc.ts` | `baselineOf()` / `pageRecalc` 用基线 |
| `src/engine/read-layout.ts` | 经上面的 provider，无需直接改 |
| `src/engine/commands/read.ts` | 守卫改名；CSV 的 `audit` 分支 |
| `src/engine/commands/page.ts` | `open/chunk` 用基线；`save` 支持 `csvText` / `request→csv`；`saveAs` 双向；分块 `format:'csv'`；draft 跳过 CSV |
| `src/engine/commands/apply.ts` | 基线、CSV 可表示性检查、xlsx→csv 写回 |
| `src/engine/commands/create.ts` | `.csv` 目标直接写 CSV；多表/公式拒绝 |
| `src/engine/index.ts` | `xlsx.create` / `xlsx.read` / `xlsx.apply` 摘要补 CSV 语义 |
| `src/tools/catalog.ts` | op 增加 `csv: false` 标记（格式/合并/表/对象） |
| `src/shared/op-tiers.ts` / `src/shared/save-request.ts` | 无需改（保存请求形状不变） |

### 7.2 页面 / 编辑器

| 文件 | 改动 |
| --- | --- |
| `src/page/main.ts` | `window.__xlsxBoot.data` 带 `format / csvPath / csvDialect / emptyCsv`；CSV 跳过草稿 |
| `src/page/bridge.ts` | 新增 `saveCsv()` / `exportCsv()`（或复用 `save`/`saveAs` 的 CSV 载荷） |
| `src/editor/workstudio-host.ts` | `buildWorkbookFile` / `fileFromMeta` 带 CSV 字段；`saveWorkbookEdits` CSV 分支；Save As 矩阵；`exportCsv` / `confirmCsvSave` 实现 |
| `src/editor/csv-export.ts` | 改用 `@xlsx/shared/csv`；`serializeActiveSheetCsv` 接受方言 |
| `src/editor/save-actions.ts` | Save As 也生成 `csvContent`；传方言；CSV 一次性提示 |
| `src/editor-shared/desktop-api.ts` | `workbookFileSchema` 增加 `csvDialect` |
| `src/editor/App.tsx` | CSV 会话的 context / 状态栏提示；不可表示入口的禁用（C3 细化） |
| `src/page/agent.ts` | context 标题与 CSV 方言信息 |
| `editor.manifest.json` | 跑 `pnpm --filter @workstudio/plugin-xlsx sync` 后更新 |
| `commands.json` | 只改摘要文本，命令/参数不变（无新命令） |

### 7.3 测试

| 文件 | 内容 |
| --- | --- |
| `tests/csv.test.mjs` | 方言解析/序列化往返；引号、逗号、分号、Tab、CRLF、BOM、Unicode、前导零、长 ID |
| `tests/csv-engine.test.mjs` | `page status/meta/open/chunk`、`read range`、`apply`、`create`、`saveAs`、CAS stale |
| `tests/fixtures/*.csv` | UTF-8 BOM / 无 BOM / 分号 / Tab / 空表 / 多行引号 / GB18030 样本 |
| `scripts/verify.mjs` | claims、扩展名守卫、CSV 页面只读 op |
| `scripts/smoke.mjs` | 若已有端到端入口，补一条 CSV 打开→改→保存 |

---

## 8. 分阶段实施

### C0：夹具与共享序列化（0.5–1 天）

- 落 `src/shared/csv.ts` 与 `tests/csv.test.mjs`；
- 用 gateway 的 `decodeCsvBuffer` / `parseCsv` / `isNumericCell` 做对照，
  确保加引号、空字段、多行字段、`sep=` 行为一致；
- 不改任何 claims / 页面。

验收：`pnpm test:xlsx` 通过；新增用例覆盖 §7.3 的文本边界。

### C1：导入 / 导出接线（1–2 天）——**已落地**

计划项：

- 实现 `desktopApi.exportCsv()`（`pickSaveFile` + 引擎写入）；
- `confirmCsvSave()` 返回 `'csv'`；
- 页面 Data › 导入 CSV 已可用（浏览器 `input[type=file]` + gateway `decodeCsvBuffer`
  + `parseCsv`），补一条 i18n / 提示；
- 不认领 `.csv`，不影响打开行为。

落地记录（文件 / 行为）：

| 位置 | 做了什么 |
| --- | --- |
| `src/engine/commands/page.ts` | 新 op `exportCsv`：验租约 → `files.resolveSave(save:)` → `encodeCsvBytes` → `ctx.fs.write`。不跑 CAS / `withLock` / `rememberHash`（目标不是工作簿），不 `assertXlsxPackage`（产物是文本），**不** `assertExt`（目标任意文本名），但**反挡** `.xlsx/.xlsm/.xltx` 目标——否则会造出个打不开的文件 |
| `src/engine/index.ts` | `xlsx.page` 的 `op` 枚举加 `exportCsv`，摘要补一句 |
| `src/shared/csv.ts`（新） | `CSV_BOM` / `encodeCsvBytes` / `csvTextTooLong`：只做“文本 → UTF-8+BOM 字节”，不规范化引号与行尾（序列化在 `editor/csv-export.ts`，解析在 gateway） |
| `src/page/bridge.ts` | `bridge.exportCsv({name, content})`：先 `shell/native.saveFile` 拿 `save:` token（与 `pickSaveFile` 共用 `chooseSaveTarget`），再发 `exportCsv`；取消返回 `null` |
| `src/editor/workstudio-host.ts` | `desktopApi.exportCsv`：空文本直接 `{canceled:true}`；只回**文件名**（插件页不该拿绝对路径）；`confirmCsvSave` 固定 `'csv'` |
| `tests/csv.test.mjs`（新） | 编码契约：BOM、CRLF/引号透传、不补结尾换行、多字节、空文本、字节确定性 |
| `scripts/verify.mjs` | 新 check「CSV 导出」：真写盘 + 回读、BOM 前缀、`.xlsx` 目标被拒、缺 `content` / 缺 `save:` token / 令牌错误 |

验收结果：`node scripts/verify.mjs` 全绿；`node --test tests/*.test.mjs` 28 项全绿；
`tsc --noEmit` 干净；`build.mjs --page-only` 可出包。

**已知缺口（有意留到 C2）**：CSV 存不下公式，fork 在主进程用原生对话框问“改存 xlsx？”
（`hasFormulas` → `saveAsXlsxInstead`）。本宿主没有模态对话框面，且 `defineStrings`
要求 21 份语言字典同时补齐键——于是 C1 选择**照写值、不拦截**，只在
`console.info` 留一行。真正的提示随 C2 的 CSV 会话（连同 `confirmCsvSave` 的
“保留格式？”对话框）一起做，那时页面已经有 CSV 提示条可复用。多表提示
不受影响：`csv-export.ts` 的 `sheetCount > 1` 分支已经给出
`appCsvExportedActiveOnly`（“CSV 只包含一张工作表…”）。

### C2：原生 CSV 会话（3–5 天）——**已落地**

落地记录（文件 / 行为）：

| 位置 | 做了什么 |
| --- | --- |
| `package.json` | `claims` 加独立一条 `csv`，**priority 90**（给未来的专用 CSV 插件让路；`xlsx/xlsm/xltx` 仍是 100） |
| `src/engine/ref.ts` | `CSV_EXTS` + `isCsvPath`；`assertExt` 放行 `.csv`，`assertXlsxFile` 仍然做单文件/体积守卫 |
| `src/engine/csv-source.ts`（新） | `sourceOf` / `baselineOf` / `csvTextFromView`：CSV → 文本（`decodeCsvBuffer`）→ 方言（`resolveImportDelimiter` + `detectNewline` + BOM 字节）→ 物化基线（`csvToXlsxBufferForOpen`，表名=文件名清洗）；按 `(ref, 磁盘哈希)` 缓存 2 份，基线超 `PAGE_PARSE_BYTES` 直接 `command.too-large` |
| `src/shared/csv.ts` | 方言类型 + `csvField` / `csvFromRows` / `detectNewline` / `encodeCsvBytes({bom})`；不 import gateway（页面与引擎共用，不把 node 依赖拖进浏览器块） |
| `src/engine/read.ts` | `loadView` / audit 走 `baselineOf`；CSV 不往哈希缓存里写基线哈希；`pageMeta` 的 CSV 分支强制 `source:'ts'`，返回 `format/csvDialect/emptyCsv/baselineSize` |
| `src/engine/wasm-read.ts` / `wasm-recalc.ts` / `recalc.ts` | 会话/侧车的字节来源统一成 `baselineOf`（CSV 时由调用方传基线），签名收窄为 `XlsxFile` |
| `src/engine/commands/page.ts` | `status` 给磁盘体积 + `format`；`open` 给**基线**体积；`chunk` 切基线（`eof` 按基线长度）；`save` 新增 `csvText` 快捷路径 + `request` 转换路径 + CSV 分块提交；`saveAs` 分支 `.csv`（写文本，跳过 ZIP 断言，回执带 `path`）；`draft` 用基线 |
| `src/engine/commands/apply.ts` | 无页面改 CSV：CAS 比**磁盘 CSV 哈希**，组包用基线，落盘前转 CSV 文本；`csvRepresentable`（`tools/catalog.ts`）挡掉 sheets/objects/格式/合并/行高列宽类 op，整批 `command.unsupported` |
| `src/engine/create.ts` | `xlsx.create` 建 `.csv`：单表值 + UTF-8+BOM+CRLF；多表请求拒绝 |
| `src/page/main.ts` | `__xlsxBoot.data` 带 `format/csvDialect/emptyCsv`；直读上限改用 `meta.baselineSize` |
| `src/editor/workstudio-host.ts` | `buildWorkbookFile` / `fileFromMeta` 带 `csvPath`（用 **ref**，不向页面泄漏绝对路径）/ `emptyCsv` / `csvDialect`；`saveWorkbookEdits` 的 CSV 分支：`bridge.save({csvText})` → 重取基线 → 刷 `options.data.sheets`；**会话哈希取 `bridge.hash()`**（页面交来的是基线字节，对基线求摘要不等于磁盘 CSV 哈希，拿它做 `baseHash` 每次保存都会 stale） |
| `src/page/bridge.ts` | `SaveInput.csvText` |
| `src/editor/csv-export.ts` / `save-actions.ts` | `serializeActiveSheetCsv(sheet, state, dialect)`：字段引号与行尾走 `@xlsx/shared/csv`，保存与手动导出都按会话方言序列化 |
| `src/editor-shared/desktop-api.ts` | `workbookFileSchema` 加 `csvDialect` |

两个实现上的取舍：

- **`csvPath` 用 ref 而不是绝对路径**：该字段在 renderer 里只当身份用
  （`confirmedCsvSaves` 的键、`isCsv` 判断、`CELL("filename")`），而插件页本来
  拿不到、也不该拿到绝对路径。绝对路径留在引擎（`saveAs` 回执的 `path`）。
- **前端没有做“另存为 → 选 CSV”的接线**：fork 用 `WorkbookSaveResult.csvSaveAsPath`
  把路径从主进程带回来，本宿主没有这条回传（也不该有，宿主只签 `save:` token）。
  今天要导出成 CSV 用 Data › 导出 CSV（C1），语义等价（副本，不切会话）。

验收结果：`scripts/verify.mjs` 新增「CSV 会话」check（status / meta 方言 / open 体积 /
chunk 基线 ZIP / `xlsx.read` / `save` 文本与 BOM 策略 / `baseHash` stale /
无页面 `apply` 写值 + `format_range` 被拒 / `create` 建 CSV 与多表被拒 /
扩展名守卫），全绿；`node --test tests/*.test.mjs` 33 项全绿；
`tsc --noEmit` 干净；`build.mjs --page-only` 可出包；`editor-diff --check` 一致；
新增 `tests/csv-host.test.mjs` 端到端跑「引擎 → 页面 bridge → 宿主适配层 → 磁盘」的
CSV 保存（含连续保存不 stale、连续保存哈希跟着回执走）。

§9 清单里**尚未**满足的（下一阶段，不是回归）：

- 编码写回（GB18030 源存回去仍是 UTF-8，只在方言里标注 `legacy`）；
- 分隔符 `\t` / `.tsv` 的独立认领（内部已支持 Tab，但没有 `.tsv` claim）；
- CSV 会话的 UI 禁用（新增/重命名工作表、图表/透视表等入口仍可点，点了会在保存前
  被引擎/页面拒绝，而不是灰掉）；
- 大 CSV 的流式读（v1 全量物化，受 `PAGE_PARSE_BYTES` 挡上限）；
- 公式提示对话框（见 §8 C1 的已知缺口）。

### C3：方言、TSV 与体验（2–4 天）

- 原编码写回（`iconv-lite` 或宿主 API）；
- `.tsv` 认领与固定 Tab；
- CSV 会话 UI 禁用不可表示入口；
- 大 CSV 的流式读 + 引擎侧保存；
- CSV 注入防护设置（`csv.sanitizeFormulas`）。

---

## 9. 验收清单

- [ ] 双击 `data.csv` 打开；标签名 `data.csv`；状态栏提示 CSV；
- [ ] 编辑单元格 → `Ctrl+S` → 文件仍是 CSV；重新打开值一致；
- [ ] 分隔符 `,` / `;` / `\t` 与 CRLF / LF 保存后保持不变；
- [ ] UTF-8 BOM 保留；GB18030 源可读，保存提示“写为 UTF-8”；
- [ ] 引号、逗号、多行字段、`""` 转义往返不坏；
- [ ] 前导零 `007`、`+86`、`>15` 位 ID 仍为文本；
- [ ] 空 CSV 打开显示空表提示，保存不炸；
- [ ] CSV → 另存为 `.xlsx` 成功，会话切到 xlsx，后续保存走 plan；
- [ ] xlsx → 另存为 `.csv` 成功，原 xlsx 会话不变；
- [ ] `xlsx.read {what:'context'|'range'|'find'}` 对 CSV 可用；
- [ ] `xlsx.apply` 无页面改 CSV；`sheets` / `objects` / 格式 op 被拒且消息明确；
- [ ] `xlsx.create` 建 `.csv`；多表请求被拒；
- [ ] 页面打开时 `xlsx.apply` 改 CSV、`ack` 回执哈希与磁盘一致；
- [ ] AutoSave / 恢复副本对 CSV 不运行；手动保存后无残留草稿；
- [ ] `pnpm verify:xlsx` / `pnpm test:xlsx` / `pnpm typecheck` 全绿；
- [ ] xlsx / xlsm / xltx 的流式、保存、租约、agent 用例无回归。

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 物化基线与磁盘 CSV 哈希混淆 | CAS 误判 / 保存覆盖 | §4.5 明确：哈希只对磁盘；`open.size` 才用基线 |
| 基线缓存不失效 | 保存后读旧值 | 缓存键含源哈希；保存后 hash 变；`refreshAuthoritativeBytes()` |
| 大 CSV 物化爆内存 | 页面 OOM | `CSV_SOURCE_MAX_BYTES` + `PAGE_PARSE_BYTES` 双上限，超限拒绝 |
| 保存丢格式/对象 | 用户以为保存了 | CSV 会话一次性提示；不可表示 op 引擎拒绝；另存为 .xlsx 逃生 |
| 编码写回改变字节 | 下游系统乱码 | v1 明确提示；C3 按原编码写回 |
| 分隔符写错 | 整表错列 | 方言从源检测并随 `meta` 传到保存；不用固定逗号 |
| Save As 身份切换错 | 后续写入错文件 | §4.4 矩阵；csv→xlsx 清 `csvPath`；xlsx→csv 不切 ref |
| CSV 公式注入 | 打开即执行 | C3 设置项；v1 文档标注；不擅自改写用户文本 |
| fork 清单漂移 | `verify` 失败 | 改完 `src/editor` 后跑 `sync` 更新 `editor.manifest.json` |
| claims 抢走其他 CSV 插件 | 用户无法用别的插件 | `csv` 用独立 claim 较低 priority（如 90），或先只做 C1 |

---

## 11. 待定决策

1. **CSV 认领优先级**：`csv` 与 `xlsx` 同 claim（100），还是单独一条 90，
   给未来专用 CSV 插件让路？
2. **v1 是否允许页面格式化**：允许但提示（Excel 风格），还是直接禁用入口？
3. **编码写回**：C2 就引 `iconv-lite`，还是按本文 v1 统一 UTF-8？
4. **Save As 到 CSV 的语义**：xlsx→csv 保持原会话（本文推荐），还是像 Excel
   一样切换身份？
5. **大 CSV**：C2 直接卡 32 MB，还是把流式读提前到 C2？
6. **`.tsv` / `.txt`**：是否在 C2 一起认领？`.txt` 容易和其他插件冲突，
   建议只认 `.csv` / `.tsv`。

---

## 12. 一句话实施顺序

先做 C1（不动 claims，把导入导出接上）→ 再做 `csv-source.ts` 与读路径基线化
→ 接 `page meta/open/chunk/save` → 接宿主 `csvPath` 与 `csvContent` →
最后加 claims 与 verify。**不要先改 claims**：在引擎能把 CSV 物化成 XLSX 之前
认领 `.csv`，只会让双击打开直接报错。
