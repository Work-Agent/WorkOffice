// XRB1 v1 共享测试夹具：JS 参考 Encoder 与 Rust Encoder 必须对同一输入逐字节一致。
// golden 二进制文件在 tests/fixtures/xrb1/*.xrb；由本文件生成/校验。
import { encodeXrb1Frame, FORMULA_FLAG } from './xrb1-encoder.mjs'

export const FIXTURE_NAMES = [
  'basic',
  'mixed',
  'side-table',
  'empty-completion',
  'error-frame',
  'cancelled-frame',
  'dense-side',
]

export function fixtureSpecs() {
  const formulaFlags = (extra = 0) =>
    FORMULA_FLAG.auxIsFormulaText |
    FORMULA_FLAG.cachedValueExists |
    FORMULA_FLAG.cachedValueExported |
    extra
  return {
    basic: {
      sequence: 3,
      rowOffset: 50,
      last: true,
      columns: [
        { sourceColumn: 0, name: 'c0', type: 'float64', values: [0.1, null, 1e20, -3.5] },
        { sourceColumn: 1, name: 'c1', type: 'bool', values: [true, false, null, true] },
        { sourceColumn: 2, name: 'c2', type: 'utf8', values: ['中文', '', null, 'emoji😀'] },
        {
          sourceColumn: 3,
          name: 'c3',
          type: 'int64',
          values: [9007199254740993n, -9223372036854775808n, 9223372036854775807n, null],
        },
        {
          sourceColumn: 9,
          name: '__styleIndex',
          type: 'int64',
          system: 'styleIndex',
          values: [0n, 1n, null, 0n],
        },
      ],
    },
    mixed: {
      sequence: 7,
      rowOffset: 0,
      last: true,
      columns: [
        {
          sourceColumn: 2,
          name: 'mixed',
          type: 'mixed',
          kinds: [0, 1, 2, 3, 3, 4, 5, 4],
          values: [null, 0.1, 9007199254740993n, true, false, '中文', null, ''],
        },
      ],
      sideRecords: [
        { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 6, aux: '#DIV/0!' },
      ],
    },
    'side-table': {
      sequence: 2,
      rowOffset: 10,
      last: true,
      columns: [
        {
          sourceColumn: 0,
          name: '公式列',
          type: 'utf8',
          values: ['200', null, null, null, 'ABC', '中文😀'],
        },
        {
          sourceColumn: 1,
          name: '数值',
          type: 'float64',
          values: [1.5, null, 3.25, -4.5, 0, 100],
        },
      ],
      sideRecords: [
        {
          kind: 'formula',
          flags: formulaFlags(),
          columnOrdinal: 0,
          rowOffset: 0,
          aux: '=A1*2',
        },
        {
          kind: 'formula',
          flags: FORMULA_FLAG.auxIsFormulaText | FORMULA_FLAG.cachedValueExists,
          columnOrdinal: 0,
          rowOffset: 1,
          aux: '=A1*3',
        },
        { kind: 'formula', flags: 0, columnOrdinal: 0, rowOffset: 2 },
        { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 2, aux: '#DIV/0!' },
        { kind: 'type-mismatch', flags: 1, columnOrdinal: 0, rowOffset: 4, aux: 'ABC' },
        {
          kind: 'formula',
          flags: formulaFlags(),
          columnOrdinal: 0,
          rowOffset: 5,
          aux: '=SUM(中文😀)',
        },
        { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset: 5, aux: '#VALUE!' },
        { kind: 'error', flags: 1, columnOrdinal: 1, rowOffset: 3, aux: '#N/A' },
      ],
    },
    'empty-completion': {
      sequence: 9,
      rowOffset: 5,
      last: true,
      columns: [
        { sourceColumn: 0, name: 'c0', type: 'float64', values: [] },
        { sourceColumn: 1, name: 'c1', type: 'utf8', values: [] },
      ],
    },
    'error-frame': {
      sequence: 4,
      rowOffset: 0,
      status: 'error',
      error: { code: 'export.batch-too-small', message: '单行超过 maxBytes' },
    },
    'cancelled-frame': {
      sequence: 5,
      rowOffset: 0,
      status: 'cancelled',
      error: { code: 'export.cancelled', message: 'cancelled by client' },
    },
    'dense-side': {
      sequence: 11,
      rowOffset: 20,
      last: true,
      columns: [
        {
          sourceColumn: 0,
          name: 'f',
          type: 'utf8',
          values: ['v0', 'v1', 'v2', 'v3', 'v4'],
        },
      ],
      sideRecords: Array.from({ length: 30 }, (_, i) => {
        const rowOffset = i % 5
        if (i % 5 === 4)
          return { kind: 'error', flags: 1, columnOrdinal: 0, rowOffset, aux: '#DIV/0!' }
        if (i % 5 === 3)
          return { kind: 'type-mismatch', flags: 1, columnOrdinal: 0, rowOffset, aux: `raw:${i}` }
        return {
          kind: 'formula',
          flags: formulaFlags(),
          columnOrdinal: 0,
          rowOffset,
          aux: `=FORMULA_${i}_中文😀_${'x'.repeat(40)}`,
        }
      }),
    },
  }
}

export function buildFixtures() {
  const specs = fixtureSpecs()
  const frames = {}
  for (const name of FIXTURE_NAMES) frames[name] = encodeXrb1Frame(specs[name])
  return frames
}
