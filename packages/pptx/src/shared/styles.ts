// ─── 风格预设：内容 → 风格，不依赖模板 ────────────────────────────────
//
// 没有模板不等于没有风格。这里给的是"设计系统"而不是版式文件：
// 配色槽位 + 字体对 + 字号阶梯 + 圆角/装饰规则 + 适合什么内容。
//
// 预设就是内置的 StyleSpec（source: 'builtin'）：字段与 shared/style-spec.ts
// 完全一致，校验规则也在那边，不另造一套数据结构。
// 给 Agent 看的「气质 / 适合 / 避免 / 替代」在 shared/preset-guides.ts，
// 不进入 StyleSpec（渲染不需要）。
//
// 模型按内容挑一个预设（`pptx_check({styles:true})` 能列出全部），
// 版式函数（shared/layouts.ts）再按这套 token 把内容摆成页面。
// 想换皮只换预设名，版式和内容不动。

import type {
  StyleDecor,
  StylePalette,
  StyleScale,
  StyleSpec,
} from './style-spec'
import { guideOf } from './preset-guides'

export type { StylePalette, StyleScale, StyleDecor, StyleSpec }

export interface StylePreset extends StyleSpec {
  source: 'builtin'
}

/**
 * 预设里的字体一律写「可直接落盘的跨平台安全名」：
 *   - Latin 标题 Arial / Georgia，CJK 用 Microsoft YaHei；
 *   - 不再写 Helvetica Neue / Inter / PingFang SC 这类会被静默替换的名字
 *     （被替换掉的旧名字在 fonts.ts 里仍有 FALLBACKS 兜底）。
 *
 * scenes 是「任务场景标签」（8 个固定值，见 style-spec.ts）；视觉方向家族在
 * preset-guides.ts 的 visualFamily，两者不混用。
 *
 * 旧 6 套（consulting-navy / tech-dark / editorial-warm / minimal-mono /
 * fresh-teal / bold-red）的视觉字段已冻结（tests/fixtures/preset-baseline.json）：
 * 只允许补 scenes 这类不影响渲染的 metadata，不允许加 chart.series。
 */
export const STYLE_PRESETS: readonly StylePreset[] = [
  {
    v: 1,
    id: 'consulting-navy',
    label: '咨询深蓝',
    source: 'builtin',
    scenes: ['business', 'finance'],
    palette: {
      bg: '#0E1A2B',
      bgContent: '#FFFFFF',
      ink: '#FFFFFF',
      inkOnLight: '#0E1A2B',
      muted: '#9FB0C6',
      mutedOnLight: '#4B5563',
      accent: '#FFB000',
      accentSoft: '#FFF4DE',
      card: '#F4F6F8',
      border: '#D8DEE6',
      onAccent: '#0E1A2B',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 64, h1: 36, number: 44, h2: 20, body: 18, caption: 12 },
    radius: 12,
    decor: 'line',
    layouts: ['cover_typography_hero', 'three_column_cards', 'kpi_cards_row', 'two_by_two_grid'],
  },
  {
    v: 1,
    id: 'tech-dark',
    label: '科技暗色',
    source: 'builtin',
    scenes: ['tech', 'business'],
    palette: {
      bg: '#0B0F14',
      bgContent: '#11161D',
      ink: '#F2F5F8',
      inkOnLight: '#F2F5F8',
      muted: '#8494A7',
      mutedOnLight: '#8494A7',
      accent: '#3DDC97',
      accentSoft: '#12241D',
      card: '#151B23',
      border: '#25303C',
      onAccent: '#0B0F14',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 68, h1: 36, number: 56, h2: 20, body: 17, caption: 12 },
    radius: 16,
    decor: 'block',
    layouts: ['cover_dark_minimal', 'hero_big_number', 'kpi_cards_row', 'timeline_horizontal'],
  },
  {
    v: 1,
    id: 'editorial-warm',
    label: '杂志暖橙',
    source: 'builtin',
    scenes: ['creative'],
    palette: {
      bg: '#FBF7F0',
      bgContent: '#FBF7F0',
      ink: '#2B2118',
      inkOnLight: '#2B2118',
      muted: '#8A7B6B',
      mutedOnLight: '#6B5D4F',
      accent: '#E4572E',
      accentSoft: '#FBE6DE',
      card: '#FFFFFF',
      border: '#E7DCCB',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Georgia', body: 'Microsoft YaHei' },
    scale: { cover: 62, h1: 34, number: 48, h2: 19, body: 17, caption: 12 },
    radius: 4,
    decor: 'line',
    layouts: ['cover_magazine', 'cover_split_image', 'left_text_right_image', 'two_column_comparison'],
  },
  {
    v: 1,
    id: 'minimal-mono',
    label: '极简黑白',
    source: 'builtin',
    scenes: ['education', 'print', 'business'],
    palette: {
      bg: '#FFFFFF',
      bgContent: '#FFFFFF',
      ink: '#111111',
      inkOnLight: '#111111',
      muted: '#7A7A7A',
      mutedOnLight: '#6A6A6A',
      accent: '#111111',
      accentSoft: '#F0F0F0',
      card: '#FAFAFA',
      border: '#DCDCDC',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 58, h1: 32, number: 44, h2: 18, body: 16, caption: 11 },
    radius: 0,
    decor: 'none',
    layouts: ['cover_typography_hero', 'two_column_comparison', 'timeline_horizontal', 'hero_big_number'],
  },
  {
    v: 1,
    id: 'fresh-teal',
    label: '清新青绿',
    source: 'builtin',
    scenes: ['education', 'health'],
    palette: {
      bg: '#0F3D3E',
      bgContent: '#FFFFFF',
      ink: '#FFFFFF',
      inkOnLight: '#12333A',
      muted: '#A8C7C8',
      mutedOnLight: '#4B666A',
      accent: '#2EC4B6',
      accentSoft: '#E3F8F6',
      card: '#F2FAF9',
      border: '#CFE7E4',
      onAccent: '#0F3D3E',
    },
    font: { title: 'Microsoft YaHei', body: 'Microsoft YaHei' },
    scale: { cover: 60, h1: 34, number: 46, h2: 20, body: 18, caption: 12 },
    radius: 20,
    decor: 'block',
    layouts: ['cover_split_color', 'three_column_cards', 'hero_big_number', 'closing_cta'],
  },
  {
    v: 1,
    id: 'bold-red',
    label: '冲击红',
    source: 'builtin',
    scenes: ['creative', 'business'],
    palette: {
      bg: '#1A0F12',
      bgContent: '#FFFFFF',
      ink: '#FFFFFF',
      inkOnLight: '#1A0F12',
      muted: '#C9AEB3',
      mutedOnLight: '#5A4A4E',
      accent: '#E01A3C',
      accentSoft: '#FCE4E8',
      card: '#F7F2F3',
      border: '#E6D6D9',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 76, h1: 40, number: 60, h2: 22, body: 18, caption: 12 },
    radius: 8,
    decor: 'block',
    layouts: ['cover_dark_minimal', 'hero_big_number', 'kpi_cards_row', 'closing_cta'],
  },
  // ─── P1 新增 4 套（P1-A：补齐浅色商务 / 财务数据 / 学术 / 政务方向） ──
  {
    v: 1,
    id: 'corporate-light',
    label: '清爽商务',
    source: 'builtin',
    scenes: ['business', 'finance', 'print'],
    palette: {
      bg: '#FFFFFF',
      bgContent: '#FFFFFF',
      ink: '#0B1B33',
      inkOnLight: '#0B1B33',
      muted: '#475569',
      mutedOnLight: '#475569',
      accent: '#2563EB',
      accentSoft: '#EFF6FF',
      card: '#F8FAFC',
      border: '#DCE3EC',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 60, h1: 34, number: 46, h2: 20, body: 17, caption: 12 },
    chart: { series: ['#2563EB', '#0F766E', '#D97706', '#7C3AED', '#64748B'] },
    radius: 8,
    decor: 'line',
    layouts: ['cover_typography_hero', 'three_column_cards', 'kpi_cards_row', 'two_column_comparison'],
  },
  {
    v: 1,
    id: 'finance-clean',
    label: '数据克制',
    source: 'builtin',
    scenes: ['finance', 'business'],
    palette: {
      bg: '#F8FAFC',
      bgContent: '#FFFFFF',
      ink: '#111827',
      inkOnLight: '#111827',
      muted: '#5B6472',
      mutedOnLight: '#5B6472',
      accent: '#0F766E',
      accentSoft: '#E6F4F1',
      card: '#F1F5F9',
      border: '#CBD5E1',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Arial', body: 'Microsoft YaHei' },
    scale: { cover: 54, h1: 32, number: 48, h2: 18, body: 15, caption: 11 },
    chart: { series: ['#0F766E', '#1D4ED8', '#B45309', '#6D28D9', '#64748B'] },
    radius: 4,
    decor: 'none',
    layouts: ['data_table', 'chart_with_insight', 'kpi_cards_row', 'two_column_comparison'],
  },
  {
    v: 1,
    id: 'academic',
    label: '学术严谨',
    source: 'builtin',
    scenes: ['education', 'print'],
    palette: {
      bg: '#FCFBF7',
      bgContent: '#FCFBF7',
      ink: '#1C1C1A',
      inkOnLight: '#1C1C1A',
      muted: '#5C5A54',
      mutedOnLight: '#5C5A54',
      accent: '#7C2D12',
      accentSoft: '#F5E9E3',
      card: '#FFFFFF',
      border: '#DFD9CC',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Georgia', body: 'Microsoft YaHei' },
    scale: { cover: 58, h1: 32, number: 42, h2: 18, body: 16, caption: 11 },
    chart: { series: ['#7C2D12', '#1F4E79', '#4D7C0F', '#8A6A2F', '#5B5F66'] },
    radius: 0,
    decor: 'none',
    layouts: ['title_and_bullets', 'two_column_comparison', 'data_table', 'quote'],
  },
  {
    v: 1,
    id: 'government-formal',
    label: '政务红金',
    source: 'builtin',
    scenes: ['gov'],
    palette: {
      bg: '#FFF7EE',
      bgContent: '#FFFDF9',
      ink: '#3A1215',
      inkOnLight: '#2B1416',
      muted: '#7A4B45',
      mutedOnLight: '#6B4A45',
      accent: '#C8102E',
      accentSoft: '#FBE9EC',
      card: '#FFFFFF',
      border: '#E8D6C6',
      onAccent: '#FFFFFF',
    },
    font: { title: 'Georgia', body: 'Microsoft YaHei' },
    scale: { cover: 60, h1: 34, number: 46, h2: 20, body: 17, caption: 12 },
    chart: { series: ['#C8102E', '#A16207', '#1F4E79', '#4B5563', '#7C2D12'] },
    radius: 4,
    decor: 'line',
    layouts: ['cover_typography_hero', 'title_and_bullets', 'two_column_comparison', 'kpi_cards_row'],
  },
]

const BY_ID = new Map(STYLE_PRESETS.map((preset) => [preset.id, preset]))

/** 默认预设：商务汇报，最稳。 */
export const DEFAULT_PRESET = 'consulting-navy'

/** 预设名（大小写/空格宽容）→ 预设；未知返回 null。 */
export function findPreset(name: unknown): StylePreset | null {
  if (typeof name !== 'string') return null
  const key = name.trim().toLowerCase().replace(/\s+/g, '-')
  const direct = BY_ID.get(key)
  if (direct) return direct
  for (const preset of STYLE_PRESETS) {
    if (preset.label === name || preset.id.replace(/-/g, '') === key.replace(/-/g, '')) return preset
  }
  return null
}

/** 预设里所有会被画上去的颜色（off-palette 检查用）。 */
export function presetColors(preset: StyleSpec): string[] {
  const p = preset.palette
  const out: Array<string | undefined> = [
    p.bg,
    p.bgContent,
    p.ink,
    p.inkOnLight,
    p.muted,
    p.mutedOnLight,
    p.accent,
    p.accentSoft,
    p.card,
    p.border,
    p.onAccent,
  ]
  if (preset.backgrounds) out.push(...Object.values(preset.backgrounds))
  if (preset.chart) out.push(...preset.chart.series)
  return [...new Set(out.filter((hex): hex is string => typeof hex === 'string'))]
}

/** 给模型看的预设清单（一次列完，别让模型猜）。 */
export function presetsGuide(): string {
  const lines = [
    `风格预设（${STYLE_PRESETS.length} 套，按内容选一个，\`pptx_create({style})\` 传 id；不传默认 ${DEFAULT_PRESET}）：`,
  ]
  for (const preset of STYLE_PRESETS) {
    const p = preset.palette
    const guide = guideOf(preset.id)
    const head = guide
      ? `${preset.id}（${preset.label}）· ${guide.visualFamily}：${guide.description}`
      : `${preset.id}（${preset.label}）`
    const preferredLayouts = guide?.layoutPreferences ?? preset.layouts
    lines.push(
      `- ${head}\n` +
        (guide
          ? `    适合：${guide.suitableFor.join(' / ')} ｜ 避免：${guide.avoidFor.join(' / ')}\n` +
            `    视觉特征：${guide.visualTraits.join(' · ')}\n`
          : '') +
        (preset.scenes?.length ? `    场景标签：${preset.scenes.join(' / ')}\n` : '') +
        `    推荐版式（advisory，不是限制）：${preferredLayouts.join(' ')}\n` +
        `    关键 token：背景 ${p.bg} / 内容页 ${p.bgContent} / 强调 ${p.accent} / 卡片 ${p.card} · ` +
        `字体 标题 ${preset.font.title} / 正文 ${preset.font.body} · 标题 ${preset.scale.cover}/${preset.scale.h1}pt\n` +
        (guide ? `    替代：${guide.alternatives.join(' / ')}` : ''),
    )
  }
  lines.push(
    '要改风格就传对象覆盖（不写完整 StyleSpec，也不要用 style.md 当设计源）：' +
      '`{ preset: "consulting-navy", colors: { accent: "#0F766E" }, font: { title: "Georgia" } }`；' +
      '可选 backgrounds（cover/content/section/closing）与 chart.series（图表系列色）。' +
      'style.md 纯文本只按取色做调色板检查，不参与配色/版式设计。',
  )
  return lines.join('\n')
}
