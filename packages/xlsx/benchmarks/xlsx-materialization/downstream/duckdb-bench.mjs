// Benchmark-only DuckDB-Wasm harness for T2 insert / T3 query experiments.
// 与生产 duckdb.ts 隔离：仅用于实验，不改变生产导入/查询路径。

import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import * as arrow from 'apache-arrow'

const require = createRequire(import.meta.url)

export class BenchDuckDbWorkerAdapter {
  constructor() {
    this.worker = new Worker(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs'), {
      workerData: {
        mod: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs'),
        name: 'duckdb-analysis',
        type: 'commonjs',
      },
    })
    this.listeners = new Map()
    this.worker.on('message', (data) => this.dispatch('message', { data }))
    this.worker.on('error', (error) => this.dispatch('error', error))
    this.worker.on('exit', (code) => this.dispatch('close', { code }))
  }

  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }

  removeEventListener(type, fn) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== fn))
  }

  dispatch(type, event) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }

  postMessage(message, transfer) {
    this.worker.postMessage(message, transfer)
  }

  terminate() {
    return this.worker.terminate()
  }

  async heapUsedBytes() {
    try {
      const stats = await this.worker.getHeapStatistics?.()
      return stats?.used_heap_size === undefined ? null : Number(stats.used_heap_size)
    } catch {
      return null
    }
  }

  async heapTotalBytes() {
    try {
      const stats = await this.worker.getHeapStatistics?.()
      return stats?.total_heap_size === undefined ? null : Number(stats.total_heap_size)
    } catch {
      return null
    }
  }
}

export async function openDuckDb() {
  const duckdb = require('@duckdb/duckdb-wasm')
  const wasmPath = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm')
  const adapter = new BenchDuckDbWorkerAdapter()
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), adapter)
  const t0 = performance.now()
  await db.instantiate(wasmPath, null, () => {})
  const instantiateMs = performance.now() - t0
  const t1 = performance.now()
  await db.open({ path: ':memory:', maximumThreads: 1 })
  const openMs = performance.now() - t1
  const conn = await db.connect()
  let version = 'unknown'
  try {
    version = await db.getVersion()
  } catch {
    /* ignore */
  }
  return { duckdb, db, conn, adapter, version, wasmPath, instantiateMs, openMs }
}

async function settleWithin(promise, ms = 500) {
  if (!promise) return
  let timer
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function closeDuckDb(duck) {
  if (!duck) return
  await settleWithin(duck.conn?.close?.(), 500)
  await settleWithin(duck.db?.terminate?.(), 500)
  await settleWithin(duck.adapter?.terminate?.(), 500)
}

export function processMemorySnapshot() {
  const usage = process.memoryUsage()
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  }
}

export function createMemorySampler(options = {}) {
  const intervalMs = options.intervalMs ?? 5
  const adapter = options.adapter ?? null
  const workerIntervalMs = options.workerIntervalMs ?? 100
  const peaks = {
    rssBytes: 0,
    heapUsedBytes: 0,
    heapTotalBytes: 0,
    externalBytes: 0,
    arrayBuffersBytes: 0,
  }
  let timer = null
  let workerTimer = null
  let workerHeapPeakBytes = null
  let samplingWorker = false
  const sample = () => {
    const usage = process.memoryUsage()
    peaks.rssBytes = Math.max(peaks.rssBytes, usage.rss)
    peaks.heapUsedBytes = Math.max(peaks.heapUsedBytes, usage.heapUsed)
    peaks.heapTotalBytes = Math.max(peaks.heapTotalBytes, usage.heapTotal)
    peaks.externalBytes = Math.max(peaks.externalBytes, usage.external)
    peaks.arrayBuffersBytes = Math.max(peaks.arrayBuffersBytes, usage.arrayBuffers)
  }
  return {
    start() {
      if (timer) return
      sample()
      timer = setInterval(sample, intervalMs)
      timer.unref?.()
      if (adapter) {
        workerTimer = setInterval(async () => {
          if (samplingWorker) return
          samplingWorker = true
          try {
            const bytes = await adapter.heapUsedBytes()
            if (bytes !== null) workerHeapPeakBytes = Math.max(workerHeapPeakBytes ?? 0, bytes)
          } finally {
            samplingWorker = false
          }
        }, workerIntervalMs)
        workerTimer.unref?.()
      }
    },
    async stop() {
      if (timer) clearInterval(timer)
      if (workerTimer) clearInterval(workerTimer)
      timer = null
      workerTimer = null
      sample()
      if (adapter) {
        const bytes = await adapter.heapUsedBytes()
        if (bytes !== null) workerHeapPeakBytes = Math.max(workerHeapPeakBytes ?? 0, bytes)
      }
      return {
        peaks,
        duckdbWorkerHeapPeakBytes: workerHeapPeakBytes,
      }
    },
  }
}

export function nowMs() {
  return performance.now()
}

export function cloneIpcs(ipcs) {
  return ipcs.map((ipc) => new Uint8Array(ipc))
}

export async function pingMs(db, samples = 1) {
  const out = []
  for (let i = 0; i < samples; i += 1) {
    const t = performance.now()
    await db.ping()
    out.push(performance.now() - t)
  }
  return out
}

export async function runRawQuery(conn, sql) {
  const tRun = performance.now()
  const ipc = await conn.useUnsafe((bindings, connId) => bindings.runQuery(connId, sql))
  const workerQueryIpcMs = performance.now() - tRun
  const tParse = performance.now()
  const reader = arrow.RecordBatchReader.from(ipc)
  const table = new arrow.Table(reader)
  const arrowResultParseMs = performance.now() - tParse
  return {
    ipc,
    ipcBytes: ipc.byteLength,
    table,
    workerQueryIpcMs,
    arrowResultParseMs,
  }
}

export function materializeRawTable(table) {
  // 与 production duckdb.ts:query 相同的 JS 侧结果转换阶段（分阶段计时）。
  const tArray = performance.now()
  const array = table.toArray()
  const toArrayMs = performance.now() - tArray

  const tJson = performance.now()
  const rawRows = new Array(array.length)
  for (let i = 0; i < array.length; i += 1) rawRows[i] = array[i].toJSON()
  const toJsonMs = performance.now() - tJson

  const tNormalize = performance.now()
  const normalizedRows = new Array(rawRows.length)
  for (let i = 0; i < rawRows.length; i += 1) {
    const raw = rawRows[i]
    const row = {}
    for (const [key, value] of Object.entries(raw)) row[key] = normalizeValue(value)
    normalizedRows[i] = row
  }
  const normalizeValueMs = performance.now() - tNormalize

  const tStringify = performance.now()
  const strings = new Array(normalizedRows.length)
  for (let i = 0; i < normalizedRows.length; i += 1) strings[i] = JSON.stringify(normalizedRows[i])
  const jsonStringifyMs = performance.now() - tStringify

  const tBytes = performance.now()
  let bytes = 0
  for (let i = 0; i < strings.length; i += 1) bytes += Buffer.byteLength(strings[i], 'utf8')
  const jsonByteLengthMs = performance.now() - tBytes

  return {
    rows: normalizedRows,
    bytes,
    toArrayMs,
    toJsonMs,
    normalizeValueMs,
    jsonStringifyMs,
    jsonByteLengthMs,
    jsMaterializeMs: toJsonMs + normalizeValueMs,
    jsonMs: jsonStringifyMs + jsonByteLengthMs,
  }
}

export function normalizeValue(value) {
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = normalizeValue(item)
    return out
  }
  return value
}

export async function queryJsonRows(conn, sql) {
  const table = await conn.query(sql)
  return table.toArray().map((row) => row.toJSON())
}

export function extractExplainTotalMs(explainTable) {
  const rows = explainTable.toArray().map((row) => row.toJSON())
  for (const row of rows) {
    const text = String(row.explain_value ?? '')
    const match = text.match(/Total Time:\s*([0-9.]+)s/)
    if (match) return Number(match[1]) * 1000
  }
  return null
}

export async function measureExplainAnalyzeMs(conn, sql) {
  const table = await conn.query(`EXPLAIN ANALYZE ${sql}`)
  return extractExplainTotalMs(table)
}

export function describeError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/_setThrew is not defined/i.test(message)) {
    return { name: 'DuckDbWasmExceptionPath', message: 'DuckDB-Wasm MVP _setThrew (wrapped error path)' }
  }
  return { name: error?.name ?? 'Error', message: message.slice(0, 300) }
}
