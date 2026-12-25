// ─── CSV 源：把 .csv 物化成 XLSX 基线 ────────────────────────────────
//
// 只有一件事：**磁盘上的权威文件永远是 .csv，基线是派生缓存。**
// 读通路（meta / range / open / chunk / formulas / audit）全部照旧走 XLSX，
// 只是字节来源从 `readFile(file.path)` 换成 `baselineOf(file)`；写通路拿到
// 的是页面序列化好的 CSV 文本，直接落盘。这样 wasm/TS 两条读路、`xlsx.read`、
// 页面全部复用，不需要第二套表格模型。
//
// 缓存键是 `(ref, 磁盘哈希)`：保存后哈希变，旧基线自然失效，不需要显式清理；
// 上限 2 份，与 `loadView` / wasm 会话的预算一致。

import { copyFile, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

import {
  csvRows,
  decodeCsvBuffer,
  resolveImportDelimiter,
  splitSepDeclaration,
  MAX_CSV_COLS,
  MAX_CSV_ROWS,
} from '@genoffice/xlsx-gateway/gateway/csv-import'
import { csvToXlsxBufferFast } from './csv-xlsx'

import {
  DEFAULT_CSV_DIALECT,
  csvFromRows,
  detectNewline,
  normalizeDelimiter,
  type CsvDialect,
} from '../shared/csv'
import { a1Of, parseWorkbook, readRange, usedRange } from '../shared/workbook'
import { CommandError, invalid } from './errors'
import { hashOfFile } from './hash'
import { limits } from './limits'
import { getScope } from './scope'
import { emitOpenProgress } from './open-progress'
import { bytesOfPath, unlockedBytes } from './crypto'
import { PAGE_PARSE_BYTES, isCsvPath, isTsvPath, pathOf, type XlsxFile } from './ref'

/** 物化结果：基线 + 方言 + 空表标记，一次解码的产物全留在这里。 */
export interface CsvSource {
  kind: 'csv'
  /** 磁盘 CSV 字节的哈希：CAS / `baseHash` / 保存回执都用它。 */
  hash: string
  /** 磁盘 CSV 体积（状态栏、资源面板用它，不是基线体积）。 */
  size: number
  /** 物化出来的 XLSX 基线：`open` / `chunk` / 读通路都吃它。 */
  baseline: Uint8Array
  dialect: CsvDialect
  /** 源 CSV 没有数据行（页面显示空表提示，仍是一份合法工作簿）。 */
  empty: boolean
  sheetName: string
  /** 首屏预览：前 ~600 行原始字段（引擎建索引期间先渲染，避免空白网格）。 */
  preview: string[][]
}

interface CacheEntry {
  hash: string
  source: CsvSource
}

const MAX_SOURCES = 2
const CSV_PREVIEW_ROWS = 600
const sources = new Map<string, CacheEntry>()

// ── CSV 物化基线持久化缓存（派生数据，可按 contentHash 重建）────────
// CSV → XLSX 物化对 50 万行大文件约 15s；跨进程/多次分析复用同一基线，
// 避免每次打开/诊断都重新生成。目录放在 dataDir/analysis-cache/csv-baseline，
// 与 L1/L2 缓存同属派生层，失败自动回退重新物化。
const CSV_BASELINE_CACHE_VERSION = 'v1'
const CSV_BASELINE_CACHE_MAX_ENTRIES = 4
const CSV_BASELINE_CACHE_MAX_BYTES = 128 * 1024 * 1024

function baselineCacheDir(): string | null {
  try {
    const dir = (getScope() as { dataDir?: unknown }).dataDir
    return typeof dir === 'string' && dir ? join(dir, 'analysis-cache', 'csv-baseline') : null
  } catch {
    return null
  }
}

function baselineCachePath(dir: string, hash: string): string {
  return join(dir, `csv-baseline-${CSV_BASELINE_CACHE_VERSION}-${hash}.xlsx`)
}

async function readCachedCsvBaseline(hash: string): Promise<Uint8Array | null> {
  const dir = baselineCacheDir()
  if (!dir) return null
  const target = baselineCachePath(dir, hash)
  try {
    const bytes = await readFile(target)
    if (bytes.byteLength === 0) return null
    const now = new Date()
    await utimes(target, now, now).catch(() => undefined)
    return new Uint8Array(bytes)
  } catch {
    return null
  }
}

async function pruneCsvBaselineCache(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter(
      (name) => name.startsWith('csv-baseline-') && name.endsWith('.xlsx'),
    )
    const entries: Array<{ name: string; size: number; mtimeMs: number }> = []
    for (const name of names) {
      try {
        const info = await stat(join(dir, name))
        if (info.isFile()) entries.push({ name, size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        /* ignore */
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    while (
      entries.length > CSV_BASELINE_CACHE_MAX_ENTRIES ||
      total > CSV_BASELINE_CACHE_MAX_BYTES
    ) {
      const oldest = entries.shift()
      if (!oldest) break
      await rm(join(dir, oldest.name), { force: true }).catch(() => undefined)
      total -= oldest.size
    }
  } catch {
    /* cache housekeeping failure is non-fatal */
  }
}

async function writeCachedCsvBaseline(hash: string, baseline: Uint8Array): Promise<void> {
  const dir = baselineCacheDir()
  if (!dir) return
  try {
    await mkdir(dir, { recursive: true })
    const target = baselineCachePath(dir, hash)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(tmp, baseline, { flag: 'wx' })
      await rename(tmp, target)
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined)
      return
    }
    await pruneCsvBaselineCache(dir)
  } catch {
    /* cache write failure is non-fatal */
  }
}

export function resetCsvSources(): void {
  sources.clear()
}

/** 清空持久化 CSV 基线缓存（缓存维护/重置用）。 */
export async function clearCsvBaselineCache(): Promise<void> {
  const dir = baselineCacheDir()
  if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

export { isCsvPath }

/**
 * 工作表名：文件名去扩展名 → 清洗 Excel 不允许的字符 → 截 31 字符 → 空名回落。
 * 不做去重：CSV 只有一张表。
 */
export function csvSheetName(path: string): string {
  const raw = basename(path, extname(path))
  const cleaned = raw
    .replace(/[\\/?*[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31)
  return cleaned || 'Sheet1'
}

function dialectOf(bytes: Uint8Array, text: string, tabSeparated = false): CsvDialect {
  // BOM 先判：`decodeCsvBuffer` 会吃掉 BOM，但“要不要写回去”得看原始字节。
  // UTF-16 的 BOM 也算 BOM（FF FE / FE FF）—— 否则保存会把它的 BOM 丢掉。
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff
  const utf8 = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const bom = utf16le || utf16be || utf8
  const encoding: CsvDialect['encoding'] = utf16le
    ? 'utf-16le'
    : utf16be
      ? 'utf-16be'
      : utf8
        ? 'utf-8'
        : // 没有 BOM 的 UTF-8 与本地编码在字节上不可区分：按 UTF-8 读（解码失败由
          // TextDecoder 的替换字符兜住），写回统一 UTF-8（§6.8），这里只做标注。
          text.includes('\uFFFD')
          ? 'legacy'
          : 'utf-8'
  return {
    // `.tsv` 的方言由扩展名给定：内容里出现逗号不该把列切成逗号。
    delimiter: tabSeparated ? '\t' : normalizeDelimiter(resolveImportDelimiter(text)),
    newline: detectNewline(text, DEFAULT_CSV_DIALECT.newline),
    bom,
    encoding,
  }
}

/**
 * CSV 的物化源；`.xlsx` 返回 null（调用方回落磁盘字节）。
 *
 * `knownHash` 让已经算过哈希的调用方（`status` / `meta`）不必再读一遍文件。
 */
export async function sourceOf(file: XlsxFile, knownHash?: string): Promise<CsvSource | null> {
  if (!isCsvPath(file.path)) return null
  const hash = knownHash ?? (await hashOfFile(file))
  // 用规范化绝对路径做键：同一文件可能以未编码/百分号编码等不同 file URL 传入，
  // 不能让同一份 CSV 基线和预览缓存因 URL 写法不同而重复物化。
  const sourceKey = file.path
  const hit = sources.get(sourceKey)
  if (hit && hit.hash === hash) {
    // 命中即刷成最近使用（LRU 用插入顺序）
    sources.delete(sourceKey)
    sources.set(sourceKey, hit)
    return hit.source
  }

  // 先按源体积预检，再读：大 CSV 不要先整份读进来/物化完才拒（会先吃满内存）。
  const maxSourceBytes = limits().maxCsvSourceBytes
  if (file.size > maxSourceBytes)
    throw new CommandError(
      'command.too-large',
      `CSV 源文件 ${(file.size / 1048576).toFixed(1)} MB 超过上限 ` +
        `${(maxSourceBytes / 1048576).toFixed(0)} MB（CSV 需要整份物化为 XLSX 基线）：无法打开。`,
    )
  emitOpenProgress(file.ref, 'prepare', 0.1)
  const bytes = new Uint8Array(await readFile(file.path))
  emitOpenProgress(file.ref, 'materialize-csv-read', 0)
  const text = decodeCsvBuffer(bytes)
  const dialect = dialectOf(bytes, text, isTsvPath(file.path))
  // 首屏预览：只取前几百行（生成器惰性产出，不会扫完整份 CSV）。
  const preview: string[][] = []
  for (const row of csvRows(text, dialect.delimiter)) {
    preview.push([...row])
    if (preview.length >= CSV_PREVIEW_ROWS) break
  }
  // 进度节流：worksheetXmlChunks 每行回调一次，不能每行都广播事件。
  let lastProgressAt = 0
  let lastFraction = -1
  const onProgress = (progress: { readonly phase: string; readonly fraction: number }): void => {
    const fraction = Math.max(0, Math.min(1, progress.fraction))
    const now = Date.now()
    if (
      fraction < 1 &&
      now - lastProgressAt < 100 &&
      Math.abs(fraction - lastFraction) < 0.02
    )
      return
    lastProgressAt = now
    lastFraction = fraction
    emitOpenProgress(
      file.ref,
      progress.phase === 'read' ? 'materialize-csv-read' : 'materialize-csv-write',
      fraction,
    )
  }
  // 分隔符显式传：让嗅探器再判一次会在“正文比表头更像表格”时换列。
  let baseline: Uint8Array
  let empty = preview.length === 0
  const cachedBaseline = await readCachedCsvBaseline(hash)
  if (cachedBaseline) {
    baseline = cachedBaseline
    emitOpenProgress(file.ref, 'materialize-csv-write', 1)
  } else {
    const materialized = await csvToXlsxBufferFast(
      text,
      csvSheetName(file.path),
      dialect.delimiter,
      { onProgress },
    )
    emitOpenProgress(file.ref, 'materialize-csv-write', 1)
    baseline = new Uint8Array(materialized.buffer)
    empty = materialized.empty
    await writeCachedCsvBaseline(hash, baseline)
  }
  if (baseline.byteLength > PAGE_PARSE_BYTES)
    throw new CommandError(
      'command.too-large',
      `CSV 物化后 ${baseline.byteLength} 字节超过基线上限 ${PAGE_PARSE_BYTES}（页面读不了这么大的表）`,
    )

  const source: CsvSource = {
    kind: 'csv',
    hash,
    size: bytes.byteLength,
    baseline,
    dialect,
    empty,
    sheetName: csvSheetName(file.path),
    preview,
  }
  sources.set(sourceKey, { hash, source })
  while (sources.size > MAX_SOURCES) {
    const oldest = sources.keys().next().value
    if (!oldest) break
    sources.delete(oldest)
  }
  return source
}

export interface CsvInspectPreview {
  sheetName: string
  hash: string
  /** 源 CSV 总行数（含表头/空行由 csvRows 规则决定） */
  rowCount: number
  columnCount: number
  preview: string[][]
}

export interface CsvTextSource extends CsvInspectPreview {
  text: string
  dialect: CsvDialect
}

/**
 * T1.5：CSV 轻量预览 + 完整文本源。
 * 只读取文本 + 扫描行数/列数 + 保留前 maxPreviewRows 行，不物化 XLSX 基线；
 * 分析直读列式 Relation（diagnose/query）与 inspect 共用这层文本解析，
 * 避免为结构发现或首次查询触发整份 CSV 基线生成与 wasm open。
 */
/** 与 csvRows 相同的引号/换行/trailing-empty 语义，但只统计行列，不分配字段字符串。 */
function csvShapeOfText(input: string, delimiter: string): { rows: number; columns: number } {
  const stripped = splitSepDeclaration(input).text
  const text = stripped.startsWith('\uFEFF') ? stripped.slice(1) : stripped
  let parsedRows = 0
  let yieldedRows = 0
  let columns = 0
  let heldEmpty = 0
  let heldMaxColumns = 0
  let rowLength = 0
  let rowHasText = false
  let fieldHasText = false
  let rowHadQuote = false
  let quoted = false
  const fail = (message: string): never => {
    throw new Error(`CSV import rejected: ${message}`)
  }
  const pushField = (): void => {
    if (fieldHasText) rowHasText = true
    fieldHasText = false
    rowLength += 1
    if (rowLength > MAX_CSV_COLS) fail(`too many columns (cap ${MAX_CSV_COLS})`)
  }
  const endRow = (): void => {
    parsedRows += 1
    if (parsedRows > MAX_CSV_ROWS) fail(`too many rows (cap ${MAX_CSV_ROWS})`)
    if (!rowHasText && !rowHadQuote) {
      heldEmpty += 1
      if (rowLength > heldMaxColumns) heldMaxColumns = rowLength
    } else {
      yieldedRows += heldEmpty + 1
      if (heldMaxColumns > columns) columns = heldMaxColumns
      if (rowLength > columns) columns = rowLength
      heldEmpty = 0
      heldMaxColumns = 0
    }
    rowLength = 0
    rowHasText = false
    fieldHasText = false
    rowHadQuote = false
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (quoted) {
      if (code === 34) {
        if (text.charCodeAt(index + 1) === 34) index += 1
        else quoted = false
      } else if (code === 13) {
        if (text.charCodeAt(index + 1) === 10) index += 1
      }
      continue
    }
    if (code === 34 && !fieldHasText) {
      quoted = true
      rowHadQuote = true
    } else if (code === delimiter.charCodeAt(0)) {
      pushField()
    } else if (code === 10 || code === 13) {
      if (code === 13 && text.charCodeAt(index + 1) === 10) index += 1
      pushField()
      endRow()
    } else {
      fieldHasText = true
    }
  }
  if (fieldHasText || rowLength > 0 || rowHadQuote) {
    pushField()
    if (rowHasText || rowHadQuote) {
      yieldedRows += heldEmpty + 1
      if (heldMaxColumns > columns) columns = heldMaxColumns
      if (rowLength > columns) columns = rowLength
    }
  }
  return { rows: yieldedRows, columns: yieldedRows > 0 ? Math.max(columns, 1) : 0 }
}

export async function csvTextSource(
  file: XlsxFile,
  knownHash?: string,
  maxPreviewRows = 100,
): Promise<CsvTextSource | null> {
  if (!isCsvPath(file.path)) return null
  const maxSourceBytes = limits().maxCsvSourceBytes
  if (file.size > maxSourceBytes)
    throw new CommandError(
      'command.too-large',
      `CSV 源文件 ${(file.size / 1048576).toFixed(1)} MB 超过上限 ` +
        `${(maxSourceBytes / 1048576).toFixed(0)} MB（CSV 需要整份物化为 XLSX 基线）：无法打开。`,
    )
  const hash = knownHash ?? (await hashOfFile(file))
  const bytes = new Uint8Array(await readFile(file.path))
  const text = decodeCsvBuffer(bytes)
  const dialect = dialectOf(bytes, text, isTsvPath(file.path))
  const preview: string[][] = []
  const limitRows = Math.max(1, Math.floor(maxPreviewRows))
  for (const row of csvRows(text, dialect.delimiter)) {
    preview.push([...row])
    if (preview.length >= limitRows) break
  }
  const { rows: rowCount, columns: columnCount } = csvShapeOfText(text, dialect.delimiter)
  return {
    sheetName: csvSheetName(file.path),
    hash,
    rowCount,
    columnCount,
    preview,
    text,
    dialect,
  }
}

/** T1.5：inspect 专用轻量 CSV 预览（不物化 XLSX 基线）。 */
export async function csvInspectPreview(
  file: XlsxFile,
  knownHash?: string,
  maxPreviewRows = 100,
): Promise<CsvInspectPreview | null> {
  const source = await csvTextSource(file, knownHash, maxPreviewRows)
  if (!source) return null
  return {
    sheetName: source.sheetName,
    hash: source.hash,
    rowCount: source.rowCount,
    columnCount: source.columnCount,
    preview: source.preview,
  }
}

/**
 * 把权威字节落到 wasm 会话的临时文件里（首次 open 用）。
 * 普通 xlsx 直接 `copyFile` —— 87 MB 的文件不必先整份读进 Node 内存再写出去。
 */
export async function materializeBaseline(file: XlsxFile, target: string): Promise<void> {
  const source = await sourceOf(file)
  if (source) {
    await writeFile(target, source.baseline)
    return
  }
  const plain = unlockedBytes(file.path)
  if (plain) {
    await writeFile(target, plain)
    return
  }
  const from = file.storageRef ? pathOf(file.storageRef) : file.path
  await copyFile(from, target)
}

/** 读通路的统一入口：CSV 给物化基线，XLSX 给磁盘字节。 */
export async function baselineOf(file: XlsxFile): Promise<Uint8Array> {
  const source = await sourceOf(file)
  if (source) return source.baseline
  // 加密工作簿：解密后的字节在内存里；还没解密就抛 password-required。
  return bytesOfPath(file.path)
}

/**
 * 视图 → CSV 文本（单表、值）：无页面 `apply` 与 `saveAs` 的写产物。
 *
 * 用 `usedRange` 定界、`readRange` 取显示文本——与 `xlsx.read {what:'range'}`
 * 同一份投影，所以“agent 读到的”与“存进去的”不会分叉。
 * 空表产出空字符串（`csvFromRows([])`）。
 */
export async function csvTextFromView(
  bytes: Uint8Array,
  dialect: CsvDialect,
  sheetName?: string,
): Promise<string> {
  let view
  try {
    view = await parseWorkbook(bytes)
  } catch (error) {
    invalid(`无法把工作簿转成 CSV：${error instanceof Error ? error.message : String(error)}`)
  }
  const sheet =
    (sheetName ? view.byName.get(sheetName) : undefined) ?? view.sheets[0]
  if (!sheet) return ''
  const bounds = usedRange(sheet)
  if (!bounds) return ''
  const range = `${a1Of(bounds.startRow, bounds.startColumn)}:${a1Of(bounds.endRow, bounds.endColumn)}`
  // 上限给足：这里是“整表导出”，截断会静默丢数据，只受 MAX_CSV_EXPORT_CHARS 约束。
  const read = readRange(view, sheet.name, range, 20_000_000)
  if (read.truncated) invalid('工作表过大，无法整体导出为 CSV（改用页面导出）')
  return csvFromRows(
    read.rows.map((row) => row.cells.map((cell) => cell.text)),
    dialect,
  )
}
