import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clampFraction,
  fractionOf,
  offsetOf,
} from '../dist/shared/view-state.mjs'

test('clampFraction rejects junk and bounds the value to the row', () => {
  assert.equal(clampFraction(0.5), 0.5)
  assert.equal(clampFraction(-1), 0)
  assert.equal(clampFraction(2), 1)
  assert.equal(clampFraction(Number.NaN), 0)
  assert.equal(clampFraction('0.5'), 0)
  assert.equal(clampFraction(undefined), 0)
})

test('fractionOf maps a pixel offset into a row fraction', () => {
  assert.equal(fractionOf(0, 800), 0)
  assert.equal(fractionOf(200, 800), 0.25)
  // 行高为 0（未布局 / 损坏）时是 0，不产生 Infinity
  assert.equal(fractionOf(200, 0), 0)
})

test('offsetOf is the inverse of fractionOf within the row', () => {
  assert.equal(offsetOf(0.25, 800), 200)
  assert.equal(offsetOf(fractionOf(640, 800), 800), 640)
  // 比例越界先收敛
  assert.equal(offsetOf(3, 100), 100)
  assert.equal(offsetOf(0.5, 0), 0)
})

test('row fraction round-trips across a different scale', () => {
  const atOldScale = fractionOf(350, 1400)
  assert.equal(offsetOf(atOldScale, 700), 175)
})
