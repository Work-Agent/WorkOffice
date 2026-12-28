// ─── ColumnarBatch → Arrow Table / IPC（独立适配层）──────────────────────
//
// xrb1.ts 保持纯协议、不依赖 Arrow；本模块只负责把已解码的 ColumnarBatch
// 转成 Arrow Table/IPC，供 DuckDB 导入或 Relation 缓存使用。

import * as arrow from 'apache-arrow'
import type {
  Xrb1ColumnBuffer,
  Xrb1ColumnarBatch,
  Xrb1MixedColumn,
  Xrb1RawUtf8Column,
  Xrb1SchemaColumn,
  Xrb1TypedColumn,
  Xrb1Utf8RawView,
} from './xrb1'
import { Xrb1MixedKind } from './xrb1'
import {
  isOwnedRawUtf8Column,
  type OwnedRawUtf8Column,
} from './owned-raw-utf8'

export type ArrowFieldType = 'null' | 'float64' | 'int64' | 'bool' | 'utf8'

export type MixedArrowMode = 'auto' | 'utf8'
export type Utf8ArrowType = 'auto' | 'utf8' | 'large'
export type Utf8ArrowEncoding = 'utf8' | 'large_utf8'

/** Arrow 适配层接受的列：默认 XRB1 解码列，或 C2 Relation Owned Raw 列。 */
export type ArrowColumnInput = Xrb1ColumnBuffer | OwnedRawUtf8Column

export type ArrowBatchInput = Pick<Xrb1ColumnarBatch, 'status' | 'error' | 'rowCount'> & {
  columns: readonly ArrowColumnInput[]
}

export interface ArrowUtf8BuildInfo {
  encoding: Utf8ArrowEncoding
  /** 完全复用 raw view 的 offsets/data/validity（无复制） */
  direct: boolean
  /** 任一 buffer 被复制/压缩（rowFilter、BOM、LargeUtf8/对齐回退） */
  copied: boolean
  offsetsShared: boolean
  dataShared: boolean
  validityShared: boolean
  nullBitmapOmitted: boolean
  bomCompacted: boolean
  rowFiltered: boolean
  sourceMaxOffset: number
  outputMaxOffset: number
  /** raw view 路径表示 lease active；owned 路径无 lease（null） */
  leaseActive: boolean | null
  largeUtf8Fallback: boolean
  /** C2：Owned Raw Utf8 直构路径标识 */
  storage?: 'owned-raw-utf8'
}

export interface ArrowAdapterOptions {
  /** descriptor.columns（用于列名/系统列名；缺省用 c{ordinal}） */
  columns?: readonly Xrb1SchemaColumn[]
  /** Mixed 列转 Arrow 的策略：auto=按非空值推断同型，否则 utf8(字符串化)；默认 auto */
  mixedMode?: MixedArrowMode
  /** 自定义列名（优先于 columns/默认名） */
  columnName?: (column: ArrowColumnInput, schema: Xrb1SchemaColumn | undefined) => string
  /** 只导出这些列（按给定顺序）；name 作为 Arrow 字段名（Relation 用内部列 ID） */
  select?: ReadonlyArray<{ ordinal: number; name: string }>
  /** 行过滤：rowOffset 为本批次相对行号；返回 false 的行不进入 Arrow Table */
  rowFilter?: (rowOffset: number) => boolean
  /**
   * B2 raw Utf8 输出的 Arrow 编码：
   * - auto（默认）：maxOffset <= 0x7fffffff 用 Utf8，否则用 LargeUtf8；
   * - utf8：强制 Utf8，offset 溢出时抛 xrb1-arrow.utf8-offset-overflow；
   * - large：强制 LargeUtf8（仅诊断/显式需求）。
   */
  utf8Type?: Utf8ArrowType
  /**
   * B3：当 Relation 批次仍是默认 materialized 字符串列时，用 Registration Payload
   * 的 raw views 覆盖对应 Utf8 列的 Arrow 构建路径（按 ordinal 匹配）。
   */
  rawUtf8?: ReadonlyMap<number, Xrb1Utf8RawView>
}

export interface ArrowColumnInfo {
  ordinal: number
  name: string
  type: ArrowFieldType
  /** 仅 raw Utf8 直构路径提供，用于验证共享/复制/回退诊断 */
  utf8?: ArrowUtf8BuildInfo
}

function arrowError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

function unsupportedRawUtf8(): Error & { code: string } {
  return arrowError(
    'xrb1-arrow.unmaterialized-utf8',
    '未物化 Utf8 列必须走 raw-aware Arrow 直构路径，不能进入字符串数组 Builder',
  )
}

const INT32_MAX_OFFSET = 0x7fffffff
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

export function resolveUtf8ArrowEncoding(
  type: Utf8ArrowType,
  maxOffset: number,
): Utf8ArrowEncoding {
  if (type !== 'auto' && type !== 'utf8' && type !== 'large')
    throw arrowError('xrb1-arrow.invalid-utf8-type', `utf8Type 非法：${String(type)}`)
  if (!Number.isInteger(maxOffset) || maxOffset < 0)
    throw arrowError('xrb1-arrow.raw-utf8-invalid', `maxOffset 非法：${String(maxOffset)}`)
  if (type === 'large') return 'large_utf8'
  if (maxOffset > INT32_MAX_OFFSET) {
    if (type === 'utf8')
      throw arrowError(
        'xrb1-arrow.utf8-offset-overflow',
        `Utf8 offset ${maxOffset} 超过 Int32 上限；请使用 utf8Type:'auto' 或 'large'`,
      )
    return 'large_utf8'
  }
  return 'utf8'
}

function rawRowValid(validity: Uint8Array | null, row: number): boolean {
  if (!validity) return true
  return ((validity[row >> 3]! >> (row & 7)) & 1) === 1
}

function rawCellHasBom(raw: Xrb1RawUtf8Column['raw'], start: number, end: number): boolean {
  return (
    end - start >= 3 &&
    raw.data[start] === 0xef &&
    raw.data[start + 1] === 0xbb &&
    raw.data[start + 2] === 0xbf
  )
}

function validateRawUtf8Column(column: Xrb1RawUtf8Column): void {
  const raw = column.raw
  if (raw.rowCount !== column.rowCount || raw.ordinal !== column.ordinal)
    throw arrowError(
      'xrb1-arrow.raw-utf8-mismatch',
      `raw view 与列不匹配（column ordinal=${column.ordinal} rowCount=${column.rowCount}，raw ordinal=${raw.ordinal} rowCount=${raw.rowCount}）`,
    )
  if (!raw.lease || raw.lease.active !== true)
    throw arrowError('xrb1-arrow.lease-released', 'Lease 已释放，禁止创建新的 Arrow Utf8 Vector')
  if (raw.offsets.length !== column.rowCount + 1)
    throw arrowError('xrb1-arrow.raw-utf8-invalid', 'raw offsets 长度与 rowCount 不一致')
  if (raw.offsets[column.rowCount] !== raw.maxOffset || raw.maxOffset !== raw.data.byteLength)
    throw arrowError('xrb1-arrow.raw-utf8-invalid', 'raw maxOffset/offsets/data 长度不一致')
  if (raw.validity && raw.validity.byteLength < Math.ceil(column.rowCount / 8))
    throw arrowError('xrb1-arrow.raw-utf8-invalid', 'raw validity 长度不足')
}

function isCellNull(column: Xrb1ColumnBuffer, row: number): boolean {
  if (column.type === 'null') return true
  if (column.type === 'utf8') {
    if (column.utf8Materialized === false) throw unsupportedRawUtf8()
    return column.values[row] === null
  }
  if (column.type === 'mixed') {
    const kind = column.kinds[row]
    return kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error
  }
  if (!column.validity) return false
  return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
}

function inferMixedType(column: Xrb1MixedColumn): ArrowFieldType {
  let numbers = 0
  let ints = 0
  let bools = 0
  let strings = 0
  let nonNull = 0
  for (let row = 0; row < column.rowCount; row += 1) {
    const kind = column.kinds[row]!
    if (kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error) continue
    nonNull += 1
    if (kind === Xrb1MixedKind.Float64) numbers += 1
    else if (kind === Xrb1MixedKind.Int64) ints += 1
    else if (kind === Xrb1MixedKind.Bool) bools += 1
    else if (kind === Xrb1MixedKind.Utf8) strings += 1
  }
  if (nonNull === 0) return 'null'
  if (numbers === nonNull) return 'float64'
  if (ints === nonNull) return 'int64'
  if (bools === nonNull) return 'bool'
  if (strings === nonNull) return 'utf8'
  return 'utf8'
}

function columnValues(column: Xrb1ColumnBuffer, row: number): unknown {
  if (isCellNull(column, row)) return null
  if (column.type === 'null') return null
  if (column.type === 'utf8') {
    if (column.utf8Materialized === false) throw unsupportedRawUtf8()
    return column.values[row]
  }
  if (column.type === 'mixed') return column.values[row]
  if (column.type === 'bool') return column.values[row] === 1
  return column.values[row]
}

function stringifyMixed(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}


function countNulls(validity: Uint8Array | null, rowCount: number): number {
  if (!validity) return 0
  let nulls = 0
  for (let row = 0; row < rowCount; row += 1) {
    if (((validity[row >> 3]! >> (row & 7)) & 1) === 0) nulls += 1
  }
  return nulls
}

function makeNullVector(length: number): arrow.Vector {
  // Arrow Null Vector 只需长度；不再分配 Array(length).fill(null)。
  const data = arrow.makeData({ type: new arrow.Null(), length })
  return new arrow.Vector([data])
}

function makeFloat64Vector(
  column: Xrb1TypedColumn<Float64Array>,
  keptRows: number[] | null,
): arrow.Vector {
  const n = keptRows ? keptRows.length : column.rowCount
  const filtered = keptRows !== null
  let values: Float64Array
  let nullBitmap: Uint8Array | undefined
  let nullCount = 0
  if (!filtered) {
    // 直接共享 Decoder 已构造的 Float64Array（不做 JS Array/vectorFromArray 二次复制）。
    values = column.values
    if (column.validity) {
      nullCount = countNulls(column.validity, column.rowCount)
      if (nullCount > 0) nullBitmap = column.validity
    }
  } else {
    values = new Float64Array(n)
    const bitmap = column.validity ? new Uint8Array(Math.ceil(n / 8)) : null
    for (let i = 0; i < n; i += 1) {
      const row = keptRows[i]!
      values[i] = column.values[row]!
      if (column.validity && ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0) {
        nullCount += 1
      } else if (bitmap) {
        bitmap[i >> 3]! |= 1 << (i & 7)
      }
    }
    if (nullCount > 0 && bitmap) nullBitmap = bitmap
  }
  const data = arrow.makeData({
    type: new arrow.Float64(),
    data: values,
    nullBitmap,
    length: n,
    nullCount,
  })
  return new arrow.Vector([data])
}

function makeInt64Vector(
  column: Xrb1TypedColumn<BigInt64Array>,
  keptRows: number[] | null,
): arrow.Vector {
  const n = keptRows ? keptRows.length : column.rowCount
  const filtered = keptRows !== null
  let values: BigInt64Array
  let nullBitmap: Uint8Array | undefined
  let nullCount = 0
  if (!filtered) {
    // 保留 BigInt64Array 精度，不转换为 Number。
    values = column.values
    if (column.validity) {
      nullCount = countNulls(column.validity, column.rowCount)
      if (nullCount > 0) nullBitmap = column.validity
    }
  } else {
    values = new BigInt64Array(n)
    const bitmap = column.validity ? new Uint8Array(Math.ceil(n / 8)) : null
    for (let i = 0; i < n; i += 1) {
      const row = keptRows[i]!
      values[i] = column.values[row]!
      if (column.validity && ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0) {
        nullCount += 1
      } else if (bitmap) {
        bitmap[i >> 3]! |= 1 << (i & 7)
      }
    }
    if (nullCount > 0 && bitmap) nullBitmap = bitmap
  }
  const data = arrow.makeData({
    type: new arrow.Int64(),
    data: values,
    nullBitmap,
    length: n,
    nullCount,
  })
  return new arrow.Vector([data])
}


function mixedCellIsNull(column: Xrb1MixedColumn, row: number): boolean {
  const kind = column.kinds[row]!
  return kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error
}

function makeMixedFloat64Vector(
  column: Xrb1MixedColumn,
  keptRows: number[] | null,
): arrow.Vector {
  const n = keptRows ? keptRows.length : column.rowCount
  const values = new Float64Array(n)
  let nullBitmap: Uint8Array | undefined
  let nullCount = 0
  // 两遍/一遍按需分配 bitmap：只有存在 null/error 时才创建 validity。
  const nulls = new Uint8Array(Math.ceil(n / 8))
  for (let i = 0; i < n; i += 1) {
    const row = keptRows ? keptRows[i]! : i
    if (mixedCellIsNull(column, row)) {
      nullCount += 1
    } else {
      const value = column.values[row]
      values[i] = typeof value === 'bigint' ? Number(value) : Number(value)
      nulls[i >> 3]! |= 1 << (i & 7)
    }
  }
  if (nullCount > 0) nullBitmap = nulls
  const data = arrow.makeData({
    type: new arrow.Float64(),
    data: values,
    nullBitmap,
    length: n,
    nullCount,
  })
  return new arrow.Vector([data])
}

function makeMixedInt64Vector(
  column: Xrb1MixedColumn,
  keptRows: number[] | null,
): arrow.Vector {
  const n = keptRows ? keptRows.length : column.rowCount
  const values = new BigInt64Array(n)
  let nullBitmap: Uint8Array | undefined
  let nullCount = 0
  const nulls = new Uint8Array(Math.ceil(n / 8))
  for (let i = 0; i < n; i += 1) {
    const row = keptRows ? keptRows[i]! : i
    if (mixedCellIsNull(column, row)) {
      nullCount += 1
      continue
    }
    const value = column.values[row]
    if (typeof value === 'bigint') values[i] = value
    else if (typeof value === 'number' && Number.isInteger(value)) values[i] = BigInt(value)
    else values[i] = BigInt(Math.trunc(Number(value)))
    nulls[i >> 3]! |= 1 << (i & 7)
  }
  if (nullCount > 0) nullBitmap = nulls
  const data = arrow.makeData({
    type: new arrow.Int64(),
    data: values,
    nullBitmap,
    length: n,
    nullCount,
  })
  return new arrow.Vector([data])
}

function makeUtf8Data(
  encoding: Utf8ArrowEncoding,
  valueOffsets: Int32Array | BigInt64Array,
  data: Uint8Array,
  nullBitmap: Uint8Array | undefined,
  length: number,
  nullCount: number,
): arrow.Data<arrow.Utf8> | arrow.Data<arrow.LargeUtf8> {
  if (encoding === 'large_utf8') {
    return arrow.makeData({
      type: new arrow.LargeUtf8(),
      valueOffsets: valueOffsets as BigInt64Array,
      data,
      nullBitmap,
      length,
      nullCount,
    })
  }
  return arrow.makeData({
    type: new arrow.Utf8(),
    valueOffsets: valueOffsets as Int32Array,
    data,
    nullBitmap,
    length,
    nullCount,
  })
}

interface ArrowUtf8DataLike {
  valueOffsets?: { buffer: ArrayBufferLike }
  values?: { buffer: ArrayBufferLike }
  nullBitmap?: { buffer: ArrayBufferLike }
}

interface BuiltVector {
  vector: arrow.Vector
  type: ArrowFieldType
  utf8?: ArrowUtf8BuildInfo
}

function applyRawUtf8Override(
  column: ArrowColumnInput,
  rawUtf8: ReadonlyMap<number, Xrb1Utf8RawView> | undefined,
): ArrowColumnInput {
  if (isOwnedRawUtf8Column(column)) return column
  if (!rawUtf8 || column.type !== 'utf8' || column.utf8Materialized === false) return column
  const raw = rawUtf8.get(column.ordinal)
  if (!raw) return column
  return {
    ordinal: column.ordinal,
    type: 'utf8',
    rowCount: column.rowCount,
    hasNulls: column.hasNulls,
    values: null,
    validity: column.validity,
    utf8Materialized: false,
    raw,
  }
}

function makeRawUtf8Vector(
  column: Xrb1RawUtf8Column,
  keptRows: number[] | null,
  utf8Type: Utf8ArrowType,
): BuiltVector {
  validateRawUtf8Column(column)
  const raw = column.raw
  const rowFiltered = keptRows !== null
  const n = keptRows ? keptRows.length : column.rowCount
  const encoding = resolveUtf8ArrowEncoding(utf8Type, raw.maxOffset)

  // 无过滤时先判断该列是否存在 cell 起始 BOM：有 BOM 时整列进入复制压缩，
  // 避免把 BOM 字节与默认 TextDecoder（每 cell 剥离首 BOM）语义混淆。
  let hasBom = false
  if (!rowFiltered) {
    for (let row = 0; row < column.rowCount; row += 1) {
      if (!rawRowValid(raw.validity, row)) continue
      const start = raw.offsets[row]!
      const end = raw.offsets[row + 1]!
      if (start > end || end > raw.data.byteLength)
        throw arrowError('xrb1-arrow.raw-utf8-invalid', `raw offsets 越界（row=${row}）`)
      if (rawCellHasBom(raw, start, end)) {
        hasBom = true
        break
      }
    }
  }

  if (!rowFiltered && !hasBom) {
    const nullCount = countNulls(raw.validity, column.rowCount)
    const nullBitmap = nullCount > 0 ? raw.validity! : undefined
    let valueOffsets: Int32Array | BigInt64Array
    let offsetsShareable = false
    if (encoding === 'utf8') {
      if (
        IS_LITTLE_ENDIAN &&
        raw.offsets.byteOffset % 4 === 0 &&
        raw.offsets.byteLength % 4 === 0
      ) {
        valueOffsets = new Int32Array(
          raw.offsets.buffer,
          raw.offsets.byteOffset,
          raw.offsets.length,
        )
        offsetsShareable = true
      } else {
        valueOffsets = new Int32Array(raw.offsets.length)
        for (let i = 0; i < raw.offsets.length; i += 1) valueOffsets[i] = raw.offsets[i]!
        offsetsShareable = false
      }
    } else {
      valueOffsets = new BigInt64Array(raw.offsets.length)
      for (let i = 0; i < raw.offsets.length; i += 1)
        valueOffsets[i] = BigInt(raw.offsets[i]!)
      offsetsShareable = false
    }
    const data = makeUtf8Data(
      encoding,
      valueOffsets,
      raw.data,
      nullBitmap,
      n,
      nullCount,
    )
    const arrowData = data as unknown as ArrowUtf8DataLike
    const offsetsShared =
      offsetsShareable && arrowData.valueOffsets?.buffer === raw.offsets.buffer
    const dataShared = arrowData.values?.buffer === raw.data.buffer
    const validityShared =
      nullCount > 0 && arrowData.nullBitmap?.buffer === raw.validity?.buffer
    const direct =
      offsetsShared && dataShared && (nullCount === 0 || validityShared)
    const copied =
      !offsetsShared || !dataShared || (nullCount > 0 && !validityShared)
    return {
      vector: new arrow.Vector([data as never]),
      type: 'utf8',
      utf8: {
        encoding,
        direct,
        copied,
        offsetsShared,
        dataShared,
        validityShared,
        nullBitmapOmitted: nullCount === 0,
        bomCompacted: false,
        rowFiltered: false,
        sourceMaxOffset: raw.maxOffset,
        outputMaxOffset: raw.maxOffset,
        leaseActive: true,
        largeUtf8Fallback: encoding === 'large_utf8',
      },
    }
  }

  // rowFilter / BOM / 对齐回退之外的复制压缩路径：
  // - 逐输出行重建 offsets（null 行不复制其原始区间字节）；
  // - 每个有效 cell 若要剥离首 BOM 则跳过 EF BB BF；
  // - validity 按保留行重排，null 与空串保持区分。
  let totalData = 0
  let nullCount = 0
  let bomCompacted = false
  for (let i = 0; i < n; i += 1) {
    const row = keptRows ? keptRows[i]! : i
    const start = raw.offsets[row]!
    const end = raw.offsets[row + 1]!
    if (start > end || end > raw.data.byteLength)
      throw arrowError('xrb1-arrow.raw-utf8-invalid', `raw offsets 越界（row=${row}）`)
    if (!rawRowValid(raw.validity, row)) {
      nullCount += 1
      continue
    }
    const cellStart = rawCellHasBom(raw, start, end) ? start + 3 : start
    if (cellStart !== start) bomCompacted = true
    totalData += end - cellStart
  }
  if (encoding === 'utf8' && totalData > INT32_MAX_OFFSET)
    throw arrowError(
      'xrb1-arrow.utf8-offset-overflow',
      `压缩后 Utf8 offset ${totalData} 超过 Int32 上限`,
    )
  const valueOffsets =
    encoding === 'large_utf8'
      ? new BigInt64Array(n + 1)
      : new Int32Array(n + 1)
  const outputData = new Uint8Array(totalData)
  const nullBitmap = nullCount > 0 ? new Uint8Array(Math.ceil(n / 8)) : undefined
  let cursor = 0
  for (let i = 0; i < n; i += 1) {
    const row = keptRows ? keptRows[i]! : i
    valueOffsets[i] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
    if (!rawRowValid(raw.validity, row)) continue
    if (nullBitmap) nullBitmap[i >> 3]! |= 1 << (i & 7)
    const start = raw.offsets[row]!
    const end = raw.offsets[row + 1]!
    const cellStart = rawCellHasBom(raw, start, end) ? start + 3 : start
    const length = end - cellStart
    if (length > 0) {
      outputData.set(raw.data.subarray(cellStart, end), cursor)
      cursor += length
    }
  }
  valueOffsets[n] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
  const data = makeUtf8Data(
    encoding,
    valueOffsets,
    outputData,
    nullBitmap,
    n,
    nullCount,
  )
  return {
    vector: new arrow.Vector([data as never]),
    type: 'utf8',
    utf8: {
      encoding,
      direct: false,
      copied: true,
      offsetsShared: false,
      dataShared: false,
      validityShared: false,
      nullBitmapOmitted: nullCount === 0,
      bomCompacted,
      rowFiltered,
      sourceMaxOffset: raw.maxOffset,
      outputMaxOffset: cursor,
      leaseActive: true,
      largeUtf8Fallback: encoding === 'large_utf8',
    },
  }
}

function ownedRawValid(validity: Uint8Array | null, row: number): boolean {
  if (!validity) return true
  return ((validity[row >> 3]! >> (row & 7)) & 1) === 1
}

function ownedOffsetAt(column: OwnedRawUtf8Column, index: number): number {
  return Number(column.offsets[index])
}

function validateOwnedRawUtf8Column(column: OwnedRawUtf8Column): void {
  if (column.storage !== 'owned-raw-utf8' || column.type !== 'utf8')
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw 列类型非法')
  const n = column.rowCount
  if (!Number.isInteger(n) || n < 0)
    throw arrowError('xrb1-arrow.owned-raw-invalid', `Owned Raw rowCount 非法：${String(n)}`)
  if (!Number.isInteger(column.ordinal) || column.ordinal < 0)
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw ordinal 非法')
  if (column.offsets.length !== n + 1)
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw offsets 长度必须为 rowCount+1')
  if (
    (column.encoding === 'utf8' && !(column.offsets instanceof Int32Array)) ||
    (column.encoding === 'large_utf8' && !(column.offsets instanceof BigInt64Array))
  )
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw offsets 类型与 encoding 不一致')
  if (!(column.data instanceof Uint8Array))
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw data 必须是 Uint8Array')
  if (!(column.validity === null || column.validity instanceof Uint8Array))
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw validity 类型非法')
  if (column.validity && column.validity.byteLength < Math.ceil(n / 8))
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw validity 长度不足')
  if (column.hasNulls !== (column.validity !== null))
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw hasNulls 与 validity 不一致')
  if (column.validityFormat !== 'bit-packed-lsb')
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw validityFormat 非法')
  if (
    ownedOffsetAt(column, n) !== column.maxOffset ||
    column.maxOffset !== column.data.byteLength
  )
    throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw offsets/maxOffset/data 长度不一致')
}

function makeOwnedUtf8Vector(
  column: OwnedRawUtf8Column,
  keptRows: number[] | null,
  utf8Type: Utf8ArrowType,
): BuiltVector {
  validateOwnedRawUtf8Column(column)
  const n = keptRows ? keptRows.length : column.rowCount
  const rowFiltered = keptRows !== null

  if (!rowFiltered) {
    const nullCount = column.validity ? countNulls(column.validity, column.rowCount) : 0
    if (column.hasNulls && nullCount === 0)
      throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw hasNulls=true 但 validity 无 null')
    if (!column.hasNulls && nullCount > 0)
      throw arrowError('xrb1-arrow.owned-raw-invalid', 'Owned Raw hasNulls=false 但 validity 含 null')
    const encoding = resolveUtf8ArrowEncoding(utf8Type, column.maxOffset)
    let valueOffsets: Int32Array | BigInt64Array
    let offsetsShareable = false
    if (encoding === column.encoding) {
      valueOffsets = column.offsets
      offsetsShareable = true
    } else if (encoding === 'large_utf8') {
      const converted = new BigInt64Array(column.offsets.length)
      for (let i = 0; i < column.offsets.length; i += 1)
        converted[i] = BigInt(ownedOffsetAt(column, i))
      valueOffsets = converted
    } else {
      const converted = new Int32Array(column.offsets.length)
      for (let i = 0; i < column.offsets.length; i += 1)
        converted[i] = ownedOffsetAt(column, i)
      valueOffsets = converted
    }
    const nullBitmap = nullCount > 0 ? column.validity! : undefined
    const data = makeUtf8Data(
      encoding,
      valueOffsets,
      column.data,
      nullBitmap,
      n,
      nullCount,
    )
    const arrowData = data as unknown as ArrowUtf8DataLike
    const offsetsShared =
      offsetsShareable && arrowData.valueOffsets?.buffer === valueOffsets.buffer
    const dataShared = arrowData.values?.buffer === column.data.buffer
    const validityShared =
      nullCount > 0 && arrowData.nullBitmap?.buffer === column.validity?.buffer
    const direct =
      offsetsShared && dataShared && (nullCount === 0 || validityShared)
    const copied =
      !offsetsShared || !dataShared || (nullCount > 0 && !validityShared)
    return {
      vector: new arrow.Vector([data as never]),
      type: 'utf8',
      utf8: {
        encoding,
        direct,
        copied,
        offsetsShared,
        dataShared,
        validityShared,
        nullBitmapOmitted: nullCount === 0,
        bomCompacted: false,
        rowFiltered: false,
        sourceMaxOffset: column.maxOffset,
        outputMaxOffset: column.maxOffset,
        leaseActive: null,
        largeUtf8Fallback: encoding === 'large_utf8',
        storage: 'owned-raw-utf8',
      },
    }
  }

  // rowFilter：复制压缩 canonical offsets/data/validity（null 行不复制字节；不再做 BOM 扫描）。
  let totalData = 0
  let nullCount = 0
  for (let i = 0; i < n; i += 1) {
    const row = keptRows[i]!
    if (row < 0 || row >= column.rowCount)
      throw arrowError('xrb1-arrow.owned-raw-invalid', `Owned Raw rowFilter 越界：${row}`)
    const start = ownedOffsetAt(column, row)
    const end = ownedOffsetAt(column, row + 1)
    if (start > end || end > column.data.byteLength)
      throw arrowError('xrb1-arrow.owned-raw-invalid', `Owned Raw offsets 越界（row=${row}）`)
    if (!ownedRawValid(column.validity, row)) nullCount += 1
    else totalData += end - start
  }
  const encoding = resolveUtf8ArrowEncoding(utf8Type, totalData)
  const valueOffsets =
    encoding === 'large_utf8'
      ? new BigInt64Array(n + 1)
      : new Int32Array(n + 1)
  const outputData = new Uint8Array(totalData)
  const nullBitmap = nullCount > 0 ? new Uint8Array(Math.ceil(n / 8)) : undefined
  let cursor = 0
  for (let i = 0; i < n; i += 1) {
    const row = keptRows[i]!
    valueOffsets[i] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
    if (!ownedRawValid(column.validity, row)) continue
    if (nullBitmap) nullBitmap[i >> 3]! |= 1 << (i & 7)
    const start = ownedOffsetAt(column, row)
    const end = ownedOffsetAt(column, row + 1)
    const length = end - start
    if (length > 0) {
      outputData.set(column.data.subarray(start, end), cursor)
      cursor += length
    }
  }
  valueOffsets[n] = encoding === 'large_utf8' ? BigInt(cursor) : cursor
  const data = makeUtf8Data(
    encoding,
    valueOffsets,
    outputData,
    nullBitmap,
    n,
    nullCount,
  )
  return {
    vector: new arrow.Vector([data as never]),
    type: 'utf8',
    utf8: {
      encoding,
      direct: false,
      copied: true,
      offsetsShared: false,
      dataShared: false,
      validityShared: false,
      nullBitmapOmitted: nullCount === 0,
      bomCompacted: false,
      rowFiltered: true,
      sourceMaxOffset: column.maxOffset,
      outputMaxOffset: cursor,
      leaseActive: null,
      largeUtf8Fallback: encoding === 'large_utf8',
      storage: 'owned-raw-utf8',
    },
  }
}

function buildVector(
  column: ArrowColumnInput,
  mode: MixedArrowMode,
  keptRows: number[] | null,
  utf8Type: Utf8ArrowType,
): BuiltVector {
  if (isOwnedRawUtf8Column(column)) {
    return makeOwnedUtf8Vector(column, keptRows, utf8Type)
  }
  const sourceRow = (row: number): number => (keptRows ? keptRows[row]! : row)
  const n = keptRows ? keptRows.length : column.rowCount
  if (column.type === 'null') {
    return { vector: makeNullVector(n), type: 'null' }
  }
  if (column.type === 'utf8' && column.utf8Materialized === false) {
    return makeRawUtf8Vector(column, keptRows, utf8Type)
  }
  if (column.type === 'float64') {
    return {
      vector: makeFloat64Vector(column as Xrb1TypedColumn<Float64Array>, keptRows),
      type: 'float64',
    }
  }
  if (column.type === 'int64') {
    return {
      vector: makeInt64Vector(column as Xrb1TypedColumn<BigInt64Array>, keptRows),
      type: 'int64',
    }
  }
  const fieldType: ArrowFieldType =
    column.type === 'mixed' ? (mode === 'utf8' ? 'utf8' : inferMixedType(column)) : column.type
  if (fieldType === 'null') {
    return { vector: makeNullVector(n), type: 'null' }
  }
  if (column.type === 'mixed' && fieldType === 'float64') {
    return {
      vector: makeMixedFloat64Vector(column as Xrb1MixedColumn, keptRows),
      type: 'float64',
    }
  }
  if (column.type === 'mixed' && fieldType === 'int64') {
    return {
      vector: makeMixedInt64Vector(column as Xrb1MixedColumn, keptRows),
      type: 'int64',
    }
  }
  if (fieldType === 'bool') {
    const values = new Array<boolean | null>(n)
    for (let row = 0; row < n; row += 1) {
      const value = columnValues(column, sourceRow(row))
      values[row] = value === null ? null : Boolean(value)
    }
    return { vector: arrow.vectorFromArray(values, new arrow.Bool()), type: 'bool' }
  }
  const values = new Array<string | null>(n)
  for (let row = 0; row < n; row += 1) {
    const value = columnValues(column, sourceRow(row))
    if (value === null) values[row] = null
    else if (column.type === 'mixed') values[row] = stringifyMixed(value)
    else values[row] = String(value)
  }
  return { vector: arrow.vectorFromArray(values, new arrow.Utf8()), type: 'utf8' }
}

export interface BuiltArrowBatch {
  table: arrow.Table
  columns: ArrowColumnInfo[]
  rowCount: number
}

/** 把一帧 ColumnarBatch 转成 Arrow Table（列顺序 = batch.columns）。 */
export function columnarBatchToArrowTable(
  batch: ArrowBatchInput,
  options: ArrowAdapterOptions = {},
): BuiltArrowBatch {
  if (batch.status !== 'ok')
    throw Object.assign(
      new Error(`不能把状态帧 ${batch.status} 转成 Arrow：${batch.error?.code ?? ''}`),
      { code: 'xrb1-arrow.invalid-batch' },
    )
  const mode = options.mixedMode ?? 'auto'
  const vectors: Record<string, arrow.Vector> = {}
  const columns: ArrowColumnInfo[] = []
  const usedNames = new Set<string>()
  let keptRows: number[] | null = null
  if (options.rowFilter) {
    keptRows = []
    for (let row = 0; row < batch.rowCount; row += 1) {
      if (options.rowFilter(row)) keptRows.push(row)
    }
  }
  const selected = options.select ?? null
  const entries: Array<{ column: ArrowColumnInput; schema: Xrb1SchemaColumn | undefined; forcedName?: string }> =
    selected
      ? selected.map((entry) => {
          const column = batch.columns.find((candidate) => candidate.ordinal === entry.ordinal)
          if (!column)
            throw Object.assign(
              new Error(`batch 缺少列 ordinal=${entry.ordinal}`),
              { code: 'xrb1-arrow.missing-column' },
            )
          return { column, schema: options.columns?.[entry.ordinal], forcedName: entry.name }
        })
      : batch.columns.map((column) => ({
          column,
          schema: options.columns?.[column.ordinal],
          forcedName: undefined,
        }))
  for (const entry of entries) {
    const { column, schema } = entry
    let name =
      entry.forcedName ??
      options.columnName?.(column, schema) ??
      schema?.name ??
      `c${column.ordinal}`
    if (usedNames.has(name)) {
      name = `${name}_${column.ordinal}`
    }
    usedNames.add(name)
    const effectiveColumn = applyRawUtf8Override(column, options.rawUtf8)
    const built = buildVector(effectiveColumn, mode, keptRows, options.utf8Type ?? 'auto')
    vectors[name] = built.vector
    columns.push({
      ordinal: column.ordinal,
      name,
      type: built.type,
      ...(built.utf8 ? { utf8: built.utf8 } : {}),
    })
  }
  const table = new arrow.Table(vectors)
  return {
    table,
    columns,
    rowCount: keptRows ? keptRows.length : batch.rowCount,
  }
}

/** 方便 benchmark/DuckDB 的 IPC stream。 */
export function columnarBatchToArrowIPC(
  batch: ArrowBatchInput,
  options: ArrowAdapterOptions = {},
): { ipc: Uint8Array; columns: ArrowColumnInfo[]; rowCount: number } {
  const built = columnarBatchToArrowTable(batch, options)
  return {
    ipc: arrow.tableToIPC(built.table, 'stream'),
    columns: built.columns,
    rowCount: built.rowCount,
  }
}

export { arrow }
