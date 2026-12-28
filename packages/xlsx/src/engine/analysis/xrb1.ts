// ─── XRB1 v1：纯协议解码器（不依赖 WASM / Arrow / DuckDB）──────────────
//
// 规范见 docs/xlsx/xlsx-export-relation-design.md §5。
// 这一层只做两件事：
//   1. 校验 XRB1 帧的 header / column directory / data / side table；
//   2. 把帧解码为 ColumnarBatch（typed arrays + sparse side records）。
// Arrow RecordBatch 转换在独立模块里做，避免 Arrow 版本变化污染协议层。

import {
  Xrb1RawFrameOwnerImpl,
  createRawUtf8View,
  type Xrb1RawFrameLease,
  type Xrb1RawFrameOwner,
  type Xrb1Utf8RawView,
} from './raw-frame'
import { isValidUtf8Span } from './utf8-validation'

export type {
  Xrb1RawFrameLease,
  Xrb1RawFrameOwner,
  Xrb1Utf8RawView,
} from './raw-frame'

export const XRB1_MAGIC = new Uint8Array([0x58, 0x52, 0x42, 0x31]) // 'XRB1'
export const XRB1_VERSION = 1
export const XRB1_HEADER_BYTES = 64
export const XRB1_COLUMN_ENTRY_BYTES = 96
export const XRB1_SIDE_HEADER_BYTES = 16
export const XRB1_SIDE_RECORD_BYTES = 16
export const XRB1_MIN_MAX_BYTES = 1024
export const XRB1_MAX_MAX_BYTES = 16 * 1024 * 1024

export enum Xrb1Status {
  Ok = 0,
  Error = 1,
  Cancelled = 2,
}

export enum Xrb1FrameFlags {
  Last = 1 << 0,
  // bit1 预留给 V2 progressive（partial）；v1 必须为 0，Decoder 拒绝未知/保留位。
}

export enum Xrb1ColumnType {
  Null = 0,
  Float64 = 1,
  Int64 = 2,
  Bool = 3,
  Utf8 = 4,
  Mixed = 5,
}

export enum Xrb1ColumnFlags {
  HasValidity = 1 << 0,
  HasNulls = 1 << 1,
  SystemStyleIndex = 1 << 2,
}

export enum Xrb1MixedKind {
  Null = 0,
  Float64 = 1,
  Int64 = 2,
  Bool = 3,
  Utf8 = 4,
  Error = 5,
}

export enum Xrb1SideKind {
  Formula = 1,
  Error = 2,
  TypeMismatch = 3,
}

export enum Xrb1FormulaFlags {
  AuxIsFormulaText = 1 << 0,
  CachedValueExists = 1 << 1,
  CachedValueExported = 1 << 2,
}

export const XRB1_ALLOWED_FRAME_FLAGS = Xrb1FrameFlags.Last
export const XRB1_ALLOWED_COLUMN_FLAGS =
  Xrb1ColumnFlags.HasValidity | Xrb1ColumnFlags.HasNulls | Xrb1ColumnFlags.SystemStyleIndex
export const XRB1_ALLOWED_FORMULA_FLAGS =
  Xrb1FormulaFlags.AuxIsFormulaText |
  Xrb1FormulaFlags.CachedValueExists |
  Xrb1FormulaFlags.CachedValueExported
export const XRB1_ALLOWED_AUX_FLAG = 1 << 0

export type Xrb1ColumnTypeName = 'null' | 'float64' | 'int64' | 'bool' | 'utf8' | 'mixed'

export interface Xrb1SchemaColumn {
  ordinal: number
  sourceColumn: number
  name: string
  type: Xrb1ColumnTypeName
  system?: 'styleIndex'
}

export interface Xrb1DescriptorLike {
  columns: Xrb1SchemaColumn[]
}

export interface Xrb1ErrorInfo {
  code: string
  message: string
}

export interface Xrb1SideRecord {
  kind: Xrb1SideKind
  flags: number
  columnOrdinal: number
  rowOffset: number
  aux: string
}

export interface Xrb1NullColumn {
  ordinal: number
  type: 'null'
  rowCount: number
  hasNulls: true
  validity: null
}

export interface Xrb1TypedColumn<T extends Float64Array | BigInt64Array | Uint8Array> {
  ordinal: number
  type: 'float64' | 'int64' | 'bool'
  rowCount: number
  hasNulls: boolean
  values: T
  validity: Uint8Array | null
}

export interface Xrb1Utf8Column {
  ordinal: number
  type: 'utf8'
  rowCount: number
  hasNulls: boolean
  values: Array<string | null>
  validity: Uint8Array | null
  utf8Materialized: true
}

/**
 * B1.1 raw 模式：Utf8 列不物化 JS String[]。
 * 调用方必须显式选择 `rawUtf8:true` + `utf8Materialization:'skip'`，
 * 并且只能把该列交给 raw-aware 消费者（B2 Arrow 直构等）。
 */
export interface Xrb1RawUtf8Column {
  ordinal: number
  type: 'utf8'
  rowCount: number
  hasNulls: boolean
  values: null
  validity: Uint8Array | null
  utf8Materialized: false
  raw: Xrb1Utf8RawView
}

export interface Xrb1MixedColumn {
  ordinal: number
  type: 'mixed'
  rowCount: number
  hasNulls: boolean
  kinds: Uint8Array
  values: Array<number | bigint | boolean | string | null>
  validity: null
}

export type Xrb1ColumnBuffer =
  | Xrb1NullColumn
  | Xrb1TypedColumn<Float64Array>
  | Xrb1TypedColumn<BigInt64Array>
  | Xrb1TypedColumn<Uint8Array>
  | Xrb1Utf8Column
  | Xrb1RawUtf8Column
  | Xrb1MixedColumn

export function isRawUtf8Column(column: Xrb1ColumnBuffer): column is Xrb1RawUtf8Column {
  return column.type === 'utf8' && column.values === null
}

export interface Xrb1ColumnarBatch {
  sequence: number
  rowOffset: number
  /** 提供 rangeStartRow 时 = rangeStartRow + rowOffset；否则 null */
  sourceStartRow: number | null
  rowCount: number
  done: boolean
  status: 'ok' | 'error' | 'cancelled'
  error?: Xrb1ErrorInfo
  schemaHash: number
  columns: Xrb1ColumnBuffer[]
  sideRecords: Xrb1SideRecord[]
  /** B1 opt-in：Utf8 raw views（仅 `rawUtf8:true` 且存在 Utf8 列时出现） */
  rawUtf8?: ReadonlyMap<number, Xrb1Utf8RawView>
  /** B1 opt-in：该 batch raw views 所属 frame owner */
  rawFrameOwner?: Xrb1RawFrameOwner
}

export interface DecodeXrb1Options {
  descriptor?: Xrb1DescriptorLike
  rangeStartRow?: number
  maxBytes?: number
  /** B1 opt-in：额外返回 Utf8 raw views；默认 false，不改变既有输出契约 */
  rawUtf8?: boolean
  /** B1 opt-in：rawUtf8 时复制输入 frame bytes，隔离调用方后续写入；默认 false */
  rawFrameCopy?: boolean
  /**
   * B1.1 opt-in：'skip' 时 Utf8 列不创建 JS String[]，直接输出 Xrb1RawUtf8Column；
   * 必须同时设置 rawUtf8:true。默认 'materialize'，保持既有 Xrb1Utf8Column 契约。
   */
  utf8Materialization?: 'materialize' | 'skip'
}

export class Xrb1Error extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'Xrb1Error'
    this.code = code
  }
}

const TYPE_NAME_TO_CODE: Record<Xrb1ColumnTypeName, Xrb1ColumnType> = {
  null: Xrb1ColumnType.Null,
  float64: Xrb1ColumnType.Float64,
  int64: Xrb1ColumnType.Int64,
  bool: Xrb1ColumnType.Bool,
  utf8: Xrb1ColumnType.Utf8,
  mixed: Xrb1ColumnType.Mixed,
}

const TYPE_CODE_TO_NAME: Record<number, Xrb1ColumnTypeName> = {
  [Xrb1ColumnType.Null]: 'null',
  [Xrb1ColumnType.Float64]: 'float64',
  [Xrb1ColumnType.Int64]: 'int64',
  [Xrb1ColumnType.Bool]: 'bool',
  [Xrb1ColumnType.Utf8]: 'utf8',
  [Xrb1ColumnType.Mixed]: 'mixed',
}

// ─── schemaHash（规范：§5.4；纯字节序列，不依赖 JSON）──────────────────
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function xrb1TypeCode(type: Xrb1ColumnTypeName): Xrb1ColumnType {
  const code = TYPE_NAME_TO_CODE[type]
  if (code === undefined) throw new Xrb1Error('xrb1.invalid-schema', `未知列类型：${String(type)}`)
  return code
}

function fnv1a32(bytes: Uint8Array, initial = 0x811c9dc5): number {
  let hash = initial >>> 0
  for (let i = 0; i < bytes.length; i += 1) {
    hash = Math.imul(hash ^ bytes[i]!, 0x01000193) >>> 0
  }
  return hash >>> 0
}

export function computeSchemaHash(columns: readonly Xrb1SchemaColumn[]): number {
  const ordered = [...columns].sort((a, b) => a.ordinal - b.ordinal)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    const column = ordered[i]!
    if (column.ordinal !== i)
      throw new Xrb1Error('xrb1.invalid-schema', `列 ordinal 不连续：期望 ${i}，实际 ${column.ordinal}`)
    if (!Number.isInteger(column.sourceColumn) || column.sourceColumn < 0)
      throw new Xrb1Error('xrb1.invalid-schema', `列 ${i} sourceColumn 非法`)
    const nameBytes = utf8Encoder.encode(String(column.name ?? ''))
    // 规范 §5.4：u32 ordinal + u32 sourceColumn + u8 type + u8 system + u32 nameLen = 14 字节
    const canonicalHead = new Uint8Array(14)
    const hv = new DataView(canonicalHead.buffer)
    hv.setUint32(0, column.ordinal >>> 0, true)
    hv.setUint32(4, column.sourceColumn >>> 0, true)
    canonicalHead[8] = xrb1TypeCode(column.type)
    canonicalHead[9] = column.system === 'styleIndex' ? 1 : 0
    hv.setUint32(10, nameBytes.length, true)
    chunks.push(canonicalHead, nameBytes)
  }
  const total = chunks.reduce((sum, part) => sum + part.length, 0)
  const all = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    all.set(part, offset)
    offset += part.length
  }
  return fnv1a32(all)
}

// ─── 解码 ──────────────────────────────────────────────────────────────
function normalizeBytes(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  throw new Xrb1Error('xrb1.invalid-input', '输入不是 ArrayBuffer/ArrayBufferView')
}

function readU32(view: DataView, offset: number, label: string): number {
  if (offset < 0 || offset + 4 > view.byteLength)
    throw new Xrb1Error('xrb1.out-of-bounds', `${label} 越界`)
  return view.getUint32(offset, true)
}

function checkZero(bytes: Uint8Array, offset: number, length: number, label: string): void {
  for (let i = 0; i < length; i += 1) {
    if (bytes[offset + i] !== 0) throw new Xrb1Error('xrb1.invalid-reserved', `${label} 必须为 0`)
  }
}

export function decodeXrb1Frame(
  input: Uint8Array | ArrayBuffer | ArrayBufferView,
  options: DecodeXrb1Options = {},
): Xrb1ColumnarBatch {
  try {
    const materialization = options.utf8Materialization ?? 'materialize'
    if (materialization !== 'materialize' && materialization !== 'skip')
      throw new Xrb1Error(
        'xrb1.invalid-option',
        `utf8Materialization 非法：${String(materialization)}`,
      )
    if (materialization === 'skip' && options.rawUtf8 !== true)
      throw new Xrb1Error(
        'xrb1.invalid-option',
        'utf8Materialization=skip 必须同时设置 rawUtf8:true',
      )
    const normalized = normalizeBytes(input)
    const bytes = options.rawUtf8 && options.rawFrameCopy ? normalized.slice() : normalized
    return decodeFrameInner(bytes, options)
  } catch (error) {
    if (error instanceof Xrb1Error) throw error
    throw new Xrb1Error(
      'xrb1.decode-failed',
      `XRB1 解码失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function decodeUtf8(bytes: Uint8Array, offset: number, length: number, label: string): string {
  if (offset < 0 || length < 0 || offset + length > bytes.byteLength)
    throw new Xrb1Error('xrb1.out-of-bounds', `${label} 越界`)
  try {
    return utf8Decoder.decode(bytes.subarray(offset, offset + length))
  } catch {
    throw new Xrb1Error('xrb1.invalid-utf8', `${label} 不是合法 UTF-8`)
  }
}

function decodeFrameInner(bytes: Uint8Array, options: DecodeXrb1Options): Xrb1ColumnarBatch {
  if (bytes.byteLength < XRB1_HEADER_BYTES)
    throw new Xrb1Error(
      'xrb1.truncated',
      `帧长度 ${bytes.byteLength} 小于 header（${XRB1_HEADER_BYTES}）`,
    )
  for (let i = 0; i < XRB1_MAGIC.length; i += 1) {
    if (bytes[i] !== XRB1_MAGIC[i]) throw new Xrb1Error('xrb1.invalid-magic', '缺少 XRB1 magic')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint16(4, true)
  if (version !== XRB1_VERSION)
    throw new Xrb1Error('xrb1.unsupported-version', `不支持的 XRB1 version：${version}`)
  const flags = view.getUint16(6, true)
  if ((flags & ~XRB1_ALLOWED_FRAME_FLAGS) !== 0)
    throw new Xrb1Error('xrb1.unsupported-flags', `flags 含未定义位：0x${flags.toString(16)}`)
  const status = view.getUint32(8, true)
  if (status !== Xrb1Status.Ok && status !== Xrb1Status.Error && status !== Xrb1Status.Cancelled)
    throw new Xrb1Error('xrb1.invalid-status', `status 非法：${status}`)
  const frameBytes = readU32(view, 12, 'frameBytes')
  if (frameBytes !== bytes.byteLength)
    throw new Xrb1Error(
      'xrb1.length-mismatch',
      `frameBytes=${frameBytes} 与实际长度 ${bytes.byteLength} 不一致`,
    )
  if (options.maxBytes !== undefined && frameBytes > options.maxBytes)
    throw new Xrb1Error(
      'xrb1.max-bytes-exceeded',
      `帧长 ${frameBytes} 超过 maxBytes=${options.maxBytes}`,
    )
  const headerBytes = readU32(view, 16, 'headerBytes')
  if (headerBytes !== XRB1_HEADER_BYTES)
    throw new Xrb1Error('xrb1.invalid-header', `headerBytes 必须为 ${XRB1_HEADER_BYTES}`)
  const sequence = readU32(view, 20, 'sequence')
  const rowOffset = readU32(view, 24, 'rowOffset')
  const rowCount = readU32(view, 28, 'rowCount')
  const columnCount = readU32(view, 32, 'columnCount')
  const columnDirOffset = readU32(view, 36, 'columnDirOffset')
  const dataOffset = readU32(view, 40, 'dataOffset')
  const dataBytes = readU32(view, 44, 'dataBytes')
  const sideOffset = readU32(view, 48, 'sideOffset')
  const sideBytes = readU32(view, 52, 'sideBytes')
  const schemaHash = readU32(view, 56, 'schemaHash')
  const reserved = readU32(view, 60, 'reserved')
  if (reserved !== 0) throw new Xrb1Error('xrb1.invalid-reserved', 'header.reserved 必须为 0')
  const last = (flags & Xrb1FrameFlags.Last) !== 0
  const sourceStartRow =
    options.rangeStartRow === undefined ? null : options.rangeStartRow + rowOffset

  if (status !== Xrb1Status.Ok) {
    const expectedLast = last && rowCount === 0 && columnCount === 0 && columnDirOffset === 0
    if (!expectedLast)
      throw new Xrb1Error('xrb1.invalid-error-frame', '错误/取消帧必须 last=1 且 rowCount=0、columnCount=0')
    if (sideOffset !== 0 || sideBytes !== 0)
      throw new Xrb1Error('xrb1.invalid-error-frame', '错误/取消帧不能携带 side table')
    if ((dataOffset & 7) !== 0)
      throw new Xrb1Error('xrb1.unaligned', '错误帧 dataOffset 未按 8 字节对齐')
    if (dataOffset < XRB1_HEADER_BYTES || dataOffset + dataBytes > frameBytes)
      throw new Xrb1Error('xrb1.out-of-bounds', '错误帧 data 越界')
    const text = decodeUtf8(bytes, dataOffset, dataBytes, 'error payload')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Xrb1Error('xrb1.invalid-error-frame', '错误帧 payload 不是合法 JSON')
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { code?: unknown }).code !== 'string' ||
      typeof (parsed as { message?: unknown }).message !== 'string'
    )
      throw new Xrb1Error('xrb1.invalid-error-frame', '错误帧 payload 缺少 code/message')
    if (options.maxBytes !== undefined && frameBytes > options.maxBytes)
      throw new Xrb1Error('xrb1.max-bytes-exceeded', '错误帧超过 maxBytes')
    return {
      sequence,
      rowOffset,
      sourceStartRow,
      rowCount: 0,
      done: true,
      status: status === Xrb1Status.Error ? 'error' : 'cancelled',
      error: {
        code: (parsed as { code: string }).code,
        message: (parsed as { message: string }).message,
      },
      schemaHash,
      columns: [],
      sideRecords: [],
    }
  }

  // 正常帧
  if (rowCount === 0 && columnCount === 0 && !last)
    throw new Xrb1Error('xrb1.invalid-frame', '空 rowCount=0、columnCount=0 帧必须带 last=1')
  if (columnDirOffset !== XRB1_HEADER_BYTES)
    throw new Xrb1Error('xrb1.invalid-directory', `columnDirOffset 必须为 ${XRB1_HEADER_BYTES}`)
  const dirBytes = columnCount * XRB1_COLUMN_ENTRY_BYTES
  const dirEnd = columnDirOffset + dirBytes
  if (dirEnd > frameBytes)
    throw new Xrb1Error('xrb1.out-of-bounds', 'column directory 越界')
  if ((dataOffset & 7) !== 0) throw new Xrb1Error('xrb1.unaligned', 'dataOffset 未按 8 字节对齐')
  if (dataOffset < dirEnd || dataOffset + dataBytes > frameBytes)
    throw new Xrb1Error('xrb1.out-of-bounds', 'data 区越界')
  if (sideOffset !== 0) {
    if ((sideOffset & 7) !== 0)
      throw new Xrb1Error('xrb1.unaligned', 'sideOffset 未按 8 字节对齐')
    if (sideOffset < dataOffset + dataBytes || sideOffset + sideBytes > frameBytes)
      throw new Xrb1Error('xrb1.out-of-bounds', 'side table 越界')
  } else if (sideBytes !== 0) {
    throw new Xrb1Error('xrb1.invalid-side-table', 'sideOffset=0 但 sideBytes!=0')
  }

  const descriptorColumns = options.descriptor?.columns
  if (options.descriptor) {
    if (descriptorColumns!.length !== columnCount)
      throw new Xrb1Error(
        'xrb1.schema-mismatch',
        `descriptor 列数 ${descriptorColumns!.length} 与帧 ${columnCount} 不一致`,
      )
    const expectedHash = computeSchemaHash(descriptorColumns!)
    if (expectedHash !== schemaHash)
      throw new Xrb1Error(
        'xrb1.schema-mismatch',
        `schemaHash 不一致：帧=0x${schemaHash.toString(16)}，期望=0x${expectedHash.toString(16)}`,
      )
  }

  const sideRecords = decodeSideTable(bytes, view, frameBytes, sideOffset, sideBytes, columnCount, rowCount)
  const columns: Xrb1ColumnBuffer[] = []
  const dataEnd = dataOffset + dataBytes
  const sliceBuffer = (offset: number, length: number, label: string): Uint8Array => {
    if (length === 0) {
      if (offset !== 0)
        throw new Xrb1Error('xrb1.invalid-buffer', `${label} 长度为 0 但 offset!=0`)
      return new Uint8Array(0)
    }
    if ((offset & 7) !== 0) throw new Xrb1Error('xrb1.unaligned', `${label} offset 未按 8 字节对齐`)
    if (offset < dataOffset || offset + length > dataEnd)
      throw new Xrb1Error('xrb1.out-of-bounds', `${label} 越界`)
    return bytes.subarray(offset, offset + length)
  }

  const mixedErrorCells = new Set<string>()
  const rawUtf8Views = options.rawUtf8 ? new Map<number, Xrb1Utf8RawView>() : null
  let rawFrameOwner: Xrb1RawFrameOwnerImpl | null = null
  let rawFrameLease: Xrb1RawFrameLease | null = null
  for (let index = 0; index < columnCount; index += 1) {
    const base = columnDirOffset + index * XRB1_COLUMN_ENTRY_BYTES
    const ordinal = readU32(view, base, 'column.ordinal')
    if (ordinal !== index)
      throw new Xrb1Error('xrb1.invalid-directory', `列目录 ordinal=${ordinal}，期望 ${index}`)
    const typeCode = bytes[base + 4]!
    const columnName = TYPE_CODE_TO_NAME[typeCode]
    if (columnName === undefined)
      throw new Xrb1Error('xrb1.unsupported-type', `列 ${index} 类型非法：${typeCode}`)
    const colFlags = bytes[base + 5]!
    if ((colFlags & ~XRB1_ALLOWED_COLUMN_FLAGS) !== 0)
      throw new Xrb1Error('xrb1.unsupported-flags', `列 ${index} flags 含未定义位`)
    if (bytes[base + 6] !== 0 || bytes[base + 7] !== 0)
      throw new Xrb1Error('xrb1.invalid-reserved', `列 ${index} reserved 非 0`)
    const colRowCount = readU32(view, base + 8, 'column.rowCount')
    if (colRowCount !== rowCount)
      throw new Xrb1Error(
        'xrb1.invalid-directory',
        `列 ${index} rowCount=${colRowCount} 与 header.rowCount=${rowCount} 不一致`,
      )
    if (readU32(view, base + 12, 'column.reserved2') !== 0)
      throw new Xrb1Error('xrb1.invalid-reserved', `列 ${index} reserved2 非 0`)
    if (view.getBigUint64(base + 88, true) !== 0n)
      throw new Xrb1Error('xrb1.invalid-reserved', `列 ${index} reserved3 非 0`)

    if (descriptorColumns) {
      const schema = descriptorColumns[index]!
      if (schema.type !== columnName)
        throw new Xrb1Error(
          'xrb1.schema-mismatch',
          `列 ${index} 类型 ${columnName} 与 descriptor ${schema.type} 不一致`,
        )
      const expectSystem = schema.system === 'styleIndex'
      const actualSystem = (colFlags & Xrb1ColumnFlags.SystemStyleIndex) !== 0
      if (expectSystem !== actualSystem)
        throw new Xrb1Error(
          'xrb1.schema-mismatch',
          `列 ${index} system 标记与 descriptor 不一致`,
        )
    }
    if ((colFlags & Xrb1ColumnFlags.SystemStyleIndex) !== 0 && typeCode !== Xrb1ColumnType.Int64)
      throw new Xrb1Error('xrb1.invalid-column', `列 ${index} systemStyleIndex 必须是 int64`)

    const validityOffset = readU32(view, base + 16, 'validityOffset')
    const validityBytes = readU32(view, base + 20, 'validityBytes')
    const hasValidity = (colFlags & Xrb1ColumnFlags.HasValidity) !== 0
    const hasNullsFlag = (colFlags & Xrb1ColumnFlags.HasNulls) !== 0
    if (columnName === 'mixed') {
      if (hasValidity)
        throw new Xrb1Error('xrb1.invalid-column', `Mixed 列 ${index} 不能带 validity bitmap`)
    } else {
      if (!hasValidity && (validityOffset !== 0 || validityBytes !== 0))
        throw new Xrb1Error('xrb1.invalid-column', `列 ${index} 未声明 validity 但 offset/bytes 非 0`)
      // Null 类型整列为 null，可带 hasNulls 但无 validity bitmap
      if (columnName !== 'null' && hasNullsFlag && !hasValidity)
        throw new Xrb1Error('xrb1.invalid-column', `列 ${index} hasNulls=1 但没有 validity bitmap`)
    }
    let validity: Uint8Array | null = null
    let rawValidity: Uint8Array | null = null
    if (hasValidity) {
      const expected = Math.ceil(rowCount / 8)
      if (validityBytes !== expected)
        throw new Xrb1Error(
          'xrb1.invalid-column',
          `列 ${index} validityBytes=${validityBytes}，期望 ${expected}`,
        )
      // B0：validity bitmap 复制到独立 buffer，避免 decoded ColumnarBatch/Relation
      // 通过 frame subarray 隐式持有整个 XRB1 frame ArrayBuffer。Raw view 路径
      // 如需 frame 视图会显式通过 owner/lease 持有 frame。
      rawValidity = sliceBuffer(validityOffset, validityBytes, `列 ${index} validity`)
      validity = rawValidity.slice()
    }
    const bufOffsets: number[] = []
    const bufLengths: number[] = []
    for (let k = 0; k < 8; k += 1) {
      bufOffsets.push(readU32(view, base + 24 + k * 4, `column.bufOffset[${k}]`))
      bufLengths.push(readU32(view, base + 56 + k * 4, `column.bufBytes[${k}]`))
    }
    const buffers = bufOffsets.map((offset, k) =>
      sliceBuffer(offset, bufLengths[k]!, `列 ${index} buf${k}`),
    )
    const unusedEmpty = (from: number): void => {
      for (let k = from; k < 8; k += 1) {
        if (bufOffsets[k] !== 0 || bufLengths[k] !== 0)
          throw new Xrb1Error('xrb1.invalid-buffer', `列 ${index} 未使用的 buf${k} 必须为 0`)
      }
    }
    const validityIsSet = (row: number): boolean =>
      !validity || ((validity[row >> 3]! >> (row & 7)) & 1) === 1

    if (columnName === 'null') {
      if (hasValidity) throw new Xrb1Error('xrb1.invalid-column', `Null 列 ${index} 不能带 validity`)
      for (let k = 0; k < 8; k += 1) {
        if (bufOffsets[k] !== 0 || bufLengths[k] !== 0)
          throw new Xrb1Error('xrb1.invalid-buffer', `Null 列 ${index} 不应携带缓冲区`)
      }
      columns.push({ ordinal: index, type: 'null', rowCount, hasNulls: true, validity: null })
      continue
    }

    if (columnName === 'float64') {
      if (bufLengths[0] !== rowCount * 8)
        throw new Xrb1Error('xrb1.invalid-buffer', `Float64 列 ${index} buf0 长度非法`)
      unusedEmpty(1)
      const values = new Float64Array(rowCount)
      const off = bufOffsets[0]!
      for (let row = 0; row < rowCount; row += 1) {
        values[row] = validityIsSet(row) ? view.getFloat64(off + row * 8, true) : 0
      }
      columns.push({
        ordinal: index,
        type: 'float64',
        rowCount,
        hasNulls: countNulls(validity, rowCount) > 0,
        values,
        validity,
      })
      continue
    }

    if (columnName === 'int64') {
      if (bufLengths[0] !== rowCount * 8)
        throw new Xrb1Error('xrb1.invalid-buffer', `Int64 列 ${index} buf0 长度非法`)
      unusedEmpty(1)
      const values = new BigInt64Array(rowCount)
      const off = bufOffsets[0]!
      for (let row = 0; row < rowCount; row += 1) {
        values[row] = validityIsSet(row) ? view.getBigInt64(off + row * 8, true) : 0n
      }
      columns.push({
        ordinal: index,
        type: 'int64',
        rowCount,
        hasNulls: countNulls(validity, rowCount) > 0,
        values,
        validity,
      })
      continue
    }

    if (columnName === 'bool') {
      const expectedBytes = Math.ceil(rowCount / 8)
      if (bufLengths[0] !== expectedBytes)
        throw new Xrb1Error('xrb1.invalid-buffer', `Bool 列 ${index} 位图长度非法`)
      unusedEmpty(1)
      const bitmap = buffers[0]!
      const values = new Uint8Array(rowCount)
      for (let row = 0; row < rowCount; row += 1) {
        values[row] = validityIsSet(row) ? ((bitmap[row >> 3]! >> (row & 7)) & 1) : 0
      }
      columns.push({
        ordinal: index,
        type: 'bool',
        rowCount,
        hasNulls: countNulls(validity, rowCount) > 0,
        values,
        validity,
      })
      continue
    }

    if (columnName === 'utf8') {
      if (bufLengths[0] !== (rowCount + 1) * 4)
        throw new Xrb1Error('xrb1.invalid-buffer', `Utf8 列 ${index} offsets 长度非法`)
      unusedEmpty(2)
      const offsets = readOffsets(buffers[0]!, rowCount, bufLengths[1]!, `Utf8 列 ${index}`)
      const stringsBytes = buffers[1]!
      const skipStrings = options.utf8Materialization === 'skip'
      let values: Array<string | null> | null = null
      if (skipStrings) {
        // no-String 路径：逐 cell 严格校验 UTF-8，不创建 JS String，也不调用 TextDecoder。
        for (let row = 0; row < rowCount; row += 1) {
          if (!validityIsSet(row)) continue
          if (!isValidUtf8Span(stringsBytes, offsets[row]!, offsets[row + 1]!))
            throw new Xrb1Error(
              'xrb1.invalid-utf8',
              `Utf8 列 ${index} 第 ${row} 行不是合法 UTF-8`,
            )
        }
      } else {
        values = new Array(rowCount)
        for (let row = 0; row < rowCount; row += 1) {
          if (!validityIsSet(row)) {
            values[row] = null
            continue
          }
          values[row] = decodeUtf8(
            stringsBytes,
            offsets[row]!,
            offsets[row + 1]! - offsets[row]!,
            `Utf8 列 ${index} 第 ${row} 行`,
          )
        }
      }
      let rawView: Xrb1Utf8RawView | undefined
      if (options.rawUtf8 && rawUtf8Views) {
        if (!rawFrameOwner) {
          rawFrameOwner = new Xrb1RawFrameOwnerImpl(bytes)
          rawFrameLease = rawFrameOwner.retain()
        }
        const frameOffsets = rawOffsetsView(bytes, bufOffsets[0]!, rowCount + 1)
        const sharedOffsets = frameOffsets ?? offsets
        rawView = createRawUtf8View(rawFrameOwner, rawFrameLease!, {
          ordinal: index,
          rowCount,
          offsets: sharedOffsets,
          data: stringsBytes,
          validity: rawValidity,
          offsetsByteOffset: bufOffsets[0]!,
          dataByteOffset: bufOffsets[1]!,
          maxOffset: offsets[rowCount]!,
          offsetsCopyFallback: frameOffsets === null,
        })
        rawUtf8Views.set(index, rawView)
      }
      const hasNulls = countNulls(validity, rowCount) > 0
      if (skipStrings) {
        if (!rawView)
          throw new Xrb1Error(
            'xrb1.invalid-option',
            'utf8Materialization=skip 必须同时设置 rawUtf8:true',
          )
        columns.push({
          ordinal: index,
          type: 'utf8',
          rowCount,
          hasNulls,
          values: null,
          validity,
          utf8Materialized: false,
          raw: rawView,
        })
      } else {
        columns.push({
          ordinal: index,
          type: 'utf8',
          rowCount,
          hasNulls,
          values: values!,
          validity,
          utf8Materialized: true,
        })
      }
      continue
    }

    // Mixed
    if (bufLengths[0] !== rowCount)
      throw new Xrb1Error('xrb1.invalid-buffer', `Mixed 列 ${index} kind 长度非法`)
    if (bufLengths[1] !== rowCount * 8)
      throw new Xrb1Error('xrb1.invalid-buffer', `Mixed 列 ${index} 数值槽长度非法`)
    if (bufLengths[2] !== Math.ceil(rowCount / 8))
      throw new Xrb1Error('xrb1.invalid-buffer', `Mixed 列 ${index} bool 位图长度非法`)
    if (bufLengths[3] !== (rowCount + 1) * 4)
      throw new Xrb1Error('xrb1.invalid-buffer', `Mixed 列 ${index} offsets 长度非法`)
    unusedEmpty(5)
    const kinds = buffers[0]!
    const slotsOffset = bufOffsets[1]!
    const boolBitmap = buffers[2]!
    const offsets = readOffsets(buffers[3]!, rowCount, bufLengths[4]!, `Mixed 列 ${index}`)
    const stringsBytes = buffers[4]!
    const values: Array<number | bigint | boolean | string | null> = new Array(rowCount)
    let mixedHasNulls = false
    for (let row = 0; row < rowCount; row += 1) {
      const kind = kinds[row]!
      if (kind > Xrb1MixedKind.Error)
        throw new Xrb1Error('xrb1.invalid-mixed', `Mixed 列 ${index} 第 ${row} 行 kind=${kind} 非法`)
      if (kind === Xrb1MixedKind.Null) {
        values[row] = null
        mixedHasNulls = true
      } else if (kind === Xrb1MixedKind.Float64) {
        values[row] = view.getFloat64(slotsOffset + row * 8, true)
      } else if (kind === Xrb1MixedKind.Int64) {
        values[row] = view.getBigInt64(slotsOffset + row * 8, true)
      } else if (kind === Xrb1MixedKind.Bool) {
        values[row] = ((boolBitmap[row >> 3]! >> (row & 7)) & 1) === 1
      } else if (kind === Xrb1MixedKind.Utf8) {
        values[row] = decodeUtf8(
          stringsBytes,
          offsets[row]!,
          offsets[row + 1]! - offsets[row]!,
          `Mixed 列 ${index} 第 ${row} 行`,
        )
      } else {
        values[row] = null
        mixedHasNulls = true
        mixedErrorCells.add(`${index}:${row}`)
      }
    }
    columns.push({
      ordinal: index,
      type: 'mixed',
      rowCount,
      hasNulls: mixedHasNulls,
      kinds,
      values,
      validity: null,
    })
  }

  // Mixed kind=5 必须配套 error side record
  if (mixedErrorCells.size > 0) {
    const errorRecords = new Set<string>()
    for (const record of sideRecords) {
      if (record.kind === Xrb1SideKind.Error)
        errorRecords.add(`${record.columnOrdinal}:${record.rowOffset}`)
    }
    for (const cell of mixedErrorCells) {
      if (!errorRecords.has(cell))
        throw new Xrb1Error('xrb1.invalid-mixed', `Mixed error 单元格 ${cell} 缺少 side error 记录`)
    }
  }

  return {
    sequence,
    rowOffset,
    sourceStartRow,
    rowCount,
    done: last,
    status: 'ok',
    schemaHash,
    columns,
    sideRecords,
    ...(rawUtf8Views && rawUtf8Views.size > 0 && rawFrameOwner
      ? { rawUtf8: rawUtf8Views, rawFrameOwner }
      : {}),
  }
}

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

function rawOffsetsView(
  frameBytes: Uint8Array,
  offset: number,
  length: number,
): Uint32Array | null {
  if (!IS_LITTLE_ENDIAN) return null
  const absOffset = frameBytes.byteOffset + offset
  if (absOffset % 4 !== 0) return null
  if (offset < 0 || offset + length * 4 > frameBytes.byteLength) return null
  return new Uint32Array(frameBytes.buffer, absOffset, length)
}

function countNulls(validity: Uint8Array | null, rowCount: number): number {
  if (!validity) return 0
  let nulls = 0
  for (let row = 0; row < rowCount; row += 1) {
    if (((validity[row >> 3]! >> (row & 7)) & 1) === 0) nulls += 1
  }
  return nulls
}

function readOffsets(
  bytes: Uint8Array,
  rowCount: number,
  stringBytes: number,
  label: string,
): Uint32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const offsets = new Uint32Array(rowCount + 1)
  let previous = 0
  for (let i = 0; i <= rowCount; i += 1) {
    const value = view.getUint32(i * 4, true)
    if (i === 0 && value !== 0)
      throw new Xrb1Error('xrb1.invalid-offsets', `${label} offsets[0] 必须为 0`)
    if (value < previous)
      throw new Xrb1Error('xrb1.invalid-offsets', `${label} offsets 非单调递增`)
    offsets[i] = value
    previous = value
  }
  if (offsets[rowCount] !== stringBytes)
    throw new Xrb1Error(
      'xrb1.invalid-offsets',
      `${label} offsets[${rowCount}]=${offsets[rowCount]}，期望 ${stringBytes}`,
    )
  return offsets
}

function decodeSideTable(
  bytes: Uint8Array,
  view: DataView,
  frameBytes: number,
  sideOffset: number,
  sideBytes: number,
  columnCount: number,
  rowCount: number,
): Xrb1SideRecord[] {
  if (sideOffset === 0) return []
  if (sideBytes < XRB1_SIDE_HEADER_BYTES)
    throw new Xrb1Error('xrb1.invalid-side-table', 'side table 小于 header')
  if (sideOffset + sideBytes > frameBytes)
    throw new Xrb1Error('xrb1.out-of-bounds', 'side table 超出帧范围')
  const sideVersion = view.getUint16(sideOffset, true)
  if (sideVersion !== 1)
    throw new Xrb1Error('xrb1.invalid-side-table', `sideVersion=${sideVersion} 非法`)
  const sideFlags = view.getUint16(sideOffset + 2, true)
  if (sideFlags !== 0)
    throw new Xrb1Error('xrb1.invalid-side-table', 'sideFlags 必须为 0')
  const recordCount = readU32(view, sideOffset + 4, 'side.recordCount')
  const auxBytes = readU32(view, sideOffset + 8, 'side.auxBytes')
  if (readU32(view, sideOffset + 12, 'side.reserved') !== 0)
    throw new Xrb1Error('xrb1.invalid-reserved', 'side.reserved 必须为 0')
  const recordsStart = sideOffset + XRB1_SIDE_HEADER_BYTES
  const auxStart = recordsStart + recordCount * XRB1_SIDE_RECORD_BYTES
  const auxEnd = auxStart + auxBytes
  if (auxEnd > sideOffset + sideBytes)
    throw new Xrb1Error('xrb1.out-of-bounds', 'side table records/aux 越界')
  const aux = bytes.subarray(auxStart, auxEnd)
  const records: Xrb1SideRecord[] = []
  for (let i = 0; i < recordCount; i += 1) {
    const base = recordsStart + i * XRB1_SIDE_RECORD_BYTES
    const kind = bytes[base]!
    if (
      kind !== Xrb1SideKind.Formula &&
      kind !== Xrb1SideKind.Error &&
      kind !== Xrb1SideKind.TypeMismatch
    )
      throw new Xrb1Error('xrb1.invalid-side-table', `side record ${i} kind=${kind} 非法`)
    const flags = bytes[base + 1]!
    const allowed =
      kind === Xrb1SideKind.Formula ? XRB1_ALLOWED_FORMULA_FLAGS : XRB1_ALLOWED_AUX_FLAG
    if ((flags & ~allowed) !== 0)
      throw new Xrb1Error('xrb1.invalid-side-table', `side record ${i} flags 含未定义位`)
    const columnOrdinal = view.getUint16(base + 2, true)
    if (columnOrdinal >= columnCount)
      throw new Xrb1Error('xrb1.invalid-side-table', `side record ${i} columnOrdinal 越界`)
    const rowOffset = readU32(view, base + 4, 'side.rowOffset')
    if (rowOffset >= rowCount)
      throw new Xrb1Error('xrb1.invalid-side-table', `side record ${i} rowOffset 越界`)
    const auxOffset = readU32(view, base + 8, 'side.auxOffset')
    const auxLen = readU32(view, base + 12, 'side.auxLen')
    if (auxOffset + auxLen > auxBytes)
      throw new Xrb1Error('xrb1.out-of-bounds', `side record ${i} aux 越界`)
    const text = decodeUtf8(aux, auxOffset, auxLen, `side record ${i} aux`)
    records.push({ kind, flags, columnOrdinal, rowOffset, aux: text })
  }
  for (let i = recordsStart + recordCount * XRB1_SIDE_RECORD_BYTES; i < auxStart; i += 1) {
    if (bytes[i] !== 0) throw new Xrb1Error('xrb1.invalid-reserved', 'side records 区填充非 0')
  }
  return records
}

/** 单元格是否为 null（辅助：Utf8/Mixed 用值/kind，其余用 validity 位图）。 */
export function isXrb1CellNull(column: Xrb1ColumnBuffer, row: number): boolean {
  if (row < 0 || row >= column.rowCount)
    throw new Xrb1Error('xrb1.out-of-bounds', `行号 ${row} 越界（rowCount=${column.rowCount}）`)
  if (column.type === 'null') return true
  if (column.type === 'utf8') {
    if (column.values === null) {
      if (!column.validity) return false
      return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
    }
    return column.values[row] === null
  }
  if (column.type === 'mixed') {
    const kind = column.kinds[row]!
    return kind === Xrb1MixedKind.Null || kind === Xrb1MixedKind.Error
  }
  if (!column.validity) return false
  return ((column.validity[row >> 3]! >> (row & 7)) & 1) === 0
}
