# PDF OCR 统一架构设计与工单拆分（评审修订稿 v2）

> 对应分支：`feat/pdf-ocr-performance`（基线 `main @ 5c586fb`）
> 现状证据：[`pdf-ocr-inventory.md`](./pdf-ocr-inventory.md)（保持首轮基线，不改写已验证事实）
> 性能与质量审计：[`pdf-ocr-performance-audit.md`](./pdf-ocr-performance-audit.md)（保持首轮基线）
>
> **修订依据**：首轮架构评审意见。本稿只修订设计决策、协议、缓存策略、执行生命周期、工单范围与验收标准。
> **本轮定位**：只做架构分析与工单设计。不修改生产代码、不删除历史模块、不新增依赖、不改变 OCR 行为、不提交 Git、不把 Python Adapter 变成发布主链路、不为了统一架构强行合并两个执行引擎。

---

## 0. 评审结论与修订摘要

### 0.1 评审结论

| 评审项 | 结论 | 本稿修订 |
| --- | --- | --- |
| 两套执行引擎不合并 | ✅ 通过 | 保持 Renderer / Engine 两套执行 Adapter |
| 统一 `OcrPageResult` | ✅ 通过，有修改项 | 分离单页状态 / 任务状态；新增 `confidenceSource`；明确空结果与失败缓存策略 |
| Engine 唯一持有 Result Store | ⚠️ 有条件通过 | 缓存身份拆两层：identity + variant；支持 Exact / Compatible / Miss 三路；保留原始来源 |
| Renderer Worker 复用 | ✅ 通过 | OCR-002 首期限定 **pass-scoped Session**，不做 host 文档级空闲会话；Stop 取消当前页 + 销毁 Worker |
| 统一页面分类与质量门控 | ⚠️ 有条件通过 | 保持 `ocr` 与 `forceOcr` 分离；低置信度保留策略灰度，不直接改旧命令语义 |
| 内存 LRU + JSON | ⚠️ 有条件通过 | 增加分片 + 轻量索引 + 并发单写者 + 崩溃恢复；**加密 PDF 默认不落 L2** |
| Engine 常驻 OCR Worker | ⏸ 暂缓 | 从 OCR-005 剥离，后续由 OCR-006 基于缓存未命中成本评估后再决定 |
| 全文 OCR 任务 | ⏸ 方向通过，暂缓实施 | 任务 / 结果 / 文档生命周期解耦；总预算多维化；待 OCR-002～005 验收后启动 |
| CJK、表格、DPI 优化 | ✅ 通过 | 延后至协议与质量基线稳定后的 OCR-007 |

### 0.2 本稿修订的八个重点

1. **缓存键拆成两层**：识别结果身份（跨入口兼容）与识别来源 / 质量元数据（精确追溯）；读取分 Exact Hit / Compatible Hit / Miss，真正支持跨引擎复用。
2. **加密 PDF 默认不写 L2**：普通 PDF 允许缓存；加密 PDF 仅可选 L1 会话内存，文档关闭清除；持久缓存需后续明确安全策略与用户授权。
3. **单页状态与任务状态分离**：页窗截断属于请求 / 任务级，不再混入单页 `partial`；区分“识别执行成功”与“质量合格”；新增 `confidenceSource`；失败结果不长期缓存。
4. **OCR-002 做减法**：首期只做 pass-scoped Session，生命周期边界清楚；文档级会话留待实测证明必要后再评估。
5. **`ocr:true` 与 `forceOcr:true` 分离**：`ocr` 表示允许按需 OCR，`forceOcr` 才表示跳过文本层强制识别；不改变现有命令默认语义。
6. **JSON 缓存工程化**：按 fingerprint / identity 分片、每 shard 轻量索引、原子写、Engine 单写者、并发去重、索引可重建、Windows 替换 / 崩溃残留验证作为独立验收项。
7. **Engine 常驻 Worker 与缓存解耦**：OCR-005 只做 Result Store；缓存未命中仍走现有每请求 worker_thread；常驻 Worker / 队列 / 空闲回收归 OCR-006 重新评估。
8. **任务 / 结果 / 文档解耦**：OCR Job、OCR Page Result、Result Store 独立；Job 取消 / 失败 / 文档关闭不破坏已完成结果；全文任务预算包含页数、总运行时间、单页超时、缓存写入量、内存和优先级。

### 0.3 实施许可状态

| 工单 | 状态 | 进入实施的前置条件 |
| --- | --- | --- |
| 架构路线 | ✅ 批准 | 统一管理层、统一协议、统一结果存储，保留两套执行 Adapter |
| OCR-004 | ✅ 批准进入实施准备 | 按本稿补齐状态、置信度来源、缓存身份与兼容规则后冻结协议 |
| OCR-002 | ✅ 批准编码 | 采用 pass-scoped Session；与 OCR-004 先冻结接口边界 |
| OCR-003 | ⚠️ 有条件批准 | 置信度 / 坐标 / 分类一致性；低置信度策略灰度 |
| OCR-005 | ⚠️ 修订设计后批准 | 跨引擎兼容命中、加密安全、缓存索引与并发写入 |
| OCR-006 | ⏸ 暂缓 | 等 OCR-002 / 003 / 004 / 005 验收完成后再启动 |
| OCR-007 | ⏸ 暂缓 | 等协议与质量基线稳定后启动 |

---

## 1. 核心目标与架构决策

### 1.1 长期目标（本分支核心架构约束）

> **同一份 PDF，不管用户通过查看器还是助手发起 OCR，都应该尽可能复用之前有效的识别成果。**

一次识别、多处消费：

- 页面查看器读取 / 写入 OCR 结果；
- 助手 `pdf.read --ocr` 读取 / 写入 OCR 结果；
- 搜索索引、字段提取、版面分析、PDF 不可见文本烘焙复用同一份底层结果；
- 通过 **identity + variant** 缓存身份与显式兼容规则，让 Renderer 与 Engine 之间也能复用结果，同时完整保留真实来源 / 配置 / 质量元数据，不把不同来源伪装成同一来源。

### 1.2 架构决策（ADR）

| 决策 | 结论 | 理由 |
| --- | --- | --- |
| D1 两套执行引擎是否合并 | **暂不合并，保留执行层 Adapter** | 运行环境不同（Renderer / Web Worker / PNG vs Node / worker_thread / PDFium/系统渲染），强行合并会引入跨进程图像传输、序列化与生命周期管理，收益不确定 |
| D2 两套 OCR 结果是否统一 | **必须统一底层协议** | 当前页面 `OcrPageData` 与引擎 `PageLayout` 各自演进，坐标、置信度、版本、状态不一致；统一协议 + Adapter 保持消费方不变 |
| D3 是否建设跨入口缓存 | **建议建设，Engine 侧唯一所有者** | Renderer 无文件系统权限；缓存需 Engine 统一读写。必须支持跨引擎 Compatible Hit，否则无法实现真正跨入口复用 |
| D4 质量门控与页面分类 | **共享策略，按后端能力显式降级** | 页面 / 引擎、离线 / 外部路径的扫描页判定与置信度语义不一致；先统一规则与字段，低置信度保留策略灰度 |
| D5 预算模型 | **单次请求预算 vs 后台任务总预算分离** | 不取消 40 / 20 页保护；后台任务预算多维化（页数 / 时间 / 单页超时 / 缓存写入 / 内存 / 优先级） |
| D6 存储技术 | **先内存 LRU + `dataDir` 分片 JSON + 轻量索引；SQLite 延后** | 无新依赖；参考 xlsx `AnalysisCache` 原子写 / 配额先例，并补充分片、索引一致性与并发写入；PDF 文本层是写回产物，不是缓存 |
| D7 缓存身份 | **identity（跨入口）+ variant（来源配置）两层** | 防止不同引擎 / DPI 误用的同时，允许质量满足要求的跨入口兼容复用；原始来源永不覆盖 |
| D8 加密 PDF | **默认不写 L2；L1 仅会话可选** | 加密 PDF 的 OCR 文本落普通 JSON 会改变数据保护边界 |
| D9 Renderer 会话 | **OCR-002 首期 pass-scoped** | 生命周期简单、可测；文档级空闲会话留待实测后再评估 |
| D10 Engine 常驻 Worker | **暂缓，与 OCR-005 解耦** | 先验证 Result Store 命中收益；缓存未命中初始化成本由 OCR-006 实测后再决定是否常驻 |
| D11 强制 OCR | **`ocr:true` 与 `forceOcr:true` 分离** | `ocr` 允许按需 OCR；`forceOcr` 才跳过文本层强制识别，不改变现有命令默认语义 |

### 1.3 边界与约束

- 桌面端为主；典型目标 100～500 页文档（普通 PDF 与扫描件混合）。
- 保留现有安全预算：交互式 `find` 20 页页窗、`blocks/tables` 20 页上限、页面自动 pass 40 页上限；后台全文任务使用**独立**预算。
- Python Adapter 仅开发 / 本地测试路径（`scripts/ocr-adapter-tesseract.py` 明确 DEV / LOCAL TEST ONLY，PyMuPDF AGPL）。
- 本轮不引入 SQLite 等新存储依赖；不修改生产代码、不删除历史模块、不提交 Git。

---

## 2. 目标架构

```text
┌──────────────────────────── Renderer (插件页面 / Chromium) ────────────────────────────┐
│                                                                                        │
│  GenOffice fork (App.tsx / ocr-layer.tsx)                                              │
│    ├─ 页面分类提示 / 消费（搜索索引覆盖、OcrTextLayer、保存烘焙）                        │
│    └─ OCR Client（OCR-002：pass-scoped Session）                                       │
│          ├─ 渲染：PDF.js canvas（当前渲染参数保持不变；支持取消 / 释放）                 │
│          ├─ 执行：Tesseract.js Web Worker Adapter（pass 内复用，pass 结束销毁）          │
│          └─ 转换：Renderer Adapter ⇄ 统一 OCR 结果协议                                 │
│                         │                                                              │
│                         │ 内部命令（expose.agent = false）                             │
│                         ▼                                                              │
│  host.ts（__pdfBoot → window.pdfApi 兼容壳）                                           │
└─────────────────────────┼──────────────────────────────────────────────────────────────┘
                          │
┌─────────────────────────▼──────────── Engine (Node 主进程) ────────────────────────────┐
│                                                                                        │
│  pdf.read / resources.read(searchIndex) / pdf.convert / 页面内部 OCR 命令               │
│                         │                                                              │
│                         ▼                                                              │
│  OCR Orchestrator（唯一写者 / 单飞 / 分类 / 门控 / 预算）                               │
│    ├─ Page Inspection（文本层检查 + forceOcr + 混合页策略）                             │
│    ├─ OCR Result Store（OCR-005：L1 内存 + L2 dataDir 分片 JSON + 索引）                │
│    │     ├─ 读：Exact Hit → Compatible Hit → Miss                                      │
│    │     └─ 写：variant 独立存储，保留原始 engine/render/quality 元数据                 │
│    ├─ Engine Adapter A：tesseract-wasm（任务内 session；常驻 Worker 暂缓至 OCR-006 评估）│
│    ├─ Engine Adapter B：外部命令（协议兼容 + 能力声明）                                 │
│    ├─ Engine Adapter C：系统 tesseract + 光栅化器                                      │
│    └─ 后台 OCR Job（OCR-006，暂缓：任务 / 结果 / 文档生命周期解耦）                     │
│                                                                                        │
│  共享层（src/shared）：OCR 协议类型 / 坐标与版本 helpers / 分类与门控策略               │
│  共享资产：dist/ocr/pdfium.wasm ｜ dist/page/assets/ocr/*（core + 模型）                │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

两条执行路径保留，统一在：

- **OCR 协议**（数据模型 / 置信度来源 / 坐标 / 版本 / 状态）；
- **执行策略**（分类、门控、预算、取消、去重）；
- **结果管理**（Result Store + identity / variant + 兼容命中 + 缓存有效性）。

---

## 3. 统一 OCR 结果协议（Unified OCR Contract）

### 3.1 设计原则

1. **底层统一，消费方不变**：`OcrPageData` / `PageLayout` / `PageEntry` / `FindHit` 继续存在，通过 Adapter 转换。
2. **身份与来源分离**：跨入口兼容只看 identity；精确追溯与质量评估看 provenance / quality；兼容复用时保留原始来源，不覆盖。
3. **可验证的版本与配置指纹**：引擎版本、模型版本、语言、DPI、预处理、旋转 / 坐标变换版本、schema 版本全部进元数据。
4. **低置信度不丢失**：保留行 / 词与置信度，用质量状态 / `needsReview` 标记；质量与执行状态分离。
5. **增量兼容**：未知字段消费方忽略；schema 升级旧缓存自动失效；Adapter 双读一版过渡。

### 3.2 状态模型（单页 vs 请求 / 任务分离）

#### 单页结果状态（`OcrPageStatus`）

| 状态 | 含义 | 是否可缓存 |
| --- | --- | --- |
| `completed` | 单页 OCR 执行成功（质量可能为 accepted / low-confidence / needs-review） | 可 |
| `partial` | 单页内部部分内容失败，但产出可用的部分结果（**不是页窗截断**） | 可，带 partial / warnings 标记；任务续跑可按策略重试 |
| `failed` | 单页识别失败（含 `failure.code`） | **不写入 L2、不作为正常结果长期复用**；每次请求可重试 |
| `empty` | 经页面检查确认为空白页，或识别成功且无可信文本 | 空白页可缓存并记录原因；需与 `failed` 严格区分 |
| `skipped-text-layer` | 页面原生文本充足，按分类规则跳过 OCR，结果来自文本层 | 可（记录文本层来源与字符数） |
| `text-layer` | 显式以原生文本层作为结果来源（与 skipped 区分：前者是 OCR 决策跳过，后者是来源声明） | 可 |

> **页窗截断**（`page` / `fromPage` / `limit` 截断、`nextCursor`、`complete`）属于请求 / 任务级状态，不写入单页 `OcrPageStatus`。

#### 后台任务状态（`OcrJobStatus`，OCR-006）

`queued | running | paused | cancelled | failed | completed`

任务状态与单页结果状态独立；Job 取消 / 失败不删除已完成页结果。

#### 识别成功 ≠ 质量合格

- `status = 'completed'` + `quality.status = 'low-confidence'` / `'needs-review'`：识别执行成功，但质量较差，需人工核对；**不能等同于 `failed`**。
- `status = 'failed'` 才表示执行失败，且不入持久缓存。
- `status = 'partial'` 表示页内部分失败，结果带 warnings / partial 标记。

### 3.3 建议协议（概念模型，schemaVersion = 1）

```ts
export type OcrSchemaVersion = 1

export type OcrBackend =
  | 'tesseract.js'      // Renderer Web Worker
  | 'tesseract-wasm'    // 引擎随包离线（pdfium + tesseract wasm）
  | 'external'          // WORKSTUDIO_PDF_OCR_CMD 外部命令
  | 'system-cli'        // 系统 tesseract + pdftoppm/mutool/gs

export type OcrPageStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'empty'
  | 'skipped-text-layer'
  | 'text-layer'

export type OcrConfidenceSource = 'engine' | 'derived' | 'unavailable'

export interface OcrConfidence {
  /** 0–1；source 为 unavailable 时可缺省 */
  value?: number
  source: OcrConfidenceSource
}

export interface OcrWordResult {
  text: string
  bbox: [number, number, number, number] // PDF 用户空间 [x1,y1,x2,y2]
  confidence?: OcrConfidence
  /** 与相邻词的原始分隔（'' / ' ' 等），用于 CJK / 连字符重建 */
  separatorBefore?: string
  needsReview?: boolean
}

export interface OcrLineResult {
  text: string
  bbox?: [number, number, number, number]
  /** 优先 engine 行置信度；缺失时由词置信度派生并标 source='derived' */
  confidence?: OcrConfidence
  words?: OcrWordResult[]
  needsReview?: boolean
  warnings?: string[]
}

/**
 * 识别结果身份：跨入口兼容层。不包含 engine / backend / DPI / 预处理。
 * 这些字段相同的 Renderer 与 Engine 结果可以进入 Compatible Hit 判定。
 */
export interface OcrResultIdentity {
  schemaVersion: OcrSchemaVersion
  /** 文档内容指纹（优先 sha256(原始 PDF 字节)，见 §5.3） */
  documentFingerprint: string
  /** 0-based 页索引（对外仍按 1-based 适配） */
  pageIndex: number
  /** 页面几何 + 坐标规范版本：widthPt/heightPt/rotate/cropBox/userUnit/coordSpaceVersion */
  pageGeometryHash: string
  /** 语言集合；排序后参与 identity，默认要求集合完全一致 */
  languages: string[]
  coordSpace: 'pdf-user-space'
  coordSpaceVersion: number
}

export interface OcrPageResult {
  schemaVersion: OcrSchemaVersion

  /** 兼容层身份（可由字段重算 / 校验） */
  identity: OcrResultIdentity

  /** 页面几何与坐标上下文，随结果固化 */
  page: {
    widthPt: number
    heightPt: number
    rotate: number
    cropBox?: [number, number, number, number]
    userUnit?: number
    coordSpace: 'pdf-user-space'
    coordSpaceVersion: number
  }

  status: OcrPageStatus
  source: 'text-layer' | 'ocr'

  /**
   * 精确追溯层：引擎 / 模型 / 渲染配置。
   * Compatible 复用时不改写这里的值，始终保留真实识别来源。
   */
  engine: {
    id: string
    backend: OcrBackend
    version?: string
    languages: string[]
    modelVersion?: string
    configHash: string
    capabilities?: OcrEngineCapabilities
  }
  render: {
    dpi?: number
    scale?: number
    maxEdge?: number
    maxPixels?: number
    grayscale?: boolean
    preprocess?: string
  }

  /** 页级置信度与来源 */
  pageConfidence?: OcrConfidence
  quality?: {
    status: 'accepted' | 'low-confidence' | 'rejected' | 'needs-review'
    warnings: string[]
    metrics?: {
      meanConfidence?: number
      weightedConfidence?: number
      lowConfidenceShare?: number
      textCoverage?: number
      paperShare?: number
      charCount?: number
    }
  }

  lines: OcrLineResult[]

  textLayer?: {
    charCount: number
    detectedBy: 'threshold' | 'forced' | 'context'
  }

  failure?: { code: string; message?: string }
  warnings: string[]
  createdAt: number
  /** 识别耗时等运行信息（可选） */
  elapsedMs?: number
}

export interface OcrEngineCapabilities {
  wordConfidence: boolean
  lineConfidence: boolean
  pageConfidence: boolean
  paperShare: boolean
  version: boolean
  configurableDpi: boolean
}
```

### 3.4 坐标契约

- **唯一 canonical 坐标**：PDF 用户空间 `[x1,y1,x2,y2]`（pt，y 向上，未应用查看器缩放 / 交互旋转），约定与现有 `src/shared/text-types.ts` 头部一致（含 CropBox 原点偏移与 `/UserUnit` 语义）。
- 页面几何（`widthPt/heightPt/rotate/cropBox/userUnit/coordSpaceVersion`）随结果固化，并参与 `pageGeometryHash`；消费方按需投影到显示坐标。
- 转换责任在 Adapter：
  - **Renderer**：Tesseract 像素框 → 归一化左下 → `PageGeom` / `viewToPdf` → PDF 用户空间；
  - **Engine 离线**：PDFium `DeviceToPage` 变换（已处理 CropBox / 旋转）；
  - **Engine 外部 / 系统**：归一化框必须加 `page.view` 原点偏移并按实际页尺寸换算（当前缺口，见 audit B7）。
- 新增测试覆盖：0°/90°/180°/270° 旋转、CropBox 原点非零、非 1.0 UserUnit、四种来源（Renderer / 离线 / 外部 / 系统）坐标一致。

### 3.5 置信度语义

- 统一 0–1 浮点；Tesseract 0–100 除以 100。
- 每层置信度必须带 `confidenceSource`：
  - `engine`：后端原始提供（Tesseract.js 行 / 词 / 页，TSV 词级换算，外部 command 的 `confidence`，离线 `MeanTextConf`）；
  - `derived`：由下层推导（如行置信度缺失时由词置信度按字符数加权；页级统计由行 / 词派生）；
  - `unavailable`：后端不提供且无法合理派生。
- 分层保留：词级 / 行级 / 页级；页级同时记录聚合口径（`meanConfidence` / `weightedConfidence` / `lowConfidenceShare` / `charCount`，有 `paperShare` / `textCoverage` 时保留）。
- 后端能力通过 `capabilities` 声明；缺能力不得静默跳过检查，应降级并在 `warnings` 注明。

### 3.6 版本与兼容策略

- `schemaVersion`：结果结构版本；不兼容变更递增；
- `coordSpaceVersion`：坐标规范版本；参与 identity；
- `compatPolicyVersion`：兼容命中规则版本（见 §5.3）；规则变化只影响读取判定，不改写历史结果；
- **消费方兼容**：只读认识字段；新增可选字段不破坏旧代码；
- **缓存兼容**：`schemaVersion` / `coordSpaceVersion` 不匹配视为未命中，不自动迁移；
- 先以 Adapter 双读一版，确认无回归后再移除旧路径；
- 对外命令输出（`pdf.read` / `FindHit` / `PageLayout`）保持现有字段与语义，新增字段为可选增量。

---

## 4. 页面分类与质量门控统一

### 4.1 页面检查（Page Inspection）

引入统一检查步骤（Renderer 用 PDF.js 文本，Engine 用 PDF.js / PDFium）：

```ts
interface PageInspection {
  pageIndex: number
  kind: 'text' | 'scanned' | 'mixed' | 'blank' | 'unknown'
  charCount: number
  textCoverage?: number
  imageCount?: number
  decision: 'use-text-layer' | 'ocr' | 'ocr-forced' | 'skip-blank'
  reason: string
  ruleVersion: string
}
```

第一版轻量规则（不引入图像分类模型）：

1. 先统一现有阈值：非空白字符 `< 8` 视为缺乏文本；`>= 8` 且有文本层则默认复用；
2. 修复三处不一致：
   - 引擎离线：从「`trim()` 非空即跳过」改为共享阈值；
   - 外部 / 系统路径：先做文本层检查，默认跳过充足文本页；
   - Renderer 与 Engine 使用同一判定规则与阈值；
3. 混合页：`< 8` 时整页 OCR；`>= 8` 但扫描图占比高的增强策略留待 OCR-007，先保留强制 OCR 入口；
4. 空白页：由页面检查识别为 `blank`，与识别失败区分；
5. 规则版本写入 inspection / 缓存元数据（`ruleVersion`）；
6. `context.textLayer` 保留文件级探针语义，文档说明其与逐页 decision 的区别。

### 4.2 `ocr:true` 与 `forceOcr:true` 分离

| 选项 | 语义 | 适用场景 |
| --- | --- | --- |
| `ocr:true` | **允许**在页面分类认为需要时执行 OCR（扫描页 / 文本层不足） | 助手读取扫描件、自动 OCR、`pdf.read` 现有用法 |
| `forceOcr:true` | 即使页面已有充足文本层，也强制执行 OCR | 用户显式要求重新识别、页面侧手动「识别文字」、调试 / 验收 |
| 两者都不传 | 不启用 OCR 回退 | 默认命令行为 |

实施约束：

- **保持现有命令兼容**：`ocr:true` 默认语义不变（只对缺少文本层的页执行 OCR），不得因为引入 OCR 就重复识别已有完整文本层的页；
- 新增 `forceOcr` 作为独立可选参数（`pdf.read` / 页面宿主内部接口），在 OCR-003 / OCR-004 中以增量字段加入；
- 页面侧手动「识别文字」映射为强制识别；自动 OCR 仍按页面分类决定；
- 低置信度 / 质量策略灰度，不直接改变现有 `pdf.read` 输出语义。

### 4.3 质量门控（共享 `ocr-policy`）

- 现有引擎阈值：`MIN_CHARS=8`、`MIN_LINE_CONFIDENCE=0.3`、`MIN_AVG_CONFIDENCE=0.55`、`MIN_PAPER_SHARE=0.45`、`MIN_TEXT_COVERAGE=0.004`；页面侧 `MIN_LINE_CONFIDENCE=0.3`。
- 共享纯函数输出：

```ts
interface OcrQualityGateResult {
  accepted: boolean
  qualityStatus: 'accepted' | 'low-confidence' | 'rejected' | 'needs-review'
  warnings: string[]
  lines: OcrLineResult[]          // 保留全部行，低置信度行带 needsReview
  metrics: { /* 页级统计，口径固定 */ }
  policyVersion: string
}
```

- 目标行为（灰度启用）：
  - 行级低置信度：**保留**并设 `needsReview` / `warnings`；页级 `quality.status` 反映质量，不把整页直接丢弃；
  - 页级 `rejected` 仅用于真正不可用结果（如非文档特征、空结果），并保留可定位信息（如 `field` 栏名矩形）；
  - `mode:"field"` 的 `recognized` / `unrecognized` 判定沿用现有夹具行为（低置信度编号返回 `unrecognized` + 栏名高亮）；
  - 能力缺失时按 `capabilities` 降级并写 warnings，不静默跳过；
  - 旧行为通过 `policyVersion` / 设置开关兼容一版。

---

## 5. 结果存储与跨入口缓存

### 5.1 所有权与访问路径

**关键约束**：Renderer 只有 `window.workStudio` 桥，无 `scope.dataDir` / 文件系统权限。因此：

- **OCR Result Store 由 Engine（主进程）唯一持有与写入**；
- Renderer 通过 Engine 内部命令读写（`expose.agent = false`，建议名 `pdf.ocrCacheGet` / `pdf.ocrCachePut` / `pdf.ocrCacheStats` / `pdf.ocrCacheClear`，或统一内部 OCR 命令集；最终命名在 OCR-005 定稿）；
- 助手 `pdf.read --ocr` 与搜索插件投影在 Engine 内直接访问 store；
- 页面保存烘焙仍走 `pdf.editTextInserts`，不把 PDF 文本层当作 store。

### 5.2 缓存身份：两层模型（解决跨引擎复用）

#### 第一层：识别结果身份（跨入口兼容层）

`identity = { schemaVersion, documentFingerprint, pageIndex, pageGeometryHash, languages(排序), coordSpace, coordSpaceVersion }`

- **不包含** `engine.id` / `backend` / `version` / `modelVersion` / `configHash` / DPI / scale / 预处理；
- 身份相同意味着「同一文档的同一页、同一语言与坐标规范下」的 OCR 结果可以进入兼容性判定；
- `identityKey = sha256(canonicalJson(identity))`。

#### 第二层：识别来源与质量元数据（精确追溯层）

- `variantFingerprint = sha256(engine.id, engine.backend, engine.version, engine.modelVersion, engine.languages, engine.configHash, render.dpi, render.scale, render.maxEdge, render.maxPixels, render.grayscale, render.preprocess)`
- `resultKey = sha256(identityKey + variantFingerprint)`
- 结果记录始终保留真实 `engine.*` / `render.*` / `quality.*` / `createdAt` / `elapsedMs`；兼容命中时**不得改写**来源字段。

#### 读取策略：Exact Hit / Compatible Hit / Miss

```text
查询 Ocr(identity, requestedConfig?, qualityRequirement?, exactOnly?)
  │
  ├─ 1) Exact Hit
  │      identityKey 与 variantFingerprint 都匹配
  │      → 直接返回
  │
  ├─ 2) Compatible Hit（exactOnly=false 时）
  │      identityKey 匹配 + 兼容规则通过：
  │        - status ∈ {completed, partial, empty, skipped-text-layer, text-layer}
  │          （failed 永不命中）
  │        - languages 集合与请求要求一致（默认必须完全一致，可由策略配置）
  │        - coordSpace / coordSpaceVersion 一致
  │        - quality.status != rejected
  │        - 满足请求的质量要求（minConfidence / 是否接受 low-confidence / needsReview）
  │        - compatPolicyVersion 允许当前 backend / 配置组合
  │      → 返回已存结果（附命中方式元数据，不改写原始 engine/render）
  │      → 多 variant 命中时按确定性规则选择：质量优先 → 引擎版本 / 配置匹配度 → 时间
  │
  └─ 3) Miss
         调用请求的 Engine Adapter 执行 OCR
         → 生成新结果 → 按自己的 variantFingerprint 独立写入
         → 不覆盖 / 不删除其它 variant
```

兼容规则（`compatPolicyVersion: 'v1'`，评审冻结后实现）：

- 默认允许同 identity 下跨 Renderer / Engine / 外部 / 系统来源复用**读取 / 搜索 / 页面覆盖层 / 保存烘焙**结果；
- 语言集合默认必须完全一致；`languages` 不同 → 不兼容（避免 `eng` 结果被当作 `chi_sim+eng` 结果）；
- `schemaVersion` / `coordSpaceVersion` / `pageGeometryHash` 不同 → 不兼容；
- 请求可显式 `exactOnly`（如调试 / 版本复现 / 回归比对）跳过 Compatible；
- 质量要求示例：
  - 普通阅读 / 搜索：接受 `completed`（含 low-confidence，附警告）；`rejected` / `failed` 不复用；
  - 字段提取 / 高置信度场景：可要求 `minConfidence`（行 / 页）或 `acceptLowConfidence=false`，不满足则 Miss 重新识别；
- 文档内容 / 页面旋转 / 语言 / 坐标规范变化必然 Miss；模型 / 引擎 / DPI / 预处理变化在允许兼容时仍可 Compatible Hit，但返回结果保留原始来源与配置（用户 / 日志可追溯），且若新配置识别结果质量更高，写入新 variant 后后续按选择规则优先。

> 这样，Renderer 先识别的一页（Tesseract.js、~2048px）写入 store 后，Engine 查询同一页（tesseract-wasm、2.5×）先 Exact Miss，再按 identity 命中 Compatible；反之亦然。**跨入口复用不依赖于渲染 / 引擎配置完全相同。**

### 5.3 缓存键与失效

- **文档指纹**：
  - 优先 `sha256(原始 PDF 字节)`（与 `pdf.load` / `context` 现有 hash 一致；`hashCache` 按 `ref + size:mtime` 复用最近哈希，`bytesCache` 复用大文件字节）；
  - `size:mtime` 仅作快速预检 / 进程内 memo，不作为持久缓存唯一身份；同路径内容变化因 hash 不同自然 Miss；
  - 大文件哈希懒计算（仅缓存启用且真正读写 OCR 结果时），复用现有 `hashOfRef` / `pdf.load` 结果；`changed` 事件按 ref 失效 `hashCache` 与可选清理旧条目；
  - 加密 PDF 不把密码混入指纹 / key。
- **版本失效**：
  - `schemaVersion` / `coordSpaceVersion` 不匹配：忽略 / 清理旧条目；
  - `compatPolicyVersion` 变化：读取判定使用新规则，不改写历史结果；
  - 模型 / 引擎升级：产生新 variant，可并存；Compatible 选择按质量 / 时间规则决定；
  - 显式清理命令支持按 identity / 文档指纹 / 全部清理。
- **损坏 / 半写**：解析失败视为 Miss 并删除；索引与数据不一致按 §5.5 重建。

### 5.4 加密 PDF 策略（修订）

**原则：PDF 加密不等于 OCR 文本受保护。** 识别结果写入普通 JSON 会改变数据保护边界。

| 文档类型 | 首期默认策略 |
| --- | --- |
| 普通 PDF | 允许 L1 + L2 缓存 |
| 加密 PDF | **默认不写入 L2** |
| 加密 PDF 的 L1 内存缓存 | 可选，仅文档会话期间存在；文档关闭 / 页面卸载 / `deactivate` 时清除 |
| 加密 PDF 持久缓存 | **首期不开放**；后续需明确安全策略与用户授权 |

- Engine 自身根据文件 / `pdf.load` 的 `encrypted` 元数据判定，不能依赖 Renderer 传入的标记；
- 密码绝不进入缓存 key、文件名、日志、索引；**不能把密码拼接进缓存 key 作为解决方案**；
- 未来开放加密持久缓存前必须评审：缓存文件是否加密、密钥管理、删除密码 / 权限变化后的处理、崩溃 / 异常退出时临时明文清理；
- 写入临时文件同样遵循加密策略（加密文档不产生 L2 明文临时文件）。

### 5.5 L2 存储工程化：分片、索引与并发写入

不采用扁平 `ocr-cache/key1.json ...` 全目录扫描方案。建议布局：

```text
scope.dataDir/ocr-cache/
  shards/
    <shard-2hex>/                 # 按 identityKey 前缀分片，避免单目录过多
      <identityKey>/
        <variantKey>.json         # 单条结果，独立原子写
      index.json                  # 该 shard 轻量索引
  tmp/                            # 写入临时文件；启动 / 定期清理残留
```

每 shard 轻量索引记录（不存正文）：

```ts
interface OcrCacheIndexEntry {
  resultKey: string
  identityKey: string
  variantKey: string
  documentFingerprint: string
  pageIndex: number
  languages: string[]
  status: OcrPageStatus
  qualityStatus?: string
  pageConfidence?: number
  engineBackend?: string
  engineVersion?: string
  createdAt: number
  lastAccessAt: number
  sizeBytes: number
  file: string
}
```

工程要求（独立验收项）：

1. **原子写**：每条结果写 `tmp/` 唯一临时文件（`flag:'wx'`）→ `rename` 到最终路径；索引同样原子写；写入失败清理临时文件；
2. **索引与一致**：数据文件 commit 后再更新索引；崩溃导致「有数据无索引」→ 扫描该 shard 重建索引（只扫描受影响 shard，不是全库）；「有索引无数据」→ 删除索引项；索引损坏 → 重建该 shard；
3. **LRU / 配额**：清理优先使用索引（`lastAccessAt`），不每次启动扫描所有 JSON；`lastAccessAt` 更新可内存累积 + 定时 flush，避免每次命中写索引；配额含总字节、单条最大尺寸、TTL；
4. **分片**：按 `identityKey` 前缀分片（2 hex 足够起步，可配置），控制单目录条目数；
5. **并发**：Engine 单写者 + 内存 in-flight map（按 identityKey / resultKey 去重）；同一 key 并发写入串行化；Renderer 不直接写文件；跨请求排队由 Orchestrator 保证；
6. **Windows / 崩溃**：验证 Windows 下覆盖 rename 语义（目标存在时的替换策略）、临时文件清理、进程异常退出后的半写 / 残留处理；
7. **条目尺寸上限**：单条结果超过上限拒绝写入（或记录 warning，按配置），避免 500 页大文档单条元数据失控；
8. **设置**：`ocr.cache.enabled`、`ocr.cache.maxBytes`、`ocr.cache.ttlDays`、`ocr.cache.maxEntryBytes` 等通过 `plugins/pdf/settings.json` 管理（沿用 `shared/settings.ts` 深合并规则）；缓存是派生数据，删除目录不影响正确性。

### 5.6 存储技术比较（不提前决定数据库）

| 方案 | 优点 | 缺点 / 风险 | 结论 |
| --- | --- | --- | --- |
| 内存 LRU | 简单、零 I/O、最快 | 进程重启丢失；大文档受内存限制 | **L1 必选** |
| `dataDir` 分片 JSON + shard 索引 | 无新依赖；可借鉴 xlsx 原子写 / 配额；易清理；单写者可控 | 需自管索引一致性、并发与 Windows 文件替换；复杂查询弱 | **L2 首期推荐（OCR-005）** |
| SQLite | 事务 / 索引 / 查询强，适合全文索引与大量元数据 | 引入新依赖与迁移 / 打包风险；并发与锁需设计 | **延后**；等 OCR-006/007 全文索引需求证明 JSON 不足再评估 |
| PDF 内嵌不可见文本层 | 跨阅读器可搜索，用户可见产物 | 只有保存后存在；不含置信度 / 版本 / 词级元数据；不能表示失败 / 低置信度；外部可改文件 | **仅作为写回，不作为缓存** |

### 5.7 跨入口复用流程（含 Compatible Hit）

```text
A. 查看器先识别
   App pass-scoped Session → Tesseract.js 识别 → Renderer Adapter 组装 OcrPageResult
     → 更新本地 ocrPages（保留现有 UI 行为）
     → 调 Engine 内部命令写入 Result Store（identity + 当前 variant；加密文档仅 L1）

B. 关闭查看器后助手查询
   pdf.read --ocr
     → Orchestrator 计算 identity，查 store：
        Exact Hit（同引擎配置）→ 直接使用
        Compatible Hit（不同引擎但规则通过）→ 使用已有结果（不改写来源），不触发 OCR
        Miss → 选 Engine Adapter 识别 → 写入自己的 variant → 返回
     → Adapter 转 PageLayout / PageEntry / FindHit

C. 助手先识别，用户后打开查看器
   App 自动 / 手动 OCR 前 → 批量查询 Engine Store（按页 / 页窗）
     → Exact / Compatible 命中：Adapter 转 OcrPageData，跳过渲染 + Worker 识别
     → Miss：走渲染 + Worker 识别，回写自己的 variant
     → 被复用的结果保留原始 engine/render/provenance，可用于展示“来源”或日志

D. 搜索插件 / PDF 文本投影
   resources.read {searchIndex:true} 当前只读原生文本层；
   OCR-005/006 可按需在 Engine 侧合并 Store 中有效 OCR 页
   （snapshot 元数据路径保持轻量，不读 OCR 缓存）
```

**核心验收场景（必须测试）**：

> Renderer 先识别某页 → 关闭页面 → 通过助手 `pdf.read --ocr` 查询同一份 PDF → 必须命中 Compatible Hit，且**不重新执行 OCR**。

### 5.8 分层缓存与生命周期

| 层 | 内容 | 生命周期 | 说明 |
| --- | --- | --- | --- |
| L0 请求去重 | 同一 identity / result key 的在途 Promise / 队列项 | 单次执行 | Engine in-flight coalescing；Renderer 同页重复点击复用 |
| L1 内存 LRU | `OcrPageResult`（含行 / 词框） | 插件进程激活期 | 默认 32～64 MB 可配置；`deactivate()` 清空；加密文档会话关闭即清 |
| L2 本地文件 | shard JSON + 索引 | 跨重启 | 仅普通 PDF；加密 PDF 默认不写；配额 / TTL / 原子写 / 索引重建 |
| PDF 不可见文本 | 保存后的可搜索文本层 | 随保存副本持久化 | 仅写回能力，不是缓存；不参与 identity / variant |

- **关闭 / 重载 / 进程重启**：L1 随进程结束，L2 保留；页面重新打开 / 助手再次查询从 L2 命中可复用结果；
- **文档内容变化**：新 fingerprint → 新 identity → 旧结果自然不可命中，由 TTL / 配额回收；后台 Job 见 §6.3 标记 stale；
- **命中率 / 容量观测**：可暴露 `ocrCacheStats`（条目数、字节、命中方式计数）——不含正文 / 密码。

---

## 6. 执行策略与调度

### 6.1 Renderer：首期只做 pass-scoped Session（OCR-002）

**决策**：OCR-002 首期采用 pass-scoped Session，不在本工单实现 host 文档级空闲会话。

```text
Pass 开始 ──► 懒启动 Worker（load + loadLanguage + initialize）
                │
                ├─ 逐页：渲染 → recognize → Adapter 组装 OcrPageResult
                │       （页间复用同一 Worker）
                │
                ├─ 单页失败：标记失败；按策略决定是否重建 Worker 继续下一页
                ├─ Setup 失败 / 资源缺失：终止 pass（noEngine），不再逐页重试
                ├─ Stop / Abort：取消当前渲染 + 立即终止当前识别 + 销毁 Worker
                │                不再处理下一页；下次 pass 重新创建
                └─ Pass 结束（完成 / cap / 取消 / 失败）：dispose() + terminate Worker
```

- 状态机：`idle → starting → ready → recognizing → disposing → disposed`；每个 pass 一个实例，不允许自动 / 手动 OCR 并发共享同一 Worker；
- **Stop 语义必须完整**：取消在途渲染任务（`page.render().cancel()`）+ 向 Worker 发出取消 / 直接 `terminate()` + 清理监听器 / 定时器 + 阻止下一页；不能只把 `AbortSignal` 传到函数参数；
- setup 失败映射为 `null`，`runAutoOcr` 以 `noEngine` 结束，不再逐页重试；
- 渲染 / 识别参数保持不变（~2048px 长边、`chi_sim + eng`、`oem=1`），只优化生命周期与 PNG / base64 传递（减少重复解码与无用的 `createImageBitmap` 仅取尺寸）；
- `recognizeImageBase64` 保留为兼容薄包装（每次一次性 session）或确认无调用后清理；不直接恢复旧 `recognizePages`（旧实现仅作为结构参考）；
- 文档级空闲会话 / 跨 pass 复用作为后续候选，需在 OCR-002 完成后用实测数据证明收益，再单列决策。

> 引擎侧 worker_thread 生命周期不在 OCR-002 改造范围，仅输出评估结论（见 §6.2 与 OCR-006）。

### 6.2 Engine：OCR-005 只做 Result Store，不改造常驻 Worker

明确分开两个问题：

| 优化 | 解决的问题 | 所属工单 |
| --- | --- | --- |
| Result Store（L1 / L2 + identity / compatible） | 相同页面 / 跨入口重复识别 | OCR-005 |
| 常驻 OCR Worker / 队列 / 空闲回收 | 缓存**未命中**时的初始化成本（每请求约 0.9～1.0s） | OCR-006（评估后决定） |

OCR-005 期间：

- 保留现有 `text-client.ts` 每请求 `worker_thread` 与 `text.ts` 任务内 session 复用；
- 新增 Orchestrator 做 identity 计算 → Store 查询（Exact / Compatible）→ Miss 时调用现有引擎链路 → 结果写 Store → Adapter 转现有输出；
- 单页 / 页窗预算不变（find 必须页窗 ≤20 页；blocks/tables ≤20 页；text 单页；deadline 现状保留）；
- cache 命中不触发 OCR 引擎调用。

OCR-006 再基于「缓存未命中请求占比 / 初始化成本 / 100～500 页任务」实测决定：

- 是否引入独立常驻 OCR worker_thread（与普通 `text.js` 分离）；
- 请求队列 / 单页超时 / 取消 / worker 崩溃重建 / 空闲退出 / `deactivate` 清理；
- 不为了省约 1 秒初始化就提前引入长期生命周期、异常恢复、排队和资源隔离复杂度。

### 6.3 全文 OCR：任务 / 结果 / 文档生命周期解耦（OCR-006，暂缓）

三种独立对象：

```text
Document（文档指纹 + 路径 + 加密 / 权限元数据）
  │
  ├── OCR Job（任务：queued / running / paused / cancelled / failed / completed）
  │     记录：documentFingerprint、配置版本、页进度、预算消耗、失败页
  │
  ├── OCR Page Result（单页结果，按 identity + variant 存入 Result Store）
  │
  └── OCR Result Store（持久缓存 + 版本 + 质量信息）
```

独立性规则（必须在 OCR-006 验收）：

- Job 取消 / 失败**不删除**已完成页面结果；
- Job 失败**不使**已经成功的页面缓存失效；
- 文档关闭**不自动删除**已持久化 OCR 结果；
- 文档内容变化 → 旧 Job 标记 stale（不能继续按旧 fingerprint 写结果）；
- Worker 崩溃 → 从最后一个已提交页面恢复；
- 页面关闭后是否继续 OCR 由 Engine Job 生命周期决定，**不依赖 Renderer 是否存活**；
- Job manifest 与结果分离存储（如 `dataDir/ocr-jobs/<jobId>.json`），重启校验指纹 / 配置版本后跳过已完成且缓存有效的页。

现有 UX 保护不直接删除：

1. **交互预算**：`pdf.read find` 页窗 ≤20 页；`blocks/tables` ≤20 页；`text` 单页；页面自动 pass 40 页（可继续）；
2. **后台任务预算**（多维）：
   - `maxPages`（默认 / 最大，按评审确定，支持 100～500 页目标）；
   - `maxRuntimeMs`（总运行时间）；
   - `perPageTimeoutMs`（单页超时）；
   - `maxCacheWriteBytes`（任务可写入缓存上限）；
   - `maxMemoryBytes`（常驻 / 队列内存上限）；
   - 优先级：交互 OCR（用户当前页 / 显式查询）优先于后台任务，可插队；
3. 后台并发首期固定为 1，先保证稳定性，再考虑并行。

---

## 7. 工单拆分（修订稿）

> OCR-001 由首轮三份文档完成；本稿只修订后续工单设计，本轮不编码。

### OCR-001 架构清理与完整基线（✅ 已完成）

- 交付 `pdf-ocr-inventory.md`、`pdf-ocr-performance-audit.md`、`pdf-ocr-architecture-design.md`（本稿 v2 修订）。
- 不修改生产代码；基线 187 tests 全绿。

### OCR-002 Renderer Worker 生命周期复用（✅ 批准编码）

- **改造范围**：
  - **首期仅 pass-scoped OCR Session**：一次自动 / 手动 pass 内懒启动一个 Worker 并跨页复用，pass 结束 / Stop / 异常时销毁；
  - Stop 完整状态机：取消当前页渲染 + 取消 / 终止当前识别 + 销毁 Worker + 阻止下一页 + 下次 pass 正常恢复；
  - setup 失败映射 `null` → `noEngine`，禁止逐页重试失败 Worker；
  - 超时 / Worker error 后显式销毁并重建策略；
  - 保持识别算法与渲染参数不变；优化 PNG / base64 重复解码与无用 ImageBitmap 分配；
  - 评估旧 `recognizePages` 结构（懒启动 / 错误重建 / finally 释放），不直接恢复；引擎侧 worker_thread 只输出评估结论（不在本工单改造）。
- **现有代码位置**：
  - `packages/pdf/src/viewer/ocr.ts`（`startWorker:73`、`recognizePages:122`、`recognizeImageBase64:183`）
  - `packages/pdf/src/viewer/genoffice/host.ts:360`（`ocrPage`）
  - `packages/pdf/src/editor/ocr-layer.tsx:174/224`（`renderPageForOcr` / `runAutoOcr`）
  - `packages/pdf/src/editor/App.tsx:2648/2673`（`startOcrPass` / `ocrPage` 回调）
- **新增 / 修改模块**：`viewer/ocr.ts` 抽出 `OcrWorkerSession`（或等价）；`host.ts` pass 会话入口 + signal 透传；fork `App.tsx` / `ocr-layer.tsx` 接入；测试注入 fake Worker；`editor.manifest.json` 仍只 fork `App.tsx` / `ocr-layer.tsx`。
- **前置依赖**：OCR-001；与 OCR-004 先冻结两者接口边界（不直接依赖仍在变化的字段）。
- **接口边界（先冻结再接编码）**：
  - Session 输入：`png` 字节 + 尺寸 / 或 ImageBitmap + 尺寸 + `AbortSignal`；输出沿用现有 `PdfOcrLine[]`（OCR-002 阶段不改消息协议；如需附带 confidence / version，通过可选字段或后续 OCR-004 adapter 接入，避免破坏现有宿主接口）。
- **实施步骤**：
  1. 抽出 `OcrWorkerSession` 状态机与错误语义，补 fake Worker 单测；
  2. `runAutoOcr` / 手动识别改为 pass 开始创建、页间复用、pass 结束 dispose；
  3. 透传 AbortSignal 到渲染与 Worker job；Stop 立即取消当前页并销毁 Worker；验证下一次 pass 正常；
  4. 修复 setup 失败返回 `null` / `noEngine`；清理超时 / 异常后的 Worker 与监听器；
  5. 减少 base64 / ImageBitmap 冗余拷贝（直接传 canvas 产出的 `Uint8Array`/`Blob` 与宽高，保持 Tesseract 输入一致）；
  6. 真实 Chromium / 插件页实测 40 页自动识别与 100 页手动识别，记录初始化次数、总耗时、Stop 延迟；
  7. 输出引擎侧 worker_thread 评估结论，交 OCR-006。
- **兼容性风险**：取消 / 超时 / 失败页恢复路径；自动与手动识别生命周期差异；PNG 传递改动影响 Tesseract 输入；需回退开关。
- **测试方案**：
  - 单元：Session 状态机（懒启动、页间复用、pass 结束销毁、setup 失败、超时、Worker error 重建、Stop 取消当前页、监听器 / 定时器清理、并发保护）；
  - 集成 / 浏览器：40 页自动 pass、100 页手动识别、Stop、Continue（cap pending）、setup 失败（资源缺失 / Worker 启动失败）不逐页重试；
  - 现有 187+ 测试与 OCR 夹具行为不变。
- **验收标准**：
  - 单 pass 内 Worker 只初始化 1 次（埋点 / 日志可验证）；
  - Stop 后当前页能够及时终止（渲染取消 + Worker 终止），不再等待最长 60s 超时；
  - 初始化失败立即以 `noEngine` 结束，不重复尝试；
  - 真实浏览器 40 / 100 页实测相对基线显著改善，无残留 Worker / 监听器 / 定时器；
  - 现有测试全绿，OCR 夹具文本 / locator / field 行为不变。
- **回滚策略**：保留一次性 `recognizeImageBase64` 实现与设置开关（如 `ocr.workerReuse=false`）回退旧路径；会话模块独立，可关闭接入。

### OCR-003 统一页面分类与质量门控（⚠️ 有条件批准）

- **改造范围**：
  - 统一 Renderer / Engine / 离线 / 外部 / 系统的页面分类与文本层保护；
  - 置信度贯通与 `confidenceSource`；统一门控与后端能力声明；
  - 低置信度保留 + `needsReview`（灰度，不直接改旧命令语义）；
  - **分离 `ocr:true` 与 `forceOcr:true`**（新增可选 `forceOcr`，默认行为不变）；
  - 修复外部 / 系统路径 CropBox 原点偏移并补坐标测试。
- **现有代码位置**：`src/engine/ocr/policy.ts:16-22`、`src/engine/ocr/index.ts:19`、`src/engine/ocr/offline.ts:90`、`src/engine/text.ts:553`、`src/engine/ocr/engine.ts:111/249`、`src/editor/ocr-layer.tsx:131/169`、`src/viewer/ocr.ts:209`、`src/viewer/genoffice/host.ts:360`。
- **新增 / 修改模块**：建议新增 `src/shared/ocr-policy.ts`（阈值 / 分类 / 门控 / 能力纯函数 + 测试）；修改 engine ocr / text / offline / policy 与 renderer ocr / host / ocr-layer；对外 `pdf.read` 增量参数 `forceOcr`（可选），既有输出字段保持。
- **前置依赖**：OCR-001；建议在 OCR-004 协议字段确定后实施（共享门控需要 `confidenceSource` / `quality`）。
- **实施步骤**：
  1. 定义共享 `PageInspection` / `OcrQualityGateResult` / `policyVersion`；
  2. Tesseract.js 原始行 / 词 / 页 confidence 与 version 贯通（修复 `confidence:1`）；
  3. 离线引擎接入统一门控；外部 / 系统补文本层检查、能力声明与置信度语义；
  4. 分离 `ocr` / `forceOcr`，保留现有 `ocr:true` 默认语义；
  5. 低置信度保留策略以开关 / `policyVersion` 灰度，对齐 `field` 行为；
  6. 修复外部 / 系统 CropBox 坐标偏移；补四类分类矩阵与旧版 / 新版结果对比测试；
  7. 同步更新 SKILL / README 行为说明。
- **兼容性风险**：门控 / 保留策略变化影响 `pdf.read` 输出与字段判定；不同后端能力差异；需灰度与夹具回归。
- **测试方案**：
  - 单元：阈值边界、1 字符页码页、低置信度行保留、能力缺失降级、`confidenceSource`；
  - 分类矩阵：原生文本页 / 扫描页 / 混合页 / 空白页 / 低置信度页；`ocr:true` 不强制识别文本页，`forceOcr:true` 强制识别；
  - 集成：既有两份验收夹具行为不回归；fake 外部 / 系统引擎覆盖文本层跳过与 CropBox 偏移；旧版 vs 新版结果对比（允许的差异清单）。
- **验收标准**：
  - 在共同能力范围内，页面 / 离线 / 外部 / 系统分类结论一致；
  - 页面与引擎均能获得真实行 / 页置信度与 `confidenceSource`；`MIN_LINE_CONFIDENCE` 实际生效；
  - 低置信度结果保留并带标记；`field` 夹具 `recognized` / `unrecognized` + locator 不变；
  - `ocr:true` 不重复 OCR 有文本层页面；`forceOcr:true` 可强制；
  - CropBox / 旋转坐标在四种来源一致；现有测试全绿。
- **回滚策略**：`ocr.policyVersion` / 设置开关切回旧分类与门控；误改风险高的低置信度策略默认关闭；坐标修复独立开关 + 测试。

### OCR-004 统一 OCR 结果协议（✅ 批准进入实施准备）

- **改造范围 / 冻结目标**：
  - 冻结 `schemaVersion: 1` 协议：`OcrResultIdentity`（跨入口兼容身份）+ `engine/render/quality` 精确元数据；
  - 冻结单页状态 vs 请求 / 任务状态分离；
  - 冻结 `confidenceSource` 与词 / 行 / 页置信度结构；
  - 冻结 `documentFingerprint` / `pageGeometryHash` / `coordSpaceVersion` / `variantFingerprint` 与 `compatPolicyVersion` 规则；
  - 冻结空结果 / 失败结果的缓存语义（failed 不入 L2；空页可缓存但需原因；低置信度保留 + 标记）；
  - 实现 Renderer / Engine / 外部 / 系统四种来源的 Adapter 往返；
  - **先只完成协议与 Adapter，不急于改造所有消费方**；既有 `OcrPageData` / `PageLayout` / `FindHit` 输出保持。
- **现有代码位置**：`src/shared/ocr-text.ts`、`src/editor/ocr-layer.tsx`、`src/viewer/ocr.ts`、`src/engine/ocr/*`、`src/engine/text.ts`、`src/viewer/genoffice/host.ts`、`src/shared/text-types.ts`。
- **新增 / 修改模块**：建议 `src/shared/ocr-contract.ts`（类型、schema / identity / 坐标 / 版本 / key helpers）+ 单元测试；`src/shared/ocr-adapters.ts`（或各端模块）实现四来源 Adapter；页面 / 引擎接线仅转换，不改 UI 与命令消费方式；`pdf.read` 等对外输出仅加可选字段。
- **前置依赖**：OCR-001。与 OCR-002 先冻结接口边界后可并行。
- **实施步骤**：
  1. 评审冻结本稿 §3 / §5.2 字段、状态、坐标、置信度来源、兼容规则版本；
  2. 实现 contract 纯函数（identity / geometry hash / variant / key / 校验 / 序列化）与单测；
  3. 实现四种来源 Adapter 往返测试（Renderer / tesseract-wasm / external / system-cli）；
  4. Renderer host / App 内部构造 contract，同时保持 `OcrPageData` 消费不变；
  5. Engine `text.ts` / `ocr/*` 产出 contract，再转现有 `PageLayout` / `FindHit`；
  6. 补齐 version / dpi / 预处理 / failure / empty 原因采集（无能力后端允许缺省并声明能力）；
  7. 为 OCR-005 提供 store 序列化 / identity / variant / key 计算接口。
- **兼容性风险**：坐标 / 状态 / 置信度语义理解偏差会传导到所有消费方；上游 `PdfAiDeps` 接口固定，fork 内部需通过可选字段或侧通道传递扩展数据（不破坏 vendor 契约）；schema 升级需严格版本失效。
- **测试方案**：
  - **四来源协议往返**：Renderer / Engine 离线 / 外部 / 系统 CLI 的文本、词 / 行框、旋转、CropBox、置信度来源、状态、版本元数据；
  - 状态语义：completed + low-confidence ≠ failed；failed / empty / partial 缓存策略；页窗截断不写入单页状态；
  - 兼容规则：identity 计算稳定性（字段顺序 / 语言排序 / 几何 hash）；`exactOnly`；schema / coordSpace 版本不匹配拒绝；
  - 现有 OCR 测试与命令输出断言全绿。
- **验收标准**：
  - 四来源往返测试通过；置信度来源与坐标转换可验证；
  - identity 与 variant 字段可稳定计算 / 校验，可通过测试构造 Compatible 命中 / Miss；
  - 现有消费方零改动或仅 Adapter 层改动即通过回归；
  - schema 版本 / 兼容规则文档化。
- **回滚策略**：Adapter 以 feature flag 灰度；保留旧形状生成路径；contract 模块独立，可停止接线不影响现有功能。

### OCR-005 跨入口结果缓存与持久化（⚠️ 修订设计后批准）

- **改造范围**：
  - Engine 侧 Result Store：**L1 内存 LRU + L2 `dataDir/ocr-cache/` 分片 JSON + shard 轻量索引**；
  - 缓存身份：identity + variant；读取 Exact Hit → Compatible Hit → Miss；保留原始来源与质量元数据；
  - 跨入口复用：Renderer 识别写入 → Engine 查询命中；Engine 识别写入 → Renderer 打开命中；
  - 加密 PDF 默认不写 L2；L1 可选且文档关闭清除；
  - 原子写、并发去重 / 单写者、分片、索引一致性 / 重建、配额 / TTL / LRU、损坏清理、单条上限、设置开关；
  - **不改造 Engine 常驻 Worker / 队列**（保持现有每请求 worker_thread；常驻归 OCR-006 评估）；
  - PDF 文本层写回保持独立，不作缓存。
- **现有代码位置**：`src/engine/index.ts`（命令 / `hashOfRef` / lifecycle / `dataDir` 当前未用）、`src/engine/text-client.ts:295`（仅非 OCR `textCache`）、`src/engine/text.ts:553`、`src/editor/App.tsx:1260/2648`、`src/viewer/genoffice/host.ts:360`、`src/engine/resource.ts:158`；参考 `packages/xlsx/src/engine/analysis/cache.ts`。
- **新增 / 修改模块**：建议 `src/engine/ocr/store.ts`（L1 / L2 / 索引 / prune / 锁与恢复）、`src/engine/ocr/cache-key.ts`（或 shared contract 提供 identity / variant / compat 评估纯函数）、内部命令 `pdf.ocrCacheGet/Put/Stats/Clear`（`expose.agent:false`）；`shared/settings.ts` 新增 OCR 缓存设置并同步设置页；Engine Orchestrator（可先并入 `text.ts` / `text-client.ts` 的 OCR 入口）。
- **前置依赖**：OCR-004（协议 / identity / variant / 兼容规则）；建议 OCR-003 后（质量字段稳定）。OCR-002/003/004 验收完成后启动最终验收。
- **实施步骤**：
  1. 实现 identity / variant / cache key / 兼容评估纯函数与单测（含 `compatPolicyVersion`）；实现 fingerprint 获取（复用 `hashOfRef` / `pdf.load` hash，明确大文件策略）；
  2. 实现 L1 LRU（内存上限，deactivate 清空；加密会话关闭清除）；
  3. 实现 L2 shard 布局、原子写、shard 索引、索引重建、配额 / TTL / LRU、单条上限、损坏处理、Windows rename / 残留清理；
  4. 实现 Engine 单写者并发控制 + 同 key in-flight 去重；
  5. Orchestrator：查 Exact / Compatible / Miss → Miss 走现有 OCR 链路 → 写自己的 variant（failed 不写；empty 有原因才写；普通 PDF 才写 L2）；兼容命中不改写来源；
  6. 页面侧：pass 开始前查询需 OCR 页的 Store；命中转 `OcrPageData` 跳过渲染 / Worker；未命中走现有 OCR 后回写；加密文档走 L1 或不缓存；
  7. 助手 / 搜索投影按需读 Store（snapshot 轻量路径不读）；暴露 stats 日志（不含正文 / 密码）；
  8. 设置开关 / 配额 / 加密策略与 UI 设置项。
- **兼容性风险**：兼容误命中（identity / 质量规则不严）导致低质量结果覆盖新结果 → 严格 identity + 质量要求 + `exactOnly`；大文件 hash 成本；Windows 文件替换 / 并发写；索引与数据不一致；加密数据边界；页面与 Engine 同时识别同页的去重；缓存格式升级。
- **测试方案（必须项）**：
  - **核心验收测试**：Renderer 先识别 → 关闭页面 → 助手查询同一 PDF → **Compatible Hit 且不重新执行 OCR**；
  - 反向：Engine 先识别 → 页面打开自动 / 手动 OCR 查询 → 命中且跳过渲染 + Worker 识别；
  - Exact / Compatible / Miss 三路：同配置 Exact；不同 backend / DPI / 预处理但质量满足 Compatible、来源保留；`exactOnly` 强制 Miss；语言不同 / geometry 不同 / schema 或 coordSpace 版本不同 Miss；质量不满足要求 Miss；
  - 内容变化：同路径修改 PDF 后必定 Miss；同内容移动路径可命中（hash）；
  - 模型 / 引擎版本升级后旧 variant 不被当作 Exact；按规则 Compatible 或 Miss；
  - 失败 / 空结果：failed 不写 L2 不命中；empty 带原因可缓存；low-confidence 可命中但带标记；
  - 工程：缓存损坏 / 半写 / 索引丢失 / 索引与数据不一致重建 / 配额 LRU / TTL / 单条超限 / 磁盘写失败 / 并发同 key 写入 / 进程重启 L2 命中 / Windows rename 与残留 / `deactivate` 清 L1 不影响 L2；
  - 安全：**加密 PDF 默认不产生 L2 明文文件**；L1 在文档关闭 / 页面卸载后清除；日志 / 文件名 / 索引无密码；
  - 开关关闭时恢复旧行为；删除缓存目录功能正常。
- **验收标准**：
  - 上述核心跨入口场景（尤其 Renderer → 关闭 → 助手）不触发 OCR 引擎；
  - Compatible 命中保留真实来源 / 配置 / 质量；误用率为 0（按测试矩阵）；
  - 缓存目录损坏 / 清空 / 磁盘失败自动回退；内存 / 磁盘配额受控；加密 PDF 默认不落盘明文；
  - 索引与并发写入验收通过；现有 187+ 测试全绿。
- **回滚策略**：设置 `ocr.cache.enabled=false` 关闭读写回退旧行为；L2 目录纯派生数据可整体删除；内部命令 / store 模块保留不启用。

### OCR-006 全文 OCR、常驻 Worker 评估、任务调度与断点恢复（⏸ 暂缓）

- **启动条件**：OCR-002 / 003 / 004 / 005 验收完成后启动；先做测量评审，再决定是否实现常驻 Worker。
- **改造范围**：
  - Engine 后台 OCR Job：创建 / 排队 / 运行 / 暂停 / 取消 / 失败 / 完成；页级进度；
  - 常驻 OCR worker_thread / session 跨请求复用评估与（若确认值得）实施：空闲回收、崩溃重建、请求队列、`deactivate` 清理；
  - 单次请求预算与后台任务多维总预算分离；交互优先队列；后台并发首期固定 1；
  - 任务 / 结果 / 文档生命周期解耦（§6.3）；Job manifest 落 `dataDir/ocr-jobs/` 支持断点恢复；结果逐页写入 Store；
  - 可选：Renderer 进度 UI / 搜索索引集成（需评审 UX，不默认静默全量跑 500 页）。
- **现有代码位置**：`src/engine/text-client.ts:54`、`src/engine/text.ts:553`、`src/engine/index.ts`、`src/editor/ocr-layer.tsx:199/224`、`src/editor/App.tsx:2648/11665`、`src/engine/resource.ts:158`。
- **新增 / 修改模块**：建议 `src/engine/ocr/job.ts` / `worker.ts`；Job 类命令（内部 / 助手，命令面待评审）；manifest 存储；UI 进度 / 继续入口；普通 text.js 任务保持不回归。
- **前置依赖**：OCR-002、OCR-003、OCR-004、OCR-005。
- **实施步骤**：
  1. 测量缓存未命中请求占比与初始化成本，评审是否引入常驻 OCR worker（若不值得则跳过长生命周期改造，仅做 Job 调度）；
  2. 若引入常驻 worker：实现请求队列、单页超时 / 取消 / 崩溃重建、空闲退出、deactivate 清理；
  3. 实现 Job 状态机与 manifest（指纹 / 配置版本 / 页进度 / 失败原因 / 多维预算消耗）；
  4. 任务执行：Store 命中跳过 → 分类（`ocr` vs `forceOcr` 规则）→ 识别 → 写 Store → 原子更新 manifest；
  5. 优先级 / 并发：交互请求插队；后台并发 1；预算超限暂停 / 失败可诊断；
  6. 续跑：重启校验指纹与版本，跳过已完成且缓存有效页，仅重试未完成 / 失败页；文档变化标记 stale；
  7. 可选搜索索引 / `resources.read` 合并 Store OCR 页；UI 入口与进度；
  8. 100～500 页合成扫描件压测 + 失败注入（取消、单页超时、worker 崩溃、磁盘写失败、进程重启模拟）。
- **兼容性风险**：常驻 worker 内存上限与回收；后台任务资源占用；manifest / Store 版本迁移；命令面新增需保持既有 `pdf.read` 预算；页面 40 页保护不能变相失效。
- **测试方案**：
  - 单元：Job 状态机 / 预算 / 优先级 / 去重 / manifest 原子写与恢复；
  - 集成：100～500 页任务完成 / 暂停 / 取消 / 崩溃 / 重启恢复 / 文档变化 stale / 交互任务插队；后台任务期间交互命令仍满足 20 页预算与超时；内存受控；
  - 独立性：Job 取消不删除已完成结果；Job 失败不影响成功页缓存；文档关闭不删除持久结果；Worker 崩溃从最后提交页恢复；
  - 失败注入：单页超时 / 引擎异常 / 写缓存失败 / 进程异常退出。
- **验收标准**：
  - 100～500 页任务在配置预算（页数 / 总时长 / 单页超时 / 缓存写入 / 内存）内完成，内存有界，进度可观测；
  - 暂停 / 取消 / 崩溃 / 重启后恢复只重做未完成页；文档变化使旧 Job stale；
  - 交互 `pdf.read` / 页面手动 OCR 不被后台任务阻塞或拖垮；
  - 既有 40 / 20 页预算与行为回归通过；结果全部进入 Store 可跨入口复用。
- **回滚策略**：后台 Job 与常驻 worker 通过 feature flag / 设置关闭，回退现有每请求 worker_thread 与 40 / 20 页限制；manifest 目录可删除；Store 独立，关闭 Job 不影响单页 OCR / 缓存。

### OCR-007 CJK、表格及 DPI 自适应优化（⏸ 暂缓）

- **启动条件**：OCR-004 协议与质量基线稳定后，且 OCR-002 / 003 验收完成；不与底层架构重构同时推进。
- **改造范围**：
  - DPI / 渲染尺度自适应（按页面物理尺寸、文本密度、语言、历史质量选择；当前页面 ~2048px、离线 2.5×、系统 216dpi 固定）；
  - CJK 分词 / 空格 / 标点 / 竖排等后处理一致性（页面 `noSpaceEdge`/`realSpace`、引擎 `wordSeparator`、search 索引规则统一）；
  - 表格识别与版面重建增强（`blocks/tables`、`layoutOfTables` 与 OCR 行框结合）；
  - 可选图像预处理（灰阶 / 二值化 / 去噪 / 去边框）与质量指标采集；
  - 引擎 / 模型版本升级策略与质量基准。
- **现有代码位置**：`src/shared/ocr-text.ts`、`src/editor/ocr-layer.tsx`、`src/engine/ocr/offline.ts:35`、`src/engine/ocr/policy.ts`、`src/shared/layout/*`、`src/viewer/ocr.ts:6-8`、`src/editor/ocr-layer.tsx:174`。
- **新增 / 修改模块**：DPI 选择器（共享或各 adapter）；CJK 文本拼接共享模块；表格后处理与质量指标；扩充 fixtures（中英混排、表格、竖排、多栏、低分辨率、模糊）；设置项；`render` / `quality` 元数据与缓存 key 接入（依赖 OCR-004）。
- **前置依赖**：OCR-001、OCR-004；建议 OCR-003 后实施。
- **实施步骤**：建立质量基准与指标（字符错误率 / 字段 / 表格 / 置信度 / 耗时）→ 抽取共享 CJK 拼接规则 → DPI / 尺度自适应（默认保持旧行为，灰度）→ 表格 / 版面增强 → 预处理实验 → 质量 / 性能回归与文档更新。
- **兼容性风险**：识别结果变化影响既有搜索 / 字段验收；缓存 key 必须引用新 render 配置；CJK 规则影响索引 / locator；表格策略可能影响 `pdf.convert`。全部灰度与基准对比。
- **测试方案**：中英混排 / 表格 / 竖排 / 多栏 / 低分辨率 / 模糊文档质量基准；fixture 回归；DPI 变化缓存 Miss；旋转 / CropBox 保持；100 页性能基准不退化。
- **验收标准**：评审确认的指标改善或无回归；DPI / 预处理进入 `render` 与缓存身份 / variant；CJK 搜索文本一致；表格输出验证通过；现有测试全绿。
- **回滚策略**：DPI / 预处理 / 表格 / CJK 规则均为设置项或 `policyVersion` 开关，默认可回旧行为；配置变化天然使旧缓存不兼容。

---

## 8. 工单依赖与推荐实施顺序（增加冻结节点）

```text
OCR-001（✅ 基线文档 + 本轮设计修订）
   │
   ├─► 冻结 OCR-004 协议接口边界 ──┬─► OCR-004 实施（协议 + 四来源 Adapter）
   │                               └─► OCR-002（pass-scoped Session，可并行）
   │
   ├─► OCR-003（统一分类 / 门控 / forceOcr；依赖 001，读 004 字段；灰度）
   │        │
   └────────┴─► OCR-005（Result Store + Exact/Compatible/Miss + 加密策略 + 索引并发）
                     │
                     │   ★ 验收门：002 / 003 / 004 / 005 全部验收通过
                     ▼
                 OCR-006（后台任务 / 断点恢复；先测量再决定常驻 Worker）
                     │
                     ▼
                 OCR-007（CJK / 表格 / DPI 自适应，质量基准稳定后）
```

推荐顺序与冻结节点：

1. **先冻结接口边界（OCR-004 协议 + OCR-002 Session 输入输出）**，再并行开发 OCR-004 与 OCR-002；OCR-002 不直接依赖仍在变化的协议字段；
2. **OCR-002** 立即实施并完成浏览器实测（40 页自动、100 页手动、Stop、setup 失败）；
3. **OCR-004** 完成协议与四来源 Adapter，不急于迁移所有消费方；
4. **OCR-003** 在 OCR-004 字段基础上统一分类 / 门控 / `forceOcr`，低置信度策略灰度；
5. **OCR-005** 实现 Result Store（含跨引擎 Compatible Hit / 加密默认不落 L2 / 分片索引并发），完成核心验收场景；
6. **验收门通过后** 再启动 OCR-006（备份测量常驻 Worker 必要性）；
7. **OCR-007** 最后做质量优化。

> 明确反对：先实现缓存系统，最后才发现两套 OCR 引擎结果无法按缓存键互相复用；因此缓存身份与兼容规则必须在 OCR-004 冻结、OCR-005 实现前评审通过。

---

## 9. 验收指标与测试矩阵（修订稿）

| 工单 | 必须增加的验收项 |
| --- | --- |
| OCR-004 | Renderer / Engine / 外部 / 系统四种来源的协议往返测试；置信度来源（engine / derived / unavailable）与坐标转换测试；状态语义（completed + low-confidence ≠ failed；failed / empty / partial）；identity / variant / exactOnly / 版本不匹配 |
| OCR-002 | **真实浏览器实测** 40 页自动识别、100 页手动识别；Stop 后当前页及时终止（渲染 + Worker）；初始化失败不逐页重试；pass 结束 / 关闭 / 异常无 Worker、监听器、定时器残留；现有夹具行为不变 |
| OCR-003 | 原生文本页 / 扫描页 / 混合页 / 空白页 / 低置信度页分类矩阵；`ocr:true` 不强制识别文本页，`forceOcr:true` 强制；旧版与新版结果对比；离线门控 / 外部文本层保护 / CropBox 坐标回归 |
| OCR-005 | **Renderer 先识别 → 关闭页面 → 助手查询同一 PDF 不允许重新执行 OCR**；Engine 先识别 → Renderer 命中；Exact / Compatible / Miss 三路；修改 PDF 后必定 Miss；模型 / 引擎升级后按规则 Miss / Compatible 且保留来源；failed 不缓存 / empty 带原因缓存 / low-confidence 带标记复用；缓存损坏、磁盘写入失败、配额清理、并发写入、索引重建、Windows rename / 残留、进程重启；**加密 PDF 默认不落 L2**；兼容命中不改写原始来源；关闭缓存开关恢复旧行为 |
| OCR-006 | 任务暂停 / 取消 / 崩溃 / 重启恢复 / 文档变化 stale / 交互任务插队；Job 取消 / 失败不删除已完成结果；文档关闭不删除持久结果；Worker 崩溃从最后提交页恢复；多维预算（页数 / 总时长 / 单页超时 / 缓存写入 / 内存 / 优先级）；100～500 页压测 |
| OCR-007 | 中英混排、表格、竖排、多栏、低分辨率和模糊文档的质量基准；DPI / 预处理变化缓存 Miss；性能不退化 |

其它基线要求：

- 现有 187 tests 全绿作为每个工单的回归门槛；
- 现有 OCR 夹具（`ocr-acceptance.pdf` / `ocr-blurred-acceptance.pdf`）文本、locator、`field.status` 不回归；
- 性能指标补充真实 Chromium / 插件页实测，不单独依赖 Node 微基准；
- 100～500 页文档端到端验证在 OCR-005 / OCR-006 阶段补齐。

---

## 10. 开放问题（修订后）

已在本稿决定、不再开放：

- OCR-002 会话范围：**首期 pass-scoped**；文档级会话后续另行评估；
- 缓存身份：**identity + variant 两层**；读取 Exact / Compatible / Miss；不忽略来源 / 质量；
- 加密 PDF：**默认不写 L2**；L1 会话可选、关闭清除；持久缓存需后续安全评审与授权；
- `ocr` 与 `forceOcr`：**分离**；保持现有 `ocr:true` 默认语义；
- Engine 常驻 Worker：**不捆绑 OCR-005**，OCR-006 实测后决定；
- L2 存储：**分片 JSON + shard 索引 + 原子写 + Engine 单写者**；SQLite 延后；
- Stop：**取消当前页 + 销毁 Worker**，下次 pass 重建。

仍需评审 / 后续确定：

1. **兼容规则细节**：`compatPolicyVersion: v1` 的质量门槛、是否允许某些 backend 组合、语言集合精确匹配是否可放宽为超集、多 variant 选择打分规则；
2. **质量要求默认值**：普通阅读 / 搜索 / 字段提取各自接受 low-confidence / needsReview 的默认策略；
3. **缓存默认开关与配额**：L2 默认开启还是灰度；`maxBytes` / TTL / 单条上限默认值；缓存统计是否暴露到设置页；
4. **门控灰度**：低置信度保留 + `needsReview` 替代 `ocr-rejected` 清空的切换版本与兼容期；
5. **OCR-003 混合页策略**：首期是否只做整页规则 + `forceOcr`，混合页区域 OCR / 图像占比判定是否进 OCR-007；
6. **Job 命令面 / UX**：全文任务由助手 / 页面 / 设置触发；默认 `maxPages`、`maxRuntimeMs` 等；页面关闭后是否继续（依赖宿主生命周期）；搜索索引自动合并范围；
7. **常驻 Worker 启动门槛**：OCR-006 用哪些指标判定值得引入（缓存未命中占比、初始化占比、任务时长）；
8. **旧代码处置**：`recognizePages` 抽取后保留薄适配 / 删除；`shared/edit/ocr-bake.ts` / `ocrTexts` / 旧 viewer OCR 组件在确认测试与类型契约后的清理时点（不混入性能工单）；
9. **引擎版本采集**：外部协议是否扩展可选 `engineVersion` / `modelVersion` / `render` 字段；旧外部命令兼容策略；
10. **是否最终合并执行引擎**：明确暂缓；仅当后续出现明确维护成本 / 质量收益证据时再评估。

---

## 11. 本轮不实施清单

- 不修改任何生产代码（`src/**`、`scripts/**`、`tests/**` 均不改）；
- 不删除历史模块；
- 不新增依赖（不引入 SQLite / 新 OCR 库 / 新测试框架）；
- 不改变 OCR 行为、阈值、命令契约与缓存（当前没有缓存）；
- 不把 Python Adapter 改造为发布主链路；
- 不强行合并 Renderer 与 Engine 执行引擎；
- 不提交 Git。

等待评审确认本修订稿后，先冻结 OCR-004 协议与 OCR-002 Session 接口边界，再按 §8 顺序进入实现。
