// ─── export_relation 主进程侧封装（Phase 0.5-C/D）────────────────────────
//
// - 通过 EngineTransport 发 begin/cancel/release JSON 控制命令；
// - 通过 engine.exportNext 拉二进制 XRB1 帧（worker 已复制并 wasi_free）；
// - 用纯协议 Decoder 解码，并校验 sequence / rowOffset / schemaHash 连续性。
// 尚未接入 xlsx.read 命令面。

import type { EngineTransport } from '../transport'
import {
  decodeXrb1Frame,
  type DecodeXrb1Options,
  type Xrb1ColumnarBatch,
  type Xrb1SchemaColumn,
} from './xrb1'

export interface ExportRelationRange {
  startRow: number
  endRow: number
  startColumn: number
  endColumn: number
}

export interface ExportRelationOptions {
  includeFormula?: boolean
  includeCachedValue?: boolean
  preserveErrors?: boolean
  includeStyleIndex?: boolean
  dateSystem?: 'auto' | '1900' | '1904'
}

export interface ExportRelationRequest {
  sessionId: string
  sheetId: string
  range: ExportRelationRange
  columns?: number[]
  columnTypes?: Array<{
    column: number
    type: 'null' | 'float64' | 'int64' | 'bool' | 'utf8' | 'mixed'
  }>
  options?: ExportRelationOptions
  batchRows?: number
  maxBytes?: number
}

export interface ExportRelationDescriptor {
  exportId: string
  sheetId: string
  sheetName: string
  range: ExportRelationRange
  encoding: 'xrb1'
  exportAbiVersion: number
  date1904: boolean
  columnCount: number
  totalRows: number
  columns: Xrb1SchemaColumn[]
  batchRows: number
  maxBytes: number
  indexing: { complete: boolean; indexedThroughRow: number | null }
  warnings: string[]
}

export interface ExportNextOptions {
  timeoutMs?: number
  /** 覆盖单帧 maxBytes（最终取 min(descriptor.maxBytes, maxBytes)） */
  maxBytes?: number
  /** B3：同一次 decode 同时返回 raw views（Relation 仍需 materialize 字符串批次） */
  decodeOptions?: Pick<
    DecodeXrb1Options,
    'rawUtf8' | 'rawFrameCopy' | 'utf8Materialization'
  >
}

let requestSeq = 0
function nextRequestId(prefix: string): string {
  requestSeq += 1
  return `${prefix}-${Date.now()}-${requestSeq}`
}

function exportError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

export async function beginExportRelation(
  engine: EngineTransport,
  request: ExportRelationRequest,
): Promise<ExportRelationDescriptor> {
  const result = await engine.invoke<ExportRelationDescriptor>({
    version: 1,
    requestId: nextRequestId('export-begin'),
    command: 'export_relation_begin',
    ...request,
  })
  if (!result || result.encoding !== 'xrb1')
    throw exportError('export.invalid-descriptor', `begin 返回非法 descriptor：${String(result?.encoding)}`)
  if (result.exportAbiVersion !== 1 || !Number.isInteger(result.exportAbiVersion))
    throw exportError(
      'export.unsupported-abi',
      `不支持的 exportAbiVersion：${String(result.exportAbiVersion)}`,
    )
  if (!Array.isArray(result.columns) || result.columns.length !== result.columnCount)
    throw exportError(
      'export.invalid-descriptor',
      `descriptor columnCount=${result.columnCount} 与 columns=${result.columns?.length} 不一致`,
    )
  if (!Number.isInteger(result.totalRows) || result.totalRows < 0)
    throw exportError('export.invalid-descriptor', `totalRows 非法：${String(result.totalRows)}`)
  return result
}

export async function cancelExportRelation(
  engine: EngineTransport,
  exportId: string,
): Promise<void> {
  await engine.invoke({
    version: 1,
    requestId: nextRequestId('export-cancel'),
    command: 'export_relation_cancel',
    exportId,
  })
}

export async function releaseExportRelation(
  engine: EngineTransport,
  exportId: string,
): Promise<Record<string, unknown>> {
  return engine.invoke<Record<string, unknown>>({
    version: 1,
    requestId: nextRequestId('export-release'),
    command: 'export_relation_release',
    exportId,
  })
}

/**
 * 按序拉取并解码全部帧；校验 sequence 连续、rowOffset 连续、帧长 ≤ maxBytes。
 * 出错/取消帧也会被解码并 yield（`done` 为 true），由调用方决定是否继续。
 * 同时保留原始 XRB1 frame 字节，供 L2 Relation 缓存复用（避免重新导出）。
 */
export interface Xrb1ExportFrame {
  frame: Uint8Array
  batch: Xrb1ColumnarBatch
}

export async function* iterateExportRelationFrames(
  engine: EngineTransport,
  descriptor: ExportRelationDescriptor,
  options: ExportNextOptions = {},
): AsyncGenerator<Xrb1ExportFrame> {
  if (!engine.exportNext)
    throw exportError(
      'export.unsupported',
      '当前引擎不支持 exportNext（wasm 缺少 XRB1 导出 ABI）',
    )
  const effectiveMaxBytes =
    options.maxBytes === undefined
      ? descriptor.maxBytes
      : Math.min(descriptor.maxBytes, options.maxBytes)
  let expectedSequence = 0
  let expectedOffset = 0
  for (;;) {
    const frame = await engine.exportNext(descriptor.exportId, effectiveMaxBytes, {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    const batch = decodeXrb1Frame(frame, {
      descriptor: { columns: descriptor.columns },
      rangeStartRow: descriptor.range.startRow,
      maxBytes: effectiveMaxBytes,
      ...(options.decodeOptions?.rawUtf8 === true ? { rawUtf8: true } : {}),
      ...(options.decodeOptions?.rawFrameCopy === true ? { rawFrameCopy: true } : {}),
      ...(options.decodeOptions?.utf8Materialization
        ? { utf8Materialization: options.decodeOptions.utf8Materialization }
        : {}),
    })
    if (batch.sequence !== expectedSequence)
      throw exportError(
        'export.sequence-mismatch',
        `帧 sequence=${batch.sequence}，期望 ${expectedSequence}`,
      )
    if (batch.rowOffset !== expectedOffset)
      throw exportError(
        'export.row-offset-mismatch',
        `帧 rowOffset=${batch.rowOffset}，期望 ${expectedOffset}`,
      )
    expectedSequence += 1
    expectedOffset += batch.rowCount
    yield { frame, batch }
    if (batch.done) {
      if (batch.status === 'ok' && expectedOffset !== descriptor.totalRows)
        throw exportError(
          'export.row-count-mismatch',
          `导出结束于 ${expectedOffset} 行，descriptor.totalRows=${descriptor.totalRows}`,
        )
      return
    }
  }
}

export async function* iterateExportRelation(
  engine: EngineTransport,
  descriptor: ExportRelationDescriptor,
  options: ExportNextOptions = {},
): AsyncGenerator<Xrb1ColumnarBatch> {
  for await (const item of iterateExportRelationFrames(engine, descriptor, options))
    yield item.batch
}

/** 便利函数：收集全部帧（小表/测试用；大表应逐帧消费）。 */
export async function collectExportRelation(
  engine: EngineTransport,
  descriptor: ExportRelationDescriptor,
  options: ExportNextOptions = {},
): Promise<Xrb1ColumnarBatch[]> {
  const batches: Xrb1ColumnarBatch[] = []
  for await (const batch of iterateExportRelation(engine, descriptor, options)) batches.push(batch)
  return batches
}

/** 收集解码批次 + 原始 frame 字节（L2 Relation 缓存写盘用）。 */
export async function collectExportRelationWithFrames(
  engine: EngineTransport,
  descriptor: ExportRelationDescriptor,
  options: ExportNextOptions = {},
): Promise<{ batches: Xrb1ColumnarBatch[]; frames: Uint8Array[] }> {
  const batches: Xrb1ColumnarBatch[] = []
  const frames: Uint8Array[] = []
  for await (const item of iterateExportRelationFrames(engine, descriptor, options)) {
    batches.push(item.batch)
    frames.push(item.frame)
  }
  return { batches, frames }
}
