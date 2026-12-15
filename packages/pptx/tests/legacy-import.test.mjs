// 非 PPTX 导入：旧版 .ppt、ODF .odp/.otp → .pptx 副本。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { createHarness, loadEngine } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = resolve(here, '../../../vendor/genoffice/packages/file-parse/tests/fixtures/legacy-sample.ppt')
const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

const ODP_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'

async function odpBytes(text) {
  const zip = new JSZip()
  zip.file(
    'content.xml',
    `<office:document-content ${ODP_NS}><office:body><office:presentation><draw:page draw:name="P1">` +
      '<draw:frame svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="3cm" presentation:class="title">' +
      `<draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>` +
      '</draw:page></office:presentation></office:body></office:document-content>',
  )
  return zip.generateAsync({ type: 'uint8array' })
}

test('.ppt：load 转换到 .pptx 副本，save 落副本，原文件不动', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const ref = 'file:///work/legacy.ppt'
    const copyRef = 'file:///work/legacy.pptx'
    const source = new Uint8Array(await readFile(fixture))
    harness.files.set(ref, source)

    const loaded = await harness.run('load', { ref })
    assert.equal(loaded.format, 'ppt')
    assert.equal(loaded.name, 'legacy.pptx')
    assert.equal(loaded.sourceName, 'legacy.ppt')
    assert.equal(loaded.importRef, copyRef)
    assert.equal(loaded.persisted, true)
    assert.ok(harness.files.has(copyRef), '应写出 .pptx 副本')

    const read = await harness.run('read', { ref, what: 'context' })
    assert.match(read, /slides=2/)

    await harness.run('attach', { ref, pageId: 'legacy-ppt' })
    const saved = await harness.run('save', {
      ref,
      pageId: 'legacy-ppt',
      baseHash: loaded.hash,
      bytes: loaded.bytes,
    })
    assert.equal(saved.savedRef, copyRef)
    assert.deepEqual(harness.files.get(ref), source, '原始 .ppt 必须保持不变')
  } finally {
    harness.stop()
  }
})

test('.odp：load 转换到 .pptx 副本并可按演示文稿读取', async () => {
  const harness = createHarness(contribution, seed)
  try {
    const ref = 'file:///work/deck.odp'
    const copyRef = 'file:///work/deck.pptx'
    harness.files.set(ref, await odpBytes('ODP hello'))

    const loaded = await harness.run('load', { ref })
    assert.equal(loaded.format, 'odp')
    assert.equal(loaded.name, 'deck.pptx')
    assert.equal(loaded.sourceName, 'deck.odp')
    assert.equal(loaded.importRef, copyRef)
    assert.ok(harness.files.has(copyRef))

    const read = await harness.run('read', { ref, what: 'context' })
    assert.match(read, /slides=1/)
  } finally {
    harness.stop()
  }
})

test('create：拒绝新建 .ppt / .odp', async () => {
  const harness = createHarness(contribution, seed)
  try {
    for (const ref of ['file:///work/new.ppt', 'file:///work/new.odp'])
      await assert.rejects(harness.run('create', { ref }), /command\.invalid/)
  } finally {
    harness.stop()
  }
})
