import type { ReactNode } from 'react'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

/**
 * 菜单里那些「一个表单」的小对话框：标题 + 字段 + 取消 / 确定。
 * 取上游 `components/MenuDialogs.tsx` 的同名导出（本地只带这一个，免得把整份
 * MenuDialogs 搬进来；需要别的对话框时再逐个取）。
 */
export function FormDialog({
  title,
  name,
  okDisabled,
  onSubmit,
  onClose,
  children,
}: {
  title: string
  name: string
  okDisabled?: boolean
  onSubmit: () => void
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const keys = useModalKeys(onClose)
  return (
    <div
      className="modal-backdrop"
      ref={keys.ref}
      onKeyDown={keys.onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className={`modal gs-form tco-dialog hlc-dialog ${name}`}
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit()
        }}
      >
        <h2>{title}</h2>
        {children}
        <div className="modal-actions">
          <span />
          <div className="tco-actions-right">
            <button type="button" onClick={onClose}>
              {t('ribbonCancel')}
            </button>
            <button type="submit" className="primary" disabled={okDisabled}>
              {t('ribbonOk')}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
