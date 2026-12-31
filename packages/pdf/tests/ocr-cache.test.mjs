import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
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

const engine = await import(new URL(`../dist/engine.js?cache-test=${Date.now()}`, import.meta.url))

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
  const scope = {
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
  }
  engine.workstudio.lifecycle?.activate?.(scope)
}

const rendererEngine = (version = '6.0.1') => {
  const languages = normalizeLanguages(['chi_sim', 'eng'])
  return {
    id: 'tesseract.js',
    backend: 'tesseract.js',
    version,
    languages,
    configHash: sha256Hex(canonicalJson({ backend: 'tesseract.js', oem: 1, lstm: true, cacheMethod: 'none', languages })),
    capabilities: {
      wordConfidence: true,
      lineConfidence: true,
      pageConfidence: true,
      paperShare: false,
      version: true,
      configurableDpi: false,
    },
  }
}

const rendererRender = { scale: 2.5, maxEdge: 4096, maxPixels: 5_000_000, grayscale: false, preprocess: 'renderer-2048' }

async function pageInfoOf(bytes) {
  const doc = await PDFDocument.load(bytes)
  const page = doc.getPage(0)
  const crop = page.getCropBox()
  const rotate = ((page.getRotation().angle % 360) + 360) % 360
  return {
    widthPt: crop.width,
    heightPt: crop.height,
    rotate,
    cropBox: [crop.x, crop.y, crop.x + crop.width, crop.y + crop.height],
    userUnit: 1,
  }
}

function resultOf({ identity, page, engineMeta, render, lines, status = 'completed', quality, pageConfidence, engineVersion }) {
  return {
    schemaVersion: 1,
    identity,
    page: normalizePageGeometry(page),
    status,
    source: 'ocr',
    engine: engineMeta,
    render,
    pageConfidence: pageConfidence ?? { value: 0.95, source: 'engine' },
    quality: quality ?? { status: 'accepted', warnings: [], metrics: { charCount: 16 } },
    lines,
    warnings: [],
    createdAt: Date.now(),
    ...(engineVersion ? { engineVersion } : {}),
  }
}

async function makeFakeExternal(dir, prefix, text = 'FAKE RESULT 42', version = 'fake-1.0') {
  const script = join(dir, `${prefix}-fake-ocr.mjs`)
  await writeFile(
    script,
    `let input=''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  process.stdout.write(JSON.stringify({
    engine: 'fake-ocr',
    version: ${JSON.stringify(version)},
    paperShare: 0.9,
    lines: [
      { text: ${JSON.stringify(text)}, confidence: 0.93, box: [0.1, 0.8, 0.5, 0.05] },
      { text: '第二行文本', confidence: 0.88, box: [0.1, 0.7, 0.4, 0.05] },
    ],
  }))
})
`,
  )
  return JSON.stringify([process.execPath, script])
}

test('cross-entry cache: renderer result is reused by engine (Compatible Hit) and provenance preserved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-'))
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
    const rendererResult = resultOf({
      identity,
      page: info,
      engineMeta: rendererEngine(),
      render: rendererRender,
      lines: [
        {
          text: 'CROSS ENTRY 77777',
          bbox: [60, 700, 360, 720],
          confidence: { value: 0.95, source: 'engine' },
          words: [
            { text: 'CROSS', bbox: [60, 700, 130, 720], confidence: { value: 0.96, source: 'engine' } },
            { text: 'ENTRY', bbox: [140, 700, 220, 720], confidence: { value: 0.94, source: 'engine' }, separatorBefore: ' ' },
            { text: '77777', bbox: [230, 700, 310, 720], confidence: { value: 0.95, source: 'engine' }, separatorBefore: ' ' },
          ],
        },
      ],
      quality: { status: 'accepted', warnings: [], metrics: { meanConfidence: 0.95, weightedConfidence: 0.95, charCount: 16 } },
    })
    const put = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref: fixture.href, result: JSON.stringify(rendererResult) },
      contextFor(),
    )
    assert.equal(put.stored, 'l1+l2')
    assert.equal(put.fingerprintMatch, true)

    // engine now uses a different backend (external fake); Compatible Hit must return stored renderer result
    process.env.WORKSTUDIO_PDF_OCR_CMD = await makeFakeExternal(dir, 'one')
    const ctx = contextFor()
    const read = (input) => engine.workstudio.commands['pdf.read'].run({ ref: fixture.href, ...input }, ctx)
    const text = await read({ what: 'text', page: 1, ocr: true })
    assert.match(text, /CROSS ENTRY 77777/)
    assert.doesNotMatch(text, /FAKE RESULT/)
    const found = await read({ what: 'find', page: 1, query: '77777', ocr: true })
    assert.equal(found.hits.length, 1)
    assert.equal(found.hits[0].source, 'ocr')
    assert.equal(found.hits[0].confidence, 0.95)
    let stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(stats.hits.compatible >= 1)
    assert.ok(stats.disk.entries >= 1)

    // exact hit with renderer's own variant; provenance kept
    const get = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
      {
        ref: fixture.href,
        query: JSON.stringify({
          identity,
          requested: { engine: rendererResult.engine, render: rendererResult.render },
          requirement: { acceptLowConfidence: true, acceptNeedsReview: true },
        }),
      },
      ctx,
    )
    assert.equal(get.hit, 'exact')
    assert.equal(JSON.parse(get.result).engine.backend, 'tesseract.js')

    // reverse direction: engine result stored, renderer-compatible lookup hits and keeps engine provenance
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'all' }, ctx)
    const externalText = await read({ what: 'text', page: 1, ocr: true })
    assert.match(externalText, /FAKE RESULT 42/)
    const externalResult = JSON.parse(
      (
        await engine.workstudio.commands['pdf.ocrCacheGet'].run(
          {
            ref: fixture.href,
            query: JSON.stringify({
              identity,
              requirement: { acceptLowConfidence: true, acceptNeedsReview: true },
            }),
          },
          ctx,
        )
      ).result,
    )
    assert.equal(externalResult.engine.backend, 'external')
    assert.equal(externalResult.engine.version, 'fake-1.0')
    const compatGet = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
      {
        ref: fixture.href,
        query: JSON.stringify({
          identity,
          requested: { engine: rendererResult.engine, render: rendererResult.render },
          requirement: { acceptLowConfidence: true, acceptNeedsReview: true },
        }),
      },
      ctx,
    )
    assert.equal(compatGet.hit, 'compatible')
    const compatResult = JSON.parse(compatGet.result)
    assert.equal(compatResult.engine.backend, 'external')

    // repeat engine call hits Exact variant
    const again = await read({ what: 'text', page: 1, ocr: true })
    assert.match(again, /FAKE RESULT 42/)
    stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.ok(stats.hits.exact >= 1)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache stores only successful results and rejects stale document fingerprints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-status-'))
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
    const failed = resultOf({
      identity,
      page: info,
      engineMeta: rendererEngine(),
      render: rendererRender,
      status: 'failed',
      lines: [],
    })
    const skipped = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref: fixture.href, result: JSON.stringify(failed) },
      contextFor(),
    )
    assert.equal(skipped.stored, 'skipped')
    assert.equal(skipped.reason, 'failed-status')

    const staleIdentity = { ...identity, documentFingerprint: 'stale-hash' }
    const stale = resultOf({
      identity: staleIdentity,
      page: info,
      engineMeta: rendererEngine(),
      render: rendererRender,
      lines: [{ text: 'CROSS ENTRY 77777', bbox: [0, 0, 100, 20] }],
    })
    const stalePut = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref: fixture.href, result: JSON.stringify(stale) },
      contextFor(),
    )
    assert.equal(stalePut.stored, 'skipped')
    assert.equal(stalePut.reason, 'stale-document-fingerprint')
    assert.equal(stalePut.fingerprintMatch, false)
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, contextFor())
    assert.equal(stats.disk.entries, 0)
    assert.equal(stats.memory.entries, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function minimalEncryptedPdf() {
  const prefix =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'
  const xrefOffset = prefix.length
  return new TextEncoder().encode(
    prefix +
      `xref\n0 3\n` +
      `0000000000 65535 f \n` +
      `0000000009 00000 n \n` +
      `0000000060 00000 n \n` +
      `trailer\n<< /Size 3 /Root 1 0 R /Encrypt 3 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`,
  )
}

test('encrypted PDF: no L2 plaintext cache; L1 memory only and cleared by session command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-enc-'))
  try {
    activate(dir)
    const pdfPath = join(dir, 'secret.pdf')
    const bytes = minimalEncryptedPdf()
    await writeFile(pdfPath, bytes)
    const ref = pathToFileURL(pdfPath).href
    const info = { widthPt: 200, heightPt: 200, rotate: 0, cropBox: [0, 0, 200, 200], userUnit: 1 }
    const identity = buildOcrIdentity({
      documentFingerprint: sha256Hex(bytes),
      pageIndex: 0,
      page: info,
      languages: ['chi_sim', 'eng'],
    })
    const result = resultOf({
      identity,
      page: info,
      engineMeta: rendererEngine(),
      render: rendererRender,
      lines: [{ text: 'SECRET TEXT', bbox: [10, 100, 120, 120], confidence: { value: 0.9, source: 'engine' } }],
    })
    const put = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref, result: JSON.stringify(result) },
      contextFor(),
    )
    assert.equal(put.stored, 'l1')
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, contextFor())
    assert.equal(stats.memory.encrypted, 1)
    assert.equal(stats.disk.entries, 0)
    assert.equal(existsSync(join(stats.dir, 'shards')), false)

    const get = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
      {
        query: JSON.stringify({
          identity,
          requested: { engine: result.engine, render: result.render },
        }),
      },
      contextFor(),
    )
    assert.equal(get.hit, 'exact')

    const cleared = await engine.workstudio.commands['pdf.ocrCacheClear'].run(
      { scope: 'memory', documentFingerprint: identity.documentFingerprint },
      contextFor(),
    )
    assert.equal(cleared.memoryRemoved, 1)
    const after = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, contextFor())
    assert.equal(after.memory.entries, 0)
    assert.equal(after.disk.entries, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache engineering: concurrent writes, corrupt entry recovery, shard index rebuild', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-eng-'))
  try {
    activate(dir)
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const bytes = new Uint8Array(await readFile(fixture))
    const info = await pageInfoOf(bytes)
    const results = []
    for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
      const identity = buildOcrIdentity({
        documentFingerprint: sha256Hex(bytes),
        pageIndex,
        page: info,
        languages: ['chi_sim', 'eng'],
      })
      results.push(
        resultOf({
          identity,
          page: info,
          engineMeta: rendererEngine(),
          render: rendererRender,
          lines: [{ text: `PAGE ${pageIndex + 1} CONTENT`, bbox: [10, 700, 200, 720] }],
        }),
      )
    }
    const ctx = contextFor()
    const puts = await Promise.all(
      results.map((result) =>
        engine.workstudio.commands['pdf.ocrCachePut'].run(
          { ref: fixture.href, result: JSON.stringify(result) },
          ctx,
        ),
      ),
    )
    assert.ok(puts.every((item) => item.stored === 'l1+l2'))
    let stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 5)

    // Corrupt one result file: lookup must treat it as miss and delete the bad entry
    const jsonFiles = []
    const walk = async (root) => {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const full = join(root, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.name.endsWith('.json')) jsonFiles.push(full)
      }
    }
    await walk(stats.dir)
    const dataFiles = jsonFiles.filter((file) => !file.endsWith('index.json'))
    assert.equal(dataFiles.length, 5)
    await writeFile(dataFiles[0], '{broken-json')
    // Drop L1 so the corrupted L2 entry is actually read
    await engine.workstudio.commands['pdf.ocrCacheClear'].run({ scope: 'memory' }, ctx)
    let missed = false
    for (const result of results) {
      const got = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
        {
          query: JSON.stringify({
            identity: result.identity,
            requested: { engine: result.engine, render: result.render },
          }),
        },
        ctx,
      )
      if (got.hit === 'miss') {
        missed = true
        break
      }
    }
    assert.equal(missed, true)
    stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.disk.entries, 4)

    // Reindex: delete all index.json and verify lookup rebuilds from shard files
    const indexFiles = jsonFiles.filter((file) => file.endsWith('index.json'))
    for (const file of indexFiles) if (existsSync(file)) await rm(file)
    let hitAfterRebuild = false
    for (const result of results) {
      const got = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
        {
          query: JSON.stringify({
            identity: result.identity,
            requested: { engine: result.engine, render: result.render },
          }),
        },
        ctx,
      )
      if (got.hit === 'exact') {
        hitAfterRebuild = true
        break
      }
    }
    assert.equal(hitAfterRebuild, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache can be disabled via settings (rollback path)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-off-'))
  try {
    activate(dir, { cache: { enabled: false } })
    const fixture = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const bytes = new Uint8Array(await readFile(fixture))
    const info = await pageInfoOf(bytes)
    const identity = buildOcrIdentity({
      documentFingerprint: sha256Hex(bytes),
      pageIndex: 0,
      page: info,
      languages: ['chi_sim', 'eng'],
    })
    const result = resultOf({
      identity,
      page: info,
      engineMeta: rendererEngine(),
      render: rendererRender,
      lines: [{ text: 'CACHE OFF TEST', bbox: [0, 0, 100, 20] }],
    })
    const put = await engine.workstudio.commands['pdf.ocrCachePut'].run(
      { ref: fixture.href, result: JSON.stringify(result) },
      contextFor(),
    )
    assert.equal(put.stored, 'skipped')
    assert.equal(put.reason, 'disabled')
    const get = await engine.workstudio.commands['pdf.ocrCacheGet'].run(
      {
        query: JSON.stringify({
          identity,
          requested: { engine: result.engine, render: result.render },
        }),
      },
      contextFor(),
    )
    assert.equal(get.hit, 'miss')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('FU-04 real encrypted PDF fixture: password OCR succeeds, L1 only, no disk shard; wrong password rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-cache-real-enc-'))
  const previousCmd = process.env.WORKSTUDIO_PDF_OCR_CMD
  const previousPreprocess = process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
  const previousAdaptive = process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
  delete process.env.WORKSTUDIO_PDF_OCR_CMD
  delete process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
  delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
  try {
    activate(dir)
    const ref = new URL(
      '../../../vendor/genoffice/apps/pdf/tests/fixtures/enc-r4-aes128.pdf',
      import.meta.url,
    ).href
    const ctx = contextFor()
    await assert.rejects(
      engine.workstudio.commands['pdf.read'].run(
        { ref, what: 'text', page: 1, password: 'wrong-password' },
        ctx,
      ),
      /pdf\.encrypted|密码|password/i,
    )
    const text = await engine.workstudio.commands['pdf.read'].run(
      { ref, what: 'text', page: 1, ocr: true, forceOcr: true, password: 's3cret' },
      ctx,
    )
    assert.match(text, /Encrypted Edit Probe/)
    assert.match(text, /Second paragraph for text comparison/)
    const stats = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(stats.memory.encrypted, 1)
    assert.ok(stats.memory.entries >= 1)
    assert.equal(stats.disk.entries, 0)
    assert.equal(stats.disk.bytes, 0)
    assert.equal(existsSync(join(dir, 'ocr-cache', 'shards')), false)
    const cleared = await engine.workstudio.commands['pdf.ocrCacheClear'].run(
      { scope: 'memory' },
      ctx,
    )
    assert.ok(cleared.memoryRemoved >= 1)
    const after = await engine.workstudio.commands['pdf.ocrCacheStats'].run({}, ctx)
    assert.equal(after.memory.encrypted, 0)
    assert.equal(after.disk.entries, 0)
  } finally {
    if (previousCmd === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previousCmd
    if (previousPreprocess === undefined) delete process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
    else process.env.WORKSTUDIO_PDF_OCR_PREPROCESS = previousPreprocess
    if (previousAdaptive === undefined) delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
    else process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI = previousAdaptive
    await rm(dir, { recursive: true, force: true })
  }
})
