// ─── T3 SQL 依赖与角色分析（AST 作用域/CTE/子查询 + 列绑定）──────────────
//
// 输入：T1 parseSql 得到的只读 SQL AST + 本次注册的 Relation 元数据。
// 输出：按 relation / 角色（measure/filter/groupBy/join/having/orderBy/...）
// 分类的完整依赖；CTE/子查询的列会回溯到真实注册 Relation 列，而不是把
// 派生表别名当成独立字段。质量计算由 query-quality.ts 复用该依赖结果。

import type { PlanRelation, SqlColumnRef, SqlExpression, SqlQuery, SqlQueryBody, SqlLexToken, SqlSelect } from './sql-ast'

export type SqlDependencyRole =
  | 'measure'
  | 'projection'
  | 'filter'
  | 'groupBy'
  | 'join'
  | 'having'
  | 'orderBy'
  | 'window'

const ALL_ROLES: readonly SqlDependencyRole[] = [
  'measure',
  'projection',
  'filter',
  'groupBy',
  'join',
  'having',
  'orderBy',
  'window',
]

export interface SqlDependencyDetail {
  relation: string
  column: string
  roles: SqlDependencyRole[]
}

export interface SqlAggregateCall {
  functionName: string
  columns: Array<{ relation: string; column: string }>
  /** 参数包含 CASE/比较/逻辑/IF 等条件语法（用于避免把条件维度误判为数值度量） */
  hasConditionalSyntax: boolean
}

export interface SqlDependencyAnalysis {
  status: 'available' | 'partial'
  complete: boolean
  byRelation: Record<string, string[]>
  byRole: Record<SqlDependencyRole, string[]>
  details: SqlDependencyDetail[]
  aggregateCalls: SqlAggregateCall[]
  unresolvedRelations: string[]
  unresolvedColumns: Array<{ qualifier?: string; column: string; relation?: string; reason: string }>
  wildcards: Array<{ qualifier?: string; relations?: string[] }>
  reasons: string[]
}

interface SourceRef {
  relation: string
  column: string
}

interface ScopeColumn {
  id: string
  name?: string
  sources: SourceRef[] | null
}

interface ScopeEntry {
  alias: string
  kind: 'relation' | 'cte' | 'subquery'
  displayName: string
  columns: ScopeColumn[] | null
  fallbackSources: SourceRef[]
}

interface CteInfo {
  name: string
  columns: ScopeColumn[] | null
  fallbackSources: SourceRef[]
}

interface AliasInfo {
  sources: SourceRef[] | null
}

interface QueryAnalysisResult {
  outputColumns: ScopeColumn[] | null
  sourcesTouched: SourceRef[]
}

interface ScanContext {
  inAggregate: boolean
  inWindow: boolean
  baseRole: SqlDependencyRole
  aggregateCall?: {
    functionName: string
    columns: Map<string, SourceRef>
    hasConditionalSyntax: boolean
  }
}

interface ExpressionSources {
  sources: SourceRef[]
  resolved: boolean
}

const AGGREGATE_FUNCTIONS = new Set([
  'sum',
  'avg',
  'mean',
  'count',
  'min',
  'max',
  'median',
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'variance',
  'var_pop',
  'var_samp',
  'quantile_cont',
  'quantile_disc',
  'percentile_cont',
  'percentile_disc',
  'any_value',
  'arg_max',
  'arg_min',
  'string_agg',
  'array_agg',
  'list',
  'product',
  'geomean',
  'mode',
])

const NON_COLUMN_WORDS = new Set([
  'SELECT',
  'DISTINCT',
  'ALL',
  'FROM',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'ON',
  'USING',
  'WHERE',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'ASC',
  'DESC',
  'NULLS',
  'FIRST',
  'LAST',
  'LIMIT',
  'OFFSET',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'AS',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'UNKNOWN',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'WITH',
  'RECURSIVE',
  'OVER',
  'PARTITION',
  'VALUES',
  'WINDOW',
  'QUALIFY',
  'FILTER',
  'WITHIN',
  'GROUPS',
  'SETS',
  'ROLLUP',
  'CUBE',
  'GROUPING',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'SIMILAR',
  'TO',
  'ESCAPE',
  'EXISTS',
  'ANY',
  'SOME',
  'CURRENT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'ROWS',
  'RANGE',
  'PRECEDING',
  'FOLLOWING',
  'UNBOUNDED',
  'ROW',
  'AT',
  'TIME',
  'ZONE',
  'INTERVAL',
  'ARRAY',
  'BOTH',
  'LEADING',
  'TRAILING',
  'COLLATE',
  'DAY',
  'DAYS',
  'HOUR',
  'HOURS',
  'MINUTE',
  'MINUTES',
  'SECOND',
  'SECONDS',
  'MILLISECOND',
  'MILLISECONDS',
  'MICROSECOND',
  'MICROSECONDS',
  'WEEK',
  'WEEKS',
  'MONTH',
  'MONTHS',
  'QUARTER',
  'QUARTERS',
  'YEAR',
  'YEARS',
  'BIGINT',
  'BLOB',
  'BOOLEAN',
  'BOOL',
  'DATE',
  'DECIMAL',
  'DOUBLE',
  'FLOAT',
  'FLOAT4',
  'FLOAT8',
  'INT',
  'INT1',
  'INT2',
  'INT4',
  'INT8',
  'INTEGER',
  'JSON',
  'NUMERIC',
  'REAL',
  'SMALLINT',
  'TEXT',
  'TIMESTAMP',
  'TINYINT',
  'UBIGINT',
  'UHUGEINT',
  'UINTEGER',
  'USMALLINT',
  'UTINYINT',
  'UUID',
  'VARCHAR',
  'CAST',
  'TRY_CAST',
])

function isIdentToken(token: SqlLexToken | undefined): token is SqlLexToken {
  return token?.kind === 'word' || token?.kind === 'quoted'
}

function sourceKey(source: SourceRef): string {
  return `${source.relation}\u0000${source.column}`
}

function dedupeSources(sources: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  for (const source of sources) {
    const key = sourceKey(source)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(source)
  }
  return out
}

function normalizeRelationName(parts: readonly string[]): string {
  if (parts.length === 1) return parts[0]!
  if (parts.length === 2 && parts[0]!.toLowerCase() === 'main') return parts[1]!
  return parts.join('.')
}

function findColumn(
  columns: readonly ScopeColumn[] | null,
  token: string,
): ScopeColumn | undefined {
  if (!columns) return undefined
  const lower = token.toLowerCase()
  return columns.find(
    (column) => column.id.toLowerCase() === lower || column.name?.toLowerCase() === lower,
  )
}

function matchingParen(tokens: readonly SqlLexToken[], openIndex: number): number {
  let depth = 0
  for (let index = openIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind !== 'punct') continue
    if (token.value === '(') depth += 1
    else if (token.value === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return tokens.length - 1
}

function startsSubquery(tokens: readonly SqlLexToken[], start: number, end: number): boolean {
  let index = start
  while (index < end) {
    const token = tokens[index]!
    if (token.kind === 'punct' && token.value === '(') {
      index += 1
      continue
    }
    return token.kind === 'word' && ['SELECT', 'WITH'].includes(token.value.toUpperCase())
  }
  return false
}

const CONDITIONAL_WORDS = new Set([
  'CASE',
  'WHEN',
  'IF',
  'IIF',
  'IN',
  'LIKE',
  'ILIKE',
  'BETWEEN',
  'IS',
  'AND',
  'OR',
  'NOT',
])

function hasConditionalTokens(
  tokens: readonly SqlLexToken[],
  start: number,
  end: number,
): boolean {
  for (let index = start; index < end; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'word' && CONDITIONAL_WORDS.has(token.value.toUpperCase())) return true
    if (
      token.kind === 'punct' &&
      ['=', '<', '>', '!'].includes(token.value)
    )
      return true
  }
  return false
}

class DependencyAnalyzer {
  private readonly relationMap = new Map<string, PlanRelation>()
  private readonly details = new Map<string, { relation: string; column: string; roles: Set<SqlDependencyRole> }>()
  private readonly aggregateCalls: SqlAggregateCall[] = []
  private readonly referencedRelations = new Set<string>()
  private readonly unresolvedRelations: string[] = []
  private readonly unresolvedColumns: Array<{ qualifier?: string; column: string; relation?: string; reason: string }> = []
  private readonly wildcards: Array<{ qualifier?: string; relations?: string[] }> = []
  private readonly reasons: string[] = []
  private incomplete = false
  private readonly touchedStack: Array<Map<string, SourceRef>> = []

  constructor(relations: readonly PlanRelation[]) {
    for (const relation of relations) this.relationMap.set(relation.name.toLowerCase(), relation)
  }

  private markIncomplete(reason: string): void {
    this.incomplete = true
    if (!this.reasons.includes(reason)) this.reasons.push(reason)
  }

  private recordSource(source: SourceRef, roles: Iterable<SqlDependencyRole>): void {
    this.referencedRelations.add(source.relation)
    const key = sourceKey(source)
    let entry = this.details.get(key)
    if (!entry) {
      entry = { relation: source.relation, column: source.column, roles: new Set() }
      this.details.set(key, entry)
    }
    for (const role of roles) entry.roles.add(role)
    for (const touched of this.touchedStack) touched.set(key, source)
  }

  private rolesFor(context: ScanContext): SqlDependencyRole[] {
    const roles = new Set<SqlDependencyRole>()
    if (context.inAggregate) {
      roles.add('measure')
      if (context.baseRole !== 'projection' && context.baseRole !== 'window')
        roles.add(context.baseRole)
    } else {
      roles.add(context.baseRole)
      if (context.inWindow) roles.add('window')
    }
    return [...roles]
  }

  private resolveColumnRef(
    ref: SqlColumnRef,
    scope: readonly ScopeEntry[],
    aliases: ReadonlyMap<string, AliasInfo>,
  ): ExpressionSources {
    const qualifier = ref.qualifier
    if (qualifier !== undefined) {
      const entry = scope.find(
        (item) => item.alias.toLowerCase() === qualifier.toLowerCase(),
      )
      if (!entry) {
        this.unresolvedColumns.push({
          qualifier,
          column: ref.name,
          reason: 'unknown-relation-alias',
        })
        this.markIncomplete('存在未解析的列/别名')
        return { sources: [], resolved: false }
      }
      if (entry.columns === null) {
        this.markIncomplete(`派生表 ${entry.alias} 的列来源不完整`)
        const fallback = dedupeSources(entry.fallbackSources)
        if (fallback.length > 0) return { sources: fallback, resolved: false }
        this.unresolvedColumns.push({
          qualifier,
          column: ref.name,
          relation: entry.displayName,
          reason: 'unknown-scope-columns',
        })
        return { sources: [], resolved: false }
      }
      const column = findColumn(entry.columns, ref.name)
      if (!column) {
        this.unresolvedColumns.push({
          qualifier,
          column: ref.name,
          relation: entry.displayName,
          reason: 'unknown-column',
        })
        this.markIncomplete('存在未解析的列')
        return { sources: [], resolved: false }
      }
      if (column.sources === null) {
        this.markIncomplete(`列 ${entry.displayName}.${ref.name} 来源不完整`)
        return {
          sources: dedupeSources(entry.fallbackSources),
          resolved: false,
        }
      }
      return { sources: dedupeSources(column.sources), resolved: true }
    }

    const matches: SourceRef[][] = []
    for (const entry of scope) {
      if (entry.columns === null) continue
      const column = findColumn(entry.columns, ref.name)
      if (!column) continue
      if (column.sources === null) {
        this.markIncomplete(`列 ${entry.displayName}.${ref.name} 来源不完整`)
        for (const source of entry.fallbackSources) matches.push([source])
      } else {
        matches.push(column.sources)
      }
    }
    if (matches.length > 1) {
      this.unresolvedColumns.push({
        column: ref.name,
        reason: 'ambiguous-column',
      })
      this.markIncomplete('存在歧义列引用')
      return {
        sources: dedupeSources(matches.flat()),
        resolved: false,
      }
    }
    if (matches.length === 1) {
      return { sources: dedupeSources(matches[0]!), resolved: true }
    }
    const unknownScopes = scope.filter((entry) => entry.columns === null)
    if (unknownScopes.length > 0) {
      this.markIncomplete('存在列来源未知的派生表')
      return {
        sources: dedupeSources(unknownScopes.flatMap((entry) => entry.fallbackSources)),
        resolved: false,
      }
    }
    const alias = aliases.get(ref.name.toLowerCase())
    if (alias) {
      if (alias.sources === null) {
        this.markIncomplete(`SELECT 别名 ${ref.name} 来源不完整`)
        return { sources: [], resolved: false }
      }
      return { sources: dedupeSources(alias.sources), resolved: true }
    }
    this.unresolvedColumns.push({ column: ref.name, reason: 'unknown-column' })
    this.markIncomplete('存在未解析的列')
    return { sources: [], resolved: false }
  }

  private analyzeExpression(
    expression: SqlExpression,
    baseRole: SqlDependencyRole,
    scope: readonly ScopeEntry[],
    aliases: ReadonlyMap<string, AliasInfo>,
    ctes: ReadonlyMap<string, CteInfo>,
  ): ExpressionSources {
    const touched = new Map<string, SourceRef>()
    let resolved = true
    for (const subquery of expression.subqueries) {
      const result = this.analyzeQuery(subquery, ctes)
      // 子查询内部的依赖/角色已在其作用域内记录；其触碰到的来源作为表达式
      // 血缘来源返回（用于 CTE/子查询列回溯），不重复打角色。
      for (const source of result.sourcesTouched) touched.set(sourceKey(source), source)
      resolved = resolved && result.outputColumns !== null
    }

    const tokens = expression.tokens
    const record = (
      sources: readonly SourceRef[],
      roles: readonly SqlDependencyRole[],
      context: ScanContext,
    ): void => {
      for (const source of sources) {
        this.recordSource(source, roles)
        touched.set(sourceKey(source), source)
        if (context.aggregateCall) {
          context.aggregateCall.columns.set(sourceKey(source), source)
        }
      }
    }

    const scan = (
      start: number,
      end: number,
      context: ScanContext,
    ): void => {
      let index = start
      while (index < end) {
        const token = tokens[index]!
        if (token.kind === 'punct' && token.value === '(') {
          const close = matchingParen(tokens, index)
          if (startsSubquery(tokens, index + 1, close)) {
            index = close + 1
            continue
          }
          scan(index + 1, close, context)
          index = close + 1
          continue
        }
        if (token.kind !== 'word' && token.kind !== 'quoted') {
          index += 1
          continue
        }
        const next = tokens[index + 1]
        const next2 = tokens[index + 2]
        const next3 = tokens[index + 3]
        // schema-qualified function call: pg_catalog.count(...)
        if (
          next?.kind === 'punct' &&
          next.value === '.' &&
          isIdentToken(next2) &&
          next3?.kind === 'punct' &&
          next3.value === '('
        ) {
          const close = matchingParen(tokens, index + 3)
          this.scanFunction(
            next2.value,
            index + 3,
            close,
            context,
            tokens,
            scan,
          )
          index = close + 1
          continue
        }
        // function call
        if (next?.kind === 'punct' && next.value === '(') {
          const close = matchingParen(tokens, index + 1)
          this.scanFunction(
            token.value,
            index + 1,
            close,
            context,
            tokens,
            scan,
          )
          index = close + 1
          continue
        }
        // wildcard alias.*
        if (
          next?.kind === 'punct' &&
          next.value === '.' &&
          next2?.kind === 'punct' &&
          next2.value === '*'
        ) {
          const qualifier = token.value
          const entry = scope.find(
            (item) => item.alias.toLowerCase() === qualifier.toLowerCase(),
          )
          if (entry) {
            const roles = this.rolesFor(context)
            if (entry.columns) {
              for (const column of entry.columns) {
                record(column.sources ?? entry.fallbackSources, roles, context)
              }
            } else {
              record(entry.fallbackSources, roles, context)
              this.markIncomplete(`通配符 ${qualifier}.* 来源不完整`)
              resolved = false
            }
            this.wildcards.push({ qualifier, relations: [entry.displayName] })
          } else {
            this.unresolvedColumns.push({
              qualifier,
              column: '*',
              reason: 'unknown-relation-alias',
            })
            this.markIncomplete('通配符限定符未解析')
            resolved = false
          }
          index += 3
          continue
        }
        // qualified column ref alias.column
        if (
          next?.kind === 'punct' &&
          next.value === '.' &&
          isIdentToken(next2)
        ) {
          const ref = this.resolveColumnRef(
            { qualifier: token.value, name: next2.value },
            scope,
            aliases,
          )
          const roles = this.rolesFor(context)
          record(ref.sources, roles, context)
          resolved = resolved && ref.resolved
          index += 3
          continue
        }
        if (token.kind === 'word' && NON_COLUMN_WORDS.has(token.value.toUpperCase())) {
          index += 1
          continue
        }
        const ref = this.resolveColumnRef({ name: token.value }, scope, aliases)
        const roles = this.rolesFor(context)
        record(ref.sources, roles, context)
        resolved = resolved && ref.resolved
        index += 1
      }
    }

    scan(0, tokens.length, { inAggregate: false, inWindow: false, baseRole })
    return { sources: [...touched.values()], resolved }
  }

  private scanFunction(
    name: string,
    openIndex: number,
    closeIndex: number,
    context: ScanContext,
    tokens: readonly SqlLexToken[],
    scan: (start: number, end: number, context: ScanContext) => void,
  ): void {
    if (startsSubquery(tokens, openIndex + 1, closeIndex)) return
    const lower = name.toLowerCase()
    if (AGGREGATE_FUNCTIONS.has(lower)) {
      const hasConditionalSyntax = hasConditionalTokens(tokens, openIndex + 1, closeIndex)
      const call: SqlAggregateCall = {
        functionName: lower,
        columns: [],
        hasConditionalSyntax,
      }
      this.aggregateCalls.push(call)
      const columns = new Map<string, SourceRef>()
      scan(openIndex + 1, closeIndex, {
        ...context,
        inAggregate: true,
        aggregateCall: { functionName: lower, columns, hasConditionalSyntax },
      })
      call.columns = [...columns.values()].map((source) => ({
        relation: source.relation,
        column: source.column,
      }))
      return
    }
    if (lower === 'over') {
      scan(openIndex + 1, closeIndex, {
        ...context,
        inWindow: true,
      })
      return
    }
    if (lower === 'filter') {
      scan(openIndex + 1, closeIndex, {
        ...context,
        baseRole: 'filter',
      })
      return
    }
    if (lower === 'extract') {
      // EXTRACT(YEAR FROM col)：YEAR 是时间字段而非列名
      scan(openIndex + 1, closeIndex, context)
      return
    }
    scan(openIndex + 1, closeIndex, context)
  }

  private withTouched<T>(fn: () => T): { result: T; sources: SourceRef[] } {
    const touched = new Map<string, SourceRef>()
    this.touchedStack.push(touched)
    try {
      const result = fn()
      return { result, sources: [...touched.values()] }
    } finally {
      this.touchedStack.pop()
    }
  }

  private analyzeBody(
    body: SqlQueryBody,
    ctes: ReadonlyMap<string, CteInfo>,
    orderBy: SqlQuery['orderBy'],
    limit: SqlExpression | undefined,
    offset: SqlExpression | undefined,
  ): QueryAnalysisResult {
    if (body.type === 'parenQuery') {
      const result = this.analyzeQuery(body.query, ctes)
      if (orderBy || limit || offset) {
        this.analyzeQueryTail(orderBy, limit, offset, result.outputColumns, ctes)
      }
      return result
    }
    if (body.type === 'setOperation') {
      const left = this.analyzeBody(body.left, ctes, undefined, undefined, undefined)
      const right = this.analyzeBody(body.right, ctes, undefined, undefined, undefined)
      let outputColumns: ScopeColumn[] | null = null
      if (
        left.outputColumns &&
        right.outputColumns &&
        left.outputColumns.length === right.outputColumns.length
      ) {
        outputColumns = left.outputColumns.map((column, index) => {
          const rightColumn = right.outputColumns![index]!
          const sources =
            column.sources !== null && rightColumn.sources !== null
              ? dedupeSources([...column.sources, ...rightColumn.sources])
              : null
          return {
            id: column.id,
            name: column.name ?? column.id,
            sources,
          }
        })
      } else {
        this.markIncomplete('集合运算两侧输出列不完整或数量不一致')
      }
      const touched = dedupeSources([...left.sourcesTouched, ...right.sourcesTouched])
      if (orderBy || limit || offset) {
        this.analyzeQueryTail(orderBy, limit, offset, outputColumns, ctes)
      }
      return { outputColumns, sourcesTouched: touched }
    }
    return this.analyzeSelect(body, ctes, orderBy, limit, offset)
  }

  private analyzeQueryTail(
    orderBy: SqlQuery['orderBy'],
    limit: SqlExpression | undefined,
    offset: SqlExpression | undefined,
    outputColumns: ScopeColumn[] | null,
    ctes: ReadonlyMap<string, CteInfo>,
  ): void {
    const aliases = new Map<string, AliasInfo>()
    for (const column of outputColumns ?? []) {
      aliases.set(column.id.toLowerCase(), { sources: column.sources })
      if (column.name) aliases.set(column.name.toLowerCase(), { sources: column.sources })
    }
    const scope: ScopeEntry[] = []
    if (orderBy) {
      for (const item of orderBy) {
        this.analyzeExpression(item.expression, 'orderBy', scope, aliases, ctes)
      }
    }
    if (limit) this.analyzeExpression(limit, 'filter', scope, aliases, ctes)
    if (offset) this.analyzeExpression(offset, 'filter', scope, aliases, ctes)
  }

  analyzeQuery(query: SqlQuery, outerCtes: ReadonlyMap<string, CteInfo>): QueryAnalysisResult {
    const wrapped = this.withTouched(() => {
      const localCtes = new Map(outerCtes)
      if (query.with) {
        for (const cte of query.with) {
          localCtes.set(cte.name.toLowerCase(), {
            name: cte.name,
            columns:
              cte.columns && cte.columns.length > 0
                ? cte.columns.map((name) => ({
                    id: name,
                    name,
                    sources: null,
                  }))
                : null,
            fallbackSources: [],
          })
        }
        for (const cte of query.with) {
          const result = this.analyzeQuery(cte.query, localCtes)
          let columns = result.outputColumns
          if (cte.columns && cte.columns.length > 0) {
            columns = cte.columns.map((name, index) => ({
              id: name,
              name,
              sources:
                result.outputColumns && result.outputColumns[index]
                  ? result.outputColumns[index]!.sources
                  : null,
            }))
          }
          if (columns === null) this.markIncomplete(`CTE ${cte.name} 输出列来源不完整`)
          localCtes.set(cte.name.toLowerCase(), {
            name: cte.name,
            columns,
            fallbackSources: result.sourcesTouched,
          })
        }
      }
      return this.analyzeBody(
        query.body,
        localCtes,
        query.orderBy,
        query.limit,
        query.offset,
      )
    })
    return {
      outputColumns: wrapped.result.outputColumns,
      sourcesTouched: dedupeSources([
        ...wrapped.sources,
        ...wrapped.result.sourcesTouched,
      ]),
    }
  }

  private analyzeSelect(
    select: SqlSelect,
    ctes: ReadonlyMap<string, CteInfo>,
    orderBy: SqlQuery['orderBy'],
    limit: SqlExpression | undefined,
    offset: SqlExpression | undefined,
  ): QueryAnalysisResult {
    const scope: ScopeEntry[] = []
    const addTableRef = (ref: NonNullable<SqlSelect['from'][number]>): void => {
      if (ref.subquery) {
        const result = this.analyzeQuery(ref.subquery, ctes)
        const alias = ref.alias ?? '__subquery'
        scope.push({
          alias,
          kind: 'subquery',
          displayName: alias,
          columns: result.outputColumns,
          fallbackSources: result.sourcesTouched,
        })
        return
      }
      const name = normalizeRelationName(ref.relationParts ?? [])
      const registered = this.relationMap.get(name.toLowerCase())
      if (registered) {
        const alias = ref.alias ?? registered.name
        const columns: ScopeColumn[] = registered.columns.map((column) => ({
          id: column.id,
          name: column.name ?? column.id,
          sources: [{ relation: registered.name, column: column.id }],
        }))
        this.referencedRelations.add(registered.name)
        scope.push({
          alias,
          kind: 'relation',
          displayName: registered.name,
          columns,
          fallbackSources: columns.flatMap((column) => column.sources ?? []),
        })
        return
      }
      const cte = ctes.get(name.toLowerCase())
      if (cte) {
        const alias = ref.alias ?? cte.name
        scope.push({
          alias,
          kind: 'cte',
          displayName: cte.name,
          columns: cte.columns,
          fallbackSources: cte.fallbackSources,
        })
        return
      }
      this.unresolvedRelations.push(name)
      this.markIncomplete(`未注册关系 ${name}`)
    }
    for (const ref of select.from) addTableRef(ref)
    for (const join of select.joins) addTableRef(join.relation)

    const aliases = new Map<string, AliasInfo>()
    const outputColumns: ScopeColumn[] = []
    let outputComplete = true

    for (const [itemIndex, item] of select.items.entries()) {
      if (item.wildcard) {
        let entries: ScopeEntry[]
        if (item.wildcard.qualifier !== undefined) {
          const entry = scope.find(
            (candidate) =>
              candidate.alias.toLowerCase() === item.wildcard!.qualifier!.toLowerCase(),
          )
          if (!entry) {
            this.unresolvedColumns.push({
              qualifier: item.wildcard.qualifier,
              column: '*',
              reason: 'unknown-relation-alias',
            })
            this.markIncomplete('通配符限定符未解析')
            outputComplete = false
            continue
          }
          entries = [entry]
        } else {
          entries = [...scope]
        }
        const relationNames: string[] = []
        for (const entry of entries) {
          relationNames.push(entry.displayName)
          if (entry.columns) {
            for (const column of entry.columns) {
              const sources = column.sources ?? entry.fallbackSources
              for (const source of sources)
                this.recordSource(source, ['projection'])
              outputColumns.push({
                id: column.id,
                name: column.name ?? column.id,
                sources: column.sources === null ? null : [...column.sources],
              })
            }
          } else {
            this.markIncomplete(`通配符 ${entry.alias}.* 来源不完整`)
            for (const source of entry.fallbackSources)
              this.recordSource(source, ['projection'])
            outputComplete = false
          }
        }
        this.wildcards.push({
          ...(item.wildcard.qualifier ? { qualifier: item.wildcard.qualifier } : {}),
          relations: relationNames,
        })
        continue
      }
      if (!item.expression) continue
      const result = this.analyzeExpression(
        item.expression,
        'projection',
        scope,
        aliases,
        ctes,
      )
      let name = item.alias
      if (!name) {
        if (item.expression.columns.length === 1 && item.expression.functions.length === 0) {
          name = item.expression.columns[0]!.name
        } else {
          name = `column_${itemIndex}`
        }
      }
      const columnSources = result.resolved ? dedupeSources(result.sources) : null
      if (columnSources === null) outputComplete = false
      const column: ScopeColumn = { id: name, name, sources: columnSources }
      outputColumns.push(column)
      aliases.set(name.toLowerCase(), { sources: columnSources })
      if (item.alias) aliases.set(item.alias.toLowerCase(), { sources: columnSources })
    }

    for (const join of select.joins) {
      if (join.on) {
        this.analyzeExpression(join.on, 'join', scope, aliases, ctes)
      }
      for (const columnName of join.using ?? []) {
        const matches = scope
          .map((entry) => ({
            entry,
            column: findColumn(entry.columns, columnName),
          }))
          .filter((item) => item.column !== undefined)
        if (matches.length === 0) {
          this.unresolvedColumns.push({
            column: columnName,
            reason: 'unknown-using-column',
          })
          this.markIncomplete('USING 列未解析')
          continue
        }
        for (const match of matches) {
          const sources =
            match.column!.sources ??
            (match.entry.columns === null ? match.entry.fallbackSources : [])
          for (const source of sources) this.recordSource(source, ['join'])
        }
      }
    }
    if (select.where) {
      this.analyzeExpression(select.where, 'filter', scope, aliases, ctes)
    }
    if (select.groupBy) {
      for (const item of select.groupBy.items) {
        this.analyzeExpression(item, 'groupBy', scope, aliases, ctes)
      }
    }
    if (select.having) {
      this.analyzeExpression(select.having, 'having', scope, aliases, ctes)
    }
    if (select.qualify) {
      this.analyzeExpression(select.qualify, 'filter', scope, aliases, ctes)
    }
    if (select.window) {
      for (const item of select.window) {
        this.analyzeExpression(item, 'window', scope, aliases, ctes)
      }
    }
    if (orderBy) {
      for (const item of orderBy) {
        this.analyzeExpression(item.expression, 'orderBy', scope, aliases, ctes)
      }
    }
    if (limit) this.analyzeExpression(limit, 'filter', scope, aliases, ctes)
    if (offset) this.analyzeExpression(offset, 'filter', scope, aliases, ctes)
    return {
      outputColumns: outputComplete ? outputColumns : null,
      sourcesTouched: [],
    }
  }

  result(): SqlDependencyAnalysis {
    const byRelation: Record<string, string[]> = {}
    const relationColumns = new Map<string, Set<string>>()
    for (const relation of this.referencedRelations) {
      relationColumns.set(relation, new Set())
    }
    const byRole = Object.fromEntries(
      ALL_ROLES.map((role) => [role, new Set<string>()]),
    ) as Record<SqlDependencyRole, Set<string>>
    const details: SqlDependencyDetail[] = []
    for (const entry of [...this.details.values()].sort(
      (a, b) =>
        a.relation.localeCompare(b.relation) || a.column.localeCompare(b.column),
    )) {
      const roles = ALL_ROLES.filter((role) => entry.roles.has(role))
      details.push({ relation: entry.relation, column: entry.column, roles })
      if (!relationColumns.has(entry.relation)) relationColumns.set(entry.relation, new Set())
      relationColumns.get(entry.relation)!.add(entry.column)
      for (const role of roles) byRole[role].add(`${entry.relation}.${entry.column}`)
    }
    for (const relation of [...relationColumns.keys()].sort()) {
      byRelation[relation] = [...relationColumns.get(relation)!].sort()
    }
    const byRoleOut = Object.fromEntries(
      ALL_ROLES.map((role) => [role, [...byRole[role]].sort()]),
    ) as Record<SqlDependencyRole, string[]>
    const complete =
      !this.incomplete &&
      this.unresolvedRelations.length === 0 &&
      this.unresolvedColumns.length === 0
    return {
      status: complete ? 'available' : 'partial',
      complete,
      byRelation,
      byRole: byRoleOut,
      details,
      unresolvedRelations: [...new Set(this.unresolvedRelations)],
      unresolvedColumns: this.unresolvedColumns,
      wildcards: this.wildcards,
      aggregateCalls: this.aggregateCalls,
      reasons: [...this.reasons],
    }
  }
}

export function analyzeSqlDependencies(
  ast: SqlQuery,
  relations: readonly PlanRelation[],
): SqlDependencyAnalysis {
  const analyzer = new DependencyAnalyzer(relations)
  analyzer.analyzeQuery(ast, new Map())
  return analyzer.result()
}

/** 便于调用方将 byRelation 转成质量计算使用的 Map。 */
export function dependencyMapOf(
  analysis: SqlDependencyAnalysis,
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const [relation, columns] of Object.entries(analysis.byRelation)) {
    map.set(relation, new Set(columns))
  }
  return map
}
