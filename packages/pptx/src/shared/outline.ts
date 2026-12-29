// ─── outline 兼容层：让插件新增版式也能过 outline 校验 ─────────────────
//
// 上游 parseOutline 只认 17 个内置版式；插件新增的版式在检查前先映射到
// 同类型的内置版式，校验完再把名字还原。页面 spec / create 不做映射，
// 真正落盘仍用新名字。
//
// 新增版式必须同时登记：CUSTOM_LAYOUTS（类型）+ FALLBACK（同类型占位）。

import {
  parseOutline,
  type PageType,
} from '@genoffice/pipelines/slides/outline'
import { LAYOUT_NAMES } from './layouts'
import { validateLayoutParams } from './layout-params'

/** 插件新增版式 → outline 页面类型。 */
export const CUSTOM_LAYOUTS: Readonly<Record<string, PageType>> = {
  section_divider: 'cover',
  agenda: 'content',
  quote: 'content',
  image_grid: 'content',
  team_grid: 'content',
  before_after: 'content',
  data_table: 'data',
  org_chart: 'content',
  roadmap: 'content',
}

/** 新 → 同类型内置版式；仅用于 upstream parseOutline 的版式库校验，校验后立即还原为原名。
 *  不参与 create / render / Builder 选择：例如 roadmap 在 outline 校验时暂映射为
 *  timeline_horizontal，但页面创建仍由 roadmap Builder 渲染（语义推荐 ≠ 版式别名）。 */
const FALLBACK: Readonly<Record<string, string>> = {
  section_divider: 'cover_dark_minimal',
  agenda: 'three_column_cards',
  quote: 'hero_big_number',
  image_grid: 'three_column_cards',
  team_grid: 'three_column_cards',
  before_after: 'two_column_comparison',
  data_table: 'two_by_two_grid',
  org_chart: 'three_column_cards',
  roadmap: 'timeline_horizontal',
}

export function isCustomLayout(name: string): boolean {
  return name in CUSTOM_LAYOUTS
}

/** parseOutline 的兼容包装：返回结构不变，layout 名字已还原。 */
export function parseOutlineCompat(raw: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return parseOutline(raw)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parseOutline(raw)
  const root = parsed as Record<string, unknown>
  const pages = root['pages']
  if (!Array.isArray(pages)) return parseOutline(raw)

  const originals = pages.map((page) =>
    page && typeof page === 'object' ? (page as Record<string, unknown>)['layout'] : undefined,
  )
  const mapped = pages.map((page) => {
    if (!page || typeof page !== 'object') return page
    const row = page as Record<string, unknown>
    const layout = typeof row['layout'] === 'string' ? row['layout'] : ''
    const fallback = FALLBACK[layout]
    return fallback ? { ...row, layout: fallback } : page
  })

  const result = parseOutline(JSON.stringify({ ...root, pages: mapped }))
  if (!result.ok) return result
  const restored = result.outline.pages.map((page, index) => {
    const original = originals[index]
    return typeof original === 'string' && FALLBACK[original]
      ? { ...page, layout: original }
      : page
  })

  // 插件层补充校验：版式名必须存在于 LAYOUT_NAMES；页面带完整 params 时执行与
  // pages/create 同一套 Schema（仅规划信息、没有 params 时只校验版式名）。
  const issues = [...result.issues]
  for (const [index, raw] of pages.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const row = raw as Record<string, unknown>
    const layout = typeof row['layout'] === 'string' ? row['layout'].trim() : ''
    if (layout && !(LAYOUT_NAMES as readonly string[]).includes(layout))
      issues.push({
        page: index,
        level: 'error',
        message: `未知版式「${layout}」；可用：${LAYOUT_NAMES.join(' ')}`,
      })
    if (row['params'] !== undefined) {
      const check = validateLayoutParams({ layout, params: row['params'] })
      for (const issue of check.errors)
        issues.push({ page: index, level: 'error', message: `${issue.path}: ${issue.message}` })
      for (const issue of check.warnings)
        issues.push({
          page: index,
          level: 'warning',
          message: `${issue.path}: ${issue.message}`,
        })
    }
  }
  return { ...result, issues, outline: { ...result.outline, pages: restored } }
}
