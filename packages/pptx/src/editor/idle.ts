/**
 * 空闲时段执行（打开文档后的非关键请求用）。
 * 返回取消函数；调用方换文档 / 卸载时要取消还没执行的任务。
 */
export function scheduleIdle(run: () => void, timeout = 500): () => void {
  const win = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }
  if (win.requestIdleCallback) {
    const id = win.requestIdleCallback(run, { timeout })
    return () => win.cancelIdleCallback?.(id)
  }
  const timer = window.setTimeout(run, timeout)
  return () => window.clearTimeout(timer)
}
