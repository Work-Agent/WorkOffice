---
name: pdf
description: 读取工作区里的 PDF（只读）。read 取元数据，grep 查页文本，pdf.read 读大纲 / 文本 / 结构化版面 / 表格 / 查找，open 用查看器定位到页。禁止用 write/edit 改 .pdf。
---

# PDF 文档（只读）

PDF 插件只读：没有编辑命令，也不要尝试 `write` / `edit` 改 `.pdf`。
查看器提供渲染、翻页、缩放、搜索、大纲、缩略图、链接、打印、复制全文、
导出 TXT / Markdown 和另存副本。

## 三个读取入口

| 入口 | 用途 |
| --- | --- |
| `read <ref>` | 元数据：name / size / pageCount / title / author / hash |
| `grep <ref> <query>` | 页文本检索，返回 `pdf:page:N`、片段与扫描覆盖提示 |
| `command pdf/read {ref, what, ...}` | `context` / `outline` / `pages` / `text` / `blocks` / `tables` / `find` |

## `pdf.read` 的 what

| what | 参数 | 返回 |
| --- | --- | --- |
| `context` | — | 元数据 + hash + `textLayer` + `ocrAvailable` |
| `outline` | — | 书签树（标题 → 页码） |
| `pages` | `limit?` | 页尺寸 / 旋转 |
| `text` | `page`（1-based）、`limit?` | 该页文本（字符数上限） |
| `blocks` | `page` 或 `fromPage`、`limit?`（页数，默认 10）、`format?` | 版面块 JSON；`format:"md"` 给 Markdown |
| `tables` | 同 `blocks` | 只保留识别出的表格块 |
| `find` | `query`、`mode?`、`caseSensitive?`、`wholeWord?`、`limit?` | `{hits, scanned, total, complete}`；命中带 bbox / 片段 |

- `blocks` 的块类型：`heading` / `para` / `list` / `table` / `figure` /
  `header` / `footer`；bbox 是 PDF 用户空间 `[x1,y1,x2,y2]`（y 向上）。
- `blocks` / `tables` 返回 `scanned / total / complete / nextCursor`；
  没读完时把 `nextCursor` 原样传给下一次请求，不要自己猜页码。
- `find` 的 `limit` 是**命中条数**，不是页数。没扫完时 `complete:false`，
  以 `scanned / total` 判断覆盖，不要把“没搜到”当成“不存在”。
- `find` 支持 `mode:"regex"`；`caseSensitive` / `wholeWord` 默认都关闭。
- `cursor` 只在 `blocks` / `tables` 续读时使用；文件变化会回 `command.stale`。

```json
{ "domain": "pdf", "action": "read", "input": { "ref": "file:///w/报告.pdf", "what": "blocks", "page": 3, "format": "md" } }
```

## 扫描件与加密

- `context.textLayer` 为 `absent` 时说明前几页没有文本层。
- OCR 不随插件 zip 分发，运行时优先用外部命令 `WORKSTUDIO_PDF_OCR_CMD`，
  其次用系统 `tesseract` + `pdftoppm`/`mutool`/`gs`。`context.ocrAvailable`
  为 `false` 时 `ocr:true` 会明确返回 `pdf.ocr-unavailable`；不要反复重试，
  告知用户安装 OCR 或改作图片处理。
- OCR 抽取：`text` 单页；`blocks`/`tables` 最多 20 页（默认 5）；
  `find` 必须给 `page` 或 `fromPage`，页窗最多 20 页，全本 OCR 检索需要索引，
  本期不做，超出会回 `pdf.ocr-budget`。
- OCR 结果 `source:"ocr"`，带 `confidence` / `warnings`；低置信度或
  非文档页会返回 `figure` 块和 `ocr-rejected:*` 警告。
- 加密 PDF：查看器可输入密码打开；agent 读取会回 `pdf.encrypted`。
  不要猜测密码，也不要一次尝试多组密码；让用户先解锁或提供明确授权。

## 打开与定位

- `open(ref)` 打开查看器；
- `open(ref, "pdf:page:12")` 打开并跳到第 12 页；
- `pdf.read` / `grep` 的 bbox locator 形如 `pdf:page:2@60,760,180,778`，
  只用于高亮引用；搜索插件的投影 locator 固定是 `pdf:page:N`。
- 资源面板点击 PDF 也走同一入口。

## 边界

- 只支持 `file://` 的单个 `.pdf`，上限 128 MB；
- 大文件元数据可能缺页数 / 标题：以查看器加载后的页数为准；
- `resources.read` 默认只返回一条元数据；`{fullText:true}` 才逐页投影正文；
- 不写回 PDF：复制 / 导出文本和另存副本都不会修改原文件。
