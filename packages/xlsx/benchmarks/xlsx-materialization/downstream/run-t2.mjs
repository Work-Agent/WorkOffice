// T2: DuckDB insert / chunk / transaction / table-prep experiments.
import { performance } from 'node:perf_hooks'
import * as arrow from 'apache-arrow'
import * as prototypes from './arrow-prototypes.mjs'
import { buildFixture, fixtureMeta } from './fixtures.mjs'
import { createMemorySampler } from './duckdb-bench.mjs'
import {
  cloneIpcs,
  closeDuckDb,
  describeError,
  normalizeValue,
  openDuckDb,
  queryJsonRows,
} from './duckdb-bench.mjs'
import {
  chunkRowsOf,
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
const BAD_IPC = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 2, 3, 4])

function quoteIdent(name) {
  return `"${name.replace(/"/g, '""')}"`
}

function estimateRetainedBatchesBytes(batches) {
  let bytes = 0
  for (const batch of batches) {
    for (const column of batch.columns) {
      if (column.type === 'null') continue
      if (column.type === 'float64' || column.type === 'int64' || column.type === 'bool') {
        bytes += column.values.byteLength
        if (column.validity) bytes += column.validity.byteLength
      } else if (column.type === 'utf8') {
        if (column.validity) bytes += column.validity.byteLength
        for (const value of column.values) {
          if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8')
        }
      } else if (column.type === 'mixed') {
        bytes += column.kinds.byteLength
        for (let i = 0; i < column.rowCount; i += 1) {
          const value = column.values[i]
          if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8')
          else if (typeof value === 'bigint' || typeof value === 'number') bytes += 8
          else if (typeof value === 'boolean') bytes += 1
        }
      }
    }
  }
  return bytes
}

function buildBatchTables(prod, fixture) {
  return fixture.batches.map(
    (batch) => prod.columnarBatchToArrowTable(batch, { columns: fixture.schema }).table,
  )
}

function prepareIpcs({ arrow, batchTables, targetRows }) {
  let groupMs = 0
  let ipcEncodeMs = 0
  let ipcReadProxyMs = 0
  let ipcBytes = 0
  const ipcs = []
  let chunks
  if (targetRows === null) {
    chunks = batchTables.map((table) => ({ tables: [table], rows: table.numRows }))
  } else {
    chunks = chunkRowsOf(batchTables, targetRows)
  }
  for (const chunk of chunks) {
    let table
    if (targetRows === null) {
      table = chunk.tables[0]
    } else {
      const tGroup = now()
      const grouped = prototypes.groupExistingTables(chunk.tables)
      groupMs += now() - tGroup
      table = grouped.table
    }
    const tIpc = now()
    const ipc = arrow.tableToIPC(table, 'stream')
    ipcEncodeMs += now() - tIpc
    ipcBytes += ipc.byteLength
    ipcs.push(ipc)
  }
  for (const ipc of ipcs) {
    const t = now()
    const parsed = arrow.tableFromIPC(ipc)
    ipcReadProxyMs += now() - t
    void parsed
  }
  return {
    ipcs,
    groupMs,
    ipcEncodeMs,
    ipcReadProxyMs,
    ipcBytes,
    chunks: chunks.length,
    actualChunkRows: chunks.map((chunk) => chunk.rows),
  }
}

async function executeInsert({ conn, ipcs, tableName, transaction, drop }) {
  const stages = {
    dropMs: 0,
    beginMs: 0,
    insertMs: 0,
    commitMs: 0,
    rollbackMs: 0,
    insertCalls: 0,
  }
  let inTransaction = false
  try {
    if (transaction) {
      const tBegin = now()
      await conn.query('BEGIN TRANSACTION')
      stages.beginMs += now() - tBegin
      inTransaction = true
    }
    if (drop) {
      const tDrop = now()
      await conn.query(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`)
      stages.dropMs += now() - tDrop
    }
    let created = false
    for (const ipc of ipcs) {
      const tInsert = now()
      await conn.insertArrowFromIPCStream(ipc, { name: tableName, create: !created })
      stages.insertMs += now() - tInsert
      created = true
      stages.insertCalls += 1
    }
    if (transaction) {
      const tCommit = now()
      await conn.query('COMMIT')
      stages.commitMs += now() - tCommit
      inTransaction = false
    }
    return stages
  } catch (error) {
    if (inTransaction) {
      try {
        const tRollback = now()
        await conn.query('ROLLBACK')
        stages.rollbackMs += now() - tRollback
      } catch {
        /* ignore */
      }
    }
    throw Object.assign(error, { stages })
  }
}

async function describeTable(conn, tableName) {
  const rows = await queryJsonRows(conn, `DESCRIBE ${quoteIdent(tableName)}`)
  return rows.map((row) => ({
    name: String(row.column_name),
    type: String(row.column_type),
  }))
}

async function tableStats(conn, tableName, description) {
  const parts = ['COUNT(*) AS __rows']
  for (let i = 0; i < description.length; i += 1) {
    const { name, type } = description[i]
    const quoted = quoteIdent(name)
    if (/CHAR|TEXT|STRING/i.test(type)) {
      parts.push(
        `COUNT(${quoted}) AS c${i}_n`,
        `SUM(length(${quoted})) AS c${i}_len`,
        `MIN(${quoted}) AS c${i}_min`,
        `MAX(${quoted}) AS c${i}_max`,
        `COUNT(DISTINCT ${quoted}) AS c${i}_d`,
      )
    } else if (/BOOL/i.test(type)) {
      parts.push(
        `COUNT(${quoted}) AS c${i}_n`,
        `COUNT(*) FILTER (WHERE ${quoted}) AS c${i}_true`,
      )
    } else {
      parts.push(
        `COUNT(${quoted}) AS c${i}_n`,
        `SUM(${quoted}) AS c${i}_sum`,
        `MIN(${quoted}) AS c${i}_min`,
        `MAX(${quoted}) AS c${i}_max`,
        `COUNT(DISTINCT ${quoted}) AS c${i}_d`,
      )
    }
  }
  const rows = await queryJsonRows(conn, `SELECT ${parts.join(', ')} FROM ${quoteIdent(tableName)}`)
  const raw = rows[0] ?? {}
  const normalized = {}
  for (const [key, value] of Object.entries(raw)) normalized[key] = normalizeValue(value)
  return normalized
}

function canonical(value) {
  return JSON.stringify(value)
}

async function verifyTable(conn, tableName, reference, expectedRows) {
  const description = await describeTable(conn, tableName)
  const stats = await tableStats(conn, tableName, description)
  const schemaEqual = reference ? canonical(description) === canonical(reference.description) : true
  const semanticParity = reference ? canonical(stats) === canonical(reference.stats) : true
  const rowCountActual = Number(stats.__rows ?? 0)
  return {
    schemaEqual,
    semanticParity,
    rowCountEqual: rowCountActual === expectedRows,
    expectedRows,
    rowCountActual,
    description,
    stats,
    nullParity: semanticParity,
    numericParity: semanticParity,
    stringUtf8BytesParity: semanticParity,
    mixedSemantics: semanticParity,
    int64Precision: semanticParity,
    emptyStringVsNull: semanticParity,
    sortingStability: {
      status: 'not-applicable',
      reason: 'T2 insert correctness compares SQL aggregate stats and schema; no ORDER BY sorting in this stage',
    },
    allPassed: schemaEqual && semanticParity && rowCountActual === expectedRows,
  }
}

function buildPlan(args) {
  const variants = [
    {
      variant: 'current-2048',
      targetRows: null,
      transaction: false,
      drop: true,
      tableMode: 'fixed',
    },
  ]
  for (const chunkRows of args.chunkRows) {
    variants.push({
      variant: `chunk-${chunkRows}`,
      targetRows: chunkRows,
      transaction: false,
      drop: true,
      tableMode: 'fixed',
    })
  }
  for (const chunkRows of args.transactionChunkRows) {
    variants.push({
      variant: `chunk-${chunkRows}-tx`,
      targetRows: chunkRows,
      transaction: true,
      drop: true,
      tableMode: 'fixed',
    })
  }
  if (!args.transactionChunkRows.includes(50000)) {
    variants.push({
      variant: 'chunk-50000-tx',
      targetRows: 50000,
      transaction: true,
      drop: true,
      tableMode: 'fixed',
    })
  }
  variants.push({
    variant: 'chunk-50000-no-drop-fresh',
    targetRows: 50000,
    transaction: false,
    drop: false,
    tableMode: 'fresh',
  })
  return variants
}

function summarizeMemoryRuns(memoryRuns) {
  const peaks = {
    rssBytes: Math.max(...memoryRuns.map((item) => item.peaks.rssBytes)),
    heapUsedBytes: Math.max(...memoryRuns.map((item) => item.peaks.heapUsedBytes)),
    heapTotalBytes: Math.max(...memoryRuns.map((item) => item.peaks.heapTotalBytes)),
    externalBytes: Math.max(...memoryRuns.map((item) => item.peaks.externalBytes)),
    arrayBuffersBytes: Math.max(...memoryRuns.map((item) => item.peaks.arrayBuffersBytes)),
  }
  const workerValues = memoryRuns
    .map((item) => item.duckdbWorkerHeapPeakBytes)
    .filter((value) => typeof value === 'number')
  return {
    peaks,
    peaksMb: {
      rssMb: mb(peaks.rssBytes),
      heapUsedMb: mb(peaks.heapUsedBytes),
      externalMb: mb(peaks.externalBytes),
      arrayBuffersMb: mb(peaks.arrayBuffersBytes),
    },
    duckdbWorkerHeapPeakBytes:
      workerValues.length > 0 ? Math.max(...workerValues) : null,
    duckdbWorkerHeapPeakMb:
      workerValues.length > 0 ? mb(Math.max(...workerValues)) : null,
    perRun: memoryRuns,
    memoryAttributionNote:
      'RSS is process-wide (includes DuckDB worker and main thread); heapUsed/arrayBuffers are main-thread JS metrics; do not sum different workers as heap bytes',
  }
}

export async function runT2({ prod, args, log = () => undefined, env = environmentInfo() }) {
  const datasets = args.t2Datasets ?? ['numeric']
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
    const retainedBytes = estimateRetainedBatchesBytes(fixture.batches)
    log(
      `T2 fixture ${dataset}: ${fixture.rows}x${fixture.cols} batches=${fixture.batches.length} retainedData=${round(retainedBytes / 1048576)}MB`,
    )
    const batchTables = buildBatchTables(prod, fixture)

    // 独立测量 Arrow 构建基线（warmup + formal），供 T2 结果记录 Arrow 构建阶段。
    const arrowBuildSamples = []
    const arrowBuildWarmup = []
    for (let i = 0; i < args.warmup + args.runs; i += 1) {
      if (typeof global.gc === 'function') global.gc()
      const t = now()
      for (const batch of fixture.batches) {
        prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
      }
      const ms = now() - t
      if (i < args.warmup) arrowBuildWarmup.push(round(ms))
      else arrowBuildSamples.push(round(ms))
    }
    const arrowBuildSummary = summarizeValues(arrowBuildSamples)
    log(`T2 arrowBuild baseline p50=${arrowBuildSummary.p50}ms p95=${arrowBuildSummary.p95}ms`)

    const duck = await openDuckDb()
    let reference = null
    let referenceVariant = null
    try {
      const plan = buildPlan(args)
      for (const item of plan) {
        const formalSamples = []
        const warmupSamples = []
        const memoryRuns = []
        const tableName = item.tableMode === 'fresh' ? `orders_${item.variant.replace(/[^a-zA-Z0-9_]/g, '_')}` : 'orders'
        const gc = typeof global.gc === 'function'
        for (let i = 0; i < args.warmup + args.runs; i += 1) {
          if (gc) global.gc()
          const runTableName =
            item.tableMode === 'fresh' ? `${tableName}_${i}` : tableName
          const sampler = createMemorySampler({ adapter: duck.adapter, intervalMs: 5 })
          const tPing = now()
          await duck.db.ping()
          const workerPingMs = now() - tPing
          sampler.start()
          const prepare = prepareIpcs({
            arrow,
            batchTables,
            targetRows: item.targetRows,
          })
          let stages
          try {
            stages = await executeInsert({
              conn: duck.conn,
              ipcs: prepare.ipcs,
              tableName: runTableName,
              transaction: item.transaction,
              drop: item.drop,
            })
          } finally {
            // ipcs buffers are detached by DuckDB transfer; release references.
            prepare.ipcs.length = 0
          }
          const mem = await sampler.stop()
          const sample = {
            groupMs: round(prepare.groupMs),
            ipcEncodeMs: round(prepare.ipcEncodeMs),
            ipcReadProxyMs: round(prepare.ipcReadProxyMs),
            dropMs: round(stages.dropMs),
            beginMs: round(stages.beginMs),
            insertMs: round(stages.insertMs),
            commitMs: round(stages.commitMs),
            rollbackMs: round(stages.rollbackMs),
            totalInsertMs: round(
              stages.dropMs + stages.beginMs + stages.insertMs + stages.commitMs + stages.rollbackMs,
            ),
            totalPipelineMs: round(
              prepare.groupMs +
                prepare.ipcEncodeMs +
                stages.dropMs +
                stages.beginMs +
                stages.insertMs +
                stages.commitMs +
                stages.rollbackMs,
            ),
            totalPipelineWithReadProxyMs: round(
              prepare.groupMs +
                prepare.ipcEncodeMs +
                prepare.ipcReadProxyMs +
                stages.dropMs +
                stages.beginMs +
                stages.insertMs +
                stages.commitMs +
                stages.rollbackMs,
            ),
            workerPingMs: round(workerPingMs),
            ipcCalls: stages.insertCalls,
            ipcBytes: prepare.ipcBytes,
            chunks: prepare.chunks,
            actualChunkRows: prepare.actualChunkRows,
          }
          if (i < args.warmup) {
            warmupSamples.push(sample)
          } else {
            formalSamples.push(sample)
            memoryRuns.push({
              peaks: mem.peaks,
              duckdbWorkerHeapPeakBytes: mem.duckdbWorkerHeapPeakBytes,
            })
          }
          if (item.tableMode === 'fresh') {
            // fresh-name variant：保留最后一次正式 run 的表用于正确性校验，其它表清理。
            const keep = i === args.warmup + args.runs - 1
            if (!keep) {
              await duck.conn
                .query(`DROP TABLE IF EXISTS ${quoteIdent(runTableName)}`)
                .catch(() => undefined)
            }
          }
          if (i === 0) log(`T2 ${dataset}/${item.variant} warmup ${JSON.stringify(sample)}`)
        }
        const finalTableName =
          item.tableMode === 'fresh'
            ? `${tableName}_${args.warmup + args.runs - 1}`
            : tableName
        let verification
        try {
          verification = await verifyTable(duck.conn, finalTableName, reference, fixture.rows)
          if (!reference && verification.allPassed) {
            reference = {
              description: verification.description,
              stats: verification.stats,
            }
            referenceVariant = item.variant
          }
          if (reference && item.variant === referenceVariant) {
            verification.referenceVariant = referenceVariant
          } else if (reference) {
            verification.referenceVariant = referenceVariant
          }
          if (!reference) throw new Error(`T2 reference variant failed: ${JSON.stringify(verification)}`)
          if (!verification.allPassed) {
            throw new Error(`T2 verification failed for ${item.variant}: ${JSON.stringify(verification)}`)
          }
        } finally {
          if (item.tableMode === 'fresh') {
            await duck.conn
              .query(`DROP TABLE IF EXISTS ${quoteIdent(finalTableName)}`)
              .catch(() => undefined)
          }
        }
        const timingFields = [
          'groupMs',
          'ipcEncodeMs',
          'ipcReadProxyMs',
          'dropMs',
          'beginMs',
          'insertMs',
          'commitMs',
          'rollbackMs',
          'totalInsertMs',
          'totalPipelineMs',
          'totalPipelineWithReadProxyMs',
          'workerPingMs',
        ]
        const timings = {}
        for (const field of timingFields) {
          const summary = summarizeValues(formalSamples.map((sample) => sample[field]))
          if (item.targetRows === null && field === 'groupMs') {
            timings[field] = {
              status: 'not-applicable',
              reason: 'current-2048 emits one IPC per existing 2048-row batch; no table grouping',
            }
          } else if (!item.transaction && (field === 'beginMs' || field === 'commitMs' || field === 'rollbackMs')) {
            timings[field] = {
              status: 'not-applicable',
              reason: 'variant runs without explicit BEGIN/COMMIT transaction',
            }
          } else if (item.transaction && field === 'rollbackMs') {
            timings[field] = {
              status: 'measured',
              note: 'zero on successful runs; rollback on failure is covered in transaction-semantics result',
              ...summary,
            }
          } else {
            timings[field] = summary
          }
        }
        timings.arrowBuildMs = {
          ...arrowBuildSummary,
          scope:
            'separate warmup+formal measurement of production columnarBatchToArrowTable over all batches; not inside insert timer',
          warmupSamplesMs: arrowBuildWarmup,
        }
        timings.ipcBytes = {
          constant: formalSamples[0]?.ipcBytes ?? null,
          samples: formalSamples.map((sample) => sample.ipcBytes),
        }
        timings.duckdbWorkerIpcReadMs = {
          status: 'unavailable',
          reason:
            '@duckdb/duckdb-wasm 1.32.0 exposes insertArrowFromIPCStream as a combined worker binding; internal IPC parse vs table insert cannot be separated',
        }
        timings.ipcReadProxyMsNote =
          'ipcReadProxyMs = main-thread apache-arrow tableFromIPC on the same IPC buffers; proxy only, not DuckDB-Wasm internal read'
        const result = makeResultEnvelope({
          experiment: 'T2',
          variant: item.variant,
          dataset: {
            ...fixtureMetaProtocol,
            targetChunkRows: item.targetRows,
            actualChunkRows: formalSamples[0]?.actualChunkRows ?? [],
            chunks: formalSamples[0]?.chunks ?? null,
          },
          environment: env,
          warmupRuns: args.warmup,
          formalRuns: args.runs,
          order: 'fixed variant order; warmup then formal; variants use same prebuilt per-batch Arrow tables',
          coldState:
            'DuckDB worker started once per dataset; table dropped/created per variant/run; IPC buffers built fresh per run; query result conversion not included',
          timings,
          memory: {
            baseline: sampleProcessMemory(),
            ...summarizeMemoryRuns(memoryRuns),
            materializationPeakBytes: {
              ...summarizeMemoryRuns(memoryRuns).peaks,
              note: 'process-wide peak during prep+insert per formal run; includes DuckDB worker RSS; not additive with worker heap',
            },
            retainedRelationBytes: {
              status: 'estimate',
              bytes: retainedBytes,
              mb: mb(retainedBytes),
              method:
                'sum of decoded column payload bytes retained in fixture.batches (typed arrays + validity + UTF8 bytes + mixed values payload); excludes JS object/heap overhead and sideRecords',
              note: 'separate from materializationPeakBytes; fixture is held across all variants in benchmark',
            },
          },
          correctness: {
            ...verification,
            referenceVariant: referenceVariant ?? item.variant,
            transactionAtomicity: item.transaction
              ? 'success-path transaction; failure rollback covered in downstream-t2-transaction-semantics.json'
              : 'no explicit transaction (current production behavior); partial-insert failure risk measured separately',
            allCorrectnessPassed: verification.allPassed,
          },
          extra: {
            rawSamples: formalSamples,
            warmupSamples,
            input: {
              strategy: item.targetRows === null ? 'per-batch IPC (2048)' : 'groupExistingTables multi-RecordBatch Table + tableToIPC',
              targetChunkRows: item.targetRows,
              ipcCalls: formalSamples[0]?.ipcCalls ?? null,
              tableNameMode: item.tableMode,
              transaction: item.transaction,
              dropTable: item.drop,
            },
            notes: {
              duckdb: {
                version: duck.version,
                wasmPath: duck.wasmPath,
                instantiateMs: round(duck.instantiateMs),
                openMs: round(duck.openMs),
              },
              ipcTransfer:
                'insertArrowFromIPCStream transfers ipc.buffer to worker; buffers are fresh per run (no reuse after transfer)',
            },
          },
        })
        await writeResult(result, `downstream-t2-${dataset}-${item.variant}.json`, outDir)
        results.push(result)
        log(
          `T2 ${dataset}/${item.variant}: insert p50=${timings.insertMs.p50}ms totalInsert p50=${timings.totalInsertMs.p50}ms prepare(ipc)=${timings.ipcEncodeMs.p50}ms`,
        )
      }
      const semantics = await runTransactionSemantics({ prod, args, duck, fixture, fixtureMetaProtocol, env, outDir, log })
      results.push(semantics)
      const typeSemantics = await runTypeSemantics({ prod, args, env, outDir, log })
      results.push(typeSemantics)
    } finally {
      await closeDuckDb(duck)
      if (typeof global.gc === 'function') global.gc()
    }
  }
  return results
}

async function runTransactionSemantics({ prod, args, duck, fixture, fixtureMetaProtocol, env, outDir, log }) {
  const fixtureA = fixture
  const fixtureB = buildFixture(prod, {
    dataset: fixture.dataset,
    rows: Math.max(2, Math.floor(fixture.rows / 2)),
    cols: fixture.cols,
    batchRows: Math.min(fixture.batchRows, 111),
  })
  const ipcA = fixtureA.batches.map(
    (batch) =>
      arrow.tableToIPC(
        prod.columnarBatchToArrowTable(batch, { columns: fixtureA.schema }).table,
        'stream',
      ),
  )
  const ipcB = fixtureB.batches.map(
    (batch) =>
      arrow.tableToIPC(
        prod.columnarBatchToArrowTable(batch, { columns: fixtureB.schema }).table,
        'stream',
      ),
  )
  const badIpc = () => new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 2, 3, 4])
  const semantics = {
    rollbackOnFailure: null,
    oldTableAvailability: null,
    successfulAtomicReplace: null,
    partialWithoutTransaction: null,
    duplicateTableName: null,
    concurrentRegistration: null,
    workerTimeoutRecovery: null,
    directArrowSourceProbe: null,
    sortingStability: {
      status: 'not-applicable',
      reason: 'T2 transaction semantics validates atomicity/visibility, not ORDER BY sorting',
    },
    allPassed: true,
  }
  const fail = (message) => {
    semantics.allPassed = false
    if (!semantics.firstFailure) semantics.firstFailure = message
  }

  // 1) 中途失败 + 回滚 + 旧表恢复 + 同一连接失败后的状态探针（独立 engine，避免污染后续用例）
  {
    const d = await openDuckDb()
    try {
      await d.conn.query('DROP TABLE IF EXISTS atomic_swap')
      await d.conn.query("CREATE TABLE atomic_swap AS SELECT 1 AS old_id, 'old' AS marker")
      const beforeOld = await queryJsonRows(d.conn, 'SELECT * FROM atomic_swap')
      const good = cloneIpcs(ipcA.slice(0, Math.min(2, ipcA.length)))
      let rollbackError = null
      let rollbackMs = null
      try {
        await d.conn.query('BEGIN TRANSACTION')
        await d.conn.query('DROP TABLE IF EXISTS atomic_swap')
        let created = false
        for (const ipc of good) {
          await d.conn.insertArrowFromIPCStream(ipc, { name: 'atomic_swap', create: !created })
          created = true
        }
        await d.conn.insertArrowFromIPCStream(badIpc(), { name: 'atomic_swap', create: false })
        await d.conn.query('COMMIT')
      } catch (error) {
        rollbackError = error
        const t = now()
        try {
          await d.conn.query('ROLLBACK')
          rollbackMs = round(now() - t)
        } catch (rollbackFailure) {
          fail(`rollback failed: ${describeError(rollbackFailure).message}`)
        }
      }
      const afterOld = await queryJsonRows(d.conn, 'SELECT * FROM atomic_swap')
      const readableAfterRollback = (await queryJsonRows(d.conn, 'SELECT 5 AS n'))[0]?.n
      // 探针：失败后的同一连接是否还能 continueArrow insert（DuckDB-Wasm 1.32.0 的
      // _setThrew 异常路径可能污染当前连接事务状态；这决定生产失败恢复策略）。
      const probeIpc = cloneIpcs(ipcA.slice(0, 1))[0]
      let probeError = null
      try {
        await d.conn.insertArrowFromIPCStream(probeIpc, {
          name: 'probe_after_rollback',
          create: true,
        })
      } catch (error) {
        probeError = error
      }
      const connectionWritableAfterRollback = probeError === null
      semantics.rollbackOnFailure = {
        passed:
          rollbackError !== null &&
          canonical(beforeOld) === canonical(afterOld) &&
          Number(readableAfterRollback) === 5,
        errorObserved: rollbackError ? describeError(rollbackError) : null,
        oldRowsBefore: beforeOld.length,
        oldRowsAfterRollback: afterOld.length,
        oldTableRestored: canonical(beforeOld) === canonical(afterOld),
        rollbackMs,
        engineAliveAfterRollback: Number(readableAfterRollback) === 5,
        connectionWritableAfterRollback,
        probeError: probeError ? describeError(probeError) : null,
        requiresWorkerRebuildAfterInsertFailure: !connectionWritableAfterRollback,
        recoveryNote:
          'rollback restores old table; if same connection cannot insert again, production must tear down/rebuild DuckDB worker (fail closed) rather than reuse transaction state',
      }
      if (!semantics.rollbackOnFailure.passed) fail('rollbackOnFailure')
    } catch (error) {
      fail(`rollbackOnFailure unexpected: ${describeError(error).message}`)
    } finally {
      await closeDuckDb(d)
    }
  }

  // 2) 成功事务替换（干净连接）
  {
    let replaceRows = null
    let replaceError = null
    try {
      await duck.conn.query('BEGIN TRANSACTION')
      await duck.conn.query('DROP TABLE IF EXISTS atomic_replace')
      const fresh = cloneIpcs(ipcA)
      let created = false
      for (const ipc of fresh) {
        await duck.conn.insertArrowFromIPCStream(ipc, { name: 'atomic_replace', create: !created })
        created = true
      }
      await duck.conn.query('COMMIT')
      replaceRows = Number(
        (await queryJsonRows(duck.conn, 'SELECT COUNT(*) AS n FROM atomic_replace'))[0]?.n,
      )
    } catch (error) {
      replaceError = error
      fail(`successfulAtomicReplace: ${describeError(error).message}`)
      try {
        await duck.conn.query('ROLLBACK')
      } catch {
        /* ignore */
      }
    }
    semantics.successfulAtomicReplace = {
      passed: replaceRows === fixtureA.rows && replaceError === null,
      expectedRows: fixtureA.rows,
      actualRows: replaceRows,
      error: replaceError ? describeError(replaceError) : null,
    }
    if (!semantics.successfulAtomicReplace.passed) fail('successfulAtomicReplace')
  }

  // 3) 旧表在事务进行中/回滚后的可见性
  let duringTx = null
  try {
    await duck.conn.query('DROP TABLE IF EXISTS visibility')
    await duck.conn.query("CREATE TABLE visibility AS SELECT 1 AS old_id, 'old' AS marker")
    await duck.conn.query('BEGIN TRANSACTION')
    await duck.conn.query('DROP TABLE IF EXISTS visibility')
    const conn2 = await duck.db.connect()
    try {
      const visible = await queryJsonRows(conn2, 'SELECT * FROM visibility')
      duringTx = { querySucceeded: true, rows: visible.length }
    } catch (error) {
      duringTx = { querySucceeded: false, error: describeError(error) }
    } finally {
      await conn2.close().catch(() => undefined)
    }
    await duck.conn.query('ROLLBACK')
  } catch (error) {
    duringTx = { setupError: describeError(error) }
    try {
      await duck.conn.query('ROLLBACK')
    } catch {
      /* ignore */
    }
    fail(`oldTableAvailability: ${describeError(error).message}`)
  }
  const visibleAfterRollback = await queryJsonRows(duck.conn, 'SELECT * FROM visibility')
  semantics.oldTableAvailability = {
    passed: visibleAfterRollback.length === 1 && Number(visibleAfterRollback[0].old_id) === 1,
    duringTransaction: duringTx,
    afterRollbackRows: visibleAfterRollback.length,
    note: 'same in-memory DuckDB database; during uncommitted transaction second connection sees previous snapshot; rollback restores old table',
  }
  if (!semantics.oldTableAvailability.passed) fail('oldTableAvailability')

  // 4) 无事务时中途失败留下部分数据（独立 engine，避免污染主连接）
  {
    const d = await openDuckDb()
    try {
      await d.conn.query('DROP TABLE IF EXISTS partial_table')
      const goodCount = Math.min(2, ipcA.length)
      const fresh = cloneIpcs(ipcA.slice(0, goodCount))
      let partialError = null
      try {
        let created = false
        for (const ipc of fresh) {
          await d.conn.insertArrowFromIPCStream(ipc, { name: 'partial_table', create: !created })
          created = true
        }
        await d.conn.insertArrowFromIPCStream(badIpc(), { name: 'partial_table', create: false })
      } catch (error) {
        partialError = error
      }
      // 失败后的同一连接可能已被 DuckDB-Wasm 异常路径污染；用新连接读取同一 DB 验证部分数据可见。
      let sameConnectionQueryError = null
      let partialRows = null
      try {
        partialRows = Number(
          (await queryJsonRows(d.conn, 'SELECT COUNT(*) AS n FROM partial_table'))[0]?.n,
        )
      } catch (error) {
        sameConnectionQueryError = error
      }
      const inspectConn = await d.db.connect()
      try {
        if (partialRows === null) {
          partialRows = Number(
            (await queryJsonRows(inspectConn, 'SELECT COUNT(*) AS n FROM partial_table'))[0]?.n,
          )
        }
        let writeAfterFailureError = null
        try {
          await inspectConn.insertArrowFromIPCStream(cloneIpcs(ipcA.slice(0, 1))[0], {
            name: 'partial_probe_after_failure',
            create: true,
          })
        } catch (error) {
          writeAfterFailureError = error
        }
        const expectedPartial = fixtureA.batches
          .slice(0, goodCount)
          .reduce((sum, batch) => sum + batch.rowCount, 0)
        semantics.partialWithoutTransaction = {
          passed: partialRows === expectedPartial,
          atomicityRiskObserved: partialRows > 0,
          expectedPartialRows: expectedPartial,
          actualPartialRows: partialRows,
          errorObserved: partialError ? describeError(partialError) : null,
          sameConnectionQueryError: sameConnectionQueryError
            ? describeError(sameConnectionQueryError)
            : null,
          connectionWritableAfterInsertFailure: writeAfterFailureError === null,
          writeAfterFailureError: writeAfterFailureError
            ? describeError(writeAfterFailureError)
            : null,
          note: 'current production path has no explicit transaction; failure leaves partial table visible and may poison the same connection; new connection can read partial table',
        }
        if (!semantics.partialWithoutTransaction.passed) fail('partialWithoutTransaction')
      } finally {
        await inspectConn.close().catch(() => undefined)
      }
    } catch (error) {
      fail(`partialWithoutTransaction unexpected: ${describeError(error).message}`)
    } finally {
      await closeDuckDb(d)
    }
  }

  // 5) 同名表重复注册（事务替换，不追加）
  let dupRowsA = null
  let dupRowsB = null
  try {
    await duck.conn.query('BEGIN TRANSACTION')
    await duck.conn.query('DROP TABLE IF EXISTS duplicate_table')
    let created = false
    for (const ipc of cloneIpcs(ipcA)) {
      await duck.conn.insertArrowFromIPCStream(ipc, { name: 'duplicate_table', create: !created })
      created = true
    }
    await duck.conn.query('COMMIT')
    dupRowsA = Number(
      (await queryJsonRows(duck.conn, 'SELECT COUNT(*) AS n FROM duplicate_table'))[0]?.n,
    )
    await duck.conn.query('BEGIN TRANSACTION')
    await duck.conn.query('DROP TABLE IF EXISTS duplicate_table')
    created = false
    for (const ipc of cloneIpcs(ipcB)) {
      await duck.conn.insertArrowFromIPCStream(ipc, { name: 'duplicate_table', create: !created })
      created = true
    }
    await duck.conn.query('COMMIT')
    dupRowsB = Number(
      (await queryJsonRows(duck.conn, 'SELECT COUNT(*) AS n FROM duplicate_table'))[0]?.n,
    )
  } catch (error) {
    fail(`duplicateTableName: ${describeError(error).message}`)
    try {
      await duck.conn.query('ROLLBACK')
    } catch {
      /* ignore */
    }
  }
  semantics.duplicateTableName = {
    passed: dupRowsA === fixtureA.rows && dupRowsB === fixtureB.rows,
    firstRows: dupRowsA,
    expectedFirstRows: fixtureA.rows,
    secondRows: dupRowsB,
    expectedSecondRows: fixtureB.rows,
    note: 'transactional drop+recreate replaces table; second registration does not append to first',
  }
  if (!semantics.duplicateTableName.passed) fail('duplicateTableName')

  // 6) 并发注册：naive 显式事务 vs JS 串行化；不同表名并发
  let naive = null
  {
    const d = await openDuckDb()
    try {
      naive = await tryConcurrentRegistration({
        duck: d,
        tableName: 'concurrent_naive',
        ipcSets: [cloneIpcs(ipcA), cloneIpcs(ipcB)],
        serialize: false,
      })
    } catch (error) {
      naive = { error: describeError(error) }
    } finally {
      await closeDuckDb(d)
    }
  }
  let serialized = null
  let differentNames = null
  {
    const d = await openDuckDb()
    try {
      serialized = await tryConcurrentRegistration({
        duck: d,
        tableName: 'concurrent_serialized',
        ipcSets: [cloneIpcs(ipcA), cloneIpcs(ipcB)],
        serialize: true,
      })
      differentNames = await tryConcurrentDifferentNames({
        duck: d,
        ipcSets: [cloneIpcs(ipcA), cloneIpcs(ipcB)],
      })
    } catch (error) {
      fail(`concurrentRegistration error: ${describeError(error).message}`)
    } finally {
      await closeDuckDb(d)
    }
  }
  semantics.concurrentRegistration = {
    passed:
      serialized?.settled?.every((item) => item.status === 'fulfilled') &&
      differentNames?.passed === true,
    naiveConcurrentSameName: naive,
    serializedConcurrentSameName: serialized,
    concurrentDifferentNames: differentNames,
    note: 'single DuckDB worker/connection; naive explicit transactions can interleave BEGIN; production needs serialization or staging/atomic swap',
  }
  if (!semantics.concurrentRegistration.passed) fail('concurrentRegistration')

  // 7) worker timeout/crash recovery：内存事务状态随 worker 丢失，需要重建引擎
  {
    const duck2 = await openDuckDb()
    let timeoutRecovery = null
    try {
      await duck2.conn.query('DROP TABLE IF EXISTS timeout_table')
      await duck2.conn.query('BEGIN TRANSACTION')
      const fresh = cloneIpcs(ipcA.slice(0, 1))
      await duck2.conn.insertArrowFromIPCStream(fresh[0], {
        name: 'timeout_table',
        create: true,
      })
      await duck2.adapter.terminate().catch(() => undefined)
      const recovered = await openDuckDb()
      try {
        const health = await queryJsonRows(recovered.conn, 'SELECT 42 AS n')
        let tableExists = true
        try {
          await queryJsonRows(recovered.conn, 'SELECT COUNT(*) AS n FROM timeout_table')
        } catch {
          tableExists = false
        }
        timeoutRecovery = {
          passed: Number(health[0]?.n) === 42 && tableExists === false,
          newEngineHealthy: Number(health[0]?.n) === 42,
          uncommittedTablePresentAfterRestart: tableExists,
          transactionStateRecovered: false,
          inMemoryDatabaseLost: true,
          requiresEngineRebuild: true,
        }
        if (!timeoutRecovery.passed) fail('workerTimeoutRecovery')
      } finally {
        await closeDuckDb(recovered)
      }
    } catch (error) {
      fail(`workerTimeoutRecovery: ${describeError(error).message}`)
    } finally {
      await closeDuckDb(duck2)
    }
    semantics.workerTimeoutRecovery = timeoutRecovery
  }

  // 8) 直接注册 Arrow 数据源可行性探针（独立 engine，避免失败路径污染主连接）
  const directProbe = {
    insertArrowTableAvailable: typeof duck.conn.insertArrowTable === 'function',
    insertArrowTableUsesIPC: true,
    insertArrowTableSourceNote:
      '@duckdb/duckdb-wasm 1.32.0 AsyncDuckDBConnection.insertArrowTable internally calls tableToIPC then insertArrowFromIPCStream; it is not a no-IPC path',
    registerFileBufferAvailable: typeof duck.db.registerFileBuffer === 'function',
    registerFileTextAvailable: typeof duck.db.registerFileText === 'function',
    readArrowSQLProbe: null,
  }
  {
    const probeDuck = await openDuckDb()
    try {
      const built = prod.columnarBatchToArrowTable(fixtureA.batches[0], {
        columns: fixtureA.schema,
      })
      await probeDuck.conn.insertArrowTable(built.table, { name: 'probe_insert_table', create: true })
      const rows = await queryJsonRows(probeDuck.conn, 'SELECT COUNT(*) AS n FROM probe_insert_table')
      directProbe.insertArrowTableRows = normalizeValue(rows[0]?.n)
      directProbe.insertArrowTableWorks =
        Number(rows[0]?.n) === fixtureA.batches[0].rowCount
    } catch (error) {
      directProbe.insertArrowTableError = describeError(error)
      directProbe.insertArrowTableWorks = false
      directProbe.conclusion =
        'insertArrowTable is not a usable no-IPC bypass in this harness (bundled Arrow table/IPC path can hit DuckDB-Wasm exception path); direct register probe also unsupported'
    } finally {
      await closeDuckDb(probeDuck)
    }
  }
  {
    const probeDuck = await openDuckDb()
    try {
      const ipc = cloneIpcs(ipcA.slice(0, 1))[0]
      await probeDuck.db.registerFileBuffer('probe_arrow.ipc', ipc)
      try {
        const rows = await queryJsonRows(
          probeDuck.conn,
          "SELECT COUNT(*) AS n FROM read_arrow('probe_arrow.ipc')",
        )
        directProbe.readArrowSQLProbe = { supported: true, rows: normalizeValue(rows[0]?.n) }
      } catch (error) {
        directProbe.readArrowSQLProbe = {
          supported: false,
          error: describeError(error),
          conclusion:
            'DuckDB-Wasm 1.32.0 MVP bundle does not support read_arrow(registered IPC buffer) as a direct table source',
        }
      }
      await probeDuck.db.dropFile('probe_arrow.ipc').catch(() => undefined)
    } catch (error) {
      directProbe.readArrowSQLProbe = { supported: false, error: describeError(error) }
    } finally {
      await closeDuckDb(probeDuck)
    }
  }
  semantics.directArrowSourceProbe = directProbe

  const result = makeResultEnvelope({
    experiment: 'T2.transactionSemantics',
    variant: 'transaction-semantics',
    dataset: fixtureMetaProtocol,
    environment: env,
    warmupRuns: 0,
    formalRuns: 1,
    order: 'fixed semantic checks',
    coldState: 'small deterministic fixtures; isolated engines for failure cases',
    timings: {
      rollbackMs: semantics.rollbackOnFailure?.rollbackMs ?? { status: 'unavailable' },
      note: 'transaction semantics result; timing experiment is in downstream-t2-*.json variants',
    },
    memory: { status: 'not-sampled-for-semantic-checks' },
    correctness: semantics,
    extra: {
      fixtureA: fixtureMeta(fixtureA, { seed: args.seed }),
      fixtureB: fixtureMeta(fixtureB, { seed: args.seed }),
    },
  })
  await writeResult(result, 'downstream-t2-transaction-semantics.json', outDir)
  log(`T2 transaction semantics: allPassed=${semantics.allPassed}`)
  return result
}

async function registerWithTransaction(duck, tableName, ipcs) {
  await duck.conn.query('BEGIN TRANSACTION')
  try {
    await duck.conn.query(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`)
    let created = false
    for (const ipc of ipcs) {
      await duck.conn.insertArrowFromIPCStream(ipc, { name: tableName, create: !created })
      created = true
    }
    await duck.conn.query('COMMIT')
  } catch (error) {
    await duck.conn.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}

async function tryConcurrentRegistration({ duck, tableName, ipcSets, serialize }) {
  const runOne = async (ipcs) => {
    await registerWithTransaction(duck, tableName, ipcs)
    const rows = await queryJsonRows(duck.conn, `SELECT COUNT(*) AS n FROM ${quoteIdent(tableName)}`)
    return Number(rows[0]?.n ?? -1)
  }
  let tasks
  if (serialize) {
    let chain = Promise.resolve()
    tasks = ipcSets.map((ipcs) => {
      const next = chain.then(() => runOne(ipcs))
      chain = next.catch(() => undefined)
      return next
    })
  } else {
    tasks = ipcSets.map((ipcs) => runOne(ipcs))
  }
  const settledRaw = await Promise.allSettled(tasks)
  let finalRows = null
  try {
    finalRows = Number(
      (await queryJsonRows(duck.conn, `SELECT COUNT(*) AS n FROM ${quoteIdent(tableName)}`))[0]?.n,
    )
  } catch {
    finalRows = null
  }
  return {
    serialize,
    settled: settledRaw.map((item) => ({
      status: item.status,
      value: item.status === 'fulfilled' ? item.value : undefined,
      error: item.status === 'rejected' ? describeError(item.reason) : undefined,
    })),
    finalTableRows: finalRows,
  }
}

async function tryConcurrentDifferentNames({ duck, ipcSets }) {
  const runOne = async (tableName, ipcs) => {
    await duck.conn.query(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`)
    let created = false
    for (const ipc of ipcs) {
      await duck.conn.insertArrowFromIPCStream(ipc, { name: tableName, create: !created })
      created = true
    }
    const rows = await queryJsonRows(duck.conn, `SELECT COUNT(*) AS n FROM ${quoteIdent(tableName)}`)
    return Number(rows[0]?.n ?? -1)
  }
  const settled = await Promise.allSettled([
    runOne('concurrent_a', ipcSets[0]),
    runOne('concurrent_b', ipcSets[1]),
  ])
  let rowsA = null
  let rowsB = null
  try {
    rowsA = Number((await queryJsonRows(duck.conn, 'SELECT COUNT(*) AS n FROM concurrent_a'))[0]?.n)
    rowsB = Number((await queryJsonRows(duck.conn, 'SELECT COUNT(*) AS n FROM concurrent_b'))[0]?.n)
  } catch {
    /* ignore */
  }
  await duck.conn.query('DROP TABLE IF EXISTS concurrent_a').catch(() => undefined)
  await duck.conn.query('DROP TABLE IF EXISTS concurrent_b').catch(() => undefined)
  return {
    passed: settled.every((item) => item.status === 'fulfilled') && rowsA !== null && rowsB !== null,
    settled: settled.map((item) => ({
      status: item.status,
      value: item.status === 'fulfilled' ? item.value : undefined,
      error: item.status === 'rejected' ? describeError(item.reason) : undefined,
    })),
    rowsA,
    rowsB,
  }
}

function stableStringify(value) {
  if (value === null || value === undefined) return JSON.stringify(value ?? null)
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function normalizeRowToJson(row) {
  const out = {}
  for (const [key, value] of Object.entries(row)) out[key] = normalizeValue(value)
  return out
}

async function runTypeSemantics({ prod, args, env, outDir, log }) {
  const fixture = buildFixture(prod, {
    dataset: 'types',
    rows: 500,
    cols: 20,
    batchRows: 250,
  })
  const tables = fixture.batches.map(
    (batch) => prod.columnarBatchToArrowTable(batch, { columns: fixture.schema }).table,
  )
  const ipcs = tables.map((table) => arrow.tableToIPC(table, 'stream'))
  const expectedRows = tables.flatMap((table) =>
    table.toArray().map((row) => normalizeRowToJson(row.toJSON())),
  )
  const expectedSorted = expectedRows.map(stableStringify).sort()
  const nullEmptyExpected = {}
  for (let i = 0; i < fixture.schema.length; i += 1) {
    const name = `c${i}`
    const values = expectedRows.map((row) => row[name])
    nullEmptyExpected[name] = {
      nulls: values.filter((value) => value === null).length,
      emptyStrings: values.filter((value) => value === '').length,
      kind: fixture.schema[i].type,
    }
  }
  const int64Expected = {}
  for (let i = 0; i < fixture.schema.length; i += 1) {
    if (fixture.schema[i].type !== 'int64') continue
    const name = `c${i}`
    const values = expectedRows.map((row) => row[name]).filter((value) => value !== null)
    const bigints = values.map((value) => BigInt(value))
    int64Expected[name] = {
      min: bigints.reduce((a, b) => (a < b ? a : b)).toString(),
      max: bigints.reduce((a, b) => (a > b ? a : b)).toString(),
      distinct: new Set(values.map((value) => String(value))).size,
    }
  }
  const duck = await openDuckDb()
  const resultDetail = {
    schemaCheck: null,
    rowSetParity: false,
    nullEmptyParity: false,
    emptyStringVsNull: false,
    int64Parity: false,
    mixedParity: false,
    temporalProbe: null,
    rowCount: fixture.rows,
    allPassed: false,
    firstMismatch: null,
  }
  try {
    let created = false
    for (const ipc of cloneIpcs(ipcs)) {
      await duck.conn.insertArrowFromIPCStream(ipc, { name: 'type_semantics', create: !created })
      created = true
    }
    const description = await describeTable(duck.conn, 'type_semantics')
    const expectedNames = fixture.schema.map((column) => column.name)
    const schemaCheck = {
      columnCount: description.length,
      namesMatch:
        description.length === expectedNames.length &&
        description.every((column, index) => column.name === expectedNames[index]),
      columns: description,
      arrowSchema: tables[0].schema.fields.map((field) => ({
        name: field.name,
        type: field.type.toString(),
      })),
    }
    resultDetail.schemaCheck = schemaCheck
    const actualRows = (await queryJsonRows(duck.conn, 'SELECT * FROM "type_semantics"')).map(
      normalizeRowToJson,
    )
    const actualSorted = actualRows.map(stableStringify).sort()
    resultDetail.rowCountActual = actualRows.length
    resultDetail.rowSetParity =
      actualSorted.length === expectedSorted.length &&
      actualSorted.every((value, index) => value === expectedSorted[index])
    if (!resultDetail.rowSetParity) {
      resultDetail.firstMismatch = 'row set/value mismatch'
      const expectedSet = new Set(expectedSorted)
      const actualSet = new Set(actualSorted)
      resultDetail.missingSample = expectedSorted.find((value) => !actualSet.has(value)) ?? null
      resultDetail.extraSample = actualSorted.find((value) => !expectedSet.has(value)) ?? null
    }
    // null/empty/Int64/mixed 逐列统计校验
    const nullEmptyParity = {}
    let nullEmptyOk = true
    for (let i = 0; i < fixture.schema.length; i += 1) {
      const name = `c${i}`
      const actualValues = actualRows.map((row) => row[name])
      const expected = nullEmptyExpected[name]
      const actualNulls = actualValues.filter((value) => value === null).length
      const actualEmpty = actualValues.filter((value) => value === '').length
      const ok = actualNulls === expected.nulls && actualEmpty === expected.emptyStrings
      if (!ok) nullEmptyOk = false
      if (expected.kind === 'null' || expected.kind === 'utf8' || expected.kind === 'mixed') {
        nullEmptyParity[name] = {
          kind: expected.kind,
          expectedNulls: expected.nulls,
          actualNulls,
          expectedEmpty: expected.emptyStrings,
          actualEmpty,
          ok,
        }
      }
    }
    resultDetail.nullEmptyParity = nullEmptyOk
    resultDetail.emptyStringVsNull = nullEmptyOk
    resultDetail.nullEmptyByColumn = nullEmptyParity
    let int64Ok = true
    const int64Actual = {}
    for (const [name, expected] of Object.entries(int64Expected)) {
      const values = actualRows
        .map((row) => row[name])
        .filter((value) => value !== null)
        .map((value) => BigInt(value))
      const min = values.reduce((a, b) => (a < b ? a : b)).toString()
      const max = values.reduce((a, b) => (a > b ? a : b)).toString()
      const ok = min === expected.min && max === expected.max
      if (!ok) int64Ok = false
      int64Actual[name] = { expected, actual: { min, max }, ok }
    }
    resultDetail.int64Parity = int64Ok
    resultDetail.int64ByColumn = int64Actual
    resultDetail.mixedParity = resultDetail.rowSetParity
    resultDetail.mixedColumns = fixture.schema
      .map((column, index) => ({ column, ordinal: index }))
      .filter((item) => item.column.type === 'mixed')
      .map((item) => ({
        ordinal: item.ordinal,
        arrowType: tables[0].schema.fields[item.ordinal].type.toString(),
        checkedAgainstBaseline: resultDetail.rowSetParity,
      }))

    // Temporal type probe: Arrow TimestampMillisecond + DateDay -> DuckDB.
    try {
      const tsVector = arrow.vectorFromArray(
        [new Date('2024-01-02T03:04:05.000Z'), null],
        new arrow.TimestampMillisecond(),
      )
      const dateData = arrow.makeData({
        type: new arrow.DateDay(),
        data: new Int32Array([19724, 0]),
        nullBitmap: new Uint8Array([0b01]),
        length: 2,
        nullCount: 1,
      })
      const dateVector = new arrow.Vector([dateData])
      const temporalTable = new arrow.Table({ ts: tsVector, dt: dateVector })
      const temporalIpc = arrow.tableToIPC(temporalTable, 'stream')
      await duck.conn.insertArrowFromIPCStream(temporalIpc, {
        name: 'type_temporal',
        create: true,
      })
      const temporalRows = await queryJsonRows(duck.conn, 'SELECT * FROM type_temporal')
      const first = temporalRows[0] ? normalizeRowToJson(temporalRows[0]) : null
      const second = temporalRows[1] ? normalizeRowToJson(temporalRows[1]) : null
      const expectedDateMs = Date.UTC(2024, 0, 2)
      const temporalPreserved =
        temporalRows.length === 2 &&
        first?.ts === Date.parse('2024-01-02T03:04:05.000Z') &&
        first?.dt === expectedDateMs &&
        second?.ts === null &&
        second?.dt === null
      resultDetail.temporalProbe = {
        supported: true,
        arrowTypes: temporalTable.schema.fields.map((field) => field.type.toString()),
        duckdbDescription: await describeTable(duck.conn, 'type_temporal'),
        expected: {
          tsMs: Date.parse('2024-01-02T03:04:05.000Z'),
          dateMs: expectedDateMs,
        },
        actualRows: temporalRows.map(normalizeRowToJson),
        preserved: temporalPreserved,
        note:
          'XRB1 Arrow adapter currently emits Null/Float64/Int64/Bool/Utf8/Utf8-mixed only; this probe validates DuckDB-Wasm Arrow temporal import separately',
      }
      if (!temporalPreserved) {
        resultDetail.firstMismatch = 'temporal probe value mismatch'
      }
    } catch (error) {
      resultDetail.temporalProbe = {
        supported: false,
        error: describeError(error),
      }
      if (!resultDetail.firstMismatch) resultDetail.firstMismatch = 'temporal probe failed'
    }
    resultDetail.allPassed =
      schemaCheck.namesMatch &&
      resultDetail.rowSetParity &&
      resultDetail.nullEmptyParity &&
      resultDetail.int64Parity &&
      resultDetail.mixedParity &&
      resultDetail.temporalProbe?.preserved === true
  } catch (error) {
    resultDetail.firstMismatch = describeError(error).message
    if (!resultDetail.temporalProbe) resultDetail.temporalProbe = { status: 'not-run' }
  } finally {
    await closeDuckDb(duck)
  }
  const result = makeResultEnvelope({
    experiment: 'T2.typeSemantics',
    variant: 'type-semantics',
    dataset: fixtureMetaForProtocol(fixture, fixtureMeta(fixture, { seed: args.seed })),
    environment: env,
    warmupRuns: 0,
    formalRuns: 1,
    order: 'single deterministic multi-batch insert',
    coldState: 'fresh DuckDB worker; 500x20 types fixture (float64/int64/bool/null/utf8/mixed)',
    timings: { status: 'not-applicable', reason: 'semantic verification run only' },
    memory: { status: 'not-sampled-for-semantic-checks' },
    correctness: resultDetail,
  })
  await writeResult(result, 'downstream-t2-type-semantics.json', outDir)
  log(`T2 type semantics: allPassed=${resultDetail.allPassed} firstMismatch=${resultDetail.firstMismatch ?? 'none'}`)
  return result
}
