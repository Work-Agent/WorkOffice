// ─── PDF 页面入口（WorkStudio SDK） ───────────────────────────────────
//
// 1. `?ref=` → pdf.load 拿元数据（≤16 MB 同时带字节）
// 2. 大文件用 pdf.chunk 按块拼装（预分配一次）
// 3. 注入 __pdfBoot，启动 PDF.js 查看器
// 4. 页面只读：不调用 save / saveBytes；另存副本走宿主 save token。

import { assembleBytes, MAX_PDF_BYTES, prefetchChunks } from '../shared/chunk'
import type { PdfBoot } from '../shared/pdf-types'
import { channel } from './channel'
import type { LoadResult } from './env'
import { initSettings } from '../shared/settings-store'

const CHUNK_BYTES = 4 * 1024 * 1024
/** 大文件分块的预取窗口：顺序消费时提前把后面几块拉上来。 */
const CHUNK_PREFETCH = 3

function fail(message: string): void {
  const boot = document.querySelector<HTMLElement>('.ws-boot')
  if (!boot) return
  boot.dataset.error = '1'
  boot.textContent = message
}

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/** 单块请求：优先要 typed array，宿主桥不保留时退回 base64。 */
function chunkFetcher(ref: string, hash: string) {
  return async (start: number, length: number): Promise<Uint8Array> => {
    let result = await channel.chunk({ ref, start, length, hash })
    if (result.bytes instanceof Uint8Array) return result.bytes
    if (typeof result.data === 'string') return decodeBase64(result.data)
    result = await channel.chunk({ ref, start, length, hash, base64: true })
    if (typeof result.data === 'string') return decodeBase64(result.data)
    throw new Error('pdf.chunk 没有返回字节')
  }
}

/**
 * 大文件分块拼装：顺序消费 + 预取窗口（>16 MB 时每块 IPC 不再串行等待）。
 * 预取/拼装的纯逻辑在 shared/chunk.ts，页面只负责通道与解码。
 */
async function fetchChunks(ref: string, size: number, hash: string): Promise<Uint8Array> {
  const reader = prefetchChunks(chunkFetcher(ref, hash), {
    size,
    chunkBytes: CHUNK_BYTES,
    prefetch: CHUNK_PREFETCH,
  })
  try {
    return await assembleBytes((range) => reader.read(range), {
      size,
      chunkBytes: CHUNK_BYTES,
      maxBytes: MAX_PDF_BYTES,
    })
  } finally {
    reader.dispose()
  }
}

async function loadBytes(ref: string, loaded: LoadResult): Promise<Uint8Array> {
  if (loaded.bytes instanceof Uint8Array) return loaded.bytes
  if (typeof loaded.data === 'string' && loaded.data.length > 0) {
    return decodeBase64(loaded.data)
  }
  // IPC 极端情况下不保留 typed array：小文件用 base64 再取一次。
  if (loaded.inline) {
    const retry = await channel.load(ref, { base64: true })
    if (typeof retry.data === 'string' && retry.data.length > 0) {
      return decodeBase64(retry.data)
    }
  }
  return fetchChunks(ref, loaded.size, loaded.hash)
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const ref = params.get('ref') ?? ''
  const locator = params.get('locator') ?? ''
  if (!ref) {
    fail('缺少 ref：请从工作区打开 PDF 文档')
    return
  }

  // 查看器 chunk（React + PDF.js，约 725KB）与下面的 IPC / 字节读取并行下载解析。
  // 只 import 模块、不渲染：`__pdfBoot` 就绪后才调用 startViewer。
  // ?viewer=genoffice：并行试跑 GenOffice renderer fork；默认入口仍是旧查看器。
  const genoffice =
    params.get('viewer') === 'genoffice' ||
    params.get('genoffice') === '1' ||
    localStorage.getItem('workstudio.pdf.viewer') === 'genoffice'
  const viewerReady = genoffice
    ? import('../viewer/genoffice/main')
    : import('../viewer/main')
  // 失败由后面的 await 处理；这里先挂一个 catch，避免提前 return 时留下未处理拒绝。
  void viewerReady.catch(() => undefined)

  // 主题 / 设置 / 字节三路并行；主题与设置都不阻塞读文件。
  // 事件监听先装上：读大文件期间切换主题不会丢。
  let themeFromEvent = false
  channel.onTheme((next) => {
    themeFromEvent = true
    applyTheme(next)
  })
  const themeReady = channel.theme().catch(() => null)
  const settingsReady = initSettings()

  try {
    const loaded = await channel.load(ref, { lite: true })
    const bytes = await loadBytes(ref, loaded)
    // 首帧的默认缩放 / 侧栏 / 语言取自设置；正常情况下早已读取完成。
    await settingsReady
    const theme = await themeReady
    // 读文件期间已经收到过主题变更时，以事件为准，避免旧快照回写。
    if (theme && !themeFromEvent) applyTheme(theme)

    const bootData: PdfBoot = {
      ref,
      data: loaded.meta,
      bytes,
      version: loaded.hash,
      locator,
      refetch: async () => {
        const next = await channel.load(ref, { lite: true })
        return loadBytes(ref, next)
      },
      reload: async () => {
        const next = await channel.load(ref, { lite: true })
        return {
          bytes: await loadBytes(ref, next),
          data: next.meta,
          version: next.hash,
        }
      },
      watchExternal: (handler) => channel.watch(ref, handler),
      saveCopy: async (next) => {
        const token = await channel.pickSaveFile(loaded.meta.name)
        if (!token) return false
        await channel.saveCopy({ ref, token, bytes: next })
        return true
      },
    }
    window.__pdfBoot = bootData
    const { startViewer } = await viewerReady
    startViewer()
  } catch (error) {
    fail(`PDF 打开失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

void boot()
