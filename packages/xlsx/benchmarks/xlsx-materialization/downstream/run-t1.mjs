// T1: Arrow build / IPC encode / direct prototypes / table merge experiments.
import { performance } from 'node:perf_hooks'
import * as prototypes from './arrow-prototypes.mjs'
import { buildFixture, fixtureMeta } from './fixtures.mjs'
import { diffArrowTables, diffIpcStream } from './correctness.mjs'
import {
  chunkColumnarBatches,
  chunkRowsOf,
  environmentInfo,
  fixtureMetaForProtocol,
  makeResultEnvelope,
  round,
  summarizeValues,
  writeResult,
} from './common.mjs'
import { createMemorySampler } from './duckdb-bench.mjs'
import { sampleProcessMemory } from './common.mjs'

const now = () => performance.now()

function variantPlanForDataset(dataset) {
  if (dataset === 'numeric') {
    return [
      { variant: 'baseline', mode: 'baseline' },
      { variant: 'numericDirect', mode: 'numericDirect' },
    ]
  }
  if (dataset === 'strings') {
    return [
      { variant: 'baseline', mode: 'baseline' },
      { variant: 'utf8Direct', mode: 'utf8Direct' },
      { variant: 'utf8LargeDirect', mode: 'utf8LargeDirect' },
    ]
  }
  if (dataset === 'mixed') {
    return [
      { variant: 'baseline', mode: 'baseline' },
      { variant: 'numericDirect', mode: 'numericDirect' },
      { variant: 'utf8Direct', mode: 'utf8Direct' },
      { variant: 'directAll', mode: 'directAll' },
    ]
  }
  if (dataset === 'types') {
    return [
      { variant: 'baseline', mode: 'baseline' },
      { variant: 'numericDirect', mode: 'numericDirect' },
      { variant: 'utf8Direct', mode: 'utf8Direct' },
      { variant: 'directAll', mode: 'directAll' },
    ]
  }
  return [{ variant: 'baseline', mode: 'baseline' }]
}

function buildCandidate(prod, fixture, rawFrames, batchIndex, mode) {
  const batch = fixture.batches[batchIndex]
  if (mode === 'baseline') {
    return prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
  }
  return prototypes.buildPrototypeTable(prod, batch, {
    columns: fixture.schema,
    rawFrame: rawFrames[batchIndex],
    mode,
  })
}

function verifyVariant(prod, arrow, fixture, rawFrames, mode) {
  const allowLargeUtf8 = mode === 'utf8LargeDirect'
  const gate = {
    schemaEqual: true,
    rowCount: true,
    nullParity: true,
    numericParity: true,
    stringUtf8BytesParity: true,
    mixedSemantics: true,
    int64Precision: true,
    emptyStringVsNull: true,
    rowOrderPreserved: true,
    rowFilterParity: null,
    ipcRoundtripParity: true,
    batchesChecked: 0,
    ipcRoundtripBatchesChecked: 0,
    sortingStability: {
      status: 'not-applicable',
      reason: 'T1 Arrow materialization has no ORDER BY/sorting; input row order verified by rowOrderPreserved',
    },
    firstMismatch: null,
    allPassed: true,
  }
  const merge = (diff) => {
    for (const field of [
      'schemaEqual',
      'rowCountEqual',
      'nullParity',
      'numericParity',
      'stringUtf8BytesParity',
      'mixedSemantics',
      'int64Precision',
      'emptyStringVsNull',
      'rowOrderPreserved',
    ]) {
      const target =
        field === 'rowCountEqual'
          ? 'rowCount'
          : field
      if (diff[field] === false) gate[target] = false
    }
    if (!diff.equal && !gate.firstMismatch) gate.firstMismatch = diff.firstMismatch
    if (!diff.equal) {
      // LargeUtf8 的 schema 类型变化是预期差异；值/字节/空值等门禁仍按 diff 检查。
      if (!(allowLargeUtf8 && diff.typeChanges?.every((item) => item.expected))) gate.schemaEqual = false
    }
  }
  if (mode === 'baseline') {
    // 基线 reference 自身与 IPC roundtrip 做一次校验
    for (const index of [0, fixture.batches.length - 1]) {
      const batch = fixture.batches[index]
      const built = prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
      const ipc = arrow.tableToIPC(built.table, 'stream')
      const d = diffIpcStream(ipc, built.table)
      merge(d)
      gate.ipcRoundtripBatchesChecked += 1
    }
    gate.batchesChecked = fixture.batches.length
    gate.reference = 'self'
    gate.allPassed =
      gate.schemaEqual &&
      gate.rowCount &&
      gate.nullParity &&
      gate.numericParity &&
      gate.stringUtf8BytesParity &&
      gate.mixedSemantics &&
      gate.int64Precision &&
      gate.emptyStringVsNull &&
      gate.rowOrderPreserved &&
      gate.ipcRoundtripParity
    return { gate, bufferSharing: null }
  }
  for (let index = 0; index < fixture.batches.length; index += 1) {
    const base = prod.columnarBatchToArrowTable(fixture.batches[index], { columns: fixture.schema })
    const candidate = buildCandidate(prod, fixture, rawFrames, index, mode)
    const d = diffArrowTables(base.table, candidate.table, { allowLargeUtf8 })
    merge(d)
    gate.batchesChecked += 1
    if (index === 0 || index === fixture.batches.length - 1) {
      const ipc = arrow.tableToIPC(candidate.table, 'stream')
      const di = diffIpcStream(ipc, base.table, { allowLargeUtf8 })
      if (di.equal === false) gate.ipcRoundtripParity = false
      if (!di.equal && !gate.firstMismatch) gate.firstMismatch = di.firstMismatch
      gate.ipcRoundtripBatchesChecked += 1
    }
    if (!d.equal && !allowLargeUtf8) break
  }
  // rowFilter / excludedRows 正确性（首个 batch 排除若干行）
  const first = fixture.batches[0]
  const rowFilter = (row) => row !== 0 && row !== 1 && row % 17 !== 5
  const baseFiltered = prod.columnarBatchToArrowTable(first, {
    columns: fixture.schema,
    rowFilter,
  })
  const candidateFiltered = prototypes.buildPrototypeTable(prod, first, {
    columns: fixture.schema,
    rawFrame: rawFrames[0],
    mode,
    rowFilter,
  })
  const filteredDiff = diffArrowTables(baseFiltered.table, candidateFiltered.table, { allowLargeUtf8 })
  gate.rowFilterParity = filteredDiff.equal
  if (!filteredDiff.equal) {
    gate.allPassed = false
    if (!gate.firstMismatch) gate.firstMismatch = `rowFilter: ${filteredDiff.firstMismatch}`
  }
  if (mode === 'numericDirect' || mode === 'utf8Direct' || mode === 'directAll' || mode === 'utf8LargeDirect') {
    gate.allowLargeUtf8Expected = allowLargeUtf8
  }
  gate.allPassed =
    gate.schemaEqual &&
    gate.rowCount &&
    gate.nullParity &&
    gate.numericParity &&
    gate.stringUtf8BytesParity &&
    gate.mixedSemantics &&
    gate.int64Precision &&
    gate.emptyStringVsNull &&
    gate.rowOrderPreserved &&
    gate.ipcRoundtripParity &&
    gate.rowFilterParity === true
  // 首帧原型 buffer 共享检查（证明 Apache Arrow JS 是否真的共享底层 ArrayBuffer）。
  const firstCandidate = buildCandidate(prod, fixture, rawFrames, 0, mode)
  const bufferSharing = firstCandidate.meta?.bufferSharing ?? null
  return { gate, bufferSharing }
}

function runTimingPass(prod, arrow, fixture, rawFrames, mode) {
  let arrowBuildMs = 0
  let arrowIpcEncodeMs = 0
  let ipcBytes = 0
  for (let index = 0; index < fixture.batches.length; index += 1) {
    const batch = fixture.batches[index]
    const tBuild = now()
    const built =
      mode === 'baseline'
        ? prod.columnarBatchToArrowTable(batch, { columns: fixture.schema })
        : prototypes.buildPrototypeTable(prod, batch, {
            columns: fixture.schema,
            rawFrame: rawFrames[index],
            mode,
          })
    arrowBuildMs += now() - tBuild
    const tIpc = now()
    const ipc = arrow.tableToIPC(built.table, 'stream')
    arrowIpcEncodeMs += now() - tIpc
    ipcBytes += ipc.byteLength
  }
  return {
    arrowBuildMs,
    arrowIpcEncodeMs,
    arrowTotalMs: arrowBuildMs + arrowIpcEncodeMs,
    ipcBytes,
  }
}

function aggregateMemory(baseline, peaksList, extra = {}) {
  const peaks = {
    rssBytes: Math.max(...peaksList.map((item) => item.rssBytes ?? 0)),
    heapUsedBytes: Math.max(...peaksList.map((item) => item.heapUsedBytes ?? 0)),
    heapTotalBytes: Math.max(...peaksList.map((item) => item.heapTotalBytes ?? 0)),
    externalBytes: Math.max(...peaksList.map((item) => item.externalBytes ?? 0)),
    arrayBuffersBytes: Math.max(...peaksList.map((item) => item.arrayBuffersBytes ?? 0)),
  }
  return {
    baseline,
    peaks,
    perRunPeaks: peaksList,
    duckdbWorkerHeap: {
      status: 'not-applicable',
      reason: 'T1 Arrow build experiments do not start DuckDB worker',
    },
    ...extra,
  }
}

async function runTimingVariant({ prod, arrow, fixture, rawFrames, variant, mode, args, env, fixtureMetaProtocol, outDir, log }) {
  const { gate, bufferSharing } = verifyVariant(prod, arrow, fixture, rawFrames, mode)
  if (!gate.allPassed) {
    throw new Error(`T1 correctness gate failed for ${fixture.dataset}/${variant}: ${gate.firstMismatch}`)
  }
  const formalSamples = []
  const warmupSamples = []
  const memoryRuns = []
  const gc = typeof global.gc === 'function'
  if (gc) global.gc()
  const baselineMemory = sampleProcessMemory()
  for (let i = 0; i < args.warmup + args.runs; i += 1) {
    if (gc) global.gc()
    const sampler = createMemorySampler({ intervalMs: 5 })
    sampler.start()
    const sample = runTimingPass(prod, arrow, fixture, rawFrames, mode)
    const mem = await sampler.stop()
    if (i < args.warmup) {
      warmupSamples.push({ ...sample })
    } else {
      formalSamples.push({
        arrowBuildMs: round(sample.arrowBuildMs),
        arrowIpcEncodeMs: round(sample.arrowIpcEncodeMs),
        arrowTotalMs: round(sample.arrowTotalMs),
        ipcBytes: sample.ipcBytes,
      })
      memoryRuns.push(mem.peaks)
    }
    if (i === 0) log(`T1 ${fixture.dataset}/${variant} warmup sample ${JSON.stringify(sample)}`)
  }
  const timings = {
    arrowBuildMs: summarizeValues(formalSamples.map((s) => s.arrowBuildMs)),
    arrowIpcEncodeMs: summarizeValues(formalSamples.map((s) => s.arrowIpcEncodeMs)),
    arrowTotalMs: summarizeValues(formalSamples.map((s) => s.arrowTotalMs)),
    ipcBytes: {
      constant: formalSamples[0]?.ipcBytes ?? null,
      samples: formalSamples.map((s) => s.ipcBytes),
    },
    warmupSamples: warmupSamples.map((s) => ({
      arrowBuildMs: round(s.arrowBuildMs),
      arrowIpcEncodeMs: round(s.arrowIpcEncodeMs),
      arrowTotalMs: round(s.arrowTotalMs),
    })),
  }
  const result = makeResultEnvelope({
    experiment: 'T1',
    variant,
    dataset: fixtureMetaProtocol,
    environment: env,
    warmupRuns: args.warmup,
    formalRuns: args.runs,
    order: 'fixed variant order; warmup then formal; batches in fixture order',
    coldState:
      'in-process decoded ColumnarBatch/frame already resident; Arrow build + IPC encode measured; no decode/WASM time',
    timings,
    memory: aggregateMemory(baselineMemory, memoryRuns, {
      rawSampleCount: formalSamples.length,
    }),
    correctness: {
      ...gate,
      bufferSharing: bufferSharing
        ? {
            allNumericValuesShared: bufferSharing.allNumericValuesShared,
            allUtf8OffsetsShared: bufferSharing.allUtf8OffsetsShared,
            allUtf8DataShared: bufferSharing.allUtf8DataShared,
            directColumnCount: bufferSharing.directColumnCount,
            fallbackColumnCount: bufferSharing.fallbackColumnCount,
            columnsWithCopiedBuffers: bufferSharing.columnsWithCopiedBuffers,
            details: bufferSharing.details,
          }
        : null,
      ipcEncodingNote:
        'tableToIPC always allocates a new IPC buffer (full payload copy); shared flags refer only to Arrow Vector buffers before IPC encode',
    },
    extra: {
      rawSamples: formalSamples,
      rawDescriptorPrebuildMs: round(rawFrames.prebuildMs ?? 0),
      notes: {
        mode,
        rawBytesHeld: fixture.frameBytes,
        ipcEncodingCopiesPayload: true,
        referenceTimingScope:
          'arrowBuildMs = columnarBatchToArrowTable/prototype table construction; arrowIpcEncodeMs = arrow.tableToIPC(table,stream)',
      },
    },
  })
  await writeResult(result, `downstream-t1-${fixture.dataset}-${variant}.json`, outDir)
  return result
}

function verifyMergeCandidate(arrow, baselineFullTable, candidateIpcList, options = {}) {
  const parsedTables = candidateIpcList.map((ipc) => arrow.tableFromIPC(ipc))
  const schema = parsedTables[0]?.schema ?? baselineFullTable.schema
  const combined = new arrow.Table(
    schema,
    parsedTables.flatMap((table) => table.batches),
  )
  const diff = diffArrowTables(baselineFullTable, combined, options)
  return {
    schemaEqual: diff.schemaEqual,
    rowCount: diff.rowCountEqual,
    nullParity: diff.nullParity,
    numericParity: diff.numericParity,
    stringUtf8BytesParity: diff.stringUtf8BytesParity,
    mixedSemantics: diff.mixedSemantics,
    int64Precision: diff.int64Precision,
    emptyStringVsNull: diff.emptyStringVsNull,
    rowOrderPreserved: diff.rowOrderPreserved,
    sortingStability: {
      status: 'not-applicable',
      reason: 'Table merge experiment has no ORDER BY/sorting; row order verified against baseline',
    },
    firstMismatch: diff.firstMismatch,
    allPassed: diff.equal,
    chunksChecked: candidateIpcList.length,
  }
}

async function runMergeExperiments({ prod, arrow, fixture, args, env, fixtureMetaProtocol, outDir, log }) {
  const tPrebuild = now()
  const batchTables = fixture.batches.map(
    (batch) => prod.columnarBatchToArrowTable(batch, { columns: fixture.schema }).table,
  )
  const prebuildMs = now() - tPrebuild
  const groupedAll = prototypes.groupExistingTables(batchTables)
  const baselineFullTable = groupedAll.table
  const results = []
  const targets = args.chunkRows
  for (const targetRows of targets) {
    for (const strategy of ['existing', 'rebuild']) {
      const variant = `merge-${strategy}-${targetRows}`
      const makePass = () => {
        if (strategy === 'existing') {
          const chunks = chunkRowsOf(batchTables, targetRows)
          let groupMs = 0
          let ipcEncodeMs = 0
          let ipcBytes = 0
          for (const chunk of chunks) {
            const tGroup = now()
            const grouped = prototypes.groupExistingTables(chunk.tables)
            groupMs += now() - tGroup
            const tIpc = now()
            const ipc = arrow.tableToIPC(grouped.table, 'stream')
            ipcEncodeMs += now() - tIpc
            ipcBytes += ipc.byteLength
          }
          return {
            groupMs,
            ipcEncodeMs,
            totalMs: groupMs + ipcEncodeMs,
            ipcBytes,
            chunks: chunks.length,
            actualChunkRows: chunks.map((chunk) => chunk.rows),
          }
        }
        const chunks = chunkColumnarBatches(fixture.batches, targetRows)
        let mergeMs = 0
        let arrowBuildMs = 0
        let ipcEncodeMs = 0
        let ipcBytes = 0
        for (const chunk of chunks) {
          const tMerge = now()
          const merged = prototypes.mergeColumnarBatches(chunk.batches)
          mergeMs += now() - tMerge
          const tBuild = now()
          const built = prod.columnarBatchToArrowTable(merged, { columns: fixture.schema })
          arrowBuildMs += now() - tBuild
          const tIpc = now()
          const ipc = arrow.tableToIPC(built.table, 'stream')
          ipcEncodeMs += now() - tIpc
          ipcBytes += ipc.byteLength
        }
        return {
          mergeMs,
          arrowBuildMs,
          ipcEncodeMs,
          totalMs: mergeMs + arrowBuildMs + ipcEncodeMs,
          ipcBytes,
          chunks: chunks.length,
          actualChunkRows: chunks.map((chunk) => chunk.rows),
        }
      }
      // correctness gate on one constructed pass
      const gateIpc = []
      let sharedPayloadBuffers = null
      if (strategy === 'existing') {
        const chunks = chunkRowsOf(batchTables, targetRows)
        sharedPayloadBuffers = true
        for (const chunk of chunks) {
          const grouped = prototypes.groupExistingTables(chunk.tables)
          if (!grouped.sharedPayloadBuffers) sharedPayloadBuffers = false
          gateIpc.push(arrow.tableToIPC(grouped.table, 'stream'))
        }
      } else {
        const chunks = chunkColumnarBatches(fixture.batches, targetRows)
        for (const chunk of chunks) {
          const merged = prototypes.mergeColumnarBatches(chunk.batches)
          const built = prod.columnarBatchToArrowTable(merged, { columns: fixture.schema })
          gateIpc.push(arrow.tableToIPC(built.table, 'stream'))
        }
      }
      const correctness = verifyMergeCandidate(arrow, baselineFullTable, gateIpc)
      if (!correctness.allPassed) {
        throw new Error(`T1 merge correctness failed ${variant}: ${correctness.firstMismatch}`)
      }
      const formalSamples = []
      const warmupSamples = []
      const memoryRuns = []
      const gc = typeof global.gc === 'function'
      if (gc) global.gc()
      const baselineMemory = sampleProcessMemory()
      for (let i = 0; i < args.warmup + args.runs; i += 1) {
        if (gc) global.gc()
        const sampler = createMemorySampler({ intervalMs: 5 })
        sampler.start()
        const sample = makePass()
        const mem = await sampler.stop()
        if (i < args.warmup) {
          warmupSamples.push(sample)
        } else {
          formalSamples.push(sample)
          memoryRuns.push(mem.peaks)
        }
        if (i === 0) log(`T1 ${fixture.dataset}/${variant} warmup sample ${JSON.stringify(sample)}`)
      }
      const timingFields =
        strategy === 'existing'
          ? ['groupMs', 'ipcEncodeMs', 'totalMs']
          : ['mergeMs', 'arrowBuildMs', 'ipcEncodeMs', 'totalMs']
      const timings = {}
      for (const field of timingFields) {
        timings[field] = summarizeValues(formalSamples.map((sample) => sample[field]))
      }
      timings.ipcBytes = {
        constant: formalSamples[0]?.ipcBytes ?? null,
        samples: formalSamples.map((sample) => sample.ipcBytes),
      }
      if (strategy === 'existing') {
        timings.arrowBuildMs = {
          status: 'not-applicable',
          reason: 'mergeExisting reuses prebuilt Arrow RecordBatches/vectors; no Arrow rebuild',
        }
      } else {
        timings.ipcEncodeMsScope = 'tableToIPC per rebuilt chunk'
      }
      const result = makeResultEnvelope({
        experiment: 'T1.4',
        variant,
        dataset: {
          ...fixtureMetaProtocol,
          targetChunkRows: targetRows,
          actualChunkRows: formalSamples[0]?.actualChunkRows ?? [],
          chunks: formalSamples[0]?.chunks ?? null,
        },
        environment: env,
        warmupRuns: args.warmup,
        formalRuns: args.runs,
        order: 'fixed strategy/chunk-size order; warmup then formal',
        coldState:
          strategy === 'existing'
            ? 'prebuilt per-2048 batch Arrow tables resident; merge existing RecordBatches zero-copy + IPC encode'
            : 'decoded ColumnarBatches resident; merge into large ColumnarBatch + production Arrow build + IPC encode',
        timings,
        memory: aggregateMemory(baselineMemory, memoryRuns),
        correctness: {
          ...correctness,
          sharedPayloadBuffers:
            strategy === 'existing' ? sharedPayloadBuffers : false,
          tableConstructorCopiesPayload: strategy === 'existing' ? false : true,
          ipcEncodingNote: 'tableToIPC still copies payload into new IPC buffer per chunk',
        },
        extra: {
          rawSamples: formalSamples,
          warmupSamples: warmupSamples.map((sample) => {
            const out = {}
            for (const field of [...timingFields, 'ipcBytes', 'chunks', 'actualChunkRows']) out[field] = sample[field]
            return out
          }),
          prebuildBatchTablesMs: round(prebuildMs),
          baselineAllGroupsSharedPayloadBuffers: groupedAll.sharedPayloadBuffers,
          notes: {
            strategy,
            targetChunkRows: targetRows,
            actualChunkRows: formalSamples[0]?.actualChunkRows ?? [],
            xrb1FrameRowsUnchanged: fixture.batchRows,
            existingVsRebuild:
              'existing = group existing RecordBatches into a multi-RecordBatch Table (no vector copy); rebuild = merge decoded ColumnarBatches then production Arrow builder (copies)',
          },
        },
      })
      await writeResult(result, `downstream-t1-${fixture.dataset}-${variant}.json`, outDir)
      results.push(result)
    }
  }
  return results
}

export async function runT1({ prod, arrow, args, log = () => undefined, env = environmentInfo() }) {
  const datasets = args.datasets ?? ['numeric', 'mixed', 'strings', 'types']
  const outDir = args.outDir
  const results = []
  for (const dataset of datasets) {
    const fixture = buildFixture(prod, {
      dataset,
      rows: args.rows,
      cols: args.cols,
      batchRows: args.batchRows,
    })
    const meta = fixtureMetaForProtocol(fixture, fixtureMeta(fixture, { seed: args.seed }))
    log(
      `fixture ${dataset}: ${fixture.rows}x${fixture.cols} batches=${fixture.batches.length} frameBytes=${round(fixture.frameBytes / 1048576)}MB gen=${round(fixture.generationMs)}ms decode=${round(fixture.decodeMs)}ms`,
    )
    const tRawStart = now()
    const rawFrames = fixture.frames.map((frame) => prototypes.parseRawXrb1Frame(frame))
    rawFrames.prebuildMs = now() - tRawStart
    const plan = variantPlanForDataset(dataset)
    for (const item of plan) {
      const result = await runTimingVariant({
        prod,
        arrow,
        fixture,
        rawFrames,
        variant: item.variant,
        mode: item.mode,
        args,
        env,
        fixtureMetaProtocol: meta,
        outDir,
        log,
      })
      results.push(result)
      const t = result.timings
      log(
        `T1 ${dataset}/${item.variant}: build p50=${t.arrowBuildMs.p50}ms ipc p50=${t.arrowIpcEncodeMs.p50}ms total p50=${t.arrowTotalMs.p50}ms`,
      )
    }
    if ((args.mergeDatasets ?? ['numeric']).includes(dataset)) {
      const mergeResults = await runMergeExperiments({
        prod,
        arrow,
        fixture,
        args,
        env,
        fixtureMetaProtocol: meta,
        outDir,
        log,
      })
      results.push(...mergeResults)
    }
    // 释放当前 dataset 的大引用，防止多数据集累积内存影响后续 variant。
    rawFrames.length = 0
    fixture.frames.length = 0
    fixture.batches.length = 0
    if (typeof global.gc === 'function') global.gc()
  }
  return results
}
