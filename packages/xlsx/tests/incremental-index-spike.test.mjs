// P0-0 可行性验证：单线程 wasm 原始 XML 分段解析原型
// 验证点：从 byte offset 续跑、行预算边界、chunk 写入、进度统计、清理。

import assert from 'node:assert/strict'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WASI } from 'node:wasi'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { generateLargeXlsx } = await import(
  pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href
)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-spike-index-'))

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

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
  return (request) => {
    const payload = encoder.encode(JSON.stringify({ version: 1, requestId: `spike-${++seq}`, ...request }))
    const ptr = alloc(payload.length)
    const view = () => new Uint8Array(memory.buffer)
    view().set(payload, ptr)
    let returned
    try {
      returned = call(ptr, payload.length)
    } finally {
      free(ptr, payload.length)
    }
    const outPtr = Number(returned >> 32n)
    const outLen = Number(returned & 0xffffffffn)
    const text = decoder.decode(view().slice(outPtr, outPtr + outLen))
    if (outLen > 0) free(outPtr, outLen)
    const parsed = JSON.parse(text)
    if (parsed.ok !== true) throw new Error(`${parsed.error?.code}: ${parsed.error?.message}`)
    return parsed.result
  }
}

async function materializeRawSheet(xlsxPath, rawPath) {
  const { build } = await import('esbuild')
  const zipRawOut = join(tempDir, 'zip-raw-spike.mjs')
  if (!existsSync(zipRawOut)) {
    await build({
      entryPoints: [join(root, 'src/shared/zip-raw.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: zipRawOut,
      logLevel: 'silent',
    })
  }
  const { openZipPartStream } = await import(pathToFileURL(zipRawOut).href)
  const stream = await openZipPartStream(xlsxPath, 'xl/worksheets/sheet1.xml')
  assert.ok(stream, 'zip 中应有 sheet1.xml')
  await pipeline(stream, createWriteStream(rawPath))
}

test('spike_index_step：从 byte offset 分段解析，结果与整表计数一致', async () => {
  const rows = Number(process.env.XLSX_SPIKE_ROWS ?? 2000)
  const cols = Number(process.env.XLSX_SPIKE_COLS ?? 4)
  const xlsxPath = join(tempDir, 'spike.xlsx')
  await generateLargeXlsx(xlsxPath, { rows, cols })
  const rawPath = join(tempDir, 'spike-sheet.xml')
  const materializeStarted = performance.now()
  await materializeRawSheet(xlsxPath, rawPath)
  const rawBytes = readFileSync(rawPath).byteLength
  console.log(
    `materialize sheet xml: ${rawBytes} bytes in ${(performance.now() - materializeStarted).toFixed(1)}ms`,
  )
  const wasmPath = join(root, 'dist/xlsx-engine.wasm')
  const invoke = createInvoker(wasmPath, tempDir)

  const stateId = `spike-${rows}-${cols}`
  const started = performance.now()
  const stepTimes = []
  let last = null
  let first = null
  let offsetsStrictlyIncreasing = true
  let previousOffset = -1
  for (;;) {
    const stepStart = performance.now()
    const result = invoke({
      command: 'spike_index_step',
      stateId,
      path: '/tmp/spike-sheet.xml',
      maxRows: 256,
      maxBytes: 16 * 1024 * 1024,
    })
    stepTimes.push(performance.now() - stepStart)
    assert.ok(result.rowsThisStep <= 256, '单步行数超预算')
    if (result.offset <= previousOffset && !result.complete) offsetsStrictlyIncreasing = false
    previousOffset = result.offset
    if (first === null) first = result
    last = result
    if (result.complete) break
  }
  const elapsed = performance.now() - started
  assert.equal(offsetsStrictlyIncreasing, true, 'offset 必须严格前进')
  assert.equal(last.rows, rows)
  assert.equal(last.cells, rows * cols)
  assert.equal(last.complete, true)
  assert.ok(last.chunkFiles.length > 0, '应写出 chunk 文件')
  for (const file of last.chunkFiles) {
    assert.ok(existsSync(file.replace(/^\/tmp/, tempDir)), `chunk 不存在：${file}`)
  }
  assert.equal(first.firstCell.row, 0)
  assert.equal(first.firstCell.column, 0)
  assert.equal(first.firstCell.value, 31 % 100000)
  assert.equal(last.lastCell.row, rows - 1)
  assert.equal(last.lastCell.column, cols - 1)
  // 最后一行最后一列是 inlineStr needle-<rows>
  assert.equal(last.lastCell.value, `needle-${rows}`)
  const expectedLast = ((rows * 31 + (cols - 1) * 7) % 100000)
  console.log(
    `spike ${rows}x${cols}: steps=${stepTimes.length} total=${elapsed.toFixed(1)}ms ` +
      `p50=${stepTimes.sort((a, b) => a - b)[Math.floor(stepTimes.length / 2)].toFixed(2)}ms ` +
      `p95=${stepTimes[Math.floor(stepTimes.length * 0.95)].toFixed(2)}ms ` +
      `chunks=${last.chunkFiles.length} expectedLast=${expectedLast}`,
  )
  const ended = invoke({ command: 'spike_end', stateId })
  assert.equal(ended.cleaned, true)
  assert.equal(existsSync(join(tempDir, `spike-cache-${stateId}`)), false)
})

test('spike_index_step：字节预算中途停下后可从 offset 继续，结果不变', async () => {
  const rows = 1200
  const cols = 3
  const xlsxPath = join(tempDir, 'spike-bytes.xlsx')
  await generateLargeXlsx(xlsxPath, { rows, cols })
  const rawPath = join(tempDir, 'spike-bytes-sheet.xml')
  await materializeRawSheet(xlsxPath, rawPath)
  const wasmPath = join(root, 'dist/xlsx-engine.wasm')
  const invoke = createInvoker(wasmPath, tempDir)
  const stateId = 'spike-bytes'

  let sawPartialChunkStep = false
  const first = invoke({
    command: 'spike_index_step',
    stateId,
    path: '/tmp/spike-bytes-sheet.xml',
    maxRows: 10_000,
    maxBytes: 3000,
  })
  if (!first.complete && first.rowsThisStep > 0 && first.rowsThisStep < 256) {
    sawPartialChunkStep = true
  }
  let last = first
  while (!last.complete) {
    last = invoke({
      command: 'spike_index_step',
      stateId,
      path: '/tmp/spike-bytes-sheet.xml',
      maxRows: 256,
      maxBytes: 16 * 1024 * 1024,
    })
  }
  assert.equal(sawPartialChunkStep, true, '小字节预算应停在 chunk 中间')
  assert.equal(last.rows, rows)
  assert.equal(last.cells, rows * cols)
  assert.equal(last.lastCell.row, rows - 1)
  assert.equal(last.lastCell.column, cols - 1)
  assert.equal(last.lastCell.value, `needle-${rows}`)
  const ended = invoke({ command: 'spike_end', stateId })
  assert.equal(ended.cleaned, true)
})
