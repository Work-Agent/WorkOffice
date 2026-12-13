/**
 * 插入 ▸ 音频 ▸ 录制音频：用麦克风录一段，转成 WAV 后作为音频对象插进当前页。
 *
 * 录音器复用旁白那套（`narration/recorder.ts`），编码复用 `narration/wav.ts`：
 * MediaRecorder 给的是 webm/ogg，PowerPoint 不保证能放，所以解码后写成 PCM WAV
 * （与上游 `takeAsWav` 同一思路，本地已有 `encodeWav`，不再引新依赖）。
 */
import { NarrationRecorder } from './narration/recorder'
import { encodeWav } from './narration/wav'

export interface RecordedAudio {
  /** WAV 字节的 base64（addMediaBytes 的 bytes 入口） */
  base64: string
  /** 录制时长（毫秒） */
  durationMs: number
}

const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

/** 录音 Blob（webm/ogg/wav）→ 单声道 PCM WAV 的 base64 */
export async function blobToWavBase64(blob: Blob): Promise<RecordedAudio> {
  const bytes = await blob.arrayBuffer()
  const Ctx =
    (globalThis as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) throw new Error('AudioContext unavailable')
  const ctx = new Ctx()
  try {
    const decoded = await ctx.decodeAudioData(bytes.slice(0))
    // 旁白与音频对象都按单声道播放：混成一条，体积也小
    const channels = decoded.numberOfChannels
    const frames = decoded.length
    const mono = new Float32Array(frames)
    for (let ch = 0; ch < channels; ch++) {
      const data = decoded.getChannelData(ch)
      for (let i = 0; i < frames; i++) mono[i] += data[i] / channels
    }
    const wav = encodeWav(mono, decoded.sampleRate)
    return {
      base64: bytesToBase64(wav),
      durationMs: Math.round((frames / decoded.sampleRate) * 1000),
    }
  } finally {
    void ctx.close()
  }
}

/** 开始录音；调用方负责在停止时 `stop()` 并释放 */
export async function startMicrophoneRecording(): Promise<NarrationRecorder> {
  return NarrationRecorder.start()
}

export interface RecorderClock {
  elapsedMs: () => number
}

/** 「0:07」式计时（对话框里用） */
export function clockLabel(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
