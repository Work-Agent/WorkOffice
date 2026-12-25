// ─── 只读 SQL 查询守卫 + 查询依赖/质量辅助 ──────────────────────────────
//
// T1：guardReadOnlySql 现在基于 sql-ast 的 AST 解析 + 白名单校验
//   parseSql → validateSqlAst → resolveSqlAst（resolve 由 service 调用）
// 并在 GuardedSql 中保留 AST；inferSqlDependencies 暂时保留作为查询级质量的
// 词法辅助，T3 会改为完整 AST 作用域/角色依赖分析。
//
// 该模块不依赖 DuckDB 实例，便于单测；DuckDB 执行由 service 负责。

import {
  lexSqlTokens,
  parseSql,
  resolveSqlAst,
  SqlQueryError,
  validateSqlAst,
  type ParsedSql,
  type PlanRelation,
  type SqlLexToken,
  type SqlQuery,
  type SqlQueryBody,
  type SqlResolution,
} from './sql-ast'

export { lexSqlTokens, parseSql, resolveSqlAst, SqlQueryError, validateSqlAst }
export type { ParsedSql, PlanRelation, SqlLexToken, SqlQuery, SqlResolution }

export interface GuardedSql {
  /** 去掉尾部单个分号后的可执行 SQL（保留原始注释/空白） */
  sql: string
  /** 小写标识符 token（含 quoted identifier），用于关系/列匹配 */
  tokens: string[]
  /** 词法 token（含标点/字符串），用于旧词法依赖辅助 */
  lex: SqlLexToken[]
  /** 只读 SQL AST（parseSql 结果） */
  ast: SqlQuery
  /** 是否存在投影通配符 `*` / `alias.*` */
  hasStar: boolean
}

function isWordStart(ch: string): boolean {
  return ch === '_' || /[\p{L}]/u.test(ch)
}

function isWordPart(ch: string): boolean {
  return ch === '_' || ch === '$' || /[\p{L}\p{N}]/u.test(ch)
}

function queryHasWildcard(query: SqlQuery): boolean {
  const visitBody = (body: SqlQueryBody): boolean => {
    if (body.type === 'parenQuery') return queryHasWildcard(body.query)
    if (body.type === 'setOperation') {
      return visitBody(body.left) || visitBody(body.right)
    }
    if (body.items.some((item) => item.wildcard !== undefined)) return true
    if (
      body.joins.some((join) => join.relation.subquery && queryHasWildcard(join.relation.subquery))
    )
      return true
    if (body.from.some((ref) => ref.subquery && queryHasWildcard(ref.subquery))) return true
    const exprWildcards: Array<import('./sql-ast').SqlExpression | undefined> = [
      body.where,
      body.having,
      body.qualify,
      ...(body.groupBy?.items ?? []),
      ...(body.window ?? []),
      ...(body.joins.map((join) => join.on) ?? []),
      ...(body.items.map((item) => item.expression) ?? []),
    ]
    return exprWildcards.some(
      (expr) => expr !== undefined && expr.subqueries.some((sub) => queryHasWildcard(sub)),
    )
  }
  if (query.with?.some((cte) => queryHasWildcard(cte.query))) return true
  return visitBody(query.body)
}

/** 校验只读单语句 SQL，返回可执行文本、标识符 token 与 AST。 */
export function guardReadOnlySql(raw: unknown): GuardedSql {
  const parsed = parseSql(raw)
  validateSqlAst(parsed)
  const identifierTokens: string[] = []
  for (const token of parsed.tokens) {
    if (token.kind === 'word' || token.kind === 'quoted') {
      identifierTokens.push(token.value.toLowerCase())
    }
  }
  return {
    sql: parsed.sql,
    tokens: identifierTokens,
    lex: parsed.tokens,
    ast: parsed.ast,
    hasStar: queryHasWildcard(parsed.ast),
  }
}

/** 提取一段文本/计划字段中的标识符（小写），用于匹配 relation 列 id/name。 */
export function sqlIdentifiersOf(text: string): string[] {
  const out: string[] = []
  let index = 0
  while (index < text.length) {
    const ch = text[index]!
    if (ch === '"') {
      index += 1
      let value = ''
      while (index < text.length) {
        if (text[index] === '"') {
          if (text[index + 1] === '"') {
            value += '"'
            index += 2
            continue
          }
          index += 1
          break
        }
        value += text[index]
        index += 1
      }
      if (value) out.push(value.toLowerCase())
      continue
    }
    if (isWordStart(ch)) {
      const start = index
      index += 1
      while (index < text.length && isWordPart(text[index]!)) index += 1
      out.push(text.slice(start, index).toLowerCase())
      continue
    }
    index += 1
  }
  return out
}

interface PlanScan {
  relation: PlanRelation
  columns: Set<string>
}

/** 从 DuckDB `EXPLAIN (FORMAT json)` 的 physical_plan JSON 中提取查询依赖的 relation/列。 */
export function extractPlanDependencies(
  planRoot: unknown,
  relations: readonly PlanRelation[],
  sqlTokens: readonly string[] = [],
): Map<string, Set<string>> {
  const byName = new Map<string, PlanRelation>()
  const byLower = new Map<string, PlanRelation>()
  for (const relation of relations) {
    byName.set(relation.name, relation)
    byLower.set(relation.name.toLowerCase(), relation)
  }
  const scans: PlanScan[] = []
  const extras: string[] = []

  const addMatching = (
    relation: PlanRelation,
    text: string,
    target: Set<string>,
  ): void => {
    const tokens = sqlIdentifiersOf(text)
    for (const token of tokens) {
      const column = relation.columns.find(
        (item) => item.id.toLowerCase() === token || item.name?.toLowerCase() === token,
      )
      if (column) target.add(column.id)
    }
  }

  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    const record = node as Record<string, unknown>
    const extra = record['extra_info']
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      const info = extra as Record<string, unknown>
      for (const value of Object.values(info)) {
        if (typeof value === 'string') extras.push(value)
        else if (value !== null && value !== undefined)
          extras.push(JSON.stringify(value))
      }
      const rawTable = typeof info['Table'] === 'string' ? info['Table'] : ''
      const table = rawTable.replace(/^"(.*)"$/, '$1')
      const relation = byName.get(table) ?? byLower.get(table.toLowerCase())
      if (relation) {
        const columns = new Set<string>()
        const projections = info['Projections']
        const list = Array.isArray(projections) ? projections : [projections]
        for (const entry of list) {
          if (typeof entry === 'string') addMatching(relation, entry, columns)
        }
        if (typeof info['Filters'] === 'string') addMatching(relation, info['Filters'], columns)
        scans.push({ relation, columns })
      }
    }
    const children = record['children']
    if (Array.isArray(children)) for (const child of children) visit(child)
  }
  visit(planRoot)

  const result = new Map<string, Set<string>>()
  for (const scan of scans) {
    const existing = result.get(scan.relation.name) ?? new Set<string>()
    for (const col of scan.columns) existing.add(col)
    result.set(scan.relation.name, existing)
  }

  // 单表查询：扫描节点通常把投影下推为空（如 GROUPING SETS / 表达式投影），
  // 此时计划里其他节点的 Projections/Groups/Aggregates 仍准确列出了列名；
  // 只有一个 relation 时把这些列归给它，避免漏掉真正被使用的列。
  if (result.size === 1) {
    const onlyName = [...result.keys()][0]!
    const relation = byName.get(onlyName) ?? byLower.get(onlyName.toLowerCase())!
    const target = result.get(onlyName)!
    for (const text of extras) addMatching(relation, text, target)
  }

  // 多表下扫描投影仍可能为空（极少见）：用 SQL 标识符 token 作为保守回退；
  // 只匹配该 relation 自己的列 id/name，不把其它源的同名列乱归属。
  if (result.size > 1) {
    for (const [name, target] of result) {
      if (target.size > 0) continue
      const relation = byName.get(name) ?? byLower.get(name.toLowerCase())!
      for (const token of sqlTokens) {
        const column = relation.columns.find(
          (item) => item.id.toLowerCase() === token || item.name?.toLowerCase() === token,
        )
        if (column) target.add(column.id)
      }
    }
  }
  return result
}

/** SQL 关键字（避免把关键字误当未限定列名）。 */
const SQL_KEYWORDS = new Set([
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
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'WITH',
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
  'RECURSIVE',
])

const FROM_CLAUSE_END = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'WINDOW',
  'QUALIFY',
  'RETURNING',
])

/**
 * 从 SQL 文本（词法 token）解析 FROM/JOIN 关系与别名，再按
 * `alias.column` / 未限定列名推断每个 relation 实际引用的列。
 * 这是查询级 quality 的主来源：DuckDB 计划可能使用位置列 #0/#2，
 * 不能直接可靠还原表/列；SQL 文本本身保留了显式限定名。
 */
export function inferSqlDependencies(
  guarded: GuardedSql,
  relations: readonly PlanRelation[],
): Map<string, Set<string>> {
  const tokens = guarded.lex
  const byName = new Map<string, PlanRelation>()
  for (const relation of relations) byName.set(relation.name.toLowerCase(), relation)
  const aliasToRelation = new Map<string, PlanRelation>()
  const referenced = new Map<string, Set<string>>()

  const isIdent = (token: SqlLexToken | undefined): token is SqlLexToken =>
    token?.kind === 'word' || token?.kind === 'quoted'
  const tokenValue = (token: SqlLexToken): string => token.value.toLowerCase()
  const findColumn = (relation: PlanRelation, token: string) =>
    relation.columns.find(
      (column) =>
        column.id.toLowerCase() === token.toLowerCase() ||
        column.name?.toLowerCase() === token.toLowerCase(),
    )
  const addRelation = (relation: PlanRelation, alias?: string): void => {
    if (!referenced.has(relation.name)) referenced.set(relation.name, new Set())
    if (alias) aliasToRelation.set(alias.toLowerCase(), relation)
    aliasToRelation.set(relation.name.toLowerCase(), relation)
  }
  const clauseKeyword = (token: SqlLexToken | undefined): boolean =>
    token?.kind === 'word' &&
    (SQL_KEYWORDS.has(token.value.toUpperCase()) || FROM_CLAUSE_END.has(token.value.toUpperCase()))

  const parseTableRef = (start: number): number => {
    const token = tokens[start]
    if (!isIdent(token)) return start
    if (token.kind === 'word' && SQL_KEYWORDS.has(token.value.toUpperCase())) return start
    const relation = byName.get(tokenValue(token))
    if (!relation) return start + 1
    let index = start + 1
    let alias: string | undefined
    if (tokens[index]?.kind === 'word' && tokens[index]!.value.toUpperCase() === 'AS') {
      index += 1
      if (isIdent(tokens[index]) && !clauseKeyword(tokens[index])) {
        alias = tokenValue(tokens[index]!)
        index += 1
      }
    } else if (isIdent(tokens[index]) && !clauseKeyword(tokens[index])) {
      alias = tokenValue(tokens[index]!)
      index += 1
    }
    addRelation(relation, alias ?? tokenValue(token))
    return index
  }

  // 第一遍：FROM / JOIN 关系与别名（含 FROM 后的逗号连接；子查询内部的 FROM/JOIN 也按 token 扫描）。
  let inFromClause = false
  let parenDepth = 0
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'punct' && token.value === '(') {
      parenDepth += 1
      continue
    }
    if (token.kind === 'punct' && token.value === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      continue
    }
    if (token.kind === 'word') {
      const upper = token.value.toUpperCase()
      if (upper === 'FROM' || upper === 'JOIN') {
        inFromClause = true
        index = parseTableRef(index + 1) - 1
      } else if (FROM_CLAUSE_END.has(upper)) {
        inFromClause = false
      }
      continue
    }
    if (inFromClause && token.kind === 'punct' && token.value === ',') {
      index = parseTableRef(index + 1) - 1
    }
  }

  // 第二遍：解析限定/未限定列引用与通配符。
  const addColumnToken = (relation: PlanRelation, token: string): void => {
    const column = findColumn(relation, token)
    if (!column) return
    const set = referenced.get(relation.name) ?? new Set<string>()
    set.add(column.id)
    referenced.set(relation.name, set)
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'punct' && token.value === '*') {
      const prev = tokens[index - 1]
      if (prev?.kind === 'punct' && prev.value === '(') continue
      if (prev?.kind === 'punct' && prev.value === '.') {
        const qualifier = tokens[index - 2]
        if (isIdent(qualifier)) {
          const relation = aliasToRelation.get(tokenValue(qualifier))
          if (relation) {
            const set = referenced.get(relation.name) ?? new Set<string>()
            for (const column of relation.columns) set.add(column.id)
            referenced.set(relation.name, set)
          }
        }
        continue
      }
      const prevWord = prev?.kind === 'word' ? prev.value.toUpperCase() : ''
      const isSelectStar =
        !prev ||
        ['SELECT', 'DISTINCT', 'ALL', ','].includes(prev.value) ||
        prevWord === 'SELECT' ||
        prevWord === 'DISTINCT' ||
        prevWord === 'ALL' ||
        prev?.kind === 'punct'
      if (!isSelectStar) continue
      for (const [name, set] of referenced) {
        const relation = byName.get(name.toLowerCase())
        if (!relation) continue
        for (const column of relation.columns) set.add(column.id)
      }
      continue
    }
    if (!isIdent(token)) continue
    const value = tokenValue(token)
    const next = tokens[index + 1]
    const next2 = tokens[index + 2]
    if (next?.kind === 'punct' && next.value === '.' && isIdent(next2)) {
      const relation = aliasToRelation.get(value)
      if (relation) {
        addColumnToken(relation, tokenValue(next2!))
        index += 2
        continue
      }
      // 非关系限定（例如结构体字段）：跳过点号后的字段 token，避免误当列名。
      index += 2
      continue
    }
    if (token.kind === 'word' && SQL_KEYWORDS.has(token.value.toUpperCase())) continue
    if (next?.kind === 'punct' && next.value === '(') continue // 函数调用
    if (aliasToRelation.has(value)) continue // 表名/别名本身
    // 未限定列名：匹配所有已引用关系；若多表同名列会有歧义（实际 SQL 会报错或 USING），保守标记。
    for (const [name, set] of referenced) {
      const relation = byName.get(name.toLowerCase())
      if (!relation) continue
      const column = findColumn(relation, value)
      if (column) set.add(column.id)
    }
  }
  return referenced
}

/** 把用户 SQL 包裹成有界查询（限制返回行数，但不改变内层语义）。 */
export function wrapBoundedSql(sql: string, limit: number): string {
  const bounded = Math.max(1, Math.floor(limit))
  return `SELECT * FROM (\n${sql}\n) AS "__ws_query" LIMIT ${bounded}`
}
