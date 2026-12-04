// ─── 字体安全网：把“只在某台机器上有”的字体名换成可回退的名字 ─────
//
// PowerPoint 不会把字体嵌进 .pptx（除非显式嵌入），所以预设里写
// `Helvetica Neue` / `Inter` 时，Windows 上会被静默替换，换行、字宽、
// 行高都会变。这里做两件事：
//   1. 按文本脚本选一个安全字体（CJK / Latin）；
//   2. 把已知不安全的预设字体映射到安全字体，并在检查里报出来。
//
// 这不是“设计系统”，只是复现性兜底；真正的品牌字体应由 Brand Kit 提供。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'

/** 安全字体清单：Windows / macOS 的 Office 常见字体，不依赖随包字体。 */
export const SAFE_LATIN_FONTS = [
  'Arial',
  'Calibri',
  'Georgia',
  'Times New Roman',
  'Segoe UI',
  'Helvetica',
  'Verdana',
] as const

export const SAFE_CJK_FONTS = [
  'Microsoft YaHei',
  'Microsoft JhengHei',
  'SimSun',
  'SimHei',
  'PingFang SC',
  'Hiragino Sans GB',
  'Noto Sans SC',
  'Source Han Sans SC',
] as const

const SAFE_LATIN = new Set<string>(SAFE_LATIN_FONTS.map((font) => font.toLowerCase()))
const SAFE_CJK = new Set<string>(SAFE_CJK_FONTS.map((font) => font.toLowerCase()))

/** 已知“看起来高级但经常不在目标机器上”的字体 → 安全替代。 */
const FALLBACKS: Readonly<Record<string, string>> = {
  'helvetica neue': 'Arial',
  helvetica: 'Arial',
  inter: 'Arial',
  'sf pro': 'Arial',
  'sf pro display': 'Arial',
  'sf pro text': 'Arial',
  'pingfang sc': 'Microsoft YaHei',
  'pingfang tc': 'Microsoft YaHei',
  'hiragino sans gb': 'Microsoft YaHei',
  'noto sans sc': 'Microsoft YaHei',
  'source han sans sc': 'Microsoft YaHei',
  'source han sans': 'Microsoft YaHei',
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/

export function hasCjk(text: string): boolean {
  return CJK_RE.test(text)
}

export function isSafeFont(font: string | undefined): boolean {
  if (!font) return true
  const key = font.trim().toLowerCase()
  return SAFE_LATIN.has(key) || SAFE_CJK.has(key)
}

/**
 * 文本 → 安全字体。
 * - 有 CJK：优先保留安全 CJK 字体，否则 `Microsoft YaHei`；
 * - 纯 Latin：优先保留安全 Latin 字体，否则 `Arial`；
 * - 已知旧字体先走 FALLBACKS。
 */
export function resolveFont(text: string, preferred?: string): string {
  const cjk = hasCjk(text)
  const requested = preferred?.trim()
  const fallback = requested ? FALLBACKS[requested.toLowerCase()] : undefined
  const candidate = fallback ?? requested

  if (candidate) {
    const key = candidate.toLowerCase()
    if (cjk && SAFE_CJK.has(key)) return candidate
    if (!cjk && SAFE_LATIN.has(key)) return candidate
    // 跨脚本字体：CJK 文本用 CJK 安全字体，Latin 文本用 Latin 安全字体。
    if (cjk && SAFE_LATIN.has(key)) return 'Microsoft YaHei'
    if (!cjk && SAFE_CJK.has(key)) return 'Arial'
    return cjk ? 'Microsoft YaHei' : 'Arial'
  }

  return cjk ? 'Microsoft YaHei' : 'Arial'
}

/** 从低层 spec 里收集不安全字体名（用于 check 的 warning）。 */
export function unsafeFontsOf(elements: readonly SpecElement[]): string[] {
  const found = new Set<string>()
  for (const element of elements) {
    const paragraphs = (element as unknown as { paragraphs?: unknown[] }).paragraphs
    if (!Array.isArray(paragraphs)) continue
    for (const paragraph of paragraphs) {
      const runs = (paragraph as { runs?: unknown[] }).runs
      if (!Array.isArray(runs)) continue
      for (const run of runs) {
        const font = (run as { font?: unknown }).font
        if (typeof font === 'string' && font.trim() && !isSafeFont(font)) found.add(font.trim())
      }
    }
  }
  return [...found]
}
