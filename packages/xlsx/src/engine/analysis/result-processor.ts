// ─── T2 统一 Result Processor：query / aggregate 共用结果协议 ─────────────
//
// 语义纪律（T2 冻结约束）：
//   - complete 只看 coverage 完整性 + 结果是否截断，不代表数据质量完美；
//   - 尚未实现的 T3/T4/T5 能力（依赖角色、统一语义校验、查询级质量）不得用
//     空数组/0/false 伪造；对应 section 显式返回 status/complete/reason；
//   - execution.scannedRows 在 T3 冻结口径前不返回伪数值，capabilities.scanRows 标记 unavailable；
//   - 兼容旧字段：rows/columns/rowCount/totalRows/truncated/sql/execution/quality/coverage/lineage。

export const UNIFIED_RESULT_PROTOCOL = 'unified-analysis-v1'

export type AnalysisCapabilityStatus = 'available' | 'partial' | 'unavailable'

export interface AnalysisCapabilityState {
  status: AnalysisCapabilityStatus
  complete: boolean
  reason?: string
}

export interface UnifiedCapabilities {
  execution: AnalysisCapabilityState
  coverage: AnalysisCapabilityState
  dependencies: AnalysisCapabilityState
  semantics: AnalysisCapabilityState
  quality: AnalysisCapabilityState
  scanRows: AnalysisCapabilityState
}

export interface UnifiedCoverageInput {
  kind: 'exact' | 'sampled' | 'partial'
  /** 数据源实际覆盖行数（含 excludedRows；有效数据行见 effectiveScannedRows） */
  scannedRows?: number
  /** 数据源预期总行数（含 excludedRows；有效数据行见 effectiveTotalRows） */
  totalRows?: number
  excludedRows?: number
  effectiveScannedRows?: number
  effectiveTotalRows?: number
  complete: boolean
  status?: AnalysisCapabilityStatus
  reason?: string
}

export interface UnifiedCoverage extends UnifiedCoverageInput {
  status: AnalysisCapabilityStatus
}

export interface UnifiedExecutionInput {
  engine: string
  engineVersion: string
  durationMs: number
  limit?: number
  truncated: boolean
  relations?: unknown[]
  referencedRelations?: string[]
  referencedColumns?: Record<string, string[]>
  /** T6：本条查询实际结果集字节数（QueryService/DuckDB 统计） */
  resultBytes?: number
}

export interface UnifiedExecution extends UnifiedExecutionInput {
  status: 'available'
  complete: true
  /** 兼容旧字段：与 durationMs 同值 */
  elapsedMs: number
}

export interface UnifiedDependencies {
  status: AnalysisCapabilityStatus
  complete: boolean
  byRelation?: Record<string, string[]>
  byRole?: Record<string, string[]>
  reason?: string
}

export interface UnifiedSemantics {
  status: AnalysisCapabilityStatus
  complete: boolean
  blocking?: boolean
  appliedOverrides?: string[]
  confirmations?: string[]
  warnings?: string[]
  reason?: string
}

export interface UnifiedQualityIssue {
  relation: string
  column: string
  name: string
  typeMismatchCount: number
  errorCount: number
  skippedRows: number
}

export interface UnifiedQuality {
  status: AnalysisCapabilityStatus
  complete: boolean
  affectedWarnings?: string[]
  unrelatedWarnings?: string[]
  globalWarnings?: string[]
  affectedIssues?: UnifiedQualityIssue[]
  unrelatedIssues?: UnifiedQualityIssue[]
  skippedRows?: number
  skippedCells?: number
  coercedRows?: number
  needsDiagnose?: boolean
  reason?: string
}

export interface UnifiedResultInput {
  what: 'query' | 'aggregate'
  rows: Record<string, unknown>[]
  columns: string[]
  rowCount: number
  totalRows: number
  truncated: boolean
  sql: string
  executedSql?: string
  coverage: UnifiedCoverageInput
  execution: UnifiedExecutionInput
  dependencies: UnifiedDependencies
  semantics: UnifiedSemantics
  quality: UnifiedQuality
  warnings: string[]
  lineage?: unknown
  elapsedMs?: number
  extras?: Record<string, unknown>
}

export interface UnifiedResultData extends Record<string, unknown> {
  resultProtocol: typeof UNIFIED_RESULT_PROTOCOL
  success: true
  complete: boolean
  rows: Record<string, unknown>[]
  columns: string[]
  rowCount: number
  totalRows: number
  truncated: boolean
  sql: string
  executedSql?: string
  coverage: UnifiedCoverage
  execution: UnifiedExecution
  dependencies: UnifiedDependencies
  semantics: UnifiedSemantics
  quality: UnifiedQuality
  warnings: string[]
  capabilities: UnifiedCapabilities
  lineage?: unknown
  elapsedMs?: number
}

function capabilityOf(section: {
  status: AnalysisCapabilityStatus
  complete: boolean
  reason?: string
}): AnalysisCapabilityState {
  return {
    status: section.status,
    complete: section.complete,
    ...(section.reason ? { reason: section.reason } : {}),
  }
}

export function buildUnifiedResult(input: UnifiedResultInput): UnifiedResultData {
  const excludedRows = input.coverage.excludedRows
  const effectiveScannedRows =
    input.coverage.effectiveScannedRows ??
    (typeof input.coverage.scannedRows === 'number' && typeof excludedRows === 'number'
      ? Math.max(0, input.coverage.scannedRows - excludedRows)
      : undefined)
  const effectiveTotalRows =
    input.coverage.effectiveTotalRows ??
    (typeof input.coverage.totalRows === 'number' && typeof excludedRows === 'number'
      ? Math.max(0, input.coverage.totalRows - excludedRows)
      : undefined)
  const coverage: UnifiedCoverage = {
    ...input.coverage,
    ...(effectiveScannedRows === undefined ? {} : { effectiveScannedRows }),
    ...(effectiveTotalRows === undefined ? {} : { effectiveTotalRows }),
    status: input.coverage.status ?? 'available',
  }
  const execution: UnifiedExecution = {
    ...input.execution,
    status: 'available',
    complete: true,
    elapsedMs: input.execution.durationMs,
  }
  const complete =
    coverage.kind === 'exact' &&
    coverage.complete === true &&
    input.truncated !== true
  const capabilities: UnifiedCapabilities = {
    execution: { status: 'available', complete: true },
    coverage: capabilityOf(coverage),
    dependencies: capabilityOf(input.dependencies),
    semantics: capabilityOf(input.semantics),
    quality: capabilityOf(input.quality),
    scanRows: {
      status: 'unavailable',
      complete: false,
      reason:
        'DuckDB 实际扫描/处理行数未准确暴露，不返回伪数值；coverage.scannedRows/totalRows 为数据源范围行数，effectiveScannedRows/effectiveTotalRows 为扣除 excludedRows 后的有效数据行',
    },
  }
  const data: UnifiedResultData = {
    ...(input.extras ?? {}),
    resultProtocol: UNIFIED_RESULT_PROTOCOL,
    success: true,
    complete,
    rows: input.rows,
    columns: input.columns,
    rowCount: input.rowCount,
    totalRows: input.totalRows,
    truncated: input.truncated,
    sql: input.sql,
    ...(input.executedSql === undefined ? {} : { executedSql: input.executedSql }),
    coverage,
    execution,
    dependencies: input.dependencies,
    semantics: input.semantics,
    quality: input.quality,
    warnings: [...new Set(input.warnings)],
    capabilities,
    ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
    ...(input.elapsedMs === undefined ? {} : { elapsedMs: input.elapsedMs }),
  }
  return data
}

/** 聚合分页 finalize 后刷新 complete/truncated（保持 complete 与 quality 解耦）。 */
export interface UnifiedFailureInput {
  what: 'query' | 'aggregate'
  sql: string
  code: string
  message: string
  warnings?: string[]
  extras?: Record<string, unknown>
}

/** 失败结果也必须保持统一协议外形；未实现/未执行能力显式 unavailable，不伪造成功数据。 */
export function buildUnifiedFailureResult(
  input: UnifiedFailureInput,
): Record<string, unknown> {
  const reason = `${input.code}: ${input.message}`
  const unavailable = (label: string) => ({
    status: 'unavailable' as const,
    complete: false,
    reason: `${label}：${reason}`,
  })
  const capabilities = {
    execution: unavailable('查询执行不可用'),
    coverage: unavailable('覆盖度不可用'),
    dependencies: unavailable('依赖分析不可用'),
    semantics: unavailable('语义校验不可用'),
    quality: unavailable('查询级质量不可用'),
    scanRows: {
      status: 'unavailable' as const,
      complete: false,
      reason: '查询失败，DuckDB 实际扫描/处理行数不可用',
    },
  }
  return {
    ...(input.extras ?? {}),
    resultProtocol: UNIFIED_RESULT_PROTOCOL,
    success: false,
    complete: false,
    rows: [],
    columns: [],
    rowCount: 0,
    totalRows: 0,
    truncated: false,
    sql: input.sql,
    error: { code: input.code, message: input.message },
    coverage: {
      kind: 'partial',
      complete: false,
      status: 'unavailable',
      reason: `查询未成功完成：${reason}`,
    },
    execution: { ...capabilities.execution },
    dependencies: { ...capabilities.dependencies },
    semantics: { ...capabilities.semantics },
    quality: { ...capabilities.quality },
    warnings: [...new Set(input.warnings ?? [])],
    capabilities,
  }
}

export function refreshUnifiedResultPaging(
  data: Record<string, unknown>,
  truncated: boolean,
): void {
  data['truncated'] = truncated
  const coverage = data['coverage'] as UnifiedCoverage | undefined
  data['complete'] =
    coverage?.kind === 'exact' && coverage?.complete === true && truncated !== true
  const execution = data['execution']
  if (execution && typeof execution === 'object' && !Array.isArray(execution)) {
    ;(execution as Record<string, unknown>)['truncated'] = truncated
  }
}
