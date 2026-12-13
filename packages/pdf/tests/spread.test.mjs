import assert from 'node:assert/strict'
import test from 'node:test'
import {
  rowBounds,
  rowOfPage,
  rowOfVisIdx,
  spreadRows,
  stepPage,
} from '../dist/shared/spread.mjs'

const pages = [1, 2, 3, 4, 5]

test('spreadRows keeps single mode one page per row', () => {
  assert.deepEqual(spreadRows(pages, 1), [[1], [2], [3], [4], [5]])
})

test('spreadRows pairs pages from the first page in two-page mode', () => {
  assert.deepEqual(spreadRows(pages, 2), [[1, 2], [3, 4], [5]])
  assert.equal(rowOfVisIdx(3, 2), 1)
  assert.equal(rowOfPage(4, 2), 1)
  assert.equal(rowOfPage(5, 2), 2)
})

test('stepPage moves whole rows in two-page mode', () => {
  // 第 1 页在第 1 行；向右翻一行到第 3 页，而不是第 2 页
  assert.equal(stepPage(pages, 2, 1, 1), 3)
  assert.equal(stepPage(pages, 2, 4, -1), 1)
  // 越界停在首行 / 末行
  assert.equal(stepPage(pages, 2, 1, -1), 1)
  assert.equal(stepPage(pages, 2, 5, 1), 5)
})

test('stepPage in single mode moves one page at a time', () => {
  assert.equal(stepPage(pages, 1, 2, 1), 3)
  assert.equal(stepPage(pages, 1, 2, -1), 1)
})

test('rowBounds reports the visible pages of the current row', () => {
  assert.deepEqual(rowBounds(pages, 2, 4), [3, 4])
  assert.deepEqual(rowBounds(pages, 2, 5), [5, 5])
  assert.deepEqual(rowBounds(pages, 1, 3), [3, 3])
})
