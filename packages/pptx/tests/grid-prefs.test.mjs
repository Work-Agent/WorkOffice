// 网格偏好与网格线：纯逻辑（localStorage 读写 + 间距夹取 + 生成的线）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

/** 最小 localStorage（模块在无存储时会回落默认值，这里要测往返） */
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

const entry = fileURLToPath(new URL('../src/editor/grid-prefs.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { clampSpacing, gridLines, GRID_SPACING_MIN, GRID_SPACING_MAX, DEFAULT_GRID_PREFS, loadGridPrefs, saveGridPrefs } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64'))

test('间距夹取在 4..200 px', () => {
  assert.equal(clampSpacing(1), GRID_SPACING_MIN)
  assert.equal(clampSpacing(999), GRID_SPACING_MAX)
  assert.equal(clampSpacing(19.6), 20)
})

test('网格线：从 0 起每 spacing 一条，不越过页面边界', () => {
  const { v, h } = gridLines(20, 100, 60)
  assert.deepEqual(v, [20, 40, 60, 80])
  assert.deepEqual(h, [20, 40])
})

test('偏好：默认值 + localStorage 往返（坏数据回落默认）', () => {
  assert.deepEqual(loadGridPrefs(), DEFAULT_GRID_PREFS)
  saveGridPrefs({ spacingPx: 15, show: true, snap: true, snapObjects: false })
  assert.deepEqual(loadGridPrefs(), { spacingPx: 15, show: true, snap: true, snapObjects: false })
  store.set('slides.gridPrefs', '{oops')
  assert.deepEqual(loadGridPrefs(), DEFAULT_GRID_PREFS)
  store.clear()
})
