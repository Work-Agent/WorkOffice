/**
 * 页面给编辑器用的桥：唯一实现者。
 *
 * 编辑器只认这个对象：流式读（meta/range）、整份字节（回退）、保存/另存、
 * 主题、脏态，全部落到 `xlsx.page` 的 op 上。
 */

import type { Channel } from './channel'

export interface SaveInput {
  bytes?: Uint8Array
  request?: unknown
  /** CSV 会话的页面快路径：renderer 已序列化好的文本（含方言）。 */
  csvText?: string
  baseHash?: string
}

export interface SaveReceipt {
  ref: string
  hash: string
  size: number
  at: number
  applied: number
  notices?: string[]
}

export interface OpenBytes {
  bytes: Uint8Array
  hash: string
  size: number
}

/** CSV 导出：默认文件名 + 页面已经序列化好的文本。 */
export interface CsvExportInput {
  /** 保存对话框的默认文件名（`.csv`）。 */
  name: string
  /** CRLF + Excel 引号规则的 CSV 文本（`serializeActiveSheetCsv` 的产物）。 */
  content: string
}

/** 引擎回执：名字是**已落盘**那一个（用户可能在对话框里改名）。 */
export interface CsvExportReceipt {
  ref: string
  name: string
  size: number
  chars: number
}

export interface RangeReadOptions {
  mode?: 'wait' | 'viewport' | 'status'
  foreground?: boolean
  preloadPlan?: boolean
}

export interface EditorBridge {
  readonly ref: string
  readonly pageId: string
  /** wasm 可用：编辑器走 `meta + range` 流式打开，不读整份字节。 */
  readonly supportsEngineRange: boolean
  /** 打开时的文件哈希；保存后更新，作为下一次写的 baseHash。 */
  hash(): string
  theme(): Promise<'light' | 'dark'>
  onTheme(listener: (theme: 'light' | 'dark') => void): () => void
  /** wasm `open` 的元数据（sheets / styles / definedNames / visuals…）。 */
  meta(): Promise<Record<string, unknown>>
  /** wasm `read_range` 原样结果；`mode/foreground/preloadPlan` 原样透传给引擎。 */
  range(sheetId: string, range: unknown, options?: RangeReadOptions): Promise<unknown>
  /** wasm 公式索引（闭包分析用）：单表，可能还没索引完（indexingComplete）。 */
  formulas(sheetId: string): Promise<Record<string, unknown>>
  /** wasm 大表 AutoFilter：值计数分页 / 隐藏行掩码（filter_rows）。 */
  filterRows(request: Record<string, unknown>): Promise<unknown>
  /** 流式工作簿的文件级查找（引擎 find_cells 分页）。 */
  findCells(request: Record<string, unknown>): Promise<unknown>
  /** 行分级/折叠大纲（引擎 read_row_outline）。 */
  rowOutline(request: Record<string, unknown>): Promise<unknown>
  /** 打开时读一次脱敏部件（只读；没有就是 absent）。 */
  redactions(): Promise<{
    status: 'absent' | 'unreadable' | 'ok'
    states?: unknown[]
    error?: string
    source?: 'part'
  }>
  /** 透视表定义（刷新透视表 / 恢复切片器时要）：只读，无令牌。 */
  pivotDefinition(request: { path: string; cachePath: string }): Promise<unknown>
  /** 文件里携带的切片器控件（打开时恢复面板）；没有就是空数组。 */
  slicers(): Promise<unknown[]>
  /** 外部链接列表（只读，不探测源文件）。 */
  externalLinks(): Promise<unknown>
  /** 引用各链接的公式单元格（断开前冻结字面量用）。 */
  externalLinkUsage(): Promise<unknown>
  /** 查询与连接列表（只读）。 */
  queries(): Promise<unknown[]>
  /** 加密工作簿：用密码解密到引擎内存（成功后可 reload 重新打开）。 */
  unlock(password: string): Promise<{ size: number }>
  /** 引擎侧车重算：只交 edits/reads，不写文件。 */
  recalc(request: { edits: unknown[]; reads: unknown[] }): Promise<{ cells: unknown[] }>
  /** 大 CSV/TSV 排序并另存副本（流式外部归并，原文件不变）。 */
  sortSaveCsv(request: Record<string, unknown>): Promise<Record<string, unknown>>
  /** 撤销最近一次原地排序（恢复排序前备份）。 */
  sortUndoCsv(request: Record<string, unknown>): Promise<Record<string, unknown>>
  bytes(): Promise<OpenBytes>
  save(input: SaveInput): Promise<SaveReceipt>
  saveAs(bytes: Uint8Array, saveToken: string): Promise<SaveReceipt>
  /** 宿主保存对话框 → 一次性 `save:` token；取消返回 null。 */
  pickSaveFile(name: string): Promise<{ token: string; name: string } | null>
  /**
   * 导出当前表为 CSV：先弹保存对话框，再让引擎把文本（UTF-8 + BOM）写到所选文件。
   * 取消对话框返回 null（与 pickSaveFile 同语义），写入失败抛错。
   *
   * 为什么走引擎而不是页面自己写：页面没有 `fs`（插件页只能经由
   * `xlsx.page` 写盘），且 BOM / 体积上限只在引擎侧执行一次。
   */
  exportCsv(input: CsvExportInput): Promise<CsvExportReceipt | null>
  /** 崩溃恢复副本：把同一份保存请求写进插件数据目录。 */
  draft(request: unknown): Promise<{ ok: boolean }>
  clearDraft(): Promise<void>
  setDirty(dirty: boolean): void
  toast(message: string): void
}

const READ_CHUNK = 1024 * 1024
/** 超过这个体积走分块保存，避免一次 IPC 拷几十 MB。 */
const SAVE_CHUNK_THRESHOLD = 8 * 1024 * 1024
const SAVE_CHUNK = 4 * 1024 * 1024

let hostTheme: 'light' | 'dark' = 'light'
const themeListeners = new Set<(theme: 'light' | 'dark') => void>()

/** 宿主主题变化（`shell/appearance` 订阅）→ 所有监听者。 */
export function setHostTheme(theme: unknown): void {
  hostTheme = theme === 'dark' ? 'dark' : 'light'
  for (const listener of themeListeners) listener(hostTheme)
}

export function createBridge(
  channel: Channel,
  initial: { hash: string; supportsEngineRange: boolean },
): EditorBridge {
  let currentHash = initial.hash
  let dirtyReported = false
  let dirtyTimer: ReturnType<typeof setTimeout> | null = null

  const reportDirty = (dirty: boolean): void => {
    if (dirty === dirtyReported) return
    dirtyReported = dirty
    void channel.report({ hash: currentHash, dirty }).catch(() => undefined)
  }

  /** 保存对话框 → `save:` token。`pickSaveFile` 与 `exportCsv` 都走这里。 */
  const chooseSaveTarget = async (
    name: string,
  ): Promise<{ token: string; name: string } | null> => {
    const result = await window.workStudio.command<{
      cancelled: boolean
      token?: string
      name?: string
    }>('shell', 'native', 'saveFile', { name })
    if (!result.ok) throw new Error(result.error.message)
    if (result.data.cancelled || !result.data.token) return null
    return { token: result.data.token, name: result.data.name ?? name }
  }

  const save = async (input: SaveInput): Promise<SaveReceipt> => {
    const baseHash = input.baseHash ?? currentHash
    const bytes = input.bytes
    let receipt: SaveReceipt
    if (bytes && bytes.byteLength > SAVE_CHUNK_THRESHOLD) {
      const begin = await channel.call<{ transferId: string }>('saveBegin', { size: bytes.byteLength })
      let seq = 0
      for (let at = 0; at < bytes.byteLength; at += SAVE_CHUNK, seq += 1) {
        await channel.call('saveChunk', {
          transferId: begin.transferId,
          seq,
          bytes: bytes.subarray(at, Math.min(at + SAVE_CHUNK, bytes.byteLength)),
        })
      }
      receipt = await channel.call<SaveReceipt>('saveCommit', { transferId: begin.transferId, baseHash })
    } else {
      receipt = await channel.call<SaveReceipt>('save', {
        ...(bytes ? { bytes } : {}),
        ...(input.csvText !== undefined ? { csvText: input.csvText } : {}),
        ...(input.request ? { request: input.request } : {}),
        baseHash,
      })
    }
    currentHash = receipt.hash
    dirtyReported = false
    return receipt
  }

  return {
    ref: channel.ref,
    pageId: channel.pageId,
    supportsEngineRange: initial.supportsEngineRange,
    hash: () => currentHash,

    theme: async () => hostTheme,

    onTheme(listener) {
      themeListeners.add(listener)
      listener(hostTheme)
      return () => themeListeners.delete(listener)
    },

    meta: () => channel.call<Record<string, unknown>>('meta', {}),

    range: (sheetId, range, options) =>
      channel.call('range', {
        sheetId,
        range,
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(options?.foreground === true ? { foreground: true } : {}),
        ...(options?.preloadPlan === true ? { preloadPlan: true } : {}),
      }),

    formulas: (sheetId) => channel.call<Record<string, unknown>>('formulas', { sheetId }),

    filterRows: (request) => channel.read('filterRows', request),

    findCells: (request) => channel.read('findCells', request),

    rowOutline: (request) => channel.read('rowOutline', request),

    redactions: () =>
      channel.read<{
        status: 'absent' | 'unreadable' | 'ok'
        states?: unknown[]
        error?: string
        source?: 'part'
      }>('redactions'),

    pivotDefinition: (request) =>
      channel.read('pivotDefinition', { path: request.path, cachePath: request.cachePath }),

    slicers: () => channel.read<unknown[]>('slicers'),

    externalLinks: () => channel.read('externalLinks'),

    externalLinkUsage: () => channel.read('externalLinkUsage'),

    queries: () => channel.read<unknown[]>('queries'),

    unlock: (password) => channel.read<{ size: number }>('unlock', { password }),

    recalc: (request) => channel.call<{ cells: unknown[] }>('recalc', request),

    sortSaveCsv: async (request) => {
      const receipt = await channel.call<Record<string, unknown>>('sortSave', request)
      // 原地排序替换了源文件：页面桥的 hash 必须同步到新产物，否则下一次
      // 保存/读取会按旧 baseHash 报 stale。
      if (request.inPlace === true && typeof receipt.hash === 'string' && receipt.hash) {
        currentHash = receipt.hash
        dirtyReported = false
      }
      return receipt
    },

    sortUndoCsv: async (request) => {
      const receipt = await channel.call<Record<string, unknown>>('sortUndo', request)
      if (typeof receipt.hash === 'string' && receipt.hash) {
        currentHash = receipt.hash
        dirtyReported = false
      }
      return receipt
    },

    async bytes() {
      const opened = await channel.read<{ hash: string; size: number }>('open')
      const parts: Uint8Array[] = []
      let offset = 0
      for (;;) {
        const slice = await channel.read<{ bytes: Uint8Array; next: number; eof: boolean }>('chunk', {
          hash: opened.hash,
          offset,
          length: READ_CHUNK,
        })
        parts.push(slice.bytes)
        offset = slice.next
        if (slice.eof) break
      }
      const bytes = new Uint8Array(offset)
      let at = 0
      for (const part of parts) {
        bytes.set(part, at)
        at += part.byteLength
      }
      currentHash = opened.hash
      return { bytes, hash: opened.hash, size: bytes.byteLength }
    },

    save,

    async saveAs(bytes, saveToken) {
      const receipt = await channel.call<SaveReceipt>('saveAs', {
        bytes,
        saveToken,
        baseHash: currentHash,
      })
      channel.setRef(receipt.ref)
      currentHash = receipt.hash
      dirtyReported = false
      return receipt
    },

    async draft(request) {
      await channel.call('draft', { request, baseHash: currentHash })
      return { ok: true }
    },

    async clearDraft() {
      await channel.call('draftClear', {}).catch(() => undefined)
    },

    async pickSaveFile(name) {
      return chooseSaveTarget(name)
    },

    async exportCsv(input) {
      const choice = await chooseSaveTarget(input.name)
      // 取消对话框：什么都没有发生，宿主要回 `{canceled:true}`（不是错误）。
      if (!choice) return null
      return channel.call<CsvExportReceipt>('exportCsv', {
        content: input.content,
        saveToken: choice.token,
      })
    },

    setDirty(dirty) {
      // 防抖：编辑期每次事务都上报会把 IPC 打满，脏态只需要最终一致。
      if (dirtyTimer) clearTimeout(dirtyTimer)
      dirtyTimer = setTimeout(() => {
        dirtyTimer = null
        reportDirty(dirty)
      }, 400)
    },

    toast(message) {
      console.info('[xlsx]', message)
    },
  }
}
