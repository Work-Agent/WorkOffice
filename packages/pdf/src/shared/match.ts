import { literalSearchRanges, wholeWordAt } from '../../../../shared/search'
import type { Rect } from './text-types'
import type { PageEntry } from './vendor'

export function* searchPage(
  entry: PageEntry,
  needle: string,
  matchCase: boolean,
  wholeWord: boolean,
): Generator<{ start: number; end: number; rects: Rect[] }> {
  for (const range of literalSearchRanges(entry.text, needle, matchCase)) {
    if (wholeWord && !wholeWordAt(entry.text, range.start, range.end)) continue
    yield { ...range, rects: matchRects(entry, range.start, range.end) }
  }
}

export function matchRects(entry: PageEntry, start: number, end: number): Rect[] {
  const rects: Rect[] = []
  // Text items are in original text order. Skip the prefix without rescanning it for each hit.
  let left = 0
  let right = entry.items.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (entry.items[middle]!.end <= start) left = middle + 1
    else right = middle
  }
  for (let i = left; i < entry.items.length; i++) {
    const item = entry.items[i]!
    if (item.start >= end) break
    if (item.wholeBox) {
      rects.push([item.x, item.y, item.x + item.w, item.y + item.h])
      continue
    }
    const length = item.end - item.start
    const lo = (Math.max(start, item.start) - item.start) / length
    const hi = (Math.min(end, item.end) - item.start) / length
    const x1 = item.x + item.w * lo
    const x2 = item.x + item.w * hi
    if (x2 - x1 > 0.01) rects.push([x1, item.y, x2, item.y + item.h])
  }
  return rects
}
