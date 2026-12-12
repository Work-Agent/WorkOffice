// 表格列宽算法 `src/editor/table-layout/*` 的回归测试。
//
// 用例来自上游 `apps/docs/tests/table-layout.test.ts`（vitest → node:test 改写），
// 覆盖 052 / 009 / 078 / 035 / 008 / 090 这几个 Word 探针回归：
//   - 052：python-docx 的等宽占位 tcW 在字能放下时保留
//   - 009：某列长到不可断 token，其余列按各自余量吐出（总宽不变）
//   - 078：CJK 的 min-content 断行机会（避头尾）
//   - 035：合并单元格不参与最小宽度
//   - 008：min-content 超过列宽时保留左右单元格边距、按比例缩文本
//   - 090：compat < 15% 的百分比表格占满文本列 + 两侧边距
//
// 页面模块是 bundler 风格的免扩展名 import，node 不能直接跑，所以先用 esbuild
// 现场打成一个 ESM 包再 import（几百毫秒）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/editor/table-layout/index.ts', import.meta.url))
const bundlePath = fileURLToPath(new URL('../.test-table-layout.mjs', import.meta.url))
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundlePath,
  logLevel: 'error',
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
})
const {
  layoutTableColumns,
  clampColumnWidths,
  distributeContentAutofit,
  expandAutofitColWidths,
  minContentColTwips,
  reclaimSurplus,
  scaleToFit,
  textMeasureOf,
} = await import(`file://${bundlePath.replaceAll('\\', '/')}`)
await rm(bundlePath, { force: true })

/** 10 px per character, tokens split at spaces only: real advances, no slack, px-grid aligned */
const tenPx = {
  wordPx: (runs) =>
    Math.max(
      0,
      ...runs
        .map((r) => r.text)
        .join('')
        .split(' ')
        .map((w) => w.length * 10),
    ),
  linePx: (runs) => runs.reduce((sum, r) => sum + r.text.length * 10, 0),
  measured: true,
}
const heuristic = textMeasureOf(null)

const cell = (text) => ({ paras: [text] })
const LETTER = { avail: 12240 - 1440, fit: 9360 }

/** python-docx placeholder: tblW auto, n equal gridCols, every tcW = gridCol (parse keeps them) */
function uniform(rows, colTwips) {
  return {
    rows: rows.map((r) => r.map(cell)),
    colWidthsTwips: rows[0].map(() => colTwips),
    colWidthsPct: rows[0].map(() => 100 / rows[0].length),
    autoLayout: true,
    autoFit: 'contents',
  }
}

test('052: a uniform placeholder grid whose words fit is kept', () => {
  const t = uniform([['#', 'Tabela', 'QE', 'R1', 'R2', 'R3']], 1504)
  const laid = layoutTableColumns(t, LETTER, tenPx)
  assert.equal(laid.changed, false)
  assert.deepEqual(laid.phases, [])
  assert.deepEqual(laid.widths, [1504, 1504, 1504, 1504, 1504, 1504])
  assert.equal(expandAutofitColWidths(t, LETTER.avail, LETTER.fit, null), t)
})

test('009: a column grows to its unbreakable token and the others give the growth back', () => {
  const token = 'qualificada/simples/nenhuma/risco'
  const t = uniform([['Item', 'Descricao', 'Base', token]], 2256)
  const laid = layoutTableColumns(t, { avail: 9024 + 1440, fit: 9024 }, tenPx)
  const min = 15 * Math.ceil(token.length * 10 + 216 / 15)
  assert.deepEqual(laid.phases, ['grow-min', 'reclaim'])
  assert.equal(laid.widths[3], min)
  assert.equal(laid.widths.reduce((a, b) => a + b, 0), 4 * 2256)
  assert.deepEqual(laid.widths, [1077, 1695, 1077, min])
})

test('009 tokenizer: "/" is not a break opportunity, a space is', () => {
  const slash = [{ text: 'qualificada/simples/nenhuma/risco' }]
  const spaced = [{ text: 'qualificada simples nenhuma risco' }]
  assert.ok(heuristic.wordPx(slash) > heuristic.wordPx(spaced) * 2)
  assert.equal(heuristic.measured, false)
})

test('078: CJK min-content breaks between any two characters except before a closer / after an opener', () => {
  const w = (text) => heuristic.wordPx([{ text, sizeHalfPoints: 20 }])
  const em = w('\u3042')
  assert.equal(w('\u3042\u3044'), em)
  assert.equal(w('\u5e83\u544a\u5b85\u914d'), em)
  assert.equal(w('\u3042\u30fc\u3044'), em)
  assert.equal(w('\u3042\u3041\u3044'), em)
  assert.equal(w('\u3042\u3001'), 2 * em)
  assert.equal(w('\uff08\u3042'), 2 * em)
  assert.equal(w('\u3042\u3044\u3046\u3001\u3048\u304a'), 2 * em)
  assert.equal(w('\u3042\u30fb\u3044'), 2 * em)
  assert.equal(w('\u3042SNS\u3044'), w('SNS'))
  assert.equal(w('SNS\u3001 x'), w('SNS') + em)
  assert.equal(w('\uff08SNS \u3042'), em + w('SNS'))
})

test('035: the grown column takes the widest word of any row, merged-away cells demand nothing', () => {
  const t = {
    rows: [
      [cell('N.'), cell('Descricao'), cell('Data')],
      [cell('1'), cell('intercorrencias/desvios'), cell('2025')],
      [cell('2'), { paras: ['merged'], vMerge: 'continue' }, cell('2025')],
    ],
    colWidthsTwips: [1800, 1800, 1800],
    colWidthsPct: [33.3, 33.3, 33.4],
    autoLayout: true,
  }
  const mins = minContentColTwips(t, 3, tenPx)
  assert.deepEqual(mins, [
    15 * Math.ceil(2 * 10 + 216 / 15),
    15 * Math.ceil(23 * 10 + 216 / 15),
    15 * Math.ceil(4 * 10 + 216 / 15),
  ])
  const laid = layoutTableColumns(t, LETTER, tenPx)
  assert.deepEqual(laid.phases, ['grow-min'])
  assert.deepEqual(laid.widths, [1800, mins[1], 1800])
})

test('heuristic measure: 8 % slack over the estimate, none for a grid Word laid out (layoutGrid)', () => {
  const t = {
    rows: [[cell('Levantamento'), cell('x')]],
    colWidthsTwips: [600, 600],
    colWidthsPct: [50, 50],
    autoLayout: true,
  }
  const px = heuristic.wordPx([{ text: 'Levantamento' }])
  assert.equal(minContentColTwips(t, 2, heuristic)[0], Math.ceil(px * 1.08 * 15) + 216)
  assert.equal(
    minContentColTwips({ ...t, layoutGrid: true }, 2, heuristic, true)[0],
    Math.ceil(px * 15) + 216,
  )
})

test('one token wider than the column: the minimums scale together instead of spilling', () => {
  const t = uniform([['a', 'x'.repeat(80)]], 1000)
  const laid = layoutTableColumns(t, { avail: 3000, fit: 3000 }, tenPx)
  assert.deepEqual(laid.phases, ['grow-min', 'reclaim', 'scale'])
  assert.equal(laid.widths.reduce((a, b) => a + b, 0), 3000)
  assert.ok(laid.widths.every((w) => w >= 1))
})

test('008: min-contents over the column keep the side margins and scale the text widths', () => {
  const t = uniform(
    [
      ['A', 'B', 'C', 'D'],
      ['m'.repeat(40), 'mmmmm', 'mmmmm', 'mmmmm'],
    ],
    2256,
  )
  const laid = layoutTableColumns(t, { avail: 10466, fit: 9026 }, tenPx)
  assert.deepEqual(laid.phases, ['grow-min', 'reclaim', 'scale'])
  assert.deepEqual(laid.widths, [6134, 964, 964, 964])
})

test('090: compat < 15 pct table spans the column plus both cell margins', () => {
  const t = {
    rows: [[cell('id'), cell('a much longer description of the row')]],
    colWidthsTwips: [2640, 2640],
    colWidthsPct: [50, 50],
    widthPct: 100,
    autoLayout: true,
    contentAutofit: true,
  }
  const sum = (w) => w.reduce((a, b) => a + b, 0)
  assert.equal(sum(layoutTableColumns(t, LETTER, tenPx, { legacy: true }).widths), 9360 + 216)
  const fixedCells = layoutTableColumns({ ...t, contentAutofit: false }, LETTER, tenPx, {
    legacy: true,
  })
  assert.equal(fixedCells.changed, true)
  assert.equal(sum(fixedCells.widths), 9360 + 216)
  assert.equal(layoutTableColumns({ ...t, contentAutofit: false }, LETTER, tenPx).changed, false)
  const wide = { ...t, rows: [[cell('x'.repeat(700)), cell('y'.repeat(100))]] }
  const grown = layoutTableColumns(wide, LETTER, tenPx, { legacy: true })
  assert.ok(grown.phases.includes('scale'))
  assert.equal(sum(grown.widths), 9360 + 216)
  assert.equal(sum(layoutTableColumns(t, LETTER, tenPx).widths), 9360)
  assert.equal(sum(layoutTableColumns(t, LETTER, tenPx, { legacy: true, nested: true }).widths), 9360)
  assert.equal(
    sum(layoutTableColumns({ ...t, floatSide: 'left' }, LETTER, tenPx, { legacy: true }).widths),
    9360,
  )
  assert.equal(
    sum(
      layoutTableColumns({ ...t, cellMarTwips: { left: 200, right: 200 } }, LETTER, tenPx, {
        legacy: true,
      }).widths,
    ),
    9360 + 400,
  )
})

test('pct table without tcW: pct resolution then CSS-style content distribution', () => {
  const t = {
    rows: [[cell('id'), cell('a much longer description of the row')]],
    colWidthsTwips: [2640, 2640],
    colWidthsPct: [50, 50],
    widthPct: 100,
    autoLayout: true,
    contentAutofit: true,
  }
  const laid = layoutTableColumns(t, LETTER, tenPx)
  assert.deepEqual(laid.phases, ['pct-resolve', 'content-autofit'])
  assert.equal(laid.resolvedPct, true)
  assert.equal(laid.widths.reduce((a, b) => a + b, 0), 9360)
  assert.ok(laid.widths[0] < laid.widths[1])
  const model = expandAutofitColWidths(t, LETTER.avail, LETTER.fit, null)
  assert.equal(model.widthPct, undefined)
})

test('pct table whose grid stands still bounds its nested tables by the resolved shares', () => {
  const nested = {
    rows: [[cell('n'), cell('m')]],
    colWidthsTwips: [4000, 4000],
    colWidthsPct: [50, 50],
    autoLayout: true,
  }
  const t = {
    rows: [[{ paras: [''], nestedTables: [nested] }, cell('b')]],
    colWidthsTwips: [100, 100],
    colWidthsPct: [50, 50],
    widthPct: 50,
    autoLayout: true,
  }
  const laid = layoutTableColumns(t, LETTER, tenPx)
  assert.equal(laid.changed, false)
  assert.deepEqual(laid.widths, [2340, 2340])
  const model = expandAutofitColWidths(t, LETTER.avail, LETTER.fit, null)
  const nt = model.rows[0][0].nestedTables[0]
  assert.equal(nt.colWidthsTwips.reduce((a, b) => a + b, 0), 2340 - 216)
})

test('reclaimSurplus takes pro rata over the floor and never below it', () => {
  assert.deepEqual(reclaimSurplus([1000, 2000, 500], [500, 500, 500], 1500), [625, 875, 500])
  assert.deepEqual(reclaimSurplus([500, 500], [500, 500], 100), [500, 500])
})

test('scaleToFit compresses proportionally with a 1-twip floor', () => {
  assert.deepEqual(scaleToFit([3000, 1000], 2000), [1500, 500])
  assert.deepEqual(scaleToFit([3000, 1], 2000), [1999, 1])
  const same = [100, 200]
  assert.equal(scaleToFit(same, 300), same)
})

test('scaleToFit over floors keeps the floors and scales the rest', () => {
  assert.deepEqual(scaleToFit([3000, 1000], 2000, [200, 200]), [1444, 556])
  assert.deepEqual(scaleToFit([3000, 1000], 300, [200, 200]), [225, 75])
  assert.deepEqual(scaleToFit([3000, 1000, 1000], 2000, [100, 100, 100]), [1148, 426, 426])
})

test('distributeContentAutofit: over the max sum by max, between by (max - min), under by scale', () => {
  assert.deepEqual(distributeContentAutofit(600, [100, 100], [200, 200]), [300, 300])
  assert.deepEqual(distributeContentAutofit(300, [100, 100], [200, 300]), [133, 167])
  assert.deepEqual(distributeContentAutofit(100, [100, 100], [200, 200]), [50, 50])
})

test('clampColumnWidths: null when the grid fits, else the surplus over min-content is cut', () => {
  const t = uniform([['a', 'b']], 5000)
  assert.equal(clampColumnWidths(t, 12240, tenPx), null)
  const clamped = clampColumnWidths(t, 6000, tenPx)
  assert.deepEqual(clamped.widths, [3000, 3000])
  assert.equal(clamped.budget, 6000)
})
