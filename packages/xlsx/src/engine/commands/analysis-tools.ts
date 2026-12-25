// ─── xlsx.inspect / xlsx.query / xlsx.diagnose ──────────────────────────
//
// 三层分析主链路：
//   inspect  → 一次获取全部 Sheet/Relation/列语义/预览质量；
//   query    → 只读 SQL（SELECT/WITH）在 DuckDB 执行，返回查询级质量；
//   diagnose → 只对相关列按需定位异常单元格。
// T7：页面有租约时优先读取页面 liveSnapshot，物化为同一 Relation 后走同一
// QueryService / ResultProcessor；页面不支持/跨文件/超限时显式回退磁盘并
// 标记 live-edits-not-included。

import { assertXlsxFile } from '../ref'
import { hashOfFile } from '../hash'
import { CommandError } from '../errors'
import { enqueue, leaseOf, syncLeaseState } from '../state'
import {
  analyzeDiagnose,
  analyzeInspect,
  analyzeLiveDiagnoseSnapshot,
  analyzeLiveInspectSnapshot,
  analyzeLiveQuerySnapshot,
  analyzeQuery,
  type AnalysisCommandOptions,
  type LiveSnapshot,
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

function mergeCoverage(envelope: AnalysisEnvelope<unknown>, envelopeData: Record<string, unknown>): unknown {
  const dataCoverage = envelopeData['coverage']
  if (dataCoverage && typeof dataCoverage === 'object' && !Array.isArray(dataCoverage)) {
    return { ...envelope.coverage, ...(dataCoverage as Record<string, unknown>) }
  }
  return envelope.coverage
}

function baseData(
  envelope: AnalysisEnvelope<unknown>,
  envelopeData: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...envelopeData,
    what: envelope.what,
    text: envelope.text,
    warnings: envelope.warnings,
    coverage: mergeCoverage(envelope, envelopeData),
    lineage: envelope.lineage,
    ...(envelope.truncated === undefined ? {} : { truncated: envelope.truncated }),
    ...(envelope.cached === undefined ? {} : { cached: envelope.cached }),
    ...(envelope.elapsedMs === undefined ? {} : { elapsedMs: envelope.elapsedMs }),
  }
}

type CallDisk = (
  file: Awaited<ReturnType<typeof assertXlsxFile>>,
  hash: string,
  input: Record<string, unknown>,
  options: AnalysisCommandOptions,
) => Promise<{ envelope: AnalysisEnvelope<unknown> }>

type CallLive = (
  snapshot: LiveSnapshot,
  ref: string,
  input: Record<string, unknown>,
  internal: { contentHash?: string },
) => Promise<{ envelope: AnalysisEnvelope<Record<string, unknown>> }>

async function runTool(
  what: 'inspect' | 'query' | 'diagnose',
  input: Record<string, unknown>,
  call: CallDisk,
  callLive: CallLive,
): Promise<AnalysisToolResult> {
  const file = await assertXlsxFile(String(input.ref ?? ''))
  const lease = leaseOf(file.ref)
  if (lease) {
    try {
      const payload = await enqueue(file.ref, { type: 'read', what, params: input })
      if (payload.error) throw new CommandError(payload.error.code, payload.error.message)
      const data = (payload.data ?? {}) as {
        version?: unknown
        docRev?: unknown
        structureEpoch?: unknown
        liveSnapshot?: unknown
      }
      const live =
        syncLeaseState(file.ref, {
          ...(typeof data.version === 'string' && data.version ? { hash: data.version } : {}),
          ...(typeof data.docRev === 'number' ? { docRev: data.docRev } : {}),
          ...(typeof data.structureEpoch === 'number'
            ? { structureEpoch: data.structureEpoch }
            : {}),
        }) ?? lease
      if (!data.liveSnapshot)
        throw new CommandError(
          'command.unsupported',
          `页面 live 读未返回快照（what=${what}；请回退磁盘分析）`,
        )
      const result = await callLive(
        data.liveSnapshot as LiveSnapshot,
        file.ref,
        input,
        { contentHash: live.hash },
      )
      const envelope = result.envelope
      const envelopeData =
        envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
          ? (envelope.data as Record<string, unknown>)
          : {}
      const lineage =
        envelope.lineage && typeof envelope.lineage === 'object' && !Array.isArray(envelope.lineage)
          ? {
              ...(envelope.lineage as Record<string, unknown>),
              live: 'page',
              docRev: live.docRev,
              structureEpoch: live.structureEpoch,
            }
          : { live: 'page', docRev: live.docRev, structureEpoch: live.structureEpoch }
      const dataResult: Record<string, unknown> = {
        ...baseData(envelope, envelopeData),
        lineage,
        source: 'page',
        live: 'page',
        docRev: live.docRev,
        structureEpoch: live.structureEpoch,
      }
      return {
        ref: file.ref,
        what,
        hash: live.hash,
        size: file.size,
        text: `hash=${live.hash} size=${file.size} docRev=${live.docRev} structureEpoch=${live.structureEpoch}\n${envelope.text}`,
        data: dataResult,
      }
    } catch (error) {
      if (!(error instanceof CommandError && error.code === 'command.unsupported')) throw error
      // 页面不支持 / 懒加载范围不足 / 跨文件或超限：回退磁盘并带明确 warning。
    }
  }
  const hash = await hashOfFile(file)
  const options: AnalysisCommandOptions = {
    liveFallback: lease !== null,
    ...(input['cache'] === false ? { cache: false } : {}),
  }
  const result = await call(file, hash, input, options)
  const envelope = result.envelope
  const envelopeData =
    envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? (envelope.data as Record<string, unknown>)
      : {}
  const fallback = lease ? ' live=disk-fallback' : ''
  const data: Record<string, unknown> = {
    ...baseData(envelope, envelopeData),
    source: 'disk',
    ...(lease ? { live: 'disk-fallback' } : {}),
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
  return runTool(
    'inspect',
    input,
    (file, hash, args, options) => analyzeInspect(file, hash, args, options),
    (snapshot, ref, args, internal) => analyzeLiveInspectSnapshot(snapshot, ref, args, internal),
  )
}

export function query(input: Record<string, unknown>): Promise<AnalysisToolResult> {
  return runTool(
    'query',
    input,
    (file, hash, args, options) => analyzeQuery(file, hash, args, options),
    (snapshot, ref, args, internal) => analyzeLiveQuerySnapshot(snapshot, ref, args, internal),
  )
}

export function diagnose(input: Record<string, unknown>): Promise<AnalysisToolResult> {
  return runTool(
    'diagnose',
    input,
    (file, hash, args, options) => analyzeDiagnose(file, hash, args, options),
    (snapshot, ref, args, internal) => analyzeLiveDiagnoseSnapshot(snapshot, ref, args, internal),
  )
}
