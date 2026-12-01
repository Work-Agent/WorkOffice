// 页眉/页脚 VML 画布图片（v:group）尺寸修正 —— 纯展示修补，不改文档字节。
//
// 上游 GenOffice 的 `hfImages()`（vendor/genoffice/packages/docx-engine/src/parse.ts）
// 把页眉的 <w:pict> 当字符串读：图片尺寸取自 pict 里第一个 v:shape 的 style，
// 无单位长度按 pt 处理。但 v:group 是绘图画布，子形状的无单位长度是**画布坐标**
// （coordsize），Word/WPS 会按 画布px/coordsize 换算。
//
// 例（Tesco 中国历险记.docx，word/header1.xml）：
//   <v:group style="...width:75.15pt;height:56.7pt" coordsize="1503,1134">
//     <v:shape style="position:absolute;left:0;top:0;width:1503;height:1134">
//       <v:imagedata r:id="rId1"/>          <!-- 101×77 的青色三角角标 -->
// 正确是 100×76px，上游读成 1503pt×1134pt = 2004×1512px（约 20 倍），
// 于是每页都盖上一块挡住正文的大色块。
//
// vendor/genoffice 是钉 commit 的 submodule，不改它：解析完成后按 part XML 把画布
// 子形状的图片盒子改回画布坐标。仅当解析出来的尺寸仍等于「无单位当 pt」的误读值
// 时才动手 —— 上游修好后这段自动变成 no-op（可整段删除）。

import { strFromU8, unzipSync } from 'fflate'
import type { HfImage } from '@genoffice/docx-engine'

/** 用到的解析模型切片（不依赖整份 ParsedDocx 类型） */
export interface HfCanvasHost {
  hfParts?: Record<string, { images?: HfImage[] } | undefined>
  headerImages?: HfImage[] | null
  footerImages?: HfImage[] | null
}

const PT_TO_PX = 96 / 72
/** 页眉/页脚 part（word/header1.xml、word/footer2.xml…），不含 _rels */
const HF_PART_RE = /^word\/(?:header|footer)[^/]*\.xml$/
const DOC_RELS = 'word/_rels/document.xml.rels'
const PICT_RE = /<w:pict[\s>][\s\S]*?<\/w:pict>/g

/** one VML style declaration ("width:189.9pt" → "189.9pt") */
function styleProp(style: string, key: string): string | undefined {
  return new RegExp(`(?:^|;)\\s*${key}:([^;]+)`).exec(style)?.[1]?.trim()
}

/** VML length → px（无单位按 pt，与引擎一致） */
function lengthPx(value: string | undefined): number | undefined {
  const m = /^(-?[\d.]+)(pt|px|in|mm|cm)?$/.exec(value ?? '')
  if (!m) return undefined
  const v = parseFloat(m[1]!)
  if (!Number.isFinite(v)) return undefined
  switch (m[2] ?? 'pt') {
    case 'px':
      return v
    case 'in':
      return v * 96
    case 'mm':
      return (v / 25.4) * 96
    case 'cm':
      return (v / 2.54) * 96
    default:
      return v * PT_TO_PX
  }
}

/** style width/height → px（引擎的读法：无单位当 pt） */
function shapeDimPx(style: string, key: 'width' | 'height'): number | undefined {
  const px = lengthPx(styleProp(style, key))
  return px != null && px > 0 ? Math.round(px) : undefined
}

/** 画布子形状自己的长度：只有无单位值才是画布坐标，带单位的已是实际尺寸 */
function canvasUnit(style: string, key: 'width' | 'height' | 'left' | 'top'): number | undefined {
  const m = new RegExp(`(?:^|;)\\s*${key}:(-?[\\d.]+)\\s*(?=;|$)`).exec(style)
  const v = m ? parseFloat(m[1]!) : NaN
  return Number.isFinite(v) ? v : undefined
}

/** 画布内的一张图片：引擎当前的误读盒子和 Word/WPS 的正确盒子 */
interface CanvasPicture {
  /** 引擎当前的（误读）盒子：画布坐标当 pt */
  misread: { w: number; h: number }
  /** 正确盒子：画布坐标 × 画布缩放 */
  box: { w: number; h: number }
  floating: boolean
  x: number
  y: number
}

/** 一个页眉/页脚 part 里所有「画布内的图片」，按 pict 出现顺序 */
function canvasPicturesOf(partXml: string): CanvasPicture[] {
  const out: CanvasPicture[] = []
  for (const m of partXml.matchAll(PICT_RE)) {
    const pict = m[0]
    // 只有带 r:id 的 v:imagedata 才是图片（WPS 会给普通文本框写空 imagedata）
    if (!/<v:imagedata[^>]*\br:id="/.test(pict)) continue
    const groupTag = /<v:group\b([^>]*)>/.exec(pict)?.[1]
    if (!groupTag) continue
    const groupStyle = /style="([^"]*)"/.exec(groupTag)?.[1] ?? ''
    const coordsize = /coordsize="([^"]*)"/.exec(groupTag)?.[1] ?? ''
    const cs = /^\s*(-?\d+)[,\s]+(-?\d+)/.exec(coordsize)
    const canvasW = shapeDimPx(groupStyle, 'width')
    const canvasH = shapeDimPx(groupStyle, 'height')
    if (!cs || !canvasW || !canvasH) continue
    const cw = parseInt(cs[1]!, 10)
    const ch = parseInt(cs[2]!, 10)
    if (!(cw > 0) || !(ch > 0)) continue
    // 引擎取 pict 里第一个 v:shape 的 style 给图片定尺寸
    const shapeStyle = /<v:shape[^>]*style="([^"]*)"/.exec(pict)?.[1] ?? ''
    const unitW = canvasUnit(shapeStyle, 'width')
    const unitH = canvasUnit(shapeStyle, 'height')
    // 带单位的子形状引擎读得对，不用管
    if (unitW == null || unitH == null) continue
    const readW = shapeDimPx(shapeStyle, 'width')
    const readH = shapeDimPx(shapeStyle, 'height')
    if (!readW || !readH) continue
    const scaleX = canvasW / cw
    const scaleY = canvasH / ch
    const box = { w: Math.round(unitW * scaleX), h: Math.round(unitH * scaleY) }
    if (readW === box.w && readH === box.h) continue
    // 画布绝对定位：位置 = 画布外边距 + 子形状偏移（按画布缩放）
    const floating = /position:\s*absolute/.test(groupStyle)
    const x = floating
      ? Math.round(
          (lengthPx(styleProp(groupStyle, 'margin-left')) ?? 0) +
            (canvasUnit(shapeStyle, 'left') ?? 0) * scaleX,
        )
      : 0
    const y = floating
      ? Math.round(
          (lengthPx(styleProp(groupStyle, 'margin-top')) ?? 0) +
            (canvasUnit(shapeStyle, 'top') ?? 0) * scaleY,
        )
      : 0
    out.push({ misread: { w: readW, h: readH }, box, floating, x, y })
  }
  return out
}

/** word/_rels/document.xml.rels → rId 到 part 路径（hfParts 以 rId 为键） */
function partPathsByRid(relsXml: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = m[1]!
    const id = /Id="([^"]+)"/.exec(attrs)?.[1]
    const target = /Target="([^"]+)"/.exec(attrs)?.[1]
    if (!id || !target) continue
    out.set(id, target.startsWith('/') ? target.slice(1) : `word/${target}`)
  }
  return out
}

const matchesMisread = (image: HfImage, fix: CanvasPicture): boolean =>
  !image.watermark && image.widthPx === fix.misread.w && image.heightPx === fix.misread.h

/** 把一处修正写到解析出来的图片上（其余字段如 crop/washout 保持引擎结果） */
function applyFix(image: HfImage, fix: CanvasPicture): void {
  image.widthPx = fix.box.w
  image.heightPx = fix.box.h
  if (fix.floating) {
    image.floating = true
    image.posXPx = fix.x
    image.posYPx = fix.y
    return
  }
  // 内联画布：图片跟着页眉流走，不能浮到正文上
  delete image.floating
  delete image.behind
  delete image.posXPx
  delete image.posYPx
  delete image.posH
  delete image.posV
  delete image.posHRel
  delete image.posVRel
}

/** 两份图片序列是否来自同一个 part（同长度、同 dataUrl 顺序） */
function sameImages(a: HfImage[], b: HfImage[]): boolean {
  return a.length === b.length && a.every((image, i) => image.dataUrl === b[i]?.dataUrl)
}

/**
 * 就地修正页眉/页脚画布图片的盒子（尺寸 + 浮动/偏移）。
 * 找不到对应的解析结果时什么都不做。
 */
export function repairHfVmlCanvasPictures(parsed: HfCanvasHost, bytes: Uint8Array): void {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes, {
      filter: (f) => f.name === DOC_RELS || HF_PART_RE.test(f.name),
    })
  } catch {
    return // 加密/损坏的包交给正常错误路径
  }
  const fixesByPart = new Map<string, CanvasPicture[]>()
  for (const [name, data] of Object.entries(entries)) {
    if (name === DOC_RELS) continue
    const fixes = canvasPicturesOf(strFromU8(data))
    if (fixes.length > 0) fixesByPart.set(name, fixes)
  }
  if (fixesByPart.size === 0) return
  const pathByRid = partPathsByRid(strFromU8(entries[DOC_RELS] ?? new Uint8Array()))

  // 1) hfParts[rId].images：按 part 精确修，记下每个被修图片的下标
  const repaired: Array<{ images: HfImage[]; fixes: Array<{ index: number; fix: CanvasPicture }> }> =
    []
  for (const [rId, part] of Object.entries(parsed.hfParts ?? {})) {
    const images = part?.images
    const fixes = fixesByPart.get(pathByRid.get(rId) ?? '')
    if (!images?.length || !fixes) continue
    const done: Array<{ index: number; fix: CanvasPicture }> = []
    const used = new Set<number>()
    for (const fix of fixes) {
      const index = images.findIndex((image, i) => !used.has(i) && matchesMisread(image, fix))
      if (index < 0) continue
      used.add(index)
      applyFix(images[index]!, fix)
      done.push({ index, fix })
    }
    if (done.length > 0) repaired.push({ images, fixes: done })
  }
  if (repaired.length === 0) return

  // 2) 默认页眉/页脚会被解析第二遍（headerImages/footerImages 是另一份对象）：
  //    找到它复制的那个 part，按下标镜像同样的修正
  for (const list of [parsed.headerImages, parsed.footerImages]) {
    if (!list?.length) continue
    const source = repaired.find((r) => sameImages(r.images, list))
    if (!source) continue
    for (const { index, fix } of source.fixes) {
      const image = list[index]
      if (image && matchesMisread(image, fix)) applyFix(image, fix)
    }
  }
}
