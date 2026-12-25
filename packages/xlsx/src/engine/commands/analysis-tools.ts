// ─── xlsx.inspect / xlsx.query / xlsx.diagnose ──────────────────────────
//
// 三层分析主链路：
//   inspect  → 一次获取全部 Sheet/Relation/列语义/预览质量；
//   query    → 只读 SQL（SELECT/WITH）在 DuckDB 执行，返回查询级质量；
//   diagnose → 只对相关列按需定位异常单元格。
// 页面有租约时仍走磁盘只读分析并显式标记 live-edits-not-included（与 analyze 一致）。

import { assertXlsxFile } from '../ref'
import { hashOfFile } from '../hash'
import { leaseOf } from '../state'
import {
  analyzeDiagnose,
  analyzeInspect,
  analyzeQuery,
  type AnalysisCommandOptions,
} from '../analysis/service'
import type { AnalysisEnvelope } from '../analysis/analyzer'

export interface AnalysisToolResult {
  ref: string
  what: string
  hash: string
  size: number
  text: string
  data?: unknown
}

async function runTool(
  what: 'inspect' | 'query' | 'diagnose',
  input: Record<string, unknown>,
  call: (
    file: Awaited<ReturnType<typeof assertXlsxFile>>,
    hash: string,
    input: Record<string, unknown>,
    options: AnalysisCommandOptions,
  ) => Promise<{ envelope: AnalysisEnvelope<unknown> }>,
): Promise<AnalysisToolResult> {
  const file = await assertXlsxFile(String(input.ref ?? ''))
  const hash = await hashOfFile(file)
  const lease = leaseOf(file.ref)
  const options: AnalysisCommandOptions = {
    liveFallback: lease !== null,
    ...(input['cache'] === false ? { cache: false } : {}),
  }
  const result = await call(file, hash, input, options)
  const envelope = result.envelope
  const envelopeData =
    envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? (envelope.data as unknown as Record<string, unknown>)
      : {}
  const fallback = lease ? ' live=disk-fallback' : ''
  const dataCoverage =
    envelopeData['coverage'] &&
    typeof envelopeData['coverage'] === 'object' &&
    !Array.isArray(envelopeData['coverage'])
      ? {
          ...envelope.coverage,
          ...(envelopeData['coverage'] as Record<string, unknown>),
        }
      : envelope.coverage
  const data: Record<string, unknown> = {
    ...envelopeData,
    what: envelope.what,
    text: envelope.text,
    warnings: envelope.warnings,
    coverage: dataCoverage,
    lineage: envelope.lineage,
    source: 'disk',
    ...(lease ? { live: 'disk-fallback' } : {}),
    ...(envelope.truncated === undefined ? {} : { truncated: envelope.truncated }),
    ...(envelope.cached === undefined ? {} : { cached: envelope.cached }),
    ...(envelope.elapsedMs === undefined ? {} : { elapsedMs: envelope.elapsedMs }),
  }
  return {
    ref: file.ref,
    what,
    hash,
    size: file.size,
    text: `hash=${hash} size=${file.size}${fallback}\n${envelope.text}`,
    data,
  }
}

export function inspect(input: Record<string, unknown>): Promise<AnalysisToolResult> {
  return runTool('inspect', input, (file, hash, args, options) =>
    analyzeInspect(file, hash, args, options),
  )
}

export function query(input: Record<string, unknown>): Promise<AnalysisToolResult> {
  return runTool('query', input, (file, hash, args, options) =>
    analyzeQuery(file, hash, args, options),
  )
}

export function diagnose(input: Record<string, unknown>): Promise<AnalysisToolResult> {
  return runTool('diagnose', input, (file, hash, args, options) =>
    analyzeDiagnose(file, hash, args, options),
  )
}
