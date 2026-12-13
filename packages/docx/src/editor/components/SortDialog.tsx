import { useState } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  MAX_SORT_KEYS,
  sortFields,
  type SortBy,
  type SortOptions,
  type SortScope,
} from '../editor/sort-paragraphs'
import { useModalKeys } from './modal-keys'

/**
 * Word's Sort dialog: up to three keys, each a column of the table at the
 * selection or a field of the selected paragraphs, with a type and a direction.
 *
 * Ported from upstream `components/MenuDialogs.tsx` (the SortDialog half) to
 * this plugin's own form shell; the key-choice rules are upstream's.
 */

const SORT_TYPES: ReadonlyArray<{ by: SortBy; label: StringKey }> = [
  { by: 'text', label: 'ribbonGroupText' },
  { by: 'number', label: 'ribbonSortNumber' },
  { by: 'date', label: 'ribbonFieldDate' },
]

const SEPARATORS: ReadonlyArray<{ id: string; label: StringKey; text: string | null }> = [
  { id: 'tab', label: 'ribbonSortTabs', text: '\t' },
  { id: 'comma', label: 'ribbonSortCommas', text: ',' },
  { id: 'other', label: 'ribbonSortOther', text: null },
]

const NO_KEY = -1

export interface SortKeyDraft {
  field: number
  by: SortBy
  descending: boolean
}

/** 键可选的行：表格的单元格，或每段按分隔符切开的域 */
export function sortFieldRows(scope: SortScope | null, separator: string): string[][] {
  if (!scope) return []
  if (scope.kind === 'table') return scope.rows
  return scope.texts.map((text) => sortFields(text, separator).slice(1))
}

/**
 * 对话框列出的键：表格是它的列；段落是整段一个键，分隔后又每个域一个键。
 * 有标题行时用标题文本当名字。
 */
export function sortKeyChoices(
  scope: SortScope | null,
  separator: string,
  header: boolean,
): Array<{ field: number; name: string | null }> {
  const rows = sortFieldRows(scope, separator)
  const count = rows.reduce((most, row) => Math.max(most, row.length), 0)
  const table = scope?.kind === 'table'
  const names = header ? (rows[0] ?? []) : []
  const fields =
    table || count > 1
      ? Array.from({ length: count }, (_, index) => ({
          field: index + 1,
          name: names[index]?.trim() || null,
        }))
      : []
  return table ? fields : [{ field: 0, name: null }, ...fields]
}

export function SortDialog({
  scope,
  onSort,
  onClose,
}: {
  scope: SortScope | null
  onSort: (options: SortOptions) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const table = scope?.kind === 'table'
  const [drafts, setDrafts] = useState<SortKeyDraft[]>(() =>
    Array.from({ length: MAX_SORT_KEYS }, (_, index) => ({
      field: index > 0 ? NO_KEY : table ? 1 : 0,
      by: 'text' as const,
      descending: false,
    })),
  )
  const [header, setHeader] = useState(false)
  const [separatorId, setSeparatorId] = useState('tab')
  const [other, setOther] = useState('-')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const separator = SEPARATORS.find((entry) => entry.id === separatorId)?.text ?? other
  const choices = sortKeyChoices(scope, separator, header)
  const offered = (field: number) => choices.some((choice) => choice.field === field)
  const setKey = (index: number, patch: Partial<SortKeyDraft>): void =>
    setDrafts((prev) => prev.map((key, i) => (i === index ? { ...key, ...patch } : key)))
  const choiceName = (choice: (typeof choices)[number]): string =>
    choice.name ??
    (choice.field === 0
      ? t('appStatParagraphs')
      : t(table ? 'ribbonColumnN' : 'ribbonSortFieldN', { n: choice.field }))

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form sort-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onSort({
            // 分隔符改了以后不再存在的键回落到第一个可选项
            keys: drafts
              .filter((key, index) => index === 0 || key.field !== NO_KEY)
              .map((key) => ({
                ...key,
                field: offered(key.field) ? key.field : (choices[0]?.field ?? 0),
              })),
            header,
            separator,
            caseSensitive,
          })
          onClose()
        }}
      >
        <h2>{t('ribbonSort')}</h2>
        {drafts.map((key, index) => {
          const unused = key.field === NO_KEY
          // Word 只在上一键非空后才给下一键
          const locked = index > 0 && drafts[index - 1].field === NO_KEY
          return (
            <fieldset key={index} disabled={locked}>
              <legend>{t(index === 0 ? 'ribbonSortBy' : 'ribbonSortThenBy')}</legend>
              <div className="sort-key">
                <select
                  name={`key${index + 1}`}
                  value={offered(key.field) || unused ? key.field : (choices[0]?.field ?? 0)}
                  onChange={(e) => {
                    const field = Number(e.target.value)
                    setDrafts((prev) =>
                      prev.map((entry, i) =>
                        i === index
                          ? { ...entry, field }
                          : i > index && field === NO_KEY
                            ? { ...entry, field: NO_KEY }
                            : entry,
                      ),
                    )
                  }}
                >
                  {index > 0 && <option value={NO_KEY}>{t('ribbonSortNoKey')}</option>}
                  {choices.map((choice) => (
                    <option key={choice.field} value={choice.field}>
                      {choiceName(choice)}
                    </option>
                  ))}
                </select>
                <select
                  name={`type${index + 1}`}
                  aria-label={t('ribbonSortType')}
                  value={key.by}
                  disabled={unused}
                  onChange={(e) => setKey(index, { by: e.target.value as SortBy })}
                >
                  {SORT_TYPES.map((type) => (
                    <option key={type.by} value={type.by}>
                      {t(type.label)}
                    </option>
                  ))}
                </select>
                <span className="sort-order">
                  {[false, true].map((down) => (
                    <label key={String(down)} className="tco-check">
                      <input
                        type="radio"
                        name={`order${index + 1}`}
                        value={down ? 'descending' : 'ascending'}
                        checked={key.descending === down}
                        disabled={unused}
                        onChange={() => setKey(index, { descending: down })}
                      />
                      {t(down ? 'ribbonSortDescending' : 'ribbonSortAscending')}
                    </label>
                  ))}
                </span>
              </div>
            </fieldset>
          )
        })}
        <fieldset>
          <legend>{t('ribbonSortMyListHas')}</legend>
          <div className="sort-choices">
            {[true, false].map((on) => (
              <label key={String(on)} className="tco-check">
                <input
                  type="radio"
                  name="header"
                  value={on ? 'header' : 'none'}
                  checked={header === on}
                  onChange={() => setHeader(on)}
                />
                {t(on ? 'ribbonSortHeaderRow' : 'ribbonSortNoHeaderRow')}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>{t('ribbonSortSeparator')}</legend>
          <div className="sort-choices">
            {SEPARATORS.map((entry) => (
              <label key={entry.id} className="tco-check">
                <input
                  type="radio"
                  name="separator"
                  value={entry.id}
                  checked={separatorId === entry.id}
                  disabled={table}
                  onChange={() => setSeparatorId(entry.id)}
                />
                {t(entry.label)}
              </label>
            ))}
            <input
              name="other"
              className="sort-other"
              aria-label={t('ribbonSortOther')}
              maxLength={1}
              value={other}
              disabled={table || separatorId !== 'other'}
              onChange={(e) => setOther(e.target.value)}
            />
          </div>
          <label className="tco-check">
            <input
              type="checkbox"
              name="caseSensitive"
              checked={caseSensitive}
              onChange={(e) => setCaseSensitive(e.target.checked)}
            />
            {t('ribbonSortCaseSensitive')}
          </label>
        </fieldset>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary" disabled={!scope}>
            {t('ribbonOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
