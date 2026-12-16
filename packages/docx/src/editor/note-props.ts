/**
 * 脚注 / 尾注选项（引用 ▸ 插入脚注 组 → 脚注和尾注对话框）。
 *
 * UI 只是 Word 的那个对话框；落盘走 `word/settings.xml` 的 `w:footnotePr` /
 * `w:endnotePr`（引擎 pin 能解析成 `NoteProps`，但保存面没有写入口，见
 * `settings-blocks.ts` 的说明）。编号格式同时影响正文里的上标记号，所以应用后
 * 还要让标记重新渲染（`refreshNoteMarks`）。
 */
import type { Editor } from '@tiptap/core'
import type { NoteProps } from '@genoffice/docx-engine'
import { formatNoteNumber, setNoteNumFmts, type NoteKind } from './note-format'
import { writeSettingsBlock } from './settings-blocks'
import { renumber } from './ai/note-ops'

export type NotePos = 'pageBottom' | 'beneathText' | 'sectEnd' | 'docEnd'
export type NoteRestart = 'continuous' | 'eachSect' | 'eachPage'

/** 对话框的一页（脚注或尾注） */
export interface NotePropsValue {
  pos: NotePos
  numFmt: string
  numStart: number
  numRestart: NoteRestart
}

/** settings.xml 里该元素之后可能出现的元素（CT_Settings 顺序） */
const NOTE_SUCCESSORS = ['compat', 'docVars', 'rsids', 'mathPr'] as const

/** Word 的默认值：脚注页底、阿拉伯数字；尾注文档结尾、小写罗马数字 */
export function defaultNoteProps(kind: NoteKind): NotePropsValue {
  return {
    pos: kind === 'footnote' ? 'pageBottom' : 'docEnd',
    numFmt: kind === 'footnote' ? 'decimal' : 'lowerRoman',
    numStart: 1,
    numRestart: 'continuous',
  }
}

/** 已解析的设置（含缺省）→ 对话框值 */
export function notePropsValue(kind: NoteKind, props: NoteProps | undefined): NotePropsValue {
  const defaults = defaultNoteProps(kind)
  return {
    pos: props?.pos ?? defaults.pos,
    numFmt: props?.numFmt ?? defaults.numFmt,
    numStart: props?.numStart ?? defaults.numStart,
    numRestart: props?.numRestart ?? defaults.numRestart,
  }
}

/** 对话框值 → NoteProps（与默认值相同的字段不写，保持文件精简） */
export function notePropsOf(value: NotePropsValue, kind: NoteKind): NoteProps {
  const defaults = defaultNoteProps(kind)
  const out: NoteProps = { pos: value.pos }
  if (value.numFmt !== defaults.numFmt) out.numFmt = value.numFmt
  if (value.numStart !== defaults.numStart) out.numStart = value.numStart
  if (value.numRestart !== defaults.numRestart) out.numRestart = value.numRestart
  return out
}

/** NoteProps → `<w:footnotePr>` / `<w:endnotePr>` 元素 */
export function notePropsXml(kind: NoteKind, props: NoteProps): string {
  const tag = kind === 'footnote' ? 'footnotePr' : 'endnotePr'
  const parts: string[] = []
  if (props.pos) parts.push(`<w:pos w:val="${props.pos}"/>`)
  if (props.numFmt) parts.push(`<w:numFmt w:val="${props.numFmt}"/>`)
  if (props.numStart !== undefined && props.numStart !== 1)
    parts.push(`<w:numStart w:val="${Math.max(1, Math.round(props.numStart))}"/>`)
  if (props.numRestart && props.numRestart !== 'continuous')
    parts.push(`<w:numRestart w:val="${props.numRestart}"/>`)
  return parts.length > 0 ? `<w:${tag}>${parts.join('')}</w:${tag}>` : ''
}

/** 对话框值相对基准的变化字段（按节应用时只写变了的字段；位置是文档级的，不写入节） */
export function notePropsDelta(
  base: NotePropsValues,
  next: NotePropsValues,
): { footnote: Partial<NotePropsValue>; endnote: Partial<NotePropsValue> } {
  const one = (kind: NoteKind): Partial<NotePropsValue> => {
    const out: Partial<NotePropsValue> = {}
    if (next[kind].numFmt !== base[kind].numFmt) out.numFmt = next[kind].numFmt
    if (next[kind].numStart !== base[kind].numStart) out.numStart = next[kind].numStart
    if (next[kind].numRestart !== base[kind].numRestart) out.numRestart = next[kind].numRestart
    return out
  }
  return { footnote: one('footnote'), endnote: one('endnote') }
}

/** 文档级基准 + 节自己的 delta → 该节重排/显示用的值 */
export function mergeSectionNoteProps(
  base: NotePropsValues,
  delta: { footnote?: Partial<NotePropsValue>; endnote?: Partial<NotePropsValue> },
): NotePropsValues {
  return {
    footnote: { ...base.footnote, ...(delta.footnote ?? {}) },
    endnote: { ...base.endnote, ...(delta.endnote ?? {}) },
  }
}

/** 对话框 delta → 写进该节 sectPr 的 NoteProps（只包含 delta 里的字段） */
export function sectionNotePropsOf(delta: Partial<NotePropsValue> | undefined): NoteProps {
  const out: NoteProps = {}
  if (!delta) return out
  if (delta.numFmt !== undefined) out.numFmt = delta.numFmt
  if (delta.numStart !== undefined) out.numStart = delta.numStart
  if (delta.numRestart !== undefined) out.numRestart = delta.numRestart
  return out
}

/** 一页设置（脚注与尾注各一份，App 的 state 与保存上下文都用它） */
export interface NotePropsValues {
  footnote: NotePropsValue
  endnote: NotePropsValue
}

/** 把两页设置写进 settings.xml（空设置 = 删除该元素） */
export function applyNoteProps(
  xml: string,
  footnote: NoteProps | null,
  endnote: NoteProps | null,
): string {
  let out = writeSettingsBlock(
    xml,
    'footnotePr',
    footnote ? notePropsXml('footnote', footnote) || null : null,
    NOTE_SUCCESSORS,
  )
  out = writeSettingsBlock(
    out,
    'endnotePr',
    endnote ? notePropsXml('endnote', endnote) || null : null,
    NOTE_SUCCESSORS,
  )
  return out
}

/**
 * 让正文里的脚注/尾注上标按新设置重画：先按起始编号重排（连续编号时），
 * 再给每个引用节点换一个 attrs 对象，ProseMirror 才会重跑 renderHTML
 * （它按 attrs 的引用判断节点是否变化）。
 */
export function refreshNoteMarks(
  editor: Editor,
  props?: { footnote?: NoteProps | null; endnote?: NoteProps | null },
): void {
  const { state, view } = editor
  const tr = state.tr
  if (props) {
    for (const kind of ['footnote', 'endnote'] as const) {
      const next = props[kind]
      // continuous numbering restarts from w:numStart; per-section / per-page
      // restarting needs the layout, so those keep the numbers parsed from the file
      if (next && next.numRestart === undefined) renumber(tr, kind, next.numStart ?? 1)
    }
  }
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'docNoteRef') return true
    tr.setNodeMarkup(pos, undefined, { ...node.attrs })
    return true
  })
  if (tr.steps.length > 0) view.dispatch(tr)
}

/** 应用时同步模块级的编号格式（标记渲染读它），再重画标记 */
export function applyNotePropsToEditor(
  editor: Editor,
  props: { footnote: NoteProps | null; endnote: NoteProps | null },
): void {
  setNoteNumFmts({
    footnote: props.footnote ?? undefined,
    endnote: props.endnote ?? undefined,
  })
  refreshNoteMarks(editor, props)
}

/** 编号格式选项：Word 的编号格式列表里文档常用的这些 */
export const NOTE_NUM_FORMATS = [
  'decimal',
  'lowerRoman',
  'upperRoman',
  'lowerLetter',
  'upperLetter',
  'chicago',
  'ideographDigital',
  'decimalEnclosedCircle',
] as const

/** 一个编号样例，给下拉框直接看效果 */
export function noteNumSample(fmt: string, n = 3): string {
  return formatNoteNumber(fmt, n)
}

/** 位置选项（按种类的可用值） */
export function notePosOptions(kind: NoteKind): NotePos[] {
  return kind === 'footnote' ? ['pageBottom', 'beneathText'] : ['docEnd', 'sectEnd']
}

export const NOTE_RESTARTS: readonly NoteRestart[] = ['continuous', 'eachSect', 'eachPage']
