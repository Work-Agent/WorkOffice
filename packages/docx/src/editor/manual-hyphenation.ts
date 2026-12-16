// 手动断字：加载 TeX 断字模式（hyphen 包），按段落找出可断词并插入 w:softHyphen。
// 只实现手动分行（Word 的 布局 ▸ 断字 ▸ 手动…）；自动断字的设置/显示仍走 hyphenation.ts。
import createHyphenator from 'hyphen'
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'

type PatternModule = { default: unknown }

const PATTERNS: Record<string, () => Promise<PatternModule>> = {
  'en-us': () => import('hyphen/patterns/en-us'),
  'en-gb': () => import('hyphen/patterns/en-gb'),
  de: () => import('hyphen/patterns/de-1996'),
  fr: () => import('hyphen/patterns/fr'),
  es: () => import('hyphen/patterns/es'),
  pt: () => import('hyphen/patterns/pt'),
  it: () => import('hyphen/patterns/it'),
  nl: () => import('hyphen/patterns/nl'),
}
const BRITISH = new Set(['gb', 'au', 'nz', 'ie', 'za', 'in'])

/** w:lang / 校对语言 → TeX 模式集名；没有对应模式的返回 null */
export function hyphenationDictFor(lang: string | null | undefined): string | null {
  if (!lang) return null
  const [primary, region] = lang.toLowerCase().split(/[-_]/)
  if (primary === 'en') return region && BRITISH.has(region) ? 'en-gb' : 'en-us'
  return primary in PATTERNS ? primary : null
}

const MIN_WORD = 5
const SHY = '\u00ad'
const MIN_FRAGMENTS: Readonly<Record<string, readonly [left: number, right: number]>> = {
  'en-us': [2, 3],
  'en-gb': [2, 3],
}

const hyphenators = new Map<string, (text: string) => string>()
const loading = new Map<string, Promise<boolean>>()

export function hyphenationReady(dict: string): boolean {
  return hyphenators.has(dict)
}

export function loadHyphenation(dict: string): Promise<boolean> {
  if (hyphenators.has(dict)) return Promise.resolve(true)
  const loader = PATTERNS[dict]
  if (!loader) return Promise.resolve(false)
  let pending = loading.get(dict)
  if (!pending) {
    pending = loader().then(
      (mod) => {
        hyphenators.set(dict, createHyphenator(mod.default, { minWordLength: MIN_WORD }))
        return true
      },
      () => false,
    )
    loading.set(dict, pending)
  }
  return pending
}

/** 一个词里可断的位置（字符偏移） */
export function breakPoints(dict: string, word: string): readonly number[] {
  const hyphenate = hyphenators.get(dict)
  if (!hyphenate) return []
  const out: number[] = []
  let offset = 0
  for (const ch of hyphenate(word)) {
    if (ch === SHY) out.push(offset)
    else offset += ch.length
  }
  const [left, right] = MIN_FRAGMENTS[dict] ?? [1, 1]
  return out.filter((p) => p >= left && word.length - p >= right)
}

const TOKEN_RE = /\S+/g
const LETTERS_RE = /\p{L}[\p{L}\p{M}]*/gu
// 已有软连字符或地址/编码不处理
const WHOLE_TOKEN_RE = /[\u00ad\d@/\\_]|^www\./i
const isAllCaps = (word: string) => word === word.toUpperCase() && word !== word.toLowerCase()
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

export interface ManualCandidate {
  /** 文档里的词起止位置 */
  from: number
  to: number
  text: string
  /** 可断位置（相对词首的字符偏移） */
  points: readonly number[]
}

function wordsOfText(text: string, dict: string, caps: boolean): Array<{ from: number; to: number; text: string; points: readonly number[] }> {
  const out: Array<{ from: number; to: number; text: string; points: readonly number[] }> = []
  for (const token of text.matchAll(TOKEN_RE)) {
    if (WHOLE_TOKEN_RE.test(token[0]) || UNSPACED.test(token[0])) continue
    for (const m of token[0].matchAll(LETTERS_RE)) {
      const word = m[0]
      if (word.length < MIN_WORD || (!caps && isAllCaps(word))) continue
      const points = breakPoints(dict, word)
      if (points.length === 0) continue
      const from = token.index + m.index
      out.push({ from, to: from + word.length, text: word, points })
    }
  }
  return out
}

/** 从 after 开始（按文档顺序）收集正文里可手动断字的词 */
export function manualCandidates(
  editor: Editor,
  dict: string,
  caps: boolean,
  after: number,
): ManualCandidate[] {
  if (!hyphenationReady(dict)) return []
  const out: ManualCandidate[] = []
  editor.state.doc.descendants((node: PmNode, pos) => {
    if (!node.isTextblock) return true
    const start = pos + 1
    if (!node.textContent) return false
    let text = ''
    let offset = 0
    const flush = () => {
      for (const w of wordsOfText(text, dict, caps)) {
        const from = start + offset + w.from
        if (from < after) continue
        out.push({ from, to: from + w.text.length, text: w.text, points: w.points })
      }
      text = ''
      offset = 0
    }
    node.forEach((child) => {
      const checked =
        child.isText &&
        child.text &&
        !child.marks.some(
          (m) => m.type.name === 'del' || (m.type.name === 'docTextStyle' && m.attrs.noProof),
        )
      if (!checked) {
        flush()
        return
      }
      if (!text) offset = 0
      text += child.text
    })
    flush()
    return false
  })
  return out
}

/** 在词的某个断点插入软连字符 U+00AD */
export function insertManualHyphen(editor: Editor, from: number, point: number): boolean {
  const at = from + point
  if (at < 0 || at > editor.state.doc.content.size) return false
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.insertText(SHY, at, at)
      return true
    })
    .run()
  return true
}
