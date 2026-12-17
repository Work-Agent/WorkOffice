// 排版内核开关 `src/editor/layout-kernel.ts` + `convert.ts` 的表格列宽接缝。
//
// 验证两件事：
//   1. 默认（legacy）行为不变 —— 开关关掉时输出的列宽与开关引入前一致；
//   2. 打开新内核（?layoutKernel=next / localStorage）时，输出与
//      `table-layout` 的同名实现逐个相等，说明接缝真的接对了。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))

/** localStorage 桩：开关模块只读它 */
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

const outdir = join(root, '.test-layout-kernel')
await build({
  entryPoints: [
    join(root, 'src/editor/editor/convert.ts'),
    join(root, 'src/editor/table-layout/index.ts'),
    join(root, 'src/editor/layout-kernel.ts'),
  ],
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  tsconfig: join(root, 'tsconfig.json'),
  external: [
    'node:*',
    'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
    'assert', 'url', 'http', 'https', 'net', 'tls',
  ],
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'dataurl', '.woff2': 'dataurl', '.css': 'empty', '.json': 'json' },
})
const convert = await import(`file://${join(outdir, 'editor/convert.js').replaceAll('\\', '/')}`)
const tableLayout = await import(`file://${join(outdir, 'table-layout/index.js').replaceAll('\\', '/')}`)
const kernel = await import(`file://${join(outdir, 'layout-kernel.js').replaceAll('\\', '/')}`)
await rm(outdir, { recursive: true, force: true })

const cell = (text) => ({ paras: [text] })
const LETTER = { avail: 12240 - 1440, fit: 9360 }
const uniform = (rows, twips) => ({
  rows: rows.map((r) => r.map(cell)),
  colWidthsTwips: rows[0].map(() => twips),
  colWidthsPct: rows[0].map(() => 100 / rows[0].length),
  autoLayout: true,
  autoFit: 'contents',
})

const FIXTURES = [
  { name: '等宽占位 6 列', model: uniform([['#', 'Tabela', 'QE', 'R1', 'R2', 'R3']], 1504), budget: LETTER },
  {
    name: '长 token 撑列',
    model: uniform([['Item', 'Descricao', 'Base', 'qualificada/simples/nenhuma/risco']], 2256),
    budget: { avail: 9024 + 1440, fit: 9024 },
  },
  {
    name: 'pct + contentAutofit',
    model: {
      rows: [[cell('id'), cell('a much longer description of the row')]],
      colWidthsTwips: [2640, 2640],
      colWidthsPct: [50, 50],
      widthPct: 100,
      autoLayout: true,
      contentAutofit: true,
    },
    budget: LETTER,
  },
  {
    name: '多行取最宽词',
    model: {
      rows: [
        [cell('N.'), cell('Descricao'), cell('Data')],
        [cell('1'), cell('intercorrencias/desvios'), cell('2025')],
      ],
      colWidthsTwips: [1800, 1800, 1800],
      colWidthsPct: [33.3, 33.3, 33.4],
      autoLayout: true,
    },
    budget: LETTER,
  },
]

const widths = (model, budget) =>
  convert.expandAutofitColWidths(model, budget.avail, budget.fit, null)?.colWidthsTwips ?? null

test('默认走 next：开关未设置时 layoutKernel() === next', () => {
  store.clear()
  assert.equal(kernel.layoutKernel(), 'next')
  assert.equal(kernel.usesNextTableLayout(), true)
})

test('回退 legacy：开关设为 legacy 时输出与 legacy 实现逐个相等', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  assert.equal(kernel.layoutKernel(), 'legacy')
  assert.equal(kernel.usesNextTableLayout(), false)
  for (const fixture of FIXTURES) {
    assert.deepEqual(
      widths(fixture.model, fixture.budget),
      convert.expandAutofitColWidthsLegacy(fixture.model, fixture.budget.avail, fixture.budget.fit, null)
        ?.colWidthsTwips ?? null,
      `${fixture.name} 应与 legacy 一致`,
    )
  }
  kernel.setLayoutKernel(null)
})

test('打开新内核时输出与 table-layout 的同名实现逐个相等', () => {
  kernel.setLayoutKernel('next')
  assert.equal(kernel.usesNextTableLayout(), true)
  for (const fixture of FIXTURES) {
    const viaSeam = widths(fixture.model, fixture.budget)
    const direct =
      tableLayout.expandAutofitColWidths(fixture.model, fixture.budget.avail, fixture.budget.fit, null)
        ?.colWidthsTwips ?? null
    assert.deepEqual(viaSeam, direct, `${fixture.name} 应等于 table-layout 直调结果`)
  }
  kernel.setLayoutKernel(null)
})

test('URL 参数优先于 localStorage', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  globalThis.location = { search: '?layoutKernel=next' }
  assert.equal(kernel.layoutKernel(), 'next')
  globalThis.location = { search: '' }
  assert.equal(kernel.layoutKernel(), 'legacy')
  delete globalThis.location
  kernel.setLayoutKernel(null)
})

test('长 token 用例：新旧确实给出不同列宽（这就是切默认要确认的差异）', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  const legacyWidths = widths(FIXTURES[1].model, FIXTURES[1].budget)
  kernel.setLayoutKernel('next')
  const nextWidths = widths(FIXTURES[1].model, FIXTURES[1].budget)
  kernel.setLayoutKernel(null)
  assert.notDeepEqual(legacyWidths, nextWidths)
  // 新内核让那一列长到不可断 token，其余列吐出增长（总宽不变）
  assert.equal(
    nextWidths.reduce((a, b) => a + b, 0),
    legacyWidths.reduce((a, b) => a + b, 0),
  )
})
