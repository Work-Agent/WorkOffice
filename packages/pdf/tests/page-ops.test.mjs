import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPagePlan,
  isIdentityPlan,
  nextRotation,
  pageMapOf,
  summarizePlan,
} from '../dist/shared/page-ops.mjs'

test('identity plan is detected and maps pages 1:1', () => {
  const plan = buildPagePlan(3, [])
  assert.equal(isIdentityPlan(plan), true)
  assert.deepEqual(pageMapOf(plan), { 1: 1, 2: 2, 3: 3 })
})

test('rotate / delete / move / insertBlank compose in order', () => {
  const plan = buildPagePlan(4, [
    { op: 'rotate', pages: [2, 3], degrees: 90 },
    { op: 'delete', pages: [1] },
    { op: 'move', from: 3, to: 1 },
    { op: 'insertBlank', at: 2, count: 1, width: 300, height: 400 },
  ])
  assert.deepEqual(
    plan.slots.map((slot) => [slot.doc, slot.page, slot.rotate, slot.width ?? 0]),
    [
      [0, 4, 0, 0],
      [0, 0, 0, 300],
      [0, 2, 90, 0],
      [0, 3, 90, 0],
    ],
  )
  const summary = summarizePlan(plan)
  assert.equal(summary.pages, 4)
  assert.equal(summary.deleted, 1)
  assert.equal(summary.inserted, 1)
  assert.equal(summary.rotated, 2)
  assert.equal(summary.reordered, true)
  assert.deepEqual(pageMapOf(plan), { 1: null, 2: 3, 3: 4, 4: 1 })
})

test('extract keeps the requested order and allows duplicates', () => {
  const plan = buildPagePlan(3, [{ op: 'extract', pages: [3, 1, 3] }])
  assert.deepEqual(plan.slots.map((slot) => slot.page), [3, 1, 3])
  assert.deepEqual(pageMapOf(plan), { 1: 2, 2: null, 3: 1 })
})

test('append merges extra documents', () => {
  const plan = buildPagePlan(1, [{ op: 'append', doc: 1 }], [2])
  assert.deepEqual(plan.slots.map((slot) => [slot.doc, slot.page]), [
    [0, 1],
    [1, 1],
    [1, 2],
  ])
  const summary = summarizePlan(plan)
  assert.equal(summary.appended, 2)
})

test('bad operations are rejected with actionable messages', () => {
  assert.throws(() => buildPagePlan(2, [{ op: 'delete', pages: [1, 2] }]), /不能删除全部页面/)
  assert.throws(() => buildPagePlan(2, [{ op: 'rotate', pages: [3], degrees: 90 }]), /超出范围/)
  assert.throws(() => buildPagePlan(2, [{ op: 'move', from: 9, to: 1 }]), /超出范围/)
  assert.throws(() => buildPagePlan(2, [{ op: 'extract', pages: [] }]), /没有选择/)
  assert.throws(() => buildPagePlan(2, [{ op: 'append', doc: 2 }], [1]), /不存在/)
})

test('nextRotation normalizes negative and >360', () => {
  assert.equal(nextRotation(0), 90)
  assert.equal(nextRotation(270), 0)
  assert.equal(nextRotation(0, -90), 270)
})

test('order replaces the page sequence after deletions', () => {
  const plan = buildPagePlan(3, [
    { op: 'delete', pages: [2] },
    { op: 'order', pages: [3, 1] },
  ])
  assert.deepEqual(plan.slots.map((slot) => slot.page), [3, 1])
  assert.deepEqual(pageMapOf(plan), { 1: 2, 2: null, 3: 1 })
  assert.throws(() => buildPagePlan(3, [{ op: 'order', pages: [1, 1, 2] }]), /重复页/)
})

test('insertAt merges another document at a page position', () => {
  const plan = buildPagePlan(2, [{ op: 'insertAt', at: 2, doc: 1 }], [2])
  assert.deepEqual(plan.slots.map((slot) => [slot.doc, slot.page]), [
    [0, 1],
    [1, 1],
    [1, 2],
    [0, 2],
  ])
})
