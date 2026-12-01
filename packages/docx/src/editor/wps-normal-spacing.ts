// 「WPS 兼容」的段落默认值：给缺 `w:pPrDefault` 的文档补一个空的 `<w:pPrDefault/>`。
//
// Word 365 对"styles.xml 里没有 w:pPrDefault"的文档套内置 Normal（段后 8pt、
// 1.15 倍行距，见 vendor/genoffice/packages/docx-engine/src/parse-styles.ts 的
// Word 探测注释）；WPS 不套用（段后 0、单倍）。PDF/杂志转换稿经常缺这个元素，
// 两家的分页因此能差一整页（Tesco 中国历险记.docx：Word 语义 4 页 / WPS 2 页）。
//
// 插件设置 `normalSpacing: 'wps'` 时走这里：解析前把 styles.xml 补成
// `<w:docDefaults><w:pPrDefault/>…` —— 引擎把"空的 pPrDefault"当作"文档声明过
// 默认段落间距"，内置值不再注入，等价于 WPS 的排版。只改 styles.xml，
// document.xml 一个字节都不动，所以保存仍然对原始字节打补丁。

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

/** 超过这个体量的包不再重打包（unzip+zip 会把全部媒体解出来，内存吃不住） */
const MAX_REPACK_BYTES = 40 * 1024 * 1024

/**
 * 返回补过 `<w:pPrDefault/>` 的 docx 字节；文档不需要（或不能安全地）补时报 null，
 * 调用方按原字节解析（= Word 语义）。
 */
export function withWpsNormalSpacing(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength > MAX_REPACK_BYTES) {
    console.warn(
      `[docx] 文档 ${Math.round(bytes.byteLength / 1024 / 1024)}MB 超过 WPS 兼容重打包上限，按 Word 段落默认值排版`,
    )
    return null
  }
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes)
  } catch {
    return null // 加密/损坏的包交给正常错误路径
  }
  const styles = entries['word/styles.xml']
  if (!styles) return null
  const xml = strFromU8(styles)
  // 文档自己声明了 w:pPrDefault（哪怕为空）：作者说了算，不用改
  if (/<w:pPrDefault\b/.test(xml)) return null
  const open = /<w:docDefaults\b[^>]*>/.exec(xml)
  // 连 w:docDefaults 都没有的包不走这条路：那种文档还会落到"内置字体/字号"，
  // 补一个空 docDefaults 会把它们一起丢掉（另一个话题，别在这里改）
  if (!open) return null
  const at = open.index + open[0].length
  entries['word/styles.xml'] = strToU8(
    xml.slice(0, at) + '<w:pPrDefault/>' + xml.slice(at),
  )
  return zipSync(entries)
}
