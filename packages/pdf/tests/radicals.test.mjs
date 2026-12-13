import assert from 'node:assert/strict'
import test from 'node:test'
import { foldRadicals } from '../dist/shared/radicals.mjs'
import { pageEntryOf } from '../dist/shared/page-entry.mjs'

test('foldRadicals maps radical and stroke codepoints to unified ideographs', () => {
  // 康熙部首 ⼚ (U+2F1A) / 部首补充 ⺁ (U+2E81) → 厂
  assert.equal(foldRadicals('\u2f1a'), '\u5382')
  assert.equal(foldRadicals('\u2e81'), '\u5382')
  // CJK 笔画 ㇐ (U+31D0) → 一
  assert.equal(foldRadicals('\u31d0'), '\u4e00')
})

test('foldRadicals leaves ordinary text untouched', () => {
  const text = '汉字 ABC 123'
  assert.equal(foldRadicals(text), text)
  assert.equal(foldRadicals(''), '')
})

test('foldRadicals handles mappings into the supplementary plane', () => {
  // ㇕ (U+31D5) → U+200CD，长度从 1 个 UTF-16 单元变成 2 个
  const folded = foldRadicals('\u31d5')
  assert.equal(folded.length, 2)
  assert.deepEqual([...folded], ['\u{200cd}'])
})

test('pageEntryOf keeps item offsets consistent with radical folding', () => {
  const str = 'A\u2e81B'
  const entry = pageEntryOf([
    { str, transform: [10, 0, 0, 10, 5, 700], width: 30, height: 10, hasEOL: true },
    { str: '\u31d5X', transform: [10, 0, 0, 10, 5, 680], width: 20, height: 10, hasEOL: false },
  ])
  assert.equal(entry.text, 'A\u5382B\n\u{200cd}X')
  assert.equal(entry.items[0].start, 0)
  assert.equal(entry.items[0].end, 3)
  assert.equal(entry.items[1].start, 4)
  assert.equal(entry.items[1].end, 7)
  assert.equal(entry.text.slice(entry.items[1].start, entry.items[1].end), '\u{200cd}X')
})
