// ─── ColumnarBatch → Arrow Table / IPC（独立适配层）──────────────────────
//
// xrb1.ts 保持纯协议、不依赖 Arrow；本模块只负责把已解码的 ColumnarBatch
// 转成 Arrow Table/IPC，供 DuckDB 导入或 Relation 缓存使用。

import * as arrow from 'apache-arrow'
import type {
  Xrb1ColumnBuffer,
  Xrb1ColumnarBatch,
  Xrb1MixedColumn,
  Xrb1SchemaColumn,
  Xrb1TypedColumn,
} from './xrb1'
import { Xrb1MixedKind } from './xrb1'

export type ArrowFieldType = 'null' | 'float64' | 'int64' | 'bool' | 'utf8'

export type MixedArrowMode = 'auto' | 'utf8'

export interface ArrowAdapterOptions {
  /** descriptor.columns（用于列名/系统列名；缺省用 c{ordinal}） */
  columns?: readonly Xrb1SchemaColumn[]
  /** Mixed 列转 Arrow 的策略：auto=按非空值推断同型，否则 utf8(字符串化)；默认 auto */
  mixedMode?: MixedArrowMode
  /** 自定义列名（优先于 columns/默认名） */
  columnName?: (column: Xrb1ColumnBuffer, schema: Xrb1SchemaColumn | undefined) => string
  /** 只导出这些列（按给定顺序）；name 作为 Arrow 字段名（Relation 用内部列 ID） */
  select?: ReadonlyArray<{ ordinal: number; name: string }>
  /** 行过滤：rowOffset 为本批次相对行号；返回 false 的行不进入 Arrow Table */
  rowFilter?: (rowOffset: number) => boolean
}

export interface ArrowColumnInfo {
  ordinal: number
  name: string
  type: ArrowFieldType
}

function unsupportedRawUtf8(): Error & { code: string } {
  const error = new Error(
    'Arrow Utf8 直构（B2）尚未实现：当前 Adapter 不接受未物化 Utf8 列；请使用默认 materialize 模式',
  ) as Error & { code: string }
  error.code = 'xrb1-arrow.unmaterialized-utf8'
  return error
}

function isCellNull(column: Xrb1ColumnBuffer, row: number): boolean {
  if (column.type === 'null') return true
  if (column.type === 'utf8') {
    if (column.values === null) throw unsupportedRawUtf8()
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
    if (column.values === null) throw unsupportedRawUtf8()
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

function buildVector(
  column: Xrb1ColumnBuffer,
  mode: MixedArrowMode,
  keptRows: number[] | null,
): { vector: arrow.Vector; type: ArrowFieldType } {
  const sourceRow = (row: number): number => (keptRows ? keptRows[row]! : row)
  const n = keptRows ? keptRows.length : column.rowCount
  if (column.type === 'null') {
    return { vector: makeNullVector(n), type: 'null' }
  }
  if (column.type === 'utf8' && column.values === null) throw unsupportedRawUtf8()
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
  batch: Xrb1ColumnarBatch,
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
  const entries: Array<{ column: Xrb1ColumnBuffer; schema: Xrb1SchemaColumn | undefined; forcedName?: string }> =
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
    const { vector, type } = buildVector(column, mode, keptRows)
    vectors[name] = vector
    columns.push({ ordinal: column.ordinal, name, type })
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
  batch: Xrb1ColumnarBatch,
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
