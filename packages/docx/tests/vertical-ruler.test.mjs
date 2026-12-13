// 垂直标尺：几何换算与页定位（纯逻辑）
//
// 组件本身只在浏览器里跑，但页面跟随 / 边距拖拽的判定都在导出函数里，
// 这里锁住它们，避免标尺在分页后指到错的页或把正文压没。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const {
  verticalRulerDims,
  clampVerticalMarginDrag,
  pageTopsOnScreen,
  pageIndexAt,
  rulerPageIndex,
  VRULER_WIDTH,
  VRULER_BAR_UNIT,
  vrulerBarWidth,
} = await bundleEntry('src/editor/components/VerticalRuler.tsx', 'vertical-ruler')

const section = (over = {}) => ({
  pageWidth: 12240,
  pageHeight: 15840,
  marginTop: 1440,
  marginBottom: 1440,
  marginLeft: 1440,
  marginRight: 1440,
  orientation: 'portrait',
  ...over,
})

test('verticalRulerDims：负边距（Word 的“固定值”）保留符号，量值取绝对值', () => {
  const dims = verticalRulerDims(section({ marginTop: -720, marginBottom: -360 }))
  assert.equal(dims.pageHeight, 15840)
  assert.equal(dims.marginTop, 720)
  assert.equal(dims.marginBottom, 360)
  assert.equal(dims.topSign, -1)
  assert.equal(dims.bottomSign, -1)
})

test('verticalRulerDims：异常高度被夹到 0..MAX_RULER_INCHES', () => {
  const zero = verticalRulerDims(section({ pageHeight: Number.NaN }))
  assert.equal(zero.pageHeight, 15840)
  const huge = verticalRulerDims(section({ pageHeight: 10_000_000, marginTop: 10_000_000 }))
  assert.equal(huge.pageHeight, 50 * 1440)
  assert.equal(huge.marginTop, 50 * 1440)
})

test('clampVerticalMarginDrag：上边距最多留 0.5in 正文；下边距到底不动正文', () => {
  const dims = verticalRulerDims(section())
  assert.equal(clampVerticalMarginDrag('top', 20000, dims), 15840 - 1440 - 720)
  assert.equal(clampVerticalMarginDrag('top', 0, dims), 0)
  // 下边距拖过页底：正文仍剩 pageHeight - marginTop - 0 >= MIN_BODY
  assert.equal(clampVerticalMarginDrag('bottom', 20000, dims), 0)
})

test('pageTopsOnScreen：首页从编辑器顶起，后续页跨过下边距 + 灰带', () => {
  const tops = pageTopsOnScreen(100, [{ top: 900, marginBottomPx: 96 }], 1)
  assert.deepEqual(tops, [100, 900 + 96 + 28])
})

test('pageIndexAt / rulerPageIndex：光标页优先，离屏后落到视图三分之一处', () => {
  const tops = [100, 900, 1700]
  assert.equal(pageIndexAt(tops, 950), 1)
  assert.equal(pageIndexAt(tops, 50), 0)
  // 第 2 页在视图内 → 跟随光标
  assert.equal(rulerPageIndex(tops, 950, 800, 1400), 1)
  // 光标所在页完全离开视图 → 用视图中线所在页
  assert.equal(rulerPageIndex(tops, 950, 1800, 2400), 2)
})

test('标尺宽度随缩放取整，且至少容纳刻度条', () => {
  assert.equal(VRULER_BAR_UNIT, VRULER_WIDTH + 4)
  assert.equal(vrulerBarWidth(1), 24)
  assert.equal(vrulerBarWidth(0.5), 12)
  assert.equal(vrulerBarWidth(1.25), 30)
})
