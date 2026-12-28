// Deterministic benchmark-only XRB1 fixtures for downstream (Arrow/DuckDB)
// experiments. 生成 XRB1 frames 后由生产 Decoder 解码为 ColumnarBatch，供
// T1/T2/T3 复用；不依赖 WASM、不修改生产代码、不提交二进制夹具。

import { encodeXrb1Frame } from '../../../tests/helpers/xrb1-encoder.mjs'

export const DATASET_NAMES = ['numeric', 'mixed', 'strings', 'types']

const REGIONS = ['华东', '华南', '华北', '西南', '华中', '东北', '西北']
const CHANNELS = ['直营', '经销商', '电商', '商超', '团购', '跨境', '代理', '门店', '其他']
const NOTES = [
  '订单商品明细说明-华东仓-批次备货核对备注',
  '备注：客户要求加急发货 🚚✨ 请核对收货地址与发票信息',
  '商品规格：标准装/礼盒装，含税单价与折扣说明',
  '跨区调拨记录：入库批次、质检状态与库位编码',
  '客户反馈：包装完好，配送及时，请勿拆分包裹',
  '财务备注：月结客户，对账单编号与税率说明',
  '仓储说明：恒温保存，避免阳光直射，先进先出',
  '售后备注：七天内支持换货，保留原始包装与吊牌',
]

const MIXED_TYPES = [
  'int64', 'float64', 'int64', 'float64', 'int64', 'float64', 'int64', 'float64',
  'int64', 'float64', 'utf8', 'utf8', 'utf8', 'utf8', 'bool', 'int64', 'mixed',
  'int64', 'float64', 'utf8',
]

const TYPES_TYPES = [
  'float64', 'float64', 'float64', 'float64', 'float64', 'float64', 'float64', 'float64',
  'int64', 'int64', 'int64', 'int64', 'bool', 'bool', 'null', 'utf8', 'utf8', 'utf8',
  'mixed', 'mixed',
]

export function datasetTypes(dataset) {
  if (dataset === 'numeric') return Array.from({ length: 20 }, () => 'float64')
  if (dataset === 'strings') return Array.from({ length: 20 }, () => 'utf8')
  if (dataset === 'mixed') return [...MIXED_TYPES]
  if (dataset === 'types') return [...TYPES_TYPES]
  throw new Error(`unknown dataset: ${dataset}`)
}

export function schemaFor(dataset, cols = 20) {
  const types = datasetTypes(dataset)
  return Array.from({ length: Math.min(cols, types.length) }, (_, ordinal) => ({
    ordinal,
    sourceColumn: ordinal,
    name: `c${ordinal}`,
    type: types[ordinal],
  }))
}

function stringCell(col, row) {
  // 重复、空串、null、Unicode、长文本混合，且确定性可复现。
  if ((row + col * 13) % 97 === 0) return null
  if ((row + col * 7) % 53 === 0) return ''
  const mode = col % 5
  if (mode === 0) return NOTES[(row + col) % NOTES.length]
  if (mode === 1) return `SKU-${String((row * 37 + col * 11) % 50000).padStart(6, '0')}`
  if (mode === 2) return `描述-${(row + col * 3) % 997}-客户订单备注`
  if (mode === 3) return REGIONS[(row + col) % REGIONS.length]
  return CHANNELS[(row + col) % CHANNELS.length]
}

function floatValue(col, row) {
  if ((row + col * 5) % 19 === 0) return null
  if (col % 3 === 0) return ((row * 31 + col * 7) % 100000) / 7
  if (col % 3 === 1) return ((row * 2027 + 11) % 100000) - 50000
  return ((row * 13 + col) % 10000) / 4
}

function intValue(col, row) {
  if ((row + col * 7) % 29 === 0) return null
  const base = BigInt((row * 43 + col * 9) % 100000)
  if (col % 7 === 0 && row % 997 === 0) return 9007199254740993n + base
  if (col % 7 === 1 && row % 1999 === 0) return -9223372036854775808n + base
  return base - 50000n
}

function boolValue(col, row) {
  if ((row + col * 11) % 31 === 0) return null
  return ((row + col) % 3 !== 0)
}

function mixedCell(ordinal, row, col) {
  const mod = (row + col) % 11
  if (mod === 0) return { kind: 0, value: null }
  if (mod === 1) return { kind: 1, value: ((row * 17 + col) % 10000) / 3 }
  if (mod === 2) return { kind: 2, value: BigInt((row * 19 + col) % 100000) }
  if (mod === 3) return { kind: 3, value: (row + col) % 2 === 0 }
  if (mod === 4) return { kind: 4, value: `混合-${(row + col) % 97}` }
  if (mod === 5) return { kind: 4, value: '' }
  if (mod === 6) return { kind: 4, value: REGIONS[(row + col) % REGIONS.length] }
  if (mod === 7) return { kind: 4, value: '中文😀-mixed' }
  if (mod === 8) return { kind: 0, value: null }
  if (mod === 9) {
    // kind=5 error 必须有 side error record
    return { kind: 5, value: null, errorOrdinal: ordinal, errorRow: row }
  }
  return { kind: 2, value: 9007199254740993n + BigInt((row + col) % 1000) }
}

function pureMixedCell(ordinal, row, col) {
  // 纯 float64 的 mixed 列：测试 Mixed auto 推断到 float64 的直构路径。
  if ((row + col * 3) % 23 === 0) return { kind: 0, value: null }
  return { kind: 1, value: ((row * 29 + col) % 5000) / 5 }
}

function buildChunk(dataset, schema, startRow, count) {
  const columns = []
  const sideRecords = []
  for (let index = 0; index < schema.length; index += 1) {
    const meta = schema[index]
    const type = meta.type
    const base = { sourceColumn: meta.sourceColumn, name: meta.name, type }
    if (type === 'float64') {
      const values = new Array(count)
      for (let i = 0; i < count; i += 1) values[i] = floatValue(index, startRow + i)
      columns.push({ ...base, values })
    } else if (type === 'int64') {
      const values = new Array(count)
      for (let i = 0; i < count; i += 1) values[i] = intValue(index, startRow + i)
      columns.push({ ...base, values })
    } else if (type === 'bool') {
      const values = new Array(count)
      for (let i = 0; i < count; i += 1) values[i] = boolValue(index, startRow + i)
      columns.push({ ...base, values })
    } else if (type === 'null') {
      columns.push({ ...base, values: new Array(count).fill(null) })
    } else if (type === 'utf8') {
      const values = new Array(count)
      for (let i = 0; i < count; i += 1) values[i] = stringCell(index, startRow + i)
      columns.push({ ...base, values })
    } else if (type === 'mixed') {
      const kinds = new Array(count)
      const values = new Array(count)
      const pure = dataset === 'types' && index === schema.length - 1
      for (let i = 0; i < count; i += 1) {
        const row = startRow + i
        const cell = pure ? pureMixedCell(index, row, index) : mixedCell(index, row, index)
        kinds[i] = cell.kind
        values[i] = cell.value
        if (cell.kind === 5) {
          sideRecords.push({
            kind: 'error',
            flags: 1,
            columnOrdinal: index,
            rowOffset: i,
            aux: '#DIV/0!',
          })
        }
      }
      columns.push({ ...base, kinds, values })
    } else {
      throw new Error(`unsupported fixture type: ${type}`)
    }
  }
  return { columns, sideRecords }
}

/**
 * 生成固定 XRB1 frames，并用生产 Decoder 解码为 ColumnarBatch。
 * fixture 生成/解码耗时单独返回，不计入 T1/T2/T3 时间。
 * options.decode=false 仅生成 frames（供 1M/真实内存基准写盘流式读取，避免持有全量 frames）。
 */
export function buildFixture(prod, options = {}) {
  const dataset = options.dataset ?? 'numeric'
  const rows = Math.max(1, Math.floor(options.rows ?? 100000))
  const cols = Math.max(1, Math.floor(options.cols ?? 20))
  const batchRows = Math.max(1, Math.floor(options.batchRows ?? 2048))
  const schema = schemaFor(dataset, cols)
  const frames = []
  const batches = []
  const tGenStart = performance.now()
  let sequence = 0
  let totalBytes = 0
  for (let startRow = 0; startRow < rows; startRow += batchRows) {
    const count = Math.min(batchRows, rows - startRow)
    const last = startRow + count >= rows
    const { columns, sideRecords } = buildChunk(dataset, schema, startRow, count)
    const frame = encodeXrb1Frame({
      sequence,
      rowOffset: startRow,
      last,
      columns,
      sideRecords,
    })
    frames.push(frame)
    totalBytes += frame.byteLength
    sequence += 1
  }
  const generationMs = performance.now() - tGenStart
  let decodeMs = 0
  if (options.decode !== false) {
    const tDecodeStart = performance.now()
    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index]
      const batch = prod.decodeXrb1Frame(frame, {
        descriptor: { columns: schema },
        rangeStartRow: 0,
        maxBytes: frame.byteLength,
      })
      if (batch.sequence !== index) throw new Error(`fixture sequence mismatch: ${batch.sequence}`)
      batches.push(batch)
    }
    decodeMs = performance.now() - tDecodeStart
  }
  return {
    dataset,
    rows,
    cols: schema.length,
    batchRows,
    schema,
    descriptor: { columns: schema },
    frames,
    batches,
    frameBytes: totalBytes,
    generationMs,
    decodeMs,
    columnTypes: schema.reduce((acc, column) => {
      acc[column.type] = (acc[column.type] ?? 0) + 1
      return acc
    }, {}),
  }
}

export function fixtureMeta(fixture, options = {}) {
  return {
    dataset: fixture.dataset,
    rows: fixture.rows,
    cols: fixture.cols,
    batchRows: fixture.batchRows,
    frames: fixture.frames.length,
    frameBytes: fixture.frameBytes,
    columnTypes: fixture.columnTypes,
    seed: options.seed ?? 20261225,
    source: 'benchmark-generated XRB1 frames (tests/helpers/xrb1-encoder.mjs + production decoder)',
    generationMs: round(fixture.generationMs),
    decodeMs: round(fixture.decodeMs),
  }
}

function round(value, digits = 3) {
  return Number(Number(value).toFixed(digits))
}

export function edgeFixtureSpec() {
  // 专门覆盖边界值：空串/null、Unicode、长字符串、重复串、Int64 极限、
  // bool 位图跨越字节、Null 列、Mixed 各类 kind（含 error side record）。
  const n = 11
  const utf8 = []
  for (let i = 0; i < n; i += 1) {
    if (i === 0) utf8.push('')
    else if (i === 1) utf8.push(null)
    else if (i === 2) utf8.push('中文😀')
    else if (i === 3) utf8.push('a'.repeat(40))
    else if (i === 4) utf8.push('重复')
    else if (i === 5) utf8.push('重复')
    else if (i === 6) utf8.push('x'.repeat(300) + '😀')
    else if (i === 7) utf8.push('z')
    else if (i === 8) utf8.push(null)
    else if (i === 9) utf8.push('')
    else utf8.push('尾')
  }
  const mixedKinds = [0, 1, 2, 3, 4, 5, 4, 4, 2, 1, 3]
  const mixedValues = [
    null,
    0.25,
    9007199254740993n,
    true,
    '混合中文',
    null,
    '',
    '重复',
    9223372036854775807n,
    -1.5,
    false,
  ]
  const columns = [
    {
      name: 'f',
      type: 'float64',
      values: [0, -0.5, 1e20, null, Number.MIN_VALUE, 3.141592653589793, -0, 123456.789, null, 7, 9],
    },
    {
      name: 'i',
      type: 'int64',
      values: [0n, 1n, -1n, null, 9007199254740993n, -9223372036854775808n, 9223372036854775807n, 42n, null, 7n, 9n],
    },
    {
      name: 'b',
      type: 'bool',
      values: [true, false, true, false, true, false, true, false, null, true, false],
    },
    {
      name: 'n',
      type: 'null',
      values: new Array(n).fill(null),
    },
    { name: 'u', type: 'utf8', values: utf8 },
    { name: 'm', type: 'mixed', kinds: mixedKinds, values: mixedValues },
    { name: 'mf', type: 'mixed', kinds: [0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1], values: [null, 1.5, 2.5, null, 0, -1, 3, null, 4, 5, 6] },
  ]
  const sideRecords = [
    { kind: 'error', flags: 1, columnOrdinal: 5, rowOffset: 5, aux: '#DIV/0!' },
  ]
  return { columns, sideRecords }
}

export function buildEdgeFixture(prod) {
  const { columns, sideRecords } = edgeFixtureSpec()
  const schema = columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: ordinal,
    name: column.name,
    type: column.type,
  }))
  const sourceColumns = columns.map((column) => ({
    sourceColumn: schema.find((item) => item.name === column.name).ordinal,
    name: column.name,
    type: column.type,
    values: column.values,
    ...(column.kinds ? { kinds: column.kinds } : {}),
  }))
  const frame = encodeXrb1Frame({ sequence: 0, rowOffset: 0, last: true, columns: sourceColumns, sideRecords })
  const batch = prod.decodeXrb1Frame(frame, {
    descriptor: { columns: schema },
    rangeStartRow: 0,
    maxBytes: frame.byteLength,
  })
  return { frame, batch, schema, descriptor: { columns: schema } }
}
