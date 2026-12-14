// ─── 图章预设（与上游 StampDialog 的语义一致，文案本地重写） ────────

import type { Rgb } from './annotations'

export interface StampPreset {
  id: string
  label: string
  text: string
  color: Rgb
  /** 是否把当天日期拼到章面第二行。 */
  withDate?: boolean
}

const RED: Rgb = [0.75, 0.1, 0.1]
const BLUE: Rgb = [0.1, 0.3, 0.65]
const GREEN: Rgb = [0.12, 0.5, 0.25]
const GRAY: Rgb = [0.42, 0.45, 0.5]

export const STAMP_PRESETS: readonly StampPreset[] = [
  { id: 'approved', label: '已批准', text: '已批准', color: GREEN, withDate: true },
  { id: 'reviewed', label: '已审阅', text: '已审阅', color: BLUE, withDate: true },
  { id: 'draft', label: '草稿', text: '草稿 / DRAFT', color: GRAY },
  { id: 'confidential', label: '机密', text: '机密 / CONFIDENTIAL', color: RED },
  { id: 'for-reference', label: '仅供参考', text: '仅供参考', color: BLUE },
  { id: 'void', label: '已作废', text: '已作废 / VOID', color: RED },
  { id: 'received', label: '已收讫', text: '已收讫', color: BLUE, withDate: true },
  { id: 'signature-required', label: '待签', text: '待签字 / SIGN HERE', color: RED },
]

export function stampPresetOf(id: string): StampPreset {
  return STAMP_PRESETS.find((preset) => preset.id === id) ?? STAMP_PRESETS[0]!
}

function dateText(at: number): string {
  const date = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 图章章面：第一行文字，第二行日期（预设要求时）。 */
export function stampText(preset: StampPreset, at = Date.now()): string {
  return preset.withDate ? `${preset.text}\n${dateText(at)}` : preset.text
}
