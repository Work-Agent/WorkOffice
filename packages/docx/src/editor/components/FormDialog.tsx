import type { ReactNode } from 'react'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

/** 上游 MenuDialogs 里那个通用表单对话框：标题 + 内容 + 取消/确定 */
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
