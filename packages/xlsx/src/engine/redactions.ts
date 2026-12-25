// ─── 脱敏部件的读取（页面打开时一次） ──────────────────────────────────
//
// 标记只存在 `xl/gxRedactions.json` 里，是"读者选择不让人看"的唯一记录。
// 因此这里的失败语义只有一个方向：**读不出来就报 unreadable**，绝不降级成
// "没有任何标记"（那正好会把用户藏起来的值交出去）。保存侧对应地发 null，
// 让 gateway 保持文件里原有的部件不动。
//
// 大文件（几十 MB）不能为了一个 JSON 部件把整份 zip 读进主进程：走
// `shared/zip-raw.ts` 的按路径随机读（只读中央目录 + 目标 entry 的压缩段）。
// zip64 / 加密（已解锁在内存）等场景回退旧的整份字节路径；结果按
// `(path, size, mtime)` 做 2 项 LRU 缓存（页面每次打开都会调一次）。

import { stat } from 'node:fs/promises'
import { inflateSync } from 'fflate'

import {
  parseRedactionPart,
  REDACTION_PART_PATH,
  type SheetRedactionState,
} from '@genoffice/xlsx-gateway/gateway/xlsx-redaction'

import { bytesOfPath, unlockedBytes } from './crypto'
import { isCsvPath } from './ref'
import { rawZipEntries, readZipPartFromPath } from '../shared/zip-raw'

export type RedactionsReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly error: string }
  | { readonly status: 'ok'; readonly states: SheetRedactionState[]; readonly source: 'part' }

interface CacheEntry {
  readonly size: number
  readonly mtimeMs: number
  readonly result: RedactionsReadResult
}

const MAX_CACHE = 2
const cache = new Map<string, CacheEntry>()

function remember(path: string, size: number, mtimeMs: number, result: RedactionsReadResult): void {
  cache.delete(path)
  cache.set(path, { size, mtimeMs, result })
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** 旧的整份字节路径（加密已解锁 / zip64 / 兼容兜底）。 */
function payloadFromBytes(bytes: Uint8Array): Uint8Array | null {
  const entry = rawZipEntries(bytes).get(REDACTION_PART_PATH)
  if (!entry) return null
  // 0 = stored，8 = deflate：这两种是这个部件会出现的全部形态。
  return entry.method === 0 ? entry.raw : inflateSync(entry.raw)
}

export async function readRedactions(path: string): Promise<RedactionsReadResult> {
  // CSV 会话（物化基线）不可能带脱敏部件：当作 absent，而不是去解基线。
  if (isCsvPath(path)) return { status: 'absent' }
  const info = await stat(path).catch(() => null)
  if (info) {
    const hit = cache.get(path)
    if (hit && hit.size === info.size && hit.mtimeMs === info.mtimeMs) return hit.result
  }

  let result: RedactionsReadResult
  try {
    let payload: Uint8Array | null
    const plain = unlockedBytes(path)
    if (plain) {
      payload = payloadFromBytes(plain)
    } else {
      try {
        payload = await readZipPartFromPath(path, REDACTION_PART_PATH)
      } catch {
        // zip64 / 随机读失败：回退整份字节路径，保持与旧实现一致的语义。
        payload = payloadFromBytes(await bytesOfPath(path))
      }
    }
    if (payload === null) {
      result = { status: 'absent' }
    } else {
      try {
        const text = new TextDecoder('utf-8').decode(payload)
        result = { status: 'ok', states: parseRedactionPart(text), source: 'part' }
      } catch (error) {
        result = {
          status: 'unreadable',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  } catch (error) {
    result = {
      status: 'unreadable',
      error: `读取工作簿失败，脱敏标记无法确认：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (info) remember(path, info.size, info.mtimeMs, result)
  return result
}
