// 边框和底纹：段落 attrs 的换算（纯逻辑）
//
// 对话框只收集值，真正写进段落的 attrs 由 `src/editor/borders-shading.ts` 产生；
// 这些 attrs 同时被 CSS（editor/extensions.ts）与保存（editor/convert.ts → w:pBdr）消费，
// 所以这里锁住形状。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { bordersShadingAttrs, bordersShadingFromAttrs, LINE_WIDTHS } = await bundleEntry(
  'src/editor/borders-shading.ts',
  'borders-shading',
)

const box = {
  sides: { t: true, b: true, l: true, r: true },
  color: 'C00000',
  szPt: 1.5,
  spacePt: 4,
  shading: 'FFFF00',
}

test('方框：四边都画，颜色/线宽/间距进 borderLines', () => {
  const attrs = bordersShadingAttrs(box)
  assert.equal(attrs.borders, 'tblr')
  assert.equal(attrs.borderReset, null)
  assert.deepEqual(JSON.parse(attrs.borderLines), {
    t: { color: 'c00000', szPt: 1.5, spacePt: 4 },
    b: { color: 'c00000', szPt: 1.5, spacePt: 4 },
    l: { color: 'c00000', szPt: 1.5, spacePt: 4 },
    r: { color: 'c00000', szPt: 1.5, spacePt: 4 },
  })
  assert.equal(attrs.shadingFill, 'ffff00')
  assert.equal(attrs.shadingClear, false)
})

test('无边框：borders/borderLines 清空，并用 borderReset 取消样式里的边', () => {
  const attrs = bordersShadingAttrs({
    ...box,
    sides: { t: false, b: false, l: false, r: false },
    shading: null,
  })
  assert.equal(attrs.borders, null)
  assert.equal(attrs.borderLines, null)
  assert.equal(attrs.borderReset, 'tblr')
  assert.equal(attrs.shadingFill, null)
  assert.equal(attrs.shadingClear, true)
})

test('自定义单边 + 间距 0：不写 spacePt（省掉默认值）', () => {
  const attrs = bordersShadingAttrs({
    ...box,
    sides: { t: false, b: true, l: false, r: false },
    spacePt: 0,
  })
  assert.equal(attrs.borders, 'b')
  assert.deepEqual(JSON.parse(attrs.borderLines), { b: { color: 'c00000', szPt: 1.5 } })
})

test('反向解析：边/颜色/线宽/底纹能回到对话框的初值', () => {
  const attrs = bordersShadingAttrs(box)
  const value = bordersShadingFromAttrs(attrs)
  assert.deepEqual(value.sides, { t: true, b: true, l: true, r: true })
  assert.equal(value.color, 'C00000')
  assert.equal(value.szPt, 1.5)
  assert.equal(value.spacePt, 4)
  assert.equal(value.shading, 'FFFF00')
})

test('反向解析：空 attrs 回落成"无线、默认线宽、无填充"', () => {
  const value = bordersShadingFromAttrs({})
  assert.deepEqual(value.sides, { t: false, b: false, l: false, r: false })
  assert.equal(value.szPt, LINE_WIDTHS[0])
  assert.equal(value.shading, null)
})

test('反向解析：borderReset 指定的边即使 borders 里有也不算画线', () => {
  const value = bordersShadingFromAttrs({ borders: 'tblr', borderReset: 'tb' })
  assert.deepEqual(value.sides, { t: false, b: false, l: true, r: true })
})
