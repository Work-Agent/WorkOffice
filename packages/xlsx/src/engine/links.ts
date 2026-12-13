// ─── 外部链接：列表与引用单元格（断开链接的前置读） ───────────────────
//
// 这两件事以前只在 Electron main / 原生 sidecar 里做，插件里 `listExternalLinks`
// 之类的桌面方法因此一直没有实现，`ExternalLinksPanel` 是死代码。这里用包内
// XML 直接读：
//
//   xl/workbook.xml                    <externalReferences> 的 [n] 顺序
//   xl/_rels/workbook.xml.rels         rId → externalLink 部件
//   xl/externalLinks/externalLinkN.xml <sheetNames>
//   xl/externalLinks/_rels/*.rels      源路径（rawTarget / 解析后的 source）
//
// 引用单元格（断开要把它们冻结成字面量）来自整簿解析：公式文本里带 `[n]` 的
// 单元格 + 它的缓存值。只读、不探测源文件是否可达（可达性归“更新值”）。

import { readFile } from 'node:fs/promises'
import { bytesOfPath } from './crypto'
import { dirname, resolve } from 'node:path'
import { inflateSync } from 'fflate'

import { parseAddress } from '@genoffice/xlsx-gateway/domain/cell-address'

import { parseWorkbook } from '../shared/xlsx-parse'
import { rawZipEntries, type RawZipEntry } from '../shared/zip-raw'
import { invalid, notFound } from './errors'
import { isCsvPath } from './ref'

export interface ExternalLinkListEntry {
  readonly index: number
  readonly rawTarget: string
  readonly source: string | null
  readonly sheetNames: string[]
}

export interface ExternalLinkUsageCellRead {
  readonly sheet: string
  readonly row: number
  readonly column: number
  readonly value:
    | { readonly kind: 'number'; readonly value: number }
    | { readonly kind: 'text'; readonly value: string }
    | { readonly kind: 'bool'; readonly value: boolean }
    | { readonly kind: 'error'; readonly value: string }
    | { readonly kind: 'missing' }
}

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

function textOf(entries: Map<string, RawZipEntry>, part: string): string | null {
  const entry = entries.get(part)
  if (!entry) return null
  try {
    const payload = entry.method === 0 ? entry.raw : inflateSync(entry.raw)
    return new TextDecoder('utf-8').decode(payload)
  } catch {
    return null
  }
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function attribute(element: string, name: string): string | null {
  const found = new RegExp(`\\b${name}="([^"]*)"`).exec(element)
  return found === null ? null : decodeXml(found[1]!)
}

/** rels 里的 Target → 包内绝对路径（相对 `xl/workbook.xml`）。 */
function partPathOf(target: string): string {
  const clean = target.replace(/\\/g, '/')
  if (clean.startsWith('/')) return clean.slice(1)
  const parts = `xl/${clean}`.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return out.join('/')
}

/** externalLink 部件自己的 rels 路径。 */
function relsPathOf(part: string): string {
  return part.replace(/([^/]+)$/, '_rels/$1.rels')
}

interface RelationshipRead {
  readonly target: string
  readonly targetMode: string | null
}

function relationshipById(relsXml: string | null, id: string): RelationshipRead | null {
  if (relsXml === null) return null
  const element = new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*/>`).exec(relsXml)?.[0]
  if (element === undefined) return null
  return { target: attribute(element, 'Target') ?? '', targetMode: attribute(element, 'TargetMode') }
}

/** rels 里第一条指向源文件的 relationship（Type 以 /externalLinkPath 结尾）。 */
function sourceRelationship(relsXml: string | null): RelationshipRead | null {
  if (relsXml === null) return null
  for (const match of relsXml.matchAll(/<Relationship\b[^>]*\/>/g)) {
    const element = match[0]
    const type = attribute(element, 'Type') ?? ''
    if (!type.endsWith('/externalLinkPath')) continue
    return { target: attribute(element, 'Target') ?? '', targetMode: attribute(element, 'TargetMode') }
  }
  return null
}

/**
 * `file:` Target → 绝对路径。
 *
 * 不能用 `fileURLToPath`：它按**宿主**平台解释 URL，同一份工作簿在 Linux 上会把
 * `file:///C:/data/source.xlsx` 读成 `/C:/data/source.xlsx`，在 Windows 上读成
 * `C:\data\source.xlsx`。Target 是文件里记录下来的值，形态自带答案：盘符 URL 是
 * Windows 路径，带 host 的是 UNC，其余按 posix 绝对路径。
 */
function pathOfFileTarget(target: string): string | null {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  const toWindows = (value: string) => value.replace(/\//g, '\\')
  if (/^\/[A-Za-z]:([/\\]|$)/.test(pathname)) return toWindows(pathname.slice(1))
  if (url.host !== '') return toWindows(`\\\\${url.host}${pathname}`)
  return pathname
}

/** 源 Target → 本地绝对路径；web 源（或无法解析）返回 null。 */
function sourcePathOf(target: string, targetMode: string | null, workbookPath: string): string | null {
  if (target === '') return null
  if (/^https?:/i.test(target)) return null
  if (/^file:/i.test(target)) return pathOfFileTarget(target)
  if (targetMode !== null && targetMode !== 'External') return null
  const asPath = target.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(asPath)) return asPath
  return resolve(dirname(workbookPath), asPath)
}

interface LinkRef {
  readonly index: number
  readonly part: string
  readonly rawTarget: string
  readonly source: string | null
  readonly sheetNames: string[]
}

function linksOf(
  entries: Map<string, RawZipEntry>,
  workbookPath: string,
): LinkRef[] {
  const workbookXml = textOf(entries, 'xl/workbook.xml')
  if (workbookXml === null) return []
  const relsXml = textOf(entries, 'xl/_rels/workbook.xml.rels')
  const refs: { rId: string }[] = []
  for (const match of workbookXml.matchAll(/<externalReference\b[^>]*>/g)) {
    const rId = attribute(match[0], 'r:id') ?? attribute(match[0], 'id')
    if (rId !== null) refs.push({ rId })
  }
  const links: LinkRef[] = []
  refs.forEach((ref, at) => {
    const rel = relationshipById(relsXml, ref.rId)
    if (rel === null) return
    const part = partPathOf(rel.target)
    const partXml = textOf(entries, part) ?? ''
    const sheetNames: string[] = []
    for (const match of partXml.matchAll(/<sheetName\b[^>]*>/g)) {
      const value = attribute(match[0], 'val')
      if (value !== null) sheetNames.push(value)
    }
    const source = sourceRelationship(textOf(entries, relsPathOf(part)))
    const rawTarget = source?.target ?? ''
    links.push({
      index: at + 1,
      part,
      rawTarget,
      source: sourcePathOf(rawTarget, source?.targetMode ?? null, workbookPath),
      sheetNames,
    })
  })
  return links
}

export async function readExternalLinks(path: string): Promise<{ links: ExternalLinkListEntry[] }> {
  if (isCsvPath(path)) return { links: [] }
  const entries = entriesOf(await readBytes(path))
  return {
    links: linksOf(entries, path).map(({ index, rawTarget, source, sheetNames }) => ({
      index,
      rawTarget,
      source,
      sheetNames,
    })),
  }
}

/** 缓存值 → 断链时冻结的字面量（错误值保持 error，journal 会跳过它）。 */
function usageValueOf(
  value: string | number | boolean | null | undefined,
): ExternalLinkUsageCellRead['value'] {
  if (value === null || value === undefined) return { kind: 'missing' }
  if (typeof value === 'number') return { kind: 'number', value }
  if (typeof value === 'boolean') return { kind: 'bool', value }
  if (/^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|SPILL!|CALC!|GETTING_DATA)/.test(value))
    return { kind: 'error', value }
  return { kind: 'text', value }
}

export async function readExternalLinkUsage(
  path: string,
): Promise<{ links: { index: number; cells: ExternalLinkUsageCellRead[] }[] }> {
  if (isCsvPath(path)) return { links: [] }
  const bytes = await readBytes(path)
  const entries = entriesOf(bytes)
  const links = linksOf(entries, path)
  if (links.length === 0) return { links: [] }
  const sheets = parseWorkbook(bytes)
  const byIndex = new Map<number, ExternalLinkUsageCellRead[]>(
    links.map((link) => [link.index, []]),
  )
  for (const sheet of sheets) {
    for (const [address, cell] of Object.entries(sheet.cells)) {
      const formula = cell.formula
      if (!formula || !formula.includes('[')) continue
      const indices = new Set<number>()
      for (const match of formula.matchAll(/\[(\d+)\]/g)) indices.add(Number(match[1]))
      if (indices.size === 0) continue
      let at: { row: number; column: number }
      try {
        at = parseAddress(address)
      } catch {
        continue
      }
      const value = usageValueOf(cell.value)
      for (const index of indices) {
        const list = byIndex.get(index)
        if (!list) continue
        list.push({ sheet: sheet.name, row: at.row, column: at.column, value })
      }
    }
  }
  return {
    links: links.map((link) => ({ index: link.index, cells: byIndex.get(link.index) ?? [] })),
  }
}
