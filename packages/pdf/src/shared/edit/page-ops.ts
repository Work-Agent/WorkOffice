// ─── 页操作：旋转 / 删除 / 重排 / 插入空白页 / 抽取 / 合并 ──────────
//
// 所有操作先规约成一份 PagePlan（新顺序 + 每个槽位来自哪份文档的哪一页），
// 再由 edit-apply 用 pdf-lib 一次性重建文档。这样：
//   - 多个操作的顺序语义确定（与用户点按顺序一致）；
//   - 页面重映射（标注页号）只算一次；
//   - 合并（额外来源文档）与本地页操作共用同一条代码路径。

export type PageOp =
  | { op: 'rotate'; pages: number[]; degrees: number }
  | { op: 'delete'; pages: number[] }
  | { op: 'move'; from: number; to: number }
  | { op: 'insertBlank'; at: number; count?: number; width?: number; height?: number }
  | { op: 'extract'; pages: number[] }
  | { op: 'order'; pages: number[] }
  | { op: 'insertAt'; at: number; doc: number }
  | { op: 'append'; doc: number }

export interface PageSlot {
  /** 0 = 当前工作文档；1..n = extras 中的第 n 份（合并）。 */
  doc: number
  /** 源文档的 1-based 页号；0 = 空白页。 */
  page: number
  /** 在源页 /Rotate 上叠加的角度（0 / 90 / 180 / 270）。 */
  rotate: number
  width?: number
  height?: number
}

export interface PagePlan {
  slots: PageSlot[]
  sourcePages: number
}

export const BLANK_PAGE_SIZE = { width: 595.28, height: 841.89 }
export const MAX_PLAN_PAGES = 5000

function normDegrees(value: number): number {
  return ((Math.round(value / 90) * 90) % 360 + 360) % 360
}

function pageSet(pages: readonly number[], sourcePages: number): Set<number> {
  const out = new Set<number>()
  for (const page of pages) {
    if (!Number.isInteger(page) || page < 1 || page > sourcePages) {
      throw new Error(`页码 ${page} 超出范围（1–${sourcePages}）`)
    }
    out.add(page)
  }
  return out
}

/**
 * 把操作序列作用到页槽上。
 *
 * `extras` 是额外来源文档的页数（合并时传入）；`extract` 允许重复页
 * （导出副本时常用），`delete` 只作用于当前工作文档的页。
 */
export function buildPagePlan(
  sourcePages: number,
  ops: readonly PageOp[],
  extras: readonly number[] = [],
): PagePlan {
  if (!Number.isInteger(sourcePages) || sourcePages < 1) {
    throw new Error(`文档页数无效：${sourcePages}`)
  }
  let slots: PageSlot[] = Array.from({ length: sourcePages }, (_value, index) => ({
    doc: 0,
    page: index + 1,
    rotate: 0,
  }))
  for (const op of ops) {
    if (op.op === 'rotate') {
      const pages = pageSet(op.pages, sourcePages)
      const delta = normDegrees(op.degrees)
      if (delta === 0) continue
      slots = slots.map((slot) =>
        slot.doc === 0 && pages.has(slot.page)
          ? { ...slot, rotate: (slot.rotate + delta) % 360 }
          : slot,
      )
    } else if (op.op === 'delete') {
      const pages = pageSet(op.pages, sourcePages)
      const next = slots.filter((slot) => !(slot.doc === 0 && pages.has(slot.page)))
      if (next.length === 0) throw new Error('不能删除全部页面')
      slots = next
    } else if (op.op === 'move') {
      const from = Math.trunc(op.from)
      const to = Math.trunc(op.to)
      if (from < 1 || from > slots.length) throw new Error(`移动源位置 ${from} 超出范围`)
      const target = Math.min(Math.max(1, to), slots.length)
      const [slot] = slots.splice(from - 1, 1)
      if (!slot) throw new Error(`移动源位置 ${from} 不存在`)
      slots.splice(target - 1, 0, slot)
    } else if (op.op === 'insertBlank') {
      const count = Math.max(1, Math.min(100, Math.trunc(op.count ?? 1)))
      const at = Math.min(Math.max(1, Math.trunc(op.at)), slots.length + 1)
      const blank: PageSlot[] = Array.from({ length: count }, () => ({
        doc: 0,
        page: 0,
        rotate: 0,
        width: op.width && op.width > 0 ? op.width : BLANK_PAGE_SIZE.width,
        height: op.height && op.height > 0 ? op.height : BLANK_PAGE_SIZE.height,
      }))
      slots.splice(at - 1, 0, ...blank)
    } else if (op.op === 'extract') {
      const pages = pageSet(op.pages, sourcePages)
      if (pages.size === 0) throw new Error('没有选择要保留的页')
      // 按给定顺序保留，允许重复（重复页 = 复制）。
      slots = op.pages.map((page) => ({ doc: 0, page, rotate: 0 }))
    } else if (op.op === 'order') {
      const pages = pageSet(op.pages, sourcePages)
      if (pages.size !== op.pages.length) throw new Error('页面顺序包含重复页')
      if (pages.size !== slots.length) {
        throw new Error(`页面顺序必须覆盖全部 ${slots.length} 页（收到 ${pages.size} 页）`)
      }
      slots = op.pages.map((page) => ({ doc: 0, page, rotate: 0 }))
    } else if (op.op === 'insertAt') {
      const pages = extras[op.doc - 1]
      if (!pages || !Number.isInteger(pages) || pages < 1) throw new Error(`插入来源 ${op.doc} 不存在`)
      const at = Math.min(Math.max(1, Math.trunc(op.at)), slots.length + 1)
      slots.splice(at - 1, 0, ...Array.from({ length: pages }, (_v, index) => ({ doc: op.doc, page: index + 1, rotate: 0 })))
    } else if (op.op === 'append') {
      const pages = extras[op.doc - 1]
      if (!pages || !Number.isInteger(pages) || pages < 1) {
        throw new Error(`合并来源 ${op.doc} 不存在`)
      }
      for (let page = 1; page <= pages; page += 1) {
        slots.push({ doc: op.doc, page, rotate: 0 })
      }
    } else {
      throw new Error(`未知页操作：${(op as { op: string }).op}`)
    }
    if (slots.length > MAX_PLAN_PAGES) {
      throw new Error(`页数超过 ${MAX_PLAN_PAGES} 张，已停止`)
    }
  }
  return { slots, sourcePages }
}

/** 旧页号 → 新页号（1-based）；被删除的页为 null。重复页取第一次出现。 */
export function pageMapOf(plan: PagePlan): Record<number, number | null> {
  const map: Record<number, number | null> = {}
  for (let page = 1; page <= plan.sourcePages; page += 1) map[page] = null
  plan.slots.forEach((slot, index) => {
    if (slot.doc !== 0 || slot.page < 1) return
    if (map[slot.page] === null) map[slot.page] = index + 1
  })
  return map
}

export interface PagePlanSummary {
  pages: number
  sourcePages: number
  deleted: number
  inserted: number
  appended: number
  rotated: number
  reordered: boolean
}

export function summarizePlan(plan: PagePlan): PagePlanSummary {
  let deleted = 0
  let inserted = 0
  let appended = 0
  let rotated = 0
  const seen = new Set<number>()
  let last = 0
  let reordered = false
  for (const slot of plan.slots) {
    if (slot.page === 0) inserted += 1
    if (slot.doc > 0) appended += 1
    if (slot.rotate % 360 !== 0) rotated += 1
    if (slot.doc === 0 && slot.page > 0) {
      seen.add(slot.page)
      if (slot.page < last) reordered = true
      last = slot.page
    }
  }
  deleted = Math.max(0, plan.sourcePages - seen.size)
  return {
    pages: plan.slots.length,
    sourcePages: plan.sourcePages,
    deleted,
    inserted,
    appended,
    rotated,
    reordered,
  }
}

export function isIdentityPlan(plan: PagePlan): boolean {
  if (plan.slots.length !== plan.sourcePages) return false
  return plan.slots.every(
    (slot, index) => slot.doc === 0 && slot.page === index + 1 && slot.rotate % 360 === 0,
  )
}

/** 页操作对话框的默认旋转序列（只允许 90 的倍数）。 */
export function nextRotation(current: number, delta = 90): number {
  return normDegrees(current + delta)
}
