// ─── PresetGuide：给 Agent 看的预设语义（不参与渲染） ──────────────────
//
// 与 StyleSpec 分离：
//   - StyleSpec 只保存渲染真正需要的数据（palette / font / scale / layouts…）；
//   - PresetGuide 保存「这套风格是什么气质、适合什么、不适合什么、替代选谁」，
//     由 `pptx.check({styles:true})` 输出给 Agent 做选型。
//
// `scenes`（StyleSpec 上的任务场景标签：business/finance/gov/...）与
// `visualFamily`（本文件的视觉方向家族：corporate/finance/academic/...）
// 是两个不同维度，不能混用或互相替代。

/** 视觉方向家族（评审的 10 套视觉目录对齐用，不是任务场景标签）。 */
export type VisualFamily =
  | 'corporate'
  | 'tech'
  | 'editorial'
  | 'minimal'
  | 'creative'
  | 'academic'
  | 'finance'
  | 'government'
  | 'health'
  | 'fresh'

export interface PresetGuide {
  id: string
  /** 一句话气质描述（替代原预设数据里的 when） */
  description: string
  visualFamily: VisualFamily
  visualTraits: string[]
  suitableFor: string[]
  avoidFor: string[]
  /** 推荐版式（advisory：用于排序/建议，不是白名单限制） */
  layoutPreferences: string[]
  /** 同方向/近风格替代预设 id */
  alternatives: string[]
}

export const PRESET_GUIDES: readonly PresetGuide[] = [
  {
    id: 'consulting-navy',
    description: '深色商务：深蓝底 + 单一琥珀强调色，数据可信感强',
    visualFamily: 'corporate',
    visualTraits: ['深色封面/章节', '高对比', '细线装饰', '中等圆角'],
    suitableFor: ['汇报', '复盘', '商业分析', '经营数据'],
    avoidFor: ['轻松培训', '浅色打印'],
    layoutPreferences: ['cover_typography_hero', 'org_chart', 'roadmap', 'three_column_cards', 'kpi_cards_row', 'two_by_two_grid'],
    alternatives: ['corporate-light', 'tech-dark', 'finance-clean'],
  },
  {
    id: 'tech-dark',
    description: '暗场科技：近黑底 + 亮青强调，适合投影与产品叙事',
    visualFamily: 'tech',
    visualTraits: ['暗场投影', '色块装饰', '大圆角', '高亮强调'],
    suitableFor: ['产品发布', '技术方案', '路演'],
    avoidFor: ['正式政务', '黑白打印'],
    layoutPreferences: ['cover_dark_minimal', 'hero_big_number', 'roadmap', 'kpi_cards_row', 'timeline_horizontal'],
    alternatives: ['consulting-navy', 'bold-red', 'corporate-light'],
  },
  {
    id: 'editorial-warm',
    description: '温暖编辑：暖白纸感 + 衬线标题 + 暖橙强调，图多不脏',
    visualFamily: 'editorial',
    visualTraits: ['暖白底', '衬线标题', '叙事感', '图片友好'],
    suitableFor: ['品牌', '市场', '内容策划'],
    avoidFor: ['高密度数据页', '严肃财务'],
    layoutPreferences: ['cover_magazine', 'cover_split_image', 'left_text_right_image', 'two_column_comparison'],
    alternatives: ['minimal-mono', 'corporate-light', 'academic'],
  },
  {
    id: 'minimal-mono',
    description: '极简黑白：信息优先，无装饰、直角，几乎不染色',
    visualFamily: 'minimal',
    visualTraits: ['黑白', '无装饰', '直角', '高信息密度'],
    suitableFor: ['学术', '内部评审', '制度说明', '打印稿'],
    avoidFor: ['品牌宣传', '发布会'],
    layoutPreferences: ['cover_typography_hero', 'two_column_comparison', 'timeline_horizontal', 'hero_big_number'],
    alternatives: ['academic', 'corporate-light', 'finance-clean'],
  },
  {
    id: 'fresh-teal',
    description: '清新青绿：青绿主色 + 大圆角，轻松有亲和力',
    visualFamily: 'fresh',
    visualTraits: ['青绿主色', '大圆角', '色块装饰', '轻松'],
    suitableFor: ['培训', '产品介绍', '团队分享'],
    avoidFor: ['严肃财务', '正式政务'],
    layoutPreferences: ['cover_split_color', 'three_column_cards', 'hero_big_number', 'closing_cta'],
    alternatives: ['corporate-light', 'editorial-warm'],
  },
  {
    id: 'bold-red',
    description: '冲击红：暗底 + 高饱和红，一句话主张，冲击力优先',
    visualFamily: 'creative',
    visualTraits: ['高饱和红', '暗底', '大字号', '强对比'],
    suitableFor: ['发布会', '招商', '竞选'],
    avoidFor: ['数据密集', '制度说明'],
    layoutPreferences: ['cover_dark_minimal', 'hero_big_number', 'kpi_cards_row', 'closing_cta'],
    alternatives: ['tech-dark', 'editorial-warm', 'consulting-navy'],
  },
  {
    id: 'corporate-light',
    description: '清爽商务：白底 + 蓝强调，强调品牌展示与商务叙事',
    visualFamily: 'corporate',
    visualTraits: ['浅色底', '蓝色强调', '细线装饰', '清晰层级'],
    suitableFor: ['企业汇报', '对外提案', '品牌展示', '打印友好'],
    avoidFor: ['暗场投影', '沉浸式发布会'],
    layoutPreferences: ['cover_typography_hero', 'org_chart', 'roadmap', 'three_column_cards', 'kpi_cards_row', 'two_column_comparison'],
    alternatives: ['consulting-navy', 'finance-clean', 'minimal-mono'],
  },
  {
    id: 'finance-clean',
    description: '克制数据风：冷灰白底 + 青绿强调，低装饰、紧凑、数字与表格优先',
    visualFamily: 'finance',
    visualTraits: ['低装饰', '紧凑字号', '数字优先', '冷灰层次'],
    suitableFor: ['财务分析', '经营报告', '预算汇报'],
    avoidFor: ['品牌宣传', '情绪化叙事', '创意展示'],
    layoutPreferences: ['data_table', 'chart_with_insight', 'kpi_cards_row', 'two_column_comparison'],
    alternatives: ['corporate-light', 'consulting-navy', 'minimal-mono'],
  },
  {
    id: 'academic',
    description: '学术严谨：米白纸感 + 衬线标题 + 酒红强调，无装饰直角',
    visualFamily: 'academic',
    visualTraits: ['米白底', '衬线标题', '低饱和', '无装饰直角'],
    suitableFor: ['教育', '研究', '论文/课堂', '打印'],
    avoidFor: ['发布会', '营销物料'],
    layoutPreferences: ['title_and_bullets', 'two_column_comparison', 'data_table', 'quote'],
    alternatives: ['minimal-mono', 'editorial-warm'],
  },
  {
    id: 'government-formal',
    description: '政务红金：米白底 + 中国红 + 深红文字，正式规范',
    visualFamily: 'government',
    visualTraits: ['米白底', '中国红', '方正低圆角', '细线装饰'],
    suitableFor: ['政务', '党建', '国企', '正式大会'],
    avoidFor: ['轻松团建', '创意发布'],
    layoutPreferences: ['cover_typography_hero', 'org_chart', 'title_and_bullets', 'two_column_comparison', 'kpi_cards_row'],
    alternatives: ['consulting-navy', 'academic'],
  },
]

const BY_ID = new Map(PRESET_GUIDES.map((guide) => [guide.id, guide]))

export function guideOf(id: string): PresetGuide | null {
  return BY_ID.get(id) ?? null
}
