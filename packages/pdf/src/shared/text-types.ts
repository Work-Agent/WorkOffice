// ─── pdf.read / 版面重建的共享类型 ──────────────────────────────────
//
// bbox 一律是「未旋转、未平移的用户空间」[x1, y1, x2, y2]，单位 pt，y 向上；
// 已包含 CropBox 原点偏移与 /UserUnit。locator 扩展 `pdf:page:N@x1,y1,x2,y2`。

export type Rect = [number, number, number, number]

export type BlockType =
  | 'heading'
  | 'para'
  | 'list'
  | 'table'
  | 'figure'
  | 'header'
  | 'footer'

export interface BlockLine {
  text: string
  bbox: Rect
}

export interface Block {
  type: BlockType
  text: string
  bbox: Rect
  /** heading level (1 = largest) */
  level?: number
  lines?: BlockLine[]
}

export interface PageLayout {
  page: number
  width: number
  height: number
  columns: number
  blocks: Block[]
  source: 'text-layer' | 'ocr'
  confidence?: number
  warnings?: string[]
}

export interface ExtractResult {
  pageCount: number
  pages: PageLayout[]
  /** number of pages actually produced in this request */
  scanned: number
  /** number of pages covered after page/fromPage/limit */
  total: number
  complete: boolean
  nextCursor?: string
  reason?: 'page-cap' | 'limit' | 'ocr-pending'
}

export type BBoxQuality = 'item' | 'approx' | null

export type IdentifierField =
  | { status: 'recognized'; value: string }
  | { status: 'unrecognized'; message: '未能识别，需人工核对' }

export interface FindHit {
  page: number
  bbox: Rect | null
  bboxQuality: BBoxQuality
  rects: Rect[]
  locator: string
  before: string
  after: string
  match: string
  source: 'text-layer' | 'ocr'
  confidence?: number
  field?: IdentifierField
}

/** PDF.js TextItem 的最小形状（只取版面需要的字段）。 */
export interface RawTextItem {
  str?: string
  transform?: number[]
  width?: number
  height?: number
  hasEOL?: boolean
  fontName?: string
  dir?: string
}

export const MAX_SCAN_PAGES = 2000
export const MAX_INDEX_CHARS = 4_000_000
