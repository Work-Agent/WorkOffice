// ─── 参考文献：展示格式（本地实现） ───────────────────────────────────
//
// 为什么放在这里：上游 `@genoffice/docx-engine` 在 f444c55a 之后
// **不再从包根导出 `bibliographyLine` 与 `SourceInfo`**（`SourceInfo` 变成内部类型，
// 只剩 `ParsedDocFull['sources']` 还带着这个结构）。这两个函数只是排版用的纯字符串，
// 自己实现可以解掉升级 pin 时唯一的一处硬冲突。
//
// 数据来源保持与上游同源：`ParsedDocFull['sources']`（`customXml/b:Sources` 的解析结果），
// 所以 `BibliographySource` 不需要复制字段定义——上游加字段我们自动跟随。

import type { ParsedDocFull } from '@genoffice/docx-engine'

/** 一条书目来源，结构直接取自上游 parse 结果（不自己复述字段）。 */
export type BibliographySource = ParsedDocFull['sources'][number]

/** 文中引用，例如 `(Smith, 2024)`。 */
export function citationText(source: BibliographySource): string {
  const author = source.author || source.title
  return source.year ? `(${author}, ${source.year})` : `(${author})`
}

/** 参考文献行，简单的 APA 风格（与上游 f6c2358c 的输出一致）。 */
export function bibliographyLine(source: BibliographySource): string {
  const parts: string[] = []
  if (source.author) parts.push(source.author + '.')
  if (source.year) parts.push(`(${source.year}).`)
  if (source.title) parts.push(source.title + '.')
  if (source.publisher) parts.push(source.publisher + '.')
  if (source.url) parts.push(source.url)
  return parts.join(' ')
}
