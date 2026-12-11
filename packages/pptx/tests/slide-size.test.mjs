import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// slide-size.ts is editor code (no DOM at import time), so bundle it to ESM and
// exercise the pure size math without pulling the whole renderer into the test.
const entry = fileURLToPath(new URL('../src/editor/slide-size.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const size = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const {
  EMU_PER_UNIT,
  MIN_SLIDE_EMU,
  MAX_SLIDE_EMU,
  SLIDE_SIZE_PRESETS,
  matchSlideSizePreset,
  presetSize,
  isPortrait,
  lengthToEmu,
  emuToLength,
  defaultNewSlideSize,
  saveDefaultNewSlideSize,
} = size

test('paper presets are the real sheet sizes', () => {
  assert.deepEqual(SLIDE_SIZE_PRESETS['16:9'], { cx: 12192000, cy: 6858000 })
  assert.deepEqual(SLIDE_SIZE_PRESETS['4:3'], { cx: 9144000, cy: 6858000 })
  // A4 landscape 297 × 210 mm, A3 landscape 420 × 297 mm
  assert.deepEqual(SLIDE_SIZE_PRESETS.A4, { cx: 297 * 36000, cy: 210 * 36000 })
  assert.deepEqual(SLIDE_SIZE_PRESETS.A3, { cx: 420 * 36000, cy: 297 * 36000 })
})

test('matchSlideSizePreset recognises presets in both orientations', () => {
  assert.equal(matchSlideSizePreset(SLIDE_SIZE_PRESETS['16:9']), '16:9')
  assert.equal(matchSlideSizePreset(SLIDE_SIZE_PRESETS['4:3']), '4:3')
  assert.equal(matchSlideSizePreset(SLIDE_SIZE_PRESETS.A4), 'A4')
  assert.equal(matchSlideSizePreset({ cx: 210 * 36000, cy: 297 * 36000 }), 'A4')
  assert.equal(matchSlideSizePreset(SLIDE_SIZE_PRESETS.A3), 'A3')
})

test('matchSlideSizePreset tolerates rounding but not a different size', () => {
  const a4 = SLIDE_SIZE_PRESETS.A4
  // half a millimetre still counts
  assert.equal(matchSlideSizePreset({ cx: a4.cx + 18000, cy: a4.cy }), 'A4')
  assert.equal(matchSlideSizePreset({ cx: a4.cx + 36000, cy: a4.cy }), null)
  assert.equal(matchSlideSizePreset({ cx: 20 * 36000 * 100, cy: 10 * 36000 * 100 }), null)
})

test('presetSize keeps or flips orientation', () => {
  assert.deepEqual(presetSize('A4', false), { cx: 297 * 36000, cy: 210 * 36000 })
  assert.deepEqual(presetSize('A4', true), { cx: 210 * 36000, cy: 297 * 36000 })
  assert.equal(isPortrait(presetSize('A4', true)), true)
  assert.equal(isPortrait(presetSize('16:9', false)), false)
})

test('lengthToEmu converts units and rejects out-of-range sides', () => {
  assert.equal(lengthToEmu('1', 'in'), EMU_PER_UNIT.in)
  assert.equal(lengthToEmu('25.4', 'mm'), EMU_PER_UNIT.in)
  assert.equal(lengthToEmu('2,54', 'cm'), EMU_PER_UNIT.in)
  assert.equal(lengthToEmu('10', 'in'), 10 * EMU_PER_UNIT.in)
  assert.equal(lengthToEmu('56', 'in'), MAX_SLIDE_EMU)
  assert.equal(lengthToEmu('56.1', 'in'), null)
  assert.equal(lengthToEmu('0.9', 'in'), null)
  assert.equal(lengthToEmu('', 'in'), null)
  assert.equal(lengthToEmu('abc', 'in'), null)
  assert.equal(MIN_SLIDE_EMU, EMU_PER_UNIT.in)
})

test('emuToLength renders without trailing zeros', () => {
  assert.equal(emuToLength(SLIDE_SIZE_PRESETS.A4.cx, 'mm'), '297')
  assert.equal(emuToLength(SLIDE_SIZE_PRESETS.A4.cy, 'cm'), '21')
  assert.equal(emuToLength(EMU_PER_UNIT.in, 'in'), '1')
  assert.equal(emuToLength(EMU_PER_UNIT.cm / 3, 'cm'), '0.33')
})

test('default new-slide size round-trips through storage and ignores bad entries', () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  }
  assert.equal(defaultNewSlideSize(), null)
  saveDefaultNewSlideSize(SLIDE_SIZE_PRESETS.A4)
  assert.deepEqual(defaultNewSlideSize(), SLIDE_SIZE_PRESETS.A4)
  // out of the 1–56 inch limits (or not an integer) is ignored, not clamped
  store.set('ai-slides-default-size', JSON.stringify({ cx: 0, cy: 6858000 }))
  assert.equal(defaultNewSlideSize(), null)
  store.set('ai-slides-default-size', JSON.stringify({ cx: 12192000.5, cy: 6858000 }))
  assert.equal(defaultNewSlideSize(), null)
  store.set('ai-slides-default-size', '{ not json')
  assert.equal(defaultNewSlideSize(), null)
  delete globalThis.localStorage
})
