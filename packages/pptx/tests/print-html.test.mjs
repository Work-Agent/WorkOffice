import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// shared/print-html.ts is pure string building; bundle it and check the sheet
// geometry the print dialog and the hidden print window both rely on.
const entry = fileURLToPath(new URL('../src/shared/print-html.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const print = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const {
  printThumbnailsPerPage,
  printPageCount,
  printPageSizeIn,
  buildPrintDocumentHtml,
  parsePrintRange,
  currentRangeIndices,
  normalizePrintRatio,
} = print

const srcs = (n) => Array.from({ length: n }, (_, i) => `blob:page-${i}`)

test('thumbnails per sheet covers every handout layout', () => {
  assert.equal(printThumbnailsPerPage('full'), 1)
  assert.equal(printThumbnailsPerPage('notes'), 1)
  assert.equal(printThumbnailsPerPage('handout2'), 2)
  assert.equal(printThumbnailsPerPage('handout3'), 3)
  assert.equal(printThumbnailsPerPage('handout4'), 4)
  assert.equal(printThumbnailsPerPage('handout6'), 6)
  assert.equal(printThumbnailsPerPage('handout9'), 9)
})

test('page count rounds up for every layout', () => {
  assert.equal(printPageCount(9, 'handout4'), 3)
  assert.equal(printPageCount(9, 'handout9'), 1)
  assert.equal(printPageCount(10, 'handout9'), 2)
  assert.equal(printPageCount(3, 'notes'), 3)
})

test('paper size follows orientation for handouts and the slide ratio for full pages', () => {
  assert.deepEqual(printPageSizeIn('full', 'landscape', 16 / 9), { width: 13.333, height: 7.5 })
  const portrait = printPageSizeIn('handout4', 'portrait', 16 / 9)
  const landscape = printPageSizeIn('handout9', 'landscape', 16 / 9)
  assert.ok(portrait.height > portrait.width)
  assert.ok(landscape.width > landscape.height)
  assert.equal(portrait.width, 8.27)
  assert.equal(portrait.height, 11.69)
})

test('handout4 and handout9 emit the right grid classes and cells', () => {
  const h4 = buildPrintDocumentHtml({ srcs: srcs(4), ratio: 16 / 9, layout: 'handout4' })
  assert.match(h4, /class="page handout h4"/)
  assert.match(h4, /grid-template-columns: 1fr 1fr/)
  assert.match(h4, /grid-template-rows: 1fr 1fr/)
  assert.equal((h4.match(/class="cell"/g) ?? []).length, 4)

  const h9 = buildPrintDocumentHtml({ srcs: srcs(9), ratio: 16 / 9, layout: 'handout9' })
  assert.match(h9, /class="page handout h9"/)
  assert.match(h9, /grid-template-columns: 1fr 1fr 1fr/)
  assert.equal((h9.match(/class="cell"/g) ?? []).length, 9)
})

test('print order swaps the grid flow without changing the page count', () => {
  const horizontal = buildPrintDocumentHtml({
    srcs: srcs(6),
    ratio: 16 / 9,
    layout: 'handout6',
    orientation: 'landscape',
    order: 'horizontal',
  })
  const vertical = buildPrintDocumentHtml({
    srcs: srcs(6),
    ratio: 16 / 9,
    layout: 'handout6',
    orientation: 'landscape',
    order: 'vertical',
  })
  assert.match(horizontal, /grid-auto-flow: row/)
  assert.match(vertical, /grid-auto-flow: column/)
  assert.equal((horizontal.match(/<img /g) ?? []).length, 6)
  assert.equal((vertical.match(/<img /g) ?? []).length, 6)
})

test('notes pages carry the notes text, full pages honor the frame option', () => {
  const notes = buildPrintDocumentHtml({
    srcs: srcs(2),
    ratio: 16 / 9,
    layout: 'notes',
    notes: ['first note', 'second <note>'],
  })
  assert.match(notes, /class="page notes"/)
  assert.match(notes, /first note/)
  assert.match(notes, /second &lt;note&gt;/)

  const framed = buildPrintDocumentHtml({ srcs: srcs(1), ratio: 16 / 9, layout: 'full', frame: true })
  assert.match(framed, /\.page\.full > img \{ border: 1px solid #bbb; \}/)
})

test('ranges and ratio normalization keep the printout sane', () => {
  assert.deepEqual(parsePrintRange('1,3,5-6', 6), [0, 2, 4, 5])
  assert.equal(parsePrintRange('0', 6), null)
  assert.equal(parsePrintRange('7', 6), null)
  assert.deepEqual(currentRangeIndices(2, 6), [2])
  assert.deepEqual(currentRangeIndices(6, 6), [])
  assert.equal(normalizePrintRatio(0), 16 / 9)
  assert.equal(normalizePrintRatio(100), 5)
  assert.equal(normalizePrintRatio(4 / 3), 4 / 3)
})
