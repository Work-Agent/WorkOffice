// ─── 页面节奏检查：连续同版式 / 纯文字页 ─────────────────────────────
//
// 这不是审美判断，只抓两类明显问题：
//   - 连续 3 页同一版式（视觉上像复制粘贴）；
//   - 纯项目符号页超过 5 条（信息密度过高，缺视觉焦点）。
//
// 只在高层页面（layout + 内容）上工作；低层 elements 页面跳过。

import type { DesignPage } from './layouts'

export interface RhythmFinding {
  page: number
  level: 'warning'
  message: string
}

function bodyCount(page: DesignPage): number {
  if (Array.isArray(page.body)) return page.body.filter((line) => line.trim()).length
  return page.body?.trim() ? 1 : 0
}

function hasVisual(page: DesignPage): boolean {
  if (page.image || (page.images?.length ?? 0) > 0) return true
  if ((page.productImages?.length ?? 0) > 0) return true
  if (page.nativeChart || page.nativeTable) return true
  return (page.items ?? []).some((item) => Boolean(item.value?.trim() || item.title?.trim()))
}

const VISUAL_LAYOUTS = new Set([
  'chart_with_insight',
  'data_table',
  'image_grid',
  'left_text_right_image',
  'full_image_text_overlay',
  'kpi_cards_row',
  'hero_big_number',
  'timeline_horizontal',
  'before_after',
  'team_grid',
  'quote',
])

/** 页级节奏 warning；与 pages 检查一起返回。 */
export function rhythmFindings(pages: readonly unknown[]): RhythmFinding[] {
  const out: RhythmFinding[] = []
  let lastLayout = ''
  let streak = 0

  pages.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const page = raw as DesignPage
    if (Array.isArray(page.elements)) return

    const layout = page.layout ?? ''
    if (layout && layout === lastLayout) streak += 1
    else {
      lastLayout = layout
      streak = 1
    }
    if (streak === 3)
      out.push({
        page: index,
        level: 'warning',
        message: `版式 ${layout} 连续出现 3 页；换构图或插入章节/引用页`,
      })

    const textOnly = !hasVisual(page) && !VISUAL_LAYOUTS.has(layout)
    if (layout === 'title_and_bullets' && bodyCount(page) >= 5)
      out.push({
        page: index,
        level: 'warning',
        message: `纯项目符号页有 ${bodyCount(page)} 条；拆页，或改用图表/图片/大数字`,
      })
    else if (textOnly && bodyCount(page) >= 5 && (layout === 'title_and_bullets' || layout === ''))
      out.push({
        page: index,
        level: 'warning',
        message: '本页只有文字、信息密度偏高；给一个视觉焦点（图/图表/大数字）',
      })
    else if (textOnly && bodyCount(page) >= 3 && (layout === 'title_and_bullets' || layout === ''))
      out.push({
        page: index,
        level: 'warning',
        message: `本页 ${bodyCount(page)} 条文字没有视觉焦点；加图/图表/大数字，或压到 1–2 条`,
      })
  })
  return out
}
