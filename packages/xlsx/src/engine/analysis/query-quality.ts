// ─── T3 查询级质量：按 AST 依赖列划分 affected/unrelated ─────────────────
//
// 统计来自实际物化 Relation.sideRecords（已排除表头/汇总行），不重新识别类型；
// 依赖集合由 sql-dependencies.ts 的 AST 作用域/角色分析提供。
// 依赖分析不完整时 quality 显式 complete:false / status:'partial'，不伪装成无问题。

import type { Relation } from './relation'
import { Xrb1SideKind } from './xrb1'

export interface QueryQualityIssue {
  relation: string
  column: string
  name: string
  typeMismatchCount: number
  errorCount: number
  skippedRows: number
}

export interface QueryQuality {
  status: 'available' | 'partial' | 'unavailable'
  complete: boolean
  reason?: string
  affectedWarnings: string[]
  unrelatedWarnings: string[]
  globalWarnings: string[]
  affectedIssues: QueryQualityIssue[]
  unrelatedIssues: QueryQualityIssue[]
  skippedRows: number
  skippedCells: number
  coercedRows: number
  needsDiagnose: boolean
}

export interface QueryQualityOptions {
  dependenciesComplete: boolean
  reason?: string
}

export function relationSemanticWarnings(relation: Relation): string[] {
  const warnings: string[] = []
  const columnIdByOrdinal = new Map<number, string>()
  for (const column of relation.columns) columnIdByOrdinal.set(column.ordinal, column.id)
  const excluded = new Set(relation.excludedRows)
  const errorCounts = new Map<string, number>()
  const mismatchCounts = new Map<string, number>()
  for (const record of relation.sideRecords) {
    if (excluded.has(record.absoluteRow)) continue
    const id = columnIdByOrdinal.get(record.columnOrdinal)
    if (!id) continue
    if (record.kind === Xrb1SideKind.Error) errorCounts.set(id, (errorCounts.get(id) ?? 0) + 1)
    else if (record.kind === Xrb1SideKind.TypeMismatch)
      mismatchCounts.set(id, (mismatchCounts.get(id) ?? 0) + 1)
  }
  for (const column of relation.columns) {
    const mismatches = mismatchCounts.get(column.id) ?? 0
    const errors = errorCounts.get(column.id) ?? 0
    if (column.provenance.cachedFormulaExported > 0)
      warnings.push(`value.cached-formula:${column.id}:${column.provenance.cachedFormulaExported}`)
    const uncached = column.provenance.formulaCount - column.provenance.cachedFormulaExported
    if (uncached > 0) warnings.push(`value.formula-uncached:${column.id}:${uncached}`)
    if (errors > 0) warnings.push(`value.skipped-error:${column.id}:${errors}`)
    if (mismatches > 0) warnings.push(`value.skipped-type-mismatch:${column.id}:${mismatches}`)
  }
  return warnings
}

function actualRelationIssueCounts(
  relation: Relation,
): Map<string, { mismatch: number; error: number; rows: Set<number> }> {
  const excluded = new Set(relation.excludedRows)
  const idByOrdinal = new Map<number, string>()
  for (const column of relation.columns) idByOrdinal.set(column.ordinal, column.id)
  const counts = new Map<string, { mismatch: number; error: number; rows: Set<number> }>()
  for (const column of relation.columns)
    counts.set(column.id, { mismatch: 0, error: 0, rows: new Set() })
  for (const record of relation.sideRecords) {
    if (excluded.has(record.absoluteRow)) continue
    if (record.kind !== Xrb1SideKind.Error && record.kind !== Xrb1SideKind.TypeMismatch)
      continue
    const id = idByOrdinal.get(record.columnOrdinal)
    if (!id) continue
    const entry = counts.get(id)
    if (!entry) continue
    if (record.kind === Xrb1SideKind.Error) entry.error += 1
    else entry.mismatch += 1
    entry.rows.add(record.absoluteRow)
  }
  return counts
}

function warningColumnIds(warning: string): string[] {
  const found = new Set<string>()
  for (const part of warning.split(':')) {
    if (/^c\d+$/.test(part)) found.add(part)
  }
  if (found.size === 0) {
    for (const match of warning.matchAll(/\bc\d+\b/g)) found.add(match[0])
  }
  return [...found]
}

export function buildQueryQuality(
  relations: readonly Relation[],
  dependencies: ReadonlyMap<string, ReadonlySet<string>>,
  options: QueryQualityOptions = { dependenciesComplete: false },
): QueryQuality {
  const affectedWarnings: string[] = []
  const unrelatedWarnings: string[] = []
  const globalWarnings: string[] = []
  const affectedIssues: QueryQualityIssue[] = []
  const unrelatedIssues: QueryQualityIssue[] = []
  const skippedRowKeys = new Set<string>()
  let skippedCells = 0
  for (const relation of relations) {
    const referencedColumns = dependencies.get(relation.name)
    const counts = actualRelationIssueCounts(relation)
    const generatedWarnings: string[] = []
    for (const column of relation.columns) {
      const count = counts.get(column.id)
      if (!count) continue
      if (count.mismatch > 0)
        generatedWarnings.push(
          `relation.column-type-mismatch:${column.id}:${count.mismatch}`,
        )
      if (count.error > 0)
        generatedWarnings.push(`relation.column-errors:${column.id}:${count.error}`)
    }
    const baseWarnings = relation.warnings.filter(
      (warning) =>
        !warning.startsWith('relation.column-type-mismatch:') &&
        !warning.startsWith('relation.column-errors:'),
    )
    const warnings = [
      ...new Set([...baseWarnings, ...generatedWarnings, ...relationSemanticWarnings(relation)]),
    ]
    for (const warning of warnings) {
      const columns = warningColumnIds(warning)
      if (columns.length === 0) {
        globalWarnings.push(warning)
        continue
      }
      const affected =
        referencedColumns !== undefined &&
        columns.some((column) => referencedColumns.has(column))
      if (affected) affectedWarnings.push(warning)
      else unrelatedWarnings.push(warning)
    }
    for (const column of relation.columns) {
      const count = counts.get(column.id)
      if (!count || (count.mismatch === 0 && count.error === 0)) continue
      const issue: QueryQualityIssue = {
        relation: relation.name,
        column: column.id,
        name: column.name,
        typeMismatchCount: count.mismatch,
        errorCount: count.error,
        skippedRows: count.rows.size,
      }
      const referenced = referencedColumns?.has(column.id) === true
      if (referenced) {
        affectedIssues.push(issue)
        skippedCells += count.mismatch + count.error
        for (const row of count.rows) skippedRowKeys.add(`${relation.name}:${row}`)
      } else {
        unrelatedIssues.push(issue)
      }
    }
  }
  const dedupe = (items: string[]): string[] => [...new Set(items)]
  const affectedWarningsUnique = dedupe(affectedWarnings)
  return {
    status: options.dependenciesComplete ? 'available' : 'partial',
    complete: options.dependenciesComplete,
    ...(options.dependenciesComplete
      ? {}
      : { reason: options.reason ?? '依赖分析不完整，查询级质量仅覆盖已知依赖' }),
    affectedWarnings: affectedWarningsUnique,
    unrelatedWarnings: dedupe(unrelatedWarnings),
    globalWarnings: dedupe(globalWarnings),
    affectedIssues,
    unrelatedIssues: unrelatedIssues.slice(0, 100),
    skippedRows: skippedRowKeys.size,
    skippedCells,
    coercedRows: 0,
    needsDiagnose:
      skippedCells > 0 ||
      affectedWarningsUnique.some(
        (warning) =>
          warning.startsWith('value.skipped-') ||
          warning.startsWith('relation.column-errors'),
      ),
  }
}
