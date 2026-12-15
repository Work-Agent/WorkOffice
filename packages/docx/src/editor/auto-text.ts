/**
 * 自动图文集（插入 ▸ 文本组 ▸ 自动图文集）：把一段内容存成命名条目，之后一键插入。
 *
 * 引擎 pin 没有 building-blocks（`word/glossary/document.xml`）的读写面，上游在 HEAD
 * 里做的是「本机条目 + 文档内词条」两段；这里先做本机条目（localStorage），
 * 每条存 PM slice 的 JSON（插入时按原样落回，不需要再解析 HTML），另存一段纯文本
 * 供列表预览。升级 pin 后可把存储换成 glossary 部件，对话框与插入路径不变。
 */
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { docxAutoTextBody, docxAutoTextEntries, readSections } from '@genoffice/docx-engine'
import { blocksToPmDoc, pmDocOptions, type PmNode as PmJsonNode } from './editor/convert'
import { parseDocxModel } from './parse-model'

export interface AutoTextEntry {
  name: string
  /** PM fragment JSON（节点数组）：插入时不丢格式 */
  slice: unknown
  /** 列表预览用的纯文本 */
  text: string
  /** 最近一次写入的时间（毫秒） */
  savedAt: number
  /** 'document' = 文档自带 glossary 部件里的条目（内容插入时现读，本地没有副本） */
  from?: 'document'
}

const KEY = 'docx.autoText'

const isEntry = (value: unknown): value is AutoTextEntry => {
  const e = value as Partial<AutoTextEntry> | null
  return !!e && typeof e.name === 'string' && !!e.slice && typeof e.text === 'string'
}

export function loadAutoText(): AutoTextEntry[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isEntry).sort((a, b) => b.savedAt - a.savedAt)
  } catch {
    return []
  }
}

export function saveAutoText(entries: readonly AutoTextEntry[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries))
  } catch {
    /* 存储不可用：本次会话内仍可用（调用方持有 state） */
  }
}

/** 选区 → 条目；空选区或空内容返回 null */
export function entryFromSelection(
  editor: Editor,
  name: string,
  now = Date.now(),
): AutoTextEntry | null {
  const { from, to, empty } = editor.state.selection
  if (empty || to <= from) return null
  const slice = editor.state.doc.slice(from, to)
  if (slice.size === 0) return null
  return {
    name: name.trim(),
    slice: slice.content.toJSON(),
    text: editor.state.doc.textBetween(from, to, ' '),
    savedAt: now,
  }
}

/** 名字重复时覆盖旧条目，否则追加；返回新列表（不改入参） */
export function withEntry(entries: readonly AutoTextEntry[], entry: AutoTextEntry): AutoTextEntry[] {
  return [entry, ...entries.filter((e) => e.name !== entry.name)]
}

export function withoutEntry(
  entries: readonly AutoTextEntry[],
  name: string,
): AutoTextEntry[] {
  return entries.filter((e) => e.name !== name)
}

/** 把条目插到光标处（替换选区），有格式地落回 */
export function insertAutoText(editor: Editor, entry: AutoTextEntry): boolean {
  const content = Array.isArray(entry.slice)
    ? (entry.slice as PmNode[])
    : ((entry.slice as { content?: PmNode[] } | null)?.content ?? null)
  if (!content || content.length === 0) return false
  return editor.chain().focus().insertContent(content).run()
}

/** 文档自带的自动图文集：glossary 部件（word/glossary/document.xml）里 autoTxt 画廊的条目 */
export async function documentAutoText(bytes: Uint8Array): Promise<AutoTextEntry[]> {
  try {
    return (await docxAutoTextEntries(bytes)).map((e) => ({
      name: e.name,
      slice: [],
      text: e.text,
      savedAt: 0,
      from: 'document' as const,
    }))
  } catch {
    return []
  }
}

/**
 * 把文档 glossary 里的条目插到光标处（替换选区），带原格式：
 * 单段条目按行内插，其余按块插。
 */
export async function insertDocumentAutoText(
  editor: Editor,
  bytes: Uint8Array,
  name: string,
): Promise<boolean> {
  try {
    const body = await docxAutoTextBody(bytes, name)
    if (!body) return false
    const parsed = await parseDocxModel(body.bytes)
    const doc = blocksToPmDoc(parsed.blocks, readSections(parsed), pmDocOptions(parsed), new Map())
    const blocks = (doc.content ?? []) as PmJsonNode[]
    if (blocks.length === 0) return false
    const single = blocks.length === 1 ? blocks[0] : null
    const inline =
      body.inline &&
      single !== null &&
      single.type === 'docParagraph' &&
      Array.isArray(single.content)
    const content = inline ? single!.content! : blocks
    return editor.chain().focus().insertContent(content as never).run()
  } catch {
    return false
  }
}
