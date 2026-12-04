// ─── 长度契约：页数 / 时长 / auto → 可校验的目标区间 ─────────────────
//
// 方案里的“长度由用户选择”不能只写在提示词里，必须进 check / create：
//   - pages：用户指定总页数（含封面/结尾；附录另算）；
//   - duration：用户给时长，按 1.0–1.5 分钟/页推导区间；
//   - auto：不限制，只在展示时说明默认值。
//
// 这个模块不读文件、不碰 UI，执行点和页面都能用。

import { MAX_DECK_PAGES } from '@genoffice/pipelines/slides/deck-spec'

export type LengthMode = 'pages' | 'duration' | 'auto'
export type DeckDensity = 'airy' | 'normal' | 'dense'

export interface DeckLength {
  mode: LengthMode
  /** 精确页数；`pages` 模式优先用它。 */
  targetPages?: number
  /** 页数区间（`pages` 模式可用于“10 页以内 / 至少 20 页”）。 */
  minPages?: number
  maxPages?: number
  /** `duration` 模式的演讲时长。 */
  durationMin?: number
  /** 附录是否另算；默认 true。 */
  includeAppendix?: boolean
  density?: DeckDensity
}

export interface LengthFinding {
  level: 'error' | 'warning'
  message: string
}

function asInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return undefined
  const rounded = Math.round(n)
  return rounded > 0 ? rounded : undefined
}

function clampPages(value: number): number {
  return Math.max(1, Math.min(MAX_DECK_PAGES, value))
}

function asDensity(value: unknown): DeckDensity | undefined {
  return value === 'airy' || value === 'normal' || value === 'dense' ? value : undefined
}

function parseRange(text: string): { minPages?: number; maxPages?: number } | null {
  const match = /^\s*(\d+)\s*[-–—~至到]\s*(\d+)\s*(?:页|pages?)?\s*$/i.exec(text)
  if (!match) return null
  const a = asInt(match[1])
  const b = asInt(match[2])
  if (!a || !b) return null
  return { minPages: clampPages(Math.min(a, b)), maxPages: clampPages(Math.max(a, b)) }
}

function parseString(raw: string): DeckLength | null {
  const text = raw.trim()
  if (!text) return null
  if (/^(auto|随便|你定|看着办)$/i.test(text)) return { mode: 'auto' }
  const range = parseRange(text)
  if (range) return { mode: 'pages', ...range }
  const pages = /^(\d+)\s*(?:页|pages?)$/i.exec(text)?.[1]
  if (pages) return { mode: 'pages', targetPages: clampPages(Number(pages)) }
  const duration = /^(\d+)\s*(?:分钟|min|mins|minutes?)$/i.exec(text)?.[1]
  if (duration) return { mode: 'duration', durationMin: Number(duration) }
  if (/^\d+$/.test(text)) return { mode: 'pages', targetPages: clampPages(Number(text)) }
  if (text.startsWith('{')) {
    try {
      return parseDeckLength(JSON.parse(text) as unknown)
    } catch {
      return null
    }
  }
  return null
}

/**
 * 接受：
 *   - number → pages
 *   - "12" / "12 页" / "10-14 页" / "15 分钟" / "auto"
 *   - `{ mode, targetPages, durationMin, minPages, maxPages, includeAppendix, density }`
 */
export function parseDeckLength(raw: unknown): DeckLength | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number') return { mode: 'pages', targetPages: clampPages(raw) }
  if (typeof raw === 'string') return parseString(raw)
  if (typeof raw !== 'object') return null

  const obj = raw as Record<string, unknown>
  const modeRaw = typeof obj['mode'] === 'string' ? obj['mode'].trim().toLowerCase() : ''
  const targetPages = asInt(obj['targetPages'] ?? obj['pages'] ?? obj['pageCount'] ?? obj['target'])
  const minPages = asInt(obj['minPages'] ?? obj['min'])
  const maxPages = asInt(obj['maxPages'] ?? obj['max'])
  const durationMin = asInt(obj['durationMin'] ?? obj['minutes'] ?? obj['duration'])
  const includeAppendix = typeof obj['includeAppendix'] === 'boolean' ? obj['includeAppendix'] : undefined
  const density = asDensity(obj['density'])

  const mode: LengthMode =
    modeRaw === 'pages' || modeRaw === 'duration' || modeRaw === 'auto'
      ? modeRaw
      : durationMin !== undefined
        ? 'duration'
        : targetPages !== undefined || minPages !== undefined || maxPages !== undefined
          ? 'pages'
          : 'auto'

  const result: DeckLength = { mode }
  if (targetPages !== undefined) result.targetPages = clampPages(targetPages)
  if (minPages !== undefined) result.minPages = clampPages(minPages)
  if (maxPages !== undefined) result.maxPages = clampPages(maxPages)
  if (durationMin !== undefined) result.durationMin = durationMin
  if (includeAppendix !== undefined) result.includeAppendix = includeAppendix
  if (density !== undefined) result.density = density

  if (result.minPages !== undefined && result.maxPages !== undefined && result.minPages > result.maxPages) {
    const swap = result.minPages
    result.minPages = result.maxPages
    result.maxPages = swap
  }
  return result
}

/** outline JSON 里的 `length` 字段；没有就返回 null。 */
export function lengthOfOutline(raw: unknown): DeckLength | null {
  if (typeof raw === 'string') {
    try {
      return lengthOfOutline(JSON.parse(raw) as unknown)
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = (raw as Record<string, unknown>)['length']
  return value === undefined ? null : parseDeckLength(value)
}

/** duration → 页数区间：约 1.0–1.5 分钟/页。 */
export function rangeOf(length: DeckLength): { min: number; max: number } | null {
  if (length.mode === 'pages') {
    if (length.targetPages !== undefined) return { min: length.targetPages, max: length.targetPages }
    if (length.minPages !== undefined || length.maxPages !== undefined) {
      const min = length.minPages ?? 1
      const max = length.maxPages ?? MAX_DECK_PAGES
      return { min: clampPages(Math.min(min, max)), max: clampPages(Math.max(min, max)) }
    }
    return null
  }
  if (length.mode === 'duration' && length.durationMin !== undefined) {
    const min = clampPages(Math.ceil(length.durationMin / 1.5))
    const max = clampPages(Math.max(min, Math.round(length.durationMin / 1.0)))
    return { min, max }
  }
  return null
}

/** 页数是否满足契约；返回 error/warning 列表。 */
export function checkDeckLength(count: number, length: DeckLength): LengthFinding[] {
  const findings: LengthFinding[] = []
  if (!Number.isInteger(count) || count < 1) {
    findings.push({ level: 'error', message: `页数必须是正整数（收到 ${count}）` })
    return findings
  }
  if (count > MAX_DECK_PAGES) {
    findings.push({ level: 'error', message: `页数 ${count} 超过上限 ${MAX_DECK_PAGES}` })
    return findings
  }
  const range = rangeOf(length)
  if (!range) return findings
  if (count < range.min || count > range.max) {
    const target =
      range.min === range.max ? `${range.min} 页` : `${range.min}–${range.max} 页`
    findings.push({
      level: 'error',
      message: `页数 ${count} 不符合长度契约（目标 ${target}；${describeLength(length)}）`,
    })
  }
  return findings
}

/** 人类可读的长度说明，用于回执 / notes。 */
export function describeLength(length: DeckLength): string {
  const range = rangeOf(length)
  const suffix = length.includeAppendix === false ? '，附录另算' : ''
  if (length.mode === 'duration' && length.durationMin !== undefined) {
    return range
      ? `${length.durationMin} 分钟，约 ${range.min}–${range.max} 页${suffix}`
      : `${length.durationMin} 分钟${suffix}`
  }
  if (length.mode === 'pages' && range) {
    return range.min === range.max ? `${range.min} 页${suffix}` : `${range.min}–${range.max} 页${suffix}`
  }
  return `auto${suffix}`
}

/** create 前的一次性校验：有 error 就直接拒绝。 */
export function firstLengthError(count: number, length: DeckLength): string | null {
  return checkDeckLength(count, length).find((finding) => finding.level === 'error')?.message ?? null
}
