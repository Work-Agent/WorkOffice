import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import type { AutoTextEntry } from '../auto-text'
import { useModalKeys } from './modal-keys'

/**
 * Word's 插入 ▸ 自动图文集: 「新建」把选区存成命名条目，「插入」列出已存条目
 * （可插入或删除）。条目存储见 `../auto-text.ts`。
 */
export function AutoTextDialog({
  mode,
  suggestedName,
  entries,
  onSave,
  onInsert,
  onDelete,
  onClose,
}: {
  mode: 'new' | 'insert'
  /** 选区开头：新条目的默认名字 */
  suggestedName: string
  entries: AutoTextEntry[]
  onSave: (name: string) => void
  onInsert: (entry: AutoTextEntry) => void
  onDelete: (name: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [name, setName] = useState(suggestedName)
  // 按列表位置选：不同文档可能有同名条目
  const [picked, setPicked] = useState(0)
  const entry = entries[picked] ?? entries[0]
  // 本机条目与文档自带的（glossary）“自动图文集”分开列出
  const localEntries = entries.filter((e) => e.from !== 'document')
  const docEntries = entries.filter((e) => e.from === 'document')
  const ready = mode === 'new' ? name.trim() !== '' : entry !== undefined

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="modal gs-form auto-text-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!ready) return
          onClose()
          if (mode === 'new') onSave(name.trim())
          else if (entry) onInsert(entry)
        }}
      >
        <h2>{t(mode === 'new' ? 'ribbonAutoTextNew' : 'ribbonAutoText')}</h2>
        {mode === 'new' ? (
          <label className="at-field">
            {t('ribbonStyleDialogName')}
            <input
              type="text"
              name="autoTextName"
              value={name}
              autoFocus
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        ) : entries.length === 0 ? (
          <p className="at-hint">{t('ribbonAutoTextEmpty')}</p>
        ) : (
          <>
            <select
              className="auto-text-list"
              size={8}
              autoFocus
              aria-label={t('ribbonAutoText')}
              value={entry ? entries.indexOf(entry) : 0}
              onChange={(e) => setPicked(Number(e.target.value))}
              onDoubleClick={(e) => e.currentTarget.form?.requestSubmit()}
            >
              {localEntries.map((item) => (
                <option key={`l-${item.name}`} value={entries.indexOf(item)}>
                  {item.name}
                </option>
              ))}
              {docEntries.length > 0 && (
                <optgroup label={t('ribbonAutoTextDocument')}>
                  {docEntries.map((item) => (
                    <option key={`d-${item.name}`} value={entries.indexOf(item)}>
                      {item.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <p className="at-hint at-preview">{entry?.text.slice(0, 160)}</p>
          </>
        )}
        <div className="modal-actions">
          {mode === 'insert' && entry && entry.from !== 'document' ? (
            <button type="button" onClick={() => onDelete(entry.name)}>
              {t('ribbonGroupDelete')}
            </button>
          ) : (
            <span />
          )}
          <button type="button" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button type="submit" className="primary" disabled={!ready}>
            {t(mode === 'new' ? 'ribbonOk' : 'ribbonInsert')}
          </button>
        </div>
      </form>
    </div>
  )
}
