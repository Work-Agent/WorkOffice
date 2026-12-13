// ─── AI 批注弹层：WorkStudio 版本不提供 ───────────────────────────────
//
// 上游用它给选中的元素写一条 AI 修改指令。本插件不做 AI，所以触发按钮与弹层
// 都是空实现：App.tsx 的引用关系保留（类型也在这儿声明），但永远不渲染。

import type { NodeDescriptor } from '../ai/edit-queue'

export interface AnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  viewTop: number
  viewBottom: number
}

export interface AskTarget {
  id: string
  sourceId: string
  /** 元素描述（弹层卡片上的人话显示） */
  desc: NodeDescriptor
}

export function AiAskTrigger(_props: {
  getAnchorRect: () => AnchorRect | null
  onOpen: () => void
}): null {
  return null
}

export function AiAskPopover(_props: { [key: string]: unknown }): null {
  return null
}
