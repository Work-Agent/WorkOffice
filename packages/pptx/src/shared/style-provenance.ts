// ─── StyleProvenance：风格来源记录（P2-A） ─────────────────────────────
//
// provenance 是「解释解析过程的记录」，不是第二份 StyleSpec：
//   - 独立于 StyleSpec，不进入渲染、不参与校验取值；
//   - 消费方不得用 provenance 反向覆盖 spec；
//   - provenance 缺失（旧 StyleTemplate）不影响读取/生成。
//
// 与「字段级来源（origin）」的分工：
//   - provenance.overrides[].paths：各覆盖层实际写入/清空的字段路径（按执行顺序）；
//   - StyleFieldOrigin：字段最终由哪一层提供（内部用，用于把合并后的校验错误定位到来源层）。

import type { StyleIssue } from './style-spec'
import type { TemplateExtractionRecord } from './style-extract'

/** 最初的风格来源（唯一） */
export type ProvenanceBase =
  | { kind: 'preset'; id: string }
  | { kind: 'template'; templateRef: string }
  | { kind: 'spec'; id?: string }

export type ProvenanceLayer =
  | 'style_override'
  | 'brand'
  | 'legacy'
  | 'deck_style'
  | 'style_template'
  | (string & {})

export interface StyleOverrideRecord {
  layer: ProvenanceLayer
  /** 该层实际写入/清空的 spec 字段路径（如 palette.accent / font.title） */
  paths: string[]
  /** 可读标签：Brand Kit 名称 / style_template id 等 */
  label?: string
}

/** 所有 Adapter 共用的「被忽略/无法映射」记录 */
export interface StyleIgnoredField {
  layer: ProvenanceLayer
  path: string
  reason: string
}

export interface StyleProvenance {
  /** 最初的风格来源 */
  base?: ProvenanceBase
  /** 最终 spec 继承的内置预设 ID（模板提取 fallback 时 = fallbackPreset） */
  preset?: string
  /** 模板提取来源 ref：当且仅当 base.kind === 'template' 时存在且 === base.templateRef */
  template?: string
  /** Brand Kit 名称（归一后只记一次） */
  brandKit?: string
  styleTemplate?: { id: string; name: string }
  /** 各覆盖层按实际执行顺序记录 */
  overrides?: StyleOverrideRecord[]
  /** P2-C：模板提取证据（字段级 confidence + 整体 confidence，唯一来源） */
  extraction?: TemplateExtractionRecord
  /** 被忽略/无法映射的字段（所有 Adapter 共用） */
  ignored?: StyleIgnoredField[]
}

/** 字段最终来源（内部；用于校验错误定位字段来源层） */
export interface StyleFieldOrigin {
  path: string
  layer: ProvenanceLayer
}

/** P0/P1 兼容：StyleIssue 仅新增可选 origin，不改变 validator 行为 */
export interface StyleIssueWithOrigin extends StyleIssue {
  origin?: StyleFieldOrigin
}

export function emptyProvenance(): StyleProvenance {
  return {}
}

/** 按 path 最长前缀匹配字段最终来源（chart.series[1] 命中 chart.series）。 */
export function originForPath(
  origins: Readonly<Record<string, StyleFieldOrigin>>,
  path: string,
): StyleFieldOrigin | undefined {
  if (origins[path]) return origins[path]
  let best: StyleFieldOrigin | undefined
  let bestLength = -1
  for (const [key, origin] of Object.entries(origins)) {
    if (key.length <= bestLength) continue
    if (path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`)) {
      best = origin
      bestLength = key.length
    }
  }
  return best
}

/** 给校验/合并 Issue 标注来源层（不改 path/message）。 */
export function withOrigins(
  issues: readonly StyleIssue[],
  origins: Readonly<Record<string, StyleFieldOrigin>>,
): StyleIssueWithOrigin[] {
  return issues.map((issue) => {
    const origin = originForPath(origins, issue.path)
    return origin ? { ...issue, origin } : { ...issue }
  })
}

/**
 * create/check notes 用的人类可读来源摘要（一行）。
 * 没有可描述信息时返回 null。
 */
export function formatProvenanceSummary(provenance: StyleProvenance): string | null {
  const parts: string[] = []
  if (provenance.base) {
    if (provenance.base.kind === 'preset') parts.push(`预设 ${provenance.base.id}`)
    else if (provenance.base.kind === 'template') {
      const fallback =
        provenance.preset && provenance.preset !== '' ? `（fallback 预设 ${provenance.preset}）` : ''
      parts.push(`模板 ${provenance.base.templateRef}${fallback}`)
    } else parts.push(`StyleSpec ${provenance.base.id ?? '自定义'}`)
  } else if (provenance.preset) {
    parts.push(`预设 ${provenance.preset}`)
  } else if (provenance.template) {
    parts.push(`模板 ${provenance.template}`)
  }

  if (provenance.styleTemplate) {
    const label = `风格模板 ${provenance.styleTemplate.name}（${provenance.styleTemplate.id}）`
    if (parts.length > 0) parts[0] = `${parts[0]} · ${label}`
    else parts.push(label)
  }

  const overrides = (provenance.overrides ?? []).filter((item) => item.paths.length > 0)
  if (overrides.length > 0) {
    const rendered = overrides
      .map((item) => `${item.layer}${item.label ? `[${item.label}]` : ''}: ${item.paths.join(', ')}`)
      .join(' ← ')
    parts.push(rendered)
  } else if (provenance.brandKit) {
    parts.push(`brand[${provenance.brandKit}]`)
  }

  if (parts.length === 0) return null
  let summary = `风格来源：${parts.join(' ← ')}`
  const ignored = provenance.ignored ?? []
  if (ignored.length > 0) {
    const rendered = ignored.map((item) => `${item.path}(${item.layer})`).join(', ')
    summary += `；忽略：${rendered}`
  }
  return summary
}
