/**
 * 键盘快捷键（Word: 文件 ▸ 选项 ▸ 自定义键盘）：列出 `shortcuts.ts` 的全部命令，
 * 可改绑窗口级命令的键位（本机存储，见 `editor/key-overrides.ts`），也可把当前
 * 文档的 Customizations 键位表（见 `editor/doc-keymaps.ts`）改绑并随文档保存。
 */
import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import { SHORTCUT_GROUPS, SHORTCUTS, shortcutKeys } from '../shortcuts'
import {
  OVERRIDABLE_IDS,
  chordFromEvent,
  chordOwner,
  defaultChord,
  displayChord,
  displayChordOf,
  isOverridable,
  keyOverrides,
  resetAllKeyOverrides,
  resetKeyOverride,
  setKeyOverride,
} from '../key-overrides'
import {
  assignDocKey,
  documentKeyEditable,
  isLiveDocKey,
  layerDocKeys,
  removeDocKey,
  resetDocKeys,
  type DocKey,
} from '../doc-keymaps'
import { useModalKeys } from './modal-keys'

export interface ShortcutsDialogProps {
  onClose: () => void
  /** the open document's name; null disables the document target */
  documentName?: string | null
  docKeys?: readonly DocKey[]
  /** false when the Customizations part cannot be rewritten */
  documentEditable?: boolean
  onDocKeysChange?: (next: DocKey[]) => void
}

export function ShortcutsDialog({
  onClose,
  documentName = null,
  docKeys = [],
  documentEditable = true,
  onDocKeysChange,
}: ShortcutsDialogProps) {
  const { t } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const [query, setQuery] = useState('')
  const [capturingId, setCapturingId] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [saveIn, setSaveIn] = useState<'machine' | 'document'>('machine')
  const [, bump] = useState(0)
  const refresh = () => bump((n) => n + 1)

  const canUseDoc = !!documentName && documentEditable && !!onDocKeysChange
  const inDocument = saveIn === 'document' && canUseDoc
  const machineOverrides = keyOverrides()
  // each target shows the keys as its own changes leave them: the document's sit over the machine's
  const overrides = inDocument ? layerDocKeys(machineOverrides, docKeys) : machineOverrides

  const labelOf = (id: string) => {
    const def = SHORTCUTS.find((d) => d.id === id)
    return def ? t(def.labelKey) + (def.labelSuffix ?? '') : id
  }

  const maskedDefault = (id: string) => {
    if (!inDocument) return false
    const def = defaultChord(id)
    return !!def && docKeys.some((k) => k.entry.mask && k.chord === def)
  }
  const currentChord = (id: string) => {
    if (overrides[id]) return overrides[id]
    if (maskedDefault(id)) return null
    return defaultChord(id)
  }
  const shownKeys = (id: string) => {
    if (inDocument) {
      const bound = overrides[id]
      if (bound && bound !== defaultChord(id)) return displayChord(bound)
      if (maskedDefault(id)) return t('appCkUnassigned')
      return displayChordOf(SHORTCUTS.find((d) => d.id === id)!)
    }
    return displayChordOf(SHORTCUTS.find((d) => d.id === id)!)
  }

  const needle = query.trim().toLowerCase()
  const rows = SHORTCUTS.map((def) => ({
    id: def.id,
    group: def.group,
    label: t(def.labelKey) + (def.labelSuffix ?? ''),
    keys: shownKeys(def.id),
  })).filter(
    (row) =>
      !needle ||
      row.label.toLowerCase().includes(needle) ||
      row.keys.toLowerCase().includes(needle),
  )
  const changed = inDocument
    ? docKeys.some(isLiveDocKey)
    : Object.keys(machineOverrides).length > 0

  const captureKey = (id: string, e: React.KeyboardEvent<HTMLInputElement>) => {
    const native = e.nativeEvent
    if (native.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setCapturingId(null)
      setMessage('')
      return
    }
    // Backspace/Delete 单独按 = 清除这条改绑（回到默认/在文档里屏蔽）
    if (
      !native.ctrlKey &&
      !native.metaKey &&
      !native.altKey &&
      (native.key === 'Backspace' || native.key === 'Delete')
    ) {
      e.preventDefault()
      if (inDocument) {
        const current = currentChord(id)
        if (!current) {
          setCapturingId(null)
          setMessage('')
          return
        }
        const next = removeDocKey(machineOverrides, docKeys, id, current)
        if (!next) {
          setMessage(t('appCkNotInDocument'))
          return
        }
        onDocKeysChange?.(next)
      } else resetKeyOverride(id)
      setCapturingId(null)
      setMessage('')
      refresh()
      return
    }
    const chord = chordFromEvent(native)
    if (!chord) return
    e.preventDefault()
    e.stopPropagation()
    const hasMod = native.ctrlKey || native.metaKey || native.altKey
    if (!hasMod && !/^F\d+$/.test(chord)) {
      setMessage(t('appScNeedModifier'))
      return
    }
    const owner = chordOwner(chord, id, overrides)
    if (owner) {
      setMessage(t('appScConflict', { name: labelOf(owner) }))
      return
    }
    if (inDocument) {
      if (!documentKeyEditable(id)) {
        setMessage(t('appCkNotInDocument'))
        return
      }
      const next = assignDocKey(machineOverrides, docKeys, id, chord)
      if (!next) {
        setMessage(t('appCkNotInDocument'))
        return
      }
      onDocKeysChange?.(next)
    } else setKeyOverride(id, chord)
    setCapturingId(null)
    setMessage('')
    refresh()
  }

  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal modal-shortcuts" role="dialog" aria-label={t('appScTitle')}>
        <h2>{canUseDoc ? t('appCkTitle') : t('appScTitle')}</h2>
        {canUseDoc && (
          <label className="sc-save-in">
            {t('appCkSaveIn')}
            <select
              value={saveIn}
              onChange={(e) => {
                setSaveIn(e.target.value === 'document' ? 'document' : 'machine')
                setCapturingId(null)
                setMessage('')
              }}
            >
              <option value="machine">{t('appCkThisComputer')}</option>
              <option value="document">{documentName}</option>
            </select>
          </label>
        )}
        <input
          type="search"
          className="sc-filter"
          placeholder={t('appScFilter')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {message && <p className="sc-message">{message}</p>}
        <div className="sc-list">
          {SHORTCUT_GROUPS.map((group) => {
            const groupRows = rows.filter((row) => row.group === group.id)
            if (groupRows.length === 0) return null
            return (
              <section key={group.id} className="sc-group">
                <h3>{t(group.labelKey)}</h3>
                {groupRows.map((row) => {
                  const editable = inDocument
                    ? canUseDoc && isOverridable(row.id) && documentKeyEditable(row.id)
                    : isOverridable(row.id)
                  const isCustom = inDocument
                    ? overrides[row.id] !== undefined || maskedDefault(row.id)
                    : machineOverrides[row.id] !== undefined
                  const docBlocked = inDocument && isOverridable(row.id) && !documentKeyEditable(row.id)
                  return (
                    <div key={row.id} className="sc-row">
                      <span className="sc-label">{row.label}</span>
                      {capturingId === row.id ? (
                        <input
                          className="sc-capture"
                          autoFocus
                          readOnly
                          placeholder={t('appScPressKey')}
                          value=""
                          onKeyDown={(e) => captureKey(row.id, e)}
                        />
                      ) : (
                        <kbd
                          className={isCustom ? 'sc-keys sc-keys-custom' : 'sc-keys'}
                          title={
                            docBlocked
                              ? t('appCkNotInDocument')
                              : editable
                                ? t('appScPressKey')
                                : shortcutKeys(SHORTCUTS.find((d) => d.id === row.id)!)
                          }
                          onClick={
                            editable
                              ? () => {
                                  setCapturingId(row.id)
                                  setMessage('')
                                }
                              : undefined
                          }
                          role={editable ? 'button' : undefined}
                        >
                          {row.keys}
                        </kbd>
                      )}
                    </div>
                  )
                })}
              </section>
            )
          })}
          {rows.length === 0 && <p className="sc-empty">{t('appScNone')}</p>}
        </div>
        <div className="modal-actions">
          {changed && (
            <button
              className="btn-ghost"
              onClick={() => {
                if (inDocument) onDocKeysChange?.(resetDocKeys(docKeys))
                else resetAllKeyOverrides()
                setMessage('')
                refresh()
              }}
            >
              {t('appCkResetAll')}
            </button>
          )}
          <button className="btn-primary" onClick={onClose}>
            {t('appClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
