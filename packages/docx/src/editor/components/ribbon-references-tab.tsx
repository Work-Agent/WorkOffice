import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import type { ZoteroCommand } from '../../shared/ipc'
import {
  formatSeqNumber,
  generateIndexFieldXml,
  SEQ_NUMBER_FORMATS,
  type Block,
  type SeqNumberFormat,
} from '@genoffice/docx-engine'
import {
  AUTO_CAPTION_KINDS,
  CHAPTER_SEPARATOR_OPTIONS,
  addCaptionLabel,
  allCaptionLabels,
  autoCaptionRules,
  captionDisplayText,
  captionInsertSpec,
  customCaptionLabels,
  deleteCaptionLabel,
  labelNumberingOf,
  nextCaptionNumber,
  saveAutoCaptionRules,
  type AutoCaptionKind,
  type AutoCaptionRule,
  type AutoCaptionRules,
  type CaptionSpec,
} from '../caption'
import { captionLabels } from '../commands/reference-commands'
import {
  numberingContextOf,
  unreliableSeqLabelsOf,
} from '../editor/field-results'
import { bibliographyLine, citationText, type BibliographySource } from '../bibliography'
import { Dropdown } from '@genoffice/ui'
import { PromptModal } from './PromptModal'
import { MarkTocEntryDialog } from './MarkTocEntryDialog'
import { markTocEntry } from '../editor/index-entry'
import {
  collectTocEntriesWithPages,
  tocFieldNodes,
  updateTocField,
  xmlOfNode,
} from '../editor/toc-update'
import { t, useI18n, type StringKey } from '../i18n/locale'
import {
  IconBook,
  IconCaption,
  IconCaret,
  IconCitation,
  IconCitationsPane,
  IconNextFootnote,
  IconShowNotes,
  IconEndnote,
  IconFootnote,
  IconGear,
  IconIndex,
  IconRefresh,
  IconSearch,
  IconToc,
} from './icons'

/** icon size for the big icon-over-label ribbon buttons (slides ribbon parity) */
import { BIG, TabProps, toggleDropdown } from './ribbon-tabs'

const CAPTION_LABEL_KEYS = [
  'ribbonCaptionFigure',
  'ribbonCaptionTable',
  'ribbonCaptionEquation',
] as const

/** 题注对话框：标签（含自定义/文档已有）+ 编号格式 + 章节号 + 位置 + 自动插入题注 */
function CaptionModal({
  editor,
  blocks,
  onClose,
}: {
  editor: Editor
  blocks: Block[]
  onClose: () => void
}) {
  const { t } = useI18n()
  const used = captionLabels(editor, blocks)
  const [labels, setLabels] = useState<string[]>(() => allCaptionLabels(used))
  const [label, setLabel] = useState<string>(() => labels[0] ?? t('ribbonCaptionFigure'))
  const [text, setText] = useState('')
  const [format, setFormat] = useState<SeqNumberFormat>('ARABIC')
  const [excludeLabel, setExcludeLabel] = useState(false)
  const [chapterOn, setChapterOn] = useState(false)
  const [chapterLevel, setChapterLevel] = useState(1)
  const [chapterSep, setChapterSep] = useState('hyphen')
  const [position, setPosition] = useState<'above' | 'below'>('below')
  const [newLabel, setNewLabel] = useState<string | null>(null)
  const [autoOpen, setAutoOpen] = useState(false)
  const [rules, setRules] = useState<AutoCaptionRules>(() => autoCaptionRules())

  const spec: CaptionSpec = {
    label,
    text,
    format,
    excludeLabel,
    chapter: chapterOn ? { style: chapterLevel, sep: chapterSep } : null,
  }
  const number = nextCaptionNumber(editor, blocks, label)

  const pickLabel = (next: string): void => {
    setLabel(next)
    // 同标签的题注编号方式一致：沿用现有题注的格式/章节号
    const existing = labelNumberingOf(editor, blocks, next)
    if (existing) {
      setFormat(existing.format)
      setChapterOn(!!existing.chapter)
      if (existing.chapter) {
        setChapterLevel(existing.chapter.style)
        setChapterSep(existing.chapter.sep)
      }
    }
  }

  const addLabel = (): void => {
    if (newLabel === null) return
    const next = newLabel.trim()
    if (!next) return
    addCaptionLabel(next)
    setLabels(allCaptionLabels(used))
    pickLabel(next)
    setNewLabel(null)
  }

  const removeLabel = (): void => {
    deleteCaptionLabel(label)
    const nextLabels = allCaptionLabels(used)
    setLabels(nextLabels)
    setLabel(nextLabels[0] ?? t('ribbonCaptionFigure'))
  }

  const updateRule = (kind: AutoCaptionKind, patch: Partial<AutoCaptionRule>): void => {
    setRules((current) => {
      const next: AutoCaptionRules = {
        table: { ...current.table },
        equation: { ...current.equation },
      }
      next[kind] = { ...current[kind], ...patch }
      saveAutoCaptionRules(next)
      return next
    })
  }

  const insert = (): void => {
    const dirty = unreliableSeqLabelsOf(blocks, editor.schema, numberingContextOf(editor)).has(label)
    const { xml, display } = captionInsertSpec(spec, number, dirty)
    const node = {
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        label: t('ribbonCaption'),
        genXml: xml,
        fieldDisplay: { kind: 'text', left: display },
      },
    }
    const selection = editor.state.selection
    if (selection instanceof NodeSelection) {
      const at = position === 'above' ? selection.from : selection.to
      editor.chain().focus().insertContentAt(at, node as never).run()
    } else {
      editor.chain().focus().insertContent(node as never).run()
    }
    onClose()
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal caption-dialog">
        <h2>{t('ribbonCaptionInsertTitle')}</h2>
        <label>
          {t('ribbonCaptionLabel')}
          <Dropdown
            value={label}
            ariaLabel={t('ribbonCaptionLabel')}
            options={labels.map((l) => ({ value: l, label: l }))}
            onPick={pickLabel}
          />
        </label>
        <div className="caption-label-actions">
          <button type="button" className="btn-ghost" onClick={() => setNewLabel('')}>
            {t('ribbonCaptionNewLabel')}
          </button>
          {customCaptionLabels().includes(label) && (
            <button type="button" className="btn-ghost" onClick={removeLabel}>
              {t('ribbonCaptionDeleteLabel')}
            </button>
          )}
          {newLabel !== null && (
            <span className="caption-new-label">
              <input
                value={newLabel}
                autoFocus
                onChange={(e) => setNewLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addLabel()
                  }
                }}
              />
              <button type="button" className="btn-primary" onClick={addLabel}>
                {t('ribbonOk')}
              </button>
              <button type="button" className="btn-ghost" onClick={() => setNewLabel(null)}>
                {t('ribbonCancel')}
              </button>
            </span>
          )}
        </div>
        <label>
          {t('ribbonCaption')}
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('ribbonCaptionPh', { label, n: number })}
            onKeyDown={(e) => e.key === 'Enter' && insert()}
          />
        </label>
        <div className="caption-options">
          <label>
            {t('ribbonCaptionNumberingTitle')}
            <select
              value={format}
              onChange={(e) => setFormat(e.target.value as SeqNumberFormat)}
            >
              {SEQ_NUMBER_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {formatSeqNumber(1, f)} ({formatSeqNumber(2, f)})
                </option>
              ))}
            </select>
          </label>
          <label className="tco-check">
            <input
              type="checkbox"
              checked={excludeLabel}
              onChange={(e) => setExcludeLabel(e.target.checked)}
            />
            {t('ribbonCaptionExcludeLabel')}
          </label>
          <label className="tco-check">
            <input
              type="checkbox"
              checked={chapterOn}
              onChange={(e) => setChapterOn(e.target.checked)}
            />
            {t('ribbonCaptionNoChapterHeading')}
          </label>
          {chapterOn && (
            <span className="caption-chapter">
              <select value={String(chapterLevel)} onChange={(e) => setChapterLevel(Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6].map((lvl) => (
                  <option key={lvl} value={String(lvl)}>
                    {lvl}
                  </option>
                ))}
              </select>
              <select value={chapterSep} onChange={(e) => setChapterSep(e.target.value)}>
                {CHAPTER_SEPARATOR_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </span>
          )}
          <span className="caption-position">
            {(
              [
                ['above', 'ribbonCaptionAbove'],
                ['below', 'ribbonCaptionBelow'],
              ] as Array<['above' | 'below', StringKey]>
            ).map(([value, key]) => (
              <label key={value} className="tco-check">
                <input
                  type="radio"
                  name="caption-position"
                  checked={position === value}
                  onChange={() => setPosition(value)}
                />
                {t(key)}
              </label>
            ))}
          </span>
        </div>
        <p className="caption-preview" aria-hidden="true">
          {captionDisplayText(spec, number)}
        </p>
        <button type="button" className="btn-ghost" onClick={() => setAutoOpen((v) => !v)}>
          {t('ribbonCaptionAuto')}
        </button>
        {autoOpen && (
          <div className="caption-auto">
            <h3>{t('ribbonAutoCaptionTitle')}</h3>
            <p>{t('ribbonAutoCaptionWhen')}</p>
            {AUTO_CAPTION_KINDS.map((kind) => (
              <div key={kind} className="caption-auto-row">
                <label className="tco-check">
                  <input
                    type="checkbox"
                    checked={rules[kind].on}
                    onChange={(e) => updateRule(kind, { on: e.target.checked })}
                  />
                  {t(kind === 'table' ? 'ribbonCaptionTable' : 'ribbonCaptionEquation')}
                </label>
                <label>
                  {t('ribbonAutoCaptionUseLabel')}
                  <Dropdown
                    value={rules[kind].label}
                    ariaLabel={t('ribbonAutoCaptionUseLabel')}
                    options={labels.map((l) => ({ value: l, label: l }))}
                    onPick={(v) => updateRule(kind, { label: v })}
                  />
                </label>
                <label>
                  {t('ribbonCaptionNumberingTitle')}
                  <Dropdown
                    value={rules[kind].position}
                    ariaLabel={t('ribbonCaptionNumberingTitle')}
                    options={[
                      { value: 'above', label: t('ribbonCaptionAbove') },
                      { value: 'below', label: t('ribbonCaptionBelow') },
                    ]}
                    onPick={(v) => updateRule(kind, { position: v as 'above' | 'below' })}
                  />
                </label>
              </div>
            ))}
          </div>
        )}
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button className="btn-primary" onClick={insert}>
            {t('ribbonInsert')}
          </button>
        </div>
      </div>
    </div>
  )
}

const SOURCE_TYPES: Array<{ key: string; nameKey: StringKey }> = [
  { key: 'Book', nameKey: 'ribbonSourceBook' },
  { key: 'JournalArticle', nameKey: 'ribbonSourceJournal' },
  { key: 'InternetSite', nameKey: 'ribbonSourceWebsite' },
  { key: 'Report', nameKey: 'ribbonSourceReport' },
  { key: 'Misc', nameKey: 'ribbonSourceMisc' },
]

/** Create Source dialog for the citation manager */
function SourceModal({
  sources,
  onAdd,
  onClose,
}: {
  sources: BibliographySource[]
  onAdd: (source: BibliographySource) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [type, setType] = useState('Book')
  const [author, setAuthor] = useState('')
  const [title, setTitle] = useState('')
  const [year, setYear] = useState('')
  const [publisher, setPublisher] = useState('')
  const [url, setUrl] = useState('')

  const add = () => {
    if (!title.trim()) return
    // unique tag derived from author/title initials + year
    const base = (author.trim() || title.trim()).replace(/[\s,，、]+/g, '').slice(0, 8) || 'Src'
    let tag = `${base}${year.trim()}`
    let n = 1
    while (sources.some((s) => s.tag === tag)) tag = `${base}${year.trim()}_${++n}`
    onAdd({
      tag,
      type,
      author: author.trim(),
      title: title.trim(),
      year: year.trim(),
      ...(publisher.trim() ? { publisher: publisher.trim() } : {}),
      ...(url.trim() ? { url: url.trim() } : {}),
    })
    onClose()
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <h2>{t('ribbonSourceCreateTitle')}</h2>
        <label>
          {t('ribbonSourceType')}
          <Dropdown
            value={type}
            ariaLabel={t('ribbonSourceType')}
            options={SOURCE_TYPES.map((s) => ({ value: s.key, label: t(s.nameKey) }))}
            onPick={setType}
          />
        </label>
        <label>
          {t('ribbonSourceAuthor')}
          <input
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            placeholder={t('ribbonSourceAuthorPh')}
          />
        </label>
        <label>
          {t('ribbonSourceTitle')}
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('ribbonSourceTitlePh')}
          />
        </label>
        <label>
          {t('ribbonSourceYear')}
          <input value={year} onChange={(e) => setYear(e.target.value)} placeholder="2026" />
        </label>
        <label>
          {type === 'JournalArticle'
            ? t('ribbonSourceJournalName')
            : type === 'InternetSite'
              ? t('ribbonSourceSiteName')
              : t('ribbonSourcePublisher')}
          <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
        </label>
        {type === 'InternetSite' && (
          <label>
            URL
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
          </label>
        )}
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button className="btn-primary" disabled={!title.trim()} onClick={add}>
            {t('ribbonAdd')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface ReferencesTabProps extends TabProps {
  blocks: Block[]
  onInsertNote: (kind: 'footnote' | 'endnote') => void
  /** 引用 ▸ 脚注 组 ▸ 选项…：脚注/尾注的位置与编号 */
  onNoteOptions?: () => void
  sources: BibliographySource[]
  /** footnotes/endnotes hold Zotero citation fields the bridge cannot see yet */
  zoteroNoteFields?: boolean
  /** Zotero 文库面板已打开 */
  zoteroLibraryOpen?: boolean
  /** 打开时刷新引文 */
  zoteroAutoRefresh?: boolean
  onZoteroQuickCite?: () => void
  onToggleZoteroLibrary?: () => void
  onToggleZoteroAutoRefresh?: () => void
  onAddSource: (source: BibliographySource) => void
  /** 引文侧栏开关态 */
  citationsPaneOpen?: boolean
  onToggleCitationsPane?: () => void
  /** 脚注组：跳到下一条脚注 / 打开光标处脚注/尾注编辑框 */
  onNextFootnote?: () => void
  onShowNotes?: () => void
  /** TOC page-number backfill: docHeadings in document order → real page numbers */
  headingPages?: () => number[] | null
  /** 索引和目录…：目录/图表目录/索引/引文目录的选项对话框 */
  onIndexTables?: () => void
}

export function ReferencesTab({
  editor,
  hasDoc,
  blocks,
  dropdown,
  setDropdown,
  onInsertNote,
  onNoteOptions,
  sources,
  zoteroNoteFields,
  zoteroLibraryOpen,
  zoteroAutoRefresh,
  onZoteroQuickCite,
  onToggleZoteroLibrary,
  onToggleZoteroAutoRefresh,
  onAddSource,
  citationsPaneOpen,
  onToggleCitationsPane,
  onNextFootnote,
  onShowNotes,
  headingPages,
  onIndexTables,
}: ReferencesTabProps) {
  const { t } = useI18n()
  const [captionOpen, setCaptionOpen] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [zoteroBusy, setZoteroBusy] = useState<ZoteroCommand | null>(null)

  const runZotero = async (command: ZoteroCommand) => {
    if (zoteroBusy) return
    setDropdown(() => null)
    // every command lets Zotero rebuild the bibliography from the fields it can see;
    // note citations are not among them yet, so their works would silently drop out
    if (zoteroNoteFields) {
      window.alert(t('zoteroNoteFieldsUnsupported'))
      return
    }
    setZoteroBusy(command)
    try {
      const result = await window.desktop.zoteroCommand(command)
      if (!result.ok) {
        console.error('Zotero integration failed', result.error)
        window.alert(
          t(
            result.errorCode === 'connection-refused'
              ? 'zoteroConnectionError'
              : 'zoteroOperationError',
          ),
        )
      }
    } catch (error) {
      console.error('Zotero integration failed', error)
      window.alert(t('zoteroOperationError'))
    } finally {
      setZoteroBusy(null)
    }
  }

  const insertToc = () => {
    const entries = collectTocEntriesWithPages(editor, headingPages)
    if (entries.length === 0) {
      window.alert(t('ribbonTocNoHeadings'))
      return
    }
    editor
      .chain()
      .focus()
      .insertContent(tocFieldNodes(entries) as never)
      .run()
  }

  const insertCitation = (source: BibliographySource) => {
    editor
      .chain()
      .focus()
      .insertContent({ type: 'text', text: citationText(source) } as never)
      .run()
    setDropdown(() => null)
  }

  const insertBibliography = () => {
    if (sources.length === 0) {
      window.alert(t('ribbonNoSources'))
      return
    }
    const nodes: Array<Record<string, unknown>> = [
      {
        type: 'docHeading',
        attrs: { docxIndex: null, styleId: null, aiChanged: false, level: 1 },
        content: [{ type: 'text', text: t('ribbonBibliographyHeading') }],
      },
      ...sources.map((s) => ({
        type: 'docParagraph',
        attrs: { docxIndex: null, styleId: null, aiChanged: false },
        content: [{ type: 'text', text: bibliographyLine(s) }],
      })),
    ]
    editor
      .chain()
      .focus()
      .insertContent(nodes as never)
      .run()
    setDropdown(() => null)
  }

  const [xePrompt, setXePrompt] = useState<{ initial: string; at: number } | null>(null)
  const [markTocAt, setMarkTocAt] = useState<{ text: string; at: number } | null>(null)

  const markIndexEntry = () => {
    const { from, to } = editor.state.selection
    setXePrompt({ initial: editor.state.doc.textBetween(from, to, ' ').trim(), at: to })
  }

  const submitIndexEntry = (term: string) => {
    if (!xePrompt) return
    editor
      .chain()
      .focus()
      .insertContentAt(Math.min(xePrompt.at, editor.state.doc.content.size), {
        type: 'docXeMark',
        attrs: { term },
      } as never)
      .run()
  }

  const insertIndex = () => {
    const terms: string[] = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'docXeMark') terms.push(String(node.attrs.term))
    })
    if (terms.length === 0) {
      window.alert(t('ribbonNoIndexEntries'))
      return
    }
    const unique = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b, 'zh-CN'),
    )
    const nodes = generateIndexFieldXml(unique).map((xml, i) => ({
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        label: t('ribbonIndexFieldLabel'),
        genXml: xml,
        fieldDisplay: { kind: 'tocLine', left: unique[i], right: '', level: 1 },
      },
    }))
    editor
      .chain()
      .focus()
      .insertContent(nodes as never)
      .run()
  }

  return (
    <>
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          {onZoteroQuickCite && (
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('zoteroQuickCiteTip')}
              onClick={() => onZoteroQuickCite()}
            >
              <span className="rb-big-icon">
                <IconSearch size={BIG} />
              </span>
              <span>{t('zoteroQuickCite')}</span>
            </button>
          )}
          {onToggleZoteroLibrary && (
            <button
              className={`rb-big${zoteroLibraryOpen ? ' active' : ''}`}
              aria-pressed={!!zoteroLibraryOpen}
              disabled={!hasDoc}
              data-tip={t('zoteroLibraryTip')}
              onClick={() => onToggleZoteroLibrary()}
            >
              <span className="rb-big-icon">
                <IconBook size={BIG} />
              </span>
              <span>{t('zoteroLibrary')}</span>
            </button>
          )}
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroCitationTip')}
            onClick={() => void runZotero('addEditCitation')}
          >
            <span className="rb-big-icon">
              <IconCitation size={BIG} />
            </span>
            <span>{t('zoteroCitation')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroBibliographyTip')}
            onClick={() => void runZotero('addEditBibliography')}
          >
            <span className="rb-big-icon">
              <IconBook size={BIG} />
            </span>
            <span>{t('zoteroBibliography')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroRefreshTip')}
            onClick={() => void runZotero('refresh')}
          >
            <span className="rb-big-icon">
              <IconRefresh size={BIG} />
            </span>
            <span>{t('zoteroRefresh')}</span>
          </button>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc || zoteroBusy !== null}
              data-tip={t('zoteroDocumentSettingsTip')}
              onClick={() => toggleDropdown(setDropdown, 'zotero-settings')}
            >
              <span className="rb-big-icon">
                <IconCitation size={BIG} />
                <IconCaret />
              </span>
              <span>{t('zoteroDocumentPreferences')}</span>
            </button>
            {dropdown === 'zotero-settings' && (
              <div data-rb-panel="" className="layout-menu">
                <button onClick={() => void runZotero('setDocPrefs')}>
                  {t('zoteroDocumentPreferences')}
                </button>
                <button onClick={() => void runZotero('removeCodes')}>
                  {t('zoteroRemoveCodes')}
                </button>
              </div>
            )}
          </div>
          {onToggleZoteroAutoRefresh && (
            <div className="rb-col">
              <button
                className={`rb-small${zoteroAutoRefresh ? ' active' : ''}`}
                aria-pressed={!!zoteroAutoRefresh}
                data-tip={t('zoteroAutoRefreshTip')}
                onClick={() => onToggleZoteroAutoRefresh()}
              >
                <IconRefresh size={14} />
                <span className="rb-small-label">{t('zoteroAutoRefresh')}</span>
              </button>
            </div>
          )}
        </div>
        <div className="ribbon-group-label">{t('zoteroGroup')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonTocTip')}
            onClick={insertToc}
          >
            <span className="rb-big-icon">
              <IconToc size={BIG} />
            </span>
            <span>{t('ribbonToc')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonTocUpdateTip')}
            onClick={() => updateTocField(editor, blocks, headingPages)}
          >
            <span className="rb-big-icon">
              <IconRefresh size={BIG} />
            </span>
            <span>{t('ribbonTocUpdate')}</span>
          </button>
          {onIndexTables && (
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonItTitle')}
              onClick={() => onIndexTables()}
            >
              <span className="rb-big-icon">
                <IconToc size={BIG} />
              </span>
              <span>{t('ribbonItTitle')}</span>
            </button>
          )}
        </div>
        <div className="ribbon-group-label">{t('ribbonToc')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonFootnoteTip')}
            onClick={() => onInsertNote('footnote')}
          >
            <span className="rb-big-icon">
              <IconFootnote size={BIG} />
            </span>
            <span>{t('ribbonFootnote')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonEndnoteTip')}
            onClick={() => onInsertNote('endnote')}
          >
            <span className="rb-big-icon">
              <IconEndnote size={BIG} />
            </span>
            <span>{t('ribbonEndnote')}</span>
          </button>
          {onNoteOptions && (
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonPbOptions')}
              onClick={() => onNoteOptions()}
            >
              <span className="rb-big-icon">
                <IconGear size={BIG} />
              </span>
              <span>{t('ribbonPbOptions')}</span>
            </button>
          )}
          {(onNextFootnote || onShowNotes) && (
            <div className="rb-col rb-pair">
              {onNextFootnote && (
                <button
                  className="rb-small"
                  disabled={!hasDoc}
                  data-tip={t('ribbonNextFootnote')}
                  aria-label={t('ribbonNextFootnote')}
                  onClick={onNextFootnote}
                >
                  <IconNextFootnote size={14} />
                </button>
              )}
              {onShowNotes && (
                <button
                  className="rb-small"
                  disabled={!hasDoc}
                  data-tip={t('ribbonShowNotes')}
                  aria-label={t('ribbonShowNotes')}
                  onClick={onShowNotes}
                >
                  <IconShowNotes size={14} />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupFootnotes')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonCitationTip')}
              onClick={() => toggleDropdown(setDropdown, 'citation')}
            >
              <span className="rb-big-icon">
                <IconCitation size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonCitation')}</span>
            </button>
            {dropdown === 'citation' && (
              <div data-rb-panel="" className="layout-menu">
                {sources.map((s) => (
                  <button key={s.tag} data-tip={s.title} onClick={() => insertCitation(s)}>
                    {citationText(s)} {s.title.slice(0, 12)}
                  </button>
                ))}
                <button
                  onClick={() => {
                    setSourceOpen(true)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonAddNewSource')}
                </button>
              </div>
            )}
          </div>
          {onToggleCitationsPane && (
            <button
              className={`rb-big${citationsPaneOpen ? ' active' : ''}`}
              disabled={!hasDoc}
              data-tip={t('ribbonCitationsPane')}
              onClick={onToggleCitationsPane}
            >
              <span className="rb-big-icon">
                <IconCitationsPane size={BIG} />
              </span>
              <span>{t('ribbonCitationsPane')}</span>
            </button>
          )}
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonBibliographyTip')}
            onClick={insertBibliography}
          >
            <span className="rb-big-icon">
              <IconBook size={BIG} />
            </span>
            <span>{t('ribbonBibliography')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonCaptionTip')}
            onClick={() => setCaptionOpen(true)}
          >
            <span className="rb-big-icon">
              <IconCaption size={BIG} />
            </span>
            <span>{t('ribbonCaption')}</span>
          </button>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonIndexTip')}
              onClick={() => toggleDropdown(setDropdown, 'index')}
            >
              <span className="rb-big-icon">
                <IconIndex size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonIndex')}</span>
            </button>
            {dropdown === 'index' && (
              <div data-rb-panel="" className="layout-menu">
                <button
                  onClick={() => {
                    markIndexEntry()
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonMarkEntry')}
                </button>
                <button
                  onClick={() => {
                    const { from, to, empty } = editor.state.selection
                    setMarkTocAt({
                      text: empty ? '' : editor.state.doc.textBetween(from, to, ' ').trim(),
                      at: to,
                    })
                    setDropdown(() => null)
                  }}
                >
                  {t('appScMarkTocEntry')}
                </button>
                <button
                  onClick={() => {
                    insertIndex()
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonInsertIndex')}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupCitationsIndex')}</div>
      </div>

      {captionOpen && (
        <CaptionModal editor={editor} blocks={blocks} onClose={() => setCaptionOpen(false)} />
      )}
      {sourceOpen && (
        <SourceModal sources={sources} onAdd={onAddSource} onClose={() => setSourceOpen(false)} />
      )}
      {xePrompt && (
        <PromptModal
          title={t('ribbonMarkEntryTitle')}
          placeholder={t('ribbonMarkEntryPh')}
          initial={xePrompt.initial}
          onSubmit={submitIndexEntry}
          onClose={() => setXePrompt(null)}
        />
      )}
      {markTocAt && (
        <MarkTocEntryDialog
          selected={markTocAt.text}
          onMark={(entry) => {
            const at = markTocAt.at
            setMarkTocAt(null)
            markTocEntry(editor, at, entry)
          }}
          onClose={() => setMarkTocAt(null)}
        />
      )}
    </>
  )
}

/* ================= Review ================= */
