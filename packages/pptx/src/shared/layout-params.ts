// ─── 参数化固定版式：page.params Schema 校验（P3-C） ────────────────────
//
// 只描述语义内容参数（层级/步骤/列/阶段），坐标/盒位/间距/溢出由版式代码计算。
// `validateLayoutParams` 是唯一校验入口：expandDeck（create/check 页面）与
// outline（有完整 params 时）共用；未知字段 warning、缺失/超限/非法枚举 error，
// 错误带字段路径，且**不静默截断/丢弃**（超限宁可报错）。
//
// P3-C1 只注册 org_chart；roadmap 等后续版式在此追加 schema，不预先造通用引擎。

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

export type LayoutParams = OrgChartParams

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

export const PARAMETERIZED_LAYOUTS = ['org_chart'] as const

const PARAMETERIZED_SET = new Set<string>(PARAMETERIZED_LAYOUTS)

export function isParameterizedLayout(layout: string | undefined): boolean {
  return typeof layout === 'string' && PARAMETERIZED_SET.has(layout)
}

export const ORG_CHART_MAX_NODES = 12
export const ORG_CHART_MAX_DEPTH = 3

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
}

function validateOrgNode(
  raw: unknown,
  path: string,
  depth: number,
  errors: LayoutParamIssue[],
  warnings: LayoutParamIssue[],
  state: OrgValidationState,
): void {
  state.total += 1
  if (depth > state.maxDepth) state.maxDepth = depth
  if (depth > ORG_CHART_MAX_DEPTH && state.deepPath === null) state.deepPath = path
  if (!isRecord(raw)) {
    errors.push({ path, message: '需要对象 { name, role?, note?, children? }' })
    return
  }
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
  if (children === undefined) return
  if (children === null) {
    errors.push({ path: `${path}.children`, message: '需要数组（不要传 null）' })
    return
  }
  if (!Array.isArray(children)) {
    errors.push({ path: `${path}.children`, message: '需要数组' })
    return
  }
  for (const [index, child] of children.entries())
    validateOrgNode(child, `${path}.children[${index}]`, depth + 1, errors, warnings, state)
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

  return { errors: [], warnings: [], notes: [] }
}
