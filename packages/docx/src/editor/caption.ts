/**
 * 题注（引用 ▸ 题注）：标签库、插入规格、自动插入题注规则。
 *
 * 原来只有「标签下拉 + 说明」的基础插入（3 个内置标签、只有阿拉伯数字、无章节号）。
 * 这里把它补全成 Word 的题注对话框所需的逻辑：
 *   - 标签库：内置 3 个 + 本机自定义（localStorage）+ 文档里已用过的标签；
 *   - 编号：SEQ 编号格式（1,2,3 / a,b,c / A,B,C / i,ii,iii / I,II,III）、
 *     排除标签、包含章节号（`STYLEREF n \s` + 分隔符）；
 *   - 自动插入题注：表格 / 公式插入后按规则自动补一条题注（本机偏好）。
 */
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import {
  captionNumberingOfXml,
  formatSeqNumber,
  generateCaptionXml,
  SEQ_NUMBER_FORMATS,
  type Block,
  type PageNumberChapter,
  type SeqNumberFormat,
} from '@genoffice/docx-engine'
import { collectCaptions } from './commands/reference-commands'
import {
  numberingContextOf,
  renumberAfterInsert,
  textOfXml,
  unreliableSeqLabelsOf,
} from './editor/field-results'
import { xmlOfNode } from './editor/toc-update'
import { t } from './i18n/locale'

// ─── 标签库 ──────────────────────────────────────────────────────────

export const BUILT_IN_LABEL_KEYS = [
  'ribbonCaptionFigure',
  'ribbonCaptionTable',
  'ribbonCaptionEquation',
] as const

const LABELS_KEY = 'docx.captionLabels'

/** 内置标签（按当前语言） */
export function builtInCaptionLabels(): string[] {
  return BUILT_IN_LABEL_KEYS.map((k) => t(k))
}

export function customCaptionLabels(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LABELS_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  } catch {
    return []
  }
}

export function saveCustomCaptionLabels(labels: readonly string[]): void {
  try {
    localStorage.setItem(LABELS_KEY, JSON.stringify(labels))
  } catch {
    /* 存储不可用：本次会话内仍可用（调用方持有 state） */
  }
}

/** 新建标签：去空格、去重（与内置/已有标签同名时不重复加） */
export function addCaptionLabel(name: string): string[] {
  const clean = name.trim()
  const current = customCaptionLabels()
  if (!clean || builtInCaptionLabels().includes(clean) || current.includes(clean)) return current
  const next = [...current, clean]
  saveCustomCaptionLabels(next)
  return next
}

export function deleteCaptionLabel(name: string): string[] {
  const next = customCaptionLabels().filter((l) => l !== name)
  saveCustomCaptionLabels(next)
  return next
}

/** 标签下拉的完整列表：内置 + 自定义 + 文档里用过的（保序去重） */
export function allCaptionLabels(used: readonly string[]): string[] {
  const out: string[] = []
  for (const label of [...builtInCaptionLabels(), ...customCaptionLabels(), ...used]) {
    if (label && !out.includes(label)) out.push(label)
  }
  return out
}

// ─── 插入规格 ────────────────────────────────────────────────────────

/** w:chapSep 名字 → 实际分隔符 */
export const CHAPTER_SEPARATORS: Record<string, string> = {
  hyphen: '-',
  period: '.',
  colon: ':',
  emDash: '—',
  enDash: '–',
  tab: '\t',
}

export interface CaptionSpec {
  label: string
  text: string
  format: SeqNumberFormat
  excludeLabel: boolean
  /** 包含章节号（标题级别 + 分隔符）；null = 不包含 */
  chapter: PageNumberChapter | null
}

export const DEFAULT_CAPTION_SPEC: CaptionSpec = {
  label: '',
  text: '',
  format: 'ARABIC',
  excludeLabel: false,
  chapter: null,
}

export const CHAPTER_SEPARATOR_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'hyphen', label: '-' },
  { value: 'period', label: '.' },
  { value: 'colon', label: ':' },
  { value: 'emDash', label: '—' },
  { value: 'enDash', label: '–' },
]

/** 该标签现有题注的条数 + 1（自动题注 / 对话框都用它给初始编号） */
export function nextCaptionNumber(editor: Editor, blocks: Block[], label: string): number {
  return collectCaptions(editor, blocks).filter((c) => c.label === label).length + 1
}

/**
 * 插入规格 → 题注段落的 XML 与显示文本。
 * `dirty` 由调用方给（该标签的编号不是本机算出来的 → Word 打开时重排）。
 */
export function captionInsertSpec(
  spec: CaptionSpec,
  number: number,
  dirty = false,
): { xml: string; display: string } {
  const label = spec.label.trim()
  const text = spec.text.trim()
  const xml = generateCaptionXml(label, number, text, {
    format: spec.format,
    excludeLabel: spec.excludeLabel,
    chapter: spec.chapter,
    dirty,
  })
  const sep = CHAPTER_SEPARATORS[spec.chapter?.sep ?? ''] ?? '-'
  const chapterPrefix = spec.chapter ? `1${sep}` : ''
  const shown =
    (spec.excludeLabel ? '' : `${label} `) +
    `${chapterPrefix}${formatSeqNumber(number, spec.format)}` +
    (text ? ` ${text}` : '')
  return { xml, display: shown }
}

/** 文档里某个标签现有题注的编号设置（Word：同标签的题注编号方式一致） */
export function labelNumberingOf(
  editor: Editor,
  blocks: Block[],
  label: string,
): { format: SeqNumberFormat; chapter: PageNumberChapter | null } | null {
  let found: { format: SeqNumberFormat; chapter: PageNumberChapter | null } | null = null
  editor.state.doc.forEach((node) => {
    if (found) return
    if (node.type.name !== 'docProtected') return
    const hit = captionNumberingOfXml(xmlOfNode(node as never, blocks), label)
    if (hit) {
      found = { format: hit.numbering.format, chapter: hit.numbering.chapter }
    }
  })
  return found
}

export function isSeqNumberFormat(value: unknown): value is SeqNumberFormat {
  return (SEQ_NUMBER_FORMATS as readonly string[]).includes(String(value))
}

// ─── 自动插入题注 ────────────────────────────────────────────────────

export const AUTO_CAPTION_KINDS = ['table', 'equation'] as const
export type AutoCaptionKind = (typeof AUTO_CAPTION_KINDS)[number]

export interface AutoCaptionRule {
  on: boolean
  label: string
  position: 'above' | 'below'
  format: SeqNumberFormat
}

export type AutoCaptionRules = Record<AutoCaptionKind, AutoCaptionRule>

const RULES_KEY = 'docx.autoCaption'

/** Word 的默认：表格的题注在上方，公式在下方 */
export function defaultAutoCaptionRules(): AutoCaptionRules {
  return {
    table: { on: false, label: t('ribbonCaptionTable'), position: 'above', format: 'ARABIC' },
    equation: {
      on: false,
      label: t('ribbonCaptionEquation'),
      position: 'below',
      format: 'ARABIC',
    },
  }
}

export function autoCaptionRules(): AutoCaptionRules {
  const rules = defaultAutoCaptionRules()
  try {
    const stored = JSON.parse(localStorage.getItem(RULES_KEY) ?? '{}') as Partial<
      Record<AutoCaptionKind, Partial<AutoCaptionRule>>
    >
    for (const kind of AUTO_CAPTION_KINDS) {
      const s = stored?.[kind]
      if (!s || typeof s !== 'object') continue
      const label = typeof s.label === 'string' ? s.label.trim() : ''
      rules[kind] = {
        on: s.on === true,
        label: label || rules[kind].label,
        position:
          s.position === 'above' || s.position === 'below' ? s.position : rules[kind].position,
        format: isSeqNumberFormat(s.format) ? s.format : rules[kind].format,
      }
    }
  } catch {
    /* 读不出来当作没开 */
  }
  return rules
}

export function saveAutoCaptionRules(rules: AutoCaptionRules): void {
  try {
    localStorage.setItem(RULES_KEY, JSON.stringify(rules))
  } catch {
    /* 存储不可用 */
  }
}

let blocksOf: () => Block[] = () => []

/** 当前文档解析出的 blocks（题注要从原 XML 里读 SEQ 字段，App 打开文档时接上） */
export function setAutoCaptionBlocks(source: () => Block[]): void {
  blocksOf = source
}

const isKind = (node: PmNode, kind: AutoCaptionKind): boolean =>
  kind === 'table'
    ? node.type.name === 'docTable'
    : node.type.name === 'docProtected' && !!node.attrs.formulaDisplay

/**
 * 刚插入的块按规则自动补一条题注（规则关着就什么都不做）。
 * `before` 是插入前的文档。
 */
export function autoCaptionInserted(editor: Editor, kind: AutoCaptionKind, before: PmNode): boolean {
  const rule = autoCaptionRules()[kind]
  if (!rule.on) return false
  const blocks = blocksOf()
  const { doc } = editor.state
  const start = before.content.findDiffStart(doc.content)
  if (start === null || start === undefined) return false
  const old = new Set<PmNode>()
  before.forEach((child) => old.add(child))
  let pos = -1
  let size = 0
  doc.forEach((child, offset) => {
    if (pos < 0 && offset >= start && isKind(child, kind) && !old.has(child)) {
      pos = offset
      size = child.nodeSize
    }
  })
  if (pos < 0) return false
  const captions = collectCaptions(editor, blocks).filter((c) => c.label === rule.label)
  const number = captions.length + 1
  // 同标签的题注编号方式一致：现有题注带章节号，这条也带
  const last = captions.length > 0 ? doc.nodeAt(captions[captions.length - 1].pos) : null
  const chapter = last
    ? (captionNumberingOfXml(xmlOfNode(last, blocks), rule.label)?.numbering.chapter ?? null)
    : null
  const { xml, display } = captionInsertSpec(
    { label: rule.label, text: '', format: rule.format, excludeLabel: false, chapter },
    number,
    unreliableSeqLabelsOf(blocks, editor.schema, numberingContextOf(editor)).has(rule.label),
  )
  const caption = editor.schema.nodes.docProtected.create({
    docxIndex: null,
    blockType: 'passthrough',
    label: t('ribbonCaption'),
    genXml: xml,
    fieldDisplay: { kind: 'text', left: display },
  })
  const tr = editor.state.tr.insert(rule.position === 'above' ? pos : pos + size, caption)
  // 一次撤销把题注跟它跟着的块一起拿掉
  editor.view.dispatch(tr.setMeta('appendedTransaction', tr))
  renumberAfterInsert(editor, blocks)
  return true
}

/** 跑一段插入，然后按「自动插入题注」规则给新块补题注 */
export function withAutoCaption(
  editor: Editor,
  kind: AutoCaptionKind,
  insert: () => void,
): void {
  const rule = autoCaptionRules()[kind]
  if (!rule.on) {
    insert()
    return
  }
  const before = editor.state.doc
  insert()
  autoCaptionInserted(editor, kind, before)
}

/** 题注文本预览（对话框里显示「图 1 说明」用） */
export function captionDisplayText(spec: CaptionSpec, number: number): string {
  return captionInsertSpec(spec, number).display
}
