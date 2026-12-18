/**
 * 字体链 / 行高因子接缝：按 layout-kernel 开关在旧 `line-metrics.ts` 与新
 * `text-layout/font-rules` 之间选择两者共有的字体解析函数。
 *
 * 旧 `line-metrics.ts` 的其余导出（排版行盒、CSS 公式、度量等）经 `export *`
 * 原样保留；只有两边都有的字体函数按开关分发，默认 legacy 输出不变。
 */
import * as legacy from './line-metrics'
import * as next from './text-layout/font-rules'
import { usesNextFonts } from './layout-kernel'

export * from './line-metrics'

export {
  otfTypographyOn,
  wordFaceKerning,
  wordKernsFace,
  type WordFaceKerning,
} from './text-layout/font-rules/kerning'

/** 字体 CSS 链（Word 字体名 → font-family 值） */
export function cssFontFamily(...args: Parameters<typeof legacy.cssFontFamily>): ReturnType<typeof legacy.cssFontFamily> {
  return usesNextFonts()
    ? (next.cssFontFamily as unknown as (...a: Parameters<typeof legacy.cssFontFamily>) => ReturnType<typeof legacy.cssFontFamily>)(...args)
    : legacy.cssFontFamily(...args)
}

/** 字体自然行高因子 */
export function lineHeightFactor(...args: Parameters<typeof legacy.lineHeightFactor>): ReturnType<typeof legacy.lineHeightFactor> {
  return usesNextFonts()
    ? (next.lineHeightFactor as unknown as (...a: Parameters<typeof legacy.lineHeightFactor>) => ReturnType<typeof legacy.lineHeightFactor>)(...args)
    : legacy.lineHeightFactor(...args)
}

/** 东亚字体声明的行高因子 */
export function cjkDeclaredLineFactor(...args: Parameters<typeof legacy.cjkDeclaredLineFactor>): ReturnType<typeof legacy.cjkDeclaredLineFactor> {
  return usesNextFonts()
    ? (next.cjkDeclaredLineFactor as unknown as (...a: Parameters<typeof legacy.cjkDeclaredLineFactor>) => ReturnType<typeof legacy.cjkDeclaredLineFactor>)(...args)
    : legacy.cjkDeclaredLineFactor(...args)
}

/** 单字体拉丁链（ASCII / 复杂文本 / 东亚分槽） */
export function docLatinChainCss(...args: Parameters<typeof legacy.docLatinChainCss>): ReturnType<typeof legacy.docLatinChainCss> {
  return usesNextFonts()
    ? (next.docLatinChainCss as unknown as (...a: Parameters<typeof legacy.docLatinChainCss>) => ReturnType<typeof legacy.docLatinChainCss>)(...args)
    : legacy.docLatinChainCss(...args)
}
export function cssDualFontFamily(...args: Parameters<typeof legacy.cssDualFontFamily>): ReturnType<typeof legacy.cssDualFontFamily> {
  return usesNextFonts()
    ? (next.cssDualFontFamily as unknown as (...a: Parameters<typeof legacy.cssDualFontFamily>) => ReturnType<typeof legacy.cssDualFontFamily>)(...args)
    : legacy.cssDualFontFamily(...args)
}
export function cssEaOnlyFontFamily(...args: Parameters<typeof legacy.cssEaOnlyFontFamily>): ReturnType<typeof legacy.cssEaOnlyFontFamily> {
  return usesNextFonts()
    ? (next.cssEaOnlyFontFamily as unknown as (...a: Parameters<typeof legacy.cssEaOnlyFontFamily>) => ReturnType<typeof legacy.cssEaOnlyFontFamily>)(...args)
    : legacy.cssEaOnlyFontFamily(...args)
}
export function cssRunFontFamily(...args: Parameters<typeof legacy.cssRunFontFamily>): ReturnType<typeof legacy.cssRunFontFamily> {
  return usesNextFonts()
    ? (next.cssRunFontFamily as unknown as (...a: Parameters<typeof legacy.cssRunFontFamily>) => ReturnType<typeof legacy.cssRunFontFamily>)(...args)
    : legacy.cssRunFontFamily(...args)
}
export function cssCsFontFamily(...args: Parameters<typeof legacy.cssCsFontFamily>): ReturnType<typeof legacy.cssCsFontFamily> {
  return usesNextFonts()
    ? (next.cssCsFontFamily as unknown as (...a: Parameters<typeof legacy.cssCsFontFamily>) => ReturnType<typeof legacy.cssCsFontFamily>)(...args)
    : legacy.cssCsFontFamily(...args)
}

export function isBundledFont(...args: Parameters<typeof legacy.isBundledFont>): ReturnType<typeof legacy.isBundledFont> {
  return usesNextFonts()
    ? (next.isBundledFont as unknown as Func<typeof legacy.isBundledFont>)(...args)
    : legacy.isBundledFont(...args)
}
export function isFontAvailable(...args: Parameters<typeof legacy.isFontAvailable>): ReturnType<typeof legacy.isFontAvailable> {
  return usesNextFonts()
    ? (next.isFontAvailable as unknown as Func<typeof legacy.isFontAvailable>)(...args)
    : legacy.isFontAvailable(...args)
}
export function krLineFactor(...args: Parameters<typeof legacy.krLineFactor>): ReturnType<typeof legacy.krLineFactor> {
  return usesNextFonts()
    ? (next.krLineFactor as unknown as Func<typeof legacy.krLineFactor>)(...args)
    : legacy.krLineFactor(...args)
}
export function simsunGapLineFactor(...args: Parameters<typeof legacy.simsunGapLineFactor>): ReturnType<typeof legacy.simsunGapLineFactor> {
  return usesNextFonts()
    ? (next.simsunGapLineFactor as unknown as Func<typeof legacy.simsunGapLineFactor>)(...args)
    : legacy.simsunGapLineFactor(...args)
}
export function wordMetricAliasFace(...args: Parameters<typeof legacy.wordMetricAliasFace>): ReturnType<typeof legacy.wordMetricAliasFace> {
  return usesNextFonts()
    ? (next.wordMetricAliasFace as unknown as Func<typeof legacy.wordMetricAliasFace>)(...args)
    : legacy.wordMetricAliasFace(...args)
}

/** 文档字体表 / 内嵌字体度量设置：按当前内核写入对应实现 */
export function setDocFontTable(...args: Parameters<typeof legacy.setDocFontTable>): void {
  if (usesNextFonts())
    (next.setDocFontTable as unknown as (...a: Parameters<typeof legacy.setDocFontTable>) => void)(...args)
  else legacy.setDocFontTable(...args)
}
export function setEmbeddedLineMetrics(...args: Parameters<typeof legacy.setEmbeddedLineMetrics>): void {
  if (usesNextFonts())
    (next.setEmbeddedLineMetrics as unknown as (...a: Parameters<typeof legacy.setEmbeddedLineMetrics>) => void)(...args)
  else legacy.setEmbeddedLineMetrics(...args)
}

// 辅助类型别名（避免上面每处重复写 Parameters/ReturnType）
type Func<T extends (...args: never[]) => unknown> = (
  ...args: Parameters<T>
) => ReturnType<T>
