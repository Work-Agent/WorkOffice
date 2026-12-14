import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib'

const { applyPdfEdits } = await import('../dist/shared/edit-apply.mjs')
const { DEFAULT_STYLE } = await import('../dist/shared/annotations.mjs')

async function basePdf() {
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  doc.addPage([310, 410])
  doc.addPage([320, 420])
  return new Uint8Array(await doc.save())
}

function link(overrides) {
  return {
    id: `l-${Math.random()}`,
    kind: 'link',
    page: 1,
    author: 'tester',
    createdAt: 1,
    style: { ...DEFAULT_STYLE },
    rect: [20, 100, 120, 120],
    ...overrides,
  }
}

test('writes URL and internal-page link annotations', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [
      link({ id: 'url', url: 'https://example.com/a?b=1' }),
      link({ id: 'dest', page: 2, destPage: 3, rect: [30, 200, 90, 220] }),
    ],
  })
  assert.equal(report.drawn, 2)
  assert.equal(report.warnings.length, 0)

  const doc = await PDFDocument.load(bytes)
  const first = doc.getPage(0).node.Annots()
  const second = doc.getPage(1).node.Annots()
  assert.ok(first instanceof PDFArray)
  assert.equal(first.size(), 1)
  assert.equal(second.size(), 1)

  const urlAnnot = doc.context.lookup(first.get(0), PDFDict)
  assert.equal(urlAnnot.lookup(PDFName.of('Subtype'), PDFName).asString(), '/Link')
  const action = urlAnnot.lookup(PDFName.of('A'), PDFDict)
  assert.equal(action.lookup(PDFName.of('S'), PDFName).asString(), '/URI')
  assert.equal(action.lookup(PDFName.of('URI'), PDFString).decodeText(), 'https://example.com/a?b=1')
  assert.deepEqual(urlAnnot.lookup(PDFName.of('Rect'), PDFArray).asArray().map((v) => Number(v.toString())), [20, 100, 120, 120])

  const destAnnot = doc.context.lookup(second.get(0), PDFDict)
  const dest = destAnnot.lookup(PDFName.of('Dest'), PDFArray)
  assert.equal(dest.get(0).toString(), doc.getPage(2).ref.toString())
  assert.equal(dest.get(1).toString(), '/Fit')
})

test('a link without url or destPage is reported, not fatal', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [link({ id: 'empty' })],
  })
  assert.ok(report.warnings.some((warning) => warning.includes('missing url')))
  const doc = await PDFDocument.load(bytes)
  assert.equal(doc.getPage(0).node.Annots(), undefined)
})

test('link rect is normalized before writing', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    edits: [link({ id: 'rev', url: 'https://example.com', rect: [120, 120, 20, 100] })],
  })
  const doc = await PDFDocument.load(bytes)
  const annot = doc.context.lookup(doc.getPage(0).node.Annots().get(0), PDFDict)
  assert.deepEqual(
    annot.lookup(PDFName.of('Rect'), PDFArray).asArray().map((v) => Number(v.toString())),
    [20, 100, 120, 120],
  )
})
