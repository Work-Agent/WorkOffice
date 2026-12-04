// ─── Brand Kit：品牌色 / 字体 / 素材的最小 token 层 ───────────────────
//
// 不是母版：母版是 .pptx 的 slide master；这里只覆盖版式用的色和字体。
// 真正的品牌母版仍由客户提供或用 `copy` 复用。
//
// 支持 `style: { preset, brand: { colors, fonts } }`；品牌色优先于
// preset，显式 `colors` 又优先于 brand.colors。

export interface BrandFonts {
  title?: string
  body?: string
}

export interface BrandKit {
  name?: string
  /** logo / 产品图由后续素材层使用；这里只保留声明。 */
  logo?: string
  productImages?: string[]
  voice?: string
  colors?: Record<string, string>
  fonts?: BrandFonts
}

const HEX = /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i
const COLOR_KEYS = new Set([
  'bg',
  'bgContent',
  'ink',
  'inkOnLight',
  'muted',
  'mutedOnLight',
  'accent',
  'accentSoft',
  'card',
  'border',
  'onAccent',
])

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function parseBrand(raw: unknown): BrandKit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const colors: Record<string, string> = {}
  if (obj['colors'] && typeof obj['colors'] === 'object' && !Array.isArray(obj['colors'])) {
    for (const [key, value] of Object.entries(obj['colors'] as Record<string, unknown>)) {
      if (!COLOR_KEYS.has(key) || typeof value !== 'string' || !HEX.test(value.trim())) continue
      const text = value.trim()
      colors[key] = text.startsWith('#') ? text.toUpperCase() : `#${text.toUpperCase()}`
    }
  }
  const fontsRaw =
    obj['fonts'] && typeof obj['fonts'] === 'object' && !Array.isArray(obj['fonts'])
      ? (obj['fonts'] as Record<string, unknown>)
      : {}
  const fonts: BrandFonts = {
    ...(asText(fontsRaw['title']) ? { title: asText(fontsRaw['title']) } : {}),
    ...(asText(fontsRaw['body']) ? { body: asText(fontsRaw['body']) } : {}),
  }
  const productImages = Array.isArray(obj['productImages'])
    ? obj['productImages'].filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    : undefined
  const kit: BrandKit = {
    ...(asText(obj['name']) ? { name: asText(obj['name']) } : {}),
    ...(asText(obj['logo']) ? { logo: asText(obj['logo']) } : {}),
    ...(asText(obj['voice']) ? { voice: asText(obj['voice']) } : {}),
    ...(productImages && productImages.length > 0 ? { productImages } : {}),
    ...(Object.keys(colors).length > 0 ? { colors } : {}),
    ...(Object.keys(fonts).length > 0 ? { fonts } : {}),
  }
  return Object.keys(kit).length > 0 ? kit : null
}
