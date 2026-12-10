# PDF OCR

## 1. 查看器离线识别

在 PDF 工具栏打开「扫描件文字识别（OCR）」，默认选择当前页，可一次指定最多 20 页。支持简体中文和英文。已有文字层的页沿用原有文字，扫描页通过 PDF.js 在查看器中渲染，由随插件分发的 Tesseract WebAssembly Worker 识别。模型和引擎从插件资源加载，页图和识别结果留在查看器中。

| 操作 | 行为 |
| --- | --- |
| 搜索 | 使用与原生文字相同的搜索框，命中可定位和高亮至原页 |
| 复制 | 在页内选中文字，或使用工具栏的「复制全文」 |
| 导出 | TXT 和 Markdown 按原页码包含已识别文字 |
| 取消 | 停止当前任务，保留已经完成的页 |
| 清除 | 关闭或重载文档时清除识别结果。PDF 源文件保持只读 |

识别仅覆盖所选范围内没有文字层的页。扫描表格按文字输出，搜索、导出会提示没有可提取文字的页。

插件只分发指定的浏览器 Worker、WebAssembly、两种语言模型和许可文件。命令行程序、其他模型及 PyMuPDF / Poppler / Ghostscript 适配器由使用方环境提供。构建检查会拒绝未声明的 OCR 模型和原生组件。

## 2. 助手离线识别

激活 PDF 技能后，助手可在打开查看器前调用 `pdf.read` 的 `ocr:true`。PDFium WebAssembly 在文本 Worker 内渲染扫描页，Tesseract 使用与查看器共用的简体中文、英文模型识别。已有文字层的页使用原文。识别过程从插件包加载引擎和模型，可离线运行。

`find` 返回原页的词框和 `locator`。将 `locator` 交给助手的 `open` 工具即可打开并高亮原文。坐标采用 PDF 用户空间，可随查看器缩放或旋转。扫描表格在内置引擎中按文字输出，PDF 源文件始终只读。

按栏名查找设备编号时，`find` 使用 `ocr:true`、`mode:"field"` 和 `query:"设备编号"`。同行读出编号时返回 `field.value` 和编号定位。读到栏名但未读出编号时返回 `field.status:"unrecognized"`、提示「未能识别，需人工核对」和栏名定位。

显式设置 `WORKSTUDIO_PDF_OCR_CMD` 时，助手沿用该部署的自定义引擎。缺少内置资源时可使用系统 OCR。`context.ocrEngine` 区分所选引擎。

### 2.1 外部命令适配器

设置环境变量：

```bash
# argv 数组（最稳，路径有空格也能用）
export WORKSTUDIO_PDF_OCR_CMD='["node","/opt/ocr/adapter.mjs"]'

# 或简单命令（按空白切分）
export WORKSTUDIO_PDF_OCR_CMD='/opt/ocr/adapter'
```

协议：

```text
stdin : {"pdfPath":"/w/scan.pdf","page":3,"widthPt":595,"heightPt":842,
         "langs":["zh","en"],"password":"..."}
stdout: {"engine":"paddle","paperShare":0.62,
         "lines":[{"text":"第一行","confidence":0.93,
                   "box":[0.10,0.82,0.55,0.04]}]}
```

- `box = [x, y, width, height]`，**归一化 0–1，左下原点**；
- `confidence` 可省略（此时门控改用 `paperShare` + 覆盖率）；
- 退出码必须为 0；超时 30 s；stdout 上限 16 MB；
- `password` 只走 stdin，不进 argv / 日志；外部命令可自行解密或拒绝加密 PDF。

最小 Node 适配器：

```js
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => (input += chunk))
process.stdin.on('end', async () => {
  const { pdfPath, page } = JSON.parse(input)
  const lines = await runYourOcr(pdfPath, page) // 你自己的引擎
  process.stdout.write(JSON.stringify({ engine: 'my-ocr', lines }))
})
```

### 2.2 系统 tesseract + 光栅化器

插件会按顺序找：

```text
光栅化：pdftoppm（poppler）→ mutool（mupdf）→ gs（ghostscript）
识别  ：tesseract（TSV 输出，按 line_num 聚行）
```

> **商用注意**：下面这些系统工具只用于用户自行安装 / 开发调试。
> WorkStudio 商用包不得捆绑、随包安装或静默下载 Poppler / Ghostscript。

安装示例：

```bash
# macOS
brew install tesseract poppler
brew install tesseract-lang        # 需要中文时

# Debian / Ubuntu
sudo apt install tesseract-ocr tesseract-ocr-chi-sim poppler-utils

# Windows（任选包管理器）
winget install UB-Mannheim.TesseractOCR
winget install oschwartz10612.Poppler
# 或 choco install tesseract poppler
```

语言：

```bash
# 默认 eng；中文扫描件显式指定
export WORKSTUDIO_PDF_OCR_LANGS='chi_sim+eng'
```

已知限制：加密 PDF 的密码会传给 `pdftoppm`/`mutool`/`gs` 的 argv（系统工具
唯一方式）。对密码敏感的场景用外部命令，让适配器自己解密。

---

## 3. `pdf.read` OCR 契约

```jsonc
{ "what": "text",   "page": 3, "ocr": true }
{ "what": "blocks", "page": 3, "ocr": true, "limit": 1 }
{ "what": "blocks", "fromPage": 3, "ocr": true, "limit": 5 }
{ "what": "tables", "page": 3, "ocr": true }
{ "what": "find",   "page": 3, "query": "收入", "ocr": true }
{ "what": "find",   "fromPage": 3, "limit": 20, "query": "收入", "ocr": true }
```

| what | OCR 约束 | 返回 |
| --- | --- | --- |
| `text` | 单页 | 文本；首行 `ocr conf=0.xx` |
| `blocks`/`tables` | 默认 5 页、上限 20 页 | `PageLayout.source="ocr"` + `confidence` + `warnings` |
| `find` | 必须给 `page` 或 `fromPage`；页窗 ≤ 20 | 命中带 `source:"ocr"`、`confidence`、bbox |

外部和系统引擎的门控（不过门返回 `figure` 和 `warnings`）：

| 门 | 阈值 |
| --- | --- |
| 非空白字符 | ≥ 8 |
| 平均置信度 | ≥ 0.55（无置信度的引擎跳过） |
| 单行置信度 | ≥ 0.3（丢该行） |
| 纸张占比 `paperShare` | ≥ 0.45 |
| 文本覆盖率 | ≥ 0.004 |

错误码：

| code | 场景 |
| --- | --- |
| `pdf.ocr-unavailable` | 缺少可用 OCR 引擎，或显式配置无效 |
| `pdf.ocr-budget` | `find` 未指定页码或页窗起点 |
| `pdf.ocr-failed` | 单页识别失败 |

---

## 4. 与文本层同构

OCR 行先转成与 PDF.js `TextItem` 相同形状：

```ts
{ str, transform: [w, 0, 0, h, x, y], width: w, height: h, hasEOL: true }
```

然后走 `shared/layout` 的同一套行/段/表/页眉页脚/XY 切分。**没有第二套排版**，
所以 `blocks` 拼接、`text`、`find` bbox、查看器导出文本的口径一致。

---

## 5. 测试与验收

```bash
pnpm --filter @workstudio/plugin-pdf typecheck
pnpm test:pdf        # 含外部 OCR 命令的协议测试
pnpm verify:pdf
```

缺少内置资源和备用引擎时：

```text
pdf.read {what:"context"}        → ocrAvailable=false
pdf.read {what:"text",ocr:true}  → pdf.ocr-unavailable
默认 text/blocks/find            → 不受影响
```

有外部命令时验收：

- `text` 首行带 `ocr conf=`；
- `blocks.source === "ocr"`，低置信度页有 `ocr-rejected:*`；
- `find` 命中带 `source:"ocr"` 与 bbox；
- 命令超时 / 非 0 退出只影响该页，不拖垮整批。

---

## 6. 扩展方向

- 常驻 OCR worker 池 / 模型缓存；
- `dataDir/ocr-models/` 按需下载（Linux ONNX / RapidOCR）；
- 全本 OCR 索引（后台任务 + 进度事件 + 失效管理），供 `grep` / 搜索插件使用；
- 云端 OCR 适配器与密钥托管：仍然只通过外部命令，不把密钥写进插件。
