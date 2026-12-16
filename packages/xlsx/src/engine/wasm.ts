// ─── wasm 引擎桥（node:wasi reactor + worker_threads） ─────────────────
//
// 一次 `call` 一个请求，JSON 进出（ABI 见 rust/xlsx-engine/wasm.rs）：
//   wasi_alloc(len) -> ptr / call(ptr,len) -> i64 / wasi_free(ptr,len)
//
// 四条硬约束：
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
//      worker 崩了只丢这一个请求、不带走主进程。worker 启动失败时退回进程内直跑。

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, threadId } from 'node:worker_threads'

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

export interface WasmEngine {
  readonly tempDir: string
  /** 引擎声明的协议版本（`xlsx_protocol_version` 导出，宿主侧 0 成本断言）。 */
  protocolVersion(): number
  /** 宿主路径 → guest 路径（只允许临时区内的文件）。 */
  guestPath(fileName: string): string
  /** 在临时区里落一个 guest 可见的文件，返回 guest 路径。 */
  writeTemp(fileName: string, content: string | Uint8Array): Promise<string>
  /** 发一个请求；`ok !== true` 时抛带 code 的错误。 */
  invoke<T = unknown>(request: Record<string, unknown>): Promise<T>
}

export type WasmUnavailableReason =
  | 'module-missing'
  | 'wasi-unavailable'
  | 'init-failed'
  | 'abi-mismatch'

export interface WasmProbe {
  readonly ok: boolean
  readonly reason?: WasmUnavailableReason
  readonly protocolVersion?: number
  readonly exports?: string[]
}

let cached: { key: string; engine: WasmEngine } | null = null
/** 当前活跃的工作线程（reset 时终止）。 */
let activeWorker: Worker | null = null
/** 本次实例的临时根目录（会话副本 + 引擎分块缓存，reset/崩溃时整目录清掉）。 */
let activeRuntimeDir: string | null = null
/** 进程内单调递增：同一 pid/线程里重建实例时目录名不重复（旧 worker 异步退出不会误删新目录）。 */
let runtimeSeq = 0

/** 删掉某个实例的临时目录：大文件的分块缓存可达几百 MB —— 不清理就堆在插件临时区里。 */
function cleanupRuntimeDir(dir?: string): void {
  const target = dir ?? activeRuntimeDir
  if (dir === undefined) activeRuntimeDir = null
  else if (activeRuntimeDir === dir) activeRuntimeDir = null
  if (!target) return
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    /* 清理失败不致命，宿主会清临时区 */
  }
}

function effectiveTempDir(tempDir: string | undefined): string {
  return tempDir && tempDir.length > 0 ? tempDir : tmpdir()
}

function coded(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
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

/**
 * 工作线程版：WASI 实例活在 worker 里，`invoke` 发消息等回复。
 * 失败返回 null（调用方退回进程内实现或降级）。
 */
async function startWorkerEngine(
  wasmPath: string,
  workDir: string,
): Promise<{ engine: WasmEngine; worker: Worker } | null> {
  const workerUrl = new URL('./wasm-worker.mjs', import.meta.url)
  if (!existsSync(fileURLToPath(workerUrl))) return null
  let worker: Worker
  try {
    worker = new Worker(workerUrl, { workerData: { wasmPath, workDir } })
  } catch {
    return null
  }
  const protocolVersion = await new Promise<number | null>((resolve) => {
    let settled = false
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.off('message', onMessage)
      worker.off('error', onError)
      worker.off('exit', onExit)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 30_000)
    const onMessage = (message: { type?: string; protocolVersion?: number }): void => {
      if (message?.type === 'ready') finish(Number(message.protocolVersion ?? 0))
      else if (message?.type === 'init-failed') finish(null)
    }
    const onError = (): void => finish(null)
    const onExit = (): void => finish(null)
    worker.on('message', onMessage)
    worker.on('error', onError)
    worker.on('exit', onExit)
  })
  if (protocolVersion === null) {
    void worker.terminate().catch(() => undefined)
    return null
  }

  let alive = true
  let nextId = 0
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >()
  const failAll = (reason: Error): void => {
    for (const request of pending.values()) request.reject(reason)
    pending.clear()
  }
  worker.on('message', (message: {
    type?: string
    id?: number
    ok?: boolean
    result?: unknown
    code?: string
    message?: string
  }) => {
    if (message?.type !== 'reply' || typeof message.id !== 'number') return
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (pending.size === 0) worker.unref()
    if (message.ok === true) request.resolve(message.result)
    else request.reject(coded(message.code ?? 'engine.unavailable', message.message ?? 'wasm 引擎拒绝了该请求'))
  })
  const onDeath = (detail: string): void => {
    if (!alive) return
    alive = false
    if (activeWorker === worker) activeWorker = null
    if (cached?.engine === engine) cached = null
    // 只清自己那份目录：旧的 worker 异步退出时，新引擎可能已经用同名目录启动了
    cleanupRuntimeDir(workDir)
    failAll(coded('engine.crashed', `wasm 引擎线程已退出${detail === '' ? '' : `：${detail}`}（大文件可能超出引擎内存预算）`))
  }
  worker.on('error', (error) => onDeath(error instanceof Error ? error.message : String(error)))
  worker.on('exit', (code) => onDeath(code === 0 ? '' : `exit ${code}`))
  // 工作线程有请求未决时不该被事件循环当成空闲；让它不阻止进程退出。
  worker.unref()

  const engine: WasmEngine = {
    tempDir: workDir,
    protocolVersion: () => protocolVersion,
    guestPath: (fileName) => `/tmp/${fileName}`,
    writeTemp: tempWriter(workDir),
    invoke<T>(request: Record<string, unknown>): Promise<T> {
      if (!alive)
        return Promise.reject(coded('engine.crashed', 'wasm 引擎线程已退出（大文件可能超出引擎内存预算）'))
      const id = ++nextId
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
        // 有未决请求时让 worker 保持 ref（否则 Node/测试进程会在等回复时
        // 提前退出）；空闲时 unref，不阻止进程结束。
        worker.ref()
        try {
          worker.postMessage({ id, request })
        } catch (error) {
          pending.delete(id)
          if (pending.size === 0) worker.unref()
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    },
  }
  activeWorker = worker
  return { engine, worker }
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
    return {
      tempDir: workDir,
      protocolVersion: () => Number(protocolVersionFn?.() ?? 0),
      guestPath: (fileName) => `/tmp/${fileName}`,
      writeTemp: tempWriter(workDir),
      async invoke<T>(request: Record<string, unknown>): Promise<T> {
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
  } catch {
    lastFailure = 'init-failed'
    return null
  }
}

/**
 * 加载（或复用）wasm 引擎。任何失败都返回 null —— 调用方据此回退，
 * 不要在这里抛：wasm 可用性是能力位，不是错误。
 */
export async function loadWasmEngine(tempDir: string | undefined): Promise<WasmEngine | null> {
  return (await loadWasmEngineWithReason(tempDir)).engine
}

let lastFailure: WasmUnavailableReason | null = null

/** 降级原因（诊断用）：区分"没有产物"和"宿主没有 node:wasi"。 */
export function wasmUnavailableReason(): WasmUnavailableReason | null {
  return lastFailure
}

async function loadWasmEngineWithReason(
  tempDir: string | undefined,
): Promise<{ engine: WasmEngine | null }> {
  const dir = effectiveTempDir(tempDir)
  if (cached?.key === dir) {
    lastFailure = null
    return { engine: cached.engine }
  }
  if (cached?.key !== dir) cached = null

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
    return { engine: null }
  }

  // 每次实例一个独立子目录：会话副本与引擎分块缓存（大文件可达数百 MB）落这里，
  // reset/崩溃时整目录删掉；按 pid+线程区分，避免进程内/资源 worker 互删。
  runtimeSeq += 1
  const runtimeDir = join(
    workDir,
    `runtime-${process.pid}-${isMainThread ? 'main' : `t${threadId}`}-${runtimeSeq}`,
  )
  try {
    mkdirSync(runtimeDir, { recursive: true })
  } catch {
    /* preopen 失败会在引擎初始化里暴露 */
  }
  activeRuntimeDir = runtimeDir

  // 首选：工作线程（不阻塞主进程事件循环）。调用方本身已经在 worker 里
  // （资源检索 worker）时直接进程内跑 —— 那一层线程已经隔离了主进程。
  try {
    const started = isMainThread ? await startWorkerEngine(fileURLToPath(wasmPath), runtimeDir) : null
    if (started) {
      cached = { key: dir, engine: started.engine }
      lastFailure = null
      return { engine: started.engine }
    }
  } catch {
    /* 落到进程内实现 */
  }

  const bytes = readWasmBytes()
  if (!bytes) {
    lastFailure = 'module-missing'
    cleanupRuntimeDir()
    return { engine: null }
  }
  const engine = await createInProcessEngine(bytes, runtimeDir)
  if (!engine) cleanupRuntimeDir()
  if (!engine) return { engine: null }
  cached = { key: dir, engine }
  lastFailure = null
  return { engine }
}

/** 探活：加载 + 协议版本断言，不抛异常。 */
export async function probeWasm(tempDir: string | undefined): Promise<WasmProbe> {
  const engine = await loadWasmEngine(tempDir)
  if (!engine)
    return { ok: false, reason: lastFailure ?? 'init-failed' }
  // 直接调导出读协议版本：比发一个请求便宜，而且失败能区分"ABI 不对"。
  const protocolVersion = engine.protocolVersion()
  if (protocolVersion !== 1)
    return { ok: false, reason: 'abi-mismatch', protocolVersion }
  return { ok: true, protocolVersion }
}

/** 测试/诊断用：丢掉缓存的实例（同时终止工作线程并清掉临时目录）。 */
export function resetWasmEngine(): void {
  cached = null
  const worker = activeWorker
  activeWorker = null
  if (worker) void worker.terminate().catch(() => undefined)
  cleanupRuntimeDir()
}
