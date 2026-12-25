// 生产 Direct Reader 接入：真实 XCH2 损坏经 export_relation 映射为既有
// `读取 chunk 失败` → `export.session-lost`，且不泄漏 bench.* 错误码。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WASI } from 'node:wasi'
import { test } from 'node:test'

import { writeExportRelationFixture } from './helpers/export-relation-fixture.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const wasmPath = join(root, 'dist/xlsx-engine.wasm')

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
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    wasi_snapshot_preview1: wasi.wasiImport,
  })
  wasi.initialize(instance)
  const e = instance.exports
  const memory = e.memory
  const alloc = e.wasi_alloc
  const free = e.wasi_free
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let seq = 0
  const copyOut = (ptr, len) => {
    const out = new Uint8Array(len)
    out.set(new Uint8Array(memory.buffer, ptr, len))
    return out
  }
  const invoke = (request) => {
    const payload = encoder.encode(JSON.stringify({ version: 1, requestId: `d-${++seq}`, ...request }))
    const ptr = alloc(payload.length)
    new Uint8Array(memory.buffer).set(payload, ptr)
    const returned = e.call(ptr, payload.length)
    free(ptr, payload.length)
    const outPtr = Number(returned >> 32n)
    const outLen = Number(returned & 0xffffffffn)
    const text = decoder.decode(copyOut(outPtr, outLen))
    if (outLen > 0) free(outPtr, outLen)
    const parsed = JSON.parse(text)
    if (parsed.ok !== true) throw new Error(`${parsed.error?.code}: ${parsed.error?.message}`)
    return parsed.result
  }
  const exportNext = (exportId, maxBytes = 0) => {
    const id = encoder.encode(exportId)
    const ptr = alloc(id.length)
    new Uint8Array(memory.buffer).set(id, ptr)
    const returned = e.xlsx_export_next(ptr, id.length, maxBytes)
    free(ptr, id.length)
    if (returned !== 0n) {
      const framePtr = Number(returned >> 32n)
      const frameLen = Number(returned & 0xffffffffn)
      const out = copyOut(framePtr, frameLen)
      free(framePtr, frameLen)
      return { frame: out, error: null }
    }
    const last = e.xlsx_export_last_error()
    assert.notEqual(last, 0n)
    const ptr2 = Number(last >> 32n)
    const len2 = Number(last & 0xffffffffn)
    const text = decoder.decode(copyOut(ptr2, len2))
    free(ptr2, len2)
    return { frame: null, error: JSON.parse(text) }
  }
  return { invoke, exportNext }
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

test('Direct Reader 损坏 XCH2：映射读取 chunk 失败 → export.session-lost，不泄漏 bench.*', async () => {
  const work = await mkdtemp(join(tmpdir(), 'xlsx-direct-error-'))
  try {
    await writeExportRelationFixture(join(work, 'semantic.xlsx'))
    const invoker = createInvoker(work)
    const meta = invoker.invoke({ command: 'open', path: '/tmp/semantic.xlsx', progressive: false })
    const sheet = meta.sheets.find((item) => item.name === 'Data')
    assert.ok(sheet)
    const begin = (range) =>
      invoker.invoke({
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
        },
        columnTypes: [
          { column: 0, type: 'mixed' },
          { column: 1, type: 'utf8' },
        ],
        batchRows: 4,
        maxBytes: 4 * 1024 * 1024,
      })
    const first = begin({ startRow: 1, endRow: 2, startColumn: 0, endColumn: 1 })
    assert.ok(invoker.exportNext(first.exportId, 0).frame, '首次导出应建立 chunk cache')
    invoker.invoke({ command: 'export_relation_release', exportId: first.exportId })

    const chunks = findChunkFiles(work)
    assert.ok(chunks.length > 0, '应生成 XCH2 chunk 文件')
    // 将 Data 表 chunk 中字符串 "华东" 的首字节改为非法 UTF-8；落在窗口内/外都必须被拒绝。
    const dataChunk = chunks.find((path) => {
      const bytes = readFileSync(path)
      return bytes.includes(Buffer.from('华东', 'utf8')) || bytes.includes(Buffer.from('地区', 'utf8'))
    })
    assert.ok(dataChunk, '应找到含中文字符串的 Data chunk')
    const bytes = readFileSync(dataChunk)
    const marker = bytes.includes(Buffer.from('华东', 'utf8'))
      ? Buffer.from('华东', 'utf8')
      : Buffer.from('地区', 'utf8')
    const at = bytes.indexOf(marker)
    bytes[at] = 0xff
    writeFileSync(dataChunk, bytes)

    const second = begin({ startRow: 0, endRow: 5, startColumn: 0, endColumn: 1 })
    const result = invoker.exportNext(second.exportId, 0)
    assert.equal(result.frame, null, '损坏 chunk 必须 fail closed 返回 0n')
    assert.ok(result.error)
    assert.equal(result.error.code, 'export.session-lost')
    assert.match(result.error.message, /读取 chunk 失败/)
    assert.equal(/bench\./.test(JSON.stringify(result.error)), false)
    assert.equal(/direct/i.test(result.error.code), false)
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {})
  }
})
