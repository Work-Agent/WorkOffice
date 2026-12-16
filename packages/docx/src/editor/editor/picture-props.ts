import type { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { pictureCropOf } from '@genoffice/docx-engine'

const EMU_PER_PX = 9525

/** what Size and Position shows of the selected picture */
export interface PictureGeometry {
  widthPx: number
  heightPx: number
  /** degrees clockwise, 0-359 */
  rotDeg: number
  /** a picture in a line of text keeps the turn its file gives it */
  canRotate: boolean
  /** a floating picture placed by offsets: where it is, px from what its anchor measures from */
  offsetPx: { x: number; y: number } | null
  /** a picture alone in its paragraph can stand at a preset place of the text area */
  canPreset: boolean
  /** the preset place it stands at; in the result, the one to move it to */
  preset: PicturePreset | null
  /** it floats: text wraps around it, or it lies over or under the text */
  floating: boolean
  /** the picture's bytes, for the size it was made at */
  dataUrl: string
  /** the share of those bytes the file's crop shows, each way: Word counts that part as the picture's own size */
  shownShare: { w: number; h: number }
}

/** The share of its bitmap a picture in a line of text shows each way (over 1: the crop adds space). */
export function runPictureShownShare(attrs: Record<string, unknown>): { w: number; h: number } {
  const crop = attrs.layers ? null : pictureCropOf(String(attrs.xml ?? ''))
  const share = (a: number, b: number) => (1 - a - b > 0 ? 1 - a - b : 1)
  return crop ? { w: share(crop.l, crop.r), h: share(crop.t, crop.b) } : { w: 1, h: 1 }
}

export interface PicturePreset {
  h: 'left' | 'center' | 'right'
  v: 'top' | 'center' | 'bottom'
}

const PRESET_H = ['left', 'center', 'right'] as const
const PRESET_V = ['top', 'center', 'bottom'] as const

interface Selected {
  pos: number
  inline: boolean
  attrs: Record<string, unknown>
}

function selectedPicture(editor: Editor): Selected | null {
  const sel = editor.state.selection
  if (!(sel instanceof NodeSelection)) return null
  const { node } = sel
  if (node.type.name === 'docInlineImage') return { pos: sel.from, inline: true, attrs: node.attrs }
  if (node.type.name === 'docProtected' && node.attrs.blockType === 'image')
    return { pos: sel.from, inline: false, attrs: node.attrs }
  return null
}

export function selectedPictureGeometry(editor: Editor): PictureGeometry | null {
  const picked = selectedPicture(editor)
  if (!picked) return null
  const a = picked.attrs
  const widthPx = Number(picked.inline ? a.widthPx : a.imageWidthPx)
  const heightPx = Number(picked.inline ? a.heightPx : a.imageHeightPx)
  if (!(widthPx > 0) || !(heightPx > 0)) return null
  const x = picked.inline ? a.offsetXEmu : a.imageOffsetXEmu
  const y = picked.inline ? a.offsetYEmu : a.imageOffsetYEmu
  const wrap = picked.inline ? a.wrap : a.imageWrap
  const presetH = PRESET_H.find((k) => k === a.imagePosH)
  const presetV = PRESET_V.find((k) => k === a.imagePosV)
  return {
    widthPx,
    heightPx,
    rotDeg: Number(picked.inline ? a.rotDeg : a.imageRotDeg) || 0,
    canRotate: !picked.inline,
    offsetPx:
      wrap && x != null && y != null
        ? { x: Number(x) / EMU_PER_PX, y: Number(y) / EMU_PER_PX }
        : null,
    canPreset: !picked.inline,
    preset: !picked.inline && presetH && presetV ? { h: presetH, v: presetV } : null,
    floating: !!wrap,
    dataUrl: String((picked.inline ? a.dataUrl : a.imageDataUrl) ?? ''),
    shownShare: picked.inline ? runPictureShownShare(a) : { w: 1, h: 1 },
  }
}

/** Size and Position's OK: the picture takes the size, turn and place in one undo step. */
export function applyPictureGeometry(editor: Editor, next: PictureGeometry): boolean {
  const picked = selectedPicture(editor)
  if (!picked || !editor.isEditable) return false
  const widthPx = Math.max(1, Math.round(next.widthPx))
  const heightPx = Math.max(1, Math.round(next.heightPx))
  const rot = ((Math.round(next.rotDeg) % 360) + 360) % 360 || null
  const offset = next.offsetPx
    ? {
        x: Math.round(next.offsetPx.x * EMU_PER_PX),
        y: Math.round(next.offsetPx.y * EMU_PER_PX),
      }
    : null
  const preset = picked.inline ? null : next.preset
  const attrs = picked.inline
    ? {
        ...picked.attrs,
        widthPx,
        heightPx,
        ...(offset ? { offsetXEmu: offset.x, offsetYEmu: offset.y } : {}),
      }
    : {
        ...picked.attrs,
        imageWidthPx: widthPx,
        imageHeightPx: heightPx,
        imageRotDeg: rot,
        ...(preset
          ? {
              // the same place the Position gallery gives
              imageWrap: preset.h === 'right' ? 'square-right' : 'square-left',
              imagePosH: preset.h,
              imagePosV: preset.v,
              // what the save writes the pair against, so the page shows it there before a reopen
              imageRelH: 'margin',
              imageRelV: 'margin',
              imageOffsetXEmu: null,
              imageOffsetYEmu: null,
            }
          : offset
            ? { imageOffsetXEmu: offset.x, imageOffsetYEmu: offset.y }
            : {}),
      }
  const { state, view } = editor
  const tr = state.tr.setNodeMarkup(picked.pos, undefined, attrs)
  view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, picked.pos)))
  return true
}

