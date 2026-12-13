/**
 * word/settings.xml 的块级写入：把一整段 `<w:footnotePr>…</w:footnotePr>` 这类
 * 元素放到 CT_Settings 序列里它该在的位置（先删旧的，再按后继元素锚点插入）。
 *
 * 为什么本地写：引擎 pin 已经解析这些设置（`NoteProps` / `autoHyphenation`…），
 * 但 `SaveOptions` 没有对应的写入口；文字效果/底纹那类走模型，设置类走
 * `partXml`（与 `drawing-grid.ts` 同一手法），文件仍是 Word 认得的 OOXML。
 */

/** 删除一个元素（自闭合或成对；只删第一个） */
export function removeSettingsElement(xml: string, localName: string): string {
  return xml.replace(
    new RegExp(`<w:${localName}(?=[\\s/>])[^>]*>(?:</w:${localName}>)?`),
    '',
  )
}

/** 该元素是否在 settings.xml 里（自闭合或成对） */
export function hasSettingsElement(xml: string, localName: string): boolean {
  return new RegExp(`<w:${localName}(?=[\\s/>])`).test(xml)
}

/**
 * 把 `block` 写到 settings.xml 的第一个后继元素之前；`block` 为 null 只删除。
 * `successors` 按 CT_Settings 顺序给出该元素之后可能出现的元素（插在最早出现的那个之前）。
 */
export function writeSettingsBlock(
  xml: string,
  localName: string,
  block: string | null,
  successors: readonly string[],
): string {
  const out = removeSettingsElement(xml, localName)
  if (!block) return out
  const close = /<\/(?:[A-Za-z0-9._-]+:)?settings>/.exec(out)
  if (!close || close.index === undefined) return out
  let anchor = close.index
  for (const name of successors) {
    const m = new RegExp(`<w:${name}(?=[\\s/>])`).exec(out)
    if (m?.index !== undefined && m.index < anchor) anchor = m.index
  }
  return out.slice(0, anchor) + block + out.slice(anchor)
}
