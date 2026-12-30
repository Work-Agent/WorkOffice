/**
 * pdf 设置页（`plugin://pdf/settings`）。
 *
 * 只做三件事：按 `SETTINGS_FIELDS` 渲染表单、把改动写成 `settings/set` 补丁、
 * 跟随宿主主题。表单结构来自 `src/shared/settings.ts`，与编辑器用的是同一份默认值。
 */

import '@work-studio/sdk/global'

import {
  DEFAULT_SETTINGS,
  SETTINGS_FIELDS,
  SETTINGS_GROUPS,
  readPath,
  type SettingsField,
} from '../../shared/settings'
import {
  callPlugin,
  currentSettings,
  initSettings,
  onSettingsChange,
  saveSettingsStrict,
} from '../../shared/settings-store'

const root = document.getElementById('root')!
const status = document.getElementById('status')!
const reset = document.getElementById('reset') as HTMLButtonElement

let statusTimer: number | undefined

function say(message: string, tone: 'ok' | 'error' | 'none' = 'none'): void {
  status.textContent = message
  status.dataset['tone'] = tone
  if (statusTimer !== undefined) window.clearTimeout(statusTimer)
  if (message) statusTimer = window.setTimeout(() => say(''), 2400)
}

function applyTheme(theme: unknown): void {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset['theme'] = theme
    document.documentElement.style.colorScheme = theme
  } else {
    delete document.documentElement.dataset['theme']
    document.documentElement.style.removeProperty('color-scheme')
  }
}

function watchTheme(): void {
  const bridge = window.workStudio
  if (!bridge) return
  void bridge
    .subscribe('shell', 'appearance')
    .then((snapshot) => applyTheme((snapshot as { theme?: unknown } | null)?.theme))
    .catch(() => undefined)
  bridge.onUpdate((update) => {
    if (update.domain !== 'shell' || update.resource !== 'appearance') return
    if (update.type !== 'snapshot' && update.type !== 'patch') return
    applyTheme((update.data as { theme?: unknown }).theme)
  })
}

interface Binding {
  field: SettingsField
  read(): unknown
  write(value: unknown): void
}

/**
 * 点路径 → 设置补丁。宿主的 settings/set 是浅合并，嵌套键必须带整份父对象，
 * 否则改  会把 defaultZoom / remember 等同级键抹掉。
 */
function settingsPatch(key: string, value: unknown): Record<string, unknown> {
  const parts = key.split('.')
  if (parts.length === 1) return { [key]: value }
  const rootKey = parts[0]!
  const snapshot = currentSettings() as unknown as Record<string, unknown>
  const raw = snapshot[rootKey]
  const section: Record<string, unknown> =
    raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
  let node = section
  for (const part of parts.slice(1, -1)) {
    const child = node[part]
    const copy = child && typeof child === 'object' ? { ...(child as Record<string, unknown>) } : {}
    node[part] = copy
    node = copy
  }
  node[parts[parts.length - 1]!] = value
  return { [rootKey]: section }
}

function labelOf(field: SettingsField): string {
  return field.label
}

function cell(field: SettingsField, onInput: (value: unknown) => void): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'control'

  if (field.kind === 'boolean') {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.setAttribute('aria-label', labelOf(field))
    input.addEventListener('change', () => onInput(input.checked))
    wrap.append(input)
    wrap.dataset['role'] = 'boolean'
    return wrap
  }

  if (field.kind === 'select') {
    const select = document.createElement('select')
    select.setAttribute('aria-label', labelOf(field))
    for (const option of field.options) {
      const el = document.createElement('option')
      el.value = option.value
      el.textContent = option.label
      select.append(el)
    }
    select.addEventListener('change', () => onInput(select.value))
    wrap.append(select)
    wrap.dataset['role'] = 'select'
    return wrap
  }

  if (field.kind === 'number') {
    const input = document.createElement('input')
    input.type = 'number'
    input.min = String(field.min)
    input.max = String(field.max)
    input.step = String(field.step ?? 1)
    input.setAttribute('aria-label', labelOf(field))
    const commit = (): void => {
      const value = Number(input.value)
      if (!Number.isFinite(value)) return
      onInput(Math.min(field.max, Math.max(field.min, Math.round(value))))
    }
    input.addEventListener('change', commit)
    input.addEventListener('blur', commit)
    wrap.append(input)
    if (field.unit) {
      const unit = document.createElement('span')
      unit.className = 'unit'
      unit.textContent = field.unit
      wrap.append(unit)
    }
    wrap.dataset['role'] = 'number'
    return wrap
  }

  const input = document.createElement('input')
  input.type = 'text'
  if (field.placeholder) input.placeholder = field.placeholder
  input.setAttribute('aria-label', labelOf(field))
  const commit = (): void => onInput(input.value.trim())
  input.addEventListener('change', commit)
  input.addEventListener('blur', commit)
  wrap.append(input)
  wrap.dataset['role'] = 'text'
  return wrap
}

function sync(bindings: Binding[], settings: unknown): void {
  for (const binding of bindings) {
    const value = readPath(settings, binding.field.key)
    const value_ = binding.read()
    if (Object.is(value, value_)) continue
    binding.write(value)
  }
}


interface OcrCacheStats {
  dir?: string
  memory?: { entries?: number; bytes?: number; encrypted?: number }
  disk?: { entries?: number; bytes?: number; shards?: number }
  hits?: { exact?: number; compatible?: number; miss?: number }
}

function formatBytes(bytes: unknown): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function ocrCacheRow(): HTMLElement {
  const row = document.createElement('div')
  row.className = 'row'
  row.dataset['testid'] = 'ocr-cache-panel'

  const label = document.createElement('div')
  label.className = 'label'
  const name = document.createElement('b')
  name.textContent = 'OCR 结果缓存'
  const hint = document.createElement('div')
  hint.className = 'hint'
  hint.dataset['role'] = 'ocr-cache-summary'
  hint.textContent = '正在读取缓存统计…'
  label.append(name, hint)

  const control = document.createElement('div')
  control.className = 'control btns'
  const refresh = document.createElement('button')
  refresh.type = 'button'
  refresh.textContent = '刷新'
  const clearMemory = document.createElement('button')
  clearMemory.type = 'button'
  clearMemory.textContent = '清理内存'
  const clearDisk = document.createElement('button')
  clearDisk.type = 'button'
  clearDisk.textContent = '清理磁盘'
  control.append(refresh, clearMemory, clearDisk)

  const loadStats = async (): Promise<void> => {
    try {
      const stats = await callPlugin<OcrCacheStats>('ocrCacheStats')
      const memory = stats.memory ?? {}
      const disk = stats.disk ?? {}
      const hits = stats.hits ?? {}
      hint.textContent =
        `内存 ${memory.entries ?? 0} 条 / ${formatBytes(memory.bytes)}；` +
        `磁盘 ${disk.entries ?? 0} 条 / ${formatBytes(disk.bytes)}（${disk.shards ?? 0} shards）；` +
        `命中 exact ${hits.exact ?? 0} · compatible ${hits.compatible ?? 0} · miss ${hits.miss ?? 0}。` +
        '加密 PDF 结果默认只保留会话内存，不写入磁盘。'
    } catch (error) {
      hint.textContent = `缓存统计不可用：${error instanceof Error ? error.message : String(error)}`
    }
  }

  const clear = async (scope: 'memory' | 'disk'): Promise<void> => {
    try {
      const result = await callPlugin<{ memoryRemoved?: number; diskRemoved?: number }>(
        'ocrCacheClear',
        { scope },
      )
      say(
        scope === 'memory'
          ? `已清理内存缓存 ${result?.memoryRemoved ?? 0} 条`
          : `已清理磁盘缓存 ${result?.diskRemoved ?? 0} 条`,
        'ok',
      )
      await loadStats()
    } catch (error) {
      say(error instanceof Error ? error.message : '清理失败', 'error')
    }
  }

  refresh.addEventListener('click', () => void loadStats())
  clearMemory.addEventListener('click', () => void clear('memory'))
  clearDisk.addEventListener('click', () => void clear('disk'))
  row.addEventListener('mouseenter', () => void loadStats())
  void loadStats()
  row.append(label, control)
  return row
}

function render(): Binding[] {
  const bindings: Binding[] = []
  root.className = ''
  root.textContent = ''

  for (const group of SETTINGS_GROUPS) {
    const fields = SETTINGS_FIELDS.filter((field) => field.group === group.id)
    if (fields.length === 0) continue

    const section = document.createElement('section')
    const heading = document.createElement('h2')
    heading.textContent = group.label
    section.append(heading)
    if (group.desc) {
      const desc = document.createElement('p')
      desc.className = 'group-desc'
      desc.textContent = group.desc
      section.append(desc)
    }

    for (const field of fields) {
      const row = document.createElement('div')
      row.className = 'row'

      const label = document.createElement('div')
      label.className = 'label'
      const name = document.createElement('b')
      name.textContent = field.label
      label.append(name)
      if (field.hint) {
        const hint = document.createElement('div')
        hint.className = 'hint'
        hint.textContent = field.hint
        label.append(hint)
      }

      const control = cell(field, (value) => {
        void saveSettingsStrict(settingsPatch(field.key, value))
          .then(() => say('已保存', 'ok'))
          .catch((error: unknown) => {
            say(error instanceof Error ? error.message : '保存失败', 'error')
            sync(bindings, currentSettings())
          })
      })

      row.append(label, control)
      section.append(row)

      const read = (): unknown => {
        const role = control.dataset['role']
        if (role === 'boolean') return (control.firstElementChild as HTMLInputElement).checked
        if (role === 'select') return (control.firstElementChild as HTMLSelectElement).value
        if (role === 'number') {
          const raw = Number((control.firstElementChild as HTMLInputElement).value)
          return Number.isFinite(raw) ? raw : undefined
        }
        return (control.firstElementChild as HTMLInputElement).value
      }

      const write = (value: unknown): void => {
        const role = control.dataset['role']
        if (role === 'boolean') {
          ;(control.firstElementChild as HTMLInputElement).checked = value !== false
        } else if (role === 'select') {
          ;(control.firstElementChild as HTMLSelectElement).value = String(value ?? '')
        } else if (role === 'number') {
          ;(control.firstElementChild as HTMLInputElement).value = String(value ?? '')
        } else {
          ;(control.firstElementChild as HTMLInputElement).value = String(value ?? '')
        }
      }

      bindings.push({ field, read, write })
    }

    if (group.id === 'ocr') section.append(ocrCacheRow())

    root.append(section)
  }

  return bindings
}

async function boot(): Promise<void> {
  watchTheme()
  const bindings = render()
  const settings = await initSettings()
  sync(bindings, settings)
  onSettingsChange((next) => sync(bindings, next))

  reset.addEventListener('click', () => {
    // 顶层浅合并：只覆盖已知分组，保留 viewState 这类运行期键。
    void saveSettingsStrict({ ...DEFAULT_SETTINGS } as unknown as Record<string, unknown>)
      .then(() => say('已恢复默认', 'ok'))
      .catch((error: unknown) =>
        say(error instanceof Error ? error.message : '恢复失败', 'error'),
      )
  })
}

void boot()
