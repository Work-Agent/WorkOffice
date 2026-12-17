import { useState } from 'react'
import { useI18n, type StringKey } from '../i18n/locale'
import type { ReduceResult } from '../reduce-file-size'
import { REDUCE_PPI, type ReducePpi } from '../reduce-pictures'
import { useModalKeys } from './modal-keys'

const REDUCE_LABELS: Record<ReducePpi, StringKey> = {
  220: 'ribbonReducePrint',
  150: 'ribbonReduceScreen',
  96: 'ribbonReduceEmail',
}

const megabytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`

/**
 * Word's File > Reduce File Size: the pictures stored at more pixels than the
 * chosen quality needs are resampled and the document is saved; the dialog
 * stays open to say what happened.
 */
export function ReduceFileSizeDialog({
  selectedPictures,
  onReduce,
  onClose,
}: {
  /** how many pictures the selection held when the dialog opened */
  selectedPictures: number
  onReduce: (
    ppi: ReducePpi | null,
    deleteCropped: boolean,
    selectedOnly: boolean,
  ) => Promise<ReduceResult>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [ppi, setPpi] = useState<ReducePpi | null>(150)
  const [deleteCropped, setDeleteCropped] = useState(false)
  const [selectedOnly, setSelectedOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ReduceResult | null>(null)
  const close = () => {
    if (!busy) onClose()
  }
  const keys = useModalKeys(close)
  const untouched = result && 'outcome' in result ? result.outcome.untouched : 0
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <form
        className="modal gs-form tco-dialog hlc-dialog reduce-size-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          setBusy(true)
          setResult(null)
          void onReduce(ppi, deleteCropped, selectedOnly)
            .catch((): ReduceResult => ({ status: 'failed' }))
            .then((next) => {
              setResult(next)
              setBusy(false)
            })
        }}
      >
        <h2>{t('ribbonReduceFileSize')}</h2>
        <fieldset>
          <legend>{t('ribbonReduceQuality')}</legend>
          {REDUCE_PPI.map((value) => (
            <label key={value} className="tco-check">
              <input
                type="radio"
                name="ppi"
                value={value}
                disabled={busy}
                checked={ppi === value}
                onChange={() => setPpi(value)}
              />
              {t(REDUCE_LABELS[value])}
            </label>
          ))}
          <label className="tco-check">
            <input
              type="radio"
              name="ppi"
              value="keep"
              disabled={busy}
              checked={ppi === null}
              onChange={() => setPpi(null)}
            />
            {t('ribbonReduceKeepResolution')}
          </label>
        </fieldset>
        <label className="tco-check">
          <input
            type="checkbox"
            name="deleteCropped"
            disabled={busy}
            checked={deleteCropped}
            onChange={(e) => setDeleteCropped(e.target.checked)}
          />
          {t('ribbonReduceDeleteCropped')}
        </label>
        <fieldset>
          <legend>{t('ribbonReduceApplyTo')}</legend>
          <label className="tco-check">
            <input
              type="radio"
              name="scope"
              value="all"
              disabled={busy}
              checked={!selectedOnly}
              onChange={() => setSelectedOnly(false)}
            />
            {t('ribbonReduceAllPictures')}
          </label>
          <label className="tco-check">
            <input
              type="radio"
              name="scope"
              value="selected"
              disabled={busy || selectedPictures === 0}
              checked={selectedOnly}
              onChange={() => setSelectedOnly(true)}
            />
            {t('ribbonReduceSelectedOnly')}
          </label>
        </fieldset>
        <p className="reduce-size-note">{t('ribbonReduceNote')}</p>
        <div className="reduce-size-result" role="status" data-status={result?.status}>
          {busy && t('ribbonReduceWorking')}
          {result?.status === 'done' &&
            t('ribbonReduceDone', {
              n: result.outcome.reduced,
              total: result.outcome.reduced + result.outcome.smallEnough + untouched,
              before: megabytes(result.outcome.bytesBefore),
              after: megabytes(result.outcome.bytesAfter),
            })}
          {result?.status === 'none' &&
            t(
              ppi === null || deleteCropped || selectedOnly
                ? 'ribbonReduceNothing'
                : 'ribbonReduceNone',
            )}
          {result?.status === 'failed' && t('ribbonReduceFailed')}
          {result?.status === 'raced' && t('ribbonReduceRaced')}
          {untouched > 0 && <div>{t('ribbonReduceUntouched', { n: untouched })}</div>}
        </div>
        <div className="modal-actions">
          <span />
          <div className="tco-actions-right">
            <button type="button" disabled={busy} onClick={close}>
              {t('ribbonClose')}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || (ppi === null && !deleteCropped)}
            >
              {t('ribbonReduceAction')}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
