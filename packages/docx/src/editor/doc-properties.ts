/**
 * 文档属性（文件 > 属性）：Word 的「摘要 / 自定义」两页要写进 `docProps/*.xml`。
 *
 * 引擎（`@genoffice/docx-engine`）在 pin 上已经给出三样东西，这里只做接缝：
 *   `DocumentProperties` / `PropertyChanges`  读写模型
 *   `saveDocx(..., { properties })`          保存时写回（缺部件会连同 content-type 与 rels 一起补）
 * 所以本模块只翻译「对话框字段 ↔ PropertyChanges」：摘要按 Word 的字段顺序取，自定义项按
 * 值推断类型（文本 / 数字 / 日期 / 是或否），全部是纯函数，便于 `node --test` 直接跑。
 */
import type { DocumentProperties, PropertyChanges, PropertyValue } from '@genoffice/docx-engine'
import type { StringKey } from './i18n/locale'

/** Word 的「摘要」页字段，按它的顺序；`part` 决定落在 core.xml 还是 app.xml */
export const SUMMARY_FIELDS: ReadonlyArray<{
  part: 'core' | 'app'
  key: string
  label: StringKey
}> = [
  { part: 'core', key: 'title', label: 'ribbonSourceTitle' },
  { part: 'core', key: 'subject', label: 'ribbonPropSubject' },
  { part: 'core', key: 'creator', label: 'ribbonSourceAuthor' },
  { part: 'app', key: 'manager', label: 'ribbonPropManager' },
  { part: 'app', key: 'company', label: 'ribbonPropCompany' },
  { part: 'core', key: 'category', label: 'ribbonPropCategory' },
  { part: 'core', key: 'keywords', label: 'ribbonPropKeywords' },
  { part: 'core', key: 'description', label: 'ribbonPropComments' },
]

export const summaryFieldId = (field: (typeof SUMMARY_FIELDS)[number]): string =>
  `${field.part}.${field.key}`

/** 已保存的值，叠上还没写盘的编辑 */
export function summaryValues(
  saved: Pick<DocumentProperties, 'core' | 'app'>,
  pending: PropertyChanges | null,
): Record<string, string> {
  return Object.fromEntries(
    SUMMARY_FIELDS.map((field) => {
      const edit = pending?.[field.part]?.[field.key]
      return [summaryFieldId(field), edit === undefined ? (saved[field.part][field.key] ?? '') : (edit ?? '')]
    }),
  )
}

/** 把 `before` 变成 `after` 需要写的属性；清空的字段 = 删除；没改动返回 null */
export function summaryChanges(
  before: Record<string, string>,
  after: Record<string, string>,
): PropertyChanges | null {
  const changes: Required<Pick<PropertyChanges, 'core' | 'app'>> = { core: {}, app: {} }
  for (const field of SUMMARY_FIELDS) {
    const value = (after[summaryFieldId(field)] ?? '').trim()
    if (value !== before[summaryFieldId(field)]) changes[field.part][field.key] = value || null
  }
  const core = Object.keys(changes.core).length > 0
  const app = Object.keys(changes.app).length > 0
  if (!core && !app) return null
  return { ...(core ? { core: changes.core } : {}), ...(app ? { app: changes.app } : {}) }
}

/** 自定义页能表达的四种类型（存储里的 vt:* 类型归到其中一种） */
export type CustomKind = 'text' | 'number' | 'date' | 'bool'

export const CUSTOM_KINDS: ReadonlyArray<{ kind: CustomKind; label: StringKey }> = [
  { kind: 'text', label: 'ribbonGroupText' },
  { kind: 'date', label: 'ribbonFieldDate' },
  { kind: 'number', label: 'ribbonSortNumber' },
  { kind: 'bool', label: 'ribbonPropYesNo' },
]

export interface CustomEntry {
  name: string
  kind: CustomKind
  value: string
}

const BOOL_TYPES = new Set(['bool'])
const DATE_TYPES = new Set(['filetime', 'date'])
const NUMBER_TYPES = new Set([
  'i1',
  'i2',
  'i4',
  'i8',
  'ui1',
  'ui2',
  'ui4',
  'ui8',
  'int',
  'uint',
  'r4',
  'r8',
  'decimal',
  'cy',
])

/** 存储类型 → 对话框类型 */
export function customKindOfType(type: string | undefined): CustomKind {
  if (!type) return 'text'
  if (BOOL_TYPES.has(type)) return 'bool'
  if (DATE_TYPES.has(type)) return 'date'
  if (NUMBER_TYPES.has(type)) return 'number'
  return 'text'
}

/** 值 → 对话框类型（没有存储类型时用） */
export function customKindOfValue(value: PropertyValue): CustomKind {
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return 'number'
  return 'text'
}

const shownValue = (kind: CustomKind, value: string): string =>
  kind === 'date' ? value.slice(0, 10) : value

/** 已保存的自定义项（保持文件顺序），叠上没写盘的编辑 */
export function customEntries(
  saved: Pick<DocumentProperties, 'custom' | 'customTypes'>,
  pending: PropertyChanges | null,
): CustomEntry[] {
  const entries = new Map<string, CustomEntry>()
  for (const [name, value] of Object.entries(saved.custom)) {
    const kind = customKindOfType(saved.customTypes[name])
    entries.set(name, { name, kind, value: shownValue(kind, value) })
  }
  for (const [name, value] of Object.entries(pending?.custom ?? {})) {
    if (value === null) {
      entries.delete(name)
      continue
    }
    const kind = customKindOfValue(value)
    entries.set(name, { name, kind, value: shownValue(kind, String(value)) })
  }
  return [...entries.values()]
}

/** 该类型的格子能不能存这段文本：数字、日期（YYYY-MM-DD）或 是/否 */
export function customValueFits(kind: CustomKind, value: string): boolean {
  const text = value.trim()
  if (kind === 'bool') return text === 'true' || text === 'false'
  if (kind === 'number') return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)
  if (kind === 'date')
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(text) &&
      new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text
    )
  return text !== ''
}

/** 对话框文本 → 交给引擎的值（布尔与数字转成真类型，日期按 W3CDTF 文本） */
export function customPropertyValue(kind: CustomKind, value: string): PropertyValue {
  const text = value.trim()
  if (kind === 'bool') return text === 'true'
  if (kind === 'number') return Number(text)
  if (kind === 'date') return `${text}T00:00:00Z`
  return text
}

/** 把 `before` 变成 `after` 需要写的自定义项；删掉的行写 null；没改动返回 null */
export function customChanges(
  before: readonly CustomEntry[],
  after: readonly CustomEntry[],
): Pick<PropertyChanges, 'custom'> | null {
  const custom: NonNullable<PropertyChanges['custom']> = {}
  const kept = new Map(after.map((entry) => [entry.name.trim(), entry]))
  const had = new Map(before.map((entry) => [entry.name, entry]))
  for (const entry of before) if (!kept.has(entry.name)) custom[entry.name] = null
  for (const [name, entry] of kept) {
    if (!name) continue
    const old = had.get(name)
    if (old && old.kind === entry.kind && old.value === entry.value) continue
    custom[name] = customPropertyValue(entry.kind, entry.value)
  }
  return Object.keys(custom).length > 0 ? { custom } : null
}

/** 两次「对话框应用」合并成一份待写改动（后一次覆盖同键） */
export function mergePropertyChanges(
  a: PropertyChanges | null,
  b: PropertyChanges | null,
): PropertyChanges | null {
  if (!a) return b
  if (!b) return a
  const merged: PropertyChanges = { ...a, ...b }
  if (a.core || b.core) merged.core = { ...a.core, ...b.core }
  if (a.app || b.app) merged.app = { ...a.app, ...b.app }
  if (a.custom || b.custom) merged.custom = { ...a.custom, ...b.custom }
  return merged
}
