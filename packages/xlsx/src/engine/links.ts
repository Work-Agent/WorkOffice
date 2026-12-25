// ─── 外部链接：列表与引用单元格（断开链接的前置读） ───────────────────
//
// 这两件事以前只在 GenOffice 主进程引擎里做，插件里 `listExternalLinks`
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

import { stat } from 'node:fs/promises'
import { bytesOfPath, unlockedBytes } from './crypto'
import { dirname, resolve } from 'node:path'
import { inflateSync } from 'fflate'

import { parseAddress } from '@genoffice/xlsx-gateway/domain/cell-address'

import { parseWorkbook } from '../shared/xlsx-parse'
import {
  listZipPartsFromPath,
  rawZipEntries,
  readZipPartTextFromPath,
  Zip64UnsupportedError,
  type RawZipEntry,
} from '../shared/zip-raw'
import { CommandError, invalid } from './errors'
import { TS_PARSE_MAX_BYTES, tsParseBudget } from './read'
import { isCsvPath, type XlsxFile } from './ref'
import { wasmFindCells, wasmSession } from './wasm-read'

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

function toListEntries(links: LinkRef[]): { links: ExternalLinkListEntry[] } {
  return {
    links: links.map(({ index, rawTarget, source, sheetNames }) => ({
      index,
      rawTarget,
      source,
      sheetNames,
    })),
  }
}

async function legacyExternalLinks(path: string): Promise<{ links: ExternalLinkListEntry[] }> {
  const entries = entriesOf(await readBytes(path))
  return toListEntries(linksOf(entries, path))
}

/** 按路径随机读版 linksOf：只读 workbook/rels/externalLink 几个小部件。 */
async function linksOfPath(path: string): Promise<LinkRef[]> {
  const text = (part: string) => readZipPartTextFromPath(path, part)
  const workbookXml = await text('xl/workbook.xml')
  if (workbookXml === null) return []
  const relsXml = await text('xl/_rels/workbook.xml.rels')
  const refs: { rId: string }[] = []
  for (const match of workbookXml.matchAll(/<externalReference\b[^>]*>/g)) {
    const rId = attribute(match[0], 'r:id') ?? attribute(match[0], 'id')
    if (rId !== null) refs.push({ rId })
  }
  const links: LinkRef[] = []
  for (const [at, ref] of refs.entries()) {
    const rel = relationshipById(relsXml, ref.rId)
    if (rel === null) continue
    const part = partPathOf(rel.target)
    const partXml = (await text(part)) ?? ''
    const sheetNames: string[] = []
    for (const match of partXml.matchAll(/<sheetName\b[^>]*>/g)) {
      const value = attribute(match[0], 'val')
      if (value !== null) sheetNames.push(value)
    }
    const source = sourceRelationship(await text(relsPathOf(part)))
    const rawTarget = source?.target ?? ''
    links.push({
      index: at + 1,
      part,
      rawTarget,
      source: sourcePathOf(rawTarget, source?.targetMode ?? null, path),
      sheetNames,
    })
  }
  return links
}

async function linksForUsage(path: string): Promise<LinkRef[]> {
  if (unlockedBytes(path)) return linksOf(entriesOf(await readBytes(path)), path)
  try {
    await listZipPartsFromPath(path)
    return await linksOfPath(path)
  } catch (error) {
    if (error instanceof Zip64UnsupportedError)
      return linksOf(entriesOf(await readBytes(path)), path)
    // 损坏 / 非 zip：回退整份字节路径以保持与旧实现相同的报错语义。
    return linksOf(entriesOf(await readBytes(path)), path)
  }
}

export async function readExternalLinks(path: string): Promise<{ links: ExternalLinkListEntry[] }> {
  if (isCsvPath(path)) return { links: [] }
  if (unlockedBytes(path)) return legacyExternalLinks(path)
  try {
    // 先校验包结构（随便机读中央目录）：损坏包的报错语义与旧实现一致。
    await listZipPartsFromPath(path)
  } catch (error) {
    if (error instanceof Zip64UnsupportedError) return legacyExternalLinks(path)
    invalid(`工作簿包结构损坏：${error instanceof Error ? error.message : String(error)}`)
  }
  return toListEntries(await linksOfPath(path))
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

function usageValueOfUnknown(value: unknown): ExternalLinkUsageCellRead['value'] {
  if (value === null || value === undefined) return { kind: 'missing' }
  if (typeof value === 'number') return { kind: 'number', value }
  if (typeof value === 'boolean') return { kind: 'bool', value }
  return usageValueOf(String(value))
}

function linkIndicesIn(formula: string): number[] {
  const indices = new Set<number>()
  for (const match of formula.matchAll(/\[(\d+)\]/g)) indices.add(Number(match[1]))
  return [...indices]
}

/** 小文件：整包解析（保持旧语义；受 tsParseBudget 约束，不会落到大文件上）。 */
async function usageViaBytes(
  path: string,
  links: LinkRef[],
): Promise<{ links: { index: number; cells: ExternalLinkUsageCellRead[] }[] }> {
  const bytes = await readBytes(path)
  const sheets = parseWorkbook(bytes)
  const byIndex = new Map<number, ExternalLinkUsageCellRead[]>(
    links.map((link) => [link.index, []]),
  )
  for (const sheet of sheets) {
    for (const [address, cell] of Object.entries(sheet.cells)) {
      const formula = cell.formula
      if (!formula || !formula.includes('[')) continue
      const indices = linkIndicesIn(formula)
      if (indices.length === 0) continue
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

/** 大文件：走引擎分页 `find_cells` 找含 `[n]` 的公式，不整包解析。 */
async function usageViaWasm(
  file: XlsxFile,
  hash: string,
  links: LinkRef[],
  path: string,
): Promise<{ links: { index: number; cells: ExternalLinkUsageCellRead[] }[] }> {
  const byIndex = new Map<number, ExternalLinkUsageCellRead[]>(
    links.map((link) => [link.index, []]),
  )
  // 表名映射（id → name）：匹配结果里只有 sheetId。
  const battery = await wasmSession(file, hash)
  const nameById =
    battery?.meta.sheets?.length
      ? new Map((battery.meta.sheets ?? []).map((sheet) => [sheet.id, sheet.name]))
      : null
  if (!nameById)
    throw new CommandError(
      'command.too-large',
      '工作簿过大且 wasm 引擎不可用：断开/改源外部链接需要公式索引；请在页面内处理。',
    )
  let cursor: { sheetId: string; row: number; column: number } | undefined
  let complete = false
  let pages = 0
  const MAX_PAGES = 20
  const PAGE_LIMIT = 2_000
  while (pages < MAX_PAGES) {
    const result = await wasmFindCells(file, hash, {
      query: '[',
      lookIn: 'formulas',
      ...(cursor === undefined ? {} : { resumeAt: cursor }),
      limit: PAGE_LIMIT,
    })
    if (!result) break
    pages += 1
    for (const match of result.matches) {
      const formula = match.formulaText
      if (!formula || !formula.includes('[')) continue
      const indices = linkIndicesIn(formula)
      if (indices.length === 0) continue
      const sheetName = nameById.get(match.sheetId) ?? match.sheetId
      const value = usageValueOfUnknown(match.value)
      for (const index of indices) {
        const list = byIndex.get(index)
        if (!list) continue
        list.push({ sheet: sheetName, row: match.row, column: match.column, value })
      }
    }
    complete = result.complete
    if (complete || !result.nextCursor) break
    cursor = result.nextCursor
    if (result.indexingComplete === false) {
      // 索引尚未就绪：短暂等待后重试同一游标（不推进页数上限之外）
      let waited = 0
      while (waited < 20) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        waited += 1
        const retried = await wasmFindCells(file, hash, {
          query: '[',
          lookIn: 'formulas',
          ...(cursor === undefined ? {} : { resumeAt: cursor }),
          limit: PAGE_LIMIT,
        })
        if (!retried) break
        for (const match of retried.matches) {
          const formula = match.formulaText
          if (!formula || !formula.includes('[')) continue
          const indices = linkIndicesIn(formula)
          if (indices.length === 0) continue
          const sheetName = nameById.get(match.sheetId) ?? match.sheetId
          const value = usageValueOfUnknown(match.value)
          for (const index of indices) {
            const list = byIndex.get(index)
            if (!list) continue
            list.push({ sheet: sheetName, row: match.row, column: match.column, value })
          }
        }
        complete = retried.complete
        if (complete || retried.nextCursor === undefined) break
        cursor = retried.nextCursor
      }
    }
  }
  if (!complete)
    throw new CommandError(
      'command.too-large',
      `工作簿过大（${path} 的公式引用扫描未在预算内完成）：请在页面内处理外部链接，或缩小文件。`,
    )
  return {
    links: links.map((link) => ({ index: link.index, cells: byIndex.get(link.index) ?? [] })),
  }
}

export async function readExternalLinkUsage(
  fileOrPath: XlsxFile | string,
  hash?: string,
): Promise<{ links: { index: number; cells: ExternalLinkUsageCellRead[] }[] }> {
  const path = typeof fileOrPath === 'string' ? fileOrPath : fileOrPath.path
  if (isCsvPath(path)) return { links: [] }
  const links = await linksForUsage(path)
  if (links.length === 0) return { links: [] }

  if (typeof fileOrPath === 'string' || !hash) {
    const info = await stat(path).catch(() => null)
    if (info && info.size > TS_PARSE_MAX_BYTES)
      throw new CommandError(
        'command.too-large',
        `工作簿 ${(info.size / 1048576).toFixed(1)} MB 过大：断开/改源外部链接需要完整加载；` +
          '请在页面内处理，或先缩小文件。',
      )
    return usageViaBytes(path, links)
  }

  const budget = await tsParseBudget(fileOrPath, hash)
  if (!budget.exceeded) return usageViaBytes(path, links)
  return usageViaWasm(fileOrPath, hash, links, path)
}
