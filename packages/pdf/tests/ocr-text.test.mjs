import assert from 'node:assert/strict'
import test from 'node:test'
import { ocrPageOf, parseOcrRange } from '../dist/shared/ocr-text.mjs'
import { searchInIndex } from '../dist/shared/search.mjs'

test('OCR range is inclusive and limited to actual pages and 20 pages per run', () => {
  assert.deepEqual(parseOcrRange(' 2 ', '4', 4), [2, 3, 4])
  assert.equal(parseOcrRange('1', '20', 30).length, 20)
  for (const [first, last] of [['', '2'], ['2.1', '3'], ['0', '1'], ['4', '3'], ['1', '21'], ['25', '31']]) {
    assert.equal(parseOcrRange(first, last, 30), null)
  }
})

test('OCR words share the search and export text, with original PDF boxes on rotated pages', () => {
  const line = (words, y) => ({
    words: words.map((text, index) => ({
      text,
      bbox: { x0: 10 + 24 * index, y0: y, x1: 30 + 24 * index, y1: y + 12 },
    })),
  })
  const result = { blocks: [{ paragraphs: [{ lines: [
    line(['设备', '编号', '：', 'TL', '-', '410'], 30),
    line(['Model', 'OK'], 50),
  ] }] }] }
  const ocr = ocrPageOf(result, 3, 600, 800, 90, (x, y) => [20 + y / 2, 40 + x / 2])
  assert.ok(ocr)
  assert.equal(ocr.entry.text, '设备编号： TL-410\nModel OK')
  assert.equal(ocr.layout.blocks[0].text, ocr.entry.text)
  assert.equal(ocr.words.map(({ text, separator }) => separator + text).join(''), ocr.entry.text)
  assert.equal(ocr.layout.source, 'ocr')
  const matches = searchInIndex([undefined, undefined, ocr.entry], '备编')
  assert.equal(matches.length, 1)
  assert.equal(matches[0].pageIndex, 2)
  assert.deepEqual(matches[0].rects, [[35, 45, 41, 55], [35, 57, 41, 67]])
  assert.equal(searchInIndex([ocr.entry], 'TL-410').length, 1)
  assert.equal(ocrPageOf({ blocks: null }, 1, 600, 800, 0, (x, y) => [x, y]), null)
})
