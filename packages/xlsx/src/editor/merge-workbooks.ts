/**
 * Merge workbooks: pick one or more spreadsheet files and append every sheet
 * to the current workbook.
 *
 * Each source opens as a secondary sidecar session (the tab's own session
 * stays untouched); cells arrive through the same readWorkbookRange pipeline
 * the streaming loader uses, and land via journaled commands — the sheet
 * addition and its content both persist through the existing save plan
 * (SheetEditPlan.additions + journaled cell edits). Formulas import as their
 * cached computed VALUES in this version: source references would point at
 * sheets/files that don't exist here, and cross-file reference resolution is
 * its own feature.
 */
import { CellValueType, ICommandService } from '@univerjs/core'
import type { ICellData, IRange, Nullable } from '@univerjs/core'
import { AddWorksheetMergeCommand, InsertSheetCommand } from '@univerjs/sheets'
import type { WorkbookFile } from '../shared/desktop-api'
import type { CellLike } from '@xlsx/shared/sheet-types'
import { cellStyleFields } from '@xlsx/shared/local-cell-style'
import { t } from './i18n/locale'
import type { LazyWorkbookState, UniverRuntime } from './univer-state'
import { toUniverStyle, workbookStructureLocked } from './univer-sync'
import { mergeSourceSheetsFor } from './workstudio-host'

/// Stay under the IPC schema's MAX_RANGE_CELLS (100k) with headroom.
const READ_CHUNK_CELLS = 90_000
const SET_RANGE_VALUES_COMMAND = 'sheet.command.set-range-values'
const SET_COL_WIDTH_COMMAND = 'sheet.command.set-worksheet-col-width'
const SET_ROW_HEIGHT_COMMAND = 'sheet.command.set-row-height'

export interface MergeWorkbooksDeps {
  runtime: UniverRuntime
  lazyWorkbookRef: { readonly current: LazyWorkbookState | null }
  setMessage: (message: string) => void
}

/** Excel's sheet-name cap; the save path's sheetNameSchema enforces the same limit. */
const SHEET_NAME_MAX = 31

/**
 * "Name" → "Name (2)" → "Name (3)" against the taken set (case-insensitive like
 * Excel). A suffixed candidate stays within Excel's 31-character cap: the base
 * is trimmed to make room (a 30-char name that collides becomes "…26 chars (2)"),
 * since an over-long name would pass the grid but fail the whole workbook save.
 */
export function dedupeSheetName(name: string, taken: ReadonlySet<string>): string {
  const lower = new Set([...taken].map((entry) => entry.toLowerCase()))
  if (!lower.has(name.toLowerCase())) return name
  for (let n = 2; ; n += 1) {
    const suffix = ` (${n})`
    // the cut may expose trailing whitespace or an apostrophe (illegal at a sheet name's end)
    const base = name.slice(0, SHEET_NAME_MAX - suffix.length).replace(/[\s']+$/, '')
    const candidate = `${base}${suffix}`
    if (!lower.has(candidate.toLowerCase())) return candidate
  }
}

/** rows per read chunk so rows × columns stays under the IPC cell cap */
export function chunkRowsFor(columnCount: number): number {
  return Math.max(1, Math.floor(READ_CHUNK_CELLS / Math.max(1, columnCount)))
}

type CellMatrix = Record<number, Record<number, ICellData>>

interface ImportedSheet {
  readonly name: string
  readonly rowCount: number
  readonly columnCount: number
  readonly matrix: CellMatrix
  readonly cellCount: number
  readonly merges: IRange[]
  readonly rowHeights: { row: number; height: number }[]
  readonly columnWidths: { startColumn: number; endColumn: number; width: number }[]
}

async function readSourceSheet(
  file: WorkbookFile,
  sheet: WorkbookFile['sheets'][number],
): Promise<ImportedSheet> {
  const source = mergeSourceSheetsFor(file.sessionId)?.find((candidate) => candidate.id === sheet.id)
  if (!source) throw new Error(t('appMergeWorkbooksFailed'))
  const matrix: CellMatrix = {}
  const merges: IRange[] = []
  const rowHeights: { row: number; height: number }[] = []
  let cellCount = 0
  let maxRow = 0
  let maxColumn = 0
  const addressOf = (ref: string): { row: number; column: number } | null => {
    const match = /^([A-Z]+)(\d+)$/i.exec(ref)
    if (!match) return null
    let column = 0
    for (const ch of match[1]!.toUpperCase()) column = column * 26 + (ch.charCodeAt(0) - 64)
    return { row: Number(match[2]) - 1, column: column - 1 }
  }
  const cellOf = (cell: CellLike | undefined): ICellData => {
    const target: ICellData = {}
    if (cell?.style) target.s = toUniverStyle(cellStyleFields(cell.style) as never)
    const value = cell?.value
    if (typeof value === 'string') {
      target.v = value
      target.t = CellValueType.STRING
    } else if (value !== null && value !== undefined) {
      target.v = value as ICellData['v']
    }
    return target
  }
  for (const [address, cell] of Object.entries(source.cells)) {
    const pos = addressOf(address)
    if (!pos) continue
    const target = cellOf(cell)
    if (target.v === undefined && target.s === undefined) continue
    ;(matrix[pos.row] ??= {})[pos.column] = target
    maxRow = Math.max(maxRow, pos.row)
    maxColumn = Math.max(maxColumn, pos.column)
    cellCount += 1
  }
  for (const [address, style] of Object.entries(source.formats ?? {})) {
    if (source.cells[address]) continue
    const pos = addressOf(address)
    if (!pos) continue
    ;(matrix[pos.row] ??= {})[pos.column] = { s: toUniverStyle(cellStyleFields(style) as never) }
    maxRow = Math.max(maxRow, pos.row)
    maxColumn = Math.max(maxColumn, pos.column)
  }
  for (const merge of source.merges ?? []) {
    const [from, to = from] = merge.split(':')
    const start = addressOf(from ?? '')
    const end = addressOf(to)
    if (!start || !end) continue
    merges.push({
      startRow: Math.min(start.row, end.row),
      endRow: Math.max(start.row, end.row),
      startColumn: Math.min(start.column, end.column),
      endColumn: Math.max(start.column, end.column),
    })
  }
  for (const [label, height] of Object.entries(source.rowHeights ?? {})) {
    const row = Number(label) - 1
    if (Number.isFinite(row) && row >= 0) rowHeights.push({ row, height })
  }
  const columnWidths = Object.entries(source.colWidths ?? {})
    .map(([label, width]) => {
      const column = addressOf(`${label}1`)?.column
      return column === undefined ? null : { startColumn: column, endColumn: column, width }
    })
    .filter((entry): entry is { startColumn: number; endColumn: number; width: number } => !!entry)
  return {
    name: sheet.name,
    rowCount: Math.max(source.gridRows ?? 0, maxRow + 1, 1),
    columnCount: Math.max(source.gridColumns ?? 0, maxColumn + 1, 1),
    matrix,
    cellCount,
    merges,
    rowHeights,
    columnWidths,
  }
}

/** split the sheet's matrix into row bands so no single mutation is huge */
function matrixBands(matrix: CellMatrix, bandRows: number): CellMatrix[] {
  const bands = new Map<number, CellMatrix>()
  for (const [rowKey, rowValue] of Object.entries(matrix)) {
    const row = Number(rowKey)
    const band = Math.floor(row / bandRows)
    ;(bands.get(band) ?? bands.set(band, {}).get(band)!)[row] = rowValue
  }
  return [...bands.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value)
}

function boundsOf(matrix: CellMatrix): IRange | null {
  let startRow = Infinity
  let endRow = -1
  let startColumn = Infinity
  let endColumn = -1
  for (const [rowKey, rowValue] of Object.entries(matrix)) {
    const row = Number(rowKey)
    startRow = Math.min(startRow, row)
    endRow = Math.max(endRow, row)
    for (const columnKey of Object.keys(rowValue)) {
      const column = Number(columnKey)
      startColumn = Math.min(startColumn, column)
      endColumn = Math.max(endColumn, column)
    }
  }
  if (endRow < 0) return null
  return { startRow, endRow, startColumn, endColumn }
}

export interface MergeSourcesResult {
  importedSheets: number
  files: number
  /** final (deduped) names of the sheets created in the current workbook */
  sheetNames: string[]
}

/** Core import loop over already-opened source sessions; closes them when done. */
export async function mergeSourcesIntoCurrent(
  deps: MergeWorkbooksDeps,
  sources: WorkbookFile[],
): Promise<MergeSourcesResult> {
  const { runtime, setMessage } = deps
  try {
    const workbook = runtime.univerAPI.getActiveWorkbook()
    if (!workbook) throw new Error(t('appMergeWorkbooksFailed'))
    const commandService = runtime.univer.__getInjector().get(ICommandService)
    const unitId = workbook.getId()
    const taken = new Set<string>(workbook.getSheets().map((sheet) => sheet.getSheetName()))
    const sheetNames: string[] = []
    let importedSheets = 0
    for (const file of sources) {
      for (const sheetMeta of file.sheets) {
        setMessage(t('appMergeWorkbooksReading', { file: file.name, sheet: sheetMeta.name }))
        const imported = await readSourceSheet(file, sheetMeta)
        const name = dedupeSheetName(imported.name, taken)
        taken.add(name)
        sheetNames.push(name)
        const sheetId = `merge-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`
        const inserted = await commandService.executeCommand(InsertSheetCommand.id, {
          unitId,
          index: workbook.getSheets().length,
          sheet: {
            id: sheetId,
            name,
            rowCount: Math.max(1000, imported.rowCount + 100),
            columnCount: Math.max(26, imported.columnCount + 5),
          },
        })
        if (!inserted) throw new Error(t('appMergeWorkbooksInsertFailed', { sheet: name }))
        const bandRows = chunkRowsFor(Math.max(1, imported.columnCount))
        for (const band of matrixBands(imported.matrix, bandRows)) {
          const bounds = boundsOf(band)
          if (!bounds) continue
          await commandService.executeCommand(SET_RANGE_VALUES_COMMAND, {
            unitId,
            subUnitId: sheetId,
            range: bounds,
            value: band as Nullable<Record<number, Record<number, ICellData>>>,
          })
        }
        for (const width of imported.columnWidths) {
          await commandService.executeCommand(SET_COL_WIDTH_COMMAND, {
            unitId,
            subUnitId: sheetId,
            ranges: [
              {
                startRow: 0,
                endRow: 0,
                startColumn: width.startColumn,
                endColumn: width.endColumn,
                rangeType: 2,
              },
            ],
            width: width.width,
          })
        }
        for (const rowHeight of imported.rowHeights) {
          await commandService.executeCommand(SET_ROW_HEIGHT_COMMAND, {
            unitId,
            subUnitId: sheetId,
            ranges: [
              {
                startRow: rowHeight.row,
                endRow: rowHeight.row,
                startColumn: 0,
                endColumn: 0,
                rangeType: 1,
              },
            ],
            value: rowHeight.height,
          })
        }
        if (imported.merges.length > 0) {
          await commandService.executeCommand(AddWorksheetMergeCommand.id, {
            unitId,
            subUnitId: sheetId,
            selections: imported.merges,
            defaultMerge: true,
          })
        }
        importedSheets += 1
      }
    }
    setMessage(t('appMergeWorkbooksDone', { sheets: importedSheets, files: sources.length }))
    return { importedSheets, files: sources.length, sheetNames }
  } finally {
    for (const file of sources) {
      void window.desktopApi.closeWorkbook(file.sessionId).catch(() => {})
    }
  }
}

/** Ribbon entry point: multi-file picker, then the shared import core. */
export async function mergeWorkbooksIntoCurrent(deps: MergeWorkbooksDeps): Promise<void> {
  const { lazyWorkbookRef, setMessage } = deps
  if (workbookStructureLocked(lazyWorkbookRef.current)) {
    setMessage(t('appMergeWorkbooksLocked'))
    return
  }
  setMessage(t('appMergeWorkbooksPicking'))
  try {
    const sources = await window.desktopApi.selectWorkbooksForMerge()
    if (!sources || sources.length === 0) {
      setMessage(t('appOpenCanceled'))
      return
    }
    await mergeSourcesIntoCurrent(deps, sources)
  } catch (error: unknown) {
    setMessage(error instanceof Error ? error.message : t('appMergeWorkbooksFailed'))
  }
}

/** AI entry point: open explicit attachment paths and run the shared core. */
export async function mergeAttachedWorkbooks(
  deps: MergeWorkbooksDeps,
  paths: string[],
): Promise<MergeSourcesResult> {
  if (workbookStructureLocked(deps.lazyWorkbookRef.current)) {
    throw new Error(t('appMergeWorkbooksLocked'))
  }
  const sources = await window.desktopApi.openWorkbooksForMerge(paths)
  if (!sources || sources.length === 0) throw new Error(t('appMergeWorkbooksFailed'))
  return mergeSourcesIntoCurrent(deps, sources)
}
