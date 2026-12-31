import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'

const engine = await import(new URL(`../dist/engine.js?job-test=${Date.now()}`, import.meta.url))

function contextFor() {
  return {
    fs: {
      read: async (ref) => new Uint8Array(await readFile(new URL(ref))),
      write: async () => undefined,
    },
    access: {},
    settings: { get: () => undefined, watch: () => () => undefined },
    credentials: {},
    changed: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
}

function activate(dataDir) {
  engine.workstudio.lifecycle?.activate?.({
    pluginId: 'pdf',
    dataDir,
    tempDir: dataDir,
    settings: { get: (_k, fallback) => fallback, set: () => undefined, watch: () => () => undefined },
    secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
    credentials: {},
    events: { emit: () => undefined },
    files: {
      resolveInput: () => {
        throw new Error('not used')
      },
      resolveSave: () => {
        throw new Error('not used')
      },
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
}

async function makeBlankPdf(path, pages) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([300, 300])
  await writeFile(path, await doc.save())
  return pathToFileURL(path).href
}

async function installFakeOcr(dir, tag, { delayMs = 0 } = {}) {
  const script = join(dir, `${tag}-fake-job-ocr.mjs`)
  await writeFile(
    script,
    `let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  const done = () => process.stdout.write(JSON.stringify({
    engine: 'fake-job-ocr',
    version: 'fake-job-1',
    paperShare: 0.9,
    lines: [
      { text: 'Job page ' + request.page + ' text', confidence: 0.94, box: [0.1, 0.8, 0.5, 0.05] },
      { text: '第二行文本', confidence: 0.9, box: [0.1, 0.7, 0.4, 0.05] },
    ],
  }))
  ${delayMs > 0 ? `setTimeout(done, ${delayMs})` : 'done()'}
})
`,
  )
  return JSON.stringify([process.execPath, script])
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error('waitFor timed out')
}

test('OCR job completes all pages, persists manifest/results, and lists/stats work', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-job-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'complete')
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: true },
      ctx,
    )
    const job = started.job
    assert.equal(job.status, 'completed')
    assert.deepEqual(job.pagesDone, [1, 2, 3])
    assert.deepEqual(job.pagesFailed, [])
    const manifestPath = join(dir, 'ocr-jobs', `${job.jobId}.json`)
    assert.equal(existsSync(manifestPath), true)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.status, 'completed')
    assert.equal('password' in manifest, false)

    const status = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'status', jobId: job.jobId },
      ctx,
    )
    assert.equal(status.job.status, 'completed')
    const list = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'list' }, ctx)
    assert.ok(list.jobs.some((item) => item.jobId === job.jobId && item.status === 'completed'))
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 3)

    // completed job cannot be paused/cancelled; results persist
    const cancelled = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'cancel', jobId: job.jobId },
      ctx,
    )
    assert.equal(cancelled.job.status, 'completed')
    const after = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(after.disk.entries, 3)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('OCR job pause / resume skips completed pages and retries remaining; cancel keeps finished results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-job-pause-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'pause', { delayMs: 25 })
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 22)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 22, wait: false },
      ctx,
    )
    const jobId = started.job.jobId
    await waitFor(async () => {
      const status = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'status', jobId }, ctx)
      return status.job.status === 'running' ? status : null
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const paused = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'pause', jobId }, ctx)
    assert.ok(['paused', 'running'].includes(paused.job.status))
    const pausedJob = await waitFor(async () => {
      const status = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'status', jobId }, ctx)
      return status.job.status === 'paused' ? status.job : null
    })
    assert.equal(pausedJob.status, 'paused')
    assert.ok(pausedJob.pagesDone.length < 22)

    const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId, wait: true },
      ctx,
    )
    assert.equal(resumed.job.status, 'completed')
    assert.equal(resumed.job.pagesDone.length, 22)
    assert.equal(resumed.job.pagesFailed.length, 0)

    // Cancel a second running job after pause boundary
    const started2 = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 22, wait: false },
      ctx,
    )
    const jobId2 = started2.job.jobId
    await new Promise((resolve) => setTimeout(resolve, 60))
    await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'cancel', jobId: jobId2 }, ctx)
    const cancelled = await waitFor(async () => {
      const status = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'status', jobId: jobId2 }, ctx)
      return status.job.status === 'cancelled' ? status.job : null
    })
    assert.equal(cancelled.status, 'cancelled')
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(stats.disk.entries >= 22)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('OCR job budgets: runtime budget fails, document change marks stale, cache-write budget keeps stored results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-job-budget-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'budget')
    const pdfPath = join(dir, 'scan.pdf')
    const ref = await makeBlankPdf(pdfPath, 1)
    const ctx = contextFor()

    // Runtime budget (0.5ms truncates to 0 → fails before processing)
    const overTime = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 1, maxRuntimeMs: 0.5, wait: true },
      ctx,
    )
    assert.equal(overTime.job.status, 'failed')
    assert.equal(overTime.job.error, 'runtime-budget-exceeded')

    // Document content changed → resume marks old job stale
    const doc = await PDFDocument.load(await readFile(pdfPath))
    doc.addPage([300, 300])
    await writeFile(pdfPath, await doc.save())
    const stale = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId: overTime.job.jobId, wait: true },
      ctx,
    )
    assert.equal(stale.job.status, 'failed')
    assert.equal(stale.job.error, 'stale-document')

    // Cache write budget: job fails but already stored result remains in Result Store
    const cacheBudget = await engine.workstudio.commands['pdf.ocrJob'].run(
      {
        action: 'start',
        ref,
        maxPages: 1,
        maxCacheWriteBytes: 1,
        wait: true,
      },
      ctx,
    )
    assert.equal(cacheBudget.job.status, 'failed')
    assert.equal(cacheBudget.job.error, 'cache-write-budget-exceeded')
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(stats.disk.entries >= 1)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})
