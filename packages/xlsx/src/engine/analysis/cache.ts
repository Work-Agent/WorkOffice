// ─── 分析缓存（L1 结构 / L2 Relation / L3 查询结果）──────────────────────
//
// 缓存是派生性能层：源 XLSX 永远是正确性来源；删掉缓存不影响正确性。
// 目录与 Engine 会话 runtime 分离；调用方传入 cacheDir（通常 scope.dataDir）。
// 键必须包含内容哈希与版本；支持按 contentHash 失效与字节配额 LRU。

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ANALYSIS_CACHE_VERSIONS = {
  structure: 1,
  relationPlan: 1,
  relation: 1,
  query: 1,
  engineVersion: '0.5',
} as const

const KEY_RE = /^[A-Za-z0-9._-]{1,200}$/

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function contentToken(contentHash: string): string {
  // 把任意 contentHash 映射为安全短 token，同时保留前缀便于调试
  const clean = contentHash.replace(/[^A-Za-z0-9]/g, '').slice(0, 16)
  return `${clean}-${sha256Hex(contentHash).slice(0, 24)}`
}

export function structureCacheKey(
  contentHash: string,
  structureVersion: number = ANALYSIS_CACHE_VERSIONS.structure,
): string {
  return `structure-${contentToken(contentHash)}-v${structureVersion}`
}

export function relationCacheKey(
  contentHash: string,
  relationPlanVersion: number = ANALYSIS_CACHE_VERSIONS.relationPlan,
): string {
  return `relation-${contentToken(contentHash)}-v${relationPlanVersion}`
}

/** L2 Relation 数据缓存键：按 contentHash + 具体 relation plan 区分多区域/多列计划。 */
export function relationPlanCacheKey(
  contentHash: string,
  planKey: string,
  relationVersion: number = ANALYSIS_CACHE_VERSIONS.relation,
): string {
  const planDigest = sha256Hex(planKey).slice(0, 16)
  return `relation-${contentToken(contentHash)}-${planDigest}-v${relationVersion}`
}

export function queryCacheKey(input: {
  relationHash: string
  normalizedSpec: string
  engineVersion?: string
  queryVersion?: number
}): string {
  const engineVersion = input.engineVersion ?? ANALYSIS_CACHE_VERSIONS.engineVersion
  const queryVersion = input.queryVersion ?? ANALYSIS_CACHE_VERSIONS.query
  const digest = sha256Hex(
    `${input.relationHash}\n${input.normalizedSpec}\n${engineVersion}\nv${queryVersion}`,
  )
  return `query-${digest}`
}

export interface AnalysisCacheOptions {
  dir: string
  maxBytes?: number
  /** 0 = 不限制条目数 */
  maxEntries?: number
  /** 0 = 不按时间过期（毫秒） */
  ttlMs?: number
}

export interface AnalysisCacheWriter {
  write(chunk: Uint8Array): Promise<void>
  commit(): Promise<void>
  abort(): Promise<void>
}

export interface AnalysisCacheStats {
  entries: number
  bytes: number
  byKind?: Record<string, { entries: number; bytes: number }>
}

export class AnalysisCache {
  readonly dir: string
  readonly maxBytes: number
  readonly maxEntries: number
  readonly ttlMs: number
  private writes = 0

  constructor(options: AnalysisCacheOptions) {
    if (!options.dir) throw Object.assign(new Error('cache dir 不能为空'), { code: 'analysis-cache.invalid-dir' })
    this.dir = options.dir
    this.maxBytes =
      Number.isFinite(options.maxBytes) && (options.maxBytes ?? 0) > 0
        ? Math.floor(options.maxBytes!)
        : 256 * 1024 * 1024
    this.maxEntries =
      Number.isFinite(options.maxEntries) && (options.maxEntries ?? 0) >= 0
        ? Math.floor(options.maxEntries!)
        : 0
    this.ttlMs =
      Number.isFinite(options.ttlMs) && (options.ttlMs ?? 0) >= 0
        ? Math.floor(options.ttlMs!)
        : 0
  }

  private pathOf(key: string): string {
    if (!KEY_RE.test(key))
      throw Object.assign(new Error(`非法缓存键：${key}`), { code: 'analysis-cache.invalid-key' })
    return join(this.dir, `${key}.bin`)
  }

  async openWriter(key: string): Promise<AnalysisCacheWriter> {
    const path = this.pathOf(key)
    await mkdir(this.dir, { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
    const handle = await open(tmp, 'wx')
    let closed = false
    return {
      write: async (chunk) => {
        if (closed) throw new Error('缓存写入器已关闭')
        if (chunk.byteLength === 0) return
        await handle.write(chunk)
      },
      commit: async () => {
        if (closed) return
        closed = true
        try {
          await handle.close()
          await rename(tmp, path)
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => undefined)
          throw error
        }
        this.writes += 1
        await this.prune()
      },
      abort: async () => {
        if (closed) return
        closed = true
        try {
          await handle.close()
        } catch {
          /* ignore */
        }
        await rm(tmp, { force: true }).catch(() => undefined)
      },
    }
  }

  async getBytes(key: string): Promise<Uint8Array | null> {
    const path = this.pathOf(key)
    try {
      const bytes = await readFile(path)
      // 更新 mtime 作为最近使用时间（失败不影响读取）
      const now = new Date()
      await utimes(path, now, now).catch(() => undefined)
      return new Uint8Array(bytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    }
  }

  async putBytes(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathOf(key)
    await mkdir(this.dir, { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tmp, bytes, { flag: 'wx' })
      await rename(tmp, path)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    this.writes += 1
    await this.prune()
  }

  async getJson<T = unknown>(key: string): Promise<T | null> {
    const bytes = await this.getBytes(key)
    if (!bytes) return null
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T
    } catch {
      // 缓存损坏当作未命中（派生数据可重建）
      await this.delete(key).catch(() => undefined)
      return null
    }
  }

  async putJson(key: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value)
    await this.putBytes(key, new TextEncoder().encode(text))
  }

  async has(key: string): Promise<boolean> {
    try {
      await stat(this.pathOf(key))
      return true
    } catch {
      return false
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      await unlink(this.pathOf(key))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
      throw error
    }
  }

  async clear(): Promise<void> {
    const entries = await readdir(this.dir).catch(() => [])
    await Promise.all(
      entries
        .filter((name) => name.endsWith('.bin') || name.endsWith('.tmp'))
        .map((name) => rm(join(this.dir, name), { force: true }).catch(() => undefined)),
    )
  }

  async stats(): Promise<AnalysisCacheStats> {
    const entries = await this.scan()
    return {
      entries: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    }
  }

  async statsByKind(): Promise<Required<AnalysisCacheStats>> {
    const entries = await this.scan()
    const byKind: Record<string, { entries: number; bytes: number }> = {}
    for (const entry of entries) {
      const kind = entry.key.split('-')[0] || 'other'
      const bucket = (byKind[kind] ??= { entries: 0, bytes: 0 })
      bucket.entries += 1
      bucket.bytes += entry.size
    }
    return {
      entries: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
      byKind,
    }
  }

  async listKeys(): Promise<string[]> {
    return (await this.scan()).map((entry) => entry.key)
  }

  /** 按 contentHash 失效 L1/L2（查询缓存由调用方按 relationHash 自管）。 */
  async invalidateContentHash(contentHash: string): Promise<number> {
    const token = contentToken(contentHash)
    const entries = await this.scan()
    let removed = 0
    for (const entry of entries) {
      if (
        entry.key.startsWith(`structure-${token}-`) ||
        entry.key.startsWith(`relation-${token}-`)
      ) {
        if (await this.delete(entry.key)) removed += 1
      }
    }
    return removed
  }

  async prune(): Promise<void> {
    let entries = await this.scan()
    const now = Date.now()
    if (this.ttlMs > 0) {
      const cutoff = now - this.ttlMs
      for (const entry of entries) {
        if (entry.mtimeMs < cutoff) {
          await this.delete(entry.key)
        }
      }
      entries = entries.filter((entry) => entry.mtimeMs >= cutoff)
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    const overBudget = (): boolean =>
      total > this.maxBytes || (this.maxEntries > 0 && entries.length > this.maxEntries)
    if (!overBudget()) return
    for (const entry of entries.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (!overBudget()) break
      if (await this.delete(entry.key)) {
        total -= entry.size
        entries = entries.filter((item) => item.key !== entry.key)
      }
    }
  }

  private async scan(): Promise<
    Array<{ key: string; size: number; mtimeMs: number; name: string }>
  > {
    const names = await readdir(this.dir).catch(() => [])
    const entries: Array<{ key: string; size: number; mtimeMs: number; name: string }> = []
    for (const name of names) {
      if (!name.endsWith('.bin')) continue
      try {
        const info = await stat(join(this.dir, name))
        if (!info.isFile()) continue
        entries.push({
          key: name.slice(0, -4),
          size: info.size,
          mtimeMs: info.mtimeMs,
          name,
        })
      } catch {
        /* 文件在扫描中消失：忽略 */
      }
    }
    return entries
  }
}
