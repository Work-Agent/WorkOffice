import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cacheKeyForDoc,
  clearPageCache,
  deleteCachedPage,
  getCachedPage,
  pageCacheStats,
  putCachedPage,
  setPageCacheBudgetPixels,
} from '../dist/shared/page-cache.mjs'

/** 只用 width/height：page-cache 不碰 DOM API，测试不需要真 canvas。 */
function fakeCanvas(width, height) {
  return { width, height }
}

test('puts and gets a rendered canvas', () => {
  clearPageCache()
  setPageCacheBudgetPixels(1_000_000)
  const canvas = fakeCanvas(100, 100)
  putCachedPage('doc1:1:1:0', canvas)
  assert.equal(getCachedPage('doc1:1:1:0'), canvas)
  assert.equal(pageCacheStats().pixels, 10_000)
  assert.equal(getCachedPage('doc1:2:1:0'), null)
  clearPageCache()
})

test('evicts the least recently used page when over budget', () => {
  clearPageCache()
  setPageCacheBudgetPixels(1_000)
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
    putCachedPage(key, fakeCanvas(10, 10))
  }
  // 触屏 a：b 变成最旧
  assert.ok(getCachedPage('a'))
  putCachedPage('k', fakeCanvas(10, 10))
  assert.equal(getCachedPage('b'), null, 'b 应被淘汰')
  assert.ok(getCachedPage('a'), 'a 刚被访问，应保留')
  assert.ok(getCachedPage('k'), '新页应保留')
  assert.equal(pageCacheStats().entries, 10)
  clearPageCache()
})

test('re-putting the same key replaces instead of double counting', () => {
  clearPageCache()
  setPageCacheBudgetPixels(1_000)
  putCachedPage('a', fakeCanvas(10, 10))
  putCachedPage('a', fakeCanvas(10, 10))
  assert.equal(pageCacheStats().entries, 1)
  assert.equal(pageCacheStats().pixels, 100)
  clearPageCache()
})

test('a page larger than the whole budget is not cached', () => {
  clearPageCache()
  setPageCacheBudgetPixels(100)
  putCachedPage('huge', fakeCanvas(20, 20))
  assert.equal(pageCacheStats().entries, 0)
  assert.equal(getCachedPage('huge'), null)
  clearPageCache()
})

test('delete and clear release the budget', () => {
  clearPageCache()
  setPageCacheBudgetPixels(1_000)
  putCachedPage('a', fakeCanvas(10, 10))
  putCachedPage('b', fakeCanvas(10, 10))
  deleteCachedPage('a')
  assert.equal(pageCacheStats().pixels, 100)
  clearPageCache()
  assert.deepEqual(pageCacheStats(), { entries: 0, pixels: 0, maxPixels: 1_000 })
})

test('cacheKeyForDoc is stable per document object', () => {
  const first = {}
  const second = {}
  assert.equal(cacheKeyForDoc(first), cacheKeyForDoc(first))
  assert.notEqual(cacheKeyForDoc(first), cacheKeyForDoc(second))
})
