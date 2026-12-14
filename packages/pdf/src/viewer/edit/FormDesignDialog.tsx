// ─── 表单设计：选择字段类型 / 名称 / 选项，然后在页面上拖框放置 ──────

import { useState } from 'react'
import type { FormFieldKind, FormFieldSpec } from '../../shared/edit/annotations'
import { Modal } from './EditDialogs'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export function FormDesignDialog({
  t,
  onApply,
  onClose,
}: {
  t: Translate
  onApply: (spec: FormFieldSpec) => void
  onClose: () => void
}) {
  const [fieldType, setFieldType] = useState<FormFieldKind>('text')
  const [name, setName] = useState('')
  const [defaultValue, setDefaultValue] = useState('')
  const [options, setOptions] = useState('')
  const [error, setError] = useState('')
  const needsOptions = fieldType === 'dropdown' || fieldType === 'radio'
  const optionList = options.split(/[,，;\n]+/).map((item) => item.trim()).filter(Boolean)

  const apply = (): void => {
    const fieldName = name.trim()
    if (!fieldName) {
      setError(t('formDesignNameRequired'))
      return
    }
    if (needsOptions && optionList.length === 0) {
      setError(t('formDesignOptionsRequired'))
      return
    }
    onApply({
      fieldType,
      name: fieldName,
      ...(defaultValue.trim() ? { defaultValue: defaultValue.trim() } : {}),
      ...(needsOptions ? { options: optionList } : {}),
    })
  }

  return (
    <Modal
      title={t('formDesignTitle')}
      hint={t('formDesignHint')}
      onClose={onClose}
      t={t}
      footer={
        <>
          <button type="button" className="pdf-btn" onClick={onClose}>
            {t('editCancel')}
          </button>
          <button type="button" className="pdf-btn pdf-btn-primary" onClick={apply}>
            {t('formDesignPlace')}
          </button>
        </>
      }
    >
      <label className="pdf-edit-field">
        <span>{t('formDesignType')}</span>
        <select
          value={fieldType}
          onChange={(event) => {
            setFieldType(event.target.value as FormFieldKind)
            setError('')
          }}
        >
          <option value="text">{t('formDesignTypeText')}</option>
          <option value="checkbox">{t('formDesignTypeCheckbox')}</option>
          <option value="dropdown">{t('formDesignTypeDropdown')}</option>
          <option value="radio">{t('formDesignTypeRadio')}</option>
        </select>
      </label>
      <label className="pdf-edit-field">
        <span>{t('formDesignName')}</span>
        <input
          autoFocus
          value={name}
          placeholder={t('formDesignNamePlaceholder')}
          onChange={(event) => {
            setName(event.target.value)
            setError('')
          }}
        />
      </label>
      <label className="pdf-edit-field">
        <span>{t('formDesignDefault')}</span>
        <input
          value={defaultValue}
          placeholder={t('formDesignDefaultHint')}
          onChange={(event) => setDefaultValue(event.target.value)}
        />
      </label>
      {needsOptions && (
        <label className="pdf-edit-field">
          <span>{t('formDesignOptions')}</span>
          <input
            value={options}
            placeholder={t('formDesignOptionsHint')}
            onChange={(event) => {
              setOptions(event.target.value)
              setError('')
            }}
          />
        </label>
      )}
      {error && <p className="pdf-edit-error">{error}</p>}
    </Modal>
  )
}
