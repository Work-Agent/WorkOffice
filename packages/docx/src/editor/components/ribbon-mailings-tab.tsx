import { IconPasteMerge } from './icons'
import { useI18n } from '../i18n/locale'

/** Mailings tab: the single entry point for the merge panel. */
export function MailingsTab({
  hasDoc,
  onOpen,
  onUpdateLabels,
}: {
  hasDoc: boolean
  onOpen: () => void
  onUpdateLabels?: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="ribbon-group">
      <div className="ribbon-group-items">
        <button
          className="rb-big"
          disabled={!hasDoc}
          data-tip={t('ribbonMailingsStartTip')}
          onClick={onOpen}
        >
          <span className="rb-big-icon">
            <IconPasteMerge size={32} />
          </span>
          <span>{t('ribbonMailingsStart')}</span>
        </button>
        {onUpdateLabels && (
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonUpdateLabels')}
            onClick={onUpdateLabels}
          >
            <span className="rb-big-icon">
              <IconPasteMerge size={32} />
            </span>
            <span>{t('ribbonUpdateLabels')}</span>
          </button>
        )}
      </div>
      <div className="ribbon-group-label">{t('ribbonMailingsStart')}</div>
    </div>
  )
}
