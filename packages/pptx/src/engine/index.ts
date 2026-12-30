// ─── pptx engine：WorkStudio SDK 入口 ──────────────────────────────────
//
// 只做演示文稿页：给定 ref 读 / 写当前文件；不做文件列表、标签页。
// Agent 的写一律经页面队列；没有页面租约时拒绝（command.page-unavailable），
// 唯一例外是 create —— 新建时还没有页面。
//
// 该文件在宿主主进程求值：允许用 Node 内置模块；不得 import 编辑器模块。

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { searchProjection, type SearchProjectionOptions } from '../../../../shared/search-projection'
import { resourceWorker } from '../../../../shared/resource-worker'
import {
  definePlugin,
  type PluginCommand,
  type PluginContext,
  type PluginScope,
} from '@work-studio/sdk'
import { openPptx, savePptx, type OpenedPptx } from '@genoffice/pptx-engine'
import { runTxn } from '@genoffice/pptx-ops'
import { messageOf } from './abi'
import { buildCreateOps } from './create'
import {
  MAX_IMAGE_BYTES,
  baseDirOfRef,
  fetchSpecImage,
  imageExtOf,
  type FetchedImage,
} from './images'
import {
  deliverGate,
  imageSourcesOf,
  loadState,
  missingAssets as missingPicks,
  planOf,
  renderGate,
  saveState,
  statePathOf,
  unverifiedImages,
  isAssetSource,
  type AssetSource,
  type PickedAsset,
  type ReviewVerdict,
} from './build-state'
import { imageSizeFromBytes } from '@genoffice/pptx-render'
import {
  applyNativeCharts,
  applyNativeTables,
  buildDesignDeck,
  formatPageIssues,
  parseDesignDeck,
} from './build'
import { resolveStyleTemplateStyleInput, resolveTemplateStyleInput } from './style-template'
import { STYLE_TEMPLATE_SETTINGS_KEY } from '../shared/style-templates'
import { deckSummary, textOfElement } from '../shared/deck'
import { slideTarget } from '../shared/slide-location'
import { normalizeOps, normalizeOpsTypography, typographyOpsNote } from '../shared/ops'
import { checkPlanPages, formatDeckPlanReport } from '../shared/deck-plan'
import { normalizeSettings } from '../shared/settings'
import {
  createTelemetryCollector,
  layoutEventsOf,
  parentDepthBucket,
  type DeckTelemetry,
  type TelemetryCollector,
} from '../shared/telemetry'
import { describeLength, firstLengthError, parseDeckLength } from '../shared/length'
import { asPagesInput, qualityTelemetryOf, runCheck, type CheckParams } from '../shared/check'
import { assetPlanOf } from '../shared/asset-plan'
import { expandDeck, resolveStyle } from '../shared/design'
import { readMany, slideMatches } from '../shared/read'
import { LOAD_SLICE_BYTES, MAX_FILE_BYTES } from '../shared/runtime'
import {
  clearDeckStorageRefs,
  deckStorageRefOf,
  isDeckRef,
  isLegacyDeckRef,
  isNativeDeckRef,
  loadDeckStorage,
  nodeDeckIo,
  type DeckIo,
} from './legacy'
import { DeckSpecError, normalizeSpec } from '../shared/spec'
import { allOps, guideText, isKnownOp } from '../tools/catalog'

// ─── 常量 ───────────────────────────────────────────────────────────

/** 页面一次 load / save 的上限；超过就拒绝，不分块。 */
const MAX_PAGE_BYTES = MAX_FILE_BYTES
const LOAD_INLINE_BYTES = 8 * 1024 * 1024
const LOAD_IDLE_MS = 30_000
const loadTransfers = new Map<string, {
  ref: string
  hash: string
  bytes: Uint8Array
  expiry: ReturnType<typeof setTimeout>
}>()

function finishLoadTransfer(id: string): void {
  const entry = loadTransfers.get(id)
  if (entry) clearTimeout(entry.expiry)
  loadTransfers.delete(id)
}

function loadSlice(id: string, ref: string, offset: number) {
  const entry = loadTransfers.get(id)
  if (!entry || entry.ref !== ref) fail('command.stale', '加载会话已过期，请重新打开')
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.bytes.byteLength)
    fail('command.invalid', '加载偏移量无效')
  const size = entry.bytes.byteLength
  const next = Math.min(size, offset + LOAD_SLICE_BYTES)
  // Send a standalone buffer so the host only clones this range.
  const bytes = new Uint8Array(entry.bytes.subarray(offset, next))
  if (next >= size) finishLoadTransfer(id)
  else {
    clearTimeout(entry.expiry)
    entry.expiry = setTimeout(() => finishLoadTransfer(id), LOAD_IDLE_MS)
    entry.expiry.unref()
  }
  return { ref, name: nameOf(ref), hash: entry.hash, size, bytes, transferId: id, next }
}
const MAX_COMMANDS = 200
const LEASE_TTL_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 30_000

// ─── 类型 ───────────────────────────────────────────────────────────

export interface Receipt {
  ref: string
  hash: string
  size: number
  at: number
  applied?: number
  warnings?: string[]
}

type PageRequest =
  | {
      type: 'apply'
      id: string
      commands: unknown[]
      baseHash?: string
      docRev?: number
      dryRun?: boolean
    }
  | { type: 'read'; id: string; what: string; params: Record<string, unknown> }

interface Lease {
  pageId: string
  hash: string
  docRev: number
  dirty: boolean
  updatedAt: number
}

interface Pending {
  ref: string
  /** 目标页面的 pageId（入队时租约持有者）：事件广播给所有页面，只有它能领取/结算。 */
  pageId: string
  /** 已被哪个页面领取（同一页面被事件与 attach 返回的 pending 各送一次时只认第一次）。 */
  claimedBy?: string
  request: PageRequest
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ResourceItem {
  locator: string
  [key: string]: unknown
}

// ─── 状态 ───────────────────────────────────────────────────────────

let scope: PluginScope | null = null
const leases = new Map<string, Lease>()
const pending = new Map<string, Pending>()
const locks = new Map<string, Promise<unknown>>()
let SEED: Uint8Array | null = null

let pluginVersionCache: string | null = null
function pluginVersion(): string {
  if (pluginVersionCache) return pluginVersionCache
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown
    }
    pluginVersionCache = typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    pluginVersionCache = 'unknown'
  }
  return pluginVersionCache
}

/** 遥测默认关闭；只有显式 opt-in 且有宿主事件通道时才发出匿名结构事件。 */
function telemetryFor(ctx: PluginContext): TelemetryCollector {
  try {
    const raw = ctx.settings?.get?.<Record<string, unknown>>() ?? {}
    if (!normalizeSettings(raw).telemetry.enabled) {
      return createTelemetryCollector({ enabled: false, pluginVersion: pluginVersion(), emit: () => {} })
    }
    const active = scope
    if (!active?.events?.emit) {
      return createTelemetryCollector({ enabled: false, pluginVersion: pluginVersion(), emit: () => {} })
    }
    return createTelemetryCollector({
      enabled: true,
      pluginVersion: pluginVersion(),
      emit: (channel, event) => {
        try {
          active.events.emit(channel, event)
        } catch {
          // 宿主未接收/通道异常时静默丢弃
        }
      },
    })
  } catch {
    return createTelemetryCollector({ enabled: false, pluginVersion: pluginVersion(), emit: () => {} })
  }
}

function presetIdOf(styleInput: unknown): string {
  try {
    const resolved = resolveStyle(styleInput, true)
    return resolved.spec?.id ?? 'custom'
  } catch {
    return 'custom'
  }
}

function emitDeckTelemetry(
  collector: TelemetryCollector,
  deckTelemetry: DeckTelemetry,
  presetId: string,
): void {
  if (!collector.enabled) return
  for (const event of layoutEventsOf(deckTelemetry, presetId))
    collector.record(event.name, event.payload)
}

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`)
}

// ─── 小工具 ─────────────────────────────────────────────────────────

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function refOf(input: { ref?: unknown }): string {
  const ref = textOf(input.ref)
  if (!ref) fail('command.invalid', '缺少 ref')
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  if (!isDeckRef(path)) fail('resource.not-found', `不是演示文稿：${ref}`)
  return ref
}

function nameOf(ref: string): string {
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  const base = path.slice(path.lastIndexOf('/') + 1)
  try {
    return decodeURIComponent(base) || 'presentation.pptx'
  } catch {
    return base || 'presentation.pptx'
  }
}

function renderBaseOf(ref: string): string {
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  return path.replace(/\.(pptx|pptm|potx)$/i, '')
}

/** 渲染目录：默认落在 deck 同目录的隐藏目录，不进资源树、不挤占 deck 目录。 */
function renderDirOf(ref: string, out?: string): string {
  const path = ref.split(/[?#]/, 1)[0] ?? ref
  if (out === 'beside') return `${renderBaseOf(ref)}-render`
  if (out && (out.includes('://') || /^[a-zA-Z]:[\\/]/.test(out) || out.startsWith('/')))
    return out.replace(/\/+$/, '')
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 8)
  return `${dir}.workstudio/tmp/pptx/${hash}`
}

/** 渲染产物文件名：按页码补零，排序即页序。 */
function renderNameOf(index: number): string {
  return `p${String(index + 1).padStart(2, '0')}.png`
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function toBytes(input: Record<string, unknown>): Uint8Array {
  const raw = input['bytes'] ?? input['data']
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string' && raw.length > 0) {
    // base64 兜底：宿主 IPC 理论上支持 typed array，留一条退路。
    return new Uint8Array(Buffer.from(raw, 'base64'))
  }
  return new Uint8Array()
}

function guardSize(bytes: Uint8Array, what: string): void {
  if (bytes.byteLength === 0) fail('command.invalid', `${what}为空`)
  if (bytes.byteLength > MAX_PAGE_BYTES)
    fail('command.too-large', `${what}超过上限：${bytes.byteLength} > ${MAX_PAGE_BYTES}`)
}

/** OOXML 包的最小校验：ZIP 魔数 + 必备 part。 */
async function guardPackage(bytes: Uint8Array): Promise<OpenedPptx> {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b)
    fail('command.invalid', '不是有效的 PPTX 包（缺 ZIP 魔数）')
  let opened: OpenedPptx
  try {
    opened = await openPptx(bytes)
  } catch (error) {
    fail('command.invalid', `PPTX 解析失败：${messageOf(error)}`)
  }
  if (!opened.archive.entries.has('[Content_Types].xml'))
    fail('command.invalid', 'PPTX 包缺少 [Content_Types].xml')
  return opened
}

function deckIoOf(ctx: PluginContext): DeckIo {
  return { read: (target) => ctx.fs.read(target), write: (target, bytes) => ctx.fs.write(target, bytes) }
}

async function readRef(ctx: PluginContext, ref: string): Promise<Uint8Array> {
  const bytes = isLegacyDeckRef(ref)
    ? (await loadDeckStorage(ref, deckIoOf(ctx))).bytes
    : await ctx.fs.read(ref)
  const copy = new Uint8Array(bytes)
  guardSize(copy, '文件')
  return copy
}

/** create/check 的 style 预处理：style:{template:ref} 提取 + style_template 解析（宿主设置）。 */
async function prepareStyleForDesign(
  ctx: PluginContext,
  styleArg: unknown,
  styleTemplateArg?: unknown,
): Promise<unknown> {
  const parsedStyle = parseMaybeJson(styleArg)
  const templateRef = textOf(styleTemplateArg).trim()
  if (templateRef) {
    return resolveStyleTemplateStyleInput(templateRef, parsedStyle, {
      readBytes: (target) => readRef(ctx, refOf({ ref: target })),
      readTemplates: () => {
        const all = ctx.settings?.get?.<Record<string, unknown>>() ?? {}
        return all[STYLE_TEMPLATE_SETTINGS_KEY]
      },
    })
  }
  return resolveTemplateStyleInput(parsedStyle, (target) => readRef(ctx, refOf({ ref: target })))
}

function seedBytes(): Uint8Array {
  SEED ??= new Uint8Array(readFileSync(new URL('./seed.pptx', import.meta.url)))
  return SEED
}

/** 同一 ref 的写串行：读盘 → CAS → 写盘 之间不允许交错。 */
function withLock<T>(ref: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(ref) ?? Promise.resolve()
  const next = previous.then(run, run)
  locks.set(
    ref,
    next.catch(() => undefined),
  )
  return next
}

// ─── 租约 ───────────────────────────────────────────────────────────

function liveLease(ref: string): Lease | null {
  const lease = leases.get(ref)
  if (!lease) return null
  if (Date.now() - lease.updatedAt > LEASE_TTL_MS) {
    leases.delete(ref)
    rejectPendingFor(ref, new Error('command.page-unavailable: 页面租约已过期'))
    return null
  }
  return lease
}

const VISUAL_SOURCES = new Set(['web', 'stock', 'ai', 'graphic', 'provided'])

function visualOf(value: unknown): PickedVisual | undefined {
  const text = textOf(value).trim().toLowerCase()
  if (!text) return undefined
  if (!VISUAL_SOURCES.has(text))
    fail(
      'command.invalid',
      `visual 只能是 web / stock / ai / graphic / provided，收到：${text}`,
    )
  return text as PickedVisual
}

type PickedVisual = 'web' | 'stock' | 'ai' | 'graphic' | 'provided'

/** 入选素材：只接受明确确认过的条目，字段缺失就报错。 */
function picksOf(value: unknown): PickedAsset[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail('command.invalid', 'pick 必须是数组')
  return value.map((raw, index) => {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const page = Number(item['page'])
    const image = textOf(item['image']).trim()
    const source = textOf(item['source']).trim().toLowerCase()
    if (!Number.isInteger(page) || page < 0)
      fail('command.invalid', `pick[${index}].page 必须是 0-based 页码`)
    if (!image) fail('command.invalid', `pick[${index}].image 不能为空`)
    if (source && !isAssetSource(source))
      fail(
        'command.invalid',
        `pick[${index}].source 只能是 ${['local', 'brand', 'web', 'stock', 'generated', 'graphic', 'provided'].join(' / ')}`,
      )
    return {
      page,
      image,
      visionApproved: item['visionApproved'] === true,
      pickedAt: Date.now(),
      ...(textOf(item['caption']) ? { caption: textOf(item['caption']) } : {}),
      ...(textOf(item['query']) ? { query: textOf(item['query']) } : {}),
      ...(textOf(item['domain']) ? { domain: textOf(item['domain']) } : {}),
      ...(textOf(item['pageUrl']) ? { pageUrl: textOf(item['pageUrl']) } : {}),
      ...(source ? { source: source as AssetSource } : {}),
      ...(textOf(item['license']) ? { license: textOf(item['license']) } : {}),
    }
  })
}

/** 全局 visual → 单图 source；未给 source 时用它补默认值。 */
function sourceFromVisual(
  visual: 'web' | 'stock' | 'ai' | 'graphic' | 'provided' | undefined,
): AssetSource | undefined {
  if (visual === 'web') return 'web'
  if (visual === 'stock') return 'stock'
  if (visual === 'ai') return 'generated'
  if (visual === 'graphic') return 'graphic'
  if (visual === 'provided') return 'provided'
  return undefined
}

/** 没给 visual 也没给 source：按图片地址推断，保证每张入选图都有来源。 */
function inferAssetSource(image: string): AssetSource {
  if (/^(https?:)?\/\//i.test(image)) return 'web'
  if (/^data:/i.test(image)) return 'provided'
  return 'local'
}

function verdictsOf(value: unknown): ReviewVerdict[] {
  if (!Array.isArray(value)) fail('command.invalid', 'verdicts 必须是数组')
  return value.map((raw, index) => {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const page = Number(item['page'])
    const severity = textOf(item['severity']).trim() as ReviewVerdict['severity']
    if (!Number.isInteger(page) || page < 0)
      fail('command.invalid', `verdicts[${index}].page 必须是 0-based 页码`)
    if (!['ok', 'blocking', 'polish'].includes(severity))
      fail('command.invalid', `verdicts[${index}].severity 只能是 ok / blocking / polish`)
    return {
      page,
      severity,
      ...(textOf(item['issue']) ? { issue: textOf(item['issue']) } : {}),
      ...(item['fix'] && typeof item['fix'] === 'object'
        ? { fix: item['fix'] as Record<string, unknown> }
        : {}),
    }
  })
}

/** 图片字节：URL / data URL / 本地文件（file://、绝对、相对 deck 目录）统一入口。 */
async function resolveImageBytes(
  ctx: PluginContext,
  ref: string,
  spec: string,
): Promise<{ bytes: Uint8Array; ext: string }> {
  if (spec.startsWith('data:')) {
    const match = /^data:image\/([a-z0-9.+-]+);base64,(.*)$/is.exec(spec)
    if (!match) fail('command.invalid', '只支持 data:image/…;base64,… 形式的 data URL')
    const bytes = new Uint8Array(Buffer.from(match[2]!, 'base64'))
    if (bytes.byteLength > MAX_IMAGE_BYTES)
      fail('command.too-large', `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`)
    const ext = imageExtOf(bytes) ?? match[1]!.toLowerCase().replace(/^jpeg$/, 'jpg')
    return { bytes, ext }
  }
  if (/^https?:\/\//i.test(spec)) {
    const cache = new Map<string, Promise<FetchedImage | null>>()
    const fetched = await fetchSpecImage(spec, cache, undefined, baseDirOfRef(ref))
    if (!fetched) fail('resource.not-found', `图片取不到（网络/防盗链/非图片）：${spec}`)
    return fetched
  }
  // 本地：先按 ref 读，再按 deck 目录解析相对路径。
  const direct = await ctx.fs.read(spec).catch(() => null)
  const baseDir = baseDirOfRef(ref)
  const relative =
    direct ?? (baseDir ? await ctx.fs.read(pathToFileURL(join(baseDir, spec)).toString()).catch(() => null) : null)
  const bytes = direct ?? relative
  if (!bytes) fail('resource.not-found', `图片不存在：${spec}`)
  if (bytes.byteLength > MAX_IMAGE_BYTES)
    fail('command.too-large', `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`)
  const ext = imageExtOf(bytes)
  if (!ext) fail('command.invalid', '文件不是图片（png/jpg/gif/webp/bmp）')
  return { bytes, ext }
}

function slideIndexOf(value: unknown): number | string {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value))
  const text = textOf(value).trim()
  if (!text) return 0
  if (/^\d+$/.test(text)) return Number(text)
  return text
}

/**
 * 插入位置：不传 box 就居中占 80% 画布；`fit=contain` 时按图片比例收一档，
 * 避免默认就把图拉变形（`fill` 保持原框）。
 */
async function imageOffsetOf(
  ctx: PluginContext,
  ref: string,
  bytes: Uint8Array,
  box: unknown,
  fit: string,
): Promise<Record<string, number>> {
  const image = imageSizeFromBytes(bytes)
  if (!image) fail('command.invalid', '读不出图片尺寸：文件可能损坏')
  const aspect = image.w / image.h

  const raw =
    box && typeof box === 'object' && !Array.isArray(box)
      ? (box as Record<string, unknown>)
      : undefined
  const numeric = raw
    ? ['x', 'y', 'cx', 'cy'].every((key) => typeof raw[key] === 'number')
    : false;

  if (raw && !numeric) {
    // 带单位后缀的框交给 op 自己归一化；这里不改比例。
    return raw as unknown as Record<string, number>
  }

  let frame = numeric
    ? {
        x: Number(raw!['x']),
        y: Number(raw!['y']),
        cx: Number(raw!['cx']),
        cy: Number(raw!['cy']),
      }
    : await defaultFrame(ctx, ref); 

  if (fit !== 'fill') {
    const byHeight = { cx: Math.round(frame.cy * aspect), cy: frame.cy }
    const fitted =
      byHeight.cx <= frame.cx
        ? byHeight
        : { cx: frame.cx, cy: Math.round(frame.cx / aspect) }
    frame = {
      x: frame.x + Math.round((frame.cx - fitted.cx) / 2),
      y: frame.y + Math.round((frame.cy - fitted.cy) / 2),
      ...fitted,
    }
  }
  return frame
}

/** 默认框：画布 80%，居中。 */
async function defaultFrame(
  ctx: PluginContext,
  ref: string,
): Promise<{ x: number; y: number; cx: number; cy: number }> {
  const fallback = { x: 1219200, y: 685800, cx: 9753600, cy: 5486400 }
  const bytes = await readRef(ctx, ref).catch(() => null)
  if (!bytes) return fallback
  try {
    const opened = await openPptx(bytes)
    const size = opened.archive.readPresentation().size
    if (!size?.cx || !size.cy) return fallback
    const cx = Math.round(size.cx * 0.8)
    const cy = Math.round(size.cy * 0.8)
    return {
      x: Math.round((size.cx - cx) / 2),
      y: Math.round((size.cy - cy) / 2),
      cx,
      cy,
    }
  } catch {
    return fallback
  }
}

/** 交付评审必须对应磁盘上的字节，外部编辑不会及时刷新页面租约。 */
async function deckHashOf(ctx: PluginContext, ref: string): Promise<string> {
  return sha256Hex(await readRef(ctx, ref))
}

function requireLease(ref: string): Lease {
  const lease = liveLease(ref)
  if (!lease)
    fail(
      'command.page-unavailable',
      '演示文稿页面未打开，或已与插件失联（插件被重载/停用过）；' +
        '请关闭该文件的标签页后重新打开，再重发同一批命令（编辑只在页面里发生）',
    )
  return lease
}

function rejectPendingFor(ref: string, error: Error): void {
  for (const [id, entry] of pending) {
    if (entry.ref !== ref) continue
    clearTimeout(entry.timer)
    entry.reject(error)
    pending.delete(id)
  }
}

function expireLeases(): void {
  for (const ref of [...leases.keys()]) liveLease(ref)
}

// ─── 页面队列 ───────────────────────────────────────────────────────

function requestPage<T>(ref: string, request: PageRequest): Promise<T> {
  if (!scope) fail('command.page-unavailable', '插件未激活')
  const lease = liveLease(ref)
  if (!lease) fail('command.page-unavailable', '演示文稿页面未打开')
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(request.id)
      reject(new Error('command.timeout: 页面 30 秒未回执'))
    }, REQUEST_TIMEOUT_MS)
    pending.set(request.id, {
      ref,
      pageId: lease.pageId,
      request,
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    })
    // 广播给所有订阅 pptx/events 的页面；事件带目标 pageId，页面按它认领。
    scope?.events.emit('request', {
      id: request.id,
      ref,
      pageId: lease.pageId,
      type: request.type,
    })
  })
}

function ackPayload(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  return {}
}

// ─── 只读投影 ───────────────────────────────────────────────────────

async function openFromDisk(ctx: PluginContext, ref: string): Promise<{ opened: OpenedPptx; hash: string; size: number }> {
  const bytes = await readRef(ctx, ref)
  const opened = await guardPackage(bytes)
  return { opened, hash: sha256Hex(bytes), size: bytes.byteLength }
}

/** Agent 只读：有页面读 live（含未保存修改），否则读磁盘。 */
async function readText(
  ctx: PluginContext,
  ref: string,
  what: string,
  params: Record<string, unknown>,
): Promise<string> {
  if (liveLease(ref)) {
    return requestPage<string>(ref, { type: 'read', id: randomUUID(), what, params })
  }
  const { opened, hash } = await openFromDisk(ctx, ref)
  // what 必须一起传下去：readMany 靠它选投影，丢了就永远回 context。
  return readMany(opened, { what, ...params, name: nameOf(ref), version: hash })
}

// ─── 资源适配器 ─────────────────────────────────────────────────────

let localResource: { ref: string; fingerprint: string; opened: OpenedPptx } | undefined

async function openLocalResource(ref: string): Promise<OpenedPptx> {
  refOf({ ref })
  const url = new URL(ref)
  if (url.protocol !== 'file:') fail('command.invalid', '演示文稿资源必须是本地文件')
  if (isLegacyDeckRef(ref)) {
    const loaded = await loadDeckStorage(ref, nodeDeckIo)
    return await guardPackage(loaded.bytes)
  }
  const file = await open(fileURLToPath(url), 'r')
  try {
    const info = await file.stat()
    if (!info.isFile()) fail('resource.not-found', '演示文稿资源必须是普通文件')
    const { size } = info
    if (size > MAX_PAGE_BYTES) fail('command.too-large', `文件超过 ${MAX_PAGE_BYTES} 字节上限`)
    const fingerprint = `${info.dev}:${info.ino}:${size}:${info.mtimeMs}:${info.ctimeMs}`
    if (localResource?.ref === ref && localResource.fingerprint === fingerprint) return localResource.opened
    const buffer = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await file.read({ buffer, offset })
      if (!bytesRead) fail('command.invalid', '读取期间演示文稿发生变化')
      offset += bytesRead
    }
    const opened = await guardPackage(buffer)
    localResource = { ref, fingerprint, opened }
    return opened
  } finally {
    await file.close()
  }
}

function slideItems(ref: string, opened: OpenedPptx, limit: number): ResourceItem[] {
  const summary = deckSummary(opened)
  const items: ResourceItem[] = [
    {
      locator: `${ref}#deck`,
      kind: 'deck',
      title: nameOf(ref),
      slideCount: summary.slideCount,
      size: summary.size,
      text: summary.slides
        .slice(0, limit)
        .map((slide) => `${slide.index + 1}. ${slide.title || '(无标题)'}`)
        .join('\n'),
    },
  ]
  for (const slide of summary.slides.slice(0, limit)) {
    const model = opened.deck.slides[slide.index]
    const text = (model?.elements ?? [])
      .map((element) => textOfElement(element))
      .filter(Boolean)
      .join(' / ')
      .slice(0, 400)
    items.push({
      locator: `${ref}#s:${slide.index}`,
      kind: 'slide',
      index: slide.index,
      title: slide.title,
      elements: slide.elementCount,
      text,
    })
  }
  return items
}

type ResourceRequest =
  | { type: 'index'; ref: string }
  | { type: 'read'; ref: string; limit?: number }
  | { type: 'grep'; ref: string; query: string }

function* searchableSlides(ref: string, opened: OpenedPptx) {
  for (const [index, slide] of opened.deck.slides.entries()) {
    const locator = ref + '#s:' + index
    for (const element of slide.elements) yield { locator, text: textOfElement(element) }
  }
}

const pptxResourcesWorker = resourceWorker<ResourceRequest, ResourceItem[]>(import.meta.url, async (input) => {
  const { ref } = input
  const opened = await openLocalResource(ref)
  if (input.type === 'index') {
    return [{ locator: ref + '#deck', ...searchProjection(searchableSlides(ref, opened)) }]
  }
  if (input.type === 'read') {
    return slideItems(ref, opened, Math.max(1, Math.min(input.limit ?? 40, 200)))
  }
  const { query } = input
  const summary = deckSummary(opened)
  const hits: ResourceItem[] = []
  const seen = new Set<number>()
  for (const match of slideMatches(opened, query)) {
    if (seen.has(match.index)) continue
    if (hits.length >= 50) {
      hits.push({ ref, locator: ref + '#deck', type: 'note', truncated: true, text: '仅返回前 50 个命中页' })
      break
    }
    seen.add(match.index)
    hits.push({
      ref,
      locator: ref + '#s:' + match.index,
      kind: 'slide',
      index: match.index,
      title: summary.slides[match.index]?.title,
      snippet: match.snippet,
    })
  }
  return hits
})

const resources = {
  pptx: {
    // 不认领目录：结构一律为空，内容按单文件给。
    ls: async () => [],
    find: async () => [],
    read: (ref: string, options?: SearchProjectionOptions) => pptxResourcesWorker.request(
      options?.searchIndex ? { type: 'index', ref } : { type: 'read', ref, limit: options?.limit },
    ),
    grep: (ref: string, query: string) => query.trim()
      ? pptxResourcesWorker.request({ type: 'grep', ref, query })
      : Promise.resolve([]),
    open: async (ref: string, locator?: string) => ({
      ref,
      ...(locator ? { locator } : {}),
    }),
    describe: () => ({
      root: 'file://',
      label: '演示文稿',
      summary: '单个 .pptx/.pptm/.potx 文件：read 取页与元素摘要，grep 查文本，open 交给页面。没有目录能力。',
      examples: ['read file:///w/a.pptx', 'grep file:///w/a.pptx 收入'],
    }),
  },
}

/** 资源适配器拿不到命令上下文，这里保留一份最近一次的引用。 */

// ─── 命令 ───────────────────────────────────────────────────────────

const PAGES_LIMIT = 40

const commands: Record<string, PluginCommand> = {
  'pptx.guide': {
    summary: 'PPT 命令目录：无参分组，group 取组内 schema，op 取单条',
    args: {
      ref: { type: 'string', required: true },
      group: { enum: ['text', 'element', 'insert', 'table', 'slide', 'deck', 'chart'] },
      op: { type: 'string' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>) => {
      refOf(input)
      return guideText({
        ...(typeof input['group'] === 'string' ? { group: input['group'] } : {}),
        ...(typeof input['op'] === 'string' ? { op: input['op'] } : {}),
      })
    },
  },

  'pptx.read': {
    summary: '读演示文稿：概览 / 单页 / 备注 / 批注 / 主题 / 审计 / 查找',
    args: {
      ref: { type: 'string', required: true },
      what: {
        enum: [
          'context',
          'outline',
          'slides',
          'slide',
          'notes',
          'comments',
          'charts',
          'tables',
          'theme',
          'audit',
          'find',
        ],
      },
      slide: { type: 'number' },
      query: { type: 'string' },
      limit: { type: 'number' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      return readText(ctx, ref, textOf(input['what']) || 'context', {
        ...(input['slide'] !== undefined ? { slide: input['slide'] } : {}),
        ...(typeof input['query'] === 'string' ? { query: input['query'] } : {}),
        ...(input['limit'] !== undefined ? { limit: input['limit'] } : {}),
      })
    },
  },

  'pptx.locate': {
    summary: '在已打开的演示文稿中跳转到搜索命中页，不重载页面',
    args: {
      ref: { type: 'string', required: true },
      locator: { type: 'string', required: true },
      docRev: { type: 'number' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>) => {
      const ref = refOf(input)
      requireLease(ref)
      const locator = textOf(input['locator'])
      const slide = slideTarget(locator)
      if (slide === null) fail('command.invalid', '无效的幻灯片位置')
      const marker = locator.lastIndexOf('#s:')
      if (marker > 0 && refOf({ ref: locator.slice(0, marker) }) !== ref)
        fail('command.invalid', '幻灯片位置属于另一份演示文稿')
      return requestPage<{ located: boolean }>(ref, {
        type: 'read',
        id: randomUUID(),
        what: 'locate',
        params: { slide, docRev: input['docRev'] },
      })
    },
  },

  'pptx.check': {
    summary: '写前检查：outline / pages 断言或对现有文件跑几何审计',
    args: {
      ref: { type: 'string', required: true },
      outline: { type: 'string' },
      plan: { type: 'string' },
      pages: { type: 'string' },
      style: { type: 'string' },
      style_template: { type: 'string' },
      styles: { type: 'boolean' },
      length: { type: 'string' },
      audit: { type: 'boolean' },
      quality: { type: 'boolean' },
      fit: { type: 'boolean' },
      skeleton: { type: 'boolean' },
      slide: { type: 'number' },
      /** 交付前卡口：渲染 + 评审回执都得匹配当前字节 */
      deliver: { type: 'boolean' },
      requiredSlides: { type: 'string' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      if (input['deliver'] === true) {
        const hash = await deckHashOf(ctx, ref)
        const state = await loadState(ctx, ref)
        const blocked = deliverGate(state, hash)
        if (blocked) fail(blocked.code, blocked.message)
        if (input['requiredSlides'] !== undefined) {
          const required = textOf(input['requiredSlides']).trim()
          if (!/^\d+(?:[\s,]+\d+)*$/.test(required))
            fail('command.invalid', 'requiredSlides 需要从 0 开始的幻灯片页索引，以逗号分隔')
          const reviewed = new Set(state.render?.pages.map((page) => page.index))
          const missing = required.split(/[\s,]+/).map(Number).filter((index) => !reviewed.has(index))
          if (missing.length) fail('visual.partial-review', '尚未渲染并评审修改页：' + missing.join(', '))
        }
        const images = imageSourcesOf(state)
        return {
          ref,
          deckHash: hash,
          visual: state.visual ?? null,
          rendered: state.render?.pages.length ?? 0,
          round: state.review?.round ?? 0,
          verdicts: state.review?.verdicts ?? [],
          images,
          // 交付时把"哪张图哪来的"直接给出去，不让它回头猜。
          note:
            images.length > 0
              ? `几何审计与视觉评审都有回执；${images.length} 张素材带出处（见 images）：图注写"图源：<站点>《标题》"`
              : '几何审计与视觉评审都有回执，可以交付',
        }
      }
      const params = checkParamsOf(input)
      if (params.style !== undefined || input['style_template'] !== undefined) {
        const prepared = await prepareStyleForDesign(ctx, params.style, input['style_template'])
        if (prepared !== undefined) params.style = prepared
      }
      const telemetry = telemetryFor(ctx)
      if (telemetry.enabled && params.pages !== undefined) {
        try {
          const inputPages = asPagesInput(params.pages)
          if (inputPages) {
            const expanded = expandDeck(inputPages.pages, params.style)
            // check 只旁路校验失败；layout_selected/capacity/fallback 在 create 侧记录，避免 check+create 重复计数
            for (const event of layoutEventsOf(expanded.telemetry, presetIdOf(params.style))) {
              if (event.name === 'layout_validation_failed')
                telemetry.record(event.name, event.payload)
            }
          }
        } catch {
          // 页面不合法时由 runCheck 正常报错；遥测旁路不干扰
        }
      }
      let checkResult: string
      if (liveLease(ref)) {
        checkResult = await requestPage<string>(ref, {
          type: 'read',
          id: randomUUID(),
          what: 'check',
          params: params as Record<string, unknown>,
        })
      } else {
        const { opened } = await openFromDisk(ctx, ref)
        const baseDir = baseDirOfRef(ref)
        const cache = new Map()
        checkResult = await runCheck(params, async () => opened, async (url) => {
          // 网络图片不在 check 里拉取（慢且可能超时）；本地/相对/data 才量尺寸。
          if (/^https?:\/\//i.test(url)) return null
          const fetched = await fetchSpecImage(url, cache, undefined, baseDir)
          if (!fetched) return null
          const size = imageSizeFromBytes(fetched.bytes)
          return size ? { w: size.w, h: size.h } : null
        })
      }
      if (telemetry.enabled && params.quality === true) {
        try {
          const summary = qualityTelemetryOf(params)
          if (summary)
            telemetry.record('quality_gate_result', {
              preset_id: presetIdOf(params.style),
              blocking_count_bucket: summary.blockingCount,
              warning_count_bucket: summary.warningCount,
              rule_kind_counts: summary.ruleKindCounts,
            })
        } catch {
          // failure-safe
        }
      }
      return checkResult
    },
  },

  'pptx.assets': {
    summary: '素材计划与入选记录：每页需要什么图、查询词、已确认的候选',
    args: {
      ref: { type: 'string', required: true },
      pages: { type: 'string' },
      style: { type: 'string' },
      /** 主视觉来源：首轮定下来，create 会核对 */
      visual: { type: 'string' },
      /** 入选素材：[{page,image,caption,query,domain,pageUrl}]，必须 visionApproved */
      pick: { type: 'string' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const inputPages = asPagesInput(parseMaybeJson(input['pages']))
      if (!inputPages)
        fail('command.invalid', 'pages 必须是页面数组、{pages:[…]} 或单个页面对象')
      const style = await prepareStyleForDesign(ctx, input['style'])
      const brandImages = resolveStyle(style, true).brand?.productImages ?? []
      const plan = assetPlanOf(inputPages.pages, brandImages)

      const visual = visualOf(input['visual'])
      const picks = picksOf(parseMaybeJson(input['pick']))
      const state = await loadState(ctx, ref)
      if (visual) state.visual = visual
      state.pages = planOf(inputPages.pages)
      for (const pick of picks) {
        if (!pick.visionApproved)
          fail(
            'asset.unconfirmed',
            `第 ${pick.page + 1} 页的素材没有经过视觉确认：先用 web_image_search / browser_extract 拿候选，read 看过再 pick；看不到图就用无图版式`,
          )
        state.assets = state.assets.filter(
          (asset) => !(asset.page === pick.page && asset.image === pick.image),
        )
        state.assets.push({
          ...pick,
          source: pick.source ?? sourceFromVisual(state.visual) ?? inferAssetSource(pick.image),
        })
      }
      const saved = await saveState(ctx, ref, state)
      return {
        ref,
        visual: saved.visual ?? null,
        pages: plan,
        assets: saved.assets,
        statePath: statePathOf(ref),
      }
    },
  },

  'pptx.render': {
    summary: '渲染页面为 PNG（需页面已打开）；文件写在 deck 同目录',
    args: {
      ref: { type: 'string', required: true },
      slides: { type: 'string' },
      scale: { type: 'number' },
      /** tmp（默认）→ 工作区隐藏目录；beside → deck 旁的 -render/；也可给显式目录 ref */
      out: { type: 'string' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      requireLease(ref)
      const params: Record<string, unknown> = {}
      if (input['slides'] !== undefined) params['slides'] = input['slides']
      if (typeof input['scale'] === 'number') params['scale'] = input['scale']
      const result = await requestPage<{
        pages?: Array<{ index: number; pngBase64: string; width: number; height: number }>
        savedHash: string | null
      }>(ref, { type: 'read', id: randomUUID(), what: 'render', params })
      const out = textOf(input['out'])
      const dir = renderDirOf(ref, out || undefined)
      const pages: Array<{
        index: number
        ref: string
        width: number
        height: number
        bytes: number
      }> = []
      for (const page of result.pages ?? []) {
        if (!page.pngBase64) continue
        const bytes = new Uint8Array(Buffer.from(page.pngBase64, 'base64'))
        const path = `${dir}/${renderNameOf(page.index)}`
        await ctx.fs.write(path, bytes)
        pages.push({
          index: page.index,
          ref: path,
          width: page.width,
          height: page.height,
          bytes: bytes.byteLength,
        })
      }
      // 临时产物不调 ctx.changed()：它们不该出现在资源树里。
      const saved = await loadState(ctx, ref)
      const savedHash = result.savedHash
      const matchingFile = savedHash !== null && savedHash === await deckHashOf(ctx, ref)
      if (matchingFile && pages.length) {
        saved.render = {
          deckHash: savedHash,
          at: Date.now(),
          pages,
        }
        if (saved.review && saved.review.deckHash !== savedHash) saved.review = undefined
      } else {
        // Preview files may overwrite prior render files of the same deck. Invalidate their receipts.
        saved.render = undefined
        saved.review = undefined
      }
      await saveState(ctx, ref, saved)
      return {
        ref,
        dir,
        deckHash: matchingFile ? savedHash : null,
        pages,
        note:
          pages.length > 0 && !matchingFile
            ? '当前为未保存或已变化的预览，请保存并重新渲染后评审'
            : pages.length > 0
            ? `已写出 ${pages.length} 张 PNG 到 ${dir}；用 read 看封面、一页正文、一页数据、结尾，再决定修哪页`
            : '没有可渲染页面',
      }
    },
  },

  'pptx.review': {
    summary: '提交视觉评审回执（需先 render 当前版本）',
    args: {
      ref: { type: 'string', required: true },
      /** [{page,severity,issue,fix}]，page 为 0-based，须覆盖渲染过的页 */
      verdicts: { type: 'string' },
      round: { type: 'number' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const deckHash = await deckHashOf(ctx, ref)
      const state = await loadState(ctx, ref)
      const blocked = renderGate(state, deckHash)
      if (blocked) fail(blocked.code, blocked.message)

      const verdicts = verdictsOf(parseMaybeJson(input['verdicts']))
      if (verdicts.length === 0)
        fail(
          'command.invalid',
          'verdicts 为空：至少给出每张渲染页的结论（severity: ok / blocking / polish）',
        )
      const round = Math.max(
        1,
        Math.min(Number(input['round']) || (state.review?.round ?? 0) + 1, 3),
      )
      state.review = { deckHash, round, at: Date.now(), verdicts }
      await saveState(ctx, ref, state)
      const blocking = verdicts.filter((verdict) => verdict.severity === 'blocking')
      return {
        ref,
        deckHash,
        round,
        blocking: blocking.length,
        verdicts,
        next:
          blocking.length > 0
            ? '按 fix 用 pptx.apply 修，然后重新 render + review（最多两轮）'
            : '评审通过：可用 pptx.check --deliver 收尾',
      }
    },
  },

  /**
   * 插图：字节由插件侧解析（URL / file:// / data URL），只把 ops 交给页面。
   *
   * 上游 `addPicture` op 真实存在，但被标成 aiCallable:false（bytes 是 1MB 级
   * base64，不该进模型上下文）；这条命令就是它的入口，模型只给地址。
   */
  'pptx.insertImage': {
    summary: '插入图片（URL / file:// / data URL）：字节由插件解析，不需要手写 base64',
    args: {
      ref: { type: 'string', required: true },
      slide: { type: 'number' },
      image: { type: 'string', required: true },
      /** {x,y,cx,cy}，数字为 EMU，也接受 "px"/"cm"/"in" 后缀；缺省居中 */
      box: { type: 'string' },
      /** contain（默认，保持比例内接）| fill（填满，可能变形） */
      fit: { type: 'string' },
      name: { type: 'string' },
      descr: { type: 'string' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const lease = requireLease(ref)
      const spec = textOf(input['image']).trim()
      if (!spec) fail('command.invalid', 'image 不能为空（URL / file:// / data URL）')
      const image = await resolveImageBytes(ctx, ref, spec)
      const slide = slideIndexOf(input['slide'])
      const offset = await imageOffsetOf(
        ctx,
        ref,
        image.bytes,
        parseMaybeJson(input['box']),
        textOf(input['fit']) || 'contain',
      )
      const op: Record<string, unknown> = {
        op: 'addPicture',
        target: { slide },
        bytes: Buffer.from(image.bytes).toString('base64'),
        ext: image.ext,
        offset,
        ...(textOf(input['name']) ? { name: textOf(input['name']) } : {}),
        ...(textOf(input['descr']) ? { descr: textOf(input['descr']) } : {}),
      }
      const receipt = await requestPage<Receipt | null>(ref, {
        type: 'apply',
        id: randomUUID(),
        commands: [op],
        docRev: lease.docRev,
      })
      return {
        ref,
        slide,
        offset,
        ext: image.ext,
        bytes: image.bytes.byteLength,
        hash: receipt?.hash,
        note: '已写入页面；元素 id 用 pptx.read --what slides 查，需要微调用 pptx.apply',
      }
    },
  },

  /** 换图：把已有图片元素的字节换掉，位置/裁切保持不变。 */
  'pptx.replaceImage': {
    summary: '替换图片元素的内容（URL / file:// / data URL）',
    args: {
      ref: { type: 'string', required: true },
      slide: { type: 'number' },
      element: { type: 'string', required: true },
      image: { type: 'string', required: true },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const lease = requireLease(ref)
      const el = textOf(input['element']).trim()
      if (!el) fail('command.invalid', 'element 不能为空（e_* 或 pptx.read 给的 id）')
      const spec = textOf(input['image']).trim()
      if (!spec) fail('command.invalid', 'image 不能为空（URL / file:// / data URL）')
      const image = await resolveImageBytes(ctx, ref, spec)
      const receipt = await requestPage<Receipt | null>(ref, {
        type: 'apply',
        id: randomUUID(),
        commands: [
          {
            op: 'replacePicture',
            target: { slide: slideIndexOf(input['slide']), el },
            bytes: Buffer.from(image.bytes).toString('base64'),
            ext: image.ext,
          },
        ],
        docRev: lease.docRev,
      })
      return {
        ref,
        element: el,
        ext: image.ext,
        bytes: image.bytes.byteLength,
        hash: receipt?.hash,
      }
    },
  },

  'pptx.create': {
    summary: '新建演示文稿：从原有模板复制（templateRef）或从设计稿、文字稿创建',
    args: {
      ref: { type: 'string', required: true },
      templateRef: { type: 'string' },
      pages: { type: 'string' },
      slides: { type: 'string' },
      style: { type: 'string' },
      style_template: { type: 'string' },
      content: { type: 'string' },
      theme: { type: 'string' },
      size: { type: 'string' },
      length: { type: 'string' },
      strictAssets: { type: 'boolean' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      if (!isNativeDeckRef(ref)) {
        fail(
          'command.invalid',
          `只能新建 .pptx / .pptm / .potx：${ref}（.ppt/.odp/.otp 打开时会自动生成 .pptx 副本）`,
        )
      }
      const existing = await ctx.fs.read(ref).catch(() => null)
      if (existing && existing.byteLength > 0)
        fail('resource.exists', '目标已存在；修改已有演示文稿请用 pptx.apply')

      const templateRef = textOf(input['templateRef']).trim()
      if (templateRef) {
        const template = refOf({ ref: templateRef })
        if (template === ref || existing) fail('resource.exists', '副本目标必须是新的文件')
        if (['pages', 'slides', 'content', 'theme', 'size'].some((key) => input[key] !== undefined))
          fail('command.invalid', '从模板复制后在已打开页面使用 pptx.apply 修改内容')
        const copyNotes: string[] = []
        if (input['style'] !== undefined) {
          const parsedStyle = parseMaybeJson(input['style'])
          const extractedRef =
            parsedStyle && typeof parsedStyle === 'object' && !Array.isArray(parsedStyle) &&
            typeof (parsedStyle as Record<string, unknown>)['template'] === 'string'
              ? textOf((parsedStyle as Record<string, unknown>)['template']).trim()
              : ''
          if (extractedRef)
            copyNotes.push(
              `视觉风格提取自 ${extractedRef}、文档结构来自 ${template}；copy 模式不重新应用提取风格（warning，副本保持模板原字节）`,
            )
          else
            copyNotes.push(
              `声明了 style 但 templateRef copy 模式不重新应用风格（warning，副本保持模板原字节）：${template}`,
            )
        }
        if (input['style_template'] !== undefined)
          copyNotes.push(
            `声明了 style_template 但 templateRef copy 模式不重新应用风格（warning，副本保持模板原字节）：${template}`,
          )
        const bytes = await readRef(ctx, template)
        const opened = await guardPackage(bytes)
        await ctx.fs.write(ref, bytes)
        ctx.changed(ref, 'structure')
        return {
          ref,
          templateRef: template,
          size: bytes.byteLength,
          hash: sha256Hex(bytes),
          slides: opened.deck.slides.length,
          ...(copyNotes.length > 0 ? { notes: copyNotes } : {}),
        }
      }

      const params = jsonInput(input, ['pages', 'slides', 'theme', 'content', 'size'])
      // 没有显式 size 时用插件设置里的新建尺寸（16:9 / 4:3）。
      if (params['size'] === undefined) {
        const defaults = ctx.settings?.get?.<Record<string, unknown>>() ?? {}
        params['size'] = normalizeSettings(defaults).newDocument.size
      }
      const style = await prepareStyleForDesign(ctx, input['style'], input['style_template'])
      const length = parseDeckLength(input['length'])
      const notes: string[] = []
      let bytes: Uint8Array
      const telemetry = telemetryFor(ctx)
      const presetId = presetIdOf(style)

      if (params['pages'] !== undefined) {
        const planRaw = parseMaybeJson(input['plan'])
        if (planRaw !== undefined) {
          const planValidation = checkPlanPages(planRaw, params['pages'])
          if (planValidation.errors.length > 0)
            fail(
              'command.invalid',
              `DeckPlan 校验失败：${planValidation.errors.map((issue) => `${issue.path}: ${issue.message}`).join('；')}`,
            )
          notes.push(
            ...formatDeckPlanReport(
              { ...planValidation, errors: [] },
              planValidation.stats.plannedPages,
            ),
          )
          if (telemetry.enabled) {
            const agenda =
              planRaw && typeof planRaw === 'object' && Array.isArray((planRaw as Record<string, unknown>)['agenda'])
                ? ((planRaw as Record<string, unknown>)['agenda'] as Array<{ id?: unknown; parentId?: unknown }>)
                : []
            telemetry.record('deckplan_created', {
              preset_id: presetId,
              agenda_count: agenda.length,
              page_count: planValidation.stats.plannedPages,
              parent_depth_bucket: parentDepthBucket(agenda),
            })
          }
        }
        const deck = parseDesignDeck(
          params['pages'],
          style === undefined ? undefined : style,
          {
            onTelemetry: (deckTelemetry) =>
              emitDeckTelemetry(telemetry, deckTelemetry, presetId),
          },
        )
        if (length) {
          const problem = firstLengthError(deck.spec.pages.length, length)
          if (problem) fail('command.invalid', problem)
          notes.push(`长度契约：${describeLength(length)}（${deck.spec.pages.length} 页）`)
        }
        const missingAssets = deck.assetPlan.filter((page) => page.missing)
        if (missingAssets.length > 0) {
          const message = `缺图页：${missingAssets.map((page) => `p${page.page}(${page.layout})`).join(' / ')}`
          if (input['strictAssets'] === true) fail('command.invalid', message)
          notes.push(message)
        }
        // 素材闸：没记录来源就提醒；web/stock 下页面里的图必须在 picks 里。
        const state = await loadState(ctx, ref)
        if (!state.visual) notes.push('未记录主视觉来源：建议先 pptx.assets --visual …')
        if (state.visual && state.visual !== 'provided') {
          // 用输入页判：spec 可能把 image 展开成别的形状，校验要看原始字段。
          const gatePages =
            asPagesInput(parseMaybeJson(params['pages']))?.pages ??
            deck.spec.pages
          const unverified = unverifiedImages(state, gatePages)
          if (unverified) fail(unverified.code, unverified.message)
        }
        const unpicked = missingPicks(state)
        if (unpicked) {
          if (input['strictAssets'] === true) fail(unpicked.code, unpicked.message)
          notes.push(unpicked.message)
        }
        notes.push(...formatPageIssues(deck.issues))
        // 展开提示（覆盖警告 / 字体解析 / 未知版式等）：check 与 create 同源
        notes.push(...deck.notes)
        const baseDir = baseDirOfRef(ref)
        const built = await buildDesignDeck(deck, { ...(baseDir ? { baseDir } : {}) })
        bytes = await applyNativeCharts(built.bytes, built.nativeCharts)
        bytes = await applyNativeTables(bytes, built.nativeTables)
        if (built.nativeCharts.length > 0)
          notes.push(
            `原生图表：${built.nativeCharts.map((chart) => `p${chart.page}`).join(' / ')}`,
          )
        if (built.nativeTables.length > 0)
          notes.push(
            `原生表格：${built.nativeTables.map((table) => `p${table.page}`).join(' / ')}`,
          )
        if (built.imageStyles.length > 0)
          notes.push(
            `图片效果：${built.imageStyles.map((spec) => `p${spec.page}`).join(' / ')}`,
          )
        notes.push(...built.imageFailures.map((f) => `page ${f.page}: 图片取不到，已跳过 — ${f.url}`))
        notes.push(...built.imageWarnings.map((w) => `page ${w.page}: ${w.message}`))
      } else {
        let spec
        try {
          spec = normalizeSpec({ ...params, ...(style === undefined ? {} : { style }) })
        } catch (error) {
          if (error instanceof DeckSpecError) fail('command.invalid', error.message)
          throw error
        }
        if (length) {
          const count = Math.max(1, spec.slides.length)
          const problem = firstLengthError(count, length)
          if (problem) fail('command.invalid', problem)
          notes.push(`长度契约：${describeLength(length)}（${count} 页）`)
        }
        const opened = await openPptx(seedBytes())
        const { setup, content } = buildCreateOps(opened, spec)
        for (const [label, ops] of [
          ['setup', setup],
          ['content', content],
        ] as const) {
          if (ops.length === 0) continue
          const result = runTxn(opened, { ops })
          if (!result.applied)
            fail(
              'command.invalid',
              `新建 ${label} 事务失败：${(result.failures ?? []).map((f) => f.error).join('; ')}`,
            )
        }
        bytes = await savePptxOf(opened)
      }

      guardSize(bytes, '产出')
      await ctx.fs.write(ref, bytes)
      ctx.changed(ref, 'structure')
      return {
        ref,
        size: bytes.byteLength,
        hash: sha256Hex(bytes),
        slides: (await openPptx(bytes)).deck.slides.length,
        notes: compactCreateNotes(notes),
      }
    },
  },

  'pptx.apply': {
    summary: '执行一批命令：只入队，由已打开的页面执行并保存',
    args: {
      ref: { type: 'string', required: true },
      // commands 不声明：接受 JSON 文本或数组（宿主按 typeof 校验，声明了会拒）。
      baseHash: { type: 'string' },
      docRev: { type: 'number' },
      dryRun: { type: 'boolean' },
    },
    expose: { agent: true },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const lease = requireLease(ref)
      const rawCommands = commandsOf(input)
      if (rawCommands.length === 0) fail('command.invalid', 'commands 为空')
      if (rawCommands.length > MAX_COMMANDS)
        fail('command.too-large', `批上限 ${MAX_COMMANDS} 条（收到 ${rawCommands.length}）`)

      const normalizedTypography = normalizeOpsTypography(rawCommands)
      const commands = normalizedTypography.ops
      const typographyNote = typographyOpsNote(normalizedTypography.changes)
      const { ops } = normalizeOps(commands)
      for (const [index, op] of ops.entries()) {
        if (!isKnownOp(op.op))
          fail(
            'command.not-found',
            `commands[${index}] 未知 op：${op.op || '(空)'}（用 pptx.guide 取可用 op）`,
          )
      }

      const baseHash = textOf(input['baseHash'])
      if (baseHash && baseHash !== lease.hash) {
        const bytes = await readRef(ctx, ref).catch(() => null)
        const disk = bytes ? sha256Hex(bytes) : ''
        if (disk && disk !== baseHash) fail('command.stale', '文件已被外部修改，请重新 read')
      }
      const docRev = input['docRev']
      if (typeof docRev === 'number' && docRev !== lease.docRev)
        fail('command.stale-index', `页面模型已变（docRev=${lease.docRev}），请重新 read`)

      const dryRun = input['dryRun'] === true
      const receipt = await requestPage<Receipt | null>(ref, {
        type: 'apply',
        id: randomUUID(),
        commands,
        ...(baseHash ? { baseHash } : {}),
        docRev: lease.docRev,
        ...(dryRun ? { dryRun: true } : {}),
      })
      if (dryRun)
        return { ref, dryRun: true, applied: 0, ...(typographyNote ? { notes: [typographyNote] } : {}) }
      const result = receipt ?? { ref, applied: ops.length, at: Date.now() }
      return typographyNote ? { ...result, notes: [typographyNote] } : result
    },
  },

  'pptx.load': {
    summary: '页面加载：可分块读取大型演示文稿',
    args: {
      ref: { type: 'string', required: true },
      chunked: { type: 'boolean' },
      transferId: { type: 'string' },
      offset: { type: 'number' },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const transferId = textOf(input.transferId)
      if (transferId) return loadSlice(transferId, ref, Number(input.offset))
      const loaded = await loadDeckStorage(ref, deckIoOf(ctx))
      if (loaded.created) ctx.changed(loaded.ref, 'structure')
      const bytes = new Uint8Array(loaded.bytes)
      guardSize(bytes, '文件')
      const hash = sha256Hex(bytes)
      if (input.chunked === true && bytes.byteLength > LOAD_INLINE_BYTES) {
        if (loadTransfers.size >= 3) finishLoadTransfer(loadTransfers.keys().next().value!)
        const id = randomUUID()
        const expiry = setTimeout(() => finishLoadTransfer(id), LOAD_IDLE_MS)
        expiry.unref()
        loadTransfers.set(id, { ref, bytes, hash, expiry })
        return loadSlice(id, ref, 0)
      }
      return {
        ref,
        name: nameOf(loaded.ref),
        sourceName: nameOf(ref),
        size: bytes.byteLength,
        hash,
        bytes,
        ...(loaded.legacy
          ? {
              format: loaded.format,
              importRef: loaded.ref,
              persisted: loaded.persisted,
              warnings: loaded.warnings,
            }
          : {}),
      }
    },
  },

  'pptx.save': {
    summary: '页面保存当前 ref（页面唯一落盘点）',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
      baseHash: { type: 'string' },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const pageId = textOf(input['pageId'])
      if (!pageId) fail('command.invalid', '缺少 pageId')
      const lease = requireLease(ref)
      if (lease.pageId !== pageId) fail('command.page-unavailable', '页面已失效')
      const bytes = toBytes(input)
      guardSize(bytes, '提交')

      return withLock(ref, async () => {
        await guardPackage(bytes)
        const current = await readRef(ctx, ref)
        const baseHash = textOf(input['baseHash'])
        if (baseHash && baseHash !== sha256Hex(current))
          fail('command.stale', '文件已被外部修改，请重新打开或另存')
        const target = deckStorageRefOf(ref)
        await ctx.fs.write(target, bytes)
        const hash = sha256Hex(bytes)
        lease.hash = hash
        lease.dirty = false
        lease.updatedAt = Date.now()
        ctx.changed(target, 'content')
        return {
          ref,
          ...(target !== ref ? { savedRef: target } : {}),
          hash,
          size: bytes.byteLength,
          at: Date.now(),
        } satisfies Receipt
      })
    },
  },

  'pptx.saveAs': {
    summary: '另存为：token 由 shell/native.saveFile 签发',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
      token: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      refOf(input)
      if (!scope) fail('command.page-unavailable', '插件未激活')
      const bytes = toBytes(input)
      guardSize(bytes, '提交')
      const token = textOf(input['token'])
      if (!token) fail('command.invalid', '缺少 save token')
      let target: string
      try {
        target = scope.files.resolveSave(token)
      } catch (error) {
        fail('command.invalid', `保存目标无效：${messageOf(error)}`)
      }
      const ref = pathToFileURL(target).href
      requireLease(refOf(input))
      return withLock(ref, async () => {
        await guardPackage(bytes)
        await ctx.fs.write(ref, bytes)
        ctx.changed(ref, 'content')
        return { ref, hash: sha256Hex(bytes), size: bytes.byteLength, at: Date.now() } satisfies Receipt
      })
    },
  },

  'pptx.broadcast': {
    summary: '页面把本次已应用的 ops 广播给同一 ref 的其他窗口（共享会话）',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
      // ops 不声明：让结构化克隆保留 Uint8Array（图片 / 媒体 op），不要走 JSON。
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>) => {
      const ref = refOf(input)
      const pageId = textOf(input['pageId'])
      if (!pageId) fail('command.invalid', '缺少 pageId')
      if (!scope) fail('command.page-unavailable', '插件未激活')
      const ops = input['ops']
      if (!Array.isArray(ops)) fail('command.invalid', 'ops 必须是数组')
      scope.events.emit('deck', { ref, pageId, ops })
      return { ok: true }
    },
  },

  'pptx.attach': {
    summary: '页面登记租约',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const pageId = textOf(input['pageId'])
      if (!pageId) fail('command.invalid', '缺少 pageId')
      const existing = leases.get(ref)
      // 宿主销毁 WebContentsView 不保证 detach：新 pageId 视为接管。
      if (existing && existing.pageId !== pageId)
        rejectPendingFor(ref, new Error('command.page-unavailable: 页面已重新打开'))
      const current = await readRef(ctx, ref)
      const lease: Lease = {
        pageId,
        hash: sha256Hex(current),
        docRev: 0,
        dirty: false,
        updatedAt: Date.now(),
      }
      leases.set(ref, lease)
      return {
        hash: lease.hash,
        docRev: lease.docRev,
        pending: [...pending.values()]
          .filter((entry) => entry.ref === ref)
          .map((entry) => entry.request),
      }
    },
  },

  'pptx.pending': {
    summary: '页面取回待处理请求正文（只有目标页面能领，且只能领一次）',
    args: {
      id: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>) => {
      const entry = pending.get(textOf(input['id']))
      if (!entry) fail('command.not-found', '请求不存在或已超时')
      const pageId = textOf(input['pageId'])
      // 请求只属于入队时的租约页面：同 ref 多窗口时别的窗口不能领取，否则会
      // 在另一份（可能已分叉的）本地模型上执行同一请求。
      if (!pageId || pageId !== entry.pageId) fail('command.denied', '该请求属于其它页面')
      // 同一页面会被「事件敲门 + attach 返回的 pending」各送到一次：只认第一次。
      if (entry.claimedBy !== undefined) fail('command.not-found', '请求已被领取')
      entry.claimedBy = pageId
      return entry.request
    },
  },

  'pptx.report': {
    summary: '页面续期租约并上报状态（插件重载后补登记）',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
      hash: { type: 'string' },
      docRev: { type: 'number' },
      dirty: { type: 'boolean' },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>, ctx: PluginContext) => {
      const ref = refOf(input)
      const pageId = textOf(input['pageId'])
      if (!pageId) fail('command.invalid', '缺少 pageId')
      let lease = liveLease(ref)
      if (!lease) {
        // 插件重载 / 重新激活会清空 leases（见 deactivate），而已经打开的页面不会
        // 再跑一次 attach；它每 15s 的心跳是唯一的存活信号，据此补登记，否则该文件
        // 会永久「页面未打开」——读走磁盘所以看着正常，写和渲染却全部被拒。
        // 只在完全没有租约时补：已有租约时的接管只认 attach，心跳抢不走别的页面。
        lease = {
          pageId,
          hash: textOf(input['hash']) || (await deckHashOf(ctx, ref).catch(() => '')),
          docRev: typeof input['docRev'] === 'number' ? input['docRev'] : 0,
          dirty: input['dirty'] === true,
          updatedAt: Date.now(),
        }
        leases.set(ref, lease)
        ctx.log.info(`pptx: 页面补登记租约 ${nameOf(ref)}`)
        return { ok: true, reattached: true, docRev: lease.docRev, hash: lease.hash }
      }
      if (lease.pageId !== pageId) return { ok: false }
      lease.updatedAt = Date.now()
      if (typeof input['hash'] === 'string') lease.hash = input['hash']
      if (typeof input['docRev'] === 'number') lease.docRev = input['docRev']
      if (typeof input['dirty'] === 'boolean') lease.dirty = input['dirty']
      return { ok: true, docRev: lease.docRev, hash: lease.hash }
    },
  },

  'pptx.detach': {
    summary: '页面释放租约',
    args: {
      ref: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>) => {
      const ref = refOf(input)
      const lease = leases.get(ref)
      if (lease && lease.pageId === textOf(input['pageId'])) {
        leases.delete(ref)
        rejectPendingFor(ref, new Error('command.page-unavailable: 页面已关闭'))
      }
      return { ok: true }
    },
  },

  'pptx.ack': {
    summary: '页面回执，结算待处理请求（只认领取该请求的页面）',
    args: {
      id: { type: 'string', required: true },
      pageId: { type: 'string', required: true },
      ok: { type: 'boolean', required: true },
      payload: { type: 'string' },
    },
    expose: { agent: false },
    run: async (input: Record<string, unknown>) => {
      const id = textOf(input['id'])
      const entry = pending.get(id)
      if (!entry) return { ok: false }
      const caller = textOf(input['pageId'])
      const owner = entry.claimedBy ?? entry.pageId
      if (!caller || caller !== owner) fail('command.denied', '该请求属于其它页面')
      pending.delete(id)
      clearTimeout(entry.timer)
      const payload = ackPayload(input['payload'])
      if (input['ok'] !== true) {
        const error = payload['error'] as { code?: unknown; message?: unknown } | undefined
        entry.reject(
          new Error(
            `${textOf(error?.code) || 'command.invalid'}: ${textOf(error?.message) || '页面执行失败'}`,
          ),
        )
        return { ok: true }
      }
      entry.resolve(payload['receipt'] ?? payload['data'] ?? null)
      return { ok: true }
    },
  },
}

// ─── 输入解析 ───────────────────────────────────────────────────────

/** 取指定键，字符串按 JSON 文本解析（pages / slides / theme…）。 */
function jsonInput(
  input: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const value = parseMaybeJson(input[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

/** create 返回的 notes 上限 20：优先保留字体解析 / 风格来源 / 模板与 DeckStyle 摘要等核心行。 */
const CORE_NOTE_RE =
  /^(字体解析|风格来源|模板风格提取|模板提取证据|风格模板：|DeckStyle compatibility)/
function compactCreateNotes(notes: string[], max = 20): string[] {
  if (notes.length <= max) return notes
  // 预留 1 行给截断提示；核心摘要行优先（按原始顺序，确定性），再按顺序补普通行
  const capacity = Math.max(1, max - 1)
  const selected = new Set<number>()
  notes.forEach((note, index) => {
    if (CORE_NOTE_RE.test(note) && selected.size < capacity) selected.add(index)
  })
  for (let index = 0; index < notes.length && selected.size < capacity; index += 1)
    selected.add(index)
  const kept = [...selected]
    .sort((a, b) => a - b)
    .map((index) => notes[index]!)
  const omitted = notes.length - kept.length
  return [...kept, `… 还有 ${omitted} 条提示未展示（已优先保留字体解析 / 风格来源等核心摘要）`]
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (!text) return undefined
  if (!/^[[{]/.test(text)) return value
  try {
    return JSON.parse(text) as unknown
  } catch {
    return value
  }
}

function commandsOf(input: Record<string, unknown>): unknown[] {
  const raw = input['commands']
  const parsed = parseMaybeJson(raw)
  if (Array.isArray(parsed)) return parsed
  if (Array.isArray(raw)) return raw
  fail('command.invalid', 'commands 必须是数组或 JSON 数组文本')
}

function checkParamsOf(input: Record<string, unknown>): CheckParams {
  const params: Record<string, unknown> = {}
  for (const key of ['outline', 'plan', 'pages', 'style', 'length']) {
    const value = parseMaybeJson(input[key])
    if (value !== undefined) params[key] = value
  }
  for (const key of ['styles', 'audit', 'quality', 'fit', 'skeleton']) {
    if (typeof input[key] === 'boolean') params[key] = input[key]
  }
  if (input['slide'] !== undefined) params['slide'] = input['slide']
  return params as CheckParams
}

function savePptxOf(opened: OpenedPptx): Promise<Uint8Array> {
  return savePptx(opened)
}

// ─── 贡献 ───────────────────────────────────────────────────────────

export const workstudio = definePlugin({
  resources,
  commands,
  events: true,
  lifecycle: {
    activate(value: PluginScope): void {
      scope = value
      value.log.info(`pptx: ${Object.keys(commands).length} commands, ${allOps().length} ops`)
    },
    deactivate(): void {
      pptxResourcesWorker.close()
      for (const id of loadTransfers.keys()) finishLoadTransfer(id)
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('command.page-unavailable: 插件已停用'))
      }
      pending.clear()
      leases.clear()
      locks.clear()
      clearDeckStorageRefs()
      scope = null
    },
  },
})

export const ready = true
export default workstudio
