// ─── 脱敏：敏感信息模式 + 文本命中 → 页面矩形 ───────────────────────
//
// 与搜索共用同一份 PageEntry / matchRects，所以「按文字遮盖」和搜索高亮
// 落在完全相同的框上。真正的内容移除需要重写内容流（宿主能力），这里
// 做的是业内常见的「不可逆的黑框覆盖」：黑框不透明、不随主题反色，
// 并且保存时按最后绘制顺序压在最上层。

import { matchRects } from '../match'
import type { Rect } from './annotations'
import type { PageEntry } from '../vendor'

export interface RedactPattern {
  id: string
  label: string
  /** 正则源（不带 flags；统一用 gu）。 */
  source: string
  /** 命中后的替换占位（导出 / 复制时使用）。 */
  mask?: string
}

export const REDACT_PATTERNS: readonly RedactPattern[] = [
  {
    id: 'email',
    label: '电子邮箱',
    source: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
    mask: '***@***',
  },
  {
    id: 'mobile',
    label: '手机号',
    source: '(?<!\\d)(?:\\+?86[- ]?)?1[3-9]\\d{9}(?!\\d)',
    mask: '***-****-****',
  },
  {
    id: 'phone',
    label: '固定电话',
    source: '(?<!\\d)(?:0\\d{2,3}[- ]?)?\\d{7,8}(?:-\\d{1,6})?(?!\\d)',
    mask: '***-****',
  },
  {
    id: 'id-card',
    label: '身份证号',
    source: '(?<![0-9A-Za-z])\\d{17}[\\dXx](?![0-9A-Za-z])',
    mask: '******************',
  },
  {
    id: 'bank-card',
    label: '银行卡号',
    source: '(?<!\\d)(?:\\d[ -]?){15,19}\\d(?!\\d)',
    mask: '**** **** **** ****',
  },
  {
    id: 'ipv4',
    label: 'IPv4 地址',
    source: '(?<!\\d)(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\d)',
    mask: '***.***.***.***',
  },
  {
    id: 'secret',
    label: '密钥 / Token',
    source: '\\b(?:sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}\\b',
    mask: '***',
  },
]

export interface RedactMatch {
  pattern: string
  label: string
  start: number
  end: number
  text: string
  rects: Rect[]
}

function regexOf(pattern: RedactPattern): RegExp {
  try {
    return new RegExp(pattern.source, 'gu')
  } catch {
    return new RegExp(pattern.source.replace(/\(\?<![^)]*\)/g, ''), 'gu')
  }
}

/** 在一页的文本条目里找所有敏感片段，并换算成页面矩形。 */
export function findRedactions(
  entry: PageEntry,
  patterns: readonly RedactPattern[] = REDACT_PATTERNS,
  maxPerPattern = 500,
): RedactMatch[] {
  const out: RedactMatch[] = []
  for (const pattern of patterns) {
    const regex = regexOf(pattern)
    let count = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(entry.text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1
        continue
      }
      const start = match.index
      const end = start + match[0].length
      const rects = matchRects(entry, start, end)
      if (rects.length > 0) {
        out.push({
          pattern: pattern.id,
          label: pattern.label,
          start,
          end,
          text: match[0],
          rects,
        })
      }
      count += 1
      if (count >= maxPerPattern) break
    }
  }
  return out
    .sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
    .filter((match, index, all) =>
      !all.some(
        (other, otherIndex) =>
          otherIndex < index && match.start >= other.start && match.end <= other.end,
      ),
    )
}

/** 导出 / 复制时把命中替换成占位符（长度无关，仅用于展示）。 */
export function maskText(
  text: string,
  patterns: readonly RedactPattern[] = REDACT_PATTERNS,
): string {
  let out = text
  for (const pattern of patterns) {
    out = out.replace(regexOf(pattern), pattern.mask ?? '***')
  }
  return out
}

export function patternById(id: string): RedactPattern | undefined {
  return REDACT_PATTERNS.find((pattern) => pattern.id === id)
}
