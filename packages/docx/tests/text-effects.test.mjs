// 文字效果：docTextStyle attrs ↔ 对话框值（纯逻辑）+ 映像的保存往返
//
// 编辑器渲染 w14 轮廓/发光/映像与旧式 w:outline|emboss|imprint|shadow
// （`editor/text-effects.ts`、`convert.ts`）。这里锁两件事：
//   1. 对话框值 ↔ mark attrs：关掉的效果写 null（清掉文件里的值），
//      颜色去 # 变小写，透明度 1 不写；映像的三个预设（紧密/半/全）；
//   2. 保存：mark 的 `fxOwn` 是引擎唯一会写进 w:rPr 的「编辑者设定」，
//      开了就写 w14:reflection，关掉就把元素删掉。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, strFromU8 } from 'fflate'
import { installDom, bundleEntry } from './editor-harness.mjs'
import { buildDocx } from './fixtures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.text-effects-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/editor/text-effects'",
    "export * from '../src/editor/editor/convert'",
    "export { parseDocx, saveDocx } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.text-effects-entry-${process.pid}.ts`, 'text-effects')
await rm(entry, { force: true })

const {
  textEffectsValue,
  textEffectsAttrs,
  DEFAULT_TEXT_EFFECTS,
  LEGACY_TEXT_EFFECTS,
  REFLECTION_PRESETS,
  reflectionDecl,
  parseReflectionAttr,
  sameReflection,
  blocksToPmDoc,
  pmDocToSavePlan,
  parseDocx,
  saveDocx,
} = mod

const REFLECTION_OFF = { on: false, startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 }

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
  assert.deepEqual(value.reflection, REFLECTION_OFF)
})

test('已存的映像（w14:reflection）：还原成对话框值', () => {
  const value = textEffectsValue({
    textReflection: JSON.stringify({ startAlpha: 0.52, endPos: 0.35, blurPt: 0.5, distPt: 0 }),
  })
  assert.deepEqual(value.reflection, { on: true, startAlpha: 0.52, endPos: 0.35, blurPt: 0.5, distPt: 0 })
})

test('写回：关闭的效果写 null，颜色规范化，透明度 1 省略', () => {
  const patch = textEffectsAttrs({
    outline: { on: true, color: '#C00000', widthPt: 2, alpha: 1 },
    glow: { on: false, color: 'FFFF00', radiusPt: 4, alpha: 1 },
    effect: 'none',
    reflection: REFLECTION_OFF,
  })
  assert.deepEqual(JSON.parse(patch.textOutline), { color: 'c00000', widthPt: 2 })
  assert.equal(patch.glow, null)
  assert.equal(patch.textEffect, null)
  assert.equal(patch.textReflection, null)
  const own = JSON.parse(patch.fxOwn)
  assert.deepEqual(own.outline, { color: 'c00000', widthPt: 2 })
  assert.equal(own.glow, null)
  assert.equal(own.reflection, null)
})

test('透明度与半径保留；旧式效果可选列表不含 w14 效果', () => {
  const patch = textEffectsAttrs({
    outline: { on: false, color: '000000', widthPt: 1, alpha: 1 },
    glow: { on: true, color: '00B0F0', radiusPt: 8, alpha: 0.25 },
    effect: 'emboss',
    reflection: REFLECTION_OFF,
  })
  assert.deepEqual(JSON.parse(patch.glow), { color: '00b0f0', radiusPt: 8, alpha: 0.25 })
  assert.equal(patch.textEffect, 'emboss')
  assert.deepEqual([...LEGACY_TEXT_EFFECTS], ['none', 'outline', 'shadow', 'emboss', 'imprint'])
})

test('往返：写入再读回不丢值（含映像）', () => {
  const value = {
    outline: { on: true, color: '0070c0', widthPt: 1.5, alpha: 0.75 },
    glow: { on: true, color: 'ffff00', radiusPt: 4, alpha: 1 },
    effect: 'imprint',
    reflection: { on: true, startAlpha: 0.5, endPos: 0.9, blurPt: 0.5, distPt: 0 },
  }
  assert.deepEqual(textEffectsValue(textEffectsAttrs(value)), value)
})

test('映像预设：紧密/半/全 依次露出更多；渲染成 box-reflect 的渐变', () => {
  assert.deepEqual(
    REFLECTION_PRESETS.map((p) => p.id),
    ['tight', 'half', 'full'],
  )
  const ends = REFLECTION_PRESETS.map((p) => p.reflection.endPos)
  assert.ok(ends[0] < ends[1] && ends[1] < ends[2])
  assert.equal(
    reflectionDecl(REFLECTION_PRESETS[1].reflection),
    '-webkit-box-reflect:below 0pt linear-gradient(transparent 45%,rgba(0,0,0,0.5))',
  )
  assert.equal(parseReflectionAttr('not json'), undefined)
  assert.ok(sameReflection(REFLECTION_PRESETS[0].reflection, REFLECTION_PRESETS[0].reflection))
  assert.ok(!sameReflection(REFLECTION_PRESETS[0].reflection, REFLECTION_PRESETS[2].reflection))
})

test('保存：mark 的 fxOwn 落到 Run.fxOwn，写真 w14:reflection / w14:glow', async () => {
  const parsed = await parseDocx(new Uint8Array(buildDocx()))
  const blocks = parsed.blocks
  const target = blocks.find((b) => (b.runs ?? []).some((r) => r.text.trim().length > 1))
  const patch = textEffectsAttrs({
    outline: { on: false, color: '000000', widthPt: 1, alpha: 1 },
    glow: { on: true, color: 'FFFF00', radiusPt: 4, alpha: 1 },
    effect: 'none',
    reflection: { on: true, startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 },
  })
  // 走真实编辑器路径：blocks → PM doc（mark attrs）→ save plan → saveDocx
  target.runs[0] = {
    ...target.runs[0],
    fxOwn: JSON.parse(patch.fxOwn),
    glow: JSON.parse(patch.glow),
    textReflection: JSON.parse(patch.textReflection),
  }
  const pm = blocksToPmDoc(blocks, [])
  const plan = pmDocToSavePlan(pm, blocks)
  const saved = await saveDocx(parsed, plan.saveBlocks, {})
  const xml = strFromU8(unzipSync(saved)['word/document.xml'])
  assert.match(xml, /<w14:reflection\b[^>]*w14:endPos="55000"/)
  assert.match(xml, /<w14:glow\b/)
})

test('保存：关掉映像（fxOwn.reflection = null）会把 w14:reflection 元素删掉', async () => {
  // 先造一份带反映的文档
  const base = await parseDocx(new Uint8Array(buildDocx()))
  const seed = base.blocks.find((b) => (b.runs ?? []).some((r) => r.text.trim().length > 1))
  seed.runs[0] = {
    ...seed.runs[0],
    textReflection: { startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 },
    fxOwn: { reflection: { startAlpha: 0.5, endPos: 0.55, blurPt: 0.5, distPt: 0 } },
  }
  const withReflection = await saveDocx(
    base,
    pmDocToSavePlan(blocksToPmDoc(base.blocks, []), base.blocks).saveBlocks,
    {},
  )
  assert.match(strFromU8(unzipSync(withReflection)['word/document.xml']), /w14:reflection/)

  // 重新打开，关掉映像
  const reopened = await parseDocx(withReflection)
  const run = reopened.blocks.find((b) => (b.runs ?? []).some((r) => r.text.trim().length > 1)).runs[0]
  run.textReflection = undefined
  run.fxOwn = { reflection: null }
  const cleared = await saveDocx(
    reopened,
    pmDocToSavePlan(blocksToPmDoc(reopened.blocks, []), reopened.blocks).saveBlocks,
    {},
  )
  assert.doesNotMatch(strFromU8(unzipSync(cleared)['word/document.xml']), /w14:reflection/)
})
