/**
 * 链接与域（插入 ▸ 链接与域…）：文档里的链接域（INCLUDETEXT / INCLUDEPICTURE / LINK）
 * 与超链接，收集它们的源、类型、锁定状态，并支持「断开链接」「立即更新（标 dirty）」。
 *
 * 本机读不到外部链接源（宿主没有给文件读取通道），所以「立即更新」只把域标成
 * `w:dirty="true"`，Word 打开时会重取内容；「断开链接」把域段落换成它的结果文本。
 */
import type { Editor } from '@tiptap/core'
import { Selection, TextSelection, type Transaction } from '@tiptap/pm/state'
import { editBlockLinkField, unlinkFieldsXml, type Block } from '@genoffice/docx-engine'
import { xmlOfNode } from './editor/toc-update'
import type { InsertFileNotes, InsertFileSource } from './editor/insert-file'
import { insertFileBody } from './editor/insert-file'

export type DocLinkKind = 'document' | 'picture' | 'object' | 'hyperlink'

export interface DocLink {
  /** 顶层节点位置（域段落）或 inline 节点位置（超链接） */
  pos: number
  carrier: 'field' | 'mark'
  kind: DocLinkKind
  source: string
  instr: string
  locked: boolean
}

const FIELD_RE = /^\s*(INCLUDETEXT|INCLUDEPICTURE|LINK)\b/i

function kindOf(instr: string): DocLinkKind {
  const head = /^\s*([A-Z]+)/.exec(instr)?.[1]?.toUpperCase() ?? ''
  if (head === 'INCLUDEPICTURE') return 'picture'
  if (head === 'LINK') return 'object'
  return 'document'
}

/** 指令里的源：第一个带引号的参数，否则指令名后的第一个词 */
function sourceOfInstr(instr: string): string {
  const q = /"([^"]*)"/.exec(instr)?.[1]
  if (q !== undefined) return q
  return instr.trim().split(/\s+/)[1] ?? ''
}

/** 文档里的链接：域段落（INCLUDETEXT / INCLUDEPICTURE / LINK）与超链接 mark */
export function collectDocLinks(editor: Editor, blocks: Block[]): DocLink[] {
  const out: DocLink[] = []
  editor.state.doc.forEach((node, pos) => {
    if (node.type.name !== 'docProtected') return
    const xml = xmlOfNode(node as never, blocks)
    if (!/<w:instrText\b/i.test(xml)) return
    const instrs = [...xml.matchAll(/<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>/g)].map(
      (m) => m[1] ?? '',
    )
    const instr = instrs.join('')
    if (!FIELD_RE.test(instr)) return
    out.push({
      pos,
      carrier: 'field',
      kind: kindOf(instr),
      source: sourceOfInstr(instr),
      instr: instr.trim(),
      locked: /<w:fldChar\b[^>]*\bw:fldLock="(?:1|true)"/.test(xml) || /<w:fldLock\b/.test(xml),
    })
  })
  editor.state.doc.descendants((node, pos) => {
    for (const mark of node.marks) {
      if (mark.type.name !== 'link') continue
      const href = String(mark.attrs.href ?? '')
      if (!href) continue
      out.push({
        pos,
        carrier: 'mark',
        kind: 'hyperlink',
        source: href,
        instr: '',
        locked: false,
      })
      break
    }
  })
  return out.sort((a, b) => a.pos - b.pos)
}

/** 断开链接：域段落换成结果文本（unlinkFieldsXml），超链接去掉 link mark */
export function breakDocLinks(editor: Editor, blocks: Block[], links: readonly DocLink[]): number {
  if (links.length === 0) return 0
  const tr = editor.state.tr
  let count = 0
  const fields = links.filter((l) => l.carrier === 'field').sort((a, b) => b.pos - a.pos)
  for (const link of fields) {
    const node = tr.doc.nodeAt(link.pos)
    if (!node || node.type.name !== 'docProtected') continue
    const xml = xmlOfNode(node as never, blocks)
    const plain = unlinkFieldsXml(xml)
    if (plain === xml) continue
    const text = plain.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    tr.setNodeMarkup(link.pos, undefined, {
      ...node.attrs,
      genXml: plain,
      fieldDisplay: { kind: 'text', left: text },
    })
    count++
  }
  const markCount = links.filter((l) => l.carrier === 'mark').length
  if (markCount > 0) {
    const ranges: Array<[number, number]> = []
    tr.doc.descendants((node, pos) => {
      if (!node.isText) return
      if (!node.marks.some((m) => m.type.name === 'link')) return
      const last = ranges[ranges.length - 1]
      if (last && last[1] === pos) last[1] = pos + node.nodeSize
      else ranges.push([pos, pos + node.nodeSize])
    })
    const linkType = editor.schema.marks.link
    if (linkType) for (const [from, to] of ranges) tr.removeMark(from, to, linkType)
    count += markCount
  }
  if (count > 0) editor.view.dispatch(tr)
  return count
}

/** 立即更新：锁定之外把域标成待更新（w:dirty="true"），Word 打开时重取外部内容 */
export function markDocLinksDirty(editor: Editor, blocks: Block[], links: readonly DocLink[]): number {
  const fields = links.filter((l) => l.carrier === 'field' && !l.locked).sort((a, b) => b.pos - a.pos)
  if (fields.length === 0) return 0
  const tr = editor.state.tr
  let count = 0
  for (const link of fields) {
    const node = tr.doc.nodeAt(link.pos)
    if (!node || node.type.name !== 'docProtected') continue
    const xml = xmlOfNode(node as never, blocks)
    if (/w:dirty="(?:1|true|on)"/i.test(xml)) continue
    const next = xml.replace(
      /<w:fldChar\b([^>]*\bw:fldCharType="begin")/,
      '<w:fldChar$1 w:dirty="true"',
    )
    if (next === xml) continue
    tr.setNodeMarkup(link.pos, undefined, { ...node.attrs, genXml: next })
    count++
  }
  if (count > 0) editor.view.dispatch(tr)
  return count
}

/** 把链接域指令里的源参数换成新源（不依赖引擎的 switch 解析，避免无参数开关死循环） */
function replaceLinkSourceInstr(instr: string, source: string): string {
  const head = /^\s*(INCLUDETEXT|INCLUDEPICTURE|LINK)\b/i.exec(instr)
  if (!head) return instr
  const kind = head[1].toUpperCase()
  const quoted = `"${source.replace(/\\/g, '\\\\').replace(/"/g, '')}"`
  const tokenRe = /"[^"]*"|\S+/g
  let skip = kind === 'LINK' ? 1 : 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(instr)) !== null) {
    const token = m[0]
    if (token.startsWith('\\')) {
      // 开关可能带一个参数（\* / \# / \@ / LINK 的 \f）；有则跳过下一个 token
      const letter = token[1]?.toLowerCase() ?? ''
      if ('*#@'.includes(letter) || (kind === 'LINK' && letter === 'f')) tokenRe.exec(instr)
      continue
    }
    if (skip > 0) {
      skip--
      continue
    }
    return instr.slice(0, m.index) + quoted + instr.slice(m.index + token.length)
  }
  return `${instr.trimEnd()} ${quoted} `
}

/** 更改源：文档链接改写域指令里的源文件，超链接改 href（图片/对象域同走域指令） */
export function changeDocLinkSource(
  editor: Editor,
  blocks: Block[],
  link: DocLink,
  source: string,
): boolean {
  const next = source.trim()
  if (!next) return false
  if (link.carrier === 'mark') {
    const linkType = editor.schema.marks.link
    if (!linkType) return false
    const { doc, tr } = editor.state
    let changed = false
    doc.descendants((node, pos) => {
      if (!node.isText) return
      const mark = node.marks.find((m) => m.type.name === 'link' && String(m.attrs.href ?? '') === link.source)
      if (!mark) return
      tr.addMark(pos, pos + node.nodeSize, linkType.create({ ...mark.attrs, href: next }))
      changed = true
    })
    if (changed) editor.view.dispatch(tr)
    return changed
  }
  const node = editor.state.doc.nodeAt(link.pos)
  if (!node || node.type.name !== 'docProtected') return false
  const xml = xmlOfNode(node as never, blocks)
  const instr = replaceLinkSourceInstr(link.instr, next)
  const patched = editBlockLinkField(xml, 0, { instr })
  if (!patched || patched === xml) return false
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(link.pos, undefined, { ...node.attrs, genXml: patched }),
  )
  return true
}


// ─── 插入文件：链接到文件（正文成为 INCLUDETEXT 域结果）────────────────

/** 插入文件并把插入范围包进域标记（`begin`/`end` 都是 docXeMark） */
export function insertLinkedFileBody(
  editor: Editor,
  source: InsertFileSource,
  notes: InsertFileNotes | undefined,
  instr: string,
): { leftOut: number | null; linked: boolean } {
  return insertAsLinkResult(editor, instr, () => insertFileBody(editor, source, notes))
}

/**
 * What `insert` puts into the document becomes the result of a field with
 * this instruction. `insert` returns null when it put nothing in.
 */
export function insertAsLinkResult<T>(
  editor: Editor,
  instr: string,
  insert: () => T | null,
): { leftOut: T | null; linked: boolean } {
  // where the paste put content: the range its transaction changed, followed through the
  // transactions that come after it (renumbering, list fixes), which touch other places too
  let from = Infinity
  let to = -Infinity
  const follow = ({ transaction }: { transaction: Transaction }) => {
    if (!transaction.docChanged) return
    const first = to < from
    transaction.mapping.maps.forEach((map) => {
      if (to >= from) {
        from = map.map(from, -1)
        to = map.map(to, 1)
      }
      if (first)
        map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
          from = Math.min(from, newStart)
          to = Math.max(to, newEnd)
        })
    })
  }
  editor.on('transaction', follow)
  let leftOut: T | null
  try {
    leftOut = insert()
  } finally {
    editor.off('transaction', follow)
  }
  if (leftOut === null || to < from) return { leftOut, linked: false }
  const { state } = editor
  const type = state.schema.nodes.docXeMark
  // a marker stands in text: where the content begins or ends between blocks, the opening
  // one goes to the end of the paragraph before and the closing one to the start of the next
  const inText = (pos: number, prefer: 1 | -1): number | null => {
    const $pos = state.doc.resolve(pos)
    if ($pos.parent.isTextblock) return pos
    for (const dir of [prefer, -prefer] as const) {
      const near = Selection.near($pos, dir)
      const { $from } = near
      const sameContainer =
        $from.depth === $pos.depth + 1 && $from.start($pos.depth) === $pos.start($pos.depth)
      if (near instanceof TextSelection && sameContainer) return near.from
    }
    return null
  }
  const start = inText(from, -1)
  const stop = inText(to, 1)
  if (!type || start === null || stop === null || stop < start) return { leftOut, linked: false }
  const tr = state.tr
    .insert(stop, type.create({ linkEnd: true }))
    .insert(start, type.create({ linkBegin: ` ${instr} ` }))
  editor.view.dispatch(tr.setMeta('appendedTransaction', tr))
  return { leftOut, linked: true }
}
