import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// design.ts expands high-level pages into px specs; all pure, so bundle and test
// the page-level layout parameters without a renderer.
const entry = fileURLToPath(new URL('../src/shared/design.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { expandDeck } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const STYLE = 'consulting-navy'
const page = (extra) => ({
  layout: 'title_and_bullets',
  type: 'content',
  title: 'Where the margin went',
  body: ['fuel', 'labor'],
  ...extra,
})

const texts = (deck) =>
  deck.pages[0].elements.filter((element) => element.type === 'text')

test('tone dark flips the content background to the preset dark token', () => {
  const light = expandDeck([page()], STYLE)
  const dark = expandDeck([page({ tone: 'dark' })], STYLE)
  assert.notEqual(dark.pages[0].background, light.pages[0].background)
  // consulting-navy: bg #0E1A2B / bgContent #FFFFFF
  assert.equal(String(light.pages[0].background).toUpperCase(), '#FFFFFF')
  assert.equal(String(dark.pages[0].background).toUpperCase(), '#0E1A2B')
})

test('density scales content boxes around the canvas centre', () => {
  const normal = expandDeck([page({ density: 'normal' })], STYLE)
  const dense = expandDeck([page({ density: 'dense' })], STYLE)
  const airy = expandDeck([page({ density: 'airy' })], STYLE)
  const widthOf = (deck) => texts(deck)[0].w
  assert.ok(widthOf(dense) < widthOf(normal))
  assert.ok(widthOf(airy) > widthOf(normal))
  // rounded to integers and kept inside the canvas
  for (const element of texts(dense)) {
    assert.ok(Number.isInteger(element.x) && Number.isInteger(element.w))
    assert.ok(element.x >= 0 && element.x + element.w <= 1280)
  }
})

test('full-bleed images keep their box under density changes', () => {
  const fullBleed = {
    layout: 'cover_full_image_overlay',
    type: 'cover',
    title: 'Cover',
    image: 'data:image/png;base64,AAAA',
  }
  const deck = expandDeck([{ ...fullBleed, density: 'dense' }], STYLE)
  const image = deck.pages[0].elements.find((element) => element.type === 'image')
  assert.ok(image)
  assert.equal(image.x, 0)
  assert.equal(image.w, 1280)
  assert.equal(image.h, 720)
})

test('decor overrides the preset and invalid values are ignored with a note', () => {
  const withDecor = expandDeck([page({ decor: 'none' })], STYLE)
  const defaultDecor = expandDeck([page()], STYLE)
  assert.ok(withDecor.pages[0].elements.length <= defaultDecor.pages[0].elements.length)

  const invalid = expandDeck([page({ tone: 'sepia', density: 'loose' })], STYLE)
  assert.ok(invalid.notes.some((note) => note.includes('未知 tone')))
  assert.ok(invalid.notes.some((note) => note.includes('未知 density')))
  // invalid tone must not silently darken the page
  assert.equal(
    String(invalid.pages[0].background).toUpperCase(),
    String(expandDeck([page()], STYLE).pages[0].background).toUpperCase(),
  )
})

test('align centre aligns the heading box and its paragraphs', () => {
  const deck = expandDeck([page({ align: 'center' })], STYLE)
  const heading = deck.pages[0].elements.find(
    (element) => element.type === 'text' && Number(element.w) >= 900,
  )
  assert.ok(heading)
  assert.equal(heading.x, Math.round((1280 - heading.w) / 2))
  for (const paragraph of heading.paragraphs) assert.equal(paragraph.align, 'center')
})

test('align asymmetric pins the heading left and narrows it', () => {
  const deck = expandDeck([page({ align: 'asymmetric' })], STYLE)
  const heading = deck.pages[0].elements.find(
    (element) => element.type === 'text' && Number(element.w) >= 800,
  )
  assert.ok(heading)
  assert.equal(heading.x, 80)
  assert.ok(heading.w <= Math.round(1280 * 0.68))
  for (const paragraph of heading.paragraphs) assert.equal(paragraph.align, 'left')
})

test('imageRatio sizes the single image box', () => {
  const base = { layout: 'left_text_right_image', title: 'Sites', body: ['a'], image: 'data:image/png;base64,AAAA' }
  const square = expandDeck([{ ...base, imageRatio: '1:1' }], STYLE)
  const image = square.pages[0].elements.find((element) => element.type === 'image')
  assert.ok(image)
  assert.equal(image.w, image.h)

  const wide = expandDeck([{ ...base, imageRatio: '16:9' }], STYLE)
  const wideImage = wide.pages[0].elements.find((element) => element.type === 'image')
  assert.ok(wideImage.w > wideImage.h)
})

test('invalid align / imageRatio are ignored with notes', () => {
  const deck = expandDeck(
    [{ layout: 'left_text_right_image', title: 'Sites', body: ['a'], image: 'data:image/png;base64,AAAA', align: 'right', imageRatio: '21:9' }],
    STYLE,
  )
  assert.ok(deck.notes.some((note) => note.includes('未知 align')))
  assert.ok(deck.notes.some((note) => note.includes('未知 imageRatio')))
})

test('imageTint overlays a same-box rect on each image', () => {
  const pageWithImage = {
    layout: 'left_text_right_image',
    title: 'Sites',
    body: ['a'],
    image: 'data:image/png;base64,AAAA',
    imageTint: '#0E1A2B66',
  }
  const deck = expandDeck([pageWithImage], STYLE)
  const image = deck.pages[0].elements.find((element) => element.type === 'image')
  const tint = deck.pages[0].elements.find(
    (element) => element.type === 'shape' && element.fill === '#0E1A2B66',
  )
  assert.ok(image && tint)
  assert.deepEqual([tint.x, tint.y, tint.w, tint.h], [image.x, image.y, image.w, image.h])

  const invalid = expandDeck([{ ...pageWithImage, imageTint: 'navy' }], STYLE)
  assert.ok(invalid.notes.some((note) => note.includes('imageTint')))
  assert.ok(!invalid.pages[0].elements.some((element) => element.type === 'shape' && element.fill === 'navy'))
})
