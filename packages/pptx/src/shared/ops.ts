// ─── 命令规范化（页面与执行点同源） ──────────────────────────────────
//
// 上游目录把 `setChart` 标成 not-ai-callable；本插件对模型暴露 `editChart`
// 高层字段，统一在进入 runTxn 前映射成 `setChart`。

import {
  normalizeParagraphsTypography,
  normalizeTypography,
  summarizeTypographyChanges,
  type TypographyChange,
} from './typography'

export interface PptxOp {
  op: string
  target?: { slide?: number | string; el?: string; part?: string }
  [key: string]: unknown
}

export interface NormalizedOps {
  ops: PptxOp[]
  warnings: string[]
}

export function normalizeOps(raw: unknown): NormalizedOps {
  if (!Array.isArray(raw)) return { ops: [], warnings: ['commands 不是数组'] }
  const ops: PptxOp[] = []
  const warnings: string[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      ops.push({ op: '' })
      continue
    }
    const op = { ...(item as PptxOp) }
    if (op.op === 'editChart') {
      const { op: _drop, target, ...patch } = op
      ops.push({ op: 'setChart', target, patch })
      continue
    }
    ops.push(op)
  }
  return { ops, warnings }
}

/** 这些 op 需要页面 UI / 二进制 / 剪贴板状态；无页面时整批拒绝。 */
export const PAGE_ONLY_OPS = new Set([
  'addPicture',
  'replacePicture',
  'setImageFill',
  'addMedia',
  'addNarration',
  'clearNarration',
  'addModel3d',
  'setModel3dView',
  'pasteElements',
  'pasteSlide',
  'insertSlidePptx',
  'setAnimations',
])

/** 上游注册但不对模型直接暴露的低层 op。 */
export const HIDDEN_OPS = new Set(['setChart'])

export function opNameOf(value: unknown): string {
  return String((value as { op?: unknown } | null)?.op ?? '')
}

const TEXT_OPS_WITH_TEXT = new Set(['setNotes', 'editSmartArtNode'])

/** 对 apply 命令里的可见文本做排版规范化（只改 text，不改 op 结构/其它字段）。 */
export function normalizeOpsTypography(raw: unknown[]): {
  ops: PptxOp[]
  changes: TypographyChange[]
} {
  const changes: TypographyChange[] = []
  const ops = raw.map((item) => {
    if (!item || typeof item !== 'object') return item as PptxOp
    let op = { ...(item as PptxOp) }
    if (Array.isArray(op['paragraphs'])) {
      const result = normalizeParagraphsTypography(op['paragraphs'])
      if (result.changes.length > 0) {
        changes.push(...result.changes)
        op = { ...op, paragraphs: result.paragraphs }
      }
    }
    if (TEXT_OPS_WITH_TEXT.has(op.op) && typeof op['text'] === 'string') {
      const after = normalizeTypography(op['text'])
      if (after !== op['text']) {
        changes.push({ before: op['text'], after })
        op = { ...op, text: after }
      }
    }
    return op
  })
  return { ops, changes }
}

export function typographyOpsNote(changes: readonly TypographyChange[]): string | undefined {
  if (changes.length === 0) return undefined
  return `排版规范化 ${changes.length} 处（${summarizeTypographyChanges(changes)}）`
}
