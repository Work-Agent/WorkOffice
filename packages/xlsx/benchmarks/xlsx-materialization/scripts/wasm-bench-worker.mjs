// Production-like worker transport for the WASM benchmark harness.
// Runs WASI inside a worker_thread (same as packages/xlsx/src/engine/wasm-worker.ts).
import { parentPort, workerData } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import { WASI } from 'node:wasi'

const { wasmPath, workDir } = workerData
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
const exports = instance.exports
const memory = exports.memory
const alloc = exports.wasi_alloc
const free = exports.wasi_free
const call = exports.call
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let seq = 0

function invoke(request) {
  const payload = encoder.encode(
    JSON.stringify({ version: 1, requestId: `w${++seq}`, ...request }),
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
  if (outPtr + outLen > memory.buffer.byteLength) throw new Error('wasm 返回值越界')
  const out = new Uint8Array(outLen)
  out.set(new Uint8Array(memory.buffer, outPtr, outLen))
  if (outLen > 0) free(outPtr, outLen)
  const parsed = JSON.parse(decoder.decode(out))
  if (parsed.ok !== true) {
    const error = new Error(`${parsed.error?.code ?? 'wasm_error'}: ${parsed.error?.message ?? 'unknown'}`)
    error.code = parsed.error?.code
    throw error
  }
  return parsed.result
}

parentPort.on('message', (message) => {
  try {
    if (message?.type === 'grow') {
      memory.grow(message.pages)
      parentPort.postMessage({ id: message.id, ok: true, result: true, memoryBytes: memory.buffer.byteLength })
      return
    }
    if (message?.type === 'memory') {
      parentPort.postMessage({ id: message.id, ok: true, result: true, memoryBytes: memory.buffer.byteLength })
      return
    }
    const result = invoke(message.request)
    parentPort.postMessage({
      id: message.id,
      ok: true,
      result,
      memoryBytes: memory.buffer.byteLength,
    })
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      memoryBytes: memory.buffer.byteLength,
    })
  }
})
parentPort.postMessage({ type: 'ready', memoryBytes: memory.buffer.byteLength })
