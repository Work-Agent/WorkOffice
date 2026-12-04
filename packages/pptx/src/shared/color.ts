// ─── 颜色对比：版式取色时避免“强调色在浅底上看不清” ─────────────────
//
// 只做 WCAG 相对亮度对比；不处理渐变/图片背景。版式里的大数字、编号、
// 眉标会先用 accent，对比不足时退回 ink/muted。

interface RGB {
  r: number
  g: number
  b: number
}

function parse(hex: string): RGB | null {
  const text = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$|^[0-9a-f]{8}$/i.test(text)) return null
  if (text.length === 8 && text.slice(6).toLowerCase() !== 'ff') return null
  const value = text.length === 3 ? text.split('').map((c) => c + c).join('') : text.slice(0, 6)
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  }
}

function luminance({ r, g, b }: RGB): number {
  const channel = (v: number): number => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatio(a: string, b: string): number | null {
  const ca = parse(a)
  const cb = parse(b)
  if (!ca || !cb) return null
  const l1 = luminance(ca)
  const l2 = luminance(cb)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

/** 对比不足时退回 fallback；min 默认 3（大字号）。 */
export function readableText(color: string, background: string, fallback: string, min = 3): string {
  const ratio = contrastRatio(color, background)
  return ratio !== null && ratio < min ? fallback : color
}
