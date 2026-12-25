// ─── 引擎可恢复错误判定（引擎侧与页面宿主共用）─────────────────────────
//
// 这些错误意味着「引擎实例/会话没了或超时了」：工作簿本身没问题，重建引擎
// 与会话后重试即可。页面宿主遇到它们不能把 `rangeSource` 永久降级到本地快照
// （流式打开时本地快照是空占位，降级就等于空白网格），而应把错误交给渲染层
// 的 `recoverSidecarSession`（历史命名）走一次自动恢复。

export const RECOVERABLE_ENGINE_CODES = [
  'engine.crashed',
  'engine.timeout',
  'engine.session-lost',
] as const

export type RecoverableEngineCode = (typeof RECOVERABLE_ENGINE_CODES)[number]

export function isRecoverableEngineCode(code: unknown): code is RecoverableEngineCode {
  return typeof code === 'string' && (RECOVERABLE_ENGINE_CODES as readonly string[]).includes(code)
}

export function isRecoverableEngineError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (isRecoverableEngineCode(code)) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (/engine\.(crashed|timeout|session-lost)/i.test(message)) return true
  // 引擎对未知 session 的固定文案（协议层无法区分是崩溃后旧 session 还是
  // 普通关闭；页面侧只在宿主收到 engine 事件后才按恢复处理）。
  return /Unknown workbook session/i.test(message)
}
