import assert from 'node:assert/strict'
import test from 'node:test'
import {
  filledRule,
  mul,
  readSubpaths,
  ruleOf,
  verticalRuleXs,
} from '../dist/shared/rule-geom.mjs'

test('mul applies the first matrix before the second', () => {
  const translate = [1, 0, 0, 1, 10, 0]
  const scale = [2, 0, 0, 2, 0, 0]
  assert.deepEqual(mul(translate, scale), [2, 0, 0, 2, 20, 0])
})

test('ruleOf accepts straight horizontal and vertical segments only', () => {
  assert.deepEqual(ruleOf([10, 20], [50, 20]), [10, 20, 50, 20])
  assert.deepEqual(ruleOf([10, 20], [10, 60]), [10, 20, 10, 60])
  // 斜线 / 太短 / 轻微倾斜都拒绝
  assert.equal(ruleOf([10, 20], [50, 40]), null)
  assert.equal(ruleOf([10, 20], [13, 20]), null)
  assert.equal(ruleOf([10, 20], [50, 21]), null)
})

test('filledRule reads thin axis-aligned rectangles as centre lines', () => {
  const horizontal = {
    pts: [[10, 20], [50, 20], [50, 21], [10, 21]],
    segs: [],
    curved: false,
  }
  assert.deepEqual(filledRule(horizontal), [10, 20.5, 50, 20.5])
  const vertical = {
    pts: [[10, 20], [11, 20], [11, 60], [10, 60]],
    segs: [],
    curved: false,
  }
  assert.deepEqual(filledRule(vertical), [10.5, 20, 10.5, 60])
  // 方框不是线
  const box = {
    pts: [[10, 20], [40, 20], [40, 50], [10, 50]],
    segs: [],
    curved: false,
  }
  assert.equal(filledRule(box), null)
})

test('readSubpaths maps every point through the CTM', () => {
  // moveTo(0,0) lineTo(10,0)：平移 5，再放大 2 倍
  const buffer = [0, 0, 0, 1, 10, 0]
  const subpaths = readSubpaths(buffer, [2, 0, 0, 2, 5, 5])
  assert.equal(subpaths.length, 1)
  assert.deepEqual(subpaths[0].pts, [[5, 5], [25, 5]])
  assert.deepEqual(subpaths[0].segs, [[0, 1]])
})

test('readSubpaths stops at unknown opcodes', () => {
  const subpaths = readSubpaths([0, 0, 0, 99, 1, 1], [1, 0, 0, 1, 0, 0])
  assert.equal(subpaths.length, 1)
})

test('verticalRuleXs keeps vertical lines crossing the table box', () => {
  const rules = [
    [10, 0, 10, 100],
    [100, 0, 100, 100],
    // 横线不算
    [0, 50, 200, 50],
    // 框外的竖线不算
    [500, 0, 500, 100],
    // 细分重复线合并
    [10.2, 10, 10.2, 90],
  ]
  assert.deepEqual(verticalRuleXs(rules, [0, 0, 200, 100]), [10, 100])
})
