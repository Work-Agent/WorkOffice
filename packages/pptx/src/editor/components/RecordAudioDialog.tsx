import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/locale'
import { blobToWavBase64, clockLabel, startMicrophoneRecording } from '../record-audio'
import type { NarrationRecorder } from '../narration/recorder'
import { useModalDialog } from './modal-dialog'

type Phase = 'idle' | 'recording' | 'busy' | 'recorded' | 'denied' | 'failed'

/**
 * Insert ▸ Media ▸ 录制音频…: record from the microphone, listen back, insert as an
 * audio object. The recording is re-encoded to PCM WAV (`record-audio.ts`) so the
 * file plays in PowerPoint as well as in this viewer.
 */
export function RecordAudioDialog({
  onInsert,
  onClose,
}: {
  onInsert: (name: string, wavBase64: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState(() => t('ribbonRecordedSound'))
  const [phase, setPhase] = useState<Phase>('idle')
  const [elapsed, setElapsed] = useState(0)
  const recorderRef = useRef<NarrationRecorder | null>(null)
  const takeRef = useRef<string | null>(null)
  const playerRef = useRef<HTMLAudioElement | null>(null)

  const stopPlayback = (): void => {
    const player = playerRef.current
    if (!player) return
    player.pause()
    URL.revokeObjectURL(player.src)
    playerRef.current = null
  }
  const release = (): void => {
    void recorderRef.current?.stop().catch(() => {})
    recorderRef.current = null
    stopPlayback()
  }
  useEffect(() => release, [])
  const close = (): void => {
    release()
    onClose()
  }
  const { titleId, dialogProps } = useModalDialog(close)

  useEffect(() => {
    if (phase !== 'recording') return
    const timer = window.setInterval(() => setElapsed(recorderRef.current?.elapsedMs() ?? 0), 200)
    return () => window.clearInterval(timer)
  }, [phase])

  const record = async (): Promise<void> => {
    stopPlayback()
    takeRef.current = null
    setElapsed(0)
    setPhase('busy')
    if (!(await window.slidesApi.microphoneAccess())) {
      setPhase('denied')
      return
    }
    try {
      recorderRef.current = await startMicrophoneRecording()
      setPhase('recording')
    } catch {
      setPhase('failed')
    }
  }

  const stop = async (): Promise<void> => {
    const recorder = recorderRef.current
    if (!recorder) return
    recorderRef.current = null
    setPhase('busy')
    try {
      const { audio, endMs } = await recorder.stop()
      setElapsed(endMs)
      if (audio.size === 0) {
        setPhase('failed')
        return
      }
      takeRef.current = (await blobToWavBase64(audio)).base64
      setPhase('recorded')
    } catch {
      setPhase('failed')
    }
  }

  const play = (): void => {
    stopPlayback()
    if (!takeRef.current) return
    playerRef.current = new Audio(`data:audio/wav;base64,${takeRef.current}`)
    void playerRef.current.play().catch(() => {})
  }

  return (
    <div className="modal-backdrop" onClick={close}>
      <div className="modal record-audio" {...dialogProps} onClick={(e) => e.stopPropagation()}>
        <h2 id={titleId}>{t('ribbonRecordAudioTitle')}</h2>
        <label className="record-name">
          {t('ribbonRecordAudioName')}
          <input
            type="text"
            name="recordName"
            value={name}
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className={`record-clock${phase === 'recording' ? ' on' : ''}`}>
          {clockLabel(elapsed)}
        </div>
        {phase === 'denied' && <p className="record-hint error">{t('ribbonRecordAudioDenied')}</p>}
        {phase === 'failed' && <p className="record-hint error">{t('ribbonRecordAudioFailed')}</p>}
        <div className="modal-actions">
          <button onClick={close}>{t('ribbonCancel')}</button>
          {phase === 'recording' ? (
            <button className="primary" onClick={() => void stop()}>
              {t('ribbonAnimMediaStop')}
            </button>
          ) : phase === 'recorded' ? (
            <>
              <button onClick={play}>{t('ribbonAnimMediaPlay')}</button>
              <button
                className="primary"
                disabled={!takeRef.current || name.trim() === ''}
                onClick={() => {
                  if (!takeRef.current) return
                  onInsert(name.trim(), takeRef.current)
                  close()
                }}
              >
                {t('ribbonInsert')}
              </button>
            </>
          ) : (
            <button
              className="primary"
              disabled={phase === 'busy'}
              onClick={() => void record()}
            >
              {t('ribbonRecordAudio').replace(/[…\.]+$/, '')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
