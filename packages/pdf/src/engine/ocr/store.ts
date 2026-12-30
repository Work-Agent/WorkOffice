// ─── OCR Result Store（OCR-005） ────────────────────────────────────
//
// Engine 唯一所有者：
//   - L1：内存 LRU（加密 PDF 仅允许 L1 会话缓存）
//   - L2：scope.dataDir/ocr-cache 分片 JSON + 每 shard 轻量索引
//     * 分片按 identityKey 前 2 位；单条结果独立原子写
//     * 读取先 Exact（identity + variant），再 Compatible（identity + 兼容规则）
//     * 兼容命中保留原始 engine/render/provenance，不改写来源
//     * 索引与数据不一致可按 shard 重建；同一 key 写入由单写者队列协调

import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  chooseCompatibleOcrResult,
  identityKeyOf,
  resultKeyOf,
  sha256Hex,
  variantFingerprintOf,
  type OcrPageResult,
  type OcrQualityRequirement,
  type OcrResultIdentity,
  type OcrEngineMeta,
  type OcrRenderMeta,
  OCR_SCHEMA_VERSION,
} from '../../shared/ocr-contract'

export interface OcrCacheSettings {
  enabled: boolean
  maxBytes: number
  maxEntryBytes: number
  ttlMs: number
  memoryMaxBytes: number
}

export const DEFAULT_OCR_CACHE_SETTINGS: OcrCacheSettings = {
  enabled: true,
  maxBytes: 128 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024,
  ttlMs: 30 * 24 * 60 * 60 * 1000,
  memoryMaxBytes: 32 * 1024 * 1024,
}

export interface OcrCacheIndexEntry {
  resultKey: string
  identityKey: string
  variantKey: string
  documentFingerprint: string
  pageIndex: number
  languages: string[]
  status: OcrPageResult['status']
  qualityStatus?: string
  pageConfidence?: number
  engineBackend?: string
  engineVersion?: string
  createdAt: number
  lastAccessAt: number
  sizeBytes: number
  file: string
}

interface MemoryEntry {
  result: OcrPageResult
  resultKey: string
  identityKey: string
  variantKey: string
  sizeBytes: number
  encrypted: boolean
  lastAccessAt: number
}

interface ShardIndexFile {
  version: 1
  entries: Record<string, OcrCacheIndexEntry>
}

export interface OcrStoreHit {
  mode: 'exact' | 'compatible' | 'miss'
  result?: OcrPageResult
}

interface StoreState {
  dir: string
  settings: OcrCacheSettings
  memory: Map<string, MemoryEntry>
  shards: Map<string, Map<string, OcrCacheIndexEntry>>
  loadedShards: Set<string>
  dirtyShards: Set<string>
  queue: Promise<void>
  hits: { exact: number; compatible: number; miss: number }
}

const state: StoreState = {
  dir: '',
  settings: { ...DEFAULT_OCR_CACHE_SETTINGS },
  memory: new Map(),
  shards: new Map(),
  loadedShards: new Set(),
  dirtyShards: new Set(),
  queue: Promise.resolve(),
  hits: { exact: 0, compatible: 0, miss: 0 },
}

function cacheDir(): string {
  return state.dir
}

function shardOf(identityKey: string): string {
  return identityKey.slice(0, 2) || '00'
}

function shardDir(shard: string): string {
  return join(cacheDir(), 'shards', shard)
}

function indexPath(shard: string): string {
  return join(shardDir(shard), 'index.json')
}

function entryRelativePath(identityKey: string, variantKey: string): string {
  const shard = shardOf(identityKey)
  return join('shards', shard, identityKey, `${variantKey}.json`)
}

function entryPath(entry: Pick<OcrCacheIndexEntry, 'identityKey' | 'variantKey' | 'file'>): string {
  return join(cacheDir(), entry.file)
}

function byteSizeOf(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 跨进程写锁：同一 dataDir 被多窗口 / 多进程共享时，L2 写入 + shard 索引更新
 * + 清理必须串行；读路径只读原子写入的文件，不需要锁。
 */
async function withStoreWriteLock<T>(run: () => Promise<T>): Promise<T> {
  if (!state.dir) return run()
  await mkdir(state.dir, { recursive: true })
  const lockPath = join(state.dir, '.write.lock')
  const started = Date.now()
  let handle: Awaited<ReturnType<typeof open>> | null = null
  while (!handle) {
    try {
      handle = await open(lockPath, 'wx')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
      if (Date.now() - started > 15000) {
        await rm(lockPath, { force: true }).catch(() => undefined)
        handle = await open(lockPath, 'wx').catch(() => null)
        if (!handle) throw new Error('OCR cache write lock timeout')
        break
      }
      await sleep(20)
    }
  }
  try {
    await handle.writeFile(`${process.pid}:${Date.now()}`)
  } catch {
    /* lock content is advisory */
  }
  try {
    return await run()
  } finally {
    await handle.close().catch(() => undefined)
    await rm(lockPath, { force: true }).catch(() => undefined)
  }
}

export function configureOcrStore(input: {
  dataDir: string
  settings?: Partial<OcrCacheSettings>
}): void {
  const nextDir = join(input.dataDir, 'ocr-cache')
  if (nextDir !== state.dir) {
    state.dir = nextDir
    state.memory.clear()
    state.shards.clear()
    state.loadedShards.clear()
    state.dirtyShards.clear()
    state.hits = { exact: 0, compatible: 0, miss: 0 }
  }
  state.settings = { ...DEFAULT_OCR_CACHE_SETTINGS, ...(input.settings ?? {}) }
}

export function currentOcrCacheSettings(): OcrCacheSettings {
  return { ...state.settings }
}

export function resetOcrStoreForTests(): void {
  state.memory.clear()
  state.shards.clear()
  state.loadedShards.clear()
  state.dirtyShards.clear()
  state.hits = { exact: 0, compatible: 0, miss: 0 }
  state.queue = Promise.resolve()
}

function rememberMemory(entry: MemoryEntry): void {
  state.memory.delete(entry.resultKey)
  state.memory.set(entry.resultKey, entry)
  // 更新访问顺序并按字节上限淘汰最旧条目
  let total = 0
  for (const item of state.memory.values()) total += item.sizeBytes
  while (total > state.settings.memoryMaxBytes && state.memory.size > 1) {
    const firstKey = state.memory.keys().next().value as string | undefined
    if (firstKey === undefined) break
    const first = state.memory.get(firstKey)!
    state.memory.delete(firstKey)
    total -= first.sizeBytes
  }
}

function memoryCandidates(identityKey: string): OcrPageResult[] {
  const out: OcrPageResult[] = []
  for (const entry of state.memory.values()) {
    if (entry.identityKey === identityKey) out.push(entry.result)
  }
  return out
}

async function writeFileAtomic(path: string, text: string): Promise<void> {
  await mkdir(join(cacheDir(), 'tmp'), { recursive: true })
  const tmp = join(cacheDir(), 'tmp', `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.tmp`)
  await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
  try {
    await mkdir(join(path, '..'), { recursive: true })
    let lastError: unknown
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rename(tmp, path)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break
        await sleep(25 * (attempt + 1))
      }
    }
    if (lastError) throw lastError
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

function validStoredResult(value: unknown): value is OcrPageResult {
  if (!value || typeof value !== 'object') return false
  const result = value as Partial<OcrPageResult>
  return (
    result.schemaVersion === OCR_SCHEMA_VERSION &&
    Boolean(result.identity) &&
    typeof result.identity?.documentFingerprint === 'string' &&
    Array.isArray(result.lines) &&
    Boolean(result.engine) &&
    typeof result.status === 'string'
  )
}

function indexEntryOf(result: OcrPageResult, sizeBytes: number): OcrCacheIndexEntry {
  const keys = resultKeyOf(result)
  return {
    ...keys,
    documentFingerprint: result.identity.documentFingerprint,
    pageIndex: result.identity.pageIndex,
    languages: result.identity.languages,
    status: result.status,
    ...(result.quality?.status ? { qualityStatus: result.quality.status } : {}),
    ...(result.pageConfidence?.value !== undefined
      ? { pageConfidence: result.pageConfidence.value }
      : {}),
    engineBackend: result.engine.backend,
    ...(result.engine.version ? { engineVersion: result.engine.version } : {}),
    createdAt: result.createdAt || Date.now(),
    lastAccessAt: Date.now(),
    sizeBytes,
    file: entryRelativePath(keys.identityKey, keys.variantKey),
  }
}

async function rebuildShardIndex(shard: string): Promise<Map<string, OcrCacheIndexEntry>> {
  const entries = new Map<string, OcrCacheIndexEntry>()
  const root = shardDir(shard)
  const identityDirs = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const identityDir of identityDirs) {
    if (!identityDir.isDirectory()) continue
    const dir = join(root, identityDir.name)
    const files = await readdir(dir).catch(() => [])
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const full = join(dir, file)
      try {
        const parsed = JSON.parse(await readFile(full, 'utf8')) as unknown
        if (!validStoredResult(parsed)) continue
        const info = await stat(full)
        const entry = indexEntryOf(parsed, info.size)
        entry.file = join('shards', shard, identityDir.name, file)
        entry.lastAccessAt = info.mtimeMs
        entries.set(entry.resultKey, entry)
      } catch {
        /* skip corrupt entry */
      }
    }
  }
  state.shards.set(shard, entries)
  state.dirtyShards.add(shard)
  await persistShardIndex(shard).catch(() => undefined)
  return entries
}

async function loadShard(shard: string): Promise<Map<string, OcrCacheIndexEntry>> {
  const existing = state.shards.get(shard)
  if (existing && state.loadedShards.has(shard)) return existing
  try {
    const raw = await readFile(indexPath(shard), 'utf8')
    const parsed = JSON.parse(raw) as ShardIndexFile
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      const map = new Map<string, OcrCacheIndexEntry>(Object.entries(parsed.entries))
      state.shards.set(shard, map)
      state.loadedShards.add(shard)
      return map
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return rebuildShardIndex(shard)
    }
    // 索引不存在但目录可能有 crash 残留数据：扫描该 shard 重建
    const hasDir = await stat(shardDir(shard)).catch(() => null)
    if (hasDir?.isDirectory()) {
      return rebuildShardIndex(shard)
    }
  }
  const empty = new Map<string, OcrCacheIndexEntry>()
  state.shards.set(shard, empty)
  state.loadedShards.add(shard)
  return empty
}

async function persistShardIndex(shard: string): Promise<void> {
  const map = state.shards.get(shard)
  if (!map) return
  await mkdir(shardDir(shard), { recursive: true })
  const payload: ShardIndexFile = {
    version: 1,
    entries: Object.fromEntries(map),
  }
  await writeFileAtomic(indexPath(shard), JSON.stringify(payload))
  state.dirtyShards.delete(shard)
}

async function removeDiskEntry(entry: OcrCacheIndexEntry): Promise<void> {
  await unlink(entryPath(entry)).catch(() => undefined)
  const map = state.shards.get(shardOf(entry.identityKey))
  if (map) {
    map.delete(entry.resultKey)
    state.dirtyShards.add(shardOf(entry.identityKey))
  }
}

async function readDiskEntry(entry: OcrCacheIndexEntry): Promise<OcrPageResult | null> {
  try {
    const raw = await readFile(entryPath(entry), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!validStoredResult(parsed)) {
      await removeDiskEntry(entry)
      return null
    }
    // identity / variant 必须仍与索引一致（防止损坏或手工篡改误命中）
    if (identityKeyOf(parsed.identity) !== entry.identityKey) {
      await removeDiskEntry(entry)
      return null
    }
    const parsedKeys = resultKeyOf(parsed)
    if (parsedKeys.resultKey !== entry.resultKey || parsedKeys.variantKey !== entry.variantKey) {
      await removeDiskEntry(entry)
      return null
    }
    const now = Date.now()
    entry.lastAccessAt = now
    state.dirtyShards.add(shardOf(entry.identityKey))
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      await removeDiskEntry(entry)
    }
    return null
  }
}

async function lookupDiskExact(resultKey: string, identityKey: string): Promise<OcrPageResult | null> {
  const shard = shardOf(identityKey)
  const map = await loadShard(shard)
  const entry = map.get(resultKey)
  if (!entry) return null
  const result = await readDiskEntry(entry)
  if (!result) {
    map.delete(resultKey)
    await persistShardIndex(shard).catch(() => undefined)
  }
  return result
}

async function compatibleDiskCandidates(
  identity: OcrResultIdentity,
  identityKey: string,
): Promise<OcrPageResult[]> {
  const shard = shardOf(identityKey)
  const map = await loadShard(shard)
  const out: OcrPageResult[] = []
  for (const entry of [...map.values()]) {
    if (entry.identityKey !== identityKey) continue
    const result = await readDiskEntry(entry)
    if (result) out.push(result)
  }
  return out
}

export async function lookupOcrResult(input: {
  identity: OcrResultIdentity
  requested?: { engine: OcrEngineMeta; render?: OcrRenderMeta }
  requirement?: OcrQualityRequirement
  /** skip disk/memory write-back? 读取不写新结果 */
}): Promise<OcrStoreHit> {
  if (!state.settings.enabled || !state.dir) {
    state.hits.miss += 1
    return { mode: 'miss' }
  }
  const identityKey = identityKeyOf(input.identity)
  const requirement = input.requirement ?? {}
  if (input.requested) {
    const variantKey = variantFingerprintOf({
      engine: input.requested.engine,
      render: input.requested.render,
    })
    const resultKey = sha256Hex(`${identityKey}\n${variantKey}`)
    const mem = state.memory.get(resultKey)
    if (mem && identityKeyOf(mem.result.identity) === identityKey && mem.result.schemaVersion === OCR_SCHEMA_VERSION) {
      mem.lastAccessAt = Date.now()
      state.hits.exact += 1
      return { mode: 'exact', result: mem.result }
    }
    const disk = await lookupDiskExact(resultKey, identityKey)
    if (disk) {
      state.hits.exact += 1
      return { mode: 'exact', result: disk }
    }
  }
  if (requirement.exactOnly === true || requirement.allowCrossEngine === false) {
    state.hits.miss += 1
    return { mode: 'miss' }
  }
  const candidates = [
    ...memoryCandidates(identityKey),
    ...(await compatibleDiskCandidates(input.identity, identityKey)),
  ]
  const chosen = chooseCompatibleOcrResult(candidates, {
    identity: input.identity,
    requirement,
  })
  if (chosen) {
    state.hits.compatible += 1
    return { mode: 'compatible', result: chosen }
  }
  state.hits.miss += 1
  return { mode: 'miss' }
}

export async function putOcrResult(
  result: OcrPageResult,
  options: { encrypted?: boolean } = {},
): Promise<{ stored: 'l1' | 'l1+l2' | 'skipped'; reason?: string }> {
  if (!state.settings.enabled || !state.dir) return { stored: 'skipped', reason: 'disabled' }
  if (result.schemaVersion !== OCR_SCHEMA_VERSION) return { stored: 'skipped', reason: 'schema' }
  if (result.status === 'failed') return { stored: 'skipped', reason: 'failed-status' }
  const keys = resultKeyOf(result)
  const text = JSON.stringify(result)
  const sizeBytes = byteSizeOf(text)
  if (sizeBytes > state.settings.maxEntryBytes) {
    return { stored: 'skipped', reason: 'entry-too-large' }
  }
  const encrypted = options.encrypted === true
  rememberMemory({
    result,
    resultKey: keys.resultKey,
    identityKey: keys.identityKey,
    variantKey: keys.variantKey,
    sizeBytes,
    encrypted,
    lastAccessAt: Date.now(),
  })
  if (encrypted) return { stored: 'l1' }

  let failedReason: string | undefined
  const job = state.queue.then(async () => {
    try {
      if (!state.settings.enabled || !state.dir) return
      await withStoreWriteLock(async () => {
        const shard = shardOf(keys.identityKey)
        // 其他进程可能已更新索引：锁内重新从磁盘加载该 shard
        state.loadedShards.delete(shard)
        state.shards.delete(shard)
        const map = await loadShard(shard)
        const entry = indexEntryOf(result, sizeBytes)
        await writeFileAtomic(entryPath(entry), text)
        map.set(keys.resultKey, entry)
        state.dirtyShards.add(shard)
        await persistShardIndex(shard)
        await pruneStore()
      })
    } catch {
      failedReason = 'disk-write-failed'
    }
  })
  state.queue = job.catch(() => undefined)
  await job
  return failedReason ? { stored: 'l1', reason: failedReason } : { stored: 'l1+l2' }
}

async function allShardNames(): Promise<string[]> {
  const names = await readdir(join(cacheDir(), 'shards')).catch(() => [])
  return names.filter((name) => /^[0-9a-f]{2}$/i.test(name))
}

export async function pruneStore(): Promise<{ removed: number; bytesFreed: number }> {
  let removed = 0
  let bytesFreed = 0
  const now = Date.now()
  const all: OcrCacheIndexEntry[] = []
  for (const shard of await allShardNames()) {
    const map = await loadShard(shard)
    for (const entry of map.values()) {
      if (state.settings.ttlMs > 0 && now - entry.lastAccessAt > state.settings.ttlMs) {
        await removeDiskEntry(entry)
        removed += 1
        bytesFreed += entry.sizeBytes
        continue
      }
      all.push(entry)
    }
  }
  let total = all.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  if (total > state.settings.maxBytes) {
    all.sort((a, b) => a.lastAccessAt - b.lastAccessAt)
    for (const entry of all) {
      if (total <= state.settings.maxBytes) break
      const shard = shardOf(entry.identityKey)
      const map = await loadShard(shard)
      if (!map.has(entry.resultKey)) continue
      await removeDiskEntry(entry)
      total -= entry.sizeBytes
      removed += 1
      bytesFreed += entry.sizeBytes
    }
  }
  for (const shard of [...state.dirtyShards]) {
    await persistShardIndex(shard).catch(() => undefined)
  }
  return { removed, bytesFreed }
}

export function forgetOcrMemory(documentFingerprint?: string): number {
  let removed = 0
  for (const [key, entry] of [...state.memory.entries()]) {
    if (documentFingerprint && entry.result.identity.documentFingerprint !== documentFingerprint) {
      continue
    }
    state.memory.delete(key)
    removed += 1
  }
  return removed
}

export async function clearOcrCache(input: {
  scope?: 'memory' | 'disk' | 'all'
  documentFingerprint?: string
} = {}): Promise<{ memoryRemoved: number; diskRemoved: number }> {
  const scope = input.scope ?? 'all'
  const fingerprint = input.documentFingerprint
  let memoryRemoved = 0
  let diskRemoved = 0
  if (scope === 'memory' || scope === 'all') {
    memoryRemoved = forgetOcrMemory(fingerprint)
  }
  if (scope === 'disk' || scope === 'all') {
    await withStoreWriteLock(async () => {
    if (!fingerprint && scope === 'all') {
      const shards = await allShardNames()
      for (const shard of shards) {
        const map = await loadShard(shard)
        for (const entry of map.values()) {
          await unlink(entryPath(entry)).catch(() => undefined)
          diskRemoved += 1
        }
        state.shards.delete(shard)
        state.loadedShards.delete(shard)
        await rm(shardDir(shard), { recursive: true, force: true }).catch(() => undefined)
      }
      await rm(join(cacheDir(), 'tmp'), { recursive: true, force: true }).catch(() => undefined)
    } else {
      for (const shard of await allShardNames()) {
        const map = await loadShard(shard)
        for (const entry of [...map.values()]) {
          if (fingerprint && entry.documentFingerprint !== fingerprint) continue
          await removeDiskEntry(entry)
          diskRemoved += 1
        }
        if (state.dirtyShards.has(shard)) {
          await persistShardIndex(shard).catch(() => undefined)
        }
      }
    }
    })
  }
  return { memoryRemoved, diskRemoved }
}

export async function flushOcrStore(): Promise<void> {
  await state.queue.catch(() => undefined)
  for (const shard of [...state.dirtyShards]) {
    await persistShardIndex(shard).catch(() => undefined)
  }
}

export async function statsOcrCache(): Promise<{
  dir: string
  settings: OcrCacheSettings
  memory: { entries: number; bytes: number; encrypted: number }
  disk: { entries: number; bytes: number; shards: number; indexRebuildable: boolean }
  hits: { exact: number; compatible: number; miss: number }
}> {
  let memoryBytes = 0
  let encrypted = 0
  for (const entry of state.memory.values()) {
    memoryBytes += entry.sizeBytes
    if (entry.encrypted) encrypted += 1
  }
  let diskEntries = 0
  let diskBytes = 0
  const shards = state.settings.enabled && state.dir ? await allShardNames() : []
  for (const shard of shards) {
    const map = await loadShard(shard).catch(() => new Map<string, OcrCacheIndexEntry>())
    diskEntries += map.size
    for (const entry of map.values()) diskBytes += entry.sizeBytes
  }
  return {
    dir: state.dir,
    settings: { ...state.settings },
    memory: { entries: state.memory.size, bytes: memoryBytes, encrypted },
    disk: { entries: diskEntries, bytes: diskBytes, shards: shards.length, indexRebuildable: true },
    hits: { ...state.hits },
  }
}

/** Search 投影：按文档指纹列出已持久化的 OCR 结果（只读磁盘条目，加密文档按策略不在磁盘）。 */
export async function listCachedOcrResultsForDocument(
  documentFingerprint: string,
): Promise<OcrPageResult[]> {
  if (!state.settings.enabled || !state.dir) return []
  const out: OcrPageResult[] = []
  for (const shard of await allShardNames()) {
    const map = await loadShard(shard)
    for (const entry of [...map.values()]) {
      if (entry.documentFingerprint !== documentFingerprint) continue
      const result = await readDiskEntry(entry)
      if (result) out.push(result)
    }
  }
  return out
}

/** 测试 / 调试：直接按 resultKey 读取（用于断言存储内容）。 */
export async function readStoredResult(resultKey: string): Promise<OcrPageResult | null> {
  const mem = state.memory.get(resultKey)
  if (mem) return mem.result
  for (const shard of await allShardNames()) {
    const map = await loadShard(shard)
    const entry = map.get(resultKey)
    if (entry) return readDiskEntry(entry)
  }
  return null
}

export async function storedFileExists(resultKey: string): Promise<boolean> {
  for (const shard of await allShardNames()) {
    const map = await loadShard(shard)
    const entry = map.get(resultKey)
    if (entry) {
      const info = await stat(entryPath(entry)).catch(() => null)
      return Boolean(info?.isFile())
    }
  }
  return false
}

// 防止未使用告警（sha256Hex/identityKeyOf 等在 key helpers 内使用）
export { resultKeyOf }
