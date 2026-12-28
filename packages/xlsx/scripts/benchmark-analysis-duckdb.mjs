#!/usr/bin/env node
// ─── Phase 0 Spike：XLSX → Relation → DuckDB-Wasm 可行性基准 ─────────────
//
// 约束（与 docs/xlsx/xlsx-large-file-v2-plan.md 对齐）：
//   - 不修改插件命令面、不改 Rust 引擎、不改 SKILL.md；
//   - DuckDB-Wasm 运行在独立 worker_threads 中，与 xlsx-engine 的 WASI worker 隔离；
//   - 只做 Route A：现有 xlsx.page range 分块读取 → TS/Arrow 物化 → DuckDB。
//     Route B（Rust export_relation）本脚本不做，只在结论里给出是否需要下沉的依据。
//   - 额外验证：DuckDB 终止/重启不影响 xlsx 会话；xlsx worker 被终止不影响 DuckDB。
//
// 用法：
//   node scripts/benchmark-analysis-duckdb.mjs
//   node scripts/benchmark-analysis-duckdb.mjs --rows 500000 --cols 20
//   node scripts/benchmark-analysis-duckdb.mjs --file big.xlsx --chunk-rows 2048
//   node scripts/benchmark-analysis-duckdb.mjs --mode arrow --repeat 3
//   node scripts/benchmark-analysis-duckdb.mjs --skip-isolation --keep-temp
//
// 环境要求：先构建 dist/（pnpm build:xlsx 或 node scripts/build.mjs），
// 且已安装 devDependencies：@duckdb/duckdb-wasm / apache-arrow。
// 输出：stdout 一行 JSON（便于对比/入库）+ 人类可读摘要到 stdout。

import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback
  }
  const flag = (name) => argv.includes(name)
  const number = (name, fallback) => {
    const parsed = Number(value(name, fallback))
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
  }
  return {
    file: value('--file', ''),
    rows: number('--rows', 500_000),
    cols: number('--cols', 20),
    chunkRows: number('--chunk-rows', 2048),
    repeat: number('--repeat', 10),
    mode: value('--mode', 'both'),
    out: value('--out', ''),
    keepTemp: flag('--keep-temp'),
    skipIsolation: flag('--skip-isolation'),
    skipCancel: flag('--skip-cancel'),
    quiet: flag('--quiet'),
  }
}

const args = parseArgs(process.argv.slice(2))
if (!['arrow', 'parquet', 'both'].includes(args.mode)) {
  console.error(`--mode 非法：${args.mode}（可用：arrow / parquet / both）`)
  process.exit(2)
}

const now = () => performance.now()
const round = (value, digits = 1) => Number(Number(value).toFixed(digits))
const mb = (bytes) => round(bytes / 1048576, 1)
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const log = (...parts) => {
  if (!args.quiet) console.error('[analysis-duckdb]', ...parts)
}

// ─── 独立 DuckDB Worker 适配器 ─────────────────────────────────────────
// duckdb-node.cjs 内部用 node:worker_threads 启动 worker（workerData.mod 指向
// duckdb-node-*-worker.cjs）。它导出的 createWorker 走 fetch(file://)，在 Node
// 里不可用；这里直接复刻它的 Worker 包装协议（addEventListener/postMessage），
// 但要保证 DuckDB 跑在自己的 worker_threads Worker 中，而不是主进程。
class DuckDbWorkerAdapter {
  constructor(duckdbRequire) {
    const duckNodePath = duckdbRequire.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs')
    const workerEntry = duckdbRequire.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs')
    this.duckNodePath = duckNodePath
    this.workerEntry = workerEntry
    this.worker = new Worker(duckNodePath, {
      workerData: { mod: workerEntry, name: 'duckdb-analysis', type: 'commonjs' },
    })
    this.listeners = new Map()
    this.worker.on('message', (data) => this.dispatch('message', { data }))
    this.worker.on('error', (error) => this.dispatch('error', error))
    this.worker.on('exit', (code) => this.dispatch('close', { code }))
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== fn),
    )
  }
  dispatch(type, event) {
    for (const fn of this.listeners.get(type) ?? []) {
      try {
        fn(event)
      } catch (error) {
        console.error('duckdb worker listener error:', error)
      }
    }
  }
  postMessage(message, transfer) {
    this.worker.postMessage(message, transfer)
  }
  terminate() {
    return this.worker.terminate()
  }
  async heapUsedMb() {
    try {
      const stats = await this.worker.getHeapStatistics?.()
      return stats?.used_heap_size === undefined ? null : mb(stats.used_heap_size)
    } catch {
      return null
    }
  }
}

let duckdbModule = null
function loadDuckDb() {
  if (duckdbModule) return duckdbModule
  try {
    duckdbModule = require('@duckdb/duckdb-wasm')
  } catch (error) {
    throw new Error(
      `缺少 @duckdb/duckdb-wasm：先 pnpm --filter @workstudio/plugin-xlsx add -D @duckdb/duckdb-wasm@1.32.0（${error.message}）`,
    )
  }
  return duckdbModule
}

async function openDuckDb(label) {
  const duckdb = loadDuckDb()
  const wasmPath = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm')
  const adapter = new DuckDbWorkerAdapter(require)
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), adapter)
  const t0 = now()
  await db.instantiate(wasmPath, null, () => {})
  const instantiateMs = now() - t0
  const t1 = now()
  await db.open({ path: ':memory:', maximumThreads: 1 })
  const openMs = now() - t1
  const conn = await db.connect()
  let version = 'unknown'
  try {
    version = await db.getVersion()
  } catch {
    /* ignore */
  }
  log(`${label}: duckdb ${version} instantiate=${instantiateMs.toFixed(0)}ms open=${openMs.toFixed(0)}ms`)
  return { db, conn, adapter, version, wasmPath, instantiateMs, openMs }
}

async function closeDuckDb(duck) {
  if (!duck) return
  try {
    await duck.conn?.close?.()
  } catch {
    /* ignore */
  }
  try {
    await duck.db?.terminate?.()
  } catch {
    /* ignore */
  }
  try {
    await duck.adapter?.terminate?.()
  } catch {
    /* ignore */
  }
}

// ─── xlsx 页面通道 ─────────────────────────────────────────────────────
async function bootXlsxEngine(tempDir) {
  const { workstudio, __xlsxTest } = await import(
    pathToFileURL(join(root, 'dist/engine.js')).href
  )
  workstudio.lifecycle.activate({
    pluginId: 'xlsx',
    tempDir,
    dataDir: tempDir,
    files: { resolveSave: () => join(tempDir, 'out.xlsx') },
  })
  const page = workstudio.commands['xlsx.page']
  const pageCall = (op, input = {}) =>
    page.run({ ref: globalThis.__benchRef, pageId: 'analysis-bench', op, input: JSON.stringify(input) }, {})
  const deactivate = () => {
    try {
      workstudio.lifecycle.deactivate()
    } catch {
      /* ignore */
    }
  }
  return { pageCall, deactivate, testHooks: __xlsxTest, workstudio }
}

// ─── 读取关系（Route A：JSON 分块 → Arrow RecordBatch → 增量插入） ──────
function inferColumnsFromRange(range, cols, rowCount, startRow) {
  const columns = Array.from({ length: cols }, () => new Array(rowCount).fill(null))
  let nonNumericCells = 0
  let formulaCells = 0
  let errorCells = 0
  const errors = new Set([
    '#DIV/0!',
    '#N/A',
    '#VALUE!',
    '#REF!',
    '#NAME?',
    '#NUM!',
    '#NULL!',
    '#SPILL!',
    '#CALC!',
  ])
  for (const cell of range.cells ?? []) {
    const col = Number(cell.column)
    const absoluteRow = Number(cell.row)
    const row = absoluteRow - startRow
    if (!Number.isInteger(col) || col < 0 || col >= cols) continue
    if (!Number.isInteger(row) || row < 0 || row >= rowCount) continue
    if (cell.formula) formulaCells += 1
    const value = cell.value
    if (value === null || value === undefined || value === '') continue
    if (typeof value === 'number' && Number.isFinite(value)) {
      columns[col][row] = value
    } else if (typeof value === 'boolean') {
      columns[col][row] = value ? 1 : 0
    } else {
      const text = String(value).trim()
      if (errors.has(text)) {
        errorCells += 1
        continue // 错误值不进入数值列，后续由 semantic layer 记异常
      }
      const parsed = Number(text)
      if (text !== '' && Number.isFinite(parsed)) columns[col][row] = parsed
      else nonNumericCells += 1
    }
  }
  return { columns, nonNumericCells, formulaCells, errorCells }
}

async function materializeRelation({ pageCall, meta, cols, chunkRows, conn, arrow, progress }) {
  const sheet = meta.sheets?.[0]
  if (!sheet) throw new Error('工作簿没有工作表')
  const rows = Number(sheet.rowCount ?? 0)
  const columnCount = Math.min(cols, Number(sheet.columnCount ?? cols))
  const effectiveRows = rows
  const metrics = {
    sheet: sheet.name,
    sheetId: sheet.id,
    rowCount: effectiveRows,
    columnCount,
    chunks: 0,
    rangeCells: 0,
    nonNumericCells: 0,
    formulaCells: 0,
    errorCells: 0,
    rangeMs: 0,
    arrowBuildMs: 0,
    insertMs: 0,
    ipcBytes: 0,
    totalMs: 0,
    firstChunkMs: 0,
    maxChunkMs: 0,
    peakRssMb: 0,
  }
  const tAll = now()
  for (let startRow = 0; startRow < effectiveRows; startRow += chunkRows) {
    const endRow = Math.min(effectiveRows - 1, startRow + chunkRows - 1)
    const chunkStart = now()
    const range = await pageCall('range', {
      sheetId: sheet.id,
      range: {
        startRow,
        endRow,
        startColumn: 0,
        endColumn: columnCount - 1,
      },
    })
    const rangeMs = now() - chunkStart
    const chunkRowsActual = endRow - startRow + 1
    const parsed = inferColumnsFromRange(range, columnCount, chunkRowsActual, startRow)
    metrics.rangeMs += rangeMs
    metrics.rangeCells += (range.cells ?? []).length
    metrics.nonNumericCells += parsed.nonNumericCells
    metrics.formulaCells += parsed.formulaCells
    metrics.errorCells += parsed.errorCells

    const arrowStart = now()
    const record = {}
    for (let col = 0; col < columnCount; col += 1) record[`c${col}`] = parsed.columns[col]
    const table = arrow.tableFromArrays(record)
    const ipc = arrow.tableToIPC(table, 'stream')
    metrics.ipcBytes += ipc.byteLength
    metrics.arrowBuildMs += now() - arrowStart

    const insertStart = now()
    await conn.insertArrowFromIPCStream(ipc, {
      name: 'orders',
      create: metrics.chunks === 0,
    })
    metrics.insertMs += now() - insertStart

    metrics.chunks += 1
    const chunkMs = now() - chunkStart
    if (metrics.chunks === 1) metrics.firstChunkMs = chunkMs
    metrics.maxChunkMs = Math.max(metrics.maxChunkMs, chunkMs)
    metrics.peakRssMb = Math.max(metrics.peakRssMb, mb(process.memoryUsage().rss))
    if (progress && metrics.chunks % Math.max(1, Math.ceil(effectiveRows / chunkRows / 10)) === 0) {
      log(
        `extract ${startRow + chunkRowsActual}/${effectiveRows} rows ` +
          `(${((startRow + chunkRowsActual) / effectiveRows * 100).toFixed(0)}%)`,
      )
    }
  }
  metrics.totalMs = now() - tAll
  metrics.cellsPerSec = round((effectiveRows * columnCount) / (metrics.totalMs / 1000))
  metrics.peakRssMb = Math.max(metrics.peakRssMb, mb(process.memoryUsage().rss))
  return metrics
}

// ─── 查询套件 ──────────────────────────────────────────────────────────
function querySuite(source, cols, repeat) {
  const c0 = 'c0'
  const c1 = cols > 1 ? 'c1' : 'c0'
  const c2 = cols > 2 ? 'c2' : 'c0'
  const c3 = cols > 3 ? 'c3' : 'c0'
  const suite = [
    {
      name: 'summary',
      sql: `SELECT COUNT(*) AS n, SUM(${c0}) AS sum0, AVG(${c0}) AS avg0, MIN(${c0}) AS min0, MAX(${c0}) AS max0 FROM ${source}`,
    },
    {
      name: 'group100',
      sql: `SELECT ${c1} % 100 AS bucket, COUNT(*) AS n, SUM(${c0}) AS s, AVG(${c2}) AS a FROM ${source} GROUP BY 1 ORDER BY 1`,
    },
    {
      name: 'topN',
      sql: `SELECT ${c1} AS k, SUM(${c0}) AS s FROM ${source} GROUP BY 1 ORDER BY s DESC LIMIT 20`,
    },
    {
      name: 'countDistinct',
      sql: `SELECT COUNT(DISTINCT ${c0}) AS cd, COUNT(DISTINCT ${c1}) AS cd1 FROM ${source}`,
    },
    {
      name: 'quantile',
      sql: `SELECT quantile_cont(${c0}, 0.5) AS p50, quantile_cont(${c0}, 0.95) AS p95 FROM ${source}`,
    },
    {
      name: 'sortTop100',
      sql: `SELECT * FROM ${source} ORDER BY ${c3} DESC, ${c0} ASC LIMIT 100`,
    },
    {
      name: 'window',
      sql:
        `WITH g AS (SELECT ${c1} % 50 AS p, SUM(${c0}) AS s FROM ${source} GROUP BY 1) ` +
        `SELECT p, s, SUM(s) OVER (ORDER BY p) AS running FROM g ORDER BY p`,
    },
    {
      name: 'joinDim',
      sql:
        `SELECT d.grp, COUNT(*) AS n, SUM(o.${c0}) AS s ` +
        `FROM ${source} o JOIN dim d ON o.${c1} = d.k GROUP BY 1 ORDER BY 1`,
    },
  ]
  return {
    suite,
    repeat: {
      name: 'repeatGroup100',
      sql: `SELECT ${c1} % 100 AS bucket, COUNT(*) AS n, SUM(${c0}) AS s FROM ${source} GROUP BY 1 ORDER BY 1`,
      times: repeat,
    },
  }
}

async function runQuery(conn, arrow, sql) {
  const t = now()
  const table = await conn.query(sql)
  const ms = now() - t
  let bytes = null
  try {
    bytes = arrow.tableToIPC(table, 'stream').byteLength
  } catch {
    /* ignore */
  }
  return {
    ms,
    rows: table.numRows,
    columns: table.schema.fields.length,
    bytes,
    sample: table.numRows > 0 ? table.toArray().slice(0, 2).map((row) => {
      const json = row.toJSON()
      return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]))
    }) : [],
  }
}

async function benchmarkQueries(conn, arrow, source, cols, repeat, label) {
  const { suite, repeat: repeatQuery } = querySuite(source, cols, repeat)
  // join 用的维度表从源里派生（单表能力验证；不冒充跨 Sheet JOIN）
  const setupStart = now()
  await conn.query(`CREATE OR REPLACE TABLE dim AS SELECT DISTINCT ${cols > 1 ? 'c1' : 'c0'} AS k, (${cols > 1 ? 'c1' : 'c0'} % 7) AS grp FROM ${source}`)
  const joinSetupMs = now() - setupStart
  const results = {}
  let queryPeakRss = 0
  for (const item of suite) {
    try {
      const result = await runQuery(conn, arrow, item.sql)
      results[item.name] = { ok: true, ...result }
    } catch (error) {
      results[item.name] = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    queryPeakRss = Math.max(queryPeakRss, mb(process.memoryUsage().rss))
  }
  const repeatTimes = []
  let repeatError = null
  for (let i = 0; i < repeatQuery.times; i += 1) {
    try {
      const result = await runQuery(conn, arrow, repeatQuery.sql)
      repeatTimes.push(round(result.ms))
    } catch (error) {
      repeatError = error instanceof Error ? error.message : String(error)
      break
    }
    queryPeakRss = Math.max(queryPeakRss, mb(process.memoryUsage().rss))
  }
  log(`${label}: queries done (${Object.keys(results).length} + ${repeatTimes.length} repeats)`)
  return {
    label,
    joinSetupMs: round(joinSetupMs),
    queries: results,
    repeat: {
      times: repeatTimes,
      firstMs: repeatTimes[0] ?? null,
      restAvgMs: repeatTimes.length > 1
        ? round(repeatTimes.slice(1).reduce((a, b) => a + b, 0) / (repeatTimes.length - 1))
        : null,
      error: repeatError,
    },
    peakRssMb: queryPeakRss,
  }
}

// ─── 隔离验证 ──────────────────────────────────────────────────────────
async function checkXlsxReadable(pageCall, sheetId, cols) {
  const range = await pageCall('range', {
    sheetId,
    range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: Math.max(0, cols - 1) },
  })
  return (range.cells ?? []).length
}

async function isolationChecks({ xlsx, meta, cols, mode }) {
  const result = {
    xlsxAliveAfterDuckTerminate: null,
    duckRestartOk: null,
    duckAliveAfterXlsxKill: null,
    cancel: null,
  }
  if (args.skipIsolation) return result
  const sheetId = meta.sheets?.[0]?.id
  if (!sheetId) return result

  // 1) DuckDB 终止后，xlsx 仍可读
  const before = await checkXlsxReadable(xlsx.pageCall, sheetId, cols)
  const duckA = await openDuckDb('isolation')
  await closeDuckDb(duckA)
  const after = await checkXlsxReadable(xlsx.pageCall, sheetId, cols)
  result.xlsxAliveAfterDuckTerminate = before > 0 && after === before
  log(`isolation: xlsx cells before=${before} after=${after}`)

  // 2) 重启 DuckDB 并能在新实例中查询（验证临时数据/缓存可重建）
  const duckB = await openDuckDb('isolation-restart')
  try {
    const r = await runQuery(duckB.conn, require('apache-arrow'), 'SELECT 42 AS answer')
    result.duckRestartOk = r.rows === 1 && Number(r.sample[0]?.answer) === 42
  } catch (error) {
    result.duckRestartOk = false
    result.duckRestartError = error instanceof Error ? error.message : String(error)
  }
  if (mode !== 'arrow') {
    // 如果之前生成了 parquet，新实例直接读它（不依赖旧 DuckDB 内存）
    const pqPath = globalThis.__benchParquetPath
    if (pqPath) {
      try {
        const r = await runQuery(
          duckB.conn,
          require('apache-arrow'),
          `SELECT COUNT(*) AS n FROM read_parquet('${pqPath.replace(/\\/g, '/')}')`,
        )
        result.duckRestartParquetRows = Number(r.sample[0]?.n ?? 0)
      } catch (error) {
        result.duckRestartParquetError = error instanceof Error ? error.message : String(error)
      }
    }
  }

  // 3) 取消/终止长查询：只验证不会卡死，且 xlsx 仍可读（不声称 SQL 已优雅中断）
  if (!args.skipCancel) {
    const pending = duckB.conn
      .query('SELECT SUM(range) FROM range(500000000)')
      .then(() => ({ settled: true, ok: true }))
      .catch((error) => ({ settled: true, ok: false, error: error instanceof Error ? error.message : String(error) }))
    await sleep(30)
    const t = now()
    // 取消不是优雅 interrupt：直接 terminate 独立 DuckDB worker（验证不会拖死 xlsx）
    await duckB.adapter.terminate()
    const terminateMs = now() - t
    const raced = await Promise.race([
      pending,
      sleep(1000).then(() => ({ settled: false })),
    ])
    const xlsxAfterCancel = await checkXlsxReadable(xlsx.pageCall, sheetId, cols)
    result.cancel = {
      terminateMs: round(terminateMs),
      pendingSettledWithin1s: raced.settled === true,
      xlsxStillReadable: xlsxAfterCancel === before,
    }
    log(`isolation: cancel terminate=${terminateMs.toFixed(0)}ms pendingSettled=${raced.settled}`)
  } else {
    await closeDuckDb(duckB)
  }

  // 4) xlsx worker 被终止后，DuckDB 仍可查询
  const duckC = await openDuckDb('isolation-xlsx-kill')
  try {
    await xlsx.testHooks.killActiveWorker?.()
    const r = await runQuery(duckC.conn, require('apache-arrow'), 'SELECT 7 AS answer')
    result.duckAliveAfterXlsxKill = r.rows === 1 && Number(r.sample[0]?.answer) === 7
  } catch (error) {
    result.duckAliveAfterXlsxKill = false
    result.duckAliveError = error instanceof Error ? error.message : String(error)
  }
  await closeDuckDb(duckC)
  return result
}

// ─── 主流程 ─────────────────────────────────────────────────────────────
async function main() {
  const startedAt = now()
  const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-analysis-duckdb-'))
  const metrics = {
    phase: '0',
    args,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    gcAvailable: typeof globalThis.gc === 'function',
  }
  let xlsx = null
  let duck = null
  let keepTemp = args.keepTemp
  const cleanup = async () => {
    if (!keepTemp) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
  // RSS 采样（按字节累计，输出时再换算 MB）
  let peakRssBytes = 0
  const sampler = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss)
  }, 100)
  sampler.unref?.()

  try {
    // 1. 准备 xlsx 夹具
    let filePath = args.file ? resolve(args.file) : ''
    if (!filePath) {
      const { generateLargeXlsx } = await import(
        pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href
      )
      filePath = join(tempDir, `bench-${args.rows}x${args.cols}.xlsx`)
      log(`generating ${args.rows}x${args.cols} xlsx ...`)
      const t = now()
      const generated = await generateLargeXlsx(filePath, { rows: args.rows, cols: args.cols })
      metrics.fixture = {
        generated: true,
        generateMs: round(generated.ms ?? now() - t),
      }
      log(`generated in ${metrics.fixture.generateMs}ms`)
    } else {
      metrics.fixture = { generated: false }
    }
    const info = await stat(filePath)
    metrics.file = { path: filePath, bytes: info.size, bytesMb: mb(info.size) }
    metrics.memory = {
      baselineRssMb: mb(process.memoryUsage().rss),
      afterXlsxMb: null,
      afterMaterializeMb: null,
      afterQueriesMb: null,
      duckWorkerHeapMb: null,
    }

    // 2. 启动 xlsx 引擎与 DuckDB（DuckDB 独立 worker）
    globalThis.__benchRef = pathToFileURL(filePath).href
    xlsx = await bootXlsxEngine(tempDir)
    const tMeta = now()
    const meta = await xlsx.pageCall('meta')
    metrics.xlsx = {
      metaMs: round(now() - tMeta),
      engine: meta.engine ?? 'unknown',
      degraded: meta.degraded ?? [],
      sheets: meta.sheets?.length ?? 0,
      rowCount: meta.sheets?.[0]?.rowCount ?? null,
      columnCount: meta.sheets?.[0]?.columnCount ?? null,
    }
    log(`xlsx meta: ${metrics.xlsx.metaMs}ms engine=${metrics.xlsx.engine}`)
    metrics.memory.afterXlsxMb = mb(process.memoryUsage().rss)

    duck = await openDuckDb('main')
    metrics.duckdb = {
      version: duck.version,
      wasm: duck.wasmPath,
      wasmBytes: (await stat(duck.wasmPath)).size,
      wasmMb: mb((await stat(duck.wasmPath)).size),
      instantiateMs: round(duck.instantiateMs),
      openMs: round(duck.openMs),
    }

    // 3. Route A 物化
    const arrow = require('apache-arrow')
    const cols = Math.min(args.cols, Number(meta.sheets?.[0]?.columnCount ?? args.cols))
    metrics.extract = await materializeRelation({
      pageCall: xlsx.pageCall,
      meta,
      cols,
      chunkRows: args.chunkRows,
      conn: duck.conn,
      arrow,
      progress: !args.quiet,
    })
    if (typeof globalThis.gc === 'function') globalThis.gc()
    metrics.memory.afterMaterializeMb = mb(process.memoryUsage().rss)
    // 物化正确性抽检：行数一致、首列非空数一致；生成夹具还能对公式求期望和
    try {
      const check = await duck.conn.query(
        'SELECT COUNT(*) AS n, COUNT(c0) AS n0, SUM(c0) AS s0 FROM orders',
      )
      const row = check.toArray()[0]?.toJSON() ?? {}
      const sanity = {
        rows: Number(row.n),
        nonNullC0: Number(row.n0),
        sumC0: Number(row.s0),
        rowsMatch: Number(row.n) === metrics.extract.rowCount,
      }
      if (metrics.fixture.generated) {
        let expected = 0
        for (let r = 1; r <= metrics.extract.rowCount; r += 1) expected += (r * 31) % 100000
        sanity.expectedSumC0 = expected
        sanity.sumMatch = expected === sanity.sumC0
      }
      metrics.sanity = sanity
    } catch (error) {
      metrics.sanity = { error: error instanceof Error ? error.message : String(error) }
    }
    log(
      `materialized ${metrics.extract.rowCount}x${metrics.extract.columnCount} in ` +
        `${metrics.extract.totalMs.toFixed(0)}ms (range=${metrics.extract.rangeMs.toFixed(0)}ms ` +
        `arrow=${metrics.extract.arrowBuildMs.toFixed(0)}ms insert=${metrics.extract.insertMs.toFixed(0)}ms)`,
    )

    // 4. Arrow 表查询
    const queries = {}
    queries.arrow = await benchmarkQueries(duck.conn, arrow, 'orders', cols, args.repeat, 'arrow')
    if (typeof globalThis.gc === 'function') globalThis.gc()
    metrics.memory.afterQueriesMb = mb(process.memoryUsage().rss)

    // 5. Parquet 对比（可选）
    if (args.mode !== 'arrow') {
      const pqPath = join(tempDir, 'orders.parquet')
      globalThis.__benchParquetPath = pqPath
      const tWrite = now()
      let parquet = { ok: false }
      try {
        await duck.conn.query(
          `COPY orders TO '${pqPath.replace(/\\/g, '/')}' (FORMAT PARQUET)`,
        )
        const pqStat = await stat(pqPath)
        parquet = {
          ok: true,
          writeMs: round(now() - tWrite),
          bytes: pqStat.size,
          bytesMb: mb(pqStat.size),
        }
        const tDrop = now()
        await duck.conn.query('DROP TABLE orders')
        parquet.dropMs = round(now() - tDrop)
        parquet.queries = await benchmarkQueries(
          duck.conn,
          arrow,
          `read_parquet('${pqPath.replace(/\\/g, '/')}')`,
          cols,
          // parquet 路径多一次文件扫描；repeat 降低到 3，避免基准时间太长
          Math.min(args.repeat, 3),
          'parquet',
        )
      } catch (error) {
        parquet = {
          ...parquet,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      queries.parquet = parquet
    }
    metrics.queries = queries
    metrics.memory.peakRssWorkflowMb = Math.max(
      mb(peakRssBytes),
      mb(process.memoryUsage().rss),
    )
    metrics.memory.duckWorkerHeapMb = (await duck.adapter?.heapUsedMb?.()) ?? null

    // 6. 隔离验证（会额外创建/终止 DuckDB 实例，单独记录其峰值，避免污染工作流峰值）
    metrics.isolation = await isolationChecks({ xlsx, meta, cols, mode: args.mode })
    metrics.memory.peakRssMb = Math.max(mb(peakRssBytes), mb(process.memoryUsage().rss))

    // 7. 结论/建议（基于实测数字，不自动拍板）
    const extractMs = metrics.extract.totalMs
    const rangeMs = metrics.extract.rangeMs
    const arrowBuildMs = metrics.extract.arrowBuildMs
    const insertMs = metrics.extract.insertMs
    const slowestQuery = Math.max(
      0,
      ...Object.values(queries.arrow?.queries ?? {})
        .filter((item) => item.ok)
        .map((item) => item.ms),
    )
    metrics.verdict = {
      extractMs: round(extractMs),
      rangeJsonMs: round(rangeMs),
      rangeSharePct: round((rangeMs / Math.max(1, extractMs)) * 100),
      arrowBuildMs: round(arrowBuildMs),
      insertMs: round(insertMs),
      slowestArrowQueryMs: round(slowestQuery),
      chunkCalls: metrics.extract.chunks,
      jsonRouteLooksBottleneck: rangeMs > arrowBuildMs + insertMs,
      rustExportRecommended: rangeMs > 0.6 * extractMs,
      note:
        'Phase 0 结论基于本机实测；rustExportRecommended 只是按 JSON 分块占比给出的建议阈值（>60%），最终需结合产品时延目标判断',
    }
    metrics.elapsedMs = round(now() - startedAt)

    // 清理 xlsx / duckdb 资源
    try {
      await closeDuckDb(duck)
      duck = null
    } catch {
      /* ignore */
    }
    try {
      xlsx.deactivate()
    } catch {
      /* ignore */
    }
    clearInterval(sampler)

    console.log(JSON.stringify(metrics, null, 2))
    if (!args.out) {
      // 人类可读摘要也输出到 stdout（方便 CI 日志直接看）
    }
    const pq = queries.parquet?.ok
      ? ` parquet=${queries.parquet.bytesMb}MB/${queries.parquet.writeMs}ms`
      : ''
    const summary = [
      `file=${metrics.file.bytesMb}MB(${metrics.xlsx.rowCount}x${metrics.xlsx.columnCount})`,
      `meta=${metrics.xlsx.metaMs}ms`,
      `extract=${metrics.extract.totalMs.toFixed(0)}ms` +
        `(json=${metrics.extract.rangeMs.toFixed(0)}ms/${metrics.extract.chunks}calls,` +
        `arrow=${metrics.extract.arrowBuildMs.toFixed(0)}ms,insert=${metrics.extract.insertMs.toFixed(0)}ms)`,
      `duckdb=${metrics.duckdb.instantiateMs}ms`,
      `queries(arrow) max=${round(slowestQuery)}ms`,
      pq,
      `peakRss=${metrics.memory.peakRssWorkflowMb ?? metrics.memory.peakRssMb}MB` +
        `(withIsolation=${metrics.memory.peakRssMb}MB)`,
      `isolation=${JSON.stringify(metrics.isolation)}`,
    ].join(' | ')
    console.log(summary)
    if (args.out) {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(args.out, JSON.stringify(metrics, null, 2))
      log(`wrote ${args.out}`)
    }
    if (args.keepTemp) log(`kept temp dir: ${tempDir}`)
  } finally {
    clearInterval(sampler)
    if (duck) await closeDuckDb(duck)
    if (xlsx) {
      try {
        xlsx.deactivate()
      } catch {
        /* ignore */
      }
    }
    await cleanup()
  }
}

await main()
