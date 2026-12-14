import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const { applyPdfEdits } = await import('../dist/shared/edit-apply.mjs')
const { readFormFields } = await import('../dist/shared/form-detect.mjs')
const { DEFAULT_STYLE } = await import('../dist/shared/annotations.mjs')
const text = await import(new URL(`../dist/text.js?edit-test=${Date.now()}`, import.meta.url))

const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Uint8Array.from(
  Buffer.from(PNG_1X1.split(',')[1], 'base64'),
)

async function basePdf() {
  const doc = await PDFDocument.create()
  doc.setTitle('Base')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const sizes = [
    [200, 300],
    [210, 310],
    [220, 320],
  ]
  sizes.forEach((size, index) => {
    const page = doc.addPage(size)
    page.drawText(`Page ${['One', 'Two', 'Three'][index]}`, {
      x: 20,
      y: size[1] - 40,
      size: 14,
      font,
      color: rgb(0, 0, 0),
    })
  })
  const field = doc.getForm().createTextField('person.name')
  field.setText('old')
  field.addToPage(doc.getPage(1), { x: 20, y: 20, width: 120, height: 20 })
  return new Uint8Array(await doc.save())
}

function style(overrides = {}) {
  return { ...DEFAULT_STYLE, ...overrides }
}

test('apply page ops + annotations + form + metadata + bates into new bytes', async () => {
  const base = await basePdf()
  const fields = await readFormFields(base)
  assert.deepEqual(
    fields.map((field) => [field.name, field.type, field.value, field.widgets[0].page]),
    [['person.name', 'text', 'old', 2]],
  )

  const edits = [
    {
      id: 'hl',
      kind: 'markup',
      markup: 'highlight',
      page: 1,
      author: 'tester',
      createdAt: 1,
      style: style({ opacity: 0.4 }),
      rects: [[20, 240, 120, 262]],
    },
    {
      id: 'txt',
      kind: 'text',
      page: 1,
      author: 'tester',
      createdAt: 2,
      style: style({ fontSize: 12 }),
      rect: [20, 150, 180, 180],
      text: 'Hello WS',
      align: 'left',
    },
    {
      id: 'ink',
      kind: 'ink',
      page: 2,
      author: 'tester',
      createdAt: 3,
      style: style({ strokeWidth: 2 }),
      strokes: [
        [
          [30, 30],
          [80, 70],
          [120, 40],
        ],
      ],
    },
    {
      id: 'img',
      kind: 'image',
      page: 1,
      author: 'tester',
      createdAt: 4,
      style: style(),
      rect: [120, 60, 160, 100],
      dataUrl: PNG_1X1,
    },
    {
      id: 'stamp',
      kind: 'stamp',
      page: 1,
      author: 'tester',
      createdAt: 5,
      style: style({ fontSize: 14, color: [0.7, 0.1, 0.1] }),
      rect: [40, 90, 160, 120],
      text: 'APPROVED',
    },
  ]

  const { bytes, report } = await applyPdfEdits(base, {
    edits,
    pageOps: [
      { op: 'rotate', pages: [2], degrees: 90 },
      { op: 'delete', pages: [3] },
    ],
    form: { 'person.name': { field: 'person.name', type: 'text', value: 'Ada' } },
    metadata: { title: 'Edited', author: 'Tester', keywords: ['a', 'b'] },
    bates: {
      prefix: 'WS-',
      start: 1,
      digits: 6,
      position: 'bottom-right',
      margin: 20,
      fontSize: 8,
      color: [0.1, 0.1, 0.1],
    },
    flattenForms: false,
    now: new Date('2026-01-02T00:00:00Z'),
  })

  assert.equal(report.pages, 2)
  assert.equal(report.drawn, 5)
  assert.equal(report.forms.filled, 1)
  assert.equal(report.bates, 2)
  assert.equal(report.metadata, true)
  assert.deepEqual(report.pageMap, { 1: 1, 2: 2, 3: null })

  const out = await PDFDocument.load(bytes)
  assert.equal(out.getPageCount(), 2)
  assert.equal(out.getPage(0).getRotation().angle, 0)
  assert.equal(out.getPage(1).getRotation().angle, 90)
  assert.equal(out.getTitle(), 'Edited')
  assert.equal(out.getAuthor(), 'Tester')
  assert.equal(out.getKeywords(), 'a b')
  assert.equal(out.getForm().getTextField('person.name').getText(), 'Ada')

  const dir = await mkdtemp(join(tmpdir(), 'pdf-edit-'))
  try {
    const path = join(dir, 'edited.pdf')
    await writeFile(path, bytes)
    const extracted = await text.handleTask({
      kind: 'text',
      path,
      pages: 'all',
      maxPages: 10,
      maxChars: 50_000,
      perPageChars: 50_000,
    })
    const all = extracted.pages.map((page) => page.text).join('\n')
    assert.match(all, /Page One/)
    assert.match(all, /Hello WS/)
    assert.match(all, /WS-000001/)
    assert.match(all, /WS-000002/)
    assert.doesNotMatch(all, /Page Three/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('flattenForms removes the AcroForm fields', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    form: { 'person.name': { field: 'person.name', type: 'text', value: 'Ada' } },
    flattenForms: true,
  })
  const out = await PDFDocument.load(bytes)
  assert.equal(out.getForm().getFields().length, 0)
})

test('CJK text uses the rasterizer callback and keeps the fallback path safe', async () => {
  const base = await basePdf()
  let captured = null
  const { bytes } = await applyPdfEdits(base, {
    edits: [
      {
        id: 'cjk',
        kind: 'text',
        page: 1,
        author: 'tester',
        createdAt: 1,
        style: style({ fontSize: 12 }),
        rect: [20, 120, 180, 160],
        text: '中文批注',
        align: 'left',
      },
    ],
    rasterizeText: async (input) => {
      captured = input
      return PNG_BYTES
    },
  })
  assert.ok(captured)
  assert.deepEqual(captured.lines, ['中文批注'])
  assert.ok(captured.width > 100)
  const out = await PDFDocument.load(bytes)
  assert.equal(out.getPageCount(), 3)
})

test('unsupported image data URL is reported, not fatal', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [
      {
        id: 'bad',
        kind: 'image',
        page: 1,
        author: 'tester',
        createdAt: 1,
        style: style(),
        rect: [10, 10, 60, 60],
        dataUrl: 'data:image/webp;base64,AAAA',
      },
    ],
  })
  assert.ok(report.warnings.some((warning) => warning.includes('image')))
  const out = await PDFDocument.load(bytes)
  assert.equal(out.getPageCount(), 3)
})

test('extract can duplicate pages; remap keeps the first occurrence', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    pageOps: [{ op: 'extract', pages: [2, 2, 1] }],
  })
  assert.deepEqual(report.pageMap, { 1: 3, 2: 1, 3: null })
  const out = await PDFDocument.load(bytes)
  assert.equal(out.getPageCount(), 3)
  assert.equal(out.getPage(0).getSize().height, 310)
  assert.equal(out.getPage(1).getSize().height, 310)
  assert.equal(out.getPage(2).getSize().height, 300)
})

test('deleting the page that owns the only widget removes the field', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    pageOps: [{ op: 'delete', pages: [2] }],
  })
  const out = await PDFDocument.load(bytes)
  assert.equal(out.getPageCount(), 2)
  assert.equal(out.getForm().getFields().length, 0)
})

test('bakes Latin OCR lines as invisible searchable text', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    ocrTexts: [
      { page: 1, text: 'OCR HELLO', rect: [20, 150, 180, 170], fontSize: 12 },
      { page: 1, text: '中文跳过', rect: [20, 120, 180, 140], fontSize: 12 },
    ],
  })
  assert.equal(report.ocrText, 1)
  assert.ok(report.warnings.some((warning) => warning.includes('non-Latin')))
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-bake-'))
  try {
    const path = join(dir, 'ocr.pdf')
    await writeFile(path, bytes)
    const extracted = await text.handleTask({
      kind: 'text',
      path,
      pages: 'all',
      maxPages: 10,
      maxChars: 50_000,
      perPageChars: 50_000,
    })
    assert.match(extracted.pages[0].text, /OCR HELLO/)
    assert.doesNotMatch(extracted.pages[0].text, /中文跳过/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
