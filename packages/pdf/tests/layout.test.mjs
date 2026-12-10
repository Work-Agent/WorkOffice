import assert from 'node:assert/strict'
import test from 'node:test'

const layout = await import(new URL(`../dist/shared/layout.mjs?test=${Date.now()}`, import.meta.url))

const item = (str, x, y, size, extra = {}) => ({
  str,
  transform: [size, 0, 0, size, x, y],
  width: str.length * size * 0.55,
  height: size,
  hasEOL: true,
  ...extra,
})

const page = (items) =>
  layout.layoutOfItems(items, 1, 595, 842)

test('buildPageLayout classifies a large first line as a heading', () => {
  const result = page([
    item('Annual Report', 60, 760, 24),
    item('The body text starts here.', 60, 700, 10),
    item('It continues on a second line.', 60, 680, 10),
  ])
  assert.equal(result.page, 1)
  assert.equal(result.columns, 1)
  const heading = result.blocks.find((block) => block.type === 'heading')
  assert.ok(heading)
  assert.equal(heading.text, 'Annual Report')
  assert.equal(heading.level, 1)
  assert.ok(result.blocks.some((block) => block.type === 'para' && /body text/.test(block.text)))
})

test('table detection accepts an aligned 3x3 text grid', () => {
  const items = []
  for (let row = 0; row < 3; row += 1) {
    const y = 520 - row * 22
    for (let col = 0; col < 3; col += 1) {
      items.push(item(`r${row}c${col}`, 60 + col * 110, y, 10))
    }
  }
  const result = page(items)
  const table = result.blocks.find((block) => block.type === 'table')
  assert.ok(table, 'expected a table block')
  assert.match(table.text, /r0c0/)
  assert.match(table.text, /r2c2/)
})

test('an empty page becomes an image-only figure block', () => {
  const result = page([])
  assert.equal(result.blocks.length, 1)
  assert.equal(result.blocks[0].type, 'figure')
  assert.deepEqual(result.blocks[0].bbox, [0, 0, 595, 842])
})
