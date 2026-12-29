// ─── 参数化固定版式：page.params Schema 校验（P3-C） ────────────────────
//
// 只描述语义内容参数（层级/步骤/列/阶段），坐标/盒位/间距/溢出由版式代码计算。
// `validateLayoutParams` 是唯一校验入口：expandDeck（create/check 页面）与
// outline（有完整 params 时）共用；未知字段 warning、缺失/超限/非法枚举 error，
// 错误带字段路径，且**不静默截断/丢弃**（超限宁可报错）。
//
// P3-C1/C2 注册 org_chart / roadmap；后续版式在此追加 schema，不预先造通用引擎。

export interface OrgChartNode {
  /** 必填：姓名/节点名（非空） */
  name: string
  /** 可选：角色/职位 */
  role?: string
  /** 可选：补充说明 */
  note?: string
  /** 可选：下级节点 */
  children?: OrgChartNode[]
}

export interface OrgChartParams {
  /** 根节点 1 个；总节点 ≤12；深度 ≤3 */
  items: OrgChartNode[]
}

export interface RoadmapPhase {
  /** 必填：阶段名（非空） */
  name: string
  /** 可选：时间标注（如 "2026 Q1"） */
  period?: string
  /** 必填：1–4 项交付物/要点（每项非空字符串） */
  items: string[]
}

export interface RoadmapParams {
  /** 2–5 个阶段 */
  phases: RoadmapPhase[]
}

export type LayoutParams = OrgChartParams | RoadmapParams

export interface LayoutParamIssue {
  /** 字段路径：params.items[0].children[1].name */
  path: string
  message: string
}

export interface LayoutParamValidation {
  errors: LayoutParamIssue[]
  warnings: LayoutParamIssue[]
  /** 非错误提示（如可选字段省略汇总），由 expandDeck 写入 notes。 */
  notes: string[]
}

export interface PageLayoutIssue extends LayoutParamIssue {
  /** 0-based 页序 */
  page: number
}

export const PARAMETERIZED_LAYOUTS = ['org_chart', 'roadmap'] as const

const PARAMETERIZED_SET = new Set<string>(PARAMETERIZED_LAYOUTS)

export function isParameterizedLayout(layout: string | undefined): boolean {
  return typeof layout === 'string' && PARAMETERIZED_SET.has(layout)
}

export const ORG_CHART_MAX_NODES = 12
export const ORG_CHART_MAX_DEPTH = 3
export const ROADMAP_MIN_PHASES = 2
export const ROADMAP_MAX_PHASES = 5
export const ROADMAP_MAX_ITEMS = 4
/** roadmap 可读性下限（字号自适应不得低于这些值；低于时由 fit 校验报错建议拆页）。 */
export const ROADMAP_MIN_NAME_PT = 16
export const ROADMAP_MIN_ITEM_PT = 12
export const ROADMAP_MIN_PERIOD_PT = 12
export const ROADMAP_CARD_TOP = 180
export const ROADMAP_CARD_HEIGHT = 460

export interface RoadmapMetrics {
  gap: number
  colWidth: number
  pad: number
  headerHeight: number
  innerWidth: number
  itemsHeight: number
}

/** roadmap 几何（Builder 与 fit 校验共用同一组数值，避免验证/渲染漂移）。 */
export function roadmapMetrics(phaseCount: number): RoadmapMetrics {
  const n = phaseCount
  const contentWidth = 1120
  const gap = n <= 2 ? 32 : n === 3 ? 24 : n === 4 ? 20 : 16
  const colWidth = Math.floor((contentWidth - gap * (n - 1)) / n)
  const pad = n >= 4 ? 16 : 24
  const headerHeight = n >= 5 ? 104 : 112
  const innerWidth = colWidth - pad * 2
  const itemsHeight = ROADMAP_CARD_HEIGHT - pad * 2 - headerHeight - 20
  return { gap, colWidth, pad, headerHeight, innerWidth, itemsHeight }
}

export interface ParameterizedLayoutGuide {
  layout: string
  label: string
  purpose: string
  paramsShape: string
  limits: string
  selection: string
}

/** Agent 选型指南（check({styles:true}) 输出；不参与渲染）。 */
export const PARAMETERIZED_LAYOUT_GUIDES: readonly ParameterizedLayoutGuide[] = [
  {
    layout: 'org_chart',
    label: '组织架构',
    purpose: '组织架构 / 团队层级 / 汇报关系',
    paramsShape: 'params.items: [{ name, role?, note?, children? }]（嵌套树）',
    limits: '单根节点；总节点 ≤12；深度 ≤3；超出报错建议拆页',
    selection: '3 层或 5 人以上汇报关系用 org_chart；≤4 人平铺团队用 team_grid；并列要点用 three_column_cards',
  },
  {
    layout: 'roadmap',
    label: '项目路线图',
    purpose: '项目路线 / 里程碑 / 多阶段交付计划',
    paramsShape: 'params.phases: [{ name, period?, items: string[] }]（2–5 阶段）',
    limits: '阶段 2–5 个；每阶段 items 1–4 项且非空；超出报错建议拆页',
    selection: '多阶段/跨周期路线图用 roadmap；3–5 步单线流程用 timeline_horizontal；≥6 步请拆页或改用 roadmap',
  },
]

export function parameterizedLayoutsGuide(): string {
  const lines = [
    '参数化版式（内容参数放 page.params 独立对象；未知字段 warning、缺失/超限 error 带字段路径，不静默截断）：',
  ]
  for (const guide of PARAMETERIZED_LAYOUT_GUIDES) {
    lines.push(
      `- ${guide.layout}（${guide.label}）｜ 适用：${guide.purpose}\n` +
        `    参数：${guide.paramsShape}\n` +
        `    限制：${guide.limits}\n` +
        `    选择：${guide.selection}`,
    )
  }
  return lines.join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const NODE_KEYS = new Set(['name', 'role', 'note', 'children'])
const ROOT_KEYS = new Set(['items'])

interface OrgValidationState {
  total: number
  maxDepth: number
  deepPath: string | null
  omittedOptional: number
  /** 递归栈：检测循环引用；seen：检测同一对象被多个父节点共享引用。 */
  active: WeakSet<object>
  seen: WeakSet<object>
}

function validateOrgNode(
  raw: unknown,
  path: string,
  depth: number,
  errors: LayoutParamIssue[],
  warnings: LayoutParamIssue[],
  state: OrgValidationState,
): void {
  if (!isRecord(raw)) {
    errors.push({ path, message: '需要对象 { name, role?, note?, children? }' })
    return
  }
  if (state.active.has(raw)) {
    errors.push({ path, message: '检测到循环引用（节点对象被祖先节点引用）' })
    return
  }
  if (state.seen.has(raw)) {
    errors.push({ path, message: '节点对象被重复引用（同一对象不能复用为多个节点）' })
    return
  }
  state.active.add(raw)
  state.seen.add(raw)
  state.total += 1
  if (depth > state.maxDepth) state.maxDepth = depth
  if (depth > ORG_CHART_MAX_DEPTH && state.deepPath === null) state.deepPath = path
  for (const key of Object.keys(raw)) {
    if (!NODE_KEYS.has(key))
      warnings.push({ path: `${path}.${key}`, message: '未知字段（已忽略）' })
  }
  const name = raw['name']
  if (name === undefined || name === null)
    errors.push({ path: `${path}.name`, message: '必填非空字符串' })
  else if (typeof name !== 'string')
    errors.push({ path: `${path}.name`, message: '需要字符串' })
  else if (!name.trim())
    errors.push({ path: `${path}.name`, message: '不能为空' })

  for (const field of ['role', 'note'] as const) {
    const value = raw[field]
    if (value === undefined) {
      state.omittedOptional += 1
      continue
    }
    if (value === null) {
      errors.push({ path: `${path}.${field}`, message: '需要字符串（可选字段不要传 null）' })
      continue
    }
    if (typeof value !== 'string') {
      errors.push({ path: `${path}.${field}`, message: '需要字符串' })
      continue
    }
    if (!value.trim()) state.omittedOptional += 1
  }

  const children = raw['children']
  if (children === undefined) {
    state.active.delete(raw)
    return
  }
  if (children === null) {
    errors.push({ path: `${path}.children`, message: '需要数组（不要传 null）' })
    state.active.delete(raw)
    return
  }
  if (!Array.isArray(children)) {
    errors.push({ path: `${path}.children`, message: '需要数组' })
    state.active.delete(raw)
    return
  }
  for (const [index, child] of children.entries())
    validateOrgNode(child, `${path}.children[${index}]`, depth + 1, errors, warnings, state)
  state.active.delete(raw)
}

const ROADMAP_ROOT_KEYS = new Set(['phases'])
const ROADMAP_PHASE_KEYS = new Set(['name', 'period', 'items'])


const FULLWIDTH_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u

function roadmapTextUnits(text: string): number {
  let units = 0
  for (const ch of text) {
    if (/\s/.test(ch)) units += 0.35
    else if (FULLWIDTH_RE.test(ch)) units += 1
    else units += 0.55
  }
  return Math.max(1, units)
}

function roadmapLines(text: string, widthPx: number, pt: number): number {
  const glyphPx = pt * (96 / 72)
  const perLine = Math.max(1, Math.floor(widthPx / glyphPx))
  return Math.max(1, Math.ceil(roadmapTextUnits(text) / perLine))
}

/**
 * 可读性下限校验：字号自适应只降到 ROADMAP_MIN_*_PT；若在最小字号下
 * 列头或某阶段条目仍放不下，直接报错并建议拆页/缩短（不生成无法阅读的页面）。
 * 这是确定性估算，与 Builder 共用 roadmapMetrics() 几何。
 */
function validateRoadmapFit(phases: RoadmapPhase[], errors: LayoutParamIssue[]): void {
  const metrics = roadmapMetrics(phases.length)
  const periodLineH = ROADMAP_MIN_PERIOD_PT * (96 / 72) * 1.1
  const nameLineH = ROADMAP_MIN_NAME_PT * (96 / 72) * 1.08
  const itemLineH = ROADMAP_MIN_ITEM_PT * (96 / 72) * 1.22
  const itemSpace = Math.round(ROADMAP_MIN_ITEM_PT * 0.7)
  for (const [phaseIndex, phase] of phases.entries()) {
    const period = typeof phase.period === 'string' ? phase.period.trim() : ''
    const name = typeof phase.name === 'string' ? phase.name.trim() : ''
    const periodLines = period ? roadmapLines(period, metrics.innerWidth, ROADMAP_MIN_PERIOD_PT) : 0
    const nameLines = roadmapLines(name, metrics.innerWidth, ROADMAP_MIN_NAME_PT)
    const headerUsed =
      (periodLines > 0 ? periodLines * periodLineH + 4 : 0) + nameLines * nameLineH
    if (headerUsed > metrics.headerHeight + 4) {
      errors.push({
        path:
          period && periodLines > nameLines
            ? `params.phases[${phaseIndex}].period`
            : `params.phases[${phaseIndex}].name`,
        message: `roadmap 阶段列头文案过长：在最小字号 ${ROADMAP_MIN_NAME_PT}pt 下仍无法完整显示，建议拆页或缩短阶段名/period`,
      })
    }
    let used = 0
    for (const [itemIndex, rawItem] of phase.items.entries()) {
      const text = typeof rawItem === 'string' ? rawItem.trim() : ''
      const lines = roadmapLines(text, metrics.innerWidth, ROADMAP_MIN_ITEM_PT)
      used += lines * itemLineH + (itemIndex < phase.items.length - 1 ? itemSpace : 0)
      if (used > metrics.itemsHeight + 4) {
        errors.push({
          path: `params.phases[${phaseIndex}].items[${itemIndex}]`,
          message: `roadmap 条目文案过长：在最小字号 ${ROADMAP_MIN_ITEM_PT}pt 下仍无法完整显示，建议拆页或缩短条目`,
        })
      }
    }
  }
}

function validateRoadmapParams(params: unknown): LayoutParamValidation {
  const errors: LayoutParamIssue[] = []
  const warnings: LayoutParamIssue[] = []
  const notes: string[] = []

  if (!isRecord(params)) {
    errors.push({ path: 'params', message: '需要对象 { phases: [...] }' })
    return { errors, warnings, notes }
  }
  for (const key of Object.keys(params)) {
    if (!ROADMAP_ROOT_KEYS.has(key))
      warnings.push({ path: `params.${key}`, message: '未知字段（已忽略）' })
  }
  const phases = params['phases']
  if (phases === undefined) {
    errors.push({ path: 'params.phases', message: '必填：需要 2–5 个阶段' })
    return { errors, warnings, notes }
  }
  if (!Array.isArray(phases)) {
    errors.push({ path: 'params.phases', message: '需要数组（2–5 个阶段）' })
    return { errors, warnings, notes }
  }
  if (phases.length < ROADMAP_MIN_PHASES) {
    errors.push({
      path: 'params.phases',
      message: `至少需要 ${ROADMAP_MIN_PHASES} 个阶段（当前 ${phases.length} 个）`,
    })
  } else if (phases.length > ROADMAP_MAX_PHASES) {
    errors.push({
      path: 'params.phases',
      message: `roadmap 阶段数 ${phases.length} 超出上限（最多 ${ROADMAP_MAX_PHASES} 个阶段），建议拆页或改用 timeline_horizontal`,
    })
  }

  let omittedPeriods = 0
  for (const [phaseIndex, rawPhase] of phases.entries()) {
    const phasePath = `params.phases[${phaseIndex}]`
    if (!isRecord(rawPhase)) {
      errors.push({ path: phasePath, message: '需要对象 { name, period?, items }' })
      continue
    }
    for (const key of Object.keys(rawPhase)) {
      if (!ROADMAP_PHASE_KEYS.has(key))
        warnings.push({ path: `${phasePath}.${key}`, message: '未知字段（已忽略）' })
    }
    const name = rawPhase['name']
    if (name === undefined || name === null)
      errors.push({ path: `${phasePath}.name`, message: '必填非空字符串' })
    else if (typeof name !== 'string')
      errors.push({ path: `${phasePath}.name`, message: '需要字符串' })
    else if (!name.trim()) errors.push({ path: `${phasePath}.name`, message: '不能为空' })

    const period = rawPhase['period']
    if (period === undefined) omittedPeriods += 1
    else if (period === null)
      errors.push({ path: `${phasePath}.period`, message: '需要字符串（可选字段不要传 null）' })
    else if (typeof period !== 'string')
      errors.push({ path: `${phasePath}.period`, message: '需要字符串' })
    else if (!period.trim())
      errors.push({ path: `${phasePath}.period`, message: '不能为空（可选字段请直接省略）' })

    const items = rawPhase['items']
    if (items === undefined) {
      errors.push({ path: `${phasePath}.items`, message: '必填：需要 1–4 项交付物' })
      continue
    }
    if (!Array.isArray(items)) {
      errors.push({ path: `${phasePath}.items`, message: '需要字符串数组（1–4 项）' })
      continue
    }
    if (items.length === 0) {
      errors.push({ path: `${phasePath}.items`, message: '至少需要 1 项（当前 0 项）' })
    } else if (items.length > ROADMAP_MAX_ITEMS) {
      errors.push({
        path: `${phasePath}.items`,
        message: `roadmap 阶段条目数 ${items.length} 超出上限（每阶段 ≤${ROADMAP_MAX_ITEMS} 项），建议拆页或合并条目`,
      })
    }
    for (const [itemIndex, item] of items.entries()) {
      if (typeof item !== 'string')
        errors.push({
          path: `${phasePath}.items[${itemIndex}]`,
          message: '需要字符串',
        })
      else if (!item.trim())
        errors.push({
          path: `${phasePath}.items[${itemIndex}]`,
          message: '不能为空',
        })
    }
  }

  if (errors.length === 0) validateRoadmapFit(phases as RoadmapPhase[], errors)
  if (errors.length === 0 && omittedPeriods > 0)
    notes.push(`roadmap 省略 ${omittedPeriods} 个阶段 period，列头仅显示阶段名`)

  return { errors, warnings, notes }
}

function validateOrgChartParams(params: unknown): LayoutParamValidation {
  const errors: LayoutParamIssue[] = []
  const warnings: LayoutParamIssue[] = []
  const notes: string[] = []

  if (!isRecord(params)) {
    errors.push({ path: 'params', message: '需要对象 { items: [...] }' })
    return { errors, warnings, notes }
  }
  for (const key of Object.keys(params)) {
    if (!ROOT_KEYS.has(key))
      warnings.push({ path: `params.${key}`, message: '未知字段（已忽略）' })
  }
  const items = params['items']
  if (items === undefined) {
    errors.push({ path: 'params.items', message: '必填：需要非空节点数组（根节点 1 个）' })
    return { errors, warnings, notes }
  }
  if (!Array.isArray(items)) {
    errors.push({ path: 'params.items', message: '需要数组（根节点 1 个）' })
    return { errors, warnings, notes }
  }
  if (items.length === 0) {
    errors.push({ path: 'params.items', message: '至少需要 1 个根节点（当前 0 个）' })
    return { errors, warnings, notes }
  }
  if (items.length > 1)
    errors.push({
      path: 'params.items',
      message: `org_chart 只支持 1 个根节点（当前 ${items.length} 个）；请合并为单一根节点或拆页`,
    })

  const state: OrgValidationState = {
    total: 0,
    maxDepth: 0,
    deepPath: null,
    omittedOptional: 0,
    active: new WeakSet(),
    seen: new WeakSet(),
  }
  for (const [index, node] of items.entries())
    validateOrgNode(node, `params.items[${index}]`, 1, errors, warnings, state)

  if (state.total > ORG_CHART_MAX_NODES)
    errors.push({
      path: 'params.items',
      message: `org_chart 节点总数 ${state.total} 超出上限（≤${ORG_CHART_MAX_NODES} 节点），建议拆页或改用 three_column_cards`,
    })
  if (state.deepPath !== null)
    errors.push({
      path: state.deepPath,
      message: `org_chart 层级深度 ${state.maxDepth} 超出上限（≤${ORG_CHART_MAX_DEPTH} 层），建议拆页或改用 three_column_cards`,
    })
  if (errors.length === 0 && state.omittedOptional > 0)
    notes.push(`org_chart 省略 ${state.omittedOptional} 个可选字段（role/note），按紧凑布局呈现`)

  return { errors, warnings, notes }
}

/**
 * 校验一页的 `params`（与 layout 绑定）：
 *   - 参数化版式：执行对应 schema；必填缺失/超限/非法类型 → error（带字段路径）；
 *   - 固定版式/未指定/未知版式传 params：warning 并忽略（不改变旧行为）；
 *   - 参数化版式未传 params：error（需要参数对象）。
 */
export function validateLayoutParams(page: unknown): LayoutParamValidation {
  const value = isRecord(page) ? page : {}
  const layout = typeof value['layout'] === 'string' ? value['layout'] : undefined
  const hasParams = value['params'] !== undefined

  if (!isParameterizedLayout(layout)) {
    if (!hasParams) return { errors: [], warnings: [], notes: [] }
    const label = layout ? `版式「${layout}」` : '未指定 layout（自动版式）'
    return {
      errors: [],
      warnings: [
        { path: 'params', message: `${label}不是参数化版式，params 已忽略` },
      ],
      notes: [],
    }
  }

  if (layout === 'org_chart') {
    if (!hasParams) {
      return {
        errors: [{ path: 'params', message: 'org_chart 需要 params（{ items: [...] }）' }],
        warnings: [],
        notes: [],
      }
    }
    return validateOrgChartParams(value['params'])
  }
  if (layout === 'roadmap') {
    if (!hasParams) {
      return {
        errors: [{ path: 'params', message: 'roadmap 需要 params（{ phases: [...] }）' }],
        warnings: [],
        notes: [],
      }
    }
    return validateRoadmapParams(value['params'])
  }

  return { errors: [], warnings: [], notes: [] }
}
