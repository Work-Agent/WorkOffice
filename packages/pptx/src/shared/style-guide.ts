// ─── 风格选型指南（check({styles:true}) 的输出） ───────────────────────
//
// 三块，全部自包含（Agent 只看这段输出就能选风格，不需要另读静态表格）：
//   1. 场景推荐：8 个任务场景 → 默认预设 + 备选（推荐排序，不是白名单）；
//   2. 预设说明：10 套预设的 PresetGuide 摘要 + 关键 token（来自 shared/styles.ts）；
//   3. 当前风格的 3 个 artDirection（直接来自 artDirections()，不另写映射）。
//
// 数据同源：场景推荐/方向都来自 shared/art-direction.ts，预设数据来自
// shared/styles.ts + shared/preset-guides.ts；这里只负责排版成文本。

import { artDirections } from './art-direction'
import { guideOf, PRESET_GUIDES } from './preset-guides'
import { presetsGuide, STYLE_PRESETS, findPreset, DEFAULT_PRESET, type StylePreset } from './styles'
import { sceneRecommendations } from './art-direction'
import { parameterizedLayoutsGuide } from './layout-params'
import type { StyleScene } from './style-spec'

const SCENE_LABEL: Record<StyleScene, string> = {
  business: '商务汇报',
  finance: '财务数据',
  gov: '政务正式',
  tech: '科技产品',
  education: '教育研究',
  creative: '品牌创意',
  health: '医疗健康',
  print: '打印文档',
}

/** 场景快速推荐表（8 个 scene，全部来自 SCENE_RECOMMENDATIONS）。 */
export function sceneGuide(): string {
  const lines = [
    '场景推荐（按任务场景选一个默认，再按受众/品牌/输出介质换备选；推荐是排序建议，不是白名单——任何合法预设都可以用）：',
  ]
  for (const rec of sceneRecommendations()) {
    lines.push(
      `- ${rec.scene}（${SCENE_LABEL[rec.scene]}）→ 默认 ${rec.default} ｜ 备选 ${rec.alternatives.join(' / ')}` +
        `\n    ${rec.why}`,
    )
  }
  return lines.join('\n')
}

/** 当前基准风格的三个方向（直接来自 artDirections() 实际结果）。 */
export function artDirectionsGuide(styleInput?: unknown): string {
  const directions = artDirections(styleInput)
  const baseId = directions[0]?.style || DEFAULT_PRESET
  const base = findPreset(baseId)
  const requested =
    typeof styleInput === 'string' && styleInput.trim() ? styleInput.trim() : null
  const unknown =
    requested !== null && !findPreset(requested) && !/^[{[]/.test(requested)
  const lines = [
    `当前风格的 art directions：基准风格 ${baseId}${base ? `（${base.label}）` : ''}` +
      (unknown ? `（未识别的风格输入「${requested.slice(0, 40)}」，按默认 ${DEFAULT_PRESET} 生成）` : '') +
      `；共 3 个方向（同一输入结果固定；取用方式：把该方向的 style / tone / density / decor 写进页面，` +
      '或整份用该 style、个别页覆盖 tone/density/decor）：',
  ]
  for (const direction of directions) {
    lines.push(
      `- ${direction.id} ${direction.label} ｜ style ${direction.style} ｜ tone ${direction.tone} ｜ ` +
        `density ${direction.density} ｜ decor ${direction.decor}\n` +
        `    差异：${direction.differences.join('；')}\n` +
        `    适合：${direction.why}`,
    )
  }
  lines.push('已有模板或品牌规范时按模板走，可跳过方向选择。')
  return lines.join('\n')
}

/** 把三块拼成 `check({styles:true})` 的完整输出。 */
export function stylesBlock(styleInput?: unknown): string {
  return [sceneGuide(), presetsGuide(), parameterizedLayoutsGuide(), artDirectionsGuide(styleInput)].join('\n\n')
}

/** 结构化摘要（给测试/后续接口用）：guide 与预设一一对应。 */
export function presetGuideSummary(): Array<{ preset: StylePreset; guide: (typeof PRESET_GUIDES)[number] | null }> {
  return STYLE_PRESETS.map((preset) => ({ preset, guide: guideOf(preset.id) }))
}
