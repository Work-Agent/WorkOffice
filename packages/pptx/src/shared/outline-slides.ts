// ─── 导入大纲：把 outline 条目一页页插进 deck ─────────────────────────
//
// 与 GenOffice 主进程同一套规则：优先用「标题和内容」版式，版式没有的占位符
// （比如只有 Blank 的空白稿）用文本框补；每一步单独提交，因为 ops 是拿事务开始前
// 的 deck 校验的。

import { listSlideLayouts, type OpenedPptx } from '@genoffice/pptx-engine'
import type { TxnRequest } from '@genoffice/pptx-ops'
import { outlineLayoutPath, outlinePlaceholders, type OutlineSlide } from './outline-import'

export function insertOutlineSlides(
  opened: OpenedPptx,
  first: number,
  outline: readonly OutlineSlide[],
  run: (ops: TxnRequest['ops']) => boolean,
): 'ok' | 'failed' {
  const layout = outlineLayoutPath(listSlideLayouts(opened.archive))
  const done = outline.every((item, j) => {
    const index = first + j
    const after = { slide: index - 1 }
    if (!layout) {
      const boxes = textBoxes(opened, index, item)
      return run([{ op: 'addBlankSlide', target: after }]) && (boxes.length === 0 || run(boxes))
    }
    if (!run([{ op: 'addSlideWithLayout', target: after, layout }])) return false
    const { title, body } = outlinePlaceholders(opened.deck.slides[index]?.elements ?? [])
    const boxes = textBoxes(opened, index, item, { title: !title, body: !body })
    if (boxes.length > 0 && !run(boxes)) return false
    if (title && item.title) {
      const paragraphs = [{ runs: [{ text: item.title }] }]
      if (!run([{ op: 'setText', target: { slide: index, el: title }, paragraphs }])) return false
    }
    if (!body || item.bullets.length === 0) return true
    const paragraphs = item.bullets.map((b) => ({ runs: [{ text: b.text }], level: b.level }))
    return run([{ op: 'setText', target: { slide: index, el: body }, paragraphs }])
  })
  return done ? 'ok' : 'failed'
}

const TITLE_PT = 40
const BODY_PT = 24

function textBoxes(
  opened: OpenedPptx,
  index: number,
  item: OutlineSlide,
  want = { title: true, body: true },
): TxnRequest['ops'] {
  const { cx, cy } = opened.deck.size
  const x = Math.round(cx * 0.06)
  const width = cx - 2 * x
  const target = { slide: index }
  const ops: TxnRequest['ops'] = []
  if (want.title && item.title)
    ops.push({
      op: 'addElement',
      target,
      kind: 'textbox',
      offset: { x, y: Math.round(cy * 0.06), cx: width, cy: Math.round(cy * 0.16) },
      paragraphs: [{ runs: [{ text: item.title, fontSize: TITLE_PT }] }],
    })
  if (want.body && item.bullets.length > 0)
    ops.push({
      op: 'addElement',
      target,
      kind: 'textbox',
      offset: { x, y: Math.round(cy * 0.26), cx: width, cy: Math.round(cy * 0.66) },
      paragraphs: item.bullets.map((b) => ({
        runs: [{ text: b.text, fontSize: Math.max(BODY_PT - 2 * b.level, 14) }],
        level: b.level,
        bullet: { type: 'char', char: '\u2022' },
      })),
    })
  return ops
}
