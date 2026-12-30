import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const engine = await import(new URL(`../dist/engine.js?test=${Date.now()}`, import.meta.url))

async function makePdf(dir) {
  const doc = await PDFDocument.create()
  doc.setTitle('Demo PDF')
  doc.setAuthor('Tester')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const text of ['Hello WorkStudio PDF text', 'Second page revenue report']) {
    const page = doc.addPage([595, 842])
    page.drawText(text, { x: 60, y: 760, size: 18, font, color: rgb(0, 0, 0) })
  }
  const bytes = await doc.save()
  const path = join(dir, 'demo.pdf')
  await writeFile(path, bytes)
  return { path, ref: pathToFileURL(path).href, bytes }
}

function contextFor(write) {
  return {
    fs: {
      read: async (ref) => new Uint8Array(await readFile(new URL(ref))),
      write: write ?? (async () => undefined),
    },
    access: {},
    settings: { get: () => undefined, watch: () => () => undefined },
    credentials: {},
    changed: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
}

function activate(saveTarget) {
  const scope = {
    pluginId: 'pdf',
    dataDir: tmpdir(),
    tempDir: tmpdir(),
    settings: { get: (_k, fallback) => fallback, set: () => undefined, watch: () => () => undefined },
    secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
    credentials: {},
    events: { emit: () => undefined },
    files: {
      resolveInput: () => {
        throw new Error('not used')
      },
      resolveSave: (token) => {
        if (token !== 'save:test') throw new Error('bad token')
        return saveTarget
      },
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
  engine.workstudio.lifecycle?.activate?.(scope)
}


test('engine rewrites text content streams through pdfium', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-editText-'))
  try {
    const { bytes } = await makePdf(dir)
    const commands = engine.workstudio.commands
    const result = await commands['pdf.editText'].run({
      base64: Buffer.from(bytes).toString('base64'),
      edits: JSON.stringify([
        {
          pageIndex: 0,
          rect: [55, 740, 350, 785],
          oldText: 'Hello WorkStudio PDF text',
          newText: 'Hello edited PDF text',
          fontSize: 18,
        },
      ]),
    })
    assert.deepEqual(result.skipped, [])
    const out = Buffer.from(result.bytes, 'base64')
    assert.ok(out.byteLength > 0)
    assert.notEqual(out.toString('base64'), Buffer.from(bytes).toString('base64'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('engine exposes the read + apply SDK contract', () => {
  const commands = engine.workstudio.commands ?? {}
  assert.deepEqual(Object.keys(commands).sort(), [
    'pdf.apply',
    'pdf.blank',
    'pdf.chunk',
    'pdf.convert',
    'pdf.convertBytes',
    'pdf.editImages',
    'pdf.editText',
    'pdf.editTextInserts',
    'pdf.imposePrint',
    'pdf.listPageImages',
    'pdf.load',
    'pdf.ocrCacheClear',
    'pdf.ocrCacheGet',
    'pdf.ocrCachePut',
    'pdf.ocrCacheStats',
    'pdf.ocrJob',
    'pdf.pageImagePng',
    'pdf.pagePreview',
    'pdf.read',
    'pdf.saveCopy',
    'pdf.shrink',
    'pdf.validateTextEdits',
  ])
  for (const name of ['pdf.read', 'pdf.convert', 'pdf.apply']) {
    assert.equal(commands[name].expose?.agent, true)
  }
  for (const name of ['pdf.load', 'pdf.chunk', 'pdf.saveCopy', 'pdf.editText', 'pdf.editTextInserts', 'pdf.editImages', 'pdf.listPageImages', 'pdf.ocrCacheClear', 'pdf.ocrCacheGet', 'pdf.ocrCachePut', 'pdf.ocrCacheStats', 'pdf.ocrJob', 'pdf.pageImagePng', 'pdf.pagePreview', 'pdf.shrink', 'pdf.blank', 'pdf.imposePrint', 'pdf.validateTextEdits', 'pdf.convertBytes']) {
    assert.notEqual(commands[name].expose?.agent, true)
  }
  assert.ok(engine.workstudio.resources?.pdf)
  assert.notEqual(engine.workstudio.events, true)
})

test('load / chunk / read / saveCopy round-trip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-plugin-'))
  try {
    const { path, ref, bytes } = await makePdf(dir)
    const ctx = contextFor()
    const commands = engine.workstudio.commands

    const loaded = await commands['pdf.load'].run({ ref }, ctx)
    assert.equal(loaded.name, 'demo.pdf')
    assert.equal(loaded.size, bytes.byteLength)
    assert.equal(loaded.inline, true)
    assert.ok(loaded.bytes instanceof Uint8Array)
    assert.equal(loaded.meta.pageCount, 2)
    assert.equal(loaded.meta.title, 'Demo PDF')

    const chunk = await commands['pdf.chunk'].run(
      { ref, start: 0, length: 16, hash: loaded.hash },
      ctx,
    )
    assert.equal(chunk.hash, loaded.hash)
    assert.deepEqual([...chunk.bytes], [...bytes.subarray(0, 16)])

    const context = await commands['pdf.read'].run({ ref, what: 'context' }, ctx)
    assert.match(context, /pages=2/)
    assert.match(context, /title: Demo PDF/)

    const text = await commands['pdf.read'].run({ ref, what: 'text', page: 1 }, ctx)
    assert.match(text, /Hello WorkStudio PDF text/)

    const found = await commands['pdf.read'].run(
      { ref, what: 'find', query: 'revenue' },
      ctx,
    )
    assert.equal(found.hits[0].page, 2)
    assert.match(found.hits[0].match, /revenue/)
    assert.equal(found.complete, true)

    const blocks = await commands['pdf.read'].run({ ref, what: 'blocks', page: 1 }, ctx)
    assert.equal(blocks.pages[0].page, 1)
    assert.ok(blocks.pages[0].blocks.some((block) => block.text.includes('Hello')))
    assert.equal(blocks.complete, true)

    const blocksMd = await commands['pdf.read'].run(
      { ref, what: 'blocks', page: 1, format: 'md' },
      ctx,
    )
    assert.match(blocksMd, /## page 1/)
    assert.match(blocksMd, /Hello WorkStudio/)

    const regexHit = await commands['pdf.read'].run(
      { ref, what: 'find', query: 'Rev.nue', mode: 'regex' },
      ctx,
    )
    assert.equal(regexHit.hits.length, 1)
    assert.equal(regexHit.hits[0].page, 2)
    assert.equal(regexHit.hits[0].source, 'text-layer')

    const noHit = await commands['pdf.read'].run(
      { ref, what: 'find', query: 'Revenue', wholeWord: true, caseSensitive: true },
      ctx,
    )
    assert.equal(noHit.hits.length, 0)
    assert.equal(noHit.complete, true)

    const outline = await commands['pdf.read'].run({ ref, what: 'outline' }, ctx)
    assert.equal(typeof outline, 'string')

    const pages = await commands['pdf.read'].run({ ref, what: 'pages' }, ctx)
    assert.match(pages, /p\.1: 595×842/)

    const target = join(dir, 'copy.pdf')
    activate(target)
    const saved = await commands['pdf.saveCopy'].run(
      { ref, token: 'save:test', bytes: new Uint8Array(bytes) },
      ctx,
    )
    assert.equal(saved.ok, true)
    assert.deepEqual(new Uint8Array(await readFile(target)), new Uint8Array(bytes))

    // resources.pdf：read 元数据、grep 页文本、open 透传 locator。
    const resource = engine.workstudio.resources.pdf
    const items = await resource.read(ref)
    assert.equal(items[0].locator, 'pdf:doc')
    assert.equal(items[0].pageCount, 2)
    assert.equal(items[0].title, 'Demo PDF')

    // fullText 投影：每页一条 pdf:page:N，搜索插件据此建 segments。
    const projected = await resource.read(ref, { fullText: true, limit: 2, offset: 1 })
    assert.deepEqual(
      projected.map((item) => item.locator),
      ['pdf:page:1', 'pdf:page:2'],
    )
    assert.match(projected[0].text, /Hello WorkStudio/)
    assert.match(projected[1].text, /revenue/)

    const hits = await resource.grep(ref, 'revenue')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].locator, 'pdf:page:2')

    const opened = await resource.open(ref, 'pdf:page:2')
    assert.deepEqual(opened, { ref, locator: 'pdf:page:2' })

    // 非 PDF 拒绝。
    const bad = join(dir, 'bad.pdf')
    await writeFile(bad, 'not a pdf')
    await assert.rejects(
      commands['pdf.load'].run({ ref: pathToFileURL(bad).href }, ctx),
      /不是有效的 PDF/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('offline OCR finds a scan before opening the viewer and returns a word-level highlight', async () => {
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  delete process.env.WORKSTUDIO_PDF_OCR_CMD
  const dir = await mkdtemp(join(tmpdir(), 'pdf-offline-ocr-'))
  try {
    const sample = new URL('./fixtures/ocr-acceptance.pdf', import.meta.url)
    const fixture = await readFile(sample)
    const ref = sample.href
    const read = (input) => engine.workstudio.commands['pdf.read'].run({ ref, ...input }, contextFor())
    const info = await read({ what: 'context' })
    assert.match(info, /textLayer=absent/)
    assert.match(info, /ocrAvailable=true\nocrEngine=tesseract-wasm/)
    assert.match(await read({ what: 'text', page: 1, ocr: true }), /设备编号: TL-410/)
    const found = await read({ what: 'find', page: 1, query: 'TL-410', ocr: true })
    assert.equal(found.hits.length, 1)
    const hit = found.hits[0]
    assert.equal(hit.source, 'ocr')
    assert.equal(hit.match, 'TL-410')
    assert.match(hit.before, /设备编号:/)
    assert.equal(hit.rects.length, 1)
    assert.match(hit.locator, /^pdf:page:1@[\d.,]+$/)
    assert.ok(hit.bbox[2] - hit.bbox[0] < 200)
    assert.deepEqual(await engine.workstudio.resources.pdf.open(ref, hit.locator), { ref, locator: hit.locator })

    const cropped = await PDFDocument.load(fixture)
    cropped.getPage(0).setCropBox(32, 24, 700, 330)
    cropped.addPage([800, 400])
    const croppedFile = join(dir, 'cropped.pdf')
    await writeFile(croppedFile, await cropped.save())
    const comparison = await read({ ref: pathToFileURL(croppedFile).href, what: 'find', fromPage: 1, query: 'TL-410', ocr: true })
    assert.equal(comparison.scanned, 2)
    assert.equal(comparison.failedPages, undefined)
    assert.equal(comparison.hits.length, 1)
    assert.ok(hit.bbox.every((value, index) => Math.abs(comparison.hits[0].bbox[index] - value) < 4))
    assert.deepEqual(await readFile(sample), fixture)
  } finally {
    if (previous !== undefined) process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('OCR field search keeps a highlight for a label whose identifier is too blurry to read', async () => {
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  delete process.env.WORKSTUDIO_PDF_OCR_CMD
  const ref = new URL('./fixtures/ocr-blurred-acceptance.pdf', import.meta.url).href
  const read = (input) => engine.workstudio.commands['pdf.read'].run({ ref, ...input }, contextFor())
  try {
    const options = { what: 'find', fromPage: 1, query: '设备编号', ocr: true }
    const found = await read({ ...options, mode: 'field' })
    const labels = await read(options)
    assert.equal(found.scanned, 3)
    assert.equal(found.complete, true)
    assert.deepEqual(found.hits.map(({ page, field }) => ({ page, field })), [
      { page: 2, field: { status: 'recognized', value: 'BK-716' } },
      { page: 3, field: { status: 'unrecognized', message: '未能识别，需人工核对' } },
    ])
    assert.equal(found.hits[0].match, 'BK-716')
    const unreadable = found.hits[1]
    assert.equal(unreadable.match, '设备编号')
    assert.ok(unreadable.rects.length > 0)
    assert.match(unreadable.locator, /^pdf:page:3@/)
    assert.equal(unreadable.locator, labels.hits.find(({ page }) => page === 3).locator)
    assert.deepEqual(await engine.workstudio.resources.pdf.open(ref, unreadable.locator), { ref, locator: unreadable.locator })
  } finally {
    if (previous !== undefined) process.env.WORKSTUDIO_PDF_OCR_CMD = previous
  }
})

test('an explicitly configured OCR command still overrides the bundled engine', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-'))
  const script = join(dir, 'fake-ocr.mjs')
  await writeFile(
    script,
    `let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  process.stdout.write(JSON.stringify({
    engine: 'fake-ocr',
    paperShare: 0.8,
    lines: [
      { text: 'Hello optical text', confidence: 0.92, box: [0.1, 0.8, 0.5, 0.05] },
      { text: 'Second optical line', confidence: 0.9, box: [0.1, 0.7, 0.5, 0.05] },
    ],
  }))
})
`,
  )
  const previous = process.env.WORKSTUDIO_PDF_OCR_CMD
  process.env.WORKSTUDIO_PDF_OCR_CMD = JSON.stringify([process.execPath, script])
  try {
    const { ref } = await makePdf(dir)
    const ctx = contextFor()
    const commands = engine.workstudio.commands

    const context = await commands['pdf.read'].run({ ref, what: 'context' }, ctx)
    assert.match(context, /ocrAvailable=true/)

    // ocr:true allows OCR when needed but keeps a sufficient native text layer.
    const native = await commands['pdf.read'].run(
      { ref, what: 'text', page: 1, ocr: true },
      ctx,
    )
    assert.match(native, /Hello WorkStudio PDF text/)
    assert.doesNotMatch(native, /ocr conf=/)

    const text = await commands['pdf.read'].run(
      { ref, what: 'text', page: 1, ocr: true, forceOcr: true },
      ctx,
    )
    assert.match(text, /ocr conf=0\.9/)
    assert.match(text, /Hello optical text/)
    assert.match(text, /Second optical line/)

    const blocks = await commands['pdf.read'].run(
      { ref, what: 'blocks', page: 1, ocr: true, forceOcr: true },
      ctx,
    )
    assert.equal(blocks.pages[0].source, 'ocr')
    assert.ok(blocks.pages[0].confidence > 0.5)
    assert.ok(blocks.pages[0].blocks.some((block) => block.text.includes('Hello optical')))

    const found = await commands['pdf.read'].run(
      { ref, what: 'find', page: 1, query: 'optical', ocr: true, forceOcr: true },
      ctx,
    )
    assert.equal(found.hits.length, 2)
    assert.equal(found.hits[0].source, 'ocr')
    assert.ok(found.hits[0].bbox)
    assert.ok(found.hits[0].confidence > 0.5)
  } finally {
    if (previous === undefined) delete process.env.WORKSTUDIO_PDF_OCR_CMD
    else process.env.WORKSTUDIO_PDF_OCR_CMD = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('pdf.apply updates forms / page ops / metadata and supports target + dryRun', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-apply-'))
  try {
    const { path, ref, bytes } = await makePdf(dir)
    const withForm = await PDFDocument.load(bytes)
    const field = withForm.getForm().createTextField('person.name')
    field.setText('old')
    field.addToPage(withForm.getPage(1), { x: 50, y: 50, width: 120, height: 20 })
    await writeFile(path, await withForm.save())

    const ctx = contextFor(async (target, data) => {
      await writeFile(new URL(target), data)
    })
    const commands = engine.workstudio.commands

    const forms = await commands['pdf.read'].run({ ref, what: 'forms' }, ctx)
    assert.match(forms, /person\.name/)
    assert.match(forms, /text/)
    assert.match(forms, /old/)

    const applied = await commands['pdf.apply'].run(
      {
        ref,
        ops: JSON.stringify([
          { op: 'rotate', pages: [2], degrees: 90 },
          { op: 'delete', pages: [1] },
        ]),
        form: JSON.stringify({ 'person.name': 'Ada' }),
        metadata: JSON.stringify({ title: 'Applied', author: 'Agent' }),
      },
      ctx,
    )
    assert.equal(applied.pages, 1)
    assert.equal(applied.forms.filled, 1)
    assert.equal(applied.warnings.length, 0)

    const out = await PDFDocument.load(await readFile(path))
    assert.equal(out.getPageCount(), 1)
    assert.equal(out.getPage(0).getRotation().angle, 90)
    assert.equal(out.getTitle(), 'Applied')
    assert.equal(out.getAuthor(), 'Agent')
    assert.equal(out.getForm().getTextField('person.name').getText(), 'Ada')

    // dryRun 不写盘
    const before = await readFile(path)
    const dry = await commands['pdf.apply'].run(
      { ref, dryRun: true, metadata: JSON.stringify({ title: 'Not written' }) },
      ctx,
    )
    assert.equal(dry.dryRun, true)
    assert.deepEqual(new Uint8Array(await readFile(path)), new Uint8Array(before))

    // target = 另存到新文件
    const targetPath = join(dir, 'copy.pdf')
    const targetRef = pathToFileURL(targetPath).href
    const copied = await commands['pdf.apply'].run(
      { ref, target: targetRef, metadata: JSON.stringify({ title: 'Copy' }) },
      ctx,
    )
    assert.equal(copied.target, targetRef)
    assert.equal((await PDFDocument.load(await readFile(targetPath))).getTitle(), 'Copy')

    // baseHash 不一致拒写
    await assert.rejects(
      () => commands['pdf.apply'].run({ ref, baseHash: 'deadbeef' }, ctx),
      /command\.stale/,
    )

    // 非法 ops 报 invalid，而不是写坏文件
    const snapshot = await readFile(path)
    await assert.rejects(
      () => commands['pdf.apply'].run(
        { ref, ops: JSON.stringify([{ op: 'delete', pages: [1, 2, 3] }]) },
        ctx,
      ),
      /页码|超出范围|不能删除/,
    )
    assert.deepEqual(new Uint8Array(await readFile(path)), new Uint8Array(snapshot))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('engine exposes blank / shrink / impose / image / insert helpers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-helpers-'))
  try {
    const { bytes } = await makePdf(dir)
    const commands = engine.workstudio.commands
    const base64 = Buffer.from(bytes).toString('base64')

    const blank = await commands['pdf.blank'].run({})
    assert.ok(Buffer.from(blank.bytes, 'base64').toString('latin1').startsWith('%PDF'))

    const shrunk = await commands['pdf.shrink'].run({ base64 })
    assert.ok(shrunk.bytesAfter > 0)
    assert.ok(Buffer.from(shrunk.bytes, 'base64').toString('latin1').startsWith('%PDF'))

    const layout = {
      mode: 'multiple', sizing: 'fit', customScale: 100, perSheet: 2,
      order: 'horizontal', pageBorder: false, bookletSubset: 'both', binding: 'left',
      orientation: 'auto', paper: 'document', reverse: false, markups: true,
      posterScale: 200, posterOverlap: 0, posterCutMarks: false, posterLabels: false,
    }
    const imposed = await commands['pdf.imposePrint'].run({
      base64, layout: JSON.stringify(layout),
    })
    assert.ok(Buffer.from(imposed.bytes, 'base64').toString('latin1').startsWith('%PDF'))

    const images = await commands['pdf.listPageImages'].run({ base64 })
    assert.deepEqual(images.images, [])

    const inserted = await commands['pdf.editTextInserts'].run({
      base64,
      inserts: JSON.stringify([
        { pageIndex: 0, origin: [60, 700], text: 'OCR 中文', fontSize: 12, color: [0, 0, 0], invisible: true },
      ]),
    })
    if (inserted.skipped.length === 0) {
      assert.ok(Buffer.from(inserted.bytes, 'base64').toString('latin1').startsWith('%PDF'))
    } else {
      // Inserting text embeds a face installed on the machine that covers every
      // character. Windows/macOS desktops have CJK faces; a bare Linux runner
      // may not. A missing face is reported as a skip with a reason, not a throw.
      assert.equal(inserted.skipped.length, 1)
      assert.equal(inserted.skipped[0].editIndex, 0)
      assert.match(String(inserted.skipped[0].reason), /no available font can draw/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
