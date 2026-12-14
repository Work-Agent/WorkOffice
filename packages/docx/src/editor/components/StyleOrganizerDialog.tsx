/**
 * 样式管理器（Word 的 Organizer › 样式页）
 *
 * 上游同一份对话框会通过宿主桥 `window.desktop.organizerOpen/organizerSave`
 * 打开**另一个**文档/模板并直接写回它；本插件没有这两个宿主 API（等壳工单），
 * 所以这里只做能自洽的部分：
 *   - 重命名（只对 `w:customStyle` 的样式开放，Word 同样限制）
 *   - 删除（先把用到它的文字退回默认样式，再把定义从 styles.xml 摘掉）
 *   - 从文件导入（用 `<input type=file>` 读另一个 .docx/.dotx 的样式定义，
 *     经引擎 `styleCopyUpserts` 拷进本文档；不写回源文件）
 *
 * 写回本文档的路径与样式窗格其它操作一致：都进 `pending`，保存时由引擎
 * `upsertStyleXml` 落到 word/styles.xml。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import {
  listStylesXml,
  readDocxStylesXml,
  styleCopyUpserts,
  styleRestoreUpserts,
  upsertStyleXml,
  writeDocxStyles,
  type OrganizerStyle,
  type StyleUpsert,
} from '@genoffice/docx-engine'
import { unstyleDocument } from '../editor/style-delete'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** 管理器只列段落/字符/表格样式：编号样式跟着列表定义走，不在这里改名 */
const listed = (s: OrganizerStyle): boolean => s.type !== 'numbering'

/** 样式类型的显示名（复用已有文案键，不新增） */
const TYPE_LABEL: Record<OrganizerStyle['type'], 'appParagraphStyles' | 'appCharacterStyles' | 'ribbonTable' | 'appParagraphStyles'> = {
  paragraph: 'appParagraphStyles',
  character: 'appCharacterStyles',
  table: 'ribbonTable',
  numbering: 'appParagraphStyles',
}

export function StyleOrganizerDialog({
  editor,
  docName,
  docBytes,
  pending,
  onUpsert,
  onNotice,
  onClose,
}: {
  editor: Editor | null
  docName: string
  /** 当前文档的原始字节：用来读 styles.xml（读不到时退化成只有 pending 里的定义） */
  docBytes: Uint8Array | null
  pending: Readonly<Record<string, StyleUpsert>>
  /** 与样式窗格同一条通道；返回错误文案或 null */
  onUpsert: (up: StyleUpsert) => string | null
  onNotice: (message: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  const fileRef = useRef<HTMLInputElement>(null)
  /** 当前文档的 styles.xml（已叠加 pending）：导入时当目标 */
  const [docXml, setDocXml] = useState('')
  const [other, setOther] = useState<{ name: string; xml: string; bytes: Uint8Array } | null>(null)
  const [renaming, setRenaming] = useState<{ styleId: string; text: string } | null>(null)

  useEffect(() => {
    let stale = false
    void (async () => {
      if (!docBytes) return
      const xml = await readDocxStylesXml(docBytes, Object.values(pending))
      if (!stale) setDocXml(xml)
    })()
    return () => {
      stale = true
    }
  }, [docBytes, pending])

  // 本文件的样式：引擎解析 + pending 里已删除的不再列
  const styles = useMemo(() => {
    const removed = new Set(
      Object.values(pending)
        .filter((up) => up.remove)
        .map((up) => up.styleId),
    )
    const base = docXml ? listStylesXml(docXml) : []
    return base.filter((s) => listed(s) && !removed.has(s.styleId))
  }, [docXml, pending])

  const otherStyles = useMemo(() => (other ? listStylesXml(other.xml).filter(listed) : []), [other])

  const rename = (style: OrganizerStyle) => {
    const next = renaming?.text.trim() ?? ''
    if (!next) {
      setRenaming(null)
      return
    }
    if (next === style.name) {
      setRenaming(null)
      return
    }
    if (styles.some((s) => s.styleId !== style.styleId && sameName(s.name, next))) {
      onNotice(t('appOrganizerNameTaken'))
      return
    }
    const err = onUpsert({ styleId: style.styleId, name: next })
    setRenaming(null)
    onNotice(err ?? t('appOrganizerSaved'))
  }

  const remove = (style: OrganizerStyle) => {
    if (!window.confirm(t('appStyleDeleteConfirm', { name: style.name }))) return
    // 先让用它的文字退回默认样式（一个撤销事务），再把定义摘掉
    if (editor && (style.type === 'paragraph' || style.type === 'character')) {
      unstyleDocument(editor, style.styleId, style.type)
    }
    const err = onUpsert({ styleId: style.styleId, remove: true })
    onNotice(err ?? t('appOrganizerSaved'))
  }

  const importStyle = (source: OrganizerStyle) => {
    if (!other) return
    // 同名样式在 Word 里是「覆盖」，这里同样先问一句（引擎会就地替换定义）
    if (styles.some((s) => sameName(s.name, source.name)))
      if (!window.confirm(t('appOrganizerOverwrite', { name: source.name }))) return
    // 逐个拷：每拷一个都把目标 XML 在本地叠加一次，后面那几条 upsert 才能
    // 引用到前面新造出来的 id（App 的 pending 是异步生效的，不能靠它闭环）
    let target = docXml
    let lastError: string | null = null
    for (const up of styleCopyUpserts(other.xml, source.styleId, target)) {
      lastError = onUpsert(up)
      if (lastError) break
      target = upsertStyleXml(target, up)
    }
    setDocXml(target)
    onNotice(lastError ?? t('appOrganizerSaved'))
  }

  const pickFile = async (file: File) => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const xml = await readDocxStylesXml(bytes)
      if (!xml) {
        onNotice(t('appOrganizerNoFile'))
        return
      }
      setOther({ name: file.name, xml, bytes })
    } catch {
      onNotice(t('appOrganizerNoFile'))
    }
  }

  /** 把当前文档的样式写回右侧文件；没有 File System Access 时退化为下载副本。 */
  const saveToOther = async () => {
    if (!other || !docXml) return
    if (!window.confirm(t('appOrganizerSaveConfirm', { name: other.name }))) return
    try {
      const bytes = await writeDocxStyles(other.bytes, styleRestoreUpserts(docXml))
      const picker = (
        window as unknown as {
          showSaveFilePicker?: (options: {
            suggestedName?: string
            types?: Array<{ description: string; accept: Record<string, string[]> }>
          }) => Promise<{
            createWritable(): Promise<{
              write(data: Uint8Array): Promise<void>
              close(): Promise<void>
            }>
          }>
        }
      ).showSaveFilePicker
      if (picker) {
        const handle = await picker({
          suggestedName: other.name,
          types: [
            {
              description: 'Word',
              accept: {
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
                  '.docx',
                ],
              },
            },
          ],
        })
        const writable = await handle.createWritable()
        await writable.write(bytes)
        await writable.close()
      } else {
        const url = URL.createObjectURL(
          new Blob([bytes as unknown as BlobPart], {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
        )
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = other.name
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      const xml = await readDocxStylesXml(bytes)
      setOther({ name: other.name, xml, bytes })
      onNotice(t('appOrganizerSaved', { name: other.name }))
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      onNotice(t('appOrganizerNoFile'))
    }
  }

  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal gs-form tco-dialog style-organizer-dialog">
        <h2>{t('ribbonStyleOrganizer')}</h2>
        <div className="style-organizer-cols">
          <section>
            <h3>{docName}</h3>
            <ul className="style-organizer-list">
              {styles.map((style) => (
                <li key={style.styleId} data-style-id={style.styleId}>
                  {renaming?.styleId === style.styleId ? (
                    <input
                      // eslint-disable-next-line jsx-a11y/no-autofocus
                      autoFocus
                      value={renaming.text}
                      aria-label={t('ribbonRenameTitle')}
                      onChange={(e) => setRenaming({ styleId: style.styleId, text: e.target.value })}
                      onBlur={() => rename(style)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          rename(style)
                        }
                        if (e.key === 'Escape') setRenaming(null)
                      }}
                    />
                  ) : (
                    <span className="style-organizer-name">{style.name}</span>
                  )}
                  <span className="style-organizer-type">{t(TYPE_LABEL[style.type])}</span>
                  {style.custom && (
                    <span className="style-organizer-actions">
                      <button
                        type="button"
                        onClick={() => setRenaming({ styleId: style.styleId, text: style.name })}
                      >
                        {t('ribbonRenameTitle')}
                      </button>
                      <button type="button" disabled={style.isDefault} onClick={() => remove(style)}>
                        {t('ribbonGroupDelete')}
                      </button>
                    </span>
                  )}
                </li>
              ))}
              {styles.length === 0 && <li className="styles-empty">{t('appOrganizerNoFile')}</li>}
            </ul>
          </section>
          <section>
            <h3>{other?.name ?? t('appOrganizerIn')}</h3>
            <ul className="style-organizer-list">
              {otherStyles.map((style) => (
                <li key={style.styleId} data-style-id={style.styleId}>
                  <span className="style-organizer-name">{style.name}</span>
                  <span className="style-organizer-type">{t(TYPE_LABEL[style.type])}</span>
                  <span className="style-organizer-actions">
                    <button type="button" onClick={() => importStyle(style)}>
                      {t('appCopy')}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => fileRef.current?.click()}>
              {t('appOrganizerOpenFile')}
            </button>
            {other && docXml && (
              <button type="button" onClick={() => void saveToOther()}>
                {t('ribbonSaveAs')}
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept=".docx,.dotx"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void pickFile(file)
              }}
            />
          </section>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            {t('appClose')}
          </button>
        </div>
      </div>
    </div>
  )
}
