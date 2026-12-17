import { useState } from 'react'
import { useI18n } from '../i18n/locale'
import { FormDialog } from './FormDialog'

/** 插入文件：选范围（整篇 / 某个书签）以及是否链接到文件 */
export function InsertFileRangeDialog({
  fileName,
  bookmarks,
  onAnswer,
}: {
  fileName: string
  bookmarks: string[]
  /** the range (a bookmark's name, null for the whole document) and the link; undefined to give up */
  onAnswer: (options: { range: string | null; link: boolean } | undefined) => void
}) {
  const { t } = useI18n()
  const [range, setRange] = useState('')
  const [link, setLink] = useState(false)
  return (
    <FormDialog
      title={t('ribbonInsertFileRangeTitle')}
      name="insert-file-range-dialog"
      onSubmit={() => onAnswer({ range: range === '' ? null : range, link })}
      onClose={() => onAnswer(undefined)}
    >
      <p className="insert-file-name">{fileName}</p>
      <label className="insert-file-range">
        {t('ribbonInsertFileRange')}
        <select name="range" autoFocus value={range} onChange={(e) => setRange(e.target.value)}>
          <option value="">{t('ribbonInsertFileWhole')}</option>
          {bookmarks.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="tco-check insert-file-link">
        <input
          type="checkbox"
          name="link"
          checked={link}
          onChange={(e) => setLink(e.target.checked)}
        />
        {t('ribbonInsertFileLink')}
      </label>
    </FormDialog>
  )
}
