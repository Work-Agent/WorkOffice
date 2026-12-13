import assert from 'node:assert/strict'
import test from 'node:test'
import { navAction } from '../dist/shared/key-nav.mjs'

test('navAction scrolls the viewport on page keys and space', () => {
  assert.deepEqual(navAction('PageDown', false), { type: 'scrollViewport', dir: 1 })
  assert.deepEqual(navAction(' ', false), { type: 'scrollViewport', dir: 1 })
  assert.deepEqual(navAction('PageUp', false), { type: 'scrollViewport', dir: -1 })
})

test('navAction jumps to the document edges on Home / End', () => {
  assert.deepEqual(navAction('Home', false), { type: 'scrollEdge', edge: 'top' })
  assert.deepEqual(navAction('End', false), { type: 'scrollEdge', edge: 'bottom' })
})

test('navAction steps pages with left / right, but scrolls with up / down', () => {
  assert.deepEqual(navAction('ArrowRight', false), { type: 'stepPage', dir: 1 })
  assert.deepEqual(navAction('ArrowLeft', false), { type: 'stepPage', dir: -1 })
  assert.deepEqual(navAction('ArrowDown', false), { type: 'scrollBy', delta: 60 })
  assert.deepEqual(navAction('ArrowUp', false), { type: 'scrollBy', delta: -60 })
})

test('navAction steps pages with arrows while the thumbnail sidebar has focus', () => {
  assert.deepEqual(navAction('ArrowDown', true), { type: 'stepPage', dir: 1 })
  assert.deepEqual(navAction('ArrowUp', true), { type: 'stepPage', dir: -1 })
})

test('navAction ignores unrelated keys', () => {
  assert.equal(navAction('a', false), null)
  assert.equal(navAction('Enter', false), null)
})
