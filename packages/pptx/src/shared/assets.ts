// ─── 素材计划检查：没有素材计划时，版式会静默退回纯文字 ─────────────
//
// 这里只看高层页面输入（layout + image/images + caption/footnote），
// 不下载图片、不判断图片内容。目标是提前报出“这页需要图但没有图/
// 有图但没有说明”，而不是替模型选图。

import type { DesignPage } from './layouts'

export interface AssetFinding {
  page: number
  level: 'warning'
  message: string
}

/** 这些版式有图片位；没图会回退到无图变体或卡片。 */
export const IMAGE_LAYOUTS = new Set([
  'cover_split_image',
  'cover_full_image_overlay',
  'left_text_right_image',
  'full_image_text_overlay',
  'image_grid',
])

export function imagesOf(page: DesignPage): string[] {
  const list = Array.isArray(page.images) ? page.images.filter(Boolean) : []
  if (page.image) list.unshift(page.image)
  return [...new Set(list)]
}

export function hasCaption(page: DesignPage): boolean {
  if (page.imageCaption?.trim()) return true
  if (page.footnote?.trim()) return true
  return (page.items ?? []).some((item) => Boolean(item.title?.trim() || item.note?.trim()))
}

/** 页级素材 warning；与 pages 检查一起返回。Brand Kit 产品图可作为图片位后备。 */
export function assetFindings(
  pages: readonly unknown[],
  brandProductImages: readonly string[] = [],
): AssetFinding[] {
  const out: AssetFinding[] = []
  pages.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const page = raw as DesignPage
    if (Array.isArray(page.elements)) return // 低层 spec 自己负责素材
    const layout = page.layout ?? ''
    const ownImages = imagesOf(page)
    const images = ownImages.length > 0 ? ownImages : [...brandProductImages]
    const needImage = IMAGE_LAYOUTS.has(layout)

    if (layout === 'image_grid' && images.length > 0 && images.length < 2)
      out.push({ page: index, level: 'warning', message: 'image_grid 至少需要 2 张图；当前只有 1 张' })
    if (needImage && images.length === 0)
      out.push({
        page: index,
        level: 'warning',
        message: `版式 ${layout} 需要图片但没给 image/images；会回退到无图变体或卡片`,
      })
    if (images.length > 4)
      out.push({ page: index, level: 'warning', message: `本页 ${images.length} 张图，建议最多 4 张` })
    if (images.length > 0 && !hasCaption(page))
      out.push({
        page: index,
        level: 'warning',
        message: '有图片但没有 imageCaption / items 标题 / footnote；补来源或图注',
      })
  })
  return out
}
