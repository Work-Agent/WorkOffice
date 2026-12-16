// ─── wasm 引擎的工作线程入口 ──────────────────────────────────────────────
//
// 引擎调用（`open` / `read_range` / `recalc_cells` / `save_archive`）是同步
// WASM 调用：在 Electron 主进程里跑会卡死整个 UI（实测 500k 行小表 open 6s +
// 首个 range 11s）。所以把 WASI 实例放进 `node:worker_threads` 的工作线程，
// 主进程只负责转 JSON 消息（`wasm.ts` 的 `invoke` 变成异步等回复）。
//
// wasm32-wasip1 单线程构建里引擎的索引是内联跑的（`THREADS=false`，不支持
// progressive），一次 `open`/`read_range` 可能长达几十秒 —— 放进工作线程后
// 至少不阻塞主进程的事件循环；worker 崩了也只丢这一个请求，不带走主进程。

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

function boot(): { protocolVersion: number; invoke: (request: Record<string, unknown>) => unknown } {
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

  function invoke(request: Record<string, unknown>): unknown {
    const payload = encoder.encode(JSON.stringify(request))
    const ptr = alloc(payload.length)
    if (!ptr) throw coded('engine.unavailable', 'wasi_alloc 返回 0')
    const view = () => new Uint8Array(memory.buffer)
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
  return { protocolVersion, invoke }
}

try {
  const engine = boot()
  parent.postMessage({ type: 'ready', protocolVersion: engine.protocolVersion })
  parent.on('message', (message: { id: number; request: Record<string, unknown> }) => {
    if (!message || typeof message.id !== 'number') return
    try {
      const result = engine.invoke(message.request)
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
  })
} catch (error) {
  const failure = error as Partial<EngineError>
  parent.postMessage({
    type: 'init-failed',
    code: failure.code ?? 'engine.init-failed',
    message: failure.message ?? String(error),
  })
}
