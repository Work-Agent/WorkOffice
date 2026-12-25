// ─── AnalysisSpec → DuckDB SQL 编译器（结构化、白名单）─────────────────────
//
// Agent 只提交结构化 spec；表名/列名必须来自已注册 Relation + 稳定内部列 ID，
// 操作符/聚合函数为有限集合。SQL 由程序生成，标识符统一用双引号转义。

import type { Relation } from './relation'
import type { RelationSet } from './relation'

export interface CompilableRelation {
  name: string
  columns: ReadonlyArray<{ id: string; name?: string; role?: string; type?: string }>
  /** 工作簿日期系统（1904 或 1900）；缺省 1900 */
  date1904?: boolean
  source?: { date1904?: boolean }
}

export type SqlCatalog =
  | RelationSet
  | Map<string, CompilableRelation | Relation>
  | Record<string, CompilableRelation | Relation>

export type FilterOp =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'notIn'
  | 'isNull'
  | 'isNotNull'
  | 'contains'
  | 'startsWith'

export interface AnalysisFilter {
  column: string
  op: FilterOp
  value?: unknown
  values?: unknown[]
}

export interface AnalysisJoin {
  relation: string
  type: 'inner' | 'left'
  on: Array<{ left: string; right: string }>
}

export type MeasureOp = 'sum' | 'avg' | 'median' | 'min' | 'max' | 'count' | 'countDistinct'

export interface AnalysisMeasure {
  column: string
  op: MeasureOp
  alias?: string
  /** 内部 pivot 展开用：条件聚合 WHEN column = value（多列 AND） */
  caseWhen?: Array<{ column: string; value: unknown; bucket?: DateBucket }>
}

export type DateBucket = 'year' | 'quarter' | 'month' | 'week' | 'day'

export interface AnalysisGroupBy {
  column: string
  bucket?: DateBucket
  alias?: string
}

export interface AnalysisPivot {
  rows: string[]
  cols: Array<string | AnalysisGroupBy>
  measure: string | string[]
  maxColumns?: number
}

export interface AnalysisOrderBy {
  column: string
  direction?: 'asc' | 'desc'
}

export interface AnalysisSpec {
  from: string
  joins?: AnalysisJoin[]
  where?: AnalysisFilter[]
  having?: AnalysisFilter[]
  groupBy?: Array<string | AnalysisGroupBy>
  measures?: AnalysisMeasure[]
  orderBy?: AnalysisOrderBy[]
  pivot?: AnalysisPivot
  limit?: number
  offset?: number
}

export interface CompileOptions {
  defaultLimit?: number
  maxLimit?: number
  maxJoins?: number
  maxMeasures?: number
}

export interface CompiledSelectColumn {
  alias: string
  expression: string
  kind: 'measure' | 'dimension'
  op?: MeasureOp
}

export interface CompiledSql {
  sql: string
  limit: number
  offset: number
  referencedRelations: string[]
  select: CompiledSelectColumn[]
  groupBy: string[]
}

const MAX_LIMIT_DEFAULT = 10_000
const MAX_JOINS_DEFAULT = 8
const MAX_MEASURES_DEFAULT = 64
const FILTER_OPS = new Set<FilterOp>([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'notIn',
  'isNull',
  'isNotNull',
  'contains',
  'startsWith',
])
const MEASURE_OPS = new Set<MeasureOp>([
  'sum',
  'avg',
  'median',
  'min',
  'max',
  'count',
  'countDistinct',
])

export class SqlCompileError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SqlCompileError'
    this.code = code
  }
}

function fail(code: string, message: string): never {
  throw new SqlCompileError(code, message)
}

function quoteIdentifier(name: string): string {
  if (!name) throw new SqlCompileError('analysis.invalid-identifier', 'SQL 标识符不能为空')
  return `"${name.replace(/"/g, '""')}"`
}

function lookupRelation(catalog: SqlCatalog, name: string): CompilableRelation | undefined {
  if (catalog instanceof Map) return catalog.get(name) as CompilableRelation | Relation | undefined
  if (typeof (catalog as RelationSet).require === 'function') {
    const set = catalog as RelationSet
    const found = set.get(name)
    return found
  }
  return (catalog as Record<string, CompilableRelation | Relation>)[name]
}

function columnByIdOrName(
  relation: CompilableRelation,
  identifier: string,
): { id: string; name?: string } | undefined {
  const byId = relation.columns.find((column) => column.id === identifier)
  if (byId) return { id: byId.id, name: byId.name }
  const matches = relation.columns.filter((column) => column.name === identifier)
  return matches.length === 1 ? { id: matches[0]!.id, name: matches[0]!.name } : undefined
}

interface ResolvedColumn {
  alias: string
  relationName: string
  columnId: string
  columnName?: string
}

interface ReferencedRelation {
  relation: CompilableRelation
  name: string
  alias: string
}

function resolveColumn(
  token: string,
  relations: readonly ReferencedRelation[],
): ResolvedColumn {
  if (!token) fail('analysis.invalid-column', '列引用不能为空')
  if (token.includes('.')) {
    const dot = token.indexOf('.')
    const relationName = token.slice(0, dot)
    const columnToken = token.slice(dot + 1)
    const target = relations.find((entry) => entry.name === relationName)
    if (!target)
      fail('analysis.unknown-relation', `列引用 ${token} 的关系未在 FROM/JOIN 中：${relationName}`)
    const column = columnByIdOrName(target.relation, columnToken)
    if (!column)
      fail('analysis.unknown-column', `关系 ${relationName} 中找不到列：${columnToken}`)
    return {
      alias: target.alias,
      relationName,
      columnId: column!.id,
      columnName: column!.name,
    }
  }
  const matches: ResolvedColumn[] = []
  for (const entry of relations) {
    const column = columnByIdOrName(entry.relation, token)
    if (column) {
      matches.push({
        alias: entry.alias,
        relationName: entry.name,
        columnId: column.id,
        columnName: column.name,
      })
    }
  }
  if (matches.length === 0) fail('analysis.unknown-column', `找不到列：${token}`)
  if (matches.length > 1)
    fail(
      'analysis.ambiguous-column',
      `列 ${token} 同时存在于多个关系：${matches.map((match) => match.relationName).join(' / ')}`,
    )
  return matches[0]!
}

function qualified(column: ResolvedColumn): string {
  return `${column.alias}.${quoteIdentifier(column.columnId)}`
}

function literal(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('analysis.invalid-filter', `非法数值：${String(value)}`)
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`
  fail('analysis.invalid-filter', `不支持的过滤值类型：${typeof value}`)
}

function compileFilterExpr(filter: AnalysisFilter, expr: string): string {
  if (!filter || !FILTER_OPS.has(filter.op))
    fail('analysis.invalid-filter', `不支持的过滤操作：${String(filter?.op)}`)
  switch (filter.op) {
    case 'eq':
      return `${expr} = ${literal(filter.value)}`
    case 'ne':
      return `${expr} <> ${literal(filter.value)}`
    case 'gt':
      return `${expr} > ${literal(filter.value)}`
    case 'gte':
      return `${expr} >= ${literal(filter.value)}`
    case 'lt':
      return `${expr} < ${literal(filter.value)}`
    case 'lte':
      return `${expr} <= ${literal(filter.value)}`
    case 'isNull':
      return `${expr} IS NULL`
    case 'isNotNull':
      return `${expr} IS NOT NULL`
    case 'in':
    case 'notIn': {
      if (!Array.isArray(filter.values) || filter.values.length === 0)
        fail('analysis.invalid-filter', `${filter.op} 需要非空 values 数组`)
      const list = filter.values!.map(literal).join(', ')
      return `${expr} ${filter.op === 'in' ? 'IN' : 'NOT IN'} (${list})`
    }
    case 'contains':
    case 'startsWith': {
      if (typeof filter.value !== 'string')
        fail('analysis.invalid-filter', `${filter.op} 的 value 必须是字符串`)
      const needle = literal(filter.value)
      return filter.op === 'contains'
        ? `strpos(CAST(${expr} AS VARCHAR), ${needle}) > 0`
        : `starts_with(CAST(${expr} AS VARCHAR), ${needle})`
    }
  }
}

function compileFilter(
  filter: AnalysisFilter,
  relations: readonly ReferencedRelation[],
): string {
  if (!filter || !FILTER_OPS.has(filter.op))
    fail('analysis.invalid-filter', `不支持的过滤操作：${String(filter?.op)}`)
  const column = resolveColumn(filter.column, relations)
  return compileFilterExpr(filter, qualified(column))
}

function compileHavingFilter(
  filter: AnalysisFilter,
  relations: readonly ReferencedRelation[],
  selected: readonly CompiledSelectColumn[],
): string {
  if (!filter || !FILTER_OPS.has(filter.op))
    fail('analysis.invalid-filter', `不支持的过滤操作：${String(filter?.op)}`)
  const alias = selected.find((column) => column.alias === filter.column)
  const expr = alias ? alias.expression : qualified(resolveColumn(filter.column, relations))
  return compileFilterExpr(filter, expr)
}

function relationDate1904(relations: readonly ReferencedRelation[], relationName: string): boolean {
  const entry = relations.find((item) => item.name === relationName)
  return entry?.relation.date1904 === true || entry?.relation.source?.date1904 === true
}

const DATE_BUCKETS = new Set(['year', 'quarter', 'month', 'week', 'day'])

function bucketExpression(
  columnExpr: string,
  bucket: string,
  date1904: boolean,
): string {
  if (!DATE_BUCKETS.has(bucket))
    fail('analysis.invalid-group-by', `不支持的日期分桶：${bucket}（可用：year/quarter/month/week/day）`)
  const base = date1904 ? "DATE '1904-01-01'" : "DATE '1899-12-30'"
  const serial = `TRY_CAST(${columnExpr} AS DOUBLE)`
  const intSerial = `CAST(FLOOR(${serial}) AS INTEGER)`
  const dateExpr = date1904
    ? `${base} + ${intSerial}`
    : `CASE WHEN ${serial} < 60 THEN DATE '1899-12-31' + ${intSerial} ELSE ${base} + ${intSerial} END`
  switch (bucket) {
    case 'year':
      return `strftime(${dateExpr}, '%Y')`
    case 'quarter':
      return `(strftime(${dateExpr}, '%Y') || '-Q' || CAST(quarter(${dateExpr}) AS VARCHAR))`
    case 'month':
      return `strftime(${dateExpr}, '%Y-%m')`
    case 'week':
      return `strftime(${dateExpr}, '%G-W%V')`
    default:
      return `strftime(${dateExpr}, '%Y-%m-%d')`
  }
}

function defaultAlias(op: MeasureOp, column: string): string {
  const bare = column.includes('.') ? column.slice(column.lastIndexOf('.') + 1) : column
  const safe = bare === '*' ? 'all' : bare.replace(/[^A-Za-z0-9_]+/g, '_')
  return `${op}_${safe}`
}

function compileMeasure(
  measure: AnalysisMeasure,
  relations: readonly ReferencedRelation[],
): CompiledSelectColumn {
  if (!measure || !MEASURE_OPS.has(measure.op))
    fail('analysis.invalid-measure', `不支持的聚合操作：${String(measure?.op)}`)
  let condition: string | undefined
  if (measure.caseWhen && measure.caseWhen.length > 0) {
    const parts = measure.caseWhen.map((item) => {
      if (!item || typeof item.column !== 'string')
        fail('analysis.invalid-measure', 'caseWhen.column 必须是字符串')
      const column = resolveColumn(item.column, relations)
      const baseTarget = qualified(column)
      const target = item.bucket
        ? bucketExpression(baseTarget, item.bucket, relationDate1904(relations, column.relationName))
        : baseTarget
      return item.value === null || item.value === undefined
        ? `${target} IS NULL`
        : `${target} = ${literal(item.value)}`
    })
    condition = parts.join(' AND ')
  }
  let expr: string
  if (measure.column === '*') {
    if (measure.op !== 'count') fail('analysis.invalid-measure', '只有 count 支持 column="*"')
    expr = condition ? `COUNT(CASE WHEN ${condition} THEN 1 END)` : 'COUNT(*)'
  } else {
    const column = resolveColumn(measure.column, relations)
    const baseTarget = qualified(column)
    const target = condition ? `CASE WHEN ${condition} THEN ${baseTarget} END` : baseTarget
    if (measure.op === 'countDistinct') expr = `COUNT(DISTINCT ${target})`
    else if (measure.op === 'count') expr = `COUNT(${target})`
    else expr = `${measure.op.toUpperCase()}(${target})`
  }
  const alias = measure.alias?.trim() || defaultAlias(measure.op, measure.column)
  return { alias, expression: expr, kind: 'measure', op: measure.op }
}

export function compileAnalysisSpec(
  spec: AnalysisSpec,
  catalog: SqlCatalog,
  options: CompileOptions = {},
): CompiledSql {
  if (!spec || typeof spec !== 'object') fail('analysis.invalid-spec', 'spec 必须是对象')
  const maxLimit = Math.max(1, Math.floor(options.maxLimit ?? MAX_LIMIT_DEFAULT))
  const defaultLimit = Math.max(
    1,
    Math.min(maxLimit, Math.floor(options.defaultLimit ?? MAX_LIMIT_DEFAULT)),
  )
  const maxJoins = Math.max(0, Math.floor(options.maxJoins ?? MAX_JOINS_DEFAULT))
  const maxMeasures = Math.max(1, Math.floor(options.maxMeasures ?? MAX_MEASURES_DEFAULT))

  if (!spec.from || typeof spec.from !== 'string')
    fail('analysis.invalid-spec', 'spec.from 必须是已注册的 Relation 名称')
  const baseRelation = lookupRelation(catalog, spec.from)
  if (!baseRelation) fail('analysis.unknown-relation', `未知 Relation：${spec.from}`)
  const relations: ReferencedRelation[] = []
  const referencedNames = new Set<string>()
  const addRelation = (relation: CompilableRelation, alias: string): void => {
    if (referencedNames.has(relation.name))
      fail('analysis.invalid-spec', `Relation 重复引用：${relation.name}`)
    referencedNames.add(relation.name)
    relations.push({ relation, name: relation.name, alias })
  }
  addRelation(baseRelation!, 't0')

  const joinClauses: string[] = []
  const joins = spec.joins ?? []
  if (!Array.isArray(joins)) fail('analysis.invalid-spec', 'joins 必须是数组')
  if (joins.length > maxJoins)
    fail('analysis.too-many-joins', `JOIN 数量 ${joins.length} 超过上限 ${maxJoins}`)
  joins.forEach((join, index) => {
    if (!join || typeof join !== 'object')
      fail('analysis.invalid-join', `第 ${index} 个 JOIN 非法`)
    if (join.type !== 'inner' && join.type !== 'left')
      fail('analysis.invalid-join', `JOIN 类型必须是 inner/left：${String(join.type)}`)
    const relation = lookupRelation(catalog, join.relation)
    if (!relation) fail('analysis.unknown-relation', `未知 Relation：${join.relation}`)
    if (!Array.isArray(join.on) || join.on.length === 0)
      fail('analysis.invalid-join', `JOIN ${join.relation} 需要至少一个 on 条件`)
    const alias = `t${index + 1}`
    if (referencedNames.has(relation!.name))
      fail('analysis.invalid-spec', `Relation 重复引用：${relation!.name}`)
    // 先把关系加入再解析 on（左侧可用 base/已加入，右侧用新关系；解析后检查至少一侧来自新关系）
    referencedNames.add(relation!.name)
    const newRef: ReferencedRelation = { relation: relation!, name: relation!.name, alias }
    const scope = [...relations, newRef]
    const conditions = join.on.map((pair, pairIndex) => {
      if (!pair || typeof pair.left !== 'string' || typeof pair.right !== 'string')
        fail('analysis.invalid-join', `JOIN ${join.relation} on[${pairIndex}] 非法`)
      const left = resolveColumn(pair.left, scope)
      const right = resolveColumn(pair.right, scope)
      if (left.relationName !== newRef.name && right.relationName !== newRef.name)
        fail(
          'analysis.invalid-join',
          `JOIN ${join.relation} on[${pairIndex}] 至少一侧必须引用被 JOIN 的关系`,
        )
      return `${qualified(left)} = ${qualified(right)}`
    })
    relations.push(newRef)
    joinClauses.push(
      `${join.type === 'left' ? 'LEFT JOIN' : 'INNER JOIN'} ${quoteIdentifier(join.relation)} AS ${alias} ON ${conditions.join(' AND ')}`,
    )
  })

  const measures = spec.measures ?? []
  if (!Array.isArray(measures)) fail('analysis.invalid-spec', 'measures 必须是数组')
  if (measures.length > maxMeasures)
    fail('analysis.too-many-measures', `measures 数量 ${measures.length} 超过上限 ${maxMeasures}`)
  const groupByTokens = spec.groupBy ?? []
  if (!Array.isArray(groupByTokens)) fail('analysis.invalid-spec', 'groupBy 必须是数组')
  if (measures.length === 0 && groupByTokens.length === 0)
    fail('analysis.invalid-spec', '至少需要 measures 或 groupBy 之一')

  const selectColumns: CompiledSelectColumn[] = []
  const usedAliases = new Set<string>()
  const addSelect = (column: CompiledSelectColumn): void => {
    if (!column.alias) fail('analysis.invalid-spec', '输出列别名不能为空')
    if (usedAliases.has(column.alias))
      fail('analysis.duplicate-alias', `输出列别名重复：${column.alias}`)
    usedAliases.add(column.alias)
    selectColumns.push(column)
  }

  const measureColumns = measures.map((measure) => compileMeasure(measure, relations))
  const groupExpressions: string[] = []
  const groupByResolved = new Map<string, string>()
  const groupColumns: CompiledSelectColumn[] = []
  groupByTokens.forEach((entry, index) => {
    let token: string
    let bucket: string | undefined
    let explicitAlias: string | undefined
    if (typeof entry === 'string') {
      token = entry
    } else if (entry && typeof entry === 'object' && typeof entry.column === 'string') {
      token = entry.column
      bucket = entry.bucket
      explicitAlias = typeof entry.alias === 'string' && entry.alias.trim() ? entry.alias.trim() : undefined
    } else {
      return fail('analysis.invalid-group-by', `groupBy[${index}] 必须是列名或 { column, bucket? }`)
    }
    const column = resolveColumn(token, relations)
    const baseExpr = qualified(column)
    const expr = bucket
      ? bucketExpression(baseExpr, bucket, relationDate1904(relations, column.relationName))
      : baseExpr
    groupExpressions.push(expr)
    groupByResolved.set(expr, column.columnId)
    groupColumns.push({
      alias: explicitAlias ?? (bucket ? `${column.columnId}_${bucket}` : column.columnId),
      expression: expr,
      kind: 'dimension',
    })
  })
  // 聚合查询同时输出分组维度列（便于解释/排序/分页），再输出 measures
  for (const column of groupColumns) addSelect(column)
  for (const column of measureColumns) addSelect(column)

  const whereClauses = (spec.where ?? []).map((filter) => compileFilter(filter, relations))
  const havingFilters = spec.having ?? []
  if (!Array.isArray(havingFilters)) fail('analysis.invalid-spec', 'having 必须是数组')
  const havingClauses = havingFilters.map((filter) =>
    compileHavingFilter(filter, relations, selectColumns),
  )
  if (spec.pivot !== undefined)
    fail('analysis.invalid-spec', 'pivot 需要由分析编排层展开后编译')

  const orderClauses: string[] = []
  for (const order of spec.orderBy ?? []) {
    if (!order || typeof order.column !== 'string')
      fail('analysis.invalid-order-by', 'orderBy.column 必须是字符串')
    const direction = order.direction ?? 'asc'
    if (direction !== 'asc' && direction !== 'desc')
      fail('analysis.invalid-order-by', `排序方向必须是 asc/desc：${String(direction)}`)
    let expression: string | undefined
    const selected = selectColumns.find((column) => column.alias === order.column)
    if (selected) {
      expression = quoteIdentifier(selected.alias)
    } else {
      const resolved = resolveColumn(order.column, relations)
      const expr = qualified(resolved)
      if (!groupByResolved.has(expr))
        fail(
          'analysis.invalid-order-by',
          `orderBy 列 ${order.column} 既不是输出别名也不在 groupBy 中`,
        )
      expression = expr
    }
    orderClauses.push(`${expression} ${direction.toUpperCase()}`)
  }

  const rawLimit = spec.limit === undefined ? defaultLimit : Number(spec.limit)
  if (!Number.isInteger(rawLimit) || rawLimit <= 0)
    fail('analysis.invalid-limit', `limit 必须是正整数：${String(spec.limit)}`)
  if (rawLimit > maxLimit)
    fail('analysis.limit-too-large', `limit=${rawLimit} 超过上限 ${maxLimit}`)
  const rawOffset = spec.offset === undefined ? 0 : Number(spec.offset)
  if (!Number.isInteger(rawOffset) || rawOffset < 0)
    fail('analysis.invalid-offset', `offset 必须是非负整数：${String(spec.offset)}`)

  const lines: string[] = []
  lines.push(
    `SELECT ${selectColumns
      .map((column) => `${column.expression} AS ${quoteIdentifier(column.alias)}`)
      .join(', ')}`,
  )
  lines.push(`FROM ${quoteIdentifier(spec.from)} AS t0`)
  for (const clause of joinClauses) lines.push(clause)
  if (whereClauses.length > 0) lines.push(`WHERE ${whereClauses.join(' AND ')}`)
  if (groupExpressions.length > 0) lines.push(`GROUP BY ${groupExpressions.join(', ')}`)
  if (havingClauses.length > 0) lines.push(`HAVING ${havingClauses.join(' AND ')}`)
  if (orderClauses.length > 0) lines.push(`ORDER BY ${orderClauses.join(', ')}`)
  lines.push(`LIMIT ${rawLimit}${rawOffset > 0 ? ` OFFSET ${rawOffset}` : ''}`)

  return {
    sql: lines.join('\n'),
    limit: rawLimit,
    offset: rawOffset,
    referencedRelations: [...referencedNames],
    select: selectColumns,
    groupBy: groupExpressions,
  }
}
