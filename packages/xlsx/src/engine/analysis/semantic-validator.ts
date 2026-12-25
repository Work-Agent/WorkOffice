// ─── T4 统一 Semantic Validator：query 与 aggregate 共用口径规则 ──────────
//
// 规则与旧 aggregate 语义校验对齐，并扩展到 SQL query：
//   - sum/avg/mean/median 的目标列必须是数值类型；
//   - unitUnknown=true 时阻断，除非 overrides 已提供 unit 或 aggregatable:true；
//   - aggregatable=false 时阻断；
//   - count/countDistinct/min/max 不做数值/可聚合阻断；
//   - 条件聚合（CASE WHEN ... THEN col ...）里的非数值条件列不按“被聚合列”误判，
//     但数值聚合列仍执行 unit/aggregatable 门禁。
// 校验器只产生结构化结果，由命令/服务层负责抛出 CommandError。

import type { Relation } from './relation'
import type { SqlDependencyAnalysis } from './sql-dependencies'

export type NumericAggregateOp = 'sum' | 'avg' | 'mean' | 'median'

export interface SemanticColumnLike {
  id: string
  name?: string
  type: string
  role?: string
  unitUnknown?: boolean
  aggregatable?: boolean
}

export interface SemanticIssue {
  code: 'analysis.unit-unknown' | 'analysis.not-aggregatable' | 'analysis.not-numeric'
  message: string
  severity: 'blocking' | 'warning'
  relation?: string
  column?: string
  operation?: string
}

export interface SemanticValidationResult {
  status: 'available' | 'partial' | 'unavailable'
  complete: boolean
  blocking: boolean
  issues: SemanticIssue[]
  appliedOverrides: string[]
  confirmations: string[]
  warnings: string[]
  reason?: string
}

export interface ValidateAggregateColumnOptions {
  relation?: string
  /** 聚合参数含条件语法：非数值列视为条件/维度列，不误报 not-numeric */
  conditionalSyntax?: boolean
  skipNonNumericConditional?: boolean
}

const NUMERIC_AGGREGATE_OPS = new Set<string>(['sum', 'avg', 'mean', 'median'])

export function isNumericAggregateOp(op: string): op is NumericAggregateOp {
  return NUMERIC_AGGREGATE_OPS.has(op.toLowerCase())
}

/** 单一“聚合列 + 聚合操作”的共享语义规则（query / aggregate 必须一致）。 */
export function validateAggregateColumn(
  column: SemanticColumnLike,
  op: string,
  options: ValidateAggregateColumnOptions = {},
): SemanticIssue | null {
  const lowerOp = op.toLowerCase()
  if (!isNumericAggregateOp(lowerOp)) return null
  // 条件聚合（CASE WHEN / 比较 / IF）：条件列通常是维度/时间/ID，不是被聚合度量；
  // 只对 role=measure 的列执行数值/单位/可聚合门禁，避免把日期 bucket 条件误判为 SUM 列。
  if (
    options.conditionalSyntax &&
    options.skipNonNumericConditional &&
    column.role !== 'measure'
  )
    return null
  const name = column.name?.trim() || column.id
  const numeric = column.type === 'number' || column.type === 'int64'
  if (!numeric) {
    return {
      code: 'analysis.not-numeric',
      severity: 'blocking',
      ...(options.relation ? { relation: options.relation } : {}),
      column: column.id,
      operation: lowerOp,
      message: `列 ${name}（${column.id}）类型为 ${column.type}，不能做 ${lowerOp} 聚合`,
    }
  }
  if (column.unitUnknown === true) {
    return {
      code: 'analysis.unit-unknown',
      severity: 'blocking',
      ...(options.relation ? { relation: options.relation } : {}),
      column: column.id,
      operation: lowerOp,
      message:
        `列 ${name}（${column.id}）单位/口径未确认，拒绝 ${lowerOp}；` +
        '请通过 overrides.columns 或 sources[].overrides 提供 unit 或 aggregatable:true 确认',
    }
  }
  if (column.aggregatable === false) {
    return {
      code: 'analysis.not-aggregatable',
      severity: 'blocking',
      ...(options.relation ? { relation: options.relation } : {}),
      column: column.id,
      operation: lowerOp,
      message: `列 ${name}（${column.id}）角色/口径不可做 ${lowerOp} 聚合`,
    }
  }
  return null
}

function overrideTargetsColumn(
  appliedOverrides: readonly string[],
  column: SemanticColumnLike,
): boolean {
  const keys = [`columns:${column.id}`]
  if (column.name) keys.push(`columns:${column.name}`)
  return appliedOverrides.some((entry) => keys.includes(entry))
}

export interface ValidateQuerySemanticsInput {
  dependencies: SqlDependencyAnalysis
  relations: readonly Relation[]
  appliedOverrides?: readonly string[]
}

/** 基于 AST 依赖分析里的 aggregateCalls 对 SQL query 做统一语义校验。 */
export function validateQuerySemantics(
  input: ValidateQuerySemanticsInput,
): SemanticValidationResult {
  const appliedOverrides = [...new Set(input.appliedOverrides ?? [])]
  const relationMap = new Map<string, Relation>()
  for (const relation of input.relations) {
    relationMap.set(relation.name.toLowerCase(), relation)
  }
  const issues: SemanticIssue[] = []
  const issueKeys = new Set<string>()
  const confirmations = new Set<string>()
  let incomplete = false
  const reasons: string[] = []

  for (const call of input.dependencies.aggregateCalls) {
    if (!isNumericAggregateOp(call.functionName)) continue
    for (const source of call.columns) {
      const relation = relationMap.get(source.relation.toLowerCase())
      if (!relation) {
        incomplete = true
        if (!reasons.includes('聚合列所属关系未解析')) reasons.push('聚合列所属关系未解析')
        continue
      }
      const column =
        relation.columns.find((item) => item.id === source.column) ??
        relation.columns.find(
          (item) => item.name.toLowerCase() === source.column.toLowerCase(),
        )
      if (!column) {
        incomplete = true
        if (!reasons.includes('聚合列未解析')) reasons.push('聚合列未解析')
        continue
      }
      const issue = validateAggregateColumn(
        {
          id: column.id,
          name: column.name,
          type: column.type,
          role: column.role,
          unitUnknown: column.unitUnknown,
          aggregatable: column.aggregatable,
        },
        call.functionName,
        {
          relation: relation.name,
          conditionalSyntax: call.hasConditionalSyntax,
          skipNonNumericConditional: true,
        },
      )
      if (issue) {
        const key = `${issue.code}:${relation.name}:${column.id}:${issue.operation}`
        if (!issueKeys.has(key)) {
          issueKeys.add(key)
          issues.push(issue)
        }
        continue
      }
      if (overrideTargetsColumn(appliedOverrides, column)) {
        confirmations.add(`${relation.name}.${column.id}`)
      }
    }
  }

  const complete = input.dependencies.complete && !incomplete
  const reasonsAll = [
    ...new Set([
      ...(input.dependencies.reasons ?? []),
      ...reasons,
    ]),
  ]
  return {
    status: complete ? 'available' : 'partial',
    complete,
    blocking: issues.some((issue) => issue.severity === 'blocking'),
    issues,
    appliedOverrides,
    confirmations: [...confirmations].sort(),
    warnings: [],
    ...(complete
      ? {}
      : {
          reason:
            reasonsAll.length > 0
              ? reasonsAll.join('; ')
              : '依赖分析不完整，语义校验仅覆盖已知聚合列',
        }),
  }
}
