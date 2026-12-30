---
name: docx
description: 读写工作区里的 .docx（.docm/.dotx 及可导入的 .doc/.dot/.odt/.ott/.hwp/.hwpx）。读文档、改正文/格式/批注/修订、新建空白文档时使用；PDF/XLSX/PPT 不在本技能范围，禁止用 write/edit 改 .docx。
version: 1.0.0
tags:
  - docx
  - word
capabilities:
  - docx.guide
  - docx.read
  - docx.locate
  - docx.create
  - docx.apply
---

# Word 文档

## 何时使用 / 何时不用

- 使用：读取 Word 内容、结构、批注、修订、样式；修改已打开 `.docx` 的正文、格式、表格、页眉页脚、页面设置、水印；新建空白 `.docx`（随后仍需页面写入）；处理旧格式导入的 `.docx` 副本。
- 不使用：PDF、Excel、PowerPoint 文档（用对应技能）；另存为、文件列表、标签页（宿主职责）；用户已给出最终内容且无需读结构/校验的纯查询。

## 工作流

1. 先读：`ws docx/docx read <ref> --what context`（或 `blocks` / `find` / `comments` / `notes` / `revisions` / `styles` / `audit`），取得 `hash` / `docRev` 与块索引。
2. 写前先查命令目录：`ws docx/docx guide <ref>`，按需取组或单条 schema；不凭记忆写 op。
3. 确认目标文档页面已打开；未打开先让用户打开（新建场景先 `create` 再打开）。
4. 提交命令批：`ws docx/docx apply <ref> --commands '[...]' --baseHash <hash> --docRev <n>`；需要保留修订时加 `--trackChanges true` 并传 `docRev`。
5. 核对结果：保存后按需 `read --what revisions`；读取结果带 `source: "disk"` 或 `warning` 时，明确告知结果来自最近保存文件，可能不含未保存修改。
6. 定位已打开文档：用命中结果的 `locator` 调 `locate`，并传本次读取的 `docRev`。

## 命令选择

| 任务 | 命令 |
| --- | --- |
| 查命令目录/schema | `ws docx/docx guide <ref> [--group blocks] [--op setText]` |
| 读概览/块/批注/修订 | `ws docx/docx read <ref> --what blocks` |
| 查找段落 | `ws docx/docx read <ref> --what find --query '条款'` |
| 定位已打开文档 | `ws docx/docx locate <ref> --locator <locator> --docRev <n>` |
| 新建空白文件 | `ws docx/docx create <ref>` |
| 执行命令批 | `ws docx/docx apply <ref> --commands '[{"op":"setText","index":3,"text":"新标题"}]' --baseHash <hash> --docRev <n>` |

先 `ws --help docx` 核对；未列出的命令不要猜。

## 提问建议

### 判断规则

本技能不向用户提问：信息缺失时使用默认值，并在回复中说明采用了哪些默认值。

### 不要问

- 用户已明确给出的参数。
- 可由工作区或命令手册直接确认的信息。

## 默认值

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `what` | `context` | 仅查看文档概览 |
| 新建格式 | `.docx` | `create` 只接受 `.docx/.docm/.dotx` |
| 修订 | 关闭 `trackChanges` | 仅用户要求保留修订时开启 |
| 命令批大小 | 每批 ≤200 条 | 超过拆批 |
| 保存 | 页面 save | 本插件不提供另存为 |

采用默认值时须在回复中说明。

## 异常与恢复

| 失败形态 | 处置 |
| --- | --- |
| `command.page-unavailable` | 让用户先打开文档页面；不要换通道或改用 `write`/`edit` |
| `command.stale` | 文件被外部修改 → 重新 `read` 取新 `hash`，不重放旧批次 |
| `command.stale-index` | 页面 `docRev` 已变 → 重新读取块索引与 `docRev` |
| 某条被拒（回执含 `index` + `code`） | 整批已回滚 → 修该条后整批重发；结构命令会移动后续索引，不确定就拆批重读 |
| 读取 `source=disk` + `warning` | 结果来自磁盘保存版，可能缺未保存修改；提示用户打开后重读 |

## 边界与禁止

- 正文写入必须页面已打开；`docx.create` 只创建空白 seed 文件，不写正文。
- 禁止用 `write`/`edit` 改 `.docx`；不调用 `guide` 目录里没有的 op；未接线的 `write_document` / `generate_mindmap` 不要调用。
- 旧版 `.doc/.dot`、`.odt/.ott`、`.hwp/.hwpx` 只读导入为旁边 `.docx` 副本，不回写原文件，也不导出旧格式。
- 一批 ≤200 条；一条被拒整批回滚；结构命令会移动后续块索引；标题效果依赖已有 Heading 样式。
- 表格是整块，单元格编辑用 `editor` 组表格 op；含域代码段落避免 `setText`，只改格式。
- 另存为、文件列表、标签页不属于本插件。

## 参考资源

- `references/commands.md`：三组 op 速查、审阅/页面设置/样式动作与写入约束
- `references/import-and-read.md`：旧格式导入、磁盘回退、定位与修订说明
- `examples/edit-document.md`：读取→取令牌→`apply` 的典型批次
- `examples/create-document.md`：新建→打开→写入流程
