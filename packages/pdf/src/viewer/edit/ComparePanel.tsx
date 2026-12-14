// ─── 文档对比侧栏：另一个 PDF 与当前文档逐页文本 diff ───────────────

import type { CompareResult } from '../../shared/edit/compare'

type Translate = (key: string, vars?: Record<string, string | number>) => string

export function ComparePanel({
  result,
  otherName,
  busy,
  swapped,
  t,
  onPick,
  onSwap,
  onClear,
  onGoToPage,
  onClose,
}: {
  result: CompareResult | null
  otherName: string | null
  busy: boolean
  swapped: boolean
  t: Translate
  onPick: (file: File) => void
  onSwap: () => void
  onClear: () => void
  onGoToPage: (pageIndex: number) => void
  onClose: () => void
}) {
  const differing = result?.pages ?? []
  return (
    <aside className="pdf-compare-panel" aria-label={t('compareTitle')}>
      <header>
        <h2>
          {t('compareTitle')} <small>{differing.length}</small>
        </h2>
        <button type="button" className="pdf-btn" onClick={onClose} aria-label={t('dismiss')}>
          ×
        </button>
      </header>
      <div className="pdf-compare-actions">
        <label className="pdf-btn pdf-btn-primary pdf-compare-pick">
          {busy ? t('loading') : otherName ? t('compareChange') : t('comparePick')}
          <input
            type="file"
            accept="application/pdf,.pdf"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) onPick(file)
              event.target.value = ''
            }}
          />
        </label>
        {otherName && (
          <button type="button" className="pdf-btn" onClick={onSwap} disabled={busy}>
            {t('compareSwap')}
          </button>
        )}
        {result && (
          <button type="button" className="pdf-btn" onClick={onClear} disabled={busy}>
            {t('compareClear')}
          </button>
        )}
      </div>
      {otherName && <p className="pdf-compare-other">{otherName}</p>}
      {busy ? (
        <p className="pdf-compare-hint">{t('compareBusy')}</p>
      ) : !result ? (
        <p className="pdf-compare-hint">{t('compareHint')}</p>
      ) : result.equal ? (
        <p className="pdf-compare-equal">{t('compareIdentical')}</p>
      ) : (
        <>
          <p className="pdf-compare-hint">
            {t('compareDiffPages', { count: differing.length })}
            {result.truncated ? ` · ${t('compareTruncated')}` : ''}
          </p>
          <ul className="pdf-compare-list">
            {differing.map((page) => (
              <li key={page.pageIndex}>
                <button
                  type="button"
                  className="pdf-compare-row"
                  onClick={() => onGoToPage(page.pageIndex)}
                >
                  <span className="pdf-compare-page">
                    {t('comparePage', { page: page.pageIndex + 1 })}
                    {page.truncated ? ` · ${t('compareTruncated')}` : ''}
                  </span>
                  <span className="pdf-compare-counts">
                    {page.addedCount > 0 && (
                      <span className="is-added">{t('compareAdded', { count: page.addedCount })}</span>
                    )}
                    {page.removedCount > 0 && (
                      <span className="is-removed">{t('compareRemoved', { count: page.removedCount })}</span>
                    )}
                  </span>
                </button>
                {(page.removed.length > 0 || page.added.length > 0) && (
                  <div className="pdf-compare-snippets">
                    {page.removed.slice(0, 3).map((line, index) => (
                      <div key={`r-${index}`} className="is-removed" title={line}>
                        − {line}
                      </div>
                    ))}
                    {page.added.slice(0, 3).map((line, index) => (
                      <div key={`a-${index}`} className="is-added" title={line}>
                        + {line}
                      </div>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {result && swapped && <p className="pdf-compare-hint">{t('compareSwappedHint')}</p>}
    </aside>
  )
}
