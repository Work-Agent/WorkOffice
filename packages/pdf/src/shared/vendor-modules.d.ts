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
