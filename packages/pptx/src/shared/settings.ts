/**
 * pptx 插件设置：默认值、归一化与设置页字段表。
 *
 * 引擎（`pptx.create`）读它决定新演示文稿的幻灯片尺寸；
 * 页面（编辑器）读它决定语言、自动保存开关与间隔；
 * 设置页（`plugin://pptx/settings`）按 `SETTINGS_FIELDS` 渲染表单。
 * 落盘由宿主负责（`plugins/pptx/settings.json`），本模块不做 I/O。
 */

export const SETTINGS_VERSION = 1

export type SlideSizePreset = '16:9' | '4:3'
export type LocaleChoice = 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es'

export interface PptxSettings {
  version: number
  locale: LocaleChoice
  autoSave: {
    on: boolean
    intervalSec: number
  }
  newDocument: {
    /** 新建时的舞台尺寸；16:9 是 seed 的默认尺寸。 */
    size: SlideSizePreset
  }
  imageGen: {
    /** 图片生成模型 id（留空 = 未配置；由宿主/运行时按名字接入） */
    model: string
  }
  telemetry: {
    /** 匿名结构遥测（默认关闭，显式 opt-in；仅宿主可选接收，插件不自建网络） */
    enabled: boolean
  }
}

export const DEFAULT_SETTINGS: PptxSettings = {
  version: SETTINGS_VERSION,
  locale: 'auto',
  autoSave: { on: false, intervalSec: 30 },
  newDocument: { size: '16:9' },
  imageGen: { model: '' },
  telemetry: { enabled: false },
}

export const LOCALE_CHOICES: readonly LocaleChoice[] = [
  'auto',
  'zh',
  'en',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
]

export const AUTO_SAVE_MIN_SEC = 5
export const AUTO_SAVE_MAX_SEC = 600

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function section(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export function normalizeSettings(raw: unknown): PptxSettings {
  const src = section(raw)
  const autoSave = section(src['autoSave'])
  const newDocument = section(src['newDocument'])
  const imageGen = section(src['imageGen'])
  const telemetry = section(src['telemetry'])
  return {
    version: SETTINGS_VERSION,
    locale: pick(src['locale'], LOCALE_CHOICES, DEFAULT_SETTINGS.locale),
    autoSave: {
      on: bool(autoSave['on'], DEFAULT_SETTINGS.autoSave.on),
      intervalSec: clampInt(
        autoSave['intervalSec'],
        AUTO_SAVE_MIN_SEC,
        AUTO_SAVE_MAX_SEC,
        DEFAULT_SETTINGS.autoSave.intervalSec,
      ),
    },
    newDocument: {
      size: pick(newDocument['size'], ['16:9', '4:3'] as const, DEFAULT_SETTINGS.newDocument.size),
    },
    imageGen: {
      model: typeof imageGen['model'] === 'string' ? imageGen['model'].trim() : '',
    },
    telemetry: {
      enabled: bool(telemetry['enabled'], DEFAULT_SETTINGS.telemetry.enabled),
    },
  }
}

export function readPath(settings: unknown, path: string): unknown {
  let node: unknown = settings
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** 宿主 `settings/set` 是浅合并：补丁必须带完整嵌套对象。 */
export function patchOf(path: string, value: unknown): Record<string, unknown> {
  const keys = path.split('.')
  let patch: Record<string, unknown> = { [keys[keys.length - 1]!]: value }
  for (let i = keys.length - 2; i >= 0; i -= 1) patch = { [keys[i]!]: patch }
  return patch
}

export interface SettingsGroup {
  id: string
  label: string
  desc?: string
}

interface FieldBase {
  key: string
  group: string
  label: string
  hint?: string
}

export type SettingsField =
  | (FieldBase & { kind: 'boolean' })
  | (FieldBase & {
      kind: 'select'
      options: ReadonlyArray<{ value: string; label: string }>
    })
  | (FieldBase & {
      kind: 'number'
      min: number
      max: number
      step?: number
      unit?: string
    })
  | (FieldBase & { kind: 'text'; placeholder?: string })

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  { id: 'editing', label: '保存', desc: '自动保存开关与间隔' },
  { id: 'newDocument', label: '新建演示文稿', desc: '新文件的舞台尺寸' },
  { id: 'imageGen', label: '图片生成', desc: '生成配图时使用的模型（留空 = 未配置）' },
  { id: 'language', label: '语言', desc: '界面与对话框语言' },
  {
    id: 'privacy',
    label: '隐私与匿名统计',
    desc: '匿名结构遥测（默认关闭；只记版式/错误类型/计数桶，不采集文案与路径）',
  },
]

export const SETTINGS_FIELDS: readonly SettingsField[] = [
  {
    kind: 'boolean',
    key: 'autoSave.on',
    group: 'editing',
    label: '自动保存',
    hint: '编辑后静默写回当前演示文稿；窗口失焦时也会保存。',
  },
  {
    kind: 'number',
    key: 'autoSave.intervalSec',
    group: 'editing',
    label: '自动保存间隔',
    min: AUTO_SAVE_MIN_SEC,
    max: AUTO_SAVE_MAX_SEC,
    step: 5,
    unit: '秒',
  },
  {
    kind: 'select',
    key: 'newDocument.size',
    group: 'newDocument',
    label: '幻灯片尺寸',
    options: [
      { value: '16:9', label: '宽屏 16:9 (338.7 × 190.5 mm)' },
      { value: '4:3', label: '标准 4:3 (254 × 190.5 mm)' },
    ],
    hint: '只影响之后新建的演示文稿；已有文稿的尺寸在「设计」里改。',
  },
  {
    kind: 'text',
    key: 'imageGen.model',
    group: 'imageGen',
    label: '图片生成模型',
    placeholder: '例如 gpt-image-1 / flux-1.1-pro',
    hint: '只保存模型 id；生成能力由宿主或插件运行时按这个名字接入。留空时不启用生成。',
  },
  {
    kind: 'boolean',
    key: 'telemetry.enabled',
    group: 'privacy',
    label: '匿名使用统计',
    hint: '默认关闭。开启后仅通过宿主事件通道发送匿名结构事件（版式选择、校验错误类型归一化路径、容量/质量计数桶）；不采集任何标题、正文、文件名/路径、URL、用户标识或模型内容。宿主未接收时自动丢弃；插件不自行联网。',
  },
  {
    kind: 'select',
    key: 'locale',
    group: 'language',
    label: '界面语言',
    options: [
      { value: 'auto', label: '跟随系统' },
      { value: 'zh', label: '简体中文' },
      { value: 'en', label: 'English' },
      { value: 'ja', label: '日本語' },
      { value: 'ko', label: '한국어' },
      { value: 'fr', label: 'Français' },
      { value: 'de', label: 'Deutsch' },
      { value: 'es', label: 'Español' },
    ],
  },
]
