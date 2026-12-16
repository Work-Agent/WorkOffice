// 分栏对话框：等宽/不等宽列与分隔线写回节设置
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { withColumns } = await bundleEntry('src/editor/section-columns.ts', 'section-columns')

const base = {
  pageWidth: 11906,
  pageHeight: 16838,
  orientation: 'portrait',
  marginTop: 1440,
  marginRight: 1800,
  marginBottom: 1440,
  marginLeft: 1800,
  pageBorder: false,
  columns: 1,
}

test('等宽分栏：栏数 / 间距 / 分隔线，清掉旧的不等宽列表', () => {
  const prev = { ...base, columns: 2, colWidths: [2000, 4000], colSpaces: [720], colEqualWidth: false }
  const next = withColumns(
    prev,
    { columns: 3, colSpace: 480, lineBetween: true },
    prev,
  )
  assert.equal(next.columns, 3)
  assert.equal(next.colSpace, 480)
  assert.equal(next.colSep, true)
  assert.equal(next.colWidths, undefined)
  assert.equal(next.colSpaces, undefined)
  assert.equal(next.colEqualWidth, true)
})

test('不等宽分栏：保留 widths/spaces 并标记 equalWidth=false；按文本宽度缩放', () => {
  const from = { ...base, marginLeft: 1800, marginRight: 1800 }
  const next = withColumns(
    base,
    { columns: 2, colWidths: [2400, 4800], colSpaces: [720], lineBetween: false },
    from,
  )
  assert.equal(next.columns, 2)
  assert.equal(next.colEqualWidth, false)
  assert.deepEqual(next.colWidths, [2400, 4800])
  assert.deepEqual(next.colSpaces, [720])
  assert.equal(next.colSep, false)
  assert.equal(next.colSpace, undefined)
})
