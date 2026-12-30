/**
 * pdf 插件设置：默认值、归一化与设置页字段表。
 *
 * 页面的编辑只写入「另存副本」，不会改原文件；这里的「自动保存」
 * 指阅读状态（缩放 / 适应方式 / 侧栏 / 旋转 / 页码）按文件记忆。
 * 落盘由宿主负责（`plugins/pdf/settings.json`），本模块不做 I/O。
 */

export const SETTINGS_VERSION = 1

export type DefaultZoom = 'fitWidth' | 'fitPage' | 'actual'
export type DefaultSidebar = 'none' | 'thumbs' | 'outline'
export type DefaultSpread = 'single' | 'double'
export type NightModeChoice = 'auto' | 'on' | 'off'
export type LocaleChoice = 'auto' | 'zh' | 'en'

export interface PdfSettings {
  version: number
  /** 查看器语言：词典只有中 / 英。 */
  locale: LocaleChoice
  /** OCR 派生缓存与识别策略（结果可重建，删除缓存不影响正确性）。 */
  ocr: {
    cache: {
      enabled: boolean
      ttlDays: number
      maxBytes: number
    }
    retainLowConfidence: boolean
    /** OCR 渲染尺度自适应（页面侧与 Engine 离线引擎共用设置） */
    adaptiveDpi: boolean
    /** Engine 离线 OCR 预处理：none / binarize */
    preprocess: 'none' | 'binarize'
    job: {
      maxPages: number
      maxRuntimeMs: number
      perPageTimeoutMs: number
      maxCacheWriteBytes: number
      maxMemoryBytes: number
    }
  }
  view: {
    defaultZoom: DefaultZoom
    defaultSidebar: DefaultSidebar
    /** 首次打开时的页排布：单页 / 双页。 */
    defaultSpread: DefaultSpread
    /** 夜间阅读：页面位图反色（auto = 跟随深色界面）。 */
    nightMode: NightModeChoice
    /** 手型工具：拖动平移页面而不是选择文字。 */
    handPan: boolean
    /** 自动保存每份文档的阅读状态（缩放 / 侧栏 / 旋转 / 页码 / 页排布）。 */
    remember: boolean
  }
}

export const DEFAULT_SETTINGS: PdfSettings = {
  version: SETTINGS_VERSION,
  locale: 'auto',
  ocr: {
    cache: {
      enabled: true,
      ttlDays: 30,
      maxBytes: 128 * 1024 * 1024,
    },
    retainLowConfidence: false,
    adaptiveDpi: false,
    preprocess: 'none',
    job: {
      maxPages: 500,
      maxRuntimeMs: 30 * 60 * 1000,
      perPageTimeoutMs: 60_000,
      maxCacheWriteBytes: 64 * 1024 * 1024,
      maxMemoryBytes: 128 * 1024 * 1024,
    },
  },
  view: {
    defaultZoom: 'fitWidth',
    defaultSidebar: 'none',
    defaultSpread: 'single',
    nightMode: 'auto',
    handPan: false,
    remember: true,
  },
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function section(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export function normalizeSettings(raw: unknown): PdfSettings {
  const src = section(raw)
  const view = section(src['view'])
  const ocr = section(src['ocr'])
  const ocrCache = section(ocr['cache'])
  const number = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  const jobSection = (value: unknown): PdfSettings['ocr']['job'] => {
    const job = section(value)
    const d = DEFAULT_SETTINGS.ocr.job
    return {
      maxPages: Math.floor(number(job['maxPages'], d.maxPages, 1, 2000)),
      maxRuntimeMs: Math.floor(number(job['maxRuntimeMs'], d.maxRuntimeMs, 1000, 24 * 60 * 60 * 1000)),
      perPageTimeoutMs: Math.floor(number(job['perPageTimeoutMs'], d.perPageTimeoutMs, 100, 10 * 60 * 1000)),
      maxCacheWriteBytes: Math.floor(number(job['maxCacheWriteBytes'], d.maxCacheWriteBytes, 0, 16 * 1024 * 1024 * 1024)),
      maxMemoryBytes: Math.floor(number(job['maxMemoryBytes'], d.maxMemoryBytes, 1024, 16 * 1024 * 1024 * 1024)),
    }
  }
  return {
    version: SETTINGS_VERSION,
    locale: pick(src['locale'], ['auto', 'zh', 'en'] as const, DEFAULT_SETTINGS.locale),
    ocr: {
      cache: {
        enabled: bool(ocrCache['enabled'], DEFAULT_SETTINGS.ocr.cache.enabled),
        ttlDays: number(ocrCache['ttlDays'], DEFAULT_SETTINGS.ocr.cache.ttlDays, 0, 3650),
        maxBytes: number(
          ocrCache['maxBytes'],
          DEFAULT_SETTINGS.ocr.cache.maxBytes,
          0,
          4 * 1024 * 1024 * 1024,
        ),
      },
      retainLowConfidence: bool(
        ocr['retainLowConfidence'],
        DEFAULT_SETTINGS.ocr.retainLowConfidence,
      ),
      adaptiveDpi: bool(ocr['adaptiveDpi'], DEFAULT_SETTINGS.ocr.adaptiveDpi),
      preprocess: pick(
        ocr['preprocess'],
        ['none', 'binarize'] as const,
        DEFAULT_SETTINGS.ocr.preprocess,
      ),
      job: jobSection(ocr['job']),
    },
    view: {
      defaultZoom: pick(view['defaultZoom'], ['fitWidth', 'fitPage', 'actual'] as const, DEFAULT_SETTINGS.view.defaultZoom),
      defaultSidebar: pick(view['defaultSidebar'], ['none', 'thumbs', 'outline'] as const, DEFAULT_SETTINGS.view.defaultSidebar),
      defaultSpread: pick(view['defaultSpread'], ['single', 'double'] as const, DEFAULT_SETTINGS.view.defaultSpread),
      nightMode: pick(view['nightMode'], ['auto', 'on', 'off'] as const, DEFAULT_SETTINGS.view.nightMode),
      handPan: bool(view['handPan'], DEFAULT_SETTINGS.view.handPan),
      remember: bool(view['remember'], DEFAULT_SETTINGS.view.remember),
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
  { id: 'view', label: '打开方式', desc: '默认缩放与侧栏' },
  { id: 'save', label: '自动保存', desc: '按文件记住阅读状态' },
  { id: 'language', label: '语言', desc: '查看器界面语言' },
  { id: 'ocr', label: 'OCR', desc: '识别缓存与质量策略' },
]

export const SETTINGS_FIELDS: readonly SettingsField[] = [
  {
    kind: 'select',
    key: 'view.defaultZoom',
    group: 'view',
    label: '默认缩放',
    options: [
      { value: 'fitWidth', label: '适合宽度' },
      { value: 'fitPage', label: '适合页面' },
      { value: 'actual', label: '实际大小 (100%)' },
    ],
  },
  {
    kind: 'select',
    key: 'view.defaultSidebar',
    group: 'view',
    label: '默认侧栏',
    options: [
      { value: 'none', label: '不展开' },
      { value: 'thumbs', label: '页面缩略图' },
      { value: 'outline', label: '书签大纲' },
    ],
  },
  {
    kind: 'select',
    key: 'view.defaultSpread',
    group: 'view',
    label: '默认页排布',
    options: [
      { value: 'single', label: '单页' },
      { value: 'double', label: '双页' },
    ],
  },
  {
    kind: 'select',
    key: 'view.nightMode',
    group: 'view',
    label: '夜间阅读',
    options: [
      { value: 'auto', label: '跟随界面主题' },
      { value: 'on', label: '始终开启' },
      { value: 'off', label: '关闭' },
    ],
    hint: '只反色页面位图，工具栏与侧栏跟随 WorkStudio 主题。',
  },
  {
    kind: 'boolean',
    key: 'view.handPan',
    group: 'view',
    label: '手型工具',
    hint: '开启后拖动页面平移视图；关闭时可正常选择文字。',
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
    ],
    hint: '重新打开文档后生效。',
  },
  {
    kind: 'boolean',
    key: 'view.remember',
    group: 'save',
    label: '自动保存阅读状态',
    hint: '记住每份文档的缩放、适配方式、侧栏、旋转与页码。页面的编辑只写入副本；助手 pdf.apply 可显式写回（带 baseHash 校验）。',
  },
  {
    kind: 'boolean',
    key: 'ocr.cache.enabled',
    group: 'ocr',
    label: '启用 OCR 结果缓存',
    hint: '普通 PDF 的识别结果按内容指纹缓存；加密 PDF 默认不落盘',
  },
  {
    kind: 'number',
    key: 'ocr.cache.ttlDays',
    group: 'ocr',
    label: '缓存保留天数',
    min: 0,
    max: 3650,
    step: 1,
    unit: '天',
  },
  {
    kind: 'boolean',
    key: 'ocr.retainLowConfidence',
    group: 'ocr',
    label: '保留低置信度结果',
    hint: '保留并标记 needsReview，供人工核对',
  },
  {
    kind: 'number',
    key: 'ocr.job.maxPages',
    group: 'ocr',
    label: '后台任务默认总页数',
    min: 1,
    max: 2000,
    step: 1,
  },
  {
    kind: 'number',
    key: 'ocr.job.maxRuntimeMs',
    group: 'ocr',
    label: '后台任务默认总运行时间',
    min: 1000,
    max: 86400000,
    step: 1000,
    unit: 'ms',
  },
  {
    kind: 'number',
    key: 'ocr.job.perPageTimeoutMs',
    group: 'ocr',
    label: '后台任务单页超时',
    min: 100,
    max: 600000,
    step: 100,
    unit: 'ms',
  },
  {
    kind: 'boolean',
    key: 'ocr.adaptiveDpi',
    group: 'ocr',
    label: '自适应 OCR 渲染尺度',
    hint: '按页面尺寸调整渲染尺度；页面侧与 Engine 离线引擎都会把实际 render 元数据写入缓存 variant。对模糊低清样本可能改变识别结果，建议按文档试验后启用',
  },
  {
    kind: 'select',
    key: 'ocr.preprocess',
    group: 'ocr',
    label: 'OCR 图像预处理',
    hint: '默认不处理；二值化在模糊扫描件基准中可能降低字段识别率，建议按文档试验后启用',
    options: [
      { value: 'none', label: '不处理（灰度）' },
      { value: 'binarize', label: '二值化' },
    ],
  },
]
