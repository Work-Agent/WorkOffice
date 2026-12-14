import { slideTarget } from '../shared/slide-location'
// ─── 页面入口 ─────────────────────────────────────────────────────────
//
// 1. `?ref=` → pptx.load 一次拿整份字节（没有分块、没有会话 id）
// 2. 装 Slides host：保存 / 另存 / 上报都接到页面通道
// 3. 挂载编辑器 → attach 领取租约 → 订阅 events → 处理 pending
//
// 页面是唯一写入者：编辑与助手的写都在这里落盘（pptx.save）。

// pptx-engine 在页面里依赖 node:Buffer / node:crypto；shim 必须先于任何
// pptx-engine 的调用执行（openPptx 在 host 安装时就跑）。
import '../editor/shims/buffer-global'
import { installCanvasKerning } from '../editor/canvas-kerning'

import { channel } from './channel'
import type { SlidesHost } from './host'
import { installPageQueue } from './lease'
import { initSettings, onSettingsChange } from '../shared/settings-store'
import type { PptxSettings } from '../shared/settings'

function fail(message: string): void {
  const boot = document.querySelector<HTMLElement>('.ws-boot')
  if (boot) {
    boot.dataset.error = '1'
    boot.textContent = message
    return
  }
  // 壳已挂载（.ws-boot 已被移除）：失败必须另起一条可见的错误条。
  // 否则界面只是一片空白，而所有页面命令都报 page-unavailable，排查方向全错。
  const bar = document.createElement('div')
  bar.className = 'ws-boot'
  bar.dataset.error = '1'
  bar.textContent = message
  bar.setAttribute(
    'style',
    'position:fixed;left:0;right:0;top:0;z-index:2147483647;padding:8px 14px;' +
      'background:#fee2e2;color:#991b1b;font:13px/1.5 system-ui,sans-serif;' +
      'border-bottom:1px solid #fca5a5',
  )
  document.body.appendChild(bar)
}

function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 插件设置 → 编辑器读的 localStorage 偏好。
 * `useAutoSavePref` 把 localStorage 当 per-window 覆盖，所以启动时先对齐到设置值；
 * 间隔与语言由 store 实时提供，不需要镜像。
 */
function applySettingsToEditor(settings: PptxSettings): void {
  try {
    localStorage.setItem('ai-slides-auto-save', settings.autoSave.on ? '1' : '0')
  } catch {
    /* 存储不可用：设置只在本页生效 */
  }
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const ref = params.get('ref')
  const slideIndex = slideTarget(params.get('locator') ?? '')
  if (!ref) {
    fail('缺少文件地址：请从工作区打开演示文稿')
    return
  }

  const pageId = crypto.randomUUID()

  // 编辑器（约 2.5MB）与 host（pptx-engine/render）只定义函数、无模块级副作用，
  // 与下面的 IPC 并行下载解析；失败由后面的 await 处理，先挂 catch 防未处理拒绝。
  const editorModule = import('../editor/main')
  const hostModule = import('./host')
  void editorModule.catch(() => undefined)
  void hostModule.catch(() => undefined)

  // 主题 / 设置 / 字节三路并行：主题和设置都不阻塞读文件。
  const themeReady = channel.theme().catch(() => 'light' as const)
  const settingsReady = initSettings()

  let loaded
  try {
    loaded = await channel.load(ref)
  } catch (error) {
    fail(`演示文稿打开失败：${messageOf(error)}`)
    return
  }
  if (!loaded.bytes || loaded.bytes.byteLength === 0) {
    fail('演示文稿没有内容')
    return
  }

  let theme: 'light' | 'dark' = 'light'
  try {
    theme = await themeReady
  } catch {
    /* 主题拿不到不影响打开 */
  }
  applyTheme(theme)

  window.__pptxProBoot = {
    ref: loaded.ref,
    name: loaded.name,
    pageId,
    hash: loaded.hash,
    bytes: loaded.bytes,
    ...(slideIndex !== null ? { slideIndex } : {}),
  }

  // ── 保存 / 另存 / 上报：全部落到页面通道 ─────────────────────────
  let pendingReport: ReturnType<typeof setTimeout> | null = null
  let lastReport: { docRev: number; dirty: boolean } = { docRev: 0, dirty: false }

  const report = (state: { hash?: string; docRev: number; dirty: boolean }): void => {
    lastReport = { docRev: state.docRev, dirty: state.dirty }
    if (pendingReport) return
    pendingReport = setTimeout(() => {
      pendingReport = null
      void channel
        .report({
          ref: loaded.ref,
          pageId,
          ...(state.hash ? { hash: state.hash } : {}),
          docRev: lastReport.docRev,
          dirty: lastReport.dirty,
        })
        .catch(() => undefined)
    }, 400)
  }

  const themeHandlers = new Set<(next: 'light' | 'dark') => void>()
  channel.onTheme((next) => {
    theme = next
    applyTheme(next)
    for (const handler of themeHandlers) handler(next)
  })

  let host: SlidesHost
  try {
    const { installWorkStudioSlidesHost } = await hostModule
    // 壳先安装：这里不再 await openPptx，解析由 ready() 在首帧后触发。
    host = installWorkStudioSlidesHost({
      ref: loaded.ref,
      name: loaded.name,
      pageId,
      bytes: loaded.bytes,
      hash: loaded.hash,
      save: async (bytes, baseHash) => {
        const receipt = await channel.save({ ref: loaded.ref, pageId, bytes, baseHash })
        return { hash: receipt.hash, size: receipt.size }
      },
      saveAs: async (bytes) => {
        const token = await channel.pickSaveFile(loaded.name)
        if (!token) return null
        const receipt = await channel.saveAs({ ref: loaded.ref, pageId, token, bytes })
        return { hash: receipt.hash, size: receipt.size }
      },
      report,
      theme: () => theme,
      onTheme: (handler) => {
        themeHandlers.add(handler)
        return () => themeHandlers.delete(handler)
      },
      broadcast: (ops) => {
        void channel
          .broadcast({ ref: loaded.ref, pageId, ops })
          .catch(() => undefined)
      },
    })
  } catch (error) {
    fail(`演示文稿解析失败：${messageOf(error)}`)
    return
  }

  window.__pptxProHost = host as unknown as Window['__pptxProHost']

  // 共享会话：同 ref 的其他窗口广播 ops 时，本地按同一模型重放。
  void window.workStudio.subscribe('pptx', 'events').catch(() => undefined)
  window.workStudio.onUpdate((update) => {
    if (update.type !== 'event') return
    if (update.domain !== 'pptx' || update.resource !== 'events' || update.event !== 'deck')
      return
    const data = update.data as
      | { ref?: unknown; pageId?: unknown; ops?: unknown }
      | undefined
    if (data?.ref !== loaded.ref || data.pageId === pageId) return
    if (Array.isArray(data.ops)) host.applyRemoteOps(data.ops)
  })

  try {
    const { mountEditor } = await editorModule
    // 插件设置先到位：自动保存 pill 与语言在首次渲染时就要读到。
    applySettingsToEditor(await settingsReady)
    onSettingsChange(applySettingsToEditor)
    await mountEditor()
  } catch (error) {
    fail(`编辑器加载失败：${messageOf(error)}`)
    return
  }

  // 编辑器壳已挂载：先撤掉启动遮罩，让 Ribbon/舞台先可见；
  // host.ready() 内部会再等一帧，然后才开始解析 pptx。
  document.querySelector<HTMLElement>('.ws-boot')?.remove()
  try {
    await host.ready()
  } catch (error) {
    // 解析失败：编辑器侧会退到空白 deck（App 的 consumePendingOpen catch），
    // 页面命令也会因没有租约全部被拒——这里必须把真实原因显示出来，否则
    // 用户看到的只是「打开了一个空白演示文稿」。
    console.error('[pptx] open failed', error)
    fail(`演示文稿解析失败：${messageOf(error)}`)
    return
  }

  // ── 租约 + 请求队列 ───────────────────────────────────────────────
  let queue: ReturnType<typeof installPageQueue> | null = null
  try {
    queue = installPageQueue({ ref: loaded.ref, pageId, host })
    await queue.ready
    const attached = await channel.attach({ ref: loaded.ref, pageId })
    for (const request of attached.pending) void queue.handle(request.id)
  } catch (error) {
    queue?.stop()
    fail(`页面登记失败：${messageOf(error)}`)
    return
  }

  window.addEventListener('beforeunload', () => {
    queue?.stop()
  })
}

// 画布文字宽度按字距对（PowerPoint 一致），必须先于首帧绘制装好
installCanvasKerning()

void boot()
