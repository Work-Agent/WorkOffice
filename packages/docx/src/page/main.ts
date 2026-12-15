// ─── docx 页面入口（WorkStudio SDK） ───────────────────────────────
//
// 页面只做：取 ref → 取字节 → 装 window.desktop 适配层 → 启动编辑器
// → 登记页面租约 → 处理 Agent 请求 / 保存回执。
//
// 不订阅 workspace、不管理标签 / 文件列表；这些归宿主 shell。

import { installDocxHost, hashOf } from './host'
import { installPageQueue } from './lease'
import type { LoadResult, PageRequest } from './env'
import { MEASUREMENT_UNIT_KEY } from '../editor/units'
import { SPELLCHECK_KEY } from '../editor/spellcheck-pref'
import { currentSettings, initSettings, onSettingsChange } from '../shared/settings-store'
import type { DocxSettings } from '../shared/settings'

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

async function watchTheme(): Promise<void> {
  try {
    const snapshot = await window.workStudio.subscribe('shell', 'appearance')
    const theme = (snapshot as { theme?: unknown } | null)?.theme
    applyTheme(theme === 'dark' ? 'dark' : 'light')
  } catch {
    applyTheme(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  }
  window.workStudio.onUpdate((update) => {
    if (update.domain !== 'shell' || update.resource !== 'appearance') return
    if (update.type !== 'snapshot' && update.type !== 'patch') return
    const theme = (update.data as { theme?: unknown }).theme
    if (theme === 'light' || theme === 'dark') applyTheme(theme)
  })
}

/**
 * 插件设置 → 编辑器已有的 localStorage 偏好。
 *
 * 编辑器（含 vendor 组件）读 localStorage 决定单位 / 拼写 / 自动保存，
 * 这里在编辑器模块加载前先把设置写入，并在设置页改动时同步过去；
 * 事件让 `useMeasurementUnit` 等订阅者立即刷新，不必重新打开文档。
 */
function applySettingsToEditor(settings: DocxSettings): void {
  try {
    if (settings.units === 'auto') localStorage.removeItem(MEASUREMENT_UNIT_KEY)
    else localStorage.setItem(MEASUREMENT_UNIT_KEY, settings.units)
    localStorage.setItem(SPELLCHECK_KEY, settings.spellcheck ? '1' : '0')
    localStorage.setItem('aidocs.autoSave', settings.autoSave.on ? '1' : '0')
  } catch {
    /* 存储不可用：设置只在本页生效 */
  }
  window.dispatchEvent(new Event('aidocs:measurement-unit'))
  window.dispatchEvent(new Event('aidocs:spellcheck'))
}

async function waitForEditor(): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (document.querySelector('.app')) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('编辑器初始化超时')
}

/**
 * 旧版 .doc 导入提示：告诉用户编辑落在哪个 .docx 副本上。
 *
 * 不依赖宿主通知通道（页面白名单里没有），用一条可关闭的浮层；8 秒后自动
 * 收起，避免长期挡住编辑区。
 */
function showLegacyImportNotice(input: {
  sourceName: string
  name: string
  persisted: boolean
  warnings: string[]
}): void {
  const bar = document.createElement('div')
  bar.className = 'ws-legacy-import'
  bar.title = '点击关闭'
  const text = document.createElement('span')
  text.textContent = input.persisted
    ? `已从旧版 Word 文件「${input.sourceName}」导入，编辑保存到「${input.name}」；原文件不会被修改。`
    : `已从旧版 Word 文件「${input.sourceName}」导入，但无法写入「${input.name}」；编辑只在本页生效。`
  if (input.warnings.length > 0) {
    const detail = document.createElement('span')
    detail.textContent = `（导入提示：${input.warnings.slice(0, 2).join('；')}）`
    detail.style.opacity = '0.75'
    detail.style.marginLeft = '6px'
    text.append(detail)
  }
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '×'
  close.setAttribute('aria-label', '关闭导入提示')
  close.style.cssText =
    'all:unset;cursor:pointer;font-size:16px;line-height:1;padding:0 2px 0 10px;opacity:0.7'
  Object.assign(bar.style, {
    position: 'fixed',
    left: '50%',
    bottom: '28px',
    transform: 'translateX(-50%)',
    zIndex: '2147483000',
    maxWidth: 'min(720px, calc(100vw - 48px))',
    padding: '9px 14px',
    borderRadius: '8px',
    background: 'rgba(32, 33, 36, 0.92)',
    color: '#f5f5f5',
    font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
    boxShadow: '0 6px 24px rgba(0,0,0,0.28)',
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
  })
  bar.append(text, close)
  const dismiss = (): void => bar.remove()
  bar.addEventListener('click', dismiss)
  document.body.append(bar)
  setTimeout(dismiss, 8000)
}

async function loadDocument(ref: string): Promise<LoadResult> {
  const result = await window.workStudio.command<LoadResult>('docx', 'docx', 'load', {
    ref,
  })
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  if (result.data.bytes instanceof Uint8Array) return result.data
  // 极端情况下 invoke 没有保留 typed array：退到 base64。
  const fallback = await window.workStudio.command<LoadResult>('docx', 'docx', 'load', {
    ref,
    base64: true,
  })
  if (!fallback.ok) throw new Error(`${fallback.error.code}: ${fallback.error.message}`)
  return fallback.data
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const ref = params.get('ref') ?? ''
  const locator = params.get('locator') ?? ''
  if (!ref) {
    fail('缺少 ref：请从 WorkStudio 资源面板打开 DOCX 文档')
    return
  }

  try {
    await watchTheme()
    // 插件设置先到位：编辑器模块一加载就会读这些偏好。
    applySettingsToEditor(await initSettings())
    onSettingsChange(applySettingsToEditor)
    const loaded = await loadDocument(ref)
    const bytes = loaded.bytes instanceof Uint8Array
      ? loaded.bytes
      : new Uint8Array(
          atob(loaded.data ?? '')
            .split('')
            .map((char) => char.charCodeAt(0)),
        )
    const name = loaded.name || 'document.docx'
    const blobUrl = URL.createObjectURL(
      new Blob([bytes as unknown as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    )
    const pageId = crypto.randomUUID()
    const host = installDocxHost({
      ref,
      pageId,
      name,
      bytes,
      blobUrl,
      hash: loaded.hash || hashOf(bytes),
      version: loaded.hash || hashOf(bytes),
      epoch: 0,
    })
    const queue = installPageQueue({ ref, pageId, host, locator })

    const attached = await window.workStudio.command<{ pending?: PageRequest[] }>(
      'docx',
      'docx',
      'attach',
      { ref, pageId },
    )
    if (!attached.ok) throw new Error(`${attached.error.code}: ${attached.error.message}`)
    queue.touch()

    await import('../editor/main')
    await waitForEditor()
    if (loaded.format && loaded.format !== 'docx') {
      showLegacyImportNotice({
        sourceName: loaded.sourceName ?? name,
        name: loaded.name || name,
        persisted: loaded.persisted !== false,
        warnings: loaded.warnings ?? [],
      })
    }
    void queue.handlePending(attached.data?.pending ?? [])
    document.querySelector<HTMLElement>('.ws-boot')?.remove()
  } catch (error) {
    fail(`DOCX 打开失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

void boot()
