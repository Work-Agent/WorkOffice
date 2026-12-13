// ─── 元素级 AI 编辑队列：WorkStudio 版本不提供 AI ──────────────────────
//
// 上游用它在 AI 面板里排队「给选中元素写一条修改指令」。本插件不做 AI，
// 但 App.tsx 仍然按原样引用这些类型与纯函数（弹层是空实现、永远不渲染），
// 所以这里只保留**编译与数据结构**需要的最小面，文案一律用中文静态串，
// 不引 AI 专属的 i18n shard（i18n/ai、i18n/panes 的 ai* 键）。

import type { RenderNode } from '@genoffice/pptx-render'

export const EDIT_QUEUE_MAX = 10
export const EDIT_INSTRUCTION_MAX = 500

export type EditQueueStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

/** 队列里一条记录的锚点（只存 id，不存坐标） */
export interface EditTargetRef {
  id: string
  sourceId?: string
  durableId?: string
}

/** 元素的人话描述（弹层卡片上显示） */
export interface NodeDescriptor {
  type: string
  /** 元素自己文字的第一行（有的话） */
  text?: string
  /** 同一段文字的另一种读法（可编辑区/编辑器外显示） */
  readText?: string
}

export interface EditQueueItem {
  key: string
  slideIndex: number
  targets: EditTargetRef[]
  instruction: string
  status: EditQueueStatus
  result?: string
}

export interface ResolvedItem {
  ok: boolean
  item: EditQueueItem
  index: number
  slideIndex: number
  nodes: RenderNode[]
  reason?: string
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

export function anchorId(node: RenderNode): string {
  return node.sourceId
}

export function describeNode(node: RenderNode): NodeDescriptor {
  const raw = (node as unknown as { text?: unknown }).text
  const text = typeof raw === 'string' ? raw.trim().split('\n')[0] : undefined
  return text ? { type: node.type, text } : { type: node.type }
}

export function buildSelectionInstruction(
  slideIndex: number,
  targets: ReadonlyArray<{ id: string; desc: NodeDescriptor }>,
  instruction: string,
): string {
  const list = targets.map((target) => `- ${target.id}（${target.desc.type}）`).join('\n')
  return `第 ${slideIndex + 1} 页，选中的 ${targets.length} 个对象：\n${list}\n\n指令：${instruction}`
}

export function resolveQueueItem(slides: readonly unknown[], item: EditQueueItem): ResolvedItem {
  // 不做 AI：只要页还在就算解析成功（锚点校验交给真正的编辑器事务）
  const index = Number.isInteger(item.slideIndex) ? item.slideIndex : -1
  if (index < 0 || index >= slides.length) return { ok: false, item, index, slideIndex: index, nodes: [], reason: 'deleted' }
  return { ok: true, item, index, slideIndex: index, nodes: [] }
}
