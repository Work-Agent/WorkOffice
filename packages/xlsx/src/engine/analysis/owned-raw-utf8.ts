// ─── Owned Raw Utf8 Column（C2-A/C2-B PoC）──────────────────────────────
//
// 设计依据：docs/xlsx/xlsx-task-c1-owned-raw-utf8-design.md（C1.1）。
// 本模块提供 Relation 级 owned storage 的存储构造契约：
// - 从 active Xrb1Utf8RawView 复制 canonical offsets/data/validity；
// - 每个有效 cell 仅剥离一个起始 BOM（与默认 TextDecoder 逐 cell 语义一致）；
// - validity 固定 bit-packed LSB-first；
// - 不保留 raw view / owner / lease / frame 引用；
// - C2-B：已接入 opt-in owned-raw-utf8 Relation/Arrow/DuckDB PoC 路径，默认仍 materialized。

import type { Xrb1Utf8RawView } from './raw-frame'

export class OwnedRawUtf8Error extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OwnedRawUtf8Error'
    this.code = code
  }
}

export type OwnedRawUtf8Encoding = 'utf8' | 'large_utf8'

export interface OwnedRawUtf8Column {
  readonly storage: 'owned-raw-utf8'
  readonly type: 'utf8'
  readonly ordinal: number
  readonly rowCount: number
  readonly hasNulls: boolean
  readonly values: null
  readonly utf8Materialized: false
  readonly encoding: OwnedRawUtf8Encoding
  readonly offsets: Int32Array | BigInt64Array
  readonly data: Uint8Array
  readonly validity: Uint8Array | null
  readonly validityFormat: 'bit-packed-lsb'
  readonly maxOffset: number
  readonly memoryBytes: number
}

/** C2-B PoC 初始预算（非生产承诺；512 MiB 是 LRU retention budget，不是进程硬上限）。 */
export const DEFAULT_OWNED_RAW_MAX_BYTES_PER_RELATION = 256 * 1024 * 1024
export const DEFAULT_OWNED_RAW_CACHE_MAX_BYTES = 512 * 1024 * 1024

const INT32_MAX = 0x7fffffff
const BOM_0 = 0xef
const BOM_1 = 0xbb
const BOM_2 = 0xbf

/** 判断列是否为 C2 Owned Raw Utf8 存储（与 Xrb1RawUtf8Column 区分：后者带 raw/lease）。 */
export function isOwnedRawUtf8Column(column: unknown): column is OwnedRawUtf8Column {
  return (
    typeof column === 'object' &&
    column !== null &&
    (column as { readonly storage?: unknown }).storage === 'owned-raw-utf8'
  )
}

// C2-B PoC 观测：尚未提交的 Owned buffers 字节累计；不引入全局生命周期/lease。
let pendingOwnedRawBytes = 0
let peakPendingOwnedRawBytes = 0

export function adjustPendingOwnedRawBytes(delta: number): void {
  if (!Number.isFinite(delta) || delta === 0) return
  pendingOwnedRawBytes = Math.max(0, pendingOwnedRawBytes + delta)
  if (pendingOwnedRawBytes > peakPendingOwnedRawBytes)
    peakPendingOwnedRawBytes = pendingOwnedRawBytes
}

export function ownedRawPendingMetrics(): {
  pendingOwnedRawBytes: number
  peakPendingOwnedRawBytes: number
} {
  return { pendingOwnedRawBytes, peakPendingOwnedRawBytes }
}

export function resetOwnedRawPendingMetrics(): void {
  pendingOwnedRawBytes = 0
  peakPendingOwnedRawBytes = 0
}

function fail(code: string, message: string): never {
  throw new OwnedRawUtf8Error(code, message)
}

function sourceRowValid(validity: Uint8Array | null, row: number): boolean {
  if (!validity) return true
  return ((validity[row >> 3]! >> (row & 7)) & 1) === 1
}

/**
 * 将 active raw view 转换为 canonical、独立拥有的 OwnedRawUtf8Column。
 *
 * 输入契约：raw view 由 XRB1 Decoder 的 raw-only（skip）路径产生，UTF-8 已逐 cell
 * 校验；本函数负责结构边界校验、BOM canonicalization、独立复制、validity
 * 规范化与 memoryBytes 统计，不重新物化 JS String。
 */
export function buildOwnedRawUtf8Column(source: Xrb1Utf8RawView): OwnedRawUtf8Column {
  if (!source || source.kind !== 'utf8')
    fail('owned-raw-utf8.invalid-source', 'source 必须是 Xrb1Utf8RawView')
  if (!source.lease || source.lease.active !== true)
    fail('owned-raw-utf8.lease-released', 'raw view lease 已释放，禁止构建 Owned Column')

  const rowCount = source.rowCount
  if (!Number.isInteger(rowCount) || rowCount < 0)
    fail('owned-raw-utf8.invalid-source', `rowCount 非法：${String(rowCount)}`)
  if (!(source.offsets instanceof Uint32Array))
    fail('owned-raw-utf8.invalid-source', 'source.offsets 必须是 Uint32Array')
  if (!(source.data instanceof Uint8Array))
    fail('owned-raw-utf8.invalid-source', 'source.data 必须是 Uint8Array')
  if (!(source.validity === null || source.validity instanceof Uint8Array))
    fail('owned-raw-utf8.invalid-source', 'source.validity 必须是 Uint8Array 或 null')
  if (source.offsets.length !== rowCount + 1)
    fail('owned-raw-utf8.invalid-source', 'source.offsets 长度必须为 rowCount+1')
  if (source.offsets[rowCount] !== source.maxOffset || source.maxOffset !== source.data.byteLength)
    fail('owned-raw-utf8.invalid-source', 'source offsets/maxOffset/data 长度不一致')
  if (source.validity && source.validity.byteLength < Math.ceil(rowCount / 8))
    fail('owned-raw-utf8.invalid-source', 'source.validity 长度不足')

  const sourceOffsets = source.offsets
  const sourceData = source.data
  const sourceValidity = source.validity

  // Pass 1：校验 offsets 单调/边界，计算 canonical data 总长度与 null 数。
  let totalData = 0
  let nullCount = 0
  let previous = 0
  for (let row = 0; row < rowCount; row += 1) {
    const start = sourceOffsets[row]!
    const end = sourceOffsets[row + 1]!
    if (start < previous || end < start || end > sourceData.byteLength)
      fail(
        'owned-raw-utf8.invalid-source',
        `source offsets 非法（row=${row}, start=${start}, end=${end}）`,
      )
    previous = end
    if (!sourceRowValid(sourceValidity, row)) {
      nullCount += 1
      continue
    }
    const cellStart =
      end - start >= 3 &&
      sourceData[start] === BOM_0 &&
      sourceData[start + 1] === BOM_1 &&
      sourceData[start + 2] === BOM_2
        ? start + 3
        : start
    totalData += end - cellStart
  }

  const encoding: OwnedRawUtf8Encoding = totalData > INT32_MAX ? 'large_utf8' : 'utf8'
  const offsets: Int32Array | BigInt64Array =
    encoding === 'large_utf8'
      ? new BigInt64Array(rowCount + 1)
      : new Int32Array(rowCount + 1)
  const data = new Uint8Array(totalData)
  const validity = nullCount > 0 ? new Uint8Array(Math.ceil(rowCount / 8)) : null
  let cursor = 0

  // Pass 2：复制 canonical bytes / offsets / validity，不保留 raw view/lease。
  for (let row = 0; row < rowCount; row += 1) {
    offsets[row] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
    if (!sourceRowValid(sourceValidity, row)) continue
    if (validity) validity[row >> 3]! |= 1 << (row & 7)
    const start = sourceOffsets[row]!
    const end = sourceOffsets[row + 1]!
    const cellStart =
      end - start >= 3 &&
      sourceData[start] === BOM_0 &&
      sourceData[start + 1] === BOM_1 &&
      sourceData[start + 2] === BOM_2
        ? start + 3
        : start
    const length = end - cellStart
    if (length > 0) {
      data.set(sourceData.subarray(cellStart, end), cursor)
      cursor += length
    }
  }
  offsets[rowCount] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
  if (cursor !== totalData)
    fail('owned-raw-utf8.invalid-source', `canonical data 长度不一致：${cursor}/${totalData}`)

  const memoryBytes =
    offsets.byteLength + data.byteLength + (validity ? validity.byteLength : 0)
  const column: OwnedRawUtf8Column = {
    storage: 'owned-raw-utf8',
    type: 'utf8',
    ordinal: source.ordinal,
    rowCount,
    hasNulls: nullCount > 0,
    values: null,
    utf8Materialized: false,
    encoding,
    offsets,
    data,
    validity,
    validityFormat: 'bit-packed-lsb',
    maxOffset: cursor,
    memoryBytes,
  }
  return Object.freeze(column)
}
