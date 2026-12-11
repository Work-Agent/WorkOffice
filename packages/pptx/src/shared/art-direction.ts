// ─── 多方案 Art Direction ────────────────────────────────────────────
//
// 写整份 deck 前，先给 2–3 个“方向”让用户选：风格 + 明暗 + 密度 + 装饰。
// 只出封面 + 一页正文样板，不生成全 deck；选定后再展开 pages。
//
// 方向由风格预设派生，不引入新的调色板；同一输入永远返回同一组方向，
// 方便模型/用户在两次会话里对照。

import { DEFAULT_PRESET, findPreset, STYLE_PRESETS, type StylePreset } from './styles'

export type DirectionTone = 'light' | 'dark'
export type DirectionDensity = 'airy' | 'normal' | 'dense'
export type DirectionDecor = 'none' | 'line' | 'block'

export interface ArtDirection {
  /** 稳定 id（用于用户回选：「用 dir-2」） */
  id: string
  label: string
  /** 什么内容适合这个方向 */
  why: string
  /** 风格预设 id */
  style: string
  tone: DirectionTone
  density: DirectionDensity
  decor: DirectionDecor
  /** 样板建议：一页封面 + 一页正文 */
  sample: { cover: string; content: string }
}

/** 对比方向的取用顺序；第一个是基准风格，其余用于拉开差异。 */
const CONTRAST_ORDER = [
  'consulting-navy',
  'tech-dark',
  'editorial-warm',
  'minimal-mono',
  'bold-red',
  'fresh-teal',
]

function basePreset(styleInput: unknown): StylePreset {
  if (typeof styleInput === 'string') {
    const found = findPreset(styleInput)
    if (found) return found
  }
  if (styleInput && typeof styleInput === 'object' && !Array.isArray(styleInput)) {
    const value = styleInput as Record<string, unknown>
    const name = typeof value['preset'] === 'string' ? value['preset'] : value['name']
    const found = typeof name === 'string' ? findPreset(name) : null
    if (found) return found
  }
  return findPreset(DEFAULT_PRESET) ?? STYLE_PRESETS[0]!
}

const sampleOf = (preset: StylePreset) => ({
  cover: preset.layouts.find((layout) => layout.startsWith('cover_')) ?? 'cover_typography_hero',
  content: preset.layouts.find((layout) => !layout.startsWith('cover_') && !layout.startsWith('closing_')) ?? 'three_column_cards',
})

/**
 * 2–3 个方向：基准 / 高对比 / 留白编辑。风格 id 不重复；
 * 每个方向都给出 tone/density/decor，模型可直接写进对应页面。
 */
export function artDirections(styleInput?: unknown): ArtDirection[] {
  const base = basePreset(styleInput)
  const styles = [base, ...CONTRAST_ORDER.filter((id) => id !== base.id)
    .map((id) => findPreset(id))
    .filter((preset): preset is StylePreset => preset !== null)]
    .slice(0, 3)

  const plans: Array<Pick<ArtDirection, 'label' | 'why' | 'tone' | 'density' | 'decor'>> = [
    {
      label: '稳妥可信',
      why: '汇报/复盘/对外材料：沿用基准风格，信息密度正常，最不容易出错',
      tone: 'light',
      density: 'normal',
      decor: base.decor,
    },
    {
      label: '高对比',
      why: '发布会/路演/会场投影：深色底 + 强强调色，远看也有焦点',
      tone: 'dark',
      density: 'normal',
      decor: styles[1]?.decor ?? 'block',
    },
    {
      label: '留白编辑感',
      why: '品牌/杂志/观点稿：更松的留白 + 去掉装饰，靠标题和图片立住',
      tone: 'light',
      density: 'airy',
      decor: 'none',
    },
  ]

  return styles.map((preset, index) => {
    const plan = plans[index] ?? plans[0]!
    return {
      id: `dir-${index + 1}`,
      label: plan.label,
      why: plan.why,
      style: preset.id,
      tone: plan.tone,
      density: plan.density,
      decor: plan.decor,
      sample: sampleOf(preset),
    }
  })
}
