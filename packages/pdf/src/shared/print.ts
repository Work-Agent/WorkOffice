// ─── 打印参数与版式（纯函数，供页面与测试共用） ──────────────────────
//
// 一期是页面栅格打印：150–200 DPI，总像素预算 150M，逐页渲染、canvas 即用即弃。
// 原文件向量打印需要宿主提供 print-to-pdf / print-file，列为上游缺口（工单 H7）。
//
// 这里只做「页面设置」的几何：纸张 / 方向 / 缩放 / 逆序 / 灰度，以及
// 手动双面的奇偶页拆分。版式单位是 PDF point（原点左下、y 向上），
// 落盘到 CSS 时乘 PT_TO_MM 换成毫米。小册子 / 海报 / 多页合一属上游
// `print-layout.ts` 的范围（含 main 侧拼版），本地不做。

export const BASE_DPI = 150
export const TARGET_DPI = 200
export const MAX_PRINT_PIXELS = 150_000_000
export const PRINT_DIALOG_TIMEOUT_MS = 300_000

/** PDF point → 毫米（CSS 打印单位）。 */
export const PT_TO_MM = 25.4 / 72

export interface PaperBox {
  readonly width: number
  readonly height: number
}

export type PrintPaperId = 'document' | 'A4' | 'A3' | 'A5' | 'B5' | 'Letter' | 'Legal'

/** 纸张尺寸（竖版，point）。`document` 表示每页用页面自身尺寸。 */
export const PRINT_PAPERS: ReadonlyArray<{ id: PrintPaperId; label: string; box: PaperBox }> = [
  { id: 'document', label: '', box: { width: 0, height: 0 } },
  { id: 'A4', label: 'A4', box: { width: 595.28, height: 841.89 } },
  { id: 'A3', label: 'A3', box: { width: 841.89, height: 1190.55 } },
  { id: 'A5', label: 'A5', box: { width: 419.53, height: 595.28 } },
  { id: 'B5', label: 'B5', box: { width: 498.9, height: 708.66 } },
  { id: 'Letter', label: 'Letter', box: { width: 612, height: 792 } },
  { id: 'Legal', label: 'Legal', box: { width: 612, height: 1008 } },
]

export type PrintOrientation = 'auto' | 'portrait' | 'landscape'
export type PrintSizing = 'fit' | 'actual' | 'shrink' | 'custom'
export type PageParity = 'all' | 'odd' | 'even'
export type PrintLayoutMode = 'single' | 'nup'
export type PrintPerSheet = 2 | 4

export interface PrintSetup {
  paper: PrintPaperId
  orientation: PrintOrientation
  sizing: PrintSizing
  /** 自定义缩放百分比（sizing = 'custom' 时生效） */
  scale: number
  reverse: boolean
  grayscale: boolean
  /** 单页 / 多页合一 */
  layout: PrintLayoutMode
  /** layout='nup' 时每张纸的页数 */
  perSheet: PrintPerSheet
}

export const DEFAULT_PRINT_SETUP: PrintSetup = {
  paper: 'document',
  orientation: 'auto',
  sizing: 'fit',
  scale: 100,
  reverse: false,
  grayscale: false,
  layout: 'single',
  perSheet: 2,
}

/** 选中页面积（scale=1 的 PDF point²）→ 打印栅格 scale。 */
export function printScaleForAreas(areas: number[]): number {
  const target = TARGET_DPI / 72
  const total = areas.reduce((sum, area) => sum + (Number.isFinite(area) && area > 0 ? area : 0), 0)
  if (!(total > 0) || !Number.isFinite(total)) return target
  const atTarget = total * target * target
  if (!Number.isFinite(atTarget) || atTarget <= 0) return target
  if (atTarget <= MAX_PRINT_PIXELS) return target
  return Math.max(BASE_DPI / 72, target * Math.sqrt(MAX_PRINT_PIXELS / atTarget))
}

/** 空页列表（或全部越界）必须拒绝，否则会打印一份空白文档。 */
export function normalizePrintPages(pages: number[] | undefined, numPages: number): number[] {
  if (!pages || pages.length === 0) {
    return Array.from({ length: numPages }, (_value, index) => index + 1)
  }
  const targets = [...new Set(pages)]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= numPages)
    .sort((a, b) => a - b)
  if (targets.length === 0) {
    throw new Error(`没有可打印的页码（文档共 ${numPages} 页）`)
  }
  return targets
}

/**
 * 打印范围文本 → 1-based 页码（升序去重）。
 * 支持 `1,3,5-8`、`1 3 5-8`、`1-3、5`；越界页码裁到 `1..numPages`，
 * 解析不出任何页码时返回 null（由对话框提示，不静默打印全文）。
 */
export function parsePageRanges(input: string, numPages: number): number[] | null {
  const text = input.trim()
  if (!text || numPages <= 0) return null
  const out = new Set<number>()
  for (const raw of text.split(/[,，、;；\s]+/)) {
    const token = raw.trim()
    if (!token) continue
    const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token)
    if (range) {
      const a = Number(range[1])
      const b = Number(range[2])
      if (!Number.isInteger(a) || !Number.isInteger(b)) continue
      const from = Math.min(a, b)
      const to = Math.max(a, b)
      for (let n = from; n <= to; n += 1) {
        if (n >= 1 && n <= numPages) out.add(n)
      }
      continue
    }
    const single = /^\d+$/.exec(token)
    if (!single) continue
    const n = Number(token)
    if (n >= 1 && n <= numPages) out.add(n)
  }
  if (out.size === 0) return null
  return [...out].sort((a, b) => a - b)
}

/** 奇数页 / 偶数页子集（手动双面：先奇数面、翻面后偶数面）。 */
export function filterPageParity(pages: readonly number[], parity: PageParity): number[] {
  if (parity === 'all') return [...pages]
  return pages.filter((n) => n % 2 === (parity === 'odd' ? 1 : 0))
}

function portrait(box: PaperBox): PaperBox {
  return box.width <= box.height ? box : { width: box.height, height: box.width }
}

function oriented(box: PaperBox, landscape: boolean): PaperBox {
  const p = portrait(box)
  return landscape ? { width: p.height, height: p.width } : p
}

function paperBoxOf(id: PrintPaperId): PaperBox | null {
  const hit = PRINT_PAPERS.find((paper) => paper.id === id)
  return hit && hit.box.width > 0 ? hit.box : null
}

/** 一页在设置下的实际纸张（document = 页面自身尺寸）。 */
export function paperForPage(page: PaperBox, setup: PrintSetup): PaperBox {
  if (setup.paper === 'document') {
    const landscape =
      setup.orientation === 'auto' ? page.width > page.height : setup.orientation === 'landscape'
    return setup.orientation === 'auto' ? page : oriented(page, landscape)
  }
  const base = paperBoxOf(setup.paper) ?? page
  const landscape =
    setup.orientation === 'auto' ? page.width > page.height : setup.orientation === 'landscape'
  return oriented(base, landscape)
}

/** 一页在给定纸张盒里的缩放倍率（1 = 实际大小）。 */
export function sizingScale(page: PaperBox, sheet: PaperBox, setup: PrintSetup): number {
  const fit = Math.min(sheet.width / Math.max(1, page.width), sheet.height / Math.max(1, page.height))
  if (setup.sizing === 'fit') return fit
  if (setup.sizing === 'actual') return 1
  if (setup.sizing === 'shrink') return Math.min(1, fit)
  const percent = Number.isFinite(setup.scale) ? Math.min(1000, Math.max(1, setup.scale)) : 100
  return percent / 100
}

/** 一张纸上的内容：页面索引（0-based，指向传入的 pages 数组）与摆放。 */
export interface SheetItem {
  page: number
  x: number
  y: number
  scale: number
}

export interface PlannedSheet {
  width: number
  height: number
  items: SheetItem[]
}

/**
 * 多页合一：每张纸 2 / 4 页，按行优先排；纸张取显式纸张或所选页最大尺寸。
 * 每页按单元格 contain 缩放并居中；reverse 反转纸张顺序。
 */
function planNupSheets(pages: readonly PaperBox[], setup: PrintSetup): PlannedSheet[] {
  if (pages.length === 0) return []
  const per = setup.perSheet === 4 ? 4 : 2
  const explicit = setup.paper === 'document' ? null : paperBoxOf(setup.paper)
  let sheet: PaperBox
  if (explicit) {
    sheet = oriented(explicit, setup.orientation === 'landscape')
  } else {
    const width = Math.max(...pages.map((page) => page.width))
    const height = Math.max(...pages.map((page) => page.height))
    const landscape =
      setup.orientation === 'landscape' ||
      (setup.orientation === 'auto' && width > height)
    sheet = oriented({ width, height }, landscape)
  }
  const columns = 2
  const rows = per === 4 ? 2 : 1
  const margin = Math.min(18, sheet.width * 0.03, sheet.height * 0.03)
  const cellWidth = Math.max(1, (sheet.width - margin * (columns + 1)) / columns)
  const cellHeight = Math.max(1, (sheet.height - margin * (rows + 1)) / rows)
  const sheets: PlannedSheet[] = []
  for (let start = 0; start < pages.length; start += per) {
    const items: SheetItem[] = []
    for (let offset = 0; offset < per && start + offset < pages.length; offset += 1) {
      const pageIndex = start + offset
      const page = pages[pageIndex]!
      const row = Math.floor(offset / columns)
      const column = offset % columns
      const fit = Math.min(cellWidth / Math.max(1, page.width), cellHeight / Math.max(1, page.height))
      const scale = Math.min(fit, sizingScale(page, { width: cellWidth, height: cellHeight }, setup))
      const x = margin + column * (cellWidth + margin) + (cellWidth - page.width * scale) / 2
      const y =
        sheet.height -
        margin -
        row * (cellHeight + margin) -
        cellHeight +
        (cellHeight - page.height * scale) / 2
      items.push({ page: pageIndex, x, y, scale })
    }
    sheets.push({ width: sheet.width, height: sheet.height, items })
  }
  return setup.reverse ? sheets.reverse() : sheets
}

/** 每页一张纸的版式；纸张盒以左下角为原点，页面居中。 */
export function planSheets(pages: readonly PaperBox[], setup: PrintSetup): PlannedSheet[] {
  if (setup.layout === 'nup') return planNupSheets(pages, setup)
  const sheets = pages.map((page, index) => {
    const sheet = paperForPage(page, setup)
    const scale = sizingScale(page, sheet, setup)
    const width = page.width * scale
    const height = page.height * scale
    return {
      width: sheet.width,
      height: sheet.height,
      items: [
        {
          page: index,
          x: (sheet.width - width) / 2,
          y: (sheet.height - height) / 2,
          scale,
        },
      ],
    }
  })
  return setup.reverse ? sheets.reverse() : sheets
}

/** 预览用：一张纸上页面相对纸张的百分比矩形（左上原点，y 向下）。 */
export function sheetItemRect(
  sheet: PlannedSheet,
  item: SheetItem,
  page: PaperBox,
): { left: number; top: number; width: number; height: number } {
  const width = page.width * item.scale
  const height = page.height * item.scale
  return {
    left: (item.x / Math.max(1, sheet.width)) * 100,
    top: ((sheet.height - item.y - height) / Math.max(1, sheet.height)) * 100,
    width: (width / Math.max(1, sheet.width)) * 100,
    height: (height / Math.max(1, sheet.height)) * 100,
  }
}

/** 版式里实际会印到的页数（用于「共 n 张」提示）。 */
export function sheetCountOf(pages: readonly PaperBox[], setup: PrintSetup): number {
  return planSheets(pages, setup).filter((sheet) => sheet.items.length > 0).length
}
