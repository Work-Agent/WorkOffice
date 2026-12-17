/** Persisted AutoCorrect switches (Tools → AutoCorrect Options…), read on every keystroke. */
export const AUTOCORRECT_KEY = 'aidocs.autocorrect'

export const AUTOCORRECT_RULES = [
  'smartQuotes',
  'dashes',
  'autoLists',
  'symbols',
  'ordinals',
  'capitalize',
  'dateStyle',
  'defineStyles',
] as const

export type AutocorrectRule = (typeof AUTOCORRECT_RULES)[number]

// Word's defaults, except sentence capitalization: it misfires on CJK-mixed
// and technical text often enough that we leave it opt-in
export const AUTOCORRECT_DEFAULTS: Record<AutocorrectRule, boolean> = {
  smartQuotes: true,
  dashes: true,
  autoLists: true,
  symbols: true,
  ordinals: true,
  capitalize: false,
  dateStyle: false,
  defineStyles: false,
}

function readStored(): Partial<Record<AutocorrectRule, boolean>> {
  try {
    const raw = globalThis.localStorage?.getItem(AUTOCORRECT_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<AutocorrectRule, boolean>) : {}
  } catch {
    return {}
  }
}

export function autocorrectPrefs(): Record<AutocorrectRule, boolean> {
  const stored = readStored()
  const out = { ...AUTOCORRECT_DEFAULTS }
  for (const rule of AUTOCORRECT_RULES) {
    if (typeof stored[rule] === 'boolean') out[rule] = stored[rule]
  }
  return out
}

export function autocorrectEnabled(rule: AutocorrectRule): boolean {
  return autocorrectPrefs()[rule]
}

export function setAutocorrectPref(rule: AutocorrectRule, on: boolean): void {
  const next = { ...readStored(), [rule]: on }
  try {
    globalThis.localStorage?.setItem(AUTOCORRECT_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable: the switch just doesn't persist */
  }
}

export function resetAutocorrectPrefs(): void {
  try {
    globalThis.localStorage?.removeItem(AUTOCORRECT_KEY)
  } catch {
    /* ignore */
  }
}

// ─── 自定义替换表（键入时自动替换） ─────────────────────────────────

const REPLACEMENTS_KEY = 'docx.autocorrectReplacements'

export interface CustomReplacement {
  from: string
  to: string
}

export function customReplacements(): CustomReplacement[] {
  try {
    const raw = globalThis.localStorage?.getItem(REPLACEMENTS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (x): x is CustomReplacement =>
        !!x &&
        typeof (x as CustomReplacement).from === 'string' &&
        (x as CustomReplacement).from !== '' &&
        typeof (x as CustomReplacement).to === 'string',
    )
  } catch {
    return []
  }
}

export function saveCustomReplacements(list: readonly CustomReplacement[]): void {
  try {
    globalThis.localStorage?.setItem(REPLACEMENTS_KEY, JSON.stringify(list))
  } catch {
    /* 存储不可用 */
  }
}

/** 新增一条：同 from 覆盖旧的一条 */
export function addCustomReplacement(from: string, to: string): CustomReplacement[] {
  const f = from.trim()
  const t = to.trim()
  const current = customReplacements()
  if (!f || !t) return current
  const next = [...current.filter((r) => r.from !== f), { from: f, to: t }].sort((a, b) =>
    a.from.localeCompare(b.from),
  )
  saveCustomReplacements(next)
  return next
}

export function removeCustomReplacement(from: string): CustomReplacement[] {
  const next = customReplacements().filter((r) => r.from !== from)
  saveCustomReplacements(next)
  return next
}


// ─── 公式自动更正（Math AutoCorrect） ───────────────────────────────

const LISTS_KEY = 'aidocs.autocorrect.lists'
const EQUATION_KEY = 'aidocs.autocorrect.equation'

/** [typed, replacement, the replacement's formatted HTML when it was kept as formatted text] */
export type ReplaceEntry = [from: string, to: string, html?: string]

export const DEFAULT_MATH_ENTRIES: ReplaceEntry[] = [
  ['...', '\u2026'],
  ['->', '\u2192'],
  ['<=', '\u2264'],
  ['>=', '\u2265'],
  ['+-', '\u00b1'],
  ['-+', '\u2213'],
  ['~=', '\u2245'],
  ['<<', '\u226a'],
  ['>>', '\u226b'],
  ['!!', '\u203c'],
  ['\\aleph', '\u2135'],
  ['\\alpha', '\u03b1'],
  ['\\angle', '\u2220'],
  ['\\angstrom', '\u00c5'],
  ['\\approx', '\u2248'],
  ['\\ast', '\u2217'],
  ['\\because', '\u2235'],
  ['\\beta', '\u03b2'],
  ['\\beth', '\u2136'],
  ['\\bot', '\u22a5'],
  ['\\box', '\u25a1'],
  ['\\bullet', '\u2219'],
  ['\\cap', '\u2229'],
  ['\\cbrt', '\u221b'],
  ['\\cdot', '\u22c5'],
  ['\\cdots', '\u22ef'],
  ['\\chi', '\u03c7'],
  ['\\circ', '\u2218'],
  ['\\cong', '\u2245'],
  ['\\coprod', '\u2210'],
  ['\\cup', '\u222a'],
  ['\\dagger', '\u2020'],
  ['\\dashv', '\u22a3'],
  ['\\ddagger', '\u2021'],
  ['\\ddots', '\u22f1'],
  ['\\degree', '\u00b0'],
  ['\\delta', '\u03b4'],
  ['\\Delta', '\u0394'],
  ['\\diamond', '\u22c4'],
  ['\\div', '\u00f7'],
  ['\\dots', '\u2026'],
  ['\\doubleC', '\u2102'],
  ['\\doubleN', '\u2115'],
  ['\\doubleQ', '\u211a'],
  ['\\doubleR', '\u211d'],
  ['\\doubleZ', '\u2124'],
  ['\\downarrow', '\u2193'],
  ['\\Downarrow', '\u21d3'],
  ['\\ell', '\u2113'],
  ['\\emptyset', '\u2205'],
  ['\\epsilon', '\u03f5'],
  ['\\equiv', '\u2261'],
  ['\\eta', '\u03b7'],
  ['\\exists', '\u2203'],
  ['\\forall', '\u2200'],
  ['\\gamma', '\u03b3'],
  ['\\Gamma', '\u0393'],
  ['\\ge', '\u2265'],
  ['\\geq', '\u2265'],
  ['\\gets', '\u2190'],
  ['\\gg', '\u226b'],
  ['\\hbar', '\u210f'],
  ['\\hookleftarrow', '\u21a9'],
  ['\\hookrightarrow', '\u21aa'],
  ['\\iiint', '\u222d'],
  ['\\iint', '\u222c'],
  ['\\Im', '\u2111'],
  ['\\imath', '\u0131'],
  ['\\in', '\u2208'],
  ['\\infty', '\u221e'],
  ['\\int', '\u222b'],
  ['\\iota', '\u03b9'],
  ['\\kappa', '\u03ba'],
  ['\\lambda', '\u03bb'],
  ['\\Lambda', '\u039b'],
  ['\\langle', '\u27e8'],
  ['\\lceil', '\u2308'],
  ['\\ldots', '\u2026'],
  ['\\le', '\u2264'],
  ['\\leftarrow', '\u2190'],
  ['\\Leftarrow', '\u21d0'],
  ['\\leftrightarrow', '\u2194'],
  ['\\Leftrightarrow', '\u21d4'],
  ['\\leq', '\u2264'],
  ['\\lfloor', '\u230a'],
  ['\\ll', '\u226a'],
  ['\\mapsto', '\u21a6'],
  ['\\models', '\u22a8'],
  ['\\mp', '\u2213'],
  ['\\mu', '\u03bc'],
  ['\\nabla', '\u2207'],
  ['\\ne', '\u2260'],
  ['\\nearrow', '\u2197'],
  ['\\neg', '\u00ac'],
  ['\\neq', '\u2260'],
  ['\\ni', '\u220b'],
  ['\\notin', '\u2209'],
  ['\\nu', '\u03bd'],
  ['\\nwarrow', '\u2196'],
  ['\\odot', '\u2299'],
  ['\\oint', '\u222e'],
  ['\\omega', '\u03c9'],
  ['\\Omega', '\u03a9'],
  ['\\ominus', '\u2296'],
  ['\\oplus', '\u2295'],
  ['\\otimes', '\u2297'],
  ['\\parallel', '\u2225'],
  ['\\partial', '\u2202'],
  ['\\perp', '\u22a5'],
  ['\\phi', '\u03d5'],
  ['\\Phi', '\u03a6'],
  ['\\pi', '\u03c0'],
  ['\\Pi', '\u03a0'],
  ['\\pm', '\u00b1'],
  ['\\prec', '\u227a'],
  ['\\prod', '\u220f'],
  ['\\propto', '\u221d'],
  ['\\psi', '\u03c8'],
  ['\\Psi', '\u03a8'],
  ['\\qdrt', '\u221c'],
  ['\\rangle', '\u27e9'],
  ['\\rceil', '\u2309'],
  ['\\Re', '\u211c'],
  ['\\rfloor', '\u230b'],
  ['\\rho', '\u03c1'],
  ['\\rightarrow', '\u2192'],
  ['\\Rightarrow', '\u21d2'],
  ['\\searrow', '\u2198'],
  ['\\setminus', '\u2216'],
  ['\\sigma', '\u03c3'],
  ['\\Sigma', '\u03a3'],
  ['\\sim', '\u223c'],
  ['\\simeq', '\u2243'],
  ['\\sqrt', '\u221a'],
  ['\\star', '\u22c6'],
  ['\\subset', '\u2282'],
  ['\\subseteq', '\u2286'],
  ['\\succ', '\u227b'],
  ['\\sum', '\u2211'],
  ['\\superset', '\u2283'],
  ['\\superseteq', '\u2287'],
  ['\\swarrow', '\u2199'],
  ['\\tau', '\u03c4'],
  ['\\therefore', '\u2234'],
  ['\\theta', '\u03b8'],
  ['\\Theta', '\u0398'],
  ['\\times', '\u00d7'],
  ['\\to', '\u2192'],
  ['\\top', '\u22a4'],
  ['\\uparrow', '\u2191'],
  ['\\Uparrow', '\u21d1'],
  ['\\updownarrow', '\u2195'],
  ['\\upsilon', '\u03c5'],
  ['\\Upsilon', '\u03a5'],
  ['\\varepsilon', '\u03b5'],
  ['\\varphi', '\u03c6'],
  ['\\varpi', '\u03d6'],
  ['\\varrho', '\u03f1'],
  ['\\varsigma', '\u03c2'],
  ['\\vartheta', '\u03d1'],
  ['\\vdash', '\u22a2'],
  ['\\vdots', '\u22ee'],
  ['\\vee', '\u2228'],
  ['\\wedge', '\u2227'],
  ['\\wp', '\u2118'],
  ['\\xi', '\u03be'],
  ['\\Xi', '\u039e'],
  ['\\zeta', '\u03b6'],
]

/** names an equation sets upright when they are typed without a backslash */
export const DEFAULT_MATH_FUNCTIONS = [
  'arccos',
  'arccot',
  'arccsc',
  'arcsec',
  'arcsin',
  'arctan',
  'arg',
  'cos',
  'cosh',
  'cot',
  'coth',
  'csc',
  'csch',
  'deg',
  'det',
  'dim',
  'exp',
  'gcd',
  'hom',
  'inf',
  'ker',
  'lg',
  'lim',
  'ln',
  'log',
  'max',
  'min',
  'Pr',
  'sec',
  'sech',
  'sin',
  'sinh',
  'sup',
  'tan',
  'tanh',
]


export interface AutocorrectLists {
  replace: ReplaceEntry[]
  math: ReplaceEntry[]
  firstLetter: string[]
  initialCaps: string[]
  functions: string[]
}

export type AutocorrectListName = keyof AutocorrectLists

const LIST_DEFAULTS: AutocorrectLists = {
  replace: [],
  math: DEFAULT_MATH_ENTRIES,
  firstLetter: [],
  initialCaps: [],
  functions: DEFAULT_MATH_FUNCTIONS,
}

const isEntry = (v: unknown): v is ReplaceEntry =>
  Array.isArray(v) &&
  (v.length === 2 || v.length === 3) &&
  v.every((part) => typeof part === 'string')

function readJson(key: string): Record<string, unknown> {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch {
    /* storage unavailable: the setting just doesn't persist */
  }
}

let listsCache: { raw: string | null; lists: AutocorrectLists } | null = null

/** the lists as edited in the dialog; one never edited is the built-in one */
export function autocorrectLists(): AutocorrectLists {
  let raw: string | null = null
  try {
    raw = globalThis.localStorage?.getItem(LISTS_KEY) ?? null
  } catch {
    /* built-in lists */
  }
  if (listsCache && listsCache.raw === raw) return listsCache.lists
  const stored = readJson(LISTS_KEY)
  const entries = (name: 'replace' | 'math') => {
    const v = stored[name]
    return Array.isArray(v) ? v.filter(isEntry) : LIST_DEFAULTS[name]
  }
  const words = (name: 'firstLetter' | 'initialCaps' | 'functions') => {
    const v = stored[name]
    return Array.isArray(v)
      ? v.filter((w): w is string => typeof w === 'string')
      : LIST_DEFAULTS[name]
  }
  const lists = {
    replace: entries('replace'),
    math: entries('math'),
    firstLetter: words('firstLetter'),
    initialCaps: words('initialCaps'),
    functions: words('functions'),
  }
  listsCache = { raw, lists }
  return lists
}

/** Word's equation AutoCorrect switches: on by default, math-inside on */
export function equationAutocorrectPref(name: 'enabled' | 'mathInside'): boolean {
  const stored = readJson(EQUATION_KEY)
  const v = stored[name]
  if (typeof v === 'boolean') return v
  return true
}
