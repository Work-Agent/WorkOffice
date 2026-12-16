import { useEffect, useMemo, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { useI18n } from '../i18n/locale'
import {
  insertManualHyphen,
  loadHyphenation,
  manualCandidates,
  type ManualCandidate,
} from '../manual-hyphenation'
import { useModalKeys } from './modal-keys'

/** Word 的 布局 ▸ 断字 ▸ 手动…：逐词确认断字位置并插入软连字符 */
export function ManualHyphenationDialog({
  editor,
  dict,
  caps = true,
  onClose,
}: {
  editor: Editor
  dict: string
  caps?: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [ready, setReady] = useState(() => false)
  const [after, setAfter] = useState(() => editor.state.selection.from)
  const [index, setIndex] = useState(0)
  const [point, setPoint] = useState(0)
  const [done, setDone] = useState(false)

  useEffect(() => {
    let live = true
    void loadHyphenation(dict).then((ok) => {
      if (live) setReady(ok)
    })
    return () => {
      live = false
    }
  }, [dict])

  const candidates: ManualCandidate[] = useMemo(
    () => (ready ? manualCandidates(editor, dict, caps, after) : []),
    // editor state change after insert advances `after`, recomputing on render
    [ready, editor, dict, caps, after, editor.state.doc],
  )
  const word = candidates[Math.min(index, Math.max(candidates.length - 1, 0))] ?? null

  useEffect(() => {
    if (ready && candidates.length === 0) setDone(true)
  }, [ready, candidates.length])

  useEffect(() => {
    if (word && !word.points.includes(point)) setPoint(word.points[0] ?? 0)
  }, [word, point])

  const answer = (yes: boolean) => {
    if (!word) return
    setIndex(0)
    setDone(false)
    if (yes) {
      insertManualHyphen(editor, word.from, point)
      setAfter(word.to + 1)
    } else {
      setAfter(word.to)
    }
  }
  const step = (by: 1 | -1) => {
    if (!word) return
    const i = word.points.indexOf(point) + by
    if (i >= 0 && i < word.points.length) setPoint(word.points[i]!)
  }

  const pieces: string[] = []
  if (word) {
    let from = 0
    for (const p of word.points) {
      pieces.push(word.text.slice(from, p))
      from = p
    }
    pieces.push(word.text.slice(from))
  }

  return (
    <div
      className="modal-backdrop manual-hyphenation-backdrop"
      ref={keys.ref}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') step(-1)
        else if (e.key === 'ArrowRight') step(1)
        else keys.onKeyDown(e)
      }}
    >
      <form
        className="modal gs-form tco-dialog hlc-dialog manual-hyphenation-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          if (word) answer(true)
          else if (done) onClose()
        }}
      >
        <h2>{t('ribbonHyphManualTitle')}</h2>
        {done ? (
          <p className="manual-hyphenation-done">{t('ribbonHyphDone')}</p>
        ) : (
          <div className="manual-hyphenation-row">
            <span>{t('ribbonHyphAt')}</span>
            <div className="manual-hyphenation-word" aria-busy={!word}>
              {word ? (
                pieces.map((piece, i) => (
                  <span key={i}>
                    {i > 0 && (
                      <button
                        type="button"
                        className={
                          word.points[i - 1] === point
                            ? 'manual-hyphenation-point active'
                            : 'manual-hyphenation-point'
                        }
                        aria-pressed={word.points[i - 1] === point}
                        onClick={() => setPoint(word.points[i - 1]!)}
                      >
                        -
                      </button>
                    )}
                    {piece}
                  </span>
                ))
              ) : (
                <span className="manual-hyphenation-wait">
                  {ready ? t('ribbonHyphDone') : '…'}
                </span>
              )}
            </div>
          </div>
        )}
        <div className="modal-actions">
          {done ? (
            <button type="submit" className="primary" autoFocus>
              {t('ribbonOk')}
            </button>
          ) : (
            <>
              <button type="submit" className="primary" disabled={!word}>
                {t('ribbonPropYes')}
              </button>
              <button type="button" disabled={!word} onClick={() => answer(false)}>
                {t('ribbonPropNo')}
              </button>
              <button type="button" onClick={onClose}>
                {t('ribbonCancel')}
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  )
}
