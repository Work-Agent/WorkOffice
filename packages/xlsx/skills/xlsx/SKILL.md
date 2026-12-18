---
name: xlsx
description: 读写工作区里的单个 .xlsx（Excel 工作簿）。四个命令：xlsx.guide 查命令目录、xlsx.read 读、xlsx.create 新建、xlsx.apply 提交命令批。禁止用 write/edit 改 .xlsx。
---

## 范围

- 只处理**一个表格文件**：`.xlsx` / `.xlsm` / `.xltx`，以及 `.csv`；
- 不支持目录、跨文件合并、批量转换；`ref` 必须是工作区里的 `file://` 地址。

## `.csv` 的额外约束

- 单表 + 值：`xlsx.read` 全部 `what` 可用，`xlsx.apply` 只接受 cells 组的值类 op
  与行列增删；`sheets` 组、`format_range`、`merge_cells`、行高列宽/隐藏这类 op
  **整批**被拒（`command.unsupported`）。要格式就另存/新建 `.xlsx`。
- 保存按源方言写回（分隔符 / 行尾 / BOM 从文件里识别），不要自己拼 CSV 文本。
- `xlsx.create` 可以建 `.csv`（只接受一张表）；多表请求会被拒。
- 公式会保存成当前值（CSV 没有公式），算完再写。

## 助手命令

| 命令 | 用途 |
| --- | --- |
| `xlsx.guide({ ref })` | 命令目录：四组 op 名与数量；`group` / `op` 取 schema 与示例 |
| `xlsx.read({ ref, what })` | `context` / `sheets` / `range` / `formulas` / `find` / `audit` / `layout` / `format` |
| `xlsx.create({ ref, sheets })` | **新建**：ref 必须不存在；`[{ name, rows }]`，也支持 `rows` / `csv` |
| `xlsx.apply({ ref, commands })` | 按顺序执行一批命令（≤200）；一条被拒 = 整批不动 |

**读结果首行是令牌**：`hash=… size=…`（有页面时还有 `docRev` / `structureEpoch`）。
写批里含 A1 坐标 / 结构类命令要 `structureEpoch`，内容型命令（fill/copy/sort/find）要 `docRev`：
**从最近一次 `read` 的首行取**（有页面时才有这两个值），写成功后的回执里会带新的令牌。

文件正文 `grep` 会返回命中的单元格。`xlsx.read find` 返回 `hits` 和覆盖范围或截断状态。对已打开的工作簿用 `xlsx.locate` 传入该次结果的 `locator`，有页面 `structureEpoch` 时一并传入。跨表汇报时区分磁盘结果与打开页的当前编辑数据。

多个工作簿同时打开时，命令按 `ref` 精确作用于该文件；`xlsx.read` 也读该 `ref` 自己的页面模型。
要汇报「另一个文件没有改动」，先对它做一次 `xlsx.read`（比对其 hash/内容）再下结论，
不要只凭「没有对它发命令」就断言它保持原样。

## 读版式与格式

- `xlsx.read({ what: "layout", sheet })` → 合并区、行高、列宽、**隐藏列 / 隐藏行**；
- `xlsx.read({ what: "format", sheet, range })` → 单元格字体、填充、数字格式、对齐、边框；
- 改格式前先读 `format`，不要拿旧文件猜当前样式；
- `layout` / `format` 的结果也带 `hash` 首行，可直接作为写命令基线。

### 隐藏列 / 隐藏行

- 问「有没有隐藏列 / 隐藏了哪些列」：先看 `context`（每个工作表一行，带
  `hiddenCols=E,F`、`hiddenRows=3`）或 `layout`；`context` 没有 `hiddenCols=`
  才是真的没有隐藏列。`sheets` 的表头同样带这两个字段，`audit` 也有汇总。
- 隐藏的空白列（整列隐藏、没有内容）**也算隐藏列**，会一并列出；不要因为
  used 区域里看不到就回答没有。
- 隐藏区域很长时压缩成区间（`E:G`）；两个/三个连续列直接逐个列字母（`E,F`）。

示例：先看 A1:B2 现有边框，再补一条底部边框：

```text
xlsx.read({ ref, what: "format", sheet: "Sheet1", range: "A1:B2" })
xlsx.apply({ ref, commands: [{
  op: "format_range", sheet: "Sheet1", range: "A1:B2",
  format: { border: { type: "bottom", color: "#4472C4" } }
}] })
```

## 三步循环

1. `xlsx.read({ what: "context" })` → 令牌 + 工作表名（**用名称，不要用 id**）
2. `xlsx.guide()` → 分组与 op 名；`{ group }` / `{ op }` 取 schema
3. `xlsx.apply({ ref, commands: [{ op: "set_range", sheet: "Sheet1", start: "A1", values: [[...]] }] })`
   - 不确定时先 `dryRun: true`；
   - 改完结构后再 `read` 一次，别拿旧坐标继续写。

## 四组命令

| 组 | 数量 | 无页面可执行 | 例子 |
| --- | --- | --- | --- |
| `cells` | 12 | 是（`convert_to_values` 除外） | `set_cell` `set_range` `set_formula` `format_range`（含 `border`） `find_replace` `fill_range` `copy_range` `sort_range` |
| `structure` | 10 | 是 | `insert_rows` `delete_rows` `insert_cols` `delete_cols` `merge_cells` `set_row_height` `set_col_width` |
| `sheets` | 6 | 是 | `add_sheet` `rename_sheet` `delete_sheet` `duplicate_sheet` `move_sheet` `set_sheet_hidden` |
| `objects` | 28 | **否（需页面）** | 图表、形状、图片、表格、透视表、迷你图、条件格式、数据验证、批注、筛选、冻结、保护、页面设置、定义名称 |

页面没打开时混进 `objects` → 整批回 `command.page-unavailable`。不要换 `write` 绕，
要么让用户打开文件，要么只用前 3 组能表达的改动。

## 排序与公式

`sort_range` 是**整行搬家**（Excel 语义）：值、公式、样式都跟着行走（页面侧富文本
也一起搬，无页面时富文本按纯文本处理）；公式里的相对引用按行号位移重写
（`=B2*C2` 从第 2 行搬到第 4 行就是 `=B4*C4`），`$` 锚定的行列不动
（`=$B$2*C2` → `=$B$2*C4`）。表头行（`hasHeader: true`）不参与。

页面打开时（有租约）这条 op 走 Univer 原生排序（`ReorderRangeCommand`），
无页面时走引擎里同一套语义的实现，两边结果一致；人工点 Ribbon 的排序也是这条。

因此：

- 含公式的列**可以直接排**，不要先 `convert_to_values` 再排；
- 排完**不要**再用 `set_formula` 把整列公式按行重写一遍 —— 那是旧引擎的行为
  （公式原样搬走、相对引用指错行）逼出来的补丁，现在不需要；
- 不要为了“保住格式”在排序后补 `format_range`：格式已经随行过去了；
- 行高、列宽、合并区是行列级属性，排序不动它们（要改单独调 `set_row_height` /
  `set_col_width` / `merge_cells`）。

## 新建文件

```text
xlsx.create("file:///w/2026预算.xlsx", {
  sheets: [
    { name: "预算", rows: [["项目", "金额"], ["差旅", 1200], ["合计", "=SUM(B2:B3)"]] },
    { name: "说明", rows: [["口径", "含税"]] }
  ]
})
```

- 字符串以 `=` 开头写成公式；空内容 = 空白工作簿；
- 目标已存在 → 拒绝，改用 `xlsx.apply`；
- 父目录必须已存在（本插件不做目录操作）。
