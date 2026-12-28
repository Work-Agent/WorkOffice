// B3: 临时 Registration Payload（与语义 Relation / LRU 缓存分离）。
//
// - 只由 materializeRelation 在未命中 L2/内存缓存的 fresh export 路径产生；
// - 持有 frame owner + 本注册任务独立 retain 的 lease + task views；
// - Relation.batches 中剥离 rawUtf8/rawFrameOwner，绝不进入 LRU/Relation 缓存；
// - registerRelation 只借用 payload，不取得所有权；调用方 try/finally release()。

import {
  createRawUtf8View,
  type Xrb1RawFrameOwner,
  type Xrb1RawFrameLease,
  type Xrb1Utf8RawView,
} from './raw-frame'
import type { Relation } from './relation'
import type { Xrb1ColumnarBatch } from './xrb1'

export interface RelationRegistrationPayload {
  readonly relationName: string
  readonly fingerprint: string
  readonly rawUtf8ByBatch: ReadonlyArray<ReadonlyMap<number, Xrb1Utf8RawView>>
  readonly owners: readonly Xrb1RawFrameOwner[]
  readonly leases: readonly Xrb1RawFrameLease[]
  readonly released: boolean
  /** 幂等：释放任务 lease，丢弃 payload 内部强引用；不强制 detach 已存在 Arrow Vector 持有的 buffer。 */
  release(): void
}

export interface MaterializedRelationHandle {
  readonly relation: Relation
  /** 仅 fresh export + rawRegistrationPayload:true 提供；缓存命中/无 raw Utf8 路径可为 undefined */
  readonly registrationPayload?: RelationRegistrationPayload
}

function payloadError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

function stripBatchRawFields(batch: Xrb1ColumnarBatch): Xrb1ColumnarBatch {
  if (batch.rawUtf8 === undefined && batch.rawFrameOwner === undefined) return batch
  const { rawUtf8: _rawUtf8, rawFrameOwner: _rawFrameOwner, ...clean } = batch
  return clean
}

class RegistrationPayloadImpl implements RelationRegistrationPayload {
  readonly relationName: string
  readonly fingerprint: string
  private rawMaps: Array<ReadonlyMap<number, Xrb1Utf8RawView>>
  private ownerList: Xrb1RawFrameOwner[]
  private leaseList: Xrb1RawFrameLease[]
  private releasedFlag = false

  constructor(
    relationName: string,
    fingerprint: string,
    rawMaps: Array<ReadonlyMap<number, Xrb1Utf8RawView>>,
    owners: Xrb1RawFrameOwner[],
    leases: Xrb1RawFrameLease[],
  ) {
    this.relationName = relationName
    this.fingerprint = fingerprint
    this.rawMaps = rawMaps
    this.ownerList = owners
    this.leaseList = leases
  }

  get rawUtf8ByBatch(): ReadonlyArray<ReadonlyMap<number, Xrb1Utf8RawView>> {
    return this.rawMaps
  }

  get owners(): readonly Xrb1RawFrameOwner[] {
    return this.ownerList
  }

  get leases(): readonly Xrb1RawFrameLease[] {
    return this.leaseList
  }

  get released(): boolean {
    return this.releasedFlag
  }

  release(): void {
    if (this.releasedFlag) return
    this.releasedFlag = true
    for (const lease of this.leaseList) lease.release()
    for (const map of this.rawMaps) {
      if (map instanceof Map) map.clear()
    }
    this.rawMaps = []
    this.ownerList = []
    this.leaseList = []
  }
}

/**
 * 在同一次 fresh export decode 中捕获 raw views：
 * - 每个 frame owner 由 decoder 创建；注册任务通过 owner.retain() 创建自己的 lease/view；
 * - decoder 初始 lease 在 task views 创建后释放（不共享给调用方释放）；
 * - 返回给 Relation 的 batch 已剥离 rawUtf8/rawFrameOwner，避免进入 Relation/LRU。
 */
export class RegistrationPayloadBuilder {
  readonly relationName: string
  readonly fingerprint: string
  private rawMaps: Array<ReadonlyMap<number, Xrb1Utf8RawView>> = []
  private owners: Xrb1RawFrameOwner[] = []
  private leases: Xrb1RawFrameLease[] = []

  constructor(relationName: string, fingerprint: string) {
    this.relationName = relationName
    this.fingerprint = fingerprint
  }

  captureBatch(batch: Xrb1ColumnarBatch): Xrb1ColumnarBatch {
    const rawMap = batch.rawUtf8
    const owner = batch.rawFrameOwner
    if (!rawMap || rawMap.size === 0 || !owner) {
      this.rawMaps.push(new Map())
      return stripBatchRawFields(batch)
    }
    const taskLease = owner.retain()
    const initialLeases = new Set<Xrb1RawFrameLease>()
    const taskViews = new Map<number, Xrb1Utf8RawView>()
    try {
      for (const [ordinal, sourceView] of rawMap) {
        initialLeases.add(sourceView.lease)
        const taskView = createRawUtf8View(owner, taskLease, {
          ordinal: sourceView.ordinal,
          rowCount: sourceView.rowCount,
          offsets: sourceView.offsets,
          data: sourceView.data,
          validity: sourceView.validity,
          offsetsByteOffset: sourceView.offsetsByteOffset,
          dataByteOffset: sourceView.dataByteOffset,
          maxOffset: sourceView.maxOffset,
          offsetsCopyFallback:
            sourceView.offsets.buffer !== owner.frameBytes.buffer,
        })
        taskViews.set(ordinal, taskView)
      }
      this.rawMaps.push(taskViews)
      this.owners.push(owner)
      this.leases.push(taskLease)
      // Decode 初始 lease 仅属于该次 decode；task view 已独立持有自己的 lease。
      for (const lease of initialLeases) lease.release()
      return stripBatchRawFields(batch)
    } catch (error) {
      taskLease.release()
      for (const lease of initialLeases) lease.release()
      throw error
    }
  }

  build(): RelationRegistrationPayload {
    return new RegistrationPayloadImpl(
      this.relationName,
      this.fingerprint,
      this.rawMaps,
      this.owners,
      this.leases,
    )
  }

  release(): void {
    for (const lease of this.leases) lease.release()
    for (const map of this.rawMaps) {
      if (map instanceof Map) map.clear()
    }
    this.owners = []
    this.leases = []
    this.rawMaps = []
  }
}

export function releaseRegistrationPayloads(
  payloads: ReadonlyArray<RelationRegistrationPayload | undefined> | undefined,
): void {
  if (!payloads) return
  for (const payload of payloads) {
    if (payload) payload.release()
  }
}

export function validateRegistrationPayloadForRelation(
  relation: Relation,
  payload: RelationRegistrationPayload | undefined,
): void {
  if (!payload) return
  if (payload.released)
    throw payloadError(
      'relation.registration-payload-released',
      `Relation ${relation.name} 的 Registration Payload 已释放`,
    )
  if (payload.relationName !== relation.name)
    throw payloadError(
      'relation.registration-payload-mismatch',
      `Registration Payload 关系名不匹配：${payload.relationName} vs ${relation.name}`,
    )
  if (payload.rawUtf8ByBatch.length !== relation.batches.length)
    throw payloadError(
      'relation.registration-payload-mismatch',
      `Registration Payload batch 数不匹配：${payload.rawUtf8ByBatch.length} vs ${relation.batches.length}`,
    )
  for (let batchIndex = 0; batchIndex < relation.batches.length; batchIndex += 1) {
    const batch = relation.batches[batchIndex]!
    const map = payload.rawUtf8ByBatch[batchIndex]!
    for (const [ordinal, view] of map) {
      const column = batch.columns.find((item) => item.ordinal === ordinal)
      if (!column || column.type !== 'utf8' || column.utf8Materialized === false)
        throw payloadError(
          'relation.registration-payload-mismatch',
          `Registration Payload batch ${batchIndex} 列 ${ordinal} 与 Relation 不匹配`,
        )
      if (view.ordinal !== ordinal || view.rowCount !== batch.rowCount)
        throw payloadError(
          'relation.registration-payload-mismatch',
          `Registration Payload batch ${batchIndex} 列 ${ordinal} 的 raw view 范围不匹配`,
        )
    }
    for (const column of batch.columns) {
      if (column.type !== 'utf8' || column.utf8Materialized === false) continue
      if (!map.has(column.ordinal))
        throw payloadError(
          'relation.registration-payload-mismatch',
          `Registration Payload batch ${batchIndex} 缺少 Utf8 列 ${column.ordinal} 的 raw view`,
        )
    }
  }
}
