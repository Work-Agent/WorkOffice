// ─── 表单设计：把设计标注变成 AcroForm 字段（pdf-lib） ───────────────
//
// 页面只画矩形与名字；保存时按 spec 创建文本/复选/下拉/单选字段。
// 同名、空名、非法选项都只记 warning，不让整份保存失败。

import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFRadioGroup,
  PDFString,
  PDFTextField,
  TextAlignment,
  type PDFPage,
} from 'pdf-lib'
import { normalizeRect, type FormFieldEdit, type FormFieldSpec, type Rect } from './annotations'

export interface FormDesignReport {
  created: number
  warnings: string[]
}

function cleanOptions(spec: FormFieldSpec): string[] {
  return [...new Set((spec.options ?? []).map((item) => item.trim()).filter(Boolean))]
}

function pageBox(rect: Rect): { x: number; y: number; width: number; height: number } {
  const [x1, y1, x2, y2] = normalizeRect(rect)
  return { x: x1, y: y1, width: Math.max(6, x2 - x1), height: Math.max(6, y2 - y1) }
}

function addField(
  doc: PDFDocument,
  page: PDFPage,
  spec: FormFieldSpec,
  rect: Rect,
  report: FormDesignReport,
): void {
  const box = pageBox(rect)
  const name = spec.name.trim()
  if (spec.fieldType === 'text') {
    const field = doc.getForm().createTextField(name)
    if (spec.defaultValue) field.setText(spec.defaultValue)
    field.addToPage(page, { ...box, borderWidth: 1 })
    if (spec.required) field.acroField.setFlagTo(2, true)
    if (spec.multiLine) field.enableMultiline()
    if (spec.maxLength && spec.maxLength > 0) field.setMaxLength(Math.trunc(spec.maxLength))
    if (spec.fontSize && spec.fontSize > 0) field.setFontSize(spec.fontSize)
    if (spec.align) {
      field.setAlignment(
        spec.align === 'center'
          ? TextAlignment.Center
          : spec.align === 'right'
            ? TextAlignment.Right
            : TextAlignment.Left,
      )
    }
  } else if (spec.fieldType === 'checkbox') {
    const field = doc.getForm().createCheckBox(name)
    if (spec.required) field.acroField.setFlagTo(2, true)
    field.addToPage(page, box)
    if (['1', 'true', 'yes', 'on'].includes((spec.defaultValue ?? '').toLowerCase())) field.check()
  } else if (spec.fieldType === 'dropdown') {
    const options = cleanOptions(spec)
    if (options.length === 0) throw new Error('dropdown needs at least one option')
    const field = doc.getForm().createDropdown(name)
    if (spec.required) field.acroField.setFlagTo(2, true)
    field.addOptions(options)
    if (spec.defaultValue && options.includes(spec.defaultValue)) field.select(spec.defaultValue)
    field.addToPage(page, { ...box, borderWidth: 1 })
  } else if (spec.fieldType === 'signature') {
    const form = doc.getForm()
    const widget = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of(name),
      Rect: [box.x, box.y, box.x + box.width, box.y + box.height],
      F: 4,
      P: page.ref,
      ...(spec.required ? { Ff: 2 } : {}),
    })
    const ref = doc.context.register(widget)
    const annots = page.node.Annots()
    if (annots) annots.push(ref)
    else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]))
    form.acroForm.Fields()?.push(ref)
  } else {
    const options = cleanOptions(spec)
    if (options.length === 0) throw new Error('radio needs at least one option')
    const field = doc.getForm().createRadioGroup(name)
    if (spec.required) field.acroField.setFlagTo(2, true)
    const rowHeight = box.height / options.length
    options.forEach((option, index) => {
      field.addOptionToPage(option, page, {
        x: box.x,
        y: box.y + box.height - rowHeight * (index + 1),
        width: box.width,
        height: Math.max(6, rowHeight),
      })
    })
    if (spec.defaultValue && options.includes(spec.defaultValue)) field.select(spec.defaultValue)
  }
  report.created += 1
}

export function createFormFields(
  doc: PDFDocument,
  edits: readonly FormFieldEdit[],
): FormDesignReport {
  const report: FormDesignReport = { created: 0, warnings: [] }
  if (edits.length === 0) return report
  const form = doc.getForm()
  const names = new Set(form.getFields().map((field) => field.getName()))
  const pageCount = doc.getPageCount()
  for (const edit of edits) {
    const name = edit.spec.name.trim()
    if (!name) {
      report.warnings.push(`formfield ${edit.id}: missing name`)
      continue
    }
    if (name.includes('.')) {
      report.warnings.push(`formfield ${name}: names cannot contain dots`)
      continue
    }
    if (names.has(name)) {
      report.warnings.push(`formfield ${name}: field already exists`)
      continue
    }
    if (edit.page < 1 || edit.page > pageCount) {
      report.warnings.push(`formfield ${name}: page ${edit.page} out of range`)
      continue
    }
    try {
      addField(doc, doc.getPage(edit.page - 1), { ...edit.spec, name }, edit.rect, report)
      names.add(name)
    } catch (error) {
      report.warnings.push(
        `formfield ${name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return report
}

export { PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFTextField }
