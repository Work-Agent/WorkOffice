// ─── P1 样板页（10 套预设 × 5 类页型共用同一内容） ─────────────────────
//
// 用途：tests/preset-samples.test.mjs（L1–L3）与 benchmarks/style-samples.mjs（L4）。
// 内容固定，跨预设可比；不要为了某个预设单独改文案。

export const STYLE_SAMPLE_PAGES = [
  {
    layout: 'cover_typography_hero',
    type: 'cover',
    title: '2026 年度经营复盘',
    subtitle: 'FY26 Q3 · 董事会汇报',
    kicker: 'CONFIDENTIAL',
  },
  {
    layout: 'three_column_cards',
    type: 'content',
    title: '三个关键变化',
    items: [
      { value: '+31%', title: '燃油成本', note: '2024 vs 2022' },
      { value: '+18%', title: '人力成本', note: '同比上升' },
      { value: '-22%', title: '即期运价', note: '回落明显' },
    ],
  },
  {
    layout: 'chart_with_insight',
    type: 'data',
    title: '成本结构变化',
    nativeChart: true,
    items: [
      { value: '+31%', title: '燃油', note: '2024 vs 2022' },
      { value: '+18%', title: '人力', note: '2024 vs 2022' },
      { value: '+12%', title: '其他', note: '基本持平' },
    ],
    body: ['燃油与人力是主要成本来源'],
  },
  {
    layout: 'two_column_comparison',
    type: 'content',
    title: '改造前后对比',
    items: [
      { title: '之前', value: '3 天', note: '手工汇总，重复劳动' },
      { title: '之后', value: '2 小时', note: '自动汇总，实时更新' },
    ],
  },
  {
    layout: 'closing_thank_you',
    type: 'closing',
    title: '谢谢',
    subtitle: 'Q & A',
  },
]

export const STYLE_SAMPLE_PRESET_IDS = [
  'consulting-navy',
  'tech-dark',
  'editorial-warm',
  'minimal-mono',
  'fresh-teal',
  'bold-red',
  'corporate-light',
  'finance-clean',
  'academic',
  'government-formal',
]

export const OLD_PRESET_IDS = STYLE_SAMPLE_PRESET_IDS.slice(0, 6)
export const NEW_PRESET_IDS = STYLE_SAMPLE_PRESET_IDS.slice(6)
