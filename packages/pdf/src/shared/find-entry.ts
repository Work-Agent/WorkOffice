// ─── PageEntry 命中查找（文本层与 OCR 共用，纯函数） ─────────────────
// engine worker 与主进程 OCR 服务共用，避免第二套匹配逻辑。

import type { FindHit, IdentifierField, Rect } from './text-types'
import type { PageEntry } from './vendor'
import { normalizeSearchText, wholeWordAt } from '../../../../shared/search'
import { foldRadicals } from './radicals'
import { matchRects, searchPage } from './match'
import { searchLocator } from './locator'

const CONTEXT_BEFORE = 60
const CONTEXT_AFTER = 120

export function findInEntry(
  entry: PageEntry,
  page: number,
  query: string,
  options: {
    mode?: 'literal' | 'regex' | 'field'
    caseSensitive?: boolean
    wholeWord?: boolean
    limit: number
    source?: 'text-layer' | 'ocr'
    confidence?: number
  },
): FindHit[] {
  if (!query) return []
  const hits: FindHit[] = []
  const push = (start: number, end: number, rects: Rect[], field?: IdentifierField): void => {
    const bbox = rects.length === 0 ? null : unionRect(rects)
    hits.push({
      page,
      bbox,
      bboxQuality: bbox ? (rects.length === 1 ? 'item' : 'approx') : null,
      rects,
      locator: searchLocator(page, rects),
      before: entry.text.slice(Math.max(0, start - CONTEXT_BEFORE), start).replace(/\s+/g, ' '),
      after: entry.text.slice(end, end + CONTEXT_AFTER).replace(/\s+/g, ' '),
      match: entry.text.slice(start, end),
      source: options.source ?? 'text-layer',
      ...(options.confidence !== undefined ? { confidence: options.confidence } : {}),
      ...(field ? { field } : {}),
    })
  }

  if (options.mode === 'regex') {
    let pattern: RegExp
    try {
      pattern = new RegExp(query, options.caseSensitive ? 'g' : 'gi')
    } catch {
      throw new Error('command.invalid: 正则表达式不合法')
    }
    for (const match of entry.text.matchAll(pattern)) {
      if (hits.length >= options.limit) break
      const start = match.index ?? 0
      const text = match[0] ?? ''
      if (!text) continue
      const end = start + text.length
      if (options.wholeWord && !wholeWordAt(entry.text, start, end)) continue
      push(start, end, matchRects(entry, start, end))
    }
    return hits
  }

  const needle = normalizeSearchText(foldRadicals(query), options.caseSensitive)
  for (const hit of searchPage(entry, needle, !!options.caseSensitive, !!options.wholeWord)) {
    if (hits.length >= options.limit) break
    if (options.mode === 'field') {
      const lineStart = entry.text.lastIndexOf('\n', hit.start - 1) + 1
      if (entry.text.slice(lineStart, hit.start).trim()) continue
      const lineEnd = entry.text.indexOf('\n', hit.end)
      const tail = entry.text.slice(hit.end, lineEnd === -1 ? undefined : lineEnd)
      // Read only the first token on the label line. The next line may be another field.
      const parts = /^\s*([:：])?[\s"'“”‘’]*([^\s"'“”‘’]+)?/u.exec(tail)
      const token = parts?.[2] ?? ''
      const value = normalizeSearchText(token, true)
      if (parts && /\d/.test(value) && /^[A-Z0-9](?:[A-Z0-9._/-]*[A-Z0-9])?$/i.test(value)) {
        const end = hit.end + parts[0].length
        const start = end - token.length
        push(start, end, matchRects(entry, start, end), { status: 'recognized', value })
      } else if (parts?.[1] || !tail.trim()) {
        push(hit.start, hit.end, hit.rects, { status: 'unrecognized', message: '未能识别，需人工核对' })
      }
      continue
    }
    push(hit.start, hit.end, hit.rects)
  }
  return hits
}

function unionRect(rects: readonly Rect[]): Rect {
  return [
    Math.min(...rects.map((rect) => rect[0])),
    Math.min(...rects.map((rect) => rect[1])),
    Math.max(...rects.map((rect) => rect[2])),
    Math.max(...rects.map((rect) => rect[3])),
  ]
}
