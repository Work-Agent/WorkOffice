import { openPptx, patchedElementXml, savePptx, type OpenedPptx } from '@genoffice/pptx-engine'
import {
  applyBlipStyle,
  type ImageStyle,
  type ImageStyleSpec,
} from '../shared/image-effects'

export type { ImageStyle, ImageStyleSpec }
export { applyBlipStyle, blipEffectNodes, normalizeImageStyle } from '../shared/image-effects'

const INK_NAME = 'aislides-ink'

/** Apply per-page styles to every non-ink picture; returns new bytes only when changed. */
export async function applyImageStyles(
  bytes: Uint8Array,
  specs: readonly ImageStyleSpec[],
): Promise<Uint8Array> {
  if (specs.length === 0) return bytes
  const opened: OpenedPptx = await openPptx(bytes)
  let changed = false
  for (const { page, style } of specs) {
    const slide = opened.deck.slides[page]
    if (!slide) continue
    for (const element of slide.elements) {
      const picture = element as typeof element & {
        type: string
        name?: string
        duotone?: [string, string]
        lum?: { bright: number; contrast: number }
        anchor: { originalXml: string }
      }
      if (picture.type !== 'picture') continue
      if (picture.name?.startsWith(INK_NAME)) continue
      // patchedElementXml bakes pending model edits (e.g. the cover-crop srcRect) into XML;
      // clearing the dirty flags afterwards makes savePptx keep our byte slice verbatim.
      const current = patchedElementXml(element as Parameters<typeof patchedElementXml>[0])
      const next = applyBlipStyle(current, style)
      if (next === current) continue
      picture.anchor.originalXml = next
      const dirty = element as typeof element & {
        dirty?: boolean
        dirtyTransform?: boolean
        dirtyFill?: boolean
        dirtyStroke?: boolean
        dirtySrcRect?: boolean
        dirtyPPr?: unknown
      }
      dirty.dirty = dirty.dirtyTransform = dirty.dirtyFill = dirty.dirtyStroke = false
      dirty.dirtySrcRect = false
      dirty.dirtyPPr = undefined
      if (style.duotone) picture.duotone = style.duotone
      else delete picture.duotone
      if (style.brightness !== undefined || style.contrast !== undefined)
        picture.lum = { bright: style.brightness ?? 0, contrast: style.contrast ?? 0 }
      else delete picture.lum
      slide.structureDirty = true
      changed = true
    }
  }
  return changed ? savePptx(opened) : bytes
}
