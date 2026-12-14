import { useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { mergeFieldInstruction } from '@genoffice/docx-engine'
import type { MergeDataSource, MergeOutputMode } from '../../shared/ipc'
import type { PmNode } from '../editor/convert'
import { csvToDataSource } from '../mail-merge/csv-source'
import { xlsxToDataSource } from '../mail-merge/xlsx-source'
import { documentText, substituteMergeFields } from '../mail-merge/template'
import {
  AVERY_5160,
  clampGridCount,
  customGridLayout,
  envelopeLayout,
  type EnvelopePresetId,
  type MergePageLayout,
} from '../mail-merge/layout'
import type { MailMergeRequest, MailMergeResponse } from '../mail-merge/output'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

/**
 * Mail merge: pick a CSV recipient list, insert merge fields, preview one
 * record and write the merged documents. The panel owns no file I/O; the app
 * builds the documents and asks for a save target.
 */
export function MailMergeDialog({
  editor,
  docName,
  onInsertField,
  onMerge,
  onClose,
}: {
  editor: Editor | null
  docName: string
  onInsertField: (instr: string) => void
  onMerge: (request: MailMergeRequest) => Promise<MailMergeResponse>
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const fileRef = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState<MergeDataSource | null>(null)
  const [recordIndex, setRecordIndex] = useState(0)
  const [mode, setMode] = useState<MergeOutputMode>('single')
  const [namePattern, setNamePattern] = useState('')
  const [labelStock, setLabelStock] = useState<'avery5160' | 'custom'>('avery5160')
  const [paper, setPaper] = useState<'letter' | 'a4'>('letter')
  const [gridColumns, setGridColumns] = useState(3)
  const [gridRows, setGridRows] = useState(10)
  const [envelopeSize, setEnvelopeSize] = useState<EnvelopePresetId>('size10')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const records = source?.records ?? []
  const record = records[recordIndex]
  const preview = useMemo(() => {
    if (!editor || !record) return ''
    return documentText(substituteMergeFields(editor.getJSON() as PmNode, record))
  }, [editor, record])

  const layoutOf = (): MergePageLayout | undefined => {
    if (mode === 'labels') {
      return labelStock === 'avery5160'
        ? AVERY_5160
        : customGridLayout(paper, gridColumns, gridRows)
    }
    if (mode === 'envelopes') return envelopeLayout(envelopeSize)
    return undefined
  }

  const pick = async (file: File) => {
    setError('')
    setNotice('')
    try {
      const parsed = /\.(xlsx|xlsm|xltx)$/i.test(file.name)
        ? xlsxToDataSource(new Uint8Array(await file.arrayBuffer()), file.name)
        : csvToDataSource(await file.text(), file.name)
      if (!parsed.ok) {
        setError(t('ribbonMailingsNoFields'))
        return
      }
      setSource(parsed.source)
      setRecordIndex(0)
    } catch {
      setError(t('ribbonMailingsMergeFailed'))
    }
  }

  const merge = async () => {
    if (!source || records.length === 0) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await onMerge({
        mode,
        records: records.map((entry) => ({ ...entry })),
        fields: source.fields,
        namePattern,
        ...(layoutOf() ? { layout: layoutOf() } : {}),
      })
      if (result.canceled) return
      if (!result.ok) {
        setError(result.error ?? t('ribbonMailingsMergeFailed'))
        return
      }
      setNotice(t('ribbonMailingsMerged', { n: result.count ?? records.length }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal modal-mailmerge">
        <h2>{t('ribbonMailingsPanelTitle')}</h2>
        <div className="mailmerge-section">
          <div className="mailmerge-label">{t('ribbonMailingsSource')}</div>
          <div className="modal-row">
            <span className="mailmerge-source-name">
              {source ? source.name : t('ribbonMailingsNoSource')}
            </span>
            <button type="button" onClick={() => fileRef.current?.click()}>
              {t('ribbonMailingsSelectSource')}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.tsv,.txt,.xlsx,.xlsm,.xltx"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void pick(file)
              }}
            />
          </div>
        </div>

        <div className="mailmerge-section">
          <div className="mailmerge-label">{t('ribbonMailingsFields')}</div>
          {source && source.fields.length > 0 ? (
            <div className="mailmerge-fields">
              {source.fields.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="mailmerge-field"
                  data-tip={t('ribbonMailingsInsertFieldTip')}
                  onClick={() => onInsertField(mergeFieldInstruction(name))}
                >
                  {name}
                </button>
              ))}
            </div>
          ) : (
            <div className="mailmerge-empty">{t('ribbonMailingsNoFields')}</div>
          )}
        </div>

        {source && records.length > 0 && (
          <div className="mailmerge-section">
            <div className="mailmerge-label">{t('ribbonMailingsPreview')}</div>
            <div className="modal-row">
              <button
                type="button"
                disabled={recordIndex <= 0}
                onClick={() => setRecordIndex((n) => Math.max(0, n - 1))}
              >
                {t('ribbonMailingsPrev')}
              </button>
              <span className="mailmerge-counter">
                {t('ribbonMailingsRecord', { n: recordIndex + 1, total: records.length })}
              </span>
              <button
                type="button"
                disabled={recordIndex >= records.length - 1}
                onClick={() => setRecordIndex((n) => Math.min(records.length - 1, n + 1))}
              >
                {t('ribbonMailingsNext')}
              </button>
            </div>
            <pre className="mailmerge-preview">{preview}</pre>
          </div>
        )}

        {source && records.length > 0 && (
          <div className="mailmerge-section">
            <div className="mailmerge-label">{t('ribbonMailingsOutput')}</div>
            <div className="modal-row">
              {(
                [
                  ['single', 'ribbonMailingsOutputSingle'],
                  ['perRecord', 'ribbonMailingsOutputPerRecord'],
                  ['labels', 'ribbonMailingsOutputLabels'],
                  ['envelopes', 'ribbonMailingsOutputEnvelopes'],
                ] as const
              ).map(([value, label]) => (
                <label className="mailmerge-radio" key={value}>
                  <input
                    type="radio"
                    name="mailmerge-output"
                    checked={mode === value}
                    onChange={() => setMode(value)}
                  />
                  {t(label)}
                </label>
              ))}
            </div>
            {mode === 'labels' && (
              <div className="mailmerge-pattern">
                <label className="mailmerge-radio">
                  <input
                    type="radio"
                    name="mailmerge-stock"
                    checked={labelStock === 'avery5160'}
                    onChange={() => setLabelStock('avery5160')}
                  />
                  {t('ribbonMailingsStock5160')}
                </label>
                <label className="mailmerge-radio">
                  <input
                    type="radio"
                    name="mailmerge-stock"
                    checked={labelStock === 'custom'}
                    onChange={() => setLabelStock('custom')}
                  />
                  {t('ribbonMailingsStockCustom')}
                </label>
                {labelStock === 'custom' && (
                  <div className="modal-row">
                    <select
                      value={paper}
                      onChange={(e) => setPaper(e.target.value as 'letter' | 'a4')}
                    >
                      <option value="letter">Letter</option>
                      <option value="a4">A4</option>
                    </select>
                    <label>
                      {t('ribbonMailingsLabelColumns')}
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={gridColumns}
                        onChange={(e) => setGridColumns(clampGridCount(Number(e.target.value)))}
                      />
                    </label>
                    <label>
                      {t('ribbonMailingsLabelRows')}
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={gridRows}
                        onChange={(e) => setGridRows(clampGridCount(Number(e.target.value)))}
                      />
                    </label>
                  </div>
                )}
              </div>
            )}
            {mode === 'envelopes' && (
              <label className="mailmerge-pattern">
                {t('ribbonMailingsEnvelopeSize')}
                <select
                  value={envelopeSize}
                  onChange={(e) => setEnvelopeSize(e.target.value as EnvelopePresetId)}
                >
                  <option value="size10">Size 10</option>
                  <option value="dl">DL</option>
                  <option value="c5">C5</option>
                  <option value="c6">C6</option>
                </select>
              </label>
            )}
            {(mode === 'perRecord' || mode === 'envelopes') && (
              <label className="mailmerge-pattern">
                {t('ribbonMailingsNamePattern')}
                <input
                  value={namePattern}
                  placeholder={t('ribbonMailingsNamePatternPh')}
                  onChange={(e) => setNamePattern(e.target.value)}
                />
              </label>
            )}
            <div className="modal-row">
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void merge()}
              >
                {t('ribbonMailingsFinish')}
              </button>
            </div>
          </div>
        )}

        {error && <div className="modal-error">{error}</div>}
        {notice && <div className="mailmerge-done">{notice}</div>}

        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('ribbonMailingsClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
