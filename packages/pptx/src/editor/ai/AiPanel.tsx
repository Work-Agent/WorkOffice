// ─── AI 面板：WorkStudio 版本不提供 ───────────────────────────────────
//
// 上游的 AiPanel 连着 agent-core / ai-provider / 会话账号。本插件把 AI 入口整体去掉，
// 这里保留一个空实现：App.tsx 仍按原样引用它，但不渲染任何东西、不发起任何请求、
// 也不把 AI 依赖带进页面 bundle。

export interface AiPanelProps {
  [key: string]: unknown
  open?: boolean
  settings?: unknown
}

export function AiPanel(_props: AiPanelProps): null {
  return null
}
