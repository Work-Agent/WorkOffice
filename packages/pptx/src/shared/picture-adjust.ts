// ─── 图片格式：校正 / 重新着色（纯函数，可单测） ─────────────────────
//
// 与 image-effects.ts 同一路数：效果写进 OOXML `<a:blip>` 的原生节点，
// 由 PowerPoint 与本地渲染器（konva-adapter 的 duotone/lum/biLevel）各自显示，
// 不重采样像素。当前 pin 的引擎已能解析这三种效果，只是没有写入口 —— 这里补上。
//
//   a:lum      brightness/contrast（校正，-1..1）→ PictureElement.lum
//   a:duotone  双色调 [dark, light]               → PictureElement.duotone
//   a:grayscl  灰度（解析后等价于 #000000→#FFFFFF 的 duotone）
//   a:biLevel  black/white 阈值（0..1）

import { insertBlipNodes, removeBlipEffects } from './image-effects'

/** 重新着色：null 表示不重新着色 */
export type PictureRecolor =
  | { kind: 'gray' }
  | { kind: 'duotone'; colors: [string, string] }
  | { kind: 'blackWhite'; threshold: number }

/** 一张图片的完整效果状态（校正 + 重新着色），每次应用都整体替换 */
export interface PictureAdjust {
  /** -1..1，0 = 不校正 */
  brightness: number
  /** -1..1，0 = 不校正 */
  contrast: number
  recolor: PictureRecolor | null
}

const HEX = /^#?([0-9a-f]{6})$/i
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const num = (value: unknown, fallback = 0): number => {
  const n = Number(value)
  return Number.isFinite(n) ? clamp(n, -1, 1) : fallback
}

/** 校正网格（PowerPoint 的 5×5：对比度分行，亮度分列） */
export const CORRECTION_STEPS = [-0.4, -0.2, 0, 0.2, 0.4] as const

/** `+20%` / `0%`，格子提示用 */
export function signedPercent(value: number): string {
  return `${value > 0 ? '+' : ''}${Math.round(value * 100)}%`
}

/** 规范外部载荷；null 表示载荷不合法（不是"清空"） */
export function normalizePictureAdjust(raw: unknown): PictureAdjust | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const adjust: PictureAdjust = {
    brightness: num(value['brightness']),
    contrast: num(value['contrast']),
    recolor: null,
  }
  const recolor = value['recolor']
  if (recolor && typeof recolor === 'object' && !Array.isArray(recolor)) {
    const pick = recolor as Record<string, unknown>
    if (pick['kind'] === 'gray') adjust.recolor = { kind: 'gray' }
    else if (pick['kind'] === 'blackWhite') {
      adjust.recolor = { kind: 'blackWhite', threshold: clamp(Number(pick['threshold']), 0, 1) }
    } else if (pick['kind'] === 'duotone') {
      const colors = pick['colors']
      const dark = Array.isArray(colors) && typeof colors[0] === 'string' ? HEX.exec(colors[0]) : null
      const light =
        Array.isArray(colors) && typeof colors[1] === 'string' ? HEX.exec(colors[1]) : null
      if (!dark || !light) return null
      adjust.recolor = { kind: 'duotone', colors: [dark[1]!.toUpperCase(), light[1]!.toUpperCase()] }
    } else return null
  } else if (recolor != null) return null
  return adjust
}

/** 校准后的效果是否等于"无效果" */
export function isPlainPicture(adjust: PictureAdjust): boolean {
  return adjust.recolor === null && adjust.brightness === 0 && adjust.contrast === 0
}

/** `<a:blip>` children for one state, in OOXML order (recolor before lum). */
export function adjustBlipNodes(adjust: PictureAdjust): string {
  const parts: string[] = []
  const recolor = adjust.recolor
  if (recolor?.kind === 'gray') parts.push('<a:grayscl/>')
  else if (recolor?.kind === 'blackWhite')
    parts.push(`<a:biLevel thresh="${Math.round(clamp(recolor.threshold, 0, 1) * 100000)}"/>`)
  else if (recolor?.kind === 'duotone')
    parts.push(
      `<a:duotone><a:srgbClr val="${recolor.colors[0]}"/><a:srgbClr val="${recolor.colors[1]}"/></a:duotone>`,
    )
  if (adjust.brightness !== 0 || adjust.contrast !== 0)
    parts.push(
      `<a:lum bright="${Math.round(clamp(adjust.brightness, -1, 1) * 100000)}" ` +
        `contrast="${Math.round(clamp(adjust.contrast, -1, 1) * 100000)}"/>`,
    )
  return parts.join('')
}

/** 替换图片 `<a:blip>` 上的校正/重新着色节点；无法应用时返回入参 */
export function applyPictureAdjust(xml: string, adjust: PictureAdjust): string {
  if (!/<a:blip\b/.test(xml)) return xml
  return insertBlipNodes(removeBlipEffects(xml), adjustBlipNodes(adjust))
}

/** 渲染节点上的效果状态（编辑器回显用） */
export interface PictureEffectsState {
  brightness: number
  contrast: number
  recolor: PictureRecolor | null
}

/** 从渲染节点读回当前状态：duotone/grayscl 解析结果与 biLevel 都算重新着色 */
export function effectsOfNode(node: {
  duotone?: [string, string]
  lum?: { bright: number; contrast: number }
  biLevel?: number
}): PictureEffectsState {
  const state: PictureEffectsState = {
    brightness: node.lum?.bright ?? 0,
    contrast: node.lum?.contrast ?? 0,
    recolor: null,
  }
  if (node.biLevel != null) state.recolor = { kind: 'blackWhite', threshold: node.biLevel }
  else if (node.duotone) {
    const [dark, light] = node.duotone
    state.recolor =
      dark.toUpperCase() === '#000000' && light.toUpperCase() === '#FFFFFF'
        ? { kind: 'gray' }
        : { kind: 'duotone', colors: [dark.replace(/^#/, ''), light.replace(/^#/, '')] }
  }
  return state
}

// ─── 重新着色预设（PowerPoint「颜色」库） ────────────────────────────
//
// 标签键取自上游 ribbonPic*（同一功能名），色值是 PowerPoint 同类预设的双色调。
// 主题强调色变体需要主题色板，留待主题批次。
export interface RecolorPreset {
  key: string
  /** i18n 键（ribbon 组） */
  label: string
  /** {n} 用 0..100 的整数填充 */
  amount?: number
  recolor: PictureRecolor | null
}

export const RECOLOR_PRESETS: readonly RecolorPreset[] = [
  { key: 'none', label: 'ribbonPicNoRecolor', recolor: null },
  { key: 'gray', label: 'ribbonPicGrayscale', recolor: { kind: 'gray' } },
  {
    key: 'sepia',
    label: 'ribbonPicSepia',
    recolor: { kind: 'duotone', colors: ['3A2416', 'F3E5CC'] },
  },
  {
    key: 'washout',
    label: 'ribbonPicWashout',
    recolor: { kind: 'duotone', colors: ['B7B7B7', 'FFFFFF'] },
  },
  ...[0.25, 0.5, 0.75].map(
    (threshold): RecolorPreset => ({
      key: `bw${Math.round(threshold * 100)}`,
      label: 'ribbonPicBlackWhite',
      amount: Math.round(threshold * 100),
      recolor: { kind: 'blackWhite', threshold },
    }),
  ),
]

/** 当前状态对应的预设键（库里高亮用） */
export function recolorPresetKey(recolor: PictureRecolor | null): string {
  if (!recolor) return 'none'
  if (recolor.kind === 'gray') return 'gray'
  if (recolor.kind === 'blackWhite')
    return `bw${Math.round(clamp(recolor.threshold, 0, 1) * 100)}`
  const pair = recolor.colors.map((c) => c.toUpperCase()).join('')
  return RECOLOR_PRESETS.find(
    (p) =>
      p.recolor?.kind === 'duotone' &&
      p.recolor.colors.map((c) => c.toUpperCase()).join('') === pair,
  )?.key ?? 'custom'
}

/** 库里缩略图的 CSS 近似（真实效果由渲染器按像素算，这里只求“看得出是哪一项”） */
export function previewFilter(recolor: PictureRecolor | null): string {
  const key = recolorPresetKey(recolor)
  if (key === 'none') return 'none'
  if (key === 'gray') return 'grayscale(1)'
  if (key === 'sepia') return 'sepia(1)'
  if (key === 'washout') return 'grayscale(1) brightness(1.7) contrast(0.5)'
  if (key.startsWith('bw')) {
    const thresh = Number(key.slice(2)) / 100
    return `grayscale(1) brightness(${(0.5 / Math.max(thresh, 0.05)).toFixed(2)}) contrast(50)`
  }
  return 'grayscale(1)'
}
