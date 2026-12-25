// ─── 只读 SQL 查询守卫 + 查询依赖/质量辅助 ──────────────────────────────
//
// `xlsx.query` 允许 Agent 生成只读 SELECT/WITH SQL，但服务端必须做硬约束：
//   - 单条语句、只读（禁止 DDL/DML/ATTACH/COPY/PRAGMA/SET/事务等）；
//   - 禁止 DuckDB 文件/网络/外部扫描表函数（配合 enable_external_access=false）；
//   - SQL 由程序包裹 LIMIT 执行，结果仍受 maxResultRows / maxResultBytes 限制；
//   - 通过 `EXPLAIN (FORMAT json)` 的实际逻辑/物理计划提取查询真正依赖的
//     relation / column，用于查询级质量提示（而不是无差别返回所有 warning）。
//
// 该模块不依赖 DuckDB 实例，便于单测；DuckDB 执行由 service 负责。

export class SqlQueryError extends Error {
  readonly code: string
  constructor(message: string, code = 'analysis.invalid-sql') {
    super(message)
    this.name = 'SqlQueryError'
    this.code = code
  }
}

export interface SqlLexToken {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'punct'
  value: string
  start: number
  end: number
}

export interface GuardedSql {
  /** 去掉尾部单个分号后的可执行 SQL（保留原始注释/空白） */
  sql: string
  /** 小写标识符 token（含 quoted identifier），用于关系/列匹配 */
  tokens: string[]
  /** 词法 token（含标点/字符串），用于解析 FROM/JOIN 别名与列依赖 */
  lex: SqlLexToken[]
  /** 是否存在投影通配符 `*` */
  hasStar: boolean
}

type LexToken = SqlLexToken

const MAX_SQL_LENGTH = 100_000

const FORBIDDEN_WORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'MERGE',
  'UPSERT',
  'ATTACH',
  'DETACH',
  'COPY',
  'EXPORT',
  'IMPORT',
  'PRAGMA',
  'CALL',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'SET',
  'RESET',
  'INSTALL',
  'LOAD',
  'VACUUM',
  'CHECKPOINT',
  'USE',
  'GRANT',
  'REVOKE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'TRANSACTION',
  'SAVEPOINT',
  'RELEASE',
  'INTO',
  'EXPLAIN',
  'DESCRIBE',
  'SHOW',
])

const FORBIDDEN_FUNCTIONS = new Set([
  'read_csv',
  'read_csv_auto',
  'read_json',
  'read_json_auto',
  'read_ndjson',
  'read_ndjson_auto',
  'read_parquet',
  'read_text',
  'read_blob',
  'glob',
  'parquet_scan',
  'parquet_metadata',
  'parquet_schema',
  'sqlite_scan',
  'sqlite_attach',
  'postgres_scan',
  'postgres_attach',
  'mysql_scan',
  'httpfs',
  'delta_scan',
  'iceberg_scan',
  'sniff_csv',
  'duckdb_extensions',
])

function fail(message: string): never {
  throw new SqlQueryError(message)
}

function isWordStart(ch: string): boolean {
  return ch === '_' || /[\p{L}]/u.test(ch)
}

function isWordPart(ch: string): boolean {
  return ch === '_' || ch === '$' || /[\p{L}\p{N}]/u.test(ch)
}

function lexSql(sql: string): LexToken[] {
  const tokens: LexToken[] = []
  let index = 0
  const length = sql.length
  while (index < length) {
    const ch = sql[index]!
    if (/\s/.test(ch)) {
      index += 1
      continue
    }
    if (ch === '-' && sql[index + 1] === '-') {
      index += 2
      while (index < length && sql[index] !== '\n' && sql[index] !== '\r') index += 1
      continue
    }
    if (ch === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      if (end < 0) fail('SQL 注释未闭合')
      index = end + 2
      continue
    }
    if (ch === "'") {
      const start = index
      index += 1
      let closed = false
      while (index < length) {
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2
            continue
          }
          index += 1
          closed = true
          break
        }
        index += 1
      }
      if (!closed) fail('SQL 字符串未闭合')
      tokens.push({ kind: 'string', value: sql.slice(start, index), start, end: index })
      continue
    }
    if (ch === '"' || ch === '[') {
      const closer = ch === '"' ? '"' : ']'
      const start = index
      index += 1
      let value = ''
      let closed = false
      while (index < length) {
        const current = sql[index]!
        if (current === closer) {
          if (ch === '"' && sql[index + 1] === '"') {
            value += '"'
            index += 2
            continue
          }
          index += 1
          closed = true
          break
        }
        value += current
        index += 1
      }
      if (!closed) fail('SQL 标识符未闭合')
      tokens.push({ kind: 'quoted', value, start, end: index })
      continue
    }
    if (ch === '$') {
      // PostgreSQL 风格 dollar-quoted 字符串：$tag$ ... $tag$
      const match = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(index))
      if (!match) fail('SQL 含不支持的 $ 语法')
      const delimiter = match[0]
      const start = index
      const end = sql.indexOf(delimiter, index + delimiter.length)
      if (end < 0) fail('SQL dollar-quoted 字符串未闭合')
      index = end + delimiter.length
      tokens.push({ kind: 'string', value: sql.slice(start, index), start, end: index })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = index
      index += 1
      while (index < length && /[0-9A-Za-z_.]/.test(sql[index]!)) index += 1
      tokens.push({ kind: 'number', value: sql.slice(start, index), start, end: index })
      continue
    }
    if (isWordStart(ch)) {
      const start = index
      index += 1
      while (index < length && isWordPart(sql[index]!)) index += 1
      tokens.push({ kind: 'word', value: sql.slice(start, index), start, end: index })
      continue
    }
    tokens.push({ kind: 'punct', value: ch, start: index, end: index + 1 })
    index += 1
  }
  return tokens
}

/** 校验只读单语句 SQL，返回可执行文本与标识符 token。 */
export function guardReadOnlySql(raw: unknown): GuardedSql {
  if (typeof raw !== 'string') fail('SQL 必须是字符串')
  const sql = raw.trim()
  if (!sql) fail('SQL 不能为空')
  if (sql.length > MAX_SQL_LENGTH) fail(`SQL 过长（上限 ${MAX_SQL_LENGTH} 字符）`)
  if (sql.includes('\u0000')) fail('SQL 含非法 NUL 字符')
  const tokens = lexSql(sql)
  const significant = tokens
  if (significant.length === 0) fail('SQL 不能为空')

  const semicolons = significant.filter((token) => token.kind === 'punct' && token.value === ';')
  if (semicolons.length > 1) fail('只允许单条 SQL 语句（检测到多个分号）')
  if (semicolons.length === 1) {
    const last = significant[significant.length - 1]!
    if (last.kind !== 'punct' || last.value !== ';')
      fail('只允许单条 SQL 语句（分号后还有内容）')
  }
  let clean = sql
  if (semicolons.length === 1) {
    const at = semicolons[0]!.start
    clean = `${sql.slice(0, at)}${sql.slice(at + 1)}`.trim()
  }

  const firstWord = significant.find((token) => token.kind === 'word' || token.kind === 'quoted')
  // 允许以括号开头的 SELECT；找到第一个真正的关键字。
  const leadingPunct = significant[0]
  if (
    leadingPunct?.kind === 'punct' &&
    leadingPunct.value !== '(' &&
    leadingPunct.value !== ')' &&
    leadingPunct.value !== ';'
  ) {
    fail(`SQL 必须以 SELECT 或 WITH 开头`)
  }
  if (
    firstWord?.kind === 'word' &&
    !['SELECT', 'WITH'].includes(firstWord.value.toUpperCase()) &&
    !significant.slice(0, significant.indexOf(firstWord)).every((token) => token.kind === 'punct' && token.value === '(')
  ) {
    fail(`SQL 必须以 SELECT 或 WITH 开头（当前：${firstWord.value}）`)
  }
  if (!firstWord) fail('SQL 必须以 SELECT 或 WITH 开头')
  // 更严格：第一个非括号有效 word 必须是 SELECT/WITH。
  const firstKeyword = significant.find(
    (token) => token.kind === 'word',
  )
  if (!firstKeyword || !['SELECT', 'WITH'].includes(firstKeyword.value.toUpperCase())) {
    fail(`SQL 必须以 SELECT 或 WITH 开头${firstKeyword ? `（当前：${firstKeyword.value}）` : ''}`)
  }

  const forbidden: string[] = []
  for (let index = 0; index < significant.length; index += 1) {
    const token = significant[index]!
    if (token.kind === 'word') {
      const upper = token.value.toUpperCase()
      if (FORBIDDEN_WORDS.has(upper)) forbidden.push(upper)
      const next = significant[index + 1]
      if (
        next?.kind === 'punct' &&
        next.value === '(' &&
        FORBIDDEN_FUNCTIONS.has(token.value.toLowerCase())
      ) {
        forbidden.push(token.value)
      }
    }
  }
  if (forbidden.length > 0) {
    fail(`只允许只读 SELECT/WITH 查询，禁止：${[...new Set(forbidden)].join(' / ')}`)
  }

  const identifierTokens: string[] = []
  let hasStar = false
  for (const token of significant) {
    if (token.kind === 'word') identifierTokens.push(token.value.toLowerCase())
    else if (token.kind === 'quoted') identifierTokens.push(token.value.toLowerCase())
    else if (token.kind === 'punct' && token.value === '*') hasStar = true
  }
  return { sql: clean, tokens: identifierTokens, lex: significant, hasStar }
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

export interface PlanRelation {
  name: string
  columns: ReadonlyArray<{ id: string; name?: string }>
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
