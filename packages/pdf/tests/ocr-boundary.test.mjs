// QA-02：缓存兼容边界、provenance、Job 恢复一致性与并发 / 配额 / 取消边界。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PDFDocument, PDFString, StandardFonts, degrees, rgb } from 'pdf-lib'
import {
  buildOcrIdentity,
  canonicalJson,
  normalizeLanguages,
  normalizePageGeometry,
  sha256Hex,
} from '../dist/shared/ocr-contract.mjs'

const engine = await import(new URL(`../dist/engine.js?boundary-test=${Date.now()}`, import.meta.url))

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

function activate(dataDir, ocrSettings = null) {
  const settings = ocrSettings ?? {}
  engine.workstudio.lifecycle?.activate?.({
    pluginId: 'pdf',
    dataDir,
    tempDir: dataDir,
    settings: {
      get: (key, fallback) => (key === 'ocr' ? { ...settings } : fallback),
      set: () => undefined,
      watch: () => () => undefined,
    },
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

async function pageInfoOf(bytes) {
  const doc = await PDFDocument.load(bytes)
  const page = doc.getPage(0)
  const crop = page.getCropBox()
  return {
    widthPt: crop.width,
    heightPt: crop.height,
    rotate: ((page.getRotation().angle % 360) + 360) % 360,
    cropBox: [crop.x, crop.y, crop.x + crop.width, crop.y + crop.height],
    userUnit: 1,
  }
}

function makeResult(identity, page, overrides = {}) {
  const languages = normalizeLanguages(['chi_sim', 'eng'])
  const engineMeta = {
    id: 'tesseract.js',
    backend: 'tesseract.js',
    version: '6.0.1',
    languages,
    modelVersion: 'tessdata-best-1.0',
    configHash: sha256Hex(canonicalJson({ backend: 'tesseract.js', oem: 1, languages })),
    ...(overrides.engine ?? {}),
  }
  const render = {
    dpi: 150,
    scale: 2.5,
    preprocess: 'raw',
    ...(overrides.render ?? {}),
  }
  const quality = overrides.quality ?? {
    status: 'accepted',
    warnings: [],
    metrics: { meanConfidence: 0.93, weightedConfidence: 0.93, charCount: 16 },
  }
  return {
    schemaVersion: 1,
    identity,
    page: normalizePageGeometry(page),
    status: overrides.status ?? 'completed',
    source: 'ocr',
    engine: engineMeta,
    render,
    pageConfidence: overrides.pageConfidence ?? { value: 0.93, source: 'engine' },
    quality,
    lines:
      overrides.lines ??
      [
        {
          text: 'BOUNDARY 12345',
          bbox: [60, 700, 320, 720],
          confidence: { value: 0.93, source: 'engine' },
          words: [
            { text: 'BOUNDARY', bbox: [60, 700, 160, 720], confidence: { value: 0.94, source: 'engine' } },
            { text: '12345', bbox: [170, 700, 240, 720], confidence: { value: 0.92, source: 'engine' }, separatorBefore: ' ' },
          ],
        },
      ],
    warnings: overrides.warnings ?? [],
    createdAt: Date.now(),
  }
}

function lookupQuery(identity, requested, requirement) {
  return JSON.stringify({
    identity,
    ...(requested ? { requested } : {}),
    ...(requirement ? { requirement } : {}),
  })
}

async function getCache(ref, identity, requested, requirement) {
  const got = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
    { ref, query: lookupQuery(identity, requested, requirement) },
    contextFor(),
  )
  return { ...got, parsed: got.result ? JSON.parse(got.result) : null }
}

async function putCache(ref, result) {
  return engine.workstudio.commands['pdf.ocrCachePut'].run(
    { ref, result: JSON.stringify(result) },
    contextFor(),
  )
}

async function makeBlankPdf(path, pages) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([300, 300])
  await writeFile(path, await doc.save())
  return pathToFileURL(path).href
}

async function installFakeOcr(dir, tag, { delayMs = 0, marker = null, failFlag = null, fail = false } = {}) {
  const script = join(dir, `${tag}-boundary-ocr.mjs`)
  await writeFile(
    script,
    `import { existsSync, appendFileSync } from 'node:fs'
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  ${marker ? `appendFileSync(${JSON.stringify(marker)}, String(request.page) + '\\n')` : ''}
  ${failFlag ? `if (existsSync(${JSON.stringify(failFlag)})) { process.exit(3) }` : ''}
  ${fail ? 'process.exit(4)' : ''}
  const done = () => process.stdout.write(JSON.stringify({
    engine: 'fake-boundary-ocr',
    version: 'fake-boundary-1',
    paperShare: 0.9,
    lines: [
      { text: 'Boundary page ' + request.page + ' text', confidence: 0.94, box: [0.1, 0.8, 0.5, 0.05] },
      { text: '第二行文本', confidence: 0.9, box: [0.1, 0.7, 0.4, 0.05] },
    ],
  }))
  ${delayMs > 0 ? `setTimeout(done, ${delayMs})` : 'done()'}
})
`,
  )
  return JSON.stringify([process.execPath, script])
}

async function waitFor(predicate, timeoutMs = 10000, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`waitFor timeout: ${label}`)
}

async function withEnv(value, run) {
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  if (value === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
  else process.env.WORKSTUDIO_PDF_OCR_CMD = value
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
  }
}

test('compatible rules: DPI / model / preprocess changes stay compatible but preserve provenance; exactOnly misses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-compat-'))
  try {
    activate(dir)
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const bytes = new Uint8Array(await readFile(fixture))
    const info = await pageInfoOf(bytes)
    const identity = buildOcrIdentity({
      documentFingerprint: sha256Hex(bytes),
      pageIndex: 0,
      page: info,
      languages: ['chi_sim', 'eng'],
    })
    const quality = {
      status: 'low-confidence',
      warnings: ['ocr-low-confidence'],
      metrics: { meanConfidence: 0.47, weightedConfidence: 0.47, lowConfidenceShare: 0.5, charCount: 16 },
    }
    const stored = makeResult(identity, info, {
      quality,
      pageConfidence: { value: 0.47, source: 'engine' },
      warnings: ['custom-provenance-warning'],
    })
    const put = await putCache(fixture.href, stored)
    assert.equal(put.stored, 'l1+l2')

    const variants = [
      {
        label: 'different DPI',
        requested: {
          engine: { id: 'tesseract-wasm', backend: 'tesseract-wasm', version: '5.1.0', languages: ['chi_sim', 'eng'], configHash: 'offline-cfg' },
          render: { dpi: 216, scale: 2.5, preprocess: 'pdfium-gray' },
        },
      },
      {
        label: 'different model version',
        requested: {
          engine: { ...stored.engine, version: '6.0.2', modelVersion: 'tessdata-fast-4.0', configHash: 'cfg-model-2' },
          render: stored.render,
        },
      },
      {
        label: 'different preprocess',
        requested: {
          engine: stored.engine,
          render: { ...stored.render, preprocess: 'binarize' },
        },
      },
    ]
    for (const variant of variants) {
      const hit = await getCache(fixture.href, identity, variant.requested, {
        acceptLowConfidence: true,
        acceptNeedsReview: true,
      })
      assert.equal(hit.hit, 'compatible', variant.label)
      assert.deepEqual(hit.parsed.engine, stored.engine, `${variant.label}: engine provenance preserved`)
      assert.deepEqual(hit.parsed.render, stored.render, `${variant.label}: render provenance preserved`)
      assert.deepEqual(hit.parsed.quality, quality, `${variant.label}: quality preserved`)
      assert.deepEqual(hit.parsed.warnings, stored.warnings, `${variant.label}: warnings preserved`)
      const exactOnly = await getCache(fixture.href, identity, variant.requested, {
        exactOnly: true,
        acceptLowConfidence: true,
      })
      assert.equal(exactOnly.hit, 'miss', `${variant.label}: exactOnly must miss`)
      const strictQuality = await getCache(fixture.href, identity, variant.requested, {
        acceptLowConfidence: false,
      })
      assert.equal(strictQuality.hit, 'miss', `${variant.label}: low-confidence rejected when not accepted`)
    }
    const exact = await getCache(fixture.href, identity, {
      engine: stored.engine,
      render: stored.render,
    })
    assert.equal(exact.hit, 'exact')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('identity boundaries: language / rotation / CropBox / MediaBox change miss; provenance never overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-identity-'))
  try {
    activate(dir)
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const bytes = new Uint8Array(await readFile(fixture))
    const info = await pageInfoOf(bytes)
    const baseIdentity = buildOcrIdentity({
      documentFingerprint: sha256Hex(bytes),
      pageIndex: 0,
      page: info,
      languages: ['chi_sim', 'eng'],
    })
    const stored = makeResult(baseIdentity, info)
    await putCache(fixture.href, stored)

    const variants = [
      { label: 'different language', identity: buildOcrIdentity({ documentFingerprint: sha256Hex(bytes), pageIndex: 0, page: info, languages: ['eng'] }) },
      { label: 'rotated page', identity: buildOcrIdentity({ documentFingerprint: sha256Hex(bytes), pageIndex: 0, page: { ...info, rotate: (info.rotate + 90) % 360 }, languages: ['chi_sim', 'eng'] }) },
      { label: 'different CropBox', identity: buildOcrIdentity({ documentFingerprint: sha256Hex(bytes), pageIndex: 0, page: { ...info, cropBox: [info.cropBox[0] + 10, info.cropBox[1] + 10, info.cropBox[2], info.cropBox[3]] }, languages: ['chi_sim', 'eng'] }) },
      { label: 'different MediaBox size', identity: buildOcrIdentity({ documentFingerprint: sha256Hex(bytes), pageIndex: 0, page: { ...info, widthPt: info.widthPt + 1 }, languages: ['chi_sim', 'eng'] }) },
      { label: 'different page index', identity: buildOcrIdentity({ documentFingerprint: sha256Hex(bytes), pageIndex: 1, page: info, languages: ['chi_sim', 'eng'] }) },
    ]
    for (const variant of variants) {
      const hit = await getCache(fixture.href, variant.identity)
      assert.equal(hit.hit, 'miss', variant.label)
    }
    // Same identity, different variant: result still reported with original source
    const compat = await getCache(fixture.href, baseIdentity, {
      engine: { id: 'tesseract-wasm', backend: 'tesseract-wasm', languages: ['chi_sim', 'eng'], configHash: 'offline' },
      render: { dpi: 216 },
    })
    assert.equal(compat.hit, 'compatible')
    assert.equal(compat.parsed.engine.backend, 'tesseract.js')
    assert.equal(compat.parsed.engine.version, '6.0.1')
    assert.equal(compat.parsed.render.dpi, 150)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('document content change with same page count misses cache and rejects stale puts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-content-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const original = await readFile(fixture)
    const pdfPath = join(dir, 'same-name.pdf')
    await writeFile(pdfPath, original)
    const ref = pathToFileURL(pdfPath).href
    const info = await pageInfoOf(original)
    const oldIdentity = buildOcrIdentity({
      documentFingerprint: sha256Hex(original),
      pageIndex: 0,
      page: info,
      languages: ['chi_sim', 'eng'],
    })
    const oldResult = makeResult(oldIdentity, info, {
      lines: [{ text: 'OLD CONTENT 111', bbox: [10, 700, 200, 720] }],
    })
    await putCache(ref, oldResult)

    // Rewrite same path with same page count but different bytes
    const doc = await PDFDocument.load(original)
    doc.getPage(0).drawText('changed', { x: 20, y: 20, size: 8, font: await doc.embedFont(StandardFonts.Helvetica), color: rgb(1, 1, 1) })
    const changed = await doc.save()
    await writeFile(pdfPath, changed)

    const stalePut = await putCache(ref, oldResult)
    assert.equal(stalePut.fingerprintMatch, false)
    assert.equal(stalePut.reason, 'stale-document-fingerprint')

    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'content')
    const text = await engine.workstudio.commands['pdf.read'].run(
      { ref, what: 'text', page: 1, ocr: true },
      contextFor(),
    )
    assert.match(text, /Boundary page 1 text/)
    assert.doesNotMatch(text, /OLD CONTENT/)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('job resume detects manifest drift: results exist but manifest pending → no re-OCR', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-manifest-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const marker = join(dir, 'resume-ocr-invoked.log')
    const goodCmd = await installFakeOcr(dir, 'manifest-good', { marker: null })
    const failingCmd = await installFakeOcr(dir, 'manifest-fail', { marker, fail: true })
    process.env.WORKSTUDIO_PDF_OCR_CMD = goodCmd
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: true },
      ctx,
    )
    assert.equal(started.job.status, 'completed')
    const originalManifest = JSON.parse(
      await readFile(join(dir, 'ocr-jobs', `${started.job.jobId}.json`), 'utf8'),
    )

    // Simulate: result writes committed, manifest update lost → new manifest says pending
    const drift = {
      ...originalManifest,
      jobId: 'ocr-drift-pending',
      status: 'paused',
      pagesDone: [],
      pagesFailed: [],
      pagesPending: [1, 2, 3],
      usage: { pagesAttempted: 0, runtimeMs: 0, cacheWriteBytes: 0 },
    }
    await writeFile(join(dir, 'ocr-jobs', 'ocr-drift-pending.json'), JSON.stringify(drift))
    process.env.WORKSTUDIO_PDF_OCR_CMD = failingCmd
    const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId: 'ocr-drift-pending', wait: true },
      ctx,
    )
    assert.equal(resumed.job.status, 'completed')
    assert.equal(resumed.job.pagesDone.length, 3)
    assert.equal(existsSync(marker), false, 'OCR must not re-run: Result Store already covers all pages')
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('job resume detects manifest says done but result missing → store verification re-runs missing pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-missing-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const marker = join(dir, 'invoked.log')
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'missing', { marker })
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: true },
      ctx,
    )
    const manifest = JSON.parse(
      await readFile(join(dir, 'ocr-jobs', `${started.job.jobId}.json`), 'utf8'),
    )
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'all' }, ctx)
    await rm(marker, { force: true })
    const staleDone = {
      ...manifest,
      jobId: 'ocr-drift-done',
      status: 'paused',
      pagesDone: [1, 2, 3],
      pagesPending: [],
      usage: { pagesAttempted: 3, runtimeMs: 0, cacheWriteBytes: 0 },
    }
    await writeFile(join(dir, 'ocr-jobs', 'ocr-drift-done.json'), JSON.stringify(staleDone))
    const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'resume', jobId: 'ocr-drift-done', wait: true },
      ctx,
    )
    assert.equal(resumed.job.status, 'completed')
    assert.equal(resumed.job.pagesDone.length, 3)
    const invoked = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(invoked.length, 3, 'missing results must be re-recognized from store verification')
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 3)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('job: concurrent resume runs OCR only once; cache disabled drift is corrected after re-enable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-resume-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const marker = join(dir, 'resume.log')
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'resume', { marker, delayMs: 35 })
    const ref = await makeBlankPdf(join(dir, 'scan.pdf'), 3)
    const ctx = contextFor()
    // build a paused manifest with nothing done
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: false },
      ctx,
    )
    await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'pause', jobId: started.job.jobId },
      ctx,
    )
    const manifest = JSON.parse(
      await readFile(join(dir, 'ocr-jobs', `${started.job.jobId}.json`), 'utf8'),
    )
    const pending = {
      ...manifest,
      jobId: 'ocr-concurrent',
      status: 'paused',
      pagesDone: [],
      pagesFailed: [],
      pagesPending: [1, 2, 3],
      usage: { pagesAttempted: 0, runtimeMs: 0, cacheWriteBytes: 0 },
    }
    await writeFile(join(dir, 'ocr-jobs', 'ocr-concurrent.json'), JSON.stringify(pending))
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'all' }, ctx)
    await rm(marker, { force: true })
    const [a, b] = await Promise.all([
      engine.workstudio.commands['pdf.ocrJob'].run({ action: 'resume', jobId: 'ocr-concurrent', wait: true }, ctx),
      engine.workstudio.commands['pdf.ocrJob'].run({ action: 'resume', jobId: 'ocr-concurrent', wait: true }, ctx),
    ])
    assert.equal(a.job.status, 'completed')
    assert.equal(b.job.status, 'completed')
    const invoked = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(invoked.length, 3, 'concurrent resume must not duplicate OCR')

    // Result write failure (cache disabled) while manifest marks done: re-enable → resume verifies store and re-runs
    const disabledDir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-disabled-'))
    try {
      activate(disabledDir, { cache: { enabled: false } })
      const marker2 = join(disabledDir, 'disabled.log')
      process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(disabledDir, 'disabled', { marker: marker2 })
      const ref2 = await makeBlankPdf(join(disabledDir, 'scan.pdf'), 2)
      const ctx2 = contextFor()
      const job = await engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'start', ref: ref2, maxPages: 2, wait: true },
        ctx2,
      )
      assert.equal(job.job.status, 'completed')
      let stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx2)
      assert.equal(stats.disk.entries, 0)
      activate(disabledDir)
      await rm(marker2, { force: true })
      const resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'resume', jobId: job.job.jobId, wait: true },
        ctx2,
      )
      assert.equal(resumed.job.status, 'completed')
      const invoked2 = (await readFile(marker2, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
      assert.equal(invoked2.length, 2, 'manifest done without cache must be re-verified via Result Store')
      stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx2)
      assert.equal(stats.disk.entries, 2)
    } finally {
      await rm(disabledDir, { recursive: true, force: true })
    }
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('job: document change mid-run marks stale; cancel keeps finished pages; quota eviction is consistent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-midrun-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const midMarker = join(dir, 'midrun-invoked.log')
    process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(dir, 'midrun', {
      delayMs: 30,
      marker: midMarker,
    })
    const pdfPath = join(dir, 'scan22.pdf')
    const ref = await makeBlankPdf(pdfPath, 22)
    const ctx = contextFor()
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 22, wait: false },
      ctx,
    )
    const jobId = started.job.jobId
    // Wait until first page OCR is actually running, then modify the source mid-chunk
    await waitFor(() => existsSync(midMarker), 15000, 'first page OCR started')
    const doc = await PDFDocument.load(await readFile(pdfPath))
    doc.getPage(0).drawRectangle({ x: 1, y: 1, width: 20, height: 20, color: rgb(1, 0, 0) })
    await writeFile(pdfPath, await doc.save())
    const stale = await waitFor(async () => {
      const status = await engine.workstudio.commands['pdf.ocrJob'].run({ action: 'status', jobId }, ctx)
      return status.job.status === 'failed' || status.job.status === 'completed' ? status.job : null
    }, 20000, 'job stale detection')
    assert.equal(stale.status, 'failed')
    assert.equal(stale.error, 'stale-document')
    assert.ok(stale.pagesDone.length < 22)
    const statsAfterStale = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(statsAfterStale.disk.entries >= stale.pagesDone.length)

    // cancel while page(s) completing: finished pages remain in store
    const ref2 = await makeBlankPdf(join(dir, 'scan22-cancel.pdf'), 22)
    const started2 = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref: ref2, maxPages: 22, wait: false },
      ctx,
    )
    const jobId2 = started2.job.jobId
    await waitFor(async () => {
      const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
      return stats.disk.entries >= 2 ? stats : null
    }, 15000, 'cancel trigger')
    const cancelled = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'cancel', jobId: jobId2 },
      ctx,
    )
    assert.equal(cancelled.job.status, 'cancelled')
    const statsAfterCancel = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(statsAfterCancel.disk.entries >= cancelled.job.pagesDone.length)

    // Quota exhaustion: store evicts old entries without breaking the job; resume verifies and re-OCRs missing
    const quotaDir = await mkdtemp(join(tmpdir(), 'pdf-ocr-boundary-quota-'))
    try {
      activate(quotaDir, { cache: { enabled: true, maxBytes: 1 } })
      const marker = join(quotaDir, 'quota.log')
      process.env.WORKSTUDIO_PDF_OCR_CMD = await installFakeOcr(quotaDir, 'quota', { marker })
      const ref3 = await makeBlankPdf(join(quotaDir, 'scan.pdf'), 3)
      const ctx3 = contextFor()
      const job = await engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'start', ref: ref3, maxPages: 3, wait: true },
        ctx3,
      )
      assert.equal(job.job.status, 'completed')
      const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx3)
      assert.ok(stats.disk.bytes <= 1, 'store must respect quota bound')
      // Simulate a new process / page session: drop L1 so only quota-limited L2 remains
      await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'memory' }, ctx3)
      await rm(marker, { force: true })
      let resumed = await engine.workstudio.commands['pdf.ocrJob'].run(
        { action: 'resume', jobId: job.job.jobId, wait: true },
        ctx3,
      )
      assert.equal(resumed.job.status, 'completed')
      const invoked = (await readFile(marker, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
      assert.ok(invoked.length >= 1, 'quota-evicted pages are re-recognized on resume verification')
    } finally {
      await rm(quotaDir, { recursive: true, force: true })
    }
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})
