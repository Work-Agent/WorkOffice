/**
 * 画完 canvas 之后再跑（文字层 / 链接层不挡首帧）。
 *
 * 返回取消函数：卸载或重渲染时要把还没执行的任务取消掉。
 */
export function scheduleAfterPaint(run: () => void): () => void {
  const win = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }
  if (win.requestIdleCallback) {
    const id = win.requestIdleCallback(run, { timeout: 300 })
    return () => win.cancelIdleCallback?.(id)
  }
  const timer = window.setTimeout(run, 0)
  return () => window.clearTimeout(timer)
}
