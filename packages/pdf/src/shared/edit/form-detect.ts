// ─── 表单：读取 AcroForm 字段 + 写回表单值（pdf-lib） ────────────────
//
// 页面侧：
//   - 打开文档后读字段，在页面覆盖层按 widget 矩形放输入控件；
//   - 保存时把值写回 AcroForm（可选 flatten 成静态内容）。
// 扫描件 / 已扁平化的表单没有字段，用静态填写工具（formfill 标注）覆盖。

import {
  PDFButton,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFSignature,
  PDFTextField,
} from 'pdf-lib'
import type { FormValue } from './edit-state'

type PdfDoc = PDFDocument

export interface FormFieldInfo {
  name: string
  type: 'text' | 'checkbox' | 'radio' | 'dropdown' | 'optionlist' | 'button' | 'signature' | 'unknown'
  value: string | boolean | string[] | null
  options?: string[]
  multiline?: boolean
  readOnly?: boolean
  required?: boolean
  /** widget 在 PDF user space 的矩形（跨页字段会有多个）。 */
  widgets: Array<{ page: number; rect: [number, number, number, number]; option?: string }>
}

interface WidgetLike {
  getRectangle(): { x: number; y: number; width: number; height: number }
  P(): { toString(): string } | undefined
}

function rectOf(widget: WidgetLike): [number, number, number, number] {
  const rect = widget.getRectangle()
  return [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]
}

/** 只数页数（合并对话框用；不解析字段）。 */
export async function pdfPageCount(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  return doc.getPageCount()
}

/** 读字段（只读；不改文档）。字段顺序与 PDF 中一致。 */
export async function readFormFields(bytes: Uint8Array): Promise<FormFieldInfo[]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  return readFormFieldsOf(doc)
}

export function readFormFieldsOf(doc: PdfDoc): FormFieldInfo[] {
  const form = doc.getForm()
  const pages = doc.getPages()
  const pageOfRef = new Map<string, number>()
  pages.forEach((page, index) => pageOfRef.set(page.ref.toString(), index + 1))
  const out: FormFieldInfo[] = []
  for (const field of form.getFields()) {
    const widgets: FormFieldInfo['widgets'] = []
    for (const widget of field.acroField.getWidgets()) {
      const ref = widget.P()
      const page = ref ? (pageOfRef.get(ref.toString()) ?? 1) : 1
      const on = widget.getOnValue()
      widgets.push({
        page,
        rect: rectOf(widget as unknown as WidgetLike),
        ...(on ? { option: on.decodeText() } : {}),
      })
    }
    const base = {
      name: field.getName(),
      widgets,
      readOnly: field.isReadOnly(),
      required: field.isRequired(),
    }
    if (field instanceof PDFTextField) {
      out.push({
        ...base,
        type: 'text',
        value: field.getText() ?? '',
        multiline: field.isMultiline(),
      })
    } else if (field instanceof PDFCheckBox) {
      out.push({ ...base, type: 'checkbox', value: field.isChecked() })
    } else if (field instanceof PDFRadioGroup) {
      out.push({
        ...base,
        type: 'radio',
        value: field.getSelected() ?? null,
        options: field.getOptions(),
      })
    } else if (field instanceof PDFDropdown) {
      out.push({
        ...base,
        type: 'dropdown',
        value: field.getSelected(),
        options: field.getOptions(),
      })
    } else if (field instanceof PDFOptionList) {
      out.push({
        ...base,
        type: 'optionlist',
        value: field.getSelected(),
        options: field.getOptions(),
      })
    } else if (field instanceof PDFSignature) {
      out.push({ ...base, type: 'signature', value: null })
    } else if (field instanceof PDFButton) {
      out.push({ ...base, type: 'button', value: null })
    } else {
      out.push({ ...base, type: 'unknown', value: null })
    }
  }
  return out
}

export interface FillReport {
  filled: number
  skipped: number
  warnings: string[]
}

/**
 * 把表单值写回文档。
 *
 * 找不到的字段计入 skipped（不抛错）：页面可以提示「表单字段已变」，
 * 或让用户改用静态填写。`flatten` 在写值后调用 `form.flatten()`。
 */
export function fillFormOf(doc: PdfDoc, values: readonly FormValue[], flatten = false): FillReport {
  const form = doc.getForm()
  const report: FillReport = { filled: 0, skipped: 0, warnings: [] }
  if (values.length === 0) {
    if (flatten) safelyFlatten(doc, report)
    return report
  }
  for (const value of values) {
    try {
      if (value.type === 'text') {
        const field = form.getTextField(value.field)
        field.setText(String(value.value))
      } else if (value.type === 'checkbox') {
        const field = form.getCheckBox(value.field)
        if (value.value === true) field.check()
        else field.uncheck()
      } else if (value.type === 'radio') {
        const field = form.getRadioGroup(value.field)
        const selected = String(value.value)
        if (selected) field.select(selected)
        else field.clear()
      } else {
        const text = String(value.value)
        const options = text.split('\n').map((item) => item.trim()).filter(Boolean)
        // 下拉 / 列表框都支持 select；多选由 PDF 自身决定。
        const field =
          form.getFields().find((item) => item.getName() === value.field) ?? null
        if (!field) throw new Error(`no such field: ${value.field}`)
        if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
          if (options.length === 0) field.clear()
          else field.select(options)
        } else {
          throw new Error(`field is not a choice: ${value.field}`)
        }
      }
      report.filled += 1
    } catch (error) {
      report.skipped += 1
      report.warnings.push(`${value.field}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (flatten) safelyFlatten(doc, report)
  return report
}

function safelyFlatten(doc: PdfDoc, report: FillReport): void {
  const form = doc.getForm()
  try {
    form.updateFieldAppearances()
  } catch (error) {
    report.warnings.push(`appearance: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    form.flatten()
  } catch (error) {
    report.warnings.push(`flatten: ${error instanceof Error ? error.message : String(error)}`)
  }
}
