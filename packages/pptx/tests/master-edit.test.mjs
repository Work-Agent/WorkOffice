import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { applyOnMasterBytes, masterPartPathOf, slideXmlOf } from './harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const EMU = 9525

const addTextbox = (part) => ({
  op: 'addElement',
  target: { part },
  kind: 'textbox',
  offset: { x: 80 * EMU, y: 120 * EMU, cx: 600 * EMU, cy: 120 * EMU },
  paragraphs: [{ runs: [{ text: 'Master label', sizePt: 18, color: '#112233' }] }],
})

test('addElement lands a text box on the slide-master part', async () => {
  const partPath = await masterPartPathOf(seed)
  assert.ok(partPath, 'seed should carry a master part')
  const result = await applyOnMasterBytes(seed, [addTextbox(partPath)], partPath)
  assert.ok(result.ok, result.error)
  assert.equal(result.applied, 1)
  const files = unzipSync(result.bytes)
  const xml = strFromU8(files[partPath])
  assert.match(xml, /Master label/)
  assert.match(xml, /val="112233"/)
})

test('rejects a master op whose part target is empty', async () => {
  const result = await applyOnMasterBytes(seed, [{ ...addTextbox(''), target: { part: '' } }])
  assert.equal(result.ok, false)
})

test('master edits leave the slides untouched', async () => {
  const partPath = await masterPartPathOf(seed)
  const result = await applyOnMasterBytes(seed, [addTextbox(partPath)], partPath)
  assert.ok(result.ok, result.error)
  assert.equal(slideXmlOf(result.bytes, 1), slideXmlOf(seed, 1))
})
