// ─── 查询与连接：只读列表 ─────────────────────────────────────────────
//
// gateway 的 `listWorkbookQueries` 已经能解析 `xl/connections.xml`、工作表
// rels 里的 queryTable / table 关系与目标区域；缺的只是“谁来读部件”。
// 这里给一个基于 zip 条目的 PartReader，不联网、不探测源（刷新另说）。

import { readFile } from 'node:fs/promises'
import { bytesOfPath } from './crypto'
import { inflateSync } from 'fflate'

import { listWorkbookQueries } from '@genoffice/xlsx-gateway/gateway/xlsx-connections'

import { rawZipEntries, type RawZipEntry } from '../shared/zip-raw'
import { invalid, notFound } from './errors'
import { isCsvPath } from './ref'

async function readBytes(path: string): Promise<Uint8Array> {
  return bytesOfPath(path)
}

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

export async function readQueries(path: string): Promise<unknown[]> {
  if (isCsvPath(path)) return []
  const entries = entriesOf(await readBytes(path))
  return listWorkbookQueries(async (part) => textOf(entries, part))
}
