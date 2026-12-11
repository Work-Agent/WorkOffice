import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/shared/settings.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const { DEFAULT_SETTINGS, SETTINGS_FIELDS, SETTINGS_GROUPS, normalizeSettings, patchOf } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('image generation model defaults to unset and is trimmed', () => {
  assert.equal(DEFAULT_SETTINGS.imageGen.model, '')
  assert.equal(normalizeSettings(undefined).imageGen.model, '')
  assert.equal(normalizeSettings({ imageGen: { model: '  flux-1.1-pro ' } }).imageGen.model, 'flux-1.1-pro')
  assert.equal(normalizeSettings({ imageGen: { model: 42 } }).imageGen.model, '')
})

test('the settings page exposes the model field in its own group', () => {
  const group = SETTINGS_GROUPS.find((item) => item.id === 'imageGen')
  assert.ok(group)
  const field = SETTINGS_FIELDS.find((item) => item.key === 'imageGen.model')
  assert.ok(field)
  assert.equal(field.group, 'imageGen')
  assert.equal(field.kind, 'text')
})

test('patchOf nests the model into a settings/set patch', () => {
  assert.deepEqual(patchOf('imageGen.model', 'flux-1.1-pro'), { imageGen: { model: 'flux-1.1-pro' } })
})
