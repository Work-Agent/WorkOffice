// ─── P1-A 内容与版式适配：按内容容量/密度检查版式是否承载得下 ──────────
//
// 旧版式容量表（P3-D）从 design.ts 移到这里，供 create/check 共用；
// P1-A 在 DeckPlan/plan+pages 流程中把「容量不足」从 warning 升级为 error
// （必须重新规划版式或拆页，不允许带着截断风险落盘）；旧 pages 流程仍保持
// P3-D warning，不改变旧行为。

export interface FixedLayoutCapacity {
  field: 'items' | 'images'
  max: number
  hint: string
}

export const FIXED_LAYOUT_CAPACITY: Readonly<Record<string, FixedLayoutCapacity>> = {
  three_column_cards: {
    field: 'items',
    max: 4,
    hint: '拆分页面或合并要点；组织架构/汇报关系请改用 org_chart',
  },
  kpi_cards_row: { field: 'items', max: 4, hint: '拆分页面或合并指标' },
  chart_with_insight: { field: 'items', max: 4, hint: '拆分页面或只保留关键项' },
  two_column_comparison: { field: 'items', max: 2, hint: '拆分页面或改用 three_column_cards' },
  two_by_two_grid: { field: 'items', max: 4, hint: '拆分页面或合并要点' },
  team_grid: {
    field: 'items',
    max: 4,
    hint: '≤4 人的平铺团队用 team_grid；组织架构/汇报关系请改用 org_chart，更多成员请拆页',
  },
  before_after: { field: 'items', max: 2, hint: '拆分页面' },
  timeline_horizontal: {
    field: 'items',
    max: 5,
    hint: '多阶段路线图请改用 roadmap（2–5 阶段 × 每阶段 1–4 项）或拆页',
  },
  agenda: { field: 'items', max: 6, hint: '拆分页面或改用 roadmap' },
  data_table: { field: 'items', max: 8, hint: '拆分页面或改用 roadmap/org_chart' },
  image_grid: { field: 'images', max: 4, hint: '拆分页面或减少图片' },
}

export function fixedLayoutCapacityOf(layout: string): FixedLayoutCapacity | undefined {
  return FIXED_LAYOUT_CAPACITY[layout]
}

export interface FixedCapacityWarning {
  layout: string
  capacity: number
  inputCount: number
  droppedCount: number
}

export function fixedLayoutCapacityInfo(
  page: { items?: unknown[]; images?: unknown[]; productImages?: unknown[] },
  layout: string,
): FixedCapacityWarning | null {
  const cap = FIXED_LAYOUT_CAPACITY[layout]
  if (!cap) return null
  let count = 0
  if (cap.field === 'items') count = Array.isArray(page.items) ? page.items.length : 0
  else {
    const images = Array.isArray(page.images) ? page.images.filter(Boolean) : []
    count = images.length > 0 ? images.length : (page.productImages?.filter(Boolean).length ?? 0)
  }
  if (count <= cap.max) return null
  return { layout, capacity: cap.max, inputCount: count, droppedCount: count - cap.max }
}

export function fixedLayoutCapacityNote(
  page: { items?: unknown[]; images?: unknown[]; productImages?: unknown[] },
  layout: string,
  index: number,
): string | null {
  const cap = FIXED_LAYOUT_CAPACITY[layout]
  if (!cap) return null
  const info = fixedLayoutCapacityInfo(page, layout)
  if (!info) return null
  let count = info.inputCount
  const dropped = info.droppedCount
  const label =
    cap.field === 'items'
      ? `版式「${layout}」容量上限 ${cap.max} 项（当前 ${count} 项）：保留前 ${cap.max} 项，丢弃 ${dropped} 项`
      : `版式「${layout}」容量上限 ${cap.max} 张图片（当前 ${count} 张）：保留前 ${cap.max} 张，丢弃 ${dropped} 张`
  return `p${index}: warning ${label}；${cap.hint}`
}

const LOW_DENSITY_LAYOUTS = new Set([
  'cover_typography_hero',
  'cover_dark_minimal',
  'cover_split_color',
  'cover_magazine',
  'cover_split_image',
  'cover_full_image_overlay',
  'section_divider',
  'quote',
  'hero_big_number',
  'closing_thank_you',
  'closing_cta',
])

export interface LayoutFitIssue {
  path: string
  message: string
}

export interface LayoutFitInput {
  layout: string
  pageRole?: string
  contentDensity?: string
  evidence?: unknown[]
  items?: unknown[]
  images?: unknown[]
  productImages?: unknown[]
}

/** P1-A：计划页内容密度/证据数与版式承载能力适配（plan 校验用 error）。 */
export function planPageFitIssues(page: LayoutFitInput, path: string): LayoutFitIssue[] {
  const issues: LayoutFitIssue[] = []
  if (page.pageRole === 'content' || page.pageRole === 'data') {
    const evidenceCount = Array.isArray(page.evidence) ? page.evidence.length : 0
    if (page.contentDensity === 'high' && LOW_DENSITY_LAYOUTS.has(page.layout))
      issues.push({
        path: `${path}.layout`,
        message: `内容密度 high 与低密度版式「${page.layout}」不匹配；请改用数据/卡片/表格版式或拆页`,
      })
    const cap = FIXED_LAYOUT_CAPACITY[page.layout]
    if (cap && evidenceCount > cap.max)
      issues.push({
        path: `${path}.evidence`,
        message: `证据 ${evidenceCount} 项超出「${page.layout}」容量上限 ${cap.max} 项；请改用 data_table 等更高容量版式或拆页`,
      })
  }
  return issues
}

/** P1-A：实际页面内容与布局容量适配（plan+pages 流程 error；旧流程不走这里）。 */
export function layoutFitIssues(page: LayoutFitInput, path: string): LayoutFitIssue[] {
  const issues: LayoutFitIssue[] = []
  const cap = FIXED_LAYOUT_CAPACITY[page.layout]
  if (cap) {
    const count =
      cap.field === 'items'
        ? Array.isArray(page.items)
          ? page.items.length
          : 0
        : (() => {
            const images = Array.isArray(page.images) ? page.images.filter(Boolean) : []
            return images.length > 0
              ? images.length
              : (page.productImages?.filter(Boolean).length ?? 0)
          })()
    if (count > cap.max) {
      const dropped = count - cap.max
      issues.push({
        path: `${path}.${cap.field === 'items' ? 'items' : 'images'}`,
        message:
          `版式「${page.layout}」容量上限 ${cap.max} ${cap.field === 'items' ? '项' : '张图片'}（当前 ${count}）：` +
          `将保留前 ${cap.max} 并丢弃 ${dropped}，版式适配不通过；请改版式或拆页（${cap.hint}）`,
      })
    }
  }
  if (page.contentDensity === 'high' && LOW_DENSITY_LAYOUTS.has(page.layout))
    issues.push({
      path: `${path}.layout`,
      message: `内容密度 high 与低密度版式「${page.layout}」不匹配；请改用数据/卡片/表格版式或拆页`,
    })
  return issues
}
