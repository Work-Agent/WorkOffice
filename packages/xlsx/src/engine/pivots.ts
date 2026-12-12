// ─── 透视表定义 / 切片器状态的读取 ─────────────────────────────────────
//
// 页面侧 `readPivotDefinition` 原本是 stub（`async () => null`），导致
// `refreshPivotTables` 必然抛 `appPivotDefNotLoaded`，切片器也没有可用于
// 绑定字段/成员的模型。两者都是纯读：从不写盘，也不需要令牌。
//
// 解析本身在 gateway：
//   `parsePivotDefinition(pivotTableXml, cacheDefinitionXml)`
//   `parseSlicerState(reader)`（需要遍历包内部件）
// 这里只负责从包里取文本。

import { readFile } from 'node:fs/promises'
import { bytesOfPath } from './crypto'
import { inflateSync } from 'fflate'

import { parsePivotDefinition } from '@genoffice/xlsx-gateway/gateway/xlsx-pivot'
import {
  parseSlicerState,
  type SlicerPartState,
} from '@genoffice/xlsx-gateway/gateway/xlsx-slicer'

import { rawZipEntries, type RawZipEntry } from '../shared/zip-raw'
import { CommandError, invalid, notFound } from './errors'
import { isCsvPath } from './ref'

/** 部件路径白名单：只允许包内 xml，拒绝任何路径穿越写法。 */
const PART_PATH = /^xl\/[A-Za-z0-9._/-]+\.xml$/

function partPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !PART_PATH.test(value))
    invalid(`${label} 必须是 xl/*.xml 的部件路径：${String(value)}`)
  return value
}

async function readBytes(path: string): Promise<Uint8Array> {
  // 加密工作簿走解密缓存；未解密时 bytesOfPath 会抛 password-required。
  return bytesOfPath(path)
}

function entriesOf(bytes: Uint8Array): Map<string, RawZipEntry> {
  try {
    return rawZipEntries(bytes)
  } catch (error) {
    invalid(`工作簿包结构损坏：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 部件文本（带缓存：parseSlicerState 会对同一部件反复 readText）。 */
function textReader(entries: Map<string, RawZipEntry>): (part: string) => string {
  const cache = new Map<string, string>()
  return (part) => {
    const hit = cache.get(part)
    if (hit !== undefined) return hit
    const entry = entries.get(part)
    if (!entry) invalid(`工作簿里没有部件：${part}`)
    // 0 = stored，8 = deflate：OOXML 部件只会是这两种。
    let text: string
    try {
      const payload = entry.method === 0 ? entry.raw : inflateSync(entry.raw)
      text = new TextDecoder('utf-8').decode(payload)
    } catch (error) {
      invalid(
        `部件无法解压：${part}（${error instanceof Error ? error.message : String(error)}）`,
      )
    }
    cache.set(part, text)
    return text
  }
}

export async function readPivotDefinition(
  path: string,
  pivotPart: unknown,
  cachePart: unknown,
): Promise<unknown> {
  // CSV 会话物化成单表基线，不可能带透视表部件。
  if (isCsvPath(path)) invalid('CSV 会话没有透视表部件')
  const pivotPath = partPath(pivotPart, 'path')
  const cachePath = partPath(cachePart, 'cachePath')
  const readText = textReader(entriesOf(await readBytes(path)))
  const pivotText = readText(pivotPath)
  const cacheText = readText(cachePath)
  try {
    return parsePivotDefinition(pivotText, cacheText)
  } catch (error) {
    if (error instanceof CommandError) throw error
    invalid(`透视表定义无法解析：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 文件里携带的切片器控件；没有部件时返回空数组。
 * 读不出来要抛错（页面据此保持“不知道”，不会把文件部件当成空集合写回）。
 */
export async function readSlicerState(path: string): Promise<SlicerPartState[]> {
  if (isCsvPath(path)) return []
  const entries = entriesOf(await readBytes(path))
  const readText = textReader(entries)
  const paths = [...entries.keys()]
  try {
    return await parseSlicerState({
      paths: async () => paths,
      readText: async (part) => readText(part),
    })
  } catch (error) {
    if (error instanceof CommandError) throw error
    invalid(`切片器部件无法解析：${error instanceof Error ? error.message : String(error)}`)
  }
}
