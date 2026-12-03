// 正文 VML 图形的字符锚点水平偏移 —— 纯展示修正，不改文档字节。
//
// VML 的 `mso-position-horizontal-relative:char` 表示"锚在那个字符上"。
// 段落带首行缩进时，锚点字符从缩进后的位置开始，所以整块图形要跟着右移
// 首行缩进；上游解析只给了图形自身的偏移（组内坐标），没有叠加宿主段落的
// `w:firstLine`，于是缩进段落里的通栏图片/画布会贴到页面左缘。
//
// 例（Tesco 中国历险记.docx，金山「PDF 转 WPS」产物）：p1
// `<w:ind w:firstLine="849"/>` + `v:group ... mso-position-horizontal-relative:char`，
// Word/WPS 把照片放在距页左 42.48pt 处（PDF 实测），我们放在 0。
//
// 只处理 VML 的字符锚点（DrawingML 的 wp:anchor 有自己的相对定位换算），
// 绝对值定位（position:absolute）的图形不带锚点含义，跳过。

import type { Block, TextboxDisplay } from '@genoffice/docx-engine'

const EMU_PER_TWIP = 635
const CHAR_REL_ANCHOR =
  /<v:(?:group|shape|rect|roundrect|oval|line)\b[^>]*style="([^"]*mso-position-horizontal-relative:\s*(?:char|text)[^"]*)"[^>]*>/i

/** 宿主段落（第一个 w:pPr，即 w:pict 之前）的首行缩进，twips */
function hostFirstLineTwips(xml: string): number {
  const pictAt = xml.indexOf('<w:pict')
  const head = pictAt > 0 ? xml.slice(0, pictAt) : xml
  const ppr = /<w:pPr\b[\s\S]*?<\/w:pPr>/.exec(head)?.[0] ?? ''
  const raw = /\bw:firstLine="(-?\d+)"/.exec(ppr)?.[1]
  const twips = raw ? parseInt(raw, 10) : 0
  return Number.isFinite(twips) && twips > 0 ? twips : 0
}

/** 字符锚点的画布/图形是否就是这块 VML（绝对定位的不算） */
function charAnchoredShiftTwips(xml: string): number {
  const style = CHAR_REL_ANCHOR.exec(xml)?.[1]
  if (!style || /position:\s*absolute/i.test(style)) return 0
  return hostFirstLineTwips(xml)
}

/**
 * 把宿主段落的首行缩进叠加到字符锚点的浮动图形上（组内每个盒子一起平移）。
 * 没有字符锚点 / 没有缩进的块保持原样。
 */
export function repairVmlCharAnchoredIndent(parsed: { blocks: readonly Block[] }): void {
  for (const block of parsed.blocks) {
    const boxes = block.textboxes
    if (!boxes?.length || !block.originalXml) continue
    const shiftTwips = charAnchoredShiftTwips(block.originalXml)
    if (shiftTwips === 0) continue
    const dx = shiftTwips * EMU_PER_TWIP
    // 组根盒子（无偏移、非浮动）是画布的占位壳，只移动真正画出来的浮动盒子
    for (const box of boxes as TextboxDisplay[]) {
      if (!box.floating) continue
      box.offsetXEmu = (box.offsetXEmu ?? 0) + dx
    }
  }
}
