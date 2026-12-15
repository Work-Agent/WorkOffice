/**
 * 链接与域（插入 ▸ 链接与域…）：文档里的链接域（INCLUDETEXT / INCLUDEPICTURE / LINK）
 * 与超链接，收集它们的源、类型、锁定状态，并支持「断开链接」「立即更新（标 dirty）」。
 *
 * 本机读不到外部链接源（宿主没有给文件读取通道），所以「立即更新」只把域标成
 * `w:dirty="true"`，Word 打开时会重取内容；「断开链接」把域段落换成它的结果文本。
 */
import type { Editor } from '@tiptap/core'
import { unlinkFieldsXml, type Block } from '@genoffice/docx-engine'
import { xmlOfNode } from './editor/toc-update'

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
