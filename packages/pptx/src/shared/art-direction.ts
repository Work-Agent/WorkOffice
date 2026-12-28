// ─── 多方案 Art Direction ────────────────────────────────────────────
//
// 写整份 deck 前，先给 2–3 个“方向”让用户选：风格 + 明暗 + 密度 + 装饰。
// 只出封面 + 一页正文样板，不生成全 deck；选定后再展开 pages。
//
// 方向是「可执行的风格变体推荐」，不是第二套预设系统：
//   - 每个方向都引用一个存在的内置预设（style 字段），不凭空生成风格；
//   - 不改任何预设对象，也不新增 StyleSpec 字段；tone/density/decor 是页级参数；
//   - 方向由「基准 → 对比搭档」映射（PARTNERS）派生，同一输入永远返回同一组方向。
//
// 另一个表是 SCENE_RECOMMENDATIONS：任务场景（scenes）→ 默认预设 + 备选。
// 它只是推荐排序，不是白名单/适用范围限制。

import { DEFAULT_PRESET, findPreset, STYLE_PRESETS, type StylePreset } from './styles'
import { STYLE_SCENES, type StyleScene, type StyleSpec } from './style-spec'

export type DirectionTone = 'light' | 'dark'
export type DirectionDensity = 'airy' | 'normal' | 'dense'
export type DirectionDecor = 'none' | 'line' | 'block'

export interface ArtDirection {
  /** 稳定 id（用于用户回选：「用 dir-2」） */
  id: string
  label: string
  /** 什么内容适合这个方向 */
  why: string
  /** 风格预设 id（必须是存在的内置预设） */
  style: string
  tone: DirectionTone
  density: DirectionDensity
  decor: DirectionDecor
  /** 简短视觉差异说明（相对基准方向，给 check styles / 用户看） */
  differences: string[]
  /** 样板建议：一页封面 + 一页正文 */
  sample: { cover: string; content: string }
}

/**
 * 基准预设 → 两个对比搭档：[dir-2 高对比方向, dir-3 留白编辑方向]。
 * 旧 6 套保持原 CONTRAST_ORDER 的派生结果（行为不变）；
 * 新增 4 套按视觉差异手选搭档（见每条注释）。
 */
export const PARTNERS: Readonly<Record<string, readonly [string, string]>> = {
  'consulting-navy': ['tech-dark', 'editorial-warm'],
  'tech-dark': ['consulting-navy', 'editorial-warm'],
  'editorial-warm': ['consulting-navy', 'tech-dark'],
  'minimal-mono': ['consulting-navy', 'tech-dark'],
  'fresh-teal': ['consulting-navy', 'tech-dark'],
  'bold-red': ['consulting-navy', 'tech-dark'],
  // 浅色蓝商务 → 深色琥珀商务 + 米白衬线学术（明暗/圆角/字体全换）
  'corporate-light': ['consulting-navy', 'academic'],
  // 冷灰青绿数据风 → 深色琥珀商务 + 暖白衬线编辑（换色温与字体）
  'finance-clean': ['consulting-navy', 'editorial-warm'],
  // 米白衬线学术 → 深色商务 + 白底蓝强调浅色商务（与暖色系拉开）
  academic: ['consulting-navy', 'corporate-light'],
  // 米白红金政务 → 暗底冲击红 + 黑白极简（正式 vs 高对比/极简）
  'government-formal': ['bold-red', 'minimal-mono'],
}

export interface SceneRecommendation {
  scene: StyleScene
  /** 该任务场景的默认推荐预设 id */
  default: string
  /** 备选预设 id（至少 1 个，不含 default） */
  alternatives: string[]
  /** 推荐依据（视觉/场景角度，不是白名单限制） */
  why: string
}

/**
 * 8 个任务场景（`StyleSpec.scenes`）→ 默认预设 + 备选。
 * 只是推荐排序：Agent 仍可按内容/受众/品牌选其他合法预设。
 */
export const SCENE_RECOMMENDATIONS: Readonly<Record<StyleScene, SceneRecommendation>> = {
  business: {
    scene: 'business',
    default: 'corporate-light',
    alternatives: ['consulting-navy', 'minimal-mono'],
    why: '浅色商务最通用；需要暗场/可信数据可换深蓝，内部评审可换极简黑白',
  },
  finance: {
    scene: 'finance',
    default: 'finance-clean',
    alternatives: ['corporate-light', 'consulting-navy'],
    why: '冷灰低装饰适合表格与数字对齐；对外可换浅色商务，董事会可换深蓝',
  },
  gov: {
    scene: 'gov',
    default: 'government-formal',
    alternatives: ['consulting-navy', 'academic'],
    why: '米白中国红契合法定公文与党建场景；需要稳重可换深蓝，需要严谨可换学术',
  },
  tech: {
    scene: 'tech',
    default: 'tech-dark',
    alternatives: ['corporate-light', 'bold-red'],
    why: '暗场科技适合发布/方案投影；亮场打印可换浅色商务，发布会可换冲击红',
  },
  education: {
    scene: 'education',
    default: 'academic',
    alternatives: ['minimal-mono', 'fresh-teal'],
    why: '衬线低饱和适合课堂/研究；打印稿可换极简黑白，培训分享可换清新青绿',
  },
  creative: {
    scene: 'creative',
    default: 'editorial-warm',
    alternatives: ['bold-red', 'fresh-teal'],
    why: '暖白编辑感适合品牌叙事；主张优先可换冲击红，轻松分享可换清新青绿',
  },
  health: {
    scene: 'health',
    default: 'fresh-teal',
    alternatives: ['corporate-light', 'minimal-mono'],
    why: '青绿亲和可信；偏专业克制可换浅色商务，制度/学术材料可换极简黑白',
  },
  print: {
    scene: 'print',
    default: 'minimal-mono',
    alternatives: ['academic', 'corporate-light'],
    why: '黑白无装饰最省墨、层级最稳；正式文档可换学术，需要一点品牌色可换浅色商务',
  },
}

/** 按场景取推荐（未知值返回 null）。 */
export function sceneRecommendation(scene: unknown): SceneRecommendation | null {
  if (typeof scene !== 'string') return null
  const key = scene.trim().toLowerCase() as StyleScene
  return (STYLE_SCENES as readonly string[]).includes(key) ? SCENE_RECOMMENDATIONS[key] : null
}

/** 按固定场景顺序列出 8 条推荐。 */
export function sceneRecommendations(): SceneRecommendation[] {
  return STYLE_SCENES.map((scene) => SCENE_RECOMMENDATIONS[scene])
}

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

function partnersOf(base: StylePreset): [StylePreset, StylePreset] {
  const paired = (PARTNERS[base.id] ?? [])
    .map((id) => findPreset(id))
    .filter((preset): preset is StylePreset => preset !== null && preset.id !== base.id)
  const others = STYLE_PRESETS.filter((preset) => preset.id !== base.id)
  const first = paired[0] ?? others[0] ?? base
  const second = paired[1] ?? others.find((preset) => preset.id !== first.id) ?? base
  return [first, second]
}

const sampleOf = (preset: StylePreset) => ({
  cover: preset.layouts.find((layout) => layout.startsWith('cover_')) ?? 'cover_typography_hero',
  content:
    preset.layouts.find((layout) => !layout.startsWith('cover_') && !layout.startsWith('closing_')) ??
    'three_column_cards',
})

/** 从实际 token 算出方向相对基准的视觉差异（用于输出说明，不参与渲染）。 */
function differencesOf(
  base: StyleSpec,
  partner: StylePreset,
  plan: { tone: DirectionTone; density: DirectionDensity; decor: DirectionDecor },
  index: number,
): string[] {
  if (index === 0) return ['基准方向：沿用当前预设的配色与字体，明暗正常、密度 normal']
  const diffs: string[] = []
  if (plan.tone === 'dark') diffs.push('明暗：dark（翻转背景/文字明暗）')
  if (plan.density !== 'normal') diffs.push(`密度：${plan.density}`)
  if (plan.decor !== base.decor) diffs.push(`装饰：${base.decor} → ${plan.decor}`)
  if (partner.palette.accent !== base.palette.accent)
    diffs.push(`强调色：${base.palette.accent} → ${partner.palette.accent}`)
  if (partner.palette.bgContent !== base.palette.bgContent)
    diffs.push(`内容页底色：${base.palette.bgContent} → ${partner.palette.bgContent}`)
  if (partner.radius !== base.radius) diffs.push(`圆角：${base.radius} → ${partner.radius}`)
  if (partner.font.title !== base.font.title)
    diffs.push(`标题字体：${base.font.title} → ${partner.font.title}`)
  if (partner.scale.h1 !== base.scale.h1)
    diffs.push(`页标题字号：${base.scale.h1}pt → ${partner.scale.h1}pt`)
  return diffs
}

/**
 * 3 个方向：基准 / 高对比 / 留白编辑。风格 id 不重复；
 * 每个方向都给出 tone/density/decor，模型可直接写进对应页面。
 * 配对来自 PARTNERS（确定性；未知/缺省输入按默认预设处理）。
 */
export function artDirections(styleInput?: unknown): ArtDirection[] {
  const base = basePreset(styleInput)
  const [contrast, minimal] = partnersOf(base)
  const styles = [base, contrast, minimal]

  const plans: Array<
    Pick<ArtDirection, 'label' | 'why' | 'tone' | 'density' | 'decor'>
  > = [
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
      decor: contrast.decor,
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
      differences: differencesOf(base, preset, plan, index),
      sample: sampleOf(preset),
    }
  })
}
