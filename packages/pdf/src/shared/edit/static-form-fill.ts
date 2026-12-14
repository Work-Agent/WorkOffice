// ─── 静态表单填写：没有 AcroForm 字段时在页面上叠写文字 ──────────────
//
// 扫描件 / 已扁平化的表单无法写回字段，这里生成 `formfill` 标注：
// 预览是带虚框的文字，保存时由 edit-apply 直接画到页面上。

import {
  newEditId,
  type EditStyle,
  type FormFillEdit,
  type Rect,
} from './annotations'
import type { FormFieldInfo } from './form-detect'

/** 把某个字段的值铺到它的所有 widget 上（field 名保留，便于对账）。 */
export function staticFillsOfField(
  field: FormFieldInfo,
  value: string,
  style: EditStyle,
  author: string,
  at = Date.now(),
): FormFillEdit[] {
  return field.widgets.map((widget) => ({
    id: newEditId('form'),
    kind: 'formfill',
    page: widget.page,
    author,
    createdAt: at,
    style,
    rect: widget.rect,
    text: value,
    field: field.name,
  }))
}

/** 手工点选位置填写（扁平化表单）。 */
export function staticFillEdit(
  page: number,
  rect: Rect,
  text: string,
  style: EditStyle,
  author: string,
  at = Date.now(),
): FormFillEdit {
  return {
    id: newEditId('form'),
    kind: 'formfill',
    page,
    author,
    createdAt: at,
    style,
    rect,
    text,
  }
}

/** 字段值是否还是 PDF 里读到的原值（用于「只保存改动过的字段」）。 */
export function changedFields(
  fields: readonly FormFieldInfo[],
  values: Readonly<Record<string, { value: string | boolean }>>,
): Array<{ field: FormFieldInfo; value: string | boolean }> {
  const out: Array<{ field: FormFieldInfo; value: string | boolean }> = []
  for (const field of fields) {
    const next = values[field.name]
    if (!next) continue
    const before = Array.isArray(field.value) ? field.value.join('\n') : (field.value ?? '')
    if (next.value === before) continue
    out.push({ field, value: next.value })
  }
  return out
}
