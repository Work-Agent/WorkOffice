/** 链接与域（插入 ▸ 链接与域…）：列出文档里的链接域与超链接，可断开链接或标记待更新。 */
import { useMemo, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Block } from '@genoffice/docx-engine'
import { useI18n } from '../i18n/locale'
import {
  breakDocLinks,
  changeDocLinkSource,
  collectDocLinks,
  markDocLinksDirty,
  type DocLink,
} from '../link-fields'
import { PromptModal } from './PromptModal'
import { useModalKeys } from './modal-keys'

const KIND_KEY = {
  document: 'ribbonDocTitle',
  picture: 'ribbonPicture',
  object: 'ribbonLinksTypeObject',
  hyperlink: 'ribbonLink',
} as const

export function LinksDialog({
  editor,
  blocks,
  onClose,
}: {
  editor: Editor
  blocks: Block[]
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const [epoch, setEpoch] = useState(0)
  const [changeTarget, setChangeTarget] = useState<DocLink | null>(null)
  const links = useMemo(() => collectDocLinks(editor, blocks), [editor, blocks, epoch])

  const breakAll = (): void => {
    breakDocLinks(editor, blocks, links)
    setEpoch((n) => n + 1)
  }
  const updateAll = (): void => {
    markDocLinksDirty(editor, blocks, links)
    setEpoch((n) => n + 1)
  }
  const breakOne = (link: DocLink): void => {
    breakDocLinks(editor, blocks, [link])
    setEpoch((n) => n + 1)
  }

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal gs-form links-dialog" role="dialog" aria-label={t('ribbonLinksTitle')}>
        <h2>{t('ribbonLinksTitle')}</h2>
        {links.length === 0 ? (
          <p className="fld-hint">{t('ribbonLinksNotHere')}</p>
        ) : (
          <table className="links-table">
            <thead>
              <tr>
                <th>{t('ribbonLinksType')}</th>
                <th>{t('ribbonLinksSource')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {links.map((link, i) => (
                <tr key={`${link.pos}-${i}`}>
                  <td>{t(KIND_KEY[link.kind])}</td>
                  <td className="links-source" title={link.source}>
                    {link.source || link.instr}
                    {link.locked && <span className="links-locked"> · {t('ribbonLinksLocked')}</span>}
                  </td>
                  <td className="links-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setChangeTarget(link)}
                    >
                      {t('ribbonLinksChangeSource')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => breakOne(link)}
                    >
                      {t('ribbonLinksBreak')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="modal-actions">
          <button type="button" className="btn-ghost" disabled={links.length === 0} onClick={breakAll}>
            {t('ribbonLinksBreak')}
          </button>
          <button type="button" className="btn-ghost" disabled={links.length === 0} onClick={updateAll}>
            {t('ribbonLinksUpdateNow')}
          </button>
          <button type="button" className="btn-primary" onClick={onClose}>
            {t('ribbonClose')}
          </button>
        </div>
      </div>
      {changeTarget && (
        <PromptModal
          title={t('ribbonLinksChangeSource')}
          placeholder={t('ribbonLinksSource')}
          initial={changeTarget.source}
          onSubmit={(value) => {
            if (changeDocLinkSource(editor, blocks, changeTarget, value)) setEpoch((n) => n + 1)
            setChangeTarget(null)
          }}
          onClose={() => setChangeTarget(null)}
        />
      )}
    </div>
  )
}
