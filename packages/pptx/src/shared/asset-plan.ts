// ─── 素材计划投影：给助手/UI 看的每页素材状态 ─────────────────────────
//
// 不下载图片，只回答：这页需不需要图、已有几张、缺不缺、有没有图注、
// 该拿什么词去检索。搜索/生成由宿主能力提供，这里只负责计划。

import { IMAGE_LAYOUTS, hasCaption, imagesOf } from './assets'
import type { DesignPage } from './layouts'

export interface AssetPlanPage {
  page: number
  layout: string
  requiresImage: boolean
  images: string[]
  missing: boolean
  hasCaption: boolean
  /** 本页的检索词（来自 page.imageQueries）；空数组表示不该检索。 */
  queries: string[]
  warnings: string[]
}

export function assetPlanOf(
  pages: readonly unknown[],
  brandProductImages: readonly string[] = [],
): AssetPlanPage[] {
  return pages.map((raw, page) => {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as DesignPage) : {}
    const layout = value.layout ?? ''
    const own = imagesOf(value)
    const images = own.length > 0 ? own : [...brandProductImages]
    const requiresImage = IMAGE_LAYOUTS.has(layout)
    const missing = requiresImage && images.length === 0
    const queries = (value.imageQueries ?? [])
      .map((query) => String(query).trim())
      .filter((query) => query.length > 0)
    const warnings: string[] = []
    if (missing) warnings.push(`版式 ${layout} 需要图片；补 image/images 或改用无图版式`)
    if (missing && queries.length === 0)
      warnings.push('缺图且没有 imageQueries：先用 sources 检索，或改用无图版式')
    if (layout === 'image_grid' && images.length > 0 && images.length < 2)
      warnings.push('image_grid 至少需要 2 张图')
    if (images.length > 4) warnings.push('单页图片超过 4 张，建议拆页')
    if (images.length > 0 && !hasCaption(value)) warnings.push('有图但缺图注/来源')
    return {
      page,
      layout,
      requiresImage,
      images,
      missing,
      hasCaption: hasCaption(value),
      queries,
      warnings,
    }
  })
}
