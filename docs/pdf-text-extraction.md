# PDF 文本提取补全方案（技术栈版）

> 对象：`packages/pdf`（`@workstudio/plugin-pdf` 0.3.7，SDK 代插件）
>
> 前置：`docs/pdf-design.md` 已落地 P0（页面 / load / chunk / saveCopy）与
> P1（resources / pdf.read / text worker / locator / 外部变更）。
> 本文只补**「把文本提取做到可用」**这一段：质量、覆盖、契约、性能、测试。
>
> **v4（OCR 纳入，grep 仍不做）**：OCR 回到本期，但只服务「按需抽取」
> （`pdf.read {ocr:true}`）；检索侧（`resources.grep` 语义、`pdf.index`、索引 /
> 事件 / 模糊匹配）仍然移出，见附录 B。v1 → v2 的修订清单见附录 A，
> v3 / v4 的范围变更见附录 A.1。
>
> **实施状态（0.3.8）**：§4 契约 / §4.5 覆盖 / §4.6 投影 / §5 版面重建 /
> 查看器复制与 TXT/Markdown 导出已落地；`blocks` 使用 GenOffice 的
> `groupPageBlocks`（vendor index 中转），`find` 返回 bbox + 覆盖量。
> §6 OCR 采用「可选引擎、模型不进 zip」：优先外部命令
> `WORKSTUDIO_PDF_OCR_CMD`，其次系统 `tesseract + pdftoppm/mutool/gs`；
> 两者都没有时 `ocr:true` 明确返回 `pdf.ocr-unavailable`，不做静默降级。
>
> 一页结论：**不换解析内核，不加页面租约，不碰 grep。**
>
> 1. 在 `pdfjs-dist` 之上补纯函数的版面重建（`src/shared/layout/`）；
> 2. 在 `pdf.read` 之上加结构化返回 + 错误码 + 游标，解决「只扫前 130 页且静默」；
> 3. 扫描件用「pdfium wasm 光栅化 + 系统/ONNX OCR」按页补齐，产出**与文本层同构**的
>    TextItem 再走同一套排版——不为 OCR 写第二条版面路径。

---

## 0. 三条不变量（与 pdf-design.md 一致，新增方案不得破坏）

1. **只读**：没有 `pdf.apply`，没有页面租约、`attach / pending / ack`；
   `saveCopy` 是唯一**对外**写路径，且不改 `ref` 的字节。插件私有
   `scope.dataDir` 只允许放 OCR 资产与缓存（`ocr-models/`、可选 `ocr-cache/`），
   不写工作区、不动原文件。
2. **字节唯一真源是磁盘**：`pdf.load` / `pdf.chunk` 取字节，agent 读与页面读
   是同一份；新增的抽取结果只是**派生物**，缓存键必须能证明“与当前字节一致”
   （stat 身份键做快路径 + 已知 hash 做复核，见 §7）。
3. **engine 里不许 import viewer / React / AI**：版面重建放 `src/shared/layout/`
   （纯函数），不进 `viewer/`；CPU 重的解析统一跑在 worker_thread，
   绝不让 pdfjs 拖住主进程事件循环。

---

## 1. 现状盘点

| 能力 | 位置 | 现状 | 判定 |
| --- | --- | --- | --- |
| 单页取文本 | `engine/text.ts` `pageText()` | `text += item.str` + `hasEOL`，无行/栏/表重建 | **缺口** |
| 全文抽取 | `engine/text.ts` `extractText()` | 500 页 / 200k 字符 / 单页 20k 封顶 | **缺口**：`find` / `grep` 都吃这条预算，200k 字符 ≈ 前 130 页，**且静默**（见 §4.5） |
| 查找 | `pdf.read {what:'find'}`、`resources.grep` | 子串、每页首个命中、无 bbox、无正则 | `find` **缺口**；`grep` 本期**不增强**（扫描件检索见附录 B） |
| 大纲 / 页尺寸 | `extractOutline` / `extractPages` | 1500 节点 / 16 层上限 | 完整 |
| 隔离 | `engine/text-client.ts` | 每请求起一个 worker_thread，20s 超时 `terminate` | **可用但无池化**；并行度只能靠多 worker（见 §7） |
| 缓存 | `text-client.ts` `textCache` | key=`size:mtimeMs`，最多 2 条，无字节预算 | **缺口**（mtime 同秒改写会误命中；但改 hash 键要先解决整份 sha256 成本，见 §7） |
| 密码 | `engine/index.ts` `safely()` | 错误信息正则 `/password\|encrypt/i` 判定 → `command.page-unavailable` | **脆弱**，且 agent 无法解锁（`PasswordException` 自带 `name` / `code`，见 §4.2） |
| 返回形态 | `engine/index.ts` `formatOutline` / `formatPages` / `snippet` | 全部拼成**字符串** | **缺口**（agent 无法精确定位/引用） |
| 扫描件 | — | 回 `(no extractable text)` | **缺口**：本期补「按需 OCR 抽取」（§6）；扫描件**检索**仍不做（附录 B） |
| 光栅化 | — | engine 里没有像素来源（pdfjs 在 Node 渲染需要 canvas 实现） | **缺口**：pdfium wasm（§6.2） |
| `resources.grep` | `engine/resource.ts` | 每页首命中、max 50 条、静默只扫前 ~130 页 | **签名与字段不变**；只接 §4.5 的覆盖修正，**不接 OCR**（扫描件 grep 仍为空） |
| 大文件元数据 | `engine/resource.ts` | > 16 MB 时 `pageCount: null` + `metadataWarning` | 妥协，可补 |
| 页面内搜索 | `viewer/search.ts` | `foldCase()` 就是 `toLowerCase()`；但**已有逐 item 矩形 + 按比例估宽**，`find` 的 bbox 可直接复用这套算法 | 折叠需统一，几何可复用 |

文档与实现的漂移（顺手对齐）：`pdf-design.md` §9 仍把 `worker_threads` 写成
“二期”、§7.2 写“文本缓存上限 32 MB”而实现只有 2 条、§7 仍写“加密 PDF 需页面
解锁”（实现已能在 engine 内 worker 抽取）。

反方向的漂移也要记账，否则会写出无效代码：

- **`isEvalSupported` 在 PDF.js 6 已移除**（内嵌 JS 恒不执行，`render-policy.ts`
  有注释）——不是漏传，是不要传；
- **PDF.js 在 Node 恒用 fake worker**：`pdf.mjs` 里 `if (isNodeJS)
  this.#isWorkerDisabled = true`。所以隔离只能靠我们自己的 `worker_threads`，
  且**一个 worker 内 `Promise.all` 不产生 CPU 并行**；
- `pdfjs-dist` 声明 `^6.2.108`、实装 `6.4.299`：只按 minor 兼容写代码（`TextItem`
  字段含 `dir` / `hasEOL`，见 §5.1）。

---

## 2. 技术栈决策

### 2.1 选型总表

| 层 | 选型 | 来源 / 版本 | 被否决的备选 | 理由 |
| --- | --- | --- | --- | --- |
| PDF 解析 | `pdfjs-dist` legacy build | 已有 `^6.2.108` | `pdf-lib`（只写不读）、`unpdf`（无字形坐标）、`pdf-parse`（无坐标，脆弱） | 唯一同时给 `transform` / `width` / `height` / `str` 的可维护实现；与查看器同一份字体度量 |
| 流式读取 | pdfjs `PDFDataRangeTransport`，**在 worker 内用 `node:fs` 自己按 range 读** | pdfjs 内建 | 主进程按 range 读（要额外设计 worker↔主线程请求协议，v1 漏了这一层）、整份 `readFile`（现状，128 MB 峰值 ×2） | worker_threads 里本来就有 `node:fs`，无需 IPC；峰值从 1×size 降到 ~streamChunk |
| 隔离 / 并行 | `node:worker_threads` 常驻池，**N = clamp(cpus-1, 1, 4)**，空闲 30s 退出 | Node 22 内建，已有雏形 | `child_process` fork（冷启动更慢）、真 Web Worker（PDF.js 在 `isNodeJS` 时禁用，见 §1） | 无需新依赖；**CPU 并行度 = worker 数**，不是 `Promise.all` 宽度 |
| 版面重建 | **自研纯函数** `src/shared/layout/*.ts` | 新增 | `pdfplumber`（Python）、`PyMuPDF`（AGPL）、`tabula`（Java） | 无 Node 等价、许可证不合、且我们只需要“行/栏/表/顺序”三件事 |
| 表格 | 阶段一文本坐标聚类；阶段二 `getOperatorList()` 取 path 网格 | 新增 | `camelot` / `tabula` | 只用文本层就能覆盖“有文本的网格表”，够到 80% |
| 结构体校验 | 手写 `isBlock()` type guard（零依赖） | 新增 | `zod`（仓库已有 4.6.7，但把 50 KB 打进 `engine.js` 不划算） | 内部结构由我们自己产出，不需要全功能校验器；zod 只留给后续 LLM 字段校验 |
| 光栅化（OCR 输入） | `@embedpdf/pdfium`（wasm）渲染 RGBA + `node:zlib` 手写 PNG 编码 | 可选依赖 / 随包，MB 级（以 `pdf-text.lock.json` 的 size 为准） | `@napi-rs/canvas` + pdfjs `page.render()`（native，按平台分发）、页面回传 PNG（`ArgSpec` 声明不了二进制，且页面可能未打开） | 一份 wasm 全平台；代价是**第二套渲染器**，所以只交换归一化坐标 + 宽高比校验（§6.2） |
| OCR 引擎 | darwin `VNRecognizeTextRequest` / win32 `Windows.Media.Ocr` / linux `onnxruntime-node`+RapidOCR | 系统组件 / optionalDependency | `tesseract.js`（中文精度弱、~15 MB wasm）、云 OCR（联网 + 密钥） | 原生优先、零安装；统一 `OcrEngine` 接口，缺失即 `null` 并报 `pdf.ocr-unavailable`（§6.3） |
| 测试 | `node --test` + `pdf-lib` 造 fixture + golden JSON | 已有 `tests/*.test.mjs` | 引入 `vitest` | 保持零新依赖；`pdf-lib` 已能造出多栏/表格/连字符样本 |
| 基准 | `node:perf_hooks` + `scripts/bench.mjs` | 新增 | 外部 benchmark 框架 | 30 行够用，进 CI 阈值 |

### 2.2 为什么版面重建必须自己做

三条硬约束把第三方库全排除了：

1. **纯函数、可测**：`shared/` 只放无副作用函数，`node --test` 直接跑；
   任何 python/java 绑定都不满足。
2. **CJK 规则**：中日韩无空格、`\u00AD` 软连字符、全角标点不拆行；这些规则
   要跟 `viewer/search.ts` 的 `foldCase` 共用（同一份 `shared/text-fold.ts`），
   第三方库给不了这个一致性。
3. **和 bbox 同源**：版面块必须带 PDF 用户空间坐标，才能给 agent 引用、
   给页面高亮。第三方库大多只回纯文本。

### 2.3 OCR 的边界：只做「抽取」，不做「索引」

OCR 本期**纳入**，但只服务一个入口：
`pdf.read {what:'text'|'blocks'|'tables'|'find', ocr:true}`。

| | 做 | 不做 |
| --- | --- | --- |
| 抽取 | 按页 OCR → 文本 + 归一化框 → 与文本层同构的 TextItem → 同一套 `shared/layout` | 不写第二套排版 |
| 检索 | `find` 在**给定页窗**（≤ 20 页）内 OCR 后匹配 | 不做 `pdf.index`、不建 `dataDir` 索引、不做模糊匹配、`resources.grep` 口径不变 |
| 写回 | 无 | 不把 OCR 文本写进 PDF（只读插件没有 bake） |

理由：抽取是「agent 读这一页」，可以按页付费（原生引擎 0.3–1.5 s/页，`limit`
控总量）；检索是「整库毫秒级」，必须有后台索引 + 进度事件 + 失效管理，那是
另一个量级的工程（附录 B）。

光栅化只有一条路（为什么不是页面回传 PNG、为什么不是 native canvas）：

| 方案 | 可行性 | 结论 |
| --- | --- | --- |
| 页面传回已渲染 canvas | `ArgSpec` 无二进制；且命令跑在页面可能未打开时 | 否 |
| `@napi-rs/canvas` + pdfjs `page.render()` | 几何与查看器 100% 同源，但 native 按平台分发，`onlyBuiltDependencies` 现在为空，`pack.mjs` 要分平台出包 | 备选（B） |
| `@embedpdf/pdfium` wasm | 全平台一份产物；需与 pdfjs 对齐几何，但只交换归一化坐标 | **选（A）** |

> 选 A 的代价要写清楚：这是**第二套渲染器**。缓解手段是「OCR 只输出归一化
> 0–1 坐标」+「渲染后校验宽高比偏差 ≤ 1%」+「pdfium 只做光栅化、不参与内容
> 解析」（§6.2）。

---

## 3. 目标结构

```text
packages/pdf/src/
├─ engine/
│  ├─ index.ts            # + 新 what、错误码、游标；context 带 textLayer/ocrAvailable
│  ├─ text.ts             # worker 入口（dist/text.js）：text / find / pages / outline / probe
│  ├─ ocr-worker.ts       # worker 入口（dist/ocr.js）：光栅化 + OCR + 门控（单独 bundle）
│  ├─ text-client.ts      # 两个 worker 的池 + 两段式缓存键 + 页段分片（重写）
│  ├─ errors.ts           # 新增：错误码常量 + 结构化分类（替代字符串正则）
│  ├─ range.ts            # 新增：worker 侧的 range 供应者（在 worker 内读盘）
│  ├─ raster.ts           # 新增：pdfium wasm 懒加载 → RGBA → PNG（§6.2）
│  └─ ocr/
│     ├─ engine.ts        # 新增：OcrEngine 接口 + 平台解析 + 可用性探测
│     ├─ policy.ts        # 新增：门控 + 归一化坐标 → TextItem（§6.4）
│     ├─ vision.ts        # 新增：darwin，异步 spawn helper
│     ├─ windows.ts       # 新增：win32，异步 spawn helper
│     └─ onnx.ts          # 新增：linux，可选 require('onnxruntime-node')
├─ shared/
│  ├─ layout/
│  │  ├─ geom.ts          # 新增：normRot / viewToPdf / pdfToView / pdfRectToCss（从 viewer 抽出）
│  │  ├─ lines.ts         # 行聚类 + 词间距 + RTL / 竖排
│  │  ├─ blocks.ts        # 段落 / 标题 / 列表判定
│  │  ├─ columns.ts       # 递归 XY-cut + 阅读顺序
│  │  ├─ tables.ts        # 网格表 → cells
│  │  ├─ decorate.ts      # 页眉页脚 / 水印识别
│  │  └─ index.ts         # buildPageLayout(items, geom) → PageLayout
│  ├─ text-fold.ts        # 新增：foldCase / isWordChar / 连字符归一
│  ├─ text-types.ts       # 新增：Block / Table / PageLayout / ExtractResult / FindHit
│  └─ …（pdf-meta / chunk / print 等不动）
├─ viewer/
│  ├─ search.ts           # 改用 shared/text-fold.ts + shared/layout/geom.ts
│  ├─ geometry.ts         # 改为从 shared/layout/geom.ts 重导出（不保留第二份旋转数学）
│  └─ components/Toolbar.tsx  # + 导出 txt / md / 复制全文
├─ skills/pdf/SKILL.md    # + 覆盖语义 / find 用法 / 扫描件走 ocr:true 的决策
└─ scripts/
   ├─ build.mjs           # + buildShared 入口、dist/ocr.js 第二个 worker 入口
   ├─ fetch-ocr.mjs       # 新增：按 lock 取 helper / pdfium wasm / 模型（照 fetch-wasm.mjs）
   ├─ bench.mjs           # 新增：性能基线（含 OCR 单页）
   ├─ gen-commands.mjs    # + 手写 output 类型表（现在 output 恒为 unknown，见 §12）
   └─ verify.mjs          # + 错误码 / SKILL 示例 / 命令数断言
```

契约文件：`pdf-text.lock.json`（`{ helpers: { darwin: {sha256,size}, win32: {...} },
rasterizer: {id,version,sha256,size}, models?: {sha256,size,url} }`），由
`fetch-ocr.mjs --update-lock` 锚定；`pack.mjs` 对 `dist/ocr/**` 与 `dist/pdfium.wasm`
做 sha256 自证（照 `xlsx-engine.wasm` 的做法）。**模型不进 zip**：Linux 的
RapidOCR 模型按需下载到 `dataDir/ocr-models/`（§6.6）。

---

## 4. 契约设计

### 4.1 `pdf.read` v2

```ts
'pdf.read': {
  summary: '读 PDF：元数据 / 大纲 / 页尺寸 / 文本 / 结构块 / 表格 / 查找。只读。',
  args: {
    ref: { type: 'string', required: true },
    what: { enum: ['context', 'outline', 'pages', 'text', 'blocks', 'tables', 'find'] },
    page: { type: 'number' },            // text / blocks / tables 的起始页
    fromPage: { type: 'number' },        // 续读起点（1-based）；与 cursor 二选一
    query: { type: 'string' },
    mode: { enum: ['literal', 'regex'] },
    caseSensitive: { type: 'boolean' },
    wholeWord: { type: 'boolean' },
    maxPerPage: { type: 'number' },
    format: { enum: ['text', 'md', 'json'] },
    ocr: { type: 'boolean' },            // 按需 OCR：text / blocks / tables / find 支持；默认 false
    password: { type: 'string' },        // 一次性解锁：不落盘、不进日志、不进缓存键
    limit: { type: 'number' },           // 语义按 what 变化，见下表
    cursor: { type: 'string' },          // 上一轮返回的 nextCursor
  },
  expose: { agent: true },
}
```

`limit` 的语义随 `what` 变，写进 summary 与 SKILL（否则 agent 会拿字符数当页数）：

| what | `limit` 含义 | 默认 / 上限 |
| --- | --- | --- |
| `pages` | 页数 | 100 / 2000 |
| `text` | 字符数 | 20000 / 200000 |
| `blocks` / `tables` | 页数（`ocr:true` 时默认降为 5） | 10 / 200 |
| `find` | 命中条数 | 50 / 200 |

`ocr:true` 额外三条约束（§6.1）：

- `blocks` / `tables`：`limit` 默认 5、上限 20（一页 1–1.5 s，不能让 agent 一次要 200 页）；
- `find`：必须给页窗（`page` 或 `fromPage` + `limit ≤ 20`），否则 `pdf.ocr-budget`；
- `text`：`page` 必填（单页）。

`cursor` 与 `fromPage` 同时给时以 `cursor` 为准。cursor 格式
`pdf:<docHash12>:<nextPage>:<what>`：hash 前 12 位不符 → `command.stale`
（避免沿旧版本的游标继续读）；`what` 不符 → `command.invalid`。

返回形态（`format:'json'`，也是内部类型）：

```ts
export interface Block {
  type: 'heading' | 'para' | 'list' | 'table' | 'figure' | 'header' | 'footer'
  text: string
  bbox: [number, number, number, number]   // 未旋转/未平移的用户空间，见 §5.5
  level?: number                           // heading
  lines?: { text: string; bbox: [number, number, number, number] }[]
}

export interface PageLayout {
  page: number
  width: number
  height: number
  columns: number
  blocks: Block[]
  source: 'text-layer' | 'ocr'  // OCR 页显式标记，见 §6.5
  confidence?: number             // 仅 source:'ocr'；行置信度均值 0–1
  warnings?: string[]         // 'table-unreliable' | 'ocr-rejected:<gate>' | ...
}

export interface ExtractResult {
  pageCount: number
  pages: PageLayout[]
  scanned: number             // 本轮实际产出的页数
  total: number               // 本次请求覆盖的页数（page/fromPage/limit 之后）
  complete: boolean           // 是否读完本次请求的范围
  nextCursor?: string         // 见上；下次原样回传
  reason?: 'page-cap' | 'limit' | 'ocr-pending'
}

export interface FindHit {
  page: number
  bbox: [number, number, number, number] | null
  bboxQuality: 'item' | 'approx'   // 无逐字框，见 §5.5
  before: string
  after: string
  match: string
  source: 'text-layer' | 'ocr'
  confidence?: number              // 仅 OCR 命中
}
```

- `text` 仍返回人类可读字符串（向后兼容 `commands.json` 消费者与 SKILL 示例），
  但**同样受 §4.5 的覆盖语义约束**：末尾必须写出 `scanned/total`；
  `ocr:true` 时首行必须标源，否则 agent 会把识别错字当原文：
  `# report.pdf · page 3/10 · ocr conf=0.87`；
- `blocks` / `tables` 默认 `format:'json'`，`format:'md'` 时给 Markdown；
- `find` 返回 `FindHit[]`；`bbox` 只在能定位到 text item 时给，否则 `null`；
- `context` 额外返回：
  - `textLayer: 'present' | 'absent' | 'unknown'`——该文件能不能直接抽文本；
  - `ocrAvailable: boolean`——当前机器有没有可用 OCR 引擎（helper / onnx）。
    这两个字段是 agent 选路的唯一依据，**不要放到 `resources.read`**（理由见 §4.3）。

### 4.2 错误码表（`engine/errors.ts`）

| code | 触发 | agent 应对 |
| --- | --- | --- |
| `command.invalid` | 参数缺失 / `ref` 非 `file://` | 修参数 |
| `resource.not-found` | 文件不存在 | 让用户确认 |
| `command.too-large` | > 128 MB | 换文件 / 用页面看 |
| `pdf.encrypted` | 需要密码 | 带 `password` 重试或让用户解锁 |
| `pdf.wrong-password` | 密码错 | 重新询问，不要换密码重试超过 1 次 |
| `pdf.corrupt` | 结构损坏 / xref 坏 | 告知用户，尝试 `text` 单页 |
| `pdf.no-text-layer` | 整本无可抽文本 | 带 `ocr:true` 重试（若 `context.ocrAvailable`）或作图片处理 |
| `pdf.image-only` | 该页只有图片（**不是错误**） | `blocks` 返回 `[{type:'figure'}]`；要文字就带 `ocr:true` |
| `pdf.ocr-unavailable` | 本来要 OCR，但本机无引擎 / pdfium 缺失 / 建模失败 | 告知用户“本机缺少 OCR 能力”，改作图片处理；不要重试同一参数 |
| `pdf.ocr-budget` | `find` 带 `ocr:true` 但没给页窗，或窗口 > 20 页 | 给 `page` / `fromPage`+`limit`；全本 OCR 检索要等索引（附录 B） |
| `pdf.ocr-failed` | 单页 OCR 失败（helper 崩溃 / 超时 / 空结果） | 该页标 `warnings:['ocr-failed']`、`complete:false`；换页或降级为图片 |
| `pdf.unsupported` | XFA / 损坏字体 / 罕见滤镜 | 告知用户能力边界 |
| `command.timeout` | 命令预算耗尽（`text`/`find` 20s，`blocks` 30s） | 缩小页范围重试 |
| `command.stale` | cursor 的 `docHash` 与当前文件不符 | 重新 `read` 元数据 |

前缀约定：`command.*` 只留给**框架级**（`invalid` / `too-large` / `timeout` /
`stale` / `failed` / `page-unavailable`），领域语义一律 `pdf.*`。
`fail(code, msg)` 保持现有 `Error("<code>: <msg>")` 文本形态不变。

判定来源必须是**结构化信号**，不再用 `messageOf(error)` 正则：

| 现象 | 判据 | 映射 |
| --- | --- | --- |
| 需要密码 | `getDocument` reject，`error.name === 'PasswordException'` 且 `error.code === PasswordResponses.NEED_PASSWORD` | `pdf.encrypted` |
| 密码错 | 同上，`code === INCORRECT_PASSWORD` | `pdf.wrong-password` |
| 结构坏 | `InvalidPDFException` / `FormatError` / `XRefParseException` | `pdf.corrupt` |
| XFA | `getMetadata().info.IsXFAPresent === true` | `pdf.unsupported` |
| 无文本层 | 前 N 页 `getTextContent()` 的非空白字符总数 < 8 | `pdf.no-text-layer`（**只在整本都没文本时**抛） |
| OCR 不可用 | `resolveEngine() === null`（helper 不存在 / onnx 装不上 / pdfium 取不到） | `pdf.ocr-unavailable`（只在请求了 `ocr:true` 时抛；默认路径不受影响） |
| OCR 门控不过 | 非空白字符 < 8 / 置信度门 / `paperShare` < 0.45 | **不抛错**：该页 `blocks:[{type:'figure'}]` + `warnings:['ocr-rejected:<gate>']`，`source:'ocr'`、`confidence` 照报 |

实现细节（v1 漏的）：`getDocument` **不传 `onPassword` 时直接 reject**，worker 侧
只回传 `{name, code}`（结构化克隆不保证跨 worker 保留 Error 原型）；密码错误后
必须 `await loading.destroy()`，否则 worker 池会泄漏 document。`pdf.read` 的
`password` 只在 `workerData` 里活着，不进 `ctx.changed` / 日志 / 缓存键。

### 4.3 `resources.grep`：本期只改一处（覆盖）

grep 的签名、返回字段、每页首命中、max 50 条全部保持现状——**这不是本期目标**。
唯一改动来自 §4.5，且不需要改宿主契约：

```ts
grep(ref, query) → Item[]
//  - 底层换成 worker 的 kind:'find' task（与 pdf.read find 同一实现）
//    → 不再因 200k 字符上限只扫前 ~130 页
//  - complete === false 时末尾追加 { locator:'pdf:doc', kind:'note',
//    text:'scanned 137/512 pages' }；依靠 SDK 的 Item = {locator} & Record<string, unknown>
```

若连这条诊断项也不想要，删掉即可，不影响其他部分（但 agent 会重新把“没扫完”
当成“不存在”）。

**刻意留白**：每页多命中、正则查找、bbox / `confidence`、形近字模糊匹配、OCR 索引
——这些都属于「扫描件检索」，整段见附录 B。

### 4.4 `commands.json` 的约束

`args` 只支持 `string / number / boolean / enum / locator`
（见 SDK 的 `ArgSpec`，`gen-commands.mjs` 原样透传），所以结构化的块不能进
`args`，只能进**返回值**；也**不能声明二进制参数**——`pdf.saveCopy` 读
`input.bytes` 是已有先例，但那是未声明的隐形契约。因此本方案**不再新增
`pdf.ocr {png}` 这类二进制入参命令**：OCR 靠 `ocr:true` 开关，像素不出 worker。

`args` 里 `password` 必须不出现在 SKILL 示例中（技能文档会被模型读到，禁止
养成“猜密码”的习惯）。

### 4.5 覆盖与截断语义（v2 新增：不许静默截断）

现状 `textOf()` 的 500 页 / 200k 字符上限会让 `grep` / `find` **只扫前 ~130 页
且不报**，agent 会把“没搜到”当“不存在”。这是本方案要修的第一优先级缺陷：

1. `find` / `grep` 改成 worker 里的独立 task `kind:'find'`：**逐页抽文本 → 立刻
   匹配 → 只把命中带回主进程**。命中结果与页数成正比，跟文档总字符数无关，
   于是不需要 200k 字符上限；
2. 保留**页数**预算 `MAX_SCAN_PAGES = 2000`（与 `viewer/search.ts` 的
   `MAX_INDEX_PAGES` 同值，一份常量进 `shared/text-types.ts`），超出时返回
   `scanned / total / complete:false`；
3. 停止条件是**命中数到顶**（`limit` / `maxPerPage`），不是扫描到预算；
4. `blocks` / `tables` 用游标续读，`ExtractResult` 增加
   `scanned / total / complete`；
5. `grep` 的 `Item[]` 末尾追加 `{ locator:'pdf:doc', kind:'note', text:
   'scanned 137/512 pages' }`（仅在 `complete:false` 时）；资源面板会把它显示成
   一条提示，agent 也不会误判“文档里没有”。

---

### 4.6 与全局检索的分工：`resources.read` 正文投影（v2 新增）

工作区的全文检索是**独立插件** `@workstudio/plugin-search`（`packages/search`）：
索引、分词（CJK bigram + unigram）、排序、snippet 与搜索 UI 都归它。本插件
**不建第二套索引**，只负责把正文**投影**出去：

```text
plugin-search
  enumerate: access.ls(root)
  body:      access.read(ref, { fullText: true, limit: 400 })   ← 落到本插件的 resources.read
  acceptsText('pdf', locator) === /^pdf:page:\d+$/
  （拿不到 body 或 locator 不匹配 → segments:[] → state 'name-only', reason 'no-projection'）
```

现状与缺口（`packages/search/dist/engine.js` 与 `src/engine/resource.ts` 对照）：

| 搜索插件的期望 | 本插件现状 | 后果 |
| --- | --- | --- |
| 每页一条 `pdf:page:N` + `text` | `read: async (ref) => [await docItem(...)]`，只有一个 `pdf:doc` | `acceptsText` 拒绕 → `segments:[]` |
| 尊重 `limit`（≤ 400）与 `offset` | 完全忽略 options | 永远 1 条 |
| 结果 | — | 全局搜索里 PDF 只能**按文件名**命中（`name-only` / `no-projection`） |

修法（不动 `pdf.read`，纯加法）：

```ts
// engine/resource.ts
read(ref, options) {
  // snapshot 路径（页面打开 / 资源面板）必须保持“只读元数据”，成本不能变
  if (!options?.fullText) return [await docItem(ref, await assertPdfFile(ref))]
  const limit = clampInt(options.limit, 200, 1, 400)
  const from = clampInt(options.offset, 1, 1_000_000)
  return projectPages(ref, await assertPdfFile(ref), { from, limit })
}
// Item：{ locator:'pdf:page:N', kind:'page', page:N, text, ...(truncated ? {truncated:true}: {}) }
```

五条约束：

1. **locator 只能是 `pdf:page:N`**：`pdf:page:N@x1,y1,x2,y2`（§5.5）会被搜索插件的
   白名单拒掉，只能用在 `pdf.read` 的返回值里；
2. **同一份正文口径**：投影文本与 `pdf.read {what:'text'}` 共用同一个抽取器，
   不许写第二套；
3. **投影必须便宜**：不跑 OCR（本期无 OCR）、不排版、按页 LRU；`limit` 内
   要秒级，否则搜索插件的整库扫描会被拖慢；
4. **搜索侧只调一次**（`PROJECTION_LIMIT = 400`，无 offset 循环）：超出部分靠
   `truncated` 标记；要覆盖 400 页以上，得先推动宿主按 `offset` 分页（不在本插件）；
5. `ReadOptions` 在 SDK 0.2.0 里只有 `limit / offset`，`fullText` 是搜索插件与宿主
   之间的既有约定 → 插件侧在 `env.d.ts` 声明扩展，并在 `verify.mjs` 加一条
   “无 options 的 `read` 只返回 1 条元数据项”的断言（防投影拖慢 snapshot）。

---

## 5. 版面算法（`shared/layout/`）

### 5.1 行聚类

```ts
// item: { str, dir:'ltr'|'rtl'|'ttb', transform:[a,b,c,d,e,f], width, height }
// 字号：优先 item.height（device space，scale=1 时即用户空间）；
//       缺失时用 hypot(a,b)（文字方向长度）。**不要用 hypot(c,d)**：那是字高方向，
//       在旋转页上会给出错误字号（viewer/search.ts 现在的 fallback 就是这个错，顺手修）
// 基线：未旋转文本 ≈ (e, f)；旋转文本先按 §5.5 折回用户空间再取
行内判定：|y_i - y_base| <= 0.5 * size
行内顺序：dir === 'rtl' 时按 x 逆序拼接，否则按 x 升序
换行后置空格：
  - 拉丁：Δx > 0.25 * size 且两边都不是 CJK → ' '（item 自带首尾空格时不重复补）
  - CJK：一律不加（跨行直接接）
  - 软连字符 \u00AD：删除；行尾 '-' + 下行首小写字母 → 删连字符
  - 竖排 dir === 'ttb'：先按 x 聚类成列，再在列内按 y 逆序拼接
hasEOL：只当“该 item 后可能有换行”的提示，不当行边界（跨 item 的行仍要重新聚类）
```

### 5.2 栏检测（v2 修订：递归 XY-cut）

v1 的“整页 x 投影找一条 60% 页高连续的缝”在真实双栏论文上必然失败：通栏标题 /
摘要 / 跨栏图表会把缝打断。改为：

```text
1) 先摘“通栏块”：宽度覆盖 > 90% 内容宽的块（大标题、摘要、跨栏表）单独成段，
   不参与栏切分
2) 对剩余区域递归切分（XY-cut，最多 2 层）：
   - y 投影：横向空白带高度 > 1.5×字号 且覆盖 > 60% 区域宽 → 切横带
   - x 投影：纵向空白缝宽度 > 1.5×字号 且覆盖 > 60% 区域高 → 切栏
   - 任一切分成功 → 递归处理子区域；都切不动 → 叶子块
3) 阅读顺序：先上后下，同横带内先左后右；单栏退化为 y 排序
4) 阈值全部可关：`layout.xycut=false` → 回退纯 y 排序（风险兜底，见 §12）
表格内部不参与切分（先跑 5.3，表块作为一个不可切单元）
```

`columns` 只报叶子层最大栏数，用于给 agent 提示“这是双栏页”，不参与排序决策。

### 5.3 表格（阶段一：文本聚类）

```text
1) 候选区：连续 3 行以上满足“行内 item 数 >= 3”且行间距 < 1.8 × 字号
2) 列切线：把候选区内所有 item 的 x0/x1 做一维聚类（容差 0.5 × 字号）
3) 单元格：行带 × 列带的交点里放命中 item
4) 接受条件：>= 2 列 && >= 3 行 && 每列至少 60% 有内容
   && 列边界在行间一致（相邻行同列 x0 偏差 <= 0.5 × 字号；不一致 → 参差表，降级）
5) 否则回退为 'para'，并打 warnings: ['table-unreliable']
```

阶段二（可选）改用 `page.getOperatorList()` 里的 `constructPath`，取水平/垂直
线段做网格，纯文本表交给 5.3 兜底。

### 5.4 页眉/页脚/水印

- 页眉/页脚：y 落在页面上/下 8% 带内，且**跨页重复**（≥ 3 页同文本或仅差数字）
  → `type:'header' | 'footer'`；
- 水印：单一 item 高度 > 3 × 正文中位字号、或旋转角度 ≠ 0 且覆盖率 < 5%
  → 丢弃（记 `warnings`），避免“CONFIDENTIAL”混进正文；
- 角标页码：`/^[-–—]?\s*\d{1,4}\s*[-–—]?$/` 且居中 → 丢弃。

### 5.5 旋转与坐标（v2 修订）

三个容易被忽略的量：`page.view`（CropBox，原点不一定是 0,0）、`page.rotate`、
`/UserUnit`。bbox 一律折算回 **未旋转、未平移、未缩放的用户空间**，也就是
`viewer/geometry.ts` 里 `pdfRectToCss` 的入参空间。

- 做法：把已有的 `normRot / viewToPdf / pdfToView / quadToRect / pdfRectToCss`
  抽到 `src/shared/layout/geom.ts`（纯函数、不依赖 pdfjs 类型），engine 与
  viewer 共用一份，`viewer/geometry.ts` 变成重导出。**不新写第二套旋转数学**；
- 约定：`bbox = [x1,y1,x2,y2]`，单位 pt，y 向上，已含 CropBox 原点偏移与 `/UserUnit`；
- locator 扩展为 `pdf:page:N@x1,y1,x2,y2`。`viewer/App.tsx` 的 `pageOfLocator`
  现在是 `/^pdf:page:(\d+)$/`，要放宽为 `/^pdf:page:(\d+)(?:@[\d.,-]+)?$/`
  并解析高亮框——旧 locator 必须继续可用；
- **`find` 的 bbox 精度**：pdfjs 不给逐字框，只能按 `item.width × 命中比例`
  估算（`viewer/search.ts` 的 `searchInIndex` 已经是这套算法）。所以返回
  `bboxQuality`：完全落在一个 text item 内 → `'item'`（矩形是整 item 宽，偏大）；
  跨 item → `'approx'`。agent 引用时优先用 `page + snippet`，bbox 只用于高亮。

---

### 5.6 OCR 输出与文本层同构（关键设计）

OCR 不给 pdfjs 的 `TextItem`，但**形状可以伪造**，从而复用整条排版链路：

```ts
type OcrLine = { text: string; confidence: number; box: Rect }   // box 归一化 0–1，左下原点
// → 合成 TextItem（scale = 1，用户空间）
//   { str: line.text, dir: 'ltr',      // 由 lang/bidi 探测覆盖
//     transform: [w, 0, 0, h, x0, y0],
//     width: w, height: h, hasEOL: true }
// 其中  x0 = box.x * pageWidth，y0 = box.y * pageHeight，
//       w  = box.w * pageWidth，h  = box.h * pageHeight
```

所以 `buildPageLayout(items, geom)` **只认 `TextItem`**，不知道也不关心来源：

| 来源 | items | 后续 |
| --- | --- | --- |
| 文本层 | `page.getTextContent().items` | 行聚类 → 栏 → 表 → 装饰 → `blocks` |
| OCR | `ocrLinesToItems(lines, geom)` | **同一条链路**（行聚类会给出全行 bbox，行内字符框只在需要时用） |

好处：CJK 空格、XY-cut、表格聚类、页眉页脚、bbox 坐标系、golden 测试全部只写一份；
OCR 只贡献「文本 + 框 + 置信度」。验收里那条 “`blocks` 拼接 == `text`” 也因此对
OCR 页同样成立。

---

## 6. OCR（按需抽取，不做索引）

### 6.1 触发与预算

| 入口 | 行为 |
| --- | --- |
| `pdf.read {what:'text', page, ocr:true}` | 单页 OCR；首行标 `ocr conf=` |
| `pdf.read {what:'blocks'}` 或 `{what:'tables'}`（带 `ocr:true`） | 连续页 OCR（默认 5、上限 20），每页过门控 + 排版 |
| `pdf.read {what:'find', page\|fromPage, limit, ocr:true}` | **页窗内** OCR 后匹配，窗口 ≤ 20 页；否则 `pdf.ocr-budget` |
| 默认（不带 `ocr`） | 完全不变：只读文本层，扫描页回 figure |

预算：单页硬超时 30 s；命令预算 `text` 30 s、`blocks` 45 s、`find` 60 s；
页间串行（单并发），超时的页记 `warnings:['ocr-failed']` 并继续。

> 为什么 `find` 只允许页窗：OCR 0.3–1.5 s/页，500 页要 10 分钟，而命令有 60 s
> 预算。全本 OCR 检索必须靠后台索引（附录 B），不是本期能顺手带上的。

### 6.2 光栅化（`engine/raster.ts`，跑在 `dist/ocr.js`）

```text
1) pdfium wasm 懒加载（createRequire('@embedpdf/pdfium')）→ FPDF_LoadDocument(bytes)
2) 每页：FPDF_LoadPage → bitmap(w*3, h*3, BGRA) → 白底填充
        → FPDF_RenderPageBitmap(..., flags: 0, 无 annotation)
3) 校验：输出宽高比与 pdfjs 的 page.view 偏差 <= 1%，否则放弃该页
        （warnings:['raster-geom-mismatch']）
4) RGBA → PNG：node:zlib deflateSync + 手写 IHDR/IDAT/IEND/CRC32（~60 行，不引 pngjs）
5) 只回传 PNG + { widthPt, heightPt, rotate }，不回传 RGBA（避免 18 MB 过消息通道）
```

- 分辨率：`scale = 3`（216 dpi，与 GenOffice / pdf2docx 的 `max(renderScale, 3)` 同值）；
- 内存：A4@216dpi ≈ 1785×2526×4B ≈ 18 MB/页，**单并发**，页完成即释放；
- 旋转：pdfium 按自身解释的 `/Rotate` 出图；因为 OCR 只回归一化坐标，且宽高比
  已校验，旋转差异不会污染 bbox（§5.5 的折算仍只基于 pdfjs 的几何）。

### 6.3 引擎（`engine/ocr/engine.ts`）

```ts
export interface OcrResult { lines: OcrLine[]; paperShare?: number; engine: string }
export type OcrEngine = (
  png: Uint8Array,
  page: { widthPt: number; heightPt: number; lang: string[] },
) => Promise<OcrResult | null>      // null = 该引擎不可用（不是“识别为空”）
```

| 平台 | 实现 | 进程 / 加载 | 置信度 | 备注 |
| --- | --- | --- | --- | --- |
| darwin | `VNRecognizeTextRequest`（Swift helper，预编译随包） | 异步 `spawn`，PNG 走 stdin | 有 | 零安装、零模型 |
| win32 | `Windows.Media.Ocr`（C#，in-box `csc.exe` 预编译） | 异步 `spawn` | **无（恒 1.0）** | 门控改用 `paperShare` + 覆盖率 |
| linux | `onnxruntime-node` + RapidOCR det+rec | 进程内 optional require | 有 | 模型不入 zip，首次用前下载到 `dataDir/ocr-models/` |

解析顺序 `vision → windows → onnx`，第一个可用者胜出；全部不可用即 `null` →
`pdf.ocr-unavailable`（请求了 `ocr:true` 时），**不做“静默当图片页”**。

硬规则：`spawn` 必须异步 + `maxBuffer` 64 MB + `timeout` 30 s + `AbortSignal`；
二进制路径只从 `dist/ocr/` 解析，不接受任何入参路径；helper 出错不许把 stderr
原文回给 agent（可能含路径）。

### 6.4 门控与输出（`engine/ocr/policy.ts`）

| 门 | 阈值 | 不过门时 |
| --- | --- | --- |
| 非空白字符数 | ≥ 8 | `ocr-rejected:too-few-chars` |
| 平均行置信度 | ≥ 0.55（win32 跳过） | `ocr-rejected:low-confidence` |
| 单行置信度 | ≥ 0.3（丢弃该行） | 不整页拒 |
| 纸张占比 `paperShare` | ≥ 0.45 | `ocr-rejected:not-a-document` |
| 文本覆盖率 | ≥ 0.004 | `ocr-rejected:sparse` |

不过门 → `blocks: [{ type:'figure' }]` + `warnings:['ocr-rejected:<gate>']`，
`source:'ocr'`、`confidence` 照报。**不伪造文本，也不默默退化成图片页**：
agent 能在 `warnings` 里看到原因。

过门 → `ocrLinesToItems()` → 同一套 `shared/layout`（§5.6）；`PageLayout.confidence`
取保留行的置信度均值；低置信度行不删，但整页均值 < 0.55 时加
`warnings:['ocr-low-confidence']`。

### 6.5 契约与 agent 选路

- `context` 返回 `ocrAvailable` + `textLayer`；`pdf.no-text-layer` 的错误文案改成
  “带 ocr:true 重试”；
- `PageLayout.source: 'ocr'`、`confidence`、`warnings`；`FindHit.source/confidence`；
- `text` 首行 `# name · page 3/10 · ocr conf=0.87`（不标源就会把识别错字当原文）；
- SKILL 决策（无索引版）：

```text
read 返回 textLayer:'absent'
  ├─ context.ocrAvailable === false → 告诉用户本机缺 OCR，作为图片交给 AI
  └─ true → pdf/read {what:"blocks", page:N, ocr:true}   （按页读，limit<=20）
              └─ 需要搜关键词 → pdf/read {what:"find", page:N, limit:10, ocr:true}
                   （只能在页窗内搜；全本检索要等索引，用户没要求就不要试）
```

### 6.6 产物、分发与自证（照 `xlsx` 的 `fetch-wasm.mjs`）

```text
packages/pdf/
├─ pdf-text.lock.json     # helpers + rasterizer + 可选 models，唯一真源
├─ .cache/<sha256>/…      # 内容寻址缓存（gitignore）
└─ dist/
   ├─ ocr/vision-ocr      # darwin 随包（~200 KB）
   ├─ ocr/win-ocr.exe     # win32 随包（~200 KB）
   └─ pdfium.wasm         # 光栅化（MB 级，随包）
```

- `fetch-ocr.mjs`：`--require`（CI hard fail）/ `--refresh` / `--file --update-lock`；
  默认只警告，插件仍可加载（OCR 能力缺失，其余命令不受影响）；
- `pack.mjs`：对 `dist/ocr/**` 与 `dist/pdfium.wasm` 做 sha256 与 lock 比对，并对 zip
  体积设上限（**新增产物合计 ≤ 8 MB**，超了 CI 失败——防“顺手又塞个模型”）；
- 模型（仅 Linux）不进 zip：第一次 `ocr:true` 时提示下载到 `dataDir/ocr-models/`，
  sha256 与 lock 里 `models` 比对；没有网络时明确回 `pdf.ocr-unavailable`；
- 许可证：pdfium BSD-3-Clause、`@embedpdf/pdfium` Apache-2.0、RapidOCR 模型
  Apache-2.0、`onnxruntime-node` MIT → **手写 `NOTICE` 补四条**；
- 平台缺 helper 时，`fetch-ocr.mjs` 只跳过该平台，不影响其他平台打包。

### 6.7 缓存

- **只做内存 LRU**（默认 32 页/进程），key =
  `sha256(bytes)` + `page` + `engine.id@version` + `rasterizer.version` + `dpi` + `langs` + `policyVersion`；
- 不落盘：重复调同一页时命中内存即可；跨会话重复 OCR 的代价（~1.5 s/页）
  明显低于维护一份可失效的磁盘索引；
- `dataDir` 只放 Linux 模型，不存 PDF 像素也不存 OCR 文本。

### 6.8 明确不做

- 不建全本 OCR 索引、不改 `resources.grep` 语义、不做 `pdf.index`、不发事件；
- 不做模糊 / 形近字匹配（没索引就不需要，做了只会让 `find` 更慢更难解释）；
- 不对「照片型 PDF」强转文本：门控不过就回 `figure` + 原因；
- 不把 OCR 文本写回 PDF；不在页面侧做 OCR（engine 已有唯一实现，页面只调命令）。

## 7. 性能与预算

| 项 | 现状 | 目标 | 手段 |
| --- | --- | --- | --- |
| worker 生命周期 | 每请求新建 + terminate | 常驻池 `N = clamp(cpus-1, 1, 4)`，空闲 30s 退出 | `text-client.ts` 池化 + 队列 |
| CPU 并行 | 0（单 worker 内串行） | 4 worker 分页段 | **并行度 = worker 数**；worker 内 `Promise.all` 只重叠 I/O（PDF.js 在 Node 恒 fake worker） |
| 大文件峰值 | `readFile` 整份 + pdfjs 副本 | ≤ 1.3 × 文件大小 | worker 内 `PDFDataRangeTransport` + `node:fs` 按 range 读（`engine/range.ts`）；不需要主进程 IPC |
| 文本缓存 | 2 条，key=`size:mtimeMs` | 两段键：L1 `size:mtimeMs:ctimeMs:ino`（stat 即可），L2 已知 hash | **不每次算 sha256**（128 MB × 每次 grep 是净损失）；hash 只在 `pdf.load`/`pdf.chunk` 已经算过时复用 |
| 查找 | 逐页串行 `getTextContent` | 逐页匹配不外传全文（§4.5） | `kind:'find'` task + 页段分片 |
| 500 页 `find` | 秒级，无保证 | P95 ≤ 6s（4 worker，SSD）；前 50 页内命中 ≤ 1s | 分片 + 命中即停 + `maxPerPage`。**v1 的 3s 目标在单 worker 下不可达**（500 × ~40 ms ≈ 20 s） |
| 单页 `text` | 冷启动 ~300–800 ms | 冷 P95 ≤ 800 ms，热 P95 ≤ 150 ms | 池化 + 页缓存 |
| 内存（页面关闭时 500 页 find） | 未测 | 峰值 ≤ 400 MB | range 读 + 逐页 `cleanup()` + 只带命中回主进程 |
| 单页 OCR（darwin/win32） | — | 热 P95 ≤ 1.5 s，冷 ≤ 2.5 s | helper 常驻进程池（1 个）+ PNG 走 stdin |
| 单页 OCR（linux ONNX） | — | 首页 ≤ 5 s（含模型加载），之后 ≤ 3 s | 模型常驻内存；首次下载不计入 |
| `blocks` + `ocr:true`（5 页） | — | P95 ≤ 8 s | 单并发 + 页级超时 + 内存 LRU 命中不重算 |
| 光栅化单页（A4@216dpi） | — | ≤ 300 ms，峰值 RSS +≤ 40 MB | pdfium 复用 document；RGBA 不跨线程传 |

基准脚本 `scripts/bench.mjs`：生成 N ∈ {1, 50, 500} 页 fixture，跑
`text/find/blocks` 各 20 次，输出 P50/P95/峰值 RSS 到 `dist/bench.json`；
另跑一组 `ocr-blocks`（1/5 页）单独记录，**无引擎时跳过并输出 `skipped`**；
CI 只做**回归对比**（与上一版比 > 30% 失败），不钉死绝对值（机器差异太大）。

---

## 8. 页面侧改动

| 位置 | 改动 |
| --- | --- |
| `viewer/search.ts` | `foldCase` / `isWordChar` / 连字符归一迁到 `shared/text-fold.ts`；字号 fallback 由 `hypot(c,d)` 改为 `height \|\| hypot(a,b)`（§5.1） |
| `viewer/geometry.ts` | 变为 `shared/layout/geom.ts` 的重导出；旋转数学只留一份 |
| `viewer/components/Toolbar.tsx` | 「复制全文」「导出 .txt」「导出 .md」，复用 `pdf.read`（经 `command` 通道），不在 renderer 重写抽取；导出必须带上 `scanned/total` 提示 |
| `viewer/App.tsx` | 文本不可用时提示「本页无文本层（图片页）」+「作为图片交给 AI」；`ocrAvailable` 为 true 时额外给「识别本页文字」按钮（走 `pdf.read {page, ocr:true}`），结果只展示不写回；`pageOfLocator` 放宽到 `pdf:page:N@x1,y1,x2,y2` 并高亮（旧 `pdf:page:N` 继续可用） |
| `viewer/i18n.ts` | 新增词条：`noTextLayer` / `copyAll` / `exportTxt` / `exportMd` / `imagePage` / `ocrThisPage` / `ocrRunning` / `ocrUnavailable` / `ocrLowConfidence` |
| `page/channel.ts` | 复用 `read(what, args)` 薄封装（`ocr` 只是一个 boolean 入参）；**不新增 OCR 命令**，也不需要页面传像素 |

---

## 9. 安全与合规

1. **密码**：只在命令入参内存活，不进 `ctx.changed`、不进日志、不进缓存 key、
   不进 `commands.json` / SKILL 示例；`pdf.wrong-password` 后限流（同一 `ref`
   连续 3 次失败即要求用户手动解锁，计数放 engine 内存 `Map<ref, {n, at}>`，
   `deactivate` 清空，不入 `dataDir`）；密码错后必须 `loading.destroy()`。
2. **正则查找**：`mode:'regex'` 限制 pattern ≤ 200 字符、禁用回溯炸弹特征
   （拒绝 `(.*)+` 之类的嵌套量词）。`RegExp` 本身没有超时，不要假装有——
   执行预算靠分页扫描 + 页数上限约束（§4.5）。
3. **OCR helper / wasm**：**统一异步 `spawn`**，不用 `spawnSync`（v1 的 30 s
   同步等待会把 engine 命令通道一起卡死）。`maxBuffer` 64 MB + `timeout` 30 s +
   `AbortSignal`；helper 路径只从 `dist/ocr/` 解析，pdfium 只从 `dist/pdfium.wasm`
   加载，不接受任何入参路径；helper stderr 不回给 agent（可能含本地路径）。
4. **模型下载**：仅 Linux，仅从 lock 里的 `url` + `sha256` 取，落
   `dataDir/ocr-models/`；校验不过即删除且不自动重试（避免降级为“可被替换的模型”）。
5. **许可证**：pdfium BSD-3-Clause、`@embedpdf/pdfium` Apache-2.0、RapidOCR 模型
   Apache-2.0、`onnxruntime-node` MIT → 手写 `NOTICE` 补四条（现在是手写文件，
   不是生成物）。
6. **不变**：`file://` + `.pdf` + 128 MB 守卫（`engine/ref.ts`）不动；
   `resources.ls/find` 恒空。

---

## 10. 测试与验收

### 10.1 fixture 矩阵（`tests/fixtures/`，pdf-lib 现场造 + 少量真文件）

先说可行性（v1 没算）：**pdf-lib 只能可靠造 ASCII**。它自带的 StandardFonts 是
WinAnsi，画不了 CJK；造 `cjk-mixed.pdf` / `rtl.pdf` 需要 fontkit + 内嵌字体子集
（Noto Sans SC 子集约 200 KB、Noto Naskh Arabic 类似），成本不小。两档方案：

- **P0/P1 先不造 CJK/RTL 样本**：CJK/RTL 规则用纯函数单测（直接给
  `TextItem[]`，不经过 PDF），比造 PDF 更准更便宜；
- **P4 再引入两三个真实小 PDF**（公开可分发或已脱敏），连同 sha256 入
  `tests/fixtures/manifest.json`，避免“环境不同 fixture 不同”。

| 样本 | 覆盖 | 造法 |
| --- | --- | --- |
| `single-column.pdf` | 行/段重建基线 | pdf-lib |
| `two-column.pdf` | XY-cut 栏切分 + 阅读顺序 | pdf-lib（两列 x 坐标分离） |
| `column-with-banner.pdf` | 通栏标题 + 双栏正文（v1 会挂的 case） | pdf-lib |
| `table-simple.pdf` | 表格聚类 | pdf-lib |
| `table-ragged.pdf` | `table-unreliable` 降级 | pdf-lib |
| `hyphen-break.pdf` | 软连字符 / 行尾连字符 | pdf-lib |
| `cjk-mixed.pdf` | CJK 无空格拼词、全角标点 | 先纯函数单测；真文件放 P4 |
| `rtl.pdf` | RTL 行内顺序（`dir:'rtl'`） | `dir` 单测；真文件放 P4 |
| `image-page.pdf` | `pdf.image-only` / 无文本层 | pdf-lib（嵌一张小 PNG） |
| `header-footer.pdf` | 跨页页眉页脚识别 | pdf-lib |
| `encrypted.pdf` | `pdf.encrypted` / `wrong-password` | pdf-lib（RC4/AES 加密） |
| `empty-pages.pdf` | 0 文本页不崩 | pdf-lib |
| `large-500.pdf` | 预算 / 游标 / 分片 | pdf-lib（空页 + 少量文本） |
| `scan-3p.pdf` | OCR 三页：中英混排 / 只有标题 / 整页照片 | **dev-only** `@napi-rs/canvas` 画字 → PNG → pdf-lib `drawImage` 嵌入（无文本层） |
| `scan-rotated.pdf` | `/Rotate 90` 的扫描页 bbox 正确 | 同上 + pdf-lib `page.setRotation` |

### 10.2 断言层次

1. 结构：块数、类型序列、`bbox` 落在页内且不重叠；
2. 文本：`blocks` 拼接 == `text` what 的输出（同一份来源，必须恒等）；
3. 稳定：golden JSON（`tests/fixtures/<name>.expected.json`）逐字对比；
4. 契约：`verify.mjs` 校验 `commands.json` 的 enum 与实现 switch 一致、
   SKILL 示例可执行、错误码表与抛出点一致；
5. 覆盖：`find` / `grep` 在小样本上必须 `scanned == total`，在 `large-500` 上
   必须 `complete` 且带 `scanned/total`——**专门防“静默截断”回归**；
6. OCR：**不能用逐字 golden**（不同引擎/平台识别结果不同）。用三档断言：
   a) 结构：`source:'ocr'`、`confidence` 在 0–1、`bbox` 在页内、行数 > 0；
   b) 词命中率：期望关键词列表的召回 ≥ 0.8（忽略空白/大小写）；
   c) 幂等：同一页连调两次（内存 LRU 命中）结果**逐字相同**。
   无引擎的机器（大多数 CI）**skip 并报 skipped**，不用假数据凑绿灯；
   `PDF_REQUIRE_OCR=1` 时变 hard fail（macOS/Windows 专用 job 用）。

测试入口要跟着改：`layout/*` 是纯函数，但 Node 不认 `.ts`，所以要走已有的
`build.mjs --shared-only`（把 `shared/layout/*` 与 `shared/text-fold.ts` 加进
`buildShared()` 的 entry 表），测试 import `dist/shared/*.mjs`。
`package.json` 的 `test` 继续先跑 `--engine-only` + `--shared-only`；新增的
`dist/ocr.js` 也由 `--engine-only` 一起产出（第二个 esbuild entry），无引擎时加载
失败必须只影响 OCR 用例。

### 10.3 验收清单（追加到 `pdf-design.md` §12）

```text
文本
  pdf.read text 与 blocks 的文本等价（同页）
  双栏 PDF + 通栏标题的阅读顺序正确（人眼抽查 + golden）
  CJK 抽取无多余空格；搜 "使用价值" 能命中 "使用 价值" 的原页
  表格样本 >= 2 列 x 3 行时不回退为 para；参差表必须回退并带 table-unreliable
查找
  find 支持 literal/regex/caseSensitive/wholeWord，返回 bbox + bboxQuality
  grep 签名/字段不变；complete:false 时末尾有 scanned/total 诊断项
  find 对 500 页文档扫满（不允许只扫前 130 页）
覆盖
  加密 PDF：password 正确→出文本；错误→pdf.wrong-password；连续 3 次限流
  blocks：第一次返回 nextCursor，第二次从游标续读到尾
  cursor 的 docHash 与文件不符 → command.stale
  图片页：blocks 返回 figure，textLayer:'absent'，无伪造文本
OCR
  无引擎：ocr:true → pdf.ocr-unavailable；不带 ocr 的路径完全不受影响
  扫描 3 页：blocks 返回 source:'ocr' + confidence；关键词召回 >= 0.8
  只有标题的页 → ocr-rejected:sparse；整页照片 → ocr-rejected:not-a-document
  门槛不过时 blocks=[{figure}] + warnings，不返回伪造文本
  find 带 ocr:true 但无页窗 → pdf.ocr-budget；窗口 20 页内可用
  同一页连调两次（LRU 命中）结果逐字相同
  旋转 90° 的扫描页：bbox 落在页内且方向正确（用 pdfjs 几何校验）
  helper 超时 / 崩溃：该页 warnings:['ocr-failed'] + complete:false，不拖垮其余页
性能
  bench：500 页 find P95 <= 6s（4 worker）；前 50 页内命中 <= 1s
  单页 text 热请求 P95 <= 150ms；单页 OCR 热 P95 <= 1.5s；页面关闭时峰值 RSS <= 400MB
产物
  dist/ocr/** 与 dist/pdfium.wasm 与 pdf-text.lock.json sha256 一致
  新增产物合计 <= 8 MB；模型不在 zip 里
  OCR 产物缺失时插件仍能加载（ocrAvailable:false），其余命令不受影响
  verify.mjs 通过命令数断言（本期命令数仍为 4）
```

---

## 11. 分期

| 阶段 | 内容 | 文件 | 验收 |
| --- | --- | --- | --- |
| **P0（2–3 天）** | ① **静默截断修正**（`kind:'find'` task + `scanned/total`，§4.5）；② `shared/text-fold.ts` 统一折叠；③ 行聚类 + CJK 空格 + `dir`/竖排；④ `find` 支持 regex/case/wholeWord/bbox/`bboxQuality`；⑤ 错误码表 + 结构化加密判定；⑥ 两段式缓存键；⑦ worker 池 `N=clamp(cpus-1,1,4)` | `shared/text-fold.ts`(新)、`shared/layout/{geom,lines}.ts`(新)、`engine/errors.ts`(新)、`engine/text.ts`、`engine/text-client.ts`、`engine/index.ts`、`viewer/{search,geometry}.ts` | 双栏/连字符/加密样本通过；`find` 返回 bbox 且扫满全文档；`command.page-unavailable` 不再用于加密 |
| **P1（1 周）** | 段落/标题/列表、XY-cut 栏切分与阅读顺序、表格聚类、`blocks`/`tables` what、游标续读、密码解锁入参、页面侧复制/导出、SKILL 覆盖语义 | `shared/layout/*`、`shared/text-types.ts`、`engine/range.ts`(新)、`engine/index.ts`、`viewer/components/Toolbar.tsx`、`viewer/App.tsx`、`skills/pdf/SKILL.md` | golden 全绿；500 页游标续读可用；导出 md 有标题层级；`pdf:page:N@bbox` 高亮可用 |
| **P1b（2 天）** | `resources.read({fullText})` 正文投影：每页一条 `pdf:page:N` + `text`，限 400 页、带 `truncated`，让 `plugin-search` 能索引 PDF 正文；补 `verify.mjs` 快照断言 | `engine/resource.ts`、`engine/read-projection.ts`(新)、`scripts/verify.mjs`、`tests/engine.test.mjs` | 全局搜索能命中 PDF 正文（命中项 locator 为 `pdf:page:7`）；无 options 的 `read` 仍只返回 1 条 |
| **P2（1–1.5 周）** | ⓪ **开工前 0.5 天 spike**：Node 22 + worker_threads 里 `@embedpdf/pdfium` 加载、A4@216dpi 渲染耗时/峰值内存；① pdfium 光栅化 + PNG 编码 + 宽高比校验；② `dist/ocr.js` 第二个 worker（不把 wasm 塞进 `text.js`）；③ 三平台引擎（darwin/win32 helper 异步 spawn、linux onnx 可选）；④ 门控 + `ocrLinesToItems()` → 复用 `shared/layout`；⑤ 契约（`ocr` 入参、`source`/`confidence`/`warnings`、`context.ocrAvailable`）；⑥ 内存 LRU；⑦ `pdf-text.lock.json` + `fetch-ocr.mjs` + `pack.mjs` sha/体积自证 + `NOTICE` | `engine/raster.ts`(新)、`engine/ocr-worker.ts`(新)、`engine/ocr/{engine,policy,vision,windows,onnx}.ts`(新)、`engine/text-client.ts`、`engine/index.ts`、`shared/layout/lines.ts`、`scripts/{fetch-ocr,build,pack,verify}.mjs`、`pdf-text.lock.json`(新)、`NOTICE` | `scan-3p` 返回 `source:'ocr'` + 关键词召回 ≥ 0.8；无引擎时 `pdf.ocr-unavailable` 且默认路径完全不变；旋转页 bbox 正确；新增产物合计 ≤ 8 MB 且 sha 与 lock 一致 |
| **P3（暂缓，见附录 B）** | 扫描件检索：`pdf.index` + 后台建索引 + `pdf/index` 事件 + 模糊匹配 + `resources.grep` 接索引 —— **本期不做** | — | 重启条件见 §B.4 |

**先做 P0 的理由**：它不改任何命令 schema（只加 args 可选值），但把“**只扫前 130 页
还不告诉你**”这个会让 agent 得出错误结论的缺陷先修了；P1 才动返回结构。
P0 的 ⑦（worker 池）不能省：不做池化就没法 P95 ≤ 6s，也替未来的后台任务
备好了跑批容器。

---

## 12. 风险

| 风险 | 影响 | 处理 |
| --- | --- | --- |
| 版面规则在真实文档上过拟合 fixture | 用户看到错行 | golden 用真实 PDF（脱敏）扩样本；规则全部可开关（`layout.xycut=false` 回退纯 y 排序），失败回退纯文本 |
| `blocks` 返回结构一改，agent 提示词失效 | SKILL 示例对不上 | 结构进 `shared/text-types.ts` + `verify.mjs` 校验 SKILL 示例；SEMVER 走 minor。**注意**：`gen-commands.mjs` 现在生成的 `api.d.ts` 是 `output: unknown`，要另加一张手写 output 类型表，否则“返回结构进 api.d.ts”做不到 |
| 表格聚类对“无框线但多列”误判 | 正文被切成表 | 接受条件统一为 `≥2 列 && ≥3 行 && 每列 ≥60% 有内容 && 列边界一致`（§5.3），否则降级 `para` + `table-unreliable` |
| 正则查找被滥用 | CPU 打满 | pattern 长度 + 嵌套量词拒绝 + 页数上限（`RegExp` 无原生超时，不要假装有） |
| **`find` / `grep` 静默截断** | agent 把“没搜到”当“不存在” | `kind:'find'` task + `scanned/total/complete` + 诊断 Item（§4.5）；P0 必做，回归测试专测这个 |
| **hash 作缓存键的成本** | 每次调用对 128 MB 做 sha256 | 两段式键：stat 身份键优先，hash 只在已有处复用（§7） |
| `pages` 上限 500/200k 被 agent 反复撞 | 体验差 | 用 `scanned/total/complete` 替代 `truncated`，`reason` 只说原因不说进度（§4.5） |
| **worker 池的内存乘数** | 4 个 worker 各持一份文档，大文件峰值上升 | 池大小按文件大小退化（> 32 MB 时降到 2）；配合 range 读（§7） |
| `resources.read` 加 `fullText` 分支 | 页面打开 / 资源面板被抽正文拖慢 | 只在 `options.fullText` 时投影；`verify.mjs` 断言无 options 时只 1 条（§4.6）|
| `fullText` 未进 SDK 类型（0.2.0 只有 limit/offset） | 宿主升级后静默失配，PDF 又只剩文件名 | `env.d.ts` 声明 + 用 `search.query` 冒烟（索引里出现 `pdf:page:` locator）|
| 投影文本与 `pdf.read text` 两套口径漂移 | agent 与全局搜索看到不同正文 | 共用同一个 `extractPageText` 实现，测试断言两者文本相等 |
| **pdfium 与 pdfjs 的页面几何不一致** | OCR 框错位 / 高亮偏 | 只信归一化坐标；宽高比偏差 > 1% 就放弃该页；bbox 始终经 `shared/layout/geom.ts` 折算 |
| **`@embedpdf/pdfium` 在 Node 22 / worker 里不成立** | P2 直接卡死 | P2 ⓪ spike 先行（0.5 天）；不成立则回退到 `@napi-rs/canvas`（native）+ P2 工期上调 |
| OCR helper 需要 macOS/Windows 构建机 | CI 无法重建一致产物 | `pdf-text.lock.json` + sha256（照 wasm 模式）；构建机产物入库到 release |
| 新增产物把 zip 撞大 | 安装包膨胀 | `pack.mjs` 体积上限（≤ 8 MB）+ 模型不入 zip；超限 CI 失败 |
| `onnxruntime-node` 平台预编译缺失 | Linux OCR 不可用 | `optionalDependencies` + 运行时探测 → `ocrAvailable:false`，其余命令不受影响 |
| **OCR 误识别被当原文** | agent 引用错字 | 不隐式降级：`text` 首行标 `ocr conf=`，`blocks` 带 `confidence`/`source`，`find` 带 `confidence`；低于门控直接拒 |
| **OCR 拖死命令通道** | 一次 200 页 blocks+ocr | `limit` 上限 20 + 页级 30 s + 命令预算；`find` 必须给页窗（§6.1） |
| OCR 与文本层双口径 | 同一页两种结果 | OCR 只在 `textLayer` 为空或显式 `ocr:true` 时生效；两者产物同构（§5.6） |

---

## 13. 与现有文档的关系

- `docs/pdf-design.md`：本文是 §7（文本抽取）的**展开**；三条“不做的事”
  （不做编辑器 / 不引第二套模型 / 不做页面租约）依然有效。边界变化只有一处：
  §6.2 引入 pdfium wasm **仅做光栅化**（不参与内容解析，不影响文本层口径）。
- `vendor/genoffice`：只作为 `tryOcrScannedPage` 等实现的**语义参考**；该子模块里没有
  `packages/pdf2docx`，不要写“移植其 `ocr.ts`”这种不可验证的说法。
- 与 `packages/search` 的关系：它通过 `resources.read({fullText})` 拿正文投影
  （§4.6），本插件不建索引、不分词、不排序；v1 里“搜索直接消费 `pdf.read` 的
  blocks”是错的——搜索插件只认资源适配器。

---

## 附录 A：v1 → v2 审查记录

> v2 修了 18 条问题（事实错误 3、自相矛盾 3、不可实现的设计 6、算法缺陷 3、其余 3）。
> 下表保留到 v2 为止的审查痕迹；**后续范围变更（v3 删 OCR / v4 OCR 回归且仅做
> 抽取）单独列在附录 A.1**，所以下列“v2 的处理”不代表当前范围。

| # | v1 的说法 | 问题 | v2 的处理 |
| --- | --- | --- | --- |
| 1 | “`isEvalSupported: false` 未传入 `getDocument`” | PDF.js 6 已移除该选项（`render-policy.ts` 有注释），照做会写无效代码 | §1 改为反方向记录；不传 |
| 2 | “pdfjs 真 Web Worker（Node 无全局 Worker）” | `pdf.mjs` 里 `if (isNodeJS) #isWorkerDisabled = true`，恒 fake worker | §1 / §2.1 / §7 说明并行度 = worker 数 |
| 3 | “`PDFDataRangeTransport` + 主进程按 range 读” | worker↔主线程请求协议 v1 未设计 | §2.1 / §7 改为 worker 内 `node:fs` 自读 |
| 4 | §4.3 “`Item` 不加字段” vs v1 §6.6.3 “加 bbox/confidence/fuzzy” | 自相矛盾；SDK 明确 `Item = {locator} & Record<string,unknown>` 且不校验 | §4.3 统一为“可加，但 grep 只承诺固定字段”；v3 又把 grep 增强整段移出 |
| 5 | §5.3 `≥2 列` / §12 `≥3 列` / §10.3 `≥2 列×3 行` | 三处不一致 | 统一 `≥2 && ≥3 && 边界一致`（§5.3 / §12） |
| 6 | 两个 “P3” | 分期编号重复 | 改为 P3 / P4（§11） |
| 7 | `pdf.ocr {ref, page, png}` | `ArgSpec` 无法声明二进制；且页面未打开时不可用 | 删除该命令；OCR 改走 engine 侧 pdfium 光栅化（§6.2），页面只传 `ocr:true`（§6.4） |
| 8 | OCR helper 用 `spawnSync` + 30s | 阻塞整个 engine 进程 | 本期已按此执行：异步 `spawn` + worker_thread + `AbortSignal`（§6.3 / §9.3） |
| 9 | `resources.read` 加 `hasTextLayer` | 破坏“read 只返回元数据”（会被 snapshot 高频调用） | 移到 `pdf.read {what:'context'}`（§4.1） |
| 10 | 文本缓存 key 改 `hash` | 每次 grep 对 128 MB 做 sha256 | 两段式键（§7） |
| 11 | `scope.events.emit('pdf/index')` | `contribution.events` 现为 false，`verify.mjs` 有硬断言、命令数硬编码 4 | → 附录 B：重启索引时同批改 verify 的 events 与命令数断言 |
| 12 | 全局 x 投影找栏缝 | 通栏标题/摘要会打断缝，双栏论文必挂 | 递归 XY-cut + 先摘通栏块（§5.2） |
| 13 | `find` 返 bbox 无精度说明 | pdfjs 无逐字框 | `bboxQuality: 'item' \| 'approx'` + 复用 `viewer/search.ts` 的比例估宽（§5.5） |
| 14 | 500 页 / 200k 字符预算 | `find` / `grep` 实际只扫前 ~130 页且静默 | 新增 §4.5（`kind:'find'` + `scanned/total` + 诊断 Item），并升为 P0 |
| 15 | 字号 fallback `hypot(c,d)` | 与 §5.1 的 `hypot(a,b)` 冲突，旋转页上给出错字号 | §5.1 / §8 统一 `height \|\| hypot(a,b)` |
| 16 | `pdf-lib` 造 CJK/RTL fixture | pdf-lib 只能可靠造 ASCII | §10.1 两档方案（纯函数单测 → P4 真文件） |
| 17 | “返回结构进 `api.d.ts`” | `gen-commands.mjs` 生成的是 `output: unknown` | §12 风险表补充：需手写 output 类型表 |
| 18 | “移植 genoffice `pdf2docx/src/ocr.ts`” | 本仓库 `vendor/genoffice` 里没有该包，不可验证 | §13 改为按语义重写 + 标出处 |

---

## 附录 A.1：v3 / v4 的范围变更

| 版本 | 变更 | 原因 |
| --- | --- | --- |
| v3 | 删掉 grep 功能增强（每页 3 命中、bbox 承诺）与 OCR 全章 | 评审要求先不动 grep；OCR 的消费方当时看不清 |
| v4 | OCR **回归**，但只做「按需抽取」（`pdf.read {ocr:true}`）：pdfium 光栅化 + 三平台引擎 + 门控 + TextItem 同构 + 内存 LRU | 不做 OCR，扫描件（真实 PDF 里占比不小）就完全取不到文字；抽取可以按页付费，不需要索引 |
| v4 | 检索侧继续不做：`resources.grep` 语义不变、无 `pdf.index`、无 `events`、无模糊匹配 | 索引 + 进度事件 + 失效管理是另一个量级的工程，且 grep 本期不动 |

设计上最关键的一点（控制返工成本）：**OCR 产出 `TextItem`**（§5.6），所以
`shared/layout/*` 一行都不用改，OCR 只是多了一个 items 来源。这也是把 OCR 从
附录 B 拉回来代价最小的路径。

---

## 附录 B：扫描件检索（索引 / grep）—— 本期不做

### B.1 为什么不能顺手做

`grep(ref, query)` 是宿主契约的两参签名，被资源面板与 agent 高频调用，必须毫秒级；
而扫描页 OCR 是 0.3–1.5 s/页。把 OCR 塞进同步路径 = 拖垮资源面板。要做只能做索引：
后台建、持久化、部分命中。这需要 `pdf.index` 命令、`events` 进度通道、
`dataDir` 索引、失效管理——单独立项。

### B.2 索引方案要点（重启时照这个做）

- 存储：`dataDir/pdf-index/<refHash>/<docHash>/{manifest.json, pages/<n>.ndjson}`；
  manifest key = `docHash` / `rasterizer` / `engine` / `dpi` / `langs` / `policyVersion`；
- 构建：`pdf.index` 命令（幂等、可取消、50 页/批、单并发、页级 30 s）；
  进度走 `scope.events.emit('pdf/index', {done,total})`；
- 查询：`grep` 先 L1 文本层，再查 L2 索引；索引不全时返回部分命中 + `pdf.indexing` 警告；
- 模糊：NFKC + casefold + 形近字折叠（`0/O`、`1/l/I`、`已/己/巳`）+ bigram 倒排，
  输出 `confidence` / `fuzzy`，**不静默降级**；
- 体积：只存文本 + bbox（~4–10 KB/页），按 `docHash` 目录 + 30 天 LRU 清理；
- 索引页的 OCR 复用第 6 章的 `raster.ts` + `engine/ocr/*`，**不另写一套引擎**。

### B.3 重启前必须同批改的三处

1. `definePlugin({ events: true })` —— 而 `scripts/verify.mjs` 现在断言
   `contribution.events === true` 必须失败；
2. `verify.mjs` 的命令白名单与“命令数 = 4”断言（加 `pdf.index` 就要改）；
3. `resources.grep` 的返回契约要写进 SKILL 与 verify（现在是“签名与字段不变”）。

### B.4 重启条件

① 用户明确要求「扫描件可搜」；② 产品把 PDF 纳入全局检索；③ 第 6 章的 OCR 已在
真机上稳定（至少一个平台连续一个版本无 P0）。

### B.5 留档的坑

- 索引与文件版本错配是最大的坑：key 必须含 `docHash`，`ctx.changed` 时丢弃旧目录；
- 不要在 `grep` 里 `await` 索引构建（fire and forget，下次查询才命中）；
- OCR 误识别进了索引会把“假命中”放大：行级 `confidence` < 0.55 不入索引，
  查询侧仍标 `fuzzy`。
