#!/usr/bin/env node
// B0 verification: XRB1 Decoder copies validity bitmaps to an independent
// Uint8Array so decoded batches/Relations no longer retain the input frame
// ArrayBuffer through a validity subarray. Records nullable vs non-nullable
// frame-retention behavior using WeakRef(ArrayBuffer).
//
// Run: node --expose-gc .../verify-utf8-validity-retention.mjs

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { RESULTS_DIR, mb, round, sampleProcessMemory } from '../downstream/common.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const helper = await import(
  pathToFileURL(join(root, 'tests/helpers/xrb1-encoder.mjs')).href
)

const tempDir = await mkdtemp(join(root, '.tmp', 'b0-validity-'))
const bundlePath = join(tempDir, 'bundle.mjs')
try {
  const entry = [
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/xrb1.ts').replace(/\\/g, '/'))};`,
    `export * from ${JSON.stringify(join(root, 'src/engine/analysis/relation.ts').replace(/\\/g, '/'))};`,
  ].join('\n')
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: bundlePath,
    external: ['node:*'],
    logLevel: 'silent',
  })
  const mod = await import(pathToFileURL(bundlePath).href)

  async function forceGc(turns = 10) {
    for (let i = 0; i < turns; i += 1) {
      if (typeof global.gc === 'function') global.gc()
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 8))
    }
  }

  function makeFrame(columns) {
    const schema = columns.map((column, ordinal) => ({
      ordinal,
      sourceColumn: ordinal,
      name: column.name ?? `c${ordinal}`,
      type: column.type,
    }))
    const frame = helper.encodeXrb1Frame({ last: true, columns })
    const descriptor = {
      sheetId: 's',
      sheetName: 'S',
      range: { startRow: 0, endRow: Math.max(0, (columns[0]?.values?.length ?? 1) - 1), startColumn: 0, endColumn: columns.length - 1 },
      date1904: false,
      totalRows: columns[0]?.values?.length ?? 0,
      columns: schema,
    }
    return { frame, schema, descriptor }
  }

  function decodeAndBuild(values, type, name, buildRelationFlag) {
    const columns =
      type === 'utf8'
        ? [{ name: 'u', type: 'utf8', sourceColumn: 0, values }]
        : [{ name: 'f', type: 'float64', sourceColumn: 0, values }]
    const { frame, schema, descriptor } = makeFrame(columns)
    const frameBuffer = frame.buffer
    const weakFrameBuffer = new WeakRef(frameBuffer)
    const weakFrameView = new WeakRef(frame)
    const batch = mod.decodeXrb1Frame(frame, {
      descriptor: { columns: schema },
      rangeStartRow: 0,
      maxBytes: frame.byteLength,
    })
    const validity = batch.columns[0].validity
    const validitySharesFrameBuffer = validity ? validity.buffer === frameBuffer : null
    let relation = null
    if (buildRelationFlag) {
      relation = mod.buildRelation({
        name,
        ref: `file:///${name}.xlsx`,
        contentHash: '9'.repeat(64),
        descriptor,
        batches: [batch],
      })
    }
    return {
      batch,
      relation,
      weakFrameBuffer,
      weakFrameView,
      validitySharesFrameBuffer,
      hasValidity: Boolean(validity),
    }
  }

  async function checkColumn(label, values, type, buildRelationFlag) {
    const created = decodeAndBuild(values, type, label, buildRelationFlag)
    const weakFrameView = created.weakFrameView
    const weakFrameBuffer = created.weakFrameBuffer
    const validityShares = created.validitySharesFrameBuffer

    await forceGc()
    const viewReleasedWhilePayloadAlive = weakFrameView.deref() === undefined
    const bufferAliveWhilePayloadAlive = weakFrameBuffer.deref() !== undefined

    let bufferAliveWhileRelationAlive = null
    if (buildRelationFlag) {
      created.batch = null
      await forceGc()
      bufferAliveWhileRelationAlive = weakFrameBuffer.deref() !== undefined
      created.relation = null
    } else {
      created.batch = null
    }
    await forceGc()
    const bufferReleasedAfterPayloadDrop = weakFrameBuffer.deref() === undefined
    return {
      label,
      type,
      hasValidity: created.hasValidity,
      validitySharesFrameBuffer: validityShares,
      frameViewReleasedWhileDecodedAlive: viewReleasedWhilePayloadAlive,
      frameBufferAliveWhileDecodedAlive: bufferAliveWhilePayloadAlive,
      frameBufferAliveWhileRelationAlive: bufferAliveWhileRelationAlive,
      frameBufferReleasedAfterPayloadDrop: bufferReleasedAfterPayloadDrop,
    }
  }

  const results = []
  // UTF8 with null -> validity bitmap copied off the frame buffer.
  results.push(await checkColumn('utf8-with-null-batch', ['a', null, '', '中文😀'], 'utf8', false))
  results.push(await checkColumn('utf8-with-null-relation', ['a', null, '', '中文😀'], 'utf8', true))
  // UTF8 without null -> no validity; decoded strings are copies.
  results.push(await checkColumn('utf8-no-null-batch', ['a', 'b', '', '中文😀'], 'utf8', false))
  // Float64 with null -> validity bitmap copied off the frame buffer.
  results.push(await checkColumn('float64-with-null-batch', [1.5, null, 3.5, 4.5], 'float64', false))
  results.push(await checkColumn('float64-no-null-batch', [1.5, 2.5, 3.5, 4.5], 'float64', false))

  const byLabel = Object.fromEntries(results.map((item) => [item.label, item]))
  const checks = {
    nullableUtf8ValidityDetachedFromFrame: {
      expected: { validitySharesFrameBuffer: false, frameBufferAliveWhileDecodedAlive: false },
      observed: byLabel['utf8-with-null-batch'],
      passed:
        byLabel['utf8-with-null-batch'].validitySharesFrameBuffer === false &&
        byLabel['utf8-with-null-batch'].frameBufferAliveWhileDecodedAlive === false,
    },
    nullableUtf8RelationDoesNotRetainFrame: {
      expected: { frameBufferAliveWhileRelationAlive: false },
      observed: byLabel['utf8-with-null-relation'],
      passed: byLabel['utf8-with-null-relation'].frameBufferAliveWhileRelationAlive === false,
    },
    nullableUtf8FrameReleasedAfterRelationDrop: {
      expected: { frameBufferReleasedAfterPayloadDrop: true },
      observed: byLabel['utf8-with-null-relation'],
      passed: byLabel['utf8-with-null-relation'].frameBufferReleasedAfterPayloadDrop === true,
    },
    nonNullableUtf8DoesNotHoldFrameBuffer: {
      expected: { validitySharesFrameBuffer: null, frameBufferAliveWhileDecodedAlive: false },
      observed: byLabel['utf8-no-null-batch'],
      passed:
        byLabel['utf8-no-null-batch'].validitySharesFrameBuffer === null &&
        byLabel['utf8-no-null-batch'].frameBufferAliveWhileDecodedAlive === false,
    },
    nullableFloat64ValidityDetachedFromFrame: {
      expected: { validitySharesFrameBuffer: false, frameBufferAliveWhileDecodedAlive: false },
      observed: byLabel['float64-with-null-batch'],
      passed:
        byLabel['float64-with-null-batch'].validitySharesFrameBuffer === false &&
        byLabel['float64-with-null-batch'].frameBufferAliveWhileDecodedAlive === false,
    },
    nonNullableFloat64DoesNotHoldFrameBuffer: {
      expected: { frameBufferAliveWhileDecodedAlive: false },
      observed: byLabel['float64-no-null-batch'],
      passed: byLabel['float64-no-null-batch'].frameBufferAliveWhileDecodedAlive === false,
    },
  }
  const report = {
    protocol: 'xlsx-b0-validity-retention-v1',
    generatedAt: new Date().toISOString(),
    gc: typeof global.gc === 'function' ? 'exposed' : 'not-exposed',
    environment: {
      node: process.version,
      platform: process.platform,
    },
    conclusion:
      'XRB1 Decoder now copies validity bitmap to an independent Uint8Array; nullable Utf8/Float64 decoded batches and Relations no longer retain the input XRB1 frame ArrayBuffer through validity views. Non-nullable columns do not create validity and also do not retain frames. This verifies the independent validity-detach prerequisite from B0.',
    checks,
    observations: results,
    memory: sampleProcessMemory(),
    allEvidenceAsExpected: Object.values(checks).every((item) => item.passed),
  }
  await mkdir(RESULTS_DIR, { recursive: true })
  const target = join(RESULTS_DIR, 'production-b0-validity-retention.json')
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (typeof global.gc !== 'function' || !report.allEvidenceAsExpected) process.exit(1)
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
}
