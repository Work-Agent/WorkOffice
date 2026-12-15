/**
 * 键盘快捷键（Word: 文件 ▸ 选项 ▸ 自定义键盘）：列出 `shortcuts.ts` 的全部命令，
 * 可改绑窗口级命令的键位（本机存储，见 `editor/key-overrides.ts`）。
 */
import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import { SHORTCUT_GROUPS, SHORTCUTS, shortcutKeys } from '../shortcuts'
import {
  OVERRIDABLE_IDS,
  chordFromEvent,
  chordOwner,
  displayChordOf,
  isOverridable,
  keyOverrides,
  resetAllKeyOverrides,
  resetKeyOverride,
  setKeyOverride,
} from '../key-overrides'
import { useModalKeys } from './modal-keys'

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const modalKeys = useModalKeys(onClose)
  const [query, setQuery] = useState('')
  const [capturingId, setCapturingId] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [, bump] = useState(0)
  const refresh = () => bump((n) => n + 1)

  const labelOf = (id: string) => {
    const def = SHORTCUTS.find((d) => d.id === id)
    return def ? t(def.labelKey) + (def.labelSuffix ?? '') : id
  }

  const needle = query.trim().toLowerCase()
  const rows = SHORTCUTS.map((def) => ({
    id: def.id,
    group: def.group,
    label: t(def.labelKey) + (def.labelSuffix ?? ''),
    keys: displayChordOf(def),
  })).filter(
    (row) =>
      !needle ||
      row.label.toLowerCase().includes(needle) ||
      row.keys.toLowerCase().includes(needle),
  )
  const overrides = keyOverrides()
  const changed = Object.keys(overrides).length > 0

  const captureKey = (id: string, e: React.KeyboardEvent<HTMLInputElement>) => {
    const native = e.nativeEvent
    if (native.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setCapturingId(null)
      setMessage('')
      return
    }
    // Backspace/Delete 单独按 = 清除这条改绑（回到默认）
    if (
      !native.ctrlKey &&
      !native.metaKey &&
      !native.altKey &&
      (native.key === 'Backspace' || native.key === 'Delete')
    ) {
      e.preventDefault()
      resetKeyOverride(id)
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
    const owner = chordOwner(chord, id)
    if (owner) {
      setMessage(t('appScConflict', { name: labelOf(owner) }))
      return
    }
    setKeyOverride(id, chord)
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
        <h2>{t('appScTitle')}</h2>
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
                  const editable = isOverridable(row.id)
                  const isCustom = overrides[row.id] !== undefined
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
                            editable
                              ? t('appScPressKey')
                              : shortcutKeys(SHORTCUTS.find((d) => d.id === row.id)!)
                          }
                          onClick={editable ? () => {
                            setCapturingId(row.id)
                            setMessage('')
                          } : undefined}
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
                resetAllKeyOverrides()
                refresh()
              }}
            >
              {t('appScResetAll')}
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
