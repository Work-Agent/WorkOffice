import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf } from './harness.mjs'

// Pure blip XML helpers.
const entry = fileURLToPath(new URL('../src/shared/image-effects.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { normalizeImageStyle, blipEffectNodes, applyBlipStyle } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('normalizeImageStyle clamps numbers and normalizes colors', () => {
  assert.deepEqual(normalizeImageStyle({ duotone: ['#0e1a2b', 'ffb000'], brightness: 2, contrast: -3 }), {
    duotone: ['0E1A2B', 'FFB000'],
    brightness: 1,
    contrast: -1,
  })
  assert.equal(normalizeImageStyle({ duotone: ['navy', '#fff'] }), null)
  assert.equal(normalizeImageStyle({ brightness: 'x' }), null)
  assert.equal(normalizeImageStyle(null), null)
})

test('blipEffectNodes keeps duotone before lum and quotes per-100k values', () => {
  assert.equal(
    blipEffectNodes({ duotone: ['000000', 'FFFFFF'], brightness: 0.25, contrast: -0.5 }),
    '<a:duotone><a:srgbClr val="000000"/><a:srgbClr val="FFFFFF"/></a:duotone>' +
      '<a:lum bright="25000" contrast="-50000"/>',
  )
  assert.equal(blipEffectNodes({}), '')
})

test('applyBlipStyle inserts into self-closing and paired blips', () => {
  const selfClosing = '<p:pic><a:blip r:embed="rId1"/></p:pic>'
  assert.match(
    applyBlipStyle(selfClosing, { brightness: 0 }),
    /<a:blip r:embed="rId1"><a:lum bright="0" contrast="0"\/><\/a:blip>/,
  )
  const paired = '<a:blip r:embed="rId1"><a:alphaModFix amt="50000"/></a:blip>'
  const applied = applyBlipStyle(paired, { duotone: ['000000', 'FFFFFF'] })
  assert.match(applied, /<a:alphaModFix amt="50000"\/><a:duotone>/)
})

test('applyBlipStyle replaces previous effects and keeps extLst last', () => {
  const withExt = '<a:blip r:embed="x"><a:lum bright="1" contrast="2"/><a:extLst><a:ext uri="u"/></a:extLst></a:blip>'
  const next = applyBlipStyle(withExt, { duotone: ['111111', 'EEEEEE'] })
  assert.equal((next.match(/<a:lum /g) ?? []).length, 0)
  assert.match(next, /<a:duotone>[\s\S]*<a:extLst>/)
  // empty style strips effects
  assert.equal(applyBlipStyle(next, {}), '<a:blip r:embed="x"><a:extLst><a:ext uri="u"/></a:extLst></a:blip>')
})

test('create writes duotone/lum into the slide XML', async () => {
  const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
  const contribution = await loadEngine()
  const harness = createHarness(contribution, seed)
  const ref = 'file:///work/effects.pptx'
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAEUlEQVR4nGNwKTqCFTEMpAQArWJG4bDXCocAAAAASUVORK5CYII='
  try {
    await harness.run('create', {
      ref,
      style: 'consulting-navy',
      pages: JSON.stringify([
        {
          layout: 'left_text_right_image',
          type: 'content',
          title: 'Effect',
          body: ['tint'],
          image: png,
          imageStyle: { duotone: ['#0E1A2B', '#FFB000'], brightness: 0.1, contrast: 0.2 },
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get(ref), 1)
    assert.match(xml, /<a:duotone><a:srgbClr val="0E1A2B"\/><a:srgbClr val="FFB000"\/><\/a:duotone>/)
    assert.match(xml, /<a:lum bright="10000" contrast="20000"\/>/)
  } finally {
    harness.stop()
  }
})
