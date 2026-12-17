// ─── GenOffice Docs 页面 ↔ WorkStudio 页面会话适配层 ─────────────────
//
// 这是两套交互模型的唯一接缝，不是 GenOffice 主进程的复制：
//   GenOffice 打开 = 文件路径 → 这里 = page.get / page.bytes 的字节
//   GenOffice 保存 = 写路径 → 这里 = ura.page.commit（计划型写：
//     payload.type='plan', plan={kind:'bytes'}，exec 是唯一字节产生者）
//   GenOffice 对话框 / 菜单 → 这里 = 不承载，交给 WorkStudio 壳层
//
// 与 packages/docx/page/host.ts 的唯一区别：写通道从 saveBytes 换成 commit，
// 因此人写与 agent 写共用一条提交函数，version / epoch 永远同源。

import { sha256Hex } from '../shared/sha256'
import { currentSettings, onSettingChange } from '../shared/settings-store'
import { langFromSettings } from '../editor/lang'
import type { Receipt } from './env'
import type {
  ZoteroRendererRequest,
  ZoteroRendererResponse,
  ZoteroLocalCollection,
  ZoteroLocalItem,
  ZoteroLocalItemPage,
  ZoteroLocalCiteData,
  ZoteroLocalResult,
} from '../shared/ipc'

/** In-page/cross-tab implementation of the paste-link handshake (mirrors desktop API). */
interface OfferedLinkSource {
  path: string
  pageId: string
}
const linkSourceOffers = new Map<string, OfferedLinkSource>()
const offeredByPage = new Set<string>()
const linkMarkHandlers = new Map<string, Set<(token: string) => void>>()
const linkPendingMarks = new Map<string, Array<(bookmark: string | null) => void>>()
let linkChannel: BroadcastChannel | null = null
if (typeof BroadcastChannel !== 'undefined') {
  try {
    linkChannel = new BroadcastChannel('aidocs-link-source')
    linkChannel.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as {
        type?: string
        token?: string
        path?: string
        pageId?: string
        bookmark?: string | null
      }
      if (!msg?.token) return
      if (msg.type === 'offer' && msg.path && msg.pageId)
        linkSourceOffers.set(msg.token, { path: msg.path, pageId: msg.pageId })
      else if (msg.type === 'withdraw') {
        linkSourceOffers.delete(msg.token)
      } else if (msg.type === 'mark-request') {
        if (offeredByPage.has(msg.token)) {
          for (const handler of linkMarkHandlers.get(msg.pageId ?? '') ?? []) handler(msg.token)
        }
      } else if (msg.type === 'mark-result') {
        const waiters = linkPendingMarks.get(msg.token) ?? []
        linkPendingMarks.delete(msg.token)
        for (const resolve of waiters) resolve(msg.bookmark ?? null)
      }
    }
  } catch {
    linkChannel = null
  }
}
const broadcastLink = (msg: unknown): void => {
  try {
    linkChannel?.postMessage(msg)
  } catch {
    /* channel unavailable */
  }
}

export interface DocxHostInput {
  ref: string
  pageId: string
  name: string
  bytes: Uint8Array
  blobUrl: string
  hash: string
  version: string
  epoch: number
  /** 提交回执（version / epoch / applied / rejected）；agent 桥用它回执。 */
  onReceipt?: (receipt: Receipt) => void
}

export interface PageWriteState {
  version: string
  epoch: number
  /** 当前已落盘 / 已加载的内容哈希（插件级 CAS 令牌）。 */
  hash: string
  /** 下一次提交的来源：agent 批次期间为 'agent'。 */
  origin: 'page' | 'agent'
  lastReceipt: Receipt | null
  lastError: string | null
}

type Listener<T> = (value: T) => void

async function saveText(
  defaultName: string,
  text: string,
  mime: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const picker = (
    window as unknown as {
      showSaveFilePicker?: (options: {
        suggestedName?: string
        types?: Array<{ description: string; accept: Record<string, string[]> }>
      }) => Promise<{
        name: string
        createWritable(): Promise<{
          write(data: string): Promise<void>
          close(): Promise<void>
        }>
      }>
    }
  ).showSaveFilePicker
  if (picker) {
    try {
      const handle = await picker({
        suggestedName: defaultName,
        types: [{ description: 'Document', accept: { [mime]: [`.${defaultName.split('.').pop() ?? 'txt'}`] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(text)
      await writable.close()
      return { ok: true, path: handle.name }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return { ok: false }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = defaultName
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { ok: true, path: defaultName }
}

export function installDocxHost(input: DocxHostInput) {
  const bridge = window.workStudio
  // 旧版 bus 只承载主题 / dirty；新宿主由壳层负责，这里留空实现。
  const bus = { send: (_message: unknown): void => {}, on: (_cb: (message: { type: string; [key: string]: unknown }) => void): (() => void) => () => {} }
  const themeListeners = new Set<Listener<'light' | 'dark'>>()
  const path = input.ref
  let pendingConsumed = false

  const theme = (): 'light' | 'dark' =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

  const setTheme = (next: 'light' | 'dark'): void => {
    document.documentElement.dataset.theme = next
    document.documentElement.style.colorScheme = next
    for (const listener of themeListeners) listener(next)
  }

  bus.on((message) => {
    if (message.type === 'theme') {
      setTheme(message.theme === 'dark' ? 'dark' : 'light')
    }
  })

  // 编辑区输入 → 壳层脏态；保存成功后再清掉。GenOffice 自己不向宿主
  // 上报 dirty，这是两边交互模型差异需要补的一小段胶水。
  document.addEventListener(
    'input',
    (event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.ProseMirror, [contenteditable="true"]')) {
        bus.send({ type: 'dirty', dirty: true })
      }
    },
    true,
  )

  const write: PageWriteState = {
    version: input.version,
    epoch: input.epoch,
    hash: input.hash,
    origin: 'page',
    lastReceipt: null,
    lastError: null,
  }

  async function commit(
    data: ArrayBuffer,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const bytes = new Uint8Array(data)
      if (bytes.byteLength === 0) return { ok: false, error: '序列化产出空字节' }
      const result = await bridge.command<Receipt>('docx', 'docx', 'save', {
        ref: input.ref,
        pageId: input.pageId,
        bytes,
        baseHash: write.hash,
        type: write.origin,
      })
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      const receipt = result.data
      write.version = receipt.hash
      write.epoch = 0
      write.hash = receipt.hash
      write.lastReceipt = receipt
      write.lastError = null
      input.onReceipt?.(receipt)
      return { ok: true }
    } catch (error) {
      write.lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, error: write.lastError }
    }
  }

  const save = commit

  const zotero = <T,>(payload: Record<string, unknown>): Promise<ZoteroLocalResult<T>> =>
    bridge
      .command<ZoteroLocalResult<T>>('docx', 'docx', 'zotero', payload)
      .then((result) =>
        result.ok
          ? result.data
          : {
              ok: false as const,
              errorCode: 'bad-response' as const,
              error: `${result.error.code}: ${result.error.message}`,
            },
      )
      .catch((error: unknown) => ({
        ok: false as const,
        errorCode: 'bad-response' as const,
        error: error instanceof Error ? error.message : String(error),
      }))

  const zoteroHandlers = new Set<(request: ZoteroRendererRequest) => void>()
  let zoteroSubscribed = false
  const subscribeZotero = (): void => {
    if (zoteroSubscribed) return
    zoteroSubscribed = true
    void bridge.subscribe('docx', 'events').catch(() => undefined)
    bridge.onUpdate((update) => {
      if (update.type !== 'event' || update.event !== 'zotero') return
      if (update.domain !== 'docx' || update.resource !== 'events') return
      const data = update.data as
        | { pageId?: unknown; requestId?: unknown; command?: unknown; args?: unknown }
        | null
      if (!data || data.pageId !== input.pageId || typeof data.requestId !== 'string') return
      if (typeof data.command !== 'string') return
      const request: ZoteroRendererRequest = {
        requestId: data.requestId,
        command: data.command,
        args: Array.isArray(data.args) ? data.args : [],
      }
      for (const handler of zoteroHandlers) handler(request)
    })
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      if (!zoteroSubscribed) return
      void bridge
        .command('docx', 'docx', 'zotero', {
          action: 'zoteroDetach',
          pageId: input.pageId,
        })
        .catch(() => undefined)
    })
  }

  const base: Record<string, unknown> = {
    // 文档生命周期
    consumePendingOpenDocx: async () => {
      if (pendingConsumed) return null
      pendingConsumed = true
      return {
        path,
        name: input.name,
        dataUrl: input.blobUrl,
        hash: input.hash,
      }
    },
    consumeNewBlankDoc: async () => false,
    consumeAiDocContent: async () => null,
    consumeHeadlessExport: async () => null,
    headlessExportDone: () => undefined,
    openDocx: () =>
      new Promise<{
        path: string
        name: string
        dataUrl: string
        hash: string
      } | null>((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.docx,.docm,.dotx'
        input.style.display = 'none'
        document.body.append(input)
        const done = (value: {
          path: string
          name: string
          dataUrl: string
          hash: string
        } | null): void => {
          input.remove()
          resolve(value)
        }
        input.addEventListener('change', () => {
          const file = input.files?.[0]
          if (!file) return done(null)
          void (async () => {
            try {
              const bytes = new Uint8Array(await file.arrayBuffer())
              const url = URL.createObjectURL(
                new Blob([bytes], {
                  type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                }),
              )
              done({ path: file.name, name: file.name, dataUrl: url, hash: hashOf(bytes) })
            } catch {
              done(null)
            }
          })()
        }, { once: true })
        input.addEventListener('cancel', () => done(null), { once: true })
        input.click()
      }),
    openDocxPath: async () => null,
    openDocxDecrypt: async () => ({ ok: false, reason: 'unsupported' }),
    confirmDocumentReplace: async () => true,
    onOpenDocx: () => () => undefined,
    onRenamedDocx: () => () => undefined,

    // 保存：全部走 commit（计划型写）
    saveDocx: async (_path: string, data: ArrayBuffer) => commit(data),
    // 另存为 / 新建属于宿主文件管理；插件不写非当前 ref，避免误覆盖当前文档。
    saveDocxAs: async () => ({ ok: false, error: '另存为由宿主文件管理处理' }),
    saveDocxNew: async () => ({ ok: false, error: '新建由宿主文件管理处理' }),
    saveDocxTo: async () => ({ ok: false, error: '指定路径保存由宿主文件管理处理' }),
    writeRecoveryCopy: async () => ({ ok: false, error: '当前插件不支持写入恢复副本' }),
    setDocPassword: async () => ({ ok: false, error: '当前插件不支持设置打开密码' }),
    docPasswordIntentRevision: async () => 0,
    discardDocPasswordIntents: async () => ({ ok: true }),

    // 主题 / 语言 / 偏好：语言与纸张配色来自插件设置，改动即时下发。
    getLanguage: async () => langFromSettings(),
    onLanguageChanged: (handler: Listener<'zh'>) =>
      onSettingChange('locale', () => handler(langFromSettings() as 'zh')),
    getTheme: async () => theme(),
    onThemeChanged: (handler: Listener<'light' | 'dark'>) => {
      themeListeners.add(handler)
      return () => themeListeners.delete(handler)
    },
    getDocumentTheme: async () => currentSettings().docTheme,
    onDocumentThemeChanged: (handler: Listener<'follow' | 'light' | 'dark'>) =>
      onSettingChange('docTheme', (value) => handler(value as 'follow' | 'light' | 'dark')),
    getAiPanelPrefs: async () => ({
      side: 'right',
      fontSize: 'default',
      customFontSize: 14,
      spellcheck: false,
      openInNewDocs: false,
      showAiSidebar: false,
    }),
    onAiPanelPrefsChanged: () => () => undefined,
    getAuthorName: async () => currentSettings().identity.authorName,
    onAuthorNameChanged: () => () => undefined,
    getAutoSaveDefault: async () => ({ on: true, updatedAt: 1 }),
    onAutoSaveDefaultChanged: () => () => undefined,

    // AI 关闭：设置面板不显示，历史记录也不需要 projectApi
    aiGskStatus: async () => ({ loggedIn: false }),
    aiGskLogin: async () => undefined,
    kbList: async () => [],
    kbRead: async (_path: string, offset: number) => ({
      text: '',
      totalChars: 0,
      offset,
    }),
    getAiSettings: async () => ({
      provider: 'custom',
      providers: {},
      customEndpoints: [],
      gskToolsEnabled: false,
    }),
    setAiSettings: async () => undefined,
    onAiSettingsChanged: () => () => undefined,

    // 最近文件 / 附件 / 图片
    getRecentFiles: async () => [],
    getPathForFile: (file: File) => file.name,
    fetchImage: async (src: string) => src,
    pickImage: () =>
      new Promise<{ base64: string; mime: string; name: string } | null>((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'image/png,image/jpeg,image/gif'
        input.addEventListener('change', () => {
          const file = input.files?.[0]
          if (!file) return resolve(null)
          const reader = new FileReader()
          reader.onload = () => {
            const result = String(reader.result ?? '')
            const comma = result.indexOf(',')
            resolve({
              base64: comma >= 0 ? result.slice(comma + 1) : '',
              mime: file.type || 'image/png',
              name: file.name,
            })
          }
          reader.onerror = () => resolve(null)
          reader.readAsDataURL(file)
        })
        input.click()
      }),
    offerLinkSource: (token: string | null) => {
      if (token === null) {
        for (const t of [...offeredByPage]) {
          offeredByPage.delete(t)
          linkSourceOffers.delete(t)
          broadcastLink({ type: 'withdraw', token: t })
        }
        return
      }
      offeredByPage.add(token)
      linkSourceOffers.set(token, { path, pageId: input.pageId })
      broadcastLink({ type: 'offer', token, path, pageId: input.pageId })
    },
    claimLinkSource: async (token: string, commit: boolean) => {
      const source = linkSourceOffers.get(token)
      if (!source) return null
      if (!commit) return { path: source.path }
      return await new Promise<{ path: string; bookmark?: string } | null>((resolve) => {
        let done = false
        const finish = (bookmark: string | null) => {
          if (done) return
          done = true
          resolve(bookmark ? { path: source.path, bookmark } : null)
        }
        const waiters = linkPendingMarks.get(token) ?? []
        waiters.push(finish)
        linkPendingMarks.set(token, waiters)
        broadcastLink({ type: 'mark-request', token, pageId: source.pageId })
        // same-page source: invoke directly
        if (source.pageId === input.pageId) {
          for (const handler of linkMarkHandlers.get(source.pageId) ?? []) handler(token)
        }
        setTimeout(() => finish(null), 2500)
      })
    },
    onLinkSourceMark: (handler: (token: string) => void) => {
      const set = linkMarkHandlers.get(input.pageId) ?? new Set()
      set.add(handler)
      linkMarkHandlers.set(input.pageId, set)
      return () => {
        set.delete(handler)
      }
    },
    linkSourceMarked: (token: string, bookmark: string | null) => {
      const waiters = linkPendingMarks.get(token) ?? []
      linkPendingMarks.delete(token)
      for (const resolve of waiters) resolve(bookmark)
      broadcastLink({ type: 'mark-result', token, bookmark })
    },
    listThemes: async () => [],
    pickAttachments: async () => [],
    addAttachmentPaths: async () => [],
    readAttachment: async () => null,
    readAttachmentImage: async () => null,
    onViewImage: () => () => undefined,
    saveImageAs: async () => undefined,
    writeExportImage: async () => ({ ok: true }),
    pickExportImagesTarget: async () => null,
    takeExportPdf: async () => null,

    // 打印 / 导出：HTML / Markdown 走浏览器文件保存；PDF 仍交给打印链路
    print: () => window.print(),
    printPdfBuffer: async () => ({ ok: true }),
    saveMergedPdf: async () => ({ ok: true }),
    exportHtml: async (defaultName: string, html: string) => {
      const name = defaultName.replace(/\.docx$/i, '.html')
      return saveText(name, html, 'text/html')
    },
    exportMarkdown: async (
      defaultName: string,
      markdown: string,
      images: unknown[],
    ) => {
      const name = defaultName.replace(/\.docx$/i, '.md')
      const result = await saveText(name, markdown, 'text/markdown')
      return { ...result, imagesDropped: images.length }
    },

    // 关闭 / 菜单 / 上下文菜单：宿主不承载这些 chrome，交给页面自身
    onCloseCheck: () => () => undefined,
    onCloseSaveRequest: () => () => undefined,
    reportCloseCheck: () => undefined,
    reportCloseSaveResult: () => undefined,
    reportViewMenuState: () => undefined,
    onMenuCommand: () => () => undefined,
    onMcpCommand: () => () => undefined,
    reportMcpResult: () => undefined,
    signalMcpReady: () => undefined,
    onContextMenuRequest: () => () => undefined,
    armContextMenu: () => undefined,
    claimContextMenu: () => undefined,
    onTeardown: () => () => undefined,

    // 其它可选能力
    convertAltChunkHtml: async () => null,
    openSourcePath: () => undefined,
    openNewTab: () => undefined,
    spellDiag: () => undefined,
    zoteroAvailable: async () => {
      try {
        const result = await bridge.command<boolean>('docx', 'docx', 'zotero', {
          action: 'available',
        })
        return result.ok && result.data === true
      } catch {
        return false
      }
    },
    zoteroSearch: (query: string) =>
      zotero<ZoteroLocalItem[]>({ action: 'search', query }),
    zoteroCollections: () =>
      zotero<ZoteroLocalCollection[]>({ action: 'collections' }),
    zoteroCollectionItems: (collectionKey: string | null, query: string, start = 0) =>
      zotero<ZoteroLocalItemPage>({
        action: 'collectionItems',
        collectionKey: collectionKey ?? '',
        query,
        start,
      }),
    zoteroCiteData: (keys: string[], style: string) =>
      zotero<ZoteroLocalCiteData[]>({ action: 'citeData', keys: JSON.stringify(keys), style }),
    onZoteroRequest: (handler: (request: ZoteroRendererRequest) => void) => {
      zoteroHandlers.add(handler)
      subscribeZotero()
      return () => {
        zoteroHandlers.delete(handler)
      }
    },
    respondToZotero: (response: ZoteroRendererResponse) => {
      void bridge
        .command('docx', 'docx', 'zotero', {
          action: 'zoteroResponse',
          pageId: input.pageId,
          requestId: response.requestId,
          response: JSON.stringify(response),
        })
        .catch(() => undefined)
    },
    zoteroCommand: async (command: string) => {
      try {
        const result = await bridge.command<{
          ok: boolean
          errorCode?: string
          error?: string
        }>('docx', 'docx', 'zotero', {
          action: 'zoteroCommand',
          command,
          pageId: input.pageId,
        })
        return result.ok
          ? result.data
          : {
              ok: false,
              errorCode: 'operation-failed',
              error: `${result.error.code}: ${result.error.message}`,
            }
      } catch (error) {
        return {
          ok: false,
          errorCode: 'operation-failed',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    webSearch: async () => [],
    skillsList: async () => [],
    skillText: async () => '',
    runCli: async () => ({ ok: true }),
  }

  // 只暴露 WorkStudio 页面会话承载的桌面语义；未实现项属于宿主 chrome，
  // 由壳层承担，不进入 GenOffice 页面。
  window.desktop = base as unknown as typeof window.desktop

  return {
    write,
    /** agent 批次期间切换提交来源（页面 flush 用 'page'，agent 应用用 'agent'）。 */
    setOrigin(origin: 'page' | 'agent') {
      write.origin = origin
    },
    getVersion: () => write.version,
    getEpoch: () => write.epoch,
    getHash: () => write.hash,
    lastReceipt: () => write.lastReceipt,
    lastError: () => write.lastError,
  }
}

export type DocxHost = ReturnType<typeof installDocxHost>

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function hashOf(bytes: Uint8Array): string {
  return sha256Hex(bytes)
}
