// ─── wasm 引擎桥（node:wasi reactor + worker_threads） ─────────────────
//
// 一次 `call` 一个请求，JSON 进出（ABI 见 rust/xlsx-engine/wasm.rs）：
//   wasi_alloc(len) -> ptr / call(ptr,len) -> i64 / wasi_free(ptr,len)
//
// 五条硬约束：
//   1. **失败只降级**：wasm 缺失或初始化失败 → 返回 null，exec 走 TS 回退路径，
//      并在 RuntimeReport 里声明 `degraded:['engine-init-failed']`。
//   2. **guest 只看得到宿主临时区**：preopen `<tempDir>` → `/tmp`，`TMPDIR=/tmp`
//      （上游 `temp_dir()` / `canonicalize()` 就是按这套假设写的）。
//   3. **实例按目录缓存**：preopen 在实例化时固定，换目录就得重建 —— 所以调用方
//      必须传**稳定**的 `ctx.sessionDir`（宿主按插件提供的会话目录），不能传每次
//      调用都新建的 `ctx.tempDir`，否则每次读都要重开 + 重建索引（O(范围) 失效）。
//      引擎的 workbook session 也活在这个实例里，按 `(ref, version)` 过期由
//      sessions.ts 负责。
//   4. **不在主进程里同步跑**：引擎调用是同步 WASM（`wasm32-wasip1` 无原子指令，
//      索引在调用线程内联执行，`THREADS=false`）。实测 500k 行/21 MB 的工作簿
//      `open` 6.2 s、首个 `read_range` 11.5 s —— 跑在 Electron 主进程的事件循环上
//      会卡死整个界面。所以默认把 WASI 实例放进 `node:worker_threads` 工作线程
//      （`wasm-worker.ts` → `dist/wasm-worker.mjs`），`invoke` 变成等消息的 Promise；
//      worker 崩了只丢这一个请求、不带走主进程。
//   5. **主线程 fail closed（Node/WASI 安全门禁）**：Node v22 Windows 上主线程
//      直接运行 WASI 的大型 mixed 导出存在运行时敏感的 SIGSEGV 风险；主线程上
//      worker 缺失/启动失败必须返回明确原因（worker-unavailable / worker-init-failed），
//      禁止静默回退到进程内 WASI。已在 worker 线程内（isMainThread=false）时仍
//      允许进程内实例（该线程本身已经与主线程隔离）。

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, threadId } from 'node:worker_threads'

import { timeoutForCommand } from './limits'
import { getScope } from './scope'
import { resetSessions } from './sessions'
import type { EngineInvokeOptions, EngineTransport, EngineKind } from './transport'

/**
 * 产物路径。正常情况与 `exec.mjs` 同目录（`dist/xlsx-engine.wasm`）；
 * 产物与 `dist/engine.js` 同目录（诊断/测试入口）时退一级到 `../engine/`。
 */
export function wasmArtifactPath(): URL {
  const candidates = ['./xlsx-engine.wasm', '../engine/xlsx-engine.wasm']
  for (const relative of candidates) {
    const url = new URL(relative, import.meta.url)
    if (existsSync(url)) return url
  }
  return new URL(candidates[0], import.meta.url)
}

const REQUIRED_EXPORTS = ['memory', '_initialize', 'call', 'wasi_alloc', 'wasi_free']

export interface WasmEngine extends EngineTransport {
  readonly kind: 'wasm'
  exportAbiVersion(): number
}

export type WasmUnavailableReason =
  | 'module-missing'
  | 'wasi-unavailable'
  | 'init-failed'
  | 'abi-mismatch'
  | 'worker-unavailable'
  | 'worker-init-failed'

export interface WasmProbe {
  readonly ok: boolean
  readonly reason?: WasmUnavailableReason
  readonly detail?: string
  readonly protocolVersion?: number
  readonly exports?: string[]
}

interface PendingEntry {
  resolve(value: unknown): void
  reject(error: Error): void
  timer?: ReturnType<typeof setTimeout>
}

/**
 * 一代 wasm engine 实例的完整资源所有权：worker / runtimeDir / pending / engineRef。
 * 所有异步回调只操作自己的 generation，不再直接清全局 session 或其他实例的资源。
 */
interface EngineGeneration {
  readonly id: number
  readonly key: string
  readonly runtimeDir: string
  worker: Worker | null
  alive: boolean
  disposed: boolean
  intentional: boolean
  engineRef: WasmEngine | null
  readonly pending: Map<number, PendingEntry>
  disposePromise: Promise<void> | null
}

let cached: { key: string; engine: EngineTransport; generation: EngineGeneration } | null = null
let activeGeneration: EngineGeneration | null = null
/** 进程内单调递增：同一 pid/线程里重建实例时目录名不重复（旧 worker 异步退出不会误删新目录）。 */
let runtimeSeq = 0

/** 删掉某一代实例自己的临时目录；只在确认该代 worker 已终止后调用。 */
async function cleanupRuntimeDir(target: string | null, context: string): Promise<void> {
  if (!target) return
  try {
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch (error) {
    try {
      rmSync(target, { recursive: true, force: true })
    } catch (fallbackError) {
      // 不再静默吞掉清理失败：发诊断事件（宿主可观测），但不让它拖垮主流程。
      emitEngineEvent('engine-cleanup-failed', {
        engine: 'wasm',
        context,
        dir: target,
        message: error instanceof Error ? error.message : String(error),
        fallbackMessage: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      })
    }
  }
}

function clearPending(gen: EngineGeneration): void {
  for (const entry of gen.pending.values()) {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
  }
  gen.pending.clear()
}

interface DisposeOptions {
  intentional: boolean
  reason: Error
  eventReason?: 'crash' | 'timeout' | 'kill'
  detail?: string
  emitEvent?: boolean
}

/**
 * 失效一代 engine：同步标记 dead / 清 pending / 清该 engine 的独立 session registry；
 * worker 必须在 terminate 完成后才清理自己的 runtimeDir；旧 generation 的事件不会再影响新实例。
 */
function disposeGeneration(gen: EngineGeneration, options: DisposeOptions): Promise<void> {
  if (!gen.disposed) {
    gen.disposed = true
    gen.alive = false
    gen.intentional = options.intentional
    if (cached?.generation === gen) cached = null
    if (activeGeneration === gen) activeGeneration = null
    // 先失败待决请求
    for (const entry of gen.pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.timer = undefined
      entry.reject(options.reason)
    }
    gen.pending.clear()
    // 只清这一代 engine 自己的 session；旧 worker 异步退出不得清掉新 engine 的 session
    if (gen.engineRef) resetSessions(gen.engineRef)
    if (options.emitEvent !== false && !options.intentional && options.eventReason) {
      emitEngineEvent('engine-crashed', {
        engine: 'wasm',
        reason: options.eventReason,
        ...(options.detail === undefined || options.detail === '' ? {} : { message: options.detail }),
      })
    }
    const context = options.eventReason ?? (options.intentional ? 'reset' : 'shutdown')
    const worker = gen.worker
    if (worker) {
      gen.disposePromise = worker
        .terminate()
        .catch(() => undefined)
        .then(() => cleanupRuntimeDir(gen.runtimeDir, context))
    } else {
      gen.disposePromise = cleanupRuntimeDir(gen.runtimeDir, context)
    }
  }
  return gen.disposePromise ?? Promise.resolve()
}

function effectiveTempDir(tempDir: string | undefined): string {
  return tempDir && tempDir.length > 0 ? tempDir : tmpdir()
}

function coded(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

/** 引擎事件（崩溃/超时）→ `<pluginId>/events`；资源 worker/测试 fake scope 无 events 时静默跳过。 */
function emitEngineEvent(name: string, data: Record<string, unknown>): void {
  try {
    const scope = getScope() as unknown as {
      events?: { emit?: (name: string, data?: unknown) => void }
    }
    if (typeof scope?.events?.emit === 'function') scope.events.emit(name, data)
  } catch {
    /* 资源 worker 线程没有 scope */
  }
}

function readWasmBytes(): Uint8Array<ArrayBuffer> | null {
  try {
    // 拷进自有 ArrayBuffer：Node 的 Buffer 是 ArrayBufferLike（可能是
    // SharedArrayBuffer），不满足 WebAssembly.BufferSource 的类型约束。
    const file = readFileSync(wasmArtifactPath())
    const bytes = new Uint8Array(new ArrayBuffer(file.byteLength))
    bytes.set(file)
    return bytes
  } catch {
    return null
  }
}

/** 临时区里落文件（主进程侧 fs，worker 读同一目录）。 */
function tempWriter(workDir: string): WasmEngine['writeTemp'] {
  return async (fileName, content) => {
    const hostPath = join(workDir, fileName)
    await mkdir(workDir, { recursive: true })
    await writeFile(hostPath, content)
    return `/tmp/${fileName}`
  }
}

type WorkerStartResult =
  | { ok: true; engine: WasmEngine; worker: Worker }
  | { ok: false; reason: 'worker-unavailable' | 'worker-init-failed'; detail: string }

/**
 * 工作线程版：WASI 实例活在 worker 里，`invoke` 发消息等回复。
 * 失败返回结构化 failure；主线程调用方必须 fail closed，不得回退进程内 WASI。
 * 所有异步事件都绑定到传入的 generation；生命周期 listener 从创建 worker 起就常驻，
 * 不存在 ready 之后才挂 exit/error 的竞态窗口。
 */
async function startWorkerEngine(
  gen: EngineGeneration,
  wasmPath: string,
): Promise<WorkerStartResult> {
  const workerUrl = new URL('./wasm-worker.mjs', import.meta.url)
  const workerFile = fileURLToPath(workerUrl)
  if (!existsSync(workerFile)) {
    return {
      ok: false,
      reason: 'worker-unavailable',
      detail: `缺少 wasm worker 产物：${workerFile}`,
    }
  }
  let worker: Worker
  try {
    worker = new Worker(workerUrl, { workerData: { wasmPath, workDir: gen.runtimeDir } })
  } catch (error) {
    return {
      ok: false,
      reason: 'worker-init-failed',
      detail: `创建 wasm worker 失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  gen.worker = worker

  let nextId = 0
  let booted = false
  let settled = false
  let deathDetail: string | null = null
  let bootResolve!: (
    value: { protocolVersion: number; exportAbiVersion: number } | { failure: string },
  ) => void
  const ready = new Promise<
    { protocolVersion: number; exportAbiVersion: number } | { failure: string }
  >((resolve) => {
    bootResolve = resolve
  })
  const finishBoot = (
    value: { protocolVersion: number; exportAbiVersion: number } | { failure: string },
  ): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    bootResolve(value)
  }
  const failBoot = (failure: string): void => {
    if (!settled) finishBoot({ failure })
  }
  const onMessage = (message: {
    type?: string
    id?: number
    ok?: boolean
    result?: unknown
    data?: Uint8Array
    code?: string
    message?: string
    protocolVersion?: number
    exportAbiVersion?: number
  }): void => {
    if (!booted) {
      if (message?.type === 'ready') {
        booted = true
        finishBoot({
          protocolVersion: Number(message.protocolVersion ?? 0),
          exportAbiVersion: Number(message.exportAbiVersion ?? 0),
        })
      } else if (message?.type === 'init-failed') {
        failBoot(
          `wasm worker 初始化失败：${message.code ?? 'engine.init-failed'}${message.message ? `: ${message.message}` : ''}`,
        )
      }
      return
    }
    if (
      (message?.type !== 'reply' && message?.type !== 'export_next_reply') ||
      typeof message.id !== 'number'
    )
      return
    const request = gen.pending.get(message.id)
    if (!request) return
    gen.pending.delete(message.id)
    if (request.timer !== undefined) clearTimeout(request.timer)
    request.timer = undefined
    if (gen.pending.size === 0) worker.unref()
    if (message.ok === true) {
      if (message.type === 'export_next_reply') {
        if (!(message.data instanceof Uint8Array)) {
          request.reject(coded('engine.abi-violation', 'worker 返回的导出帧不是 Uint8Array'))
          return
        }
        request.resolve(message.data)
      } else {
        request.resolve(message.result)
      }
    } else {
      request.reject(coded(message.code ?? 'engine.unavailable', message.message ?? 'wasm 引擎拒绝了该请求'))
    }
  }
  const onWorkerError = (error: Error): void => {
    const detail = error instanceof Error ? error.message : String(error)
    if (!booted) {
      failBoot(`wasm worker 错误：${detail}`)
      return
    }
    deathDetail = detail
    if (!gen.disposed) {
      void disposeGeneration(gen, {
        intentional: false,
        reason: coded(
          'engine.crashed',
          `wasm 引擎线程已退出${detail === '' ? '' : `：${detail}`}（大文件可能超出引擎内存预算）`,
        ),
        eventReason: 'crash',
        detail,
      })
    }
  }
  const onWorkerExit = (code: number): void => {
    const detail = code === 0 ? '' : `exit ${code}`
    if (!booted) {
      failBoot(`wasm worker 提前退出（${detail === '' ? 'exit 0' : detail}）`)
      return
    }
    if (detail !== '' && deathDetail === null) deathDetail = detail
    if (gen.disposed) return
    const messageDetail = deathDetail ?? ''
    void disposeGeneration(gen, {
      intentional: false,
      reason: coded(
        'engine.crashed',
        `wasm 引擎线程已退出${messageDetail === '' ? '' : `：${messageDetail}`}（大文件可能超出引擎内存预算）`,
      ),
      eventReason: 'crash',
      detail: messageDetail,
    })
  }
  const timer = setTimeout(
    () => failBoot('wasm worker 初始化超时（30s）'),
    30_000,
  )
  // 从创建起常驻：避免 ready 之后、engine 返回之前 worker 退出的漏事件窗口。
  worker.on('message', onMessage)
  worker.on('error', onWorkerError)
  worker.on('exit', onWorkerExit)

  const readyResult = await ready
  if ('failure' in readyResult) {
    await disposeGeneration(gen, {
      intentional: true,
      reason: coded('engine.init-failed', readyResult.failure),
      eventReason: 'kill',
      detail: readyResult.failure,
      emitEvent: false,
    })
    return { ok: false, reason: 'worker-init-failed', detail: readyResult.failure }
  }
  if (gen.disposed || deathDetail !== null || !gen.alive) {
    const detail = deathDetail ?? 'wasm worker 就绪后立即退出'
    await disposeGeneration(gen, {
      intentional: true,
      reason: coded('engine.init-failed', detail),
      eventReason: 'kill',
      detail,
      emitEvent: false,
    })
    return { ok: false, reason: 'worker-init-failed', detail }
  }
  const protocolVersion = readyResult.protocolVersion
  const exportAbiVersion = readyResult.exportAbiVersion

  const engine: WasmEngine = {
    kind: 'wasm',
    tempDir: gen.runtimeDir,
    background: true,
    protocolVersion: () => protocolVersion,
    exportAbiVersion: () => exportAbiVersion,
    guestPath: (fileName) => `/tmp/${fileName}`,
    writeTemp: tempWriter(gen.runtimeDir),
    invoke<T>(request: Record<string, unknown>, opts?: EngineInvokeOptions): Promise<T> {
      if (!gen.alive || gen.disposed)
        return Promise.reject(coded('engine.crashed', 'wasm 引擎线程已退出（大文件可能超出引擎内存预算）'))
      const id = ++nextId
      const command = typeof request['command'] === 'string' ? request['command'] : ''
      const timeoutMs = opts?.timeoutMs ?? timeoutForCommand(command)
      return new Promise<T>((resolve, reject) => {
        const entry: PendingEntry = { resolve: resolve as (value: unknown) => void, reject }
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            const failure = coded(
              'engine.timeout',
              `wasm 引擎请求超时：${command || 'unknown'} 超过 ${timeoutMs} ms`,
            )
            void disposeGeneration(gen, {
              intentional: false,
              reason: failure,
              eventReason: 'timeout',
              detail: `${command || 'unknown'} > ${timeoutMs}ms`,
            })
          }, timeoutMs)
        }
        gen.pending.set(id, entry)
        worker.ref()
        try {
          worker.postMessage({ id, request })
        } catch (error) {
          gen.pending.delete(id)
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          entry.timer = undefined
          if (gen.pending.size === 0) worker.unref()
          const failure = coded(
            'engine.crashed',
            `wasm 引擎请求发送失败：${error instanceof Error ? error.message : String(error)}`,
          )
          void disposeGeneration(gen, {
            intentional: false,
            reason: failure,
            eventReason: 'crash',
            detail: error instanceof Error ? error.message : String(error),
          })
          reject(failure)
        }
      })
    },
    exportNext(exportId: string, maxBytes: number, opts?: EngineInvokeOptions): Promise<Uint8Array> {
      if (!gen.alive || gen.disposed)
        return Promise.reject(coded('engine.crashed', 'wasm 引擎线程已退出（大文件可能超出引擎内存预算）'))
      if (!exportAbiVersion)
        return Promise.reject(coded('engine.unsupported', 'wasm 缺少 xlsx_export_next 导出（旧产物）'))
      const id = ++nextId
      const timeoutMs = opts?.timeoutMs ?? timeoutForCommand('export_relation_next')
      return new Promise<Uint8Array>((resolve, reject) => {
        const entry: PendingEntry = { resolve: resolve as (value: unknown) => void, reject }
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            const failure = coded(
              'engine.timeout',
              `wasm 引擎导出请求超时：exportNext 超过 ${timeoutMs} ms`,
            )
            void disposeGeneration(gen, {
              intentional: false,
              reason: failure,
              eventReason: 'timeout',
              detail: `exportNext > ${timeoutMs}ms`,
            })
          }, timeoutMs)
        }
        gen.pending.set(id, entry)
        worker.ref()
        try {
          worker.postMessage({
            type: 'export_next',
            id,
            exportId,
            maxBytes: Math.max(0, Math.floor(Number(maxBytes) || 0)),
          })
        } catch (error) {
          gen.pending.delete(id)
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          entry.timer = undefined
          if (gen.pending.size === 0) worker.unref()
          const failure = coded(
            'engine.crashed',
            `wasm 引擎导出请求发送失败：${error instanceof Error ? error.message : String(error)}`,
          )
          void disposeGeneration(gen, {
            intentional: false,
            reason: failure,
            eventReason: 'crash',
            detail: error instanceof Error ? error.message : String(error),
          })
          reject(failure)
        }
      })
    },
  }
  gen.engineRef = engine
  worker.unref()
  return { ok: true, engine, worker }
}

/**
 * 进程内版（worker 不可用时的回退，也是 tests 里不启线程时的兜底）。
 * 调用是同步的：会阻塞当前事件循环，仅在没有 worker 路径时使用。
 */
async function createInProcessEngine(
  bytes: Uint8Array<ArrayBuffer>,
  workDir: string,
): Promise<WasmEngine | null> {
  let WASI: typeof import('node:wasi').WASI
  try {
    ;({ WASI } = await import('node:wasi'))
  } catch {
    // 例如宿主的 Electron/Node 没有 WASI（需要实测）：这不是"插件坏掉"，
    // 只是执行底座降级，`degraded` 里会写清原因。
    lastFailure = 'wasi-unavailable'
    lastFailureDetail = '当前运行时无法加载 node:wasi'
    return null
  }

  try {
    const wasi = new WASI({
      version: 'preview1',
      preopens: { '/tmp': workDir },
      env: { TMPDIR: '/tmp' },
      returnOnExit: false,
    })
    // compile + instantiate(module)：imports 走 wasi.wasiImport；reactor 用
    // `initialize`（不是 `start` —— 那是 command module 的语义）。
    const module = await WebAssembly.compile(bytes)
    const instance = await WebAssembly.instantiate(module, {
      wasi_snapshot_preview1: wasi.wasiImport,
    })
    wasi.initialize(instance)
    const exported = instance.exports as unknown as Record<string, unknown>
    for (const name of REQUIRED_EXPORTS)
      if (exported[name] === undefined) {
        lastFailure = 'abi-mismatch'
        lastFailureDetail = `wasm 缺少导出：${name}`
        return null
      }

    const memory = exported['memory'] as WebAssembly.Memory
    const alloc = exported['wasi_alloc'] as (length: number) => number
    const free = exported['wasi_free'] as (ptr: number, length: number) => void
    const call = exported['call'] as (ptr: number, length: number) => bigint
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()

    const protocolVersionFn = exported['xlsx_protocol_version'] as
      | (() => number)
      | undefined
    const exportAbiVersionFn = exported['xlsx_export_abi_version'] as
      | (() => number)
      | undefined
    const exportNextFn = exported['xlsx_export_next'] as
      | ((exportIdPtr: number, exportIdLen: number, maxBytes: number) => bigint)
      | undefined
    const exportLastErrorFn = exported['xlsx_export_last_error'] as
      | (() => bigint)
      | undefined
    const view = (): Uint8Array => new Uint8Array(memory.buffer)
    const copyPacked = (returned: bigint, label: string): Uint8Array => {
      const outPtr = Number(returned >> 32n)
      const outLen = Number(returned & 0xffffffffn)
      if (!Number.isSafeInteger(outPtr) || !Number.isSafeInteger(outLen) || outPtr < 0 || outLen < 0)
        throw coded('engine.abi-violation', `${label} 返回的 ptr/len 非法`)
      if (outPtr + outLen > memory.buffer.byteLength)
        throw coded('engine.abi-violation', `${label} 返回缓冲区越界`)
      const out = new Uint8Array(outLen)
      if (outLen > 0) out.set(view().subarray(outPtr, outPtr + outLen))
      if (outLen > 0) free(outPtr, outLen)
      return out
    }
    const readLastError = (): never => {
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
    return {
      kind: 'wasm',
      tempDir: workDir,
      background: false,
      protocolVersion: () => Number(protocolVersionFn?.() ?? 0),
      exportAbiVersion: () => Number(exportAbiVersionFn?.() ?? 0),
      guestPath: (fileName) => `/tmp/${fileName}`,
      writeTemp: tempWriter(workDir),
      async exportNext(exportId: string, maxBytes: number, _opts?: EngineInvokeOptions): Promise<Uint8Array> {
        if (!exportNextFn) throw coded('engine.unsupported', 'wasm 缺少 xlsx_export_next 导出')
        const idBytes = encoder.encode(exportId)
        const idPtr = alloc(idBytes.length)
        if (!idPtr) throw coded('engine.unavailable', 'wasi_alloc 返回 0')
        if (idPtr + idBytes.length > memory.buffer.byteLength)
          throw coded('engine.unavailable', 'wasm 线性内存不足')
        view().set(idBytes, idPtr)
        let returned: bigint
        try {
          returned = exportNextFn(idPtr, idBytes.length, Math.max(0, Math.floor(Number(maxBytes) || 0)) >>> 0)
        } finally {
          free(idPtr, idBytes.length)
        }
        if (returned === 0n) readLastError()
        const frame = copyPacked(returned, 'xlsx_export_next')
        if (frame.byteLength < 64)
          throw coded('engine.abi-violation', `xlsx_export_next 返回帧过短（${frame.byteLength}）`)
        return frame
      },
      async invoke<T>(request: Record<string, unknown>, _opts?: EngineInvokeOptions): Promise<T> {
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
        if (parsed.ok !== true)
          throw coded(
            parsed.error?.code ? `engine.${parsed.error.code}` : 'command.invalid',
            parsed.error?.message ?? 'wasm 引擎拒绝了该请求',
          )
        return parsed.result as T
      },
    }
  } catch (error) {
    lastFailure = 'init-failed'
    lastFailureDetail = `进程内 WASI 初始化失败：${error instanceof Error ? error.message : String(error)}`
    return null
  }
}

/**
 * 加载（或复用）wasm 引擎。任何失败都返回 null —— 调用方据此回退，
 * 不要在这里抛：wasm 可用性是能力位，不是错误。
 */
export async function loadWasmEngine(tempDir: string | undefined): Promise<EngineTransport | null> {
  return (await loadWasmEngineWithReason(tempDir)).engine
}

/** 当前引擎形态（诊断/status 用）：wasm / null。 */
export function activeEngineKind(): EngineKind | null {
  return cached?.engine.kind ?? null
}

/** 当前/预期的引擎形态（唯一实现是 wasm）。 */
export function engineKindNow(): EngineKind {
  return activeEngineKind() ?? 'wasm'
}

/** 宿主能力位：单线程 wasm 构建尚无 progressive / 真取消。 */
export function engineDegradedReasons(): string[] {
  return ['single-thread-full-index', 'cancel-unavailable']
}

let lastFailure: WasmUnavailableReason | null = null
let lastFailureDetail: string | null = null

/** 降级原因（诊断用）：区分"没有产物"和"宿主没有 node:wasi"。 */
export function wasmUnavailableReason(): WasmUnavailableReason | null {
  return lastFailure
}

/** 降级细节（诊断用）：worker 初始化失败/缺失的具体原因。 */
export function wasmUnavailableDetail(): string | null {
  return lastFailureDetail
}

/** 给错误消息使用的诊断标签：`reason` 或 `reason: detail`。 */
export function wasmUnavailableLabel(): string {
  const reason = lastFailure ?? 'engine-unavailable'
  return lastFailureDetail ? `${reason}: ${lastFailureDetail}` : reason
}

async function loadWasmEngineWithReason(
  tempDir: string | undefined,
): Promise<{ engine: EngineTransport | null }> {
  const dir = effectiveTempDir(tempDir)
  if (cached?.key === dir && !cached.generation.disposed) {
    lastFailure = null
    lastFailureDetail = null
    return { engine: cached.engine }
  }
  if (cached) {
    // W3：切换 tempDir 时先完整关闭旧实例（terminate → cleanup），不能留下孤儿 worker/runtimeDir。
    const previous = cached.generation
    cached = null
    if (activeGeneration === previous) activeGeneration = null
    await disposeGeneration(previous, {
      intentional: true,
      reason: coded('engine.crashed', 'wasm 引擎已切换到新的临时目录'),
      eventReason: 'kill',
      detail: 'tempDir-switch',
      emitEvent: false,
    })
  }

  // WASI 的 preopen 在实例化时就打开目录，目录不存在直接 init 失败 —— 而宿主
  // 的 `scope.tempDir`（`plugins/tmp/<id>`）默认不会预先创建（真实现场：
  // WorkStudio 的 xlsx 一直因此降级到 TS 解析，页面永远拿不到引擎 meta）。
  // 这里自己建；建不出来（权限/只读）再退回系统临时目录，绝不让它拖垮引擎。
  let workDir = dir
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    workDir = tmpdir()
  }

  const wasmPath = wasmArtifactPath()
  if (!existsSync(wasmPath)) {
    lastFailure = 'module-missing'
    lastFailureDetail = `缺少 wasm 产物：${fileURLToPath(wasmPath)}`
    return { engine: null }
  }

  // 每次实例一个独立子目录：会话副本与引擎分块缓存（大文件可达数百 MB）落这里，
  // reset/崩溃时整目录删掉；按 pid+线程区分，避免进程内/资源 worker 互删。
  const generationId = ++runtimeSeq
  const runtimeDir = join(
    workDir,
    `runtime-${process.pid}-${isMainThread ? 'main' : `t${threadId}`}-${generationId}`,
  )
  try {
    mkdirSync(runtimeDir, { recursive: true })
  } catch {
    /* preopen 失败会在引擎初始化里暴露 */
  }
  const gen: EngineGeneration = {
    id: generationId,
    key: dir,
    runtimeDir,
    worker: null,
    alive: true,
    disposed: false,
    intentional: false,
    engineRef: null,
    pending: new Map(),
    disposePromise: null,
  }
  activeGeneration = gen

  // 主线程强制 worker_threads：Node/WASI 主线程直接执行在大文件上存在已确认的
  // 运行时风险；worker 缺失/初始化失败必须 fail closed，不能静默回退进程内 WASI。
  if (isMainThread) {
    const started = await startWorkerEngine(gen, fileURLToPath(wasmPath))
    if (started.ok) {
      gen.engineRef = started.engine
      cached = { key: dir, engine: started.engine, generation: gen }
      lastFailure = null
      lastFailureDetail = null
      return { engine: started.engine }
    }
    await disposeGeneration(gen, {
      intentional: true,
      reason: coded('engine.init-failed', started.detail),
      eventReason: 'kill',
      detail: started.detail,
      emitEvent: false,
    })
    lastFailure = started.reason
    lastFailureDetail = started.detail
    return { engine: null }
  }

  // 已在 worker 线程内（资源检索 worker / 测试）：线程本身已隔离主线程，
  // 保留进程内 WASI 路径（与主线程 Node/WASI 风险路径区分）。
  const bytes = readWasmBytes()
  if (!bytes) {
    await disposeGeneration(gen, {
      intentional: true,
      reason: coded('engine.init-failed', '缺少 wasm 产物'),
      eventReason: 'kill',
      detail: 'module-missing',
      emitEvent: false,
    })
    lastFailure = 'module-missing'
    lastFailureDetail = `缺少 wasm 产物：${fileURLToPath(wasmPath)}`
    return { engine: null }
  }
  const engine = await createInProcessEngine(bytes, runtimeDir)
  if (!engine) {
    await disposeGeneration(gen, {
      intentional: true,
      reason: coded('engine.init-failed', lastFailureDetail ?? '进程内 WASI 初始化失败'),
      eventReason: 'kill',
      detail: lastFailureDetail ?? 'init-failed',
      emitEvent: false,
    })
    return { engine: null }
  }
  gen.engineRef = engine
  cached = { key: dir, engine, generation: gen }
  lastFailure = null
  lastFailureDetail = null
  return { engine }
}

/** 探活：加载 + 协议版本断言，不抛异常。 */
export async function probeWasm(tempDir: string | undefined): Promise<WasmProbe> {
  const engine = await loadWasmEngine(tempDir)
  if (!engine)
    return {
      ok: false,
      reason: lastFailure ?? 'init-failed',
      ...(lastFailureDetail ? { detail: lastFailureDetail } : {}),
    }
  // 直接调导出读协议版本：比发一个请求便宜，而且失败能区分"ABI 不对"。
  const protocolVersion = engine.protocolVersion()
  if (protocolVersion !== 1)
    return { ok: false, reason: 'abi-mismatch', protocolVersion }
  return { ok: true, protocolVersion }
}

/** 测试/诊断用：丢掉缓存的实例（同步失效 generation，异步 terminate 后清理自己的 runtime 目录）。 */
export function resetWasmEngine(): void {
  const gen = activeGeneration ?? cached?.generation ?? null
  cached = null
  if (activeGeneration === gen) activeGeneration = null
  if (!gen) {
    resetSessions()
    return
  }
  const previous = gen.engineRef
  if (previous && typeof previous.close === 'function') {
    try {
      void Promise.resolve(previous.close()).catch(() => undefined)
    } catch {
      /* ignore */
    }
  }
  // 同步标记旧 generation 失效并清自己的 session；旧 worker 后续 exit/error 不再影响新实例。
  void disposeGeneration(gen, {
    intentional: true,
    reason: coded('engine.crashed', 'wasm 引擎已重置'),
    eventReason: 'kill',
    detail: 'reset',
    emitEvent: false,
  })
}

/** 测试/诊断用：强制终止当前工作线程（模拟崩溃），观察 onDeath 自愈链路。 */
export async function killActiveWorkerForTest(): Promise<void> {
  const gen = activeGeneration
  if (!gen?.worker) return
  await gen.worker.terminate().catch(() => undefined)
  // terminate 的 'exit' 事件异步触发 disposeGeneration；等它完成清理。
  await new Promise((resolve) => setImmediate(resolve))
  if (gen.disposePromise) await gen.disposePromise.catch(() => undefined)
}
