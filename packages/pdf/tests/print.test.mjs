import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BASE_DPI,
  DEFAULT_PRINT_SETUP,
  MAX_PRINT_PIXELS,
  TARGET_DPI,
  filterPageParity,
  normalizePrintPages,
  paperForPage,
  parsePageRanges,
  planSheets,
  printScaleForAreas,
  sheetItemRect,
  sizingScale,
} from '../dist/shared/print.mjs'

test('printScaleForAreas uses the 200 DPI target within budget', () => {
  assert.equal(printScaleForAreas([612 * 792]), TARGET_DPI / 72)
})

test('printScaleForAreas scales down long documents, never below 150 DPI', () => {
  const areas = Array.from({ length: 60 }, () => 612 * 792)
  const scale = printScaleForAreas(areas)
  assert.ok(scale < TARGET_DPI / 72)
  assert.ok(scale >= BASE_DPI / 72)
  assert.ok(areas.reduce((sum, area) => sum + area, 0) * scale * scale <= MAX_PRINT_PIXELS * 1.000001)
  // 超出预算太多时守住 150 DPI 下限（宁可超预算也不低于基线质量）。
  const huge = Array.from({ length: 400 }, () => 612 * 792)
  assert.equal(printScaleForAreas(huge), BASE_DPI / 72)
})

test('printScaleForAreas ignores invalid areas', () => {
  assert.equal(printScaleForAreas([0, Number.NaN, -1]), TARGET_DPI / 72)
})

test('normalizePrintPages expands all pages and rejects empty selections', () => {
  assert.deepEqual(normalizePrintPages(undefined, 3), [1, 2, 3])
  assert.deepEqual(normalizePrintPages([3, 1, 3], 3), [1, 3])
  assert.throws(() => normalizePrintPages([9], 3), /没有可打印的页码/)
})

test('parsePageRanges understands lists, ranges and clamps to the document', () => {
  assert.deepEqual(parsePageRanges('1,3,5-8', 10), [1, 3, 5, 6, 7, 8])
  assert.deepEqual(parsePageRanges('3 1 1', 5), [1, 3])
  assert.deepEqual(parsePageRanges('1-3、5', 5), [1, 2, 3, 5])
  assert.deepEqual(parsePageRanges('8-9', 4), null)
  assert.equal(parsePageRanges('', 4), null)
  assert.equal(parsePageRanges('abc', 4), null)
})

test('filterPageParity keeps the requested side', () => {
  assert.deepEqual(filterPageParity([1, 2, 3, 4], 'all'), [1, 2, 3, 4])
  assert.deepEqual(filterPageParity([1, 2, 3, 4], 'odd'), [1, 3])
  assert.deepEqual(filterPageParity([1, 2, 3, 4], 'even'), [2, 4])
})

test('sizingScale implements fit / actual / shrink / custom', () => {
  const page = { width: 600, height: 800 }
  const sheet = { width: 300, height: 300 }
  const setup = (patch) => ({ ...DEFAULT_PRINT_SETUP, ...patch })
  assert.equal(sizingScale(page, sheet, setup({ sizing: 'fit' })), 0.375)
  assert.equal(sizingScale(page, sheet, setup({ sizing: 'actual' })), 1)
  assert.equal(sizingScale(page, sheet, setup({ sizing: 'shrink' })), 0.375)
  assert.equal(sizingScale(page, sheet, setup({ sizing: 'custom', scale: 50 })), 0.5)
  assert.equal(sizingScale(page, sheet, setup({ sizing: 'custom', scale: 0 })), 0.01)
})

test('paperForPage honours document size, paper and orientation', () => {
  const page = { width: 600, height: 800 }
  assert.deepEqual(paperForPage(page, { ...DEFAULT_PRINT_SETUP, paper: 'document' }), page)
  // A5 竖版
  assert.deepEqual(
    paperForPage(page, { ...DEFAULT_PRINT_SETUP, paper: 'A5' }),
    { width: 419.53, height: 595.28 },
  )
  // A5 横版（显式方向）
  assert.deepEqual(
    paperForPage(page, { ...DEFAULT_PRINT_SETUP, paper: 'A5', orientation: 'landscape' }),
    { width: 595.28, height: 419.53 },
  )
})

test('planSheets centres each page on its own paper and reverses on request', () => {
  const pages = [
    { width: 600, height: 800 },
    { width: 400, height: 400 },
  ]
  const sheets = planSheets(pages, { ...DEFAULT_PRINT_SETUP, sizing: 'actual' })
  assert.equal(sheets.length, 2)
  // 第一张：文档同尺寸，实际大小 → 正好铺满
  assert.deepEqual(sheets[0].items[0], { page: 0, x: 0, y: 0, scale: 1 })
  // 第二张：自己 400×400
  assert.equal(sheets[1].width, 400)
  assert.deepEqual(sheets[1].items[0], { page: 1, x: 0, y: 0, scale: 1 })

  const reversed = planSheets(pages, { ...DEFAULT_PRINT_SETUP, reverse: true })
  assert.equal(reversed[0].items[0].page, 1)
  assert.equal(reversed[1].items[0].page, 0)
})

test('sheetItemRect maps a sheet item into preview percentages', () => {
  const sheet = { width: 100, height: 100, items: [{ page: 0, x: 10, y: 10, scale: 0.5 }] }
  const rect = sheetItemRect(sheet, sheet.items[0], { width: 100, height: 100 })
  assert.deepEqual(rect, { left: 10, top: 40, width: 50, height: 50 })
})

test('n-up layout groups 2 / 4 pages per sheet and keeps items inside', () => {
  const pages = Array.from({ length: 5 }, () => ({ width: 600, height: 800 }))
  const two = planSheets(pages, {
    ...DEFAULT_PRINT_SETUP,
    paper: 'A4',
    layout: 'nup',
    perSheet: 2,
  })
  assert.equal(two.length, 3)
  assert.deepEqual(two.map((sheet) => sheet.items.length), [2, 2, 1])

  const four = planSheets(pages, {
    ...DEFAULT_PRINT_SETUP,
    paper: 'A4',
    layout: 'nup',
    perSheet: 4,
  })
  assert.equal(four.length, 2)
  assert.deepEqual(four.map((sheet) => sheet.items.length), [4, 1])

  for (const sheet of four) {
    for (const item of sheet.items) {
      assert.ok(item.scale > 0)
      assert.ok(item.x >= 0 && item.y >= 0)
      assert.ok(item.x + 600 * item.scale <= sheet.width + 0.01)
      assert.ok(item.y + 800 * item.scale <= sheet.height + 0.01)
      const rect = sheetItemRect(sheet, item, { width: 600, height: 800 })
      assert.ok(rect.left >= 0 && rect.top >= 0)
      assert.ok(rect.left + rect.width <= 100.01)
      assert.ok(rect.top + rect.height <= 100.01)
    }
  }
})

test('n-up reverse reverses the sheet order, not the pages inside a sheet', () => {
  const pages = Array.from({ length: 4 }, () => ({ width: 600, height: 800 }))
  const normal = planSheets(pages, { ...DEFAULT_PRINT_SETUP, paper: 'A4', layout: 'nup', perSheet: 2 })
  const reversed = planSheets(pages, {
    ...DEFAULT_PRINT_SETUP,
    paper: 'A4',
    layout: 'nup',
    perSheet: 2,
    reverse: true,
  })
  assert.deepEqual(
    reversed.map((sheet) => sheet.items.map((item) => item.page)),
    [...normal].reverse().map((sheet) => sheet.items.map((item) => item.page)),
  )
})
