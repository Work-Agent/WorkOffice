/**
 * 插件设置运行时：页面侧读写宿主 `<pluginId>/settings` 的唯一入口。
 *
 * 三处共用：
 *   - 内容页（编辑器）：读设置决定默认行为，用户改编辑器开关时写回；
 *   - 设置页（`plugin://pptx/settings`）：表单读写；
 *   - 引擎外的测试：`initSettings()` 无 bridge 时退回默认值。
 *
 * 宿主的 `settings/set` 是浅合并并按整份对象发布快照，所以这里保留
 * 一份 `raw`（含未知键）以便原样回写，避免把别的版本写的键抹掉。
 */

import { DEFAULT_SETTINGS, normalizeSettings, type PptxSettings } from './settings'

export const PLUGIN_ID = 'pptx'

interface CallResultLike<T> {
  ok: boolean
  data?: T
  error?: { message?: string }
}

interface UpdateLike {
  type: string
  domain: string
  resource: string
  data: unknown
}

interface BridgeLike {
  subscribe(domain: string, resource: string): Promise<unknown>
  command<T = unknown>(
    domain: string,
    resource: string,
    action: string,
    input?: unknown,
  ): Promise<CallResultLike<T>>
  onUpdate(listener: (update: UpdateLike) => void): () => void
}

function bridge(): BridgeLike | null {
  const candidate = (globalThis as { workStudio?: unknown }).workStudio
  return candidate && typeof candidate === 'object' ? (candidate as BridgeLike) : null
}

let raw: Record<string, unknown> = {}
let current: PptxSettings = DEFAULT_SETTINGS
let initialized = false
const listeners = new Set<(next: PptxSettings) => void>()
const keyListeners = new Map<string, Set<(value: unknown) => void>>()

function notify(): void {
  for (const listener of listeners) listener(current)
}

function apply(nextRaw: unknown): void {
  raw = nextRaw && typeof nextRaw === 'object' ? { ...(nextRaw as Record<string, unknown>) } : {}
  const previous = current
  current = normalizeSettings(raw)
  notify()
  // 单键通知：编辑器里的 hook 只关心自己那一项。
  for (const [path, set] of keyListeners) {
    const before = readAt(previous, path)
    const after = readAt(current, path)
    if (Object.is(before, after)) continue
    for (const listener of set) listener(after)
  }
}

function readAt(source: unknown, path: string): unknown {
  let node: unknown = source
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** 读一次设置并保持与设置页同步；重复调用幂等。 */
export async function initSettings(): Promise<PptxSettings> {
  const api = bridge()
  if (!api) return current
  if (!initialized) {
    try {
      const snapshot = await api.subscribe(PLUGIN_ID, 'settings')
      apply(snapshot)
      initialized = true
    } catch {
      /* 宿主未就绪：保持默认值，编辑器照常可用 */
    }
    api.onUpdate((update) => {
      if (update.domain !== PLUGIN_ID || update.resource !== 'settings') return
      if (update.type === 'patch' && update.data && typeof update.data === 'object') {
        apply({ ...raw, ...(update.data as Record<string, unknown>) })
      } else if (update.type === 'snapshot') {
        apply(update.data)
        initialized = true
      }
    })
    if (!initialized) initialized = true
  }
  return current
}

export function currentSettings(): PptxSettings {
  return current
}

/**
 * 读原始设置里的任意键（含未被 normalizeSettings 建模的扩展键，如 `styleTemplates`）。
 * 写入请用 saveSettingsStrict（宿主 settings/set 浅合并整包键）。
 */
export function rawSetting(key: string, fallback?: unknown): unknown {
  return Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : fallback
}

export function onSettingsChange(listener: (next: PptxSettings) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 单个点路径的变化；与 `onSettingsChange` 不同，只在值真的改变时回调。 */
export function onSettingChange<T = unknown>(
  path: string,
  listener: (value: T) => void,
): () => void {
  let set = keyListeners.get(path)
  if (!set) {
    set = new Set()
    keyListeners.set(path, set)
  }
  const target = set
  const entry = (value: unknown): void => listener(value as T)
  target.add(entry)
  return () => {
    target.delete(entry)
    if (target.size === 0) keyListeners.delete(path)
  }
}

/** 写设置：乐观更新本地快照，失败时抛出（设置页需要提示）。 */
export async function saveSettingsStrict(patch: Record<string, unknown>): Promise<PptxSettings> {
  const api = bridge()
  if (!api) {
    apply({ ...raw, ...patch })
    return current
  }
  const result = await api.command<Record<string, unknown>>(PLUGIN_ID, 'settings', 'set', patch)
  if (!result.ok) throw new Error(result.error?.message ?? '设置写入失败')
  const next = result.data && typeof result.data === 'object' ? result.data : { ...raw, ...patch }
  apply(next)
  return current
}

/** 编辑器内改开关用：失败只记日志，不打断编辑。 */
export function saveSettings(patch: Record<string, unknown>): void {
  void saveSettingsStrict(patch).catch((error) => {
    console.warn('[pptx] 设置写入失败', error)
  })
}

/** 把插件设置包装成 `useAutoSavePref` 需要的「全局默认」接口。 */
export function autoSaveDefaultApi(): {
  getAutoSaveDefault(): Promise<{ on: boolean; updatedAt: number }>
  onAutoSaveDefaultChanged(handler: (value: { on: boolean; updatedAt: number }) => void): () => void
} {
  return {
    getAutoSaveDefault: async () => ({ on: current.autoSave.on, updatedAt: 0 }),
    onAutoSaveDefaultChanged: (handler) =>
      onSettingChange<boolean>('autoSave.on', (on) => handler({ on, updatedAt: 0 })),
  }
}
