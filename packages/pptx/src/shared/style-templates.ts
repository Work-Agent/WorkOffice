// ─── StyleTemplate 宿主设置闭环（P2-D） ────────────────────────────────
//
// 纯函数层：存储格式解析、保存校验、解析/歧义处理、旧 IPC/sidecar 只读迁移。
// 持久化由引擎通过宿主设置（PluginScope.settings 的 `styleTemplates` 键）完成，
// 不用 localStorage 伪装跨 profile 持久化；页面侧旧 IPC 只读兼容并标记 deprecated。
//
// 规则（P2 设计 §6 / O-P2-5 / O-P2-8）：
//   - StyleTemplateV1 { id, name, style: StyleSpec, provenance?, version: 1, createdAt?, updatedAt? }；
//   - 保存前 validateStyleSpec，非法拒绝；≤50 条、单条 <32KB；
//   - 解析按 id 精确（忽略大小写）→ name（忽略大小写）；重名歧义报错列出候选；
//   - 旧 styleSkill（StyleSpec/覆盖 JSON）可迁移；纯文本 style.md → 保留原数据但报错，不伪装成 StyleSpec；
//   - 已存但后续不合法的模板在解析时报错（不静默回退）。

import { parseBrand } from './brand'
import { applyStyleLayers, brandOverrideOf, type StyleOverride } from './style-override'
import { DEFAULT_PRESET, findPreset } from './styles'
import {
  parseStyleSpec,
  validateStyleSpec,
  type StyleIssue,
  type StyleSpec,
  type StyleValidation,
} from './style-spec'
import type { StyleProvenance } from './style-provenance'

export const STYLE_TEMPLATE_SETTINGS_KEY = 'styleTemplates'
export const STYLE_TEMPLATE_LIMITS = { maxTemplates: 50, maxBytes: 32 * 1024 } as const

export interface StyleTemplateV1 {
  id: string
  name: string
  style: StyleSpec
  provenance?: StyleProvenance
  version: 1
  createdAt?: string
  updatedAt?: string
}

export interface ParsedStyleTemplateEntry {
  ref: string
  template?: StyleTemplateV1
  validation: StyleValidation
  error?: string
  migrated?: boolean
  warnings?: string[]
}

export interface ParsedStyleTemplateStore {
  entries: ParsedStyleTemplateEntry[]
  errors: StyleIssue[]
  warnings: StyleIssue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return text.length
}

function stableHash(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0
  return hash.toString(16).padStart(8, '0')
}

/** name → 稳定 slug（非 ASCII 名称回退 `template-<hash8>`）。 */
export function slugStyleTemplateId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (slug) return slug
  return `template-${stableHash(name.trim().toLowerCase())}`
}

function rawListOf(raw: unknown): unknown[] {
  if (raw === undefined || raw === null) return []
  if (Array.isArray(raw)) return [...raw]
  if (isRecord(raw)) {
    if (Array.isArray(raw['templates'])) return [...raw['templates']]
    return Object.values(raw)
  }
  return []
}

// ─── 旧 styleSkill 迁移（只读兼容） ─────────────────────────────────────

export interface LegacyStyleTemplateInput {
  name?: unknown
  styleSkill?: unknown
  topic?: unknown
  createdAt?: unknown
}

export interface MigratedLegacyTemplate {
  template?: StyleTemplateV1
  validation: StyleValidation
  warnings: string[]
  error?: string
}

/**
 * 旧 IPC/sidecar 的 styleSkill 字符串 → StyleTemplateV1（只读迁移）。
 * 支持：完整 StyleSpec JSON、`{preset, colors, ...}` 覆盖 JSON；纯文本/不可解析 → error（不伪装）。
 */
export function migrateLegacyStyleTemplate(input: LegacyStyleTemplateInput): MigratedLegacyTemplate {
  const warnings: string[] = []
  const errors: StyleIssue[] = []
  const emptyValidation: StyleValidation = { errors: [], warnings: [] }
  const name =
    typeof input.name === 'string' && input.name.trim() ? input.name.trim() : 'legacy-template'
  const styleSkill = typeof input.styleSkill === 'string' ? input.styleSkill.trim() : ''
  if (!styleSkill)
    return {
      validation: emptyValidation,
      warnings,
      error: '旧 styleSkill 为空，未导入（原数据保留）',
    }

  let parsed: unknown
  let parsedOk = false
  try {
    parsed = JSON.parse(styleSkill)
    parsedOk = true
  } catch {
    parsedOk = false
  }
  if (!parsedOk || !isRecord(parsed)) {
    return {
      validation: emptyValidation,
      warnings,
      error:
        '旧 styleSkill 是纯文本 style.md（不是 StyleSpec/StyleOverride JSON）；已保留原数据但未导入，请重新保存为 StyleTemplateV1',
    }
  }

  const id = slugStyleTemplateId(name)
  const createdAt =
    typeof input.createdAt === 'string' && input.createdAt.trim() ? input.createdAt.trim() : undefined

  // 1) 完整 StyleSpec
  if ('palette' in parsed || 'v' in parsed) {
    const { brand: _brand, ...rest } = parsed
    const { spec, validation } = parseStyleSpec(rest)
    if (!spec || validation.errors.length > 0) {
      const message = validation.errors.map((e) => `${e.path}: ${e.message}`).join('；')
      return {
        template: spec
          ? { id, name, style: spec, version: 1, ...(createdAt ? { createdAt } : {}) }
          : undefined,
        validation,
        warnings,
        error: `旧 styleSkill 的 StyleSpec 校验失败：${message || '解析失败'}`,
      }
    }
    warnings.push(`旧 styleSkill 已迁移为 StyleTemplateV1（${id}）`)
    return {
      template: { id, name, style: spec, version: 1, ...(createdAt ? { createdAt } : {}) },
      validation: { errors: [], warnings: [] },
      warnings,
    }
  }

  // 2) {preset, colors, ...} 覆盖
  const presetName =
    typeof parsed['preset'] === 'string'
      ? parsed['preset']
      : typeof parsed['name'] === 'string'
        ? parsed['name']
        : DEFAULT_PRESET
  const base = findPreset(presetName) ?? findPreset(DEFAULT_PRESET)
  if (!base)
    return { validation: emptyValidation, warnings, error: '旧 styleSkill 覆盖缺少可用预设' }
  const brand = parseBrand(parsed['brand'])
  const explicit: Record<string, unknown> = {}
  for (const key of Object.keys(parsed)) {
    if (key === 'preset' || key === 'name' || key === 'brand') continue
    explicit[key] = parsed[key]
  }
  const layers: Array<{ layer: string; override: StyleOverride; label?: string }> = []
  if (brand && (brand.colors || brand.fonts))
    layers.push({
      layer: 'brand',
      override: brandOverrideOf(brand),
      ...(brand.name ? { label: brand.name } : {}),
    })
  if (Object.keys(explicit).length > 0)
    layers.push({ layer: 'style_override', override: explicit as StyleOverride })
  const merged = applyStyleLayers(base, layers)
  const paletteChanged = merged.overrides.some((record) =>
    record.paths.some((path) => path.startsWith('palette.')),
  )
  if (paletteChanged) {
    merged.spec.id = `${base.id}+custom`
    merged.spec.label = `${base.label}（自定义色）`
  }
  const validation = validateStyleSpec(merged.spec)
  const allErrors = [...merged.errors, ...merged.warnings, ...validation.errors]
  if (merged.errors.length > 0 || validation.errors.length > 0) {
    return {
      template: { id, name, style: merged.spec, version: 1, ...(createdAt ? { createdAt } : {}) },
      validation: { errors: validation.errors, warnings: validation.warnings },
      warnings,
      error: `旧 styleSkill 覆盖校验失败：${allErrors
        .filter((e) => e.path !== 'style' || e.message)
        .map((e) => `${e.path}: ${e.message}`)
        .join('；')}`,
    }
  }
  warnings.push(`旧 styleSkill 已迁移为 StyleTemplateV1（${id}）`)
  return {
    template: { id, name, style: merged.spec, version: 1, ...(createdAt ? { createdAt } : {}) },
    validation: { errors: [], warnings: [] },
    warnings,
  }
}

// ─── 存储解析 ──────────────────────────────────────────────────────────

export function parseStyleTemplateStore(raw: unknown): ParsedStyleTemplateStore {
  const entries: ParsedStyleTemplateEntry[] = []
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []

  if (raw !== undefined && raw !== null && !Array.isArray(raw) && !isRecord(raw)) {
    errors.push({ path: STYLE_TEMPLATE_SETTINGS_KEY, message: '需要数组或对象' })
    return { entries, errors, warnings }
  }
  const list = rawListOf(raw)

  for (const itemRaw of list) {
    if (!isRecord(itemRaw)) {
      const message = 'styleTemplates 条目需要对象'
      entries.push({ ref: '?', validation: { errors: [{ path: 'template', message }], warnings: [] }, error: message })
      continue
    }
    // 旧 IPC/sidecar 条目：{ name, styleSkill, topic?, createdAt? }
    if (typeof itemRaw['styleSkill'] === 'string') {
      const ref = typeof itemRaw['name'] === 'string' ? itemRaw['name'].trim() || 'legacy' : 'legacy'
      const migrated = migrateLegacyStyleTemplate(itemRaw)
      if (migrated.template && !migrated.error) {
        entries.push({
          ref: migrated.template.id,
          template: migrated.template,
          validation: migrated.validation,
          migrated: true,
          ...(migrated.warnings.length ? { warnings: migrated.warnings } : {}),
        })
        for (const line of migrated.warnings)
          warnings.push({ path: `legacy:${ref}`, message: line })
      } else {
        entries.push({
          ref,
          template: migrated.template,
          validation: migrated.validation,
          error: migrated.error ?? '旧 styleSkill 无法迁移',
          ...(migrated.warnings.length ? { warnings: migrated.warnings } : {}),
        })
      }
      continue
    }

    // V1 形态
    const id = typeof itemRaw['id'] === 'string' ? itemRaw['id'].trim() : ''
    const name = typeof itemRaw['name'] === 'string' ? itemRaw['name'].trim() : ''
    const validation: StyleValidation = { errors: [], warnings: [] }
    if (!id) validation.errors.push({ path: 'id', message: '需要非空 id' })
    if (!name) validation.errors.push({ path: 'name', message: '需要非空 name' })
    if (itemRaw['version'] !== 1)
      validation.errors.push({ path: 'version', message: '只支持 version: 1' })
    if (itemRaw['provenance'] !== undefined && !isRecord(itemRaw['provenance']))
      validation.errors.push({ path: 'provenance', message: '需要对象' })

    let style: StyleSpec | null = null
    if (!isRecord(itemRaw['style'])) {
      validation.errors.push({ path: 'style', message: '需要 StyleSpec 对象' })
    } else {
      const parsed = parseStyleSpec(itemRaw['style'])
      if (!parsed.spec) {
        validation.errors.push({ path: 'style', message: 'StyleSpec 解析失败' })
      } else {
        style = parsed.spec
        for (const issue of parsed.validation.errors)
          validation.errors.push({ path: `style.${issue.path}`, message: issue.message })
        for (const issue of parsed.validation.warnings)
          validation.warnings.push({ path: `style.${issue.path}`, message: issue.message })
      }
    }

    const size = byteLength(JSON.stringify(itemRaw))
    if (size > STYLE_TEMPLATE_LIMITS.maxBytes)
      validation.errors.push({
        path: 'style',
        message: `模板过大（${size} bytes > ${STYLE_TEMPLATE_LIMITS.maxBytes}）`,
      })

    const createdAt =
      typeof itemRaw['createdAt'] === 'string' ? itemRaw['createdAt'] : undefined
    const updatedAt =
      typeof itemRaw['updatedAt'] === 'string' ? itemRaw['updatedAt'] : undefined
    const template: StyleTemplateV1 | undefined =
      style && id && name && itemRaw['version'] === 1
        ? {
            id,
            name,
            style,
            version: 1,
            ...(isRecord(itemRaw['provenance'])
              ? { provenance: itemRaw['provenance'] as unknown as StyleProvenance }
              : {}),
            ...(createdAt ? { createdAt } : {}),
            ...(updatedAt ? { updatedAt } : {}),
          }
        : undefined
    entries.push({
      ref: id || name || '?',
      ...(template ? { template } : {}),
      validation,
      ...(validation.errors.length > 0
        ? { error: validation.errors.map((e) => `${e.path}: ${e.message}`).join('；') }
        : {}),
    })
  }

  if (entries.length > STYLE_TEMPLATE_LIMITS.maxTemplates)
    warnings.push({
      path: STYLE_TEMPLATE_SETTINGS_KEY,
      message: `模板数量 ${entries.length} 超过上限 ${STYLE_TEMPLATE_LIMITS.maxTemplates}`,
    })

  return { entries, errors, warnings }
}

export interface FoundStyleTemplate {
  template?: StyleTemplateV1
  migrated?: boolean
  warnings?: string[]
  validation?: StyleValidation
  error?: StyleIssue
}

/** 按 id 精确（忽略大小写）→ name（忽略大小写）解析；重名歧义/校验失败/缺失均报错。 */
export function findStyleTemplate(
  parsed: ParsedStyleTemplateStore,
  ref: string,
): FoundStyleTemplate {
  const query = String(ref ?? '').trim()
  if (!query)
    return { error: { path: 'style_template', message: 'style_template 不能为空' } }
  const lower = query.toLowerCase()
  const byId = parsed.entries.filter(
    (entry) => entry.template?.id.toLowerCase() === lower || entry.ref.toLowerCase() === lower,
  )
  const matches =
    byId.length > 0
      ? byId
      : parsed.entries.filter(
          (entry) =>
            entry.template?.name.toLowerCase() === lower ||
            entry.template?.id.toLowerCase() === lower,
        )
  if (matches.length === 0) {
    const available = parsed.entries
      .map((entry) => (entry.template ? `${entry.template.id}（${entry.template.name}）` : entry.ref))
      .filter(Boolean)
    return {
      error: {
        path: 'style_template',
        message: `style_template「${query}」不存在${available.length ? `；可用：${available.join(' / ')}` : '（尚未保存任何 StyleTemplate）'}`,
      },
    }
  }
  if (matches.length > 1) {
    const labels = matches.map((entry) =>
      entry.template ? `${entry.template.id}（${entry.template.name}）` : entry.ref,
    )
    return {
      error: {
        path: 'style_template',
        message: `style_template「${query}」匹配到多个模板：${labels.join(' / ')}；请用 id 指定`,
      },
    }
  }
  const chosen = matches[0]!
  if (chosen.error || !chosen.template || chosen.validation.errors.length > 0) {
    const detail =
      chosen.error ??
      chosen.validation.errors.map((e) => `${e.path}: ${e.message}`).join('；')
    return {
      error: {
        path: 'style_template',
        message: `style_template「${chosen.template?.name ?? query}」校验失败：${detail}`,
      },
    }
  }
  return {
    template: chosen.template,
    ...(chosen.migrated ? { migrated: true } : {}),
    ...(chosen.warnings ? { warnings: chosen.warnings } : {}),
    validation: chosen.validation,
  }
}

// ─── 保存（校验 + 限额 + 写回数组） ─────────────────────────────────────

export interface UpsertStyleTemplateInput {
  id?: string
  name: string
  style: StyleSpec
  provenance?: StyleProvenance
  now?: string
}

export interface UpsertStyleTemplateResult {
  store: unknown[]
  template?: StyleTemplateV1
  errors: StyleIssue[]
  warnings: StyleIssue[]
}

/**
 * 校验并写入模板列表（返回新的宿主设置数组值）。
 * - 风格必须通过 validateStyleSpec；
 * - ≤50 条；单条 <32KB；id 冲突（显式 id 指定）默认追加后缀或更新同名 id；
 * - 不删除其它条目（含旧 styleSkill 条目保持原样）。
 */
export function upsertStyleTemplate(
  storeRaw: unknown,
  input: UpsertStyleTemplateInput,
): UpsertStyleTemplateResult {
  const errors: StyleIssue[] = []
  const warnings: StyleIssue[] = []
  const rawList = rawListOf(storeRaw)
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) errors.push({ path: 'name', message: '需要非空模板名' })
  if (!input.style || typeof input.style !== 'object')
    errors.push({ path: 'style', message: '需要 StyleSpec 对象' })

  const validation = input.style ? validateStyleSpec(input.style) : { errors: [], warnings: [] }
  for (const issue of validation.errors)
    errors.push({ path: `style.${issue.path}`, message: issue.message })
  for (const issue of validation.warnings)
    warnings.push({ path: `style.${issue.path}`, message: issue.message })

  let id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : ''
  if (id && !/^[a-z0-9][a-z0-9._-]*$/i.test(id))
    errors.push({ path: 'id', message: 'id 只能包含字母/数字/._-，且以字母数字开头' })
  if (!id && name) {
    const base = slugStyleTemplateId(name)
    const usedIds = new Set(
      rawList
        .map((item) => (isRecord(item) && typeof item['id'] === 'string' ? item['id'] : null))
        .filter((value): value is string => Boolean(value)),
    )
    id = base
    let suffix = 2
    while (usedIds.has(id)) {
      id = `${base}-${suffix}`
      suffix += 1
    }
  }

  const existingIndex = id
    ? rawList.findIndex((item) => isRecord(item) && typeof item['id'] === 'string' && item['id'] === id)
    : -1
  if (existingIndex < 0 && rawList.length >= STYLE_TEMPLATE_LIMITS.maxTemplates)
    errors.push({
      path: 'styleTemplates',
      message: `模板数量已达上限 ${STYLE_TEMPLATE_LIMITS.maxTemplates}，无法继续保存`,
    })

  if (errors.length > 0) return { store: rawList, errors, warnings }

  const now = input.now ?? new Date().toISOString()
  const existing = existingIndex >= 0 && isRecord(rawList[existingIndex]) ? (rawList[existingIndex] as Record<string, unknown>) : null
  const template: StyleTemplateV1 = {
    id,
    name,
    style: input.style,
    version: 1,
    ...(input.provenance ? { provenance: input.provenance } : {}),
    createdAt: typeof existing?.['createdAt'] === 'string' ? existing['createdAt'] : now,
    updatedAt: now,
  }
  const size = byteLength(JSON.stringify(template))
  if (size > STYLE_TEMPLATE_LIMITS.maxBytes) {
    errors.push({
      path: 'style',
      message: `模板过大（${size} bytes > ${STYLE_TEMPLATE_LIMITS.maxBytes}）`,
    })
    return { store: rawList, errors, warnings }
  }
  const next = [...rawList]
  if (existingIndex >= 0) next[existingIndex] = template
  else next.push(template)
  return { store: next, template, errors, warnings }
}
