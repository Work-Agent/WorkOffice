import assert from 'node:assert/strict'
import test from 'node:test'
import { comparePageTexts } from '../dist/shared/compare.mjs'

test('identical documents compare equal', () => {
  const result = comparePageTexts(['alpha\nbeta', 'gamma'], ['alpha\nbeta', 'gamma'])
  assert.equal(result.equal, true)
  assert.deepEqual(result.pages, [])
  assert.equal(result.leftPages, 2)
  assert.equal(result.rightPages, 2)
})

test('adds and removes lines per page', () => {
  const result = comparePageTexts(
    ['alpha\nbeta\ngamma'],
    ['alpha\ngamma\ndelta'],
  )
  assert.equal(result.equal, false)
  assert.equal(result.pages.length, 1)
  const page = result.pages[0]
  assert.equal(page.pageIndex, 0)
  assert.deepEqual(page.removed, ['beta'])
  assert.deepEqual(page.added, ['delta'])
  assert.equal(page.removedCount, 1)
  assert.equal(page.addedCount, 1)
})

test('page count differences show as pure add / remove', () => {
  const result = comparePageTexts(['one'], ['one', 'two'])
  assert.equal(result.equal, false)
  assert.equal(result.pages.length, 1)
  assert.deepEqual(result.pages[0].added, ['two'])
  assert.equal(result.pages[0].removedCount, 0)
})

test('whitespace is normalized and blank lines ignored', () => {
  const result = comparePageTexts(['a   b\n\n c '], ['a b\nc'])
  assert.equal(result.equal, true)
  assert.deepEqual(result.pages, [])
})

test('line moves are reported as removed + added', () => {
  const result = comparePageTexts(['a\nb\nc'], ['c\na\nb'])
  assert.equal(result.equal, false)
  const page = result.pages[0]
  assert.ok(page.addedCount > 0)
  assert.ok(page.removedCount > 0)
})

test('item and page limits mark the result as truncated', () => {
  const lines = (prefix) => Array.from({ length: 15 }, (_value, index) => `${prefix}${index}`).join('\n')
  const result = comparePageTexts(
    [lines('a')],
    [lines('w')],
    { maxLines: 10, maxItems: 2, maxPages: 1 },
  )
  assert.equal(result.truncated, true)
  assert.equal(result.pages[0].truncated, true)
  assert.ok(result.pages[0].added.length <= 2)
  assert.ok(result.pages[0].removed.length <= 2)
})
