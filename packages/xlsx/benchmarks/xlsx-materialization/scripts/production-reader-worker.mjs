// Production-like worker transport for Direct Reader acceptance.
// Runs one production wasm artifact in a worker_thread (same isolation as
// src/engine/wasm-worker.ts). Supports standard engine commands, single-frame
// export (for exact C0/Direct byte parity streaming), and an internal export
// loop for performance timing without benchmark-only hashes.
import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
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
let sessionHighWaterBytes = memory.buffer.byteLength
const hasAllocProbe =
  typeof exports.xlsx_alloc_live_bytes === 'function' &&
  typeof exports.xlsx_alloc_peak_bytes === 'function'

function readAllocStats() {
  if (!hasAllocProbe) return null
  return {
    liveBytes: Number(exports.xlsx_alloc_live_bytes()),
    peakBytes: Number(exports.xlsx_alloc_peak_bytes()),
    totalAllocatedBytes: Number(exports.xlsx_alloc_total_bytes?.() ?? 0),
    allocCount: Number(exports.xlsx_alloc_count?.() ?? 0),
    freeCount: Number(exports.xlsx_free_count?.() ?? 0),
  }
}

function noteMemory() {
  const size = memory.buffer.byteLength
  if (size > sessionHighWaterBytes) sessionHighWaterBytes = size
  return size
}

function copyOut(ptr, len) {
  if (ptr + len > memory.buffer.byteLength) throw new Error('wasm 返回值越界')
  const out = new Uint8Array(len)
  out.set(new Uint8Array(memory.buffer, ptr, len))
  return out
}

function invoke(request) {
  const payload = encoder.encode(JSON.stringify({ version: 1, requestId: `p-${++seq}`, ...request }))
  const ptr = alloc(payload.length)
  new Uint8Array(memory.buffer).set(payload, ptr)
  let returned
  try {
    returned = call(ptr, payload.length)
  } finally {
    free(ptr, payload.length)
  }
  noteMemory()
  const outPtr = Number(returned >> 32n)
  const outLen = Number(returned & 0xffffffffn)
  const out = copyOut(outPtr, outLen)
  if (outLen > 0) free(outPtr, outLen)
  const parsed = JSON.parse(decoder.decode(out))
  if (parsed.ok !== true) {
    const error = new Error(`${parsed.error?.code ?? 'wasm_error'}: ${parsed.error?.message ?? 'unknown'}`)
    error.code = parsed.error?.code
    throw error
  }
  return parsed.result
}

function readLastError() {
  const returned = exports.xlsx_export_last_error()
  if (returned === 0n) return null
  const ptr = Number(returned >> 32n)
  const len = Number(returned & 0xffffffffn)
  const text = decoder.decode(copyOut(ptr, len))
  free(ptr, len)
  return JSON.parse(text)
}

function exportRaw(exportId, maxBytes) {
  const idBytes = encoder.encode(exportId)
  const idPtr = alloc(idBytes.length)
  new Uint8Array(memory.buffer).set(idBytes, idPtr)
  let returned
  try {
    returned = exports.xlsx_export_next(idPtr, idBytes.length, maxBytes)
  } finally {
    free(idPtr, idBytes.length)
  }
  noteMemory()
  if (returned === 0n) return { frame: null, error: readLastError() }
  const ptr = Number(returned >> 32n)
  const len = Number(returned & 0xffffffffn)
  const frame = copyOut(ptr, len)
  free(ptr, len)
  return { frame, error: null }
}

parentPort.on('message', (message) => {
  try {
    if (message?.type === 'invoke') {
      const result = invoke(message.request)
      parentPort.postMessage({
        id: message.id,
        ok: true,
        result,
        memoryBytes: memory.buffer.byteLength,
        sessionHighWaterBytes,
      })
      return
    }
    if (message?.type === 'exportNext') {
      const beforeBytes = memory.buffer.byteLength
      const started = performance.now()
      const result = exportRaw(message.exportId, message.maxBytes ?? 0)
      const wasmMs = performance.now() - started
      if (!result.frame) {
        parentPort.postMessage({
          id: message.id,
          ok: true,
          frame: null,
          error: result.error,
          wasmMs,
          beforeBytes,
          afterBytes: memory.buffer.byteLength,
          memoryBytes: memory.buffer.byteLength,
          sessionHighWaterBytes,
        })
        return
      }
      const frame = result.frame
      parentPort.postMessage(
        {
          id: message.id,
          ok: true,
          frame,
          error: null,
          wasmMs,
          beforeBytes,
          afterBytes: memory.buffer.byteLength,
          memoryBytes: memory.buffer.byteLength,
          sessionHighWaterBytes,
        },
        [frame.buffer],
      )
      return
    }
    if (message?.type === 'allocReset') {
      if (hasAllocProbe) exports.xlsx_alloc_reset_peak?.()
      parentPort.postMessage({
        id: message.id,
        ok: true,
        result: readAllocStats(),
        memoryBytes: memory.buffer.byteLength,
        sessionHighWaterBytes,
      })
      return
    }
    if (message?.type === 'memory' || message?.type === 'allocStats') {
      parentPort.postMessage({
        id: message.id,
        ok: true,
        result: message.type === 'allocStats' ? readAllocStats() : true,
        memoryBytes: memory.buffer.byteLength,
        sessionHighWaterBytes,
      })
      return
    }
    throw new Error(`unknown worker message: ${message?.type}`)
  } catch (error) {
    parentPort.postMessage({
      id: message?.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      code: error?.code,
      memoryBytes: memory.buffer.byteLength,
      sessionHighWaterBytes,
    })
  }
})

parentPort.postMessage({
  type: 'ready',
  memoryBytes: memory.buffer.byteLength,
  abiVersion: Number(exports.xlsx_export_abi_version?.() ?? 0),
  allocProfile: hasAllocProbe,
})
