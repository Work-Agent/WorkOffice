/**
 * xlsx 插件设置：默认值、归一化与设置页字段表。
 *
 * 页面（Univer 渲染层）读它决定界面语言、计算模式与自动保存；
 * 设置页（`plugin://xlsx/settings`）按 `SETTINGS_FIELDS` 渲染表单。
 * 落盘由宿主负责（`plugins/xlsx/settings.json`），本模块不做 I/O。
 */

export const SETTINGS_VERSION = 1

export type CalcMode = 'auto' | 'manual'
/** `auto` = 跟随系统语言（取支持的第一种），其余为显式覆盖。 */
export type LocaleChoice = 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es'

export interface XlsxSettings {
  version: number
  locale: LocaleChoice
  calcMode: CalcMode
  autoSave: {
    on: boolean
    intervalSec: number
  }
}

export const DEFAULT_SETTINGS: XlsxSettings = {
  version: SETTINGS_VERSION,
  locale: 'auto',
  calcMode: 'auto',
  autoSave: { on: true, intervalSec: 30 },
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

export function normalizeSettings(raw: unknown): XlsxSettings {
  const src = section(raw)
  const autoSave = section(src['autoSave'])
  return {
    version: SETTINGS_VERSION,
    locale: pick(src['locale'], LOCALE_CHOICES, DEFAULT_SETTINGS.locale),
    calcMode: pick(src['calcMode'], ['auto', 'manual'] as const, DEFAULT_SETTINGS.calcMode),
    autoSave: {
      on: bool(autoSave['on'], DEFAULT_SETTINGS.autoSave.on),
      intervalSec: clampInt(
        autoSave['intervalSec'],
        AUTO_SAVE_MIN_SEC,
        AUTO_SAVE_MAX_SEC,
        DEFAULT_SETTINGS.autoSave.intervalSec,
      ),
    },
  }
}

/** `a.b.c` 路径读取。 */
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
  { id: 'formula', label: '公式', desc: '打开工作簿时的计算模式' },
  { id: 'language', label: '语言', desc: '界面与公式菜单的语言' },
]

export const SETTINGS_FIELDS: readonly SettingsField[] = [
  {
    kind: 'boolean',
    key: 'autoSave.on',
    group: 'editing',
    label: '自动保存',
    hint: '编辑后静默写回当前工作簿；窗口失焦时也会保存。',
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
    key: 'calcMode',
    group: 'formula',
    label: '计算模式',
    options: [
      { value: 'auto', label: '自动重算（默认）' },
      { value: 'manual', label: '手动重算（F9）' },
    ],
    hint: '也可以在「公式 → 计算选项」里切换；这里决定下次打开时的默认。',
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
    hint: '影响 Ribbon、对话框与 Univer 面板文案；公式语言跟随同一项。',
  },
]
