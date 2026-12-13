import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectLines,
  outlineFromLines,
  toOutlineNodes,
} from '../dist/shared/heading-outline.mjs'

const item = (str, x, y, size, hasEOL = false) => ({
  str,
  transform: [size, 0, 0, size, x, y],
  width: str.length * size * 0.5,
  height: size,
  hasEOL,
})

test('collectLines groups items by baseline and keeps the dominant size', () => {
  const lines = collectLines(
    [
      item('Intro', 60, 700, 10, true),
      item('Chapter One', 60, 760, 20, true),
      item('Body text continues', 60, 660, 10, true),
    ],
    0,
  )
  assert.deepEqual(
    lines.map((line) => [line.text, line.size, line.pageIndex]),
    [
      ['Intro', 10, 0],
      ['Chapter One', 20, 0],
      ['Body text continues', 10, 0],
    ],
  )
})

test('outlineFromLines builds nesting from size tiers', () => {
  const lines = [
    { pageIndex: 0, text: 'Big Title', size: 24, y: 760 },
    { pageIndex: 0, text: 'Section A', size: 16, y: 700 },
    { pageIndex: 0, text: 'body text here', size: 10, y: 680 },
    { pageIndex: 0, text: 'another body line', size: 10, y: 660 },
    { pageIndex: 0, text: 'and more body text', size: 10, y: 640 },
    { pageIndex: 1, text: 'Section B', size: 16, y: 760 },
    { pageIndex: 1, text: 'more body text', size: 10, y: 740 },
    { pageIndex: 1, text: 'still more body text', size: 10, y: 720 },
    { pageIndex: 1, text: 'final body text', size: 10, y: 700 },
  ]
  const nodes = outlineFromLines(lines)
  assert.ok(nodes)
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].title, 'Big Title')
  // 上游 dest[0] 是 0-based 页索引
  assert.equal(nodes[0].dest[0], 0)
  assert.deepEqual(
    nodes[0].items.map((child) => child.title),
    ['Section A', 'Section B'],
  )
  assert.equal(nodes[0].items[1].dest[0], 1)
})

test('outlineFromLines drops repeated running headers and gives up on prose', () => {
  const repeated = [
    { pageIndex: 0, text: 'Running Header', size: 20, y: 800 },
    { pageIndex: 1, text: 'Running Header', size: 20, y: 800 },
    { pageIndex: 2, text: 'Running Header', size: 20, y: 800 },
    { pageIndex: 0, text: 'Only Heading', size: 20, y: 760 },
  ]
  // 只剩一个标题，少于两个 → 不生成
  assert.equal(outlineFromLines(repeated), null)

  // 全是同样字号的正文行 → 没有标题层级
  const prose = Array.from({ length: 20 }, (_value, index) => ({
    pageIndex: Math.floor(index / 10),
    text: `line number ${index}`,
    size: 10,
    y: 700 - index,
    items: undefined,
  }))
  assert.equal(outlineFromLines(prose), null)
})

test('toOutlineNodes converts upstream dest/items to viewer page/children', () => {
  const nodes = toOutlineNodes([
    {
      title: ' Chapter   One ',
      dest: [2, { name: 'XYZ' }, null, 700, null],
      items: [{ title: 'Section', dest: [3, { name: 'XYZ' }, null, 600, null] }],
    },
    { title: '', url: 'https://example.com' },
  ])
  assert.equal(nodes.length, 2)
  assert.equal(nodes[0].title, 'Chapter One')
  assert.equal(nodes[0].page, 3)
  assert.equal(nodes[0].depth, 0)
  assert.equal(nodes[0].children[0].title, 'Section')
  assert.equal(nodes[0].children[0].page, 4)
  assert.equal(nodes[0].children[0].depth, 1)
  // 没有 dest（外链）的节点 page = null，标题空串回落为占位符
  assert.equal(nodes[1].page, null)
  assert.equal(nodes[1].title, '—')
  // id 全树唯一
  const ids = []
  const walk = (list) => list.forEach((node) => { ids.push(node.id); walk(node.children) })
  walk(nodes)
  assert.equal(new Set(ids).size, ids.length)
})
