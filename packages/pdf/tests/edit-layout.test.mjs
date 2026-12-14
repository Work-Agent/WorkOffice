import assert from 'node:assert/strict'
import test from 'node:test'
import {
  fitFontSize,
  layoutText,
  measureText,
  wrapText,
} from '../dist/shared/text-wrap.mjs'
import {
  DEFAULT_MEASURE_SCALE,
  formatArea,
  formatLength,
  lengthOf,
  scaleFromReference,
  UNIT_PER_POINT,
} from '../dist/shared/measure.mjs'

test('wrapText breaks at width and preserves explicit newlines', () => {
  assert.deepEqual(wrapText('abcdef', 20, 10), ['abc', 'def'])
  assert.deepEqual(wrapText('ab\n中文', 100, 10), ['ab', '中文'])
  assert.deepEqual(wrapText('ab\n\ncd', 100, 10), ['ab', '', 'cd'])
  // CJK 每字 1em：25pt 宽只放得下两个字
  assert.deepEqual(wrapText('中文测试', 25, 10), ['中文', '测试'])
  // 超长单词按字符断开
  assert.deepEqual(wrapText('abcdefgh', 25, 10), ['abcd', 'efgh'])
})

test('layoutText right/center aligns inside the rect and stays within bounds', () => {
  const rect = [10, 100, 210, 200]
  const left = layoutText('Hello', rect, 10, 'left')
  const right = layoutText('Hello', rect, 10, 'right')
  const center = layoutText('Hello', rect, 10, 'center')
  assert.ok(left.lines[0].x < right.lines[0].x)
  assert.ok(center.lines[0].x > left.lines[0].x && center.lines[0].x < right.lines[0].x)
  assert.ok(Math.abs(right.lines[0].x + measureText('Hello', 10) - (210 - 2)) < 1e-6)
  assert.ok(left.lines[0].y < 200 && left.lines[0].y > 100)
})

test('fitFontSize shrinks until the text fits', () => {
  const rect = [0, 0, 80, 30]
  const size = fitFontSize('CONFIDENTIAL', rect, 24, 6, 2)
  assert.ok(size < 24)
  assert.ok(size >= 6)
  const layout = layoutText('CONFIDENTIAL', rect, size, 'center')
  assert.ok(layout.lines.length <= 2)
  assert.ok(layout.height <= 30)
})

test('measure conversions and label formatting', () => {
  assert.equal(lengthOf([0, 0], [3, 4]), 5)
  assert.equal(formatLength(72, { unit: 'in', scale: UNIT_PER_POINT.in }), '1 in')
  assert.equal(formatLength(72, DEFAULT_MEASURE_SCALE), '25.4 mm')
  assert.equal(formatArea(72 * 72, { unit: 'in', scale: UNIT_PER_POINT.in }), '1 in²')
  assert.deepEqual(scaleFromReference(100, 50, 'mm'), { unit: 'mm', scale: 0.5 })
  assert.deepEqual(scaleFromReference(0, 50, 'mm'), { unit: 'mm', scale: UNIT_PER_POINT.mm })
})
