// ─── GenOffice PDF renderer ⇄ WorkStudio 页面会话 ───────────────────
//
// 上游 App 只认 window.pdfApi。这里用当前 `__pdfBoot` 实现最小闭环：
//   - consumePending / readFileChunk → 启动字节
//   - save → 另存副本（没有待落盘编辑时）
//   - theme / language / dirty / AI 设置 → WorkStudio 页面会话
//
// Phase 0 只保证打开、渲染、翻页和「无编辑另存副本」；上游编辑请求的
// 落盘映射（markups / drawings / textEdits / page ops …）在后续阶段接入。
// 未实现的 API 走 Proxy 统一报错，避免静默丢数据。

import { currentSettings } from '../../shared/settings-store'
import type { PdfBoot } from '../../shared/pdf-types'

type AnyApi = Record<PropertyKey, unknown>
type Theme = 'light' | 'dark'

const VIRTUAL_PATH = 'workstudio://pdf'

function hasPendingEdits(request: Record<string, unknown>): boolean {
  const arrays = [
    'markups',
    'annotDeletes',
    'noteEdits',
    'drawings',
    'textEdits',
    'textInserts',
    'imageEdits',
    'staticFormFills',
    'stamps',
    'formValues',
    'formFields',
    'blankPages',
    'formWidgetEdits',
    'rotations',
    'deletedPages',
    'pageOrder',
    'redactions',
    'attachments',
  ]
  for (const key of arrays) {
    const value = request[key]
    if (Array.isArray(value) && value.length > 0) return true
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      if ((record['add'] as unknown[] | undefined)?.length) return true
      if ((record['remove'] as unknown[] | undefined)?.length) return true
    }
  }
  return Boolean(
    request['metadata'] ||
      request['outline'] ||
      request['encryption'] ||
      request['protectionDirty'] ||
      request['decryption'],
  )
}

export function createPdfHost(boot: PdfBoot): AnyApi {
  let pendingConsumed = false
  let currentBytes = boot.bytes

  const theme = (): Theme =>
    document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      ? 'dark'
      : 'light'

  const language = (): 'zh' | 'en' => {
    const setting = currentSettings().locale
    if (setting === 'zh' || setting === 'en') return setting
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }

  const core: AnyApi = {
    // 文档生命周期
    consumePending: async (): Promise<string | null> => {
      if (pendingConsumed) return null
      pendingConsumed = true
      return `${VIRTUAL_PATH}/${boot.ref}`
    },
    openSourcePath: async (): Promise<void> => undefined,
    readFile: async (): Promise<ArrayBuffer> => currentBytes.slice().buffer,
    readFileChunk: async (
      _path: string,
      start: number,
      end: number,
    ): Promise<{ data: Uint8Array; fileSize: number }> => ({
      data: currentBytes.subarray(start, Math.min(end, currentBytes.length)),
      fileSize: currentBytes.length,
    }),
    decryptPdf: async (bytes: Uint8Array) => ({
      ok: true as const,
      bytes,
      permissions: { modifying: true, copying: true, printing: 'high' as const },
      neededPassword: false,
      unlockedAs: 'owner' as const,
    }),
    isUntitled: async (): Promise<boolean> => false,
    autoRename: async (): Promise<{ renamed: boolean }> => ({ renamed: false }),
    setDirty: (): void => undefined,

    // 保存：Phase 0 不把上游编辑请求翻译成 PdfEdit，避免静默写错。
    save: async (request: Record<string, unknown>) => {
      if (hasPendingEdits(request)) {
        return {
          ok: false as const,
          error: 'GenOffice renderer fork：编辑落盘尚未接入（Phase 0 仅支持另存未修改副本）',
        }
      }
      const saved = await boot.saveCopy(currentBytes)
      if (!saved) return { ok: false as const, error: '已取消保存' }
      return { ok: true as const }
    },
    requestRedactionCopy: async (): Promise<boolean> => false,

    // 主题 / 语言 / 用户
    getTheme: async (): Promise<Theme> => theme(),
    onThemeChanged: (handler: (next: Theme) => void): (() => void) => {
      const observer = new MutationObserver(() => handler(theme()))
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      })
      return () => observer.disconnect()
    },
    getLanguage: async (): Promise<'zh' | 'en'> => language(),
    onLanguageChanged: (): (() => void) => () => undefined,
    getUsername: async (): Promise<string> => '',
    onUsernameChanged: (): (() => void) => () => undefined,
    getDefaultZoom: async (): Promise<'width' | 'page' | 'last'> => {
      const zoom = currentSettings().view.defaultZoom
      return zoom === 'fitPage' ? 'page' : zoom === 'actual' ? 'last' : 'width'
    },

    // 字体 / 文本编辑探针：渲染层可以显示菜单，落盘仍由后续阶段接
    listEditFonts: async (): Promise<string[]> => [],
    listFontFamilies: async (): Promise<string[]> => [],
    canDrawText: async (): Promise<boolean> => true,
    validateTextEdits: async (): Promise<unknown[]> => [],

    // 对比 / 附件 / OCR / 页操作：先返回明确空值，后续按 host 能力接
    compareReadPdf: async () => ({ ok: false as const, canceled: true as const }),
    compareReadOpen: async () => ({ ok: false as const, reason: '对比暂未接入' }),
    pickAttachmentFile: async () => ({ ok: false as const, cancelled: true as const }),
    exportAttachment: async () => ({ ok: false as const, cancelled: true as const }),
    listPageImages: async (): Promise<unknown[]> => [],
    listStaticFormFills: async (): Promise<unknown[]> => [],
    ocrPage: async (): Promise<null> => null,
    pageImagePng: async (): Promise<null> => null,
    pagePreviewPng: async (): Promise<null> => null,
    extractPages: async () => ({ ok: false as const, error: '暂未接入' }),
    insertPdf: async () => ({ ok: false as const, error: '暂未接入' }),
    insertBlankPage: async () => ({ ok: false as const, error: '暂未接入' }),
    splitPdf: async () => ({ ok: false as const, error: '暂未接入' }),
    mergePdf: async () => ({ ok: false as const, error: '暂未接入' }),
    mergePages: async () => ({ ok: false as const, error: '暂未接入' }),
    replacePages: async () => ({ ok: false as const, error: '暂未接入' }),
    setPageSize: async () => ({ ok: false as const, error: '暂未接入' }),
    splitPages: async () => ({ ok: false as const, error: '暂未接入' }),
    cropPages: async () => ({ ok: false as const, error: '暂未接入' }),
    restoreFile: async () => ({ ok: false as const, error: '暂未接入' }),
    exportImages: async () => ({ ok: false as const, error: '暂未接入' }),
    reduceFileSize: async () => ({ ok: false as const, canceled: true as const }),
    convertOffice: async (): Promise<void> => undefined,
    createDocument: async () => ({ ok: false as const, error: '暂未接入' }),

    // 证书签名：本插件明确不做
    listDigitalSignatures: async (): Promise<unknown[]> => [],
    pickCertificate: async (): Promise<null> => null,
    listSystemCertificates: async () => ({ ok: true as const, certificates: [] }),
    releaseCertificate: (): void => undefined,
    inspectCertificate: async () => ({ ok: false as const, reason: '暂未接入' }),
    signWithCertificate: async () => ({ ok: false as const, error: '暂未接入' }),
    listSavedSignatures: async (): Promise<unknown[]> => [],
    addSavedSignature: async (): Promise<unknown[]> => [],
    removeSavedSignature: async (): Promise<unknown[]> => [],

    // 打印：宿主能力还没接，先明确失败
    onPrintRequest: (): (() => void) => () => undefined,
    print: async () => ({ ok: false as const, error: '打印暂未接入' }),
    printFile: async () => ({ ok: false as const, error: '打印暂未接入' }),
    printImposed: async () => ({ ok: false as const, error: '打印暂未接入' }),
    imposePrint: async () => ({ ok: false as const, error: '打印暂未接入' }),
    saveImposedPdf: async () => ({ ok: false as const, error: '打印暂未接入' }),
    paperSizes: async () => ({ sizes: [] }),
    printerDuplex: async (): Promise<null> => null,
    listPrinters: async (): Promise<unknown[]> => [],
    printerOptions: async (): Promise<unknown[]> => [],

    // Shell 事件：页面内没有 Electron 菜单，保持空订阅
    onFileRenamed: (): (() => void) => () => undefined,
    onCloseSaveRequest: (): (() => void) => () => undefined,
    sendCloseSaveResult: (): void => undefined,
    onSaveAsRequest: (): (() => void) => () => undefined,
    sendSaveAsResult: (): void => undefined,
    onSaveAsFlow: (): (() => void) => () => undefined,
    onChromePressed: (): (() => void) => () => undefined,

    // AI 面板：Phase 0 不接 GenOffice AI，保留空偏好避免启动报错
    getAiPanelPrefs: async (): Promise<Record<string, unknown>> => ({}),
    setAiPanelPrefs: async (): Promise<Record<string, unknown>> => ({}),
    onAiPanelPrefsChanged: (): (() => void) => () => undefined,
    getAiSettings: async (): Promise<Record<string, unknown>> => ({}),
    setAiSettings: async (): Promise<void> => undefined,
    onAiSettingsChanged: (): (() => void) => () => undefined,
    openAiModelSettings: async (): Promise<void> => undefined,
    openSkillsSettings: async (): Promise<void> => undefined,
    skillsList: async (): Promise<unknown[]> => [],
    skillText: async (): Promise<string> => '',
    gskStatus: async () => ({ loggedIn: false }),
    aiStream: async (): Promise<void> => undefined,
    aiStreamCancel: async (): Promise<void> => undefined,
    onAiStream: (): (() => void) => () => undefined,
    imageSearch: async (): Promise<unknown[]> => [],
    fetchImage: async (): Promise<null> => null,
    generateImage: async () => ({ error: 'AI 未接入' }),
  }

  // 未列出的可选 API 统一失败：事件订阅返回空解绑函数，其余返回 rejected promise。
  return new Proxy(core, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined
      return async () => {
        throw new Error(`pdfApi.${String(prop)} 尚未接入`)
      }
    },
  })
}

export function installPdfHost(boot: PdfBoot): void {
  ;(window as unknown as { pdfApi: unknown }).pdfApi = createPdfHost(boot)
}
