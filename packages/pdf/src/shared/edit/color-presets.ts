// ─── 编辑调色板：预设色 + hex 互转（页面与测试共用） ────────────────

import type { Rgb } from './annotations'

export interface ColorPreset {
  id: string
  label: string
  value: Rgb
}

/** 高亮 / 墨迹 / 形状共用的 8 色。 */
export const EDIT_COLORS: readonly ColorPreset[] = [
  { id: 'ink', label: '黑', value: [0.1, 0.1, 0.1] },
  { id: 'red', label: '红', value: [0.85, 0.12, 0.12] },
  { id: 'orange', label: '橙', value: [0.95, 0.55, 0.1] },
  { id: 'yellow', label: '黄', value: [1, 0.86, 0.2] },
  { id: 'green', label: '绿', value: [0.15, 0.6, 0.3] },
  { id: 'blue', label: '蓝', value: [0.12, 0.4, 0.85] },
  { id: 'purple', label: '紫', value: [0.5, 0.28, 0.8] },
  { id: 'gray', label: '灰', value: [0.45, 0.48, 0.52] },
]

/** 高亮默认用「透明叠加」更耐看。 */
export const HIGHLIGHT_COLORS: readonly ColorPreset[] = EDIT_COLORS.map((preset) => ({
  ...preset,
  value: [Math.min(1, preset.value[0] + 0.08), Math.min(1, preset.value[1] + 0.08), Math.min(1, preset.value[2] + 0.08)] as Rgb,
}))

export const REDACT_COLOR: Rgb = [0, 0, 0]
export const WHITEOUT_COLOR: Rgb = [1, 1, 1]

function hex(value: number): string {
  return Math.round(Math.min(1, Math.max(0, value)) * 255)
    .toString(16)
    .padStart(2, '0')
}

export function toHex(color: Rgb): string {
  return `#${hex(color[0])}${hex(color[1])}${hex(color[2])}`
}

export function parseHex(input: string): Rgb | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim())
  if (!match) return null
  const digits = match[1]!
  const full =
    digits.length === 3
      ? digits
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : digits
  return [
    Number.parseInt(full.slice(0, 2), 16) / 255,
    Number.parseInt(full.slice(2, 4), 16) / 255,
    Number.parseInt(full.slice(4, 6), 16) / 255,
  ]
}

export function rgbToCss(color: Rgb, alpha = 1): string {
  const channel = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 255)
  return alpha >= 1
    ? `rgb(${channel(color[0])}, ${channel(color[1])}, ${channel(color[2])})`
    : `rgba(${channel(color[0])}, ${channel(color[1])}, ${channel(color[2])}, ${Math.min(1, Math.max(0, alpha))})`
}

/** 深色底上用白字、浅色底上用黑字。 */
export function readableInk(color: Rgb): Rgb {
  const luminance = color[0] * 0.299 + color[1] * 0.587 + color[2] * 0.114
  return luminance > 0.6 ? [0.1, 0.1, 0.1] : [1, 1, 1]
}
