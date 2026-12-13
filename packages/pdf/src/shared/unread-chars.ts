// ─── 无法解码的字符（缺字形） ───────────────────────────────────────
//
// 字体缺少 ToUnicode 映射时，PDF.js 的文本层会给出 U+0000（或直接丢掉该
// 字形），无法解码的给 U+FFFD。只读查看器不改原文件，但需要在「复制全文 /
// 导出文本 / 搜索」时告诉用户：这些位置的字符没有读出来。
//
// 语义与上游 shared/unread-chars.ts 一致（当前 pin 没有该文件，按语义本地实现）。

// eslint-disable-next-line no-control-regex -- 控制字符正是要匹配的范围
export const UNREAD_CHAR = /^[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]$/

/** 文本里有多少个未解码字符。 */
export function countUnread(text: string): number {
  let count = 0
  for (const char of text) {
    if (UNREAD_CHAR.test(char)) count += 1
  }
  return count
}

export function hasUnread(text: string): boolean {
  return countUnread(text) > 0
}

/** 引擎/页面两次读法最多相差多少个被直接丢掉的字形。 */
const MAX_DROPPED_RUN = 2

/**
 * 用另一份读法（引擎抽取）补上页面读法里未解码的字形：
 * - 未解码字符按位置换成引擎同位置的字符；
 * - 页面整个丢掉的字形（最多连续两个）按引擎读法插回原位；
 * - 页面自己的空白与换行保持不变。
 *
 * 两份读法对不齐（不是同一段，或差异不止未解码字符）时返回 null。
 * 文本编辑层用它保证「原样」匹配；只读查看器用它做复制/导出的修复尝试。
 */
export function repairUnread(view: string, engine: string): string | null {
  const expected = [...engine].filter((char) => !/\s/.test(char))
  let index = 0
  let out = ''
  let changed = false
  for (const char of view) {
    if (/\s/.test(char)) {
      out += char
      continue
    }
    if (UNREAD_CHAR.test(char)) {
      if (index >= expected.length) return null
      out += expected[index]
      index += 1
      changed = true
      continue
    }
    if (expected[index] === char) {
      out += char
      index += 1
      continue
    }
    let skip = 1
    while (skip <= MAX_DROPPED_RUN && expected[index + skip] !== char) skip += 1
    if (skip > MAX_DROPPED_RUN || index + skip >= expected.length) return null
    out += expected.slice(index, index + skip).join('') + char
    index += skip + 1
    changed = true
  }
  const rest = expected.length - index
  if (rest > MAX_DROPPED_RUN) return null
  if (rest > 0) {
    out += expected.slice(index).join('')
    changed = true
  }
  return changed ? out : view
}
