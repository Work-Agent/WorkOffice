// ─── Bates 编号：批量盖章（前缀 + 起始号 + 位数） ───────────────────

import type { Rgb } from './annotations'

export type BatesPosition =
  | 'bottom-right'
  | 'bottom-center'
  | 'bottom-left'
  | 'top-right'
  | 'top-center'
  | 'top-left'

export interface BatesOptions {
  prefix: string
  start: number
  digits: number
  /** 只给这些页盖章；空 = 全部页。 */
  pages?: number[]
  position: BatesPosition
  margin: number
  fontSize: number
  color: Rgb
}

export const DEFAULT_BATES: BatesOptions = {
  prefix: 'WS-',
  start: 1,
  digits: 6,
  position: 'bottom-right',
  margin: 24,
  fontSize: 9,
  color: [0.15, 0.15, 0.15],
}

export function batesLabel(options: BatesOptions, index: number): string {
  const number = options.start + index
  const value = String(Math.max(0, Math.trunc(number))).padStart(
    Math.max(1, Math.min(12, Math.trunc(options.digits))),
    '0',
  )
  return `${options.prefix}${value}`
}

/**
 * 标签在页面的落点（PDF user space 基线）。
 *
 * `width` / `height` 是页面显示尺寸；`baseline` 是字体基线偏移。
 */
export function batesAnchor(
  options: BatesOptions,
  page: { width: number; height: number },
  textWidth: number,
  baseline: number,
): { x: number; y: number; align: 'left' | 'center' | 'right' } {
  const margin = Math.max(0, options.margin)
  const [vertical, horizontal] = options.position.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right']
  const y = vertical === 'bottom' ? margin + baseline : page.height - margin - baseline
  if (horizontal === 'left') return { x: margin, y, align: 'left' }
  if (horizontal === 'right') return { x: page.width - margin, y, align: 'right' }
  return { x: page.width / 2, y, align: 'center' }
}

export function pageSelection(options: BatesOptions, total: number): number[] {
  const pages = (options.pages ?? []).filter(
    (page) => Number.isInteger(page) && page >= 1 && page <= total,
  )
  return pages.length > 0 ? [...new Set(pages)].sort((a, b) => a - b) : Array.from({ length: total }, (_v, i) => i + 1)
}
