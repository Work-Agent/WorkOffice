/** Literal Office search. Compatibility forms are folded without losing the original offsets. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

type Range = { start: number; end: number }

const ASCII_WITH_SINGLE_SPACES = /^(?:[\x21-\x7e]+(?: [\x21-\x7e]+)*)?$/u

function project(text: string, matchCase: boolean, offsets?: { starts: number[]; ends: number[] }): string {
  let folded = ''
  let previous = ''
  let space: Range | undefined
  let softHyphen = false
  const append = (part: string, start: number, end: number): void => {
    folded += part
    if (offsets) {
      for (let i = 0; i < part.length; i++) {
        offsets.starts.push(start)
        offsets.ends.push(end)
      }
    }
  }

  for (const match of text.matchAll(/\s+|\P{M}\p{M}*|\p{M}+/gu)) {
    const segment = match[0]
    const start = match.index
    const end = start + segment.length
    if (/^\s/u.test(segment)) {
      space = { start, end }
      continue
    }
    if (segment === '\u00ad') {
      softHyphen = true
      continue
    }

    let part = segment.normalize('NFKC').replace(/[\u2010\u2011]/gu, '-')
    if (!matchCase) part = part.toLowerCase()
    if (space && previous) {
      const lineBreak = /[\r\n]/u.test(text.slice(space.start, space.end))
      // A model such as QL-\n820 keeps its visible hyphen. A line break
      // after a discretionary soft hyphen rejoins the word without one.
      const wrappedModel = lineBreak && /^[a-z0-9]-$/iu.test(folded.slice(-2)) && /^\d/u.test(part)
      const wrappedWord = lineBreak && softHyphen && /\p{L}$/u.test(previous) && /^\p{L}/u.test(part)
      if (!wrappedModel && !wrappedWord && !(CJK.test(previous) && CJK.test(part))) {
        append(' ', space.start, space.end)
      }
    }
    space = undefined
    softHyphen = false
    append(part, start, end)
    previous = part
  }
  return folded
}

export function normalizeSearchText(text: string, matchCase = false): string {
  return ASCII_WITH_SINGLE_SPACES.test(text) ? (matchCase ? text : text.toLowerCase()) : project(text, matchCase)
}

export function* literalSearchRanges(text: string, needle: string, matchCase = false): Generator<Range> {
  if (!needle) return
  const offsets = ASCII_WITH_SINGLE_SPACES.test(text) ? undefined : { starts: [] as number[], ends: [] as number[] }
  const folded = offsets ? project(text, matchCase, offsets) : matchCase ? text : text.toLowerCase()
  let from = 0
  let previousEnd = -1
  for (;;) {
    const at = folded.indexOf(needle, from)
    if (at === -1) return
    const start = offsets ? offsets.starts[at]! : at
    const end = offsets ? offsets.ends[at + needle.length - 1]! : at + needle.length
    from = at + needle.length
    if (start < previousEnd) continue
    previousEnd = end
    yield { start, end }
  }
}

export function wholeWordAt(text: string, start: number, end: number): boolean {
  const isWord = (ch: string | undefined): boolean =>
    !!ch && !CJK.test(ch) && /[\p{L}\p{N}\p{M}_]/u.test(ch)
  return (
    (!isWord(text[start - 1]) || !isWord(text[start])) &&
    (!isWord(text[end]) || !isWord(text[end - 1]))
  )
}

export function searchSnippet(text: string, start: number, end: number, before = 60, after = 120): string {
  const left = Math.max(0, start - before)
  const right = Math.min(text.length, end + after)
  return (left > 0 ? '…' : '') +
    text.slice(left, right).replace(/\s+/gu, ' ') +
    (right < text.length ? '…' : '')
}
