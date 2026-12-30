# docx 命令与 op 速查

> 正文命令地址与工作流见 `SKILL.md`；op 的完整 schema 以 `ws docx/docx guide <ref> --op <op>` 为准。

## 三组命令

| 组 | 数量 | 说明 |
| --- | --- | --- |
| `blocks` | 8 | 段落结构 / 文本 / 格式 |
| `editor` | 23 | 字体、段落、域、表格等编辑器 op |
| `actions` | 23 | HTML 片段、图片、图表、修订、批注、脚注、页眉页脚、页面设置、样式、水印 |

所有组都要求对应文档页面已打开。用 `ws docx/docx guide <ref> --group <组>` 或 `--op <op>` 取 schema。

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

这些动作与手工 Ribbon 操作走同一路径。先用 `docx.read` 取块索引、批注/脚注 id、节索引：

```text
add_comment / reply_comment / resolve_comment / delete_comment
insert_footnote / insert_endnote / delete_note / edit_note
set_header_footer { kind, text, view? }
set_page_setup { section? | blockIndex?, paper?, width?, height?, orientation?, margins?, columns?, titlePg?, pageNumberStart?, pageNumberFormat? }
insert_section_break { afterBlockIndex, type? }
define_style { styleId, ... }   // 之后用 applyStyle op 应用
set_watermark { text? , image?, fontFamily?, color?, opacity?, diagonal?, scale?, washout? }
```

- 批注的 `parentId` / `id`、脚注的 `id` 来自 `docx.read --what comments|notes`，不要自己猜。
- `set_header_footer` / `set_page_setup` / `insert_section_break` / `define_style` / `set_watermark` 修改文档附属状态；页面队列会在同一批结束时保存。
- `write_document` / `generate_mindmap` 仍未接线（需要助手侧模型/卡片），不要调用。

## 写入批次铁律

- 一批 ≤200 条；一条被拒 = 整批回滚，按回执里的 `index` + `code` 修那一条后整批重发。
- 结构命令会移动后续块，同一批里后面命令的 `index` 要按执行后的位置算；不确定就拆批重读。
- 表格是整块：`blocks` 组只能删/移；单元格编辑用 `editor` 的表格 op。
- 标题效果依赖文档已有 Heading 样式。
- 含域代码的段落避免 `setText`（会丢域），只改格式。
