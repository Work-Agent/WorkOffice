// 文字效果：docTextStyle attrs ↔ 对话框值（纯逻辑）
//
// 编辑器已经渲染并保存 w14 轮廓/发光与旧式 w:outline|emboss|imprint|shadow
// （`editor/text-effects.ts`、`convert.ts`），所以这里只锁「对话框值 ↔ mark attrs」：
// 关掉的效果写 null（清掉文件里的值），颜色去 # 变小写，透明度 1 不写。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { textEffectsValue, textEffectsAttrs, DEFAULT_TEXT_EFFECTS, LEGACY_TEXT_EFFECTS } =
  await bundleEntry('src/editor/editor/text-effects.ts', 'text-effects')

test('空 attrs：全部效果关闭', () => {
  assert.deepEqual(textEffectsValue({}), DEFAULT_TEXT_EFFECTS)
})

test('已存的效果：JSON 字符串还原成对话框值', () => {
  const value = textEffectsValue({
    textOutline: JSON.stringify({ color: 'c00000', widthPt: 1.5, alpha: 0.5 }),
    glow: JSON.stringify({ color: 'ffff00', radiusPt: 6 }),
    textEffect: 'shadow',
  })
  assert.deepEqual(value.outline, { on: true, color: 'c00000', widthPt: 1.5, alpha: 0.5 })
  assert.deepEqual(value.glow, { on: true, color: 'ffff00', radiusPt: 6, alpha: 1 })
  assert.equal(value.effect, 'shadow')
})

test('写回：关闭的效果写 null，颜色规范化，透明度 1 省略', () => {
  const patch = textEffectsAttrs({
    outline: { on: true, color: '#C00000', widthPt: 2, alpha: 1 },
    glow: { on: false, color: 'FFFF00', radiusPt: 4, alpha: 1 },
    effect: 'none',
  })
  assert.deepEqual(JSON.parse(patch.textOutline), { color: 'c00000', widthPt: 2 })
  assert.equal(patch.glow, null)
  assert.equal(patch.textEffect, null)
})

test('透明度与半径保留；旧式效果可选列表不含 w14 效果', () => {
  const patch = textEffectsAttrs({
    outline: { on: false, color: '000000', widthPt: 1, alpha: 1 },
    glow: { on: true, color: '00B0F0', radiusPt: 8, alpha: 0.25 },
    effect: 'emboss',
  })
  assert.deepEqual(JSON.parse(patch.glow), { color: '00b0f0', radiusPt: 8, alpha: 0.25 })
  assert.equal(patch.textEffect, 'emboss')
  assert.deepEqual([...LEGACY_TEXT_EFFECTS], ['none', 'outline', 'shadow', 'emboss', 'imprint'])
})

test('往返：写入再读回不丢值', () => {
  const value = {
    outline: { on: true, color: '0070c0', widthPt: 1.5, alpha: 0.75 },
    glow: { on: true, color: 'ffff00', radiusPt: 4, alpha: 1 },
    effect: 'imprint',
  }
  assert.deepEqual(textEffectsValue(textEffectsAttrs(value)), value)
})
