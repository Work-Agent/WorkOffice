// ─── 字体安全网：把“只在某台机器上有”的字体名换成可回退的名字 ─────
//
// PowerPoint 不会把字体嵌进 .pptx（除非显式嵌入），所以预设里写
// `Helvetica Neue` / `Inter` 时，Windows 上会被静默替换，换行、字宽、
// 行高都会变。这里做两件事：
//   1. 按文本脚本选一个安全字体（CJK / Latin）；
//   2. 把已知不安全的预设字体映射到安全字体，并在检查里报出来。
//
// 这里是字体的**唯一权威入口**：check 报告、create 写入、版式摆字
// （shared/layouts.ts）都走同一套 resolveFontEntry / resolveFonts，
// 不再各写一份映射表。`resolveFont` 只负责按文本脚本在 Latin/CJK 之间挑。
//
// 这不是“设计系统”，只是复现性兜底；真正的品牌字体应由 Brand Kit 提供。
// 注意区分两件事：
//   - written：实际写进 PPTX 的字体名；
//   - available：字体在用户设备上是否真的可用 —— P0 没有字体目录，
//     一律 `'unknown'`（宿主 fontCatalog 接真数据后再填 boolean）。

import type { SpecElement } from '@genoffice/pipelines/slides/page-spec'
import type { StyleSpec } from './style-spec'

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

export type FontStatus = 'exact' | 'fallback' | 'unknown'

export interface FontResolution {
  requested: string
  /** Latin 脚本实际写入的字体名 */
  written: string
  /** CJK 脚本实际写入的字体名 */
  writtenCjk: string
  /** exact = 按请求名写入；fallback = 映射到安全字体；unknown = 按请求名写入但无法确认可用性 */
  status: FontStatus
  /** 字体在目标环境是否可用（P0 无字体目录，恒为 'unknown'） */
  available: boolean | 'unknown'
  /** fallback 时的映射说明，如 `Inter → Arial` */
  note?: string
}

export interface ResolvedFont extends FontResolution {
  role: 'title' | 'body'
}

export interface ResolvedFonts {
  title: ResolvedFont
  body: ResolvedFont
}

/**
 * 单个角色字体的解析（不含 role）。所有字体映射都在这里决定：
 *   - 命中 FALLBACKS → 安全字体（fallback）；
 *   - 请求名本身在安全表里 → 原样写（exact）；
 *   - 其他（Brand Kit 品牌字体）→ 原样写，状态 unknown，报告可用性风险。
 * 安全 CJK 字体用于 Latin 文本时仍落 Arial；安全 Latin 字体用于 CJK 文本时落微软雅黑。
 */
export function resolveFontEntry(requested: string | undefined): FontResolution {
  const req = requested?.trim() ?? ''
  if (!req) {
    return {
      requested: '',
      written: 'Arial',
      writtenCjk: 'Microsoft YaHei',
      status: 'exact',
      available: 'unknown',
    }
  }
  const key = req.toLowerCase()
  const mapped = FALLBACKS[key]
  const candidate = mapped ?? req
  const ckey = candidate.toLowerCase()
  const fallback = mapped !== undefined

  if (SAFE_CJK.has(ckey)) {
    return {
      requested: req,
      written: 'Arial',
      writtenCjk: candidate,
      status: fallback ? 'fallback' : 'exact',
      available: 'unknown',
      ...(fallback ? { note: `${req} → ${candidate}` } : {}),
    }
  }
  if (SAFE_LATIN.has(ckey)) {
    return {
      requested: req,
      written: candidate,
      writtenCjk: 'Microsoft YaHei',
      status: fallback ? 'fallback' : 'exact',
      available: 'unknown',
      ...(fallback ? { note: `${req} → ${candidate}` } : {}),
    }
  }
  return {
    requested: req,
    written: candidate,
    writtenCjk: candidate,
    status: 'unknown',
    available: 'unknown',
    note: `${req} 不在安全字体清单，按原名写入；实际可用性未知`,
  }
}

/** 一份风格（title/body 两个角色）的字体解析结果。 */
export function resolveFonts(style: Pick<StyleSpec, 'font'>): ResolvedFonts {
  return {
    title: { role: 'title', ...resolveFontEntry(style.font.title) },
    body: { role: 'body', ...resolveFontEntry(style.font.body) },
  }
}

/** 给 check/create 的字体说明：区分「写入名称」与「实际可用性」。 */
export function describeFonts(resolved: ResolvedFonts): string {
  const part = (name: string, entry: ResolvedFont): string => {
    const scripts = `Latin ${entry.written} / CJK ${entry.writtenCjk}`
    if (entry.status === 'exact') return `${name} ${entry.requested}（exact；${scripts}）`
    if (entry.status === 'fallback')
      return `${name} ${entry.requested} → ${entry.written === entry.writtenCjk ? entry.written : scripts}（fallback）`
    return `${name} ${entry.requested}（unknown；${scripts}）`
  }
  return `字体解析（写入名称；实际可用性 unknown，未接入宿主字体目录）：${part('标题', resolved.title)} · ${part('正文', resolved.body)}`
}

/** 文本 → 写入字体名（按文本脚本在 Latin/CJK 之间挑）。 */
export function resolveFont(text: string, preferred?: string): string {
  const requested = preferred?.trim()
  if (!requested) return hasCjk(text) ? 'Microsoft YaHei' : 'Arial'
  const entry = resolveFontEntry(requested)
  return hasCjk(text) ? entry.writtenCjk : entry.written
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
