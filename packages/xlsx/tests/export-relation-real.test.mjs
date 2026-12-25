// Phase 0.5-C 真实 XLSX：engine wasm export_relation_begin + xlsx_export_next
// → TS 纯 Decoder；验证语义（公式缓存/无缓存/错误/空串/空值/布尔/Mixed/
// styleIndex/共享公式/date1904）、maxBytes 回退、取消/终态/last_error 生命周期。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WASI } from 'node:wasi'
import { after, test } from 'node:test'

import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-export-relation-'))
const fixturePath = join(tempDir, 'semantic.xlsx')
const fixture1904Path = join(tempDir, 'semantic-1904.xlsx')
await writeExportRelationFixture(fixturePath)
await writeExportRelationFixture(fixture1904Path, { date1904: true })

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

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

function createInvoker(wasmPath, workDir) {
  const wasi = new WASI({
    version: 'preview1',
    preopens: { '/tmp': workDir },
    env: { TMPDIR: '/tmp' },
    returnOnExit: false,
  })
  const file = readFileSync(wasmPath)
  const bytes = new Uint8Array(new ArrayBuffer(file.byteLength))
  bytes.set(file)
  const module = new WebAssembly.Module(bytes)
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: wasi.wasiImport,
  })
  wasi.initialize(instance)
  const exports = instance.exports
  const memory = exports.memory
  const alloc = exports.wasi_alloc
  const free = exports.wasi_free
  const call = exports.call
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let seq = 0
  const copyOut = (ptr, len) => {
    assert.ok(ptr + len <= memory.buffer.byteLength, '返回值超出 wasm 线性内存')
    const out = new Uint8Array(len)
    out.set(new Uint8Array(memory.buffer, ptr, len))
    return out
  }
  const invoke = (request) => {
    const payload = encoder.encode(
      JSON.stringify({ version: 1, requestId: `rel-${++seq}`, ...request }),
    )
    const ptr = alloc(payload.length)
    new Uint8Array(memory.buffer).set(payload, ptr)
    let returned
    try {
      returned = call(ptr, payload.length)
    } finally {
      free(ptr, payload.length)
    }
    const outPtr = Number(returned >> 32n)
    const outLen = Number(returned & 0xffffffffn)
    const text = decoder.decode(copyOut(outPtr, outLen))
    if (outLen > 0) free(outPtr, outLen)
    const parsed = JSON.parse(text)
    if (parsed.ok !== true)
      throw new Error(`${parsed.error?.code}: ${parsed.error?.message}`)
    return parsed.result
  }
  const exportNextRaw = (exportId, maxBytes = 0) => {
    const idBytes = encoder.encode(exportId)
    const idPtr = alloc(idBytes.length)
    new Uint8Array(memory.buffer).set(idBytes, idPtr)
    let returned
    try {
      returned = exports.xlsx_export_next(idPtr, idBytes.length, maxBytes)
    } finally {
      free(idPtr, idBytes.length)
    }
    if (returned === 0n) return null
    const ptr = Number(returned >> 32n)
    const len = Number(returned & 0xffffffffn)
    assert.ok(len >= 64, `帧长度 ${len} 过短`)
    const frame = copyOut(ptr, len)
    free(ptr, len)
    return frame
  }
  const lastErrorRaw = () => {
    const returned = exports.xlsx_export_last_error()
    if (returned === 0n) return null
    const ptr = Number(returned >> 32n)
    const len = Number(returned & 0xffffffffn)
    const text = decoder.decode(copyOut(ptr, len))
    free(ptr, len)
    return JSON.parse(text)
  }
  return {
    invoke,
    exportNextRaw,
    lastErrorRaw,
    abiVersion: Number(exports.xlsx_export_abi_version?.() ?? 0),
  }
}

function decodeAll(invoker, descriptor, maxBytes = 0) {
  const frames = []
  for (let index = 0; index < 1000; index += 1) {
    const bytes = invoker.exportNextRaw(descriptor.exportId, maxBytes)
    assert.ok(bytes, `exportNext 返回 0：${JSON.stringify(invoker.lastErrorRaw())}`)
    if (maxBytes > 0) assert.ok(bytes.byteLength <= maxBytes, `帧 ${bytes.byteLength} 超过 maxBytes=${maxBytes}`)
    const batch = xrb1.decodeXrb1Frame(bytes, { descriptor: { columns: descriptor.columns } })
    frames.push(batch)
    if (batch.done) return frames
  }
  throw new Error('exportNext 未在 1000 帧内结束')
}

function flattenColumns(frames, columnCount) {
  const values = Array.from({ length: columnCount }, () => [])
  const nulls = Array.from({ length: columnCount }, () => [])
  for (const frame of frames) {
    for (let col = 0; col < columnCount; col += 1) {
      const column = frame.columns[col]
      assert.equal(column.ordinal, col)
      for (let row = 0; row < frame.rowCount; row += 1) {
        nulls[col].push(xrb1.isXrb1CellNull(column, row))
        if (column.type === 'mixed') values[col].push(column.values[row])
        else if (column.type === 'utf8') values[col].push(column.values[row])
        else if (column.type === 'null') values[col].push(null)
        else values[col].push(xrb1.isXrb1CellNull(column, row) ? null : column.values[row])
      }
    }
  }
  return { values, nulls }
}

function sideRecordsOf(frames) {
  const records = []
  let rowBase = 0
  for (const frame of frames) {
    for (const record of frame.sideRecords) {
      records.push({ ...record, absoluteRow: rowBase + record.rowOffset })
    }
    rowBase += frame.rowCount
  }
  return records
}

function openWorkbook(invoker, path) {
  const meta = invoker.invoke({ command: 'open', path, progressive: false })
  const dataSheet = meta.sheets.find((sheet) => sheet.name === 'Data')
  const sharedSheet = meta.sheets.find((sheet) => sheet.name === 'Shared')
  return { meta, dataSheet, sharedSheet }
}

test('真实 XLSX：混合/严格类型/公式缓存/错误/styleIndex 逐帧对拍', () => {
  const wasmPath = join(root, 'dist/xlsx-engine.wasm')
  const invoker = createInvoker(wasmPath, tempDir)
  assert.equal(invoker.abiVersion, 1)

  const { meta, dataSheet } = openWorkbook(invoker, '/tmp/semantic.xlsx')
  assert.ok(dataSheet, '应有 Data 表')
  assert.notEqual(meta.date1904, true, '1900 工作簿 date1904 应省略或 false')
  assert.equal(meta.date1904 ?? false, false)

  const descriptor = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    options: {
      includeFormula: true,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex: true,
      dateSystem: 'auto',
    },
    columnTypes: [
      { column: 0, type: 'float64' }, // A 日期(带样式)/表头与合计为字符串
      { column: 1, type: 'utf8' }, // B 地区
      { column: 2, type: 'float64' }, // C 金额（含 ABC/错误）
      { column: 3, type: 'mixed' }, // D 公式/文本
      { column: 4, type: 'mixed' }, // E 文本/数字/布尔/空串/空
    ],
    batchRows: 3,
    maxBytes: 64 * 1024,
  })
  assert.equal(descriptor.encoding, 'xrb1')
  assert.equal(descriptor.exportAbiVersion, 1)
  assert.equal(descriptor.date1904, false)
  assert.equal(descriptor.totalRows, 6)
  assert.equal(descriptor.columnCount, 10)
  assert.deepEqual(
    descriptor.columns.map((column) => [column.sourceColumn, column.type, column.system ?? null]),
    [
      [0, 'float64', null],
      [1, 'utf8', null],
      [2, 'float64', null],
      [3, 'mixed', null],
      [4, 'mixed', null],
      [0, 'int64', 'styleIndex'],
      [1, 'int64', 'styleIndex'],
      [2, 'int64', 'styleIndex'],
      [3, 'int64', 'styleIndex'],
      [4, 'int64', 'styleIndex'],
    ],
  )

  const frames = decodeAll(invoker, descriptor)
  assert.ok(frames.length >= 2, `batchRows=3 应至少 2 帧，实际 ${frames.length}`)
  assert.deepEqual(frames.map((frame) => frame.sequence), frames.map((_, i) => i))
  assert.deepEqual(
    frames.map((frame) => frame.rowOffset),
    [0, 3],
  )
  assert.equal(frames[0].done, false)
  assert.equal(frames[1].done, true)

  const { values, nulls } = flattenColumns(frames, 10)
  // A 日期/float64：表头/合计 mismatch→null；A4 空白→null
  assert.deepEqual(nulls[0], [true, false, false, true, false, true])
  assert.equal(values[0][1], 45000)
  assert.equal(values[0][2], 45001)
  assert.equal(values[0][4], 45002)
  // B 地区/utf8：B6 空字符串不是 null
  assert.deepEqual(values[1], ['地区', '华东', '华北', '华东', '华东', ''])
  assert.equal(nulls[1][5], false, '空字符串应非 null')
  // C 金额/float64：ABC mismatch、错误值都 null
  assert.deepEqual(nulls[2], [true, false, true, true, false, false])
  assert.equal(values[2][1], 100.5)
  assert.equal(values[2][4], 12.5)
  assert.equal(values[2][5], 313)
  // D mixed：字符串/201/null(公式无缓存)/null(错误)/中文😀/备注
  assert.equal(values[3][0], '公式结果')
  assert.equal(values[3][1], 201)
  assert.equal(nulls[3][2], true)
  assert.equal(nulls[3][3], true)
  assert.equal(values[3][4], '中文😀')
  assert.equal(values[3][5], '备注')
  // E mixed：文本/文本/数字 7/布尔 true/空串/null
  assert.equal(values[4][0], '备注')
  assert.equal(values[4][1], '5')
  assert.equal(values[4][2], 7)
  assert.equal(values[4][3], true)
  assert.equal(values[4][4], '')
  assert.equal(nulls[4][4], false)
  assert.equal(nulls[4][5], true)
  // __styleIndex_c0：A2/A3/A5 的 s=1，其余单元格 s 缺失→0，空白行→0
  assert.deepEqual(values[5], [0n, 1n, 1n, 0n, 1n, 0n])
  // B-E 列未设置 s，style 均 0
  for (let col = 6; col < 10; col += 1) {
    assert.deepEqual(values[col], [0n, 0n, 0n, 0n, 0n, 0n])
  }

  const records = sideRecordsOf(frames)
  const asTuples = records.map((record) => [
    record.kind,
    record.columnOrdinal,
    record.absoluteRow,
    record.flags,
    record.aux,
  ])
  // 公式（D 列 ordinal=3）：row1 缓存 201、row2 无缓存、row3 缓存错误
  // 错误：C row3、D row3
  // mismatch：A row0/row5、C row0/row2
  assert.deepEqual(
    asTuples
      .filter((entry) => entry[0] === xrb1.Xrb1SideKind.Formula)
      .map((entry) => [entry[1], entry[2], entry[3], entry[4]]),
    [
      [
        3,
        1,
        xrb1.Xrb1FormulaFlags.AuxIsFormulaText |
          xrb1.Xrb1FormulaFlags.CachedValueExists |
          xrb1.Xrb1FormulaFlags.CachedValueExported,
        '=C2*2',
      ],
      [3, 2, xrb1.Xrb1FormulaFlags.AuxIsFormulaText, '=C3*2'],
      [
        3,
        3,
        xrb1.Xrb1FormulaFlags.AuxIsFormulaText |
          xrb1.Xrb1FormulaFlags.CachedValueExists |
          xrb1.Xrb1FormulaFlags.CachedValueExported,
        '=C4/0',
      ],
    ],
  )
  assert.deepEqual(
    asTuples
      .filter((entry) => entry[0] === xrb1.Xrb1SideKind.Error)
      .map((entry) => [entry[1], entry[2], entry[4]]),
    [
      [2, 3, '#DIV/0!'],
      [3, 3, '#DIV/0!'],
    ],
  )
  assert.deepEqual(
    asTuples
      .filter((entry) => entry[0] === xrb1.Xrb1SideKind.TypeMismatch)
      .map((entry) => [entry[1], entry[2], entry[4]]),
    [
      [0, 0, '日期'],
      [2, 0, '金额'],
      [2, 2, 'ABC'],
      [0, 5, '合计'],
    ],
  )
  invoker.invoke({ command: 'export_relation_release', exportId: descriptor.exportId })
})

test('共享公式展开 + includeCachedValue=false 语义 + date1904/覆盖', () => {
  const invoker = createInvoker(join(root, 'dist/xlsx-engine.wasm'), tempDir)
  const { meta, sharedSheet } = openWorkbook(invoker, '/tmp/semantic.xlsx')
  assert.ok(sharedSheet, '应有 Shared 表')
  const descriptor = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: meta.sessionId,
    sheetId: sharedSheet.id,
    range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 },
    options: {
      includeFormula: true,
      includeCachedValue: false,
      preserveErrors: true,
      includeStyleIndex: false,
      dateSystem: 'auto',
    },
  })
  const frames = decodeAll(invoker, descriptor)
  const { values, nulls } = flattenColumns(frames, 2)
  assert.equal(values[0][0], 10)
  assert.equal(values[0][1], 20)
  assert.equal(nulls[1][0], true, 'includeCachedValue=false 时公式缓存值不进入主值列')
  assert.equal(nulls[1][1], true)
  const records = sideRecordsOf(frames)
  assert.equal(records.length, 2)
  assert.equal(records[0].kind, xrb1.Xrb1SideKind.Formula)
  assert.equal(records[0].aux, '=A1*2')
  assert.equal(
    records[0].flags,
    xrb1.Xrb1FormulaFlags.AuxIsFormulaText | xrb1.Xrb1FormulaFlags.CachedValueExists,
  )
  assert.equal(records[1].kind, xrb1.Xrb1SideKind.Formula)
  assert.equal(records[1].aux, '=A2*2', '共享公式 follower 应展开为平移后的公式')
  assert.equal(records[1].absoluteRow, 1)
  invoker.invoke({ command: 'export_relation_release', exportId: descriptor.exportId })

  // date1904 workbook + explicit dateSystem 覆盖
  const book1904 = openWorkbook(invoker, '/tmp/semantic-1904.xlsx')
  assert.equal(book1904.meta.date1904, true)
  const auto = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: book1904.meta.sessionId,
    sheetId: book1904.dataSheet.id,
    range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 0 },
    options: { dateSystem: 'auto' },
  })
  assert.equal(auto.date1904, true)
  invoker.invoke({ command: 'export_relation_release', exportId: auto.exportId })
  const forced1900 = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: book1904.meta.sessionId,
    sheetId: book1904.dataSheet.id,
    range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 0 },
    options: { dateSystem: '1900' },
  })
  assert.equal(forced1900.date1904, false)
  invoker.invoke({ command: 'export_relation_release', exportId: forced1900.exportId })
})

test('maxBytes 缩行不重读：连续行无遗漏 + 每帧 ≤ maxBytes', () => {
  const invoker = createInvoker(join(root, 'dist/xlsx-engine.wasm'), tempDir)
  const { meta, dataSheet } = openWorkbook(invoker, '/tmp/semantic.xlsx')
  const maxBytes = 1536
  const descriptor = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: meta.sessionId,
    sheetId: dataSheet.id,
    range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
    options: {
      includeFormula: true,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex: true,
    },
    batchRows: 6,
    maxBytes,
  })
  assert.equal(descriptor.maxBytes, maxBytes)
  const frames = decodeAll(invoker, descriptor, maxBytes)
  assert.ok(frames.length > 1, `maxBytes=${maxBytes} 应触发缩行/多帧`)
  let expectedOffset = 0
  for (const frame of frames) {
    assert.equal(frame.rowOffset, expectedOffset)
    assert.ok(frame.rowCount >= 1)
    expectedOffset += frame.rowCount
  }
  assert.equal(expectedOffset, 6, '所有行必须恰好导出一次')
  assert.equal(frames[frames.length - 1].done, true)
  const { values } = flattenColumns(frames, 10)
  assert.equal(values[0][1], 45000)
  assert.equal(values[1][5], '')
  assert.deepEqual(values[5], [0n, 1n, 1n, 0n, 1n, 0n])
  invoker.invoke({ command: 'export_relation_release', exportId: descriptor.exportId })
})

test('取消/终态/release 幂等 + last_error 生命周期（0n 独立通道）', () => {
  const invoker = createInvoker(join(root, 'dist/xlsx-engine.wasm'), tempDir)
  const { meta, dataSheet } = openWorkbook(invoker, '/tmp/semantic.xlsx')
  const begin = () =>
    invoker.invoke({
      command: 'export_relation_begin',
      sessionId: meta.sessionId,
      sheetId: dataSheet.id,
      range: { startRow: 0, endRow: 5, startColumn: 0, endColumn: 4 },
      batchRows: 2,
    })

  const descriptor = begin()
  assert.deepEqual(
    invoker.invoke({ command: 'export_relation_cancel', exportId: descriptor.exportId }),
    { exportId: descriptor.exportId, cancelled: true },
  )
  const cancelledFrame = invoker.exportNextRaw(descriptor.exportId, 0)
  assert.ok(cancelledFrame)
  const cancelled = xrb1.decodeXrb1Frame(cancelledFrame, {
    descriptor: { columns: descriptor.columns },
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.done, true)
  assert.equal(cancelled.error.code, 'export.cancelled')

  // 终态后再 next → 合法 XRB1 error 帧 export.terminal（不是 ABI 0n）
  const terminalFrame = invoker.exportNextRaw(descriptor.exportId, 0)
  assert.ok(terminalFrame)
  const terminal = xrb1.decodeXrb1Frame(terminalFrame, {
    descriptor: { columns: descriptor.columns },
  })
  assert.equal(terminal.status, 'error')
  assert.equal(terminal.error.code, 'export.terminal')
  assert.equal(terminal.done, true)

  const released = invoker.invoke({
    command: 'export_relation_release',
    exportId: descriptor.exportId,
  })
  assert.equal(released.exportId, descriptor.exportId)
  assert.equal(released.released, true)
  assert.equal(released.existed, true)
  assert.ok(released.profile && typeof released.profile.loadMs === 'number')
  // release 幂等
  const releasedAgain = invoker.invoke({
    command: 'export_relation_release',
    exportId: descriptor.exportId,
  })
  assert.equal(releasedAgain.released, true)
  assert.equal(releasedAgain.existed, false)

  // 已释放 exportId → ABI 0n + last_error（读取不清空）
  assert.equal(invoker.exportNextRaw(descriptor.exportId, 0), null)
  const error1 = invoker.lastErrorRaw()
  assert.equal(error1.code, 'export.unknown-id')
  const error2 = invoker.lastErrorRaw()
  assert.deepEqual(error2, error1, 'last_error 读取必须幂等不清空')

  // 下一次成功 next 清空旧错误
  const nextExport = begin()
  const frame = invoker.exportNextRaw(nextExport.exportId, 64 * 1024)
  assert.ok(frame, '新导出应成功返回帧')
  assert.equal(invoker.lastErrorRaw(), null, '成功 next 后旧 last_error 应已清空')
  invoker.invoke({ command: 'export_relation_release', exportId: nextExport.exportId })
})
