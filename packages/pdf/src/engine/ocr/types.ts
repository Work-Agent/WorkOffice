// ─── OCR 引擎接口 ────────────────────────────────────────────────────
//
// OCR 不随插件 zip 分发：模型 / native helper 体积大且按平台分叉。
// 运行时按顺序解析：
//   1. 外部命令 WORKSTUDIO_PDF_OCR_CMD（自定义 PaddleOCR / 云 OCR 适配器）
//   2. 系统 tesseract + 系统 PDF 光栅化器（pdftoppm / mutool / gs）
//   3. 都没有 → compact(null)，pdf.read 回 pdf.ocr-unavailable
//
// 外部命令协议：
//   stdin  : { pdfPath, page, widthPt, heightPt, langs, ...(password?) }
//   stdout : { engine?, lines:[{ text, confidence?, box:[x,y,w,h] }], paperShare? }
//   box     : 归一化 0–1，左下原点；box = [x, y, width, height]
//   退出码  : 0 = 成功；非 0 / 超时 = 该页 ocr-failed
//
// 密码只走 stdin，不进 argv / 日志；tesseract 路径的 PDF 密码会进光栅化器
// argv（系统工具唯一方式），文档中明确标为已知限制。

export interface OcrBox {
  text: string
  /** 0–1; absent = engine has no confidence (gates fall back to paperShare) */
  confidence?: number
  /** normalized [x, y, width, height], origin bottom-left */
  box: [number, number, number, number]
}

export interface OcrPageResult {
  engine: string
  lines: OcrBox[]
  /** ink/paper share 0–1, when the engine reports it */
  paperShare?: number
}

export interface OcrPageInput {
  pdfPath: string
  page: number
  widthPt: number
  heightPt: number
  langs: string[]
  password?: string
}

export interface OcrEngine {
  id: string
  recognize(input: OcrPageInput): Promise<OcrPageResult | null>
}

export interface OcrAvailability {
  available: boolean
  engine: string | null
  /** human-readable reason when unavailable */
  reason?: string
}
