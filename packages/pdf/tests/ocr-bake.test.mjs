import assert from 'node:assert/strict'
import test from 'node:test'
import { ocrBakeLines } from '../dist/shared/ocr-bake.mjs'

function page(words) {
  return {
    entry: { text: '', lower: '', items: [] },
    layout: { page: 1, width: 100, height: 100, columns: 1, blocks: [], source: 'ocr' },
    words,
    rotation: 0,
  }
}

test('groups words into lines with union rect and separator', () => {
  const lines = ocrBakeLines(
    new Map([
      [
        1,
        page([
          { text: 'Hello', separator: ' ', rect: [10, 80, 40, 90] },
          { text: 'world', separator: ' ', rect: [42, 80, 72, 90] },
          { text: '第二行', separator: '', rect: [10, 60, 50, 72] },
        ]),
      ],
    ]),
  )
  assert.equal(lines.length, 2)
  assert.deepEqual(lines[0], { page: 1, text: 'Hello world', rect: [10, 80, 72, 90], fontSize: 8 })
  assert.equal(lines[1].text, '第二行')
  assert.ok(Math.abs(lines[1].fontSize - 9.6) < 1e-9)
})

test('ignores empty / invalid words and handles empty pages', () => {
  assert.deepEqual(ocrBakeLines(new Map()), [])
  const lines = ocrBakeLines(
    new Map([
      [1, page([
        { text: '   ', separator: ' ', rect: [0, 0, 10, 10] },
        { text: 'x', separator: ' ', rect: [10, 10, 10, 20] },
      ])],
    ]),
  )
  assert.deepEqual(lines, [])
})
