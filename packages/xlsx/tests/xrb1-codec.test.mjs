// XRB1 v1 协议独立测试：只依赖 TS Decoder + 参考 Encoder，不启动 WASM/DuckDB。
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import * as enc from './helpers/xrb1-encoder.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { build } = await import('esbuild')
const built = await build({
  entryPoints: [join(root, 'src/engine/analysis/xrb1.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const xrb1 = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles?.[0]?.text ?? '').toString('base64')}`
)

const descriptorOf = (columns) => ({
  columns: columns.map((column, ordinal) => ({
    ordinal,
    sourceColumn: column.sourceColumn ?? ordinal,
    name: column.name ?? `c${ordinal}`,
    type: column.type,
    ...(column.system ? { system: column.system } : {}),
  })),
})

const copy = (bytes) => new Uint8Array(bytes)

function mutate(bytes, fn) {
  const out = copy(bytes)
  fn(out, new DataView(out.buffer))
  return out
}

const u32At = (view, offset) => view.getUint32(offset, true)
const setU32At = (view, offset, value) => view.setUint32(offset, value >>> 0, true)

const dataStartOf = (columnsCount) =>
  (64 + columnsCount * 96 + 7) & ~7

test('schemaHash：规范字节序列 + Encoder/Decoder 交叉一致', () => {
  const columns = [
    { ordinal: 0, sourceColumn: 0, name: 'c0', type: 'float64' },
    { ordinal: 1, sourceColumn: 3, name: '中文列😀', type: 'utf8' },
    { ordinal: 2, sourceColumn: 9, name: '', type: 'int64', system: 'styleIndex' },
  ]
  const a = xrb1.computeSchemaHash(columns)
  const b = enc.schemaHashOf(columns)
  assert.equal(a, b)
  assert.ok(a >= 0 && a <= 0xffffffff)
  // 固定向量：任何一端改算法都会在这里失败
  assert.equal(a, 0x866091db)
  assert.throws(
    () => xrb1.computeSchemaHash([{ ordinal: 1, sourceColumn: 0, name: 'x', type: 'utf8' }]),
    (error) => error instanceof xrb1.Xrb1Error && error.code === 'xrb1.invalid-schema',
  )
})

test('Float64 / Int64 / Bool / Utf8 往返：空值、空字符串、中文、emoji、i64 极值', () => {
  const columns = [
    {
      name: 'c0',
      type: 'float64',
      sourceColumn: 0,
      values: [0.1, null, 1e20, -3.5],
    },
    {
      name: 'c1',
      type: 'bool',
      sourceColumn: 1,
      values: [true, false, null, true],
    },
    {
      name: 'c2',
      type: 'utf8',
      sourceColumn: 2,
      values: ['中文', '', null, 'emoji😀'],
    },
    {
      name: 'c3',
      type: 'int64',
      sourceColumn: 3,
      values: [9007199254740993n, -9223372036854775808n, 9223372036854775807n, null],
    },
  ]
  const frame = enc.encodeXrb1Frame({
    sequence: 3,
    rowOffset: 50,
    last: true,
    columns,
  })
  const descriptor = descriptorOf(columns)
  const batch = xrb1.decodeXrb1Frame(frame, { descriptor, rangeStartRow: 1000 })
  assert.equal(batch.status, 'ok')
  assert.equal(batch.done, true)
  assert.equal(batch.sequence, 3)
  assert.equal(batch.rowOffset, 50)
  assert.equal(batch.sourceStartRow, 1050)
  assert.equal(batch.rowCount, 4)
  assert.equal(batch.columns.length, 4)
  assert.equal(batch.schemaHash, xrb1.computeSchemaHash(descriptor.columns))
  assert.deepEqual(batch.sideRecords, [])

  const [f, b, s, i] = batch.columns
  assert.equal(f.type, 'float64')
  assert.equal(f.values[0], 0.1)
  assert.equal(xrb1.isXrb1CellNull(f, 1), true)
  assert.equal(xrb1.isXrb1CellNull(f, 2), false)
  assert.equal(f.values[2], 1e20)
  assert.equal(f.values[3], -3.5)

  assert.equal(b.type, 'bool')
  assert.deepEqual([...b.values], [1, 0, 0, 1])
  assert.equal(xrb1.isXrb1CellNull(b, 2), true)

  assert.equal(s.type, 'utf8')
  assert.deepEqual(s.values, ['中文', '', null, 'emoji😀'])
  assert.equal(xrb1.isXrb1CellNull(s, 1), false, '空字符串不是 null')
  assert.equal(xrb1.isXrb1CellNull(s, 2), true)

  assert.equal(i.type, 'int64')
  assert.equal(i.values[0], 9007199254740993n)
  assert.equal(i.values[1], -9223372036854775808n)
  assert.equal(i.values[2], 9223372036854775807n)
  assert.equal(xrb1.isXrb1CellNull(i, 3), true)
})

test('Mixed：Float64/Int64/Bool/Utf8/Null/Error 全 kind + 误差 side record', () => {
  const columns = [
    {
      name: 'mixed',
      type: 'mixed',
      sourceColumn: 2,
      kinds: [0, 1, 2, 3, 3, 4, 5, 4],
      values: [null, 0.1, 9007199254740993n, true, false, '中文', null, ''],
    },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    sideRecords: [
      { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 6, aux: '#DIV/0!' },
    ],
  })
  const batch = xrb1.decodeXrb1Frame(frame, { descriptor: descriptorOf(columns) })
  const column = batch.columns[0]
  assert.equal(column.type, 'mixed')
  assert.deepEqual([...column.kinds], [0, 1, 2, 3, 3, 4, 5, 4])
  assert.equal(column.values[0], null)
  assert.equal(column.values[1], 0.1)
  assert.equal(column.values[2], 9007199254740993n)
  assert.equal(column.values[3], true)
  assert.equal(column.values[4], false)
  assert.equal(column.values[5], '中文')
  assert.equal(xrb1.isXrb1CellNull(column, 6), true)
  assert.equal(column.values[7], '')
  assert.equal(xrb1.isXrb1CellNull(column, 7), false)
  assert.equal(batch.sideRecords.length, 1)
  assert.equal(batch.sideRecords[0].aux, '#DIV/0!')
  assert.equal(batch.sideRecords[0].kind, xrb1.Xrb1SideKind.Error)

  // Mixed kind=5 缺少 side error 记录 → 拒绝
  const noSide = enc.encodeXrb1Frame({ last: true, columns })
  assert.throws(
    () => xrb1.decodeXrb1Frame(noSide),
    (error) => error instanceof xrb1.Xrb1Error && error.code === 'xrb1.invalid-mixed',
  )
})

test('Side Table：公式事实与调用选项分离、错误/类型异常记录', () => {
  const columns = [
    {
      name: 'v',
      type: 'utf8',
      values: ['200', null, null, null, 'ABC'],
    },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    sideRecords: [
      {
        kind: 'formula',
        flags: enc.FORMULA_FLAG.auxIsFormulaText |
          enc.FORMULA_FLAG.cachedValueExists |
          enc.FORMULA_FLAG.cachedValueExported,
        columnOrdinal: 0,
        rowOffset: 0,
        aux: '=A1*2',
      },
      {
        kind: 'formula',
        flags: enc.FORMULA_FLAG.auxIsFormulaText | enc.FORMULA_FLAG.cachedValueExists,
        columnOrdinal: 0,
        rowOffset: 1,
        aux: '=A1*3',
      },
      {
        kind: 'formula',
        flags: 0,
        columnOrdinal: 0,
        rowOffset: 2,
      },
      {
        kind: 'error',
        flags: 1,
        columnOrdinal: 0,
        rowOffset: 2,
        aux: '#DIV/0!',
      },
      {
        kind: 'type-mismatch',
        flags: 1,
        columnOrdinal: 0,
        rowOffset: 4,
        aux: 'ABC',
      },
    ],
  })
  const batch = xrb1.decodeXrb1Frame(frame, { descriptor: descriptorOf(columns) })
  assert.equal(batch.sideRecords.length, 5)
  const [f1, f2, f3, err, mismatch] = batch.sideRecords
  assert.equal(f1.kind, xrb1.Xrb1SideKind.Formula)
  assert.equal(
    f1.flags,
    enc.FORMULA_FLAG.auxIsFormulaText |
      enc.FORMULA_FLAG.cachedValueExists |
      enc.FORMULA_FLAG.cachedValueExported,
  )
  assert.equal(f1.aux, '=A1*2')
  assert.equal(f2.flags, enc.FORMULA_FLAG.auxIsFormulaText | enc.FORMULA_FLAG.cachedValueExists)
  assert.equal(f2.aux, '=A1*3')
  assert.equal(f3.flags, 0)
  assert.equal(f3.aux, '')
  assert.equal(err.kind, xrb1.Xrb1SideKind.Error)
  assert.equal(err.aux, '#DIV/0!')
  assert.equal(mismatch.kind, xrb1.Xrb1SideKind.TypeMismatch)
  assert.equal(mismatch.aux, 'ABC')
})

test('状态帧：error / cancelled / 空数据集完成 / last 语义', () => {
  const errorFrame = enc.encodeXrb1Frame({
    status: 'error',
    sequence: 1,
    error: { code: 'export.batch-too-small', message: '单行超过 maxBytes' },
  })
  const errorBatch = xrb1.decodeXrb1Frame(errorFrame, { rangeStartRow: 10 })
  assert.equal(errorBatch.status, 'error')
  assert.equal(errorBatch.done, true)
  assert.equal(errorBatch.rowCount, 0)
  assert.deepEqual(errorBatch.columns, [])
  assert.equal(errorBatch.error.code, 'export.batch-too-small')
  assert.match(errorBatch.error.message, /maxBytes/)

  const cancelledFrame = enc.encodeXrb1Frame({ status: 'cancelled', sequence: 2 })
  const cancelledBatch = xrb1.decodeXrb1Frame(cancelledFrame)
  assert.equal(cancelledBatch.status, 'cancelled')
  assert.equal(cancelledBatch.done, true)
  assert.equal(cancelledBatch.error.code, 'export.cancelled')

  const emptyColumns = [
    { name: 'c0', type: 'float64', values: [] },
    { name: 'c1', type: 'utf8', values: [] },
  ]
  const emptyFrame = enc.encodeXrb1Frame({ last: true, rowOffset: 5, columns: emptyColumns })
  const emptyBatch = xrb1.decodeXrb1Frame(emptyFrame, {
    descriptor: descriptorOf(emptyColumns),
    rangeStartRow: 100,
  })
  assert.equal(emptyBatch.status, 'ok')
  assert.equal(emptyBatch.done, true)
  assert.equal(emptyBatch.rowCount, 0)
  assert.equal(emptyBatch.sourceStartRow, 105)
  assert.equal(emptyBatch.columns.length, 2)

  // 空 rowCount=0 且 0 列、last=0 非法
  const badEmpty = enc.encodeXrb1Frame({ last: false, columns: [] })
  assert.throws(
    () => xrb1.decodeXrb1Frame(badEmpty),
    (error) => error instanceof xrb1.Xrb1Error && error.code === 'xrb1.invalid-frame',
  )

  // V1 不允许 partial（bit1）等未定义 flags
  const withPartial = mutate(emptyFrame, (bytes, view) => {
    view.setUint16(6, u32At(view, 6) | 0b10, true)
  })
  assert.throws(
    () => xrb1.decodeXrb1Frame(withPartial),
    (error) => error instanceof xrb1.Xrb1Error && error.code === 'xrb1.unsupported-flags',
  )
})

test('非法帧矩阵：header/directory/buffer/offsets/side/UTF-8 全部结构化拒绝', () => {
  const columns = [
    { name: 'c0', type: 'float64', values: [1.5, null, 2.5] },
    { name: 'c1', type: 'utf8', values: ['a', '中文', ''] },
  ]
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns,
    sideRecords: [{ kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 0, aux: '#N/A' }],
  })
  const descriptor = descriptorOf(columns)
  const expectCode = (bytes, code, options) => {
    assert.throws(
      () => xrb1.decodeXrb1Frame(bytes, options),
      (error) => {
        assert.ok(error instanceof xrb1.Xrb1Error, `应抛 Xrb1Error，实际：${error}`)
        assert.equal(error.code, code)
        return true
      },
    )
  }

  expectCode(frame.subarray(0, 32), 'xrb1.truncated')
  expectCode(mutate(frame, (b) => (b[0] = 0x00)), 'xrb1.invalid-magic')
  expectCode(mutate(frame, (b, v) => v.setUint16(4, 2, true)), 'xrb1.unsupported-version')
  expectCode(mutate(frame, (b, v) => setU32At(v, 8, 9)), 'xrb1.invalid-status')
  expectCode(mutate(frame, (b, v) => setU32At(v, 12, frame.length + 1)), 'xrb1.length-mismatch')
  expectCode(mutate(frame, (b, v) => setU32At(v, 16, 32)), 'xrb1.invalid-header')
  expectCode(mutate(frame, (b, v) => setU32At(v, 60, 1)), 'xrb1.invalid-reserved')
  expectCode(mutate(frame, (b, v) => setU32At(v, 36, 0)), 'xrb1.invalid-directory')
  expectCode(mutate(frame, (b, v) => setU32At(v, 40, 65)), 'xrb1.unaligned')
  expectCode(
    mutate(frame, (b) => (b[64 + 4] = 9)),
    'xrb1.unsupported-type',
  )
  expectCode(
    mutate(frame, (b) => (b[64 + 5] = 0x80)),
    'xrb1.unsupported-flags',
  )
  expectCode(
    mutate(frame, (b) => (b[64 + 6] = 1)),
    'xrb1.invalid-reserved',
  )
  expectCode(
    mutate(frame, (b, v) => setU32At(v, 64 + 8, 9)),
    'xrb1.invalid-directory',
  )
  expectCode(
    mutate(frame, (b, v) => setU32At(v, 64 + 0, 1)),
    'xrb1.invalid-directory',
  )
  // 第二个目录项（Utf8）从 base=64+96 开始；破坏 offsets 首位
  const utf8Dir = 64 + 96
  const dataStart = dataStartOf(2)
  expectCode(
    mutate(frame, (b, v) => {
      const offsetsOffset = u32At(v, utf8Dir + 24)
      assert.ok(offsetsOffset >= dataStart)
      setU32At(v, offsetsOffset, 1)
    }),
    'xrb1.invalid-offsets',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const offsetsOffset = u32At(v, utf8Dir + 24)
      setU32At(v, offsetsOffset + 4, 99) // 破坏单调/末值
    }),
    'xrb1.invalid-offsets',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const stringsOffset = u32At(v, utf8Dir + 28)
      const stringsBytes = u32At(v, utf8Dir + 60)
      assert.ok(stringsBytes > 0)
      b[stringsOffset] = 0xff // 非法 UTF-8
      b[stringsOffset + 1] = 0xfe
    }),
    'xrb1.invalid-utf8',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const sideOffset = u32At(v, 48)
      assert.ok(sideOffset > 0)
      b[sideOffset + 16] = 9 // side kind 非法
    }),
    'xrb1.invalid-side-table',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const sideOffset = u32At(v, 48)
      const base = sideOffset + 16
      setU32At(v, base + 4, 99) // rowOffset 越界
    }),
    'xrb1.invalid-side-table',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const sideOffset = u32At(v, 48)
      const base = sideOffset + 16
      setU32At(v, base + 8, 999) // auxOffset 越界
    }),
    'xrb1.out-of-bounds',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const sideOffset = u32At(v, 48)
      const base = sideOffset + 16
      b[base + 1] = 0x40 // error record 的非法 flags 位
    }),
    'xrb1.invalid-side-table',
  )
  expectCode(
    mutate(frame, (b, v) => {
      const bufOffset = u32At(v, 64 + 24) // c0 buf0 offset
      assert.ok(bufOffset > 0)
      setU32At(v, 64 + 24, bufOffset + 1) // 非 8 字节对齐
    }),
    'xrb1.unaligned',
  )
  expectCode(frame, 'xrb1.max-bytes-exceeded', { maxBytes: frame.length - 1 })
  expectCode(
    mutate(frame, (b, v) => {
      // 破坏 schemaHash 后用 descriptor 校验
      setU32At(v, 56, u32At(v, 56) ^ 1)
    }),
    'xrb1.schema-mismatch',
    { descriptor },
  )
})

test('Fuzz：随机损坏帧只产生合法结果或结构化 Xrb1Error', () => {
  const frame = enc.encodeXrb1Frame({
    last: true,
    columns: [
      { name: 'c0', type: 'float64', values: [1, null, 3.5] },
      { name: 'c1', type: 'mixed', kinds: [1, 2, 4, 0], values: [1.5, 2n, '中文', null] },
    ],
    sideRecords: [{ kind: 'formula', flags: 0, columnOrdinal: 1, rowOffset: 0 }],
  })
  let state = 0x12345678
  const next = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  for (let i = 0; i < 1500; i += 1) {
    const mutated = copy(frame)
    const flips = 1 + (next() % 8)
    for (let f = 0; f < flips; f += 1) {
      const index = next() % mutated.length
      mutated[index] = next() & 0xff
    }
    const maybeTruncate = next() % 7 === 0
    const input = maybeTruncate ? mutated.subarray(0, next() % mutated.length) : mutated
    try {
      const batch = xrb1.decodeXrb1Frame(input)
      assert.ok(batch && typeof batch.rowCount === 'number')
    } catch (error) {
      assert.ok(
        error instanceof xrb1.Xrb1Error,
        `第 ${i} 轮抛出了非 Xrb1Error：${error}`,
      )
      assert.match(error.code, /^xrb1\./)
    }
  }
})
