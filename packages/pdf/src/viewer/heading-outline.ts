// ─── 标题式大纲（没有书签时的兜底） ─────────────────────────────────
//
// 算法直接取当前 pin 的上游 renderer/heading-outline.ts（按 R2 不复制）：
// 没有嵌入式书签时，把字号明显大于正文的文本行当标题、字号层级 → 嵌套。
// 上游节点形状是 { title, dest, items }，本地查看器用 { id, title, page,
// depth, children }；这里只做形状转换，不维护第二套启发式。

import type { PDFDocumentProxy } from 'pdfjs-dist'
import { buildHeadingOutline as buildUpstreamOutline } from '@pdf/renderer/heading-outline'
import type { OutlineNode } from './outline'

export { collectLines, destTop, outlineFromLines } from '@pdf/renderer/heading-outline'

/** 上游节点（只取转换需要的字段）。 */
interface UpstreamNode {
  title?: string
  dest?: unknown
  items?: UpstreamNode[]
}

/** 上游节点 → 查看器节点：dest[0] 是 0-based 页索引。 */
export function toOutlineNodes(nodes: readonly UpstreamNode[]): OutlineNode[] {
  let count = 0
  const walk = (list: readonly UpstreamNode[], depth: number): OutlineNode[] =>
    list.map((node) => {
      const dest = node.dest
      const page =
        Array.isArray(dest) && typeof dest[0] === 'number' && Number.isFinite(dest[0])
          ? Math.max(1, Math.round(dest[0]) + 1)
          : null
      count += 1
      return {
        id: `heading-${count}`,
        title: (node.title ?? '').replace(/\s+/g, ' ').trim() || '—',
        page,
        depth,
        children: node.items?.length ? walk(node.items, depth + 1) : [],
      }
    })
  return walk(nodes, 0)
}

/** 扫描文档文本层，生成标题大纲；没有可用结构时返回 null。 */
export async function buildHeadingOutline(
  doc: PDFDocumentProxy,
  cancelled: () => boolean = () => false,
): Promise<OutlineNode[] | null> {
  const nodes = await buildUpstreamOutline(doc, cancelled)
  if (!nodes) return null
  return toOutlineNodes(nodes)
}
