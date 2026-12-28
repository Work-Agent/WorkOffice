// Benchmark-only Arrow materialization prototypes for T1.
// 仅用于实验/测试，不进入生产构建；生产路径（xrb1-arrow.ts）保持不变。
//
// 目标：
//   1. Numeric / Null / Bool 直接从 ColumnarBatch typed buffers 构造 Arrow Vector；
//   2. Utf8 / LargeUtf8 直接从 XRB1 原始 offsets/data 构造 Arrow Vector，绕过 JS String；
//   3. 验证底层 ArrayBuffer 是否共享，而不是只看 API 是否接受 TypedArray；
//   4. 区分“合并已有 RecordBatch/Table（零拷贝）”与“从 ColumnarBatch 重建大表”。

import * as arrow from 'apache-arrow'

const MIXED_NULL = 0
const MIXED_FLOAT64 = 1
const MIXED_INT64 = 2
const MIXED_BOOL = 3
const MIXED_UTF8 = 4
const MIXED_ERROR = 5

const TYPE_CODE_NAME = new Map([
  [0, 'null'],
  [1, 'float64'],
  [2, 'int64'],
  [3, 'bool'],
  [4, 'utf8'],
  [5, 'mixed'],
])

function computeNullCount(validity, rowCount) {
  if (!validity || validity.byteLength === 0) return 0
  let nulls = 0
  for (let row = 0; row < rowCount; row += 1) {
    if (((validity[row >> 3] >>> (row & 7)) & 1) === 0) nulls += 1
  }
  return nulls
}

function bitIsSet(bitmap, row) {
  if (!bitmap) return true
  return ((bitmap[row >> 3] >>> (row & 7)) & 1) === 1
}

function isCellNull(column, row) {
  if (column.type === 'null') return true
  if (column.type === 'utf8') return column.values[row] === null
  if (column.type === 'mixed') {
    const kind = column.kinds[row]
    return kind === MIXED_NULL || kind === MIXED_ERROR
  }
  if (!column.validity) return false
  return bitIsSet(column.validity, row) === false
}

function inferMixedType(column) {
  let numbers = 0
  let ints = 0
  let bools = 0
  let strings = 0
  let nonNull = 0
  for (let row = 0; row < column.rowCount; row += 1) {
    const kind = column.kinds[row]
    if (kind === MIXED_NULL || kind === MIXED_ERROR) continue
    nonNull += 1
    if (kind === MIXED_FLOAT64) numbers += 1
    else if (kind === MIXED_INT64) ints += 1
    else if (kind === MIXED_BOOL) bools += 1
    else if (kind === MIXED_UTF8) strings += 1
  }
  if (nonNull === 0) return 'null'
  if (numbers === nonNull) return 'float64'
  if (ints === nonNull) return 'int64'
  if (bools === nonNull) return 'bool'
  if (strings === nonNull) return 'utf8'
  return 'utf8'
}

function resolveEntries(batch, options) {
  const selected = options.select ?? null
  const entries = selected
    ? selected.map((entry) => {
        const column = batch.columns.find((candidate) => candidate.ordinal === entry.ordinal)
        if (!column)
          throw Object.assign(new Error(`batch 缺少列 ordinal=${entry.ordinal}`), {
            code: 'xrb1-arrow.missing-column',
          })
        return {
          column,
          schema: options.columns?.[entry.ordinal],
          forcedName: entry.name,
        }
      })
    : batch.columns.map((column) => ({
        column,
        schema: options.columns?.[column.ordinal],
        forcedName: undefined,
      }))
  const usedNames = new Set()
  return entries.map((entry) => {
    let name =
      entry.forcedName ??
      options.columnName?.(entry.column, entry.schema) ??
      entry.schema?.name ??
      `c${entry.column.ordinal}`
    if (usedNames.has(name)) name = `${name}_${entry.column.ordinal}`
    usedNames.add(name)
    return { ...entry, name }
  })
}

function keepRowsOf(batch, rowFilter) {
  if (!rowFilter) return null
  const kept = []
  for (let row = 0; row < batch.rowCount; row += 1) {
    if (rowFilter(row)) kept.push(row)
  }
  return kept
}

function isIdentityKept(keptRows, rowCount) {
  if (!keptRows) return true
  if (keptRows.length !== rowCount) return false
  for (let i = 0; i < rowCount; i += 1) {
    if (keptRows[i] !== i) return false
  }
  return true
}

function makeNullVector(n) {
  const data = arrow.makeData({ type: new arrow.Null(), length: n })
  return new arrow.Vector([data])
}

function makeTypedVectorFromDecoded(column, keptRows) {
  const n = keptRows ? keptRows.length : column.rowCount
  const filtered = keptRows !== null && !isIdentityKept(keptRows, column.rowCount)
  const sourceValidity = column.validity ?? null
  const sourceNullCount = computeNullCount(sourceValidity, column.rowCount)
  if (column.type === 'float64') {
    let values
    if (!filtered) {
      values = column.values
    } else {
      values = new Float64Array(n)
      for (let i = 0; i < n; i += 1) values[i] = column.values[keptRows[i]]
    }
    let nullBitmap
    let nullCount = sourceNullCount
    if (filtered) {
      if (sourceNullCount > 0 && sourceValidity) {
        const bitmap = new Uint8Array(Math.ceil(n / 8))
        nullCount = 0
        for (let i = 0; i < n; i += 1) {
          if (bitIsSet(sourceValidity, keptRows[i])) bitmap[i >> 3] |= 1 << (i & 7)
          else nullCount += 1
        }
        nullBitmap = nullCount > 0 ? bitmap : undefined
      } else {
        nullCount = 0
      }
    } else {
      nullBitmap = nullCount > 0 ? sourceValidity : undefined
    }
    const data = arrow.makeData({
      type: new arrow.Float64(),
      data: values,
      nullBitmap,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: {
        type: 'float64',
        direct: true,
        valuesShared: !filtered && data.values.buffer === column.values.buffer,
        validityShared: !filtered && nullCount > 0 && data.nullBitmap?.buffer === sourceValidity?.buffer,
        copied: filtered,
        nullBitmapOmitted: nullCount === 0,
      },
    }
  }
  if (column.type === 'int64') {
    let values
    if (!filtered) {
      values = column.values
    } else {
      values = new BigInt64Array(n)
      for (let i = 0; i < n; i += 1) values[i] = column.values[keptRows[i]]
    }
    let nullBitmap
    let nullCount = sourceNullCount
    if (filtered) {
      if (sourceNullCount > 0 && sourceValidity) {
        const bitmap = new Uint8Array(Math.ceil(n / 8))
        nullCount = 0
        for (let i = 0; i < n; i += 1) {
          if (bitIsSet(sourceValidity, keptRows[i])) bitmap[i >> 3] |= 1 << (i & 7)
          else nullCount += 1
        }
        nullBitmap = nullCount > 0 ? bitmap : undefined
      } else {
        nullCount = 0
      }
    } else {
      nullBitmap = nullCount > 0 ? sourceValidity : undefined
    }
    const data = arrow.makeData({
      type: new arrow.Int64(),
      data: values,
      nullBitmap,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: {
        type: 'int64',
        direct: true,
        valuesShared: !filtered && data.values.buffer === column.values.buffer,
        validityShared: !filtered && nullCount > 0 && data.nullBitmap?.buffer === sourceValidity?.buffer,
        copied: filtered,
        nullBitmapOmitted: nullCount === 0,
      },
    }
  }
  // decoded bool：XRB1 Decoder 当前把 bitmap 展开为 Uint8Array(0/1)，直构时需要重新 pack。
  const packed = new Uint8Array(Math.ceil(n / 8))
  let nullCount = 0
  if (!filtered) {
    for (let row = 0; row < column.rowCount; row += 1) {
      if (column.values[row] === 1) packed[row >> 3] |= 1 << (row & 7)
    }
    nullCount = sourceNullCount
  } else {
    for (let i = 0; i < n; i += 1) {
      const row = keptRows[i]
      if (isCellNull(column, row)) nullCount += 1
      else if (column.values[row] === 1) packed[i >> 3] |= 1 << (i & 7)
    }
  }
  let nullBitmap
  if (nullCount > 0) {
    if (!filtered && sourceValidity) {
      nullBitmap = sourceValidity
    } else {
      const bitmap = new Uint8Array(Math.ceil(n / 8))
      for (let i = 0; i < n; i += 1) {
        const row = filtered ? keptRows[i] : i
        if (!isCellNull(column, row)) bitmap[i >> 3] |= 1 << (i & 7)
      }
      nullBitmap = bitmap
    }
  }
  const data = arrow.makeData({
    type: new arrow.Bool(),
    data: packed,
    nullBitmap,
    length: n,
    nullCount,
  })
  return {
    vector: new arrow.Vector([data]),
    info: {
      type: 'bool',
      direct: true,
      valuesShared: filtered ? false : data.values.buffer === column.values.buffer,
      validityShared: !filtered && nullCount > 0 && data.nullBitmap?.buffer === sourceValidity?.buffer,
      copied: true,
      nullBitmapOmitted: nullCount === 0,
    },
  }
}

function makeMixedDirectVector(column, keptRows, targetType) {
  const n = keptRows ? keptRows.length : column.rowCount
  const filtered = keptRows !== null && !isIdentityKept(keptRows, column.rowCount)
  const rowAt = (i) => (filtered ? keptRows[i] : i)
  if (targetType === 'null') {
    return {
      vector: makeNullVector(n),
      info: { type: 'null', direct: true, valuesShared: false, validityShared: false, copied: false },
    }
  }
  let hasNull = false
  for (let i = 0; i < n; i += 1) {
    if (isCellNull(column, rowAt(i))) {
      hasNull = true
      break
    }
  }
  let nullCount = 0
  let bitmap
  if (hasNull) {
    bitmap = new Uint8Array(Math.ceil(n / 8))
    for (let i = 0; i < n; i += 1) {
      if (!isCellNull(column, rowAt(i))) bitmap[i >> 3] |= 1 << (i & 7)
      else nullCount += 1
    }
  }
  if (targetType === 'float64') {
    const values = new Float64Array(n)
    for (let i = 0; i < n; i += 1) {
      const row = rowAt(i)
      if (isCellNull(column, row)) continue
      const value = column.values[row]
      values[i] = typeof value === 'bigint' ? Number(value) : Number(value)
    }
    const data = arrow.makeData({
      type: new arrow.Float64(),
      data: values,
      nullBitmap: nullCount > 0 ? bitmap : undefined,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: { type: 'float64', direct: true, valuesShared: false, validityShared: false, copied: true },
    }
  }
  if (targetType === 'int64') {
    const values = new BigInt64Array(n)
    for (let i = 0; i < n; i += 1) {
      const row = rowAt(i)
      if (isCellNull(column, row)) continue
      const value = column.values[row]
      if (typeof value === 'bigint') values[i] = value
      else if (typeof value === 'number' && Number.isInteger(value)) values[i] = BigInt(value)
      else values[i] = BigInt(Math.trunc(Number(value)))
    }
    const data = arrow.makeData({
      type: new arrow.Int64(),
      data: values,
      nullBitmap: nullCount > 0 ? bitmap : undefined,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: { type: 'int64', direct: true, valuesShared: false, validityShared: false, copied: true },
    }
  }
  // bool
  const packed = new Uint8Array(Math.ceil(n / 8))
  for (let i = 0; i < n; i += 1) {
    const row = rowAt(i)
    if (isCellNull(column, row)) continue
    if (Boolean(column.values[row])) packed[i >> 3] |= 1 << (i & 7)
  }
  const data = arrow.makeData({
    type: new arrow.Bool(),
    data: packed,
    nullBitmap: nullCount > 0 ? bitmap : undefined,
    length: n,
    nullCount,
  })
  return {
    vector: new arrow.Vector([data]),
    info: { type: 'bool', direct: true, valuesShared: false, validityShared: false, copied: true },
  }
}

function fallbackProductionVector(prod, batch, column, name, options, rowFilter) {
  const productionOptions = {
    ...(options.columns ? { columns: options.columns } : {}),
    ...(options.mixedMode ? { mixedMode: options.mixedMode } : {}),
    ...(options.columnName ? { columnName: options.columnName } : {}),
    select: [{ ordinal: column.ordinal, name }],
    ...(rowFilter ? { rowFilter } : {}),
  }
  const built = prod.columnarBatchToArrowTable(batch, productionOptions)
  return {
    vector: built.table.getChildAt(0),
    info: {
      type: built.columns[0].type,
      direct: false,
      valuesShared: false,
      validityShared: false,
      copied: true,
      fallback: true,
    },
  }
}

// ─── XRB1 原始帧只读解析（benchmark-only；用于 raw Utf8/Bool 直构）────────

function normalizeBytes(input) {
  if (input instanceof Uint8Array) return input
  if (ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  throw new TypeError('frame 需为 ArrayBuffer/ArrayBufferView')
}

function readU32(view, offset, label) {
  if (offset < 0 || offset + 4 > view.byteLength) throw new Error(`${label} 越界`)
  return view.getUint32(offset, true)
}

export function parseRawXrb1Frame(input) {
  const bytes = normalizeBytes(input)
  if (bytes.byteLength < 64) throw new Error('frame 过短')
  if (bytes[0] !== 0x58 || bytes[1] !== 0x52 || bytes[2] !== 0x42 || bytes[3] !== 0x31)
    throw new Error('frame magic 非 XRB1')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint16(4, true)
  if (version !== 1) throw new Error(`XRB1 version=${version}`)
  const status = readU32(view, 8, 'status')
  if (status !== 0) throw new Error('仅支持 status=ok 的帧')
  const frameBytes = readU32(view, 12, 'frameBytes')
  if (frameBytes !== bytes.byteLength) throw new Error('frameBytes 不一致')
  const headerBytes = readU32(view, 16, 'headerBytes')
  if (headerBytes !== 64) throw new Error('headerBytes 非 64')
  const rowCount = readU32(view, 28, 'rowCount')
  const columnCount = readU32(view, 32, 'columnCount')
  const columnDirOffset = readU32(view, 36, 'columnDirOffset')
  const dataOffset = readU32(view, 40, 'dataOffset')
  const dataBytes = readU32(view, 44, 'dataBytes')
  if (columnDirOffset !== 64) throw new Error('columnDirOffset 非 64')
  const dirEnd = columnDirOffset + columnCount * 96
  if (dirEnd > frameBytes) throw new Error('column directory 越界')
  if ((dataOffset & 7) !== 0) throw new Error('dataOffset 未按 8 字节对齐')
  const dataEnd = dataOffset + dataBytes
  if (dataOffset < dirEnd || dataEnd > frameBytes) throw new Error('data 区越界')
  const sliceView = (offset, length, label) => {
    if (length === 0) {
      if (offset !== 0) throw new Error(`${label} 空缓冲区 offset!=0`)
      return new Uint8Array(0)
    }
    if ((offset & 7) !== 0) throw new Error(`${label} offset 未按 8 对齐`)
    if (offset < dataOffset || offset + length > dataEnd) throw new Error(`${label} 越界`)
    return bytes.subarray(offset, offset + length)
  }
  const typedInt32View = (offset, length) => {
    if (length === 0) return new Int32Array(0)
    if (offset < dataOffset || offset + length * 4 > dataEnd) throw new Error('offset 越界')
    const abs = bytes.byteOffset + offset
    if (abs % 4 === 0) return new Int32Array(bytes.buffer, abs, length)
    const copy = bytes.slice(offset, offset + length * 4)
    return new Int32Array(copy.buffer, 0, length)
  }
  const columns = []
  for (let index = 0; index < columnCount; index += 1) {
    const base = columnDirOffset + index * 96
    const ordinal = readU32(view, base, 'ordinal')
    if (ordinal !== index) throw new Error(`ordinal=${ordinal} != ${index}`)
    const typeName = TYPE_CODE_NAME.get(bytes[base + 4])
    if (!typeName) throw new Error(`未知类型码 ${bytes[base + 4]}`)
    const colFlags = bytes[base + 5]
    const colRowCount = readU32(view, base + 8, 'column.rowCount')
    if (colRowCount !== rowCount) throw new Error('列 rowCount 不一致')
    const hasValidity = (colFlags & 1) !== 0
    const validityOffset = readU32(view, base + 16, 'validityOffset')
    const validityBytes = readU32(view, base + 20, 'validityBytes')
    let validity = null
    if (hasValidity) {
      if (validityBytes !== Math.ceil(rowCount / 8)) throw new Error('validityBytes 非法')
      validity = sliceView(validityOffset, validityBytes, `列 ${index} validity`)
    } else if (validityOffset !== 0 || validityBytes !== 0) {
      throw new Error('未声明 validity 但 offset/bytes 非 0')
    }
    const buffers = []
    for (let k = 0; k < 8; k += 1) {
      const offset = readU32(view, base + 24 + k * 4, `bufOffset[${k}]`)
      const length = readU32(view, base + 56 + k * 4, `bufBytes[${k}]`)
      buffers.push({ offset, bytes: length, length, view: sliceView(offset, length, `列 ${index} buf${k}`) })
    }
    const col = {
      ordinal,
      bytes,
      type: typeName,
      colFlags,
      hasValidity,
      validity,
      validityOffset,
      validityBytes,
      nullCount: computeNullCount(validity, rowCount),
      buffers,
    }
    if (typeName === 'utf8') {
      const offsetsOffset = buffers[0].offset
      const offsetsBytes = buffers[0].bytes
      if (offsetsBytes !== (rowCount + 1) * 4) throw new Error('utf8 offsets 长度非法')
      const dataBuf = buffers[1]
      let previous = 0
      let maxOffset = 0
      for (let i = 0; i <= rowCount; i += 1) {
        const value = readU32(view, offsetsOffset + i * 4, 'utf8 offset')
        if (i === 0 && value !== 0) throw new Error('utf8 offsets[0] 非 0')
        if (value < previous) throw new Error('utf8 offsets 非单调')
        previous = value
        if (value > maxOffset) maxOffset = value
      }
      if (previous !== dataBuf.bytes) throw new Error('utf8 offsets 末端与 data 长度不一致')
      col.utf8 = {
        offsetsOffset,
        offsetsBytes,
        dataOffset: dataBuf.offset,
        dataBytes: dataBuf.bytes,
        maxOffset,
        readOffset: (i) => readU32(view, offsetsOffset + i * 4, 'utf8 offset'),
        sharedInt32Offsets: () => typedInt32View(offsetsOffset, rowCount + 1),
        sharedData: () => dataBuf.view,
      }
    } else if (typeName === 'bool') {
      const expected = Math.ceil(rowCount / 8)
      if (buffers[0].bytes !== expected) throw new Error('bool bitmap 长度非法')
    }
    columns.push(col)
  }
  return {
    bytes,
    frameBytes,
    rowCount,
    columnCount,
    columns,
    view,
    isValidBit: (col, row) => bitIsSet(col.validity, row),
  }
}

function makeRawBoolVector(rawCol, rowCount, keptRows) {
  const filtered = keptRows !== null && !isIdentityKept(keptRows, rowCount)
  const n = keptRows ? keptRows.length : rowCount
  const validity = rawCol.validity
  const bitmap = rawCol.buffers[0].view
  if (!filtered) {
    const nullCount = rawCol.nullCount
    const nullBitmap = nullCount > 0 ? validity : undefined
    const data = arrow.makeData({
      type: new arrow.Bool(),
      data: bitmap,
      nullBitmap,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: {
        type: 'bool',
        direct: true,
        valuesShared: data.values.buffer === rawCol.buffers[0].view.buffer,
        validityShared: nullCount > 0 && data.nullBitmap?.buffer === validity?.buffer,
        copied: false,
        nullBitmapOmitted: nullCount === 0,
      },
    }
  }
  const packed = new Uint8Array(Math.ceil(n / 8))
  let nullCount = 0
  let nullBitmap
  if (rawCol.nullCount > 0 && validity) {
    nullBitmap = new Uint8Array(Math.ceil(n / 8))
    for (let i = 0; i < n; i += 1) {
      const row = keptRows[i]
      if (bitIsSet(validity, row)) {
        nullBitmap[i >> 3] |= 1 << (i & 7)
        if (bitIsSet(bitmap, row)) packed[i >> 3] |= 1 << (i & 7)
      } else {
        nullCount += 1
      }
    }
    if (nullCount === 0) nullBitmap = undefined
  } else {
    for (let i = 0; i < n; i += 1) {
      if (bitIsSet(bitmap, keptRows[i])) packed[i >> 3] |= 1 << (i & 7)
    }
  }
  const data = arrow.makeData({
    type: new arrow.Bool(),
    data: packed,
    nullBitmap,
    length: n,
    nullCount,
  })
  return {
    vector: new arrow.Vector([data]),
    info: { type: 'bool', direct: true, valuesShared: false, validityShared: false, copied: true },
  }
}

function makeRawUtf8Vector(rawCol, rowCount, keptRows, utf8Type = 'utf8') {
  const filtered = keptRows !== null && !isIdentityKept(keptRows, rowCount)
  const n = keptRows ? keptRows.length : rowCount
  const validity = rawCol.validity
  const useLarge = utf8Type === 'large' || (utf8Type === 'auto' && rawCol.utf8.maxOffset > 0x7fffffff)
  if (!filtered) {
    const nullCount = rawCol.nullCount
    const nullBitmap = nullCount > 0 ? validity : undefined
    let valueOffsets
    let offsetsShared = false
    if (!useLarge) {
      if (rawCol.utf8.maxOffset > 0x7fffffff) {
        throw new Error('offset 超过 Int32 上限；应使用 LargeUtf8')
      }
      valueOffsets = rawCol.utf8.sharedInt32Offsets()
      offsetsShared = valueOffsets.buffer === rawCol.bytes.buffer
    } else {
      valueOffsets = new BigInt64Array(rowCount + 1)
      for (let i = 0; i <= rowCount; i += 1) valueOffsets[i] = BigInt(rawCol.utf8.readOffset(i))
      offsetsShared = false
    }
    const dataBytes = rawCol.utf8.sharedData()
    const data = arrow.makeData({
      type: useLarge ? new arrow.LargeUtf8() : new arrow.Utf8(),
      valueOffsets,
      data: dataBytes,
      nullBitmap,
      length: n,
      nullCount,
    })
    return {
      vector: new arrow.Vector([data]),
      info: {
        type: useLarge ? 'large_utf8' : 'utf8',
        direct: true,
        valuesShared: data.values.buffer === rawCol.bytes.buffer,
        offsetsShared,
        validityShared: nullCount > 0 && data.nullBitmap?.buffer === validity?.buffer,
        copied: useLarge,
        nullBitmapOmitted: nullCount === 0,
        rawBufferByteOffset: data.valueOffsets.byteOffset,
      },
    }
  }
  let totalBytes = 0
  let nullCount = 0
  for (let i = 0; i < n; i += 1) {
    const row = keptRows[i]
    const start = rawCol.utf8.readOffset(row)
    const end = rawCol.utf8.readOffset(row + 1)
    totalBytes += end - start
    if (!bitIsSet(validity, row)) nullCount += 1
  }
  const offsets = useLarge ? new BigInt64Array(n + 1) : new Int32Array(n + 1)
  const data = new Uint8Array(totalBytes)
  let cursor = 0
  let nullBitmap
  if (nullCount > 0) nullBitmap = new Uint8Array(Math.ceil(n / 8))
  const rawBytes = rawCol.bytes
  for (let i = 0; i < n; i += 1) {
    const row = keptRows[i]
    offsets[i] = useLarge ? BigInt(cursor) : cursor
    const start = rawCol.utf8.readOffset(row)
    const end = rawCol.utf8.readOffset(row + 1)
    const length = end - start
    if (length > 0) {
      data.set(rawBytes.subarray(rawCol.utf8.dataOffset + start, rawCol.utf8.dataOffset + end), cursor)
      cursor += length
    }
    if (nullBitmap && bitIsSet(validity, row)) nullBitmap[i >> 3] |= 1 << (i & 7)
  }
  offsets[n] = useLarge ? BigInt(cursor) : cursor
  const dataObj = arrow.makeData({
    type: useLarge ? new arrow.LargeUtf8() : new arrow.Utf8(),
    valueOffsets: offsets,
    data,
    nullBitmap,
    length: n,
    nullCount,
  })
  return {
    vector: new arrow.Vector([dataObj]),
    info: {
      type: useLarge ? 'large_utf8' : 'utf8',
      direct: true,
      valuesShared: false,
      offsetsShared: false,
      validityShared: false,
      copied: true,
      nullBitmapOmitted: nullCount === 0,
    },
  }
}

function inspectTableSharing(table, columnMeta) {
  const details = columnMeta.map((meta) => ({
    ordinal: meta.ordinal,
    name: meta.name,
    type: meta.type,
    sourceType: meta.schemaType,
    direct: meta.info.direct,
    fallback: meta.info.fallback === true,
    valuesShared: meta.info.valuesShared === true,
    offsetsShared: meta.info.offsetsShared === true,
    validityShared: meta.info.validityShared === true,
    copied: meta.info.copied === true,
    nullBitmapOmitted: meta.info.nullBitmapOmitted === true,
  }))
  const numeric = details.filter(
    (d) => (d.sourceType === 'float64' || d.sourceType === 'int64') && d.direct,
  )
  const utf8 = details.filter((d) => d.sourceType === 'utf8' && d.direct)
  return {
    details,
    allNumericValuesShared: numeric.length > 0 && numeric.every((d) => d.valuesShared),
    allUtf8OffsetsShared: utf8.length > 0 && utf8.every((d) => d.offsetsShared),
    allUtf8DataShared: utf8.length > 0 && utf8.every((d) => d.direct && (d.type === 'utf8' ? d.valuesShared : false)),
    columnsWithCopiedBuffers: details.filter((d) => d.copied).map((d) => d.name),
    directColumnCount: details.filter((d) => d.direct).length,
    fallbackColumnCount: details.filter((d) => d.fallback).length,
    tableVectorCount: table.numCols,
  }
}

/**
 * T1 原型入口：
 *   mode:
 *     - baseline      : 生产 columnarBatchToArrowTable 基线
 *     - numericDirect : Float64/Int64/Bool/Null/Mixed纯型直构；Utf8/Mixed异质回退生产实现
 *     - utf8Direct    : Utf8 从 XRB1 offsets/data 直构（Int32 offsets）；其它列回退生产实现
 *     - utf8LargeDirect: Utf8 从 XRB1 offsets/data 直构 LargeUtf8（BigInt64 offsets 复制）；其它回退
 *     - directAll     : numericDirect + raw Utf8 + raw Bool；Mixed 异质仍回退生产实现
 *   rawFrame: parseRawXrb1Frame(frame) 的结果；缺省时由 frame 解析一次（计入调用耗时）。
 */
export function buildPrototypeTable(prod, batch, options = {}) {
  if (batch.status !== 'ok') {
    throw Object.assign(new Error(`不能把状态帧 ${batch.status} 转成 Arrow`), {
      code: 'xrb1-arrow.invalid-batch',
    })
  }
  const mode = options.mode ?? 'numericDirect'
  if (mode === 'baseline') {
    const productionOptions = {
      ...(options.columns ? { columns: options.columns } : {}),
      ...(options.mixedMode ? { mixedMode: options.mixedMode } : {}),
      ...(options.columnName ? { columnName: options.columnName } : {}),
      ...(options.select ? { select: options.select } : {}),
      ...(options.rowFilter ? { rowFilter: options.rowFilter } : {}),
    }
    const built = prod.columnarBatchToArrowTable(batch, productionOptions)
    return {
      table: built.table,
      columns: built.columns,
      rowCount: built.rowCount,
      meta: {
        mode,
        bufferSharing: {
          details: [],
          allNumericValuesShared: false,
          allUtf8OffsetsShared: false,
          allUtf8DataShared: false,
          columnsWithCopiedBuffers: [],
          directColumnCount: 0,
          fallbackColumnCount: built.columns.length,
          tableVectorCount: built.table.numCols,
        },
      },
    }
  }
  const rowFilter = options.rowFilter
  const keptRows = keepRowsOf(batch, rowFilter)
  const entries = resolveEntries(batch, options)
  const raw = options.rawFrame ?? (options.frame ? parseRawXrb1Frame(options.frame) : null)
  const rowCount = keptRows ? keptRows.length : batch.rowCount
  const vectors = {}
  const columns = []
  const meta = []
  for (const entry of entries) {
    const { column, name } = entry
    let built
    const isUtf8Mode = mode === 'utf8Direct' || mode === 'utf8LargeDirect' || mode === 'directAll'
    const isNumericMode = mode === 'numericDirect' || mode === 'directAll'
    if (mode === 'baseline') {
      built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
    } else if (column.type === 'null') {
      built = isNumericMode || isUtf8Mode
        ? {
            vector: makeNullVector(rowCount),
            info: { type: 'null', direct: true, valuesShared: false, validityShared: false, copied: false },
          }
        : fallbackProductionVector(prod, batch, column, name, options, rowFilter)
    } else if (column.type === 'float64' || column.type === 'int64' || column.type === 'bool') {
      if (isNumericMode) {
        if (column.type === 'bool' && mode === 'directAll' && raw) {
          const rawCol = raw.columns[column.ordinal]
          if (!rawCol || rawCol.type !== 'bool') throw new Error(`raw frame 缺少 bool 列 ${column.ordinal}`)
          built = makeRawBoolVector(rawCol, batch.rowCount, keptRows)
        } else {
          built = makeTypedVectorFromDecoded(column, keptRows)
        }
      } else {
        built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
      }
    } else if (column.type === 'utf8') {
      if (isUtf8Mode) {
        if (!raw) throw new Error('utf8Direct 需要 rawFrame 或 frame')
        const rawCol = raw.columns[column.ordinal]
        if (!rawCol || rawCol.type !== 'utf8') throw new Error(`raw frame 缺少 utf8 列 ${column.ordinal}`)
        const utf8Type = mode === 'utf8LargeDirect' ? 'large' : 'utf8'
        built = makeRawUtf8Vector(rawCol, batch.rowCount, keptRows, options.utf8Type ?? utf8Type)
      } else {
        built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
      }
    } else if (column.type === 'mixed') {
      if (isNumericMode) {
        const target = options.mixedMode === 'utf8' ? 'utf8' : inferMixedType(column)
        if (target === 'utf8') built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
        else built = makeMixedDirectVector(column, keptRows, target)
      } else {
        built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
      }
    } else {
      built = fallbackProductionVector(prod, batch, column, name, options, rowFilter)
    }
    vectors[name] = built.vector
    columns.push({
      ordinal: column.ordinal,
      name,
      type: built.info.type === 'large_utf8' ? 'utf8' : built.info.type,
    })
    meta.push({ ordinal: column.ordinal, name, type: built.info.type, info: built.info, schemaType: entry.schema?.type })
  }
  const table = new arrow.Table(vectors)
  return {
    table,
    columns,
    rowCount,
    meta: {
      mode,
      bufferSharing: inspectTableSharing(table, meta),
    },
  }
}

/** 合并已有 RecordBatch/Table：不重建 Vector，仅构造多 RecordBatch Table。 */
export function groupExistingTables(tables) {
  if (tables.length === 0) throw new Error('groupExistingTables: tables 为空')
  const schema = tables[0].schema
  const batches = []
  for (const table of tables) {
    for (const batch of table.batches) batches.push(batch)
  }
  const table = new arrow.Table(schema, batches)
  const sourceBuffers = new Set()
  for (const item of tables) {
    for (const data of item.data) {
      for (const buffer of data.buffers) {
        if (buffer && buffer.buffer) sourceBuffers.add(buffer.buffer)
      }
    }
  }
  const mergedBuffers = new Set()
  for (const data of table.data) {
    for (const buffer of data.buffers) {
      if (buffer && buffer.buffer) mergedBuffers.add(buffer.buffer)
    }
  }
  let shared = mergedBuffers.size > 0
  for (const buffer of mergedBuffers) if (!sourceBuffers.has(buffer)) shared = false
  return { table, batches: batches.length, sharedPayloadBuffers: shared }
}

/** 从多个 ColumnarBatch 重建成大 ColumnarBatch，再走生产 Arrow 构建（会复制）。 */
export function mergeColumnarBatches(batches) {
  if (batches.length === 0) throw new Error('mergeColumnarBatches: batches 为空')
  const first = batches[0]
  const totalRows = batches.reduce((sum, batch) => sum + batch.rowCount, 0)
  const columns = []
  for (const column of first.columns) {
    const ordinal = column.ordinal
    if (column.type === 'null') {
      columns.push({ ordinal, type: 'null', rowCount: totalRows, hasNulls: true, validity: null })
      continue
    }
    if (column.type === 'mixed') {
      const kinds = new Uint8Array(totalRows)
      const values = new Array(totalRows)
      let offset = 0
      let hasNulls = false
      for (const batch of batches) {
        const src = batch.columns.find((item) => item.ordinal === ordinal)
        kinds.set(src.kinds, offset)
        for (let i = 0; i < src.rowCount; i += 1) values[offset + i] = src.values[i]
        if (src.hasNulls) hasNulls = true
        offset += src.rowCount
      }
      columns.push({ ordinal, type: 'mixed', rowCount: totalRows, hasNulls, kinds, values, validity: null })
      continue
    }
    if (column.type === 'utf8') {
      const values = new Array(totalRows)
      let offset = 0
      let hasNulls = false
      for (const batch of batches) {
        const src = batch.columns.find((item) => item.ordinal === ordinal)
        if (src.hasNulls) hasNulls = true
        for (let i = 0; i < src.rowCount; i += 1) values[offset + i] = src.values[i]
        offset += src.rowCount
      }
      columns.push({ ordinal, type: 'utf8', rowCount: totalRows, hasNulls, values, validity: null })
      continue
    }
    const Ctor = column.values.constructor
    const values = column.type === 'bool' ? new Uint8Array(totalRows) : new Ctor(totalRows)
    let hasNulls = false
    for (const batch of batches) {
      const src = batch.columns.find((item) => item.ordinal === ordinal)
      if (src.hasNulls) hasNulls = true
    }
    const bitmap = hasNulls ? new Uint8Array(Math.ceil(totalRows / 8)) : null
    let offset = 0
    for (const batch of batches) {
      const src = batch.columns.find((item) => item.ordinal === ordinal)
      values.set(src.values, offset)
      if (bitmap) {
        for (let i = 0; i < src.rowCount; i += 1) {
          if (bitIsSet(src.validity, i)) bitmap[(offset + i) >> 3] |= 1 << ((offset + i) & 7)
        }
      }
      offset += src.rowCount
    }
    columns.push({
      ordinal,
      type: column.type,
      rowCount: totalRows,
      hasNulls,
      values,
      validity: bitmap,
    })
  }
  return {
    sequence: 0,
    rowOffset: first.rowOffset,
    sourceStartRow: first.sourceStartRow,
    rowCount: totalRows,
    done: true,
    status: 'ok',
    schemaHash: first.schemaHash,
    columns,
    sideRecords: [],
  }
}

export function inspectValueBuffers(table) {
  const out = []
  for (let index = 0; index < table.numCols; index += 1) {
    const field = table.schema.fields[index]
    const vector = table.getChildAt(index)
    const data = vector.data[0]
    out.push({
      name: field.name,
      type: field.type.toString(),
      rowCount: vector.length,
      dataChunks: vector.data.length,
      buffers: (data?.buffers ?? [])
        .filter(Boolean)
        .map((buffer) => ({
          byteLength: buffer.byteLength,
          byteOffset: buffer.byteOffset,
        })),
    })
  }
  return out
}

export { arrow, computeNullCount, bitIsSet }
