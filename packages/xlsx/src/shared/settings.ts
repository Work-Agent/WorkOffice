/**
 * xlsx 插件设置：默认值、归一化与设置页字段表。
 *
 * 页面（Univer 渲染层）读它决定界面语言、计算模式与自动保存；
 * 设置页（`plugin://xlsx/settings`）按 `SETTINGS_FIELDS` 渲染表单。
 * 落盘由宿主负责（`plugins/xlsx/settings.json`），本模块不做 I/O。
 */

export const SETTINGS_VERSION = 1

export type CalcMode = 'auto' | 'manual'
/**
 * `auto` = 跟随系统语言（`normalizeLang`），其余为显式覆盖。
 *
 * 这里列出的是**编辑器真正带语言包**的全部 23 种（`i18n/app` 与 `i18n/dialogs`
 * 各 23 份，键集由 `defineStrings` 约束）。Univer 自带面板对 th/nl/ms/he/hi/cs/hu/tr
 * 没有语言包（见 `univer-locales.ts`），那几种语言下只有插件自己的界面会切换。
 */
export type LocaleChoice =
  | 'auto'
  | 'zh'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es'
  | 'pt'
  | 'it'
  | 'pl'
  | 'cs'
  | 'nl'
  | 'ru'
  | 'ar'
  | 'he'
  | 'hi'
  | 'th'
  | 'vi'
  | 'id'
  | 'ms'
  | 'hu'
  | 'tr'

export interface XlsxSettings {
  version: number
  locale: LocaleChoice
  calcMode: CalcMode
  autoSave: {
    on: boolean
    intervalSec: number
  }
  csv: {
    /// Data ▸ 导入 CSV 的单文件上限（MB）。打开 .csv 文件走另一条链路，
    /// 受 `PAGE_PARSE_BYTES`（物化基线）约束，与此项无关。
    importLimitMb: number
    /// 导出/保存 CSV 时给公式注入加前导 `'`（Excel 会把 `=`/`+`/`-`/`@` 开头的
    /// 文本当公式执行）。默认关：不擅自改写用户文本。
    sanitizeFormulas: boolean
  }
}

export const DEFAULT_SETTINGS: XlsxSettings = {
  version: SETTINGS_VERSION,
  locale: 'auto',
  calcMode: 'auto',
  autoSave: { on: true, intervalSec: 30 },
  // 页面侧导入会把整张表读进内存，默认比 gateway 的 256MB 保守。
  csv: { importLimitMb: 64, sanitizeFormulas: false },
}

export const LOCALE_CHOICES: readonly LocaleChoice[] = [
  'auto',
  'zh',
  'zh-TW',
  'en',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
  'pt',
  'it',
  'pl',
  'cs',
  'nl',
  'ru',
  'ar',
  'he',
  'hi',
  'th',
  'vi',
  'id',
  'ms',
  'hu',
  'tr',
]

export const AUTO_SAVE_MIN_SEC = 5
export const AUTO_SAVE_MAX_SEC = 600
export const CSV_IMPORT_MIN_MB = 1
export const CSV_IMPORT_MAX_MB = 256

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
  const csv = section(src['csv'])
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
    csv: {
      importLimitMb: clampInt(
        csv['importLimitMb'],
        CSV_IMPORT_MIN_MB,
        CSV_IMPORT_MAX_MB,
        DEFAULT_SETTINGS.csv.importLimitMb,
      ),
      sanitizeFormulas: bool(csv['sanitizeFormulas'], DEFAULT_SETTINGS.csv.sanitizeFormulas),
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
  { id: 'data', label: '数据', desc: 'CSV 导入上限' },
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
    kind: 'number',
    key: 'csv.importLimitMb',
    group: 'data',
    label: 'CSV 导入上限',
    min: CSV_IMPORT_MIN_MB,
    max: CSV_IMPORT_MAX_MB,
    step: 1,
    unit: 'MB',
    hint: 'Data ▸ 导入 CSV 的单文件上限；超过时直接拒绝（打开 .csv 文件走另一条链路）。',
  },
  {
    kind: 'boolean',
    key: 'csv.sanitizeFormulas',
    group: 'data',
    label: 'CSV 公式注入防护',
    hint: '导出/保存 CSV 时，给以 = + @ 开头的文本加一个前导单引号，避免在 Excel 里被当成公式执行；负数等显示值不受影响。',
  },
  {
    kind: 'select',
    key: 'locale',
    group: 'language',
    label: '界面语言',
    // 各语言用自身名称：选语言时用户读得懂的就是自己的文字。
    options: [
      { value: 'auto', label: '跟随系统' },
      { value: 'zh', label: '简体中文' },
      { value: 'zh-TW', label: '繁體中文' },
      { value: 'en', label: 'English' },
      { value: 'ja', label: '日本語' },
      { value: 'ko', label: '한국어' },
      { value: 'fr', label: 'Français' },
      { value: 'de', label: 'Deutsch' },
      { value: 'es', label: 'Español' },
      { value: 'pt', label: 'Português' },
      { value: 'it', label: 'Italiano' },
      { value: 'pl', label: 'Polski' },
      { value: 'cs', label: 'Čeština' },
      { value: 'nl', label: 'Nederlands' },
      { value: 'ru', label: 'Русский' },
      { value: 'ar', label: 'العربية' },
      { value: 'he', label: 'עברית' },
      { value: 'hi', label: 'हिन्दी' },
      { value: 'th', label: 'ไทย' },
      { value: 'vi', label: 'Tiếng Việt' },
      { value: 'id', label: 'Bahasa Indonesia' },
      { value: 'ms', label: 'Bahasa Melayu' },
      { value: 'hu', label: 'Magyar' },
      { value: 'tr', label: 'Türkçe' },
    ],
    hint:
      '影响 Ribbon、对话框与公式菜单文案；公式语言跟随同一项。'
      + '（泰语/荷兰语/马来语/希伯来语/印地语/捷克语/匈牙利语/土耳其语 下 Univer 自带面板仍是英文。）',
  },
]
