// ─── wasm 工作簿会话（按 (ref, version) 缓存） ────────────────────────
//
// `ReadRange` 需要引擎侧的 session，而 session 是「打开一个路径」的产物。
// 所以这里做三件事：
//
//   1. **把权威字节落成临时文件**（每个 (ref, version) 一次）；
//   2. **单飞 open**：首次读要建索引（实测 60 MB≈1.9 s、300 MB≈15 s），
//      同一 key 并发只允许一次 open，后来者等同一个 Promise；
//   3. **LRU 2 + 版本失效**：版本变（保存后）就 close 并删临时文件。
//
// 会话只是**派生缓存**（主线 I2）：丢了能从字节重建，绝不作为正确性依据。
// 因此这里不做 `commitModel` / `abortModel`，插件清单仍是 `model: 'none'`。
//
// 每个 EngineTransport 实例拥有独立 registry：旧 worker 的异步退出只能清掉
// 自己的 session，不能影响新 generation 的 session（Worker 生命周期隔离）。

import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { CommandError } from './errors'
import type { EngineTransport } from './transport'

export interface EngineSession {
  readonly ref: string
  readonly version: string
  readonly sessionId: string
  readonly sheets: ReadonlyArray<{ id: string; name: string; rowCount?: number; columnCount?: number }>
  /** `open` 的原样元数据（页面重建 file 模型用）。 */
  readonly metadata: unknown
  /** 本次调用是否复用了已有会话（false = 刚 open）。 */
  readonly cached: boolean
}

interface Entry extends EngineSession {
  readonly fileName: string
  lastUsed: number
}

interface SessionRegistry {
  entries: Map<string, Entry>
  opening: Map<string, Promise<Entry>>
  sequence: number
  active: boolean
}

/** 默认 2 个模型（对照主线 §4.4 的 2 × 512 MB 预算）。 */
const MAX_SESSIONS = 2

const registries = new Map<EngineTransport, SessionRegistry>()

function registryOf(engine: EngineTransport): SessionRegistry {
  let registry = registries.get(engine)
  if (!registry) {
    registry = { entries: new Map(), opening: new Map(), sequence: 0, active: true }
    registries.set(engine, registry)
  }
  return registry
}

const keyOf = (ref: string, version: string) => `${ref}\u0000${version}`

function fileNameOf(ref: string, version: string): string {
  const safeRef = ref.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-60)
  return `session-${safeRef}-${version.slice(0, 12)}.xlsx`
}

/**
 * 取（或建立）会话。`materialize` 只在首次 open 时调用：把权威字节落到
 * `targetHostPath`（普通 xlsx 用 `copyFile` 直拷，大文件不用先读进内存）。
 */
export async function ensureSession(
  engine: EngineTransport,
  ref: string,
  version: string,
  materialize: (targetHostPath: string) => Promise<void>,
): Promise<EngineSession> {
  const registry = registryOf(engine)
  const key = keyOf(ref, version)
  const hit = registry.entries.get(key)
  if (hit) {
    hit.lastUsed = ++registry.sequence
    return { ...hit, cached: true }
  }
  const pending = registry.opening.get(key)
  if (pending) return { ...(await pending), cached: true }
  if (!registry.active) throw new CommandError('engine.crashed', 'wasm 引擎已失效')

  let wrapped: Promise<Entry>
  wrapped = openSession(engine, registry, ref, version, materialize)
    .then(async (entry) => {
      if (!registry.active) throw new CommandError('engine.crashed', 'wasm 引擎已失效')
      registry.entries.set(key, entry)
      // 等待 LRU 淘汰完成后再返回：旧会话 close + 临时文件删除不得与新会话/清理
      // 并发竞态（否则后台 rm 可能撞上 release/reopen 或 tempDir 清理）。
      await evict(engine, registry, key)
      return entry
    })
    .finally(() => {
      if (registry.opening.get(key) === wrapped) registry.opening.delete(key)
    })
  registry.opening.set(key, wrapped)
  return wrapped
}

async function openSession(
  engine: EngineTransport,
  registry: SessionRegistry,
  ref: string,
  version: string,
  materialize: (targetHostPath: string) => Promise<void>,
): Promise<Entry> {
  const fileName = fileNameOf(ref, version)
  await materialize(join(engine.tempDir, fileName))
  const metadata = await engine.invoke<{
    sessionId: string
    sheets?: Array<{ id: string; name: string; rowCount?: number; columnCount?: number }>
  }>({
    version: 1,
    requestId: `open-${version.slice(0, 8)}`,
    command: 'open',
    path: engine.guestPath(fileName),
    // 与 GenOffice `openWorkbookSession` 一致：始终请求流式打开。
    // 当前 wasm 单线程构建里 Rust 因 `THREADS=false` 仍退回整表索引（无副作用）；
    // 后续 V2 增量索引会真正消费这一位。
    progressive: true,
  })
  if (!metadata?.sessionId)
    throw new CommandError('engine.invalid-request', 'wasm open 没有返回 sessionId')
  if (!registry.active) throw new CommandError('engine.crashed', 'wasm 引擎已失效')
  return {
    ref,
    version,
    sessionId: metadata.sessionId,
    metadata,
    sheets: (metadata.sheets ?? []).map((sheet) => ({
      id: sheet.id,
      name: sheet.name,
      ...(sheet.rowCount === undefined ? {} : { rowCount: sheet.rowCount }),
      ...(sheet.columnCount === undefined ? {} : { columnCount: sheet.columnCount }),
    })),
    fileName,
    lastUsed: ++registry.sequence,
    cached: false,
  }
}

async function evict(engine: EngineTransport, registry: SessionRegistry, keepKey: string): Promise<void> {
  while (registry.entries.size > MAX_SESSIONS) {
    let oldestKey: string | null = null
    let oldest = Number.POSITIVE_INFINITY
    for (const [key, entry] of registry.entries) {
      if (key === keepKey) continue
      if (entry.lastUsed < oldest) {
        oldest = entry.lastUsed
        oldestKey = key
      }
    }
    if (oldestKey === null) return
    const entry = registry.entries.get(oldestKey)
    registry.entries.delete(oldestKey)
    if (!entry) return
    await closeEntry(engine, entry)
  }
}

async function closeEntry(engine: EngineTransport, entry: Entry): Promise<void> {
  try {
    await engine.invoke({
      version: 1,
      requestId: `close-${entry.version.slice(0, 8)}`,
      command: 'close',
      sessionId: entry.sessionId,
    })
  } catch {
    /* 关闭失败不影响正确性：会话只是派生缓存 */
  }
  await rm(join(engine.tempDir, entry.fileName), { force: true }).catch(() => {})
}

/** 版本失效：保存成功后调用（或由调用方按 version 自然换 key）。 */
export async function closeSessionsFor(engine: EngineTransport, ref: string): Promise<void> {
  const registry = registries.get(engine)
  if (!registry) return
  for (const [key, entry] of [...registry.entries]) {
    if (entry.ref !== ref) continue
    registry.entries.delete(key)
    await closeEntry(engine, entry)
  }
}

/** 诊断/测试：当前缓存的会话（可按 engine 过滤；缺省聚合所有活跃 engine）。 */
export function sessionKeys(engine?: EngineTransport): string[] {
  if (engine) return [...(registries.get(engine)?.entries.keys() ?? [])]
  const keys: string[] = []
  for (const registry of registries.values()) keys.push(...registry.entries.keys())
  return keys
}

/**
 * 清理会话缓存。传入 engine 时只清该实例的独立 registry（Worker 代际隔离）；
 * 不传时清理全部（生命周期 deactivate / 测试用）。
 */
export function resetSessions(engine?: EngineTransport): void {
  if (engine) {
    const registry = registries.get(engine)
    if (!registry) return
    registry.active = false
    registry.entries.clear()
    registry.opening.clear()
    registries.delete(engine)
    return
  }
  for (const registry of registries.values()) {
    registry.active = false
    registry.entries.clear()
    registry.opening.clear()
  }
  registries.clear()
}
