---
name: pdf
description: 读取工作区里的 PDF（只读）。pdf.read 读文本、表格并对扫描页做离线 OCR。使用查找结果中的 locator 打开 PDF 并高亮原文。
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
| `ws pdf/pdf read <ref> [--what ...]` | `context` / `outline` / `pages` / `text` / `blocks` / `tables` / `find` |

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
- `find` 支持 `mode:"regex"`，OCR 另支持 `mode:"field"` 按栏名找编号；`caseSensitive` / `wholeWord` 默认都关闭。
- `cursor` 只在 `blocks` / `tables` 续读时使用；文件变化会回 `command.stale`。

```bash
ws pdf/pdf read <ref> --what blocks --page 3 --format md
```

## 扫描件与加密

- `context.textLayer` 为 `absent` 时说明前几页没有文本层。
- `pdf.read --ocr true` 可在 PDF 打开前离线识别简体中文和英文。已有文字层的页优先使用原文。配置了 `WORKSTUDIO_PDF_OCR_CMD` 时沿用该部署的外部引擎。`context` 的 `ocrEngine=tesseract-wasm` 表示使用内置离线引擎。
- 找扫描验收单的设备编号时，先用 `context` 确认页数，再用下面的 `mode:field` 按栏名查找。它检查与栏名同行的编号，返回 `field.status` 和原文位置。继续查询未覆盖的页窗。

```bash
ws pdf/pdf read <ref> --what find --ocr true --fromPage 1 --mode field --query '设备编号'
```

- `field.status=recognized` 时可报告 `field.value`。`field.status=unrecognized` 时，用「第 N 页 · 设备编号：未能识别，需人工核对」报告，已打开时可补一句已高亮栏名。整页置信度不代表该栏的识别状态。对该栏只报告工具返回的识别状态，避免在正文或总结中改写成「空缺」「空白」「未填写」，也不要推测编号内容。
- 用户要求打开原文时，先调用 `open`，原样传入对应结果的 `locator`，再回复。有需人工核对的编号时，优先打开首个待核对的编号栏，其余位置可以在回复中注明页码。若用户明确要求分别打开多个位置，每次等 `open` 返回后再打开下一处，最后停在待核对栏。若连栏名都未识别，只能报告覆盖范围内没有找到可定位的编号栏。
- `ocrAvailable=false` 表示 OCR 资源不可用。提示检查插件安装，避免反复重试。
- OCR 抽取：`text` 单页；`blocks`/`tables` 最多 20 页（默认 5）；
  `find` 必须给 `page` 或 `fromPage`，页窗最多 20 页，全本 OCR 检索需要索引，
  本期不做，超出会回 `pdf.ocr-budget`。
- OCR 命中带 `source:"ocr"` 和 `confidence`。核对 `warnings`、`failedPages` 与覆盖页码，低置信度时提示用户看高亮原文核对。
- 加密 PDF：查看器可输入密码打开；助手遇到 `pdf.encrypted` 时可在取得授权后传打开密码重试。
  不要猜测密码，也不要一次尝试多组密码；让用户先解锁或提供明确授权。

## 打开与定位

- `open(ref)` 打开查看器；
- `open(ref, "pdf:page:12")` 打开并跳到第 12 页；
- `pdf.read find` 的命中携带精确 `locator`，如 `pdf:page:2@60,760,180,778`，跨行可包含多个矩形。`grep` 保留页级 `locator`，精确位置在 `matchLocator`。核对 `complete`、失败页与缺少文字层的页，再决定是否继续查找。
- 资源面板点击 PDF 也走同一入口。

## 边界

- 只支持 `file://` 的单个 `.pdf`，上限 128 MB；
- 大文件元数据可能缺页数 / 标题：以查看器加载后的页数为准；
- `resources.read` 默认只返回一条元数据；`{fullText:true}` 才逐页投影正文；
- 不写回 PDF：复制 / 导出文本和另存副本都不会修改原文件。
