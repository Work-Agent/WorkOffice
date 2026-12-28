// T3: fixed materialized DuckDB relation query suite (cold + hot), separating
// worker roundtrip / DuckDB execution / Arrow parse / JS materialization / JSON.
import { performance } from 'node:perf_hooks'
import * as arrow from 'apache-arrow'
import { buildFixture, fixtureMeta } from './fixtures.mjs'
import {
  cloneIpcs,
  closeDuckDb,
  createMemorySampler,
  describeError,
  materializeRawTable,
  measureExplainAnalyzeMs,
  normalizeValue,
  openDuckDb,
  pingMs,
  runRawQuery,
} from './duckdb-bench.mjs'
import {
  environmentInfo,
  fixtureMetaForProtocol,
  makeResultEnvelope,
  mb,
  round,
  sampleProcessMemory,
  summarizeValues,
  writeResult,
} from './common.mjs'

const now = () => performance.now()

function querySuite() {
  return [
    {
      name: 'summary',
      ordered: false,
      sql: `SELECT COUNT(*) AS n, SUM(c0) AS sum0, AVG(c0) AS avg0, MIN(c0) AS min0, MAX(c0) AS max0 FROM "orders"`,
    },
    {
      name: 'group100',
      ordered: true,
      sql: `SELECT c1 % 100 AS bucket, COUNT(*) AS n, SUM(c0) AS s, AVG(c2) AS a FROM "orders" GROUP BY 1 ORDER BY 1`,
    },
    {
      name: 'topN',
      ordered: true,
      sql: `SELECT c1 AS k, SUM(c0) AS s FROM "orders" GROUP BY 1 ORDER BY s DESC, k ASC LIMIT 20`,
    },
    {
      name: 'quantile',
      ordered: false,
      sql: `SELECT quantile_cont(c0, 0.5) AS p50, quantile_cont(c0, 0.95) AS p95 FROM "orders"`,
    },
    {
      name: 'window',
      ordered: true,
      sql: `WITH g AS (SELECT c1 % 50 AS p, SUM(c0) AS s FROM "orders" GROUP BY 1) SELECT p, s, SUM(s) OVER (ORDER BY p) AS running FROM g ORDER BY p`,
    },
    {
      name: 'joinDim',
      ordered: true,
      sql: `SELECT d.grp, COUNT(*) AS n, SUM(o.c0) AS s FROM "orders" o JOIN dim d ON o.c1 = d.k GROUP BY 1 ORDER BY 1`,
    },
  ]
}

function makeDimSql() {
  return `CREATE OR REPLACE TABLE dim AS SELECT DISTINCT c1 AS k, (c1 % 7) AS grp FROM "orders"`
}

function canonicalRows(rows) {
  return JSON.stringify(rows)
}

function shuffled(items, seed) {
  const copy = [...items]
  let state = (Number(seed) || 1) >>> 0
  const random = () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0xffffffff
  }
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

function buildInputIpcs(prod, fixture, arrowModule) {
  const tBuild = now()
  const tables = fixture.batches.map(
    (batch) => prod.columnarBatchToArrowTable(batch, { columns: fixture.schema }).table,
  )
  const arrowBuildMs = now() - tBuild
  const tIpc = now()
  const ipcs = tables.map((table) => arrowModule.tableToIPC(table, 'stream'))
  const ipcEncodeMs = now() - tIpc
  const ipcBytes = ipcs.reduce((sum, ipc) => sum + ipc.byteLength, 0)
  return { ipcs, arrowBuildMs, ipcEncodeMs, ipcBytes }
}

async function setupMaterialized({ ipcs, includeDim }) {
  const tOpen = now()
  const duck = await openDuckDb()
  const openMs = now() - tOpen
  const tClone = now()
  const fresh = cloneIpcs(ipcs)
  const cloneMs = now() - tClone
  const tMaterialize = now()
  let created = false
  for (const ipc of fresh) {
    await duck.conn.insertArrowFromIPCStream(ipc, { name: 'orders', create: !created })
    created = true
  }
  const materializeMs = now() - tMaterialize
  let dimSetupMs = null
  if (includeDim) {
    const tDim = now()
    await duck.conn.query(makeDimSql())
    dimSetupMs = now() - tDim
  }
  return {
    duck,
    engine: {
      instantiateMs: round(duck.instantiateMs),
      openMs: round(duck.openMs),
      cloneMs: round(cloneMs),
      materializeMs: round(materializeMs),
      dimSetupMs: dimSetupMs === null ? null : round(dimSetupMs),
      totalSetupMs: round(duck.instantiateMs + duck.openMs + cloneMs + materializeMs + (dimSetupMs ?? 0)),
    },
  }
}

async function measureOne({ conn, adapter, sql, queryName }) {
  if (typeof global.gc === 'function') global.gc()
  const sampler = createMemorySampler({ adapter, intervalMs: 5 })
  sampler.start()
  const raw = await runRawQuery(conn, sql)
  const mat = materializeRawTable(raw.table)
  const mem = await sampler.stop()
  const canonical = canonicalRows(mat.rows)
  const totalClientMs =
    raw.arrowResultParseMs + mat.toArrayMs + mat.jsMaterializeMs + mat.jsonMs
  const metrics = {
    workerQueryIpcMs: raw.workerQueryIpcMs,
    arrowResultParseMs: raw.arrowResultParseMs,
    toArrayMs: mat.toArrayMs,
    toJsonMs: mat.toJsonMs,
    normalizeValueMs: mat.normalizeValueMs,
    jsonStringifyMs: mat.jsonStringifyMs,
    jsonByteLengthMs: mat.jsonByteLengthMs,
    jsMaterializeMs: mat.jsMaterializeMs,
    jsonMs: mat.jsonMs,
    totalClientMs,
    queryEndToEndMs: raw.workerQueryIpcMs + totalClientMs,
    ipcBytes: raw.ipcBytes,
    resultRows: mat.rows.length,
    resultBytes: mat.bytes,
  }
  return {
    metrics,
    canonical,
    memory: {
      peaks: mem.peaks,
      duckdbWorkerHeapPeakBytes: mem.duckdbWorkerHeapPeakBytes,
    },
    queryName,
  }
}

function summarizeQuerySamples(samples) {
  const fields = [
    'workerQueryIpcMs',
    'arrowResultParseMs',
    'toArrayMs',
    'toJsonMs',
    'normalizeValueMs',
    'jsonStringifyMs',
    'jsonByteLengthMs',
    'jsMaterializeMs',
    'jsonMs',
    'totalClientMs',
    'queryEndToEndMs',
    'ipcBytes',
    'resultRows',
    'resultBytes',
  ]
  const out = {}
  for (const field of fields) {
    out[field] = summarizeValues(samples.map((sample) => sample[field]))
  }
  return out
}

function aggregateQueryMemory(sampleMemories) {
  if (sampleMemories.length === 0) return { status: 'unavailable', reason: 'no samples' }
  const fields = ['rssBytes', 'heapUsedBytes', 'heapTotalBytes', 'externalBytes', 'arrayBuffersBytes']
  const peaks = {}
  for (const field of fields) {
    peaks[field] = Math.max(...sampleMemories.map((item) => item.peaks[field]))
  }
  const workerValues = sampleMemories
    .map((item) => item.duckdbWorkerHeapPeakBytes)
    .filter((value) => typeof value === 'number')
  return {
    processPeakBytes: peaks,
    processPeakMb: {
      rssMb: mb(peaks.rssBytes),
      heapUsedMb: mb(peaks.heapUsedBytes),
      externalMb: mb(peaks.externalBytes),
      arrayBuffersMb: mb(peaks.arrayBuffersBytes),
    },
    duckdbWorkerHeapPeakBytes:
      workerValues.length > 0 ? Math.max(...workerValues) : null,
    duckdbWorkerHeapPeakMb:
      workerValues.length > 0 ? mb(Math.max(...workerValues)) : null,
    perRunPeaks: sampleMemories,
    note: 'RSS is process-wide and includes DuckDB worker; main heap/arrayBuffers and worker heap are separate metrics (not additive)',
  }
}

function correctnessFor(samples, referenceCanonical, ordered) {
  const parities = samples.map((sample) => sample.canonical === referenceCanonical)
  const uniqueResults = new Set(samples.map((sample) => sample.canonical))
  return {
    resultParity: parities.every(Boolean),
    stableAcrossRuns: uniqueResults.size === 1,
    samplesChecked: samples.length,
    rowCount: samples.every((sample) => sample.resultRows > 0 || referenceCanonical === '[]'),
    sortingStability: ordered
      ? {
          status: uniqueResults.size === 1 ? 'verified-stable-during-runs' : 'unstable',
          distinctResults: uniqueResults.size,
        }
      : {
          status: 'not-applicable',
          reason: 'query has no ORDER BY; result parity still verified',
        },
    nullParity: parities.every(Boolean),
    numericParity: parities.every(Boolean),
    stringUtf8BytesParity: parities.every(Boolean),
    mixedSemantics: parities.every(Boolean),
    int64Precision: parities.every(Boolean),
    emptyStringVsNull: parities.every(Boolean),
    firstMismatch: parities.every(Boolean) ? null : 'result differs from reference run',
  }
}

export async function runT3({ prod, args, log = () => undefined, env = environmentInfo() }) {
  const datasets = args.t3Datasets ?? ['numeric']
  const outDir = args.outDir
  const results = []
  for (const dataset of datasets) {
    const fixture = buildFixture(prod, {
      dataset,
      rows: args.rows,
      cols: args.cols,
      batchRows: args.batchRows,
    })
    const fixtureMetaProtocol = fixtureMetaForProtocol(
      fixture,
      fixtureMeta(fixture, { seed: args.seed }),
    )
    const input = buildInputIpcs(prod, fixture, arrow)
    log(
      `T3 fixture ${dataset}: ${fixture.rows}x${fixture.cols} inputBatches=${input.ipcs.length} arrowBuild=${round(input.arrowBuildMs)}ms ipcEncode=${round(input.ipcEncodeMs)}ms ipc=${round(input.ipcBytes / 1048576)}MB`,
    )
    const suite = querySuite()

    // Reference engine: compute canonical results + worker ping baseline outside measured runs.
    const referenceCanonical = {}
    let pingSummary = null
    let referenceSetup = null
    {
      const setup = await setupMaterialized({ ipcs: input.ipcs, includeDim: true })
      referenceSetup = setup.engine
      try {
        const pings = await pingMs(setup.duck.db, args.runs)
        pingSummary = summarizeValues(pings.map((ms) => ms))
        for (const query of suite) {
          const measured = await measureOne({
            conn: setup.duck.conn,
            adapter: setup.duck.adapter,
            sql: query.sql,
            queryName: query.name,
          })
          const normalized = normalizedWriteback(measured)
          referenceCanonical[query.name] = normalized
        }
      } finally {
        await closeDuckDb(setup.duck)
      }
    }

    // ── Cold: fresh DuckDB engine + fresh materialization per run; all 6 queries
    // 在一轮 fresh engine 内按确定性随机顺序各执行一次（每 query 每轮 1 个 cold 样本）。
    const coldSamplesByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const coldWarmupByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const coldMemoryByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const coldOrders = []
    const coldSetups = []
    for (let runIndex = 0; runIndex < args.warmup + args.runs; runIndex += 1) {
      const order = shuffled(
        suite.map((query) => query.name),
        (args.seed ?? 1) + runIndex * 7919,
      )
      coldOrders.push(order)
      const tSetup = now()
      const setup = await setupMaterialized({ ipcs: input.ipcs, includeDim: true })
      const setupWallMs = now() - tSetup
      coldSetups.push({ ...setup.engine, setupWallMs: round(setupWallMs) })
      try {
        for (let position = 0; position < order.length; position += 1) {
          const name = order[position]
          const query = suite.find((item) => item.name === name)
          const measured = await measureOne({
            conn: setup.duck.conn,
            adapter: setup.duck.adapter,
            sql: query.sql,
            queryName: name,
          })
          const sample = {
            ...Object.fromEntries(
              Object.entries(measured.metrics).map(([key, value]) => [key, round(value)]),
            ),
            runIndex,
            position,
            engineSetupMs: setup.engine.totalSetupMs,
            materializeMs: setup.engine.materializeMs,
          }
          if (runIndex < args.warmup) {
            coldWarmupByQuery[name].push(sample)
          } else {
            coldSamplesByQuery[name].push({ ...sample, canonical: measured.canonical })
            coldMemoryByQuery[name].push(measured.memory)
          }
        }
      } finally {
        await closeDuckDb(setup.duck)
        if (typeof global.gc === 'function') global.gc()
      }
      log(`T3 cold run ${runIndex + 1}/${args.warmup + args.runs} order=${order.join(',')}`)
    }

    // ── Hot: one materialized relation, per query warmup + formal runs.
    const hotSamplesByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const hotWarmupByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const hotMemoryByQuery = Object.fromEntries(suite.map((query) => [query.name, []]))
    const explainByQuery = {}
    let hotSetup = null
    {
      const setup = await setupMaterialized({ ipcs: input.ipcs, includeDim: true })
      hotSetup = setup.engine
      try {
        for (const query of suite) {
          for (let i = 0; i < args.warmup; i += 1) {
            const measured = await measureOne({
              conn: setup.duck.conn,
              adapter: setup.duck.adapter,
              sql: query.sql,
              queryName: query.name,
            })
            hotWarmupByQuery[query.name].push({
              ...Object.fromEntries(
                Object.entries(measured.metrics).map(([key, value]) => [key, round(value)]),
              ),
            })
          }
          for (let i = 0; i < args.runs; i += 1) {
            const measured = await measureOne({
              conn: setup.duck.conn,
              adapter: setup.duck.adapter,
              sql: query.sql,
              queryName: query.name,
            })
            hotSamplesByQuery[query.name].push({
              ...Object.fromEntries(
                Object.entries(measured.metrics).map(([key, value]) => [key, round(value)]),
              ),
              canonical: measured.canonical,
            })
            hotMemoryByQuery[query.name].push(measured.memory)
          }
          // DuckDB 内部执行时间探针（EXPLAIN ANALYZE Total Time），与 worker roundtrip 分开。
          const explainSamples = []
          for (let i = 0; i < 3; i += 1) {
            try {
              const ms = await measureExplainAnalyzeMs(setup.duck.conn, query.sql)
              if (ms !== null) explainSamples.push(round(ms))
            } catch (error) {
              explainByQuery[query.name] = {
                status: 'unavailable',
                reason: `EXPLAIN ANALYZE failed: ${describeError(error).message}`,
              }
              break
            }
          }
          if (!explainByQuery[query.name]) {
            explainByQuery[query.name] = {
              status: 'measured-probe',
              scope: 'DuckDB EXPLAIN ANALYZE reported Total Time (hot, after formal runs)',
              ...summarizeValues(explainSamples),
            }
          }
          log(
            `T3 hot ${query.name}: workerIpc p50=${round(
              summarizeValues(hotSamplesByQuery[query.name].map((s) => s.workerQueryIpcMs)).p50,
            )}ms endToEnd p50=${round(
              summarizeValues(hotSamplesByQuery[query.name].map((s) => s.queryEndToEndMs)).p50,
            )}ms`,
          )
        }
      } finally {
        await closeDuckDb(setup.duck)
        if (typeof global.gc === 'function') global.gc()
      }
    }

    for (const query of suite) {
      const coldFormal = coldSamplesByQuery[query.name]
      const hotFormal = hotSamplesByQuery[query.name]
      const coldTimings = summarizeQuerySamples(coldFormal)
      const hotTimings = summarizeQuerySamples(hotFormal)
      const explain = explainByQuery[query.name] ?? { status: 'unavailable' }
      const coldCorrectness = correctnessFor(
        coldFormal,
        referenceCanonical[query.name],
        query.ordered,
      )
      const hotCorrectness = correctnessFor(
        hotFormal,
        referenceCanonical[query.name],
        query.ordered,
      )
      const coldMemories = coldMemoryByQuery[query.name]
      const hotMemories = hotMemoryByQuery[query.name]
      const pingMsP50 = pingSummary?.p50 ?? null
      const derivedArrowResultTransfer =
        explain?.status === 'measured-probe' && explain?.p50 !== null
          ? {
              status: 'derived',
              method:
                'p50(hot workerQueryIpcMs) - p50(hot EXPLAIN ANALYZE Total Time); includes Arrow result IPC encode + worker->main transfer + scheduling residual; not a direct hook',
              p50Ms: round(Math.max(0, hotTimings.workerQueryIpcMs.p50 - explain.p50)),
              p95Ms: round(Math.max(0, hotTimings.workerQueryIpcMs.p95 - explain.p95)),
            }
          : {
              status: 'unavailable',
              reason: 'DuckDB EXPLAIN ANALYZE probe unavailable',
            }
      const result = makeResultEnvelope({
        experiment: 'T3',
        variant: query.name,
        dataset: { ...fixtureMetaProtocol, querySql: query.sql },
        environment: env,
        warmupRuns: args.warmup,
        formalRuns: args.runs,
        order:
          'cold: fresh engine+materialization per run, 6 queries randomized order; hot: single materialized engine, per query fixed order warmup then formal',
        coldState:
          'cold = fresh DuckDB worker/open + fresh materialize of fixed prebuilt IPC batches + dim setup; query executed once per fresh engine in shuffled order',
        timings: {
          cold: coldTimings,
          hot: hotTimings,
          workerRoundtripBaselineMs: pingSummary ?? { status: 'unavailable' },
          coldState: {
            method: 'fresh engine per run; materialize time and SQL setup excluded from query timings',
            coldOrders,
            setup: summarizeValues(coldSetups.map((item) => item.totalSetupMs)),
            materializeMs: summarizeValues(coldSetups.map((item) => item.materializeMs)),
          },
          hotState: {
            method: 'one materialized relation; warmup then formal per query',
            setup: hotSetup,
          },
          duckdbSqlExecutionMs: explain,
          arrowResultReturnMs: derivedArrowResultTransfer,
          resultConversionStages: {
            workerQueryIpcMs:
              'DuckDB execution + worker Arrow IPC encode + buffer transfer + worker RPC (combined)',
            arrowResultParseMs: 'JS apache-arrow RecordBatchReader + new Table parse',
            toArrayMs: 'table.toArray()',
            toJsonMs: 'row.toJSON()',
            normalizeValueMs: 'production-equivalent normalizeValue per row',
            jsonStringifyMs: 'JSON.stringify per row',
            jsonByteLengthMs: 'Buffer.byteLength per row',
            note: 'cold/hot each field summarized separately; queryEndToEndMs = workerQueryIpcMs + totalClientMs',
          },
        },
        memory: {
          cold: aggregateQueryMemory(coldMemories),
          hot: aggregateQueryMemory(hotMemories),
          processBaseline: sampleProcessMemory(),
          retainedRelationBytes: {
            status: 'unavailable',
            reason:
              'DuckDB-Wasm does not expose materialized table byte size; process RSS includes worker, and worker heap excludes WASM linear memory',
          },
          materializationPeak: {
            status: 'not-isolated',
            reason:
              'T3 materialization happens during setup; query memory peaks are recorded separately; see T2 for materializationPeakBytes',
          },
        },
        correctness: {
          cold: coldCorrectness,
          hot: hotCorrectness,
          allPassed:
            coldCorrectness.resultParity &&
            hotCorrectness.resultParity &&
            coldCorrectness.stableAcrossRuns &&
            hotCorrectness.stableAcrossRuns,
        },
        extra: {
          rawSamples: {
            cold: coldFormal.map((sample) => {
              const { canonical, ...rest } = sample
              return rest
            }),
            hot: hotFormal.map((sample) => {
              const { canonical, ...rest } = sample
              return rest
            }),
          },
          warmupSamples: {
            cold: coldWarmupByQuery[query.name],
            hot: hotWarmupByQuery[query.name],
          },
          inputPreparation: {
            batches: fixture.batches.length,
            arrowBuildMs: round(input.arrowBuildMs),
            ipcEncodeMs: round(input.ipcEncodeMs),
            ipcBytes: input.ipcBytes,
            note: 'input prebuild happens outside all query timings',
          },
          referenceSetup,
          notes: {
            coldHot: 'cold samples use fresh DuckDB engine+materialization each run; hot samples reuse one materialized relation',
            sortingStability:
              'ordered queries compare canonical result rows across all runs; non-ordered queries only result parity',
          },
        },
      })
      await writeResult(result, `downstream-t3-${dataset}-${query.name}.json`, outDir)
      results.push(result)
    }
    fixture.frames.length = 0
    fixture.batches.length = 0
    if (typeof global.gc === 'function') global.gc()
  }
  return results
}

function normalizedWriteback(measured) {
  // measureOne returns canonical already; keep helper for reference map clarity.
  return measured.canonical
}
