# pdf.read 各 what 说明

> 命令地址与整体流程见 `SKILL.md`；参数类型与枚举以 `ws --help pdf` 为准。

## 三个读取入口

| 入口 | 用途 |
| --- | --- |
| `pdf.read <ref>` | 元数据：name / size / pageCount / title / author / hash |
| `grep <ref> <query>` | 页文本检索，返回 `pdf:page:N`、片段与扫描覆盖提示 |
| `ws pdf/pdf read <ref> [--what ...]` | `context` / `outline` / `pages` / `text` / `blocks` / `tables` / `forms` / `find` |

## `what` 字段与返回

| what | 参数 | 返回 |
| --- | --- | --- |
| `context` | — | 元数据 + hash + `textLayer` + `ocrAvailable` |
| `outline` | — | 书签树（标题 → 页码） |
| `pages` | `limit?` | 页尺寸 / 旋转 |
| `text` | `page`（1-based）、`limit?` | 该页文本（字符数上限） |
| `blocks` | `page` 或 `fromPage`、`limit?`（页数，默认 10）、`format?` | 版面块 JSON；`format:"md"` 给 Markdown |
| `tables` | 同 `blocks` | 只保留识别出的表格块 |
| `forms` | — | AcroForm 字段：名称 / 类型 / 当前值 / 所在页 |
| `find` | `query`、`mode?`、`caseSensitive?`、`wholeWord?`、`limit?` | `{hits, scanned, total, complete}`；命中带 bbox / 片段 |

- `blocks` 的块类型：`heading` / `para` / `list` / `table` / `figure` / `header` / `footer`；bbox 是 PDF 用户空间 `[x1,y1,x2,y2]`（y 向上）。
- `blocks` / `tables` 返回 `scanned / total / complete / nextCursor`；没读完时把 `nextCursor` 原样传给下一次请求，不要自己猜页码。
- `find` 的 `limit` 是**命中条数**，不是页数。没扫完时 `complete:false`，以 `scanned / total` 判断覆盖，不要把“没搜到”当成“不存在”。
- `find` 支持 `mode:"regex"`；OCR 另支持 `mode:"field"` 按栏名找编号；`caseSensitive` / `wholeWord` 默认都关闭。
- `cursor` 只在 `blocks` / `tables` 续读时使用；文件变化会回 `command.stale`。

## 扫描件与 OCR

- `context.textLayer` 为 `absent` 时说明前几页没有文本层。
- `pdf.read --ocr true` 可在 PDF 打开前离线识别简体中文和英文；`ocr:true` 按需识别，已有充足文字层的页优先复用原文，需要强制重识别文本页时另加 `forceOcr:true`。配置了 `WORKSTUDIO_PDF_OCR_CMD` 时沿用该部署的外部引擎；`context` 的 `ocrEngine=tesseract-wasm` 表示使用内置离线引擎。
- OCR 结果按文档指纹与页面几何在插件内缓存复用（查看器与助手共享）；普通 PDF 结果可跨会话复用，加密 PDF 默认不写磁盘缓存；低置信度结果会保留并标记，按 `warnings` / `field.status` 提示人工核对。
- 找扫描验收单的设备编号时，先用 `context` 确认页数，再按栏名查找：它检查与栏名同行的编号，返回 `field.status` 和原文位置；继续查询未覆盖的页窗。

```bash
ws pdf/pdf read <ref> --what find --ocr true --fromPage 1 --mode field --query '设备编号'
```

- `field.status=recognized` 时可报告 `field.value`。`field.status=unrecognized` 时，用「第 N 页 · 设备编号：未能识别，需人工核对」报告，已打开时可补一句已高亮栏名。整页置信度不代表该栏的识别状态。对该栏只报告工具返回的识别状态，避免在正文或总结中改写成「空缺」「空白」「未填写」，也不要推测编号内容。
- `ocrAvailable=false` 表示 OCR 资源不可用。提示检查插件安装，避免反复重试。
- OCR 抽取：`text` 单页；`blocks`/`tables` 最多 20 页（默认 5）；`find` 必须给 `page` 或 `fromPage`，页窗最多 20 页，全本 OCR 检索需要索引，本期不做，超出会回 `pdf.ocr-budget`。
- OCR 命中带 `source:"ocr"` 和 `confidence`。核对 `warnings`、`failedPages` 与覆盖页码，低置信度时提示用户看高亮原文核对。
