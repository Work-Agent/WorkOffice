/**
 * 排序（开始 ▸ 段落 ▸ 排序 / 表格布局 ▸ 数据 ▸ 排序）。
 *
 * 移植自上游 `apps/docs/src/renderer/editor/sort-paragraphs.ts`（pin 里没有这个文件），
 * 去掉上游 HEAD 才有的「修订记录下的排序」分支（`activeTracking` / `withRowRecord`），
 * 其余比较规则与范围判定保持一致：
 *   - 表格：按列排序选中的行（单元格选区）或整张表；有合并单元格时拒绝；
 *   - 段落：排序选区（或全文）的顶层段落，键可取整段或分隔符后的第 n 个域。
 */
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { NodeSelection, type EditorState } from '@tiptap/pm/state'
import { CellSelection, TableMap, selectedRect } from '@tiptap/pm/tables'

export type SortBy = 'text' | 'number' | 'date'

export interface SortKey {
  /** 0 是整段；n 是分隔后的第 n 个域，或表格的第 n 列 */
  field: number
  by: SortBy
  descending: boolean
}

export interface SortOptions {
  keys: readonly SortKey[]
  /** 第一段/第一行是标题，留在原地 */
  header: boolean
  /** 段落按什么分域；表格的域就是它的单元格 */
  separator: string
  caseSensitive: boolean
}

export const MAX_SORT_KEYS = 3

/** 对话框要摆的东西：表格的行，或段落的文本 */
export type SortScope =
  | { kind: 'table'; rows: string[][] }
  | { kind: 'paragraphs'; texts: string[] }

export type SortRefusal = 'needsParagraphs' | 'mergedCells'

/** 文本里的第一个数字；没有数字的排前面（Word 如此） */
const numberOf = (text: string): number => {
  const match = /-?\d+(?:[.,]\d+)?/.exec(text)
  return match ? Number(match[0].replace(',', '.')) : -Infinity
}

const dateOf = (text: string): number => {
  const time = Date.parse(text.trim())
  return Number.isNaN(time) ? -Infinity : time
}

const order = (a: number, b: number): number => (a === b ? 0 : a < b ? -1 : 1)

export function compareParagraphs(by: SortBy, a: string, b: string, caseSensitive = false): number {
  if (by === 'number') return order(numberOf(a), numberOf(b))
  if (by === 'date') return order(dateOf(a), dateOf(b))
  return a.localeCompare(b, undefined, { sensitivity: caseSensitive ? 'variant' : 'base' })
}

/** `[整段, 域 1, 域 2, …]`：键的 field 就是下标 */
export function sortFields(text: string, separator: string): string[] {
  return [text, ...(separator ? text.split(separator) : [text])]
}

/** 第一个分出胜负的键说了算；所有键都相同则保持原顺序 */
export function compareByKeys(
  keys: readonly SortKey[],
  a: readonly string[],
  b: readonly string[],
  caseSensitive = false,
): number {
  for (const key of keys) {
    const result = compareParagraphs(key.by, a[key.field] ?? '', b[key.field] ?? '', caseSensitive)
    if (result !== 0) return key.descending ? -result : result
  }
  return 0
}

interface Block {
  node: PmNode
  pos: number
}

interface TableTarget {
  table: PmNode
  pos: number
  /** 要排序的行（含标题行）：`[top, bottom)` */
  top: number
  bottom: number
}

function tableDepth($pos: { depth: number; node: (depth: number) => PmNode }): number {
  for (let depth = $pos.depth; depth > 0; depth--)
    if ($pos.node(depth).type.name === 'docTable') return depth
  return -1
}

/** 包住整个选区的那张表；单元格选区只排它跨到的行 */
function tableTarget(state: EditorState): TableTarget | null {
  const { selection } = state
  if (selection instanceof NodeSelection) {
    if (selection.node.type.name !== 'docTable') return null
    return { table: selection.node, pos: selection.from, top: 0, bottom: selection.node.childCount }
  }
  const fromDepth = tableDepth(selection.$from)
  const toDepth = tableDepth(selection.$to)
  if (fromDepth < 0 || toDepth < 0) return null
  const pos = selection.$from.before(fromDepth)
  if (pos !== selection.$to.before(toDepth)) return null
  const table = selection.$from.node(fromDepth)
  if (selection instanceof CellSelection) {
    const rect = selectedRect(state)
    if (rect.bottom - rect.top >= 2) return { table, pos, top: rect.top, bottom: rect.bottom }
  }
  return { table, pos, top: 0, bottom: table.childCount }
}

/** 范围内每行都是每列一个普通单元格（没有合并） */
function unmerged({ table, top, bottom }: TableTarget): boolean {
  const { width } = TableMap.get(table)
  for (let index = top; index < bottom; index++) {
    const row = table.child(index)
    if (row.childCount !== width) return false
    for (let cell = 0; cell < row.childCount; cell++) {
      const { colspan, rowspan, mergeGap, gridGap } = row.child(cell).attrs
      if (colspan !== 1 || rowspan !== 1 || mergeGap || gridGap) return false
    }
  }
  return true
}

const cellTexts = (row: PmNode): string[] => {
  const texts: string[] = []
  row.forEach((cell) => texts.push(cell.textBetween(0, cell.content.size, ' ').trim()))
  return texts
}

function tableRows({ table, top, bottom }: TableTarget): PmNode[] {
  const rows: PmNode[] = []
  for (let index = top; index < bottom; index++) rows.push(table.child(index))
  return rows
}

/** 选区碰到的顶层段落；没有选区时取全文 */
function paragraphBlocks(state: EditorState): Block[] | null {
  const { doc, selection } = state
  const whole = selection.empty
  const blocks: Block[] = []
  let sortable = true
  doc.forEach((node, pos) => {
    const inRange = whole || (pos < selection.to && pos + node.nodeSize > selection.from)
    if (!inRange) return
    if (!node.isTextblock) sortable = false
    blocks.push({ node, pos })
  })
  return sortable ? blocks : null
}

/**
 * 对话框要为哪些键提供选项。表格在要排序的行里有合并单元格、或选区里
 * 夹着非段落的块时给出拒绝原因。
 */
export function sortScope(state: EditorState): SortScope | SortRefusal {
  const target = tableTarget(state)
  if (target) {
    if (!unmerged(target)) return 'mergedCells'
    return { kind: 'table', rows: tableRows(target).map(cellTexts) }
  }
  const blocks = paragraphBlocks(state)
  if (!blocks) return 'needsParagraphs'
  return { kind: 'paragraphs', texts: blocks.map((block) => block.node.textContent) }
}

function sorted<T>(items: readonly T[], fields: (item: T) => string[], options: SortOptions): T[] {
  const head = options.header ? items.slice(0, 1) : []
  const keyed = items.slice(head.length).map((item) => ({ item, fields: fields(item) }))
  keyed.sort((a, b) => compareByKeys(options.keys, a.fields, b.fields, options.caseSensitive))
  return [...head, ...keyed.map((entry) => entry.item)]
}

function sortTableRows(editor: Editor, target: TableTarget, options: SortOptions): boolean {
  const rows = tableRows(target)
  if (rows.length - (options.header ? 1 : 0) < 2) return false
  const next = sorted(rows, (row) => ['', ...cellTexts(row)], options)
  if (next.every((row, index) => row === rows[index])) return true
  const { state } = editor
  const { table, pos } = target
  const all: PmNode[] = []
  table.forEach((row) => all.push(row))
  all.splice(target.top, rows.length, ...next)
  const tr = state.tr.replaceWith(
    pos,
    pos + table.nodeSize,
    // 行带着自己的单元格：保存时整张表重写，而不是逐段改文本
    table.type.create({ ...table.attrs, originalStructure: null }, all, table.marks),
  )
  editor.view.dispatch(tr.scrollIntoView())
  return true
}

function sortParagraphBlocks(editor: Editor, blocks: Block[], options: SortOptions): boolean {
  if (blocks.length - (options.header ? 1 : 0) < 2) return false
  const next = sorted(
    blocks.map((block) => block.node),
    (node) => sortFields(node.textContent, options.separator),
    options,
  )
  if (next.every((node, index) => node === blocks[index].node)) return true
  const from = blocks[0].pos
  const last = blocks[blocks.length - 1]
  editor.view.dispatch(
    editor.state.tr.replaceWith(from, last.pos + last.node.nodeSize, next).scrollIntoView(),
  )
  return true
}

/**
 * 排序选区的表格行，或选区（未选区时全文）里的段落。成功返回 null，
 * 没动则返回原因。
 */
export function sortSelection(editor: Editor, options: SortOptions): SortRefusal | null {
  const target = tableTarget(editor.state)
  if (target) {
    if (!unmerged(target)) return 'mergedCells'
    return sortTableRows(editor, target, options) ? null : 'needsParagraphs'
  }
  const blocks = paragraphBlocks(editor.state)
  return blocks && sortParagraphBlocks(editor, blocks, options) ? null : 'needsParagraphs'
}
