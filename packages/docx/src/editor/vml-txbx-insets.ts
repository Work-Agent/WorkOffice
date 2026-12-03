// 正文 VML 文本框内边距修补 —— 纯展示修正，不改文档字节。
//
// 上游 GenOffice 解析 `w:pict` 里的 VML 文本框时只读几何（width/height/
// left/top），没有读 `<v:textbox inset="…">`；页眉/页脚那条路径
// (`readVmlInset`) 是读的。于是正文里 `inset="0mm,0mm,0mm,0mm"` 的文本框
// 在编辑器里退回 Word 默认的 0.1in / 0.05in 内边距，内容盒每边缩进 9.6px。
//
// 例（Tesco 中国历险记.docx，金山「PDF 转 WPS」产物）：32pt 标题文本框
// 404×80px、inset 全 0。内容盒本该 404px，标题一行放得下（约 400px）；
// 套上默认内边距后只剩 385px，标题折成两行并被 80px 高的固定框裁掉，
// 第二段（"综合报道 / 见习记者…"）整行被挤出框外看不见。
//
// vendor/genoffice 是钉 commit 的 submodule，不改它：解析完后按
// `block.originalXml` 里 VML 文本框的出现顺序，把 inset 补回解析模型。
// 找不到一一对应的文本框时整块跳过（宁可保持原样，也不猜错的盒子）。

import type { Block, TextboxDisplay } from '@genoffice/docx-engine'

/** VML 长度 → px（无单位按 pt，与引擎的 vmlLengthPx 同义） */
function vmlLengthPx(raw: string | undefined): number | undefined {
  const m = /^(-?[\d.]+)\s*(pt|px|in|mm|cm)?$/.exec(raw?.trim() ?? '')
  if (!m) return undefined
  const value = parseFloat(m[1]!)
  if (!Number.isFinite(value)) return undefined
  switch (m[2] ?? 'pt') {
    case 'px':
      return value
    case 'in':
      return value * 96
    case 'mm':
      return (value / 25.4) * 96
    case 'cm':
      return (value / 2.54) * 96
    default:
      return (value * 96) / 72
  }
}

/** `inset="l,t,r,b"` → [l,t,r,b] px；缺项按 null（保留 CSS 默认） */
export function parseVmlInset(raw: string): Array<number | null> {
  const parts = raw.split(',')
  return [0, 1, 2, 3].map((i) => vmlLengthPx(parts[i]) ?? null)
}

type Insets = Array<number | null>

/**
 * 一个块里顶层 VML 文本框的 inset，按文档顺序。
 * 嵌在别的文本框内容里的 v:textbox 不算（引擎同样只给顶层文本框编号）。
 */
export function vmlTextboxInsets(xml: string): Insets[] {
  const out: Insets[] = []
  // 同时扫描 w:txbxContent 的开闭，记录是否已经在某个文本框内容里
  const tag = /<(\/)?(v:textbox|w:txbxContent)\b[^>]*>/g
  let depth = 0
  for (const match of xml.matchAll(tag)) {
    const closing = match[1] === '/'
    const name = match[2]
    if (name === 'w:txbxContent') {
      depth = Math.max(0, depth + (closing ? -1 : 1))
      continue
    }
    if (closing || depth > 0) continue
    const raw = /\binset="([^"]*)"/.exec(match[0])?.[1]
    // 没有 inset 的文本框保留 Word 默认值（CSS 的 0.1in / 0.05in）
    out.push(raw === undefined ? [null, null, null, null] : parseVmlInset(raw))
  }
  return out
}

/** 解析模型里由 VML 文本框产生的盒子（有内容、无 DrawingML 的 cNvPr id） */
function vmlBoxes(boxes: readonly TextboxDisplay[]): TextboxDisplay[] {
  return boxes.filter((box) => box.txbxIndex != null && !box.shapeId)
}

/** 把 inset 写进盒子的展示字段（保存路径不使用这些值） */
function applyInsets(box: TextboxDisplay, insets: Insets): boolean {
  const [left, top, right, bottom] = insets
  let changed = false
  if (top != null && box.insetTopPx !== top) {
    box.insetTopPx = top
    changed = true
  }
  if (right != null && box.insetRightPx !== right) {
    box.insetRightPx = right
    changed = true
  }
  if (bottom != null && box.insetBottomPx !== bottom) {
    box.insetBottomPx = bottom
    changed = true
  }
  if (left != null && box.insetLeftPx !== left) {
    box.insetLeftPx = left
    changed = true
  }
  return changed
}

/**
 * 就地补上正文 VML 文本框的 inset（页眉/页脚 part 已由引擎读好，不经过这里）。
 * 只有 inset 序列与解析出的 VML 盒子数量一致时才动手。
 */
export function repairBodyVmlTextboxInsets(parsed: { blocks: readonly Block[] }): void {
  for (const block of parsed.blocks) {
    const boxes = vmlBoxes(block.textboxes ?? [])
    if (boxes.length === 0 || !block.originalXml) continue
    const insets = vmlTextboxInsets(block.originalXml)
    if (insets.length !== boxes.length) continue
    boxes.forEach((box, i) => applyInsets(box, insets[i]!))
  }
}
