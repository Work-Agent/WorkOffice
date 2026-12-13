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

test('two-column specifications stay between the heading and body in export order', () => {
  const result = page([
    item('规格说明', 60, 780, 22),
    ...[['参数', '值'], ['型号', 'TL-410'], ['防护等级', 'IP67']].flatMap(([a, b], row) => [
      item(a, 60, 720 - row * 19, 12), item(b, 240, 720 - row * 19, 12),
    ]),
    item('交付以实物为准。', 60, 620, 12),
  ])
  assert.deepEqual(result.blocks.map((block) => block.type), ['heading', 'table', 'para'])
  assert.equal(result.blocks[1].text, '参数\t值\n型号\tTL-410\n防护等级\tIP67')
})

test('aligned two-column prose stays prose', () => {
  const result = page([
    ...['第一段正文内容。', '第二段正文内容。', '第三段正文内容。'].flatMap((text, row) => [
      item(text, 50, 720 - row * 20, 12), item('此处是另一栏的完整段落。', 300, 720 - row * 20, 12),
    ]),
  ])
  assert.equal(result.blocks.some((block) => block.type === 'table'), false)
})

// ── 页面规则（真实表格线）校正列边界 ─────────────────────────────────

const pageEntry = (cells) => {
  let text = ''
  const items = []
  for (const cell of cells) {
    items.push({
      start: text.length,
      end: text.length + cell.text.length,
      x: cell.x,
      y: cell.y,
      w: cell.text.length * 5,
      h: 10,
    })
    text += cell.text
  }
  return { text, lower: text.toLowerCase(), items }
}

test('detectTables uses table rules to keep a column whose left edges drift', async () => {
  const tables = await import('../dist/shared/layout-tables.mjs')
  const cells = []
  const rows = [
    [60, 175, 280],
    [85, 175, 280],
    [60, 175, 280],
  ]
  rows.forEach((xs, row) => {
    xs.forEach((x, col) => {
      cells.push({ text: `r${row}c${col}`, x, y: 520 - row * 24 })
    })
  })
  const entry = pageEntry(cells)

  // 没有表格线：列 0 的左边界漂移 25pt（远超 0.6 字高），聚类拒绝成表
  assert.deepEqual(tables.detectTables(entry), [])

  // 有竖线：按真实区间分列，三列都保留
  const rules = [
    [60, 460, 60, 540],
    [160, 460, 160, 540],
    [270, 460, 270, 540],
    [300, 460, 300, 540],
  ]
  const detected = tables.detectTables(entry, rules)
  assert.equal(detected.length, 1)
  assert.deepEqual(detected[0].rows, [
    ['r0c0', 'r0c1', 'r0c2'],
    ['r1c0', 'r1c1', 'r1c2'],
    ['r2c0', 'r2c1', 'r2c2'],
  ])
})

test('detectTables falls back to clustering when rules are too few', async () => {
  const tables = await import('../dist/shared/layout-tables.mjs')
  const cells = []
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      cells.push({ text: `r${row}c${col}`, x: 60 + col * 110, y: 520 - row * 24 })
    }
  }
  const entry = pageEntry(cells)
  // 只有一条竖线：不足以定列 → 回退文本聚类，结果仍是一张表
  const detected = tables.detectTables(entry, [[200, 460, 200, 540]])
  assert.equal(detected.length, 1)
  assert.equal(detected[0].rows.length, 3)
})
