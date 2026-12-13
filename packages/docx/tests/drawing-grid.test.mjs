// 绘图网格：settings.xml 解析/回写 + 页面网格 CSS（纯逻辑）
//
// 引擎 pin 没有 DrawingGrid 模型（上游 pin 之后才加），所以本地
// `src/editor/drawing-grid.ts` 自己读写 word/settings.xml。这里锁住：
//   - 六个 w:drawingGrid* 元素与 w:doNotUseMarginsForDrawingGridOrigin 的往返；
//   - 未改动的字段保持不动，清除时只删网格元素；
//   - CSS 变量（间距 / 每 n 条 / 原点）由网格值推导。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const {
  parseDrawingGrid,
  applyDrawingGrid,
  gridGeometry,
  gridlinesCss,
  DEFAULT_GRID_SPACING_TWIPS,
  DEFAULT_GRID_DISPLAY_EVERY,
} = await bundleEntry('src/editor/drawing-grid.ts', 'drawing-grid')

const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:defaultTabStop w:val="420"/><w:compat><w:compatSetting w:name="compatibilityMode" w:val="15"/></w:compat><w:rsids/></w:settings>`

test('无网格元素 → undefined', () => {
  assert.equal(parseDrawingGrid(SETTINGS), undefined)
})

test('解析六个网格元素与独立原点开关', () => {
  const xml = SETTINGS.replace(
    '<w:compat>',
    '<w:drawingGridHorizontalSpacing w:val="360"/><w:drawingGridVerticalSpacing w:val="240"/>' +
      '<w:displayHorizontalDrawingGridEvery w:val="2"/><w:displayVerticalDrawingGridEvery w:val="3"/>' +
      '<w:doNotUseMarginsForDrawingGridOrigin/><w:drawingGridHorizontalOrigin w:val="600"/>' +
      '<w:drawingGridVerticalOrigin w:val="480"/><w:compat>',
  )
  assert.deepEqual(parseDrawingGrid(xml), {
    horizontalSpacing: 360,
    verticalSpacing: 240,
    displayHorizontalEvery: 2,
    displayVerticalEvery: 3,
    ownOrigin: true,
    horizontalOrigin: 600,
    verticalOrigin: 480,
  })
})

test('写入后按 CT_Settings 顺序落在 compat 之前，且可原样解析回来', () => {
  const grid = {
    horizontalSpacing: 360,
    verticalSpacing: 240,
    displayHorizontalEvery: 0,
    displayVerticalEvery: 2,
    ownOrigin: true,
    horizontalOrigin: 600,
    verticalOrigin: 480,
  }
  const out = applyDrawingGrid(SETTINGS, grid)
  const compat = out.indexOf('<w:compat>')
  for (const tag of [
    'drawingGridHorizontalSpacing',
    'drawingGridVerticalSpacing',
    'displayHorizontalDrawingGridEvery',
    'displayVerticalDrawingGridEvery',
    'doNotUseMarginsForDrawingGridOrigin',
    'drawingGridHorizontalOrigin',
    'drawingGridVerticalOrigin',
  ]) {
    const at = out.indexOf(`<w:${tag}`)
    assert.ok(at >= 0, `${tag} missing`)
    assert.ok(at < compat, `${tag} must precede w:compat`)
  }
  assert.deepEqual(parseDrawingGrid(out), grid)
  // CT_Settings: the origin flag sits before the two origin values
  assert.ok(
    out.indexOf('<w:doNotUseMarginsForDrawingGridOrigin') <
      out.indexOf('<w:drawingGridHorizontalOrigin'),
  )
})

test('重复写入不产生重复元素；清除只删网格元素', () => {
  const once = applyDrawingGrid(SETTINGS, { horizontalSpacing: 240 })
  const twice = applyDrawingGrid(once, { horizontalSpacing: 240 })
  assert.equal(twice.match(/drawingGridHorizontalSpacing/g)?.length, 1)
  const cleared = applyDrawingGrid(twice, null)
  assert.doesNotMatch(cleared, /drawingGrid|doNotUseMarginsForDrawingGridOrigin/)
  assert.match(cleared, /w:defaultTabStop/)
  assert.match(cleared, /w:compat/)
})

test('未给出的字段不写入（保持文件原值由调用方决定）', () => {
  const out = applyDrawingGrid(SETTINGS, { verticalSpacing: 480 })
  assert.match(out, /drawingGridVerticalSpacing w:val="480"/)
  assert.doesNotMatch(out, /drawingGridHorizontalSpacing/)
  assert.doesNotMatch(out, /doNotUseMarginsForDrawingGridOrigin/)
})

test('gridGeometry：缺省间距/间隔回退到 Word 默认值', () => {
  assert.deepEqual(gridGeometry(undefined), {
    stepX: DEFAULT_GRID_SPACING_TWIPS / 15,
    stepY: DEFAULT_GRID_SPACING_TWIPS / 15,
    everyX: DEFAULT_GRID_DISPLAY_EVERY,
    everyY: DEFAULT_GRID_DISPLAY_EVERY,
    origin: null,
  })
})

test('gridGeometry：间距少于 1pt 视为未设置；独立原点换算成 px', () => {
  const g = gridGeometry({
    horizontalSpacing: 5,
    verticalSpacing: 300,
    displayHorizontalEvery: 0,
    displayVerticalEvery: 4,
    ownOrigin: true,
    horizontalOrigin: 225,
    verticalOrigin: 150,
  })
  assert.equal(g.stepX, DEFAULT_GRID_SPACING_TWIPS / 15)
  assert.equal(g.stepY, 20)
  assert.equal(g.everyX, 0)
  assert.equal(g.everyY, 4)
  assert.deepEqual(g.origin, { x: 15, y: 10 })
})

test('gridlinesCss：垂直网格线关闭时不出第一层，原点写进 background-position', () => {
  const css = gridlinesCss({
    horizontalSpacing: 300,
    verticalSpacing: 300,
    displayHorizontalEvery: 0,
    displayVerticalEvery: 2,
    ownOrigin: true,
    horizontalOrigin: 300,
    verticalOrigin: 150,
  })
  assert.doesNotMatch(css, /to right/)
  assert.match(css, /--docs-grid-size:20px 40px/)
  assert.match(css, /--docs-grid-at:20px 10px/)
  assert.match(css, /--docs-grid-box:border-box/)
  assert.equal(gridlinesCss(undefined), '')
})
