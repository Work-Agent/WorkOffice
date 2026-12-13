// ─── CJK 部首 / 笔画码位折叠（长度可能变化） ─────────────────────────
//
// PDF.js 有时通过字体 cmap 给出「部首补充 / 康熙部首 / CJK 笔画」码位
// （U+2E80–2FDF、U+31C0–31E3），而页面实际画的是统一汉字。NFKC 只分解
// 康熙部首块，部首补充与笔画块没有分解，所以搜索 / 抽取要过这张等价表。
//
// 当前 pin 的上游已有同一份表（apps/pdf/src/shared/radicals.ts，数据来自
// Unicode UCD EquivalentUnifiedIdeograph.txt），按 R2 直接取，本地只做接缝：
// 差异仅在落点与类型声明，不复制 300+ 行表。
export { foldRadicals } from '@pdf/shared/radicals'
