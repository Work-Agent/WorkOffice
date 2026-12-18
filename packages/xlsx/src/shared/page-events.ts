// ─── 页面请求事件的目标判定（引擎广播、页面各取所 target） ─────────────
//
// 引擎的 `xlsx/events` 是全插件共享的 resource，宿主会把 `request` 事件
// 广播给所有已订阅的页面（每个打开的 xlsx 标签都订阅了它）。请求本身是
// 发给某一个页面的（租约里的 pageId），页面必须先按 pageId 过滤再处理：
// 否则两个工作簿同时打开时，另一个页面会拿自己的令牌取走请求并改自己的
// 工作簿（现场缺陷：只改《一月销售.xlsx》，结果《二月销售.xlsx》也被改了）。

export interface PageRequestEventLike {
  id?: unknown
  type?: unknown
  ref?: unknown
  pageId?: unknown
}

/** 这条 `request` 事件是不是发给 `pageId` 这个页面的。 */
export function isPageRequestFor(event: PageRequestEventLike | null | undefined, pageId: string): boolean {
  if (!event || typeof event !== 'object') return false
  if (typeof event.id !== 'string' || event.id === '') return false
  return typeof event.pageId === 'string' && event.pageId !== '' && event.pageId === pageId
}
