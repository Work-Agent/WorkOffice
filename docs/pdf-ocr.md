# PDF OCR：不随包的可选引擎

> 对象：`packages/pdf`（0.3.8+）
>
> 结论：**OCR 引擎与模型不进插件 zip。** 运行时优先调用用户提供的外部 OCR
> 命令，其次调用系统 `tesseract` + 系统 PDF 光栅化器；都没有时
> `pdf.read {ocr:true}` 明确返回 `pdf.ocr-unavailable`，默认文本层路径完全不受影响。

---

## 1. 为什么不让模型进包

| 方案 | 体积 / 平台 | 结论 |
| --- | --- | --- |
| 随 zip 带 ONNX 模型 + native runtime | 每平台数十 MB，还要处理 ABI / GPU | 否 |
| 随 zip 带 pdfium wasm + 系统 OCR helper | 每个平台一份预编译 helper，签名/公证复杂 | 暂不做 |
| **外部命令 / 系统工具** | 0 字节随包，按用户环境安装 | **本期** |
| 云端 OCR API | 需要密钥、联网、隐私评估 | 可以用外部命令自行接 |

插件只保留 **OCR 接口 + 门控 + 与文本层同构的排版**；识别能力由运行环境提供。

---

## 1.5 商用发版红线

**任何 AGPL / GPL 组件都不进入 WorkStudio 的商用发行物。**

| 组件 | 许可 | 能否随商用包分发 |
| --- | --- | --- |
| PyMuPDF / MuPDF | AGPL-3.0 或商业 | **否**（除非购买商业许可） |
| Poppler（`pdftoppm`） | GPL | **否** |
| Ghostscript（`gs`） | AGPL / 商业 | **否** |
| Tesseract | Apache-2.0 | 可以，保留 NOTICE |
| Leptonica | BSD-2-Clause | 可以，保留 NOTICE |
| PDF.js | Apache-2.0 | 可以 |
| Windows.Media.Ocr / Windows.Data.Pdf | 操作系统组件 | 可以（走系统 API） |
| macOS Vision / PDFKit | 操作系统组件 | 可以 |
| tessdata `*.traineddata` | 需逐个核对来源 | 核对后再定 |

因此：

- `scripts/ocr-adapter-tesseract.py` 与 `.cache/ocr-venv` 是**本地测试资产**，
  使用 PyMuPDF，**不得进入 zip / 安装包 / 商用镜像**；
- 插件调用用户自行安装的 GPL 工具（`pdftoppm` / `gs`）属于用户环境选择，
  但产品**不得替用户安装、捆绑或静默下载**这些工具；
- 商用首选顺序：
  1. 宿主系统 OCR：Windows.Media.Ocr + Windows.Data.Pdf；macOS Vision + PDFKit；
  2. 纯宽松许可组件包：Tesseract + Leptonica + PDF.js/PDFium 光栅化；
  3. 外部命令：企业自接 PaddleOCR / 云 OCR；
  4. 本地 PyMuPDF 适配器：仅开发调试。

`pnpm verify:pdf` 已加了一道产物门禁：`dist/` 里出现
`.exe / .dll / .so / .dylib / .traineddata / .onnx / .py / .cmd` 等
直接失败，防止 OCR 组件被误打进插件包。

---

## 2. 两条可选路径

### 2.1 外部命令（推荐给 PaddleOCR / 云 OCR / 自研模型）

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
> 商业发行优先走系统 OCR（Windows.Media.Ocr / macOS Vision）。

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

## 3. 契约：OCR 走同一套 `pdf.read`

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

门控（不过门不抛错，返回 `figure` + `warnings`）：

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
| `pdf.ocr-unavailable` | 外部命令未配置 / 系统工具缺失 |
| `pdf.ocr-budget` | `find` 没给页窗或页窗 > 20 |
| `pdf.ocr-failed` | 单页外部命令崩溃 / 超时 / 空结果 |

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

无 OCR 环境时：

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

## 6. 后续可加（不在本期）

- 常驻 OCR worker 池 / 模型缓存；
- `dataDir/ocr-models/` 按需下载（Linux ONNX / RapidOCR）；
- 全本 OCR 索引（后台任务 + 进度事件 + 失效管理），供 `grep` / 搜索插件使用；
- 云端 OCR 适配器与密钥托管：仍然只通过外部命令，不把密钥写进插件。
