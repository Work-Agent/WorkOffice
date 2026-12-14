import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { PageGeom } from '../shared/pdf-types'
import { searchTarget } from '../shared/locator'
import type { Rect } from '../shared/text-types'
import { EmptyState } from './components/EmptyState'
import { OcrDialog } from './components/OcrDialog'
import { copyOcrSelection } from './components/OcrTextLayer'
import { PasswordDialog } from './components/PasswordDialog'
import { ManualDuplexDialog } from './components/ManualDuplexDialog'
import { PrintDialog } from './components/PrintDialog'
import type { PrintRequest } from './components/PrintDialog'
import { SearchBar } from './components/SearchBar'
import { Sidebar } from './components/Sidebar'
import { Ribbon } from './components/Ribbon'
import type { RibbonTab } from './components/Ribbon'
import { CommentsPanel } from './edit/CommentsPanel'
import { LinkDialog } from './edit/LinkDialog'
import { FormDesignDialog } from './edit/FormDesignDialog'
import { ComparePanel } from './edit/ComparePanel'
import { pageTextsOf } from './compare-source'
import type { LinkTarget } from './edit/LinkDialog'
import { AttachmentsPanel } from './edit/AttachmentsPanel'
import type { AttachmentRow } from './edit/AttachmentsPanel'
import {
  BatesDialog,
  FormFieldsDialog,
  ImageInsertDialog,
  MeasureScaleDialog,
  PropertiesDialog,
  RedactDialog,
  SignatureDialog,
  StampDialog,
} from './edit/EditDialogs'
import type { SignatureDraft } from './edit/EditDialogs'
import { EditLayer } from './edit/EditLayer'
import type { PendingPlacement } from './edit/EditLayer'
import { PageOpsDialog } from './edit/PageOpsDialog'
import type { MergeSource } from './edit/PageOpsDialog'
import { rasterizeText } from './edit/rasterize'
import { exportPageImages } from './export-image'
import { ExportImagesDialog } from './edit/ExportImagesDialog'
import type { ExportImagesRequest } from './edit/ExportImagesDialog'
import {
  geomDispSize,
  geomOfPage,
  sameGeom,
  pdfRectToCss,
  withViewRotation,
} from './geometry'
import { createI18n } from './i18n'
import { recognizePages } from './ocr'
import type { OcrPage } from '../shared/ocr-text'
import { loadOutline, pageOfDest } from './outline'
import type { OutlineNode } from './outline'
import { buildHeadingOutline } from './heading-outline'
import { useHandPan } from './hand-pan'
import { nextNightMode, resolveNightMode, useUiThemeIsDark } from './night-mode-pref'
import { rowOfPage, spreadRows, stepPage as spreadStepPage } from './spread'
import { navAction } from './keyNav'
import { clampFraction, fractionOf, offsetOf } from './view-state'
import type { Spread } from './spread'
import { PdfPage } from './PdfPage'
import { useVisibleSet } from './useVisibleSet'
import { clearPageCache } from './page-cache'
import { loadPdf } from './pdf-document'
import { printPdf } from './print'
import { copyText, downloadBytes, downloadText, extractDocument } from './text-export'
import { buildSearchIndex, MAX_MATCHES, searchInIndex } from './search'
import type { SearchIndex, SearchMatch } from './search'
import {
  MAX_SCALE,
  MIN_SCALE,
  PAGE_GAP,
  SCROLL_PAD,
  ZOOM_STEPS,
} from './view-config'
import type { FitMode } from './view-config'
import {
  currentSettings,
  onSettingsChange,
  rawSettings,
  saveSettings,
} from '../shared/settings-store'
import { patchOf, readPath } from '../shared/settings'
import type { PrintSetup } from '../shared/print'
import type { PdfSettings } from '../shared/settings'
import {
  DEFAULT_STYLE,
  TOOL_SPECS,
  commentEdits,
  exportComments,
  newEditId,
  type EditStyle,
  type PdfEdit,
  type ToolId,
} from '../shared/edit/annotations'
import {
  canRedo,
  canUndo,
  createEditState,
  editReducer,
  initialFormState,
  isDirty,
  type FormValue,
} from '../shared/edit/edit-state'
import type { FormFieldInfo } from '../shared/edit/form-detect'
import { DEFAULT_BATES, type BatesOptions } from '../shared/edit/bates'
import { DEFAULT_MEASURE_SCALE, type MeasureScale } from '../shared/edit/measure'
import { metadataFormOf, metadataOf, type MetadataFormState } from '../shared/edit/metadata'
import type { PageOp } from '../shared/edit/page-ops'
import { comparePageTexts, type CompareResult } from '../shared/edit/compare'
import { readSavedAnnotations, type SavedAnnotation } from '../shared/edit/saved-annotations'
import { ocrBakeLines, type OcrBakeLine } from '../shared/edit/ocr-bake'
import type { AttachmentAdd, AttachmentMeta } from '../shared/edit/attachments'

const SAVE_COPY_LIMIT = 64 * 1024 * 1024
const ATTACHMENT_LIMIT = 32 * 1024 * 1024
const TOAST_MS = 6000
/** ready 之前只探前几页几何；其余页在后台补（每页一次 worker 往返）。 */
const INITIAL_PROBE_PAGES = 4
/** 后台补几何时的并发上限：不把 worker 占满，滚动时页面渲染仍能插队。 */
const PROBE_CONCURRENCY = 4

type Status = 'loading' | 'password' | 'ready' | 'error'

interface OcrProgress {
  state: 'running' | 'finished' | 'cancelled' | 'unavailable'
  done: number
  total: number
  recognized: number
  native: number
  empty: number
  failed: number[]
}

/** 每份文档记下的阅读状态（插件设置 `viewState.<hash>`）。 */
interface RememberedView {
  scale?: number
  fit?: FitMode
  sidebar?: 'thumbs' | 'outline' | null
  spread?: Spread
  rotation?: number
  page?: number
  /** 视口顶在该行内的比例（0 = 行顶，1 = 行底） */
  frac?: number
  at?: number
}

type SidebarKind = 'thumbs' | 'outline' | null

const REMEMBERED_LIMIT = 40

/** 首次打开时的缩放 / 侧栏：设置页的默认值，叠加该文档上次的阅读状态。 */
function initialView(version: string): {
  scale: number
  fit: FitMode
  sidebar: SidebarKind
  spread: Spread
  rotation: number
  page: number
  frac: number
} {
  const settings = currentSettings()
  const fit: FitMode =
    settings.view.defaultZoom === 'fitWidth'
      ? 'width'
      : settings.view.defaultZoom === 'fitPage'
        ? 'page'
        : null
  const sidebar: SidebarKind =
    settings.view.defaultSidebar === 'thumbs'
      ? 'thumbs'
      : settings.view.defaultSidebar === 'outline'
        ? 'outline'
        : null
  const spread: Spread = settings.view.defaultSpread === 'double' ? 2 : 1
  const base = { scale: 1, fit, sidebar, spread, rotation: 0, page: 1, frac: 0 }
  if (!settings.view.remember || !version) return base

  const remembered = readPath(settings, `viewState.${version}`) as RememberedView | undefined
  if (!remembered || typeof remembered !== 'object') return base
  return {
    scale: typeof remembered.scale === 'number' ? clampScale(remembered.scale) : base.scale,
    fit:
      remembered.fit === 'width' || remembered.fit === 'page'
        ? remembered.fit
        : remembered.fit === null
          ? null
          : base.fit,
    sidebar:
      remembered.sidebar === 'thumbs' || remembered.sidebar === 'outline' || remembered.sidebar === null
        ? remembered.sidebar
        : base.sidebar,
    spread: remembered.spread === 2 ? 2 : remembered.spread === 1 ? 1 : base.spread,
    rotation: typeof remembered.rotation === 'number' ? remembered.rotation : base.rotation,
    page:
      typeof remembered.page === 'number' && remembered.page >= 1
        ? Math.floor(remembered.page)
        : base.page,
    frac: clampFraction(remembered.frac),
  }
}

/** 写入时按最近使用裁剪，避免设置文件无限增长。 */
function rememberView(version: string, view: Omit<RememberedView, 'at'>): void {
  const raw = rawSettings()['viewState']
  const all: Record<string, RememberedView> =
    raw && typeof raw === 'object' ? { ...(raw as Record<string, RememberedView>) } : {}
  all[version] = { ...view, at: Date.now() }
  const kept = Object.fromEntries(
    Object.entries(all)
      .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
      .slice(0, REMEMBERED_LIMIT),
  )
  saveSettings(patchOf('viewState', kept))
}

/** 空闲时段执行；不支持 requestIdleCallback 的环境退化为短延时。 */
function scheduleBackground(run: () => void): void {
  const idle = (
    window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
    }
  ).requestIdleCallback
  if (idle) {
    idle(run, { timeout: 500 })
    return
  }
  window.setTimeout(run, 300)
}

/** 一行（单页 / 双页）的显示尺寸：适合宽度按整行算。 */
function rowDisplayBox(
  geoms: readonly PageGeom[],
  startPage: number,
  spread: Spread,
  rotation = 0,
): { width: number; height: number } {
  const first = Math.min(Math.max(1, startPage), geoms.length)
  const indexes = spread === 2 ? [first - 1, first] : [first - 1]
  const sizes = indexes
    .filter((index) => index >= 0 && index < geoms.length)
    .map((index) => geomDispSize(withViewRotation(geoms[index]!, rotation)))
  return {
    width:
      sizes.reduce((sum, size) => sum + size.width, 0) +
      Math.max(0, sizes.length - 1) * PAGE_GAP,
    height: sizes.reduce((max, size) => Math.max(max, size.height), 0),
  }
}

function clampScale(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

/** 适合宽度 / 适合页面的缩放；首屏预计算与 resize 重算共用同一公式。 */
function fitScaleOf(
  fit: Exclude<FitMode, null>,
  viewport: { width: number; height: number },
  box: { width: number; height: number },
): number {
  const width = Math.max(1, viewport.width - SCROLL_PAD * 2)
  const height = Math.max(1, viewport.height - SCROLL_PAD * 2)
  return clampScale(
    fit === 'width'
      ? width / Math.max(1, box.width)
      : Math.min(width / Math.max(1, box.width), height / Math.max(1, box.height)),
  )
}

/** 资源面板 / agent open 带的定位：pdf:page:12、#p=12、12。 */
function pageOfLocator(locator: string): number {
  if (!locator) return 0
  for (const pattern of [/^pdf:page:(\d+)$/i, /[#?&]p=(\d+)/i, /^p(?:age)?=(\d+)$/i]) {
    const match = pattern.exec(locator)
    if (match) return Number(match[1])
  }
  const value = Number(locator)
  return Number.isInteger(value) && value > 0 ? value : 0
}

async function probeInitialGeom(doc: PDFDocumentProxy): Promise<PageGeom[]> {
  const out: PageGeom[] = []
  let base: PageGeom
  try {
    base = geomOfPage(await doc.getPage(1))
  } catch {
    base = { pw: 595, ph: 842, rot: 0, userUnit: 1 }
  }
  for (let i = 0; i < doc.numPages; i++) out.push(base)
  // 首屏只需要前几页的真实几何；其余页先用第 1 页占位，等 ready 后在后台补。
  // 每页都是 worker 往返，串行探 64 页会把首屏挡住几百毫秒。
  const probeCount = Math.min(doc.numPages, INITIAL_PROBE_PAGES)
  await Promise.all(
    Array.from({ length: probeCount - 1 }, async (_value, index) => {
      const pageNo = index + 2
      try {
        out[pageNo - 1] = geomOfPage(await doc.getPage(pageNo))
      } catch {
        /* 单页失败沿用 base */
      }
    }),
  )
  return out
}

/**
 * 首屏之外的后台几何探测：每批 24 页（批内并发），让混合页面尺寸的文档
 * 滚动高度逐步收敛；只填补仍是占位几何的页（用户已看到的页优先）。
 */
async function probeRemaining(
  doc: PDFDocumentProxy,
  placeholder: PageGeom,
  cancelled: () => boolean,
  apply: (updates: Array<[number, PageGeom]>, placeholder: PageGeom) => void,
  fromPage: number,
): Promise<void> {
  const limit = Math.min(doc.numPages, 2000)
  let pageNo = fromPage
  while (pageNo <= limit) {
    if (cancelled()) return
    const updates: Array<[number, PageGeom]> = []
    const batch: number[] = []
    for (let i = 0; i < 24 && pageNo <= limit; i++, pageNo++) batch.push(pageNo)
    // 批内再限并发：一次 24 个 getPage 会让滚动时的 render 任务排长队。
    for (let i = 0; i < batch.length; i += PROBE_CONCURRENCY) {
      if (cancelled()) return
      await Promise.all(
        batch.slice(i, i + PROBE_CONCURRENCY).map(async (pageNumber) => {
          try {
            updates.push([pageNumber, geomOfPage(await doc.getPage(pageNumber))])
          } catch {
            /* 损坏页保持占位几何 */
          }
        }),
      )
    }
    if (cancelled()) return
    if (updates.length > 0) apply(updates, placeholder)
    await new Promise((resolve) => setTimeout(resolve, 16))
  }
}

export function App() {
  const boot = window.__pdfBoot!
  const i18n = useMemo(() => createI18n(), [])
  const t = i18n.t

  const [status, setStatus] = useState<Status>('loading')
  const [loadProgress, setLoadProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pages, setPages] = useState<PageGeom[]>([])
  // 打开时的缩放 / 侧栏 / 旋转取自插件设置（含该文档上次的阅读状态）。
  const initial = useMemo(() => initialView(boot.version), [boot.version])
  const [current, setCurrent] = useState(initial.page)
  const [scale, setScale] = useState(initial.scale)
  const [fit, setFit] = useState<FitMode>(initial.fit)
  const [viewRotation, setViewRotation] = useState(initial.rotation)
  const [sidebar, setSidebar] = useState<SidebarKind>(initial.sidebar)
  const [spread, setSpread] = useState<Spread>(initial.spread)
  // 夜间阅读 / 手型工具是用户偏好（插件设置），跨文档保留。
  const [nightChoice, setNightChoice] = useState(() => currentSettings().view.nightMode)
  const [handPan, setHandPan] = useState(() => currentSettings().view.handPan)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [indexing, setIndexing] = useState(false)
  const [indexProgress, setIndexProgress] = useState(0)
  const [searchNotice, setSearchNotice] = useState('')
  const [matches, setMatches] = useState<SearchMatch[]>([])
  const [matchIndex, setMatchIndex] = useState(0)
  const [activeMatch, setActiveMatch] = useState<SearchMatch | null>(null)
  const [wrongPassword, setWrongPassword] = useState(false)
  const [warnings, setWarnings] = useState<string[]>(() =>
    boot.data.metadataWarning ? ['metadata'] : [],
  )
  const [externalVersion, setExternalVersion] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ocrOpen, setOcrOpen] = useState(false)
  const [ocrProgress, setOcrProgress] = useState<OcrProgress | null>(null)
  const [ocrPages, setOcrPages] = useState(new Map<number, OcrPage>())
  const [ocrBakes, setOcrBakes] = useState<OcrBakeLine[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const [printProgress, setPrintProgress] = useState<{ done: number; total: number } | null>(null)
  const [printOpen, setPrintOpen] = useState(false)
  // 手动双面：奇数面印完后挂起偶数面，等用户翻面再继续。
  const [printPending, setPrintPending] = useState<{ pages: number[]; setup: PrintSetup } | null>(null)
  const [outline, setOutline] = useState<OutlineNode[]>([])
  const [outlineLoading, setOutlineLoading] = useState(false)
  const [outlineError, setOutlineError] = useState<string | null>(null)
  const [outlineGenerated, setOutlineGenerated] = useState(false)
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })

  // ── 编辑层 ────────────────────────────────────────────────────────
  const [editing, setEditing] = useState(false)
  const [ribbonTab, setRibbonTab] = useState<RibbonTab>('home')
  const [tool, setTool] = useState<ToolId>('select')
  const [editStyle, setEditStyle] = useState<EditStyle>(DEFAULT_STYLE)
  const [editState, dispatch] = useReducer(editReducer, undefined, () =>
    createEditState('WorkStudio'),
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pendingPlacement, setPendingPlacement] = useState<PendingPlacement | null>(null)
  const [measureScale, setMeasureScale] = useState<MeasureScale>(DEFAULT_MEASURE_SCALE)
  const [formFields, setFormFields] = useState<FormFieldInfo[]>([])
  const [flattenForms, setFlattenForms] = useState(false)
  const [metaForm, setMetaForm] = useState<MetadataFormState>(() => metadataFormOf(boot.data))
  const [metaDirty, setMetaDirty] = useState(false)
  const [batesOptions, setBatesOptions] = useState<BatesOptions | null>(null)
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [formDesignOpen, setFormDesignOpen] = useState(false)
  const [exportImagesOpen, setExportImagesOpen] = useState(false)
  const [redactOpen, setRedactOpen] = useState(false)
  const [pageOpsOpen, setPageOpsOpen] = useState(false)
  const [propsOpen, setPropsOpen] = useState(false)
  const [batesOpen, setBatesOpen] = useState(false)
  const [measureOpen, setMeasureOpen] = useState(false)
  const [stampOpen, setStampOpen] = useState(false)
  const [signatureOpen, setSignatureOpen] = useState(false)
  const [imageOpen, setImageOpen] = useState(false)
  const [editBusy, setEditBusy] = useState(false)
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([])
  const [attachmentOps, setAttachmentOps] = useState<{
    add: AttachmentAdd[]
    remove: string[]
  }>({ add: [], remove: [] })
  const [attachmentsOpen, setAttachmentsOpen] = useState(false)
  const [linkDraft, setLinkDraft] = useState<{ page: number; rect: Rect } | null>(null)
  const [compareOpen, setCompareOpen] = useState(false)
  const [compareName, setCompareName] = useState<string | null>(null)
  const [compareResult, setCompareResult] = useState<CompareResult | null>(null)
  const [compareBusy, setCompareBusy] = useState(false)
  const [compareSwapped, setCompareSwapped] = useState(false)
  const [savedAnnotations, setSavedAnnotations] = useState<SavedAnnotation[]>([])
  const [savedAnnotsBusy, setSavedAnnotsBusy] = useState(false)
  const [savedAnnotsTruncated, setSavedAnnotsTruncated] = useState(false)

  const taskRef = useRef<PDFDocumentLoadingTask | null>(null)
  const passwordUpdateRef = useRef<((password: string) => void) | null>(null)
  const passwordCancelledRef = useRef(false)
  const loadGenRef = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const pagesRef = useRef<HTMLDivElement>(null)
  const pageElsRef = useRef(new Map<number, HTMLElement>())
  const pageGeomsRef = useRef(pages)
  pageGeomsRef.current = pages
  const searchIndexRef = useRef<SearchIndex | null>(null)
  const searchTokenRef = useRef(0)
  const ocrJobRef = useRef<AbortController | null>(null)
  const currentRef = useRef(1)
  const scrollRafRef = useRef(0)
  const startedRef = useRef(false)
  /** 适合宽度/页面以「点按钮时的页」为锚，滚动翻页时不改缩放。 */
  const fitAnchorRef = useRef(1)
  /** openDocument 里预计算首帧缩放时读最新值（回调不随 fit 重建）。 */
  const fitRef = useRef<FitMode>(initial.fit)
  const viewRotationRef = useRef(initial.rotation)
  const spreadRef = useRef<Spread>(initial.spread)
  /** 编辑后的工作字节：页操作会更新它；另存副本从这里出发。 */
  const workingBytesRef = useRef<Uint8Array>(boot.bytes)
  const [workingVersion, setWorkingVersion] = useState(0)
  const [dirtyBytes, setDirtyBytes] = useState(false)
  const compareTaskRef = useRef<PDFDocumentLoadingTask | null>(null)
  const compareTextsRef = useRef<string[] | null>(null)

  currentRef.current = current
  fitRef.current = fit
  viewRotationRef.current = viewRotation
  spreadRef.current = spread

  /** 当前视口顶在该行内的比例（行高取已渲染的 .pdf-row）。 */
  const captureFraction = useCallback((): number => {
    const container = containerRef.current
    if (!container) return 0
    const innerTop = pagesRef.current?.offsetTop ?? 0
    const target = container.scrollTop + 80 - innerTop
    let best: HTMLElement | undefined
    for (const row of rowsRef.current) {
      const el = row[0] === undefined ? undefined : pageElsRef.current.get(row[0])
      if (el && el.offsetTop <= target) best = el
    }
    if (!best) return 0
    return fractionOf(target - best.offsetTop, best.parentElement?.offsetHeight ?? 0)
  }, [])

  // 自动保存阅读状态：只在「记住阅读状态」开启时写，写入去抖以避免滚动时频繁落盘。
  useEffect(() => {
    if (!boot.version || !currentSettings().view.remember) return
    const id = window.setTimeout(() => {
      rememberView(boot.version, {
        scale,
        fit,
        sidebar,
        rotation: viewRotation,
        page: current,
        spread,
        frac: captureFraction(),
      })
    }, 1200)
    return () => window.clearTimeout(id)
  }, [boot.version, scale, fit, sidebar, spread, viewRotation, current, captureFraction])

  const showToast = useCallback((message: string) => setToast(message), [])

  // 评论侧栏打开时读取文件里已有的注释（只读）。
  useEffect(() => {
    let cancelled = false
    if (!doc || !editing || !commentsOpen) return
    setSavedAnnotsBusy(true)
    void readSavedAnnotations(doc)
      .then((result) => {
        if (cancelled) return
        setSavedAnnotations(result.items)
        setSavedAnnotsTruncated(result.truncated)
      })
      .catch(() => {
        if (!cancelled) {
          setSavedAnnotations([])
          setSavedAnnotsTruncated(false)
        }
      })
      .finally(() => {
        if (!cancelled) setSavedAnnotsBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [doc, workingVersion, editing, commentsOpen])

  // 表单字段：进入编辑 / 页操作变化后重新读；只补默认值，不覆盖用户已改的字段。
  // 延迟到编辑模式再读：普通阅读不必为 AcroForm 解析加载 pdf-lib。
  useEffect(() => {
    let cancelled = false
    if (!doc || !editing) return
    void import('../shared/edit/form-detect')
      .then(({ readFormFields }) => readFormFields(workingBytesRef.current))
      .then((fields) => {
        if (cancelled) return
        setFormFields(fields)
        dispatch({ type: 'formInit', form: initialFormState(fields) })
        dispatch({ type: 'formPrune', fields: fields.map((field) => field.name) })
      })
      .catch(() => {
        if (!cancelled) setFormFields([])
      })
    return () => {
      cancelled = true
    }
  }, [doc, workingVersion, editing])

  // 附件：进入编辑 / 页操作 / 保存后重读；pdf-lib 仍按需加载。
  useEffect(() => {
    let cancelled = false
    if (!doc || !editing) return
    void import('../shared/edit/attachments')
      .then(({ readAttachments }) => readAttachments(workingBytesRef.current))
      .then((list) => {
        if (!cancelled) setAttachments(list)
      })
      .catch(() => {
        if (!cancelled) setAttachments([])
      })
    return () => {
      cancelled = true
    }
  }, [doc, workingVersion, editing])

  // 设置页改了夜间 / 手型偏好时跟随；编辑器内的开关也会写回设置。
  useEffect(
    () =>
      onSettingsChange((next) => {
        setNightChoice(next.view.nightMode)
        setHandPan(next.view.handPan)
      }),
    [],
  )

  const darkUi = useUiThemeIsDark()
  const nightMode = resolveNightMode(nightChoice, darkUi)
  useHandPan(containerRef, handPan && !editing)

  /** 嵌套键必须带整份 view：宿主 settings/set 是浅合并。 */
  const saveViewPref = useCallback((patch: Partial<PdfSettings['view']>) => {
    saveSettings(patchOf('view', { ...currentSettings().view, ...patch }))
  }, [])

  const toggleNight = useCallback(() => {
    const next = nextNightMode(nightChoice)
    setNightChoice(next)
    saveViewPref({ nightMode: next })
  }, [nightChoice, saveViewPref])

  const toggleHand = useCallback(() => {
    const next = !handPan
    setHandPan(next)
    saveViewPref({ handPan: next })
  }, [handPan, saveViewPref])

  async function runOcr(pagesToRecognize: number[]): Promise<void> {
    if (status !== 'ready' || !doc || ocrJobRef.current) return
    setOcrOpen(false)
    const controller = new AbortController()
    ocrJobRef.current = controller
    setOcrBakes([])
    const remaining = pagesToRecognize.filter((page) => !ocrPages.has(page))
    const reused = pagesToRecognize.length - remaining.length
    let progress: OcrProgress = {
      state: 'running', done: reused, total: pagesToRecognize.length,
      recognized: reused, native: 0, empty: 0, failed: [],
    }
    setOcrProgress(progress)
    try {
      await recognizePages(doc, remaining, viewRotationRef.current, controller.signal, (page, outcome) => {
        if (ocrJobRef.current !== controller) return
        progress = { ...progress, done: progress.done + 1 }
        if (outcome.type === 'recognized') {
          const data = outcome.data
          setOcrPages((previous) => new Map(previous).set(page, data))
          progress.recognized++
        } else if (outcome.type === 'failed') {
          progress.failed = [...progress.failed, page]
        } else {
          progress[outcome.type]++
        }
        setOcrProgress(progress)
      })
      progress = { ...progress, state: 'finished' }
    } catch {
      progress = { ...progress, state: controller.signal.aborted ? 'cancelled' : 'unavailable' }
    } finally {
      if (ocrJobRef.current === controller) {
        ocrJobRef.current = null
        setOcrProgress(progress)
      }
    }
  }

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])

  const openDocument = useCallback(
    async (bytes: Uint8Array, password?: string) => {
      const generation = ++loadGenRef.current
      ocrJobRef.current?.abort()
      ocrJobRef.current = null
      setOcrOpen(false)
      setOcrProgress(null)
      setOcrPages(new Map())
      setOcrBakes([])
      searchTokenRef.current++
      searchIndexRef.current = null
      setIndexing(false)
      setMatches([])
      setMatchIndex(0)
      setActiveMatch(null)
      setStatus('loading')
      setError(null)
      setLoadProgress(0)
      setWrongPassword(false)
      passwordCancelledRef.current = false
      const previous = taskRef.current
      taskRef.current = null
      if (previous) {
        try {
          await previous.destroy()
        } catch {
          /* 旧任务可能已经结束 */
        }
      }
      // 新文档 = 新渲染上下文：旧页 canvas 缓存立即失效。
      clearPageCache()

      const task = loadPdf(bytes, {
        ...(password ? { password } : {}),
        onPassword: (updatePassword, wrong) => {
          passwordUpdateRef.current = updatePassword
          setWrongPassword(wrong)
          setStatus('password')
        },
        onProgress: (loaded, total) => {
          if (total > 0) setLoadProgress(Math.min(99, Math.round((loaded / total) * 100)))
        },
      })
      taskRef.current = task

      try {
        const next = await task.promise
        if (generation !== loadGenRef.current) {
          await task.destroy()
          return
        }
        const geoms = await probeInitialGeom(next)
        if (generation !== loadGenRef.current) {
          await task.destroy()
          return
        }
        // 首帧就用最终缩放：否则先按旧 scale 渲一遍、fit effect 再改 scale 重渲。
        let fitNow: FitMode = fitRef.current
        if (!startedRef.current) {
          startedRef.current = true
          fitNow = 'width'
          setFit('width')
        }
        const container = containerRef.current
        if (fitNow && container && geoms.length > 0) {
          const box = rowDisplayBox(geoms, fitAnchorRef.current, spreadRef.current, viewRotationRef.current)
          setScale(
            fitScaleOf(
              fitNow,
              { width: container.clientWidth, height: container.clientHeight },
              box,
            ),
          )
        }

        setDoc(next)
        setPages(geoms)
        setStatus('ready')
        setWrongPassword(false)
        setLoadProgress(100)

        // 首屏之外的几何探测放到空闲时段，且只填补仍是占位几何的页。
        if (next.numPages > INITIAL_PROBE_PAGES) {
          const placeholder = geoms[0]!
          const probeGeneration = generation
          scheduleBackground(() => {
            if (probeGeneration !== loadGenRef.current) return
            void probeRemaining(
              next,
              placeholder,
              () => probeGeneration !== loadGenRef.current,
              (updates, base) => {
                setPages((prev) => {
                  let changed = false
                  const merged = prev.slice()
                  for (const [pageNo, geom] of updates) {
                    if (pageNo <= merged.length && merged[pageNo - 1] === base) {
                      merged[pageNo - 1] = geom
                      changed = true
                    }
                  }
                  return changed ? merged : prev
                })
              },
              INITIAL_PROBE_PAGES + 1,
            )
          })
        }
      } catch (cause) {
        if (generation !== loadGenRef.current) return
        if (passwordCancelledRef.current) return
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(/encrypt/i.test(message) ? t('unsupportedEncryption') : message)
        setStatus('error')
      }
    },
    [t],
  )

  // 查看器已挂载：移除入口占位（boot 失败时 main.ts 仍会写入错误文本）。
  useEffect(() => {
    document.querySelector<HTMLElement>('.ws-boot')?.remove()
    document.addEventListener('copy', copyOcrSelection)
    return () => document.removeEventListener('copy', copyOcrSelection)
  }, [])

  useEffect(() => {
    void openDocument(boot.bytes)
    return () => {
      loadGenRef.current++
      searchTokenRef.current++
      ocrJobRef.current?.abort()
      ocrJobRef.current = null
      void taskRef.current?.destroy().catch(() => {})
      taskRef.current = null
    }
  }, [boot, openDocument])

  // 外部变更：只提示，不产生写冲突。
  useEffect(() => {
    return boot.watchExternal(() => setExternalVersion('changed'))
  }, [boot])

  const reloadDocument = useCallback(async () => {
    if (reloading) return
    setReloading(true)
    setBusy(true)
    try {
      const fresh = await boot.reload()
      boot.data = fresh.data
      boot.version = fresh.version
      setExternalVersion(null)
      workingBytesRef.current = fresh.bytes
      setDirtyBytes(false)
      setWorkingVersion((value) => value + 1)
      dispatch({ type: 'reset' })
      setSelectedId(null)
      setMetaForm(metadataFormOf(fresh.data))
      setMetaDirty(false)
      setBatesOptions(null)
      setAttachmentOps({ add: [], remove: [] })
      await openDocument(fresh.bytes)
    } catch (cause) {
      showToast(t('openFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
    } finally {
      setReloading(false)
      setBusy(false)
    }
  }, [boot, openDocument, reloading, showToast, t])

  // 页面几何：PdfPage 可见时自己 probe，这里只吸收变化。
  const handleGeom = useCallback((pageNo: number, geom: PageGeom) => {
    setPages((prev) => {
      if (pageNo < 1 || pageNo > prev.length) return prev
      if (sameGeom(prev[pageNo - 1], geom)) return prev
      const next = prev.slice()
      next[pageNo - 1] = geom
      return next
    })
  }, [])

  const registerEl = useCallback((pageNo: number, el: HTMLElement | null) => {
    if (el) pageElsRef.current.set(pageNo, el)
    else pageElsRef.current.delete(pageNo)
  }, [])

  const { visible, setItemRef } = useVisibleSet(
    containerRef,
    pages.length,
    '100% 0px',
    status === 'ready',
    spread,
  )

  const retry = useCallback(async () => {
    try {
      const fresh = await boot.refetch()
      await openDocument(fresh)
    } catch (cause) {
      showToast(t('openFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
    }
  }, [boot, openDocument, showToast, t])

  const pageBoxes = useMemo(
    () => pages.map((geom) => geomDispSize(withViewRotation(geom, viewRotation))),
    [pages, viewRotation],
  )

  // 打印按页面自身方向排版，不含视图旋转。
  const printBoxes = useMemo(() => pages.map((geom) => geomDispSize(geom)), [pages])

  const allPages = useMemo(
    () => pages.map((_geom, index) => index + 1),
    [pages.length],
  )
  const rows = useMemo(() => spreadRows(allPages, spread), [allPages, spread])
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  /** 一行（单页或双页）的显示尺寸；适合宽度 / 适合页面按整行算。 */
  const rowBoxes = useMemo(
    () =>
      rows.map((row) => {
        const sizes = row.map((pageNo) => pageBoxes[pageNo - 1] ?? { width: 0, height: 0 })
        return {
          width:
            sizes.reduce((sum, size) => sum + size.width, 0) +
            Math.max(0, sizes.length - 1) * PAGE_GAP,
          height: sizes.reduce((max, size) => Math.max(max, size.height), 0),
        }
      }),
    [rows, pageBoxes],
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const sync = (): void => setViewportSize({ width: el.clientWidth, height: el.clientHeight })
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [status])

  // 适合宽度 / 适合页面：以点击时的页所在的「行」为锚，窗口 resize / 旋转 / 页排布切换时重算。
  useEffect(() => {
    if (!fit || rowBoxes.length === 0) return
    if (viewportSize.width < 50 || viewportSize.height < 50) return
    const index = Math.min(rowOfPage(fitAnchorRef.current, spread), rowBoxes.length - 1)
    const box = rowBoxes[index] ?? rowBoxes[0]!
    setScale(fitScaleOf(fit, viewportSize, box))
  }, [fit, rowBoxes, spread, viewportSize])

  const zoomIn = useCallback(() => {
    setFit(null)
    setScale((prev) => ZOOM_STEPS.find((step) => step > prev + 1e-6) ?? MAX_SCALE)
  }, [])

  const zoomOut = useCallback(() => {
    setFit(null)
    setScale((prev) => [...ZOOM_STEPS].reverse().find((step) => step < prev - 1e-6) ?? MIN_SCALE)
  }, [])

  const goToPage = useCallback((page: number, rect?: Rect) => {
    const target = Math.min(Math.max(1, page), pages.length || 1)
    setCurrent(target)
    const el = pageElsRef.current.get(target)
    const container = containerRef.current
    if (el && container) {
      const elRect = el.getBoundingClientRect()
      const containerRect = container.getBoundingClientRect()
      const geom = pageGeomsRef.current[target - 1]
      const rotated = geom && withViewRotation(geom, viewRotationRef.current)
      const box = rect && rotated
        ? pdfRectToCss(rotated, rect, el.offsetWidth / Math.max(1, geomDispSize(rotated).width))
        : null
      const top = Math.max(
        0,
        container.scrollTop + (elRect.top - containerRect.top) + (box?.top ?? 0) - SCROLL_PAD,
      )
      container.scrollTo({ top, behavior: 'auto' })
    }
  }, [pages.length])

  // 翻页按「行」走：双页模式步进一页不会滚动，像按了死键。
  const stepPage = useCallback(
    (delta: number) => {
      goToPage(spreadStepPage(allPages, spread, currentRef.current, delta))
    },
    [allPages, goToPage, spread],
  )

  const onScroll = useCallback(() => {
    if (scrollRafRef.current) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0
      const container = containerRef.current
      if (!container) return
      const innerTop = pagesRef.current?.offsetTop ?? 0
      const target = container.scrollTop + 80 - innerTop
      // 行首页决定当前页：双页模式里同行的两页共用一个 offsetTop。
      let best = 1
      for (const row of rowsRef.current) {
        const el = row[0] === undefined ? undefined : pageElsRef.current.get(row[0])
        if (el && el.offsetTop <= target) best = row[0] ?? best
      }
      setCurrent((prev) => (prev === best ? prev : best))
    })
  }, [])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  // Ctrl/Cmd + 滚轮缩放
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (event.deltaY < 0) zoomIn()
      else zoomOut()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomIn, zoomOut, status])

  // ── 搜索 ───────────────────────────────────────────────────────────
  const previewMatch = useCallback(
    (match: SearchMatch) => {
      setActiveMatch(match)
      goToPage(match.pageIndex + 1, match.rects[0])
    },
    [goToPage],
  )

  const runSearch = useCallback(
    async (text: string, caseSensitive: boolean, whole: boolean) => {
      if (!doc) return
      // 每次都推进 token：清空查询/关闭搜索也能让正在跑的索引停下来。
      const token = ++searchTokenRef.current
      setSearchNotice('')
      if (!text.trim()) {
        setIndexing(false)
        setMatches([])
        setMatchIndex(0)
        setActiveMatch(null)
        return
      }
      let index = searchIndexRef.current
      if (!index) {
        setIndexing(true)
        setIndexProgress(0)
        try {
          index = await buildSearchIndex(doc, (pageNumber, total) => {
            if (token !== searchTokenRef.current) return false
            setIndexProgress(Math.round((pageNumber / Math.max(1, total)) * 100))
            return true
          })
          if (token !== searchTokenRef.current) return
          searchIndexRef.current = index
        } catch {
          if (token === searchTokenRef.current) {
            setMatches([])
            setActiveMatch(null)
            setSearchNotice(t('searchUnavailable'))
          }
          return
        } finally {
          if (token === searchTokenRef.current) setIndexing(false)
        }
      }
      const searchable = index.slice()
      for (const [page, ocr] of ocrPages) {
        if (!searchable[page - 1]?.text.trim()) searchable[page - 1] = ocr.entry
      }
      const found = searchInIndex(searchable, text, { matchCase: caseSensitive, wholeWord: whole })
      const notices: string[] = []
      const indexed = searchable.filter(Boolean).length
      if (indexed < doc.numPages) notices.push(t('searchPartial', { done: indexed, total: doc.numPages }))
      const textless = searchable.filter((entry) => entry && !entry.text.trim()).length
      if (textless) notices.push(t('searchTextless', { count: textless }))
      if (found.length > MAX_MATCHES) notices.push(t('searchLimit', { count: MAX_MATCHES }))
      setSearchNotice(notices.join(' · '))
      setMatches(found.slice(0, MAX_MATCHES))
      setMatchIndex(0)
      if (found[0]) previewMatch(found[0])
      else setActiveMatch(null)
    },
    [doc, ocrPages, previewMatch, t],
  )

  useEffect(() => {
    if (!searchOpen || status !== 'ready') return
    const timer = setTimeout(() => {
      void runSearch(query, matchCase, wholeWord)
    }, 250)
    return () => clearTimeout(timer)
  }, [query, matchCase, wholeWord, searchOpen, runSearch, status])

  const gotoMatch = useCallback(
    (delta: number) => {
      if (matches.length === 0) return
      const next = (matchIndex + delta + matches.length) % matches.length
      setMatchIndex(next)
      previewMatch(matches[next]!)
    },
    [matchIndex, matches, previewMatch],
  )

  const closeSearch = useCallback(() => {
    searchTokenRef.current++
    setIndexing(false)
    setSearchOpen(false)
    setActiveMatch(null)
  }, [])

  // ── 大纲 ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!doc) return
    let cancelled = false
    setOutlineLoading(true)
    setOutlineError(null)
    setOutlineGenerated(false)
    void loadOutline(doc)
      .then(async (nodes) => {
        if (cancelled) return
        if (nodes.length > 0) {
          setOutline(nodes)
          return
        }
        // 没有嵌入式书签：用字号启发式生成标题大纲（只读，不改文档）。
        const generated = await buildHeadingOutline(doc, () => cancelled).catch(() => null)
        if (cancelled) return
        setOutline(generated ?? [])
        setOutlineGenerated(generated !== null)
      })
      .catch((cause) => {
        if (!cancelled) setOutlineError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (!cancelled) setOutlineLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [doc])

  const onGoToDest = useCallback(
    async (dest: unknown) => {
      if (!doc) return
      const page = await pageOfDest(doc, dest)
      if (page) goToPage(page)
    },
    [doc, goToPage],
  )

  // ── 打印 / 另存副本 ────────────────────────────────────────────────
  const openPrint = useCallback(() => {
    if (!doc || busy) return
    setPrintOpen(true)
  }, [doc, busy])

  const runPrint = useCallback(
    async (pages: number[], setup: PrintSetup): Promise<boolean> => {
      if (!doc) return false
      setBusy(true)
      setPrintProgress({ done: 0, total: pages.length })
      try {
        await printPdf(doc, {
          pages,
          setup,
          onProgress: (done, total) => setPrintProgress({ done, total }),
        })
        return true
      } catch (cause) {
        showToast(t('printFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
        return false
      } finally {
        setBusy(false)
        setPrintProgress(null)
      }
    },
    [doc, showToast, t],
  )

  const startPrint = useCallback(
    (request: PrintRequest) => {
      setPrintOpen(false)
      setPrintPending(null)
      void runPrint(request.pages, request.setup).then((ok) => {
        if (!ok || request.duplex !== 'manual') return
        if (request.evenPages.length === 0) return
        setPrintPending({ pages: request.evenPages, setup: request.setup })
      })
    },
    [runPrint],
  )

  /** 导出/复制提示：有缺字形字符时补一句，别让用户以为文字完整。 */
  const withUnread = useCallback(
    (message: string, unread: number) =>
      unread > 0 ? `${message} · ${t('exportUnread', { count: unread })}` : message,
    [t],
  )

  const doSaveCopy = useCallback(async () => {
    if (!doc || busy || editBusy) return
    if (boot.data.size > SAVE_COPY_LIMIT) {
      showToast(t('saveCopyLarge'))
      return
    }
    const needsApply =
      isDirty(editState) ||
      metaDirty ||
      batesOptions !== null ||
      dirtyBytes ||
      attachmentOps.add.length > 0 ||
      attachmentOps.remove.length > 0 ||
      ocrBakes.length > 0
    setBusy(true)
    setEditBusy(true)
    try {
      if (!needsApply) {
        const bytes = await boot.refetch()
        await boot.saveCopy(bytes)
        return
      }
      const { applyPdfEdits } = await import('../shared/edit/edit-apply')
      const result = await applyPdfEdits(workingBytesRef.current, {
        edits: editState.edits,
        form: editState.form,
        flattenForms,
        ...(metaDirty ? { metadata: metadataOf(metaForm) } : {}),
        ...(batesOptions ? { bates: batesOptions } : {}),
        attachments: attachmentOps,
        ...(ocrBakes.length > 0 ? { ocrTexts: ocrBakes } : {}),
        rasterizeText,
        now: new Date(),
      })
      if (result.report.warnings.length > 0) {
        console.warn('[pdf] edit warnings', result.report.warnings)
      }
      const saved = await boot.saveCopy(result.bytes)
      if (!saved) return
      workingBytesRef.current = result.bytes
      setDirtyBytes(false)
      setWorkingVersion((value) => value + 1)
      setMetaDirty(false)
      setBatesOptions(null)
      setAttachmentOps({ add: [], remove: [] })
      setOcrBakes([])
      setSelectedId(null)
      dispatch({ type: 'reset' })
      await openDocument(result.bytes)
      showToast(t('editSaved'))
    } catch (cause) {
      showToast(t('saveCopyFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
    } finally {
      setBusy(false)
      setEditBusy(false)
    }
  }, [
    attachmentOps,
    batesOptions,
    ocrBakes,
    boot,
    busy,
    dirtyBytes,
    doc,
    editBusy,
    editState,
    flattenForms,
    metaDirty,
    metaForm,
    openDocument,
    showToast,
    t,
  ])

  /** 页操作：重建工作字节 → 重映射标注 → 重载查看器。 */
  const runPageOps = useCallback(
    async (ops: PageOp[], extras: MergeSource[]) => {
      if (!doc || editBusy) return
      setEditBusy(true)
      try {
        const { applyPdfEdits } = await import('../shared/edit/edit-apply')
        const result = await applyPdfEdits(workingBytesRef.current, {
          pageOps: ops,
          extras: extras.map((item) => item.bytes),
        })
        workingBytesRef.current = result.bytes
        setDirtyBytes(true)
        setWorkingVersion((value) => value + 1)
        dispatch({ type: 'remap', mapping: result.report.pageMap })
        setSelectedId(null)
        setPageOpsOpen(false)
        await openDocument(result.bytes)
        if (result.report.warnings.length > 0) {
          console.warn('[pdf] page ops warnings', result.report.warnings)
        }
      } catch (cause) {
        showToast(
          t('editPagesFailed', {
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      } finally {
        setEditBusy(false)
      }
    },
    [doc, editBusy, openDocument, showToast, t],
  )

  /** 导出所选页：只另存副本，不改工作字节。 */
  const extractPages = useCallback(
    async (pages: number[]) => {
      if (!doc || editBusy || pages.length === 0) return
      setEditBusy(true)
      try {
        const { applyPdfEdits } = await import('../shared/edit/edit-apply')
        const result = await applyPdfEdits(workingBytesRef.current, {
          pageOps: [{ op: 'extract', pages }],
          edits: editState.edits,
          attachments: attachmentOps,
          rasterizeText,
        })
        const saved = await boot.saveCopy(result.bytes)
        if (saved) {
          setPageOpsOpen(false)
          showToast(t('editSaved'))
        }
      } catch (cause) {
        showToast(
          t('editPagesFailed', {
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      } finally {
        setEditBusy(false)
      }
    },
    [attachmentOps, boot, doc, editBusy, editState.edits, showToast, t],
  )

  const switchRibbonTab = useCallback((next: RibbonTab) => {
    setRibbonTab(next)
    const editTab = next === 'annotate' || next === 'edit' || next === 'fillForm' || next === 'formDesign'
    setEditing(editTab)
    if (!editTab) {
      setTool('select')
      setSelectedId(null)
      setPendingPlacement(null)
      setCommentsOpen(false)
      setAttachmentsOpen(false)
      setFormOpen(false)
      return
    }
    if (next === 'fillForm') setTool('form')
    else setTool('select')
    setSelectedId(null)
    setPendingPlacement(null)
  }, [])

  const removeSelected = useCallback(() => {
    if (!selectedId) return
    dispatch({ type: 'remove', id: selectedId })
    setSelectedId(null)
  }, [selectedId])

  const chooseTool = useCallback((next: ToolId) => {
    const spec = TOOL_SPECS.find((item) => item.id === next)
    if (spec) {
      setEditStyle((previous) => ({
        ...previous,
        ...(spec.defaultColor ? { color: spec.defaultColor } : {}),
        ...(spec.defaultOpacity !== undefined ? { opacity: spec.defaultOpacity } : {}),
        ...(spec.defaultWidth !== undefined ? { strokeWidth: spec.defaultWidth } : {}),
        ...(spec.defaultFontSize !== undefined ? { fontSize: spec.defaultFontSize } : {}),
      }))
    }
    setTool(next)
    setSelectedId(null)
    if (next !== 'stamp' && next !== 'signature' && next !== 'image') {
      setPendingPlacement(null)
    }
  }, [])

  const runExportImages = useCallback(
    async (request: ExportImagesRequest) => {
      if (!doc || busy) return
      setBusy(true)
      try {
        const pages = request.allPages ? allPages : [current]
        await exportPageImages(doc, pages, boot.data.name, request.format, request.scale)
        showToast(t('exportImagesDone', { count: pages.length }))
      } catch (cause) {
        showToast(
          t('exportImagesFailed', {
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      } finally {
        setBusy(false)
      }
    },
    [allPages, boot.data.name, busy, current, doc, showToast, t],
  )
  // ── 文本导出：复制全文 / .txt / .md（与 pdf.read 共用版面重建） ──
  const doCopyText = useCallback(async () => {
    if (!doc || busy) return
    setBusy(true)
    try {
      const extracted = await extractDocument(doc, ocrPages)
      if (!extracted.text.trim()) {
        showToast(extracted.truncated
          ? t('exportPartial', { done: extracted.pages.length, total: doc.numPages })
          : t('exportEmpty'))
        return
      }
      await copyText(extracted.text)
      showToast(
        withUnread(
          extracted.truncated
            ? t('exportPartial', { done: extracted.pages.length, total: doc.numPages })
            : extracted.textless
              ? t('exportTextless', { count: extracted.textless })
              : t('copiedText'),
          extracted.unread,
        ),
      )
    } catch (cause) {
      showToast(t('copyFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
    } finally {
      setBusy(false)
    }
  }, [busy, doc, ocrPages, showToast, t, withUnread])

  const doExportText = useCallback(
    async (format: 'txt' | 'md') => {
      if (!doc || busy) return
      setBusy(true)
      try {
        const extracted = await extractDocument(doc, ocrPages)
        if (!extracted.text.trim()) {
          showToast(extracted.truncated
          ? t('exportPartial', { done: extracted.pages.length, total: doc.numPages })
          : t('exportEmpty'))
          return
        }
        if (format === 'md') {
          downloadText(boot.data.name, extracted.markdown, 'md', 'text/markdown')
        } else {
          downloadText(boot.data.name, extracted.text, 'txt', 'text/plain')
        }
        if (extracted.truncated || extracted.textless || extracted.unread > 0) {
          showToast(
            withUnread(
              extracted.truncated
                ? t('exportPartial', { done: extracted.pages.length, total: doc.numPages })
                : extracted.textless
                  ? t('exportTextless', { count: extracted.textless })
                  : t('exportSaved'),
              extracted.unread,
            ),
          )
        }
      } catch (cause) {
        showToast(t('exportFailed', { message: cause instanceof Error ? cause.message : String(cause) }))
      } finally {
        setBusy(false)
      }
    },
    [boot.data.name, busy, doc, ocrPages, showToast, t, withUnread],
  )

  const commentCount = useMemo(() => commentEdits(editState.edits).length, [editState.edits])

  const attachmentRows = useMemo<AttachmentRow[]>(() => {
    const added = new Map(attachmentOps.add.map((item) => [item.name, item]))
    const removed = new Set(attachmentOps.remove)
    const rows: AttachmentRow[] = []
    for (const item of attachments) {
      if (added.has(item.name)) continue
      rows.push({
        ...item,
        saved: true,
        ...(removed.has(item.name) ? { pendingRemove: true } : {}),
      })
    }
    for (const add of attachmentOps.add) {
      rows.push({
        name: add.name,
        size: add.bytes.byteLength,
        saved: false,
        pendingAdd: true,
        ...(add.description ? { description: add.description } : {}),
        ...(add.mimeType ? { mimeType: add.mimeType } : {}),
      })
    }
    return rows
  }, [attachments, attachmentOps])

  const addAttachments = useCallback(
    async (files: FileList) => {
      const adds: AttachmentAdd[] = []
      for (const file of Array.from(files)) {
        if (file.size > ATTACHMENT_LIMIT) {
          showToast(t('attachmentsTooLarge', { name: file.name }))
          continue
        }
        if (file.size === 0) {
          showToast(t('attachmentsFailed', { name: file.name }))
          continue
        }
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          adds.push({
            name: file.name || 'attachment.bin',
            bytes,
            ...(file.type ? { mimeType: file.type } : {}),
          })
        } catch {
          showToast(t('attachmentsFailed', { name: file.name }))
        }
      }
      if (adds.length === 0) return
      setAttachmentOps((previous) => {
        const names = new Set(adds.map((item) => item.name))
        return {
          add: [...previous.add.filter((item) => !names.has(item.name)), ...adds],
          // 同名文件视为替换：先删旧附件，再写新附件。
          remove: [...new Set([...previous.remove, ...adds.map((item) => item.name)])],
        }
      })
    },
    [showToast, t],
  )

  const exportAttachment = useCallback(
    async (row: AttachmentRow) => {
      const added = attachmentOps.add.find((item) => item.name === row.name)
      let bytes: Uint8Array | null = added?.bytes ?? null
      if (!bytes) {
        try {
          const { extractAttachment } = await import('../shared/edit/attachments')
          bytes = await extractAttachment(workingBytesRef.current, row.name)
        } catch {
          bytes = null
        }
      }
      if (!bytes) {
        showToast(t('attachmentsFailed', { name: row.name }))
        return
      }
      downloadBytes(row.name, bytes, row.mimeType ?? 'application/octet-stream')
    },
    [attachmentOps.add, showToast, t],
  )

  const toggleAttachmentRemove = useCallback((row: AttachmentRow) => {
    setAttachmentOps((previous) => {
      if (!row.saved) {
        return {
          add: previous.add.filter((item) => item.name !== row.name),
          remove: previous.remove.filter((name) => name !== row.name),
        }
      }
      const removed = new Set(previous.remove)
      if (removed.has(row.name)) removed.delete(row.name)
      else removed.add(row.name)
      return { ...previous, remove: [...removed] }
    })
  }, [])

  // ── 文档对比 ────────────────────────────────────────────────────

  const destroyCompareDoc = useCallback(() => {
    const task = compareTaskRef.current
    compareTaskRef.current = null
    compareTextsRef.current = null
    if (task) void task.destroy().catch(() => undefined)
  }, [])

  const clearCompare = useCallback(() => {
    destroyCompareDoc()
    setCompareName(null)
    setCompareResult(null)
    setCompareSwapped(false)
  }, [destroyCompareDoc])

  const closeCompare = useCallback(() => {
    clearCompare()
    setCompareOpen(false)
  }, [clearCompare])

  const runCompare = useCallback(
    async (swapped: boolean) => {
      if (!doc || !compareTextsRef.current) return
      setCompareBusy(true)
      try {
        const current = await pageTextsOf(doc)
        const other = compareTextsRef.current
        setCompareResult(
          swapped ? comparePageTexts(other, current) : comparePageTexts(current, other),
        )
      } catch (cause) {
        showToast(
          t('compareFailed', {
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      } finally {
        setCompareBusy(false)
      }
    },
    [doc, showToast, t],
  )

  const pickCompareFile = useCallback(
    async (file: File) => {
      setCompareBusy(true)
      try {
        compareTaskRef.current?.destroy().catch(() => undefined)
        const bytes = new Uint8Array(await file.arrayBuffer())
        const task = loadPdf(bytes)
        compareTaskRef.current = task
        const next = await task.promise
        const other = await pageTextsOf(next)
        compareTextsRef.current = other
        setCompareName(file.name)
        setCompareSwapped(false)
        const current = await pageTextsOf(doc!)
        setCompareResult(comparePageTexts(current, other))
      } catch (cause) {
        destroyCompareDoc()
        setCompareName(null)
        setCompareResult(null)
        showToast(
          t('compareFailed', {
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        )
      } finally {
        setCompareBusy(false)
      }
    },
    [destroyCompareDoc, doc, showToast, t],
  )

  const toggleCompareSwap = useCallback(() => {
    const next = !compareSwapped
    setCompareSwapped(next)
    void runCompare(next)
  }, [compareSwapped, runCompare])

  useEffect(
    () => () => {
      destroyCompareDoc()
    },
    [destroyCompareDoc],
  )

  const focusComment = useCallback(
    (page: number, id: string) => {
      goToPage(page)
      setSelectedId(id)
    },
    [goToPage],
  )

  const updateComment = useCallback(
    (id: string, text: string) => {
      const edit = editState.edits.find((item) => item.id === id)
      if (!edit) return
      if (edit.kind === 'note') dispatch({ type: 'update', id, patch: { text } })
      else dispatch({ type: 'update', id, patch: { note: text } })
    },
    [editState.edits],
  )

  const replyToComment = useCallback(
    (parentId: string, text: string) => {
      const parent = editState.edits.find((item) => item.id === parentId)
      if (!parent) return
      const box = 'rect' in parent ? parent.rect : [40, 40, 200, 120]
      dispatch({
        type: 'add',
        edit: {
          id: newEditId('note'),
          kind: 'note',
          page: parent.page,
          author: editState.author,
          createdAt: Date.now(),
          style: { ...DEFAULT_STYLE, color: [1, 0.92, 0.55], opacity: 1, fontSize: 10 },
          rect: [box[0] + 16, box[1] - 16, box[0] + 176, box[1] + 64],
          text,
          replyTo: parentId,
        },
      })
      setCommentsOpen(true)
    },
    [editState.author, editState.edits],
  )

  const deleteComment = useCallback((id: string) => {
    dispatch({ type: 'remove', id })
    setSelectedId((current) => (current === id ? null : current))
  }, [])

  const exportCommentFile = useCallback(
    (format: 'md' | 'txt') => {
      const text = exportComments(editState.edits, format, t('editComments'))
      downloadText(
        boot.data.name,
        text,
        format,
        format === 'md' ? 'text/markdown' : 'text/plain',
        '.comments',
      )
    },
    [boot.data.name, editState.edits, t],
  )

  const escapeEdit = useCallback(() => {
    if (selectedId) {
      setSelectedId(null)
      return
    }
    setEditing(false)
    setTool('select')
    setPendingPlacement(null)
  }, [selectedId])

  // 键盘快捷键：用 ref 拿最新回调，监听只装一次。
  const handlersRef = useRef({
    openPrint,
    zoomIn,
    zoomOut,
    stepPage,
    closeSearch,
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
    removeSelected,
    escapeEdit,
  })
  handlersRef.current = {
    openPrint,
    zoomIn,
    zoomOut,
    stepPage,
    closeSearch,
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
    removeSelected,
    escapeEdit,
  }
  const uiRef = useRef({ searchOpen, sidebar, editing, selectedId })
  uiRef.current = { searchOpen, sidebar, editing, selectedId }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      if (target instanceof Element && target.closest('dialog')) return
      const typing =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (event.key === 'Escape') {
        if (uiRef.current.searchOpen) handlersRef.current.closeSearch()
        else if (uiRef.current.editing) handlersRef.current.escapeEdit()
        else if (uiRef.current.sidebar) setSidebar(null)
        return
      }
      if (typing) return
      const mod = event.ctrlKey || event.metaKey
      if (uiRef.current.editing) {
        if (mod && (event.key === 'z' || event.key === 'Z')) {
          event.preventDefault()
          if (event.shiftKey) handlersRef.current.redo()
          else handlersRef.current.undo()
          return
        }
        if (mod && (event.key === 'y' || event.key === 'Y')) {
          event.preventDefault()
          handlersRef.current.redo()
          return
        }
        if (
          (event.key === 'Delete' || event.key === 'Backspace') &&
          uiRef.current.selectedId
        ) {
          event.preventDefault()
          handlersRef.current.removeSelected()
          return
        }
      }
      if (mod && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault()
        setSearchOpen(true)
        return
      }
      if (mod && (event.key === 'p' || event.key === 'P')) {
        event.preventDefault()
        handlersRef.current.openPrint()
        return
      }
      if (mod && (event.key === '=' || event.key === '+')) {
        event.preventDefault()
        handlersRef.current.zoomIn()
        return
      }
      if (mod && event.key === '-') {
        event.preventDefault()
        handlersRef.current.zoomOut()
        return
      }
      // 键位表与上游 keyNav.ts 一致（当前 pin 已有，直接复用）。
      const focusInThumbs = !!document.activeElement?.closest?.('.pdf-sidebar-thumbs')
      const action = navAction(event.key, focusInThumbs)
      if (!action) return
      // 交互控件上保留原生行为：空格激活按钮、左右键切换单选项。
      if (
        !focusInThumbs &&
        (event.key === ' ' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
        target instanceof Element &&
        target.closest('button, a, select, [role="button"], [role="radio"], [role="checkbox"]')
      ) return
      const container = containerRef.current
      if (!container) return
      event.preventDefault()
      if (action.type === 'scrollBy') container.scrollBy({ top: action.delta, behavior: 'auto' })
      else if (action.type === 'scrollViewport')
        container.scrollBy({ top: action.dir * container.clientHeight * 0.875, behavior: 'auto' })
      else if (action.type === 'scrollEdge')
        container.scrollTop = action.edge === 'top' ? 0 : container.scrollHeight
      else handlersRef.current.stepPage(action.dir)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 密码对话框提交：updatePassword 由 PDF.js 持有，成功后 promise 继续。
  const submitPassword = (value: string): void => {
    const update = passwordUpdateRef.current
    if (!update) return
    setStatus('loading')
    setWrongPassword(false)
    update(value)
  }

  const cancelPassword = (): void => {
    passwordCancelledRef.current = true
    passwordUpdateRef.current = null
    void taskRef.current?.destroy().catch(() => {})
    taskRef.current = null
    setError(t('passwordCancelled'))
    setStatus('error')
  }

  const toggleSidebar = (mode: 'thumbs' | 'outline'): void => {
    setSidebar((prev) => (prev === mode ? null : mode))
  }

  const failedLabel = useCallback(
    (pageNo: number) => t('pageRenderFailed', { page: pageNo }),
    [t],
  )

  const ready = status === 'ready' && doc !== null && pages.length > 0

  // 从资源面板 / agent open 带过来的定位：就绪后跳一次。
  const initialLocatorVersion = useRef(boot.version)
  const locatorDoneRef = useRef(false)
  useEffect(() => {
    if (locatorDoneRef.current || status !== 'ready' || pages.length === 0) return
    locatorDoneRef.current = true
    const target = searchTarget(boot.locator)
    if (target?.rects.length && boot.version === initialLocatorVersion.current && target.page <= pages.length) {
      previewMatch({ pageIndex: target.page - 1, rects: target.rects, context: '' })
    } else {
      const page = target?.page ?? pageOfLocator(boot.locator)
      if (page > 0) {
        goToPage(page)
        // 上次读到页中：行内比例还原；等一帧让行宽/行高按当前缩放落定。
        const frac = initial.frac
        if (frac > 0) {
          window.requestAnimationFrame(() => {
            const el = pageElsRef.current.get(page)
            const rowEl = el?.parentElement
            const container = containerRef.current
            if (!el || !rowEl || !container) return
            const rowTop = container.scrollTop + (el.getBoundingClientRect().top - container.getBoundingClientRect().top)
            container.scrollTop = Math.max(0, rowTop + offsetOf(frac, rowEl.offsetHeight) - 80)
          })
        }
      }
    }
  }, [status, pages.length, boot.locator, boot.version, goToPage, previewMatch, initial.frac])

  const statusText = printProgress
    ? t('printProgress', { done: printProgress.done, total: printProgress.total })
    : reloading
      ? t('reloading')
      : toast

  const ocrRunning = ocrProgress?.state === 'running'

  return (
    <div className="pdf-app">
      {ready && doc && (
        <Ribbon
          name={boot.data.name}
          current={current}
          numPages={pages.length}
          scale={scale}
          fit={fit}
          sidebar={sidebar}
          spread={spread}
          nightMode={nightMode}
          handPan={handPan}
          searching={searchOpen}
          ocrRunning={ocrRunning}
          busy={busy || editBusy}
          canSaveCopy={boot.data.size <= SAVE_COPY_LIMIT}
          editing={editing}
          tab={ribbonTab}
          tool={tool}
          style={editStyle}
          canUndo={canUndo(editState)}
          canRedo={canRedo(editState)}
          selected={selectedId !== null}
          editCount={editState.edits.length}
          commentCount={commentCount}
          attachmentCount={attachmentRows.length}
          formCount={formFields.length}
          flattenForms={flattenForms}
          t={t}
          onTab={switchRibbonTab}
          onSaveCopy={() => void doSaveCopy()}
          onPrint={openPrint}
          onCopyText={() => void doCopyText()}
          onExportText={() => void doExportText('txt')}
          onExportMarkdown={() => void doExportText('md')}
          onExportImage={() => setExportImagesOpen(true)}
          onSearch={() => setSearchOpen((prev) => !prev)}
          onCompare={() => {
            setCompareOpen((value) => !value)
            setCommentsOpen(false)
            setAttachmentsOpen(false)
          }}
          onOcr={() => setOcrOpen(true)}
          onProperties={() => setPropsOpen(true)}
          onAttachments={() => {
            setAttachmentsOpen((value) => !value)
            setCommentsOpen(false)
            setEditing(true)
            setRibbonTab('annotate')
          }}
          onComments={() => {
            setCommentsOpen((value) => !value)
            setAttachmentsOpen(false)
            setEditing(true)
            setRibbonTab('annotate')
          }}
          onRedact={() => setRedactOpen(true)}
          onPages={() => setPageOpsOpen(true)}
          onBates={() => setBatesOpen(true)}
          onForms={() => {
            setFormOpen(true)
            setTool('form')
            setEditing(true)
            setRibbonTab('fillForm')
          }}
          onFormDesign={() => {
            setFormDesignOpen(true)
            setEditing(true)
            setRibbonTab('formDesign')
          }}
          onMeasureScale={() => setMeasureOpen(true)}
          onStamp={() => setStampOpen(true)}
          onSignature={() => setSignatureOpen(true)}
          onImage={() => setImageOpen(true)}
          onTool={chooseTool}
          onStyle={(patch) => setEditStyle((previous) => ({ ...previous, ...patch }))}
          onUndo={() => dispatch({ type: 'undo' })}
          onRedo={() => dispatch({ type: 'redo' })}
          onDelete={removeSelected}
          onFlatten={setFlattenForms}
          onGoTo={goToPage}
          onStep={stepPage}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          onFit={(mode) => {
            fitAnchorRef.current = currentRef.current
            setFit(mode)
          }}
          onRotate={() => setViewRotation((prev) => (prev + 90) % 360)}
          onToggleSpread={() => setSpread((prev) => (prev === 2 ? 1 : 2))}
          onToggleNight={toggleNight}
          onToggleHand={toggleHand}
          onSidebar={toggleSidebar}
        />
      )}

      {stampOpen && (
        <StampDialog
          t={t}
          onClose={() => setStampOpen(false)}
          onPick={(preset) => {
            chooseTool('stamp')
            setPendingPlacement({ kind: 'stamp', preset })
            setStampOpen(false)
          }}
        />
      )}

      {signatureOpen && (
        <SignatureDialog
          t={t}
          onClose={() => setSignatureOpen(false)}
          onApply={(draft: SignatureDraft) => {
            chooseTool('signature')
            setPendingPlacement({ kind: 'signature', ...draft })
            setSignatureOpen(false)
          }}
        />
      )}

      {imageOpen && (
        <ImageInsertDialog
          t={t}
          onClose={() => setImageOpen(false)}
          onPick={(image, cover) => {
            chooseTool('image')
            setPendingPlacement({ kind: 'image', dataUrl: image.dataUrl, name: 'image', cover })
            setImageOpen(false)
          }}
        />
      )}

      {measureOpen && (
        <MeasureScaleDialog
          scale={measureScale}
          t={t}
          onApply={(next) => {
            setMeasureScale(next)
            setMeasureOpen(false)
          }}
          onClose={() => setMeasureOpen(false)}
        />
      )}

      {batesOpen && (
        <BatesDialog
          initial={batesOptions ?? DEFAULT_BATES}
          t={t}
          onApply={(next) => {
            setBatesOptions(next)
            setBatesOpen(false)
          }}
          onClose={() => setBatesOpen(false)}
        />
      )}

      {propsOpen && (
        <PropertiesDialog
          initial={metaForm}
          t={t}
          onApply={(next) => {
            setMetaForm(next)
            setMetaDirty(true)
            setPropsOpen(false)
          }}
          onClose={() => setPropsOpen(false)}
        />
      )}

      {formOpen && (
        <FormFieldsDialog
          fields={formFields}
          values={editState.form}
          t={t}
          onValue={(value: FormValue) => dispatch({ type: 'form', value })}
          onClose={() => setFormOpen(false)}
        />
      )}

      {exportImagesOpen && doc && (
        <ExportImagesDialog
          current={current}
          total={pages.length}
          t={t}
          onClose={() => setExportImagesOpen(false)}
          onApply={(request) => {
            setExportImagesOpen(false)
            void runExportImages(request)
          }}
        />
      )}

      {formDesignOpen && (
        <FormDesignDialog
          t={t}
          onClose={() => setFormDesignOpen(false)}
          onApply={(spec) => {
            setPendingPlacement({ kind: 'formfield', spec })
            setTool('formfield')
            setFormDesignOpen(false)
          }}
        />
      )}

      {redactOpen && doc && (
        <RedactDialog
          doc={doc}
          style={editStyle}
          author={editState.author}
          t={t}
          onApply={(edits: PdfEdit[]) => {
            dispatch({ type: 'addMany', edits })
            setRedactOpen(false)
          }}
          onClose={() => setRedactOpen(false)}
        />
      )}

      {linkDraft && (
        <LinkDialog
          pageCount={pages.length}
          t={t}
          onClose={() => setLinkDraft(null)}
          onApply={(target: LinkTarget) => {
            const draft = linkDraft
            setLinkDraft(null)
            if (!draft) return
            dispatch({
              type: 'add',
              edit: {
                id: newEditId('link'),
                kind: 'link',
                page: draft.page,
                author: editState.author,
                createdAt: Date.now(),
                style: { ...editStyle },
                rect: draft.rect,
                ...('url' in target ? { url: target.url } : { destPage: target.destPage }),
              },
            })
          }}
        />
      )}

      {pageOpsOpen && (
        <PageOpsDialog
          numPages={pages.length}
          t={t}
          onApply={(ops: PageOp[], extras: MergeSource[]) => void runPageOps(ops, extras)}
          onExtract={(selected) => void extractPages(selected)}
          onClose={() => setPageOpsOpen(false)}
        />
      )}

      {ocrOpen && doc && (
        <OcrDialog current={current} total={doc.numPages} t={t}
          onClose={() => setOcrOpen(false)} onStart={(range) => void runOcr(range)} />
      )}

      {printOpen && doc && (
        <PrintDialog
          doc={doc}
          numPages={pages.length}
          current={current}
          boxes={printBoxes}
          t={t}
          onClose={() => setPrintOpen(false)}
          onPrint={startPrint}
        />
      )}

      {ocrProgress && (
        <div className="pdf-banner" role="status">
          <span>
            {ocrRunning ? t('ocrProgress', { done: ocrProgress.done, total: ocrProgress.total }) : (
              [
                ocrProgress.state === 'cancelled' ? t('ocrCancelled') : '',
                ocrProgress.state === 'unavailable' ? t('ocrUnavailable') : '',
                ocrProgress.done || ocrProgress.state === 'finished' ? t('ocrResult', {
                  recognized: ocrProgress.recognized, native: ocrProgress.native, empty: ocrProgress.empty,
                }) : '',
                ocrProgress.failed.length ? t('ocrFailedPages', { pages: ocrProgress.failed.join(', ') }) : '',
              ].filter(Boolean).join(' · ')
            )}
          </span>
          {ocrRunning ? (
            <button className="pdf-btn pdf-btn-text" type="button" onClick={() => ocrJobRef.current?.abort()}>{t('ocrCancel')}</button>
          ) : (
            <>
              {ocrProgress.recognized > 0 && (
                <button
                  type="button"
                  className="pdf-btn pdf-btn-text"
                  onClick={() => {
                    const lines = ocrBakeLines(ocrPages)
                    setOcrBakes(lines)
                    showToast(t('ocrBakeQueued', { count: lines.length }))
                  }}
                >
                  {t('ocrBake')}
                </button>
              )}
              <button className="pdf-banner-close" type="button" aria-label={t('dismiss')} onClick={() => setOcrProgress(null)}>×</button>
            </>
          )}
        </div>
      )}

      {printPending && (
        <ManualDuplexDialog
          sheets={printPending.pages.length}
          t={t}
          onCancel={() => setPrintPending(null)}
          onContinue={() => {
            const pending = printPending
            setPrintPending(null)
            if (pending) void runPrint(pending.pages, pending.setup)
          }}
        />
      )}

      {warnings.includes('metadata') && (
        <div className="pdf-banner" role="status">
          <span>{t('largeFileMetadata')}</span>
          <button
            type="button"
            className="pdf-banner-close"
            onClick={() => setWarnings((prev) => prev.filter((item) => item !== 'metadata'))}
            aria-label={t('dismiss')}
          >
            ×
          </button>
        </div>
      )}

      {externalVersion !== null && (
        <div className="pdf-banner pdf-banner-warn" role="status">
          <span>{t('fileUpdated')}</span>
          <button
            type="button"
            className="pdf-btn pdf-btn-text"
            onClick={() => void reloadDocument()}
            disabled={reloading}
          >
            {reloading ? t('reloading') : t('reload')}
          </button>
          <button
            type="button"
            className="pdf-banner-close"
            onClick={() => setExternalVersion(null)}
            aria-label={t('dismiss')}
          >
            ×
          </button>
        </div>
      )}

      {searchOpen && ready && (
        <SearchBar
          query={query}
          onQuery={setQuery}
          matchCase={matchCase}
          wholeWord={wholeWord}
          onToggleCase={() => setMatchCase((prev) => !prev)}
          onToggleWord={() => setWholeWord((prev) => !prev)}
          indexing={indexing}
          progress={indexProgress}
          results={matches}
          index={matchIndex}
          total={matches.length}
          notice={searchNotice}
          onNext={() => gotoMatch(1)}
          onPrev={() => gotoMatch(-1)}
          onSelect={(match, index) => {
            setMatchIndex(index)
            previewMatch(match)
          }}
          onClose={closeSearch}
          t={t}
        />
      )}

      <div className="pdf-body">
        {ready && doc && sidebar && (
          <Sidebar
            mode={sidebar}
            doc={doc}
            numPages={pages.length}
            current={current}
            outline={outline}
            outlineGenerated={outlineGenerated}
            outlineLoading={outlineLoading}
            outlineError={outlineError}
            onSelectPage={goToPage}
            onSelectOutline={goToPage}
            t={t}
          />
        )}

        <div
          className={`pdf-scroll${nightMode ? ' pdf-night' : ''}${handPan && !editing ? ' pdf-hand' : ''}`}
          ref={containerRef}
          onScroll={onScroll}
          tabIndex={0}
          aria-label="PDF"
        >
          {ready && doc && (
            <div className="pdf-pages" ref={pagesRef}>
              {rows.map((row, rowIndex) => (
                <div
                  className="pdf-row"
                  key={`row-${rowIndex}-${row[0] ?? 0}`}
                  style={{ gap: PAGE_GAP, marginBottom: PAGE_GAP }}
                >
                  {row.map((pageNo) => {
                    const index = pageNo - 1
                    const geom = pages[index]
                    if (!geom) return null
                    const displayGeom = withViewRotation(geom, viewRotation)
                    const highlights =
                      activeMatch && activeMatch.pageIndex === index ? activeMatch.rects : undefined
                    return (
                      <div
                        className="pdf-page-slot"
                        key={pageNo}
                        ref={setItemRef(index)}
                        data-idx={index}
                      >
                        <PdfPage
                          doc={doc}
                          pageNo={pageNo}
                          geom={displayGeom}
                          scale={scale}
                          viewRotation={viewRotation}
                          visible={visible.has(index)}
                          ocr={ocrPages.get(pageNo)}
                          {...(highlights ? { highlights } : {})}
                          overlay={
                            editing ? (
                              <EditLayer
                                page={pageNo}
                                geom={displayGeom}
                                scale={scale}
                                width={Math.max(1, Math.round(geomDispSize(displayGeom).width * scale))}
                                height={Math.max(1, Math.round(geomDispSize(displayGeom).height * scale))}
                                tool={tool}
                                style={editStyle}
                                author={editState.author}
                                edits={editState.edits}
                                selectedId={selectedId}
                                pending={pendingPlacement}
                                measureScale={measureScale}
                                formFields={formFields}
                                formValues={editState.form}
                                formActive={formOpen || tool === 'form'}
                                onSelect={setSelectedId}
                                onAdd={(edit) => dispatch({ type: 'add', edit })}
                                onReplace={(edit) => dispatch({ type: 'replace', edit })}
                                onUpdate={(id, patch) => dispatch({ type: 'update', id, patch })}
                                onRemove={(id) => {
                                  dispatch({ type: 'remove', id })
                                  setSelectedId((current) => (current === id ? null : current))
                                }}
                                onForm={(value) => dispatch({ type: 'form', value })}
                                onConsumePending={() => {
                                  setPendingPlacement(null)
                                  setTool('select')
                                }}
                                onRequestLink={(rect) => setLinkDraft({ page: pageNo, rect })}
                                t={t}
                              />
                            ) : undefined
                          }
                          onGeom={handleGeom}
                          registerEl={registerEl}
                          onGoToDest={(dest) => void onGoToDest(dest)}
                          failedLabel={failedLabel}
                        />
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          )}
          {status === 'loading' && (
            <div className="pdf-loading" role="status">
              <div className="pdf-spinner" aria-hidden="true" />
              <p>{loadProgress > 0 ? t('loadingProgress', { percent: loadProgress }) : t('loading')}</p>
            </div>
          )}
        </div>

        {compareOpen && (
          <ComparePanel
            result={compareResult}
            otherName={compareName}
            busy={compareBusy}
            swapped={compareSwapped}
            t={t}
            onPick={(file) => void pickCompareFile(file)}
            onSwap={toggleCompareSwap}
            onClear={clearCompare}
            onGoToPage={(pageIndex) => goToPage(pageIndex + 1)}
            onClose={closeCompare}
          />
        )}

        {attachmentsOpen && (
          <AttachmentsPanel
            rows={attachmentRows}
            t={t}
            onAdd={(files) => void addAttachments(files)}
            onExport={(row) => void exportAttachment(row)}
            onToggleRemove={toggleAttachmentRemove}
            onClose={() => setAttachmentsOpen(false)}
          />
        )}

        {commentsOpen && (
          <CommentsPanel
            edits={editState.edits}
            saved={savedAnnotations}
            savedBusy={savedAnnotsBusy}
            savedTruncated={savedAnnotsTruncated}
            t={t}
            onFocus={focusComment}
            onFocusSavedPage={(page) => goToPage(page)}
            onUpdate={updateComment}
            onDelete={deleteComment}
            onReply={replyToComment}
            onExport={exportCommentFile}
            onClose={() => setCommentsOpen(false)}
          />
        )}
      </div>

      {status === 'error' && (
        <EmptyState
          title={t('emptyTitle')}
          hint={t('emptyHint')}
          {...(error ? { detail: error } : {})}
          retryLabel={t('retry')}
          onRetry={() => void retry()}
        />
      )}

      {status === 'password' && (
        <PasswordDialog
          wrong={wrongPassword}
          hint={t('passwordHint')}
          onSubmit={submitPassword}
          onCancel={cancelPassword}
          t={t}
        />
      )}

      {statusText && (
        <div className="pdf-status" role="status">
          {statusText}
        </div>
      )}
    </div>
  )
}
