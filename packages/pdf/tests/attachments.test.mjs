import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'

const { applyPdfEdits } = await import('../dist/shared/edit-apply.mjs')
const {
  applyAttachmentOps,
  extractAttachment,
  readAttachments,
} = await import('../dist/shared/attachments.mjs')

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function basePdf() {
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  doc.addPage([320, 420])
  await doc.attach(encoder.encode('alpha'), 'alpha.txt', {
    mimeType: 'text/plain',
    description: 'first',
  })
  await doc.attach(encoder.encode('beta'), 'beta.bin')
  return new Uint8Array(await doc.save())
}

test('lists attachments with size / description / mime type', async () => {
  const list = await readAttachments(await basePdf())
  assert.equal(list.length, 2)
  const alpha = list.find((item) => item.name === 'alpha.txt')
  assert.deepEqual(
    { size: alpha.size, description: alpha.description, mimeType: alpha.mimeType },
    { size: 5, description: 'first', mimeType: 'text/plain' },
  )
  assert.equal(list.find((item) => item.name === 'beta.bin').size, 4)
})

test('extracts attachment bytes by name', async () => {
  const bytes = await basePdf()
  assert.equal(decoder.decode(await extractAttachment(bytes, 'alpha.txt')), 'alpha')
  assert.equal(await extractAttachment(bytes, 'missing.txt'), null)
})

test('applyPdfEdits removes, adds and replaces attachments', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    attachments: {
      remove: ['alpha.txt'],
      add: [
        { name: 'gamma.txt', bytes: encoder.encode('gamma'), mimeType: 'text/plain' },
        // 同名替换
        { name: 'beta.bin', bytes: encoder.encode('beta-2') },
      ],
    },
  })
  assert.equal(report.attachments.removed, 2)
  assert.equal(report.attachments.added, 2)
  assert.equal(report.attachments.warnings.length, 0)

  const list = await readAttachments(bytes)
  assert.deepEqual(
    list.map((item) => item.name).sort(),
    ['beta.bin', 'gamma.txt'],
  )
  assert.equal(decoder.decode(await extractAttachment(bytes, 'beta.bin')), 'beta-2')
  assert.equal(decoder.decode(await extractAttachment(bytes, 'gamma.txt')), 'gamma')
  assert.equal(await extractAttachment(bytes, 'alpha.txt'), null)
})

test('page operations keep existing attachments', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    pageOps: [{ op: 'delete', pages: [1] }],
    attachments: {
      add: [{ name: 'page.txt', bytes: encoder.encode('page'), mimeType: 'text/plain' }],
    },
  })
  const list = await readAttachments(bytes)
  assert.deepEqual(
    list.map((item) => item.name).sort(),
    ['alpha.txt', 'beta.bin', 'page.txt'],
  )
})

test('empty / oversized attachments are skipped with warnings', async () => {
  const doc = await PDFDocument.create()
  doc.addPage()
  const report = await applyAttachmentOps(doc, {
    add: [
      { name: '', bytes: encoder.encode('x') },
      { name: 'empty.txt', bytes: new Uint8Array() },
    ],
  })
  assert.equal(report.added, 0)
  assert.equal(report.warnings.length, 2)
})

test('a document with no attachments reports an empty list', async () => {
  const doc = await PDFDocument.create()
  doc.addPage()
  assert.deepEqual(await readAttachments(new Uint8Array(await doc.save())), [])
})
