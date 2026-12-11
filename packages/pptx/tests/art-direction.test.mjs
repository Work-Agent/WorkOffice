import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/shared/art-direction.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { artDirections } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('returns three directions with distinct styles and valid params', () => {
  const directions = artDirections('consulting-navy')
  assert.equal(directions.length, 3)
  assert.deepEqual(directions.map((d) => d.id), ['dir-1', 'dir-2', 'dir-3'])
  assert.equal(new Set(directions.map((d) => d.style)).size, 3)
  for (const direction of directions) {
    assert.ok(['light', 'dark'].includes(direction.tone))
    assert.ok(['airy', 'normal', 'dense'].includes(direction.density))
    assert.ok(['none', 'line', 'block'].includes(direction.decor))
    assert.ok(direction.label && direction.why)
    assert.ok(direction.sample.cover.startsWith('cover_'))
  }
})

test('the requested style leads and the result is deterministic', () => {
  const directions = artDirections('tech-dark')
  assert.equal(directions[0].style, 'tech-dark')
  assert.deepEqual(directions, artDirections('tech-dark'))
  assert.equal(directions[1].tone, 'dark')
  assert.equal(directions[2].density, 'airy')
})

test('unknown or missing style falls back to the default preset', () => {
  const fallback = artDirections(undefined)
  const unknown = artDirections('no-such-style')
  assert.equal(fallback[0].style, 'consulting-navy')
  assert.deepEqual(unknown, fallback)
  assert.equal(artDirections({ preset: 'bold-red' })[0].style, 'bold-red')
})
