// build/pdf/src/renderer 由 scripts/sync-renderer.mjs 物化；这里只声明
// 入口模块，避免 tsc 把整棵上游 renderer 拉进类型检查。

declare module '@pdf-renderer/App' {
  import type { ComponentType } from 'react'
  const App: ComponentType
  export default App
}

declare module '@pdf-renderer/i18n/locale' {
  import type { ReactElement, ReactNode } from 'react'
  export function LocaleProvider(props: {
    initial: string
    children?: ReactNode
  }): ReactElement
}
