// ─── OCR 文本拼接规则（CJK / 标点 / 连字符，共享纯函数） ────────────

const NO_SPACE_SCRIPT =
  /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/

export function isNoSpaceScriptChar(ch: string | undefined): boolean {
  return ch !== undefined && NO_SPACE_SCRIPT.test(ch)
}

export function endsNoSpaceScript(text: string): boolean {
  const last = [...text].pop()
  return last !== undefined && NO_SPACE_SCRIPT.test(last)
}

export function startsNoSpaceScript(text: string): boolean {
  const first = [...text][0]
  return first !== undefined && NO_SPACE_SCRIPT.test(first)
}

/** 词间分隔：用于 OCR 词流 → 搜索 / 展示文本（与既有规则保持兼容）。 */
export function wordSeparator(before: string, after: string): string {
  if (/^[,.:;!?，。；：！？、）】]/u.test(after) || /[（【(]$/u.test(before)) return ''
  if (/\p{Script=Han}$/u.test(before) && /^\p{Script=Han}/u.test(after)) return ''
  if (/[\p{L}\p{N}]$/u.test(before) && /^-$/u.test(after)) return ''
  if (/-$/u.test(before) && /^[\p{L}\p{N}]/u.test(after)) return ''
  return ' '
}

/** CJK / 泰文 / 假名之间不插入空格；韩文空格是真实空格，不在此列。 */
export function needsSpaceBetween(prevText: string, nextText: string, hasRealSeparator: boolean): boolean {
  if (!hasRealSeparator) return false
  if (endsNoSpaceScript(prevText) && startsNoSpaceScript(nextText)) return false
  return true
}

/** 行尾连字符断词：`inter-` + `national` → `international`（仅拉丁小写）。 */
export function shouldDehyphenate(prevText: string, nextText: string): boolean {
  if (!/-$/.test(prevText)) return false
  if (!/^[a-z]/.test(nextText.trim())) return false
  return /[a-z]-$/i.test(prevText)
}

export function joinOcrLines(lines: readonly string[]): string {
  let out = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (i === 0) {
      out = line
      continue
    }
    if (shouldDehyphenate(out, line)) {
      out = out.slice(0, -1) + line.trimStart()
    } else {
      out += `\n${line}`
    }
  }
  return out
}
