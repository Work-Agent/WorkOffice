---
name: xlsx-read
description: xlsx 读取能力（L2）：xlsx.read 的 context/sheets/range/formulas/find/audit/layout/format 与 xlsx.locate，包含返回字段、隐藏行列、版式/格式、基础分页与令牌。用户要查看表格内容、结构、公式、格式、查找/定位单元格时加载；数据分析用 xlsx-analysis；跨文件多 CSV 关联/星型分析不要加载本技能，改用 xlsx-analysis-advanced；大表/分页/懒加载回退用 xlsx-large-data，报错恢复用 xlsx-recovery。
---

# xlsx 读取类命令

> 全局范围、令牌和提问规则见 `xlsx` 主技能；分析类命令优先 `xlsx.inspect` / `xlsx.query` / `xlsx.diagnose`（见 `xlsx-analysis`），结构化兼容在 `xlsx.analyze`。

## 1. `xlsx.read`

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

### 基础 `range`

```text
xlsx.read({ ref, what: "range", sheet: "Sheet1", range: "A1:C20" })
xlsx.read({ ref, what: "range", sheet: "Sheet1", range: "A1:Z5000", cols: "A,C:E", maxRows: 200 })
```

- 不传 `range` 默认 `A1` 或 `loadedRange`；大表必须先缩小范围或分页（详见 `xlsx-large-data`）；
- 带 `where`（`all/formula/error/blank/nonEmpty/number/text`）时返回 `data.cells` 命中单元格列表；不带时返回 `data.rows`；
- `nextCursor` 续读必须保持 `sheet/range/cols/where/maxRows` 一致；文件变化返回 `command.stale`；
- 结果文本首行是 `hash=... size=...` 令牌，写命令用它做基线；
- 没读完（`complete=false` / `truncated=true`）不许说“全部/完整”。

### `find` + `xlsx.locate`

```text
xlsx.read({ ref, what: "find", sheet: "S", query: "已完成", limit: 100 })
xlsx.locate({ ref, locator: "<命中结果的 locator>", structureEpoch? })
```

- `find` 结果可能 `truncated=true` / `complete=false`，必须说明覆盖范围；
- `xlsx.locate` 只作用于已打开页面（不重载文件）；有 `structureEpoch` 时一并传。

## 2. 版式、格式与隐藏行列

- 改格式前先 `xlsx.read({ what: "format", sheet, range })` 看当前样式；
- **隐藏列 / 隐藏行**：
  - 先看 `context`（每表带 `hiddenCols=E,F`、`hiddenRows=3`）或 `layout`；
  - `context` 没有 `hiddenCols=` 才是真的没有隐藏列；
  - 隐藏的空白列（整列隐藏、无内容）也算隐藏列，不能因为 used 区域看不到就回答没有；
  - 连续列压缩成区间（`E:G`），少量连续列逐个列字母（`E,F`）。
- `layout` / `format` 输出也带 `hash` 首行，可作为写命令基线；
- 格式修改属于写入 op（`format_range`），按 `xlsx-write` 的写批规则提交。

## 3. 读取组合关系

```text
context / sheets → layout（看合并表头/隐藏行列）→ range（看值/边界）
find → locate（页面定位）
format（读现状）→ xlsx-write 的 apply(format_range)（写入）
分析/汇总 → xlsx.inspect → xlsx.query（见 xlsx-analysis）；旧 schema/profile/aggregate 兼容 → xlsx.analyze
```

- 页面打开且是懒加载/流式模型时，只有已加载 `loadedRange` 内的单元格可信；超出范围会由引擎回退磁盘并标 `live=disk-fallback` / `live-edits-not-included`，不要自行猜测空单元格；
- 普通 `range` / `find` 在页面预览不完整时也会回退磁盘，回复要如实说明来源是磁盘版本。

## 提问建议

- 沿用主技能 `xlsx` 与 `xlsx-analysis` 的提问规则；读取任务只在 sheet / 范围歧义且会改变结果时问。
- 一次最多一张卡，用户跳过采用默认工作表和已加载/used 范围，并在回复说明。

### 默认值

| 入参 | 默认值 |
| --- | --- |
| sheet | 当前 sheet 或工作簿首张有数据的表 |
| range | 小范围预览用 `A1` 起；大表按 `xlsx-large-data` 分页 |
| 隐藏行列 | 按 `context` / `layout` 输出如实报告 |

### 不要问

- 能从 `context` / `sheets` / `layout` / `grep` 得到的信息；
- 用户已经明确的 sheet、range、query。
