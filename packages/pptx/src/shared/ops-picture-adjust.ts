// ─── 自定义 op：setPictureAdjust（图片格式的校正 / 重新着色） ─────────
//
// 当前 pin 的 pptx-ops 没有"按图写 blip 效果"的 op（上游 `formatPicture` 是
// pin 之后才有的），而 `<a:lum>` / `<a:duotone>` / `<a:grayscl>` / `<a:biLevel>`
// 的解析与渲染在 pin 上已经齐全 —— 这里只补写入口，走同一套 register/runTxn
// 事务与 undo 栈（页面与引擎共用）。
//
// 落盘方式与引擎 setPictureOpacity 一致：对 `<a:blip>` 做字节手术并写回
// `anchor.originalXml`（图片的 spPr 不会从模型重新生成，模型字段只供渲染回读）。

import { patchedElementXml, type OpenedPptx, type Slide } from '@genoffice/pptx-engine'
import { GuidedError, register } from '@genoffice/pptx-ops'
import { applyPictureAdjust, normalizePictureAdjust, type PictureAdjust } from './picture-adjust'

export const PICTURE_ADJUST_OP = 'setPictureAdjust'

interface PictureElementLike {
  id: string
  type: string
  anchor: { originalXml: string }
  duotone?: [string, string]
  lum?: { bright: number; contrast: number }
  biLevel?: number
  dirty?: boolean
  dirtyTransform?: boolean
  dirtyFill?: boolean
  dirtyStroke?: boolean
  dirtySrcRect?: boolean
  dirtyPPr?: unknown
}

function pictureOf(slide: Slide | undefined, sourceId: unknown): PictureElementLike {
  if (!slide) throw new GuidedError(`op "${PICTURE_ADJUST_OP}": no such slide.`)
  const el = slide.elements.find((e) => e.id === String(sourceId)) as PictureElementLike | undefined
  if (!el || el.type !== 'picture')
    throw new GuidedError(
      `op "${PICTURE_ADJUST_OP}": element "${String(sourceId)}" is not a picture on this slide.`,
    )
  return el
}

/** Write one picture's 校正/重新着色 into its blip; false when nothing changed. */
export function setPictureAdjust(
  slide: Slide,
  sourceId: string,
  adjust: PictureAdjust,
): boolean {
  const el = pictureOf(slide, sourceId)
  const current = patchedElementXml(el as Parameters<typeof patchedElementXml>[0])
  const next = applyPictureAdjust(current, adjust)
  if (next === current) return false
  el.dirty = el.dirtyTransform = el.dirtyFill = el.dirtyStroke = false
  el.dirtySrcRect = false
  el.dirtyPPr = undefined
  el.anchor.originalXml = next
  // 渲染树从模型读效果：灰度落成黑→白双色调（与引擎解析 grayscl 的结果一致）
  const recolor = adjust.recolor
  if (recolor?.kind === 'gray') el.duotone = ['#000000', '#FFFFFF']
  else if (recolor?.kind === 'duotone') el.duotone = [...recolor.colors] as [string, string]
  else delete el.duotone
  if (recolor?.kind === 'blackWhite') el.biLevel = recolor.threshold
  else delete el.biLevel
  if (adjust.brightness !== 0 || adjust.contrast !== 0)
    el.lum = { bright: adjust.brightness, contrast: adjust.contrast }
  else delete el.lum
  slide.structureDirty = true
  return true
}

/** 目标：{ slide, el }（页面与引擎共用同一种寻址） */
function slideOf(opened: OpenedPptx, slide: unknown): Slide | undefined {
  const index = Number(slide)
  return Number.isInteger(index) ? opened.deck.slides[index] : undefined
}

let registered = false

/** 注册自定义 op；重复 import 只注册一次 */
export function registerPictureAdjustOp(): void {
  if (registered) return
  registered = true
  register({
    name: PICTURE_ADJUST_OP,
    validate(op, ctx) {
      const adjust = normalizePictureAdjust(op.adjust)
      if (!adjust)
        throw new GuidedError(
          `op "${PICTURE_ADJUST_OP}" needs "adjust": { brightness, contrast, recolor } ` +
            '(recolor: null | { kind: "gray" } | { kind: "blackWhite", threshold } | ' +
            '{ kind: "duotone", colors: ["#RRGGBB", "#RRGGBB"] }).',
        )
      pictureOf(slideOf(ctx.opened, op.target?.slide), op.target?.el)
    },
    apply(op, ctx) {
      const adjust = normalizePictureAdjust(op.adjust)!
      const el = pictureOf(slideOf(ctx.opened, op.target?.slide), op.target?.el)
      const slide = slideOf(ctx.opened, op.target?.slide)!
      setPictureAdjust(slide, el.id, adjust)
      return { op, after: adjust }
    },
  })
}

// 模块加载即注册：页面（host.ts）、引擎与测试共用同一个 pptx-ops 注册表，
// 谁先 import 谁完成注册（重复 import 只注册一次）。
registerPictureAdjustOp()
