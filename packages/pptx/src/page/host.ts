// ─── 页面 ↔ GenOffice Slides 适配层（唯一接缝） ──────────────────────
//
// GenOffice Slides renderer 通过 window.slidesApi 调用"主进程"的 pptx-engine。
// 页面里同一套 API 直接落到本地模型：
//   - 打开：page/main.ts 用 pptx.load 取整份字节 → 这里 openPptx + render
//   - 保存：savePptx(opened) 产整份字节 → options.save() → pptx.save
//   - 助手写：options.applyBatch / read / check（页面队列调用）
//   - 主题 / 语言 / 字体 / 附件 → WorkStudio 页面桥
//
// 这里不 import node 模块；文件 I/O 全部经 options 回调交给页面通道。

import { PICTURE_ADJUST_OP } from '../shared/ops-picture-adjust'

import '../editor/shims/buffer-global'

import { Buffer } from 'buffer'
import {
  EMU_PER_PT,
  copyElementData,
  elementDurableId,
  elementNvProps,
  elementSpid,
  blankOlePackage,
  elementAltText,
  ensurePageMaster,
  findGroupMember,
  findOleObject,
  firstSlideNumber,
  getElementActions,
  getElementLink,
  getSlideNotesEquations,
  getSlideComments,
  getSlideTransitionOptions,
  groupMemberRows,
  guideColour,
  guideColourXml,
  guidePartKind,
  isOlePackageExt,
  isAspectLockedXml,
  isSupportedImageExt,
  getRunLinks,
  getSlideActions,
  listReplaceableFonts,
  matchesElementRef,
  notesPageFrames,
  defaultNotesPageFrames,
  notesPageSize,
  notesPageTexts,
  notesPathForSlide,
  pageMasterPath,
  parsePartGuides,
  patchSlideXml,
  pictureEffectBase,
  readActionSoundBytes,
  readCustomShows,
  readHandoutSetup,
  readOlePackage,
  readPageHeaderFooter,
  readReadOnlyRecommended,
  readShowSetup,
  readSlideTransitionSoundBytes,
  readSlideTransitionSoundXml,
  readThemeScheme,
  readViewSettings,
  realDiagramLayout,
  reparseDeck,
  setPackageKind,
  themePalette,
  getSections,
  getSlideAnimations,
  getSlideAdvanceTime,
  getSlideLinks,
  getSlideNotes,
  getSlideTransition,
  listMasterParts,
  listSlideLayouts,
  materializeSlide,
  commitSaved,
  copySlide,
  handoutPageTexts,
  openPptx,
  parseMasterPart,
  savePptx,
  patchedElementXml,
  readHeaderFooter,
  type GroupElement,
  type OpenedPptx,
  type SlideBundle,
  type SlideElement,
} from '@genoffice/pptx-engine'
import { buildRenderSlide, EMU_PER_PX_96, formatDateField, imageDpiFromBytes, type RenderSlide } from '@genoffice/pptx-render'
import { equationLatex, readDeckProperties, runTxn } from '@genoffice/pptx-ops'
import {
  OUTLINE_EXTENSIONS,
  MAX_OUTLINE_SLIDES,
  outlineKindFor,
  parseOutline,
} from '../shared/outline-import'
import { docxOutlineText } from '../shared/outline-docx'
import { insertOutlineSlides } from '../shared/outline-slides'
import { compressOps } from '../shared/picture-compress'
import { deckSummary, summarizeElement, summarizeSlide } from '../shared/deck'
import { buildPrintDocumentHtml } from '../shared/print-html'
import { callHost } from '../shared/host-bridge'
import { assembleVideo, videoFileName } from '../shared/video-file'
import { readMany } from '../shared/read'
import { runCheck } from '../shared/check'
import { guideText } from '../tools/catalog'
import { PDFDocument } from 'pdf-lib'
import { currentSettings, onSettingChange, rawSetting, saveSettings, saveSettingsStrict } from '../shared/settings-store'
import {
  STYLE_TEMPLATE_SETTINGS_KEY,
  findStyleTemplate,
  migrateLegacyStyleTemplate,
  parseStyleTemplateStore,
  upsertStyleTemplate,
} from '../shared/style-templates'
import { langFromSettings } from '../editor/lang'
import { renderSlidesToPngBase64 } from '../editor/export-render'
import { FIT_WIDTH } from '../shared/fit-width'

interface HostOptions {
  ref: string
  name: string
  pageId: string
  /** pptx.load 的一次性结果。 */
  bytes: Uint8Array
  hash: string
  /** 保存当前 ref：页面唯一落盘点。 */
  save: (bytes: Uint8Array, baseHash: string) => Promise<{ hash: string; size: number }>
  /** 另存为；返回 null 表示用户取消。 */
  saveAs?: (bytes: Uint8Array) => Promise<{ hash: string; size: number } | null>
  /** dirty / docRev 上报（400ms 防抖在页面侧做）。 */
  report: (state: { hash?: string; docRev: number; dirty: boolean }) => void
  theme: () => 'light' | 'dark'
  onTheme: (handler: (theme: 'light' | 'dark') => void) => () => void
  /** 宿主壳层动作（保存 / 另存 / 撤销…）；拿不到就不注册。 */
  onMenuAction?: (handler: (id: string) => void) => () => void
  /** 把本地已应用的 ops 广播到同 ref 的其他窗口（共享会话）。 */
  broadcast?: (ops: unknown[]) => void
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  emf: 'image/emf',
  wmf: 'image/wmf',
}

function mimeOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return MIME[ext] ?? 'application/octet-stream'
}

function buildSlides(opened: OpenedPptx, fitWidthPx: number): RenderSlide[] {
  const media = (ref: string): string | undefined => {
    const path = ref.replace(/^\/+/, '')
    const file = opened.archive.readBytes(path)
    if (!file) return undefined
    return `data:${mimeOf(path)};base64,${Buffer.from(file).toString('base64')}`
  }
  return opened.deck.slides.map((slide, index) =>
    buildRenderSlide(slide, opened.deck.size, {
      fitWidthPx,
      media,
      slideNo: index + 1,
    }),
  )
}

function renderIndexes(raw: unknown, total: number): number[] {
  if (raw === undefined || raw === null || raw === '') return Array.from({ length: total }, (_, i) => i)
  let values: unknown[] = []
  if (Array.isArray(raw)) values = raw
  else if (typeof raw === 'number') values = [raw]
  else if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return Array.from({ length: total }, (_, i) => i)
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (Array.isArray(parsed)) values = parsed
      } catch {
        values = []
      }
    } else values = text.split(/[,\s]+/)
  }
  const out: number[] = []
  for (const value of values) {
    const index = Number(value)
    if (!Number.isInteger(index) || index < 0 || index >= total) continue
    if (!out.includes(index)) out.push(index)
  }
  return out
}

function collectImageUrls(value: unknown, out: Set<string>, seen: WeakSet<object>): void {
  if (typeof value === 'string') {
    if (/^data:image\//i.test(value)) out.add(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectImageUrls(item, out, seen)
    return
  }
  for (const item of Object.values(value as Record<string, unknown>)) collectImageUrls(item, out, seen)
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image load failed'))
    image.src = src
  })
}

async function loadRenderImages(slides: RenderSlide[]): Promise<Map<string, HTMLImageElement>> {
  const urls = new Set<string>()
  const seen = new WeakSet<object>()
  for (const slide of slides) collectImageUrls(slide, urls, seen)
  const images = new Map<string, HTMLImageElement>()
  await Promise.all(
    [...urls].map(async (url) => {
      try {
        images.set(url, await loadHtmlImage(url))
      } catch {
        /* 缺图不阻断渲染：对应图片位会空着，rubric 会报 */
      }
    }),
  )
  return images
}

export interface SlidesHost {
  /** 等首次解析完成（壳可以先挂载，API 内部按需等待）。 */
  ready(): Promise<void>
  getHash(): string
  getDocRev(): number
  getBytes(): Uint8Array
  context(): unknown
  read(params: Record<string, unknown>): Promise<unknown>
  guide(params: Record<string, unknown>): string
  check(params: Record<string, unknown>): Promise<string>
  /** 页面侧把当前台面渲染成 PNG（供助手回看；需要页面打开）。 */
  render(params: Record<string, unknown>): Promise<unknown>
  applyBatch(commands: unknown[], dryRun?: boolean): Promise<ApplyBatchResult>
  save(): Promise<{ ok: boolean; path?: string; error?: string; slides?: RenderSlide[] }>
  undo(): Promise<RenderSlide[] | null>
  redo(): Promise<RenderSlide[] | null>
  /** 应用另一个窗口广播的 ops；不再次广播。 */
  applyRemoteOps(ops: unknown[]): void
}

/** DeckGuide (EMU) → ViewGuide (fraction 0..1), as the guides UI edits them. */
function toViewGuide(g: any, size: { cx: number; cy: number }) {
  const colour = guideColour(g.inner)
  return {
    axis: g.orient === 'vert' ? 'v' : 'h',
    pos: g.pos / (g.orient === 'vert' ? size.cx : size.cy),
    ...(g.inner ? { inner: g.inner } : {}),
    ...(colour ? { color: `#${colour}` } : {}),
    ...(g.userDrawn === false ? { userDrawn: false } : {}),
  }
}

/** ViewGuide (0..1) → DeckGuide (EMU); a colour the user picked replaces the XML's. */
function toDeckGuide(g: any, size: { cx: number; cy: number }) {
  const picked =
    g.color && /^#[0-9a-f]{6}$/i.test(g.color) && g.color.slice(1).toUpperCase() !== guideColour(g.inner)
      ? guideColourXml(g.color)
      : g.inner
  return {
    orient: g.axis === 'v' ? 'vert' : 'horz',
    pos: Math.min(1, Math.max(0, g.pos)) * (g.axis === 'v' ? size.cx : size.cy),
    ...(picked ? { inner: picked } : {}),
    ...(g.userDrawn === false ? { userDrawn: false } : {}),
  }
}

/** Magic bytes → raster extension (headers lie; only real image bytes pass). */
function rasterExtOf(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'png'
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif'
  return null
}

/** Natural pixel size of an encoded image (browser decoder). */
async function imageSizeOf(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  try {
    const bmp = await createImageBitmap(new Blob([bytes as unknown as BlobPart]))
    const size = bmp.width > 0 && bmp.height > 0 ? { width: bmp.width, height: bmp.height } : null
    bmp.close?.()
    return size
  } catch {
    return null
  }
}

/** Crop fractions that make an image fill a frame without distorting it (object-fit: cover). */
function coverCropFractions(
  imageW: number,
  imageH: number,
  frameW: number,
  frameH: number,
): { l: number; t: number; r: number; b: number } | null {
  if (!(imageW > 0) || !(imageH > 0) || !(frameW > 0) || !(frameH > 0)) return null
  const ia = imageW / imageH
  const fa = frameW / frameH
  if (Math.abs(ia - fa) / Math.max(ia, fa) < 0.01) return null
  if (ia > fa) {
    const crop = 1 - fa / ia
    return { l: crop / 2, t: 0, r: crop / 2, b: 0 }
  }
  const crop = 1 - ia / fa
  return { l: 0, t: crop / 2, r: 0, b: crop / 2 }
}

/** 一批命令的执行结果（页面队列用它填 ack）。 */
export interface ApplyBatchResult {
  ok: boolean
  dryRun?: boolean
  plan?: unknown
  failures?: Array<{ index: number; error: string }>
  applied?: number
  receipt?: any
  error?: string
  slides?: RenderSlide[]
}

export function installWorkStudioSlidesHost(options: HostOptions): SlidesHost {
  let currentBytes = options.bytes
  let version = options.hash
  let docRev = 0
  let lastReceipt: any = null
  // 打开拆成两步：函数立即返回，首次需要 deck 时才解析（壳先挂载）。
  let opened!: OpenedPptx
  let slides: RenderSlide[] = []
  /** `slides` 当前按哪个宽度构建；与编辑器共用 FIT_WIDTH，打开时可直接复用。 */
  let builtFitWidth = 0
  let openedReady = false
  /**
   * 新空白文稿的初始尺寸（Design › Slide Size › 用于新演示文稿）：首次解析后、
   * 建立渲染树前静默应用 —— 不进 undo 历史，也不把新文稿标脏。
   */
  let initialSize: { cx: number; cy: number } | null = null
  const applyInitialSize = (): boolean => {
    if (!initialSize) return false
    const size = initialSize
    initialSize = null
    if (opened.deck.size.cx === size.cx && opened.deck.size.cy === size.cy) return false
    return Boolean(
      runTxn(opened, { ops: [{ op: 'setSlideSize', cx: size.cx, cy: size.cy }] }).applied,
    )
  }
  let opening: Promise<void> | null = null
  /** 让编辑器壳先完成一帧，再开始可能阻塞主线程的解析。 */
  const nextPaint = (): Promise<void> =>
    new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(finish))
      }
      // 后台标签页里 rAF 可能不跑；给一个上限，避免打开被挂住。
      setTimeout(finish, 120)
    })
  const ensureOpened = (): Promise<void> => {
    if (!opening) {
      opening = (async () => {
        await nextPaint()
        opened = await openPptx(currentBytes)
        applyInitialSize()
        slides = buildSlides(opened, FIT_WIDTH)
        builtFitWidth = FIT_WIDTH
        openedReady = true
      })()
    }
    return opening
  }
  /** 同步入口的防御：没打开前不允许进入事务/重建路径。 */
  const requireOpened = (): void => {
    if (!openedReady) throw new Error('command.page-unavailable: 文稿尚未打开完成')
  }
  /** 页面 mutation 后重建整份渲染树的唯一入口，保证与 builtFitWidth 同步。 */
  const rebuildAllSlides = (): RenderSlide[] => {
    slides = buildSlides(opened, FIT_WIDTH)
    builtFitWidth = FIT_WIDTH
    return slides
  }
  let dirty = false
  let closed = false
  let canUndo = false
  let canRedo = false
  let transformPreview = false
  /** dirty 变化统一从这里发出：一步防抖后上报租约。 */
  const notifyDirty = (next: boolean): void => {
    dirty = next
    options.report({ hash: version, docRev, dirty })
  }
  const MAX_HISTORY = 50
  const history: Snapshot[] = []
  const redoHistory: Snapshot[] = []

  interface Snapshot {
    slides: any[]
    entries: Map<string, Uint8Array>
    size: { cx: number; cy: number }
  }

  const takeSnapshot = (): Snapshot => ({
    slides: structuredClone(opened.deck.slides),
    entries: new Map(opened.archive.entries),
    size: { ...opened.deck.size },
  })

  const restoreSnapshot = (snapshot: Snapshot): void => {
    opened.deck.slides = snapshot.slides
    opened.deck.size = snapshot.size
    const entries = opened.archive.entries as Map<string, Uint8Array>
    entries.clear()
    for (const [path, bytes] of snapshot.entries) entries.set(path, bytes)
  }

  const trimHistory = (): void => {
    while (history.length > MAX_HISTORY) history.shift()
  }

  const syncHistoryFlags = (): void => {
    canUndo = history.length > 0
    canRedo = redoHistory.length > 0
  }

  /** 所有页面 mutation（人类 + agent）的唯一入口：同一模型、同一 undo 栈。 */
  let applyingRemote = false
  const runPageTxn = (req: any) => {
    requireOpened()
    const before = req?.dryRun ? null : takeSnapshot()
    const result = runTxn(opened, req)
    if (result.applied && !req?.dryRun && !transformPreview) {
      if (before) {
        history.push(before)
        trimHistory()
      }
      redoHistory.length = 0
      dirty = true
      docRev += 1
      syncHistoryFlags()
      if (!applyingRemote && Array.isArray(req?.ops) && req.ops.length > 0) {
        options.broadcast?.(req.ops)
      }
    }
    return result
  }
  let elementClipboard: any[] | null = null
  let slideClipboard: { bundles: SlideBundle[]; pngs?: string[] } | null = null
  let lastSlidePaste: { afterIndex: number; undoLen: number; changed: number[] } | null = null
  let linkedPending: { opened: OpenedPptx; path: string; fitWidthPx: number; slides: RenderSlide[] } | null = null
  let linkedActive: { opened: OpenedPptx; path: string; fitWidthPx: number; slides: RenderSlide[] } | null = null
  let masterPath: string | null = null
  let masterSlide: any = null
  let masterItems: any[] = []
  const masterParsed = new Map<string, any>()
  let masterPage: { kind: 'notes' | 'handout'; size: { cx: number; cy: number } } | null = null
  let masterFitWidth = FIT_WIDTH
  let pipWindow: any = null
  let pipDeck: string[] = []
  let pipState: any = null
  let pipStrokes: Array<{ color: string; points: Array<{ x: number; y: number }> }> = []
  let pipLaser: { x: number; y: number } | null = null
  const audienceNavHandlers = new Set<(action: 'next' | 'prev' | 'exit') => void>()
  const openedHandlers = new Set<(result: any) => void>()
  const historyHandlers = new Set<(state: { canUndo: boolean; canRedo: boolean }) => void>()
  const deckHandlers = new Set<(state: any) => void>()
  const renamedHandlers = new Set<(path: string) => void>()
  const closeSaveHandlers = new Set<() => void>()
  const menuHandlers = new Set<(command: string) => void>()

  const result = () => ({
    path: options.ref || options.name,
    slides,
    size: { cx: opened.deck.size.cx, cy: opened.deck.size.cy },
  })

  const notifyHistory = (): void => {
    const state = {
      canUndo,
      canRedo,
    }
    for (const handler of historyHandlers) handler(state)
  }

  const notifyDeck = (): void => {
    for (const handler of deckHandlers) handler({ slides, size: result().size })
  }

  const rebuildSlide = (index: number): RenderSlide | null => {
    // 单页重建基于「整份 slides 已是 FIT_WIDTH」：若有调用方按其它宽度打开过，
    // 先统一重建，避免 960/1280 两套坐标混在一个数组里。
    if (builtFitWidth !== FIT_WIDTH) rebuildAllSlides()
    const slide = opened.deck.slides[index]
    if (!slide) return null
    const rendered = buildRenderSlide(slide, opened.deck.size, {
      fitWidthPx: FIT_WIDTH,
      slideNo: index + 1,
      media: (ref: string) => {
        const path = ref.replace(/^\/+/, '')
        const file = opened.archive.readBytes(path)
        if (!file) return undefined
        return `data:${mimeOf(path)};base64,${Buffer.from(file).toString('base64')}`
      },
    })
    slides = slides.map((item, i) => (i === index ? rendered : item))
    builtFitWidth = FIT_WIDTH
    return rendered
  }

  const applyOps = (
    ops: any[],
    slideIndex?: number,
  ): RenderSlide | null => {
    const result = runPageTxn( { ops })
    if (!result.applied) {
      console.warn('[pptx] transaction rejected', result.failures)
      return null
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    if (slideIndex !== undefined) {
      const rendered = rebuildSlide(slideIndex)
      notifyDeck()
      return rendered
    }
    rebuildAllSlides()
    notifyDeck()
    return null
  }

  const runDeckEdit = async (ops: any[]): Promise<RenderSlide[] | null> => {
    const result = runPageTxn( { ops })
    if (!result.applied) {
        return null
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    return slides
  }

  /** 页面 API 统一返回 order + slides；宿主广播以后可以只传变更页。 */
  const updateOf = (next: RenderSlide[]) => ({
    order: next.map((slide) => slide.partPath),
    slides: next,
  })

  const runEdit = async (ops: any[], slideIndex?: number): Promise<RenderSlide | null> => {
    const rendered = applyOps(ops, slideIndex)
    if (!rendered) {
        return null
    }
    return rendered
  }

  const runStructuralEdit = async (
    ops: any[],
    slideIndex: number,
  ): Promise<RenderSlide | null> => {
    const result = runPageTxn( { ops })
    if (!result.applied) {
        return null
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    if (!materializeSlide(opened, slideIndex)) {
        return null
    }
    return rebuildSlide(slideIndex)
  }

  const elementIndex = (slideIndex: number, sourceId: string): number => {
    const slide = opened.deck.slides[slideIndex]
    return slide ? slide.elements.findIndex((el) => el.id === sourceId) : -1
  }

  const chartData = (slideIndex: number, sourceId: string) => {
    const slide: any = opened.deck.slides[slideIndex]
    const el = slide?.elements?.find((item: any) => item.id === sourceId && item.type === 'chart')
    if (!el) return null
    const chart = el.chart
    return {
      kind: chart.kind,
      title: chart.title ?? '',
      categories: [...chart.categories],
      series: chart.series.map((s: any) => ({
        name: s.name ?? '',
        values: s.values.map((v: number | null) => v ?? 0),
      })),
      seriesColors: chart.series.map((s: any) => s.color),
      pointColors: chart.series.map((s: any) => s.pointColors),
    }
  }

  const CHART_SCHEME_LIST = [
    { key: 'default', label: '默认配色', colors: ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000'] },
    { key: 'blue', label: '蓝色', colors: ['#2E75B6', '#4472C4', '#5B9BD5', '#70AD47'] },
    { key: 'warm', label: '暖色', colors: ['#ED7D31', '#FFC000', '#FF0000', '#C55A11'] },
    { key: 'cool', label: '冷色', colors: ['#0070C0', '#00B0F0', '#00B0A0', '#7030A0'] },
    { key: 'mono', label: '单色', colors: ['#404040', '#666666', '#888888', '#AAAAAA'] },
  ]

  const chartSchemeColors = (key: string): string[] | undefined => {
    if (!key || key === 'default') return undefined
    const named = CHART_SCHEME_LIST.find((s) => s.key === key)
    if (named) return named.colors
    if (key === 'colorful') return ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47']
    if (key === 'colorful2') return ['#264478', '#9E480E', '#636363', '#997300', '#255E91', '#43682B']
    const mono = /^mono-accent(\d)$/.exec(key)
    if (mono) {
      const accents = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47']
      const base = accents[Number(mono[1]) - 1] ?? accents[0]!
      return [base, base + 'CC', base + '99', base + '66']
    }
    return undefined
  }

  const toEmu = (px: number, fitWidthPx: number, size = opened.deck.size): number => {
    const baseWidthPx = size.cx / EMU_PER_PX_96
    const scale = (fitWidthPx || FIT_WIDTH) / baseWidthPx
    return Math.round((px / scale) * EMU_PER_PX_96)
  }
  const toEmuWith = (fitWidthPx: number, px: number): number => toEmu(px, fitWidthPx)
  /** 主版/版式编辑的坐标换算：页面主版的尺寸是 notesPageSize，不是 deck.size */
  const masterToEmu = (px: number, fitWidthPx: number): number =>
    toEmu(px, fitWidthPx, masterPage?.size ?? opened.deck.size)

  const transformOp = (op: any, item: any) => ({
    op: 'setTransform',
    target: { slide: op.slideIndex, el: item.sourceId },
    box: {
      x: toEmu(item.xPx, op.fitWidthPx),
      y: toEmu(item.yPx, op.fitWidthPx),
      cx: toEmu(item.wPx, op.fitWidthPx),
      cy: toEmu(item.hPx, op.fitWidthPx),
    },
    rotDeg: item.rotationDeg,
  })

  const save = async (): Promise<{
    ok: boolean
    path?: string
    error?: string
    slides?: RenderSlide[]
    receipt?: any
  }> => {
    await ensureOpened()
    if (!dirty) return { ok: true, path: options.ref, slides }
    try {
      // 页面里本来就是完整模型：整份字节一次产出，引擎只做 CAS + 写盘。
      const bytes = await savePptx(opened)
      const receipt = await options.save(bytes, version)
      // commitSaved 会把已写出的 slide/element 标成干净（savePptx 记了快照，
      // 保存期间又被改的 slide 仍留 dirty），与旧 bakeSaved 同语义。
      commitSaved(opened)
      currentBytes = bytes
      version = receipt.hash
      lastReceipt = receipt
      notifyDirty(false)
      notifyHistory()
      return { ok: true, path: options.ref, slides }
    } catch (error) {
      console.error('[pptx] save failed', error)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const undoModel = (): RenderSlide[] | null => {
    const snapshot = history.pop()
    if (!snapshot) return null
    redoHistory.push(takeSnapshot())
    restoreSnapshot(snapshot)
    rebuildAllSlides()
    dirty = true
    docRev += 1
    syncHistoryFlags()
    notifyDirty(true)
    notifyDeck()
    notifyHistory()
    return slides
  }

  const redoModel = (): RenderSlide[] | null => {
    const snapshot = redoHistory.pop()
    if (!snapshot) return null
    history.push(takeSnapshot())
    restoreSnapshot(snapshot)
    rebuildAllSlides()
    dirty = true
    docRev += 1
    syncHistoryFlags()
    notifyDirty(true)
    notifyDeck()
    notifyHistory()
    return slides
  }

  const agentApply = async (
    batches: any[][],
    dryRun = false,
  ): Promise<{
    ok: boolean
    dryRun?: boolean
    plan?: unknown
    failures?: Array<{ index: number; error: string }>
    applied?: number
    receipt?: any
    error?: string
    slides?: RenderSlide[]
  }> => {
    const nonEmpty = batches.filter((batch) => Array.isArray(batch) && batch.length > 0)
    if (nonEmpty.length === 0) return { ok: false, error: '缺少 commands' }
    await ensureOpened()

    if (dryRun) {
      const before = takeSnapshot()
      const dirtyBefore = dirty
      const failures: Array<{ index: number; error: string }> = []
      const plan: string[] = []
      for (const [batchIndex, batch] of nonEmpty.entries()) {
        const result = runTxn(opened, { ops: batch })
        if (!result.applied) {
          for (const failure of result.failures ?? [])
            failures.push({ index: failure.index, error: `batch ${batchIndex}: ${failure.error}` })
          break
        }
        plan.push(...(result.records ?? []).map((_, i) => `batch ${batchIndex} op ${i}`))
      }
      restoreSnapshot(before)
      dirty = dirtyBefore
      rebuildAllSlides()
      return { ok: failures.length === 0, dryRun: true, plan, ...(failures.length ? { failures } : {}) }
    }

    const before = takeSnapshot()
    const dirtyBefore = dirty
    let applied = 0
    for (const [batchIndex, batch] of nonEmpty.entries()) {
      const result = runTxn(opened, { ops: batch })
      if (!result.applied) {
        restoreSnapshot(before)
        dirty = dirtyBefore
        rebuildAllSlides()
        return {
          ok: false,
          failures: (result.failures ?? []).map((failure) => ({
            index: failure.index,
            error: `batch ${batchIndex}: ${failure.error}`,
          })),
        }
      }
      applied += result.records?.length ?? batch.length
    }
    history.push(before)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    rebuildAllSlides()
    notifyDeck()
    notifyHistory()
    const saved = await save()
    return {
      ok: saved.ok,
      applied,
      ...(saved.receipt ? { receipt: saved.receipt } : {}),
      ...(saved.error ? { error: saved.error } : {}),
      ...(saved.slides ? { slides: saved.slides } : {}),
    }
  }

  const openResult = async (fitWidthPx = FIT_WIDTH) => {
    // 打开只解析一次；壳挂载后由这里（或 ready()）触发，编辑器请求同一宽度时直接复用。
    await ensureOpened()
    // 解析早于 newBlank：pending 初始尺寸要在重建渲染树前生效
    if (applyInitialSize()) rebuildAllSlides()
    if (builtFitWidth !== fitWidthPx) {
      slides = buildSlides(opened, fitWidthPx)
      builtFitWidth = fitWidthPx
    }
    return {
      path: options.ref || options.name,
      slides,
      size: { cx: opened.deck.size.cx, cy: opened.deck.size.cy },
    }
  }

  const api: any = {
    // 生命周期 / 主题 / 语言
    getLanguage: async () => langFromSettings(),
    onLanguageChanged: (handler: (lang: string) => void) =>
      onSettingChange('locale', () => handler(langFromSettings())),
    getTheme: async () => options.theme(),
    onThemeChanged: (handler: (theme: string) => void) =>
      options.onTheme((next) => handler(next)),
    getAutoSaveDefault: async () => ({ on: currentSettings().autoSave.on, updatedAt: 0 }),
    onAutoSaveDefaultChanged: (handler: (value: { on: boolean; updatedAt: number }) => void) =>
      onSettingChange<boolean>('autoSave.on', (on) => handler({ on, updatedAt: 0 })),
    // 编辑器里的 AutoSave pill 改动写回插件设置，设置页与文档打开默认值保持一致。
    setAutoSavePref: (on: boolean) => saveSettings({ autoSave: { on } }),
    onChromePressed: () => () => {},

    // 打开 / 渲染
    consumePendingOpen: (fitWidthPx: number) => openResult(fitWidthPx),
    openPptx: (fitWidthPx: number) => openResult(fitWidthPx),
    openPptxPath: (fitWidthPx: number) => openResult(fitWidthPx),
    newBlank: async (fitWidthPx = FIT_WIDTH, size?: { cx: number; cy: number }) => {
      if (size) initialSize = size
      return openResult(fitWidthPx)
    },
    consumeHeadlessExport: async () => null,
    headlessExportDone: () => {},
    onOpened: (handler: (result: any) => void) => {
      openedHandlers.add(handler)
      return () => openedHandlers.delete(handler)
    },
    getRenderSlides: async () => {
      await ensureOpened()
      return slides
    },
    getSlideSize: async () => {
      await ensureOpened()
      return { cx: opened.deck.size.cx, cy: opened.deck.size.cy }
    },
    getLayouts: async () => {
      await ensureOpened()
      return {
        layouts: listSlideLayouts(opened.archive),
        size: { cx: opened.deck.size.cx, cy: opened.deck.size.cy },
      }
    },
    getRecentFiles: async () => [],
    onRenamed: (handler: (path: string) => void) => {
      renamedHandlers.add(handler)
      return () => renamedHandlers.delete(handler)
    },
    onOpenedDeck: () => () => {},

    // 保存 / 历史
    save,
    saveAs: async () => {
      await ensureOpened()
      if (!options.saveAs) return { ok: false, error: 'command.denied: 宿主未提供另存为' }
      try {
        const bytes = await savePptx(opened)
        const receipt = await options.saveAs(bytes)
        if (!receipt) return { ok: false, error: 'cancelled' }
        commitSaved(opened)
        currentBytes = bytes
        notifyDirty(false)
        return { ok: true, path: receipt.hash, slides }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    isDirty: async () => dirty,
    onHistoryChanged: (handler: (state: { canUndo: boolean; canRedo: boolean }) => void) => {
      historyHandlers.add(handler)
      handler({ canUndo: false, canRedo: false })
      return () => historyHandlers.delete(handler)
    },
    onDeckChanged: (handler: (state: any) => void) => {
      deckHandlers.add(handler)
      return () => deckHandlers.delete(handler)
    },
    onCloseSaveRequest: (handler: () => void) => {
      closeSaveHandlers.add(handler)
      return () => closeSaveHandlers.delete(handler)
    },
    reportCloseSaveResult: () => {},
    undo: async () => {
      await ensureOpened()
      return undoModel() ?? slides
    },
    redo: async () => {
      await ensureOpened()
      return redoModel() ?? slides
    },
    beginHistoryBatch: () => {},
    endHistoryBatch: () => {},
    cancelHistoryBatch: () => {},

    // Notes / comments
    getNotes: async (slideIndex: number) => {
      const slide = opened.deck.slides[slideIndex]
      return slide ? getSlideNotes(opened.archive, slide.path) : ''
    },
    setNotes: async (op: any) => {
      const next = await runDeckEdit([{ op: 'setNotes', target: { slide: op.slideIndex }, text: op.text }])
      return next !== null
    },
    getTransition: async (slideIndex: number) => {
      const slide = opened.deck.slides[slideIndex]
      return slide ? getSlideTransition(slide) : 'none'
    },
    getShowTiming: async (slideIndex: number) => {
      const slide = opened.deck.slides[slideIndex]
      return slide
        ? { advanceMs: getSlideAdvanceTime(slide), narrationIds: [] }
        : { advanceMs: null, narrationIds: [] }
    },
    getHeaderFooter: async (slideIndex: number) => {
      const slide = opened.deck.slides[slideIndex]
      return slide ? readHeaderFooter(slide) : { footer: null, slideNum: false, date: null }
    },
    getAnimations: async () => [],
    getSlideLinks: async (slideIndex: number) =>
      getSlideLinks(opened, slideIndex).map(({ elementId, target }) => ({
        sourceId: elementId,
        target,
      })),
    getRunLinks: async (slideIndex: number) =>
      getRunLinks(opened, slideIndex).map(({ elementId, ...rest }) => ({
        sourceId: elementId,
        ...rest,
      })),
    getLink: async (slideIndex: number, sourceId: string) =>
      getElementLink(opened, slideIndex, sourceId),
    getChartData: async (slideIndex: number, sourceId: string) => chartData(slideIndex, sourceId),
    getChartColorSchemes: async () => CHART_SCHEME_LIST,
    addComment: async () => null,
    deleteComment: async () => null,
    getComments: async () => [],
    getSlideComments: async () => [],
    setThreadResolved: async () => false,

    // 字体 / 媒体
    fontCatalog: async () => [],
    privateFontFaces: async () => [],
    privateFontData: async () => null,
    fontMissing: async () => [],
    fontDownload: async () => ({ ok: false, error: '字体下载不可用' }),
    fontInstallLocal: async () => ({ families: [] }),
    onFontsChanged: () => () => {},
    readLocalImage: async () => null,
    pickPictureFile: async () => null,
    getMediaData: async () => null,
    getModel3dData: async () => null,

    // 剪贴板
    hasSlideClipboard: async () => false,
    copyElements: async () => 0,
    copyElementsImage: async () => false,
    copySlides: async () => false,
    pasteSlide: async () => null,
    repasteSlide: async () => null,
    pasteElements: async () => null,
    duplicateElements: async () => null,

    // 导出 / 打印（页面内暂不支持，交给后续 WorkStudio 命令）
    pickExportDir: async () => 'download',
    exportImages: async (op: any) => {
      const paths: string[] = []
      const format = op.format === 'jpg' ? 'jpg' : 'png'
      const mime = format === 'jpg' ? 'image/jpeg' : 'image/png'
      op.pngsBase64?.forEach((png: string, index: number) => {
        const name = `${op.baseName || 'slide'}-${String(index + 1).padStart(2, '0')}.${format}`
        const anchor = document.createElement('a')
        anchor.href = `data:${mime};base64,${png}`
        anchor.download = name
        anchor.click()
        paths.push(name)
      })
      return { ok: true, paths }
    },

    savePicture: async (op: any) => {
      const name = op.defaultName ? `${op.defaultName}.png` : (op.fileName ?? 'selection.png')
      const anchor = document.createElement('a')
      anchor.href = `data:image/png;base64,${op.pngBase64 ?? op.base64 ?? ''}`
      anchor.download = name
      anchor.click()
      return { ok: true, path: name }
    },
    setShowFullScreen: async (on: boolean) => {
      try {
        // Electron WebContentsView 里 requestFullscreen 的 Promise 可能长期 pending；
        // 不能 await，否则 SlideShowView 的 reveal 永远不执行，表现为全黑。
        if (on && !document.fullscreenElement) {
          void document.documentElement.requestFullscreen?.().catch(() => {})
        } else if (!on && document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {})
        }
      } catch {
        /* ignore */
      }
    },
    openExternal: async () => {},
    onMenuCommand: (handler: (command: string) => void) => {
      menuHandlers.add(handler)
      return () => menuHandlers.delete(handler)
    },

    // 图片 URL 插入
    fetchImage: async () => null,

    // 附件
    pickAttachments: async () => null,
    addAttachmentPaths: async () => ({ accepted: [], rejected: [] }),
    addPastedImage: async () => ({ accepted: [], rejected: [] }),
    readAttachment: async () => ({ ok: false }),
    readAttachmentImage: async () => ({ ok: false }),
    getPathForFile: () => '',
    openSourcePath: async () => {},
    getUserDisplayName: async () => 'WorkStudio',
    onUserDisplayNameChanged: () => () => {},
  }

  // 编辑 API：先用 no-op 兜底；后续替换为页面内 pptx-ops 实现。
  api.addSlide = async (op: any) => {
    await ensureOpened()
    const next = await runDeckEdit([
      {
        op: 'duplicateSlide',
        target: { slide: op.sourceIndex },
        ...(op.clearText ? { clearText: true } : {}),
      },
    ])
    return next ? { ...updateOf(next), index: op.sourceIndex + 1 } : null
  }

  api.addBlankSlide = async (op: any) => {
    await ensureOpened()
    const next = await runDeckEdit([
      { op: 'addBlankSlide', target: { slide: op.sourceIndex } },
      ...(op.before
        ? [{ op: 'moveSlide', target: { slide: op.sourceIndex }, to: op.sourceIndex + 1 }]
        : []),
    ])
    return next
      ? { ...updateOf(next), index: op.before ? op.sourceIndex : op.sourceIndex + 1 }
      : null
  }

  api.addSlideWithLayout = async (op: any) => {
    await ensureOpened()
    const ops: any[] = [
      {
        op: 'addSlideWithLayout',
        target: { slide: op.sourceIndex },
        layoutPath: op.layoutPath,
      },
    ]
    if (op.before) {
      ops.push({ op: 'moveSlide', target: { slide: op.sourceIndex + 1 }, to: op.sourceIndex })
    }
    const next = await runDeckEdit(ops)
    const index = op.before ? op.sourceIndex : op.sourceIndex + 1
    return next ? { ...updateOf(next), index } : null
  }

  api.moveSlide = async (op: any) => {
    const next = await runDeckEdit([
      { op: 'moveSlide', target: { slide: op.fromIndex }, to: op.toIndex },
    ])
    return next ? { ...updateOf(next), sections: getSections(opened) } : null
  }

  api.moveSlides = async (op: any) => {
    const indexes = [...new Set(op.slideIndexes as number[])].sort((a, b) => a - b)
    if (!indexes.length) return null
    const ops: any[] = []
    let insertAt = op.insertAt
    for (const index of indexes) {
      ops.push({ op: 'moveSlide', target: { slide: index }, to: insertAt })
      insertAt += 1
    }
    const next = await runDeckEdit(ops)
    return next ? { ...updateOf(next), sections: getSections(opened) } : null
  }

  api.moveSection = async (op: any) => {
    const next = await runDeckEdit([{ op: 'moveSection', id: op.id, dir: op.dir }])
    return next ? { ...updateOf(next), sections: getSections(opened) } : null
  }

  api.removeSectionSlides = async (op: any) => {
    const total = opened.deck.slides.length
    const sections = getSections(opened)
    let removed: number[] = []
    if (op.id == null) {
      const covered = new Set(sections.flatMap((s) => s.slideIndices))
      const first = sections.length
        ? Math.min(...sections.flatMap((s) => s.slideIndices))
        : total
      removed = Array.from({ length: first }, (_, i) => i).filter((i) => !covered.has(i))
    } else {
      const target = sections.find((s) => s.id === op.id)
      if (!target) return null
      removed = [...target.slideIndices]
    }
    if (!removed.length || removed.length >= total) return null
    const removedSet = new Set(removed)
    const shifted = (i: number) => i - removed.filter((r) => r < i).length
    const rebuilt = sections
      .filter((s) => s.id !== op.id)
      .map((s) => ({
        ...s,
        slideIndices: s.slideIndices
          .filter((i) => !removedSet.has(i))
          .map((i) => shifted(i)),
      }))
      .filter((s) => s.slideIndices.length > 0)
    const ops: any[] = removed
      .sort((a, b) => b - a)
      .map((i) => ({ op: 'deleteSlide', target: { slide: i } }))
    ops.push({ op: 'setSections', sections: rebuilt })
    const next = await runDeckEdit(ops)
    return next ? { ...updateOf(next), sections: getSections(opened) } : null
  }

  api.deleteSlide = async (slideIndex: number) =>
    runDeckEdit([{ op: 'deleteSlide', target: { slide: slideIndex } }])

  api.deleteSlides = async (op: any) => {
    const indexes = [...new Set(op.slideIndexes as number[])].sort((a, b) => b - a)
    if (!indexes.length || indexes.length >= opened.deck.slides.length) return null
    const next = await runDeckEdit(
      indexes.map((i) => ({ op: 'deleteSlide', target: { slide: i } })),
    )
    return next ? updateOf(next) : null
  }

  api.duplicateSlides = async (op: any) => {
    const indexes = [...new Set(op.slideIndexes as number[])].sort((a, b) => a - b)
    if (!indexes.length) return null
    const ops: any[] = []
    let insertAt = Math.max(...indexes) + 1
    for (const index of indexes) {
      ops.push({ op: 'duplicateSlide', target: { slide: index } })
      ops.push({ op: 'moveSlide', target: { slide: insertAt }, to: insertAt })
      insertAt += 1
    }
    // The duplicate lands directly after its source; move it into the copied block.
    const next = await runDeckEdit(ops)
    return next ? { ...updateOf(next), index: Math.max(...indexes) + 1 } : null
  }

  api.reorderSlides = async (op: any) => {
    const next = await runDeckEdit(
      [{ op: 'moveSlide', target: { slide: op.slideIndex }, to: op.toIndex }],
    )
    return next
  }

  api.moveSlidesTo = async (op: any) => {
    const indexes = [...new Set(op.slideIndexes as number[])].sort((a, b) => a - b)
    if (!indexes.length) return null
    const ops: any[] = []
    let insertAt = op.insertAt
    for (const index of indexes) {
      ops.push({ op: 'moveSlide', target: { slide: index }, to: insertAt })
      insertAt += 1
    }
    return runDeckEdit(ops)
  }

  api.setSlidesHidden = async (op: any) => {
    const next = await runDeckEdit(
      op.slideIndexes.map((i: number) => ({
        op: 'setHidden',
        target: { slide: i },
        hidden: op.hidden,
      })),
    )
    return next ? updateOf(next) : null
  }

  api.addElement = async (op: any) => {
    await ensureOpened()
    const baseWidthPx = opened.deck.size.cx / EMU_PER_PX_96
    const scale = (op.fitWidthPx || FIT_WIDTH) / baseWidthPx
    const toEmu = (px: number) => Math.round((px / scale) * EMU_PER_PX_96)
    const paragraphs = op.paragraphs?.length
      ? op.paragraphs
      : op.text
        ? op.text.split('\n').map((line: string) => ({ runs: [{ text: line }] }))
        : undefined
    const beforeIds = new Set(
      (slides[op.slideIndex]?.nodes ?? []).map((node) => node.sourceId),
    )
    const next = await runDeckEdit([
      {
        op: 'addElement',
        target: { slide: op.slideIndex },
        kind: op.kind,
        offset: {
          x: toEmu(op.xPx),
          y: toEmu(op.yPx),
          cx: toEmu(op.wPx),
          cy: toEmu(op.hPx),
        },
        ...(paragraphs ? { paragraphs } : {}),
        ...(op.fillColor ? { fill: op.fillColor } : {}),
        ...(op.stroke
          ? {
              stroke: {
                color: op.stroke.color,
                widthEmu: Math.round(op.stroke.widthPt * EMU_PER_PT),
              },
            }
          : {}),
        ...(op.bodyPr ? { bodyPr: op.bodyPr } : {}),
      },
    ])
    if (!next) return null
    const slide = next[op.slideIndex]
    const sourceId = slide?.nodes.find((node) => !beforeIds.has(node.sourceId))?.sourceId
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.editStroke = async (op: any) => {
    const stroke = op.stroke
      ? {
          color: op.stroke.color,
          widthEmu: Math.round(op.stroke.widthPt * EMU_PER_PT),
          ...(op.stroke.dash ? { dash: op.stroke.dash } : {}),
          ...(op.stroke.cap ? { cap: op.stroke.cap } : {}),
          ...(op.stroke.join ? { join: op.stroke.join } : {}),
          ...(op.stroke.compound ? { compound: op.stroke.compound } : {}),
          ...(op.stroke.gradient
            ? {
                gradient: {
                  stops: op.stroke.gradient.stops,
                  angle: Math.round(op.stroke.gradient.angleDeg * 60000),
                },
              }
            : {}),
        }
      : null
    return runEdit(
      [
        {
          op: 'setStroke',
          target: { slide: op.slideIndex, el: op.sourceId },
          stroke,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )
  }

  api.editFill = async (op: any) => {
    const fill =
      typeof op.fill === 'string'
        ? op.fill
        : {
            stops: op.fill.gradient.stops,
            ...(op.fill.gradient.path
              ? { path: op.fill.gradient.path }
              : { angle: Math.round((op.fill.gradient.angleDeg ?? 0) * 60000) }),
          }
    return runEdit(
      [
        {
          op: 'setFill',
          target: { slide: op.slideIndex, el: op.sourceId },
          fill,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )
  }

  api.flipElements = async (op: any) =>
    runEdit(
      [
        {
          op: 'flipElements',
          target: { slide: op.slideIndex },
          els: op.sourceIds,
          axis: op.axis,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )

  api.reorderElement = async (op: any) =>
    runEdit(
      [{ op: 'reorderElement', target: { slide: op.slideIndex, el: op.sourceId }, dir: op.dir }],
      op.slideIndex,
    )

  api.groupElements = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const slide = await runEdit(
      [{ op: 'groupElements', target: { slide: op.slideIndex }, els: op.sourceIds }],
      op.slideIndex,
    )
    if (!slide) return null
    const groupId = slide.nodes.find((n) => !before.has(n.sourceId))?.sourceId
    return groupId ? { slide, groupId } : null
  }

  api.ungroupElement = async (op: any) =>
    runEdit(
      [{ op: 'ungroupElement', target: { slide: op.slideIndex, el: op.sourceId } }],
      op.slideIndex,
    )

  api.changeShape = async (op: any) =>
    runEdit(
      [
        {
          op: 'setShapeGeometry',
          target: { slide: op.slideIndex, el: op.sourceId },
          prst: op.prst,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )

  api.setShapeAdjust = async (op: any) =>
    runEdit(
      [
        {
          op: 'setShapeAdjust',
          target: { slide: op.slideIndex, el: op.sourceId },
          adjust: op.adjust,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )

  api.setShapeGeometry = async (op: any) => {
    const toEmu = (px: number) => toEmuWith(op.fitWidthPx, px)
    return runEdit(
      [
        {
          op: 'setShapeCustomGeometry',
          target: { slide: op.slideIndex, el: op.sourceId },
          path: {
            w: toEmu(op.pathPx.w),
            h: toEmu(op.pathPx.h),
            cmds: op.pathPx.cmds.map((c: any) => ({
              op: c.op,
              pts: c.pts.map(toEmu),
            })),
          },
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )
  }

  api.setTextAnchor = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTextAnchor',
          target: { slide: op.slideIndex, el: op.sourceId },
          anchor: op.anchor,
        },
      ],
      op.slideIndex,
    )

  api.setTextBodyProps = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTextBodyProps',
          target: { slide: op.slideIndex, el: op.sourceId },
          props: op.props,
        },
      ],
      op.slideIndex,
    )

  api.setEffects = async (op: any) =>
    runEdit(
      [
        {
          op: 'setEffects',
          target: { slide: op.slideIndex, el: op.sourceId },
          effects: op.effects,
        },
      ],
      op.slideIndex,
    )

  api.editTableCell = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableCell',
          target: { slide: op.slideIndex, el: op.sourceId },
          row: op.row,
          col: op.col,
          paragraphs: op.paragraphs,
        },
      ],
      op.slideIndex,
    )

  api.tableMerge = async (op: any) =>
    runEdit(
      [
        {
          op: 'tableMerge',
          target: { slide: op.slideIndex, el: op.sourceId },
          kind: op.kind,
          row: op.row,
          col: op.col,
        },
      ],
      op.slideIndex,
    )

  api.tableStructure = async (op: any) =>
    runEdit(
      [
        {
          op: 'tableStructure',
          target: { slide: op.slideIndex, el: op.sourceId },
          kind: op.kind,
          index: op.index,
          ...(op.before ? { before: true } : {}),
        },
      ],
      op.slideIndex,
    )

  api.setTableRowHeight = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableRowHeight',
          target: { slide: op.slideIndex, el: op.sourceId },
          row: op.row,
          hEmu: toEmuWith(op.fitWidthPx, op.hPx),
        },
      ],
      op.slideIndex,
    )

  api.setTableCellAnchor = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableCellAnchor',
          target: { slide: op.slideIndex, el: op.sourceId },
          row: op.row,
          col: op.col,
          anchor: op.anchor,
        },
      ],
      op.slideIndex,
    )

  api.setTableColWidth = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableColWidth',
          target: { slide: op.slideIndex, el: op.sourceId },
          col: op.col,
          wEmu: toEmuWith(op.fitWidthPx, op.wPx),
        },
      ],
      op.slideIndex,
    )

  api.editBackground = async (op: any) => {
    if (op.kind === 'image') return null
    const common =
      op.kind === 'solid'
        ? { kind: 'solid', color: op.color }
        : op.kind === 'gradient'
          ? {
              kind: 'gradient',
              from: op.from,
              to: op.to,
              ...(op.angleDeg !== undefined ? { angleDeg: op.angleDeg } : {}),
              ...(op.radial ? { radial: true } : {}),
            }
          : op.kind === 'reset'
            ? { kind: 'reset' }
            : { kind: 'graphics', hidden: op.hidden }
    const targets =
      op.slideIndex === -1 ? opened.deck.slides.map((_, i) => i) : [op.slideIndex]
    const next = await runDeckEdit(
      targets.map((i) => ({ op: 'setBackground', target: { slide: i }, ...common })),
    )
    return next ? updateOf(next) : null
  }

  const newSourceId = (
    slideIndex: number,
    before: Set<string>,
    slide?: RenderSlide | null,
    type?: string,
  ) =>
    (slide ?? slides[slideIndex])?.nodes.find(
      (n) => !before.has(n.sourceId) && (!type || n.type === type),
    )?.sourceId

  const pickFile = (accept: string) =>
    new Promise<{ name: string; base64: string; ext: string; bytes: Uint8Array } | null>(
      (resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = accept
        input.onchange = () => {
          const file = input.files?.[0]
          if (!file) return resolve(null)
          const ext = file.name.split('.').pop()?.toLowerCase() || 'bin'
          const reader = new FileReader()
          reader.onload = () => {
            const data = String(reader.result ?? '')
            const base64 = data.slice(data.indexOf(',') + 1)
            const binary = atob(base64)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
            resolve({ name: file.name, base64, ext, bytes })
          }
          reader.onerror = () => resolve(null)
          reader.readAsDataURL(file)
        }
        input.click()
      },
    )

  api.pickPictureFile = () =>
    new Promise<{ base64: string; ext: string } | null>((resolve) => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = 'image/*'
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) return resolve(null)
        const ext = file.name.split('.').pop()?.toLowerCase() || 'png'
        const reader = new FileReader()
        reader.onload = () => {
          const data = String(reader.result ?? '')
          resolve({ base64: data.slice(data.indexOf(',') + 1), ext })
        }
        reader.onerror = () => resolve(null)
        reader.readAsDataURL(file)
      }
      input.click()
    })

  api.insertImage = async (slideIndex: number, fitWidthPx: number) => {
    const picked = await api.pickPictureFile()
    if (!picked) return null
    return api.addImageBytes({
      slideIndex,
      fitWidthPx,
      base64: picked.base64,
      ext: picked.ext,
      xPx: 120,
      yPx: 120,
      wPx: 420,
      hPx: 280,
    })
  }

  api.addTable = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const rowH = op.rowHeightEmu && op.rowHeightEmu > 0 ? Math.round(op.rowHeightEmu) : null
    const slide = await runEdit(
      [
        {
          op: 'addTable',
          target: { slide: op.slideIndex },
          rows: op.rows,
          cols: op.cols,
          offset: {
            x: toEmuWith(op.fitWidthPx, op.xPx),
            y: toEmuWith(op.fitWidthPx, op.yPx),
            cx: toEmuWith(op.fitWidthPx, op.wPx),
            cy: rowH ? rowH * op.rows : toEmuWith(op.fitWidthPx, op.hPx),
          },
          ...(rowH
            ? { rowHeightsEmu: Array.from({ length: op.rows }, () => rowH) }
            : {}),
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide, 'table')
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.addChart = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const slide = await runEdit(
      [
        {
          op: 'addChart',
          target: { slide: op.slideIndex },
          kind: op.kind === 'barH' ? 'bar' : op.kind,
          ...(op.kind === 'barH' ? { barDir: 'bar' } : {}),
          ...(op.title ? { title: op.title } : {}),
          categories: op.categories,
          series: op.series,
          offset: {
            x: toEmuWith(op.fitWidthPx, op.xPx),
            y: toEmuWith(op.fitWidthPx, op.yPx),
            cx: toEmuWith(op.fitWidthPx, op.wPx),
            cy: toEmuWith(op.fitWidthPx, op.hPx),
          },
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide, 'chart')
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.addSmartArt = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const slide = await runEdit(
      [
        {
          op: 'addSmartArt',
          target: { slide: op.slideIndex },
          layout: op.layout,
          items: op.items,
          offset: {
            x: toEmuWith(op.fitWidthPx, op.xPx),
            y: toEmuWith(op.fitWidthPx, op.yPx),
            cx: toEmuWith(op.fitWidthPx, op.wPx),
            cy: toEmuWith(op.fitWidthPx, op.hPx),
          },
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide)
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.addImageBytes = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const bytes = new Uint8Array(Buffer.from(op.base64, 'base64'))
    const slide = await runEdit(
      [
        {
          op: 'addPicture',
          target: { slide: op.slideIndex },
          bytes,
          ext: op.ext,
          offset: {
            x: toEmuWith(op.fitWidthPx, op.xPx ?? 0),
            y: toEmuWith(op.fitWidthPx, op.yPx ?? 0),
            cx: Math.max(1, toEmuWith(op.fitWidthPx, op.wPx ?? 320)),
            cy: Math.max(1, toEmuWith(op.fitWidthPx, op.hPx ?? 180)),
          },
          ...(op.name ? { name: op.name } : {}),
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide, 'picture')
    return slide && sourceId ? { slide, sourceId } : { error: 'unsupported', ext: op.ext }
  }

  api.addInk = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const slide = await runEdit(
      [
        {
          op: 'addPicture',
          target: { slide: op.slideIndex },
          bytes: new Uint8Array(Buffer.from(op.base64, 'base64')),
          ext: 'png',
          offset: {
            x: toEmuWith(op.fitWidthPx, op.xPx),
            y: toEmuWith(op.fitWidthPx, op.yPx),
            cx: Math.max(1, toEmuWith(op.fitWidthPx, op.wPx)),
            cy: Math.max(1, toEmuWith(op.fitWidthPx, op.hPx)),
          },
          name: `aislides-ink ${Date.now().toString(36)}`,
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide)
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.setSlideSize = async (op: any) =>
    runDeckEdit([{ op: 'setSlideSize', cx: op.cx, cy: op.cy }])

  api.setSlideLayout = async (op: any) =>
    runEdit(
      [
        {
          op: 'setSlideLayout',
          target: { slide: op.slideIndex },
          ...(op.layoutPath ? { layoutPath: op.layoutPath } : {}),
        },
      ],
      op.slideIndex,
    )

  api.findReplace = async (op: any) => {
    const result = runPageTxn( {
      ops: [
        {
          op: 'findReplace',
          find: op.find,
          replace: op.replace,
          matchCase: op.matchCase,
          firstOnly: op.firstOnly,
          slideIndex: op.slideIndex,
          elementId: op.elementId,
        },
      ],
    })
    if (!result.applied) return { count: 0, update: null }
    dirty = true
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    const count = (result.records?.[0]?.after as { count?: number } | undefined)?.count ?? 0
    return { count, update: updateOf(slides) }
  }

  api.setLink = async (op: any) =>
    runEdit(
      [
        {
          op: 'setLink',
          target: { slide: op.slideIndex, el: op.sourceId },
          link: op.target,
        },
      ],
      op.slideIndex,
    )

  api.applyHeaderFooter = async (op: any) => {
    const next = await runDeckEdit([
      {
        op: 'applyHeaderFooter',
        settings: {
          footer: op.footer ?? null,
          slideNum: !!op.slideNum,
          date: op.date ?? null,
          ...(op.dateAuto ? { dateAuto: true } : {}),
        },
      },
    ])
    return next
  }

  api.setTransition = async (op: any) => {
    const indexes =
      op.slideIndex === -1
        ? opened.deck.slides.map((_, i) => i)
        : opened.deck.slides[op.slideIndex]
          ? [op.slideIndex]
          : []
    if (!indexes.length) return false
    const next = await runDeckEdit(
      indexes.map((i) => ({ op: 'setTransition', target: { slide: i }, kind: op.kind })),
    )
    return next !== null
  }

  api.setAdvanceTimes = async (op: any) => {
    const targets = op.times.filter((t: any) => opened.deck.slides[t.slideIndex])
    if (!targets.length) return false
    const next = await runDeckEdit(
      targets.map((t: any) => ({ op: 'setAdvanceTime', target: { slide: t.slideIndex }, ms: t.ms })),
    )
    return next !== null
  }

  api.applyTheme = async (op: any) => {
    const next = await runDeckEdit([
      {
        op: 'applyTheme',
        name: op.name,
        colors: op.colors,
        ...(op.majorFont ? { majorFont: op.majorFont } : {}),
        ...(op.minorFont ? { minorFont: op.minorFont } : {}),
      },
    ])
    return next ?? { error: '主题应用失败' }
  }

  api.insertMedia = async (slideIndex: number, kind: 'video' | 'audio', fitWidthPx: number) => {
    const picked = await pickFile(kind === 'video' ? 'video/*' : 'audio/*')
    if (!picked) return null
    return api.addMediaBytes({
      slideIndex,
      kind,
      base64: picked.base64,
      ext: picked.ext,
      name: picked.name,
      fitWidthPx,
    })
  }

  api.addMediaBytes = async (op: any) => {
    const bytes = op.base64
      ? new Uint8Array(Buffer.from(op.base64, 'base64'))
      : op.bytes
    if (!bytes) return null
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const cx = Math.round(opened.deck.size.cx * (op.kind === 'video' ? 0.6 : 0.12))
    const cy = Math.round(opened.deck.size.cy * (op.kind === 'video' ? 0.4 : 0.12))
    const slide = await runEdit(
      [
        {
          op: 'addMedia',
          target: { slide: op.slideIndex },
          kind: op.kind,
          bytes,
          ext: op.ext,
          offset: {
            x: Math.round((opened.deck.size.cx - cx) / 2),
            y: Math.round((opened.deck.size.cy - cy) / 2),
            cx,
            cy,
          },
          ...(op.name ? { name: op.name } : {}),
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide)
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.getMediaData = async (slideIndex: number, sourceId: string) => {
    const slide = opened.deck.slides[slideIndex]
    const el: any = slide?.elements.find((item: any) => item.id === sourceId)
    const media = el?.media
    if (!media?.target) return null
    if (media.external) return { kind: media.kind, dataUrl: media.target }
    const bytes = opened.archive.readBytes(media.target)
    if (!bytes) return null
    const ext = media.target.split('.').pop()?.toLowerCase() ?? ''
    const mime =
      ext === 'mp4' || ext === 'm4v' || ext === 'mov'
        ? 'video/mp4'
        : ext === 'webm'
          ? 'video/webm'
          : ext === 'wav'
            ? 'audio/wav'
            : ext === 'ogg'
              ? 'audio/ogg'
              : media.kind === 'video'
                ? 'video/mp4'
                : 'audio/mpeg'
    return { kind: media.kind, dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` }
  }

  api.pickModel3d = async () => {
    const picked = await pickFile('.glb,model/gltf-binary')
    return picked ? { name: picked.name, bytes: picked.bytes } : null
  }

  api.addModel3d = async (op: any) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const cy = Math.round(opened.deck.size.cy * 0.5)
    const cx = Math.round(cy * op.aspect)
    const slide = await runEdit(
      [
        {
          op: 'addModel3d',
          target: { slide: op.slideIndex },
          bytes: op.bytes,
          ext: 'glb',
          ...(op.posterBase64
            ? { poster: { bytes: new Uint8Array(Buffer.from(op.posterBase64, 'base64')), ext: 'png' } }
            : {}),
          offset: {
            x: Math.round((opened.deck.size.cx - cx) / 2),
            y: Math.round((opened.deck.size.cy - cy) / 2),
            cx,
            cy,
          },
          name: op.name,
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, slide)
    return slide && sourceId ? { slide, sourceId } : null
  }

  api.getModel3dData = async (slideIndex: number, sourceId: string) => {
    const el: any = opened.deck.slides[slideIndex]?.elements.find((item: any) => item.id === sourceId)
    const target = el?.model3d?.target
    const bytes = target ? opened.archive.readBytes(target) : undefined
    return bytes ? new Uint8Array(bytes) : null
  }

  api.setModel3dView = async (op: any) =>
    runEdit(
      [
        {
          op: 'setModel3dView',
          target: { slide: op.slideIndex, el: op.sourceId },
          ...op.rot,
          ...(op.posterBase64 ? { poster: op.posterBase64, posterExt: 'png' } : {}),
        },
      ],
      op.slideIndex,
    )

  api.replacePictureBytes = async (op: any) =>
    runEdit(
      [
        {
          op: 'replacePicture',
          target: { slide: op.slideIndex, el: op.sourceId },
          bytes: new Uint8Array(Buffer.from(op.base64, 'base64')),
          ext: op.ext,
          ...(op.keepSrcRect ? { keepSrcRect: true } : {}),
        },
      ],
      op.slideIndex,
    )

  api.getAnimations = async (slideIndex: number) => {
    const slide: any = opened.deck.slides[slideIndex]
    if (!slide) return []
    const bySpid = new Map<number, any>()
    for (const el of slide.elements) {
      const spid = elementSpid(el)
      if (spid != null && !bySpid.has(spid)) bySpid.set(spid, el)
    }
    return getSlideAnimations(slide)
      .map((a: any) => {
        const el = bySpid.get(a.spid)
        if (!el) return null
        return {
          sourceId: el.id,
          targetName: el.name || el.type || '对象',
          effect: a.effect,
          trigger: a.trigger,
          durationMs: a.durationMs,
          delayMs: a.delayMs,
          ...(a.direction != null ? { direction: a.direction } : {}),
          ...(a.motionPath != null ? { motionPath: a.motionPath } : {}),
          ...(a.paragraph != null ? { paragraph: a.paragraph } : {}),
        }
      })
      .filter(Boolean)
  }

  api.setAnimations = async (op: any) => {
    const next = await runDeckEdit([
      { op: 'setAnimations', target: { slide: op.slideIndex }, items: op.items },
    ])
    return next !== null
  }

  api.getShapeKeys = async (slideIndex: number) => {
    const slide: any = opened.deck.slides[slideIndex]
    return (slide?.elements ?? []).map((el: any) => ({
      sourceId: el.id,
      spid: elementSpid(el),
      name: el.name ?? '',
    }))
  }

  api.getSections = async () => getSections(opened)

  api.setSections = async (sections: any) => {
    const next = await runDeckEdit([{ op: 'setSections', sections }])
    return next ? getSections(opened) : null
  }

  api.addSection = async (op: any) => {
    const next = await runDeckEdit([
      { op: 'addSection', atSlideIndex: op.atSlideIndex, name: op.name },
    ])
    return next ? getSections(opened) : null
  }

  api.renameSection = async (op: any) => {
    const next = await runDeckEdit([{ op: 'renameSection', id: op.id, name: op.name }])
    return next ? getSections(opened) : null
  }

  api.removeSection = async (op: any) => {
    const next = await runDeckEdit([{ op: 'removeSection', id: op.id }])
    return next ? getSections(opened) : null
  }

  const download = (bytes: Uint8Array, name: string, mime: string) => {
    const blob = new Blob([bytes as unknown as BlobPart], { type: mime })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = name
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const rasterizeSvg = (svg: string, width: number, height: number): Promise<Uint8Array> =>
    new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(width))
        canvas.height = Math.max(1, Math.round(height))
        const ctx = canvas.getContext('2d')
        if (!ctx) return reject(new Error('canvas unavailable'))
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
        const data = canvas.toDataURL('image/png').split(',')[1] ?? ''
        const binary = atob(data)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        resolve(bytes)
      }
      image.onerror = () => reject(new Error('SVG rasterize failed'))
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    })

  // Reuse Slides: a second deck parsed in-page, copied into the current model.
  let reuseSource: OpenedPptx | null = null

  api.reusePick = async (fitWidthPx: number) => {
    const picked = await pickFile('.pptx')
    if (!picked) return null
    try {
      const source = await openPptx(picked.bytes)
      if (source.deck.slides.length === 0) return { path: picked.name, slides: [] }
      reuseSource = source
      return { path: picked.name, slides: buildSlides(source, fitWidthPx) }
    } catch {
      return { path: picked.name, slides: [] }
    }
  }
  api.reuseClose = async () => {
    reuseSource = null
  }
  api.reuseInsert = async (op: any) => {
    if (!reuseSource) return null
    const bundles: SlideBundle[] = []
    for (const index of op.slideIndexes ?? []) {
      const bundle = copySlide(reuseSource, Number(index))
      if (!bundle) return null
      bundles.push(bundle)
    }
    if (bundles.length === 0) return null
    const after = Number(op.afterIndex)
    const next = await runDeckEdit(
      bundles.map((bundle, j) => ({
        op: 'pasteSlide',
        afterIndex: after + j,
        mode: op.keepSource ? 'source' : 'theme',
        bundle,
      })),
    )
    if (!next) return null
    return { ...updateOf(next), index: after + 1, count: bundles.length }
  }

  // Actions: sound / hyperlink settings and slideshow projections.
  api.getActions = async (slideIndex: number, sourceId: string, groupId?: string) => {
    await ensureOpened()
    return getElementActions(opened, slideIndex, sourceId, groupId)
  }
  api.setActions = async (op: any) => {
    const rendered = await runEdit([
      {
        op: 'setAction',
        target: { slide: op.slideIndex, el: op.sourceId },
        ...(op.groupId ? { group: op.groupId } : {}),
        ...(op.click !== undefined ? { click: op.click } : {}),
        ...(op.hover !== undefined ? { hover: op.hover } : {}),
      },
    ])
    if (!rendered) return null
    return {
      slide: rendered,
      sourceId: op.sourceId,
      ...(op.groupId ? { groupId: op.groupId } : {}),
    }
  }
  api.getSlideActions = async (slideIndex: number) => {
    await ensureOpened()
    return getSlideActions(opened, slideIndex).map(({ elementId, ...actions }) => ({
      sourceId: elementId,
      ...actions,
    }))
  }
  api.getActionSoundUrl = async (slideIndex: number, rId: string) => {
    await ensureOpened()
    const source = linkedActive?.opened ?? opened
    const bytes = readActionSoundBytes(source, slideIndex, rId)
    return bytes ? `data:audio/wav;base64,${Buffer.from(bytes).toString('base64')}` : null
  }
  api.getTransitionSoundUrl = async (slideIndex: number) => {
    await ensureOpened()
    const source = linkedActive?.opened ?? opened
    const bytes = readSlideTransitionSoundBytes(source, slideIndex)
    return bytes ? `data:audio/wav;base64,${Buffer.from(bytes).toString('base64')}` : null
  }
  api.pickSoundFile = async (title: string) => {
    const picked = await pickFile('.wav,audio/wav')
    return picked ? { name: picked.name, wavBase64: picked.base64 } : null
  }
  const pickedObjects = new Map<string, { name: string; ext: string; bytes: Uint8Array }>()
  const objectSeq = () => `obj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

  api.getAltText = async (op: { slideIndex: number; sourceId: string }) => {
    await ensureOpened()
    const slide = opened.deck.slides[op.slideIndex]
    const el = slide?.elements.find((item: any) => item.id === op.sourceId)
    return el ? elementAltText(el) : ''
  }
  api.setAltText = async (op: { slideIndex: number; sourceId: string; text: string }) => {
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const rendered = await runEdit(
      [
        {
          op: 'setElementAltText',
          target: { slide: op.slideIndex, el: op.sourceId },
          text: op.text,
        },
      ],
      op.slideIndex,
    )
    if (!rendered) return null
    const sourceId =
      rendered.nodes.find((node) => !before.has(node.sourceId))?.sourceId ?? op.sourceId
    return { slide: rendered, sourceId }
  }
  api.pickObjectFile = async () => {
    const picked = await pickFile('')
    if (!picked) return null
    const blocked = new Set(['exe', 'com', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'jse', 'scr', 'msi', 'dll'])
    if (blocked.has(picked.ext)) return { blocked: true as const }
    const token = objectSeq()
    pickedObjects.set(token, {
      name: picked.name,
      ext: isOlePackageExt(picked.ext) ? picked.ext : 'bin',
      bytes: picked.bytes,
    })
    return { token, name: picked.name, ext: picked.ext }
  }
  api.insertObject = async (op: any) => {
    const slideIndex = Number(op.slideIndex)
    const before = new Set((slides[slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    let bytes: Uint8Array
    let ext: string
    if (op.create) {
      ext = String(op.create)
      bytes = await blankOlePackage(ext as any)
    } else {
      const picked = pickedObjects.get(String(op.token ?? ''))
      if (!picked) return null
      pickedObjects.delete(String(op.token))
      bytes = picked.bytes
      ext = picked.ext
    }
    const icon = new Uint8Array(Buffer.from(String(op.iconBase64 ?? ''), 'base64'))
    const deck = opened.deck.size
    const scale = Number(op.fitWidthPx) / (deck.cx / EMU_PER_PX_96)
    const cx = Math.max(1, Math.round((Number(op.wPx) / scale) * EMU_PER_PX_96))
    const cy = Math.max(1, Math.round((Number(op.hPx) / scale) * EMU_PER_PX_96))
    const rendered = await runEdit(
      [
        {
          op: 'addOleObject',
          target: { slide: slideIndex },
          bytes,
          ext,
          icon,
          offset: {
            x: Math.round((deck.cx - cx) / 2),
            y: Math.round((deck.cy - cy) / 2),
            cx,
            cy,
          },
        },
      ],
      slideIndex,
    )
    if (!rendered) return null
    const sourceId =
      rendered.nodes.find((node) => !before.has(node.sourceId))?.sourceId ?? ''
    return { slide: rendered, slideIndex, sourceId, asContent: false }
  }

  api.getProperties = async () => {
    await ensureOpened()
    return { ...readDeckProperties(opened), file: null }
  }
  api.setProperties = async (changes: Record<string, unknown>) => {
    const next = await runDeckEdit([{ op: 'setProperties', ...changes }])
    return next !== null
  }
  api.getReadOnly = async () => {
    await ensureOpened()
    return {
      recommended: readReadOnlyRecommended(opened),
      readOnly: false,
      asked: true,
    }
  }
  api.setReadOnlyRecommended = async (on: boolean) => {
    const next = await runDeckEdit([{ op: 'setReadOnlyRecommended', on: Boolean(on) }])
    return next !== null
  }
  api.setReadOnly = async () => {}
  // 宿主没有外部只读事件通道：订阅返回取消函数（不再抛错）。
  api.onReadOnly = (_handler: (readOnly: boolean) => void) => () => {}
  api.onReadOnlyBlocked = (_handler: () => void) => () => {}
  // 没有原生菜单可勾选状态：接受上报不抛错。
  api.reportCommandState = (_state: unknown) => {}
  // 宿主不提供系统字符查看器窗口；返回 false 让 App 走应用内符号对话框。
  api.showCharacterViewer = async () => false

  api.getShowSetup = async () => {
    await ensureOpened()
    return readShowSetup(opened)
  }
  api.getCustomShows = async () => {
    await ensureOpened()
    return readCustomShows(opened)
  }
  api.handoutSetup = async () => {
    await ensureOpened()
    return readHandoutSetup(opened)
  }
  api.pickActionFile = async (kind: 'file' | 'presentation') =>
    new Promise<{ target: string; name: string } | null>((resolve) => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = kind === 'presentation' ? '.pptx,.pptm,.potx' : ''
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) return resolve(null)
        const raw =
          (window as unknown as { workStudio?: { localPathOf?: (file: File) => string } }).workStudio?.localPathOf?.(
            file,
          ) || file.name
        const target = /^[a-z][a-z0-9+.-]*:/i.test(raw)
          ? raw
          : `file:///${raw.replaceAll('\\', '/').replace(/^\/+/, '')}`
        resolve({ target, name: file.name })
      }
      input.click()
    })

  api.pickExportPdfPath = async (defaultName: string) => defaultName || 'slides.pdf'

  /**
   * 宿主（WorkStudio）可选能力：页面只做能力探测，命令不存在/被拒时返回 null，
   * 调用方回退到页面内实现（打印回退 iframe.print，打印机列表则隐藏设置）。
   */
  const hostCommand = (domain: string, resource: string, action: string, input?: unknown) =>
    callHost((window as any).workStudio, domain, resource, action, input)

  // ── 视频导出：优先直接写用户选的文件（File System Access），否则攒分片后下载 ──
  type VideoWritable = {
    write(data: Uint8Array): Promise<void>
    close(): Promise<void>
  }
  type VideoTarget = {
    name: string
    createWritable(): Promise<VideoWritable>
  }
  const videoFiles = new Map<
    number,
    {
      name: string
      chunks: Array<{ position: number; data: Uint8Array }>
      writable?: VideoWritable
    }
  >()
  let videoFileSeq = 1
  let pendingVideoTarget: VideoTarget | null = null

  const videoPicker = (
    window as unknown as {
      showSaveFilePicker?: (options: {
        suggestedName?: string
        types?: Array<{ description: string; accept: Record<string, string[]> }>
      }) => Promise<VideoTarget>
    }
  ).showSaveFilePicker

  api.pickExportVideoPath = async (defaultName: string) => {
    const name = defaultName || 'slides.mp4'
    if (!videoPicker) {
      pendingVideoTarget = null
      return name
    }
    try {
      pendingVideoTarget = await videoPicker({
        suggestedName: name,
        types: [{ description: 'MP4', accept: { 'video/mp4': ['.mp4'] } }],
      })
      return pendingVideoTarget.name || name
    } catch (error) {
      pendingVideoTarget = null
      if (error instanceof DOMException && error.name === 'AbortError') return null
      return name
    }
  }
  api.videoFileOpen = async (path: string) => {
    const id = videoFileSeq++
    const target = pendingVideoTarget
    pendingVideoTarget = null
    if (target) {
      try {
        const writable = await target.createWritable()
        videoFiles.set(id, { name: videoFileName(path), chunks: [], writable })
        return id
      } catch {
        /* 写不了就退回内存分片 */
      }
    }
    videoFiles.set(id, { name: videoFileName(path), chunks: [] })
    return id
  }
  api.videoFileWrite = async (op: any) => {
    const file = videoFiles.get(op.id)
    if (!file) throw new Error('videoFileWrite: 文件已关闭')
    const bytes = new Uint8Array(op.data)
    if (file.writable) {
      await file.writable.write(bytes)
      return
    }
    file.chunks.push({ position: op.position, data: bytes })
  }
  api.videoFileClose = async (id: number, discard = false) => {
    const file = videoFiles.get(id)
    videoFiles.delete(id)
    if (!file) return
    if (file.writable) {
      try {
        if (!discard) await file.writable.close()
      } catch (error) {
        if (!discard) throw error
      }
      return
    }
    if (discard) return
    const bytes = assembleVideo(file.chunks)
    const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = file.name
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  api.exportPdf = async (op: any) => {
    try {
      const pdf = await PDFDocument.create()
      const pageWidth = Math.max(1, op.widthPx) * 0.75
      const pageHeight = Math.max(1, op.heightPx) * 0.75
      for (const page of op.pages ?? []) {
        const png = 'png' in page
          ? (() => {
              const binary = atob(page.png)
              const bytes = new Uint8Array(binary.length)
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
              return bytes
            })()
          : await rasterizeSvg(page.svg, op.widthPx, op.heightPx)
        const image = await pdf.embedPng(png)
        const target = pdf.addPage([pageWidth, pageHeight])
        target.drawImage(image, { x: 0, y: 0, width: pageWidth, height: pageHeight })
      }
      const bytes = await pdf.save()
      const name = (op.filePath ?? 'slides.pdf').split('/').pop() || 'slides.pdf'
      download(bytes, name, 'application/pdf')
      return { ok: true, path: name }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  api.printSlides = async (op: any) => {
    try {
      const ratio = op.widthPx > 0 && op.heightPx > 0 ? op.widthPx / op.heightPx : 16 / 9
      const html = buildPrintDocumentHtml({
        srcs: (op.pngsBase64 ?? []).map((png: string) => `data:image/png;base64,${png}`),
        ratio,
        layout: op.layout ?? 'full',
        ...(op.notes ? { notes: op.notes } : {}),
        ...(op.orientation ? { orientation: op.orientation } : {}),
        ...(op.order ? { order: op.order } : {}),
        ...(op.frame ? { frame: true } : {}),
      })
      // 宿主提供打印契约时，驱动参数（份数/双面/选机）只可能由宿主生效
      if (op.job) {
        const hostResult = (await hostCommand('shell', 'native', 'print', {
          html,
          job: JSON.stringify(op.job),
        })) as { ok?: boolean; error?: string } | null
        if (hostResult?.ok === true) return { ok: true }
        if (hostResult && hostResult.ok === false && hostResult.error)
          return { ok: false, error: String(hostResult.error) }
      }
      const iframe = document.createElement('iframe')
      iframe.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px'
      document.body.append(iframe)
      const doc = iframe.contentWindow?.document
      if (!doc) return { ok: false, error: 'print unavailable' }
      doc.open()
      doc.write(html)
      doc.close()
      await new Promise((resolve) => setTimeout(resolve, 300))
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => iframe.remove(), 1000)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  api.listPrinters = async () => {
    const list = await hostCommand('shell', 'native', 'listPrinters')
    if (!Array.isArray(list)) throw new Error('宿主未提供打印能力')
    return list
  }
  api.printerOptions = async (queue: string) => {
    const list = await hostCommand('shell', 'native', 'printerOptions', { queue })
    return Array.isArray(list) ? list : []
  }

  api.clipboardProbe = async () => {
    if (elementClipboard) return true
    try {
      return (await navigator.clipboard.readText()).trim().length > 0
    } catch {
      return false
    }
  }

  api.clipboardExternal = async () => {
    try {
      const items = await navigator.clipboard.read()
      for (const item of items) {
        if (item.types.includes('image/png')) {
          const blob = await item.getType('image/png')
          const binary = new Uint8Array(await blob.arrayBuffer())
          return { kind: 'image', base64: Buffer.from(binary).toString('base64'), ext: 'png' }
        }
      }
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          const text = await (await item.getType('text/plain')).text()
          if (text.trim()) return { kind: 'text', text }
        }
      }
    } catch {
      try {
        const text = await navigator.clipboard.readText()
        if (text.trim()) return { kind: 'text', text }
      } catch {
        /* ignore */
      }
    }
    return { kind: 'none' }
  }

  api.copyElements = async (op: any) => {
    const slide: any = opened.deck.slides[op.slideIndex]
    if (!slide) return 0
    const items = (op.sourceIds as string[])
      .map((id) => slide.elements.find((el: any) => el.id === id))
      .filter(Boolean)
      .map((el: any) => copyElementData(opened, slide, el))
    if (items.length) elementClipboard = items
    return items.length
  }

  api.copyElementsImage = async (_token: string, pngBase64: string) => {
    try {
      const blob = await (await fetch(`data:image/png;base64,${pngBase64}`)).blob()
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      return true
    } catch {
      return false
    }
  }

  api.pasteElements = async (op: any) => {
    await ensureOpened()
    if (!elementClipboard?.length) {
      const external = await api.clipboardExternal()
      if (external?.kind === 'image') {
        const added = await api.addImageBytes({
          slideIndex: op.slideIndex,
          fitWidthPx: op.fitWidthPx,
          base64: external.base64,
          ext: external.ext,
          xPx: 120,
          yPx: 120,
          wPx: 420,
          hPx: 280,
        })
        return added?.slide ? { slide: added.slide, sourceIds: [added.sourceId] } : null
      }
      if (external?.kind === 'text') {
        const added = await api.addElement({
          slideIndex: op.slideIndex,
          fitWidthPx: op.fitWidthPx,
          kind: 'textbox',
          xPx: 120,
          yPx: 120,
          wPx: 500,
          hPx: 120,
          text: external.text,
        })
        return added?.slide ? { slide: added.slide, sourceIds: [added.sourceId] } : null
      }
      return null
    }
    const result = runPageTxn( {
      ops: [
        {
          op: 'pasteElements',
          target: { slide: op.slideIndex },
          items: elementClipboard,
          dx: 0,
          dy: 0,
        },
      ],
    })
    if (!result.applied) {
        return null
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    const slide = slides[op.slideIndex]
    return slide
      ? { slide, sourceIds: result.records?.[0]?.created ?? [] }
      : null
  }

  api.duplicateElements = async (op: any) => {
    await ensureOpened()
    const slide: any = opened.deck.slides[op.slideIndex]
    if (!slide) return null
    const items = (op.sourceIds as string[])
      .map((id) => slide.elements.find((el: any) => el.id === id))
      .filter(Boolean)
      .map((el: any) => copyElementData(opened, slide, el))
    if (!items.length) return null
    const result = runPageTxn( {
      ops: [
        {
          op: 'pasteElements',
          target: { slide: op.slideIndex },
          items,
          dx: toEmuWith(op.fitWidthPx, op.dxPx),
          dy: toEmuWith(op.fitWidthPx, op.dyPx),
        },
      ],
    })
    if (!result.applied) {
        return null
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    const next = slides[op.slideIndex]
    return next
      ? { slide: next, sourceIds: result.records?.[0]?.created ?? [] }
      : null
  }

  api.editTransform = async (op: any) => {
    const payload = transformOp(op, op)
    if (op.preview) {
      if (!transformPreview) {
        transformPreview = true
      }
      return applyOps([payload], op.slideIndex)
    }
    if (transformPreview) {
      transformPreview = false
      return applyOps([payload], op.slideIndex)
    }
    return runEdit([payload], op.slideIndex)
  }

  api.editTransformMulti = async (op: any) => {
    const ops = op.items.map((item: any) => transformOp(op, item))
    if (!ops.length) return null
    return runEdit(ops, op.slideIndex)
  }

  api.batchEditTransform = async (op: any) => {
    const ops = op.items.map((item: any) => ({
      op: 'setTransform',
      target: { slide: op.slideIndex, el: item.sourceId },
      box: {
        x: toEmu(item.xPx, op.fitWidthPx),
        y: toEmu(item.yPx, op.fitWidthPx),
        cx: toEmu(item.wPx, op.fitWidthPx),
        cy: toEmu(item.hPx, op.fitWidthPx),
      },
      rotDeg: item.rotationDeg,
    }))
    return runEdit(ops, op.slideIndex)
  }

  api.cancelTransformPreview = async () => {
    transformPreview = false
    return null
  }

  api.deleteElement = async (op: any) =>
    runEdit(
      [{ op: 'deleteElement', target: { slide: op.slideIndex, el: op.sourceId } }],
      op.slideIndex,
    )

  api.deleteElements = async (op: any) => {
    await ensureOpened()
    if (!op.sourceIds.length) return null
    return runEdit(
      op.sourceIds.map((id: string) => ({
        op: 'deleteElement',
        target: { slide: op.slideIndex, el: id },
      })),
      op.slideIndex,
    )
  }

  api.editText = async (op: any) =>
    runEdit(
      [
        {
          op: 'setText',
          target: { slide: op.slideIndex, el: op.sourceId },
          paragraphs: op.paragraphs,
          ...(op.groupId ? { group: op.groupId } : {}),
        },
      ],
      op.slideIndex,
    )

  api.setElementFont = async (op: any) =>
    runEdit(
      op.sourceIds.map((id: string) => ({
        op: 'setFont',
        target: { slide: op.slideIndex, el: id },
        font: {
          fontFamily: op.fontFamily,
          fontSizePt: op.fontSizePt,
          fontSizeStep: op.fontSizeStep,
          strike: op.strike,
          bold: op.bold,
          italic: op.italic,
          underline: op.underline,
          color: op.color,
        },
        ...(op.groupId ? { group: op.groupId } : {}),
      })),
      op.slideIndex,
    )

  api.setElementParagraphFormat = async (op: any) =>
    runEdit(
      op.sourceIds.map((id: string) => ({
        op: 'setParagraphFormat',
        target: { slide: op.slideIndex, el: id },
        format: {
          bullet: op.bullet,
          bulletChar: op.bulletChar,
          level: op.level,
          align: op.align,
          lineSpacing: op.lineSpacing,
          spaceBefore: op.spaceBefore,
          spaceAfter: op.spaceAfter,
          indent: op.indent,
          rtl: op.rtl,
        },
        ...(op.groupId ? { group: op.groupId } : {}),
      })),
      op.slideIndex,
    )

  api.editConnectorEndpoints = async (op: any) =>
    runEdit(
      [
        {
          op: 'setConnectorEndpoints',
          target: { slide: op.slideIndex, el: op.sourceId },
          p1: {
            x: toEmuWith(op.fitWidthPx, op.x1Px),
            y: toEmuWith(op.fitWidthPx, op.y1Px),
          },
          p2: {
            x: toEmuWith(op.fitWidthPx, op.x2Px),
            y: toEmuWith(op.fitWidthPx, op.y2Px),
          },
          ...(op.start !== undefined ? { start: op.start } : {}),
          ...(op.end !== undefined ? { end: op.end } : {}),
        },
      ],
      op.slideIndex,
    )

  api.setPictureAdjust = async (op: any) =>
    runEdit(
      [
        {
          // op 由 shared/ops-picture-adjust 注册（import 即注册）
          op: PICTURE_ADJUST_OP,
          target: { slide: op.slideIndex, el: op.sourceId },
          adjust: op.reset ? { brightness: 0, contrast: 0, recolor: null } : op.adjust,
        },
      ],
      op.slideIndex,
    )

  api.editPictureSrcRect = async (op: any) =>
    runEdit(
      [
        {
          op: 'setPictureSrcRect',
          target: { slide: op.slideIndex, el: op.sourceId },
          srcRect: op.srcRect ?? null,
          ...(op.boxPx
            ? {
                box: {
                  x: toEmuWith(op.fitWidthPx, op.boxPx.x),
                  y: toEmuWith(op.fitWidthPx, op.boxPx.y),
                  cx: toEmuWith(op.fitWidthPx, op.boxPx.w),
                  cy: toEmuWith(op.fitWidthPx, op.boxPx.h),
                },
              }
            : {}),
        },
      ],
      op.slideIndex,
    )

  api.editImageFill = async (op: any) => {
    const source = op.source ?? (await api.pickPictureFile())
    if (!source) return null
    return runEdit(
      op.targets.map((target: any) => ({
        op: 'setImageFill',
        target: { slide: op.slideIndex, el: target.sourceId },
        source: {
          bytes: Uint8Array.from(Buffer.from(source.base64, 'base64')),
          ext: source.ext,
        },
        tile: op.mode === 'tile',
        ...(target.groupId ? { group: target.groupId } : {}),
      })),
      op.slideIndex,
    )
  }

  api.editTableStyle = async (op: any) => {
    const elIndex = elementIndex(op.slideIndex, op.sourceId)
    if (elIndex < 0) return null
    const rendered = await runStructuralEdit(
      [
        {
          op: 'setTableStyle',
          target: { slide: op.slideIndex, el: op.sourceId },
          ...(op.styleName != null ? { styleName: op.styleName } : {}),
          ...(op.firstRow != null ? { firstRow: op.firstRow } : {}),
          ...(op.bandRow != null ? { bandRow: op.bandRow } : {}),
          ...(op.rtl != null ? { rtl: op.rtl } : {}),
          ...(op.shadingColor != null ? { shadingColor: op.shadingColor } : {}),
          ...(op.borderColor != null ? { borderColor: op.borderColor } : {}),
          ...(op.borderWidthPt != null ? { borderWidthPt: op.borderWidthPt } : {}),
          ...(op.borderPreset != null ? { borderPreset: op.borderPreset } : {}),
          ...(op.cells != null ? { cells: op.cells } : {}),
        },
      ],
      op.slideIndex,
    )
    if (!rendered) return null
    const sourceId = opened.deck.slides[op.slideIndex]?.elements[elIndex]?.id ?? null
    return { slide: rendered, sourceId }
  }

  api.editChart = async (op: any) => {
    const elIndex = elementIndex(op.slideIndex, op.sourceId)
    if (elIndex < 0) return null
    const patch: any = {}
    for (const key of [
      'kind',
      'categories',
      'series',
      'title',
      'legendPos',
      'dataLabels',
      'gridlines',
      'catAxisTitle',
      'valAxisTitle',
      'gapWidthPct',
      'switchRowCol',
      'pointColors',
    ]) {
      if (op[key] !== undefined) patch[key] = op[key]
    }
    if (patch.kind === 'barH') {
      patch.kind = 'bar'
      patch.barDir = 'bar'
    }
    if (op.colorScheme !== undefined) {
      const colors = chartSchemeColors(op.colorScheme)
      if (colors) patch.colorScheme = colors
    }
    const rendered = await runStructuralEdit(
      [{ op: 'setChart', target: { slide: op.slideIndex, el: op.sourceId }, patch }],
      op.slideIndex,
    )
    if (!rendered) return null
    const sourceId = opened.deck.slides[op.slideIndex]?.elements[elIndex]?.id ?? null
    return { slide: rendered, sourceId }
  }

  const emitAudienceNav = (action: 'next' | 'prev' | 'exit'): void => {
    for (const handler of audienceNavHandlers) handler(action)
  }

  const drawPipInk = (): void => {
    const doc = pipWindow?.document
    if (!doc) return
    const canvas = doc.getElementById('audience-ink') as HTMLCanvasElement | null
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const stroke of pipStrokes) {
      if (stroke.points.length < 2) continue
      ctx.strokeStyle = stroke.color
      ctx.lineWidth = 4
      ctx.beginPath()
      stroke.points.forEach((point, index) => {
        const x = point.x * w
        const y = point.y * h
        if (index === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      })
      ctx.stroke()
    }
    if (pipLaser && pipLaser.x >= 0) {
      ctx.fillStyle = '#e53935'
      ctx.beginPath()
      ctx.arc(pipLaser.x * w, pipLaser.y * h, 9, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  const renderPip = (): void => {
    const doc = pipWindow?.document
    if (!doc) return
    const img = doc.getElementById('audience-slide') as HTMLImageElement | null
    if (!img) return
    doc.body.style.background = pipState?.white ? '#fff' : '#000'
    if (pipState?.black || pipState?.white) {
      img.style.visibility = 'hidden'
    } else {
      img.style.visibility = 'visible'
      const png = pipDeck[pipState?.idx ?? 0]
      if (png) img.src = `data:image/png;base64,${png}`
    }
    drawPipInk()
  }

  api.presenterStart = async () => {
    await ensureOpened()
    if (pipWindow) return { audience: true }
    const pip = (window as any).documentPictureInPicture
    if (!pip?.requestWindow) return { audience: false }
    try {
      const win = await pip.requestWindow({
        width: Math.min(1280, window.screen.availWidth),
        height: Math.min(720, window.screen.availHeight),
      })
      pipWindow = win
      const doc = win.document
      doc.title = '观众视图'
      doc.body.style.cssText = 'margin:0;overflow:hidden;background:#000;display:flex;align-items:center;justify-content:center;'
      const img = doc.createElement('img')
      img.id = 'audience-slide'
      img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;'
      const canvas = doc.createElement('canvas')
      canvas.id = 'audience-ink'
      canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;'
      doc.body.append(img, canvas)
      const resize = (): void => {
        canvas.width = win.innerWidth
        canvas.height = win.innerHeight
        drawPipInk()
      }
      resize()
      win.addEventListener('resize', resize)
      win.addEventListener('pagehide', () => {
        pipWindow = null
        pipDeck = []
        pipState = null
        pipStrokes = []
        pipLaser = null
      })
      doc.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
          event.preventDefault()
          emitAudienceNav('next')
        } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
          event.preventDefault()
          emitAudienceNav('prev')
        } else if (event.key === 'Escape') {
          event.preventDefault()
          emitAudienceNav('exit')
        }
      })
      doc.addEventListener('click', (event: MouseEvent) => {
        if ((event.target as HTMLElement | null)?.id === 'audience-slide') emitAudienceNav('next')
      })
      renderPip()
      return { audience: true }
    } catch {
      pipWindow = null
      return { audience: false }
    }
  }

  api.presenterDeck = (pngs: string[]) => {
    pipDeck = pngs
    renderPip()
  }

  api.presenterEnd = async () => {
    try {
      pipWindow?.close()
    } catch {
      /* already closed */
    }
    pipWindow = null
    pipDeck = []
    pipState = null
    pipStrokes = []
    pipLaser = null
  }

  api.presenterSync = (state: any) => {
    pipState = state
    renderPip()
  }

  api.presenterInk = (event: any) => {
    if (event.type === 'clear') {
      pipStrokes = []
      pipLaser = null
    } else if (event.type === 'stroke-start') {
      pipStrokes.push({ color: event.color ?? '#e53935', points: [{ x: event.x, y: event.y }] })
      pipLaser = null
    } else if (event.type === 'stroke-move') {
      pipStrokes.at(-1)?.points.push({ x: event.x, y: event.y })
    } else if (event.type === 'laser') {
      pipLaser = event.x < 0 ? null : { x: event.x, y: event.y }
    }
    drawPipInk()
  }

  api.presenterSwap = async () => {
    if (!pipWindow) return false
    try {
      const screens = await (window as any).getScreenDetails?.()
      if (!screens?.screens?.length) return false
      const current = pipWindow.screen
      const other = screens.screens.find((screen: any) => screen !== current)
      if (!other) return false
      pipWindow.moveTo(other.availLeft, other.availTop)
      pipWindow.resizeTo(other.availWidth, other.availHeight)
      return true
    } catch {
      return false
    }
  }

  api.audienceNav = () => {}
  api.audienceReady = async () => pipState
  api.onShowSync = () => () => {}
  api.onShowInk = () => () => {}
  api.onAudienceNav = (handler: (action: 'next' | 'prev' | 'exit') => void) => {
    audienceNavHandlers.add(handler)
    return () => audienceNavHandlers.delete(handler)
  }
  api.localGeneratePage = async () => null
  api.landGeneratedPages = async () => null

  const renderMasterPart = (slide: any, size = masterPage?.size ?? opened.deck.size): RenderSlide =>
    buildRenderSlide(slide, size, {
      fitWidthPx: masterFitWidth,
      media: (ref: string) => {
        const path = ref.replace(/^\/+/, '')
        const file = opened.archive.readBytes(path)
        if (!file) return undefined
        return `data:${mimeOf(path)};base64,${Buffer.from(file).toString('base64')}`
      },
    })

  const runMasterEdit = async (ops: any[]): Promise<RenderSlide | null> => {
    if (!masterPath) return null
    if (!masterSlide) masterSlide = masterParsed.get(masterPath) ?? parseMasterPart(opened.archive, masterPath)
    if (!masterSlide) return null
    const result = runPageTxn( { ops, parts: new Map([[masterPath, masterSlide]]) })
    if (!result.applied) {
      console.warn('[pptx] master transaction rejected', JSON.stringify(result.failures))
      return null
    }
    dirty = true
    notifyDirty(true)
    const rendered = renderMasterPart(masterSlide)
    masterItems = masterItems.map((item) =>
      item.partPath === masterPath ? { ...item, slide: rendered } : item,
    )
    return rendered
  }

  api.masterEnter = async (fitWidthPx?: number, view: 'slide' | 'notes' | 'handout' = 'slide') => {
    await ensureOpened()
    masterFitWidth = fitWidthPx || FIT_WIDTH
    masterPage = null
    if (view !== 'slide') {
      // page masters (notes / handout): a deck without one shows PowerPoint's default,
      // its parts are written on entry (not marked dirty, so an untouched view never saves them)
      const archive = opened.archive
      const partPath = ensurePageMaster(archive, view)
      const parsed = partPath ? parseMasterPart(archive, partPath) : null
      if (!partPath || !parsed) return null
      masterPath = partPath
      masterSlide = parsed
      masterParsed.clear()
      masterParsed.set(partPath, parsed)
      masterPage = { kind: view, size: notesPageSize(archive) }
      const rendered = renderMasterPart(parsed)
      masterItems = [{ partPath, kind: 'master', name: '', slide: rendered }]
      return { view, items: masterItems }
    }
    const parts = listMasterParts(opened.archive)
    masterParsed.clear()
    masterItems = parts.flatMap((info) => {
      const parsed = parseMasterPart(opened.archive, info.partPath)
      if (!parsed) return []
      masterParsed.set(info.partPath, parsed)
      return [{ ...info, slide: renderMasterPart(parsed) }]
    })
    const first = masterItems[0]
    masterPath = first?.partPath ?? null
    masterSlide = masterPath ? masterParsed.get(masterPath) : null
    return { view: 'slide', items: masterItems }
  }

  api.masterOpen = async (partPath: string) => {
    await ensureOpened()
    if (masterPage && masterPath === partPath && masterSlide) return renderMasterPart(masterSlide)
    const parsed = parseMasterPart(opened.archive, partPath)
    if (!parsed) return null
    masterPath = partPath
    masterSlide = parsed
    masterParsed.set(partPath, parsed)
    masterPage = null
    return renderMasterPart(parsed)
  }

  api.masterClose = async () => {
    await ensureOpened()
    masterPath = null
    masterSlide = null
    masterItems = []
    masterParsed.clear()
    masterPage = null
    rebuildAllSlides()
    notifyDeck()
    return slides
  }

  api.masterAddElement = async (op: any) => {
    if (!masterPath) return null
    const before = new Set(
      (masterItems.find((item) => item.partPath === masterPath)?.slide.nodes ?? []).map(
        (node: { sourceId: string }) => node.sourceId,
      ),
    )
    const rendered = await runMasterEdit([
      {
        op: 'addElement',
        target: { part: masterPath },
        kind: op.kind,
        offset: {
          x: masterToEmu(op.xPx, op.fitWidthPx),
          y: masterToEmu(op.yPx, op.fitWidthPx),
          cx: masterToEmu(op.wPx, op.fitWidthPx),
          cy: masterToEmu(op.hPx, op.fitWidthPx),
        },
        ...(op.paragraphs?.length ? { paragraphs: op.paragraphs } : {}),
        ...(op.fillColor ? { fill: op.fillColor } : {}),
        ...(op.stroke
          ? { stroke: { color: op.stroke.color, widthEmu: Math.round(op.stroke.widthPt * EMU_PER_PT) } }
          : {}),
        ...(op.bodyPr ? { bodyPr: op.bodyPr } : {}),
      },
    ])
    const sourceId = rendered?.nodes.find((node) => !before.has(node.sourceId))?.sourceId
    return rendered && sourceId ? { slide: rendered, sourceId } : null
  }

  api.masterEditText = async (op: any) =>
    runMasterEdit([
      {
        op: 'setText',
        target: { part: masterPath, el: op.sourceId },
        paragraphs: op.paragraphs,
      },
    ])

  api.masterEditTransform = async (op: any) =>
    runMasterEdit([
      {
        op: 'setTransform',
        target: { part: masterPath, el: op.sourceId },
        box: {
          x: masterToEmu(op.xPx, op.fitWidthPx),
          y: masterToEmu(op.yPx, op.fitWidthPx),
          cx: masterToEmu(op.wPx, op.fitWidthPx),
          cy: masterToEmu(op.hPx, op.fitWidthPx),
        },
        rotDeg: op.rotationDeg,
      },
    ])

  api.masterEditFill = async (op: any) => {
    const fill =
      typeof op.fill === 'string'
        ? op.fill
        : {
            stops: op.fill.gradient.stops,
            ...(op.fill.gradient.path
              ? { path: op.fill.gradient.path }
              : { angle: Math.round((op.fill.gradient.angleDeg ?? 0) * 60000) }),
          }
    return runMasterEdit([
      { op: 'setFill', target: { part: masterPath, el: op.sourceId }, fill },
    ])
  }

  api.masterEditStroke = async (op: any) =>
    runMasterEdit([
      {
        op: 'setStroke',
        target: { part: masterPath, el: op.sourceId },
        stroke: op.stroke
          ? {
              color: op.stroke.color,
              widthEmu: Math.round(op.stroke.widthPt * EMU_PER_PT),
            }
          : null,
      },
    ])

  api.masterDeleteElement = async (op: any) =>
    runMasterEdit([{ op: 'deleteElement', target: { part: masterPath, el: op.sourceId } }])

  api.applyTxn = async (op: any) => {
    await ensureOpened()
    const result = runPageTxn( {
      ops: op.ops,
      ...(op.isolation ? { isolation: op.isolation } : {}),
      ...(op.dryRun ? { dryRun: true } : {}),
    })
    if (op.dryRun) {
      return {
        applied: false,
        dryRun: true,
        ...(result.plan ? { plan: result.plan } : {}),
        ...(result.failures
          ? { failures: result.failures.map((f) => ({ index: f.index, error: f.error })) }
          : {}),
      }
    }
    if (!result.applied) {
      return {
        applied: false,
        ...(result.failures
          ? { failures: result.failures.map((f) => ({ index: f.index, error: f.error })) }
          : {}),
      }
    }
    dirty = true
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    return {
      applied: true,
      records: (result.records ?? []).map((record) => ({
        op: record.op.op,
        ...(record.op.target?.slide !== undefined
          ? { target: `slide:${record.op.target.slide}` }
          : {}),
        ...(record.created ? { created: record.created } : {}),
      })),
      slides,
    }
  }

  api.nativeClipboard = async (kind: 'cut' | 'copy' | 'paste') => {
    try {
      if (kind === 'paste') {
        const text = await navigator.clipboard.readText().catch(() => '')
        if (text) {
          document.execCommand('insertText', false, text)
          return
        }
      }
      document.execCommand(kind)
    } catch {
      /* clipboard permission or unsupported */
    }
  }

  api.microphoneAccess = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach((track) => track.stop())
      return true
    } catch {
      return false
    }
  }

  api.saveRecording = async (op: any) => {
    const ops: any[] = []
    for (const slide of op.slides ?? []) {
      ops.push({
        op: 'addNarration',
        target: { slide: slide.slideIndex },
        bytes: Uint8Array.from(Buffer.from(slide.wavBase64, 'base64')),
        ext: 'wav',
        durationMs: slide.durationMs,
      })
      ops.push({
        op: 'setAdvanceTime',
        target: { slide: slide.slideIndex },
        ms: slide.advanceMs,
      })
    }
    return ops.length > 0 ? runDeckEdit(ops) : null
  }

  api.clearNarration = async (indexes: number[]) =>
    indexes.length > 0
      ? runDeckEdit(
          indexes.map((index) => ({ op: 'clearNarration', target: { slide: index } })),
        )
      : null

  // ─── 剩下的页面侧真实现（pin 兜底桩清零）：只读投影 / 局部写 / 剪贴板 / 大纲导入 ───

  /** 单步事务序列：成功才入 undo，失败回滚到 before；整个序列一个 undo 步。 */
  const runSteps = (
    steps: Array<() => any[] | null>,
    opts: { slideIndex?: number; ops?: any[][] } = {},
  ): RenderSlide | null => {
    const snap = takeSnapshot()
    const applied: any[] = []
    let count = 0
    for (const step of steps) {
      const ops = step()
      if (!ops || ops.length === 0) continue
      const r = runTxn(opened, { ops })
      if (!r.applied) {
        console.warn('[pptx] step rejected', JSON.stringify(r.failures))
        restoreSnapshot(snap)
        rebuildAllSlides()
        return null
      }
      applied.push(...ops)
      count += 1
    }
    if (!count) return null
    history.push(snap)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    options.broadcast?.(applied)
    notifyDirty(true)
    notifyHistory()
    if (opts.slideIndex !== undefined) {
      const rendered = rebuildSlide(opts.slideIndex)
      notifyDeck()
      return rendered
    }
    rebuildAllSlides()
    notifyDeck()
    return null
  }

  const dateTextFn = () => {
    const now = new Date()
    return (type: string, lang: string | undefined) => formatDateField(type, now, lang)
  }

  // 只读投影
  api.getPageHeaderFooter = async () => {
    await ensureOpened()
    return readPageHeaderFooter(opened.archive)
  }
  api.getThemeColors = async () => {
    await ensureOpened()
    return readThemeScheme(opened)
  }
  api.getThemePalette = async (slideIndex: number) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    if (!slide) return null
    try {
      return themePalette(opened.archive, slide)
    } catch {
      return null
    }
  }
  api.getTransitionInfo = async (slideIndex: number, show?: true) => {
    await ensureOpened()
    const source = show && linkedActive ? linkedActive.opened : opened
    const slide = source.deck.slides[slideIndex]
    if (!slide)
      return {
        kind: 'none',
        variant: null,
        durationMs: null,
        advanceOnClick: true,
        advanceMs: null,
      }
    const sound = readSlideTransitionSoundXml(slide.bodySuffix)
    return {
      kind: getSlideTransition(slide),
      ...getSlideTransitionOptions(slide),
      advanceMs: getSlideAdvanceTime(slide),
      ...(sound.kind === 'none'
        ? {}
        : {
            sound:
              sound.kind === 'file'
                ? { kind: 'file', name: sound.name, loop: sound.loop }
                : { kind: 'stop' },
          }),
    }
  }
  api.getNotesEquations = async (slideIndex: number) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    return slide ? getSlideNotesEquations(opened.archive, slide.path) : []
  }
  api.getComments = async (slideIndex: number) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    return slide ? getSlideComments(opened.archive, slide.path) : []
  }
  api.notesPageTexts = async (slideIndexes: number[]) => {
    await ensureOpened()
    const { archive, deck } = opened
    const first = firstSlideNumber(archive)
    const dateText = dateTextFn()
    return slideIndexes.map((i) => {
      const slide = deck.slides[i]
      return slide
        ? notesPageTexts(archive, notesPathForSlide(archive, slide.path), first + i, dateText)
        : []
    })
  }
  api.handoutPageTexts = async (pages: number) => {
    await ensureOpened()
    const { archive } = opened
    const dateText = dateTextFn()
    return {
      page: notesPageSize(archive),
      pages: Array.from({ length: Math.max(0, Math.min(pages, 5000)) }, (_, i) =>
        handoutPageTexts(archive, i + 1, dateText),
      ),
    }
  }
  api.notesPageFrames = async () => {
    await ensureOpened()
    const own = notesPageFrames(opened.archive)
    return { frames: own ?? defaultNotesPageFrames(opened.archive), fromMaster: !!own }
  }
  api.listObjects = async (slideIndex: number) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    if (!slide) return []
    const rowsOf = (list: any[], models: any[]): any[] =>
      [...list].reverse().map((m) => {
        const model = models.find((c) => String(c.nvId ?? '') === m.nvId)
        return {
          sourceId: model?.id ?? `nv:${m.nvId}`,
          nvId: m.nvId,
          kind: model?.type ?? m.kind,
          name: m.name,
          hidden: m.hidden,
          locked: m.locked,
          ...(m.children
            ? {
                children: rowsOf(
                  m.children,
                  model?.type === 'group' ? (model as GroupElement).children : [],
                ),
              }
            : {}),
        }
      })
    const members = (el: SlideElement): any[] | undefined =>
      el.type === 'group'
        ? rowsOf(groupMemberRows((el as GroupElement).anchor.originalXml), (el as GroupElement).children)
        : undefined
    return [...slide.elements].reverse().map((el) => {
      const children = members(el)
      const key = elementDurableId(el)
      return {
        sourceId: el.id,
        kind: el.type,
        ...elementNvProps(el),
        ...(key ? { key } : {}),
        ...(children ? { children } : {}),
      }
    })
  }
  api.listReplaceableFonts = async () => {
    await ensureOpened()
    return listReplaceableFonts(opened, opened.deck.slides.map(patchSlideXml))
  }
  api.pictureEffectSource = async (op: any) => {
    await ensureOpened()
    const slide = opened.deck.slides[op.slideIndex]
    if (!slide) return null
    const el = op.groupId
      ? findGroupMember(slide, op.groupId, op.sourceId)?.chain.at(-1)
      : slide.elements.find((x) => x.id === op.sourceId)
    if (!el || el.type !== 'picture') return null
    const base = pictureEffectBase(el as any)
    const bytes = opened.archive.readBytes(base.path)
    const ext = base.path.split('.').pop()!.toLowerCase()
    if (!bytes || !isSupportedImageExt(ext)) return null
    return {
      base64: Buffer.from(bytes).toString('base64'),
      ext,
      effects: base.burnIn ? null : ((el as any).imgEffects ?? null),
    }
  }
  api.imageThumbs = async (urls: string[]) => {
    const list = Array.isArray(urls) ? urls.slice(0, 8) : []
    return Promise.all(
      list.map(async (url) => {
        try {
          if (!/^https?:/i.test(String(url))) return null
          const resp = await fetch(String(url))
          if (!resp.ok) return null
          const blob = await resp.blob()
          if (blob.size > 16 * 1024 * 1024) return null
          const bmp = await createImageBitmap(blob)
          const scale = Math.min(1, 512 / Math.max(bmp.width, bmp.height))
          const w = Math.max(1, Math.round(bmp.width * scale))
          const h = Math.max(1, Math.round(bmp.height * scale))
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          const cx = canvas.getContext('2d')
          if (!cx) return null
          cx.drawImage(bmp, 0, 0, w, h)
          const data = canvas.toDataURL('image/jpeg', 0.75)
          return { base64: data.slice(data.indexOf(',') + 1), mime: 'image/jpeg' }
        } catch {
          return null
        }
      }),
    )
  }

  api.clipboardContents = async () => {
    const source = slideClipboard ? 'slide' : elementClipboard?.length ? 'elements' : 'external'
    let image = source !== 'external'
    let text = false
    try {
      const items = await navigator.clipboard.read()
      image = image || items.some((i) => i.types.includes('image/png'))
      text = items.some((i) => i.types.includes('text/plain'))
    } catch {
      try {
        text = (await navigator.clipboard.readText()).trim().length > 0
      } catch {
        /* permission denied */
      }
    }
    return { source, image, text }
  }
  api.setSpellLanguages = async (langs: string[] | null) => {
    try {
      if (langs && langs.length) localStorage.setItem('workstudio.pptx.spell-languages', JSON.stringify(langs))
      else localStorage.removeItem('workstudio.pptx.spell-languages')
    } catch {
      /* storage unavailable */
    }
  }

  // 旧 Style Template IPC（deprecated）：历史 localStorage 数据只读兼容、不删除；
  // 新读写走宿主设置 key `styleTemplates`（StyleTemplateV1 数组，保存前做迁移/校验）。
  const STYLE_TPL_KEY = 'workstudio.pptx.style-templates'
  const readLegacyTemplates = (): Record<string, any> => {
    try {
      return JSON.parse(localStorage.getItem(STYLE_TPL_KEY) || '{}')
    } catch {
      return {}
    }
  }
  const safeTemplateName = (name: string) => String(name).replace(/[/\\:*?"<>|]/g, '_').slice(0, 64)
  const readHostTemplatesParsed = () =>
    parseStyleTemplateStore(rawSetting(STYLE_TEMPLATE_SETTINGS_KEY, []))
  api.listStyleTemplates = async () => {
    const parsed = readHostTemplatesParsed()
    const fromHost = parsed.entries
      .filter((entry) => entry.template)
      .map((entry) => ({
        name: entry.template!.id,
        topic: entry.template!.name,
        createdAt: entry.template!.createdAt ?? '',
      }))
    const legacy = Object.entries(readLegacyTemplates())
      .map(([name, value]: [string, any]) => ({
        name,
        topic: value?.topic ?? '',
        createdAt: value?.createdAt ?? '',
      }))
      .filter((item) => !fromHost.some((host) => host.name === item.name))
    return [...fromHost, ...legacy]
  }
  api.saveStyleTemplate = async (name: string, data: any) => {
    const converted = migrateLegacyStyleTemplate({
      name,
      styleSkill: data?.styleSkill,
      topic: data?.topic,
      createdAt: data?.createdAt,
    })
    if (!converted.template || converted.error)
      return { ok: false, error: converted.error ?? '模板内容不是 StyleSpec/StyleOverride JSON，未保存' }
    const upserted = upsertStyleTemplate(rawSetting(STYLE_TEMPLATE_SETTINGS_KEY, []), {
      id: converted.template.id,
      name: String(name).trim() || converted.template.name,
      style: converted.template.style,
      provenance: converted.template.provenance,
    })
    if (upserted.errors.length > 0)
      return { ok: false, error: upserted.errors.map((e) => `${e.path}: ${e.message}`).join('；') }
    try {
      await saveSettingsStrict({ [STYLE_TEMPLATE_SETTINGS_KEY]: upserted.store })
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error) }
    }
    return { ok: true }
  }
  api.loadStyleTemplate = async (name: string) => {
    const parsed = readHostTemplatesParsed()
    const found = findStyleTemplate(parsed, name)
    if (found.template)
      return {
        ok: true,
        styleSkill: JSON.stringify(found.template.style),
        topic: found.template.name,
      }
    // 旧 localStorage 只读兜底（不删除原数据）
    const safe = safeTemplateName(name)
    const raw = readLegacyTemplates()[safe]
    if (!raw) return { ok: false, error: found.error?.message ?? 'missing' }
    if (!raw.styleSkill) return { ok: false, error: 'no style skill' }
    return {
      ok: true,
      styleSkill: raw.styleSkill,
      topic: raw.topic ?? '',
      ...(raw.layout !== undefined && raw.layout !== null ? { layout: raw.layout } : {}),
    }
  }
  // 旧 deck sidecar：仅保留历史读写（P2 不新增 deck sidecar 写入，新持久化走宿主设置）
  api.saveStyleSidecar = async (data: any) => {
    try {
      localStorage.setItem(`workstudio.pptx.sidecar:${options.ref}`, JSON.stringify(data))
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }
  api.loadStyleSidecar = async () => {
    try {
      const raw = JSON.parse(localStorage.getItem(`workstudio.pptx.sidecar:${options.ref}`) || 'null')
      if (!raw || typeof raw.styleSkill !== 'string' || !raw.styleSkill.trim()) return null
      return {
        styleSkill: raw.styleSkill,
        ...(typeof raw.topic === 'string' ? { topic: raw.topic } : {}),
        ...(typeof raw.coreHook === 'string' ? { coreHook: raw.coreHook } : {}),
      }
    } catch {
      return null
    }
  }
  // 参考线与视图设置
  const partGuidesOf = (partPath: string | undefined | null) => {
    const kind = partPath ? guidePartKind(partPath) : null
    const xml = partPath && kind ? opened.archive.readText(partPath) : null
    if (!partPath || !kind || !xml) return []
    return parsePartGuides(xml, kind).map((g: any) => toViewGuide(g, opened.deck.size))
  }
  api.masterGuides = async () => {
    await ensureOpened()
    return masterPath && !masterPage ? partGuidesOf(masterPath) : []
  }
  api.masterSetGuides = async (guides: any[]) => {
    await ensureOpened()
    if (!masterPath || masterPage || !Array.isArray(guides)) return false
    const rendered = await runMasterEdit([
      {
        op: 'setPartGuides',
        part: masterPath,
        guides: guides.map((g) => toDeckGuide(g, opened.deck.size)),
      },
    ])
    if (!rendered) return false
    masterItems = masterItems.map((item) =>
      item.partPath === masterPath ? { ...item, slide: rendered } : item,
    )
    return true
  }
  api.inheritedGuides = async (of: number | string) => {
    await ensureOpened()
    if (typeof of === 'string') {
      if (guidePartKind(of) !== 'layout') return { layout: [], master: [] }
      const open = masterPath === of ? masterSlide : null
      const master = (open ?? parseMasterPart(opened.archive, of))?.masterPath
      return { layout: [], master: partGuidesOf(master) }
    }
    const slide = opened.deck.slides[of]
    return {
      layout: partGuidesOf(slide?.layoutPath),
      master: partGuidesOf(slide?.masterPath),
    }
  }
  api.getViewSettings = async () => {
    await ensureOpened()
    const { cx, cy } = opened.deck.size
    const view = readViewSettings(opened)
    return {
      showGuides: view.showGuides,
      snapToGrid: view.snapToGrid,
      gridSpacing: view.gridSpacing / cx,
      gridSpacingEmu: view.gridSpacing,
      guides: view.guides?.map((g: any) => toViewGuide(g, { cx, cy })) ?? null,
    }
  }
  api.setViewSettings = async (op: any) => {
    await ensureOpened()
    const { cx, cy } = opened.deck.size
    const payload: any = { op: 'setViewSettings' }
    if (typeof op?.snapToGrid === 'boolean') payload.snapToGrid = op.snapToGrid
    if (typeof op?.gridSpacingEmu === 'number') payload.gridSpacing = op.gridSpacingEmu
    if (Array.isArray(op?.guides))
      payload.guides = op.guides.map((g: any) => toDeckGuide(g, { cx, cy }))
    if (payload.snapToGrid === undefined && payload.gridSpacing === undefined && payload.guides === undefined)
      return false
    const result = runPageTxn({ ops: [payload] })
    if (!result.applied) return false
    // 视图设置不入撤销栈（vendor 同语义）
    history.pop()
    syncHistoryFlags()
    notifyHistory()
    notifyDirty(true)
    return true
  }

  // 主版页（notes / handout）与占位符
  api.masterSetHandoutSetup = async (op: any) => {
    await ensureOpened()
    if (!masterPage || !masterPath) return null
    const kind = masterPage.kind
    const result = runPageTxn({ ops: [{ op: 'setHandoutSetup', orientation: op?.orientation }] })
    if (!result.applied) return null
    const parsed = parseMasterPart(opened.archive, masterPath)
    if (!parsed) return null
    masterSlide = parsed
    masterParsed.set(masterPath, parsed)
    masterPage = { kind, size: notesPageSize(opened.archive) }
    const rendered = renderMasterPart(parsed)
    masterItems = [{ partPath: masterPath, kind: 'master', name: '', slide: rendered }]
    notifyDirty(true)
    return rendered
  }
  api.masterSetPlaceholder = async (op: any) => {
    await ensureOpened()
    if (!masterPage || !masterPath) return null
    const result = runPageTxn({
      ops: [
        {
          op: 'setMasterPlaceholder',
          master: masterPage.kind,
          placeholder: op?.placeholder,
          visible: !!op?.visible,
        },
      ],
    })
    if (!result.applied) return null
    const parsed = parseMasterPart(opened.archive, masterPath)
    if (!parsed) return null
    masterSlide = parsed
    masterParsed.set(masterPath, parsed)
    const rendered = renderMasterPart(parsed)
    masterItems = [{ partPath: masterPath, kind: 'master', name: '', slide: rendered }]
    notifyDirty(true)
    return rendered
  }

  // 整份 deck 级设置
  api.setShowSetup = async (setup: any) => {
    await ensureOpened()
    return runDeckEdit([{ op: 'setShowSetup', setup }]) !== null
  }
  api.setCustomShows = async (shows: any[]) => {
    await ensureOpened()
    return runDeckEdit([{ op: 'setCustomShows', shows }]) !== null
  }
  api.applyTransitionToAll = async (slideIndex: number) => {
    await ensureOpened()
    if (!opened.deck.slides[slideIndex] || opened.deck.slides.length < 2) return false
    const ops = opened.deck.slides.flatMap((_, i) =>
      i === slideIndex ? [] : [{ op: 'copyTransition', target: { slide: i }, from: slideIndex }],
    )
    return runDeckEdit(ops) !== null
  }
  api.applyPageHeaderFooter = async (settings: any) => {
    await ensureOpened()
    const result = runPageTxn({ ops: [{ op: 'applyPageHeaderFooter', settings }] })
    if (!result.applied) return false
    notifyDirty(true)
    return true
  }

  // 局部写接口
  const inkPictureOp = (slideIndex: number, fitWidthPx: number, ink: any, seq: number) => ({
    op: 'addPicture',
    target: { slide: slideIndex },
    bytes: new Uint8Array(Buffer.from(ink.base64, 'base64')),
    ext: 'png',
    offset: {
      x: toEmuWith(fitWidthPx, ink.xPx),
      y: toEmuWith(fitWidthPx, ink.yPx),
      cx: Math.max(1, toEmuWith(fitWidthPx, ink.wPx)),
      cy: Math.max(1, toEmuWith(fitWidthPx, ink.hPx)),
    },
    name: `aislides-ink ${Date.now().toString(36)}${seq.toString(36)}`,
    descr: ink.payload,
  })
  const inkStrokeOp = (slideIndex: number, fitWidthPx: number, ink: any) => {
    const scale = fitWidthPx / (opened.deck.size.cx / EMU_PER_PX_96)
    return {
      op: 'addInk',
      target: { slide: slideIndex },
      points: ink.points.map((px: number) => Math.round((px / scale) * EMU_PER_PX_96)),
      color: ink.color,
      tool: ink.tool,
      ...(ink.brush ? { brush: ink.brush } : {}),
      picture: new Uint8Array(Buffer.from(ink.base64, 'base64')),
    }
  }
  const inkPartOp = (
    slideIndex: number,
    fitWidthPx: number,
    ink: any,
    deckSize: { cx: number; cy: number } = opened.deck.size,
  ) => {
    const scale = fitWidthPx / (deckSize.cx / EMU_PER_PX_96)
    return {
      op: 'addInk',
      target: { slide: slideIndex },
      strokes: ink.strokes.map((s: any) => ({
        ...s,
        points: s.points.map((px: number) => Math.round((px / scale) * EMU_PER_PX_96)),
      })),
      picture: new Uint8Array(Buffer.from(ink.base64, 'base64')),
    }
  }
  api.deleteInk = async (targets: any[]) => {
    await ensureOpened()
    const ops = (targets ?? []).flatMap((t: any) =>
      (t.sourceIds ?? []).map((id: string) => ({
        op: 'deleteElement',
        target: { slide: t.slideIndex, el: id },
      })),
    )
    return ops.length ? runDeckEdit(ops) : null
  }
  api.replaceInk = async (op: any) => {
    await ensureOpened()
    if (!opened.deck.slides[op.slideIndex] || !op.remove?.length) return null
    const ops = [
      ...op.remove.map((id: string) => ({
        op: 'deleteElement',
        target: { slide: op.slideIndex, el: id },
      })),
      ...(op.add ?? []).map((ink: any, i: number) => inkPictureOp(op.slideIndex, op.fitWidthPx, ink, i)),
      ...(op.strokes ?? []).map((ink: any) => inkStrokeOp(op.slideIndex, op.fitWidthPx, ink)),
    ]
    return runEdit(ops, op.slideIndex)
  }
  api.addInkToSlides = async (op: any) => {
    await ensureOpened()
    const ops = (op.slides ?? [])
      .filter((s: any) => opened.deck.slides[s.slideIndex] && s.ink?.strokes?.length)
      .map((s: any) => inkPartOp(s.slideIndex, op.fitWidthPx, s.ink))
    return ops.length ? runDeckEdit(ops) : null
  }

  api.editGroupMember = async (op: any) => {
    await ensureOpened()
    const edit = op.edit ?? {}
    const kind =
      typeof edit.name === 'string'
        ? { op: 'setElementName', name: edit.name }
        : typeof edit.hidden === 'boolean'
          ? { op: 'setElementHidden', hidden: edit.hidden }
          : typeof edit.locked === 'boolean'
            ? { op: 'setElementLocked', locked: edit.locked }
            : typeof edit.to === 'number'
              ? { op: 'reorderElement', to: edit.to }
              : null
    const elements = () => opened.deck.slides[op.slideIndex]?.elements ?? []
    const top = elements().find((x) => matchesElementRef(x, op.groupId))
    if (!kind || !top || !Array.isArray(op.members) || !op.members.length) return null
    const group = elementDurableId(top) ?? op.groupId
    const nvIdOf = (el: any, id: string): string | undefined => {
      for (const child of el.children ?? []) {
        const found = child.id === id ? child.nvId : nvIdOf(child, id)
        if (found != null) return String(found)
      }
      return undefined
    }
    const ops = op.members.map((member: string) => ({
      ...kind,
      target: { slide: op.slideIndex, el: nvIdOf(top, member) ?? member },
      group,
    }))
    const rendered = await runEdit(ops, op.slideIndex)
    if (!rendered) return null
    const after = elements().find((x) => matchesElementRef(x, group))
    return after ? { slide: rendered, groupId: after.id } : null
  }

  api.setTableCellMargins = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableCellMargins',
          target: { slide: op.slideIndex, el: op.sourceId },
          cells: op.cells,
          margins: op.margins,
        },
      ],
      op.slideIndex,
    )
  api.setTableCellVert = async (op: any) =>
    runEdit(
      [
        {
          op: 'setTableCellTextDirection',
          target: { slide: op.slideIndex, el: op.sourceId },
          cells: op.cells,
          vert: op.vert,
        },
      ],
      op.slideIndex,
    )

  api.setTextEffects = async (op: any) => {
    await ensureOpened()
    const { shadow, glow, reflection, warp, camera, bevel, extrusion } = op.effects ?? {}
    const font = { shadow, glow, reflection }
    const runs = shadow !== undefined || glow !== undefined || reflection !== undefined
    const props = {
      ...(warp !== undefined ? { warp } : {}),
      ...(camera !== undefined || bevel !== undefined || extrusion !== undefined
        ? {
            text3d: {
              ...(camera !== undefined ? { camera } : {}),
              ...(bevel !== undefined ? { bevel } : {}),
              ...(extrusion !== undefined ? { extrusion } : {}),
            },
          }
        : {}),
    }
    const body = Object.keys(props).length > 0
    const ops = (op.targets ?? []).flatMap((t: any) => {
      const at = {
        target: { slide: op.slideIndex, el: t.sourceId },
        ...(t.groupId ? { group: t.groupId } : {}),
      }
      return [
        ...(runs ? [{ op: 'setFont', ...at, font }] : []),
        ...(body ? [{ op: 'setTextBodyProps', ...at, props }] : []),
      ]
    })
    if (!ops.length) return null
    return runEdit(ops, op.slideIndex)
  }

  /** 整份重解析的事务（主题 / 替换字体）：写完后从 archive 重新解析 deck */
  const runReparseOp = (ops: any[]): RenderSlide[] | null => {
    const plan = runTxn(opened, { ops, dryRun: true })
    if (plan.failures?.length) return null
    const snap = takeSnapshot()
    const result = runTxn(opened, { ops })
    if (!result.applied) {
      restoreSnapshot(snap)
      return null
    }
    history.push(snap)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    options.broadcast?.(ops)
    opened = reparseDeck(opened)
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    return slides
  }
  api.setThemeColors = async (op: any) => {
    await ensureOpened()
    const payload = { op: 'setThemeColors', name: op.name, colors: op.colors }
    return runReparseOp([payload])
  }
  api.replaceFont = async (op: any) => {
    await ensureOpened()
    const payload = { op: 'replaceFont', from: op.from, to: op.to }
    const plan = runTxn(opened, { ops: [payload], dryRun: true })
    if (plan.failures?.length) return { error: plan.failures[0]!.error }
    return runReparseOp([payload]) ?? { error: 'replaceFont failed' }
  }

  api.setTransitionOptions = async (op: any) => {
    await ensureOpened()
    if (!opened.deck.slides[op.slideIndex]) return false
    const target = { slide: op.slideIndex }
    const ops: any[] = []
    if (op.variant !== undefined || op.durationMs !== undefined || op.advanceOnClick !== undefined)
      ops.push({
        op: 'setTransitionOptions',
        target,
        ...(op.variant !== undefined ? { variant: op.variant } : {}),
        ...(op.durationMs !== undefined ? { durationMs: op.durationMs } : {}),
        ...(op.advanceOnClick !== undefined ? { advanceOnClick: op.advanceOnClick } : {}),
      })
    if (op.advanceMs !== undefined)
      ops.push({ op: 'setAdvanceTime', target, ms: op.advanceMs })
    if (!ops.length) return false
    return runDeckEdit(ops) !== null
  }
  api.setTransitionSound = async (op: any) => {
    await ensureOpened()
    if (!opened.deck.slides[op.slideIndex]) return false
    return (
      runDeckEdit([
        {
          op: 'setTransitionSound',
          target: { slide: op.slideIndex },
          ...(op.sound !== undefined ? { sound: op.sound } : { loop: op.loop }),
        },
      ]) !== null
    )
  }

  api.setObjectsHidden = async (op: any) => {
    await ensureOpened()
    const elements = opened.deck.slides[op.slideIndex]?.elements
    if (!elements) return null
    const positions = (op.sourceIds ?? [])
      .map((id: string) => elements.findIndex((el) => el.id === id))
      .filter((at: number) => at >= 0 && elementNvProps(elements[at]!).hidden !== op.hidden)
    if (!positions.length) return null
    return runSteps(
      positions.map((at: number) => () => {
        const el = opened.deck.slides[op.slideIndex]?.elements[at]
        return el
          ? [{ op: 'setElementHidden', target: { slide: op.slideIndex, el: el.id }, hidden: op.hidden }]
          : null
      }),
      { slideIndex: op.slideIndex },
    )
  }
  api.setObjectsLocked = async (op: any) => {
    await ensureOpened()
    const elements = opened.deck.slides[op.slideIndex]?.elements
    if (!elements) return null
    const positions = (op.sourceIds ?? [])
      .map((id: string) => elements.findIndex((el) => el.id === id))
      .filter((at: number) => {
        if (at < 0) return false
        const now = op.aspect
          ? isAspectLockedXml((elements[at] as any).anchor.originalXml)
          : elementNvProps(elements[at]!).locked
        return now !== op.locked
      })
    if (!positions.length) return null
    return runSteps(
      positions.map((at: number) => () => {
        const el = opened.deck.slides[op.slideIndex]?.elements[at]
        return el
          ? [
              {
                op: op.aspect ? 'setElementAspectLock' : 'setElementLocked',
                target: { slide: op.slideIndex, el: el.id },
                locked: op.locked,
              },
            ]
          : null
      }),
      { slideIndex: op.slideIndex },
    )
  }
  const orderOps = (slideIndex: number, from: readonly string[], to: readonly string[]) => {
    const order = [...from]
    const ops: any[] = []
    to.forEach((id, want) => {
      const at = order.indexOf(id)
      for (let i = at; i > want; i--)
        ops.push({ op: 'reorderElement', target: { slide: slideIndex, el: id }, dir: 'backward' })
      order.splice(at, 1)
      order.splice(want, 0, id)
    })
    return ops
  }
  const reorderTo = async (slideIndex: number, to: string[]) => {
    const elements = opened.deck.slides[slideIndex]?.elements
    if (!elements) return null
    const from = elements.map((el) => el.id)
    if (to.length !== from.length || !from.every((id) => to.includes(id))) return null
    const ops = orderOps(slideIndex, from, to)
    if (!ops.length) return null
    return runEdit(ops, slideIndex)
  }
  api.setObjectOrder = async (op: any) => {
    await ensureOpened()
    return reorderTo(op.slideIndex, op.sourceIds)
  }
  api.moveObject = async (op: any) => {
    await ensureOpened()
    const elements = opened.deck.slides[op.slideIndex]?.elements
    if (!elements) return null
    const to = elements.map((el) => el.id).filter((id) => id !== op.sourceId)
    if (to.length === elements.length) return null
    to.splice(Math.max(0, Math.min(to.length, op.toIndex)), 0, op.sourceId)
    return reorderTo(op.slideIndex, to)
  }
  api.renameObject = async (op: any) => {
    await ensureOpened()
    const result = runPageTxn({
      ops: [{ op: 'setElementName', target: { slide: op.slideIndex, el: op.sourceId }, name: op.name }],
    })
    if (!result.applied) return null
    dirty = true
    notifyDirty(true)
    notifyHistory()
    const rendered = rebuildSlide(op.slideIndex)
    notifyDeck()
    const after = (result.records?.[0]?.after as { elementId?: string } | undefined)?.elementId
    return rendered ? { slide: rendered, sourceId: after ?? op.sourceId } : null
  }

  api.distributeTable = async (op: any) => {
    await ensureOpened()
    const slide = opened.deck.slides[op.slideIndex]
    const el: any = slide?.elements.find((x) => matchesElementRef(x, op.sourceId))
    if (!slide || el?.type !== 'table') return null
    const part: number[] = (op.axis === 'rows' ? el.rowHeights : el.colWidths).slice(op.from, op.to + 1)
    if (part.length < 2) return null
    const each = part.reduce((a, b) => a + b, 0) / part.length
    const target = { slide: op.slideIndex, el: op.sourceId }
    const ops = part.map((_size, i) =>
      op.axis === 'rows'
        ? { op: 'setTableRowHeight', target, row: op.from + i, hEmu: each }
        : { op: 'setTableColWidth', target, col: op.from + i, wEmu: each },
    )
    return runEdit(ops, op.slideIndex)
  }
  api.editPictureOpacity = async (op: any) =>
    runEdit(
      [
        {
          op: 'setPictureOpacity',
          target: { slide: op.slideIndex, el: op.sourceId },
          opacity: op.opacity,
        },
      ],
      op.slideIndex,
    )
  api.editPictureSrcRects = async (op: any) => {
    await ensureOpened()
    if (!Array.isArray(op?.items) || op.items.length === 0) return null
    const ops = op.items.flatMap((item: any) => {
      const target = { slide: op.slideIndex, el: item.sourceId }
      const box =
        item.boxPx && op.fitWidthPx
          ? {
              x: toEmuWith(op.fitWidthPx, item.boxPx.x),
              y: toEmuWith(op.fitWidthPx, item.boxPx.y),
              cx: toEmuWith(op.fitWidthPx, item.boxPx.w),
              cy: toEmuWith(op.fitWidthPx, item.boxPx.h),
            }
          : null
      if (!item.groupId)
        return [{ op: 'setPictureSrcRect', target, srcRect: item.srcRect, ...(box ? { box } : {}) }]
      return [
        {
          op: 'setPictureSrcRect',
          target,
          group: item.groupId,
          srcRect: item.srcRect,
          ...(item.frame ? { frame: item.frame } : {}),
        },
      ]
    })
    return runEdit(ops, op.slideIndex)
  }
  api.formatPicture = async (op: any) => {
    await ensureOpened()
    let patch = { ...(op.patch ?? {}) }
    if (op.sizeFromImage && patch.size) {
      const el: any = opened.deck.slides[op.slideIndex]?.elements.find((x) => x.id === op.sourceId)
      if (el?.type === 'picture') {
        const bytes = opened.archive.readBytes(el.mediaRef)
        const natural = bytes ? await imageSizeOf(bytes) : null
        if (natural)
          patch = {
            ...patch,
            size: { cx: patch.size.cx, cy: Math.round((patch.size.cx * natural.height) / natural.width) },
          }
      }
    }
    const targets = op.targets ?? [{ sourceId: op.sourceId }]
    const result = runPageTxn({
      ops: [
        {
          op: 'formatPicture',
          target: { slide: op.slideIndex, el: targets[0]!.sourceId },
          targets: targets.map((t: any) => ({
            el: t.sourceId,
            ...(t.groupId ? { group: t.groupId } : {}),
            ...(t.baked ? { baked: t.baked } : {}),
            ...(t.imageEffects !== undefined ? { imageEffects: t.imageEffects } : {}),
          })),
          patch,
        },
      ],
    })
    if (!result.applied) return null
    dirty = true
    notifyDirty(true)
    notifyHistory()
    const rendered = rebuildSlide(op.slideIndex)
    notifyDeck()
    if (!rendered) return null
    const after = result.records?.[0]?.after as
      | { elementId?: string; targets?: Array<{ elementId?: string; groupId?: string }> }
      | undefined
    return {
      slide: rendered,
      sourceId: after?.elementId ?? op.sourceId,
      targets: (after?.targets ?? []).map((t) => ({
        sourceId: t.elementId,
        ...(t.groupId ? { groupId: t.groupId } : {}),
      })),
    }
  }

  api.mergeShapes = async (op: any) => {
    await ensureOpened()
    return runEdit(
      [{ op: 'mergeShapes', target: { slide: op.slideIndex }, ids: op.ids, mode: op.mode }],
      op.slideIndex,
    )
  }
  api.convertToSmartArt = async (op: any) => {
    await ensureOpened()
    const result = runPageTxn({
      ops: [
        {
          op: 'convertToSmartArt',
          target: { slide: op.slideIndex, el: op.sourceId },
          layout: op.layout,
          ...(realDiagramLayout(op.layout) ? { real: true } : {}),
        },
      ],
    })
    const created = result.records?.[0]?.created?.[0]
    if (!result.applied || !created) return null
    dirty = true
    notifyDirty(true)
    notifyHistory()
    const rendered = rebuildSlide(op.slideIndex)
    notifyDeck()
    return rendered ? { slide: rendered, sourceId: created } : null
  }
  api.smartArtEdit = async (op: any) => {
    await ensureOpened()
    const target = { slide: op.slideIndex, el: op.sourceId }
    const edit = op.edit ?? {}
    const payload =
      edit.kind === 'node'
        ? {
            op: 'editSmartArtNode',
            target,
            action: edit.action,
            node: edit.node,
            ...(edit.id ? { id: edit.id } : {}),
            ...(edit.text !== undefined ? { text: edit.text } : {}),
            ...(edit.keepChildren ? { keepChildren: true } : {}),
          }
        : edit.kind === 'layout'
          ? { op: 'setSmartArtLayout', target, layout: edit.layout }
          : edit.kind === 'colors'
            ? { op: 'setSmartArtColors', target, colors: edit.colors }
            : edit.kind === 'recolorPictures'
              ? { op: 'setSmartArtColors', target, recolorPictures: edit.on }
              : edit.kind === 'style'
                ? { op: 'setSmartArtStyle', target, style: edit.style }
                : edit.kind === 'direction'
                  ? { op: 'setSmartArtDirection', target, rtl: edit.rtl }
                  : edit.kind === 'branch'
                    ? { op: 'setSmartArtBranch', target, node: edit.node, branch: edit.branch }
                    : edit.kind === 'reset'
                      ? { op: 'resetSmartArt', target }
                      : edit.kind === 'picture'
                        ? {
                            op: 'setSmartArtPicture',
                            target,
                            ...(edit.node ? { node: edit.node } : {}),
                            ...(edit.remove
                              ? { remove: true }
                              : {
                                  bytes: new Uint8Array(Buffer.from(edit.base64 ?? '', 'base64')),
                                  ext: edit.ext,
                                }),
                          }
                        : { op: 'convertSmartArt', target, to: edit.to }
    const result = runPageTxn({ ops: [payload] })
    if (!result.applied) return null
    const record = result.records?.[0]
    const after = record?.after as { elementId?: string; node?: number[] } | undefined
    const sourceId = record?.created?.[0] ?? after?.elementId
    if (!sourceId) return null
    dirty = true
    notifyDirty(true)
    notifyHistory()
    const rendered = rebuildSlide(op.slideIndex)
    notifyDeck()
    return rendered
      ? { slide: rendered, sourceId, ...(after?.node ? { node: after.node } : {}) }
      : null
  }
  api.rerouteConnectors = async (op: any) => {
    await ensureOpened()
    const targets = op.targets ?? []
    if (!targets.length) return null
    const ops = targets.map((t: any) => ({
      op: 'rerouteConnectors',
      target: { slide: op.slideIndex, el: t.sourceId },
      ...(t.groupId ? { group: t.groupId } : {}),
    }))
    return runEdit(ops, op.slideIndex)
  }

  api.equationLatex = async (
    slideIndex: number,
    sourceId: string,
    para: number,
    run: number,
    where?: any,
  ) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    if (!slide) return null
    let text: any
    if (where?.cell) {
      const table: any = slide.elements.find((el) => matchesElementRef(el, sourceId))
      if (table?.type === 'table') text = table.rows[where.cell.row]?.[where.cell.col]?.text
    } else if (where?.groupId) {
      const member = findGroupMember(slide, where.groupId, sourceId)?.chain.at(-1)
      text = (member as any)?.text
    } else {
      const el: any =
        slide.elements.find((x) => x.id === sourceId) ??
        slide.elements.find((x) => matchesElementRef(x, sourceId))
      text = el?.text
    }
    const found = text?.paragraphs?.[para]?.runs?.[run]
    return found?.rawXml ? equationLatex(found) : null
  }
  api.insertEquation = async (op: any) => {
    await ensureOpened()
    const before = new Set((slides[op.slideIndex]?.nodes ?? []).map((n) => n.sourceId))
    const rendered = await runEdit(
      [
        {
          op: 'insertEquation',
          target: { slide: op.slideIndex },
          latex: op.latex,
          box: {
            x: toEmuWith(op.fitWidthPx, op.xPx),
            y: toEmuWith(op.fitWidthPx, op.yPx),
            cx: Math.max(1, toEmuWith(op.fitWidthPx, op.wPx)),
            cy: Math.max(1, toEmuWith(op.fitWidthPx, op.hPx)),
          },
        },
      ],
      op.slideIndex,
    )
    const sourceId = newSourceId(op.slideIndex, before, rendered)
    return rendered && sourceId ? { slide: rendered, sourceId } : null
  }

  const fetchImageBytes = async (op: any): Promise<{ bytes: Uint8Array; ext: string } | null> => {
    if (op.base64 != null) {
      const ext = String(op.ext ?? '').toLowerCase()
      if (!isSupportedImageExt(ext)) return null
      return { bytes: new Uint8Array(Buffer.from(op.base64, 'base64')), ext }
    }
    try {
      const resp = await fetch(String(op.url))
      if (!resp.ok) return null
      const bytes = new Uint8Array(await resp.arrayBuffer())
      if (bytes.byteLength > 24 * 1024 * 1024) return null
      const ext = rasterExtOf(bytes)
      if (!ext) return null
      return { bytes, ext }
    } catch {
      return null
    }
  }
  api.insertImageUrl = async (op: any) => {
    await ensureOpened()
    if (!opened.deck.slides[op.slideIndex]) return null
    const img = await fetchImageBytes(op)
    if (!img) return null
    const added = await api.addImageBytes({
      slideIndex: op.slideIndex,
      fitWidthPx: op.fitWidthPx,
      base64: Buffer.from(img.bytes).toString('base64'),
      ext: img.ext,
      xPx: op.xPx,
      yPx: op.yPx,
      wPx: op.wPx,
      hPx: op.hPx,
    })
    if (!added?.sourceId) return null
    const natural = await imageSizeOf(img.bytes)
    if (natural) {
      const crop = coverCropFractions(
        natural.width,
        natural.height,
        toEmuWith(op.fitWidthPx, op.wPx),
        toEmuWith(op.fitWidthPx, op.hPx),
      )
      if (crop)
        await runEdit(
          [
            {
              op: 'setPictureSrcRect',
              target: { slide: op.slideIndex, el: added.sourceId },
              srcRect: crop,
            },
          ],
          op.slideIndex,
        )
    }
    return { slide: slides[op.slideIndex] ?? added.slide, sourceId: added.sourceId }
  }
  api.replacePictureUrl = async (op: any) => {
    await ensureOpened()
    const slide = opened.deck.slides[op.slideIndex]
    if (!slide) return null
    const img = await fetchImageBytes(op)
    if (!img) return null
    const el: any =
      slide.elements.find((x) => x.id === op.sourceId) ??
      slide.elements.find((x) => matchesElementRef(x, String(op.sourceId)))
    const targetId = el?.id ?? String(op.sourceId)
    const rendered = await runEdit(
      [
        {
          op: 'replacePicture',
          target: { slide: op.slideIndex, el: targetId },
          bytes: img.bytes,
          ext: img.ext,
          ...(op.keepSrcRect ? { keepSrcRect: true } : {}),
        },
      ],
      op.slideIndex,
    )
    if (!rendered) return null
    if (!op.keepSrcRect) {
      const pic: any = opened.deck.slides[op.slideIndex]?.elements.find(
        (x) => x.type === 'picture' && matchesElementRef(x, targetId),
      )
      const natural = await imageSizeOf(img.bytes)
      const frame = pic?.transform?.offset
      if (pic && natural && frame) {
        const crop = coverCropFractions(natural.width, natural.height, frame.cx, frame.cy)
        if (crop)
          return runEdit(
            [
              {
                op: 'setPictureSrcRect',
                target: { slide: op.slideIndex, el: pic.id },
                srcRect: crop,
              },
            ],
            op.slideIndex,
          )
      }
    }
    return rendered
  }

  // 大纲导入（选文件 → 解析 → 一页页插入）
  api.importOutline = async (op: any) => {
    await ensureOpened()
    const picked = await pickFile(OUTLINE_EXTENSIONS.map((e) => '.' + e).join(','))
    if (!picked) return null
    const ext = picked.ext.toLowerCase()
    if (!(OUTLINE_EXTENSIONS as readonly string[]).includes(ext)) return { error: 'unreadable' }
    if (picked.bytes.byteLength > 20 * 1024 * 1024) return { error: 'unreadable' }
    let outline: any[]
    try {
      const text =
        ext === 'docx'
          ? docxOutlineText(picked.bytes)
          : new TextDecoder(ext === 'rtf' ? 'latin1' : 'utf-8').decode(picked.bytes)
      outline = parseOutline(text, outlineKindFor(ext)).slice(0, MAX_OUTLINE_SLIDES)
    } catch {
      return { error: 'unreadable' }
    }
    if (outline.length === 0) return { error: 'empty' }
    const beforePaths = opened.deck.slides.map((s) => s.path)
    const first = Math.min(Math.max(Number(op?.afterIndex) || 0, 0), beforePaths.length - 1) + 1
    const snap = takeSnapshot()
    const applied: any[] = []
    const done = insertOutlineSlides(opened, first, outline, (ops) => {
      const r = runTxn(opened, { ops })
      if (r.applied) applied.push(...ops)
      return r.applied
    })
    if (done !== 'ok') {
      restoreSnapshot(snap)
      rebuildAllSlides()
      return { error: 'unreadable' }
    }
    history.push(snap)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    options.broadcast?.(applied)
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    return {
      order: slides.map((s) => s.partPath),
      slides,
      index: first,
      count: outline.length,
    }
  }

  // 幻灯片剪贴板（页内，同一页面会话）
  const performSlidePaste = (op: any, clip = slideClipboard): any => {
    if (!clip) return null
    const picture = op.mode === 'picture'
    if (picture && !clip.pngs) return null
    const ops = clip.bundles.map((bundle, j) => ({
      op: 'pasteSlide',
      afterIndex: picture ? op.afterIndex : op.afterIndex + j,
      mode: op.mode,
      ...(picture ? { png: clip.pngs![j] } : { bundle }),
    }))
    if (!ops.length) return null
    const snap = takeSnapshot()
    const result = runTxn(opened, { ops })
    if (!result.applied) {
      restoreSnapshot(snap)
      return null
    }
    const record = result.records?.[0]
    history.push(snap)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    options.broadcast?.(ops)
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    const created = (result.records ?? []).flatMap((r: any) => r.created ?? [])
    const index = (record?.after as { index?: number } | undefined)?.index ?? 0
    return {
      order: slides.map((s) => s.partPath),
      slides,
      index,
      count: picture ? 0 : clip.bundles.length,
      ...(created.length ? { sourceIds: created } : {}),
    }
  }
  api.hasSlideClipboard = async () => slideClipboard !== null
  api.copySlides = async (op: any) => {
    await ensureOpened()
    if (!op?.slideIndexes?.length) return false
    const bundles: SlideBundle[] = []
    for (const i of op.slideIndexes) {
      const bundle = copySlide(opened, i)
      if (!bundle) return false
      bundles.push(bundle)
    }
    const pngs = op.pngs?.length === bundles.length ? op.pngs : undefined
    slideClipboard = { bundles, ...(pngs ? { pngs } : {}) }
    return true
  }
  api.pasteSlide = async (op: any) => {
    await ensureOpened()
    if (!slideClipboard) return null
    const result = performSlidePaste(op)
    if (result)
      lastSlidePaste = {
        afterIndex: op.afterIndex,
        undoLen: history.length,
        changed: op.mode === 'picture' ? [result.index] : [],
      }
    return result
  }
  api.repasteSlide = async (op: any) => {
    await ensureOpened()
    const rec = lastSlidePaste
    if (!slideClipboard || !rec || history.length !== rec.undoLen) return null
    const undoSnap = history.pop()!
    restoreSnapshot(undoSnap)
    syncHistoryFlags()
    const result = performSlidePaste({
      afterIndex: rec.afterIndex,
      fitWidthPx: op.fitWidthPx,
      mode: op.mode,
    })
    if (!result) {
      history.push(undoSnap)
      syncHistoryFlags()
      rebuildAllSlides()
      notifyDeck()
      return null
    }
    rec.undoLen = history.length
    rec.changed = op.mode === 'picture' ? [result.index] : []
    return result
  }

  // 压缩图片：解码一次 → 同步算方案与重采样（canvas）→ 替换图片 op
  api.compressPictures = async (op: any) => {
    await ensureOpened()
    const decoded = new Map<Uint8Array, { bmp: ImageBitmap; width: number; height: number }>()
    for (const bytes of opened.archive.entries.values() as Iterable<Uint8Array>) {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 32 * 1024 * 1024) continue
      try {
        const bmp = await createImageBitmap(new Blob([bytes as unknown as BlobPart]))
        if (bmp.width > 0 && bmp.height > 0)
          decoded.set(bytes, { bmp, width: bmp.width, height: bmp.height })
        else bmp.close?.()
      } catch {
        /* not an image part */
      }
    }
    const canvasOf = (w: number, h: number) => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, w)
      canvas.height = Math.max(1, h)
      const cx = canvas.getContext('2d', { willReadFrequently: true })
      return cx ? { canvas, cx } : null
    }
    const codec = {
      size: (bytes: Uint8Array) => {
        const d = decoded.get(bytes)
        return d ? { width: d.width, height: d.height } : null
      },
      dpi: (bytes: Uint8Array) => imageDpiFromBytes(bytes),
      opaque: (bytes: Uint8Array) => {
        const d = decoded.get(bytes)
        if (!d) return false
        const c = canvasOf(d.width, d.height)
        if (!c) return false
        try {
          c.cx.drawImage(d.bmp, 0, 0)
          const data = c.cx.getImageData(0, 0, d.width, d.height).data
          for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
          return data.length > 0
        } catch {
          return false
        }
      },
      render: (bytes: Uint8Array, plan: any, quality: number | null) => {
        const d = decoded.get(bytes)
        if (!d) throw new Error('undecodable image')
        const c = canvasOf(plan.size.width, plan.size.height)
        if (!c) throw new Error('no 2d canvas')
        const sx = plan.crop?.x ?? 0
        const sy = plan.crop?.y ?? 0
        const sw = plan.crop?.width ?? d.width
        const sh = plan.crop?.height ?? d.height
        c.cx.drawImage(d.bmp, sx, sy, sw, sh, 0, 0, c.canvas.width, c.canvas.height)
        const url = c.canvas.toDataURL(
          quality === null ? 'image/png' : 'image/jpeg',
          quality === null ? undefined : quality / 100,
        )
        const bin = atob(url.slice(url.indexOf(',') + 1))
        const out = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
      },
    }
    const { ops, before, after } = compressOps(
      opened.deck.slides as any,
      (path) => opened.archive.readBytes(path),
      {
        slideIndex: op.slideIndex,
        ...(op.sourceIds ? { sourceIds: op.sourceIds } : {}),
        ppi: op.ppi,
        deleteCropped: op.deleteCropped,
        ...(op.original !== undefined ? { original: op.original } : {}),
        pageSize: opened.deck.size,
      } as any,
      codec as any,
    )
    if (!ops.length) return { changed: 0, savedBytes: 0, slides: null }
    const snap = takeSnapshot()
    const result = runTxn(opened, { ops })
    if (!result.applied) {
      restoreSnapshot(snap)
      return null
    }
    history.push(snap)
    trimHistory()
    redoHistory.length = 0
    dirty = true
    docRev += 1
    syncHistoryFlags()
    options.broadcast?.(ops)
    notifyDirty(true)
    notifyHistory()
    rebuildAllSlides()
    notifyDeck()
    return { changed: ops.length, savedBytes: Math.max(0, before - after), slides }
  }

  // 外部打开（嵌入对象 / 动作链接）：能用宿主就用宿主，否则用浏览器降级
  api.openExternal = async (url: string) => {
    const handled = await hostCommand('shell', 'native', 'openExternal', { url })
    if (handled === null) window.open(url, '_blank', 'noopener')
  }
  api.openActionFile = async (target: string) => {
    const url = String(target ?? '')
    if (/^(https?|mailto|tel):/i.test(url)) {
      await api.openExternal(url)
      return true
    }
    return false
  }
  api.openObject = async (slideIndex: number, sourceId: string) => {
    await ensureOpened()
    const slide = opened.deck.slides[slideIndex]
    const found = slide ? findOleObject(slide, sourceId) : null
    const pkg = slide && found ? readOlePackage(opened, slide, found.el) : null
    if (!pkg) return false
    try {
      const blob = new Blob([pkg.bytes as unknown as BlobPart])
      const url = URL.createObjectURL(blob)
      window.open(url, '_blank', 'noopener')
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      return true
    } catch {
      return false
    }
  }

  // 连接放映（第二份演示文稿）：页面内读入并交给放映器
  const linkedDeckSlide = (linked: OpenedPptx, link: any): number => {
    const ids = [
      ...(linked.archive.readText('ppt/presentation.xml') ?? '').matchAll(
        /<p:sldId\b[^>]*\bid="(\d+)"/g,
      ),
    ].map((m) => Number(m[1]))
    const count = linked.deck.slides.length
    const byId = link?.slideId && ids.length === count ? ids.indexOf(Number(link.slideId)) : -1
    if (byId >= 0) return byId
    return link?.slide && link.slide >= 1 && link.slide <= count ? link.slide - 1 : 0
  }
  api.openLinkedDeck = async (link: any) => {
    await ensureOpened()
    let bytes: Uint8Array | null = null
    let path = String(link?.target ?? '')
    if (/^https?:/i.test(path)) {
      try {
        const r = await fetch(path)
        if (r.ok) bytes = new Uint8Array(await r.arrayBuffer())
      } catch {
        bytes = null
      }
    }
    if (!bytes) {
      const picked = await pickFile('.pptx,.pptm,.potx')
      if (!picked) return null
      bytes = picked.bytes
      path = picked.name
    }
    try {
      const linkedOpened = await openPptx(bytes)
      const rendered = buildSlides(linkedOpened, FIT_WIDTH)
      linkedPending = { opened: linkedOpened, path, fitWidthPx: FIT_WIDTH, slides: rendered }
      return {
        slides: rendered,
        startAt: linkedDeckSlide(linkedOpened, link),
        customShows: readCustomShows(linkedOpened),
        canKeepInk: true,
        notes: linkedOpened.deck.slides.map((s) => ({
          text: getSlideNotes(linkedOpened.archive, s.path),
          equations: getSlideNotesEquations(linkedOpened.archive, s.path),
        })),
      }
    } catch {
      return null
    }
  }
  api.activateLinkedDeck = async () => {
    if (!linkedPending) return false
    linkedActive = linkedPending
    linkedPending = null
    return true
  }
  api.closeLinkedDeck = async (pendingOnly?: boolean) => {
    linkedPending = null
    if (!pendingOnly) linkedActive = null
  }
  api.getLinkedDeckSlides = async () => linkedActive?.slides ?? null
  api.keepLinkedDeckInk = async (op: any) => {
    const linked = linkedActive
    if (!linked) return 'discarded'
    const ops = (op.slides ?? [])
      .filter((s: any) => linked.opened.deck.slides[s.slideIndex] && s.ink?.strokes?.length)
      .map((s: any) => inkPartOp(s.slideIndex, op.fitWidthPx, s.ink, linked.opened.deck.size))
    if (!ops.length) return 'discarded'
    const result = runTxn(linked.opened, { ops })
    if (!result.applied) return 'cancel'
    linked.slides = buildSlides(linked.opened, linked.fitWidthPx)
    return 'kept'
  }

  // ─── pin f444c55a 的 slidesApi 面（见 docs/genoffice-optimization-plan.md §4.3.1）───
  // 上游 HEAD 的 renderer 会调用这些成员。分三类：有 op 的真实现 / 只读投影返回空 /
  // 需要宿主能力或本插件不做的抛带原因的拒绝。
  /** 幻灯片/元素级 op：与其它编辑共享 runEdit 的事务与 undo */
  const opCall = (opName: string) => async (params: any) => {
    const { slideIndex, sourceId, ...rest } = params ?? {}
    const op: any = { op: opName, ...rest }
    if (slideIndex !== undefined) {
      op.target = { slide: slideIndex, ...(sourceId !== undefined ? { el: sourceId } : {}) }
    }
    return slideIndex !== undefined ? runEdit([op], slideIndex) : runDeckEdit([op])
  }

  /** 整份 deck 级 op（主题/页面设置/查找替换…）：不挂 target */
  const deckOp = (opName: string) => async (params: any) => runDeckEdit([{ op: opName, ...(params ?? {}) }])

  /**
   * 桩表：只补 `api` 上空着的成员。上游 HEAD 的 renderer 会调用它们，分三类：能对到 op 的
   * 真实现 / 只读投影返回空 / 需要宿主能力或本插件不做的抛带原因的拒绝。
   * 写进 `stubs` 而不是 `api`：块前的真实实现（打开 / 保存 / 撤销 / 事件订阅 / `getTheme` /
   * `getLayouts` / `isDirty` …）优先级更高，桩不许覆盖 —— 否则 `newBlank` / `openPptx` /
   * `consumePendingOpen` / `save` / `undo` 会变成拒绝桩，页面卡在「正在打开…」（块尾 fill 见）。
   */
  const stubs: Record<string, unknown> = {}

  stubs.activateLinkedDeck = async () => {
    throw new Error('activateLinkedDeck：连接放映需要宿主打开第二个文件（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.addComment = opCall('addComment')
  stubs.addInkToSlides = opCall('addInk')
  stubs.aiGskLogin = async () => {
    throw new Error('aiGskLogin：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.aiGskStatus = async () => {
    throw new Error('aiGskStatus：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.aiSnapshotRestore = async () => {
    throw new Error('aiSnapshotRestore：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.aiStream = async () => {
    throw new Error('aiStream：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.aiStreamCancel = async () => {
    throw new Error('aiStreamCancel：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.analyzeMedia = async () => {
    throw new Error('analyzeMedia：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.applyEditScript = deckOp('applyEditScript')
  stubs.applyPageHeaderFooter = deckOp('applyPageHeaderFooter')
  stubs.applyTransitionToAll = async (params: any) => {
    const slides = opened?.deck.slides ?? []
    if (slides.length === 0) return null
    return runDeckEdit(
      slides.map((_, index) => ({
        op: 'setTransition',
        target: { slide: index },
        ...(params ?? {}),
      })),
    )
  }
  stubs.beginHistoryBatch = async () => {
    throw new Error('beginHistoryBatch：批量历史还没接（等 undo/redo 代理）（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.clipboardContents = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.closeLinkedDeck = async () => {
    throw new Error('closeLinkedDeck：连接放映需要宿主打开第二个文件（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.compressPictures = deckOp('compressPictures')
  stubs.consumeHeadlessExport = async () => {
    throw new Error('consumeHeadlessExport：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.consumePendingOpen = async () => {
    throw new Error('consumePendingOpen：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.convertToSmartArt = opCall('convertToSmartArt')
  stubs.copySlides = async () => {
    throw new Error('copySlides：跨文件复制需要宿主剪贴板通道（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.deleteComment = opCall('deleteComment')
  stubs.deleteInk = async () => {
    throw new Error('deleteInk：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.distributeTable = opCall('tableStructure')
  stubs.editGroupMember = async () => {
    throw new Error('editGroupMember：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.editPictureOpacity = opCall('setPictureOpacity')
  stubs.editPictureSrcRects = opCall('setPictureSrcRect')
  stubs.endHistoryBatch = async () => {
    throw new Error('endHistoryBatch：批量历史还没接（等 undo/redo 代理）（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.equationLatex = opCall('insertEquation')
  stubs.exportImages = async () => {
    throw new Error('exportImages：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.fontCatalog = async () => {
    throw new Error('fontCatalog：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.fontDownload = async () => {
    throw new Error('fontDownload：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.fontInstallLocal = async () => {
    throw new Error('fontInstallLocal：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.formatPicture = opCall('formatPicture')
  stubs.generateImage = async () => {
    throw new Error('generateImage：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.getActionSoundUrl = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getActions = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getAiSettings = async () => {
    throw new Error('getAiSettings：本插件不做 AI 入口')
  }
  stubs.getAltText = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getChartColorSchemes = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getChartData = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getComments = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getCustomShows = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getHeaderFooter = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getLanguage = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getLayouts = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getLink = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getLinkedDeckSlides = async () => {
    throw new Error('getLinkedDeckSlides：连接放映需要宿主打开第二个文件（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.getNotes = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getNotesEquations = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getPageHeaderFooter = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getProperties = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getReadOnly = async () => false // 只读投影：页面桥暂未提供，返回空
  stubs.getRecentFiles = async () => {
    throw new Error('getRecentFiles：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.getRenderSlides = async () =>
    (window as any).__pptxProUi?.getRenderSlides?.() ?? null // 只读投影：渲染层给就返回
  stubs.getRunLinks = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getShowSetup = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getShowTiming = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getSlideActions = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getSlideLinks = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.getSlideSize = async () => (opened ? deckSummary(opened).size : null)
  stubs.getTheme = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getThemeColors = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getThemePalette = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getTransition = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getTransitionInfo = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.getTransitionSoundUrl = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.handoutPageTexts = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.handoutSetup = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.hasSlideClipboard = async () => false // 只读投影：页面桥暂未提供，返回空
  stubs.headlessExportDone = async () => {
    throw new Error('headlessExportDone：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.imageSearch = async () => {
    throw new Error('imageSearch：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.imageThumbs = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.importOutline = async () => {
    throw new Error('importOutline：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.insertEquation = opCall('insertEquation')
  stubs.insertImageUrl = opCall('addPicture')
  stubs.insertObject = opCall('addOleObject')
  stubs.isDirty = async () => false // 只读投影：页面桥暂未提供，返回空
  stubs.keepLinkedDeckInk = async () => {
    throw new Error('keepLinkedDeckInk：连接放映需要宿主打开第二个文件（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.listObjects = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.listReplaceableFonts = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.listStyleTemplates = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.loadStyleSidecar = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.loadStyleTemplate = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.localPageDraft = async () => {
    throw new Error('localPageDraft：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.masterGuides = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.masterSetGuides = async () => {
    throw new Error('masterSetGuides：主版参考线写入还没接（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.masterSetHandoutSetup = async () => {
    throw new Error('masterSetHandoutSetup：讲义主版设置还没接（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.masterSetPlaceholder = async () => {
    throw new Error('masterSetPlaceholder：占位符设置还没接（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.mergeShapes = opCall('mergeShapes')
  stubs.moveFile = async () => {
    throw new Error('moveFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.moveObject = opCall('setTransform')
  stubs.newBlank = async () => {
    throw new Error('newBlank：新建空白稿由插件的 create 命令负责，页面桥不做（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.newFromTemplate = deckOp('newFromTemplate')
  stubs.notesPageFrames = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.notesPageTexts = async () => [] // 只读投影：页面桥暂未提供，返回空
  stubs.onAiPanelPrefsChanged = async () => {
    throw new Error('onAiPanelPrefsChanged：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onAiSettingsChanged = async () => {
    throw new Error('onAiSettingsChanged：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onAiStream = async () => {
    throw new Error('onAiStream：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onCloseSaveRequest = async () => {
    throw new Error('onCloseSaveRequest：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onDeckChanged = async () => {
    throw new Error('onDeckChanged：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onFontsChanged = async () => {
    throw new Error('onFontsChanged：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onGskLoginLanded = async () => {
    throw new Error('onGskLoginLanded：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onHistoryChanged = async () => {
    throw new Error('onHistoryChanged：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onLanguageChanged = async () => {
    throw new Error('onLanguageChanged：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onMenuCommand = async () => {
    throw new Error('onMenuCommand：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onOpened = async () => {
    throw new Error('onOpened：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onReadOnly = async () => {
    throw new Error('onReadOnly：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onReadOnlyBlocked = async () => {
    throw new Error('onReadOnlyBlocked：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onRenamed = async () => {
    throw new Error('onRenamed：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.onThemeChanged = async () => {
    throw new Error('onThemeChanged：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openActionFile = async () => {
    throw new Error('openActionFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openAiModelSettings = async () => {
    throw new Error('openAiModelSettings：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openLinkedDeck = async () => {
    throw new Error('openLinkedDeck：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openObject = async () => {
    throw new Error('openObject：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openPptx = async () => {
    throw new Error('openPptx：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openPptxPath = async () => {
    throw new Error('openPptxPath：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.openSkillsSettings = async () => {
    throw new Error('openSkillsSettings：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.pasteSlide = opCall('pasteSlide')
  stubs.pickActionFile = async () => {
    throw new Error('pickActionFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.pickExportDir = async () => {
    throw new Error('pickExportDir：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.pickObjectFile = async () => {
    throw new Error('pickObjectFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.pickSoundFile = async () => {
    throw new Error('pickSoundFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.pictureEffectSource = async () => null // 只读投影：页面桥暂未提供，返回空
  stubs.privateFontData = async () => {
    throw new Error('privateFontData：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.privateFontFaces = async () => {
    throw new Error('privateFontFaces：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.redo = async () => {
    throw new Error('redo：撤销栈由渲染层持有，页面桥暂未暴露 redo（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.renameFile = async () => {
    throw new Error('renameFile：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.renameObject = opCall('setElementName')
  stubs.repasteSlide = async () => {
    throw new Error('repasteSlide：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.replaceFont = deckOp('replaceFont')
  stubs.replaceInk = async () => {
    throw new Error('replaceInk：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.replacePictureUrl = opCall('replacePicture')
  stubs.reportCloseSaveResult = async () => {
    throw new Error('reportCloseSaveResult：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.reportCommandState = async () => {
    throw new Error('reportCommandState：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.rerouteConnectors = opCall('rerouteConnectors')
  stubs.reuseClose = async () => {
    throw new Error('reuseClose：重用幻灯片需要宿主文件选择器（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.reuseInsert = async () => {
    throw new Error('reuseInsert：重用幻灯片需要宿主文件选择器（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.reusePick = async () => {
    throw new Error('reusePick：重用幻灯片需要宿主文件选择器（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.save = async () => {
    throw new Error('save：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.saveAs = async () => {
    throw new Error('saveAs：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.saveAsTemplate = async () => {
    throw new Error('saveAsTemplate：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.savePicture = async () => {
    throw new Error('savePicture：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.saveStyleSidecar = async () => false // 只读投影：页面桥暂未提供，返回空
  stubs.saveStyleTemplate = async () => false // 只读投影：页面桥暂未提供，返回空
  stubs.setActions = async () => {
    throw new Error('setActions：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.setAiPanelPrefs = async () => {
    throw new Error('setAiPanelPrefs：本插件不做 AI 入口')
  }
  stubs.setAiSettings = async () => {
    throw new Error('setAiSettings：本插件不做 AI 入口')
  }
  stubs.setAltText = opCall('setElementAltText')
  stubs.setAutoSavePref = async () => {
    throw new Error('setAutoSavePref：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.setCustomShows = deckOp('setCustomShows')
  stubs.setNotes = opCall('setNotes')
  stubs.setObjectOrder = opCall('reorderElement')
  stubs.setObjectsHidden = opCall('setElementHidden')
  stubs.setObjectsLocked = opCall('setElementLocked')
  stubs.setProperties = deckOp('setProperties')
  stubs.setReadOnly = async () => {
    throw new Error('setReadOnly：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.setReadOnlyRecommended = deckOp('setReadOnlyRecommended')
  stubs.setShowFullScreen = async () => {
    throw new Error('setShowFullScreen：全屏切换是宿主窗口能力（工单 H5）（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.setShowSetup = deckOp('setShowSetup')
  stubs.setSpellLanguages = async () => {
    throw new Error('setSpellLanguages：页面桥暂未实现（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.setTableCellMargins = opCall('setTableCellMargins')
  stubs.setTableCellVert = opCall('setTableCellTextDirection')
  stubs.setTextEffects = opCall('setEffects')
  stubs.setThemeColors = deckOp('setThemeColors')
  stubs.setTransitionOptions = opCall('setTransitionOptions')
  stubs.setTransitionSound = opCall('setTransitionSound')
  stubs.setViewSettings = deckOp('setViewSettings')
  stubs.showCharacterViewer = async () => {
    throw new Error('showCharacterViewer：字符查看器是宿主窗口能力（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.skillText = async () => {
    throw new Error('skillText：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.skillsList = async () => {
    throw new Error('skillsList：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.smartArtEdit = opCall('editSmartArtNode')
  stubs.undo = async () => {
    throw new Error('undo：撤销栈由渲染层持有，页面桥暂未暴露 undo（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }
  stubs.webSearch = async () => {
    throw new Error('webSearch：本插件不做 AI 入口（见 docs/genoffice-optimization-plan.md §4.3.1）')
  }

  // 真实实现优先：桩只补空位，再挂回 4 个有意的 op 级实现（上游有对应命令）。
  for (const [member, impl] of Object.entries(stubs)) {
    if (!(member in api)) (api as Record<string, unknown>)[member] = impl
  }
  api.addComment = opCall('addComment')
  api.deleteComment = opCall('deleteComment')
  api.setNotes = opCall('setNotes')

  const context = () => {
    if (!openedReady) return { version, docRev: String(docRev), ready: false }
    const ui = (window as any).__pptxProUi as
      | { getState?: () => { current?: number; selectedIds?: string[]; editing?: unknown } }
      | undefined
    const state = ui?.getState?.()
    const summary = deckSummary(opened)
    return {
      version,
      docRev: String(docRev),
      current: state?.current ?? 0,
      selection: state?.selectedIds ?? [],
      size: summary.size,
      slideCount: summary.slideCount,
      slides: summary.slides,
    }
  }

  const applyAgentTxn = async (batches: any[][], dryRun = false) =>
    agentApply(batches, dryRun)

  /** 页面 live 读投影：agent 的只读工具在有页面时必须读这里（含未保存修改）。 */
  const readLive = async (params: Record<string, unknown>) => {
    await ensureOpened()
    return readMany(opened, {
      name: options.name,
      version,
      docRev: String(docRev),
      ...params,
    })
  }

  /** 页面侧渲染：只做当前台面的 PNG，不落盘；引擎负责写文件。 */
  const renderLive = async (params: Record<string, unknown>) => {
    await ensureOpened()
    const indexes = renderIndexes(params['slides'], slides.length)
    const savedHash = dirty ? null : version
    const revision = docRev
    if (indexes.length === 0) return { pages: [], savedHash }
    const selected = indexes.map((index) => slides[index]!)
    const images = await loadRenderImages(selected)
    const rawScale = Number(params['scale'])
    const scale = Number.isFinite(rawScale) ? Math.min(2, Math.max(0.25, rawScale)) : 1
    const pngs = await renderSlidesToPngBase64(selected, images, scale)
    return {
      savedHash: revision === docRev && !dirty && version === savedHash ? savedHash : null,
      pages: selected.map((slide, i) => ({
        index: indexes[i]!,
        pngBase64: pngs[i] ?? '',
        width: slide.widthPx,
        height: slide.heightPx,
      })),
    }
  }

  /** 命令目录（与执行点同一份 catalog；不读字节）。 */
  const guideLive = (params: Record<string, unknown>) =>
    guideText({
      ...(typeof params['group'] === 'string' ? { group: params['group'] } : {}),
      ...(typeof params['op'] === 'string' ? { op: params['op'] } : {}),
      version,
    })

  /** 设计稿检查：审计 / 骨架读活的模型（含未保存修改）。 */
  const checkLive = async (params: Record<string, unknown>) => {
    await ensureOpened()
    return runCheck(params, async () => opened)
  }

  // 壳层动作（保存 / 另存 / 撤销）由页面注入；宿主没有这个通道时不注册。
  options.onMenuAction?.((id) => {
    for (const handler of menuHandlers) handler(id)
  })

  const slidesApi = new Proxy(api, {
    get(target, prop) {
      if (prop in target) return (target as Record<PropertyKey, unknown>)[prop]
      if (typeof prop === 'string' && prop.startsWith('on')) {
        return () => () => {}
      }
      return async () => null
    },
  })
  ;(window as unknown as { slidesApi: unknown }).slidesApi = slidesApi
  ;(window as unknown as { desktop: unknown }).desktop = new Proxy({
    pickAttachments: async () => null,
    addAttachmentPaths: async () => ({ accepted: [], rejected: [] }),
    addPastedImage: async () => ({ accepted: [], rejected: [] }),
    readAttachment: async () => ({ ok: false }),
    readAttachmentImage: async () => ({ ok: false }),
    getPathForFile: () => '',
    openExternal: async () => {},
    safeExternalUrl: (url: string) => url,
  }, {
    get(target, prop) {
      if (prop in target) return (target as Record<PropertyKey, unknown>)[prop]
      if (typeof prop === 'string' && prop.startsWith('on')) return () => () => {}
      return async () => null
    },
  })

  // 初始打开结果交给 renderer 的 consumePendingOpen；这里只保留一份通知能力。
  void closed
  void notifyHistory
  void notifyDeck
  void openResult
  void lastReceipt

  return {
    ready: () => ensureOpened(),
    getHash: () => version,
    getDocRev: () => docRev,
    getBytes: () => currentBytes,
    context,
    read: readLive,
    guide: guideLive,
    check: checkLive,
    render: renderLive,
    applyBatch: (commands: unknown[], dryRun = false) => agentApply([commands], dryRun),
    save,
    undo: async () => {
      await ensureOpened()
      return undoModel()
    },
    redo: async () => {
      await ensureOpened()
      return redoModel()
    },
    applyRemoteOps: (ops: unknown[]) => {
      if (!openedReady || !Array.isArray(ops) || ops.length === 0) return
      const previous = applyingRemote
      applyingRemote = true
      try {
        const result = runPageTxn({ ops })
        if (result.applied) {
          notifyDirty(true)
          notifyHistory()
        }
        rebuildAllSlides()
        notifyDeck()
      } finally {
        applyingRemote = previous
      }
    },
  }
}
