---
name: docx
description: 编辑工作区里已打开的 .docx（Word 文档）。旧版 .doc/.dot 打开时会自动导入为同名 .docx 副本，编辑只写副本。四个命令：docx.guide 查命令、docx.read 读文档、docx.create 创建空白文件、docx.apply 提交命令批。正文写入必须由用户先打开文档页面；禁止用 write/edit 改 .docx。
---

# Word 文档

## 助手命令

| 命令 | 用途 |
| --- | --- |
| `docx.guide` | 命令目录：三组 op 名 → 组内 schema → 单条 schema。**写之前先调它** |
| `docx.read` | 读：`context` / `blocks` / `comments` / `notes` / `revisions` / `styles` / `audit` |
| `docx.create` | 只创建空白 seed 文件；不写正文；目标必须不存在 |
| `docx.apply` | 在已打开的文档页执行命令批；`commands` 必须是 **JSON 字符串** |

通过 `command` 调用：

```json
{
  "domain": "docx",
  "action": "apply",
  "input": {
    "ref": "file:///w/报告.docx",
    "commands": "[{\"op\":\"setText\",\"index\":3,\"text\":\"新标题\"}]",
    "baseHash": "…",
    "docRev": 12
  }
}
```

用 `docx.read` 的 `what: "find"` 获取段落命中。打开中的文档用 `docx.locate`，传 `locator` 和该次查找的 `docRev`。修改合同条款时，先读取当前版本，再调用 `docx.apply` 并传 `trackChanges: true` 和 `docRev`。保存后用 `what: "revisions"` 核对修订。

如果读取结果带有 `source: "disk"` 和 `warning`（文本输出为 `source=disk warning=...`），
请明确告诉用户结果来自最近保存的文件，可能没有包含未保存的修改。需要查看当前编辑或修改文档时，
先打开文档并重新读取，取得当前页面的 `docRev`。

## 旧版 .doc / .dot

- 用户打开 `.doc/.dot` 时，引擎用 `doc2docx` 转成旁边的 `.docx` 副本（已存在则直接用；
  被占用时叫 `名称.imported.docx`），之后的 `read` / `apply` / 保存都落在副本上。
- 原 `.doc/.dot` 只读，不会被覆盖；也没有 `.docx → .doc` 导出。
- `docx.create` 只接受 `.docx/.docm/.dotx`，不要试图新建 `.doc`。
- `docx.read` / `docx.load` 返回的 `hash` 是副本的 hash，直接把它传给 `apply`。

## 新建文档流程

```text
docx.create({ ref: "file:///w/新文档.docx" })
  → 创建空白 .docx
  → 用 open 工具打开这个 ref（或让用户打开）
  → docx.apply 写入正文
  → 页面 save
```

`create` 只创建空白模板，不写正文；正文仍然必须页面打开后 `apply`。

## 写入前提

- **对应文档页面必须已经打开**。页面没打开时 `apply` 会失败；不要尝试后台改文件，也不要用 `write` / `edit`。
- 新文档先 `docx.create`，再打开页面，再 `apply`。
- 每次写前先 `docx.read` 取 `hash` / `docRev` 和块索引；`apply` 带上它们。
- `command.stale`：文件已被外部修改 → 重新读，不要重放旧批次。
- `command.stale-index`：页面 `docRev` 已变 → 重新读。
- `command.page-unavailable`：让用户先打开文档；不要换通道。

## 三组命令

| 组 | 数量 | 说明 |
| --- | --- | --- |
| `blocks` | 8 | 段落结构 / 文本 / 格式 |
| `editor` | 23 | 字体、段落、域、表格等编辑器 op |
| `actions` | 23 | HTML 片段、图片、图表、修订、批注、脚注、页眉页脚、页面设置、样式、水印 |

所有组都要求页面打开。用 `docx.guide({ group })` / `({ op })` 取 schema。

## 块命令速查

```text
insertParagraph { after, text, heading }   // after=null → 文档开头
setText         { index, text }
setHeadingLevel { index, level }           // 0=正文，1..6=Heading N
setTextStyle    { index, bold?, italic?, underline?, size?, color?, align? }
deleteBlock     { index }
moveBlock       { index, to }
findReplace     { find, replace }
```

## 审阅 / 页面设置 / 样式动作

这些动作现在已接线，和手工 Ribbon 操作走同一路径；先用 `docx.read` 取块索引、批注/脚注 id、节索引：

```text
add_comment / reply_comment / resolve_comment / delete_comment
insert_footnote / insert_endnote / delete_note / edit_note
set_header_footer { kind, text, view? }
set_page_setup { section? | blockIndex?, paper?, width?, height?, orientation?, margins?, columns?, titlePg?, pageNumberStart?, pageNumberFormat? }
insert_section_break { afterBlockIndex, type? }
define_style { styleId, ... }   // 之后用 applyStyle op 应用
set_watermark { text? , image?, fontFamily?, color?, opacity?, diagonal?, scale?, washout? }
```

- 批注的 `parentId` / `id`、脚注的 `id` 来自 `docx.read({ what: 'comments' | 'notes' })`，不要自己猜。
- `set_header_footer` / `set_page_setup` / `insert_section_break` / `define_style` / `set_watermark` 修改的是文档附属状态；页面队列会在同一批结束时保存。
- `write_document` / `generate_mindmap` 仍未接线（需要 WorkStudio 助手侧模型/卡片）；不要调用。

## 铁律

- 一批 ≤200 条；一条被拒 = 整批回滚，按回执里的 `index` + `code` 修那一条后整批重发。
- 结构命令会移动后续块，同一批里后面命令的 `index` 要按执行后的位置算；不确定就拆批重读。
- 表格是整块：`blocks` 组只能删/移；单元格编辑用 `editor` 的表格 op。
- 标题效果依赖文档已有 Heading 样式。
- 含域代码的段落避免 `setText`（会丢域），只改格式。
- **另存为 / 文件列表 / 标签页不属于本插件**；新建只提供空白 seed，正文仍要页面写。
- 目录里没有的 op 都不存在；`docx.guide` 是唯一可用面。
