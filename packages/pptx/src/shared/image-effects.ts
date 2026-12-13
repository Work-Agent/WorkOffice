// ─── 图片像素级效果（纯函数，可单测） ────────────────────────────────
//
// 引擎不处理像素：把效果写进 OOXML `<a:blip>` 的 `<a:duotone>` / `<a:lum>`，
// PowerPoint 与渲染器按原生效果显示。这里只负责“规范化 + 生成/替换 XML 片段”。

export interface ImageStyle {
  /** [dark, light]：#RRGGBB；按图片亮度映射成双色调 */
  duotone?: [string, string]
  /** -1..1：亮度（OOXML a:lum bright） */
  brightness?: number
  /** -1..1：对比度（OOXML a:lum contrast） */
  contrast?: number
}

export interface ImageStyleSpec {
  page: number
  style: ImageStyle
}

const HEX = /^#?([0-9a-f]{6})$/i
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function normalizeImageStyle(raw: unknown): ImageStyle | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const style: ImageStyle = {}
  const duo = value['duotone']
  if (Array.isArray(duo) && duo.length === 2) {
    const dark = typeof duo[0] === 'string' ? HEX.exec(duo[0]) : null
    const light = typeof duo[1] === 'string' ? HEX.exec(duo[1]) : null
    if (dark && light) style.duotone = [dark[1]!.toUpperCase(), light[1]!.toUpperCase()]
  }
  for (const key of ['brightness', 'contrast'] as const) {
    const n = Number(value[key])
    if (Number.isFinite(n)) style[key] = clamp(n, -1, 1)
  }
  return style.duotone || style.brightness !== undefined || style.contrast !== undefined ? style : null
}

/** `<a:blip>` children for one style, in OOXML order (duotone before lum). */
export function blipEffectNodes(style: ImageStyle): string {
  const parts: string[] = []
  if (style.duotone)
    parts.push(
      `<a:duotone><a:srgbClr val="${style.duotone[0]}"/><a:srgbClr val="${style.duotone[1]}"/></a:duotone>`,
    )
  if (style.brightness !== undefined || style.contrast !== undefined) {
    const bright = Math.round((style.brightness ?? 0) * 100000)
    const contrast = Math.round((style.contrast ?? 0) * 100000)
    parts.push(`<a:lum bright="${bright}" contrast="${contrast}"/>`)
  }
  return parts.join('')
}

/** 我们会管理的 `<a:blip>` 子效果：双色调 / 亮度对比 / 灰度 / 黑白阈值 */
const MANAGED_BLIP_EFFECTS = [
  /<a:duotone\b[\s\S]*?<\/a:duotone>/g,
  /<a:lum\b[^>]*\/>/g,
  /<a:grayscl\b[^>]*\/>/g,
  /<a:biLevel\b[^>]*\/>/g,
]

/** 去掉图片上我们管理的效果节点（其余子节点原样保留）。 */
export function removeBlipEffects(xml: string): string {
  return MANAGED_BLIP_EFFECTS.reduce((text, pattern) => text.replace(pattern, ''), xml)
}

/**
 * 把原始 `<a:blip>` 子节点插到图片上（`<a:extLst>` 保持最后）。
 * 没有 blip 时原样返回；nodes 为空时等同 removeBlipEffects。
 */
export function insertBlipNodes(xml: string, nodes: string): string {
  if (nodes === '') return xml
  // Self-closing blip (no children yet): open it and insert the nodes.
  if (/<a:blip\b[^>]*\/>/.test(xml))
    return xml.replace(/<a:blip\b([^>]*)\/>/, `<a:blip$1>${nodes}</a:blip>`)
  const open = /<a:blip\b[^>]*>/.exec(xml)
  if (!open) return xml
  const close = xml.indexOf('</a:blip>', open.index + open[0].length)
  if (close < 0) return xml
  const inner = xml.slice(open.index + open[0].length, close)
  // Keep extLst last; everything else can precede our effects.
  const ext = inner.indexOf('<a:extLst')
  const head = ext >= 0 ? inner.slice(0, ext) : inner
  const tail = ext >= 0 ? inner.slice(ext) : ''
  return xml.slice(0, open.index + open[0].length) + head + nodes + tail + xml.slice(close)
}

/** Replace duotone/lum on a picture's `<a:blip>`; returns the input when it cannot apply. */
export function applyBlipStyle(xml: string, style: ImageStyle): string {
  return insertBlipNodes(removeBlipEffects(xml), blipEffectNodes(style))
}
