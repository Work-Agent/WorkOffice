// ─── XRB1 v1 独立参考 Encoder（测试夹具；不复用 Decoder 的实现）──────────
//
// 只用于协议单测 / 对拍夹具；不进入插件产物。规范见
// docs/xlsx/xlsx-export-relation-design.md §5。
// 故意与 src/engine/analysis/xrb1.ts 分开实现，避免 Decoder 与 Encoder
// 共享同一个错误假设。

export const HEADER_BYTES = 64
export const COLUMN_ENTRY_BYTES = 96
export const SIDE_HEADER_BYTES = 16
export const SIDE_RECORD_BYTES = 16

export const TYPE_CODE = {
  null: 0,
  float64: 1,
  int64: 2,
  bool: 3,
  utf8: 4,
  mixed: 5,
}

export const SIDE_KIND_CODE = {
  formula: 1,
  error: 2,
  'type-mismatch': 3,
}

export const FORMULA_FLAG = {
  auxIsFormulaText: 1,
  cachedValueExists: 2,
  cachedValueExported: 4,
}

const encoder = new TextEncoder()

function align8(value) {
  return (value + 7) & ~7
}

function u32(value) {
  return value >>> 0
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError('toBytes 需要 ArrayBuffer/ArrayBufferView')
}

/** 独立实现 §5.4 的 schemaHash（与 Decoder 实现做交叉校验）。 */
export function schemaHashOf(columns) {
  const ordered = [...columns].sort((a, b) => a.ordinal - b.ordinal)
  let hash = 0x811c9dc5 >>> 0
  const feed = (byte) => {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  }
  for (let i = 0; i < ordered.length; i += 1) {
    const column = ordered[i]
    if (column.ordinal !== i) throw new Error(`column ordinal 不连续：${column.ordinal}`)
    const nameBytes = encoder.encode(column.name ?? '')
    const head = new Uint8Array(14)
    const view = new DataView(head.buffer)
    view.setUint32(0, u32(column.ordinal), true)
    view.setUint32(4, u32(column.sourceColumn), true)
    head[8] = TYPE_CODE[column.type]
    head[9] = column.system === 'styleIndex' ? 1 : 0
    view.setUint32(10, nameBytes.length, true)
    for (const byte of head) feed(byte)
    for (const byte of nameBytes) feed(byte)
  }
  return hash >>> 0
}

function buildValidity(nulls, rowCount) {
  if (!nulls || nulls.every((value) => value === false)) return null
  if (nulls.length !== rowCount) throw new Error('nulls 长度与 rowCount 不一致')
  const bitmap = new Uint8Array(Math.ceil(rowCount / 8))
  for (let row = 0; row < rowCount; row += 1) {
    if (!nulls[row]) bitmap[row >> 3] |= 1 << (row & 7)
  }
  return bitmap
}

function encodeFloat64(values) {
  const out = new Uint8Array(values.length * 8)
  const view = new DataView(out.buffer)
  for (let i = 0; i < values.length; i += 1) view.setFloat64(i * 8, values[i], true)
  return out
}

function encodeInt64(values) {
  const out = new Uint8Array(values.length * 8)
  const view = new DataView(out.buffer)
  for (let i = 0; i < values.length; i += 1) view.setBigInt64(i * 8, BigInt(values[i]), true)
  return out
}

function encodeBoolBitmap(values) {
  const out = new Uint8Array(Math.ceil(values.length / 8))
  for (let i = 0; i < values.length; i += 1) {
    if (values[i]) out[i >> 3] |= 1 << (i & 7)
  }
  return out
}

function encodeUtf8(values) {
  const offsets = new Uint8Array((values.length + 1) * 4)
  const offsetsView = new DataView(offsets.buffer)
  const chunks = []
  let total = 0
  for (let i = 0; i < values.length; i += 1) {
    offsetsView.setUint32(i * 4, total, true)
    const text = values[i]
    if (text === null || text === undefined) continue
    if (typeof text !== 'string') throw new Error('utf8 列只接受 string|null')
    const bytes = encoder.encode(text)
    chunks.push(bytes)
    total += bytes.length
  }
  offsetsView.setUint32(values.length * 4, total, true)
  const strings = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    strings.set(chunk, offset)
    offset += chunk.length
  }
  return { offsets, strings }
}

function encodeMixed(kinds, values) {
  if (kinds.length !== values.length) throw new Error('mixed kinds/values 长度不一致')
  const n = values.length
  const kindBytes = new Uint8Array(n)
  const slots = new Uint8Array(n * 8)
  const slotsView = new DataView(slots.buffer)
  const boolBitmap = new Uint8Array(Math.ceil(n / 8))
  const stringsForOffsets = new Array(n).fill(null)
  for (let i = 0; i < n; i += 1) {
    const kind = kinds[i]
    kindBytes[i] = kind
    const value = values[i]
    if (kind === 0) {
      /* null */
    } else if (kind === 1) {
      slotsView.setFloat64(i * 8, value, true)
    } else if (kind === 2) {
      slotsView.setBigInt64(i * 8, BigInt(value), true)
    } else if (kind === 3) {
      if (value) boolBitmap[i >> 3] |= 1 << (i & 7)
    } else if (kind === 4) {
      if (typeof value !== 'string') throw new Error('mixed utf8 值必须是 string')
      stringsForOffsets[i] = value
    } else if (kind === 5) {
      /* error：值留给 side table */
    } else {
      throw new Error(`mixed kind 非法：${kind}`)
    }
  }
  const { offsets, strings } = encodeUtf8(stringsForOffsets)
  return { kindBytes, slots, boolBitmap, offsets, strings }
}

/**
 * 编码一帧 XRB1。
 *
 * columns: [{
 *   sourceColumn, name, type: 'null'|'float64'|'int64'|'bool'|'utf8'|'mixed',
 *   system?: 'styleIndex',
 *   values: [],          // non-mixed 列；null 表示空
 *   kinds?: [],          // mixed 列必填；0..5
 *   rowCount?: number,
 * }]
 * sideRecords: [{ kind: 'formula'|'error'|'type-mismatch', flags?, columnOrdinal,
 *                 rowOffset, aux?, auxOffset? }]（aux 字符串或已编码字节）
 */
export function encodeXrb1Frame(spec) {
  const status =
    spec.status === 'error' ? 1 : spec.status === 'cancelled' ? 2 : spec.status === 1 ? 1 : spec.status === 2 ? 2 : 0
  const sequence = u32(spec.sequence ?? 0)
  const rowOffset = u32(spec.rowOffset ?? 0)
  const lastFlag = spec.last === true || (spec.status !== 'ok' && status !== 0)

  if (status !== 0) {
    const payloadText = JSON.stringify(
      spec.error ?? { code: status === 1 ? 'export.error' : 'export.cancelled', message: 'test' },
    )
    const payload = encoder.encode(payloadText)
    const dataOffset = HEADER_BYTES
    const total = dataOffset + payload.length
    const frame = new Uint8Array(total)
    const view = new DataView(frame.buffer)
    frame.set([0x58, 0x52, 0x42, 0x31], 0)
    view.setUint16(4, 1, true)
    view.setUint16(6, lastFlag ? 1 : 0, true)
    view.setUint32(8, status, true)
    view.setUint32(12, total, true)
    view.setUint32(16, HEADER_BYTES, true)
    view.setUint32(20, sequence, true)
    view.setUint32(24, rowOffset, true)
    view.setUint32(28, 0, true)
    view.setUint32(32, 0, true)
    view.setUint32(36, 0, true)
    view.setUint32(40, dataOffset, true)
    view.setUint32(44, payload.length, true)
    view.setUint32(48, 0, true)
    view.setUint32(52, 0, true)
    view.setUint32(56, u32(spec.schemaHash ?? 0), true)
    view.setUint32(60, 0, true)
    frame.set(payload, dataOffset)
    if (spec.maxBytes !== undefined && total > spec.maxBytes)
      throw Object.assign(new Error('frame exceeds maxBytes'), { code: 'xrb1.max-bytes-exceeded' })
    return frame
  }

  const columns = spec.columns ?? []
  const rowCount =
    spec.rowCount ??
    (columns.length > 0
      ? Number(columns[0].type === 'null' ? columns[0].values.length : columns[0].values.length)
      : 0)
  const descriptorColumns = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
    ...(column.system ? { system: column.system } : {}),
  }))
  const schemaHash = spec.schemaHash ?? schemaHashOf(descriptorColumns)

  const sideRecords = spec.sideRecords ?? []
  const sideAuxChunks = []
  let sideAuxTotal = 0
  const encodedSide = sideRecords.map((record) => {
    const kind = SIDE_KIND_CODE[record.kind] ?? record.kind
    const flags = record.flags ?? 0
    let auxOffset = record.auxOffset ?? sideAuxTotal
    let auxLen = record.auxLen ?? 0
    let chunk = null
    if (record.aux !== undefined && record.aux !== null) {
      chunk = typeof record.aux === 'string' ? encoder.encode(record.aux) : toBytes(record.aux)
      auxOffset = sideAuxTotal
      auxLen = chunk.length
      sideAuxChunks.push(chunk)
      sideAuxTotal += chunk.length
    }
    return { kind, flags, columnOrdinal: record.columnOrdinal, rowOffset: record.rowOffset, auxOffset, auxLen }
  })

  const dirStart = HEADER_BYTES
  const dirEnd = dirStart + columns.length * COLUMN_ENTRY_BYTES
  const dataStart = align8(dirEnd)
  const bufferChunks = []
  let cursor = dataStart
  const allocate = (chunk) => {
    if (!chunk || chunk.length === 0) return { offset: 0, bytes: 0 }
    const offset = cursor
    bufferChunks.push({ offset, chunk })
    cursor += chunk.length
    cursor = align8(cursor)
    return { offset, bytes: chunk.length }
  }
  const columnPlans = []
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index]
    const rowCountForColumn = column.rowCount ?? rowCount
    if (rowCountForColumn !== rowCount)
      throw new Error(`列 ${index} rowCount 不一致`)
    const values = column.values ?? new Array(rowCount).fill(null)
    const nulls = values.map((value) => value === null || value === undefined)
    let validity = null
    let validityEntry = { offset: 0, bytes: 0 }
    let colFlags = 0
    if (column.system === 'styleIndex') colFlags |= 4
    if (column.type !== 'mixed' && column.type !== 'null' && nulls.some(Boolean)) {
      validity = buildValidity(nulls, rowCount)
      validityEntry = allocate(validity)
      colFlags |= 1 | 2
    } else if (column.type === 'null') {
      colFlags |= 2
    }
    if (column.type === 'mixed' && column.kinds?.some((k) => k === 0 || k === 5)) colFlags |= 2

    const buffers = []
    if (column.type === 'null') {
      buffers.push(null, null, null, null, null)
    } else if (column.type === 'float64') {
      const clean = values.map((v) => (v === null || v === undefined ? 0 : Number(v)))
      buffers.push(allocate(encodeFloat64(clean)))
    } else if (column.type === 'int64') {
      const clean = values.map((v) => (v === null || v === undefined ? 0n : BigInt(v)))
      buffers.push(allocate(encodeInt64(clean)))
    } else if (column.type === 'bool') {
      const clean = values.map((v) => (v === null || v === undefined ? false : Boolean(v)))
      buffers.push(allocate(encodeBoolBitmap(clean)))
    } else if (column.type === 'utf8') {
      const { offsets, strings } = encodeUtf8(
        values.map((v) => (v === null || v === undefined ? null : v)),
      )
      buffers.push(allocate(offsets), allocate(strings))
    } else if (column.type === 'mixed') {
      if (!column.kinds) throw new Error(`Mixed 列 ${index} 缺少 kinds`)
      const encoded = encodeMixed(column.kinds, values)
      buffers.push(
        allocate(encoded.kindBytes),
        allocate(encoded.slots),
        allocate(encoded.boolBitmap),
        allocate(encoded.offsets),
        allocate(encoded.strings),
      )
    } else {
      throw new Error(`未知列类型：${column.type}`)
    }
    while (buffers.length < 8) buffers.push(null)
    columnPlans.push({ column, colFlags, validityEntry, buffers })
  }
  const dataEnd = cursor

  // Side table
  let sideOffset = 0
  let sideBytes = 0
  let sideChunk = null
  if (sideRecords.length > 0) {
    sideOffset = align8(dataEnd)
    const auxStartInSide = SIDE_HEADER_BYTES + encodedSide.length * SIDE_RECORD_BYTES
    sideBytes = auxStartInSide + sideAuxTotal
    sideChunk = new Uint8Array(sideBytes)
    const sv = new DataView(sideChunk.buffer)
    sv.setUint16(0, 1, true)
    sv.setUint16(2, 0, true)
    sv.setUint32(4, encodedSide.length, true)
    sv.setUint32(8, sideAuxTotal, true)
    sv.setUint32(12, 0, true)
    for (let i = 0; i < encodedSide.length; i += 1) {
      const record = encodedSide[i]
      const base = SIDE_HEADER_BYTES + i * SIDE_RECORD_BYTES
      sideChunk[base] = record.kind
      sideChunk[base + 1] = record.flags
      sv.setUint16(base + 2, record.columnOrdinal, true)
      sv.setUint32(base + 4, record.rowOffset, true)
      sv.setUint32(base + 8, record.auxOffset, true)
      sv.setUint32(base + 12, record.auxLen, true)
    }
    let auxCursor = auxStartInSide
    for (const chunk of sideAuxChunks) {
      sideChunk.set(chunk, auxCursor)
      auxCursor += chunk.length
    }
  }

  const frameBytes = sideOffset > 0 ? sideOffset + sideBytes : dataEnd
  const frame = new Uint8Array(frameBytes)
  const view = new DataView(frame.buffer)
  frame.set([0x58, 0x52, 0x42, 0x31], 0)
  view.setUint16(4, 1, true)
  view.setUint16(6, lastFlag ? 1 : 0, true)
  view.setUint32(8, 0, true)
  view.setUint32(12, frameBytes, true)
  view.setUint32(16, HEADER_BYTES, true)
  view.setUint32(20, sequence, true)
  view.setUint32(24, rowOffset, true)
  view.setUint32(28, rowCount, true)
  view.setUint32(32, columns.length, true)
  view.setUint32(36, dirStart, true)
  view.setUint32(40, dataStart, true)
  view.setUint32(44, dataEnd - dataStart, true)
  view.setUint32(48, sideOffset, true)
  view.setUint32(52, sideBytes, true)
  view.setUint32(56, schemaHash, true)
  view.setUint32(60, 0, true)

  for (let index = 0; index < columnPlans.length; index += 1) {
    const plan = columnPlans[index]
    const base = dirStart + index * COLUMN_ENTRY_BYTES
    view.setUint32(base, index, true)
    frame[base + 4] = TYPE_CODE[plan.column.type]
    frame[base + 5] = plan.colFlags
    view.setUint32(base + 8, rowCount, true)
    view.setUint32(base + 16, plan.validityEntry.offset, true)
    view.setUint32(base + 20, plan.validityEntry.bytes, true)
    for (let k = 0; k < 8; k += 1) {
      const entry = plan.buffers[k] ?? { offset: 0, bytes: 0 }
      view.setUint32(base + 24 + k * 4, entry.offset, true)
      view.setUint32(base + 56 + k * 4, entry.bytes, true)
    }
  }
  for (const { offset, chunk } of bufferChunks) frame.set(chunk, offset)
  if (sideChunk) frame.set(sideChunk, sideOffset)
  if (spec.maxBytes !== undefined && frameBytes > spec.maxBytes)
    throw Object.assign(new Error('frame exceeds maxBytes'), { code: 'xrb1.max-bytes-exceeded' })
  return frame
}
