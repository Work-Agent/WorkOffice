// ─── 手动双面：翻面提示 ──────────────────────────────────────────────
//
// 打印机不能自动翻面时，先打奇数页，再提示翻面打偶数页。
// 与上游 ManualDuplexDialog 的行为一致（当前 pin 已有同名组件，但依赖
// main 侧打印队列；本地只保留「继续 / 完成」两件事，重绘用 SVG）。
//
// 翻面方向按普通纸（长边翻转 = 像翻书页）说明；小册子/海报不在本地范围。

import { useEffect, useRef } from 'react'

function TurnPicture() {
  return (
    <svg
      className="pdf-duplex-picture"
      width="200"
      height="96"
      viewBox="0 0 200 96"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <rect x="24" y="18" width="64" height="60" rx="3" />
      <text x="56" y="54" textAnchor="middle" fontSize="18" stroke="none" fill="currentColor">
        1
      </text>
      <rect x="108" y="18" width="64" height="60" rx="3" strokeDasharray="4 3" />
      <text x="140" y="54" textAnchor="middle" fontSize="18" stroke="none" fill="currentColor">
        2
      </text>
      <path d="M70 12 C 88 0, 108 0, 126 12" />
      <path d="M120 6 L126 12 L118 14" />
    </svg>
  )
}

export function ManualDuplexDialog({
  sheets,
  t,
  onContinue,
  onCancel,
}: {
  /** 这一轮要打印的偶数页数量（0 = 没有背面可打） */
  sheets: number
  t: (key: string, vars?: Record<string, string | number>) => string
  onContinue: () => void
  onCancel: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  return (
    <dialog
      ref={dialog}
      className="pdf-duplex-dialog"
      aria-labelledby="pdf-duplex-title"
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
    >
      <h2 id="pdf-duplex-title">{t('printManualTitle')}</h2>
      <p className="pdf-modal-hint">{t('printManualDone')}</p>
      <TurnPicture />
      <ol className="pdf-duplex-steps">
        <li>{t('printManualStep1')}</li>
        <li>{t('printManualStepBook')}</li>
        <li>{t('printManualStep3')}</li>
      </ol>
      <p className="pdf-print-note">{t('printSummary', { pages: sheets, sheets })}</p>
      <div className="pdf-modal-actions">
        <button className="pdf-btn pdf-btn-text" type="button" onClick={onCancel}>
          {t('printManualFinish')}
        </button>
        <button className="pdf-btn pdf-btn-text is-active" type="button" onClick={onContinue}>
          {t('printManualContinue')}
        </button>
      </div>
    </dialog>
  )
}
