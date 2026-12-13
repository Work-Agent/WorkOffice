// 把 PDF.js 一页的 TextItem 变成 GenOffice 的 PageEntry 形状。
//
// 只做「字符范围 + 用户空间框」的记录，行/段/栏的判定全部交给
// vendor 的 groupPageBlocks / 本目录的 tables，避免第二套排版。

import type { PageEntry } from '../vendor'
import { foldCase } from '../text-fold'
import { foldRadicals } from '../radicals'
import type { RawTextItem } from '../text-types'

export function pageEntryOf(items: readonly RawTextItem[]): PageEntry {
  let text = ''
  const indexed: PageEntry['items'] = []
  for (const item of items) {
    if (typeof item.str !== 'string') continue
    // 部首 / 笔画码位先折到统一汉字：搜索与复制都按页面实际画出的字。
    // 折叠可能把一个 BMP 码位变成增补平面（2 个 UTF-16 单元），
    // start/end 一律按折叠后的长度记，和追加进 text 的内容严格一致。
    const value = foldRadicals(item.str)
    if (value.length > 0) {
      if (item.transform) {
        const h = item.height || Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0)
        indexed.push({
          start: text.length,
          end: text.length + value.length,
          x: item.transform[4] ?? 0,
          y: item.transform[5] ?? 0,
          w: item.width ?? 0,
          h,
          // b ≠ 0 = 基线倾斜（水印/旋转文字）；纯水平 shear 不算旋转
          ...(Math.abs(item.transform[1] ?? 0) > h * 1e-3 ? { rot: true } : {}),
          ...(typeof item.fontName === 'string' ? { font: item.fontName } : {}),
        })
      }
      text += value
    }
    if (item.hasEOL) text += '\n'
  }
  return { text, lower: foldCase(text), items: indexed }
}
