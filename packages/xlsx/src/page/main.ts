/**
 * xlsx 页面入口。
 *
 *   1. `?ref=` → `page status` 拿哈希与体积
 *   2. `page meta`：wasm 可用时是完整元数据（流式打开），否则是薄清单
 *   3. 装 `window.__xlsxPlus`（编辑器唯一 I/O 出口）
 *   4. 流式：只注入元数据；回退：取整份字节并本地解析出工作表快照
 *   5. 启动 `@sheets/main`（GenOffice Sheets 渲染层，fork 只覆盖改过的文件）
 */

import '@work-studio/sdk/global'

import { installAgent, locateCell } from './agent'
import { createBridge, setHostTheme, type EditorBridge } from './bridge'
import { Channel, PageError } from './channel'
import { askDraft } from './draft'
import { parseWorkbook } from '../shared/xlsx-parse'
import { initSettings, onSettingsChange } from '../shared/settings-store'
import type { XlsxSettings } from '../shared/settings'

/** 没有 wasm 时页面要自己解析整份字节，超过这个体积就明确拒绝。 */
const MAX_INLINE_BYTES = 64 * 1024 * 1024

function rootEl(): HTMLElement {
  const root = document.getElementById('root')
  if (!root) throw new Error('缺少 #root')
  return root
}

function showError(message: string): void {
  const root = rootEl()
  root.innerHTML = ''
  root.className = 'boot'
  root.dataset.error = '1'
  root.textContent = message
}

// ─── 启动加载进度 UI（React 挂载前；打开大 CSV/大 XLSX 时最需要）──────
// 引擎通过 `xlsx/events` 的 `open-progress` 事件上报真实阶段（CSV 物化两遍
// 写 XML/压缩、引擎建索引）；这里只做阶段到百分比的映射，单调不回退。

interface BootProgressElements {
  bar: HTMLElement | null
  fill: HTMLElement | null
  percent: HTMLElement | null
  detail: HTMLElement | null
  elapsed: HTMLElement | null
}

let bootProgressPercent = 2
let bootProgressDetail = '准备中…'
let bootProgressStartedAt = Date.now()
let bootProgressTimer: ReturnType<typeof setInterval> | null = null
let bootProgressElements: BootProgressElements | null = null

function initBootProgress(): void {
  bootProgressElements = {
    bar: document.getElementById('boot-bar'),
    fill: document.getElementById('boot-fill'),
    percent: document.getElementById('boot-percent'),
    detail: document.getElementById('boot-detail'),
    elapsed: document.getElementById('boot-elapsed'),
  }
  bootProgressStartedAt = Date.now()
  renderBootElapsed()
  if (bootProgressTimer !== null) clearInterval(bootProgressTimer)
  bootProgressTimer = setInterval(() => {
    if (!bootProgressElements?.fill?.isConnected) {
      stopBootProgress()
      return
    }
    renderBootElapsed()
  }, 250)
}

function stopBootProgress(): void {
  if (bootProgressTimer !== null) clearInterval(bootProgressTimer)
  bootProgressTimer = null
}

function renderBootElapsed(): void {
  const elapsed = bootProgressElements?.elapsed
  if (!elapsed) return
  const seconds = Math.max(0, (Date.now() - bootProgressStartedAt) / 1000)
  elapsed.textContent = `已用 ${seconds.toFixed(1)} 秒`
}

function setBootProgress(percent: number, detail?: string): void {
  const clamped = Math.min(99, Math.max(0, Math.round(percent)))
  if (clamped > bootProgressPercent) bootProgressPercent = clamped
  if (detail) bootProgressDetail = detail
  const elements = bootProgressElements
  if (!elements) return
  if (elements.fill) elements.fill.style.width = `${bootProgressPercent}%`
  if (elements.bar) elements.bar.setAttribute('aria-valuenow', String(bootProgressPercent))
  if (elements.percent) elements.percent.textContent = `${bootProgressPercent}%`
  if (elements.detail) elements.detail.textContent = bootProgressDetail
}

function applyOpenProgressEvent(phase: string, fraction: number): void {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
  if (phase === 'prepare') {
    if (bootProgressPercent < 22) setBootProgress(21, '读取文件…')
  } else if (phase === 'materialize-csv-read') {
    setBootProgress(22 + f * 16, `解析 CSV 结构 ${Math.round(f * 100)}%`)
  } else if (phase === 'materialize-csv-write') {
    setBootProgress(38 + f * 38, `生成工作表数据 ${Math.round(f * 100)}%`)
  } else if (phase === 'engine-open') {
    setBootProgress(78, '正在建立引擎索引（大文件可能较久）…')
  } else if (phase === 'engine-ready') {
    setBootProgress(88, '引擎就绪，正在准备界面…')
  }
}

function watchOpenProgress(ref: string): void {
  const bridge = window.workStudio
  if (!bridge) return
  bridge.onUpdate?.((update) => {
    if (update.domain !== 'xlsx' || update.resource !== 'events') return
    if (update.type !== 'event' || update.event !== 'open-progress') return
    const data = update.data as
      | { ref?: unknown; phase?: unknown; fraction?: unknown }
      | undefined
    if (!data || data.ref !== ref) return
    applyOpenProgressEvent(String(data.phase ?? ''), Number(data.fraction ?? 0))
  })
  const subscribed = bridge.subscribe?.('xlsx', 'events')
  if (subscribed && typeof subscribed.catch === 'function') subscribed.catch(() => undefined)
}

/** 加密工作簿的极简解锁界面（启动早期，编辑器还没挂载）。 */
function showPasswordPrompt(channel: Channel): void {
  const root = rootEl()
  root.innerHTML = ''
  root.className = 'boot'
  root.removeAttribute('data-error')
  const form = document.createElement('form')
  form.style.cssText = 'display:flex;flex-direction:column;gap:8px;max-width:320px;margin:24px auto;font:14px system-ui,sans-serif;'
  const title = document.createElement('p')
  title.textContent = '该工作簿已加密，请输入密码'
  const input = document.createElement('input')
  input.type = 'password'
  input.autocomplete = 'current-password'
  input.placeholder = '密码'
  input.style.cssText = 'padding:6px 8px;border:1px solid #bbb;border-radius:4px;'
  const submit = document.createElement('button')
  submit.type = 'submit'
  submit.textContent = '打开'
  submit.style.cssText = 'padding:6px 8px;border-radius:4px;border:1px solid #888;cursor:pointer;'
  const error = document.createElement('p')
  error.style.cssText = 'color:#c62828;margin:0;'
  form.append(title, input, submit, error)
  form.onsubmit = (event) => {
    event.preventDefault()
    const password = input.value
    if (password === '') {
      error.textContent = '请输入密码'
      return
    }
    submit.disabled = true
    void channel
      .read<{ size: number }>('unlock', { password })
      .then(() => location.reload())
      .catch((reason: unknown) => {
        submit.disabled = false
        error.textContent = reason instanceof Error ? reason.message : String(reason)
      })
  }
  root.append(form)
  input.focus()
}

function watchTheme(): void {
  const bridge = window.workStudio
  if (!bridge) return
  void bridge
    .subscribe('shell', 'appearance')
    .then((snapshot) => setHostTheme((snapshot as { theme?: string } | null)?.theme))
    .catch(() => undefined)
  bridge.onUpdate((update) => {
    if (update.domain !== 'shell' || update.resource !== 'appearance') return
    if (update.type !== 'snapshot' && update.type !== 'patch') return
    const data = update.data as { theme?: string } | undefined
    if (data && 'theme' in data) setHostTheme(data.theme)
  })
}

declare global {
  interface Window {
    __xlsxPlus?: EditorBridge
  }
}
/**
 * 插件设置 → 编辑器读的 localStorage 偏好。
 * `useAutoSavePref` 把 localStorage 当 per-window 覆盖，所以启动时先对齐到设置值；
 * 间隔与语言由 store 实时提供，不需要镜像。
 */
function applySettingsToEditor(settings: XlsxSettings): void {
  try {
    localStorage.setItem('ai-sheets-auto-save', settings.autoSave.on ? '1' : '0')
  } catch {
    /* 存储不可用：设置只在本页生效 */
  }
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const ref = params.get('ref') ?? ''
  const locator = params.get('locator')
  const locate = (): void => {
    if (!locator || locator === 'xlsx:file') return
    void locateCell(locator).catch((error) => console.warn('[xlsx] 定位失败：', error.message))
  }
  if (!ref) {
    showError('缺少 ?ref=：请从工作区打开一个 .xlsx 文件。')
    return
  }

  watchTheme()

  // 插件设置先到位：编辑器模块一加载就要读语言 / 自动保存默认。
  applySettingsToEditor(await initSettings())
  onSettingsChange(applySettingsToEditor)

  const pageId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `page-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const channel = new Channel(ref, pageId)

  initBootProgress()
  watchOpenProgress(ref)
  try {
    setBootProgress(8, '读取文件信息…')
    const status = await channel.read<{
      name: string
      size: number
      hash: string
      format?: 'xlsx' | 'csv'
      baselineSize?: number
      passwordRequired?: boolean
    }>('status')
    setBootProgress(12, `读取文件信息完成：${status.name}`)

    // 加密工作簿：先要密码，解密成功再 reload 重新走一遍启动（解密结果留在引擎内存）。
    if (status.passwordRequired === true) {
      stopBootProgress()
      showPasswordPrompt(channel)
      return
    }

    setBootProgress(14, '建立会话…')
    try {
      await channel.attach()
    } catch (error) {
      if (error instanceof PageError) await channel.attach(true)
      else throw error
    }
    setBootProgress(18, '检查恢复副本…')

    // 崩溃恢复副本优先：有草稿就用草稿字节当启动数据（走整份字节那条路）。
    // 草稿也要受页面直读上限约束：大文件草稿在渲染进程整包解析会重演卡死/OOM。
    let draft = await askDraft(channel)
    if (draft && draft.byteLength > MAX_INLINE_BYTES) {
      console.warn(
        `[xlsx] 恢复副本 ${(draft.byteLength / 1048576).toFixed(1)} MB 超过页面直读上限，已丢弃`,
      )
      void channel.call('draftClear', {}).catch(() => undefined)
      draft = null
    }
    if (draft) {
      const bridge = createBridge(channel, { hash: status.hash, supportsEngineRange: false })
      window.__xlsxPlus = bridge
      const sheets = parseWorkbook(draft)
      const container = rootEl()
      container.textContent = ''
      container.removeAttribute('data-error')
      container.className = ''
      window.__xlsxBoot = {
        sessionId: ref,
        data: {
          name: status.name, ref, version: status.hash, size: draft.byteLength,
          sheets: sheets as never, restoredFromRecovery: true,
        },
        epoch: 0,
        bytes: draft,
      }
      setBootProgress(93, '加载编辑器…')
      await import('@sheets/main')
      installAgent(channel, bridge)
      locate()
      keepPageLease(channel, bridge)
      return
    }

    setBootProgress(22, '解析工作簿结构…')
    const meta = await channel.read<Record<string, unknown>>('meta')
    setBootProgress(90, '工作簿结构已就绪，准备界面…')
    const streaming = meta['source'] === 'wasm'
    if (!streaming)
      // 降级留痕：否则只能从“状态栏变成垫底的 1,000 行”“公式全空”反推。
      console.warn(
        '[xlsx] wasm 引擎不可用，已回退到整份字节 + TS 解析：',
        String(meta['degraded'] ?? 'unknown'),
      )
    // CSV 的直读体积是**物化基线**，不是 CSV 源体积：20 MB 的 CSV 可能物化成
    // 80 MB 的 XLSX，拿源体积判上限会直接爆在浏览器里（§6.3）。
    const inlineSize = Number(meta['baselineSize'] ?? status.size ?? 0)
    if (!streaming && inlineSize > MAX_INLINE_BYTES)
      throw new PageError(
        'command.too-large',
        `工作簿 ${inlineSize} 字节超过页面直读上限（wasm 引擎不可用）；请改用流式引擎宿主重试`,
      )

    const bridge = createBridge(channel, { hash: status.hash, supportsEngineRange: streaming })
    window.__xlsxPlus = bridge

    let bytes: Uint8Array | undefined
    let sheets: unknown[] = []
    let version = status.hash
    let size = status.size
    if (!streaming) {
      setBootProgress(92, '读取工作簿数据…')
      const opened = await bridge.bytes()
      bytes = opened.bytes
      sheets = parseWorkbook(bytes)
      version = opened.hash
      size = bytes.byteLength
      setBootProgress(95, '解析工作簿完成…')
    } else {
      // 占位快照：真正的 sheets/styles 由宿主在启动时用 `meta` 重建；
      // 万一 meta 解析失败，至少保证工作表名/id 与引擎会话一致。
      const listed = Array.isArray(meta['sheets']) ? (meta['sheets'] as Array<Record<string, unknown>>) : []
      sheets = listed.map((sheet) => ({ id: String(sheet['id'] ?? ''), name: String(sheet['name'] ?? ''), cells: {} }))
    }

    const container = rootEl()
    container.textContent = ''
    container.removeAttribute('data-error')
    container.className = ''

    window.__xlsxBoot = {
      sessionId: ref,
      data: {
        name: status.name,
        ref,
        version,
        size,
        sheets: sheets as never,
        // CSV 会话：宿主要把这些带进 `WorkbookFile`，renderer 才会走 CSV 保存。
        ...(meta['format'] === 'csv'
          ? {
              format: 'csv' as const,
              ...(meta['csvDialect'] ? { csvDialect: meta['csvDialect'] } : {}),
              ...(meta['emptyCsv'] === true ? { emptyCsv: true } : {}),
            }
          : {}),
      },
      epoch: 0,
      ...(bytes ? { bytes } : {}),
    }

    setBootProgress(95, '加载编辑器…')
    await import('@sheets/main')
    installAgent(channel, bridge)
    locate()

    setBootProgress(98, '即将就绪…')
    keepPageLease(channel, bridge)
  } catch (error) {
    stopBootProgress()
    const message =
      error instanceof PageError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error)
    showError(`打开失败：${message}`)
  }
}

function keepPageLease(channel: Channel, bridge: EditorBridge): void {
  const beat = setInterval(() => {
    void channel.report({ hash: bridge.hash() }).catch(() => undefined)
  }, 15_000)
  window.addEventListener('pagehide', () => {
    clearInterval(beat)
    channel.detach()
  }, { once: true })
}

void boot()
