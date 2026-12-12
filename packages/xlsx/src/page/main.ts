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

  try {
    rootEl().textContent = '正在读取工作簿…'
    const status = await channel.read<{
      name: string
      size: number
      hash: string
      format?: 'xlsx' | 'csv'
      baselineSize?: number
      passwordRequired?: boolean
    }>('status')

    // 加密工作簿：先要密码，解密成功再 reload 重新走一遍启动（解密结果留在引擎内存）。
    if (status.passwordRequired === true) {
      showPasswordPrompt(channel)
      return
    }

    try {
      await channel.attach()
    } catch (error) {
      if (error instanceof PageError) await channel.attach(true)
      else throw error
    }

    // 崩溃恢复副本优先：有草稿就用草稿字节当启动数据（走整份字节那条路）。
    const draft = await askDraft(channel)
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
      await import('@sheets/main')
      installAgent(channel, bridge)
      locate()
      keepPageLease(channel, bridge)
      return
    }

    const meta = await channel.read<Record<string, unknown>>('meta')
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
        `工作簿 ${inlineSize} 字节超过页面直读上限（wasm 引擎不可用）；请先安装完整引擎`,
      )

    const bridge = createBridge(channel, { hash: status.hash, supportsEngineRange: streaming })
    window.__xlsxPlus = bridge

    let bytes: Uint8Array | undefined
    let sheets: unknown[] = []
    let version = status.hash
    let size = status.size
    if (!streaming) {
      const opened = await bridge.bytes()
      bytes = opened.bytes
      sheets = parseWorkbook(bytes)
      version = opened.hash
      size = bytes.byteLength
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

    await import('@sheets/main')
    installAgent(channel, bridge)
    locate()

    keepPageLease(channel, bridge)
  } catch (error) {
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
