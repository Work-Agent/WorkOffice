// ─── 只读 DuckDB SQL AST：词法 → 语法 AST → 白名单校验 → 基础绑定 ────────
//
// T1 安全边界：
//   parseSql(sql)              → ParsedSql（单语句 AST；只构造 SELECT/WITH 结构）
//   validateSqlAst(parsed)     → 语法/操作白名单（只读、禁止 DDL/DML/危险函数）
//   resolveSqlAst(parsed, rel) → 表引用/CTE/别名/基础列绑定（完整作用域与角色分析在 T3）
//
// 设计取舍：已评估 pgsql-ast-parser / node-sql-parser，两者均无法解析
// DuckDB 实际分析语料中的 GROUPING SETS、TRY_CAST、QUALIFY、GROUP BY ALL
// 等语法；因此这里实现针对只读 SELECT/WITH 的轻量 AST 解析器，完全覆盖
// 当前 DuckDB 分析方言，不引入额外依赖。表达式保留结构化引用信息
// （列引用/函数调用/子查询/通配符），而不是仅做关键词黑名单。

export class SqlQueryError extends Error {
  readonly code: string
  constructor(message: string, code = 'analysis.invalid-sql') {
    super(message)
    this.name = 'SqlQueryError'
    this.code = code
  }
}

function fail(message: string): never {
  throw new SqlQueryError(message)
}

export interface SqlLexToken {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'punct'
  value: string
  start: number
  end: number
}

export interface SqlColumnRef {
  qualifier?: string
  name: string
  quoted?: boolean
}

export interface SqlExpression {
  kind: 'expression'
  tokens: SqlLexToken[]
  columns: SqlColumnRef[]
  functions: string[]
  /** `alias.*` / `*` inside expression (仅用于校验，不等同于投影通配符) */
  wildcards: string[]
  subqueries: SqlQuery[]
}

export interface SqlSelectItem {
  expression?: SqlExpression
  wildcard?: { qualifier?: string }
  alias?: string
}

export interface SqlRelationRef {
  relationParts?: string[]
  alias?: string
  subquery?: SqlQuery
}

export interface SqlJoin {
  type: 'inner' | 'left' | 'right' | 'full' | 'cross' | 'natural'
  relation: SqlRelationRef
  on?: SqlExpression
  using?: string[]
}

export interface SqlGroupBy {
  all?: boolean
  items: SqlExpression[]
}

export interface SqlOrderBy {
  expression: SqlExpression
  direction?: 'asc' | 'desc'
  nulls?: 'first' | 'last'
}

export interface SqlSelect {
  type: 'select'
  distinct?: boolean | { on: SqlExpression[] }
  items: SqlSelectItem[]
  from: SqlRelationRef[]
  joins: SqlJoin[]
  where?: SqlExpression
  groupBy?: SqlGroupBy
  having?: SqlExpression
  qualify?: SqlExpression
  window?: SqlExpression[]
}

export interface SqlSetOperation {
  type: 'setOperation'
  op: 'union' | 'intersect' | 'except'
  all: boolean
  left: SqlQueryBody
  right: SqlQueryBody
}

export interface SqlParenQuery {
  type: 'parenQuery'
  query: SqlQuery
}

export type SqlQueryBody = SqlSelect | SqlSetOperation | SqlParenQuery

export interface SqlCte {
  name: string
  columns?: string[]
  query: SqlQuery
}

export interface SqlQuery {
  type: 'query'
  with?: SqlCte[]
  body: SqlQueryBody
  orderBy?: SqlOrderBy[]
  limit?: SqlExpression
  offset?: SqlExpression
}

export interface ParsedSql {
  /** 去掉尾部单个分号后的可执行 SQL（保留原始注释/空白） */
  sql: string
  /** 全量有效 token（不含尾部单分号） */
  tokens: SqlLexToken[]
  ast: SqlQuery
}

export interface SqlValidationResult {
  ok: true
  statementType: 'select' | 'with'
  readOnly: true
}

export interface PlanRelation {
  name: string
  columns: ReadonlyArray<{ id: string; name?: string }>
}

export interface SqlResolvedRelation {
  name: string
  registeredName: string
  alias: string
  source: 'relation' | 'cte' | 'subquery'
}

export interface SqlResolvedReference {
  qualifier?: string
  column: string
  relation?: string
  resolvedColumn?: string
  via: 'relation' | 'cte' | 'subquery' | 'alias'
}

export interface SqlUnresolvedColumn {
  qualifier?: string
  column: string
  relation?: string
  reason: string
}

export interface SqlResolution {
  complete: boolean
  relations: SqlResolvedRelation[]
  references: SqlResolvedReference[]
  unresolvedRelations: string[]
  unresolvedColumns: SqlUnresolvedColumn[]
  ctes: string[]
  wildcards: Array<{ qualifier?: string; resolvedRelation?: string }>
}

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
  'RETURNING',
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
  'getenv',
  'set_config',
  'install',
  'load',
])

const FORBIDDEN_FUNCTION_PREFIXES = [
  'read_',
  'duckdb_',
  'pragma_',
  'sqlite_',
  'postgres_',
  'mysql_',
  'http_',
  'delta_',
  'iceberg_',
  'system_',
]

function isForbiddenFunction(name: string): boolean {
  const lower = name.toLowerCase()
  if (FORBIDDEN_FUNCTIONS.has(lower)) return true
  if (lower.endsWith('_scan')) return true
  return FORBIDDEN_FUNCTION_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function isWordStart(ch: string): boolean {
  return ch === '_' || /[\p{L}]/u.test(ch)
}

function isWordPart(ch: string): boolean {
  return ch === '_' || ch === '$' || /[\p{L}\p{N}]/u.test(ch)
}

/** DuckDB 词法分析（跳过注释、识别引号标识符/字符串/dollar string/Unicode 标识符）。 */
export function lexSqlTokens(sql: string): SqlLexToken[] {
  const tokens: SqlLexToken[] = []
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

const EXPRESSION_KEYWORDS = new Set([
  'ALL',
  'AND',
  'ANY',
  'ARRAY',
  'AS',
  'ASC',
  'BETWEEN',
  'BOTH',
  'BY',
  'CASE',
  'CAST',
  'COLLATE',
  'CURRENT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'DAY',
  'DAYS',
  'DESC',
  'DISTINCT',
  'ELSE',
  'END',
  'ESCAPE',
  'EXISTS',
  'EXTRACT',
  'FALSE',
  'FILTER',
  'FIRST',
  'FOLLOWING',
  'FROM',
  'GROUP',
  'GROUPS',
  'HOUR',
  'HOURS',
  'ILIKE',
  'IN',
  'INTERVAL',
  'IS',
  'LAST',
  'LEADING',
  'LIKE',
  'MINUTE',
  'MINUTES',
  'MONTH',
  'MONTHS',
  'NOT',
  'NULL',
  'NULLS',
  'OR',
  'ORDER',
  'OVER',
  'PARTITION',
  'PRECEDING',
  'RANGE',
  'ROW',
  'ROWS',
  'SECOND',
  'SECONDS',
  'SELECT',
  'SIMILAR',
  'SOME',
  'THEN',
  'TIME',
  'TO',
  'TRAILING',
  'TRUE',
  'TRY_CAST',
  'UNBOUNDED',
  'UNKNOWN',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
  'WITHIN',
  'YEAR',
  'YEARS',
  'ZONE',
  // 类型名（CAST/TRY_CAST/:: 后）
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
  'TIME',
  'TIMESTAMP',
  'TINYINT',
  'UBIGINT',
  'UHUGEINT',
  'UINTEGER',
  'USMALLINT',
  'UTINYINT',
  'UUID',
  'VARCHAR',
])

const SELECT_ITEM_STOP_WORDS = new Set([
  'FROM',
  'INTO',
  'WHERE',
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'AS',
])

const WHERE_STOP_WORDS = new Set([
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
])

const GROUP_BY_STOP_WORDS = new Set([
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
])

const HAVING_STOP_WORDS = new Set([
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
])

const ORDER_STOP_WORDS = new Set([
  'ASC',
  'DESC',
  'NULLS',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'FETCH',
])

const JOIN_STOP_WORDS = new Set([
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'WHERE',
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
])

const JOIN_PREFIX_WORDS = new Set([
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'NATURAL',
])

const ALIAS_STOP_WORDS = new Set([
  'FROM',
  'WHERE',
  'GROUP',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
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
  'AS',
  'SET',
  'VALUES',
  'PIVOT',
  'UNPIVOT',
])

const EXPRESSION_SKIP_WORDS = new Set([
  ...EXPRESSION_KEYWORDS,
  'DISTINCT',
  'ALL',
  'AND',
  'OR',
  'NOT',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'UNKNOWN',
  'IN',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'SIMILAR',
  'TO',
  'ESCAPE',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'OVER',
  'PARTITION',
  'BY',
  'ROWS',
  'RANGE',
  'GROUPS',
  'PRECEDING',
  'FOLLOWING',
  'UNBOUNDED',
  'CURRENT',
  'ROW',
  'NULLS',
  'FIRST',
  'LAST',
  'ASC',
  'DESC',
  'FILTER',
  'WHERE',
  'WITHIN',
  'GROUP',
  'SELECT',
  'FROM',
  'AS',
  'AT',
  'TIME',
  'ZONE',
  'INTERVAL',
  'DAY',
  'DAYS',
  'HOUR',
  'HOURS',
  'MINUTE',
  'MINUTES',
  'SECOND',
  'SECONDS',
  'MONTH',
  'MONTHS',
  'YEAR',
  'YEARS',
  'ARRAY',
  'GROUPING',
  'SETS',
  'CUBE',
])

class SqlParser {
  private pos = 0
  constructor(private readonly tokens: SqlLexToken[]) {}

  private peek(offset = 0): SqlLexToken | undefined {
    return this.tokens[this.pos + offset]
  }

  private eof(): boolean {
    return this.pos >= this.tokens.length
  }

  private atWord(word: string): boolean {
    const token = this.peek()
    return token?.kind === 'word' && token.value.toUpperCase() === word
  }

  private matchWord(word: string): boolean {
    if (!this.atWord(word)) return false
    this.pos += 1
    return true
  }

  private expectWord(word: string): void {
    if (!this.matchWord(word)) fail(`期望 ${word}${this.positionHint()}`)
  }

  private atPunct(value: string): boolean {
    const token = this.peek()
    return token?.kind === 'punct' && token.value === value
  }

  private matchPunct(value: string): boolean {
    if (!this.atPunct(value)) return false
    this.pos += 1
    return true
  }

  private expectPunct(value: string): void {
    if (!this.matchPunct(value)) fail(`期望 ${value}${this.positionHint()}`)
  }

  private positionHint(): string {
    const token = this.peek()
    if (!token) return '（SQL 已结束）'
    return `（位置 ${token.start}：${JSON.stringify(token.value)}）`
  }

  private isIdentToken(token: SqlLexToken | undefined): token is SqlLexToken {
    return token?.kind === 'word' || token?.kind === 'quoted'
  }

  private parseIdentifier(label: string): string {
    const token = this.peek()
    if (!this.isIdentToken(token)) fail(`${label} 需要标识符${this.positionHint()}`)
    if (token.kind === 'word' && FORBIDDEN_WORDS.has(token.value.toUpperCase()))
      fail(`${label} 不能使用保留关键字：${token.value}`)
    this.pos += 1
    return token.value
  }

  private parseIdentifierList(): string[] {
    const items: string[] = []
    do {
      items.push(this.parseIdentifier('列名'))
    } while (this.matchPunct(','))
    return items
  }

  private collectExpressionTokens(
    stopWords: ReadonlySet<string>,
    options: { stopAtComma?: boolean; stopPuncts?: ReadonlySet<string> } = {},
  ): SqlLexToken[] {
    const start = this.pos
    let depth = 0
    while (!this.eof()) {
      const token = this.peek()!
      if (token.kind === 'punct' && token.value === '(') {
        depth += 1
        this.pos += 1
        continue
      }
      if (token.kind === 'punct' && token.value === ')') {
        if (depth === 0) break
        depth -= 1
        this.pos += 1
        continue
      }
      if (depth === 0) {
        if (token.kind === 'punct' && options.stopPuncts?.has(token.value)) break
        if (token.kind === 'punct' && options.stopAtComma === true && token.value === ',') break
        if (token.kind === 'word') {
          const upper = token.value.toUpperCase()
          const next = this.peek(1)
          const isFunctionLikeStop =
            (upper === 'LEFT' || upper === 'RIGHT') &&
            next?.kind === 'punct' &&
            next.value === '('
          if (!isFunctionLikeStop && stopWords.has(upper)) break
        }
      }
      this.pos += 1
    }
    return this.tokens.slice(start, this.pos)
  }

  parse(): SqlQuery {
    const query = this.parseQuery()
    if (!this.eof()) fail(`SQL 语句存在未识别内容${this.positionHint()}`)
    return query
  }

  parseQuery(): SqlQuery {
    const withClause: SqlCte[] = []
    if (this.matchWord('WITH')) {
      this.matchWord('RECURSIVE')
      for (;;) {
        const name = this.parseIdentifier('CTE 名称')
        let columns: string[] | undefined
        if (this.matchPunct('(')) {
          columns = this.parseIdentifierList()
          this.expectPunct(')')
        }
        this.expectWord('AS')
        if (this.matchWord('NOT')) {
          this.expectWord('MATERIALIZED')
        } else {
          this.matchWord('MATERIALIZED')
        }
        this.expectPunct('(')
        const query = this.parseQuery()
        this.expectPunct(')')
        withClause.push({
          name,
          ...(columns ? { columns } : {}),
          query,
        })
        if (!this.matchPunct(',')) break
      }
    }
    const body = this.parseSetExpression()
    let orderBy: SqlOrderBy[] | undefined
    if (this.matchWord('ORDER')) {
      this.expectWord('BY')
      orderBy = this.parseOrderByList()
    }
    let limit: SqlExpression | undefined
    let offset: SqlExpression | undefined
    // 支持 LIMIT / OFFSET 的两种常见顺序。
    for (let guard = 0; guard < 2; guard += 1) {
      if (this.matchWord('LIMIT')) {
        if (limit) fail('LIMIT 重复')
        const tokens = this.collectExpressionTokens(
          new Set(['OFFSET']),
          { stopPuncts: new Set([')']) },
        )
        if (tokens.length === 0) fail('LIMIT 缺少表达式')
        limit = buildExpression(tokens)
        continue
      }
      if (this.matchWord('OFFSET')) {
        if (offset) fail('OFFSET 重复')
        const tokens = this.collectExpressionTokens(
          new Set(['LIMIT']),
          { stopPuncts: new Set([')']) },
        )
        if (tokens.length === 0) fail('OFFSET 缺少表达式')
        offset = buildExpression(tokens)
        continue
      }
      break
    }
    return {
      type: 'query',
      ...(withClause.length > 0 ? { with: withClause } : {}),
      body,
      ...(orderBy ? { orderBy } : {}),
      ...(limit ? { limit } : {}),
      ...(offset ? { offset } : {}),
    }
  }

  private parseSetExpression(): SqlQueryBody {
    let left = this.parseSetTerm()
    for (;;) {
      let op: SqlSetOperation['op'] | undefined
      if (this.matchWord('UNION')) op = 'union'
      else if (this.matchWord('INTERSECT')) op = 'intersect'
      else if (this.matchWord('EXCEPT')) op = 'except'
      if (!op) break
      let all = false
      if (this.matchWord('ALL')) all = true
      else this.matchWord('DISTINCT')
      const right = this.parseSetTerm()
      left = { type: 'setOperation', op, all, left, right }
    }
    return left
  }

  private parseSetTerm(): SqlQueryBody {
    if (this.matchPunct('(')) {
      const query = this.parseQuery()
      this.expectPunct(')')
      return { type: 'parenQuery', query }
    }
    return this.parseSelect()
  }

  private parseSelect(): SqlSelect {
    this.expectWord('SELECT')
    let distinct: SqlSelect['distinct']
    if (this.matchWord('DISTINCT')) {
      if (this.matchWord('ON')) {
        this.expectPunct('(')
        const on: SqlExpression[] = []
        do {
          const tokens = this.collectExpressionTokens(
            new Set(),
            { stopAtComma: true, stopPuncts: new Set([')']) },
          )
          if (tokens.length === 0) fail('DISTINCT ON 缺少表达式')
          on.push(buildExpression(tokens))
        } while (this.matchPunct(','))
        this.expectPunct(')')
        distinct = { on }
      } else {
        distinct = true
      }
    } else {
      this.matchWord('ALL')
    }

    const items: SqlSelectItem[] = []
    for (;;) {
      items.push(this.parseSelectItem())
      if (!this.matchPunct(',')) break
    }

    const from: SqlRelationRef[] = []
    const joins: SqlJoin[] = []
    if (this.matchWord('FROM')) {
      from.push(this.parseTableRef())
      for (;;) {
        if (this.matchPunct(',')) {
          joins.push({
            type: 'cross',
            relation: this.parseTableRef(),
          })
          continue
        }
        if (this.atJoinStart()) {
          joins.push(this.parseJoin())
          continue
        }
        break
      }
    }
    let where: SqlExpression | undefined
    if (this.matchWord('WHERE')) {
      const tokens = this.collectExpressionTokens(
        WHERE_STOP_WORDS,
        { stopPuncts: new Set([')']) },
      )
      if (tokens.length === 0) fail('WHERE 缺少表达式')
      where = buildExpression(tokens)
    }
    let groupBy: SqlGroupBy | undefined
    if (this.matchWord('GROUP')) {
      this.expectWord('BY')
      if (this.matchWord('ALL')) {
        groupBy = { all: true, items: [] }
      } else {
        const items: SqlExpression[] = []
        for (;;) {
          const tokens = this.collectExpressionTokens(
            GROUP_BY_STOP_WORDS,
            { stopAtComma: true, stopPuncts: new Set([')']) },
          )
          if (tokens.length === 0) fail('GROUP BY 缺少表达式')
          items.push(buildExpression(tokens))
          if (!this.matchPunct(',')) break
        }
        groupBy = { items }
      }
    }
    let having: SqlExpression | undefined
    if (this.matchWord('HAVING')) {
      const tokens = this.collectExpressionTokens(
        HAVING_STOP_WORDS,
        { stopPuncts: new Set([')']) },
      )
      if (tokens.length === 0) fail('HAVING 缺少表达式')
      having = buildExpression(tokens)
    }
    let window: SqlExpression[] | undefined
    if (this.matchWord('WINDOW')) {
      const windows: SqlExpression[] = []
      for (;;) {
        const tokens = this.collectExpressionTokens(
          HAVING_STOP_WORDS,
          { stopAtComma: true, stopPuncts: new Set([')']) },
        )
        if (tokens.length === 0) fail('WINDOW 缺少定义')
        windows.push(buildExpression(tokens))
        if (!this.matchPunct(',')) break
      }
      window = windows
    }
    let qualify: SqlExpression | undefined
    if (this.matchWord('QUALIFY')) {
      const tokens = this.collectExpressionTokens(
        new Set(['ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT']),
        { stopPuncts: new Set([')']) },
      )
      if (tokens.length === 0) fail('QUALIFY 缺少表达式')
      qualify = buildExpression(tokens)
    }
    return {
      type: 'select',
      ...(distinct === undefined ? {} : { distinct }),
      items,
      from,
      joins,
      ...(where ? { where } : {}),
      ...(groupBy ? { groupBy } : {}),
      ...(having ? { having } : {}),
      ...(qualify ? { qualify } : {}),
      ...(window ? { window } : {}),
    }
  }

  private parseSelectItem(): SqlSelectItem {
    if (this.matchPunct('*')) return { wildcard: {} }
    const first = this.peek()
    const dot1 = this.peek(1)
    const star2 = this.peek(2)
    if (
      this.isIdentToken(first) &&
      dot1?.kind === 'punct' &&
      dot1.value === '.' &&
      star2?.kind === 'punct' &&
      star2.value === '*'
    ) {
      this.pos += 3
      return { wildcard: { qualifier: first.value } }
    }
    const tokens = this.collectExpressionTokens(SELECT_ITEM_STOP_WORDS, {
      stopAtComma: true,
      stopPuncts: new Set([')']),
    })
    if (tokens.length === 0) fail('SELECT 列表达式为空')
    let alias: string | undefined
    let expressionTokens = tokens
    if (this.matchWord('AS')) {
      alias = this.parseIdentifier('列别名')
    } else {
      // 支持无 AS 隐式别名：`SELECT SUM(c1) total` / `SELECT c0 region`
      const last = tokens[tokens.length - 1]!
      const prev = tokens[tokens.length - 2]
      const upper = last.kind === 'word' ? last.value.toUpperCase() : ''
      const lastIsAliasCandidate =
        (last.kind === 'word' || last.kind === 'quoted') &&
        !(last.kind === 'word' && (FORBIDDEN_WORDS.has(upper) || EXPRESSION_SKIP_WORDS.has(upper)))
      const prevCanEndExpression =
        prev !== undefined &&
        ((prev.kind === 'word' || prev.kind === 'quoted' || prev.kind === 'number') ||
          (prev.kind === 'punct' && prev.value === ')'))
      if (lastIsAliasCandidate && prevCanEndExpression && tokens.length >= 2) {
        alias = last.value
        expressionTokens = tokens.slice(0, -1)
      }
    }
    if (expressionTokens.length === 0) fail('SELECT 列表达式为空')
    return {
      expression: buildExpression(expressionTokens),
      ...(alias ? { alias } : {}),
    }
  }

  private atJoinStart(): boolean {
    const token = this.peek()
    return token?.kind === 'word' && JOIN_PREFIX_WORDS.has(token.value.toUpperCase())
  }

  private parseJoin(): SqlJoin {
    let natural = false
    if (this.matchWord('NATURAL')) natural = true
    let type: SqlJoin['type'] = 'inner'
    if (this.matchWord('INNER')) {
      type = 'inner'
      this.expectWord('JOIN')
    } else if (this.matchWord('LEFT')) {
      type = 'left'
      this.matchWord('OUTER')
      this.expectWord('JOIN')
    } else if (this.matchWord('RIGHT')) {
      type = 'right'
      this.matchWord('OUTER')
      this.expectWord('JOIN')
    } else if (this.matchWord('FULL')) {
      type = 'full'
      this.matchWord('OUTER')
      this.expectWord('JOIN')
    } else if (this.matchWord('CROSS')) {
      type = 'cross'
      this.expectWord('JOIN')
    } else {
      this.expectWord('JOIN')
    }
    if (natural && type === 'inner') type = 'natural'
    const relation = this.parseTableRef()
    if (type === 'cross' || type === 'natural') return { type, relation }
    if (this.matchWord('ON')) {
      const tokens = this.collectExpressionTokens(JOIN_STOP_WORDS, {
        stopPuncts: new Set([')']),
      })
      if (tokens.length === 0) fail('JOIN ON 缺少表达式')
      return { type, relation, on: buildExpression(tokens) }
    }
    if (this.matchWord('USING')) {
      this.expectPunct('(')
      const using = this.parseIdentifierList()
      this.expectPunct(')')
      return { type, relation, using }
    }
    return { type, relation }
  }

  private parseTableRef(): SqlRelationRef {
    if (this.matchPunct('(')) {
      if (!this.atWord('SELECT') && !this.atWord('WITH') && !this.atPunct('(')) {
        fail(`FROM 子查询必须是 SELECT/WITH${this.positionHint()}`)
      }
      const subquery = this.parseQuery()
      this.expectPunct(')')
      const alias = this.parseOptionalAlias()
      return {
        subquery,
        ...(alias ? { alias } : {}),
      }
    }
    const token = this.peek()
    if (!this.isIdentToken(token)) fail(`FROM 需要表名或子查询${this.positionHint()}`)
    if (
      token.kind === 'word' &&
      (ALIAS_STOP_WORDS.has(token.value.toUpperCase()) ||
        FORBIDDEN_WORDS.has(token.value.toUpperCase()) ||
        ['SELECT', 'WITH'].includes(token.value.toUpperCase()))
    )
      fail(`FROM 位置非法：${token.value}`)
    const parts: string[] = [token.value]
    this.pos += 1
    while (this.matchPunct('.')) {
      const next = this.peek()
      if (!this.isIdentToken(next)) fail(`表名限定符非法${this.positionHint()}`)
      parts.push(next.value)
      this.pos += 1
    }
    if (this.atPunct('(')) {
      fail(`只读查询不允许表函数：${parts.join('.')}`)
    }
    if (this.atWord('PIVOT') || this.atWord('UNPIVOT'))
      fail('只读 SQL 暂不支持 PIVOT/UNPIVOT 语法；请改写为条件聚合/GROUP BY')
    const alias = this.parseOptionalAlias()
    return {
      relationParts: parts,
      ...(alias ? { alias } : {}),
    }
  }

  private parseOptionalAlias(): string | undefined {
    if (this.matchWord('AS')) return this.parseIdentifier('表别名')
    const token = this.peek()
    if (!this.isIdentToken(token)) return undefined
    if (
      token.kind === 'word' &&
      (ALIAS_STOP_WORDS.has(token.value.toUpperCase()) ||
        FORBIDDEN_WORDS.has(token.value.toUpperCase()) ||
        JOIN_PREFIX_WORDS.has(token.value.toUpperCase()) ||
        ['SELECT', 'WITH'].includes(token.value.toUpperCase()))
    )
      return undefined
    this.pos += 1
    return token.value
  }

  private parseOrderByList(): SqlOrderBy[] {
    const items: SqlOrderBy[] = []
    for (;;) {
      const tokens = this.collectExpressionTokens(ORDER_STOP_WORDS, {
        stopAtComma: true,
        stopPuncts: new Set([')']),
      })
      if (tokens.length === 0) fail('ORDER BY 缺少表达式')
      const expression = buildExpression(tokens)
      let direction: SqlOrderBy['direction']
      if (this.matchWord('ASC')) direction = 'asc'
      else if (this.matchWord('DESC')) direction = 'desc'
      let nulls: SqlOrderBy['nulls']
      if (this.matchWord('NULLS')) {
        if (this.matchWord('FIRST')) nulls = 'first'
        else if (this.matchWord('LAST')) nulls = 'last'
        else fail(`NULLS 后需要 FIRST/LAST${this.positionHint()}`)
      }
      items.push({
        expression,
        ...(direction ? { direction } : {}),
        ...(nulls ? { nulls } : {}),
      })
      if (!this.matchPunct(',')) break
    }
    return items
  }
}

function buildExpression(tokens: SqlLexToken[]): SqlExpression {
  const columns: SqlColumnRef[] = []
  const functions: string[] = []
  const wildcards: string[] = []
  const subqueries: SqlQuery[] = []

  const walk = (slice: SqlLexToken[]): void => {
    let index = 0
    while (index < slice.length) {
      const token = slice[index]!
      if (token.kind === 'punct' && token.value === '(') {
        let depth = 1
        let end = index + 1
        while (end < slice.length && depth > 0) {
          const current = slice[end]!
          if (current.kind === 'punct' && current.value === '(') depth += 1
          else if (current.kind === 'punct' && current.value === ')') depth -= 1
          end += 1
        }
        if (depth !== 0) fail('SQL 括号未闭合')
        const inner = slice.slice(index + 1, end - 1)
        if (
          inner.length > 0 &&
          inner[0]!.kind === 'word' &&
          ['SELECT', 'WITH'].includes(inner[0]!.value.toUpperCase())
        ) {
          const parser = new SqlParser(inner)
          const query = parser.parse()
          subqueries.push(query)
        } else if (inner.length > 0) {
          walk(inner)
        }
        index = end
        continue
      }
      if (token.kind === 'punct') {
        index += 1
        continue
      }
      if (token.kind === 'number' || token.kind === 'string') {
        index += 1
        continue
      }
      // word / quoted identifier
      const next = slice[index + 1]
      const next2 = slice[index + 2]
      if (
        next?.kind === 'punct' &&
        next.value === '.' &&
        next2 &&
        (next2.kind === 'word' || next2.kind === 'quoted')
      ) {
        const next3 = slice[index + 3]
        if (next3?.kind === 'punct' && next3.value === '(') {
          // schema-qualified function call：例如 pg_catalog.read_csv(...)
          functions.push(next2.value)
          index += 3
          continue
        }
        columns.push({ qualifier: token.value, name: next2.value })
        index += 3
        continue
      }
      if (
        next?.kind === 'punct' &&
        next.value === '.' &&
        next2?.kind === 'punct' &&
        next2.value === '*'
      ) {
        wildcards.push(token.value)
        index += 3
        continue
      }
      if (next?.kind === 'punct' && next.value === '(') {
        functions.push(token.value)
        index += 1
        continue
      }
      if (
        token.kind === 'word' &&
        (EXPRESSION_SKIP_WORDS.has(token.value.toUpperCase()) ||
          FORBIDDEN_WORDS.has(token.value.toUpperCase()))
      ) {
        index += 1
        continue
      }
      columns.push({
        name: token.value,
        ...(token.kind === 'quoted' ? { quoted: true } : {}),
      })
      index += 1
    }
  }
  walk(tokens)
  return {
    kind: 'expression',
    tokens,
    columns,
    functions,
    wildcards,
    subqueries,
  }
}

/** 解析只读单语句 SQL；失败抛出 `analysis.invalid-sql`。 */
export function parseSql(raw: unknown): ParsedSql {
  if (typeof raw !== 'string') fail('SQL 必须是字符串')
  const sql = raw.trim()
  if (!sql) fail('SQL 不能为空')
  if (sql.length > MAX_SQL_LENGTH) fail(`SQL 过长（上限 ${MAX_SQL_LENGTH} 字符）`)
  if (sql.includes('\u0000')) fail('SQL 含非法 NUL 字符')
  const tokens = lexSqlTokens(sql)
  if (tokens.length === 0) fail('SQL 不能为空')
  const semicolons = tokens.filter((token) => token.kind === 'punct' && token.value === ';')
  if (semicolons.length > 1) fail('只允许单条 SQL 语句（检测到多个分号）')
  if (semicolons.length === 1) {
    const last = tokens[tokens.length - 1]!
    if (!(last.kind === 'punct' && last.value === ';'))
      fail('只允许单条 SQL 语句（分号后还有内容）')
  }
  let cleanSql = sql
  let parseTokens = tokens
  if (semicolons.length === 1) {
    const at = semicolons[0]!.start
    cleanSql = `${sql.slice(0, at)}${sql.slice(at + 1)}`.trim()
    parseTokens = tokens.slice(0, -1)
  }
  const parser = new SqlParser(parseTokens)
  const ast = parser.parse()
  return { sql: cleanSql, tokens: parseTokens, ast }
}

function validateExpression(expression: SqlExpression): void {
  for (const token of expression.tokens) {
    if (token.kind !== 'word') continue
    const upper = token.value.toUpperCase()
    if (FORBIDDEN_WORDS.has(upper)) {
      fail(`只允许只读 SELECT/WITH 查询，禁止关键字：${token.value}`)
    }
  }
  for (const fn of expression.functions) {
    if (isForbiddenFunction(fn)) {
      fail(`只允许只读 SELECT/WITH 查询，禁止函数：${fn}`)
    }
  }
  for (const subquery of expression.subqueries) validateQueryAst(subquery)
}

function validateRelationRef(ref: SqlRelationRef): void {
  if (ref.subquery) {
    validateQueryAst(ref.subquery)
    return
  }
  if (!ref.relationParts || ref.relationParts.length === 0)
    fail('FROM 关系引用为空')
}

function validateQueryBodyAst(body: SqlQueryBody): void {
  if (body.type === 'parenQuery') {
    validateQueryAst(body.query)
    return
  }
  if (body.type === 'setOperation') {
    validateQueryBodyAst(body.left)
    validateQueryBodyAst(body.right)
    return
  }
  for (const item of body.items) {
    if (item.expression) validateExpression(item.expression)
    else if (!item.wildcard) fail('SELECT 列缺少表达式')
  }
  for (const ref of body.from) validateRelationRef(ref)
  for (const join of body.joins) {
    validateRelationRef(join.relation)
    if (join.on) validateExpression(join.on)
  }
  if (body.where) validateExpression(body.where)
  if (body.groupBy) for (const item of body.groupBy.items) validateExpression(item)
  if (body.having) validateExpression(body.having)
  if (body.qualify) validateExpression(body.qualify)
  if (body.window) for (const item of body.window) validateExpression(item)
  if (typeof body.distinct === 'object')
    for (const item of body.distinct.on) validateExpression(item)
}

function validateQueryAst(query: SqlQuery): void {
  if (query.with) {
    for (const cte of query.with) validateQueryAst(cte.query)
  }
  validateQueryBodyAst(query.body)
  if (query.orderBy) for (const item of query.orderBy) validateExpression(item.expression)
  if (query.limit) validateExpression(query.limit)
  if (query.offset) validateExpression(query.offset)
}

/** 校验 AST 的只读语法/操作白名单（parser 本身只构造 SELECT/WITH 结构）。 */
export function validateSqlAst(parsed: ParsedSql): SqlValidationResult {
  validateQueryAst(parsed.ast)
  return {
    ok: true,
    statementType: parsed.ast.with && parsed.ast.with.length > 0 ? 'with' : 'select',
    readOnly: true,
  }
}

function normalizeRelationName(parts: readonly string[]): string {
  if (parts.length === 1) return parts[0]!
  if (parts.length === 2 && parts[0]!.toLowerCase() === 'main') return parts[1]!
  return parts.join('.')
}

function selectOutputColumns(query: SqlQuery): Array<{ id: string; name?: string }> | null {
  const columns: Array<{ id: string; name?: string }> = []
  const collectBody = (body: SqlQueryBody): boolean => {
    if (body.type === 'parenQuery') return collectBody(body.query.body)
    if (body.type === 'setOperation') return collectBody(body.left) && collectBody(body.right)
    for (const item of body.items) {
      if (item.wildcard) return false
      if (item.alias) {
        columns.push({ id: item.alias, name: item.alias })
        continue
      }
      const refs = item.expression?.columns ?? []
      if (refs.length === 1 && (item.expression?.functions.length ?? 0) === 0) {
        const name = refs[0]!.name
        columns.push({ id: name, name })
        continue
      }
      return false
    }
    return true
  }
  return collectBody(query.body) ? columns : null
}

interface ScopeEntry {
  alias: string
  kind: 'relation' | 'cte' | 'subquery'
  relation?: PlanRelation
  columns: ReadonlyArray<{ id: string; name?: string }> | null
  displayName: string
}

interface CteInfo {
  name: string
  columns: ReadonlyArray<{ id: string; name?: string }> | null
}

class SqlResolver {
  private readonly relationMap = new Map<string, PlanRelation>()
  private readonly relations: SqlResolvedRelation[] = []
  private readonly references: SqlResolvedReference[] = []
  private readonly unresolvedRelations: string[] = []
  private readonly unresolvedColumns: SqlUnresolvedColumn[] = []
  private readonly ctes: string[] = []
  private readonly wildcards: Array<{ qualifier?: string; resolvedRelation?: string }> = []

  constructor(relations: readonly PlanRelation[]) {
    for (const relation of relations) {
      this.relationMap.set(relation.name.toLowerCase(), relation)
    }
  }

  private addRelation(
    relation: PlanRelation,
    alias: string,
    source: SqlResolvedRelation['source'],
  ): void {
    const exists = this.relations.some(
      (item) =>
        item.name === relation.name &&
        item.registeredName === relation.name &&
        item.alias.toLowerCase() === alias.toLowerCase() &&
        item.source === source,
    )
    if (!exists) {
      this.relations.push({
        name: relation.name,
        registeredName: relation.name,
        alias,
        source,
      })
    }
  }

  private addReference(reference: SqlResolvedReference): void {
    const key = `${reference.qualifier?.toLowerCase() ?? ''}\u0000${reference.column.toLowerCase()}\u0000${reference.relation?.toLowerCase() ?? ''}\u0000${reference.resolvedColumn?.toLowerCase() ?? ''}\u0000${reference.via}`
    if (
      this.references.some(
        (item) =>
          `${item.qualifier?.toLowerCase() ?? ''}\u0000${item.column.toLowerCase()}\u0000${item.relation?.toLowerCase() ?? ''}\u0000${item.resolvedColumn?.toLowerCase() ?? ''}\u0000${item.via}` ===
          key,
      )
    )
      return
    this.references.push(reference)
  }

  resolveQuery(query: SqlQuery, outerCtes: Map<string, CteInfo>): void {
    const localCtes = new Map(outerCtes)
    if (query.with) {
      // 先登记 CTE 名称/显式列，允许 WITH RECURSIVE 自引用；非法前向引用由 DuckDB 绑定拒绝。
      for (const cte of query.with) {
        localCtes.set(cte.name.toLowerCase(), {
          name: cte.name,
          columns:
            cte.columns && cte.columns.length > 0
              ? cte.columns.map((name) => ({ id: name, name }))
              : null,
        })
        if (!this.ctes.includes(cte.name)) this.ctes.push(cte.name)
      }
      for (const cte of query.with) {
        this.resolveQuery(cte.query, localCtes)
        const columns =
          cte.columns && cte.columns.length > 0
            ? cte.columns.map((name) => ({ id: name, name }))
            : selectOutputColumns(cte.query)
        localCtes.set(cte.name.toLowerCase(), { name: cte.name, columns })
      }
    }
    this.resolveBody(query.body, localCtes, query.orderBy, query.limit, query.offset)
  }

  private resolveBody(
    body: SqlQueryBody,
    ctes: Map<string, CteInfo>,
    orderBy?: SqlQuery['orderBy'],
    limit?: SqlExpression,
    offset?: SqlExpression,
  ): void {
    if (body.type === 'parenQuery') {
      this.resolveQuery(body.query, ctes)
      return
    }
    if (body.type === 'setOperation') {
      this.resolveBody(body.left, ctes)
      this.resolveBody(body.right, ctes)
      return
    }
    this.resolveSelect(body, ctes, orderBy, limit, offset)
  }

  private findColumn(
    columns: ReadonlyArray<{ id: string; name?: string }> | null,
    token: string,
  ): { id: string; name?: string } | undefined {
    if (!columns) return undefined
    const lower = token.toLowerCase()
    return columns.find(
      (column) => column.id.toLowerCase() === lower || column.name?.toLowerCase() === lower,
    )
  }

  private resolveSelect(
    select: SqlSelect,
    ctes: Map<string, CteInfo>,
    orderBy?: SqlQuery['orderBy'],
    limit?: SqlExpression,
    offset?: SqlExpression,
  ): void {
    const scope: ScopeEntry[] = []
    const addTableRef = (ref: SqlRelationRef): void => {
      if (ref.subquery) {
        this.resolveQuery(ref.subquery, ctes)
        const columns = selectOutputColumns(ref.subquery)
        const alias = ref.alias ?? '__subquery'
        scope.push({
          alias,
          kind: 'subquery',
          columns,
          displayName: alias,
        })
        return
      }
      const parts = ref.relationParts ?? []
      const name = normalizeRelationName(parts)
      const registered = this.relationMap.get(name.toLowerCase())
      if (registered) {
        const alias = ref.alias ?? registered.name
        scope.push({
          alias,
          kind: 'relation',
          relation: registered,
          columns: registered.columns,
          displayName: registered.name,
        })
        this.addRelation(registered, alias, 'relation')
        return
      }
      const cte = ctes.get(name.toLowerCase())
      if (cte) {
        const alias = ref.alias ?? cte.name
        scope.push({
          alias,
          kind: 'cte',
          columns: cte.columns,
          displayName: cte.name,
        })
        return
      }
      this.unresolvedRelations.push(name)
    }
    for (const ref of select.from) addTableRef(ref)
    for (const join of select.joins) addTableRef(join.relation)

    const aliases = new Set<string>()
    for (const item of select.items) {
      if (item.alias) aliases.add(item.alias.toLowerCase())
      else if (item.expression && item.expression.columns.length === 1)
        aliases.add(item.expression.columns[0]!.name.toLowerCase())
    }

    const resolveColumnRef = (ref: SqlColumnRef): void => {
      if (ref.qualifier !== undefined) {
        const entry = scope.find(
          (item) => item.alias.toLowerCase() === ref.qualifier!.toLowerCase(),
        )
        if (!entry) {
          this.unresolvedColumns.push({
            qualifier: ref.qualifier,
            column: ref.name,
            reason: 'unknown-relation-alias',
          })
          return
        }
        if (entry.columns === null) {
          this.unresolvedColumns.push({
            qualifier: ref.qualifier,
            column: ref.name,
            relation: entry.displayName,
            reason: 'unknown-scope-columns',
          })
          return
        }
        const column = this.findColumn(entry.columns, ref.name)
        if (!column) {
          this.unresolvedColumns.push({
            qualifier: ref.qualifier,
            column: ref.name,
            relation: entry.displayName,
            reason: 'unknown-column',
          })
          return
        }
        this.addReference({
          qualifier: ref.qualifier,
          column: ref.name,
          relation: entry.displayName,
          resolvedColumn: column.id,
          via:
            entry.kind === 'relation'
              ? 'relation'
              : entry.kind === 'cte'
                ? 'cte'
                : 'subquery',
        })
        return
      }
      const matches = scope
        .map((entry) => ({
          entry,
          column: entry.columns ? this.findColumn(entry.columns, ref.name) : undefined,
        }))
        .filter((item) => item.column !== undefined)
      if (matches.length === 1) {
        const match = matches[0]!
        this.addReference({
          column: ref.name,
          relation: match.entry.displayName,
          resolvedColumn: match.column!.id,
          via:
            match.entry.kind === 'relation'
              ? 'relation'
              : match.entry.kind === 'cte'
                ? 'cte'
                : 'subquery',
        })
        return
      }
      if (matches.length > 1) {
        this.unresolvedColumns.push({
          column: ref.name,
          reason: 'ambiguous-column',
        })
        return
      }
      if (aliases.has(ref.name.toLowerCase())) {
        this.addReference({ column: ref.name, via: 'alias' })
        return
      }
      this.unresolvedColumns.push({ column: ref.name, reason: 'unknown-column' })
    }

    const resolveExpression = (expression: SqlExpression): void => {
      for (const subquery of expression.subqueries) this.resolveQuery(subquery, ctes)
      for (const wildcard of expression.wildcards) {
        const entry = scope.find(
          (item) => item.alias.toLowerCase() === wildcard.toLowerCase(),
        )
        if (entry) {
          this.wildcards.push({
            qualifier: wildcard,
            resolvedRelation: entry.displayName,
          })
        } else {
          this.unresolvedColumns.push({
            qualifier: wildcard,
            column: '*',
            reason: 'unknown-relation-alias',
          })
        }
      }
      for (const ref of expression.columns) resolveColumnRef(ref)
    }

    for (const item of select.items) {
      if (item.wildcard) {
        if (item.wildcard.qualifier !== undefined) {
          const entry = scope.find(
            (scopeEntry) =>
              scopeEntry.alias.toLowerCase() === item.wildcard!.qualifier!.toLowerCase(),
          )
          if (entry) {
            this.wildcards.push({
              qualifier: item.wildcard.qualifier,
              resolvedRelation: entry.displayName,
            })
          } else {
            this.unresolvedColumns.push({
              qualifier: item.wildcard.qualifier,
              column: '*',
              reason: 'unknown-relation-alias',
            })
          }
        } else {
          this.wildcards.push({})
        }
      } else if (item.expression) {
        resolveExpression(item.expression)
      }
    }
    for (const join of select.joins) {
      if (join.on) resolveExpression(join.on)
      for (const columnName of join.using ?? []) {
        const matches = scope
          .map((entry) => ({
            entry,
            column: entry.columns ? this.findColumn(entry.columns, columnName) : undefined,
          }))
          .filter((item) => item.column !== undefined)
        if (matches.length === 0) {
          this.unresolvedColumns.push({ column: columnName, reason: 'unknown-using-column' })
          continue
        }
        for (const match of matches) {
          this.addReference({
            column: columnName,
            relation: match.entry.displayName,
            resolvedColumn: match.column!.id,
            via:
              match.entry.kind === 'relation'
                ? 'relation'
                : match.entry.kind === 'cte'
                  ? 'cte'
                  : 'subquery',
          })
        }
      }
    }
    if (select.where) resolveExpression(select.where)
    if (select.groupBy) for (const item of select.groupBy.items) resolveExpression(item)
    if (select.having) resolveExpression(select.having)
    if (select.qualify) resolveExpression(select.qualify)
    if (select.window) for (const item of select.window) resolveExpression(item)
    if (typeof select.distinct === 'object') {
      for (const item of select.distinct.on) resolveExpression(item)
    }
    if (orderBy) for (const item of orderBy) resolveExpression(item.expression)
    if (limit) resolveExpression(limit)
    if (offset) resolveExpression(offset)
  }

  result(): SqlResolution {
    const dedupeRelations = this.unresolvedRelations.filter(
      (item, index, list) => list.indexOf(item) === index,
    )
    return {
      complete:
        dedupeRelations.length === 0 && this.unresolvedColumns.length === 0,
      relations: this.relations,
      references: this.references,
      unresolvedRelations: dedupeRelations,
      unresolvedColumns: this.unresolvedColumns,
      ctes: this.ctes,
      wildcards: this.wildcards,
    }
  }
}

/** 解析表引用/CTE/别名并做基础列绑定（完整作用域与角色分析留给 T3）。 */
export function resolveSqlAst(
  ast: SqlQuery,
  relations: readonly PlanRelation[],
): SqlResolution {
  const resolver = new SqlResolver(relations)
  resolver.resolveQuery(ast, new Map())
  return resolver.result()
}
