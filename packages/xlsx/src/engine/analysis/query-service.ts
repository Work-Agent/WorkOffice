// ─── T2 统一 Query Service：query / aggregate 共用 SQL 执行入口 ────────────
//
// 责任：
//   - 注册本次请求的 Relation（统一走 DuckDbEngine.registerRelation）；
//   - 执行已校验/编译好的 SQL（统一超时/行/字节参数）；
//   - 返回原始执行结果与注册元信息；不解释 Excel 语义、不做结果协议拼装。
// 结果协议由 result-processor.ts 统一生成；DuckDB 生命周期仍由 service 管理。

import type { DuckDbEngine, DuckDbQueryResult } from './duckdb'
import type { Relation } from './relation'
import type { RelationRegistrationPayload } from './registration-payload'

export interface QueryServiceExecuteOptions {
  timeoutMs?: number
  maxRows?: number
  maxBytes?: number
}

export interface RegisteredRelationInfo {
  table: string
  insertedRows: number
  batches: number
  arrowBytes: number
  elapsedMs: number
}

export interface QueryServiceResult {
  sql: string
  columns: string[]
  columnTypes: Record<string, string>
  rows: Record<string, unknown>[]
  rowCount: number
  totalRows: number
  truncated: boolean
  elapsedMs: number
  bytes: number
  engineVersion: string
  engineWarnings: string[]
}

export class QueryService {
  private readonly registrations = new Map<string, RegisteredRelationInfo>()

  constructor(private readonly duck: DuckDbEngine) {}

  get engineVersion(): string {
    return this.duck.version
  }

  get engineWarnings(): string[] {
    return [...this.duck.warnings]
  }

  /** 注册本次查询的关系；重复注册同名表时保持与原有 registerRelation 一致（覆盖）。 */
  async registerRelations(
    relations: readonly Relation[],
    payloads?: readonly (RelationRegistrationPayload | undefined)[],
  ): Promise<RegisteredRelationInfo[]> {
    const registered: RegisteredRelationInfo[] = []
    for (let index = 0; index < relations.length; index += 1) {
      const relation = relations[index]!
      const info = await this.duck.registerRelation(relation, payloads?.[index])
      this.registrations.set(relation.name, info)
      registered.push(info)
    }
    return registered
  }

  get registeredRelations(): RegisteredRelationInfo[] {
    return [...this.registrations.values()]
  }

  /** 执行一条已通过守卫/编译的 SQL；异常沿用 DuckDbEngine 错误语义。 */
  async execute(
    sql: string,
    options: QueryServiceExecuteOptions = {},
  ): Promise<QueryServiceResult> {
    const result: DuckDbQueryResult = await this.duck.query(sql, {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    })
    return {
      sql: result.sql,
      columns: result.columns,
      columnTypes: result.columnTypes,
      rows: result.rows,
      rowCount: result.rows.length,
      totalRows: result.totalRows,
      truncated: result.truncated,
      elapsedMs: result.elapsedMs,
      bytes: result.bytes,
      engineVersion: this.duck.version,
      engineWarnings: [...this.duck.warnings],
    }
  }
}
