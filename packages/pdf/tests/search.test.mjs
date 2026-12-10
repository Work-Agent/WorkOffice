import assert from 'node:assert/strict'
import test from 'node:test'
import {
  foldCase,
  searchInIndex,
} from '../dist/shared/search.mjs'

function entry(text, items = []) {
  return { text, lower: foldCase(text), items }
}

function item(text, start, x, y, w, h) {
  return { start, end: start + text.length, x, y, w, h }
}

test('searchInIndex is case-insensitive by default', () => {
  const index = [entry('Hello World', [item('Hello World', 0, 0, 0, 100, 10)])]
  assert.equal(searchInIndex(index, 'hello').length, 1)
  assert.equal(searchInIndex(index, 'hello', { matchCase: true }).length, 0)
  assert.equal(searchInIndex(index, 'Hello', { matchCase: true }).length, 1)
})

test('whole-word matching rejects longer Latin words but allows CJK', () => {
  const latin = [entry('cat catalog', [item('cat catalog', 0, 0, 0, 100, 10)])]
  assert.equal(searchInIndex(latin, 'cat', { wholeWord: true }).length, 1)
  const cjk = [entry('中文搜索测试', [item('中文搜索测试', 0, 0, 0, 100, 10)])]
  assert.equal(searchInIndex(cjk, '搜索', { wholeWord: true }).length, 1)
})

test('match spanning several text items produces several rects', () => {
  const text = 'abcdef'
  const index = [entry(text, [item('abc', 0, 0, 0, 30, 10), item('def', 3, 30, 0, 30, 10)])]
  const matches = searchInIndex(index, 'cde')
  assert.equal(matches.length, 1)
  assert.equal(matches[0].rects.length, 2)
})

test('empty query returns no matches and results are capped by context format', () => {
  assert.deepEqual(searchInIndex([entry('abc')], ' '), [])
  assert.equal(searchInIndex([entry('abcdef', [item('abcdef', 0, 0, 0, 60, 10)])], 'cd')[0].context, 'abcdef')
})

test('wrapped part numbers and soft hyphens match original line boxes without stripping literal hyphens', () => {
  const lines = ['设备 QL‑', '820', 'pay\u00ad', 'ment', 'part QL820']
  let start = 0
  const items = lines.map((line, i) => {
    const indexed = item(line, start, 0, 100 - i * 20, line.length * 10, 10)
    start += line.length + 1
    return indexed
  })
  const index = [entry(lines.join('\n'), items)]
  for (const query of ['QL-820', 'payment']) {
    const hits = searchInIndex(index, query)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].rects.length, 2)
  }
  assert.equal(searchInIndex(index, 'QL820').length, 1)
  assert.equal(searchInIndex(index, 'QL-821').length, 0)
})

test('normalization preserves line boxes, model punctuation and the context of each occurrence', () => {
  const lines = ['上段：设备', '编号 ＴＬ－４１０', '下段：设备编号 TL-410']
  const separator = '\n' + ' '.repeat(40)
  const items = []
  let offset = 0
  for (const [n, line] of lines.entries()) {
    items.push(item(line, offset, 0, 100 - n * 20, line.length * 10, 10))
    offset += line.length + separator.length
  }
  const index = [entry(lines.join(separator), items)]
  const matches = searchInIndex(index, '设备编号 TL-410')
  assert.equal(matches.length, 2)
  assert.equal(matches[0].rects.length, 2)
  assert.equal(matches[1].rects.length, 1)
  assert.match(matches[0].context, /上段/)
  assert.match(matches[1].context, /下段/)
  assert.equal(searchInIndex(index, 'TL410').length, 0)
})
