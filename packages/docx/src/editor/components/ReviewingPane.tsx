import { useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  acceptCurrentRevision,
  collectRevisions,
  rejectCurrentRevision,
  type RevisionRange,
} from '../editor/revisions'

const KIND_LABEL: Record<RevisionRange['kind'], StringKey> = {
  ins: 'editorInsertedBy',
  del: 'editorDeletedBy',
  both: 'editorFormatRevision',
  pPrChange: 'editorRevFormatted',
  paraMarkDel: 'editorRevDeleted',
  paraMarkIns: 'editorInsertedBy',
  moveFrom: 'editorRevDeleted',
  moveTo: 'editorInsertedBy',
  rPrChange: 'editorFormatRevision',
  rowIns: 'editorInsertedBy',
  rowDel: 'editorRevDeleted',
  cellIns: 'editorInsertedBy',
  cellDel: 'editorRevDeleted',
  blockIns: 'editorInsertedBy',
  blockDel: 'editorRevDeleted',
}

const INS = new Set(['ins', 'moveTo', 'rowIns', 'cellIns', 'blockIns', 'paraMarkIns'])
const DEL = new Set(['del', 'moveFrom', 'rowDel', 'cellDel', 'blockDel', 'paraMarkDel'])
const FMT = new Set(['both', 'pPrChange', 'rPrChange'])
const FORMAT_KINDS = new Set<RevisionRange['kind']>(['pPrChange', 'rPrChange'])

function snippet(editor: Editor, rev: RevisionRange & { story?: { text: string } }): string {
  if (rev.story?.text) return rev.story.text
  try {
    const text = editor.state.doc.textBetween(rev.from, rev.to, ' ').replace(/\s+/g, ' ').trim()
    if (!text) return '¶'
    return text.length > 90 ? `${text.slice(0, 90)}…` : text
  } catch {
    return '¶'
  }
}

function selectRevision(editor: Editor, rev: RevisionRange): void {
  const story = (rev as RevisionRange & { story?: unknown }).story
  if (story && rev.from < 0) return
  const size = editor.state.doc.content.size
  const from = Math.max(0, Math.min(rev.from, size))
  const to = Math.max(from, Math.min(rev.to, size))
  const tr = editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to))
  tr.scrollIntoView()
  editor.view.dispatch(tr)
  editor.view.focus()
}

/** Word Review → Reviewing Pane: summary + every tracked change, accept/reject in place. */
export function ReviewingPane({
  editor,
  revisions: providedRevisions,
  onStoryAction,
  onStoryBulk,
  onStoryLocate,
  onClose,
}: {
  editor: Editor
  /** App 已经算过修订列表时复用，避免每次渲染重新遍历文档 */
  revisions?: RevisionRange[]
  onStoryAction?: (mode: 'accept' | 'reject', rev: RevisionRange & { story?: { text: string } }) => void
  onStoryBulk?: (mode: 'accept' | 'reject', author?: string) => void
  onStoryLocate?: (rev: RevisionRange & { story?: { kind: string; id: string } }) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)
  const liveRevisions = useMemo(() => collectRevisions(editor.state.doc), [editor.state.doc])
  const revisions = providedRevisions ?? liveRevisions
  const [showInsDel, setShowInsDel] = useState(true)
  const [showFormat, setShowFormat] = useState(true)
  const [hiddenAuthors, setHiddenAuthors] = useState<string[]>([])
  const authors = useMemo(() => [...new Set(revisions.map((r) => r.author))], [revisions])
  const inkFor = (author: string): string => {
    const i = authors.indexOf(author)
    return i <= 0 ? 'var(--docs-paper-rev-ink)' : `var(--docs-paper-rev-ink-${i % 8})`
  }
  const shown = revisions.filter(
    (r) =>
      !hiddenAuthors.includes(r.author) &&
      (FORMAT_KINDS.has(r.kind) ? showFormat : showInsDel),
  )
  const count = (kinds: Set<string>) => revisions.filter((r) => kinds.has(r.kind)).length

  const handle = (mode: 'accept' | 'reject', rev: RevisionRange): void => {
    const story = (rev as RevisionRange & { story?: { text: string } }).story
    if (story) {
      onStoryAction?.(mode, rev as RevisionRange & { story: { text: string } })
      listRef.current?.focus()
      return
    }
    selectRevision(editor, rev)
    if (mode === 'accept') acceptCurrentRevision(editor)
    else rejectCurrentRevision(editor)
    listRef.current?.focus()
  }

  /** 批量处理当前显示（或某个作者）的修订：每轮重新取末尾一条，位置不会失效。 */
  const applySelection = (mode: 'accept' | 'reject'): void => {
    const { from, to } = editor.state.selection
    if (from === to) return
    const targets = collectRevisions(editor.state.doc)
      .filter((r) => r.from < to && r.to > from)
      .reverse()
    for (const rev of targets) {
      selectRevision(editor, rev)
      if (mode === 'accept') acceptCurrentRevision(editor)
      else rejectCurrentRevision(editor)
    }
    listRef.current?.focus()
  }

  const applyAll = (mode: 'accept' | 'reject', author?: string): void => {
    for (let guard = 0; guard < 2000; guard += 1) {
      const current = collectRevisions(editor.state.doc)
        .filter(
          (r) =>
            !hiddenAuthors.includes(r.author) &&
            (FORMAT_KINDS.has(r.kind) ? showFormat : showInsDel) &&
            (!author || r.author === author),
        )
      const rev = current[current.length - 1]
      if (!rev) break
      selectRevision(editor, rev)
      if (mode === 'accept') acceptCurrentRevision(editor)
      else rejectCurrentRevision(editor)
    }
    onStoryBulk?.(mode, author)
    listRef.current?.focus()
  }

  return (
    <aside className="comments-pane review-pane">
      <div className="comments-pane-head">
        <span className="comments-pane-title">
          {t('appReviewPaneTitle')}
          <span className="review-pane-count">{revisions.length}</span>
        </span>
        <button
          className="comments-pane-close"
          aria-label={t('appClose')}
          data-tip={t('appClose')}
          onClick={onClose}
        >
          ✕
        </button>
      </div>
      <div className="review-pane-meta">
        <dl className="review-pane-summary">
          <div><dt>{t('appReviewSumInsertions')}:</dt><dd>{count(INS)}</dd></div>
          <div><dt>{t('appReviewSumDeletions')}:</dt><dd>{count(DEL)}</dd></div>
          <div><dt>{t('appReviewSumFormatting')}:</dt><dd>{count(FMT)}</dd></div>
        </dl>
      </div>
      <div className="review-pane-filters">
        <label>
          <input type="checkbox" checked={showInsDel} onChange={(e) => setShowInsDel(e.target.checked)} />
          {t('ribbonTcInsertions')} / {t('ribbonTcDeletions')}
        </label>
        <label>
          <input type="checkbox" checked={showFormat} onChange={(e) => setShowFormat(e.target.checked)} />
          {t('editorRevFormatted')}
        </label>
        <div className="review-pane-bulk">
          <button type="button" onClick={() => applyAll('accept')}>{t('appRevAccept')} · {t('ribbonRevDisplayAll')}</button>
          <button type="button" onClick={() => applyAll('reject')}>{t('appRevReject')} · {t('ribbonRevDisplayAll')}</button>
          <button type="button" onClick={() => applySelection('accept')}>{t('appRevAccept')} · {t('appPrintRangeSelection')}</button>
          <button type="button" onClick={() => applySelection('reject')}>{t('appRevReject')} · {t('appPrintRangeSelection')}</button>
        </div>
        {authors.length > 0 && (
          <div className="review-pane-authors">
            {authors.map((author) => (
              <span key={author} className="review-pane-author">
                <span className="review-author-dot" style={{ background: inkFor(author) }} />
                <label>
                  <input
                    type="checkbox"
                    checked={!hiddenAuthors.includes(author)}
                    onChange={(e) =>
                      setHiddenAuthors((prev) =>
                        e.target.checked ? prev.filter((a) => a !== author) : [...prev, author],
                      )
                    }
                  />
                  {author || t('editorUnknownAuthor')}
                </label>
                <button type="button" onClick={() => applyAll('accept', author)}>{t('appRevAccept')}</button>
                <button type="button" onClick={() => applyAll('reject', author)}>{t('appRevReject')}</button>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="comments-pane-list review-pane-list" ref={listRef} tabIndex={-1}>
        {shown.length === 0 && <div className="comments-empty">{t('appReviewPaneEmpty')}</div>}
        {shown.map((rev, index) => (
          <div
            key={`${rev.from}-${rev.to}-${rev.kind}-${rev.author}`}
            className="review-row"
            role="button"
            tabIndex={0}
            onClick={() => {
              const story = (rev as RevisionRange & { story?: { kind: string; id: string } }).story
              if (story) onStoryLocate?.(rev as RevisionRange & { story: { kind: string; id: string } })
              else selectRevision(editor, rev)
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              const story = (rev as RevisionRange & { story?: { kind: string; id: string } }).story
              if (story) onStoryLocate?.(rev as RevisionRange & { story: { kind: string; id: string } })
              else selectRevision(editor, rev)
            }}
          >
            <div className="review-row-head">
              <span className="review-author-dot" style={{ background: inkFor(rev.author) }} />
              <span className={`review-kind review-kind-${rev.kind}`}>
                {t(KIND_LABEL[rev.kind], { author: rev.author || t('editorUnknownAuthor') })}
                {(rev as RevisionRange & { story?: { kind: string } }).story?.kind
                  ? ` · ${
                      {
                        footnote: t('appRevLocFootnote'),
                        endnote: t('appRevLocEndnote'),
                        header: t('appRevLocHeader'),
                        footer: t('appRevLocFooter'),
                        textbox: t('appRevLocTextbox'),
                      }[(rev as RevisionRange & { story: { kind: keyof typeof t } }).story.kind] ?? ''
                    }`
                  : ''}
              </span>
              {rev.date && <span className="review-row-date">{rev.date}</span>}
            </div>
            <div className="review-row-text">{snippet(editor, rev)}</div>
            <div className="review-row-actions">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  handle('accept', rev)
                }}
              >
                {t('appRevAccept')}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  handle('reject', rev)
                }}
              >
                {t('appRevReject')}
              </button>
              <span className="review-row-index">{index + 1}</span>
            </div>
          </div>
        ))}
      </div>
    </aside>
  )
}
