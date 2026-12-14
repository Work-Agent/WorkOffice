import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFString } from 'pdf-lib'

const { applyPdfEdits } = await import('../dist/shared/edit-apply.mjs')
const { DEFAULT_STYLE } = await import('../dist/shared/annotations.mjs')

test('note annotations keep /Text and /IRT reply links instead of flattening', async () => {
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  const source = new Uint8Array(await doc.save())

  const style = { ...DEFAULT_STYLE, color: [1, 0.78, 0.13] }
  const result = await applyPdfEdits(source, {
    edits: [
      {
        id: 'root',
        kind: 'note',
        page: 1,
        author: 'Ada',
        createdAt: 1,
        style,
        rect: [20, 300, 38, 318],
        text: 'root comment',
        annotation: true,
      },
      {
        id: 'reply',
        kind: 'note',
        page: 1,
        author: 'Bob',
        createdAt: 2,
        style,
        rect: [20, 300, 38, 318],
        text: 'reply',
        annotation: true,
        replyTo: 'root',
      },
    ],
  })

  const saved = await PDFDocument.load(result.bytes)
  const annots = saved.getPage(0).node.Annots()
  assert.ok(annots instanceof PDFArray)
  const entries = annots.asArray().map((ref) => {
    assert.ok(ref instanceof PDFRef)
    const dict = saved.context.lookup(ref)
    assert.ok(dict instanceof PDFDict)
    return dict
  })
  assert.equal(entries.length, 2)
  const subtype = (dict) => dict.lookup(PDFName.of('Subtype'))
  assert.equal(subtype(entries[0]).asString().replace(/^\//, ''), 'Text')
  assert.equal(entries[0].lookup(PDFName.of('Contents')).decodeText(), 'root comment')
  assert.equal(entries[1].lookup(PDFName.of('Contents')).decodeText(), 'reply')
  const irt = entries[1].lookup(PDFName.of('IRT'))
  assert.ok(irt instanceof PDFRef || irt instanceof PDFDict)
  const parent = irt instanceof PDFRef ? saved.context.lookup(irt) : irt
  assert.equal(parent.lookup(PDFName.of('Contents')).decodeText(), 'root comment')
})

test('a reply can attach to a note already saved in the file', async () => {
  const { mapSaveRequest } = await import('../dist/shared/save-map.mjs')
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  const source = new Uint8Array(await doc.save())
  const style = { ...DEFAULT_STYLE, color: [1, 0.78, 0.13] }
  const root = await applyPdfEdits(source, {
    edits: [
      {
        id: 'root',
        kind: 'note',
        page: 1,
        author: 'Ada',
        createdAt: 1,
        style,
        rect: [20, 300, 38, 318],
        text: 'saved root',
        annotation: true,
      },
    ],
  })

  const mapping = mapSaveRequest({
    drawings: [
      {
        kind: 'note',
        pageIndex: 0,
        color: [1, 0.78, 0.13],
        at: [20, 318],
        contents: 'saved reply',
        localId: 'reply',
        createdMs: 2,
        replyToSaved: {
          objNum: 0,
          subtype: 'note',
          rect: [20, 300, 38, 318],
          contents: 'saved root',
        },
      },
    ],
  })
  assert.deepEqual(mapping.unsupported, [])
  const result = await applyPdfEdits(root.bytes, { edits: mapping.edits })
  const saved = await PDFDocument.load(result.bytes)
  const entries = saved.getPage(0).node.Annots().asArray().map((ref) => saved.context.lookup(ref))
  assert.equal(entries.length, 2)
  const reply = entries.find((dict) => dict.lookup(PDFName.of('Contents')).decodeText() === 'saved reply')
  assert.ok(reply)
  assert.ok(reply.lookup(PDFName.of('IRT')) instanceof PDFRef || reply.lookup(PDFName.of('IRT')) instanceof PDFDict)
})

test('saved note edits and deletes match by rect + old contents', async () => {
  const { mapSaveRequest } = await import('../dist/shared/save-map.mjs')
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  const source = new Uint8Array(await doc.save())
  const style = { ...DEFAULT_STYLE, color: [1, 0.78, 0.13] }
  const root = await applyPdfEdits(source, {
    edits: [
      {
        id: 'root',
        kind: 'note',
        page: 1,
        author: 'Ada',
        createdAt: 1,
        style,
        rect: [20, 300, 38, 318],
        text: 'old root',
        annotation: true,
      },
    ],
  })

  const update = mapSaveRequest({
    noteEdits: [
      {
        pageIndex: 0,
        subtype: 'note',
        rect: [20, 300, 38, 318],
        oldContents: 'old root',
        contents: 'new root',
      },
    ],
  })
  const updated = await applyPdfEdits(root.bytes, {
    edits: [],
    ...(update.noteUpdates.length > 0 ? { noteUpdates: update.noteUpdates } : {}),
  })
  const updatedDoc = await PDFDocument.load(updated.bytes)
  const updatedContents = updatedDoc
    .getPage(0)
    .node.Annots()
    .asArray()
    .map((ref) => updatedDoc.context.lookup(ref).lookup(PDFName.of('Contents')).decodeText())
  assert.deepEqual(updatedContents, ['new root'])

  const deletion = mapSaveRequest({
    annotDeletes: [
      {
        pageIndex: 0,
        subtype: 'note',
        rect: [20, 300, 38, 318],
        contents: 'new root',
      },
    ],
  })
  const deleted = await applyPdfEdits(updated.bytes, {
    edits: [],
    ...(deletion.deletes.length > 0 ? { annotDeletes: deletion.deletes } : {}),
  })
  const deletedDoc = await PDFDocument.load(deleted.bytes)
  assert.equal(deletedDoc.getPage(0).node.Annots()?.size() ?? 0, 0)
})
