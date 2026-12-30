// ─── P0/P1 真实案例脱敏 fixture（14 页，四个用户重点） ─────────────────
//
// 来源：基于 D:/A_TEST/市场部年终汇报.pptx（14 页旧输出）与合成测试数据
// D:/A_TEST/大数据分析测试数据（星澜咖啡场景）脱敏重建；保留原案例的业务重点与
// 关键数字，但作为可重复的纯结构 fixture 使用，不依赖外部 xlsx/pptx 文件。
// 用途：真实链路验收（DeckPlan → pages → quality → create → render/audit）
// + 预期失败样例（缺章节/超预算/数字单位粘连）。

export const REQUIRED_POINTS = ['年度成绩单', '会员增长', '渠道、区域与促销', '2026 规划']

const AGENDA = [
  { id: 'annual', title: '年度成绩单', pageBudget: { min: 3, target: 3, max: 3 } },
  { id: 'member', title: '会员增长', pageBudget: { min: 3, target: 3, max: 3 } },
  { id: 'channel', title: '渠道、区域与促销', pageBudget: { min: 3, target: 3, max: 3 } },
  { id: 'next', title: '2026 规划', pageBudget: { min: 2, target: 2, max: 2 } },
]

const PAGES = [
  {
    id: 'p01',
    title: '市场部年终汇报（脱敏案例）',
    type: 'cover',
    pageRole: 'cover',
    layout: 'cover_typography_hero',
    brief: '封面：年度复盘与 2026 规划',
    contentDensity: 'low',
    actual: { subtitle: '星澜咖啡 · 2025 年度复盘与 2026 规划', kicker: 'ANNUAL REVIEW' },
  },
  {
    id: 'p02',
    title: '今天汇报的四件事',
    type: 'content',
    pageRole: 'agenda',
    layout: 'agenda',
    brief: '目录：四个用户重点的入口',
    contentDensity: 'low',
    actual: {
      items: [
        { title: '年度成绩单', note: '营业额 550.4 万元、订单 9.2 万单' },
        { title: '会员增长', note: '新增会员 11,615 人，私域贡献 64.4%' },
        { title: '渠道、区域与促销', note: '华东占比 31.9%，用券订单 44.9%' },
        { title: '2026 规划', note: '四季度会员与渠道重点动作' },
      ],
    },
  },
  {
    id: 's01',
    title: '年度成绩单',
    type: 'content',
    pageRole: 'section',
    agendaId: 'annual',
    layout: 'section_divider',
    brief: 'PART 01 章节标题与说明',
    contentDensity: 'low',
    actual: { kicker: 'PART 01', subtitle: '全年营业额、订单与月度走势', items: [{ value: '01' }] },
  },
  {
    id: 'c01',
    title: '全年营业额 550.4 万元，已完成订单 9.2 万单',
    type: 'data',
    pageRole: 'data',
    agendaId: 'annual',
    layout: 'kpi_cards_row',
    keyMessage: '全年营业额与订单双增长，会员规模持续扩大',
    evidence: ['550.4 万元', '9.2 万单', '11,615 人'],
    takeaway: '下半年环比增长 13.0%，增长动力来自会员扩张与暑期旺季',
    brief: '年度核心指标总览',
    contentDensity: 'medium',
    actual: {
      kicker: '全年营业额与订单双增长，会员规模持续扩大',
      items: [
        { value: '550.4 万元', title: '营业额', note: '已完成订单实付金额' },
        { value: '9.2 万单', title: '订单', note: '92,041 单，日均约 252 单' },
        { value: '11,615 人', title: '新增会员', note: '较 2024 年增长 20.5%' },
      ],
      footnote: '下半年环比增长 13.0%，增长动力来自会员扩张与暑期旺季',
    },
  },
  {
    id: 'c02',
    title: '7 月单月营业额 53.2 万元，为全年最高',
    type: 'data',
    pageRole: 'data',
    agendaId: 'annual',
    layout: 'chart_with_insight',
    keyMessage: '7 月为全年峰值，Q3 是全年最强季度',
    evidence: ['53.2', '7 月', '150.3'],
    takeaway: 'Q4 高位企稳，但仍高于上半年任一月份',
    brief: '月度营业额走势与季度观察',
    contentDensity: 'medium',
    actual: {
      kicker: '7 月为全年峰值，Q3 是全年最强季度',
      items: [
        { value: '53.2', title: '7 月', note: '单月最高' },
        { value: '44.2', title: '8 月', note: '高位运行' },
      ],
      body: ['7 月单月营业额 53.2 万元为全年最高', 'Q3 合计 150.3 万元，是全年唯一突破 150 万元的季度。'],
      footnote: 'Q4 高位企稳，但仍高于上半年任一月份',
    },
  },
  {
    id: 's02',
    title: '会员增长',
    type: 'content',
    pageRole: 'section',
    agendaId: 'member',
    layout: 'section_divider',
    brief: 'PART 02 会员章节说明',
    contentDensity: 'low',
    actual: { kicker: 'PART 02', subtitle: '新增会员与会员价值复盘', items: [{ value: '02' }] },
  },
  {
    id: 'c03',
    title: '私域双入口带来 64.4% 的新增会员',
    type: 'data',
    pageRole: 'data',
    agendaId: 'member',
    layout: 'kpi_cards_row',
    keyMessage: '会员增长主要来自私域双入口',
    evidence: ['11,615 人', '64.4%'],
    takeaway: '第三方平台占比低，私域是增长主引擎',
    brief: '新增会员来源结构',
    contentDensity: 'medium',
    actual: {
      kicker: '会员增长主要来自私域双入口',
      items: [
        { value: '11,615 人', title: '新增会员', note: '较 2024 年增长 20.5%' },
        { value: '64.4%', title: '私域双入口', note: '微信小程序 + APP' },
        { value: '3.8%', title: '第三方平台', note: '437 人' },
      ],
      footnote: '第三方平台占比低，私域是增长主引擎',
    },
  },
  {
    id: 'c04',
    title: '会员贡献 87.8% 营业额，客单价与散客基本持平',
    type: 'data',
    pageRole: 'data',
    agendaId: 'member',
    layout: 'data_table',
    keyMessage: '会员贡献近九成营业额，价值来自规模与频次',
    evidence: ['87.8%', '59.75 元', '60.19 元'],
    takeaway: '客单价差异仅 0.7%，会员价值来自频次而非单价',
    brief: '会员与散客贡献对比',
    contentDensity: 'medium',
    actual: {
      kicker: '会员贡献近九成营业额，价值来自规模与频次',
      body: ['客群', '营业额占比', '客单价'],
      items: [
        { title: '会员', value: '87.8%', note: '客单价 59.75 元' },
        { title: '散客', value: '12.2%', note: '客单价 60.19 元' },
        { title: '差值', value: '0.7%', note: '客单价差异 0.44 元' },
      ],
      footnote: '客单价差异仅 0.7%，会员价值来自频次而非单价',
    },
  },
  {
    id: 's03',
    title: '渠道、区域与促销',
    type: 'content',
    pageRole: 'section',
    agendaId: 'channel',
    layout: 'section_divider',
    brief: 'PART 03 渠道与促销章节说明',
    contentDensity: 'low',
    actual: { kicker: 'PART 03', subtitle: '用券效率与门店区域结构', items: [{ value: '03' }] },
  },
  {
    id: 'c05',
    title: '用券订单占 44.9%，客单价被拉低 12.7%',
    type: 'data',
    pageRole: 'data',
    agendaId: 'channel',
    layout: 'kpi_cards_row',
    keyMessage: '促销券拉低客单价，需复核门槛与叠加规则',
    evidence: ['44.9%', '55.37 元', '63.41 元'],
    takeaway: '用券客单价比无券低 8.04 元',
    brief: '用券与无券订单效率对比',
    contentDensity: 'medium',
    actual: {
      kicker: '促销券拉低客单价，需复核门槛与叠加规则',
      items: [
        { value: '44.9%', title: '用券订单占比', note: '41,306 单' },
        { value: '55.37 元', title: '用券客单价', note: '合计 228.7 万元' },
        { value: '63.41 元', title: '无券客单价', note: '50,735 单' },
      ],
      footnote: '用券客单价比无券低 8.04 元',
    },
  },
  {
    id: 'c06',
    title: '800 家门店覆盖七大区，华东以 264 家居首',
    type: 'data',
    pageRole: 'data',
    agendaId: 'channel',
    layout: 'data_table',
    keyMessage: '华东与华南合计贡献超过一半营业额',
    evidence: ['264 家', '142 家', '50.1%'],
    takeaway: '七大区梯队清晰，优先保障核心区域',
    brief: '门店与区域结构',
    contentDensity: 'medium',
    actual: {
      kicker: '华东与华南合计贡献超过一半营业额',
      body: ['区域', '门店数', '营业额说明'],
      items: [
        { title: '华东', value: '264 家', note: '贡献 31.9% 营业额' },
        { title: '华南', value: '142 家', note: '占 50.1% 合计份额' },
        { title: '华北', value: '109 家', note: '营业额 76.4 万元' },
      ],
      footnote: '七大区梯队清晰，优先保障核心区域',
    },
  },
  {
    id: 's04',
    title: '2026 规划',
    type: 'content',
    pageRole: 'section',
    agendaId: 'next',
    layout: 'section_divider',
    brief: 'PART 04 2026 规划章节说明',
    contentDensity: 'low',
    actual: { kicker: 'PART 04', subtitle: '四个季度的会员与渠道重点动作', items: [{ value: '04' }] },
  },
  {
    id: 'c07',
    title: '2026 年围绕会员与渠道推进四季度行动',
    type: 'data',
    pageRole: 'data',
    agendaId: 'next',
    layout: 'timeline_horizontal',
    keyMessage: '2026 年按季度推进会员精细化与渠道提效',
    evidence: ['2026 Q1', '2026 Q2', '2026 Q3', '2026 Q4'],
    takeaway: '以 2025 年 550.4 万元营业额与 11,615 位新增会员为基数',
    brief: '2026 四季度行动路线',
    contentDensity: 'medium',
    actual: {
      kicker: '2026 年按季度推进会员精细化与渠道提效',
      items: [
        { value: '2026 Q1', title: '会员精细化', note: '黑钻/金卡分层权益试点' },
        { value: '2026 Q2', title: '渠道提效', note: '小程序自提占比提升至 20%' },
        { value: '2026 Q3', title: '旺季品牌', note: '暑期新品与跨品牌联名' },
        { value: '2026 Q4', title: '复盘与预算', note: '2027 年预算与目标' },
      ],
      footnote: '以 2025 年 550.4 万元营业额与 11,615 位新增会员为基数',
    },
  },
  {
    id: 'p14',
    title: '谢谢',
    type: 'closing',
    pageRole: 'closing',
    layout: 'closing_thank_you',
    brief: '结尾致谢与数据来源',
    contentDensity: 'low',
    actual: { subtitle: '市场部 · 2026 年 1 月', footnote: '数据来源：2025 年订单事实表、门店维度表、会员维度表' },
  },
]

export const GOOD_PLAN = {
  v: 1,
  title: '市场部年终汇报（脱敏案例）',
  goal: '复盘 2025 年经营结果并给出 2026 年增长规划',
  coreHook: '守住会员基本盘，提升渠道与促销效率',
  agenda: AGENDA,
  pages: PAGES.map(({ actual: _actual, ...planPage }) => planPage),
}

export const GOOD_PAGES = PAGES.map(({ actual, ...planPage }) => ({
  planPageId: planPage.id,
  title: planPage.title,
  type: planPage.type,
  layout: planPage.layout,
  ...(planPage.agendaId ? { agendaId: planPage.agendaId } : {}),
  ...actual,
}))

// 预期失败样例 1：四议程但会员/渠道/规划没有章节入口（旧案例问题）
export const MISSING_CHAPTER_PLAN = {
  ...GOOD_PLAN,
  pages: GOOD_PLAN.pages.filter((page) => !['s02', 's03', 's04'].includes(page.id)),
}
export const MISSING_CHAPTER_PAGES = GOOD_PAGES.filter((page) => !['s02', 's03', 's04'].includes(page.planPageId))

// 预期失败样例 2：页面预算超上限
export const OVER_BUDGET_PLAN = {
  ...GOOD_PLAN,
  agenda: GOOD_PLAN.agenda.map((item) =>
    item.id === 'annual' ? { ...item, pageBudget: { min: 2, target: 2, max: 2 } } : item,
  ),
}

// 预期失败样例 3：数字与中文单位粘连（检查原始输入应 blocking；create 自动规范化）
export const TYPO_RAW_PAGE = {
  layout: 'kpi_cards_row',
  type: 'data',
  title: '2025年度经营',
  items: [
    { value: '550.4万元', title: '营收', note: '11615人' },
    { value: '9.2万单', title: '订单', note: '第1季度' },
  ],
}
export const TYPO_NORMALIZED_PAGE = {
  layout: 'kpi_cards_row',
  type: 'data',
  title: '2025 年度经营',
  items: [
    { value: '550.4 万元', title: '营收', note: '11,615 人' },
    { value: '9.2 万单', title: '订单', note: '第 1 季度' },
  ],
}

// ─── 质量回归基准：脱敏需求输入 + 四重点完整映射 ───────────────────────
//
// 需求输入是生成/验收 DeckPlan 的业务前置（脱敏自真实 14 页案例），
// GOOD_PLAN / GOOD_PAGES 必须与它可追踪对账。

export const REQUIREMENT_INPUT = {
  title: '市场部年终汇报（脱敏案例）',
  goal: '复盘 2025 年经营结果并给出 2026 年增长规划',
  coreHook: '守住会员基本盘，提升渠道与促销效率',
  audience: '市场部与经营管理层',
  length: 14,
  requiredPoints: REQUIRED_POINTS,
  constraints: [
    '四个重点均需独立章节入口且章节标题与目录一致',
    '每个重点至少 1 张实质内容页（keyMessage/evidence/takeaway 完整）',
    '数字与中文单位按排版规范留空格；数量使用千分位',
    '图表标题不得重复页面标题；图表需说明系列/单位口径/时间范围',
  ],
}

export const POINT_MAPPING = [
  {
    point: '年度成绩单',
    agendaId: 'annual',
    sectionPageId: 's01',
    contentPageIds: ['c01', 'c02'],
    expectedLayouts: ['kpi_cards_row', 'chart_with_insight'],
  },
  {
    point: '会员增长',
    agendaId: 'member',
    sectionPageId: 's02',
    contentPageIds: ['c03', 'c04'],
    expectedLayouts: ['kpi_cards_row', 'data_table'],
  },
  {
    point: '渠道、区域与促销',
    agendaId: 'channel',
    sectionPageId: 's03',
    contentPageIds: ['c05', 'c06'],
    expectedLayouts: ['kpi_cards_row', 'data_table'],
  },
  {
    point: '2026 规划',
    agendaId: 'next',
    sectionPageId: 's04',
    contentPageIds: ['c07'],
    expectedLayouts: ['timeline_horizontal'],
  },
]

// ─── 质量回归基准：四类已知问题正反样例 ───────────────────────────────

// 1) 标题挤行 / 孤字：大字号标题在窄框内换行后末行只剩单字（create 后可复现）
export const TITLE_SQUEEZE_PAGE = {
  background: '#FFFFFF',
  elements: [
    {
      type: 'text',
      x: 100,
      y: 100,
      w: 120,
      h: 320,
      paragraphs: [
        {
          runs: [
            {
              text: '年度经营复盘与增长规划汇报总结展望工作',
              sizePt: 30,
              color: '#111111',
            },
          ],
        },
      ],
    },
  ],
}

// 2) 数字粘连：原始输入违反排版规范（check blocking；create 自动规范化）
export const TYPO_GAP_RAW = {
  title: '2025年度营收 550.4万元、订单 9.2万单、新增 11615人',
  note: '第1季度占 44.9%',
}
export const TYPO_GAP_NORMALIZED = {
  title: '2025 年度营收 550.4 万元、订单 9.2 万单、新增 11,615 人',
  note: '第 1 季度占 44.9%',
}

// 3) 卡片内容不足：卡片页只有标题/版式，缺 keyMessage/evidence/takeaway（P0/P1 应阻断）
const CARD_INSUFFICIENT_PLAN_PAGE = {
  id: 'c01',
  title: '全年营业额 550.4 万元，已完成订单 9.2 万单',
  type: 'data',
  pageRole: 'data',
  agendaId: 'annual',
  layout: 'three_column_cards',
  brief: '卡片页内容不足：只有标题，缺关键信息/证据/结论',
  contentDensity: 'medium',
}
export const CARD_INSUFFICIENT_PLAN = {
  ...GOOD_PLAN,
  pages: GOOD_PLAN.pages.map((page) =>
    page.id === 'c01' ? CARD_INSUFFICIENT_PLAN_PAGE : page,
  ),
}
export const CARD_INSUFFICIENT_PAGES = GOOD_PAGES.map((page) =>
  page.planPageId === 'c01'
    ? {
        planPageId: 'c01',
        title: CARD_INSUFFICIENT_PLAN_PAGE.title,
        type: 'data',
        layout: 'three_column_cards',
        agendaId: 'annual',
        items: [{ title: '全年营业额', note: '' }],
      }
    : page,
)

// 4) 图表标题重复：chartTitle 与页面标题相同（DeckPlan/plan+pages 应阻断）
const CHART_DUP_PLAN_TITLE = GOOD_PLAN.pages.find((page) => page.id === 'c02').title
export const CHART_DUPLICATE_TITLE_PLAN = {
  ...GOOD_PLAN,
  pages: GOOD_PLAN.pages.map((page) =>
    page.id === 'c02' ? { ...page, chartTitle: page.title } : page,
  ),
}
export const CHART_DUPLICATE_TITLE_PAGES = GOOD_PAGES.map((page) =>
  page.planPageId === 'c02'
    ? { ...page, nativeChart: true, chartTitle: CHART_DUP_PLAN_TITLE }
    : page,
)

// 图表标题正确样例：显式 chartTitle 与页面标题不同；原生图表内部只写 chartTitle
export const CHART_TITLE_OK_PAGE = {
  layout: 'chart_with_insight',
  type: 'data',
  title: '7 月单月营业额 53.2 万元，为全年最高',
  nativeChart: true,
  chartTitle: '月度营业额走势',
  items: [
    { value: '53.2', title: '7 月', note: '单月最高' },
    { value: '44.2', title: '8 月', note: '高位运行' },
  ],
  body: [
    '7 月单月营业额 53.2 万元为全年最高',
    'Q3 合计 150.3 万元，是全年唯一突破 150 万元的季度。',
  ],
  footnote: 'Q4 高位企稳，但仍高于上半年任一月份',
}
