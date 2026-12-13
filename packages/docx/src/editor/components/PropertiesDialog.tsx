import { useState } from 'react'
import type { DocumentProperties, PropertyChanges } from '@genoffice/docx-engine'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  CUSTOM_KINDS,
  SUMMARY_FIELDS,
  customChanges,
  customEntries,
  customValueFits,
  summaryChanges,
  summaryFieldId,
  summaryValues,
  type CustomEntry,
  type CustomKind,
} from '../doc-properties'
import { useModalKeys } from './modal-keys'
import type { DocStats } from './WordCountDialog'

/**
 * Word's 文件 > 信息 > 属性 > 高级属性, the part this plugin can persist:
 * 摘要 (docProps/core.xml + app.xml), 自定义 (docProps/custom.xml) and 统计
 * (页数/字数… of the open document). 常规 reads the file on disk, which the
 * page has no API for, so it is not offered.
 *
 * Upstream's PropertiesDialog is the model; this fork keeps the two parts that
 * write properties and drops the disk-dependent tabs.
 */

type Tab = 'summary' | 'custom' | 'statistics'

const TAB_LABELS: Record<Tab, StringKey> = {
  summary: 'ribbonPropSummary',
  custom: 'ribbonPbCustom',
  statistics: 'ribbonPropStatistics',
}

export type PropertiesStats = DocStats

const BLANK_ENTRY: CustomEntry = { name: '', kind: 'text', value: '' }

export function PropertiesDialog({
  fileName,
  properties,
  pending,
  stats,
  created,
  modified,
  lastModifiedBy,
  revision,
  onApply,
  onClose,
}: {
  fileName: string
  properties: DocumentProperties
  pending: PropertyChanges | null
  stats: PropertiesStats
  created?: string
  modified?: string
  lastModifiedBy?: string
  revision?: string
  onApply: (changes: PropertyChanges) => void
  onClose: () => void
}) {
  const { t, dateLocale } = useI18n()
  const keys = useModalKeys(onClose)
  const [tab, setTab] = useState<Tab>('summary')
  const [savedSummary] = useState(() => summaryValues(properties, pending))
  const [summary, setSummary] = useState(savedSummary)
  const [savedCustom] = useState(() => customEntries(properties, pending))
  const [custom, setCustom] = useState<CustomEntry[]>(savedCustom)
  const [entry, setEntry] = useState<CustomEntry>(BLANK_ENTRY)

  const entryFits =
    entry.name.trim() !== '' &&
    !savedCustom.some((item) => item.name === entry.name.trim()) &&
    !custom.some((item) => item.name === entry.name.trim()) &&
    customValueFits(entry.kind, entry.value)

  const apply = (): void => {
    const summaryDiff = summaryChanges(savedSummary, summary)
    const customDiff = customChanges(savedCustom, custom)
    const changes: PropertyChanges = { ...summaryDiff, ...customDiff }
    if (summeryEmpty(changes)) {
      onClose()
      return
    }
    onApply(changes)
    onClose()
  }

  const add = (): void => {
    if (!entryFits) return
    setCustom((items) => [...items, { ...entry, name: entry.name.trim() }])
    setEntry(BLANK_ENTRY)
  }

  const patchEntry = (name: string, next: Partial<CustomEntry>): void =>
    setCustom((items) => items.map((item) => (item.name === name ? { ...item, ...next } : item)))

  const when = (value: string | undefined): string => {
    if (!value) return ''
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString(dateLocale)
  }
  const count = (n: number): string => n.toLocaleString(dateLocale)

  const summaryTab = (
    <div className="props-summary">
      {SUMMARY_FIELDS.map((field) => {
        const id = summaryFieldId(field)
        return (
          <label key={id} className="props-field">
            <span>{t(field.label)}</span>
            <input
              name={id}
              value={summary[id] ?? ''}
              onChange={(e) => setSummary((values) => ({ ...values, [id]: e.target.value }))}
            />
          </label>
        )
      })}
    </div>
  )

  const customTab = (
    <div className="props-custom">
      <div className="props-custom-list">
        {custom.map((item) => (
          <div key={item.name} className="props-custom-row" data-prop={item.name}>
            <input
              className="props-custom-name"
              value={item.name}
              disabled
              aria-label={t('ribbonStyleDialogName')}
            />
            <select
              value={item.kind}
              aria-label={t('ribbonSortType')}
              onChange={(e) => patchEntry(item.name, { kind: e.target.value as CustomKind })}
            >
              {CUSTOM_KINDS.map((kind) => (
                <option key={kind.kind} value={kind.kind}>
                  {t(kind.label)}
                </option>
              ))}
            </select>
            {item.kind === 'bool' ? (
              <select
                value={item.value}
                aria-label={t('ribbonPropValue')}
                onChange={(e) => patchEntry(item.name, { value: e.target.value })}
              >
                <option value="true">{t('ribbonPropYes')}</option>
                <option value="false">{t('ribbonPropNo')}</option>
              </select>
            ) : (
              <input
                value={item.value}
                aria-label={t('ribbonPropValue')}
                inputMode={item.kind === 'number' ? 'decimal' : undefined}
                onChange={(e) => patchEntry(item.name, { value: e.target.value })}
              />
            )}
            <button
              type="button"
              className="props-custom-remove"
              aria-label={t('ribbonGroupDelete')}
              onClick={() => setCustom((items) => items.filter((x) => x.name !== item.name))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <fieldset className="props-custom-add">
        <legend>{t('ribbonPropModify')}</legend>
        <div className="props-custom-row">
          <input
            className="props-custom-name"
            name="new-prop-name"
            placeholder={t('ribbonStyleDialogName')}
            aria-label={t('ribbonStyleDialogName')}
            value={entry.name}
            onChange={(e) => setEntry((cur) => ({ ...cur, name: e.target.value }))}
          />
          <select
            name="new-prop-kind"
            value={entry.kind}
            aria-label={t('ribbonSortType')}
            onChange={(e) => setEntry((cur) => ({ ...cur, kind: e.target.value as CustomKind }))}
          >
            {CUSTOM_KINDS.map((kind) => (
              <option key={kind.kind} value={kind.kind}>
                {t(kind.label)}
              </option>
            ))}
          </select>
          {entry.kind === 'bool' ? (
            <select
              name="new-prop-value"
              value={entry.value}
              aria-label={t('ribbonPropValue')}
              onChange={(e) => setEntry((cur) => ({ ...cur, value: e.target.value }))}
            >
              <option value="">—</option>
              <option value="true">{t('ribbonPropYes')}</option>
              <option value="false">{t('ribbonPropNo')}</option>
            </select>
          ) : (
            <input
              name="new-prop-value"
              value={entry.value}
              aria-label={t('ribbonPropValue')}
              onChange={(e) => setEntry((cur) => ({ ...cur, value: e.target.value }))}
            />
          )}
          <button type="button" disabled={!entryFits} onClick={add}>
            {t('ribbonAdd')}
          </button>
        </div>
      </fieldset>
    </div>
  )

  const rows = (items: ReadonlyArray<readonly [string, string, string]>) => (
    <table className="stats-table">
      <tbody>
        {items.map(([id, label, value]) => (
          <tr key={id} data-prop={id}>
            <td>{label}</td>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )

  const statisticsTab = rows([
    ['name', t('ribbonStyleDialogName'), fileName],
    ['pages', t('appStatPages'), count(stats.pages)],
    ['paragraphs', t('appStatParagraphs'), count(stats.paragraphs)],
    ['words', t('appStatWords'), count(stats.words)],
    ['asian', t('appStatAsianChars'), count(stats.asianChars)],
    ['nonAsian', t('appStatNonAsianWords'), count(stats.nonAsianWords)],
    ['charsNoSpaces', t('appStatCharsNoSpaces'), count(stats.charsNoSpace)],
    ['charsWithSpaces', t('appStatCharsWithSpaces'), count(stats.charsWithSpace)],
    ['created', t('ribbonPropCreated'), when(created)],
    ['modified', t('ribbonPropModified'), when(modified)],
    ['lastSavedBy', t('ribbonPropLastSavedBy'), lastModifiedBy ?? ''],
    ['revision', t('ribbonPropRevision'), revision ?? ''],
  ])

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form props-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          apply()
        }}
      >
        <h2>{t('ribbonPropertiesTitle')}</h2>
        <div className="dlg-tabs" role="tablist">
          {(Object.keys(TAB_LABELS) as Tab[]).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? 'active' : undefined}
              onClick={() => setTab(id)}
            >
              {t(TAB_LABELS[id])}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="props-body">
          {tab === 'summary' ? summaryTab : tab === 'custom' ? customTab : statisticsTab}
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary">
            {t('ribbonOk')}
          </button>
        </div>
      </form>
    </div>
  )
}

function summeryEmpty(changes: PropertyChanges): boolean {
  return !changes.core && !changes.app && !changes.custom
}
