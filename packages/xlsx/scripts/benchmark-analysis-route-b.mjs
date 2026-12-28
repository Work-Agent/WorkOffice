#!/usr/bin/env node
// ─── Phase 0.5 Route B 基准：XLSX chunk→XRB1→TS Decoder→Arrow→DuckDB ────
//
// 用法：
//   node --expose-gc scripts/benchmark-analysis-route-b.mjs
//   node --expose-gc scripts/benchmark-analysis-route-b.mjs --rows 500000 --cols 20
//   node --expose-gc scripts/benchmark-analysis-route-b.mjs --file big.xlsx --repeat 10
//
// 输出 JSON + 摘要。冷/热导出在同一 session 上分别测：
//   cold = 新 session 首次导出（firstNext 含首次索引）
//   hot  = 同 session 第二次导出（不再付索引成本）

import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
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
    batchRows: number('--batch-rows', 2048),
    maxBytes: number('--max-bytes', 4 * 1024 * 1024),
    repeat: number('--repeat', 10),
    wasm: value('--wasm', ''),
    label: value('--label', ''),
    out: value('--out', ''),
    keepTemp: flag('--keep-temp'),
    quiet: flag('--quiet'),
  }
}
const args = parseArgs(process.argv.slice(2))
const now = () => performance.now()
const round = (v, d = 1) => Number(Number(v).toFixed(d))
const mb = (b) => round(b / 1048576, 1)
const memSnapshot = () => {
  const usage = process.memoryUsage()
  return {
    rssMb: mb(usage.rss),
    heapUsedMb: mb(usage.heapUsed),
    externalMb: mb(usage.external),
    arrayBuffersMb: mb(usage.arrayBuffers),
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...parts) => {
  if (!args.quiet) console.error('[route-b]', ...parts)
}

// ─── 独立 DuckDB Worker（与 Route A 基准相同）───────────────────────────
class DuckDbWorkerAdapter {
  constructor(duckdbRequire) {
    this.worker = new Worker(duckdbRequire.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs'), {
      workerData: {
        mod: duckdbRequire.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs'),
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
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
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
  async heapUsedMb() {
    try {
      const stats = await this.worker.getHeapStatistics?.()
      return stats?.used_heap_size === undefined ? null : mb(stats.used_heap_size)
    } catch {
      return null
    }
  }
}

async function openDuckDb(label) {
  const duckdb = require('@duckdb/duckdb-wasm')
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

// ─── Arrow / 查询辅助 ──────────────────────────────────────────────────
function getBool(obj, key, fallback) {
  const value = obj?.[key]
  return typeof value === 'boolean' ? value : fallback
}
function isNull(col, row) {
  if (col.type === 'null') return true
  if (col.type === 'utf8') return col.values[row] === null
  if (col.type === 'mixed') return col.kinds[row] === 0 || col.kinds[row] === 5
  if (!col.validity) return false
  return ((col.validity[row >> 3] >> (row & 7)) & 1) === 0
}
function batchToArrowTable(batch, arrow) {
  const fields = {}
  for (const column of batch.columns) {
    const name = `c${column.ordinal}`
    const n = batch.rowCount
    if (column.type === 'null') {
      fields[name] = new Array(n).fill(null)
    } else if (column.type === 'float64') {
      const arr = new Array(n)
      for (let i = 0; i < n; i += 1) arr[i] = isNull(column, i) ? null : column.values[i]
      fields[name] = arr
    } else if (column.type === 'int64') {
      const arr = new Array(n)
      for (let i = 0; i < n; i += 1) arr[i] = isNull(column, i) ? null : column.values[i]
      fields[name] = arr
    } else if (column.type === 'bool') {
      const arr = new Array(n)
      for (let i = 0; i < n; i += 1) arr[i] = isNull(column, i) ? null : column.values[i] === 1
      fields[name] = arr
    } else if (column.type === 'utf8') {
      fields[name] = column.values.slice()
    } else {
      const arr = new Array(n)
      for (let i = 0; i < n; i += 1) arr[i] = isNull(column, i) ? null : column.values[i]
      fields[name] = arr
    }
  }
  return arrow.tableFromArrays(fields)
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
  return { ms, rows: table.numRows, columns: table.schema.fields.length, bytes }
}

function querySuite(source, cols, repeat) {
  const c0 = 'c0'
  const c1 = cols > 1 ? 'c1' : 'c0'
  const c2 = cols > 2 ? 'c2' : 'c0'
  const c3 = cols > 3 ? 'c3' : 'c0'
  const suite = [
    { name: 'summary', sql: `SELECT COUNT(*) AS n, SUM(${c0}) AS sum0, AVG(${c0}) AS avg0, MIN(${c0}) AS min0, MAX(${c0}) AS max0 FROM ${source}` },
    { name: 'group100', sql: `SELECT ${c1} % 100 AS bucket, COUNT(*) AS n, SUM(${c0}) AS s, AVG(${c2}) AS a FROM ${source} GROUP BY 1 ORDER BY 1` },
    { name: 'topN', sql: `SELECT ${c1} AS k, SUM(${c0}) AS s FROM ${source} GROUP BY 1 ORDER BY s DESC LIMIT 20` },
    { name: 'countDistinct', sql: `SELECT COUNT(DISTINCT ${c0}) AS cd, COUNT(DISTINCT ${c1}) AS cd1 FROM ${source}` },
    { name: 'quantile', sql: `SELECT quantile_cont(${c0}, 0.5) AS p50, quantile_cont(${c0}, 0.95) AS p95 FROM ${source}` },
    { name: 'sortTop100', sql: `SELECT * FROM ${source} ORDER BY ${c3} DESC, ${c0} ASC LIMIT 100` },
    { name: 'window', sql: `WITH g AS (SELECT ${c1} % 50 AS p, SUM(${c0}) AS s FROM ${source} GROUP BY 1) SELECT p, s, SUM(s) OVER (ORDER BY p) AS running FROM g ORDER BY p` },
    { name: 'joinDim', sql: `SELECT d.grp, COUNT(*) AS n, SUM(o.${c0}) AS s FROM ${source} o JOIN dim d ON o.${c1} = d.k GROUP BY 1 ORDER BY 1` },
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

async function benchmarkQueries(conn, arrow, source, cols, repeat, label) {
  const { suite, repeat: repeatQuery } = querySuite(source, cols, repeat)
  const tSetup = now()
  await conn.query(`CREATE OR REPLACE TABLE dim AS SELECT DISTINCT ${cols > 1 ? 'c1' : 'c0'} AS k, (${cols > 1 ? 'c1' : 'c0'} % 7) AS grp FROM ${source}`)
  const joinSetupMs = now() - tSetup
  const results = {}
  let peakRss = 0
  for (const item of suite) {
    try {
      const r = await runQuery(conn, arrow, item.sql)
      results[item.name] = { ok: true, ms: round(r.ms), rows: r.rows, columns: r.columns, bytes: r.bytes }
    } catch (error) {
      results[item.name] = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    peakRss = Math.max(peakRss, mb(process.memoryUsage().rss))
  }
  const times = []
  for (let i = 0; i < repeatQuery.times; i += 1) {
    try {
      const r = await runQuery(conn, arrow, repeatQuery.sql)
      times.push(round(r.ms))
    } catch (error) {
      results.repeatError = error instanceof Error ? error.message : String(error)
      break
    }
    peakRss = Math.max(peakRss, mb(process.memoryUsage().rss))
  }
  log(`${label}: queries done`)
  return {
    label,
    joinSetupMs: round(joinSetupMs),
    queries: results,
    repeat: {
      times,
      firstMs: times[0] ?? null,
      restAvgMs: times.length > 1 ? round(times.slice(1).reduce((a, b) => a + b, 0) / (times.length - 1)) : null,
    },
    peakRssMb: peakRss,
  }
}

// ─── Route B 拉取/解码/Arrow/DuckDB 分阶段计时 ───────────────────────────
async function runRouteBPass({
  engine,
  mod,
  arrow,
  duck,
  descriptor,
  tableName,
  measureInsert,
}) {
  let frames = 0
  let totalRows = 0
  let totalBytes = 0
  let nextMs = 0
  let firstNextMs = 0
  let decodeMs = 0
  let arrowMs = 0
  let insertMs = 0
  let sideRecords = 0
  let expectedSeq = 0
  let expectedOffset = 0
  const maxBytes = descriptor.maxBytes
  const passStart = now()
  for (;;) {
    const tNext = now()
    const frame = await engine.exportNext(descriptor.exportId, maxBytes)
    const nextElapsed = now() - tNext
    nextMs += nextElapsed
    if (frames === 0) firstNextMs = nextElapsed
    totalBytes += frame.byteLength
    const tDecode = now()
    const batch = mod.decodeXrb1Frame(frame, {
      descriptor: { columns: descriptor.columns },
      rangeStartRow: descriptor.range.startRow,
      maxBytes,
    })
    decodeMs += now() - tDecode
    if (batch.sequence !== expectedSeq) throw new Error(`sequence mismatch ${batch.sequence}`)
    if (batch.rowOffset !== expectedOffset) throw new Error(`rowOffset mismatch ${batch.rowOffset}`)
    expectedSeq += 1
    expectedOffset += batch.rowCount
    frames += 1
    totalRows += batch.rowCount
    sideRecords += batch.sideRecords.length
    if (measureInsert) {
      const tArrow = now()
      const builtArrow = mod.columnarBatchToArrowTable(batch, {
        columns: descriptor.columns,
      })
      const ipc = arrow.tableToIPC(builtArrow.table, 'stream')
      arrowMs += now() - tArrow
      const tInsert = now()
      await duck.conn.insertArrowFromIPCStream(ipc, { name: tableName, create: frames === 1 })
      insertMs += now() - tInsert
    }
    if (batch.done) break
  }
  const totalMs = now() - passStart
  const steadyNextMs = frames > 1 ? (nextMs - firstNextMs) / (frames - 1) : 0
  return {
    frames,
    rows: totalRows,
    bytes: totalBytes,
    bytesMb: mb(totalBytes),
    sideRecords,
    beginToEndMs: round(totalMs),
    nextMs: round(nextMs),
    firstNextMs: round(firstNextMs),
    steadyNextMs: round(steadyNextMs),
    decodeMs: round(decodeMs),
    arrowMs: round(arrowMs),
    insertMs: round(insertMs),
    pipelineMBps: round(totalBytes / 1048576 / (Math.max(1, nextMs) / 1000)),
    decodeMBps: round(totalBytes / 1048576 / (Math.max(1, decodeMs) / 1000)),
  }
}

async function main() {
  const startedAt = now()
  const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-route-b-'))
  const metrics = {
    phase: '0.5',
    route: 'B',
    label: args.label || (args.wasm ? 'custom' : 'dist'),
    args,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  }
  let keepTemp = args.keepTemp
  let duck = null
  let mod = null
  let peakRssBytes = 0
  let peakHeapBytes = 0
  let peakExternalBytes = 0
  let peakArrayBuffersBytes = 0
  const sampler = setInterval(() => {
    const usage = process.memoryUsage()
    peakRssBytes = Math.max(peakRssBytes, usage.rss)
    peakHeapBytes = Math.max(peakHeapBytes, usage.heapUsed)
    peakExternalBytes = Math.max(peakExternalBytes, usage.external)
    peakArrayBuffersBytes = Math.max(peakArrayBuffersBytes, usage.arrayBuffers)
  }, 100)
  sampler.unref?.()

  const cleanup = async () => {
    try {
      mod?.clearScope?.()
      mod?.resetWasmEngine?.()
    } catch {
      /* ignore */
    }
    if (!keepTemp) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }

  try {
    let filePath = args.file ? resolve(args.file) : ''
    if (!filePath) {
      const { generateLargeXlsx } = await import(pathToFileURL(join(root, 'scripts/generate-large-xlsx.mjs')).href)
      filePath = join(tempDir, `bench-${args.rows}x${args.cols}.xlsx`)
      log(`generating ${args.rows}x${args.cols} xlsx ...`)
      const t = now()
      const generated = await generateLargeXlsx(filePath, { rows: args.rows, cols: args.cols })
      metrics.fixture = { generated: true, generateMs: round(generated.ms ?? now() - t) }
    } else {
      metrics.fixture = { generated: false }
    }
    const info = await stat(filePath)
    metrics.file = { path: filePath, bytes: info.size, bytesMb: mb(info.size) }
    metrics.memory = { baseline: memSnapshot() }
    metrics.memory.baselineRssMb = metrics.memory.baseline.rssMb

    // 打包 wasm.ts + export-relation.ts + xrb1.ts + scope.ts 到临时目录
    const workDir = join(tempDir, 'work')
    await (await import('node:fs/promises')).mkdir(workDir, { recursive: true })
    const entry = join(tempDir, 'entry.ts')
    const q = (p) => JSON.stringify(p.replace(/\\/g, '/'))
    await writeFile(
      entry,
      [
        `export * from ${q(join(root, 'src/engine/wasm.ts'))};`,
        `export * from ${q(join(root, 'src/engine/analysis/export-relation.ts'))};`,
        `export * from ${q(join(root, 'src/engine/analysis/xrb1.ts'))};`,
        `export * from ${q(join(root, 'src/engine/analysis/xrb1-arrow.ts'))};`,
        `export { setScope, clearScope } from ${q(join(root, 'src/engine/scope.ts'))};`,
      ].join('\n'),
    )
    const { build } = await import('esbuild')
    const bundlePath = join(workDir, 'wasm-bundle.mjs')
    await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      outfile: bundlePath,
      external: ['node:*'],
      logLevel: 'error',
    })
    await copyFile(join(root, 'dist/wasm-worker.mjs'), join(workDir, 'wasm-worker.mjs'))
    const wasmSourcePath = args.wasm ? resolve(args.wasm) : join(root, 'dist/xlsx-engine.wasm')
    await copyFile(wasmSourcePath, join(workDir, 'xlsx-engine.wasm'))
    const wasmBytes = await readFile(wasmSourcePath)
    metrics.wasm = {
      path: wasmSourcePath,
      size: wasmBytes.byteLength,
      sha256: createHash('sha256').update(wasmBytes).digest('hex'),
    }
    mod = await import(pathToFileURL(bundlePath).href)
    mod.setScope({ pluginId: 'xlsx', tempDir: workDir, dataDir: workDir })

    const engine = await mod.loadWasmEngine(workDir)
    if (!engine) throw new Error('wasm 引擎不可用')
    metrics.engine = {
      background: engine.background,
      protocolVersion: engine.protocolVersion(),
      exportAbiVersion: engine.exportAbiVersion?.(),
    }
    // 直接把测试文件复制进引擎 runtime 目录，避免整份读进 JS 内存
    const guestName = 'bench.xlsx'
    await copyFile(filePath, join(engine.tempDir, guestName))
    const guestPath = engine.guestPath(guestName)
    const tOpen = now()
    const meta = await engine.invoke({
      version: 1,
      requestId: 'open-bench',
      command: 'open',
      path: guestPath,
      progressive: false,
    })
    const openMs = now() - tOpen
    const sheet = meta.sheets[0]
    metrics.xlsx = {
      openMs: round(openMs),
      sheets: meta.sheets.length,
      rowCount: sheet.rowCount,
      columnCount: sheet.columnCount,
    }
    metrics.memory.afterOpen = memSnapshot()
    metrics.memory.afterOpenMb = metrics.memory.afterOpen.rssMb
    log(`open ${metrics.xlsx.openMs}ms (${sheet.rowCount}x${sheet.columnCount})`)

    duck = await openDuckDb('main')
    metrics.duckdb = {
      version: duck.version,
      wasmMb: mb((await stat(duck.wasmPath)).size),
      instantiateMs: round(duck.instantiateMs),
      openMs: round(duck.openMs),
    }
    const arrow = mod.arrow
    const cols = Math.min(args.cols, sheet.columnCount)
    const requestBase = {
      sessionId: meta.sessionId,
      sheetId: sheet.id,
      range: { startRow: 0, endRow: Math.min(args.rows, sheet.rowCount) - 1, startColumn: 0, endColumn: cols - 1 },
      options: {
        includeFormula: false,
        includeCachedValue: true,
        preserveErrors: false,
        includeStyleIndex: false,
        dateSystem: 'auto',
      },
      columnTypes: Array.from({ length: cols }, (_, column) => ({ column, type: 'float64' })),
      batchRows: args.batchRows,
      maxBytes: args.maxBytes,
    }

    // Cold：首次导出（含索引） + DuckDB 导入
    const tBeginCold = now()
    const coldDesc = await mod.beginExportRelation(engine, requestBase)
    const beginColdMs = now() - tBeginCold
    log(`cold begin ${beginColdMs.toFixed(0)}ms, rows=${coldDesc.totalRows}`)
    const cold = await runRouteBPass({
      engine,
      mod,
      arrow,
      duck,
      descriptor: coldDesc,
      tableName: 'orders',
      measureInsert: true,
    })
    cold.beginMs = round(beginColdMs)
    cold.endToEndMs = round(round(beginColdMs) + cold.beginToEndMs)
    const coldRelease = await mod.releaseExportRelation(engine, coldDesc.exportId)
    cold.profile = coldRelease?.profile ?? null
    metrics.cold = cold
    metrics.memory.afterColdRelease = memSnapshot()
    metrics.memory.afterColdMb = metrics.memory.afterColdRelease.rssMb
    log(
      `cold: ${cold.frames} frames, next=${cold.nextMs}ms(first=${cold.firstNextMs}ms,steady=${cold.steadyNextMs}ms) ` +
        `decode=${cold.decodeMs}ms arrow=${cold.arrowMs}ms insert=${cold.insertMs}ms bytes=${cold.bytesMb}MB`,
    )

    // 物化正确性抽检
    try {
      const check = await duck.conn.query('SELECT COUNT(*) AS n, COUNT(c0) AS n0, SUM(c0) AS s0 FROM orders')
      const row = check.toArray()[0]?.toJSON() ?? {}
      const sanity = {
        rows: Number(row.n),
        nonNullC0: Number(row.n0),
        sumC0: Number(row.s0),
        rowsMatch: Number(row.n) === coldDesc.totalRows,
      }
      if (metrics.fixture.generated) {
        let expected = 0
        for (let r = 1; r <= coldDesc.totalRows; r += 1) expected += (r * 31) % 100000
        sanity.expectedSumC0 = expected
        sanity.sumMatch = expected === sanity.sumC0
      }
      metrics.sanity = sanity
    } catch (error) {
      metrics.sanity = { error: error instanceof Error ? error.message : String(error) }
    }

    // Hot：同 session 第二次导出（不再付索引成本） + 导入 orders_hot
    const tBeginHot = now()
    const hotDesc = await mod.beginExportRelation(engine, requestBase)
    const beginHotMs = now() - tBeginHot
    log(`hot begin ${beginHotMs.toFixed(0)}ms`)
    const hot = await runRouteBPass({
      engine,
      mod,
      arrow,
      duck,
      descriptor: hotDesc,
      tableName: 'orders_hot',
      measureInsert: true,
    })
    hot.beginMs = round(beginHotMs)
    hot.endToEndMs = round(round(beginHotMs) + hot.beginToEndMs)
    const hotRelease = await mod.releaseExportRelation(engine, hotDesc.exportId)
    hot.profile = hotRelease?.profile ?? null
    metrics.hot = hot
    metrics.memory.afterHot = memSnapshot()
    metrics.memory.afterHotMb = metrics.memory.afterHot.rssMb
    log(
      `hot: ${hot.frames} frames, next=${hot.nextMs}ms(first=${hot.firstNextMs}ms,steady=${hot.steadyNextMs}ms) ` +
        `decode=${hot.decodeMs}ms arrow=${hot.arrowMs}ms insert=${hot.insertMs}ms bytes=${hot.bytesMb}MB`,
    )

    // 查询套件（在 cold 的 orders 上）
    metrics.queries = await benchmarkQueries(duck.conn, arrow, 'orders', cols, args.repeat, 'orders')
    metrics.memory.afterQueries = memSnapshot()
    metrics.memory.afterQueriesMb = metrics.memory.afterQueries.rssMb
    metrics.memory.duckWorkerHeapMb = (await duck.adapter?.heapUsedMb?.()) ?? null
    metrics.memory.peakRssMb = Math.max(mb(peakRssBytes), mb(process.memoryUsage().rss))
    metrics.memory.peaks = {
      rssMb: Math.max(mb(peakRssBytes), metrics.memory.peakRssMb),
      heapUsedMb: mb(peakHeapBytes),
      externalMb: mb(peakExternalBytes),
      arrayBuffersMb: mb(peakArrayBuffersBytes),
    }
    metrics.elapsedMs = round(now() - startedAt)

    console.log(JSON.stringify(metrics, null, 2))
    const summary = [
      `label=${metrics.label} wasm=${metrics.wasm.sha256.slice(0, 12)}`,
      `file=${metrics.file.bytesMb}MB(${metrics.xlsx.rowCount}x${metrics.xlsx.columnCount})`,
      `open=${metrics.xlsx.openMs}ms`,
      `cold(begin=${cold.beginMs}ms next=${cold.nextMs}ms first=${cold.firstNextMs}ms steady=${cold.steadyNextMs}ms decode=${cold.decodeMs}ms arrow=${cold.arrowMs}ms insert=${cold.insertMs}ms frames=${cold.frames})`,
      `hot(begin=${hot.beginMs}ms next=${hot.nextMs}ms first=${hot.firstNextMs}ms steady=${hot.steadyNextMs}ms decode=${hot.decodeMs}ms arrow=${hot.arrowMs}ms insert=${hot.insertMs}ms frames=${hot.frames})`,
      `rustProfile(hot=${JSON.stringify(hot.profile)})`,
      `bytes=${cold.bytesMb}MB pipeline=${hot.pipelineMBps}MB/s decode=${hot.decodeMBps}MB/s`,
      `peakRss=${metrics.memory.peakRssMb}MB`,
      `sanity=${JSON.stringify(metrics.sanity)}`,
    ].join(' | ')
    console.log(summary)
    if (args.out) {
      const { writeFile: writeOut } = await import('node:fs/promises')
      await writeOut(args.out, JSON.stringify(metrics, null, 2))
      log(`wrote ${args.out}`)
    }
    if (args.keepTemp) log(`kept temp: ${tempDir}`)
  } finally {
    clearInterval(sampler)
    await closeDuckDb(duck)
    await cleanup()
  }
}

await main()
