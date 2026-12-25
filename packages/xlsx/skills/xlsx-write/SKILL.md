---
name: xlsx-write
description: xlsx 写入能力（L2）：xlsx.guide / xlsx.create / xlsx.apply，含四组 op、令牌、dryRun/回滚、排序与公式语义、新建工作簿和 CSV 写入限制。用户要新建、修改单元格、格式/结构/工作表/对象、排序或写报告时加载；读取看 xlsx-read，报错恢复看 xlsx-recovery。
---

# xlsx 写入类命令

> 全局范围/令牌/禁止 write/edit 见 `xlsx` 主技能。写操作只落当前 `ref`，不改其它文件。

## 1. 写前先查 op

```text
xlsx.guide({ ref, group? })        // 四组 op 名与数量
xlsx.guide({ ref, group: "cells", op: "set_range" })  // 单条 schema 与示例
```

不要凭记忆写 op；不存在的 op 会整批拒绝。

四组 op：

| 组 | 无页面可执行 | 例子 |
| --- | --- | --- |
| `cells`（12） | 是（`convert_to_values` 除外） | `set_cell` `set_range` `set_formula` `format_range` `find_replace` `fill_range` `copy_range` `sort_range` |
| `structure`（10） | 是 | `insert_rows` `delete_rows` `insert_cols` `delete_cols` `merge_cells` `set_row_height` `set_col_width` |
| `sheets`（6） | 是 | `add_sheet` `rename_sheet` `delete_sheet` `duplicate_sheet` `move_sheet` `set_sheet_hidden` |
| `objects`（28） | **否（需页面）** | 图表、形状、图片、表格、透视表、条件格式、数据验证、批注、筛选、冻结、保护等 |

## 2. `xlsx.apply` 写批

```text
xlsx.apply({
  ref, commands: [ ... ], baseHash?, docRev?, structureEpoch?, dryRun?
})
```

- 一批最多 **200** 条；一条被拒 = 整批回滚不动；
- 令牌从最近一次 `xlsx.read` / `xlsx.analyze` 首行取：
  - 含 A1 坐标 / 结构类 op 需要 `structureEpoch`；
  - 内容型 op（fill/copy/sort/find）需要 `docRev`；
  - 无页面时按 `baseHash` 做磁盘 CAS；
- 不确定先 `dryRun: true` 检查；成功后回执带新令牌；
- 有页面时走页面事务，无页面时走引擎网关；`objects` 组无页面会 `command.page-unavailable`，整批被拒后不要换 `write` 绕过；
- 批内任一 op 失败会回滚并返回 `index` + `code`。

## 3. 新建文件 `xlsx.create`

```text
xlsx.create("file:///w/2026预算.xlsx", {
  sheets: [
    { name: "预算", rows: [["项目", "金额"], ["差旅", 1200], ["合计", "=SUM(B2:B3)"]] },
    { name: "说明", rows: [["口径", "含税"]] }
  ]
})
```

- `ref` 必须**尚不存在**、父目录已存在；目标存在 → 改用 `xlsx.apply`；
- `rows` 二维数组中以 `=` 开头写成公式；也支持 `rows` / `csv` 建单表；
- 空内容 = 空白工作簿；`.csv` 只允许一张表，多表请求被拒；新建 CSV 会带 BOM、CRLF 便于 Excel 打开。

## 4. 排序与公式语义

- `sort_range` 是**整行搬家**：值、公式、样式都跟着行走（页面侧富文本也一起搬；无页面时富文本按纯文本处理）；
- 公式里的相对引用按行号位移重写（`=B2*C2` 从第 2 行搬到第 4 行 → `=B4*C4`），`$` 锚定行列不动；
- `hasHeader: true` 时表头行不参与排序；
- 含公式的列可以直接排，不需要先 `convert_to_values`；
- 排完不要再用 `set_formula` 重写整列公式；排序已搬样式，不要补 `format_range`；
- 行高、列宽、合并区是行列级属性，排序不动它们（要改单独调 `set_row_height` / `set_col_width` / `merge_cells`）。

## 5. CSV 写入限制

- 单表 + 值：`xlsx.apply` 只接受 cells 组的值类 op 与行列增删；
- `sheets` 组、`format_range`、`merge_cells`、行高/列宽/隐藏、对象类 op → `command.unsupported`；需要这些请另存/新建 `.xlsx`；
- 保存按源方言写回（分隔符/行尾/BOM）；CSV 没有公式，公式会保存成当前值；
- 不要把 CSV 内容手工拼成文本后写盘，也不要用 `write`/`edit` 工具改表格。

## 6. 写报告

分析结果要落盘时不要改源文件：用 `xlsx.create` 新建工作簿或 `xlsx.apply` 新建工作表；在「说明」表记录来源 `hash`、区域、排除行、筛选/分组/度量与 `coverage`，写后 `xlsx.read` 复读校验。

## 提问建议

- 沿用主技能的提问规则；只在写入目标不明确或不可逆操作有歧义时问（例如覆盖目标、汇总口径写入位置）。
- 用户跳过不确定的展示格式时采用最简结构（原值 + 说明表），不要自行改源数据。

### 不要问

- 能从 `xlsx.guide` / `xlsx.read` 查到的 op schema 与文件结构；
- 用户已经明确的写入位置、内容或输出文件名。

### 常见写入错误

| 症状 | 错误码 | 处置 |
| --- | --- | --- |
| 需要页面但无租约 | `command.page-unavailable` | 先打开文件/页面，或只用前 3 组 op |
| 令牌过期 | `command.stale` / `command.stale-index` | 重新 read 取新令牌，不要重试旧请求 |
| 目标已存在 | `command.invalid` | 改用 `xlsx.apply`，不要覆盖新建 |
| CSV 不支持格式/对象 | `command.unsupported` | 另存/新建 `.xlsx` |
| 写操作超时/失败 | `command.timeout` / 失败回执 | 查看是否回滚；必要时缩小批次；详见 `xlsx-recovery` |
