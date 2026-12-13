// 只声明我们实际 import 的 GenOffice PDF 纯函数模块。运行时由
// scripts/build.mjs / vite.config.ts 的 @pdf/* 映射解析到 vendor 源码；
// 类型检查用这份声明，避免把上游 shared/ipc（Electron / AI 类型）整图拖进来。

declare module '@pdf/renderer/text-block' {
  export function groupPageBlocks(entry: {
    text: string
    lower: string
    items: ReadonlyArray<{
      start: number
      end: number
      x: number
      y: number
      w: number
      h: number
      rot?: boolean
      font?: string
    }>
  }): Array<{
    rect: [number, number, number, number]
    fontSize: number
    lineHeight: number
    align: 'left' | 'center' | 'right'
    lines: Array<{
      rect: [number, number, number, number]
      text: string
      y: number
      fontSize: number
      font?: string
    }>
  }>
}

declare module '@pdf/shared/radicals' {
  /** 部首 / 笔画码位 → 统一汉字；其他字符原样返回。长度可能变化（生僻字为增补平面）。 */
  export function foldRadicals(text: string): string
}

declare module '@pdf/renderer/keyNav' {
  export type NavAction =
    | { type: 'scrollBy'; delta: number }
    | { type: 'scrollViewport'; dir: 1 | -1 }
    | { type: 'scrollEdge'; edge: 'top' | 'bottom' }
    | { type: 'stepPage'; dir: 1 | -1 }
  export function navAction(key: string, focusInThumbs: boolean): NavAction | null
  export function shouldHandleDocumentUndo(
    target: EventTarget | null,
    key: string,
    modifier: boolean,
  ): boolean
}

declare module '@pdf/renderer/spread' {
  export function spreadRows(visList: number[], spread: 1 | 2): number[][]
  export function rowOfVisIdx(visIdx: number, spread: 1 | 2): number
  export function stepPage(
    visList: number[],
    spread: 1 | 2,
    page: number,
    dir: 1 | -1,
  ): number
}

declare module '@pdf/renderer/heading-outline' {
  export interface HeadingTextLine {
    pageIndex: number
    text: string
    size: number
    y: number
  }
  export interface HeadingNode {
    title: string
    bold?: boolean
    italic?: boolean
    dest?: unknown
    url?: string
    items?: HeadingNode[]
  }
  export function collectLines(
    items: Array<{ str?: string; transform?: number[]; hasEOL?: boolean }>,
    pageIndex: number,
  ): HeadingTextLine[]
  export function outlineFromLines(lines: HeadingTextLine[]): HeadingNode[] | null
  export function destTop(dest: readonly unknown[]): number | null
  export function buildHeadingOutline(
    doc: { numPages: number; getPage(page: number): Promise<unknown> },
    cancelled?: () => boolean,
  ): Promise<HeadingNode[] | null>
}
