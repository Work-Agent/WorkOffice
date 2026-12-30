// FU-06 / FU-07 补测：Search 投影复用 OCR Result Store；Job 默认预算读取设置。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import {
  buildOcrIdentity,
  canonicalJson,
  normalizeLanguages,
  normalizePageGeometry,
  sha256Hex,
} from '../dist/shared/ocr-contract.mjs'
import { normalizeSettings } from '../dist/shared/settings.mjs'

const engine = await import(new URL(`../dist/engine.js?followup=${Date.now()}`, import.meta.url))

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

function makeResult(identity, page, text) {
  const languages = normalizeLanguages(['chi_sim', 'eng'])
  return {
    schemaVersion: 1,
    identity,
    page: normalizePageGeometry(page),
    status: 'completed',
    source: 'ocr',
    engine: {
      id: 'tesseract.js',
      backend: 'tesseract.js',
      version: '6.0.1',
      languages,
      configHash: sha256Hex(canonicalJson({ backend: 'tesseract.js', languages })),
    },
    render: { preprocess: 'search-test' },
    pageConfidence: { value: 0.92, source: 'engine' },
    quality: { status: 'accepted', warnings: [], metrics: { charCount: text.length } },
    lines: [
      {
        text,
        bbox: [60, 700, 360, 720],
        confidence: { value: 0.92, source: 'engine' },
        words: [
          { text: 'SEARCHABLE', bbox: [60, 700, 180, 720], confidence: { value: 0.93, source: 'engine' } },
          { text: 'OCR', bbox: [190, 700, 240, 720], confidence: { value: 0.92, source: 'engine' }, separatorBefore: ' ' },
          { text: '999', bbox: [250, 700, 300, 720], confidence: { value: 0.91, source: 'engine' }, separatorBefore: ' ' },
        ],
      },
    ],
    warnings: [],
    createdAt: Date.now(),
  }
}

test('search projection reuses cached OCR pages without running OCR; changed document misses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-fu07-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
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
    const result = makeResult(identity, info, 'SEARCHABLE OCR 999')
    const put = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref: fixture.href, result: JSON.stringify(result) },
      contextFor(),
    )
    assert.equal(put.stored, 'l1+l2')

    // If projection ever triggers OCR, this failing command would throw
    const failingScript = join(dir, 'fail-ocr.mjs')
    await writeFile(failingScript, 'process.exit(9)\n')
    process.env.WORKSTUDIO_PDF_OCR_CMD = JSON.stringify([process.execPath, failingScript])
    const rows = await engine.workstudio.resources.pdf.read(fixture.href, {
      limit: 1,
      searchIndex: 'text',
    })
    const body = rows.find((row) => Array.isArray(row.segments))
    assert.ok(body)
    const segment = body.segments.find((item) => item.locator === 'pdf:page:1')
    assert.ok(segment, 'cached OCR page should appear in search projection')
    assert.match(segment.text, /SEARCHABLE OCR 999/)
    assert.ok(Array.isArray(segment.positions) && segment.positions.length >= 3)
    assert.equal(body.textlessPages, 0)

    // Same path, same page count, changed content → old OCR cache must not leak into projection
    const pdfPath = join(dir, 'changed.pdf')
    await writeFile(pdfPath, bytes)
    const doc = await PDFDocument.load(bytes)
    doc.getPage(0).drawRectangle({ x: 1, y: 1, width: 10, height: 10 })
    await writeFile(pdfPath, await doc.save())
    const changedRows = await engine.workstudio.resources.pdf.read(pathToFileURL(pdfPath).href, {
      limit: 1,
      searchIndex: 'text',
    })
    const changedBody = changedRows.find((row) => Array.isArray(row.segments))
    assert.equal(changedBody.segments.length, 0)
    assert.equal(changedBody.textlessPages, 1)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('job default budgets come from ocr.job settings and can be overridden per request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-fu06-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir, { job: { maxPages: 2, maxRuntimeMs: 60000 } })
    const script = join(dir, 'fast-ocr.mjs')
    await writeFile(
      script,
      `let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  const req = JSON.parse(input)
  process.stdout.write(JSON.stringify({
    engine: 'fake-settings',
    paperShare: 0.9,
    lines: [{ text: 'Settings job page ' + req.page, confidence: 0.94, box: [0.1, 0.8, 0.5, 0.05] }],
  }))
})
`,
    )
    process.env.WORKSTUDIO_PDF_OCR_CMD = JSON.stringify([process.execPath, script])
    const pdfPath = join(dir, 'scan3.pdf')
    const doc = await PDFDocument.create()
    for (let i = 0; i < 3; i++) doc.addPage([300, 300])
    await writeFile(pdfPath, await doc.save())
    const ref = pathToFileURL(pdfPath).href
    const started = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, wait: true },
      contextFor(),
    )
    assert.equal(started.job.budgets.maxPages, 2)
    assert.equal(started.job.pages.length, 2)
    assert.equal(started.job.status, 'completed')

    const overridden = await engine.workstudio.commands['pdf.ocrJob'].run(
      { action: 'start', ref, maxPages: 3, wait: true },
      contextFor(),
    )
    assert.equal(overridden.job.budgets.maxPages, 3)
    assert.equal(overridden.job.pages.length, 3)
    assert.equal(overridden.job.status, 'completed')
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('OCR-007 settings: engine offline render preprocess / adaptiveDpi flow into render metadata and cache variant', async () => {
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-fu08-'))
  try {
    delete process.env.WORKSTUDIO_PDF_OCR_CMD
    delete process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
    delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)

    async function preprocessOf(settings) {
      activate(dir, settings)
      const ctx = contextFor()
      const text = await engine.workstudio.commands['pdf.read'].run(
        { ref: fixture.href, what: 'text', page: 1, ocr: true, forceOcr: true },
        ctx,
      )
      assert.match(text, /TL-410/)
      const { readdir } = await import('node:fs/promises')
      const found = []
      const walk = async (root) => {
        for (const entry of await readdir(root, { withFileTypes: true })) {
          const full = join(root, entry.name)
          if (entry.isDirectory()) await walk(full)
          else if (entry.name.endsWith('.json') && entry.name !== 'index.json') found.push(full)
        }
      }
      await walk(join(dir, 'ocr-cache', 'shards'))
      const results = await Promise.all(
        found.map(async (file) => JSON.parse(await readFile(file, 'utf8'))),
      )
      return results.map((result) => result.render?.preprocess).filter(Boolean)
    }

    const bin = await preprocessOf({ preprocess: 'binarize', adaptiveDpi: false })
    assert.ok(bin.includes('gray-binarize'), `expected gray-binarize, got ${JSON.stringify(bin)}`)
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'all' }, contextFor())
    const adaptive = await preprocessOf({ preprocess: 'none', adaptiveDpi: true })
    assert.ok(
      adaptive.includes('pdfium-gray-adaptive'),
      `expected pdfium-gray-adaptive, got ${JSON.stringify(adaptive)}`,
    )
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    delete process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
    delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings normalization covers FU-08 adaptive DPI / preprocess and job budgets', () => {
  const defaults = normalizeSettings({})
  assert.equal(defaults.ocr.adaptiveDpi, false)
  assert.equal(defaults.ocr.preprocess, 'none')
  assert.equal(defaults.ocr.job.maxPages, 500)
  const custom = normalizeSettings({
    ocr: {
      adaptiveDpi: true,
      preprocess: 'binarize',
      job: { maxPages: 12, maxRuntimeMs: 60000, perPageTimeoutMs: 2500 },
    },
  })
  assert.equal(custom.ocr.adaptiveDpi, true)
  assert.equal(custom.ocr.preprocess, 'binarize')
  assert.deepEqual(custom.ocr.job, {
    maxPages: 12,
    maxRuntimeMs: 60000,
    perPageTimeoutMs: 2500,
    maxCacheWriteBytes: defaults.ocr.job.maxCacheWriteBytes,
    maxMemoryBytes: defaults.ocr.job.maxMemoryBytes,
  })
  const bad = normalizeSettings({ ocr: { preprocess: 'weird', adaptiveDpi: 'yes' } })
  assert.equal(bad.ocr.preprocess, 'none')
  assert.equal(bad.ocr.adaptiveDpi, false)
})

test('FU-11 external OCR protocol accepts optional version / modelVersion / render metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-fu11-'))
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  try {
    activate(dir)
    const script = join(dir, 'external-meta.mjs')
    await writeFile(
      script,
      `let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  JSON.parse(input)
  process.stdout.write(JSON.stringify({
    engine: 'fake-external-meta',
    version: 'ext-1.2.3',
    modelVersion: 'ext-model-2026',
    render: { dpi: 300, scale: 4, grayscale: true, preprocess: 'ext-custom' },
    paperShare: 0.91,
    lines: [
      { text: '设备编号: TL-410', confidence: 0.93, box: [0.1, 0.8, 0.5, 0.05] },
      { text: 'External protocol metadata', confidence: 0.92, box: [0.1, 0.7, 0.5, 0.05] },
    ],
  }))
})
`,
    )
    process.env.WORKSTUDIO_PDF_OCR_CMD = JSON.stringify([process.execPath, script])
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const text = await engine.workstudio.commands['pdf.read'].run(
      { ref: fixture.href, what: 'text', page: 1, ocr: true, forceOcr: true },
      contextFor(),
    )
    assert.match(text, /TL-410/)
    assert.match(text, /External protocol metadata/)
    const { readdir } = await import('node:fs/promises')
    const found = []
    const walk = async (root) => {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const full = join(root, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.name.endsWith('.json') && entry.name !== 'index.json') found.push(full)
      }
    }
    await walk(join(dir, 'ocr-cache', 'shards'))
    const results = await Promise.all(
      found.map(async (file) => JSON.parse(await readFile(file, 'utf8'))),
    )
    const result = results.find((item) => item.engine?.backend === 'external')
    assert.ok(result, 'external OCR result should be cached')
    assert.equal(result.engine.version, 'ext-1.2.3')
    assert.equal(result.engine.modelVersion, 'ext-model-2026')
    assert.equal(result.render.dpi, 300)
    assert.equal(result.render.scale, 4)
    assert.equal(result.render.grayscale, true)
    assert.equal(result.render.preprocess, 'ext-custom')
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})
