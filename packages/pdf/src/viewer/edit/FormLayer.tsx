// ─── 表单填写覆盖层：widget 矩形上放真实输入控件 ────────────────────
//
// 只在「表单」工具激活时出现，避免平时挡住正文选择。值存在 edit-state 的
// form 字典里，保存时由 edit-apply 写回 AcroForm（或 flatten）。

import type { CSSProperties } from 'react'
import type { PageGeom } from '../../shared/pdf-types'
import type { FormValue } from '../../shared/edit/edit-state'
import type { FormFieldInfo } from '../../shared/edit/form-detect'
import { pdfRectToCss } from '../geometry'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export interface FormLayerProps {
  geom: PageGeom
  scale: number
  page: number
  fields: readonly FormFieldInfo[]
  values: Readonly<Record<string, FormValue>>
  active: boolean
  onValue: (value: FormValue) => void
  t: Translate
}

function valueOf(values: Readonly<Record<string, FormValue>>, name: string): FormValue | undefined {
  return values[name]
}

export function FormLayer(props: FormLayerProps) {
  const { geom, scale, page, fields, values, active, onValue, t } = props
  if (!active) return null
  const items: Array<{ field: FormFieldInfo; rect: [number, number, number, number]; option?: string }> = []
  for (const field of fields) {
    for (const widget of field.widgets) {
      if (widget.page !== page) continue
      items.push({ field, rect: widget.rect, ...(widget.option ? { option: widget.option } : {}) })
    }
  }
  if (items.length === 0) return null
  return (
    <div className="pdf-form-layer">
      {items.map(({ field, rect, option }, index) => {
        const style = pdfRectToCss(geom, rect, scale) as CSSProperties
        const current = valueOf(values, field.name)
        const boxHeight = Math.abs(rect[3] - rect[1]) * scale
        const common = {
          className: 'pdf-form-field',
          style: {
            ...style,
            fontSize: `${Math.max(9, Math.min(16, boxHeight * 0.55))}px`,
          },
          title: field.name,
          'data-field': field.name,
          key: `${field.name}-${index}`,
          disabled: field.readOnly,
        } as const

        if (field.type === 'checkbox') {
          const checked = current?.value === true
          return (
            <button
              {...common}
              type="button"
              className="pdf-form-field pdf-form-check"
              aria-label={field.name}
              aria-pressed={checked}
              onClick={() =>
                onValue({ field: field.name, type: 'checkbox', value: !checked })
              }
            >
              {checked ? '✓' : ''}
            </button>
          )
        }
        if (field.type === 'radio') {
          const selected = String(current?.value ?? '')
          const value = option ?? field.name
          return (
            <button
              {...common}
              type="button"
              className="pdf-form-field pdf-form-radio"
              aria-label={`${field.name}: ${value}`}
              aria-pressed={selected === value}
              onClick={() => onValue({ field: field.name, type: 'radio', value })}
            >
              <span className={selected === value ? 'is-on' : ''} />
            </button>
          )
        }
        if (field.type === 'dropdown' || field.type === 'optionlist') {
          const options = field.options ?? []
          const selected = String(current?.value ?? '')
          return (
            <select
              {...common}
              value={selected}
              onChange={(event) =>
                onValue({ field: field.name, type: 'choice', value: event.target.value })
              }
            >
              <option value="">{t('editFormChoose')}</option>
              {options.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          )
        }
        if (field.type === 'text') {
          const value = String(current?.value ?? '')
          if (field.multiline) {
            return (
              <textarea
                {...common}
                value={value}
                onChange={(event) =>
                  onValue({ field: field.name, type: 'text', value: event.target.value })
                }
              />
            )
          }
          return (
            <input
              {...common}
              type="text"
              value={value}
              onChange={(event) =>
                onValue({ field: field.name, type: 'text', value: event.target.value })
              }
            />
          )
        }
        return null
      })}
    </div>
  )
}
