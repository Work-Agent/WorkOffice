// ─── 查询与连接：只读列表 ─────────────────────────────────────────────
//
// gateway 的 `listWorkbookQueries` 已经能解析 `xl/connections.xml`、工作表
// rels 里的 queryTable / table 关系与目标区域；缺的只是“谁来读部件”。
// 这里给一个基于 zip 条目/随机读的 PartReader，不联网、不探测源（刷新另说）。
// 大文件走按路径随机读（只读中央目录 + 目标部件），不把整份 xlsx 读进内存；
// zip64 / 已解锁加密包回退旧的整份字节路径。

import { inflateSync } from 'fflate'

import { listWorkbookQueries } from '@genoffice/xlsx-gateway/gateway/xlsx-connections'

import { bytesOfPath, unlockedBytes } from './crypto'
import { openZipReader, rawZipEntries, Zip64UnsupportedError, type RawZipEntry } from '../shared/zip-raw'
import { invalid } from './errors'
import { isCsvPath } from './ref'

function entriesOf(bytes: Uint8Array): Map<string, RawZipEntry> {
  try {
    return rawZipEntries(bytes)
  } catch (error) {
    invalid(`工作簿包结构损坏：${error instanceof Error ? error.message : String(error)}`)
  }
}

function textOf(entries: Map<string, RawZipEntry>, part: string): string | undefined {
  const entry = entries.get(part)
  if (!entry) return undefined
  try {
    const payload = entry.method === 0 ? entry.raw : inflateSync(entry.raw)
    return new TextDecoder('utf-8').decode(payload)
  } catch {
    return undefined
  }
}

async function legacyQueries(path: string): Promise<unknown[]> {
  const entries = entriesOf(await bytesOfPath(path))
  return listWorkbookQueries(async (part) => textOf(entries, part))
}

export async function readQueries(path: string): Promise<unknown[]> {
  if (isCsvPath(path)) return []
  if (unlockedBytes(path)) return legacyQueries(path)
  let reader
  try {
    reader = await openZipReader(path)
  } catch (error) {
    if (error instanceof Zip64UnsupportedError) return legacyQueries(path)
    invalid(`工作簿包结构损坏：${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return await listWorkbookQueries(async (part) => (await reader.readText(part)) ?? undefined)
  } finally {
    await reader.close()
  }
}
