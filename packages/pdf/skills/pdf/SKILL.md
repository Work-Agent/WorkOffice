---
name: pdf
description: 读取或修改工作区里的 PDF：文本/表格/表单、扫描页离线 OCR 与栏名识别，pdf.apply 做页操作/填表/Bates/属性并定位原文；PDF 转 Office 用 pdf.convert。Word/Excel/PPT 与页面侧标注编辑不在本技能范围。
version: 1.0.0
tags:
  - pdf
  - ocr
capabilities:
  - pdf.read
  - pdf.apply
  - pdf.convert
---

# PDF 文档（读取 + 编辑）

## 何时使用 / 何时不用

- 使用：读取 PDF 元数据、文本、版面块、表格、表单字段；对扫描页做离线 OCR；按栏名查找设备编号；对 PDF 做页操作、填表、Bates 编号、属性修改或另存；定位并高亮原文。
- 不使用：Word、Excel、PowerPoint 文档（用对应技能）；页面侧标注/表单/页操作的交互编辑（只在查看器保存副本）；证书签名、加密/权限保护修改。

## 工作流

1. 先读 `ws pdf/pdf read <ref> --what context`，确认页数、`hash`、`textLayer`、`ocrAvailable`。
2. 按问题选择 `outline` / `pages` / `text` / `blocks` / `tables` / `forms` / `find`；`blocks`/`tables` 未读完时把 `nextCursor` 原样传给下一次请求，不自己猜页码；`find` 的 `limit` 是命中条数，核对 `complete` 与 `scanned/total`。
3. 扫描页用 `--ocr true`；找栏名编号用 `--mode field --query '设备编号' --fromPage 1`，只看工具返回的 `field.status` / `field.value`，字段状态为 `unrecognized` 时按「第 N 页 · 设备编号：未能识别，需人工核对」报告，不推测编号。
4. 修改前先读 `context` 取 `hash`；用 `ws pdf/pdf apply <ref> ... --baseHash <hash>`，复杂参数传 JSON 字符串；另存加 `--target`，预演加 `--dryRun true`。
5. 需要打开原文时用宿主 `open` 工具原样传入命中 `locator`；有需人工核对的编号时优先打开首个待核对栏；未要求逐条打开时只打开相关性最高的一处，其余在回复中列页码。
6. 写回后查看器会收到 `changed`；提示用户重载查看器以查看最新字节。

## 命令选择

| 任务 | 命令 |
| --- | --- |
| 元数据/文本层 | `ws pdf/pdf read <ref> --what context` |
| 页文本/版面块/表格 | `ws pdf/pdf read <ref> --what blocks --page 3 --format md` |
| 搜索定位 | `ws pdf/pdf read <ref> --what find --query 'QL-820' --fromPage 1` |
| 扫描件 OCR 找栏名 | `ws pdf/pdf read <ref> --what find --ocr true --fromPage 1 --mode field --query '设备编号'` |
| 页操作 | `ws pdf/pdf apply <ref> --ops '[{"op":"rotate","pages":[2],"degrees":90}]' --baseHash <hash>` |
| 填表单 | `ws pdf/pdf apply <ref> --form '{"name":"示例","agree":true}' --baseHash <hash>` |
| 另存/Bates/属性 | `ws pdf/pdf apply <ref> --target file:///w/out.pdf --bates '{"prefix":"WS-","start":1,"digits":6}' --metadata '{"title":"归档副本"}' --dryRun true` |
| PDF 转 Office | `ws pdf/pdf convert <ref> --to docx --target file:///w/out.docx` |

先 `ws --help pdf` 核对；未列出的命令不要猜。

## 提问建议

### 判断规则

本技能不向用户提问：信息缺失时使用默认值，并在回复中说明采用了哪些默认值。

### 不要问

- 用户已明确给出的参数。
- 可由工作区或命令手册直接确认的信息。

## 默认值

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `what` | `context` | 先确认元数据、页数与文本层 |
| `blocks`/`tables` 输出 | JSON | 需要 Markdown 时传 `--format md` |
| `find` 大小写/整词 | 均关闭 | 仅在需要时显式开启 |
| `apply` 落点 | 写回 `ref` | 需要副本时传 `--target` |
| 多命中打开 | 只打开相关性最高的一处 | 用户明确要求时再逐条打开 |

采用默认值时须在回复中说明。

## 异常与恢复

| 失败形态 | 处置 |
| --- | --- |
| `command.stale` | 文件变化或旧 `hash` → 重新读 `context` 取 `hash` 再 `apply` |
| `pdf.ocr-budget` | OCR 页窗超限 → 缩小 `page` / `fromPage` 范围分批查询 |
| `ocrAvailable=false` | OCR 资源不可用 → 提示检查插件安装，不反复重试 |
| `pdf.encrypted` | 让用户先在查看器解锁或提供明确授权；不猜密码，不一次尝试多组密码 |
| `complete:false` / `scanned<total` / `field.status=unrecognized` | 说明未覆盖范围；编号无法识别时报告「未能识别，需人工核对」，不改写成空缺/空白/未填写，也不推测编号内容 |
| `blocks`/`tables` 返回 `nextCursor` | 原样传回下一次请求续读，不猜页码 |

## 边界与禁止

- 只支持 `file://` 的单个 `.pdf`，上限 128 MB；大文件元数据可能缺页数/标题，以查看器加载后的页数为准。
- 页面侧编辑/标注只写入副本；助手写回必须走 `pdf.apply`（带 `baseHash` 更安全），`pdf.apply` 不接收标注 JSON。
- 页操作保留页对象与书签指向；合并/抽取不复制来源文档的书签树；`flattenForms:true` 会把表单变成普通内容（之后不能填）。
- 扫描件 OCR 本期不做全本索引，`find` 必须给 `page` 或 `fromPage`，超出页窗返回 `pdf.ocr-budget`。
- 不猜测密码；不做证书签名、加密、权限保护、内容流真删。

## 参考资源

- `references/read-what.md`：`pdf.read` 各 `what` 的字段、参数与 find/OCR/field 细节
- `references/apply-ops.md`：`pdf.apply` 页操作/表单/Bates/属性约束
- `references/open-locate.md`：`locator` 格式、打开与高亮步骤
- `examples/read-and-find.md`：读取、搜索与 OCR 栏名示例
- `examples/apply-and-save.md`：页操作、填表与另存示例
