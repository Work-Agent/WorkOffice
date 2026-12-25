// B-R5 真实引擎输入行序验证：
//  1. 正常 XML 顺序 / 稀疏空行 / 行内列乱序 / 跨 chunk：writer 保证列内行号严格递增；
//  2. 乱序 XML 行 / 重复单元格引用：真实引擎保留原顺序/重复（writer 不规范化），
//     生产 Direct Reader 必须通过兼容路径接受并产出与 C0 语义一致的帧。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WASI } from 'node:wasi'
import { after, test } from 'node:test'

import { writeRowOrderFixture } from './helpers/row-order-fixture.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const wasmPath = join(root, 'dist/xlsx-engine.wasm')
const workRoot = await mkdtemp(join(tmpdir(), 'xlsx-row-order-'))

after(async () => {
  await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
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

function createInvoker(workDir) {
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
  const e = instance.exports
  const memory = e.memory
  const alloc = e.wasi_alloc
  const free = e.wasi_free
  const call = e.call
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let seq = 0
  const copyOut = (ptr, len) => {
    const out = new Uint8Array(len)
    out.set(new Uint8Array(memory.buffer, ptr, len))
    return out
  }
  const invoke = (request) => {
    const payload = encoder.encode(JSON.stringify({ version: 1, requestId: `row-${++seq}`, ...request }))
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
    if (parsed.ok !== true) throw new Error(`${parsed.error?.code}: ${parsed.error?.message}`)
    return parsed.result
  }
  const lastErrorRaw = () => {
    const returned = e.xlsx_export_last_error()
    if (returned === 0n) return null
    const ptr = Number(returned >> 32n)
    const len = Number(returned & 0xffffffffn)
    const text = decoder.decode(copyOut(ptr, len))
    free(ptr, len)
    return JSON.parse(text)
  }
  const exportNextRaw = (exportId, maxBytes = 0) => {
    const idBytes = encoder.encode(exportId)
    const idPtr = alloc(idBytes.length)
    new Uint8Array(memory.buffer).set(idBytes, idPtr)
    let returned
    try {
      returned = e.xlsx_export_next(idPtr, idBytes.length, maxBytes)
    } finally {
      free(idPtr, idBytes.length)
    }
    if (returned === 0n) return null
    const ptr = Number(returned >> 32n)
    const len = Number(returned & 0xffffffffn)
    const out = copyOut(ptr, len)
    free(ptr, len)
    return out
  }
  return { invoke, exportNextRaw, lastErrorRaw }
}

function findChunkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    let info
    try {
      info = statSync(path)
    } catch {
      continue
    }
    if (info.isDirectory()) findChunkFiles(path, out)
    else if (name.endsWith('.bin')) out.push(path)
  }
  return out
}

function parseXch2Rows(path) {
  const bytes = readFileSync(path)
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'XCH2')
  const count = bytes.readUInt32LE(4)
  const payloadStart = 16 + count * 8
  const columns = []
  for (let index = 0; index < count; index += 1) {
    const base = 16 + index * 8
    const column = bytes.readUInt32LE(base)
    const offset = bytes.readUInt32LE(base + 4)
    const next = index + 1 < count ? bytes.readUInt32LE(base + 12) : bytes.length - payloadStart
    const data = bytes.subarray(payloadStart + offset, payloadStart + next)
    let cursor = 0
    const cells = data.readUInt32LE(cursor)
    cursor += 4
    const rows = []
    for (let c = 0; c < cells; c += 1) {
      rows.push(data.readUInt32LE(cursor))
      cursor += 4
      const flags = data[cursor]
      cursor += 1
      const kind = flags & 3
      if (kind === 1) {
        const len = data.readUInt32LE(cursor)
        cursor += 4 + len
      } else if (kind === 2) cursor += 8
      else if (kind === 3) cursor += 1
      if (flags & 4) {
        const len = data.readUInt32LE(cursor)
        cursor += 4 + len
      }
      if (flags & 8) {
        const len = data.readUInt32LE(cursor)
        cursor += 4 + len
      }
      if (flags & 16) cursor += 4
      if (flags & 32) {
        const len = data.readUInt32LE(cursor)
        cursor += 4 + len
      }
    }
    columns.push({ column, rows })
  }
  return columns.sort((a, b) => a.column - b.column)
}

function inspectChunks(workDir) {
  return findChunkFiles(workDir)
    .sort((a, b) => basename(a).localeCompare(basename(b)))
    .map((file) => ({ name: basename(file), columns: parseXch2Rows(file) }))
}

function flattenFrames(frames, columnCount) {
  const values = Array.from({ length: columnCount }, () => [])
  const nulls = Array.from({ length: columnCount }, () => [])
  for (const frame of frames) {
    for (let col = 0; col < columnCount; col += 1) {
      const column = frame.columns[col]
      for (let row = 0; row < frame.rowCount; row += 1) {
        const isNull = xrb1.isXrb1CellNull(column, row)
        nulls[col].push(isNull)
        values[col].push(isNull ? null : column.values[row])
      }
    }
  }
  return { values, nulls }
}

async function prepareWorkbook(kind) {
  const dir = await mkdtemp(join(workRoot, `${kind}-`))
  await writeRowOrderFixture(join(dir, `${kind}.xlsx`), kind)
  const invoker = createInvoker(dir)
  const meta = invoker.invoke({ command: 'open', path: `/tmp/${kind}.xlsx`, progressive: false })
  const sheet = meta.sheets.find((item) => item.name === 'Data')
  assert.ok(sheet, `${kind}: 缺少 Data 表`)
  return { dir, invoker, meta, sheet }
}

function exportAll(invoker, meta, sheet, options, range, columnTypes) {
  const descriptor = invoker.invoke({
    command: 'export_relation_begin',
    sessionId: meta.sessionId,
    sheetId: sheet.id,
    range,
    options: {
      includeFormula: true,
      includeCachedValue: true,
      preserveErrors: true,
      includeStyleIndex: false,
      dateSystem: 'auto',
      ...options,
    },
    columnTypes,
    batchRows: 512,
    maxBytes: 4 * 1024 * 1024,
  })
  const frames = []
  for (let index = 0; index < 100; index += 1) {
    const bytes = invoker.exportNextRaw(descriptor.exportId, 0)
    assert.ok(bytes, `exportNext 失败：${JSON.stringify(invoker.lastErrorRaw())}`)
    const batch = xrb1.decodeXrb1Frame(bytes, { descriptor: { columns: descriptor.columns } })
    frames.push(batch)
    if (batch.done) return frames
  }
  throw new Error('export 未结束')
}

test('B-R5 真实引擎：正常/稀疏/行内列乱序/跨 chunk 保持列内严格递增', async () => {
  for (const kind of ['ordered', 'crossChunk']) {
    const { dir, invoker, meta, sheet } = await prepareWorkbook(kind)
    const frames = exportAll(
      invoker,
      meta,
      sheet,
      {},
      { startRow: 0, endRow: 299, startColumn: 0, endColumn: 1 },
      [
        { column: 0, type: 'float64' },
        { column: 1, type: 'float64' },
      ],
    )
    const chunks = inspectChunks(dir)
    assert.equal(chunks.length, 2, `${kind}: 应生成 2 个跨 chunk 文件`)
    const previousMax = new Map()
    for (const chunk of chunks) {
      for (const column of chunk.columns) {
        for (let i = 1; i < column.rows.length; i += 1) {
          assert.ok(
            column.rows[i] > column.rows[i - 1],
            `${kind}/${chunk.name}/col${column.column}: 行号非递增 ${column.rows}`,
          )
        }
        if (column.rows.length > 0 && previousMax.has(column.column)) {
          assert.ok(
            column.rows[0] > previousMax.get(column.column),
            `${kind}: 跨 chunk 列 ${column.column} 行号倒序`,
          )
        }
        if (column.rows.length > 0) previousMax.set(column.column, column.rows[column.rows.length - 1])
      }
    }
    const { values, nulls } = flattenFrames(frames, 2)
    if (kind === 'ordered') {
      assert.equal(values[0].length, 300)
      assert.equal(values[0][0], 1)
      assert.equal(values[0][254], 255)
      assert.equal(values[0][255], 256)
      assert.equal(values[0][6], null) // 1-based row 7 sparse gap
      assert.equal(nulls[0][6], true)
      assert.equal(values[1][254], 510)
      assert.equal(values[1][255], 512)
    } else {
      assert.equal(values[0][254], 255)
      assert.equal(values[0][255], 256)
      assert.equal(values[0][256], 257)
      assert.equal(values[0][299], 300)
      assert.equal(nulls[0][10], true)
    }
  }
})

test('B-R5 真实引擎：乱序行/重复单元格引用被保留，生产 Direct 兼容路径接受且语义正确', async () => {
  // out-of-order XML rows: 引擎 chunk 列内行号非递增（writer 不规范化）
  {
    const { dir, invoker, meta, sheet } = await prepareWorkbook('outOfOrderRows')
    const frames = exportAll(
      invoker,
      meta,
      sheet,
      { includeFormula: true },
      { startRow: 0, endRow: 9, startColumn: 0, endColumn: 1 },
      [
        { column: 0, type: 'mixed' },
        { column: 1, type: 'mixed' },
      ],
    )
    const chunks = inspectChunks(dir)
    const chunkA = chunks[0].columns.find((column) => column.column === 0)
    const chunkB = chunks[0].columns.find((column) => column.column === 1)
    assert.deepEqual(chunkA.rows, [4, 1, 9], '真实引擎应保留乱序行顺序')
    assert.deepEqual(chunkB.rows, [4, 1])
    const { values, nulls } = flattenFrames(frames, 2)
    assert.equal(values[0].length, 10)
    assert.equal(nulls[0][0], true)
    assert.equal(values[0][1], 4) // sheet row 2
    assert.equal(values[0][4], 10) // sheet row 5
    assert.equal(values[0][9], 100) // sheet row 10
    assert.equal(values[1][1], 8)
    assert.equal(values[1][4], 20)
    assert.equal(nulls[1][9], true)
    const side = frames[0].sideRecords
      .filter((record) => record.kind === xrb1.Xrb1SideKind.Formula)
      .map((record) => [record.rowOffset, record.aux])
    assert.deepEqual(side, [
      [1, '=1+7'],
      [4, '=5*2'],
    ])
  }

  // duplicate cell references: 引擎保留两次单元格；C0/Direct 均为最后一次写入生效
  {
    const { dir, invoker, meta, sheet } = await prepareWorkbook('duplicateCells')
    const frames = exportAll(
      invoker,
      meta,
      sheet,
      {},
      { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 },
      [
        { column: 0, type: 'mixed' },
        { column: 1, type: 'mixed' },
      ],
    )
    const chunks = inspectChunks(dir)
    assert.deepEqual(chunks[0].columns.find((column) => column.column === 0).rows, [0, 0, 1])
    assert.deepEqual(chunks[0].columns.find((column) => column.column === 1).rows, [0, 0, 1])
    const { values } = flattenFrames(frames, 2)
    assert.deepEqual(values[0], [2, 3])
    assert.deepEqual(values[1], ['second', 'row2'])
  }
})
