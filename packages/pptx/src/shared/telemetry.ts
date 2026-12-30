// ─── Telemetry v1：匿名结构旁路（默认关闭；无业务文案） ────────────────
//
// 协议冻结见 docs/pptx-style-p3-agent-validation-plan.md §10。
// 第一版仅支持 6 个结构事件；`user_correction` 不进入 v1 代码。
// 所有字段白名单 + 枚举/计数桶/归一化路径；禁止文案/路径/URL/用户标识。
// collector 是 failure-safe 的：任何异常都被吞掉，不影响 create/check。

export const TELEMETRY_SCHEMA_VERSION = 1
export const TELEMETRY_CHANNEL = 'telemetry'

export type TelemetryEventName =
  | 'deckplan_created'
  | 'layout_selected'
  | 'layout_validation_failed'
  | 'capacity_warning'
  | 'layout_fallback'
  | 'quality_gate_result'

export interface DeckTelemetry {
  layouts: Array<{
    layout: string
    source: 'explicit' | 'auto' | 'fallback'
    pageRole: string
  }>
  capacityWarnings: Array<{
    layout: string
    warningKind: 'capacity'
    capacity: number
    inputCount: number
    droppedCount: number
  }>
  fallbacks: Array<{
    fromLayout: string
    toLayout: string
    reason: 'unknown_layout' | 'missing_image'
  }>
  layoutValidationErrors: Array<{
    layout: string
    path: string
    message: string
  }>
}

export function emptyDeckTelemetry(): DeckTelemetry {
  return { layouts: [], capacityWarnings: [], fallbacks: [], layoutValidationErrors: [] }
}

export const TELEMETRY_EVENT_FIELDS: Readonly<Record<TelemetryEventName, readonly string[]>> = {
  deckplan_created: ['preset_id', 'agenda_count', 'page_count', 'parent_depth_bucket'],
  layout_selected: ['preset_id', 'layout', 'layout_source', 'page_role'],
  layout_validation_failed: ['layout', 'error_type', 'error_path_pattern', 'error_count_bucket'],
  capacity_warning: [
    'preset_id',
    'layout',
    'warning_kind',
    'capacity',
    'input_count_bucket',
    'dropped_count_bucket',
  ],
  layout_fallback: ['from_layout', 'to_layout', 'reason'],
  quality_gate_result: ['preset_id', 'blocking_count_bucket', 'warning_count_bucket', 'rule_kind_counts'],
}

const LAYOUT_TOKENS = new Set([
  'cover_typography_hero',
  'cover_dark_minimal',
  'cover_split_color',
  'cover_magazine',
  'cover_split_image',
  'cover_full_image_overlay',
  'section_divider',
  'agenda',
  'three_column_cards',
  'two_column_comparison',
  'two_by_two_grid',
  'kpi_cards_row',
  'chart_with_insight',
  'data_table',
  'timeline_horizontal',
  'process_steps',
  'icon_grid',
  'quote',
  'hero_big_number',
  'before_after',
  'team_grid',
  'org_chart',
  'roadmap',
  'image_text_split',
  'image_grid',
  'full_image_showcase',
  'closing_thank_you',
  'closing_cta',
  'elements',
  'unknown',
])

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const PRESET_IDS = new Set([
  'consulting-navy',
  'corporate-light',
  'finance-clean',
  'government-formal',
  'tech-gradient',
  'academic',
  'bold-red',
  'minimal-mono',
  'editorial-serif',
  'startup-pitch',
])

const PAGE_ROLES = new Set([
  'cover',
  'agenda',
  'section',
  'content',
  'data',
  'closing',
  'appendix',
  'other',
])
const LAYOUT_SOURCES = new Set(['explicit', 'auto', 'fallback'])
const ERROR_TYPES = new Set([
  'missing',
  'invalid_type',
  'invalid_value',
  'limit',
  'duplicate',
  'other',
])
const FALLBACK_REASONS = new Set(['unknown_layout', 'missing_image'])
const RULE_KINDS = new Set([
  'deckplan',
  'typography',
  'style',
  'layout',
  'page_content',
  'length',
  'text_fit',
])

function safeToken(value: unknown, allowed?: Set<string>, fallback = 'unknown'): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (allowed) return allowed.has(text) ? text : fallback
  return SAFE_TOKEN_RE.test(text) ? text : fallback
}

export function bucketCount(value: unknown): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  if (n === 0) return '0'
  if (n === 1) return '1'
  if (n <= 5) return '2-5'
  if (n <= 10) return '6-10'
  if (n <= 20) return '11-20'
  return '21+'
}

/** 错误路径索引归一化：params.items[0].children[12].name → params.items[*].children[*].name */
export function normalizeErrorPath(path: unknown): string {
  if (typeof path !== 'string' || !path.trim()) return 'unknown'
  const parts = path.trim().split('.')
  const out: string[] = []
  for (const part of parts) {
    const clean = part.replace(/\[[^[\]]*\]/g, '[*]')
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\[\*\])*$/.test(clean)) return 'unknown'
    out.push(clean)
    if (out.join('.').length > 120) return `${out.join('.')}…`
  }
  return out.join('.') || 'unknown'
}

export function classifyLayoutError(message: unknown): string {
  if (typeof message !== 'string') return 'other'
  if (/重复|唯一/.test(message)) return 'duplicate'
  if (/超过|上限|最多|超出/.test(message)) return 'limit'
  if (/不能为空|缺少|必填|至少|需要提供/.test(message)) return 'missing'
  if (/类型|需要字符串|需要数字|需要数组|需要对象|需要布尔/.test(message)) return 'invalid_type'
  if (/非法|无效|不支持|只能|需要为|不合法/.test(message)) return 'invalid_value'
  return 'other'
}

function sanitizeVersion(value: unknown): string {
  if (typeof value !== 'string') return 'unknown'
  const text = value.trim()
  return /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(text) ? text : 'unknown'
}

function sanitizeCount(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.min(999, Math.max(0, n))
}

function sanitizeRuleCounts(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const src = value as Record<string, unknown>
  const out: Record<string, number> = {}
  for (const key of RULE_KINDS) {
    const n = src[key]
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) out[key] = sanitizeCount(n)
  }
  return out
}

/**
 * 白名单清洗：只保留该事件允许的字段；未知字段/禁止字段全部丢弃。
 * 返回 null 表示事件名不受支持（如 user_correction 不进入 v1）。
 */
export function sanitizeTelemetryEvent(
  name: string,
  payload: Record<string, unknown>,
  pluginVersion: string,
): Record<string, unknown> | null {
  if (!(name in TELEMETRY_EVENT_FIELDS)) return null
  const event = name as TelemetryEventName
  const base: Record<string, unknown> = {
    event,
    schema_version: TELEMETRY_SCHEMA_VERSION,
    plugin_version: sanitizeVersion(pluginVersion),
  }
  switch (event) {
    case 'deckplan_created':
      return {
        ...base,
        preset_id: safeToken(payload['preset_id'], PRESET_IDS, 'custom'),
        agenda_count: sanitizeCount(payload['agenda_count']),
        page_count: sanitizeCount(payload['page_count']),
        parent_depth_bucket: /^(0|1|2-5|6-10|11-20|21\+)$/.test(String(payload['parent_depth_bucket'] ?? ''))
          ? String(payload['parent_depth_bucket'])
          : '0',
      }
    case 'layout_selected':
      return {
        ...base,
        preset_id: safeToken(payload['preset_id'], PRESET_IDS, 'custom'),
        layout: safeToken(payload['layout'], LAYOUT_TOKENS, 'unknown'),
        layout_source: safeToken(payload['layout_source'], LAYOUT_SOURCES, 'explicit'),
        page_role: safeToken(payload['page_role'], PAGE_ROLES, 'other'),
      }
    case 'layout_validation_failed':
      return {
        ...base,
        layout: safeToken(payload['layout'], LAYOUT_TOKENS, 'unknown'),
        error_type: safeToken(payload['error_type'], ERROR_TYPES, 'other'),
        error_path_pattern: normalizeErrorPath(payload['error_path_pattern']),
        error_count_bucket: bucketCount(payload['error_count_bucket']),
      }
    case 'capacity_warning':
      return {
        ...base,
        preset_id: safeToken(payload['preset_id'], PRESET_IDS, 'custom'),
        layout: safeToken(payload['layout'], LAYOUT_TOKENS, 'unknown'),
        warning_kind: payload['warning_kind'] === 'capacity' ? 'capacity' : 'capacity',
        capacity: sanitizeCount(payload['capacity']),
        input_count_bucket: bucketCount(payload['input_count_bucket']),
        dropped_count_bucket: bucketCount(payload['dropped_count_bucket']),
      }
    case 'layout_fallback':
      return {
        ...base,
        from_layout: safeToken(payload['from_layout'], LAYOUT_TOKENS, 'unknown'),
        to_layout: safeToken(payload['to_layout'], LAYOUT_TOKENS, 'unknown'),
        reason: safeToken(payload['reason'], FALLBACK_REASONS, 'unknown_layout'),
      }
    case 'quality_gate_result':
      return {
        ...base,
        preset_id: safeToken(payload['preset_id'], PRESET_IDS, 'custom'),
        blocking_count_bucket: bucketCount(payload['blocking_count_bucket']),
        warning_count_bucket: bucketCount(payload['warning_count_bucket']),
        rule_kind_counts: sanitizeRuleCounts(payload['rule_kind_counts']),
      }
  }
}

export interface TelemetryCollector {
  readonly enabled: boolean
  record(name: string, payload: Record<string, unknown>): void
}

export function createTelemetryCollector(opts: {
  enabled: boolean
  pluginVersion: string
  emit: (channel: string, event: Record<string, unknown>) => void
}): TelemetryCollector {
  if (!opts.enabled) return { enabled: false, record: () => undefined }
  return {
    enabled: true,
    record(name, payload) {
      try {
        const event = sanitizeTelemetryEvent(name, payload, opts.pluginVersion)
        if (event) opts.emit(TELEMETRY_CHANNEL, event)
      } catch {
        // failure-safe：遥测异常不得阻断 create/check
      }
    },
  }
}

export function parentDepthBucket(agenda: ReadonlyArray<{ id?: unknown; parentId?: unknown }>): string {
  const byId = new Map<string, unknown>()
  for (const item of agenda) {
    if (item && typeof item.id === 'string') byId.set(item.id, item.parentId)
  }
  let maxDepth = 0
  for (const item of agenda) {
    if (!item || typeof item.id !== 'string') continue
    let depth = 0
    let cur: unknown = item.parentId
    const seen = new Set<string>()
    while (typeof cur === 'string' && !seen.has(cur)) {
      seen.add(cur)
      depth += 1
      cur = byId.get(cur)
    }
    if (depth > maxDepth) maxDepth = depth
  }
  return bucketCount(maxDepth)
}

/** 构造发给宿主的 payload（只含结构化字段，不含文案）。 */
export function layoutEventsOf(
  telemetry: DeckTelemetry,
  presetId: string,
): Array<{ name: TelemetryEventName; payload: Record<string, unknown> }> {
  const out: Array<{ name: TelemetryEventName; payload: Record<string, unknown> }> = []
  for (const item of telemetry.layouts)
    out.push({
      name: 'layout_selected',
      payload: {
        preset_id: presetId,
        layout: item.layout,
        layout_source: item.source,
        page_role: item.pageRole,
      },
    })
  for (const item of telemetry.capacityWarnings)
    out.push({
      name: 'capacity_warning',
      payload: {
        preset_id: presetId,
        layout: item.layout,
        warning_kind: item.warningKind,
        capacity: item.capacity,
        input_count_bucket: item.inputCount,
        dropped_count_bucket: item.droppedCount,
      },
    })
  for (const item of telemetry.fallbacks)
    out.push({
      name: 'layout_fallback',
      payload: {
        from_layout: item.fromLayout,
        to_layout: item.toLayout,
        reason: item.reason,
      },
    })
  const byLayout = new Map<string, Array<{ path: string; message: string }>>()
  for (const item of telemetry.layoutValidationErrors) {
    const list = byLayout.get(item.layout) ?? []
    list.push({ path: item.path, message: item.message })
    byLayout.set(item.layout, list)
  }
  for (const [layout, issues] of byLayout)
    out.push({
      name: 'layout_validation_failed',
      payload: {
        layout,
        error_type: classifyLayoutError(issues[0]?.message),
        error_path_pattern: normalizeErrorPath(issues[0]?.path),
        error_count_bucket: issues.length,
      },
    })
  return out
}
