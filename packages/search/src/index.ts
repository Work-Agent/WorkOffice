import type { Entry, Item, ListOptions, PluginCommand, ReadOptions } from '@work-studio/sdk'
import { literalSearchRanges, normalizeSearchText, searchSnippet, wholeWordAt } from '../../../shared/search'
import { matchRects } from '../../pdf/src/shared/match'
import { searchLocator } from '../../pdf/src/shared/locator'
import type { PageEntry } from '../../pdf/src/shared/vendor'
import { slideTarget } from '../../pptx/src/shared/slide-location'
import { cellTarget } from '../../xlsx/src/shared/search-location'

const OFFICE = /\.(?:docx|docm|dotx|xlsx|xlsm|xltx|csv|pptx|pptm|potx|pdf)$/iu
const TEXT = /(?:^|\.)(?:txt|text|md|markdown|log|rst|org|json|jsonl|ndjson|xml|html?|ya?ml|toml|ini|cfg|conf|tsv|css|scss|less|js|cjs|mjs|ts|jsx|tsx|sh|zsh|bash|py|rb|go|rs|java|kt|cs|c|cc|cpp|h|hpp|sql|vue|svelte|swift|tex|rtf|makefile)$/iu
const PAGE_SIZE = 500
const MAX_FILES = 20_000
const MAX_RESULTS = 100
const MAX_INDEX_SEGMENTS = 500_000
const MAX_INDEX_CHARS = 32_000_000
const REFRESH_MS = 1_500

type Segment = {
  locator: string
  text: string
  folded: string
  positions?: PageEntry['items']
  line?: number
}

type IndexedFile = {
  fingerprint: string
  name: string
  segments: Segment[]
  partial: boolean
  failed: boolean
  textlessPages: number
}

type Workspace = {
  files: Map<string, IndexedFile>
  job?: Promise<void>
  checked: number
  revision?: string
  incompleteInventory: boolean
  skipped: number
}

type ResourceAccess = {
  ls(ref: string, options: ListOptions): Promise<Entry[]>
  read(ref: string, options: ReadOptions): Promise<Item[]>
}

const workspaces = new Map<string, Workspace>()

async function inventory(root: string, access: ResourceAccess) {
  const entries: Entry[] = []
  const pending = [root]
  let incomplete = false
  for (const dir of pending) {
    let after = ''
    for (;;) {
      let page: Entry[]
      try {
        page = await access.ls(dir, { limit: PAGE_SIZE, scope: 'content-index:' + after })
      } catch (error) {
        if (dir === root) throw error
        incomplete = true
        break
      }
      for (const entry of page) {
        if (entry.type === 'dir') pending.push(entry.ref)
        else if (entry.type === 'file' && (OFFICE.test(entry.name) || TEXT.test(entry.name))) entries.push(entry)
      }
      if (entries.length >= MAX_FILES || pending.length > MAX_FILES) return { entries: entries.slice(0, MAX_FILES), incomplete: true }
      if (page.length < PAGE_SIZE) break
      const next = page.at(-1)!.name
      if (next <= after) {
        incomplete = true
        break
      }
      after = next
    }
  }
  return { entries, incomplete }
}

function fingerprint(entry: Entry): string {
  return `${entry.size ?? ''}:${entry.modifiedAt ?? ''}`
}

async function project(entry: Entry, access: ResourceAccess): Promise<IndexedFile> {
  const index: IndexedFile = {
    fingerprint: fingerprint(entry), name: entry.name, segments: [],
    partial: false, failed: false, textlessPages: 0,
  }
  try {
    // Adapter-owned projection options travel through the existing resource read call.
    const options = { limit: 1, searchIndex: OFFICE.test(entry.name) ? true : 'text' }
    const rows = await access.read(entry.ref, options)
    const body = rows.find((row) => Array.isArray(row.segments))
    if (!body) return { ...index, failed: true }
    index.segments = (body.segments as Item[]).flatMap((row) => {
      if (typeof row.text !== 'string' || typeof row.locator !== 'string') return []
      const folded = normalizeSearchText(row.text)
      if (!folded) return []
      return [{
        text: row.text, folded, locator: row.locator,
        ...(Array.isArray(row.positions) ? { positions: row.positions as PageEntry['items'] } : {}),
        ...(typeof row.line === 'number' ? { line: row.line } : {}),
      }]
    })
    index.partial = body.partial === true
    index.textlessPages = typeof body.textlessPages === 'number' ? body.textlessPages : 0
    return index
  } catch {
    return { ...index, failed: true }
  }
}

async function refresh(index: Workspace, root: string, access: ResourceAccess): Promise<void> {
  const { entries, incomplete } = await inventory(root, access)
  index.incompleteInventory = incomplete
  for (const entry of entries) {
    const cached = index.files.get(entry.ref)
    if (cached && (cached.failed || cached.fingerprint !== fingerprint(entry))) index.files.delete(entry.ref)
  }
  const current = new Set(entries.map((entry) => entry.ref))
  for (const ref of index.files.keys()) {
    if (!current.has(ref)) index.files.delete(ref)
  }

  let segments = [...index.files.values()].reduce((sum, file) => sum + file.segments.length, 0)
  let chars = 0
  for (const file of index.files.values()) {
    for (const segment of file.segments) chars += segment.text.length
  }
  index.skipped = 0
  for (const entry of entries) {
    if (index.files.has(entry.ref)) continue
    if (segments >= MAX_INDEX_SEGMENTS || chars >= MAX_INDEX_CHARS) {
      index.skipped++
      continue
    }
    const file = await project(entry, access)
    for (const [i, segment] of file.segments.entries()) {
      if (segments >= MAX_INDEX_SEGMENTS || chars + segment.text.length > MAX_INDEX_CHARS) {
        file.segments.length = i
        file.partial = true
        break
      }
      chars += segment.text.length
      segments++
    }
    index.files.set(entry.ref, file)
  }
}

function rangeOf(segment: Segment, needle: string) {
  if (!segment.folded.includes(needle)) return
  for (const match of literalSearchRanges(segment.text, needle)) {
    if (!/^(?=.*\d)[a-z\d][a-z\d./_-]+$/i.test(needle) ||
        wholeWordAt(segment.text, match.start, match.end)) return match
  }
}

function positionOf(segment: Segment, page: number): string {
  if (page) return `PDF 第 ${page} 页`
  if (segment.line !== undefined) return `第 ${segment.line} 行`
  const slide = slideTarget(segment.locator)
  if (slide !== null) return `PPT 第 ${slide + 1} 页`
  const cell = cellTarget(segment.locator)
  if (cell) return `工作表「${cell.sheet}」${cell.range}`
  const block = /^docx:block:(\d+)$/.exec(segment.locator)
  return block ? `正文块 ${block[1]}` : ''
}

function results(index: Workspace, query: string, limit: number) {
  const needle = normalizeSearchText(query)
  const terms = needle.split(' ').filter(Boolean)
  const hits: Array<{
    ref: string; locator: string; position: string; name: string; snippet: string; score: number; line?: number
  }> = []
  let truncated = false
  if (needle) for (const [ref, file] of index.files) {
    const nameScore = normalizeSearchText(file.name).includes(needle) ? 1 : 0
    const byLocation = new Map<string, (typeof hits)[number]>()
    for (const segment of file.segments) {
      const exact = rangeOf(segment, needle)
      const multiTerm = !exact && terms.length > 1 && terms.every((term) => rangeOf(segment, term))
      const range = exact ?? (multiTerm ? rangeOf(segment, terms[0]!) : undefined)
      if (!range) continue
      const location = segment.locator
      const score = (exact ? 4 : 2) + nameScore
      const previous = byLocation.get(location)
      if (previous && previous.score >= score) continue
      const page = Number(/^pdf:page:(\d+)$/.exec(location)?.[1])
      const rects = page && segment.positions
        ? matchRects({ text: segment.text, lower: segment.folded, items: segment.positions }, range.start, range.end)
        : []
      byLocation.set(location, {
        ref, name: file.name, score,
        locator: rects.length ? searchLocator(page, rects) : location,
        position: positionOf(segment, page),
        snippet: searchSnippet(segment.text, range.start, range.end),
        ...(segment.line !== undefined ? { line: segment.line } : {}),
      })
    }
    const ordered = [...byLocation.values()].sort((a, b) => b.score - a.score)
    if (ordered.length > 8) truncated = true
    hits.push(...ordered.slice(0, 8))
  }
  hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref))
  const files = [...index.files.values()]
  return {
    hits: hits.slice(0, limit),
    truncated: truncated || hits.length > limit,
    coverage: {
      indexing: Boolean(index.job),
      indexed: files.filter((file) => !file.failed).length,
      failed: files.filter((file) => file.failed).length,
      partial: files.filter((file) => file.partial).length,
      textlessPages: files.reduce((sum, file) => sum + file.textlessPages, 0),
      skipped: index.skipped,
      incompleteInventory: index.incompleteInventory,
    },
  }
}

const query: PluginCommand = {
  summary: '统一搜索工作区正文，返回可打开的精确位置和索引覆盖。ref 使用当前工作区根目录。',
  args: { 
    ref: { type: 'string', required: true }, query: { type: 'string', required: true },
    limit: { type: 'number' }, wait: { type: 'boolean' }, revision: { type: 'string' },
  },
  expose: { agent: true },
  async run(input, ctx) {
    const { access } = ctx as typeof ctx & { access?: ResourceAccess }
    if (!access) throw new Error('当前 WorkStudio 不支持索引取数')
    const root = new URL(input.ref)
    if (root.protocol !== 'file:' || root.search || root.hash) throw new Error('请使用工作区根目录的 file:// 地址')
    if (root.pathname.endsWith('/') && root.pathname.length > 1) root.pathname = root.pathname.slice(0, -1)
    const ref = root.href
    let index = workspaces.get(ref)
    if (!index) {
      index = { files: new Map(), checked: 0, incompleteInventory: false, skipped: 0 }
      workspaces.set(ref, index)
      for (const [key, cached] of workspaces) {
        if (workspaces.size <= 4) break
        if (key !== ref && !cached.job) workspaces.delete(key)
      }
    }
    const current = index
    const revision = typeof input.revision === 'string' ? input.revision : undefined
    const stale = revision !== undefined ? current.revision !== revision : Date.now() - current.checked >= REFRESH_MS
    if (!current.job && stale) {
      current.job = refresh(current, ref, access).catch((error) => {
        current.files.clear()
        current.skipped = 0
        current.incompleteInventory = true
        ctx.log.warn(`搜索索引刷新失败：${String(error)}`)
      }).finally(() => {
        current.job = undefined
        current.revision = revision
        current.checked = Date.now()
      })
    }
    if (input.wait !== false) await current.job
    if (typeof input.query !== 'string') throw new Error('缺少搜索词')
    return results(current, input.query, Math.max(1, Math.min(MAX_RESULTS, Math.trunc(Number(input.limit) || 50))))
  },
}

export const workstudio = {
  resources: {},
  commands: { 'search.query': query },
  lifecycle: { deactivate: () => { workspaces.clear() } },
}
