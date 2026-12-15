import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFRadioGroup,
  PDFTextField,
} from 'pdf-lib'

const { applyPdfEdits } = await import('../dist/shared/edit-apply.mjs')
const { DEFAULT_STYLE } = await import('../dist/shared/annotations.mjs')

async function basePdf() {
  const doc = await PDFDocument.create()
  doc.addPage([300, 400])
  doc.addPage([310, 410])
  return new Uint8Array(await doc.save())
}

let seq = 0
function field(spec, page = 1) {
  seq += 1
  return {
    id: `f-${seq}`,
    kind: 'formfield',
    page,
    author: 'tester',
    createdAt: seq,
    style: { ...DEFAULT_STYLE },
    rect: [40, 300, 200, 320],
    spec,
  }
}

test('creates text / checkbox / dropdown / radio fields on save', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [
      field({ fieldType: 'text', name: 'personName', defaultValue: 'Ada' }),
      field({ fieldType: 'checkbox', name: 'agree', defaultValue: 'true' }, 2),
      field({ fieldType: 'dropdown', name: 'kind', defaultValue: 'B', options: ['A', 'B'] }),
      field({ fieldType: 'radio', name: 'pick', defaultValue: 'x', options: ['x', 'y'] }),
    ],
  })
  assert.equal(report.formDesign.created, 4)
  assert.equal(report.formDesign.warnings.length, 0)

  const doc = await PDFDocument.load(bytes)
  const form = doc.getForm()
  assert.ok(form.getTextField('personName') instanceof PDFTextField)
  assert.equal(form.getTextField('personName').getText(), 'Ada')
  assert.ok(form.getCheckBox('agree') instanceof PDFCheckBox)
  assert.equal(form.getCheckBox('agree').isChecked(), true)
  assert.ok(form.getDropdown('kind') instanceof PDFDropdown)
  assert.deepEqual(form.getDropdown('kind').getOptions(), ['A', 'B'])
  assert.deepEqual(form.getDropdown('kind').getSelected(), ['B'])
  assert.ok(form.getRadioGroup('pick') instanceof PDFRadioGroup)
  assert.deepEqual(form.getRadioGroup('pick').getOptions(), ['x', 'y'])
  assert.equal(form.getRadioGroup('pick').getSelected(), 'x')
})

test('duplicate / empty / invalid fields only warn', async () => {
  const baseDoc = await PDFDocument.load(await basePdf())
  baseDoc.getForm().createTextField('existing')
  const base = new Uint8Array(await baseDoc.save())
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [
      field({ fieldType: 'text', name: 'existing' }),
      field({ fieldType: 'text', name: '   ' }),
      field({ fieldType: 'dropdown', name: 'no-options', options: [] }),
      field({ fieldType: 'text', name: 'a.b' }),
    ],
  })
  assert.equal(report.formDesign.created, 0)
  assert.equal(report.formDesign.warnings.length, 4)
  const doc = await PDFDocument.load(bytes)
  assert.equal(doc.getForm().getFields().length, 1)
})

test('design fields survive page operations with remapped page numbers', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    pageOps: [{ op: 'delete', pages: [1] }],
    edits: [field({ fieldType: 'text', name: 'after-delete' }, 2)],
  })
  const doc = await PDFDocument.load(bytes)
  assert.equal(doc.getPageCount(), 1)
  assert.equal(doc.getForm().getTextField('after-delete').getText() ?? '', '')
  assert.equal(doc.getForm().getFields()[0].acroField.getWidgets()[0].P().toString(), doc.getPage(0).ref.toString())
})

test('text field keeps required / multiline / max length / alignment / font size', async () => {
  const base = await basePdf()
  const { bytes } = await applyPdfEdits(base, {
    edits: [
      field({
        fieldType: 'text',
        name: 'notes',
        required: true,
        multiLine: true,
        maxLength: 120,
        fontSize: 10,
        align: 'center',
      }),
    ],
  })
  const doc = await PDFDocument.load(bytes)
  const text = doc.getForm().getTextField('notes')
  assert.equal(text.isRequired(), true)
  assert.equal(text.isMultiline(), true)
  assert.equal(text.getMaxLength(), 120)
  assert.equal(text.getAlignment(), 1)
  assert.equal(text.acroField.DA()?.toString().includes('10'), true)
})

test('existing widget can be moved / marked required / removed', async () => {
  const baseDoc = await PDFDocument.load(await basePdf())
  const existing = baseDoc.getForm().createTextField('existing')
  existing.addToPage(baseDoc.getPage(0), { x: 20, y: 20, width: 100, height: 20 })
  const base = new Uint8Array(await baseDoc.save())

  const moved = await applyPdfEdits(base, {
    edits: [],
    formWidgetEdits: [{ fieldName: 'existing', rect: [40, 60, 180, 90], required: true }],
  })
  const movedDoc = await PDFDocument.load(moved.bytes)
  const field = movedDoc.getForm().getTextField('existing')
  assert.equal(field.isRequired(), true)
  const rect = field.acroField.getWidgets()[0].getRectangle()
  assert.deepEqual([rect.x, rect.y, rect.width, rect.height], [40, 60, 140, 30])

  const removed = await applyPdfEdits(moved.bytes, {
    edits: [],
    formWidgetEdits: [{ fieldName: 'existing', remove: true }],
  })
  const removedDoc = await PDFDocument.load(removed.bytes)
  assert.equal(removedDoc.getForm().getFields().length, 0)
})

test('creates a real signature field widget', async () => {
  const base = await basePdf()
  const { bytes, report } = await applyPdfEdits(base, {
    edits: [field({ fieldType: 'signature', name: 'approver', required: true })],
  })
  assert.equal(report.formDesign.warnings.length, 0)
  const doc = await PDFDocument.load(bytes)
  const assigned = doc.getForm().getFields().map((f) => [f.getName(), f.constructor.name])
  assert.deepEqual(assigned, [['approver', 'PDFSignature']])
  assert.equal(doc.getPage(0).node.Annots()?.size(), 1)
})
