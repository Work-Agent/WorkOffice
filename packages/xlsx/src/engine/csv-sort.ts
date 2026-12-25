// ─── 大 CSV 外部归并排序（引擎侧实现）─────────────────────────────────
//
// 给 `xlsx.page {op:'sortSave'}` 用：大表排序并另存副本（不经过 Univer，
// 不物化 XLSX 基线，内存有界）。算法同 `scripts/sort-large-csv.mjs`：
//   - 流式逐条解析 CSV（RFC4180：引号、转义引号、字段内换行）；
//   - 每 chunkRows 行在内存排序后写 run（JSONL：{k:[keys], r:raw, s:seq}）；
//   - K 路最小堆归并输出，保留原始记录文本（表头/引号/换行/BOM/编码）。
//
// 支持编码：UTF-8（可带 BOM）、UTF-16LE/BE（带 BOM）；其它（如 GBK）明确拒绝
// 而不是乱码排序。数值列支持显式 `numeric` 或 `auto`（首个 chunk 全为有限
// 数字才按数值比较；否则按文本字典序）。稳定排序（同 key 保持源顺序）。

import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CommandError } from './errors'

export type CsvSortOrder = 'asc' | 'desc' | 'a' | 'd'

export interface CsvSortKeyInput {
  readonly column: number
  readonly order: CsvSortOrder
  /** true/false 显式指定；'auto'（缺省）按首个 chunk 自动判断数值列。 */
  readonly numeric?: boolean | 'auto'
}

export interface CsvSortOptions {
  readonly inputPath: string
  readonly outputPath: string
  readonly keys: readonly CsvSortKeyInput[]
  readonly hasHeader: boolean
  readonly delimiter?: string
  readonly chunkRows?: number
  readonly workDir?: string
  readonly onProgress?: (progress: {
    phase: 'read' | 'merge'
    rows: number
    runs: number
    totalRows?: number
  }) => void
  readonly signal?: AbortSignal
}

export interface CsvSortResult {
  readonly rows: number
  readonly runs: number
  readonly elapsedMs: number
  readonly keys: ReadonlyArray<{ column: number; order: 'asc' | 'desc'; numeric: boolean }>
  readonly delimiter: string
  readonly encoding: 'utf-8' | 'utf-16le' | 'utf-16be'
}

type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be'

interface ResolvedKey {
  readonly column: number
  readonly desc: boolean
  readonly numeric: boolean
}

interface ParsedRecord {
  readonly raw: string
  readonly fields: string[]
}

/** RFC4180 流式记录解析（与 scripts/sort-large-csv.mjs 同一状态机）。 */
class CsvRecordParser {
  private readonly delimiter: string
  private inQuotes = false
  private field = ''
  private fields: string[] = []
  private raw = ''
  private fieldStarted = false

  constructor(delimiter: string) {
    this.delimiter = delimiter
  }

  push(chunk: string): ParsedRecord[] {
    const out: ParsedRecord[] = []
    let i = 0
    while (i < chunk.length) {
      const ch = chunk[i]!
      if (this.inQuotes) {
        this.raw += ch
        if (ch === '"') {
          if (chunk[i + 1] === '"') {
            this.field += '"'
            this.raw += '"'
            i += 2
            continue
          }
          this.inQuotes = false
          i += 1
          continue
        }
        this.field += ch
        i += 1
        continue
      }
      if (ch === '"' && !this.fieldStarted && this.field === '') {
        this.inQuotes = true
        this.fieldStarted = true
        this.raw += ch
        i += 1
        continue
      }
      if (ch === this.delimiter) {
        this.fields.push(this.field)
        this.field = ''
        this.fieldStarted = false
        this.raw += ch
        i += 1
        continue
      }
      if (ch === '\r' || ch === '\n') {
        let skip = 1
        if (ch === '\r' && chunk[i + 1] === '\n') skip = 2
        else if (ch === '\n' && chunk[i + 1] === '\r') skip = 2
        this.fields.push(this.field)
        this.field = ''
        this.fieldStarted = false
        out.push({ raw: this.raw, fields: this.fields })
        this.fields = []
        this.raw = ''
        i += skip
        continue
      }
      this.field += ch
      this.raw += ch
      this.fieldStarted = true
      i += 1
    }
    return out
  }

  finish(): ParsedRecord | null {
    if (this.field !== '' || this.fields.length > 0 || this.raw !== '') {
      this.fields.push(this.field)
      const record = { raw: this.raw, fields: this.fields }
      this.field = ''
      this.fields = []
      this.raw = ''
      this.fieldStarted = false
      return record
    }
    return null
  }
}

async function readHeadBytes(inputPath: string, size = 64 * 1024): Promise<Buffer> {
  const handle = await open(inputPath, 'r')
  try {
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function detectEncoding(head: Buffer): { encoding: Encoding; bomBytes: Buffer } {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf)
    return { encoding: 'utf-8', bomBytes: Buffer.from([0xef, 0xbb, 0xbf]) }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xfe && head[2] === 0x00 && head[3] === 0x00)
    throw new CommandError(
      'command.unsupported',
      'UTF-32 CSV 不支持大表排序；请另存为 UTF-8 后重试。',
    )
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe)
    return { encoding: 'utf-16le', bomBytes: Buffer.from([0xff, 0xfe]) }
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff)
    return { encoding: 'utf-16be', bomBytes: Buffer.from([0xfe, 0xff]) }
  // 无 BOM：按 UTF-8 校验（stream:true 让尾部不完整的多字节序列先挂起，
  // 只对真正的非法字节序列报错）
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true })
  } catch {
    throw new CommandError(
      'command.unsupported',
      'CSV 不是 UTF-8/UTF-16 编码（可能是 GBK/GB18030）：大表排序暂只支持 UTF-8/UTF-16，请另存为 UTF-8 后重试。',
    )
  }
  return { encoding: 'utf-8', bomBytes: Buffer.alloc(0) }
}

function decodeHead(head: Buffer, encoding: Encoding): string {
  let offset = 0
  if (encoding === 'utf-8' && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) offset = 3
  else if (encoding === 'utf-16le' && head[0] === 0xff && head[1] === 0xfe) offset = 2
  else if (encoding === 'utf-16be' && head[0] === 0xfe && head[1] === 0xff) offset = 2
  return new TextDecoder(encoding).decode(head.subarray(offset))
}

function sniffDelimiter(text: string, explicit: string | undefined, inputPath: string): string {
  if (explicit !== undefined && explicit !== '') return explicit === '\\t' ? '\t' : explicit
  if (/\.tsv$/i.test(inputPath)) return '\t'
  const end = text.indexOf('\n')
  const header = end >= 0 ? text.slice(0, end) : text
  const counts: Record<string, number> = { ',': 0, '\t': 0, ';': 0 }
  let inQuotes = false
  for (const ch of header) {
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes && ch in counts) counts[ch] = (counts[ch] ?? 0) + 1
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  return best && best[1] > 0 ? best[0]! : ','
}

interface StreamHeader {
  readonly bom: boolean
  readonly newline: string
  readonly delimiter: string
  readonly encoding: Encoding
  readonly bomBytes: Buffer
}

function deriveHeaderInfo(head: Buffer, inputPath: string, explicitDelimiter?: string): {
  header: StreamHeader
  headText: string
} {
  const { encoding, bomBytes } = detectEncoding(head)
  const headText = decodeHead(head, encoding)
  const delimiter = sniffDelimiter(headText, explicitDelimiter, inputPath)
  const firstNl = headText.indexOf('\n')
  const newline = firstNl > 0 && headText[firstNl - 1] === '\r' ? '\r\n' : '\n'
  return {
    header: { bom: bomBytes.length > 0, newline, delimiter, encoding, bomBytes },
    headText,
  }
}

async function* streamRecords(
  inputPath: string,
  header: StreamHeader,
  hasHeader: boolean,
  signal?: AbortSignal,
): AsyncGenerator<{ kind: 'header' | 'row'; record: ParsedRecord }> {
  const parser = new CsvRecordParser(header.delimiter)
  let headerSeen = false
  let decoder = new TextDecoder(header.encoding)
  const stream = createReadStream(inputPath, { highWaterMark: 1 << 20 })
  // 手动跳过 BOM 字节：TextDecoder 默认会去掉初始 BOM，但分块边界由我们控制更稳。
  let first = true
  const emit = function* (records: ParsedRecord[]): Generator<{ kind: 'header' | 'row'; record: ParsedRecord }> {
    for (const record of records) {
      if (hasHeader && !headerSeen) {
        headerSeen = true
        yield { kind: 'header', record }
      } else yield { kind: 'row', record }
    }
  }
  for await (const chunk of stream) {
    if (signal?.aborted) {
      stream.destroy()
      throw new CommandError('command.cancelled', '排序已取消')
    }
    let bytes = chunk as Buffer
    if (first) {
      first = false
      if (header.bomBytes.length > 0 && bytes.length >= header.bomBytes.length) {
        const matches = header.bomBytes.every((value, index) => bytes[index] === value)
        if (matches) bytes = bytes.subarray(header.bomBytes.length)
      }
    }
    const text = decoder.decode(bytes, { stream: true })
    for (const item of emit(parser.push(text))) yield item
  }
  const rest = decoder.decode()
  if (rest) for (const item of emit(parser.push(rest))) yield item
  const last = parser.finish()
  if (last) for (const item of emit([last])) yield item
}

function encodeOutput(text: string, encoding: Encoding): Buffer {
  if (encoding === 'utf-8') return Buffer.from(text, 'utf8')
  const le = Buffer.from(text, 'utf16le')
  if (encoding === 'utf-16le') return le
  const be = Buffer.allocUnsafe(le.length)
  for (let i = 0; i + 1 < le.length; i += 2) {
    be[i] = le[i + 1]!
    be[i + 1] = le[i]!
  }
  return be
}

function isNumericText(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return true
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
}

function compareValue(a: string, b: string, numeric: boolean): number {
  if (numeric) {
    const na = Number(a)
    const nb = Number(b)
    const aNaN = Number.isNaN(na) || a.trim() === ''
    const bNaN = Number.isNaN(nb) || b.trim() === ''
    if (aNaN && bNaN) return 0
    if (aNaN) return 1
    if (bNaN) return -1
    return na < nb ? -1 : na > nb ? 1 : 0
  }
  return a < b ? -1 : a > b ? 1 : 0
}

interface SortItem {
  keys: string[]
  raw: string
  seq: number
  run?: number
}

function compareItems(a: SortItem, b: SortItem, keys: readonly ResolvedKey[]): number {
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!
    const cmp = compareValue(a.keys[index] ?? '', b.keys[index] ?? '', key.numeric)
    if (cmp !== 0) return key.desc ? -cmp : cmp
  }
  return a.seq - b.seq
}

class MergeHeap {
  private readonly items: SortItem[] = []
  constructor(private readonly compare: (a: SortItem, b: SortItem) => number) {}
  push(item: SortItem): void {
    const items = this.items
    items.push(item)
    let i = items.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.compare(items[p]!, items[i]!) <= 0) break
      ;[items[p], items[i]] = [items[i]!, items[p]!]
      i = p
    }
  }
  pop(): SortItem | undefined {
    const items = this.items
    if (items.length === 0) return undefined
    const top = items[0]
    const last = items.pop()!
    if (items.length > 0) {
      items[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < items.length && this.compare(items[l]!, items[smallest]!) < 0) smallest = l
        if (r < items.length && this.compare(items[r]!, items[smallest]!) < 0) smallest = r
        if (smallest === i) break
        ;[items[i], items[smallest]] = [items[smallest]!, items[i]!]
        i = smallest
      }
    }
    return top
  }
  get size(): number {
    return this.items.length
  }
}

export async function sortCsvToFile(options: CsvSortOptions): Promise<CsvSortResult> {
  const started = Date.now()
  if (!options.keys || options.keys.length === 0)
    throw new CommandError('command.invalid', '缺少排序键')
  if (!options.keys.every((key) => Number.isInteger(key.column) && key.column >= 0))
    throw new CommandError('command.invalid', '排序列非法')
  const chunkRows = Math.max(1, Math.floor(options.chunkRows ?? 50_000))
  const headBytes = await readHeadBytes(options.inputPath)
  const { header, headText } = deriveHeaderInfo(headBytes, options.inputPath, options.delimiter)

  // 1) 表头（文件名/列校验）——直接从头 64KB 解析第一条记录
  let headerRecord: ParsedRecord | null = null
  if (options.hasHeader) {
    const parser = new CsvRecordParser(header.delimiter)
    const firstRecords = parser.push(headText)
    headerRecord = firstRecords[0] ?? null
    if (!headerRecord) {
      for await (const entry of streamRecords(options.inputPath, header, true, options.signal)) {
        if (entry.kind === 'header') {
          headerRecord = entry.record
          break
        }
      }
    }
    if (!headerRecord) throw new CommandError('command.invalid', 'CSV 为空或缺少表头')
    for (const key of options.keys)
      if (key.column >= headerRecord.fields.length)
        throw new CommandError(
          'command.invalid',
          `排序列 ${key.column + 1} 超出表头列数（${headerRecord.fields.length}）`,
        )
  }

  const workDir = await mkdtemp(join(options.workDir ?? tmpdir(), 'csv-sort-'))
  const runPaths: string[] = []
  let resolvedKeys: ResolvedKey[] | null = null
  let chunk: SortItem[] = []
  let sequence = 0
  let totalRows = 0
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) throw new CommandError('command.cancelled', '排序已取消')
  }
  const resolveModes = (sample: SortItem[]): ResolvedKey[] => {
    return options.keys.map((key, index) => {
      const normalizedOrder: 'asc' | 'desc' =
        key.order === 'desc' || key.order === 'd' ? 'desc' : 'asc'
      let numeric = key.numeric === true
      if (key.numeric === undefined || key.numeric === 'auto') {
        const values = sample.map((item) => item.keys[index] ?? '')
        const nonEmpty = values.filter((value) => value.trim() !== '')
        numeric = nonEmpty.length > 0 && nonEmpty.every(isNumericText)
      }
      return { column: key.column, desc: normalizedOrder === 'desc', numeric }
    })
  }
  const flushChunk = async (): Promise<void> => {
    if (chunk.length === 0) return
    if (!resolvedKeys) resolvedKeys = resolveModes(chunk)
    chunk.sort((a, b) => compareItems(a, b, resolvedKeys!))
    const runPath = join(workDir, `run-${runPaths.length}.jsonl`)
    await writeFile(
      runPath,
      `${chunk.map((item) => JSON.stringify({ k: item.keys, r: item.raw, s: item.seq })).join('\n')}\n`,
      'utf8',
    )
    runPaths.push(runPath)
    totalRows += chunk.length
    chunk = []
    options.onProgress?.({ phase: 'read', rows: totalRows, runs: runPaths.length })
  }

  try {
    // 2) 分块读 → 排序 → 写 run
    for await (const entry of streamRecords(
      options.inputPath,
      header,
      options.hasHeader,
      options.signal,
    )) {
      throwIfAborted()
      if (entry.kind === 'header') continue
      const record = entry.record
      const keys = options.keys.map((key) => record.fields[key.column] ?? '')
      chunk.push({ keys, raw: record.raw, seq: sequence++ })
      if (chunk.length >= chunkRows) await flushChunk()
    }
    await flushChunk()
    if (!resolvedKeys)
      resolvedKeys = resolveModes([])

    // 3) 多路归并输出（保留源编码/BOM/换行；原始记录文本不变）
    const out = createWriteStream(options.outputPath, { highWaterMark: 1 << 20 })
    let pending = ''
    const flushPending = async (force = false): Promise<void> => {
      if (pending === '') return
      if (!force && pending.length < 512 * 1024) return
      const text = pending
      pending = ''
      const buffer = encodeOutput(text, header.encoding)
      if (!out.write(buffer)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          const onDrain = (): void => {
            out.off('error', onError)
            resolveDrain()
          }
          const onError = (error: Error): void => {
            out.off('drain', onDrain)
            rejectDrain(error)
          }
          out.once('drain', onDrain)
          out.once('error', onError)
        })
      }
    }
    try {
      if (header.bomBytes.length > 0) {
        if (!out.write(header.bomBytes)) {
          await new Promise<void>((resolveDrain) => out.once('drain', () => resolveDrain()))
        }
      }
      if (options.hasHeader && headerRecord) pending += `${headerRecord.raw}${header.newline}`
      const compare = (a: SortItem, b: SortItem): number => compareItems(a, b, resolvedKeys!)
      const heap = new MergeHeap(compare)
      const readers: Array<{ rl: { close(): void }; iterator: AsyncIterator<string> }> = []
      for (const runPath of runPaths) {
        const rl = createInterface({
          input: createReadStream(runPath, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        })
        const iterator = rl[Symbol.asyncIterator]()
        const runIndex = readers.length
        readers.push({ rl, iterator })
        const first = await iterator.next()
        if (!first.done) {
          const parsed = JSON.parse(first.value) as { k: string[]; r: string; s: number }
          heap.push({ keys: parsed.k, raw: parsed.r, seq: parsed.s, run: runIndex })
        }
      }
      let merged = 0
      while (heap.size > 0) {
        throwIfAborted()
        const item = heap.pop()!
        pending += `${item.raw}${header.newline}`
        await flushPending()
        merged += 1
        if (merged % 20_000 === 0)
          options.onProgress?.({ phase: 'merge', rows: merged, runs: runPaths.length, totalRows })
        const reader = readers[item.run ?? 0]!
        const next = await reader.iterator.next()
        if (!next.done) {
          const parsed = JSON.parse(next.value) as { k: string[]; r: string; s: number }
          heap.push({ keys: parsed.k, raw: parsed.r, seq: parsed.s, run: item.run })
        } else {
          reader.rl.close()
        }
      }
      await flushPending(true)
      await new Promise<void>((resolveEnd, rejectEnd) => {
        out.once('finish', resolveEnd)
        out.once('error', rejectEnd)
        out.end()
      })
    } catch (error) {
      out.destroy()
      throw error
    }

    return {
      rows: totalRows,
      runs: runPaths.length,
      elapsedMs: Date.now() - started,
      keys: (resolvedKeys ?? []).map((key) => ({
        column: key.column,
        order: key.desc ? 'desc' : 'asc',
        numeric: key.numeric,
      })),
      delimiter: header.delimiter,
      encoding: header.encoding,
    }
  } catch (error) {
    await rm(options.outputPath, { force: true }).catch(() => undefined)
    throw error
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
