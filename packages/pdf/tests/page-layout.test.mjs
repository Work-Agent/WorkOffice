import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import {
  cropPagesBytes,
  mergePagesBytes,
  replacePagesBytes,
  setPageSizeBytes,
  splitPagesBytes,
} from '../dist/shared/page-layout.mjs'

async function pdfWithPages(count, size = [300, 400]) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < count; i++) doc.addPage(size)
  return doc.save({ useObjectStreams: false })
}

test('mergePagesBytes: N-up combines consecutive pages onto one sheet', async () => {
  const src = await pdfWithPages(2)
  const merged = await mergePagesBytes(src, {
    perSheet: 2,
    direction: 'horizontal',
    separator: true,
  })
  const doc = await PDFDocument.load(merged)
  assert.equal(doc.getPageCount(), 1)
})

test('splitPagesBytes: one page grid-splits into perPage pages', async () => {
  const src = await pdfWithPages(1)
  const out = await splitPagesBytes(src, 4)
  const doc = await PDFDocument.load(out)
  assert.equal(doc.getPageCount(), 4)
})

test('setPageSizeBytes reshapes every page; cropPagesBytes shrinks the crop box', async () => {
  const src = await pdfWithPages(2, [300, 400])
  const resized = await setPageSizeBytes(src, 200, 200)
  const sized = await PDFDocument.load(resized)
  assert.equal(sized.getPage(0).getWidth(), 200)
  assert.equal(sized.getPage(0).getHeight(), 200)
  const cropped = await cropPagesBytes(resized, [0], { l: 0.25, t: 0.25, r: 0.75, b: 0.75 })
  const doc = await PDFDocument.load(cropped)
  assert.equal(doc.getPage(0).getCropBox().width, 100)
  assert.equal(doc.getPage(1).getCropBox().width, 200)
})

test('replacePagesBytes replaces selected pages with another PDF', async () => {
  const src = await pdfWithPages(3)
  const other = await pdfWithPages(1, [100, 200])
  const result = await replacePagesBytes(src, other, [1])
  const doc = await PDFDocument.load(result.merged)
  assert.equal(result.removed, 1)
  assert.equal(result.inserted, 1)
  assert.equal(doc.getPageCount(), 3)
  assert.equal(doc.getPage(1).getWidth(), 100)
})
