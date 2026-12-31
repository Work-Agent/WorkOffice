// ─── OCR 引擎接口 ────────────────────────────────────────────────────
//
// 外部 OCR 与系统命令适配器使用行级框。随包的离线引擎直接生成词级 PDF 坐标。
//
// 外部命令协议：
//   stdin  : { pdfPath, page, widthPt, heightPt, langs, ...(password?) }
//   stdout : { engine?, version?, modelVersion?, render?, lines:[{ text, confidence?, box:[x,y,w,h] }], paperShare? }
//   box     : 归一化 0–1，左下原点；box = [x, y, width, height]
//   退出码  : 0 = 成功；非 0 / 超时 = 该页 ocr-failed
//
// 密码只走 stdin，不进 argv / 日志；tesseract 路径的 PDF 密码会进光栅化器
// argv（系统工具唯一方式），文档中明确标为已知限制。

import type { OcrRenderMeta } from '../../shared/ocr-contract'

export interface OcrBox {
  text: string
  /** 0–1; absent = engine has no confidence (gates fall back to paperShare) */
  confidence?: number
  /** normalized [x, y, width, height], origin bottom-left */
  box: [number, number, number, number]
}

export interface OcrPageResult {
  engine: string
  /** Optional engine version reported by a backend. */
  version?: string
  /** Optional model version reported by an external backend. */
  modelVersion?: string
  /** Optional render metadata reported by an external backend. */
  render?: OcrRenderMeta
  lines: OcrBox[]
  /** ink/paper share 0–1, when the engine reports it */
  paperShare?: number
}

export interface OcrPageInput {
  pdfPath: string
  page: number
  widthPt: number
  heightPt: number
  /** Optional PDF.js page view box [x1,y1,x2,y2] for crop-origin conversion. */
  pageView?: [number, number, number, number]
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
