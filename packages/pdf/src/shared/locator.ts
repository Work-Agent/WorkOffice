import type { Rect } from './text-types'

const MAX_RECTS = 32

export function searchLocator(page: number, rects: readonly Rect[]): string {
  const base = 'pdf:page:' + page
  if (!rects.length) return base
  const encoded = rects.slice(0, MAX_RECTS).map((rect) =>
    rect.map((value) => Number(value.toFixed(2))).join(','),
  )
  return base + '@' + encoded.join(';')
}

export function searchTarget(locator: string): { page: number; rects: Rect[] } | null {
  const target = /^pdf:page:(\d+)(?:@(.+))?$/i.exec(locator)
  if (!target) return null
  const page = Number(target[1])
  if (!Number.isSafeInteger(page) || page < 1) return null
  const rects: Rect[] = []
  if (target[2]) {
    for (const raw of target[2].split(';', MAX_RECTS)) {
      const coords = raw.split(',')
      if (coords.length !== 4 || coords.some((value) => !/^-?\d+(?:\.\d+)?$/.test(value))) continue
      const rect = coords.map(Number) as Rect
      if (rect.every(Number.isFinite) && rect[2] > rect[0] && rect[3] > rect[1]) rects.push(rect)
    }
  }
  return { page, rects }
}
