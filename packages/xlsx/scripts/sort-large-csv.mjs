#!/usr/bin/env node
// ─── 大 CSV 外部归并排序（流式、内存有界，可直接执行）──────────────────
//
// 用途：对超出 Univer 完整加载预算的大 CSV（如 39MB 订单明细）做排序并另存
// 新文件；不把整份文件读进内存：按 chunk-rows 分块排序落盘 run，再多路归并。
//
// 用法：
//   node scripts/sort-large-csv.mjs --input orders.csv --output orders.sorted.csv \
//        --column-name 金额 --numeric --desc
//   node scripts/sort-large-csv.mjs -i a.csv -o a.sorted.csv --column 1 [--no-header]
//   可选：--delimiter ,|;|\t  --chunk-rows 50000  --desc  --numeric
//
// 语义：表头保留在首行；输出保留原始记录文本（引号/字段内换行/转义不改写）；
// 默认 UTF-8（源有 BOM 则保留 BOM）；换行沿用源（LF / CRLF）。
// 非数值列按 UTF-16 code unit 字典序；稳定排序（key 相等保持原顺序）。

import { createWriteStream, createReadStream } from 'node:fs'
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const USAGE = `用法: node scripts/sort-large-csv.mjs -i <input.csv> -o <output.csv> --column-name <名称> | --column <1-based序号> [--numeric] [--desc] [--no-header] [--delimiter <,|;|\\t>] [--chunk-rows 50000]`

export function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
  }
  const has = (name) => argv.includes(name)
  return {
    input: value('-i', value('--input', '')),
    output: value('-o', value('--output', '')),
    columnName: value('--column-name', ''),
    columnIndex: value('--column', ''),
    numeric: has('--numeric'),
    desc: has('--desc'),
    header: !has('--no-header'),
    delimiter: value('--delimiter', ''),
    chunkRows: Math.max(1, Number(value('--chunk-rows', '50000'))),
  }
}

/** RFC4180 流式记录解析：引号、转义引号、字段内换行；raw 保留原文（不含行尾）。 */
export class CsvRecordParser {
  constructor(delimiter = ',') {
    this.delimiter = delimiter
    this.inQuotes = false
    this.field = ''
    this.fields = []
    this.raw = ''
    this.fieldStarted = false
  }

  push(chunk) {
    const out = []
    let i = 0
    while (i < chunk.length) {
      const ch = chunk[i]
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

  finish() {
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

function sniffDelimiter(text, explicit) {
  if (explicit) return explicit === '\\t' ? '\t' : explicit
  const end = text.indexOf('\n')
  const header = end >= 0 ? text.slice(0, end) : text
  const counts = { ',': 0, '\t': 0, ';': 0 }
  let inQuotes = false
  for (const ch of header) {
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes && ch in counts) counts[ch] += 1
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  return best && best[1] > 0 ? best[0] : ','
}

async function readHeadText(inputPath, size = 64 * 1024) {
  const handle = await open(inputPath, 'r')
  try {
    const buf = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buf, 0, size, 0)
    // ignoreBOM=true：保留 BOM 字符以便检测/回写（流式 decoder 会自行去掉）
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

/** 流式逐条读取 CSV：首个 yield 是 header（若 options.header），其余为 row。 */
export async function* readCsvRecords(inputPath, options = {}) {
  const head = await readHeadText(inputPath)
  const delimiter = sniffDelimiter(head, options.delimiter)
  const bom = head.charCodeAt(0) === 0xfeff ? '\uFEFF' : ''
  const firstNl = head.indexOf('\n')
  const newline = firstNl > 0 && head[firstNl - 1] === '\r' ? '\r\n' : '\n'

  const parser = new CsvRecordParser(delimiter)
  let first = true
  let headerSeen = false
  const stream = createReadStream(inputPath)
  const decoder = new TextDecoder('utf-8')
  for await (const chunk of stream) {
    let text = decoder.decode(chunk, { stream: true })
    if (first) {
      first = false
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    for (const record of parser.push(text)) {
      if (options.header && !headerSeen) {
        headerSeen = true
        yield { kind: 'header', ...record, bom, newline, delimiter }
      } else yield { kind: 'row', ...record }
    }
  }
  const rest = decoder.decode()
  if (rest) {
    for (const record of parser.push(rest)) {
      if (options.header && !headerSeen) {
        headerSeen = true
        yield { kind: 'header', ...record, bom, newline, delimiter }
      } else yield { kind: 'row', ...record }
    }
  }
  const last = parser.finish()
  if (last) {
    if (options.header && !headerSeen) yield { kind: 'header', ...last, bom, newline, delimiter }
    else yield { kind: 'row', ...last }
  }
}

function compareKeys(a, b, numeric, desc) {
  let cmp
  if (numeric) {
    const na = Number(a)
    const nb = Number(b)
    const aNaN = Number.isNaN(na)
    const bNaN = Number.isNaN(nb)
    if (aNaN && bNaN) cmp = 0
    else if (aNaN) cmp = 1
    else if (bNaN) cmp = -1
    else cmp = na < nb ? -1 : na > nb ? 1 : 0
  } else {
    cmp = a < b ? -1 : a > b ? 1 : 0
  }
  return desc ? -cmp : cmp
}

class MergeHeap {
  constructor(compare) {
    this.items = []
    this.compare = compare
  }
  push(item) {
    const items = this.items
    items.push(item)
    let i = items.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.compare(items[p], items[i]) <= 0) break
      ;[items[p], items[i]] = [items[i], items[p]]
      i = p
    }
  }
  pop() {
    const items = this.items
    if (items.length === 0) return undefined
    const top = items[0]
    const last = items.pop()
    if (items.length > 0) {
      items[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < items.length && this.compare(items[l], items[smallest]) < 0) smallest = l
        if (r < items.length && this.compare(items[r], items[smallest]) < 0) smallest = r
        if (smallest === i) break
        ;[items[i], items[smallest]] = [items[smallest], items[i]]
        i = smallest
      }
    }
    return top
  }
  get size() {
    return this.items.length
  }
}

function resolveColumn(options, headRecord) {
  if (options.columnName) {
    if (!headRecord) throw new Error('需要表头才能按 --column-name 找列')
    const at = headRecord.fields.findIndex((field) => field === options.columnName)
    if (at < 0)
      throw new Error(`表头里找不到列「${options.columnName}」；可用列：${headRecord.fields.join(' / ')}`)
    return at
  }
  const n = Number(String(options.columnIndex).trim())
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`需要 --column-name 或 --column <1-based 序号>\n${USAGE}`)
  return n - 1
}

/**
 * 外部归并排序主入口。
 * 返回 { input, output, inputBytes, outputBytes, rows, runs, column, numeric, desc, elapsedMs }。
 */
export async function sortLargeCsv(options) {
  const started = Date.now()
  if (!options.input || !options.output) throw new Error(USAGE)
  const inputInfo = await stat(options.input)
  if (!inputInfo.isFile()) throw new Error(`不是文件：${options.input}`)
  const workDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-sort-'))
  const cleanup = () => rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  try {
    // 1) 用头部解析出表头/列号（只读前 64KB，不整份进内存）
    const head = await readHeadText(options.input)
    const delimiter = sniffDelimiter(head, options.delimiter)
    let headerFields = null
    if (options.header) {
      const parser = new CsvRecordParser(delimiter)
      const records = parser.push(head.charCodeAt(0) === 0xfeff ? head.slice(1) : head)
      if (records.length === 0) {
        // 表头行超过 64KB 的极端情况：完整流式读取第一条
        for await (const record of readCsvRecords(options.input, {
          header: true,
          delimiter,
        })) {
          if (record.kind === 'header') {
            headerFields = record.fields
            break
          }
        }
      } else headerFields = records[0].fields
    }
    const column = resolveColumn(options, headerFields ? { fields: headerFields } : null)

    // 2) 分块读 → 排序 → 写 run JSONL（{k,r,s}）
    const runPaths = []
    let chunk = []
    let sequence = 0
    let totalRows = 0
    const flushChunk = async () => {
      if (chunk.length === 0) return
      chunk.sort(
        (a, b) => compareKeys(a.key, b.key, options.numeric, options.desc) || a.seq - b.seq,
      )
      const runPath = join(workDir, `run-${runPaths.length}.jsonl`)
      await writeFile(
        runPath,
        `${chunk.map((item) => JSON.stringify({ key: item.key, raw: item.raw, seq: item.seq })).join('\n')}\n`,
        'utf8',
      )
      runPaths.push(runPath)
      totalRows += chunk.length
      chunk = []
    }
    for await (const record of readCsvRecords(options.input, {
      header: options.header,
      delimiter,
    })) {
      if (record.kind === 'header') continue
      chunk.push({ key: record.fields[column] ?? '', raw: record.raw, seq: sequence++ })
      if (chunk.length >= options.chunkRows) await flushChunk()
    }
    await flushChunk()

    // 3) 多路归并（表头/BOM/换行沿用源）
    const probe = await readHeadText(options.input)
    const bom = probe.charCodeAt(0) === 0xfeff ? '\uFEFF' : ''
    const firstNl = probe.indexOf('\n')
    const newline = firstNl > 0 && probe[firstNl - 1] === '\r' ? '\r\n' : '\n'
    let headerRaw = null
    if (options.header) {
      // 从源文件取第一条原始记录文本（高精度复用 vs 重建引号）
      for await (const record of readCsvRecords(options.input, { header: true, delimiter })) {
        if (record.kind === 'header') {
          headerRaw = record.raw
          break
        }
      }
    }

    const out = createWriteStream(options.output)
    const write = (text) =>
      new Promise((resolveWrite, rejectWrite) => {
        if (out.write(text)) {
          resolveWrite()
          return
        }
        const onDrain = () => {
          out.off('error', onError)
          resolveWrite()
        }
        const onError = (error) => {
          out.off('drain', onDrain)
          rejectWrite(error)
        }
        out.once('drain', onDrain)
        out.once('error', onError)
      })
    try {
      if (bom) await write(bom)
      if (headerRaw !== null) await write(`${headerRaw}${newline}`)
      const compare = (a, b) =>
        compareKeys(a.key, b.key, options.numeric, options.desc) || a.seq - b.seq
      const heap = new MergeHeap(compare)
      const readers = []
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
          const item = JSON.parse(first.value)
          heap.push({ ...item, run: runIndex })
        }
      }
      while (heap.size > 0) {
        const item = heap.pop()
        await write(`${item.raw}${newline}`)
        const reader = readers[item.run]
        const next = await reader.iterator.next()
        if (!next.done) {
          heap.push({ ...JSON.parse(next.value), run: item.run })
        } else {
          reader.rl.close()
        }
      }
      for (const reader of readers) reader.rl.close()
      await new Promise((resolveEnd, rejectEnd) => {
        out.once('finish', resolveEnd)
        out.once('error', rejectEnd)
        out.end()
      })
    } catch (error) {
      out.destroy()
      throw error
    }

    const outputInfo = await stat(options.output)
    return {
      input: resolve(options.input),
      output: resolve(options.output),
      inputBytes: inputInfo.size,
      outputBytes: outputInfo.size,
      rows: totalRows,
      runs: runPaths.length,
      column,
      numeric: Boolean(options.numeric),
      desc: Boolean(options.desc),
      elapsedMs: Date.now() - started,
    }
  } finally {
    await cleanup()
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!options.input || !options.output) {
    console.error(USAGE)
    process.exit(2)
  }
  const result = await sortLargeCsv(options)
  console.log(JSON.stringify(result, null, 2))
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (invoked === import.meta.url) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
