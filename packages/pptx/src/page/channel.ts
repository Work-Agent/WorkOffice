// ─── 页面通道：window.workStudio 的类型化薄封装 ───────────────────────
//
// 地址固定 `pptx/pptx/<action>`；所有错误都是 `code: message` 文本，
// 页面只按前缀区分（command.stale / command.page-unavailable / …）。

import type {
  AttachResult,
  CallResult,
  DomainUpdate,
  LoadResult,
  PageRequest,
  SaveReceipt,
} from './env'

const DOMAIN = 'pptx'

export interface AckPayload {
  receipt?: SaveReceipt
  data?: unknown
  error?: { code: string; message: string; index?: number }
}

async function call<T>(action: string, input?: unknown): Promise<T> {
  const result = (await window.workStudio.command(DOMAIN, DOMAIN, action, input)) as
    | CallResult<T>
    | undefined
  if (!result) throw new Error('failed: 页面桥没有返回')
  if (result.ok !== true) throw new Error(result.error?.message ?? 'failed: 调用失败')
  return result.data
}

export const channel = {
  async load(ref: string): Promise<LoadResult> {
    type Part = LoadResult & { transferId?: string; next?: number }
    const first = await call<Part>('load', { ref, chunked: true })
    const id = first.transferId
    if (!id) return first
    const bytes = new Uint8Array(first.size)
    let offset = 0
    let piece = first
    for (;;) {
      const next = offset + piece.bytes.byteLength
      if (piece.transferId !== id || piece.hash !== first.hash || piece.size !== first.size ||
          piece.next !== next || next <= offset || next > first.size) {
        throw new Error('演示文稿加载数据不完整，请重新打开')
      }
      bytes.set(piece.bytes, offset)
      if (next === first.size) return { ref: first.ref, name: first.name, hash: first.hash, size: first.size, bytes }
      offset = next
      piece = await call<Part>('load', { ref, transferId: id, offset })
    }
  },

  save: (input: { ref: string; pageId: string; bytes: Uint8Array; baseHash: string }) =>
    call<SaveReceipt>('save', input),

  saveAs: (input: { ref: string; pageId: string; token: string; bytes: Uint8Array }) =>
    call<SaveReceipt>('saveAs', input),

  attach: (input: { ref: string; pageId: string }) => call<AttachResult>('attach', input),

  pending: (id: string, pageId: string) => call<PageRequest>('pending', { id, pageId }),

  ack: (input: { id: string; pageId: string; ok: boolean; payload?: AckPayload }) =>
    call<{ ok: boolean }>('ack', {
      id: input.id,
      pageId: input.pageId,
      ok: input.ok,
      ...(input.payload ? { payload: JSON.stringify(input.payload) } : {}),
    }),

  report: (input: {
    ref: string
    pageId: string
    hash?: string
    docRev?: number
    dirty?: boolean
  }) => call<{ ok: boolean }>('report', input),

  detach: (input: { ref: string; pageId: string }) => call<{ ok: boolean }>('detach', input),

  /** 把本地已应用的 ops 广播到同 ref 的其他窗口。 */
  broadcast: (input: { ref: string; pageId: string; ops: unknown[] }) =>
    call<{ ok: boolean }>('broadcast', {
      ref: input.ref,
      pageId: input.pageId,
      ops: input.ops,
    }),

  /** 宿主保存对话框：插件只拿到一次性 token。 */
  async pickSaveFile(name: string): Promise<string | null> {
    const result = await window.workStudio.command<
      { cancelled?: boolean; token?: string } | null
    >('shell', 'native', 'saveFile', { name })
    if (result.ok !== true || !result.data || result.data.cancelled) return null
    return result.data.token ?? null
  },

  /** 订阅插件事件（助手请求）：事件是广播的，只处理发给自己这个页面/pageId 的。 */
  onRequest(ref: string, pageId: string, handler: (id: string) => void) {
    const off = window.workStudio.onUpdate((update: DomainUpdate) => {
      if (update.type !== 'event') return
      if (update.domain !== DOMAIN || update.resource !== 'events') return
      if (update.event !== 'request') return
      const data = update.data as
        | { id?: unknown; ref?: unknown; pageId?: unknown }
        | undefined
      if (data?.ref !== ref || data?.pageId !== pageId || typeof data.id !== 'string') return
      handler(data.id)
    })
    return { off, ready: window.workStudio.subscribe(DOMAIN, 'events') }
  },

  /** 主题：订阅 shell/appearance，并给出当前值。 */
  async theme(): Promise<'light' | 'dark'> {
    const snapshot = await readSnapshot('shell', 'appearance')
    const value = (snapshot as { theme?: unknown } | null)?.theme
    if (value === 'dark' || value === 'light') return value
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  },

  onTheme(handler: (theme: 'light' | 'dark') => void): () => void {
    void window.workStudio.subscribe('shell', 'appearance')
    return window.workStudio.onUpdate((update: DomainUpdate) => {
      if (update.domain !== 'shell' || update.resource !== 'appearance') return
      const data = update.data as { theme?: unknown } | undefined
      if (data?.theme === 'dark' || data?.theme === 'light') handler(data.theme)
    })
  },
}

/**
 * 订阅后首个快照。
 *
 * `subscribe` 是 invoke 语义：返回值就是当前快照（与 docx / xlsx / 设置页一致）。
 * 这里同时保留 onUpdate 的 snapshot 兜底，但正常情况下不要在事件上等待——
 * 宿主只在「状态变化」时才推送，等事件会一直等到超时（2s）。
 */
function readSnapshot(domain: string, resource: string): Promise<unknown> {
  return new Promise((resolve) => {
    let done = false
    const finish = (value: unknown): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      off()
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 2000)
    const off = window.workStudio.onUpdate((update) => {
      if (update.type !== 'snapshot') return
      if (update.domain !== domain || update.resource !== resource) return
      finish(update.data)
    })
    void window.workStudio
      .subscribe(domain, resource)
      .then((snapshot) => {
        // null/undefined 交给事件或超时兜底：部分是空快照的域。
        if (snapshot !== null && snapshot !== undefined) finish(snapshot)
      })
      .catch(() => finish(null))
  })
}
