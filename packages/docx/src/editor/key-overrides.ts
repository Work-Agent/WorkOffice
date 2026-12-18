/**
 * 自定义键盘（文件 ▸ 选项 ▸ 自定义键盘；快捷键对话框里的「编辑」）：
 * 给窗口级快捷键改绑（存本机 localStorage），以及平台写法的归一化/显示。
 *
 * `shortcuts.ts` 是「命令 → 默认键位」的唯一清单；这里只在其上加一层用户覆盖：
 *   - `effectiveChord(def)`：覆盖后的键位（没有覆盖就是默认）；
 *   - `chordFromEvent(e)` / `normalizeChord(text)`：把按键事件与任何平台写法
 *     归一成同一个字符串（`Ctrl+Alt+Shift+Meta+Key`），比较才可靠；
 *   - `setKeyOverride/resetKeyOverride/resetAllKeyOverrides`：改绑与复位；
 *   - `chordOwner`：冲突检测（同一键位只能属于一个命令）；
 *   - `runKeyOverride`：App 的窗口 keydown 处理入口——按下的键命中某个覆盖时
 *     执行对应动作并返回 true（随后内置分支对已覆盖的 id 让路）。
 */
import { SHORTCUTS, shortcutKeys, type ShortcutDef } from './shortcuts'

const KEY = 'docx.keyOverrides'

const IS_MAC = (() => {
  try {
    return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)
  } catch {
    return false
  }
})()

/** 可在对话框里改绑的命令（窗口级 keydown 处理的那批） */
export const OVERRIDABLE_IDS = [
  'save',
  'find',
  'replace',
  'goto',
  'font-dialog',
  'paragraph-dialog',
  'link',
  'align-left',
  'align-center',
  'align-right',
  'align-justify',
  'spacing-1',
  'spacing-15',
  'spacing-2',
  'style-normal',
  'style-h1',
  'style-h2',
  'style-h3',
  'formatting-marks',
  'track-changes',
  'word-count',
  'update-fields',
  'toggle-field-codes',
  'comment',
] as const

export type OverridableId = (typeof OVERRIDABLE_IDS)[number]

const OVERRIDABLE_SET: ReadonlySet<string> = new Set(OVERRIDABLE_IDS)

export function isOverridable(id: string): boolean {
  return OVERRIDABLE_SET.has(id)
}

const MOD_ALIASES: Record<string, string> = {
  '⌘': 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  win: 'Meta',
  super: 'Meta',
  '⌃': 'Ctrl',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  '⌥': 'Alt',
  alt: 'Alt',
  option: 'Alt',
  '⇧': 'Shift',
  shift: 'Shift',
}

const KEY_ALIASES: Record<string, string> = {
  '␣': 'Space',
  space: 'Space',
  '⏎': 'Enter',
  '↩': 'Enter',
  enter: 'Enter',
  return: 'Enter',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
  '←': 'ArrowLeft',
  '→': 'ArrowRight',
  '⌫': 'Backspace',
  backspace: 'Backspace',
  '⇥': 'Tab',
  tab: 'Tab',
  '.': '.',
  ',': ',',
  '/': '/',
  ';': ';',
  '=': '=',
  '[': '[',
  ']': ']',
  '-': '-',
  '`': '`',
  "'": "'",
}

function keyToken(raw: string): string | null {
  const token = raw.trim()
  if (!token) return null
  const alias = KEY_ALIASES[token] ?? KEY_ALIASES[token.toLowerCase()]
  if (alias) return alias
  if (/^f\d{1,2}$/i.test(token)) return token.toUpperCase()
  if (token.length === 1) return token.toUpperCase()
  return null
}

/** 平台写法（⌘S / Ctrl+Shift+S / ⇧F3 …）→ 归一化键位；认不出返回 null */
export function normalizeChord(text: string): string | null {
  let raw = text.trim()
  if (!raw) return null
  const mods = new Set<string>()
  // Mac 写法把修饰符字形写在最前面（'⇧⌘S'、'⌥⇧⌘V'）：先把打头的修饰符吃掉
  while (raw.length > 0 && /[⇧⌃⌥⌘]/.test(raw[0]!)) {
    const glyph = raw[0]!
    mods.add(MOD_ALIASES[glyph]!)
    raw = raw.slice(1)
  }
  const parts = raw
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  let key: string | null = null
  for (const part of parts) {
    const mod = MOD_ALIASES[part] ?? MOD_ALIASES[part.toLowerCase()]
    if (mod) {
      mods.add(mod)
      continue
    }
    const k = keyToken(part)
    if (k) {
      key = k
      continue
    }
    return null
  }
  if (!key) return null
  const out: string[] = []
  for (const m of ['Ctrl', 'Alt', 'Shift', 'Meta']) if (mods.has(m)) out.push(m)
  out.push(key)
  return out.join('+')
}

const CODE_KEYS: Record<string, string> = {
  Period: '.',
  Comma: ',',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
}

/** 键盘事件 → 归一化键位（与 normalizeChord 同一套写法） */
export function chordFromEvent(e: {
  code?: string
  key?: string
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
}): string | null {
  let key: string | null = null
  const code = e.code ?? ''
  const letter = /^Key([A-Z])$/.exec(code)
  const digit = /^Digit(\d)$/.exec(code)
  if (letter) key = letter[1]
  else if (digit) key = digit[1]
  else if (/^F\d{1,2}$/.test(code)) key = code
  else if (CODE_KEYS[code]) key = CODE_KEYS[code]
  else if (e.key && e.key.length === 1) key = e.key.toUpperCase()
  if (!key) return null
  const out: string[] = []
  if (e.ctrlKey) out.push('Ctrl')
  if (e.altKey) out.push('Alt')
  if (e.shiftKey) out.push('Shift')
  if (e.metaKey) out.push('Meta')
  out.push(key)
  return out.join('+')
}

/** 归一化键位 → 本平台的显示写法 */
export function displayChord(chord: string): string {
  const norm = normalizeChord(chord) ?? chord
  const parts = norm.split('+')
  const key = parts[parts.length - 1]
  const mods = new Set(parts.slice(0, -1))
  if (IS_MAC) {
    return (
      (mods.has('Shift') ? '⇧' : '') +
      (mods.has('Ctrl') ? '⌃' : '') +
      (mods.has('Alt') ? '⌥' : '') +
      (mods.has('Meta') ? '⌘' : '') +
      keyDisplay(key)
    )
  }
  const out: string[] = []
  if (mods.has('Ctrl')) out.push('Ctrl')
  if (mods.has('Alt')) out.push('Alt')
  if (mods.has('Shift')) out.push('Shift')
  if (mods.has('Meta')) out.push('Win')
  out.push(keyDisplay(key))
  return out.join('+')
}

function keyDisplay(key: string): string {
  if (key === 'Space') return IS_MAC ? '␣' : 'Space'
  if (key === 'ArrowUp') return '↑'
  if (key === 'ArrowDown') return '↓'
  if (key === 'ArrowLeft') return '←'
  if (key === 'ArrowRight') return '→'
  return key
}

// ─── 存储 ────────────────────────────────────────────────────────────

let cachedRaw: string | null = null
let cached: Record<string, string> = {}

/** 用户改绑（归一化键位）；读不出来当作没有 */
let docKeyLayer: Record<string, string> | null = null
/** document Customizations key maps laid over the machine's overrides */
export function setDocumentKeyLayer(layer: Record<string, string> | null): void {
  docKeyLayer = layer
}

export function effectiveKeyOverrides(): Record<string, string> {
  const raw = keyOverrides()
  return docKeyLayer ? { ...raw, ...docKeyLayer } : raw
}

export function keyOverrides(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY) ?? ''
    if (raw === cachedRaw) return cached
    cachedRaw = raw
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    const out: Record<string, string> = {}
    if (parsed && typeof parsed === 'object') {
      for (const [id, chord] of Object.entries(parsed as Record<string, unknown>)) {
        if (!isOverridable(id) || typeof chord !== 'string') continue
        const norm = normalizeChord(chord)
        if (norm) out[id] = norm
      }
    }
    cached = out
    return out
  } catch {
    cachedRaw = null
    cached = {}
    return cached
  }
}

function store(next: Record<string, string>): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next))
  } catch {
    /* 存储不可用：本次会话内仍可用（App 每次 keydown 重读） */
  }
}

const defOf = (id: string): ShortcutDef | undefined => SHORTCUTS.find((d) => d.id === id)

/** 默认键位（归一化） */
export function defaultChord(id: string): string | null {
  const def = defOf(id)
  if (!def) return null
  const keys = shortcutKeys(def)
  // 备选写法 'A / B'：取第一个
  return normalizeChord(keys.split('/')[0] ?? keys)
}

/** 当前生效的键位（覆盖优先，否则默认） */
export function effectiveChord(def: ShortcutDef): string {
  return keyOverrides()[def.id] ?? shortcutKeys(def)
}

/** 改绑：与默认相同等于复位；返回新的覆盖表 */
export function setKeyOverride(id: string, chord: string): Record<string, string> {
  if (!isOverridable(id)) return keyOverrides()
  const norm = normalizeChord(chord)
  const next = { ...keyOverrides() }
  const def = defaultChord(id)
  if (!norm || norm === def) delete next[id]
  else next[id] = norm
  store(next)
  cachedRaw = null
  return next
}

export function resetKeyOverride(id: string): Record<string, string> {
  const next = { ...keyOverrides() }
  delete next[id]
  store(next)
  cachedRaw = null
  return next
}

export function resetAllKeyOverrides(): Record<string, string> {
  store({})
  cachedRaw = null
  return {}
}

/** 这个键位现在归谁：自定义覆盖优先，其次默认键位；没人用返回 null */
export function chordOwner(
  chord: string,
  exceptId?: string,
  overrides: Record<string, string> = keyOverrides(),
): string | null {
  const norm = normalizeChord(chord)
  if (!norm) return null
  for (const def of SHORTCUTS) {
    if (def.id === exceptId) continue
    const eff = overrides[def.id] ?? defaultChord(def.id)
    if (eff === norm) return def.id
  }
  return null
}

/**
 * App 的窗口 keydown 入口：按下的键命中某个覆盖时执行对应动作并返回 true。
 * `actions` 只需给出能执行的 id；没给动作的覆盖忽略（让内置分支照常处理）。
 */
export function runKeyOverride(
  e: KeyboardEvent,
  overrides: Record<string, string>,
  actions: Partial<Record<OverridableId, () => void>>,
): boolean {
  if (Object.keys(overrides).length === 0) return false
  const chord = chordFromEvent(e)
  if (!chord) return false
  for (const [id, bound] of Object.entries(overrides)) {
    if (bound !== chord) continue
    const run = actions[id as OverridableId]
    if (!run) continue
    e.preventDefault()
    run()
    return true
  }
  return false
}

/** 对话框里的显示：覆盖后的键位（平台写法） */
export function displayChordOf(def: ShortcutDef): string {
  const stored = keyOverrides()[def.id]
  return stored ? displayChord(stored) : shortcutKeys(def)
}
