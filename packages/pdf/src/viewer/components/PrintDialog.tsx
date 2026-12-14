// ─── 打印对话框（页面设置 + 预览） ───────────────────────────────────
//
// 本地只做「页面大小与处理」里的单页版式：纸张 / 方向 / 缩放 / 逆序 /
// 灰度，加上页码范围、奇偶页子集与手动双面。小册子 / 海报 / 多页合一
// 需要 main 侧拼版（工单 H7 的向量打印），不在本地做。
//
// 打印链路仍是页面栅格：确定后由 viewer/print.ts 逐页渲染进打印根。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_PRINT_SETUP,
  PRINT_PAPERS,
  filterPageParity,
  parsePageRanges,
  planSheets,
  type PageParity,
  type PaperBox,
  type PrintOrientation,
  type PrintSetup,
  type PrintSizing,
} from '../../shared/print'
import { PrintPreview } from './PrintPreview'

export type DuplexMode = 'off' | 'manual'

export interface PrintRequest {
  /** 本轮要打印的页（手动双面时是奇数面） */
  pages: number[]
  /** 手动双面的第二轮（翻面后的偶数面）；非手动双面为空 */
  evenPages: number[]
  setup: PrintSetup
  duplex: DuplexMode
}

const PARITIES: Array<[PageParity, string]> = [
  ['all', 'printSubsetAll'],
  ['odd', 'printSubsetOdd'],
  ['even', 'printSubsetEven'],
]

const ORIENTATIONS: Array<[PrintOrientation, string]> = [
  ['auto', 'printOrientationAuto'],
  ['portrait', 'printOrientationPortrait'],
  ['landscape', 'printOrientationLandscape'],
]

const SIZINGS: Array<[PrintSizing, string]> = [
  ['fit', 'printSizingFit'],
  ['actual', 'printSizingActual'],
  ['shrink', 'printSizingShrink'],
  ['custom', 'printSizingCustom'],
]

export function PrintDialog({
  doc,
  numPages,
  current,
  boxes,
  t,
  onClose,
  onPrint,
}: {
  doc: PDFDocumentProxy
  numPages: number
  current: number
  /** 每页显示尺寸（pt），索引 = 页码 - 1 */
  boxes: readonly PaperBox[]
  t: (key: string, vars?: Record<string, string | number>) => string
  onClose: () => void
  onPrint: (request: PrintRequest) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [rangeMode, setRangeMode] = useState<'all' | 'current' | 'custom'>('all')
  const [rangeInput, setRangeInput] = useState('')
  const [parity, setParity] = useState<PageParity>('all')
  const [duplex, setDuplex] = useState<DuplexMode>('off')
  const [setup, setSetup] = useState<PrintSetup>(DEFAULT_PRINT_SETUP)
  const [previewIndex, setPreviewIndex] = useState(0)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const selected = useMemo<number[] | null>(() => {
    if (rangeMode === 'all') return Array.from({ length: numPages }, (_value, index) => index + 1)
    if (rangeMode === 'current') return [Math.min(numPages, Math.max(1, current))]
    return parsePageRanges(rangeInput, numPages)
  }, [rangeMode, rangeInput, numPages, current])

  // 手动双面：这一轮只打奇数页，翻面后由主界面接着打偶数页。
  const effectiveParity: PageParity = duplex === 'manual' ? 'odd' : parity
  const printed = useMemo(
    () => (selected ? filterPageParity(selected, effectiveParity) : []),
    [selected, effectiveParity],
  )
  const printedBoxes = useMemo(
    () => printed.map((page) => boxes[page - 1] ?? { width: 0, height: 0 }),
    [printed, boxes],
  )
  const sheets = useMemo(() => planSheets(printedBoxes, setup), [printedBoxes, setup])

  useEffect(() => {
    setPreviewIndex(0)
  }, [sheets.length, setup.paper, setup.orientation, setup.sizing, setup.scale, setup.reverse, setup.layout, setup.perSheet])

  const invalidRange = rangeMode === 'custom' && (selected === null || selected.length === 0)
  const empty = !invalidRange && selected !== null && printed.length === 0

  const update = (patch: Partial<PrintSetup>): void => setSetup((prev) => ({ ...prev, ...patch }))

  const submit = (): void => {
    if (printed.length === 0) return
    const evenPages =
      duplex === 'manual' && selected ? filterPageParity(selected, 'even') : []
    onPrint({ pages: printed, evenPages, setup, duplex })
  }

  return (
    <dialog
      ref={dialog}
      className="pdf-print-dialog"
      aria-labelledby="pdf-print-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="pdf-print-head">
        <h2 id="pdf-print-title">{t('printDialogTitle')}</h2>
        <span className="pdf-print-summary">
          {t('printSummary', { pages: printed.length, sheets: sheets.length })}
        </span>
      </div>

      <div className="pdf-print-body">
        <div className="pdf-print-fields">
          <section className="pdf-print-section">
            <div className="pdf-print-section-title">{t('printPagesToPrint')}</div>
            <label className="pdf-print-inline">
              <input
                type="radio"
                name="print-range"
                checked={rangeMode === 'all'}
                onChange={() => setRangeMode('all')}
              />
              <span>{t('printRangeAll')}</span>
            </label>
            <label className="pdf-print-inline">
              <input
                type="radio"
                name="print-range"
                checked={rangeMode === 'current'}
                onChange={() => setRangeMode('current')}
              />
              <span>{t('printRangeCurrent')}</span>
            </label>
            <label className="pdf-print-inline">
              <input
                type="radio"
                name="print-range"
                checked={rangeMode === 'custom'}
                onChange={() => setRangeMode('custom')}
              />
              <span>{t('printRangeCustom')}</span>
              <input
                className="pdf-modal-input pdf-print-range-input"
                value={rangeInput}
                placeholder={t('printRangeHint')}
                aria-label={t('printRangeCustom')}
                onFocus={() => setRangeMode('custom')}
                onChange={(event) => setRangeInput(event.target.value)}
              />
            </label>
            {invalidRange && <p className="pdf-print-error">{t('printRangeInvalid', { total: numPages })}</p>}
          </section>

          <section className="pdf-print-section">
            <div className="pdf-print-section-title">{t('printSubset')}</div>
            <div className="pdf-print-options">
              {PARITIES.map(([value, label]) => (
                <label key={value} className="pdf-print-inline">
                  <input
                    type="radio"
                    name="print-parity"
                    checked={effectiveParity === value}
                    disabled={duplex === 'manual'}
                    onChange={() => setParity(value)}
                  />
                  <span>{t(label)}</span>
                </label>
              ))}
            </div>
            {empty && <p className="pdf-print-error">{t('printSubsetEmpty')}</p>}
          </section>

          <section className="pdf-print-section">
            <div className="pdf-print-section-title">{t('printLayoutTitle')}</div>
            <label className="pdf-print-field">
              <span>{t('printPaper')}</span>
              <select
                className="pdf-modal-input"
                value={setup.paper}
                onChange={(event) => update({ paper: event.target.value as PrintSetup['paper'] })}
              >
                {PRINT_PAPERS.map((paper) => (
                  <option key={paper.id} value={paper.id}>
                    {paper.id === 'document' ? t('printPaperDocument') : paper.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="pdf-print-field">
              <span>{t('printOrientation')}</span>
              <select
                className="pdf-modal-input"
                value={setup.orientation}
                onChange={(event) =>
                  update({ orientation: event.target.value as PrintOrientation })
                }
              >
                {ORIENTATIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <label className="pdf-print-field">
              <span>{t('printLayout')}</span>
              <select
                className="pdf-modal-input"
                value={setup.layout === 'single' ? 'single' : String(setup.perSheet)}
                onChange={(event) => {
                  const value = event.target.value
                  if (value === 'single') update({ layout: 'single' })
                  else update({ layout: 'nup', perSheet: value === '4' ? 4 : 2 })
                }}
              >
                <option value="single">{t('printLayoutSingle')}</option>
                <option value="2">{t('printLayoutTwo')}</option>
                <option value="4">{t('printLayoutFour')}</option>
              </select>
            </label>
            <div className="pdf-print-field">
              <span>{t('printSizing')}</span>
              <div className="pdf-print-options">
                {SIZINGS.map(([value, label]) => (
                  <label key={value} className="pdf-print-inline">
                    <input
                      type="radio"
                      name="print-sizing"
                      checked={setup.sizing === value}
                      onChange={() => update({ sizing: value })}
                    />
                    <span>{t(label)}</span>
                  </label>
                ))}
                {setup.sizing === 'custom' && (
                  <label className="pdf-print-inline">
                    <input
                      className="pdf-modal-input pdf-print-number"
                      type="number"
                      min={1}
                      max={1000}
                      value={setup.scale}
                      aria-label={t('printSizingCustom')}
                      onChange={(event) => {
                        const value = Math.round(Number(event.target.value))
                        if (Number.isFinite(value)) update({ scale: Math.min(1000, Math.max(1, value)) })
                      }}
                    />
                    <span>%</span>
                  </label>
                )}
              </div>
            </div>
            <div className="pdf-print-options">
              <label className="pdf-print-inline">
                <input
                  type="checkbox"
                  checked={setup.grayscale}
                  onChange={(event) => update({ grayscale: event.target.checked })}
                />
                <span>{t('printGrayscale')}</span>
              </label>
              <label className="pdf-print-inline">
                <input
                  type="checkbox"
                  checked={setup.reverse}
                  onChange={(event) => update({ reverse: event.target.checked })}
                />
                <span>{t('printReverse')}</span>
              </label>
            </div>
          </section>

          <section className="pdf-print-section">
            <div className="pdf-print-section-title">{t('printDuplexMode')}</div>
            <label className="pdf-print-inline">
              <input
                type="radio"
                name="print-duplex"
                checked={duplex === 'off'}
                onChange={() => setDuplex('off')}
              />
              <span>{t('printDuplexOff')}</span>
            </label>
            <label className="pdf-print-inline">
              <input
                type="radio"
                name="print-duplex"
                checked={duplex === 'manual'}
                onChange={() => {
                  setDuplex('manual')
                  setPreviewIndex(0)
                }}
              />
              <span>{t('printManualDuplex')}</span>
            </label>
            {duplex === 'manual' && <p className="pdf-print-note">{t('printManualDone')}</p>}
          </section>
        </div>

        <div className="pdf-print-preview-column">
          <div className="pdf-print-section-title">{t('printPreview')}</div>
          <PrintPreview
            doc={doc}
            pages={printed}
            boxes={printedBoxes}
            sheets={sheets}
            index={previewIndex}
            onIndex={setPreviewIndex}
            t={t}
          />
        </div>
      </div>

      <div className="pdf-modal-actions">
        <button className="pdf-btn pdf-btn-text" type="button" onClick={onClose}>
          {t('printCancel')}
        </button>
        <button
          className="pdf-btn pdf-btn-text is-active"
          type="button"
          onClick={submit}
          disabled={printed.length === 0}
        >
          {t('printConfirm')}
        </button>
      </div>
    </dialog>
  )
}
