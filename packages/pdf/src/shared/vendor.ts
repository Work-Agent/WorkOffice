// ─── GenOffice PDF 纯函数索引（vendor / index 中转） ─────────────────
//
// PDF 插件不复制上游 renderer，也不加载上游 App / AI 面板；这里只 re-export
// 与宿主无关的纯函数：
//   - text-block：段落聚类（行 → 段），用于 pdf.read blocks；
//   - find-text：长度保持的 foldCase（搜索与抽取共用同一份）。
//
// 映射规则在 scripts/build.mjs / vite.config.ts 两处同源：
//   @pdf/<path>      → vendor/genoffice/apps/pdf/src/<path>
//   @genoffice/<pkg> → vendor/genoffice/packages/<pkg>/src
//
// 类型由 vendor-modules.d.ts 约束，不把上游 shared/ipc / UI 的类型图拉进来。

export { foldCase, isWordChar } from '@genoffice/ui/find-text'

export { groupPageBlocks } from '@pdf/renderer/text-block'

/** 上游 search.ts 的 PageEntry 形状（只保留 text-block 读取的字段）。 */
export interface IndexedItem {
  start: number
  end: number
  x: number
  y: number
  w: number
  h: number
  rot?: boolean
  font?: string
  wholeBox?: boolean
}

export interface PageEntry {
  text: string
  lower: string
  items: IndexedItem[]
}

/** 上游 text-block.ts 的公开形状。 */
export interface BlockLine {
  /** [x1, y1, x2, y2] in PDF user space (y-up) */
  rect: [number, number, number, number]
  text: string
  y: number
  fontSize: number
  font?: string
}

export interface TextBlock {
  rect: [number, number, number, number]
  fontSize: number
  lineHeight: number
  align: 'left' | 'center' | 'right'
  lines: BlockLine[]
}
