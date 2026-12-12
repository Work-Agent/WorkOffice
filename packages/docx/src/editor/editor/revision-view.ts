import type { Block, NoteRun, Run, TableModel } from '@genoffice/docx-engine'
import type { RevisionRange } from './revisions'

/**
 * Word's Markup views: Simple Markup (final text + changed-line bars), All
 * Markup (inline revisions), No Markup (as accepted), Original (as rejected).
 */
export type RevisionDisplayMode = 'simple' | 'all' | 'none' | 'original'

const HIDDEN_AS_ACCEPTED = new Set<RevisionRange['kind']>([
  'del',
  'both',
  'moveFrom',
  'rowDel',
  'cellDel',
  'blockDel',
])
const HIDDEN_AS_REJECTED = new Set<RevisionRange['kind']>([
  'ins',
  'both',
  'moveTo',
  'rowIns',
  'cellIns',
  'blockIns',
])

/** the revision's text leaves the flow in this view (navigation must fall back to All Markup) */
export function revisionHiddenIn(mode: RevisionDisplayMode, kind: RevisionRange['kind']): boolean {
  if (mode === 'all') return false
  if (mode === 'original') return HIDDEN_AS_REJECTED.has(kind)
  return HIDDEN_AS_ACCEPTED.has(kind)
}

/**
 * Word opens a document that carries tracked changes in Simple Markup; a view
 * the user picked explicitly this session wins over that default.
 */
export function initialMarkupMode(
  current: RevisionDisplayMode,
  userPicked: boolean,
  hasRevisions: boolean,
): RevisionDisplayMode {
  if (userPicked || !hasRevisions) return current
  return current === 'all' ? 'simple' : current
}

function tableHasRevisions(table: TableModel): boolean {
  if (table.rowRevisions?.some((r) => r)) return true
  for (const row of table.rows) {
    for (const cell of row) {
      if (cell.cellRevision) return true
      for (const p of cell.richParas ?? []) {
        if (p.runs.some((r) => r.ins || r.del || r.rPrChange)) return true
      }
      if (cell.nestedTables?.some(tableHasRevisions)) return true
    }
  }
  return false
}

/** any w:ins / w:del / w:rPrChange / w:pPrChange (incl. moves, row/cell/block revisions) in the parsed body */
export function blocksHaveRevisions(blocks: Block[]): boolean {
  for (const b of blocks) {
    if (b.pPrChangeInfo || b.paraMarkDel || b.paraMarkIns || b.moveRevision || b.blockRevision)
      return true
    if (b.runs?.some((r) => r.ins || r.del || r.rPrChange)) return true
    if (b.table && tableHasRevisions(b.table)) return true
  }
  return false
}

/** a run outside the main editor (note, header/footer, textbox) leaves the view in this mode */
export function runHiddenIn(mode: RevisionDisplayMode, run: Pick<Run, 'ins' | 'del'>): boolean {
  if (mode === 'all') return false
  if (mode === 'original') return !!run.ins && !run.del
  return !!run.del
}

/** note display runs as the view shows them (the measurement host sits outside the mode root) */
export function noteRunsInView(
  mode: RevisionDisplayMode,
  richParas: NoteRun[][] | undefined,
): NoteRun[][] | undefined {
  if (mode === 'all' || !richParas) return richParas
  return richParas.map((para) => para.filter((r) => !runHiddenIn(mode, r)))
}

/** the Markup view the app root currently carries (rev-display-* class, All when absent) */
export function currentRevisionDisplay(): RevisionDisplayMode {
  if (typeof document === 'undefined') return 'all'
  const root = document.querySelector('.app')
  for (const mode of ['none', 'simple', 'original'] as const) {
    if (root?.classList.contains(`rev-display-${mode}`)) return mode
  }
  return 'all'
}

/**
 * Word's Show Markup → Balloons: revisions (deletions + format changes +
 * comments in balloons), inline (no balloons; comments as [initials N]
 * markers), comments (Word 的默认：只把批注与格式修订放进气球)。
 */
export type BalloonMode = 'revisions' | 'inline' | 'comments'

export const DEFAULT_BALLOON_MODE: BalloonMode = 'comments'
export const BALLOON_MODE_KEY = 'aidocs.balloonMode'

export function loadBalloonMode(): BalloonMode {
  if (typeof localStorage === 'undefined') return DEFAULT_BALLOON_MODE
  const v = localStorage.getItem(BALLOON_MODE_KEY)
  return v === 'revisions' || v === 'inline' || v === 'comments' ? v : DEFAULT_BALLOON_MODE
}

export type BalloonRevKind = 'del' | 'fmt'

/** which balloon a tracked-change range would get: deletions leave the flow, property changes are 'fmt' */
export function balloonKindOf(kind: string): BalloonRevKind | null {
  if (kind.endsWith('Change') || kind === 'cellMerge') return 'fmt'
  return /^(del|paraMarkDel|moveFrom|rowDel|cellDel|blockDel)$/.test(kind) ? 'del' : null
}

/** tracked-revision balloon kinds the margin shows in this mode */
export function balloonRevKinds(mode: BalloonMode): ReadonlySet<BalloonRevKind> {
  if (mode === 'revisions') return new Set(['del', 'fmt'])
  if (mode === 'comments') return new Set(['fmt'])
  return new Set()
}

/** the balloon mode the app root currently carries (data-balloons; absent outside All Markup print layout) */
export function currentBalloonMode(root: Element | null): BalloonMode | null {
  const v = root?.closest('[data-balloons]')?.getAttribute('data-balloons')
  return v === 'revisions' || v === 'inline' || v === 'comments' ? v : null
}
