# 工作簿读取与写入（read-write）

> 通用范围、令牌、默认值与提问规则见 `../SKILL.md`。本文件覆盖读取类命令与写入类命令，多阶段任务可在同一技能内组合使用。

## 一、读取：xlsx.read 与 xlsx.locate

```text
ws xlsx/xlsx read <ref> --what <what> [--sheet ...] [--range ...] [--query ...] ...
```

| `what` | 用途 | 关键结果字段 |
| --- | --- | --- |
| `context` | 工作表清单与概览（行/列/used/隐藏行列） | `text`、首行 `hash=… size=…`；每表一行含 `hiddenCols` / `hiddenRows` |
| `sheets` | 各表前 20 行预览 | 表头带 `hiddenCols` / `hiddenRows` |
| `range` | 区域值/文本；支持 `cols` / `maxRows` / `where` / `cursor` | `rows/cells/complete/nextCursor`；文本表格 |
| `formulas` | 公式清单（可 `sheet` / `limit`） | `text` 列表 |
| `find` | 查找单元格（`query`、`regex`、`matchCase`、`limit`） | `hits/matches/truncated/complete`，`locator` 可给 `xlsx.locate` |
| `audit` | 包结构诊断（部件/异常） | 诊断文本 |
| `layout` | 合并区、行高、列宽、隐藏行列 | 版式文本（不含单元格值） |
| `format` | 单元格字体/填充/数字格式/对齐/边框 | 格式文本 |

### 基础 range

```text
xlsx.read({ ref, what: "range", sheet: "Sheet1", range: "A1:C20" })
xlsx.read({ ref, what: "range", sheet: "Sheet1", range: "A1:Z5000", cols: "A,C:E", maxRows: 200 })
```

- 不传 `range` 默认 `A1` 或 `loadedRange`；大表必须先缩小范围或分页（详见 `large-data.md`）。
- 带 `where`（`all/formula/error/blank/nonEmpty/number/text`）时返回 `data.cells` 命中单元格列表；不带时返回 `data.rows`。
- `nextCursor` 续读必须保持 `sheet/range/cols/where/maxRows` 一致；文件变化返回 `command.stale`。
- 结果文本首行是 `hash=... size=...` 令牌，写命令用它做基线。
- 没读完（`complete=false` / `truncated=true`）不许说“全部/完整”。

### find 与 xlsx.locate

```text
xlsx.read({ ref, what: "find", sheet: "S", query: "已完成", limit: 100 })
xlsx.locate({ ref, locator: "<命中结果的 locator>", structureEpoch? })
```

- `find` 结果可能 `truncated=true` / `complete=false`，必须说明覆盖范围。
- `xlsx.locate` 只作用于已打开页面（不重载文件）；有 `structureEpoch` 时一并传。

### 版式、格式与隐藏行列

- 改格式前先 `xlsx.read({ what: "format", sheet, range })` 看当前样式；格式修改属于写入 op（`format_range`）。
- `layout` / `format` 输出也带 `hash` 首行，可作为写命令基线。
- 隐藏列 / 隐藏行：
  - 先看 `context`（每表带 `hiddenCols=E,F`、`hiddenRows=3`）或 `layout`。
  - `context` 没有 `hiddenCols=` 才是真的没有隐藏列。
  - 隐藏的空白列（整列隐藏、无内容）也算隐藏列，不能因为 used 区域看不到就回答没有。
  - 连续列压缩成区间（`E:G`），少量连续列逐个列字母（`E,F`）。

### 读取组合关系

```text
context / sheets → layout（看合并表头/隐藏行列）→ range（看值/边界）
find → locate（页面定位）
format（读现状）→ apply(format_range)（写入）
分析/汇总 → xlsx.inspect → xlsx.query（见 analysis.md）；旧 schema/profile/aggregate 兼容 → xlsx.analyze
```

## 二、写入：xlsx.guide / xlsx.create / xlsx.apply

写操作只落当前 `ref`，不改其它文件。

### 写前先查 op

```text
xlsx.guide({ ref, group? })        // 四组 op 名与数量
xlsx.guide({ ref, group: "cells", op: "set_range" })  // 单条 schema 与示例
```

不要凭记忆写 op；不存在的 op 会整批拒绝。

| 组 | 无页面可执行 | 例子 |
| --- | --- | --- |
| `cells`（12） | 是（`convert_to_values` 除外） | `set_cell` `set_range` `set_formula` `format_range` `find_replace` `fill_range` `copy_range` `sort_range` |
| `structure`（10） | 是 | `insert_rows` `delete_rows` `insert_cols` `delete_cols` `merge_cells` `set_row_height` `set_col_width` |
| `sheets`（6） | 是 | `add_sheet` `rename_sheet` `delete_sheet` `duplicate_sheet` `move_sheet` `set_sheet_hidden` |
| `objects`（28） | **否（需页面）** | 图表、形状、图片、表格、透视表、条件格式、数据验证、批注、筛选、冻结、保护等 |

### 写批与令牌

```text
xlsx.apply({
  ref, commands: [ ... ], baseHash?, docRev?, structureEpoch?, dryRun?
})
```

- 一批最多 **200** 条；一条被拒 = 整批回滚不动。
- 令牌从最近一次 `xlsx.read` / `xlsx.analyze` 首行取：
  - 含 A1 坐标 / 结构类 op 需要 `structureEpoch`；
  - 内容型 op（fill/copy/sort/find）需要 `docRev`；
  - 无页面时按 `baseHash` 做磁盘 CAS。
- 不确定先 `dryRun: true` 检查；成功后回执带新令牌。
- 有页面时走页面事务，无页面时走引擎网关；`objects` 组无页面会 `command.page-unavailable`，整批被拒后不要换 `write` 绕过。
- 批内任一 op 失败会回滚并返回 `index` + `code`；结构类 op 会移动后续索引，不确定就拆批重读。

### 新建文件 xlsx.create

```text
xlsx.create("file:///w/2026预算.xlsx", {
  sheets: [
    { name: "预算", rows: [["项目", "金额"], ["差旅", 1200], ["合计", "=SUM(B2:B3)"]] },
    { name: "说明", rows: [["口径", "含税"]] }
  ]
})
```

- `ref` 必须**尚不存在**、父目录已存在；目标存在 → 改用 `xlsx.apply`。
- `rows` 二维数组中以 `=` 开头写成公式；也支持 `rows` / `csv` 建单表。
- 空内容 = 空白工作簿；`.csv` 只允许一张表，多表请求被拒；新建 CSV 会带 BOM、CRLF 便于 Excel 打开。

### 排序与公式语义

- `sort_range` 是**整行搬家**：值、公式、样式都跟着行走（页面侧富文本也一起搬；无页面时富文本按纯文本处理）。
- 公式里的相对引用按行号位移重写（`=B2*C2` 从第 2 行搬到第 4 行 → `=B4*C4`），`$` 锚定行列不动。
- `hasHeader: true` 时表头行不参与排序。
- 含公式的列可以直接排，不需要先 `convert_to_values`。
- 排完不要再用 `set_formula` 重写整列公式；排序已搬样式，不要补 `format_range`。
- 行高、列宽、合并区是行列级属性，排序不动它们（要改单独调 `set_row_height` / `set_col_width` / `merge_cells`）。

### CSV 写入限制

- 单表 + 值：`xlsx.apply` 只接受 cells 组的值类 op 与行列增删。
- `sheets` 组、`format_range`、`merge_cells`、行高/列宽/隐藏、对象类 op → `command.unsupported`；需要这些请另存/新建 `.xlsx`。
- 保存按源方言写回（分隔符/行尾/BOM）；CSV 没有公式，公式会保存成当前值。
- 不要把 CSV 内容手工拼成文本后写盘，也不要用 `write`/`edit` 工具改表格。

### 写报告

分析结果要落盘时不要改源文件：用 `xlsx.create` 新建工作簿或 `xlsx.apply` 新建工作表；在「说明」表记录来源 `hash`、区域、排除行、筛选/分组/度量与 `coverage`，写后 `xlsx.read` 复读校验。

### 常见写入错误

| 症状 | 错误码 | 处置 |
| --- | --- | --- |
| 需要页面但无租约 | `command.page-unavailable` | 先打开文件/页面，或只用前 3 组 op |
| 令牌过期 | `command.stale` / `command.stale-index` | 重新 read 取新令牌，不要重试旧请求 |
| 目标已存在 | `command.invalid` | 改用 `xlsx.apply`，不要覆盖新建 |
| CSV 不支持格式/对象 | `command.unsupported` | 另存/新建 `.xlsx` |
| 写操作超时/失败 | `command.timeout` / 失败回执 | 查看是否回滚；必要时缩小批次；详见 `recovery.md` |
