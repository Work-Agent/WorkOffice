// ─── wasm 引擎的工作线程入口 ──────────────────────────────────────────────
//
// 引擎调用（`open` / `read_range` / `recalc_cells` / `save_archive`）是同步
// WASM 调用：在 Electron 主进程里跑会卡死整个 UI（实测 500k 行小表 open 6s +
// 首个 range 11s）。所以把 WASI 实例放进 `node:worker_threads` 的工作线程，
// 主进程只负责转消息（`wasm.ts` 的 `invoke` / `exportNext` 变成异步等回复）。
//
// XRB1 导出（Phase 0.5）：`export_next` 走单独的二进制消息：
//   xlsx_export_next → 校验 ptr/len/memory → 复制到独立 Uint8Array →
//   wasi_free(ptr,len) → postMessage(transfer)。绝不 transfer WASM Memory 视图。
//   返回 0n 时，在同一轮 worker 内紧邻读取 xlsx_export_last_error() 并抛错。

import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { WASI } from 'node:wasi'

interface WorkerInit {
  readonly wasmPath: string
  /** host path of the temp directory preopened at /tmp */
  readonly workDir: string
}

const init = workerData as WorkerInit
const parent = parentPort
if (!parent) throw new Error('wasm-worker 只能在 worker_threads 里运行')

interface EngineError extends Error {
  code: string
}

function coded(code: string, message: string): EngineError {
  const error = new Error(message) as EngineError
  error.code = code
  return error
}

interface Booted {
  protocolVersion: number
  exportAbiVersion: number
  invoke: (request: Record<string, unknown>) => unknown
  exportNext: (exportId: string, maxBytes: number) => Uint8Array
}

function boot(): Booted {
  const file = readFileSync(init.wasmPath)
  const bytes = new Uint8Array(new ArrayBuffer(file.byteLength))
  bytes.set(file)
  const wasi = new WASI({
    version: 'preview1',
    preopens: { '/tmp': init.workDir },
    env: { TMPDIR: '/tmp' },
    returnOnExit: false,
  })
  const module = new WebAssembly.Module(bytes)
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: wasi.wasiImport,
  })
  wasi.initialize(instance)
  const exported = instance.exports as unknown as Record<string, unknown>
  for (const name of ['memory', '_initialize', 'call', 'wasi_alloc', 'wasi_free']) {
    if (exported[name] === undefined) throw coded('engine.unavailable', `wasm 缺少导出：${name}`)
  }
  const memory = exported['memory'] as WebAssembly.Memory
  const alloc = exported['wasi_alloc'] as (length: number) => number
  const free = exported['wasi_free'] as (ptr: number, length: number) => void
  const call = exported['call'] as (ptr: number, length: number) => bigint
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const protocolVersionFn = exported['xlsx_protocol_version'] as (() => number) | undefined
  const protocolVersion = Number(protocolVersionFn?.() ?? 0)
  const exportAbiVersionFn = exported['xlsx_export_abi_version'] as (() => number) | undefined
  const exportAbiVersion = Number(exportAbiVersionFn?.() ?? 0)
  const exportNextFn = exported['xlsx_export_next'] as
    | ((exportIdPtr: number, exportIdLen: number, maxBytes: number) => bigint)
    | undefined
  const exportLastErrorFn = exported['xlsx_export_last_error'] as (() => bigint) | undefined

  const view = (): Uint8Array => new Uint8Array(memory.buffer)

  /** 读取 packed(ptr<<32|len) 指向的 guest 缓冲区：复制后立即 wasi_free。 */
  function copyPacked(returned: bigint, label: string): Uint8Array {
    const ptr = Number(returned >> 32n)
    const len = Number(returned & 0xffffffffn)
    if (!Number.isSafeInteger(ptr) || !Number.isSafeInteger(len) || ptr < 0 || len < 0)
      throw coded('engine.abi-violation', `${label} 返回的 ptr/len 非法`)
    if (ptr + len > memory.buffer.byteLength)
      throw coded('engine.abi-violation', `${label} 返回缓冲区越界（${ptr}+${len}）`)
    const out = new Uint8Array(len)
    if (len > 0) out.set(view().subarray(ptr, ptr + len))
    if (len > 0) free(ptr, len)
    return out
  }

  function readLastError(): never {
    if (!exportLastErrorFn) throw coded('engine.unsupported', 'wasm 缺少 xlsx_export_last_error 导出')
    const returned = exportLastErrorFn()
    if (returned === 0n) throw coded('engine.export-failed', 'xlsx_export_next 返回 0n 且没有 last_error')
    const bytes = copyPacked(returned, 'xlsx_export_last_error')
    const text = decoder.decode(bytes)
    try {
      const parsed = JSON.parse(text) as { code?: unknown; message?: unknown }
      throw coded(
        typeof parsed.code === 'string' && parsed.code ? parsed.code : 'engine.export-failed',
        typeof parsed.message === 'string' ? parsed.message : text.slice(0, 200),
      )
    } catch (error) {
      if ((error as { code?: unknown })?.code) throw error
      throw coded('engine.export-failed', `last_error 非 JSON：${text.slice(0, 200)}`)
    }
  }

  function invoke(request: Record<string, unknown>): unknown {
    const payload = encoder.encode(JSON.stringify(request))
    const ptr = alloc(payload.length)
    if (!ptr) throw coded('engine.unavailable', 'wasi_alloc 返回 0')
    if (ptr + payload.length > memory.buffer.byteLength)
      throw coded('engine.unavailable', 'wasm 线性内存不足')
    view().set(payload, ptr)
    let returned: bigint
    try {
      returned = call(ptr, payload.length)
    } finally {
      free(ptr, payload.length)
    }
    const outPtr = Number(returned >> 32n)
    const outLen = Number(returned & 0xffffffffn)
    if (outPtr + outLen > memory.buffer.byteLength)
      throw coded('engine.unavailable', 'wasm 返回的响应越界')
    const text = decoder.decode(view().slice(outPtr, outPtr + outLen))
    if (outLen > 0) free(outPtr, outLen)
    let parsed: { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } }
    try {
      parsed = JSON.parse(text)
    } catch {
      throw coded('command.invalid', `wasm 引擎返回了非 JSON 响应：${text.slice(0, 120)}`)
    }
    if (parsed.ok !== true) {
      throw coded(
        parsed.error?.code ? `engine.${parsed.error.code}` : 'command.invalid',
        parsed.error?.message ?? 'wasm 引擎拒绝了该请求',
      )
    }
    return parsed.result
  }

  function exportNext(exportId: string, maxBytes: number): Uint8Array {
    if (!exportNextFn) throw coded('engine.unsupported', 'wasm 缺少 xlsx_export_next 导出')
    if (!Number.isFinite(maxBytes) || maxBytes < 0)
      throw coded('command.invalid', `maxBytes 非法：${String(maxBytes)}`)
    const idBytes = encoder.encode(exportId)
    const idPtr = alloc(idBytes.length)
    if (!idPtr) throw coded('engine.unavailable', 'wasi_alloc 返回 0')
    if (idPtr + idBytes.length > memory.buffer.byteLength)
      throw coded('engine.unavailable', 'wasm 线性内存不足')
    view().set(idBytes, idPtr)
    let returned: bigint
    try {
      returned = exportNextFn(idPtr, idBytes.length, Math.floor(maxBytes) >>> 0)
    } finally {
      free(idPtr, idBytes.length)
    }
    if (returned === 0n) readLastError()
    const frame = copyPacked(returned, 'xlsx_export_next')
    if (frame.byteLength < 64)
      throw coded('engine.abi-violation', `xlsx_export_next 返回帧过短（${frame.byteLength}）`)
    return frame
  }

  return { protocolVersion, exportAbiVersion, invoke, exportNext }
}

try {
  const engine = boot()
  parent.postMessage({
    type: 'ready',
    protocolVersion: engine.protocolVersion,
    exportAbiVersion: engine.exportAbiVersion,
  })
  parent.on(
    'message',
    (message: {
      id?: number
      request?: Record<string, unknown>
      type?: string
      exportId?: string
      maxBytes?: number
    }) => {
      if (!message || typeof message.id !== 'number') return
      if (message.type === 'export_next') {
        try {
          const data = engine.exportNext(String(message.exportId ?? ''), Number(message.maxBytes ?? 0))
          parent.postMessage(
            { type: 'export_next_reply', id: message.id, ok: true, data },
            [data.buffer as ArrayBuffer],
          )
        } catch (error) {
          const failure = error as Partial<EngineError>
          parent.postMessage({
            type: 'export_next_reply',
            id: message.id,
            ok: false,
            code: failure.code ?? 'engine.export-failed',
            message: failure.message ?? String(error),
          })
        }
        return
      }
      try {
        const result = engine.invoke(message.request ?? {})
        parent.postMessage({ type: 'reply', id: message.id, ok: true, result })
      } catch (error) {
        const failure = error as Partial<EngineError>
        parent.postMessage({
          type: 'reply',
          id: message.id,
          ok: false,
          code: failure.code ?? 'engine.unavailable',
          message: failure.message ?? String(error),
        })
      }
    },
  )
} catch (error) {
  const failure = error as Partial<EngineError>
  parent.postMessage({
    type: 'init-failed',
    code: failure.code ?? 'engine.init-failed',
    message: failure.message ?? String(error),
  })
}
