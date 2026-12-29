// ─── 全 25 版式的最小样板页（P3-B 覆盖矩阵用） ────────────────────────
//
// 每个固定版式一页，内容最小但包含该版式需要的字段与 CJK/Latin 混排，
// 用于验证：StyleSpec token 消费（L1）、几何/溢出（L2/L3）。
// 新增参数化固定版式（P3-C）在 LAYOUT_SAMPLE_PAGES 追加对应 params 样板。

export const TINY_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAYAAAA/xl1SAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAECSURBVHic7dIxAcAgAMAwwL9KLk4cDBk9lijo0bnP/QZEVh3AvxmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUk9L2MEbX89qCAAAAAASUVORK5CYII='

const png = TINY_IMAGE

export const ORG_CHART_SAMPLE_PAGE = {
  layout: 'org_chart',
  type: 'content',
  title: '组织架构 Org chart',
  params: {
    items: [
      {
        name: '陈静',
        role: '总经理',
        note: '区域运营',
        children: [
          {
            name: '李航',
            role: '销售总监',
            note: '华东 / 华南',
            children: [
              { name: '王敏', role: '华东经理' },
              { name: '赵磊', role: '华南经理' },
            ],
          },
          {
            name: '周婷',
            role: '运营总监',
            note: '交付 / 客服',
            children: [
              { name: '孙博', role: '交付经理' },
              { name: '吴倩', role: '客服经理' },
            ],
          },
          {
            name: '顾明',
            role: '财务总监',
            children: [{ name: '林悦', role: '财务经理' }],
          },
        ],
      },
    ],
  },
}

export const ROADMAP_SAMPLE_PAGE = {
  layout: 'roadmap',
  type: 'content',
  title: '实施路线图 Roadmap',
  params: {
    phases: [
      { name: '启动', period: '2026 Q1', items: ['需求调研', '架构设计', '试点团队'] },
      { name: '试点', period: '2026 Q2', items: ['核心功能', 'A/B 验证', '反馈收集'] },
      { name: '推广', period: '2026 Q3', items: ['全量上线', '培训体系', '指标看板'] },
    ],
  },
}

export const LAYOUT_SAMPLE_PAGES = [
  {
    layout: 'cover_typography_hero',
    page: { layout: 'cover_typography_hero', type: 'cover', title: '封面 Cover 示例', subtitle: 'FY26 Q3 汇报', kicker: 'CONFIDENTIAL' },
  },
  {
    layout: 'cover_dark_minimal',
    page: { layout: 'cover_dark_minimal', type: 'cover', title: '暗色极简 Cover', subtitle: 'Minimal dark' },
  },
  {
    layout: 'cover_split_color',
    page: { layout: 'cover_split_color', type: 'cover', title: '分色封面 Split', subtitle: 'Brand', items: [{ value: '2026' }] },
  },
  {
    layout: 'cover_magazine',
    page: { layout: 'cover_magazine', type: 'cover', title: '杂志封面 Magazine', subtitle: 'Issue 01', kicker: 'Editorial' },
  },
  {
    layout: 'cover_split_image',
    page: { layout: 'cover_split_image', type: 'cover', title: '左文右图 Cover', subtitle: 'Image split', image: png },
  },
  {
    layout: 'cover_full_image_overlay',
    page: { layout: 'cover_full_image_overlay', type: 'cover', title: '全图封面 Overlay', subtitle: 'Full image', image: png },
  },
  {
    layout: 'section_divider',
    page: { layout: 'section_divider', type: 'section', title: '章节 Section 01', subtitle: '章节说明', kicker: 'PART 01', items: [{ value: '01' }] },
  },
  {
    layout: 'three_column_cards',
    page: {
      layout: 'three_column_cards',
      type: 'content',
      title: '三栏卡片 Three cards',
      items: [
        { value: '+31%', title: '燃油', note: '2024 vs 2022' },
        { value: '+18%', title: '人力', note: '同比上升' },
        { value: '-22%', title: '运价', note: '回落' },
      ],
    },
  },
  {
    layout: 'agenda',
    page: {
      layout: 'agenda',
      type: 'content',
      title: '议程 Agenda',
      items: [
        { title: '背景与目标', note: 'Background' },
        { title: '核心发现', note: 'Findings' },
        { title: '下一步计划', note: 'Next steps' },
      ],
    },
  },
  {
    layout: 'quote',
    page: { layout: 'quote', type: 'content', title: '好的设计是看不见的', subtitle: '— 某人' },
  },
  {
    layout: 'image_grid',
    page: {
      layout: 'image_grid',
      type: 'content',
      title: '图片网格 Image grid',
      images: [png, png, png],
      items: [{ title: '图一' }, { title: '图二' }, { title: '图三' }],
    },
  },
  {
    layout: 'team_grid',
    page: {
      layout: 'team_grid',
      type: 'content',
      title: '团队 Team',
      items: [
        { title: '张三', note: '负责人' },
        { title: '李四', note: '设计' },
        { title: '王五', note: '工程' },
      ],
    },
  },
  {
    layout: 'before_after',
    page: {
      layout: 'before_after',
      type: 'content',
      title: '改造前后 Before / After',
      items: [
        { title: '之前', value: '3 天', note: '手工汇总' },
        { title: '之后', value: '2 小时', note: '自动汇总' },
      ],
    },
  },
  {
    layout: 'kpi_cards_row',
    page: {
      layout: 'kpi_cards_row',
      type: 'data',
      title: '核心指标 KPI',
      items: [
        { value: '31%', title: '燃油', note: '同比' },
        { value: '18%', title: '人力', note: '同比' },
        { value: '12%', title: '其他', note: '持平' },
      ],
      body: '总体成本上升 12%',
    },
  },
  {
    layout: 'chart_with_insight',
    page: {
      layout: 'chart_with_insight',
      type: 'data',
      title: '成本结构 Chart',
      items: [
        { value: '+31%', title: '燃油', note: '2024 vs 2022' },
        { value: '+18%', title: '人力', note: '2024 vs 2022' },
        { value: '12%', title: '其他', note: '持平' },
      ],
      body: ['燃油与人力是主要成本来源'],
    },
  },
  {
    layout: 'data_table',
    page: {
      layout: 'data_table',
      type: 'data',
      title: '区域对比 Table',
      body: ['项目', '数值', '说明'],
      items: [
        { title: '华东', value: '+12%', note: '增长' },
        { title: '华南', value: '-8%', note: '承压' },
        { title: '华北', value: '+5%', note: '稳定' },
      ],
    },
  },
  {
    layout: 'hero_big_number',
    page: { layout: 'hero_big_number', type: 'data', title: '关键数字 Big number', items: [{ value: '31%', title: '毛利率' }], body: ['同比下降 12 个百分点'] },
  },
  {
    layout: 'two_column_comparison',
    page: {
      layout: 'two_column_comparison',
      type: 'content',
      title: '方案对比 Compare',
      items: [
        { title: '方案 A', value: '快', note: '成本高' },
        { title: '方案 B', value: '稳', note: '成本低' },
      ],
    },
  },
  {
    layout: 'two_by_two_grid',
    page: {
      layout: 'two_by_two_grid',
      type: 'content',
      title: '四项要点 Grid',
      items: [
        { title: '要点一', note: '说明一' },
        { title: '要点二', note: '说明二' },
        { title: '要点三', note: '说明三' },
        { title: '要点四', note: '说明四' },
      ],
    },
  },
  {
    layout: 'timeline_horizontal',
    page: {
      layout: 'timeline_horizontal',
      type: 'content',
      title: '时间线 Timeline',
      items: [
        { value: 'Q1', title: '启动', note: '调研' },
        { value: 'Q2', title: '试点', note: '验证' },
        { value: 'Q3', title: '推广', note: '上线' },
      ],
    },
  },
  {
    layout: 'title_and_bullets',
    page: { layout: 'title_and_bullets', type: 'content', title: '要点列表 Bullets', body: ['第一条要点', '第二条要点', '第三条要点'] },
  },
  {
    layout: 'left_text_right_image',
    page: { layout: 'left_text_right_image', type: 'content', title: '图文并排 Image + Text', body: ['左侧正文要点', '第二条说明'], image: png },
  },
  {
    layout: 'full_image_text_overlay',
    page: { layout: 'full_image_text_overlay', type: 'content', title: '整图文字 Overlay', image: png, body: ['底部文字带说明'] },
  },
  {
    layout: 'closing_thank_you',
    page: { layout: 'closing_thank_you', type: 'closing', title: '谢谢 Thank you', subtitle: 'Q & A' },
  },
  {
    layout: 'closing_cta',
    page: { layout: 'closing_cta', type: 'closing', title: '开始行动 CTA', subtitle: 'Next step', items: [{ value: '立即开始' }] },
  },
  {
    layout: 'org_chart',
    page: ORG_CHART_SAMPLE_PAGE,
  },
  {
    layout: 'roadmap',
    page: ROADMAP_SAMPLE_PAGE,
  },
]

export const COVERAGE_PRESETS = [
  'corporate-light',
  'consulting-navy',
  'bold-red',
]
