/**
 * docx 插件设置：默认值、归一化与设置页字段表。
 *
 * 这里是「插件级设置」的唯一事实源：
 *   - 引擎（`docx.create`）读它决定新文档的纸张 / 方向 / 页边距；
 *   - 页面（编辑器）读它决定度量单位、拼写检查、自动保存；
 *   - 设置页（`plugin://docx/settings`）按 `SETTINGS_FIELDS` 渲染表单。
 *
 * 落盘由宿主负责（`plugins/docx/settings.json`），本模块不做 I/O，
 * 因此可以在 Node（引擎）与浏览器（页面）两侧共用。
 */

export const SETTINGS_VERSION = 1

export type PaperKey = 'a4' | 'a3' | 'b5' | 'letter' | 'legal'
export type Orientation = 'portrait' | 'landscape'
export type MarginKey = 'normal' | 'narrow' | 'moderate' | 'wide'
/** `auto` = 按界面语言推断（英制国家英寸，其余厘米），与 Word 一致。 */
export type UnitChoice = 'auto' | 'in' | 'cm' | 'mm' | 'pt' | 'pi'
export type LocaleChoice = 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es'
/** 纸张画布是否反色：`follow` 跟随界面主题（Word 的深色模式默认）。 */
export type DocThemeChoice = 'follow' | 'light' | 'dark'
/**
 * 段落默认值来源（`word/styles.xml` 缺 `w:pPrDefault` 的文档，PAC/PDF 转换稿
 * 很常见）：
 *   - `word`：套 Word 内置 Normal —— 段后 8pt / 1.15 倍行距（Word 365 实测行为）；
 *   - `wps` ：不套用（段后 0 / 单倍），与 WPS 的排版一致。
 * 两种取值只影响"文档没有声明默认段落间距"的文件；声明过的文件按文件。
 */
export type NormalSpacingChoice = 'word' | 'wps'

export interface DocxSettings {
  version: number
  /** 界面语言；`auto` 按系统语言取第一种支持的。 */
  locale: LocaleChoice
  /** 纸张画布配色。 */
  docTheme: DocThemeChoice
  /** 标尺 / 页边距 / 缩进 / 尺寸字段的显示单位。 */
  units: UnitChoice
  /** 打开文档时默认开启拼写检查。 */
  spellcheck: boolean
  /** 缺 `w:pPrDefault` 的文档按哪家的段落默认值排版。 */
  normalSpacing: NormalSpacingChoice
  autoSave: {
    on: boolean
    /** 静默保存间隔（秒）；窗口失焦时同样会保存。 */
    intervalSec: number
  }
  newDocument: {
    paper: PaperKey
    orientation: Orientation
    /** 页边距预设（Word 的四档）。 */
    margins: MarginKey
  }
  identity: {
    /** 批注 / 修订作者名；宿主没有用户名时用它兜底。 */
    authorName: string
  }
}

export const DEFAULT_SETTINGS: DocxSettings = {
  version: SETTINGS_VERSION,
  locale: 'auto',
  docTheme: 'follow',
  units: 'auto',
  spellcheck: true,
  normalSpacing: 'word',
  autoSave: { on: true, intervalSec: 30 },
  newDocument: { paper: 'a4', orientation: 'portrait', margins: 'normal' },
  identity: { authorName: '' },
}

/** 常用纸张尺寸，单位 twips（1/1440 英寸），纵向。 */
export const PAPER_TWIPS: Record<PaperKey, { width: number; height: number }> = {
  a4: { width: 11906, height: 16838 },
  a3: { width: 16838, height: 23811 },
  b5: { width: 9979, height: 14173 },
  letter: { width: 12240, height: 15840 },
  legal: { width: 12240, height: 20160 },
}

/** 页边距预设，单位 twips。 */
export const MARGIN_TWIPS: Record<
  MarginKey,
  { top: number; right: number; bottom: number; left: number }
> = {
  normal: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
  narrow: { top: 720, right: 720, bottom: 720, left: 720 },
  moderate: { top: 1440, right: 1080, bottom: 1440, left: 1080 },
  wide: { top: 1440, right: 2880, bottom: 1440, left: 2880 },
}

export const AUTO_SAVE_MIN_SEC = 5
export const AUTO_SAVE_MAX_SEC = 600

const PAPERS = Object.keys(PAPER_TWIPS) as PaperKey[]
const MARGINS = Object.keys(MARGIN_TWIPS) as MarginKey[]
const UNITS: readonly UnitChoice[] = ['auto', 'in', 'cm', 'mm', 'pt', 'pi']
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

/** 任何来源（宿主 settings.json / 旧版本键 / 手改文件）都要过这一道。 */
export function normalizeSettings(raw: unknown): DocxSettings {
  const src = section(raw)
  const autoSave = section(src['autoSave'])
  const newDocument = section(src['newDocument'])
  const identity = section(src['identity'])
  return {
    version: SETTINGS_VERSION,
    locale: pick(src['locale'], LOCALE_CHOICES, DEFAULT_SETTINGS.locale),
    docTheme: pick(src['docTheme'], ['follow', 'light', 'dark'] as const, DEFAULT_SETTINGS.docTheme),
    units: pick(src['units'], UNITS, DEFAULT_SETTINGS.units),
    spellcheck: bool(src['spellcheck'], DEFAULT_SETTINGS.spellcheck),
    normalSpacing: pick(
      src['normalSpacing'],
      ['word', 'wps'] as const,
      DEFAULT_SETTINGS.normalSpacing,
    ),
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
      paper: pick(newDocument['paper'], PAPERS, DEFAULT_SETTINGS.newDocument.paper),
      orientation: pick(newDocument['orientation'], ['portrait', 'landscape'] as const, DEFAULT_SETTINGS.newDocument.orientation),
      margins: pick(newDocument['margins'], MARGINS, DEFAULT_SETTINGS.newDocument.margins),
    },
    identity: {
      authorName:
        typeof identity['authorName'] === 'string'
          ? identity['authorName'].slice(0, 120)
          : DEFAULT_SETTINGS.identity.authorName,
    },
  }
}

/** `a.b.c` 路径读取；设置页与冒烟测试共用。 */
export function readPath(settings: unknown, path: string): unknown {
  let node: unknown = settings
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** `a.b.c = value` 的浅合并补丁；宿主 `settings/set` 是浅合并，所以补丁必须带嵌套对象。 */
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
  /** 点路径，与设置对象结构一致（`autoSave.on`）。 */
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
  { id: 'editing', label: '编辑', desc: '自动保存、拼写检查与作者名' },
  { id: 'layout', label: '版式', desc: '缺省段落间距与分页' },
  { id: 'newDocument', label: '新建文档', desc: '新文档的纸张、方向与页边距' },
  { id: 'display', label: '显示', desc: '度量单位与语言' },
]

export const SETTINGS_FIELDS: readonly SettingsField[] = [
  {
    kind: 'boolean',
    key: 'autoSave.on',
    group: 'editing',
    label: '自动保存',
    hint: '编辑后静默写回当前文件；窗口失焦时也会保存。',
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
    kind: 'boolean',
    key: 'spellcheck',
    group: 'editing',
    label: '输入时检查拼写',
    hint: '打开文档时的默认值，可在编辑器里临时切换。',
  },
  {
    kind: 'select',
    key: 'normalSpacing',
    group: 'layout',
    label: '段落默认值',
    options: [
      { value: 'word', label: 'Word（段后 8pt / 1.15 倍行距）' },
      { value: 'wps', label: 'WPS 兼容（段后 0 / 单倍）' },
    ],
    hint:
      '只影响 styles.xml 没有声明 w:pPrDefault 的文件（PDF/杂志转换稿常见）。' +
      '选 WPS 兼容时这类文档的分页、栏高更接近 WPS。',
  },
  {
    kind: 'text',
    key: 'identity.authorName',
    group: 'editing',
    label: '批注作者名',
    placeholder: '留空时使用宿主用户名',
    hint: '写批注、修订时记录的作者。',
  },
  {
    kind: 'select',
    key: 'newDocument.paper',
    group: 'newDocument',
    label: '纸张',
    options: [
      { value: 'a4', label: 'A4 (210 × 297 mm)' },
      { value: 'a3', label: 'A3 (297 × 420 mm)' },
      { value: 'b5', label: 'B5 (176 × 250 mm)' },
      { value: 'letter', label: 'Letter (8.5 × 11 in)' },
      { value: 'legal', label: 'Legal (8.5 × 14 in)' },
    ],
  },
  {
    kind: 'select',
    key: 'newDocument.orientation',
    group: 'newDocument',
    label: '方向',
    options: [
      { value: 'portrait', label: '纵向' },
      { value: 'landscape', label: '横向' },
    ],
  },
  {
    kind: 'select',
    key: 'newDocument.margins',
    group: 'newDocument',
    label: '页边距',
    options: [
      { value: 'normal', label: '常规 (2.54 cm)' },
      { value: 'narrow', label: '窄 (1.27 cm)' },
      { value: 'moderate', label: '适中 (上下 2.54 / 左右 1.91 cm)' },
      { value: 'wide', label: '宽 (上下 2.54 / 左右 5.08 cm)' },
    ],
  },
  {
    kind: 'select',
    key: 'docTheme',
    group: 'display',
    label: '纸张配色',
    options: [
      { value: 'follow', label: '跟随界面主题' },
      { value: 'light', label: '始终白纸' },
      { value: 'dark', label: '始终深色纸' },
    ],
  },
  {
    kind: 'select',
    key: 'locale',
    group: 'display',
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
  {
    kind: 'select',
    key: 'units',
    group: 'display',
    label: '度量单位',
    options: [
      { value: 'auto', label: '跟随界面语言' },
      { value: 'in', label: '英寸' },
      { value: 'cm', label: '厘米' },
      { value: 'mm', label: '毫米' },
      { value: 'pt', label: '磅' },
      { value: 'pi', label: '派卡' },
    ],
    hint: '只影响显示；文件内始终以 twips 存储。',
  },
]
