// ─── 模板风格提取：读取层证据收集（P2-C / C0 冻结范围） ────────────────
//
// 只做「观察事实」：theme 颜色/字体、master/layout/slide 生效背景及归属、
// shape 明确 solid fill/stroke、文本 run 字体/字号/颜色。
// 渐变（虽可读）、图表/表格/图片样式、装饰/圆角/版式语义 → 只计数 unsupported。
// alpha 颜色（8 位 HEX）只计数，不进入 observedColors（不参与角色推断）。

import { parseTheme, type OpenedPptx } from '@genoffice/pptx-engine'
import type { StyleExtractionEvidence } from './style-extract'

type MutableCounts = Map<string, number>

function bump(map: MutableCounts, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by)
}

function sorted(map: MutableCounts, keyOf: (key: string) => number | string = (k) => k): Array<{ key: string; count: number }> {
  return [...map.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]
      const ka = keyOf(a[0])
      const kb = keyOf(b[0])
      if (typeof ka === 'number' && typeof kb === 'number') return ka - kb
      return String(ka).localeCompare(String(kb))
    })
    .map(([key, count]) => ({ key, count }))
}

/** `#RRGGBB` → 不透明；`#RRGGBBAA` → 记 alpha；非法 → null。 */
function splitColor(value: unknown): { hex: string; alpha: boolean } | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toUpperCase()
  if (/^#[0-9A-F]{6}$/.test(text)) return { hex: text, alpha: false }
  if (/^#[0-9A-F]{8}$/.test(text)) return { hex: text.slice(0, 7), alpha: true }
  return null
}

function bgFromXml(xml: string | undefined): boolean {
  return Boolean(xml && /<p:bg>[\s\S]*?<\/p:bg>/.test(xml))
}

export function collectTemplateEvidence(opened: OpenedPptx): StyleExtractionEvidence {
  const archive = opened.archive
  const partText = (path: string | undefined | null): string | undefined => {
    if (!path) return undefined
    return archive.readText(path) ?? undefined
  }

  // 1) Theme
  const themePath = [...archive.entries.keys()].find((name) => /^ppt\/theme\/theme\d+\.xml$/.test(name))
  const themeXml = themePath ? (archive.readText(themePath) ?? null) : null
  let theme: StyleExtractionEvidence['theme'] = {
    part: themePath ?? null,
    colors: {},
    majorFont: null,
    minorFont: null,
    majorEaFont: null,
    minorEaFont: null,
  }
  if (themeXml) {
    try {
      const parsed = parseTheme(themeXml)
      const colors: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed.colors ?? {}))
        colors[key] = String(value).toUpperCase()
      theme = {
        part: themePath ?? null,
        colors,
        majorFont: parsed.majorFont ?? null,
        minorFont: parsed.minorFont ?? null,
        majorEaFont: parsed.majorEaFont ?? null,
        minorEaFont: parsed.minorEaFont ?? null,
      }
    } catch {
      // theme 解析失败：保留空 theme 证据（由 fallback 承担）
    }
  }

  // 2) 遍历 slides
  const fillCounts: MutableCounts = new Map()
  const strokeCounts: MutableCounts = new Map()
  const textCounts: MutableCounts = new Map()
  const fontCounts: MutableCounts = new Map()
  const implicitFontCounts: MutableCounts = new Map()
  const sizeCounts: MutableCounts = new Map()
  const unsupported = {
    gradientFills: 0,
    otherFills: 0,
    charts: 0,
    tables: 0,
    pictures: 0,
    alphaColors: 0,
  }
  const backgrounds: StyleExtractionEvidence['backgrounds'] = []

  for (const [index, slide] of opened.deck.slides.entries()) {
    const slideXml = partText(slide.path)
    const layoutXml = partText((slide as unknown as { layoutPath?: string }).layoutPath)
    const masterXml = partText((slide as unknown as { masterPath?: string }).masterPath)
    const attribution: 'slide' | 'layout' | 'master' | 'none' = bgFromXml(slideXml)
      ? 'slide'
      : bgFromXml(layoutXml)
        ? 'layout'
        : bgFromXml(masterXml)
          ? 'master'
          : 'none'
    const effectiveObj = (slide as unknown as { background?: { type?: string; color?: string } }).background
    const effective =
      effectiveObj?.type === 'solid' ? splitColor(effectiveObj.color) : null
    backgrounds.push({
      slide: index,
      effective: effective && !effective.alpha ? effective.hex : null,
      attribution,
      bgOwn: Boolean((slide as unknown as { bgOwn?: boolean }).bgOwn),
    })

    for (const element of slide.elements as unknown[]) {
      const el = element as Record<string, unknown>
      const type = el['type']
      if (type === 'shape') {
        const fill = el['fill'] as { type?: string; color?: string } | undefined
        if (fill?.type === 'solid') {
          const c = splitColor(fill.color)
          if (c) {
            if (c.alpha) unsupported.alphaColors += 1
            else bump(fillCounts, c.hex)
          }
        } else if (fill?.type === 'gradient') unsupported.gradientFills += 1
        else if (fill && fill.type !== 'none') unsupported.otherFills += 1
        const stroke = el['stroke'] as { fill?: { type?: string; color?: string } } | undefined
        if (stroke?.fill?.type === 'solid') {
          const c = splitColor(stroke.fill.color)
          if (c) {
            if (c.alpha) unsupported.alphaColors += 1
            else bump(strokeCounts, c.hex)
          }
        }
      } else if (type === 'chart') unsupported.charts += 1
      else if (type === 'table') unsupported.tables += 1
      else if (type === 'picture') unsupported.pictures += 1

      const text = el['text'] as
        | { paragraphs?: Array<{ runs?: Array<Record<string, unknown>> }> }
        | undefined
      const paragraphs = text?.paragraphs
      if (!Array.isArray(paragraphs)) continue
      for (const paragraph of paragraphs) {
        for (const run of paragraph.runs ?? []) {
          const content = run['text']
          if (typeof content !== 'string' || !content.trim()) continue
          const c = splitColor(run['color'])
          if (c) {
            if (c.alpha) unsupported.alphaColors += 1
            else bump(textCounts, c.hex)
          }
          const fontFamily = run['fontFamily']
          if (typeof fontFamily === 'string' && fontFamily.trim()) {
            const name = fontFamily.trim()
            bump(fontCounts, name)
            const styleSrc = run['styleSrc'] as { fontFamily?: string } | undefined
            if (
              run['fontImplicit'] === true ||
              styleSrc?.fontFamily === 'theme minor' ||
              styleSrc?.fontFamily === 'theme major'
            )
              bump(implicitFontCounts, name)
          }
          const fontSize = run['fontSize']
          if (typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize > 0)
            bump(sizeCounts, String(fontSize))
        }
      }
    }
  }

  const observedColors: StyleExtractionEvidence['observedColors'] = [
    ...sorted(fillCounts).map(({ key, count }) => ({ color: key, count, usage: 'fill' as const })),
    ...sorted(textCounts).map(({ key, count }) => ({ color: key, count, usage: 'text' as const })),
    ...sorted(strokeCounts).map(({ key, count }) => ({ color: key, count, usage: 'stroke' as const })),
  ]
  const observedFonts = sorted(fontCounts).map(({ key, count }) => ({
    name: key,
    count,
    implicit: implicitFontCounts.get(key) ?? 0,
  }))
  const observedSizes = sorted(sizeCounts, (key) => -Number(key)).map(({ key, count }) => ({
    pt: Number(key),
    count,
  }))

  return {
    theme,
    backgrounds,
    observedColors,
    observedFonts,
    observedSizes,
    slideCount: opened.deck.slides.length,
    unsupported,
  }
}
