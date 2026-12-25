import { parseRange } from '@genoffice/xlsx-gateway/domain/cell-address'
import { focusWorksheet } from './sheet-focus'
import {
  activateFormulaClosure,
  applyDefinedNames,
  applyFormatPatchToRange,
  applyWorkbookNotes,
  cellValueBounds,
  clearLazyState,
  columnLetter,
  disposeVisuals,
  ensureLazyRangeLoaded,
  formulaClosureStatus,
  journalRangeSnapshot,
  lazyWorkbookCellReader,
  loadSnapshotIntoUniver,
  loadVisibleRange,
  getScrollAnchor,
  loadWorkbookSkeleton,
  matrixBounds,
  modelCellValue,
  navigateToAnchor,
  workbookStructureLocked,
  queueFormulaRecalc,
  queueSparklineInstall,
  resolveRenderedSheetId,
  recalcOverBudgetAtOpen,
  RECALC_MAX_FAILURES,
  queueVisualInstall,
  sheetOutline,
  syncUniver,
  univerDefinedNames,
  installFindRevealFix,
  installInjectorResolutionGuard,
  installWrapMeasureLifecycle,
  noteSidecarCrash,
} from './univer-sync'
import { installEditorScrollFollow } from './editor-scroll-follow'
import { installCellModeWatch, type CellMode } from './cell-mode'
import { installHeaderEcho } from './header-echo'
import { installGridGrowth } from './grid-growth'
import {
  HELD_FREEZE_MUTATION,
  installSplit,
  isViewSplit,
  type SplitController,
} from './sheet-split'
import {
  panesOfFreeze,
  pinnedColumnBand,
  pinnedPanes,
  pinnedRowBand,
  setSplitPanes,
} from './pinned-panes'
import { installVirtualScrollbar } from './virtual-scrollbar'
// Excel's scrollbar rail; patched at import, before the first sheet renders
import './scrollbar-track'
import { installCanvasResize } from './canvas-resize'
import {
  pollUntilReady,
  runHeadlessRendererExport,
} from '@genoffice/electron-utils/headless-export'
import {
  commitActiveCellEditor,
  installJournalSuppressionUndoFilter,
  installLoadAutoHeightGate,
  journalSuppression,
  lazySheetMeta,
  lazySheetScreenExtent,
  pendingEditsForClose,
  type ActiveCellEditor,
  type ActiveWorkbook,
  type LazyWorkbookState,
  type UniverRuntime,
  type UniverWorksheet,
} from './univer-state'
import { applyChangePlan, planFromOps, type OpExecutorContext } from './op-executor'
import {
  groupSortableOps,
  isSortRangeOp,
  runRangeSorts,
  sortRangeLabel,
} from './range-sort'
import { installSheetsMcpBridge, type McpSheetHandlers } from './mcp-bridge'
import { renameChartRefsForSheet } from './workbook-ops'
import { structuralDeleteFormulaErrorSync } from './plan-operations'
import {
  registerCellFontAliases,
  untilCellFontsLoaded,
  workbookFontFamilies,
} from './cell-font-fallback'
import { isNumericIdentifierText } from './cell-warning'
import { consumePendingUndoCarry, undoStackDepth } from './undo-carry'
import { bumpDocRev, pageTokens } from './page-tokens'
import { createSaveGate, shouldRunSaveTick } from './save-scheduler'
import { currentSettings, autoSaveDefaultApi, saveSettings } from '@xlsx/shared/settings-store'
import {
  looksLikeCsvHeaderRow,
  sortRequestFromSortRangeParams,
  type CsvSortRequest,
} from '@xlsx/shared/csv-sort-request'
import {
  buildSortHeaderProbe,
  expandSortRange,
  normalizeSortRange,
  sortHeaderLabel,
  sortRangesEqual,
  type SortRangeBounds,
} from '@xlsx/shared/sort-range-prompt'
import { usePluginSettings } from './settings-hooks'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  useAutoSavePref,
  ImageViewer,
} from '@genoffice/ui'

import {
  CellValueType,
  getNumfmtParseValueFilter,
  BooleanNumber,
  InterceptorEffectEnum,
  isRealNum,
  IUndoRedoService,
  IUniverInstanceService,
  LocaleType,
  mergeLocales,
  RANGE_TYPE,
  ThemeService,
  UniverInstanceType,
  type ICellData,
  type IRange,
  type IStyleData,
  type Workbook,
} from '@univerjs/core'
import { FormulaExecutedStateType } from '@univerjs/engine-formula'
import { FindReplaceController, IFindReplaceService } from '@univerjs/find-replace'
import { ILayoutService } from '@univerjs/ui'
import { UniverSheetsConditionalFormattingPreset } from '@univerjs/preset-sheets-conditional-formatting'
import UniverPresetSheetsConditionalFormattingEnUS from '@univerjs/preset-sheets-conditional-formatting/locales/en-US'
import '@univerjs/preset-sheets-conditional-formatting/lib/index.css'
import {
  INTERCEPTOR_POINT,
  SheetInterceptorService,
  SheetPermissionCheckController,
  UniverSheetsCorePreset,
} from '@univerjs/preset-sheets-core'
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import { UniverSheetsDataValidationPreset } from '@univerjs/preset-sheets-data-validation'
import UniverPresetSheetsDataValidationEnUS from '@univerjs/preset-sheets-data-validation/locales/en-US'
import '@univerjs/preset-sheets-data-validation/lib/index.css'
import { UniverSheetsDrawingPreset } from '@univerjs/preset-sheets-drawing'
import '@univerjs/preset-sheets-drawing/lib/index.css'
import { UniverSheetsFindReplacePreset } from '@univerjs/preset-sheets-find-replace'
import UniverPresetSheetsFindReplaceEnUS from '@univerjs/preset-sheets-find-replace/locales/en-US'
import '@univerjs/preset-sheets-find-replace/lib/index.css'
import { UniverSheetsFilterPreset } from '@univerjs/preset-sheets-filter'
import UniverPresetSheetsFilterEnUS from '@univerjs/preset-sheets-filter/locales/en-US'
import '@univerjs/preset-sheets-filter/lib/index.css'
import { UniverSheetsNotePreset } from '@univerjs/preset-sheets-note'
import UniverPresetSheetsNoteEnUS from '@univerjs/preset-sheets-note/locales/en-US'
import '@univerjs/preset-sheets-note/lib/index.css'
import { UniverSheetsSortPreset } from '@univerjs/preset-sheets-sort'
import UniverPresetSheetsSortEnUS from '@univerjs/preset-sheets-sort/locales/en-US'
import '@univerjs/preset-sheets-sort/lib/index.css'
import { UniverSheetsTablePreset, UniverSheetsTableUIPlugin } from '@univerjs/preset-sheets-table'
import UniverPresetSheetsTableEnUS from '@univerjs/preset-sheets-table/locales/en-US'
import '@univerjs/preset-sheets-table/lib/index.css'
import { greenTheme } from '@univerjs/themes'
import { createUniver } from './create-univer'
import { planFileTableRegistrations } from './file-tables'
import {
  createTableDefaultRange,
  selectedTableEcho,
  selectedTableEquals,
  type SelectedTableRibbon,
  type TableDesignContext,
} from './table-design-actions'

import { type WorkbookOperation } from '@genoffice/xlsx-gateway/domain/workbook-dsl'
import {
  columnLabel,
  parseAddress,
  rangeCellCount,
} from '@genoffice/xlsx-gateway/domain/cell-address'
import { aggregateWorkbookRange } from './aggregate-range'
import { collectCellFormulaTexts, quadraticFormulaError } from './formula-cost'
import {
  applyChartStateEdit,
  chartSupportsDataLabels,
  chartSupportsSeriesReplace,
  withDefaultBarLabels,
  type CellBounds,
} from '@genoffice/xlsx-gateway/domain/chart-visual'
import { InMemoryWorkbookAdapter } from '@genoffice/xlsx-gateway/domain/in-memory-workbook'
import { cfRuleUnsaveableReason, iconSetSaveable } from '@genoffice/xlsx-gateway/gateway/xlsx-cf'
import { installLazyFindBridge } from './lazy-find'
import { applyDataTable } from './data-table'
import { SpellingDialog } from './SpellingDialog'
import { spellcheckEnabled, storeSpellcheckEnabled } from './spellcheck-pref'
import { startFullLoad, startProgressiveFullLoad } from './full-load'
import {
  autoFullLoadsAtOpen,
  opensInFormulaMode,
  progressiveFullLoadMode,
  workbookCellCounts,
} from './load-budget'
import { AUTO_FULL_LOAD_DELAY_MS } from './app-constants'
import { installReplaceAutoSearch } from './replace-autosearch'
import { FindReplacePanel } from './FindReplacePanel'
import {
  installCrossHighlight,
  loadCrossHighlightPreference,
  storeCrossHighlightPreference,
  type CrossHighlightHandle,
} from './cross-highlight'
import { installOutlineGutter, type OutlineGutterHandle } from './outline-gutter'
import {
  loadRowOutlines,
  outlineSummarySettings,
  showOutlineLevel,
  toggleOutlineGroup,
} from './outline-actions'
import { moveOutlineEntries, shiftOutlineEntries } from './outline-model'
import type { ApplyOutcome, ChangePlan } from '@genoffice/xlsx-gateway/domain/workbook.types'
import type { ActiveSheetInfo } from './workbook-types'
import { findWorkbookCells, selectWorkbookRange } from './workbook-search'
import { mergeWorkbooksIntoCurrent } from './merge-workbooks'
import type {
  ExternalLinkOps,
  ExternalLinkRow,
  MenuAction,
  RecoveryPromptPayload,
  WorkbookConnection,
  WorkbookFile,
  WorkbookVisualObject,
} from '../shared/desktop-api'
import {
  a1RangeToTarget,
  planTableRefresh,
} from '@genoffice/xlsx-gateway/gateway/xlsx-connection-refresh'
import type { StructuralJournalOp } from './edit-journal'
import {
  AUTO_FILL_COMMAND,
  AXIS_ATTR_MUTATIONS,
  BLOCKED_COMMAND_PATTERN,
  CF_MUTATIONS,
  CF_RULE_COMMAND_PATTERN,
  CHAT_STORAGE_KEY,
  COPY_SHEET_COMMAND,
  DEFINED_NAME_MUTATIONS,
  DV_EDIT_COMMAND_PATTERN,
  DV_MUTATIONS,
  EMPTY_CHART_EDITS,
  FILTER_COMMAND_PATTERN,
  FILTER_MUTATIONS,
  initialSnapshot,
  MERGE_MUTATIONS,
  MOVE_RANGE_COMMAND,
  RANGE_SHIFT_COMMAND_PATTERN,
  MOVE_ROWS_COMMAND,
  MOVE_ROWS_MUTATION,
  MOVE_RANGE_MUTATION,
  NOTE_MUTATIONS,
  PERSIST_TOOL_FIELD_MAX,
  pixelsToCharacterWidth,
  REMOVE_NUMFMT_MUTATION,
  REORDER_RANGE_MUTATION,
  ROW_COLUMN_MUTATIONS,
  safeJsonInput,
  SET_FROZEN_MUTATION,
  SET_NUMFMT_MUTATION,
  SET_RIGHT_TO_LEFT_MUTATION,
  TOGGLE_GRIDLINES_MUTATION,
  SET_ZOOM_OPERATION,
  SET_ZOOM_COMMAND,
  OPEN_FILTER_PANEL_OPERATION,
  SET_RANGE_VALUES_MUTATION,
  SET_RANGE_VALUES_COMMAND,
  SHEET_LIFECYCLE_MUTATIONS,
  SORT_COMMAND_PATTERN,
  STRUCTURAL_EDIT_COMMAND_PATTERN,
  STRUCTURE_LOCK_COMMANDS,
} from './app-constants'
import {
  fullLoadGate,
  largestRangeCells,
  rangeHasStreamedFormulas,
  reorderCommandRanges,
  reorderGate,
} from './reorder-gate'
import {
  getActiveSheetInfo as getActiveSheetInfoImpl,
  readCells as readCellsImpl,
  readFormats as readFormatsImpl,
  readSheetFeatures as readSheetFeaturesImpl,
  type WorkbookReadContext,
} from './workbook-readers'
import {
  getSourceRange as getSourceRangeImpl,
  handleCreatePivot as handleCreatePivotImpl,
  handleCreateSlicer as handleCreateSlicerImpl,
  handleEditPivotApply as handleEditPivotApplyImpl,
  handleRefreshPivot as handleRefreshPivotImpl,
  handleCreateTimeline as handleCreateTimelineImpl,
  handleRemoveSlicer as handleRemoveSlicerImpl,
  handleRemoveTimeline as handleRemoveTimelineImpl,
  handleSlicerSelectAll as handleSlicerSelectAllImpl,
  handleSlicerToggle as handleSlicerToggleImpl,
  handleTimelineRange as handleTimelineRangeImpl,
  isSelectionInPivot as isSelectionInPivotImpl,
  pivotEditInitial as pivotEditInitialImpl,
  pivotFieldMembers as pivotFieldMembersImpl,
  pivotFieldOptions as pivotFieldOptionsImpl,
  pivotSelectionKey as pivotSelectionKeyImpl,
  restoreSlicerPanels,
  type PivotActionContext,
  type PivotEditContext,
  type SlicerPickerState,
  type TimelinePickerState,
} from './pivot-actions'
import type { ChartRecommendations } from '@genoffice/xlsx-gateway/domain/chart-recommend'
import {
  cellAtClientPoint,
  handleInsertChart as handleInsertChartImpl,
  handleInsertEquation as handleInsertEquationImpl,
  handleInsertIcon as handleInsertIconImpl,
  handleInsertPictureFile,
  handleInsertScreenshot,
  handleRecommendedCharts as handleRecommendedChartsImpl,
  type VisualActionContext,
} from './visual-actions'
import {
  activeCellLabel as activeCellLabelImpl,
  consolidateDefaultReference as consolidateDefaultReferenceImpl,
  goToReference as goToReferenceImpl,
  handleApplyAdvancedFilter as handleApplyAdvancedFilterImpl,
  handleCreateConsolidate as handleCreateConsolidateImpl,
  handleCreateSubtotal as handleCreateSubtotalImpl,
  handleInsertSymbol as handleInsertSymbolImpl,
  listDefinedNames as listDefinedNamesImpl,
  type DataToolsContext,
} from './data-tools-actions'
import { installTsvClipboardFix } from './clipboard-tsv'
import { installFilteredCopyHook } from './filtered-copy'
import { installFilterRangeOutlineSuppression } from './filter-range-outline'
import { createSheetTabActions } from './sheet-tab-actions'
import { installVeryHiddenSheetGuard } from './very-hidden-sheets'
import { installFormulaBarAutosize } from './formula-bar-autosize'
import { installFormulaBarSurface } from './formula-bar-surface'
import {
  createFunctionArgumentsHost,
  installFxButtonHook,
  installWorkbookPickRelay,
} from './function-arguments-runtime'
import {
  applyShowFormulasView,
  formulaViewSheets,
  installFormulaTextInterceptor,
  installFormulaViewInterceptor,
} from './formula-view'
import { installCachedValueFallbackInterceptor } from './formula-cached-fallback'
import { readLiveFunctionInfos } from './function-catalog'
import { installSupportedFunctionProbe } from './function-registry-probe'
import { installCellFilenameFunction } from './cell-function'
import { installRightToLeftCommand, refreshSheetRender, sheetIsRightToLeft } from './sheet-rtl-view'
import { installFormulaLexerFix } from './formula-lexer-fix'
import { installErrorValueAlignment } from './error-value-align'
import { installFormulaNewlineDisplay } from './formula-newline-display'
import { installCfDisplayKeyCompare } from './cf-duplicate-key'
import { installCfFormulaFold } from './cf-formula-fold'
import { installSheetRenameFix } from './sheet-rename-fix'
import { installArrowCollapse } from './arrow-collapse-fix'
import {
  effectiveSheetProtection,
  fileSheetProtection,
  installSheetProtectionGuard,
  setProgressivePreviewEditable,
} from './sheet-protection'
import type { SheetProtectionAllow } from '@genoffice/xlsx-gateway/gateway/xlsx-protection'
import { installCtrlDragFill } from './ctrl-drag-fill'
import { installContextSubmenuReopenFix } from './context-submenu-reopen-fix'
import { installContextSubmenuSwitch } from './context-submenu-switch'
import { installMenuInputEnter } from './menu-input-enter'
import { installCellContextMenu } from './cell-context-menu'
import { installClipboardAnchorTile } from './clipboard-anchor-tile'
import { installSelectionWrapGuard } from './selection-wrap-fix'
import { sharedFormulaResolverFor } from './shared-formula-journal'
import { installCellClipAnchorFix } from './cell-clip-anchor-fix'
import { installBorderOverflowExclusionFix } from './border-overflow-exclusion'
import { installCfEmptySheetFastPath } from './cf-empty-fast-path'
import { installOtherFormulaAnchor } from './other-formula-anchor'
import { installMergeBorderFix } from './merge-border-fix'
import { installThickBorderFix } from './thick-border-fix'
import { installCenterContinuousRender } from './center-continuous'
import { installExcelFilterButton } from './filter-button-excel-style'
import {
  extendLargeFilterRange,
  filterModelFor,
  setLargeFilterCriteria,
  isLargeFilterSheet,
  largeFilterAction,
} from './large-filter'
import { resetLargeFilter } from './large-filter-state'
import { prepareLargeFilterPanel, streamedFilterTarget } from './LargeFilterPanel'
import { installForceStringMarkGate, installLongTextRender } from './long-text-render'
import { installAutofitWrapBudget } from './autofit-wrap-budget'
import { installAutofitLinePitch } from './autofit-line-pitch'
import {
  installHeaderUnhideDebounce,
  installRangeThemeVisibilityGate,
  installSparseRowGeometry,
} from './load-perf-patches'
import { installSparseSheetRender } from './sparse-sheet-render'
import { installCopyAnimationIdle } from './copy-animation-idle'
import { installNumberAsTextAlertSeverity } from './number-as-text-alert'
import {
  hashSheetPassword,
  type SheetPasswordHash,
} from '@genoffice/xlsx-gateway/gateway/xlsx-protection-hash'
import type { AllowEditRange } from './AllowEditRangesDialog'
import { installVertAlignRender } from './vert-align-render'
import { installSortFormulaRefs } from './sort-formula-refs'
import { installExcel365Functions } from './excel-365-functions'
import { installFormulaStreamHold } from './formula-stream-hold'
import { installRichTextBidiFix } from './rich-text-bidi-fix'
import { installRtlTextDirectionFix } from './rtl-text-fix'
import { installRtlGridMirror } from './rtl-grid-mirror'
import { installGridlinePrecision } from './gridline-precision'
import { installExcelSelectionBorder } from './selection-border'
import { installDeferredVerticalThumb } from './vertical-thumb-scroll'
import { installMultiRowAutofit } from './autofit-multi-row'
import { registerExcelJumpNav } from './excel-jump-nav'
import { registerEditorWordJump } from './editor-word-jump'
import { registerExcelShortcuts } from './excel-shortcuts'
import { InsertDeleteCellsDialog } from './InsertDeleteCellsDialog'
import { runCellsChoice } from './insert-delete-cells'
import type { CellsMode } from './insert-delete-cells'
import { installFormatPainter } from './format-painter'
import { installCopyMaterialize } from './copy-materialize'
import {
  applyPasteSpecial,
  readPasteSpecialSource,
  type PasteSpecialOptions,
  type PasteSpecialSource,
} from './paste-special'
import { installStatusBarFileStats } from './statusbar-file-stats'
import { installStreamedColumnWidth } from './streamed-column-width'
import {
  installStatusBarStatsFilter,
  readStatusBarFuncs,
  toggleStatusBarFunc,
  writeStatusBarFuncs,
  type StatusBarFunc,
  type StatusBarStatsFilter,
} from './status-bar-stats'
import { applyUniverLocale, insertRowsBelowLocale, numberAsTextAlertLocale } from './univer-locales'
import { installRuleDetail } from './univer-rule-detail'
import { installActiveCellDataValidationChrome } from './data-validation-dropdown'
import { installInvalidDataMarkerSuppression } from './data-validation-marker'
import { installThreadedCommentAffordances, type ThreadHover } from './threaded-comment-marker'
import { threadPane, threadStore } from './threaded-comments'
import { ThreadHoverCard, ThreadedCommentsPane } from './ThreadedCommentsPane'
import { NotePictureHoverCard, NotePicturesPane } from './NotePicturesPane'
import { installNotePopupCard, type NotePopupCard } from './note-hover-card'
import type { SheetRedactionState } from '@genoffice/xlsx-gateway/gateway/xlsx-redaction'
import { NO_REDACTIONS, sanitizeLabel, type RedactionIndex } from './ai/redact'
import { redactionSessionFor } from './ai/redact-load'
import { RedactDialog } from './components/RedactDialog'
import {
  addMark,
  clearMark,
  hasPendingRedactionChange,
  indexFor,
  redactIntentFor,
  type MarkKey,
  type RedactDialogState,
} from './redact-actions'
import { statesOnScreen } from './redact-marks-shift'
import { installRedactMenu, type SelectionRequest } from './redact-menu'
import { buildMark, restoreCellFill } from './redact-tint'
import { collectNotePictures, type NotePicture, type PendingNotePicture } from './note-pictures'
import { handleRemoveNotePicture } from './note-picture-actions'
import { installFormulaNullResultFix } from './formula-null-result'
import { installNumberSeparators } from './number-separators-runtime'
import { installLeadingSignFormula } from './leading-sign-formula-runtime'
import { installGraphemeDelete } from './delete-grapheme'
import { installNumberFormatFix } from './numfmt-fix'
import { installIfsEmptySetFix } from './ifs-empty-set'
import { installExcel365Aggregators } from './excel-365-aggregators'
import { installFormulaLocaleCoercion } from './formula-locale-coercion'
import { installCriteriaCompareCacheFix } from './criteria-compare-cache'
import { installRateFallback } from './rate-function'
import {
  handleRibbonCommand as handleRibbonCommandImpl,
  type RibbonCommandContext,
} from './ribbon-actions'
import {
  handleApplyHeaderFooter as handleApplyHeaderFooterImpl,
  handleExportPdf as handleExportPdfImpl,
  handlePageLayoutCommand as handlePageLayoutCommandImpl,
  openPrintPreviewHost,
  type PrintPreviewHost,
  type PageLayoutContext,
} from './page-layout-actions'
import { IRenderManagerService as PageLayoutRenderManager } from '@univerjs/engine-render'
import { assemblePrintHtml, PrintError } from './print-html'
import type { PageLayoutResult } from './PageLayoutView'
import { usePageLayout } from './use-page-layout'
import {
  csvNeutralizeFormulasEnabled,
  handleExportCsv as handleExportCsvImpl,
  type CsvExportContext,
} from './csv-export'
import { effectivePageBreaks, installPageBreakPreview } from './page-break-preview'
import { mapProtectedRanges } from './protected-ranges'
import { handleSave as handleSaveImpl, type SaveContext, type SaveOutcome } from './save-actions'
import {
  applyChartEdit as applyChartEditImpl,
  applyShapeEdit as applyShapeEditImpl,
  flushPendingChartDataSync,
  queueChartDataSync as queueChartDataSyncImpl,
  queueChartRefResync,
  readChartVector as readChartVectorImpl,
  type VisualSyncContext,
} from './visual-edit-sync'
import { formulaResultSyncBounds } from './chart-sync-pending'
import {
  frameChangeEdit,
  handleVisualCommand,
  liveVisual,
  visualFrameInfo,
  type VisualArrangeContext,
  type VisualDialogKind,
} from './visual-arrange-actions'
import { VisualDialog, type SizeDialogResult } from './VisualDialogs'

import {
  cellImageAddAt,
  createEditJournal,
  isSheetRemoved,
  hyperlinkEditAt,
  journalSize,
  recordCfChange,
  recordPageSetup,
  recordDefinedNamesChange,
  recordDvChange,
  recordNoteChange,
  recordProtectedRangesChange,
  recordFilterChange,
  recordSetNumfmt,
  recordSetRangeValues,
  recordSheetHidden,
  recordSheetTabColor,
  recordSheetDuplicate,
  recordSheetInsert,
  recordSheetOrderChange,
  recordSheetRemove,
  recordSheetRename,
  recordStructuralOp,
  shiftVisualForStructuralOp,
} from './edit-journal'
import { shiftPinnedCells } from './formula-closure'
import { getLang, t, aiLangDirective } from './i18n/locale'
import { planStillMatches } from './lazy-plan'
import { lastSurvivingScreenLine, netAxisDelta, screenToFile } from './view-transform'
import { selectionFormatEquals, toSelectionFormat, type SelectionFormat } from './selection-format'
import { ExcelShell, type SelectedShapeRibbon } from './ExcelShell'
import { RecoveryDialog } from './RecoveryDialog'
import { ToastHost } from './toast'
import { showToast } from './toast-bus'
import { AdvancedFilterDialog, type AdvancedFilterColumn } from './AdvancedFilterDialog'
import { EquationDialog } from './EquationDialog'
import { IconsDialog } from './IconsDialog'
import { RecommendedChartsDialog } from './RecommendedChartsDialog'
import { installPictureTransfer } from './picture-paste'
import { installCellImagePreview } from './cell-image-preview'
import { installWheelZoomSteps } from './wheel-zoom'
import { ScreenshotDialog } from './ScreenshotDialog'
import { SymbolDialog } from './SymbolDialog'
import {
  calculateNow,
  calculateSheet,
  resetCalculationMode,
  setManualCalculation,
} from './calc-options'
import { applyFillSeries, fillSeriesContext } from './fill-series-apply'
import { solveGoalSeek } from './goal-seek'
import {
  awaitFormulaValues,
  clearVerifiedFormulaValues,
  formulaTargetsFromOps,
  rememberFormulaValue,
} from './formula-values'
import { breakExternalLinkFlow } from './external-links-flow'
import { ExternalLinksPanel } from './ExternalLinksPanel'
import { SlicerFieldPicker, SlicerPanels, type SlicerUiState } from './SlicerPanel'
import { journalExternalLinkLiterals } from './univer-sync'
import { WatchWindowPanel, watchKey, type WatchCell, type WatchRowValue } from './WatchWindowPanel'
import { TimelineFieldPicker, TimelinePanels, type TimelineUiState } from './TimelinePanel'
import type { DefinedNameAction, DefinedNameRow } from './NameManagerDialog'
import { workbookMediaDataUrl } from './workbook-media'
import {
  clearVisualSelection,
  convertibleType,
  getChartElementSelection,
  installWorkbookVisuals,
  isVisualDragActive,
  setChartDialogListener,
  setVisualCommandListener,
  setVisualSelectionListener,
  subscribeChartElementSelection,
  type ChartDialogKind,
  type ChartEditData,
  type ChartVectorRead,
  type ShapeEditChanges,
  isEditableFileVisual,
  isEditableShape,
} from './WorkbookVisuals'
import { ChartFormatPane, SelectDataDialog } from './ChartPanels'
import { handleSheetsControl, type ControlRequest } from './control'

// Source sheet id of an in-flight copy-sheet command; the next insert-sheet
// mutation is that copy and must journal as a duplicate, not a blank add.
let pendingCopySource: string | undefined

/// Plain text of a rich-text cell: neither the raw model nor the view model
/// materializes a v for those — the text lives in the p document. The
/// document-terminating \r\n is stripped (it would break wholeCell matches)
/// and in-document paragraph breaks (\r) become \n, matching extractRichText
/// and the text users actually type.
/// Interceptors run on every cell read (each frame per visible cell, plus
/// every streamed chunk), and numfmt's date/time parser is slow on long
/// strings, so classify each distinct string once. No date, time or number
/// literal is longer than 64 characters.
const dateTextKinds = new Map<string, 'date-like' | 'text'>()
function dateTextKind(value: string): 'date-like' | 'text' {
  if (value.length > 64) return 'text'
  const cached = dateTextKinds.get(value)
  if (cached) return cached
  let kind: 'date-like' | 'text' = 'text'
  if (isNumericIdentifierText(value)) kind = 'date-like'
  else if (!isRealNum(value)) {
    const parsed = getNumfmtParseValueFilter(value)
    if (parsed?.z && /[ymdhs]/i.test(parsed.z)) kind = 'date-like'
  }
  if (dateTextKinds.size >= 50_000) dateTextKinds.clear()
  dateTextKinds.set(value, kind)
  return kind
}

type OpeningStage =
  | 'appOpeningStagePrepare'
  | 'appOpeningStageModel'
  | 'appOpeningStageView'
  | 'appOpeningStageRange'
  | 'appOpeningStageIndex'
  | 'appSortInPlaceRunning'
  | 'appSortUndoing'

interface SortRangeOrderRule {
  readonly type: 'asc' | 'desc'
  readonly colIndex: number
}

interface SortRangePromptState {
  readonly unitId: string
  readonly subUnitId: string
  readonly orderRules: SortRangeOrderRule[]
  readonly selected: SortRangeBounds
  readonly expanded: SortRangeBounds
  readonly adjacent: boolean
  readonly expand: boolean
  readonly hasHeader: boolean
  readonly isCsvStreaming: boolean
  readonly kind: 'quick' | 'custom'
  readonly quickAsc: boolean
}

export function App({
  queuedWorkbookAtBoot = false,
}: {
  queuedWorkbookAtBoot?: boolean
}): React.JSX.Element {
  const adapterRef = useRef(new InMemoryWorkbookAdapter(initialSnapshot))
  const univerRef = useRef<UniverRuntime | null>(null)
  const lazyWorkbookRef = useRef<LazyWorkbookState | null>(null)
  /// Univer undo/redo stack occupancy (subscribed at mount): drives the QAT button gray states
  const [univerHist, setUniverHist] = useState({ canUndo: false, canRedo: false })
  /// Set once Univer boots; mounts the app's Excel-style Find & Replace panel.
  const [findReplaceService, setFindReplaceService] = useState<IFindReplaceService | null>(null)
  const [threadHover, setThreadHover] = useState<ThreadHover | null>(null)
  /// The note popup that is up and carries a picture (see note-hover-card.ts).
  const [notePopupCard, setNotePopupCard] = useState<NotePopupCard | null>(null)
  /// 读工具问"这个单元格"用的索引（屏幕坐标）—— 见 ai/redact.ts。
  const redactionIndexRef = useRef<RedactionIndex | null>(null)
  /// 标记本体存**文件坐标**：读者放到哪、保存写什么。
  const redactionStatesRef = useRef<readonly SheetRedactionState[]>([])
  /// 打开时文件里有什么；`null` = 读不出来 → 保存必须发 null，保持部件原样。
  const loadedRedactionStatesRef = useRef<readonly SheetRedactionState[] | null>(null)
  const [redactDialog, setRedactDialog] = useState<RedactDialogState | null>(null)
  const getRuntime = useCallback(() => univerRef.current, [])
  /// True while Univer's in-cell editor is open (AutoSave must not save-reload then).
  const editingCellRef = useRef(false)
  const visualDisposablesRef = useRef<{ dispose(): void }[]>([])
  const traceArrowsRef = useRef<{ disposables: { dispose(): void }[]; nextId: number }>({
    disposables: [],
    nextId: 0,
  })
  /// Page Break Preview overlay layers per sheet; the sheet-id set drives the
  /// ribbon echo, the ref owns the float DOM disposables.
  const [pageBreakPreviewSheets, setPageBreakPreviewSheets] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const [printHost, setPrintHost] = useState<PrintPreviewHost | null>(null)
  const pageBreakLayersRef = useRef<Map<string, { dispose(): void }[]>>(new Map())
  const pageBreakIdRef = useRef(0)
  /// App-level setting, Excel-style: not stored in the file, kept across
  /// workbook switches.
  const [formulaBarVisible, setFormulaBarVisible] = useState(true)
  /// Spelling preference (Review ▸ Proofing / F7), docs' spellcheck-pref shape:
  /// localStorage, default on, gates both the Review button and F7.
  const [spellcheckOn, setSpellcheckOn] = useState(spellcheckEnabled)
  const [spellDialogOpen, setSpellDialogOpen] = useState(false)
  const spellSessionIgnoredRef = useRef<Set<string>>(new Set())
  /// Cross-highlight ("reading mode") of the active row/column, persisted in
  /// localStorage like the auto-save flag; off until the user opts in.
  const [crossHighlightVisible, setCrossHighlightVisible] = useState(loadCrossHighlightPreference)
  const crossHighlightRef = useRef<CrossHighlightHandle | null>(null)
  const outlineGutterRef = useRef<OutlineGutterHandle | null>(null)
  const visualInstallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sparklineDisposablesRef = useRef<{ dispose(): void }[]>([])
  const sparklineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const visualViewportKeyRef = useRef('')
  const demoVisualDisposablesRef = useRef<{ dispose(): void }[]>([])
  const demoVisualInstallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [preview, setPreview] = useState<ChangePlan | null>(null)
  const [_revision, setRevision] = useState(0)
  const [workbookFile, setWorkbookFile] = useState<WorkbookFile | null>(null)
  // 可刷新的查询连接（Data ▸ 刷新查询菜单、查询对话框的刷新按钮）——由宿主的
  // listWorkbookConnections 提供（页面桥把引擎的 queries 映成连接列表）。
  const [queryConnections, setQueryConnections] = useState<WorkbookConnection[]>([])
  useEffect(() => {
    const sessionId = workbookFile?.sessionId
    if (!sessionId || typeof window.desktopApi?.listWorkbookConnections !== 'function') {
      setQueryConnections([])
      return
    }
    let cancelled = false
    void window.desktopApi
      .listWorkbookConnections({ sessionId })
      .then((result) => {
        if (!cancelled) setQueryConnections(result.connections)
      })
      .catch(() => {
        if (!cancelled) setQueryConnections([])
      })
    return () => {
      cancelled = true
    }
  }, [workbookFile?.sessionId])
  // Read from inside long-lived effects (note hover card) — state alone would
  // be captured stale there.
  const workbookFileRef = useRef<WorkbookFile | null>(null)
  workbookFileRef.current = workbookFile
  const [pendingEdits, setPendingEdits] = useState(0)
  const pendingEditsRef = useRef(0)
  pendingEditsRef.current = pendingEdits
  // The close guard lives in the main process; keep it fed with the badge count.
  useEffect(() => {
    window.desktopApi?.notifyPendingEdits?.(
      pendingEditsForClose(pendingEdits, editingCellRef.current),
    )
  }, [pendingEdits])
  const pluginSettings = usePluginSettings()
  const autoSaveIntervalMs = pluginSettings.autoSave.intervalSec * 1000
  const autoSaveApi = useMemo(() => autoSaveDefaultApi(), [])
  const [autoSave, setAutoSaveRaw] = useAutoSavePref('ai-sheets-auto-save', autoSaveApi)
  // 开关同时写回插件设置，设置页与编辑器保持一致。
  const setAutoSave = useCallback(
    (on: boolean) => {
      setAutoSaveRaw(on)
      saveSettings({ autoSave: { on } })
    },
    [setAutoSaveRaw],
  )
  const saveGateRef = useRef(createSaveGate())
  const scheduleRecoveryRef = useRef<() => void>(() => {})
  // AutoSave tick (docs/slides parity): every N seconds (plugin setting) and on
  // window blur, flush pending edits of the open workbook. The journal is read at
  // tick time so the interval stays stable; demo mode has no backing file and is skipped.
  useEffect(() => {
    if (!autoSave) return
    const tick = () => {
      const state = lazyWorkbookRef.current
      // Never while the in-cell editor is open (saving reloads the workbook
      // and would wipe the edit), never for converted .xls imports whose
      // first save opens a Save As dialog (a new unsaved workbook saves its
      // backing file quietly instead), and never for CSV sessions —
      // AutoSave would silently flatten the user's file.
      if (
        !state ||
        !shouldRunSaveTick({
          saveInFlight: saveGateRef.current.busy,
          hasWorkbook: true,
          journalEmpty: journalSize(state.editJournal) === 0,
          editingCell: editingCellRef.current,
          needsSaveAsNotUnsavedNew: Boolean(state.file.needsSaveAs) && !state.file.unsavedNew,
          isCsv: state.file.csvPath !== undefined,
          redactionsPendingSave: redactionsPendingSave(),
          kind: 'save',
          restoredFromRecovery: false,
          automaticRecoveryDisabled: false,
        })
      )
        return
      void handleSaveRef.current('save', true)
    }
    const id = window.setInterval(tick, autoSaveIntervalMs)
    window.addEventListener('blur', tick)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('blur', tick)
    }
  }, [autoSave, autoSaveIntervalMs])

  // Crash-recovery copy: independent of the AutoSave pill — a dirty
  // workbook gets a real .xlsx copy under userData every 30 s, so a force-quit or a
  // renderer crash no longer costs everything since the last manual save. A normal
  // save removes the copy; reopening a file whose copy is newer offers Restore.
  useEffect(() => {
    const tick = () => {
      const state = lazyWorkbookRef.current
      // The in-cell editor's pending text is not in the journal yet, a
      // converted import has no original file to recover into, and a restored
      // recovery session is backed by the recovery copy itself.
      if (
        !state ||
        !shouldRunSaveTick({
          saveInFlight: saveGateRef.current.busy,
          hasWorkbook: true,
          journalEmpty: journalSize(state.editJournal) === 0,
          editingCell: editingCellRef.current,
          needsSaveAsNotUnsavedNew: Boolean(state.file.needsSaveAs) && !state.file.unsavedNew,
          isCsv: state.file.csvPath !== undefined,
          redactionsPendingSave: redactionsPendingSave(),
          kind: 'recovery',
          restoredFromRecovery: state.file.restoredFromRecovery === true,
          automaticRecoveryDisabled: state.file.automaticRecoveryDisabled === true,
        })
      )
        return
      void handleSaveRef.current('recovery')
    }
    let queued: number | undefined
    scheduleRecoveryRef.current = () => {
      window.clearTimeout(queued)
      const fileBytes = lazyWorkbookRef.current?.file.fileBytes ?? 0
      queued = window.setTimeout(tick, fileBytes > 5 * 1024 * 1024 ? 30_000 : 2_000)
    }
    const id = window.setInterval(tick, 30_000)
    return () => {
      scheduleRecoveryRef.current = () => {}
      window.clearTimeout(queued)
      window.clearInterval(id)
    }
  }, [])
  useEffect(() => {
    if (pendingEdits > 0) scheduleRecoveryRef.current()
  }, [pendingEdits])
  const [recoveryPrompt, setRecoveryPrompt] = useState<RecoveryPromptPayload | null>(null)
  useEffect(
    () => window.desktopApi?.onRecoveryPrompt?.((prompt) => setRecoveryPrompt(prompt)) ?? undefined,
    [],
  )
  /// Streaming-mode filter gate: the filter panel builds
  /// value counts from whatever happens to be loaded and the apply command is
  /// cancelled, so instead of a silent no-op the user gets an explicit offer
  /// to fully load the workbook first.
  const [fullLoadPrompt, setFullLoadPrompt] = useState<'ask' | 'tooLarge' | null>(null)
  const [message, setMessage] = useState(t('appReadyInitial'))
  const [cellMode, setCellMode] = useState<CellMode>('ready')
  const sheetTabActions = useMemo(
    () => createSheetTabActions({ univerRef, lazyWorkbookRef, notify: setMessage }),
    [],
  )
  const [openingWorkbook, setOpeningWorkbook] = useState(
    () =>
      queuedWorkbookAtBoot ||
      new URLSearchParams(window.location.search).get('openingWorkbook') === '1',
  )
  const [openingProgress, setOpeningProgress] = useState<{
    percent: number
    stage: OpeningStage
  }>({ percent: 5, stage: 'appOpeningStagePrepare' })
  const [csvSorting, setCsvSorting] = useState(false)
  const [sortUndo, setSortUndo] = useState<{ token: string; fileName: string } | null>(null)
  const sortUndoRef = useRef<{ token: string; fileName: string } | null>(null)
  sortUndoRef.current = sortUndo
  const sortProgressStageRef = useRef<OpeningStage>('appSortInPlaceRunning')
  const runCsvSortRef = useRef<
    (request: CsvSortRequest, options?: { discardEdits?: boolean }) => void
  >(() => undefined)
  const runSortUndoRef = useRef<() => void>(() => undefined)
  const [sortDiscardPrompt, setSortDiscardPrompt] = useState<CsvSortRequest | null>(null)
  const [sortRangePrompt, setSortRangePrompt] = useState<SortRangePromptState | null>(null)
  const sortPromptBypassRef = useRef(false)
  const [openingElapsedSec, setOpeningElapsedSec] = useState(0)
  const openingStartedAtRef = useRef(0)
  const reportOpeningProgress = useCallback((percent: number, stage: OpeningStage): void => {
    setOpeningProgress((previous) =>
      percent >= previous.percent ? { percent: Math.min(100, percent), stage } : previous,
    )
  }, [])
  useEffect(() => {
    if (pendingEdits > 0) setSortUndo(null)
  }, [pendingEdits])
  useEffect(() => {
    if (!openingWorkbook && !csvSorting) {
      setOpeningElapsedSec(0)
      return
    }
    openingStartedAtRef.current = Date.now()
    setOpeningElapsedSec(0)
    const timer = window.setInterval(() => {
      setOpeningElapsedSec((Date.now() - openingStartedAtRef.current) / 1000)
    }, 250)
    return () => window.clearInterval(timer)
  }, [openingWorkbook, csvSorting])
  // 引擎 open-progress 事件（原地排序后重新物化 CSV 的进度）→ 覆盖层进度条。
  useEffect(() => {
    if (!csvSorting) return
    const onProgress = (event: Event): void => {
      const data = (event as CustomEvent).detail as
        | { phase?: unknown; fraction?: unknown }
        | undefined
      if (!data) return
      const phase = String(data.phase ?? '')
      const fraction = Math.max(0, Math.min(1, Number(data.fraction ?? 0)))
      let percent = 0
      if (phase === 'sort') percent = 5 + fraction * 38
      else if (phase === 'prepare') percent = 22
      else if (phase === 'materialize-csv-read') percent = 22 + fraction * 16
      else if (phase === 'materialize-csv-write') percent = 38 + fraction * 38
      else if (phase === 'engine-open') percent = 80
      else if (phase === 'engine-ready') percent = 88
      if (percent <= 0) return
      setOpeningProgress((previous) =>
        percent > previous.percent
          ? { percent: Math.round(percent), stage: sortProgressStageRef.current }
          : previous,
      )
    }
    window.addEventListener('xlsx-open-progress', onProgress)
    return () => window.removeEventListener('xlsx-open-progress', onProgress)
  }, [csvSorting])
  const [emptyCsvNotice, setEmptyCsvNotice] = useState(false)
  const [progressivePreview, setProgressivePreview] = useState<
    'appReadOnlyIndexing' | 'appReadOnlyMetadataFailed' | null
  >(null)
  const previewLock = useRef<string | null>(null)
  const lastPreviewToast = useRef(0)
  const installingFileSkeleton = useRef(false)
  /// Zoom of the active sheet in percent, echoed by the status-bar slider.
  const [zoomPercent, setZoomPercent] = useState(100)
  const [statusBarFuncs, setStatusBarFuncs] = useState<readonly StatusBarFunc[]>(() =>
    readStatusBarFuncs(localStorage),
  )
  const statusBarFuncsRef = useRef(statusBarFuncs)
  const statusBarStatsFilterRef = useRef<StatusBarStatsFilter | null>(null)
  const toggleStatusBarStat = (func: StatusBarFunc): void => {
    const next = toggleStatusBarFunc(statusBarFuncsRef.current, func)
    statusBarFuncsRef.current = next
    setStatusBarFuncs(next)
    writeStatusBarFuncs(localStorage, next)
    statusBarStatsFilterRef.current?.refresh()
  }
  const [selectionFormat, setSelectionFormat] = useState<SelectionFormat | null>(null)
  const [formatPainterActive, setFormatPainterActive] = useState(false)
  /// A1 label of the active cell, echoed live by the Name Box. Updated from
  /// the same SelectionChanged refresh that keeps selectionFormat current.
  const [activeCellA1, setActiveCellA1] = useState('')
  /// Non-null while the Advanced Filter dialog is open: the column choices
  /// sampled from the active filter range's header row.
  const [advancedFilterColumns, setAdvancedFilterColumns] = useState<
    readonly AdvancedFilterColumn[] | null
  >(null)
  /// True while the Insert → Symbol dialog is open.
  const [symbolDialogOpen, setSymbolDialogOpen] = useState(false)
  const [cellsDialog, setCellsDialog] = useState<CellsMode | null>(null)
  const [screenshotDialogOpen, setScreenshotDialogOpen] = useState(false)
  const [iconsDialogOpen, setIconsDialogOpen] = useState(false)
  const [equationDialogOpen, setEquationDialogOpen] = useState(false)
  const [recommendedCharts, setRecommendedCharts] = useState<ChartRecommendations | null>(null)
  /// The focused floating visual (chart/shape/image); charts surface a
  /// contextual Chart Design ribbon tab while selected.
  const [selectedVisual, setSelectedVisual] = useState<WorkbookVisualObject | null>(null)
  const [visualDialog, setVisualDialog] = useState<{
    kind: VisualDialogKind
    visualId: string
  } | null>(null)
  /// Data URL of the cell picture opened in the full-size viewer, if any.
  const [viewImage, setViewImage] = useState<string | null>(null)
  const visualCommandRef = useRef<(command: string, visualId: string) => void>(() => undefined)
  const [selectedTable, setSelectedTable] = useState<SelectedTableRibbon | null>(null)
  const [tableCreatedSeq, setTableCreatedSeq] = useState(0)
  /// Chart panels (Select Data dialog / format task pane), opened from the
  /// ribbon or the chart context menu, keyed like chart edits.
  const [chartDialog, setChartDialog] = useState<{ kind: ChartDialogKind; editKey: string } | null>(
    null,
  )
  const chartElement = useSyncExternalStore(
    subscribeChartElementSelection,
    getChartElementSelection,
  )
  /// Bumped on every visual/chart edit: journal edits merge in place, so the
  /// journal size (pendingEdits) alone misses same-target re-edits and the
  /// ribbon echo would go stale.
  const [, setVisualEditTick] = useState(0)
  /// In-session slicers (OOXML slicer part persistence: see the TODO in
  /// SlicerPanel).
  const [slicers, setSlicers] = useState<readonly SlicerUiState[]>([])
  /// 切片器面板改过且还没落盘：下一次保存要把它们写成 OOXML 部件（时间线仍是会话内）。
  const slicersDirtyRef = useRef(false)
  /// 从文件恢复后又被删掉的控件：保存时删部件与引用。
  const removedSlicerPartsRef = useRef<{ partPath: string; cachePath: string }[]>([])
  const [watchOpen, setWatchOpen] = useState(false)
  /// 外部链接面板：列表只在这里加载（不探测源文件）；断开链接会排队到下一次保存。
  const [splitActive, setSplitActive] = useState(false)
  // View ▸ Page Layout: the active sheet as printed pages over the grid
  const [pageLayoutView, setPageLayoutView] = useState(false)
  const [showRuler, setShowRuler] = useState(true)
  // Page Layout follows the sheet: a change to cells, rows or page setup lays
  // the pages out again, and the selection is outlined where it prints
  /// 当前活动表 id：页面布局视图、拆分窗口、渐进预览都按它同步。
  const [activeSheetId, setActiveSheetId] = useState<string | null>(null)
  const {
    result: pageLayoutResult,
    setResult: setPageLayoutResult,
    activeCell: pageLayoutActiveCell,
    setActiveCell: setPageLayoutActiveCell,
  } = usePageLayout({
    active: pageLayoutView,
    getRuntime: () => univerRef.current,
    sheetId: activeSheetId,
    journalSize: pendingEdits,
    build: buildPageLayout,
  })
  const splitRef = useRef<SplitController | null>(null)
  const [linksOpen, setLinksOpen] = useState(false)
  const [linkStatuses, setLinkStatuses] = useState<ExternalLinkRow[]>([])
  const [linksBusy, setLinksBusy] = useState(false)
  const [linksNotice, setLinksNotice] = useState<'unsaved' | null>(null)
  /// 外部链接的断开/改源：一次保存消费一次，保存结束即清（见 saveContext）。
  const pendingExternalLinkOpsRef = useRef<ExternalLinkOps | null>(null)

  // 打开面板时读一次链接列表：只读包内 XML，不探测源文件（可达性归“更新值”）。
  useEffect(() => {
    if (!linksOpen) return
    const file = lazyWorkbookRef.current?.file
    if (file === undefined || file.needsSaveAs) {
      setLinkStatuses([])
      setLinksNotice('unsaved')
      return
    }
    setLinksNotice(null)
    let cancelled = false
    void (async () => {
      try {
        const result = await window.desktopApi.listExternalLinks({ sessionId: file.sessionId })
        if (!cancelled) setLinkStatuses(result.links)
      } catch {
        if (!cancelled) setLinkStatuses([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [linksOpen])

  /// 保存会重开会话，旧 sessionId 失效：按“现在打开的那个”重读一次。
  function refreshLinkStatuses(): void {
    const sessionId = lazyWorkbookRef.current?.file.sessionId
    if (sessionId === undefined) {
      setLinkStatuses([])
      return
    }
    void window.desktopApi
      .listExternalLinks({ sessionId })
      .then((fresh) => {
        setLinksNotice(null)
        setLinkStatuses(fresh.links)
      })
      .catch(() => setLinkStatuses([]))
  }
  const [watchCells, setWatchCells] = useState<readonly WatchCell[]>([])
  const [calcManual, setCalcManual] = useState(false)
  /// Non-null while the "Insert Slicer" field picker is open.
  const [slicerPicker, setSlicerPicker] = useState<SlicerPickerState | null>(null)
  /// In-session timelines (same session-only model as slicers).
  const [timelines, setTimelines] = useState<readonly TimelineUiState[]>([])
  /// Non-null while the "Insert Timeline" field picker is open.
  const [timelinePicker, setTimelinePicker] = useState<TimelinePickerState | null>(null)
  const menuActionRef = useRef<(action: MenuAction) => void>(() => {})
  /// Where the user was when a save started: the post-save session swap
  /// reinstalls the workbook, and the install consumes this instead of
  /// resetting the view to the first sheet's A1.
  const viewRestoreRef = useRef<{
    sheetId: string
    row: number
    column: number
    viewRow: number
    viewColumn: number
  } | null>(null)
  /// Fresh handleSave for the AutoSave tick (assigned each render, like
  /// menuActionRef, so the interval closure never goes stale).
  const handleSaveRef = useRef<
    (
      mode: 'save' | 'save-as' | 'recovery',
      quiet?: boolean,
      explicitTarget?: { path: string; overwrite: boolean },
    ) => Promise<SaveOutcome>
  >(() => Promise.resolve({ ok: false }))
  /// Only one picker/open request may own the workbook session at a time.
  const workbookOpeningRef = useRef(false)
  /// Latest MCP bridge handlers (assigned each render; see the install below).
  const mcpSheetHandlersRef = useRef<McpSheetHandlers | null>(null)
  const closeSaveRef = useRef<() => Promise<void>>(() => Promise.resolve())
  const commitActiveEditor = useCallback(async (): Promise<boolean> => {
    const editor = univerRef.current?.univerAPI.getActiveWorkbook() as
      ActiveCellEditor | null | undefined
    return commitActiveCellEditor(editor).catch(() => false)
  }, [])
  const refreshSelectionFormatRef = useRef<() => void>(() => {})
  const chartEditRef = useRef<(chartPath: string, edit: ChartEditData) => void>(() => {})
  const chartVectorRef = useRef<(chartPath: string, range: string) => Promise<ChartVectorRead>>(
    () => Promise.reject(new Error('Workbook not ready.')),
  )
  const shapeEditRef = useRef<(visualId: string, changes: ShapeEditChanges) => void>(() => {})
  /// A3 editing of an existing pivot: context locked when the dialog opens, used
  /// on Apply.
  const pivotEditContextRef = useRef<PivotEditContext | null>(null)
  const [pivotSelectionKey, setPivotSelectionKey] = useState<string | null>(null)
  const lazyPreviewRef = useRef<{
    sessionId: string
    sheetId: string
    plan: ChangePlan
  } | null>(null)

  /** App-scope refs/state bundle for the extracted pivot actions (pivot-actions.ts). */
  function pivotContext(): PivotActionContext {
    return {
      univerRef,
      lazyWorkbookRef,
      pivotEditContextRef,
      slicers,
      slicerPicker,
      setSlicers,
      setSlicerPicker,
      markSlicersChanged: () => {
        slicersDirtyRef.current = true
      },
      recordSlicerRemoval: (control) => {
        if (control.partPath === undefined || control.cachePath === undefined) return
        removedSlicerPartsRef.current.push({
          partPath: control.partPath,
          cachePath: control.cachePath,
        })
      },
      timelines,
      timelinePicker,
      setTimelines,
      setTimelinePicker,
      setMessage,
      setPendingEdits,
    }
  }

  /** App-scope refs/state bundle for the extracted visual-insert actions (visual-actions.ts). */
  function visualContext(): VisualActionContext {
    return {
      adapterRef,
      univerRef,
      lazyWorkbookRef,
      visualDisposablesRef,
      visualInstallTimerRef,
      chartEditRef,
      chartVectorRef,
      shapeEditRef,
      setMessage,
      setRevision,
      setPreview,
      setPendingEdits,
      pivotContext,
      queueDemoVisualInstall,
      refreshLazyVisuals,
    }
  }

  /** App-scope refs/state bundle for the extracted data-tool actions (data-tools-actions.ts). */
  function dataToolsContext(): DataToolsContext {
    return { univerRef, lazyWorkbookRef, setMessage, setPendingEdits, setAdvancedFilterColumns }
  }

  function tableDesignContext(): TableDesignContext {
    return {
      univerRef,
      lazyWorkbookRef,
      setMessage,
      setPendingEdits,
      refreshSelection: () => refreshSelectionFormatRef.current(),
      onTableCreated: () => setTableCreatedSeq((seq) => seq + 1),
    }
  }

  function pageLayoutContext(): PageLayoutContext {
    return {
      univerRef,
      lazyWorkbookRef,
      setMessage,
      setPendingEdits,
      refreshPageBreakPreview,
      requestVisualInstall: () => {
        const runtime = univerRef.current
        if (!runtime) return
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
      },
      runOps: runUiOps,
    }
  }

  // Headless export mode (--headless-export): this renderer lives in a hidden
  // window whose only job is to run the ribbon's own PDF export against a path
  // the CLI chose, then report back so the main process can quit.
  const headlessExportStartedRef = useRef(false)
  useEffect(() => {
    if (headlessExportStartedRef.current) return
    headlessExportStartedRef.current = true
    void (async () => {
      const outPath = (await window.desktopApi?.consumeHeadlessExport?.()) ?? null
      if (!outPath) return
      const report = await runHeadlessRendererExport(
        outPath,
        async () => {
          await pollUntilReady(() => lazyWorkbookRef.current !== null, 'no workbook opened', {
            timeoutMs: 300_000,
          })
          // The PDF layout needs every cell in the grid. Workbooks small enough
          // for formula mode preload themselves; a larger one waits for the
          // user's "Full Load" click, which headless has to make itself.
          await pollUntilReady(
            () => {
              const state = lazyWorkbookRef.current
              if (!state) return false
              if (state.flags.preloadComplete) return true
              const runtime = univerRef.current
              if (runtime && !state.flags.preloadRunning) {
                void startFullLoad(runtime, lazyWorkbookRef, setMessage)
              }
              return false
            },
            'workbook never finished loading',
            { timeoutMs: 540_000, pollMs: 500 },
          )
        },
        (target) => handleExportPdfImpl(pageLayoutContext(), target),
      )
      window.desktopApi?.headlessExportDone?.(report)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per renderer; reads the latest state through refs
  }, [])

  function csvExportContext(): CsvExportContext {
    return {
      univerRef,
      lazyWorkbookRef,
      setMessage,
      requestSaveAs: () => void handleSaveRef.current('save-as'),
    }
  }

  function saveContext(): SaveContext {
    return {
      univerRef,
      lazyWorkbookRef,
      setMessage,
      openLazyWorkbook,
      setPendingEdits,
      readCells: (addresses, sheetId) => readCellsImpl(readContext(), addresses, sheetId),
      // 文件里原有的标记读不出来时发 null：保存保持部件原样，绝不按空集合覆盖。
      redactionStates: () =>
        loadedRedactionStatesRef.current === null ? null : redactionStatesRef.current,
      // 断开/改源只随“下一次保存”走一次（面板流程自己清）。
      externalLinkOps: () => pendingExternalLinkOpsRef.current,
      // 只有本会话改过切片器才随保存落盘；没改过时部件原样保留。
      slicerState: () => {
        if (!slicersDirtyRef.current) return null
        if (slicers.length === 0 && removedSlicerPartsRef.current.length === 0) return null
        return {
          slicers: slicers.map((slicer) => ({
            sheetId: slicer.sheetId,
            pivotPath: slicer.pivotPath,
            sourceName: slicer.fieldName,
            caption: slicer.caption ?? slicer.fieldName,
            ...(slicer.name === undefined ? {} : { name: slicer.name }),
            ...(slicer.partPath === undefined ? {} : { partPath: slicer.partPath }),
            ...(slicer.cachePath === undefined ? {} : { cachePath: slicer.cachePath }),
            ...(slicer.cacheName === undefined ? {} : { cacheName: slicer.cacheName }),
            items: slicer.members.map((member) => ({
              x: member.x,
              selected: slicer.selected.includes(member.member),
            })),
          })),
          removals: removedSlicerPartsRef.current.map((removal) => ({ ...removal })),
        }
      },
      stashViewRestore: (view) => {
        viewRestoreRef.current = view
      },
    }
  }

  function visualSyncContext(): VisualSyncContext {
    return {
      adapterRef,
      univerRef,
      lazyWorkbookRef,
      chartSyncRef,
      setMessage,
      refreshLazyVisuals,
      refreshDemoVisuals,
    }
  }

  function visualArrangeContext(): VisualArrangeContext {
    return {
      univerRef,
      lazyWorkbookRef,
      shapeEditRef,
      setMessage,
      refreshLazyVisuals,
      setPendingEdits,
      openDialog: (kind, visualId) => setVisualDialog({ kind, visualId }),
      resyncChart: (state, editKey) => queueChartRefResync(visualSyncContext(), state, editKey),
      refreshCellImages: () => {
        const runtime = univerRef.current
        if (runtime) {
          queueSparklineInstall(
            runtime,
            lazyWorkbookRef,
            sparklineDisposablesRef,
            sparklineTimerRef,
          )
        }
      },
    }
  }
  visualCommandRef.current = (command, visualId) =>
    handleVisualCommand(visualArrangeContext(), command, visualId)

  // 图表/形状/图片选中的回传：ExcelShell 靠 selectedVisual 决定是否显示
  // 「图表设计 / 形状格式 / 图片格式」上下文选项卡，图表对话框的命令（更改图表
  // 类型 / 选择数据 / 设置格式）也要拿选中对象的 editKey。当初 fork 合并时
  // 把这段监听注册丢了 → 选中图表后上下文选项卡永远不出现，图表字段读取
  // （chart-column-read / chart-series-fields）就无从触发。
  useEffect(() => {
    setVisualSelectionListener({
      select: (visual) =>
        setSelectedVisual((current) => (current?.id === visual.id ? current : visual)),
      deselect: () => setSelectedVisual(null),
    })
    setChartDialogListener((editKey, dialog) => setChartDialog({ kind: dialog, editKey }))
    setVisualCommandListener((command, visualId) => visualCommandRef.current(command, visualId))
    return () => {
      setVisualSelectionListener(null)
      setChartDialogListener(null)
      setVisualCommandListener(null)
    }
  }, [])

  // 取消选中（或删除）图表时，跟着关掉图表格式面板/对话框。
  useEffect(() => {
    if (!selectedVisual) setChartDialog(null)
  }, [selectedVisual])

  function readContext(): WorkbookReadContext {
    return { univerRef, lazyWorkbookRef, adapterRef }
  }

  function getActiveSheetInfo(): ActiveSheetInfo {
    return getActiveSheetInfoImpl(readContext(), undefined)
  }

  useEffect(() => {
    // Univer paints the grid on canvas, so it can't follow the CSS tokens —
    // mirror the canvas state into its official darkMode flag: an explicit
    // <html data-doc-theme> pin (genoffice#1811) wins, otherwise the <html data-theme>
    // state as before
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)')
    const isDarkTheme = () => {
      const docAttr = document.documentElement.getAttribute('data-doc-theme')
      if (docAttr === 'dark') return true
      if (docAttr === 'light') return false
      return (
        document.documentElement.getAttribute('data-theme') === 'dark' ||
        (!document.documentElement.hasAttribute('data-theme') && prefersDark.matches)
      )
    }
    const runtime = createUniver({
      // green selection/highlight instead of Univer's default blue
      theme: greenTheme,
      darkMode: isDarkTheme(),
      locale: LocaleType.EN_US,
      locales: {
        [LocaleType.EN_US]: mergeLocales(
          UniverPresetSheetsCoreEnUS,
          UniverPresetSheetsConditionalFormattingEnUS,
          UniverPresetSheetsFilterEnUS,
          UniverPresetSheetsDataValidationEnUS,
          UniverPresetSheetsNoteEnUS,
          UniverPresetSheetsFindReplaceEnUS,
          UniverPresetSheetsSortEnUS,
          UniverPresetSheetsTableEnUS,
          numberAsTextAlertLocale(UniverPresetSheetsCoreEnUS),
          // last wins per namespace: feed the alert-patched pack through so
          // both sheets-ui patches survive the shallow merge
          insertRowsBelowLocale(numberAsTextAlertLocale(UniverPresetSheetsCoreEnUS)),
        ),
      },
      presets: [
        UniverSheetsCorePreset({
          container: 'univer-container',
          // header: true + toolbar: false renders only the name box + formula
          // bar (the Univer ribbon needs both flags).
          header: true,
          toolbar: false,
          contextMenu: true,
          formulaBar: true,
          footer: {
            sheetBar: true,
            statisticBar: true,
            menus: true,
            // zoom lives in the custom full-width status bar (unified with docs/slides)
            zoomSlider: false,
          },
          statusBarStatistic: true,
          // OOXML resolves style defaults as cell over row over column; the
          // render skeleton defaults to column-wins unless this flag is set.
          sheets: { isRowStylePrecedeColumnStyle: true },
        }),
        UniverSheetsDrawingPreset(),
        UniverSheetsConditionalFormattingPreset(),
        UniverSheetsFilterPreset(),
        UniverSheetsDataValidationPreset(),
        UniverSheetsNotePreset(),
        UniverSheetsFindReplacePreset(),
        UniverSheetsSortPreset(),
        UniverSheetsTablePreset(),
        // No floating table-name chip: its 32px gap above row-0 tables shifts
        // the grid vs Excel and strands the filter overlay at pre-gap coords.
        { plugins: [[UniverSheetsTableUIPlugin, { hideAnchor: true }]] },
      ],
    })
    // must precede the first render: the filter render module registers at
    // lifecycle Rendered, and Excel draws no outline around a filtered range
    installFilterRangeOutlineSuppression(runtime)
    installVeryHiddenSheetGuard(runtime, lazyWorkbookRef)
    loadSnapshotIntoUniver(runtime, initialSnapshot, 'new-workbook', 'Untitled')
    univerRef.current = runtime
    // The hidden spare can have a canvas/editor before Univer finishes booting.
    // Expose its lifecycle readiness only to explicitly enabled e2e drivers.
    if ((window as unknown as Record<string, unknown>).__genofficeDebugHooks === true) {
      ;(window as unknown as Record<string, unknown>).__genofficeSpareViewReady = () =>
        runtime.univerAPI.getCurrentLifecycleStage() ===
        runtime.univerAPI.Enum.LifecycleStages.Steady
    }
    // a throwing construction must not poison the injector's depth counter
    installInjectorResolutionGuard(runtime)
    // find-bar reveals share scrollToCell's broken freeze offset (r135)
    const findRevealDispose = installFindRevealFix(runtime)
    // the grid is sized to the data, so a blank sheet stops scrolling a few
    // columns past its last cell; this extends it ahead of the viewport
    const gridGrowthDispose = installGridGrowth(runtime)
    // View ▸ Split: panes drawn as a freeze that stays out of the journal
    const split = installSplit(runtime, setSplitActive)
    splitRef.current = split
    // Excel's scroll thumbs: sized by the used range and the view, not the sheet
    const virtualScrollbarDispose = installVirtualScrollbar(runtime)
    // the canvas follows its host even while the page is too busy for Univer's
    // idle-time resize
    const canvasResizeDispose = installCanvasResize(runtime)
    // Univer places the open cell editor once; keep it on its cell while the
    // grid scrolls (the bridge refresh is a no-op when no editor is open)
    const editorScrollFollow = installEditorScrollFollow(runtime)
    // Excel's Ready / Enter / Edit indicator in the status bar
    const cellModeDispose = installCellModeWatch(runtime, setCellMode)
    // Load-time wrap-row measures queue until Univer's auto-height
    // interceptor exists (lifecycle Rendered).
    const wrapMeasureDisposable = installWrapMeasureLifecycle(runtime)
    // live theme switching: main.tsx updates data-theme first (its listener
    // registered at bootstrap), so reading the attribute here is safe; the
    // matchMedia listener covers OS appearance flips while in system mode
    const themeService = runtime.univer.__getInjector().get(ThemeService)
    const applyUniverDark = () => {
      themeService.setDarkMode(isDarkTheme())
      crossHighlightRef.current?.refresh()
    }
    const offThemeChanged = window.desktopApi?.onThemeChanged?.(applyUniverDark)
    const offDocThemeChanged = window.desktopApi?.onDocumentThemeChanged?.(applyUniverDark)
    prefersDark.addEventListener('change', applyUniverDark)
    // Undo/redo stack occupancy: the QAT buttons grey out when there is nothing to apply
    const undoRedoService = runtime.univer.__getInjector().get(IUndoRedoService)
    const undoRedoSub = undoRedoService.undoRedoStatus$.subscribe(
      ({ undos, redos }: { undos: number; redos: number }) =>
        setUniverHist({ canUndo: undos > 0, canRedo: redos > 0 }),
    )
    // Programmatic installs (viewport streaming, file loads, merges, row
    // heights, notes, CF/filter rules) run through the same undoable commands
    // as user edits; they all raise journalSuppression, so drop their undo
    // entries there too — a freshly opened workbook starts with an empty
    // stack and undo can never strip loaded file content or layout.
    // The patch must live on the class prototype: the injector hands out a
    // lazy redi proxy, so assigning onto the resolved instance only shadows
    // the proxy — Univer-internal callers keep hitting the real method.
    installJournalSuppressionUndoFilter()
    // Opening a file must not re-measure row heights (Excel renders stored
    // heights verbatim), and clipped multi-line cells must show their FIRST
    // line like Excel does.
    installLoadAutoHeightGate()
    installBorderOverflowExclusionFix()
    installCfEmptySheetFastPath()
    installOtherFormulaAnchor()
    installCellClipAnchorFix()
    // Borders stored on a merged range's main cell must render their edge
    // segments like Excel; stock Univer drops them entirely.
    installMergeBorderFix()
    // Thick borders must read visibly heavier than medium ones like Excel;
    // stock Univer's 3px thick shares the footprint of its smeared 2px medium.
    installThickBorderFix()
    // Mixed-direction cell text (e.g. Arabic year suffixes) must follow
    // Excel's context reading order instead of always rendering ltr.
    installRtlTextDirectionFix()
    // sheetView rightToLeft="1": mirror the grid geometry (column A on the
    // right, headers on the right) while keeping logical indices.
    installSparseSheetRender()
    installGridlinePrecision()
    // Excel's two-pixel selection outline
    installExcelSelectionBorder()
    installRtlGridMirror()
    installDeferredVerticalThumb()
    // Univer defines the right-to-left command/mutation pair but never
    // registers it; without this the View tab's toggle would silently no-op.
    installRightToLeftCommand(runtime)
    installRichTextBidiFix()
    // Excel's "Center Across Selection": center anchor text over its run of
    // blank same-format neighbors instead of folding it inside one cell.
    installCenterContinuousRender()
    installExcelFilterButton()
    // Paragraph-sized plain text cells: draw only the slice that can reach the
    // clip box instead of shaping the whole string every frame.
    installLongTextRender()
    installAutofitWrapBudget()
    // Wrapped auto rows must stack Excel's per-font row height, not the
    // canvas line box (Calibri 10: 12.75 pt per line, not ~10 pt).
    installAutofitLinePitch()
    installHeaderUnhideDebounce()
    installSparseRowGeometry()
    installRangeThemeVisibilityGate(runtime)
    // A whole-cell superscript/subscript (Home ribbon, or <vertAlign> in the
    // file) must draw raised/lowered; Univer's plain painter ignores `va`.
    installVertAlignRender()
    // The dashed border on a copied range is a per-frame animation. It must
    // not keep repainting the scene while nobody is looking at it.
    installCopyAnimationIdle()
    installNumberAsTextAlertSeverity()
    installForceStringMarkGate(runtime.univer.__getInjector().get(SheetInterceptorService))
    // Hold the formula engine's per-chunk recalculation while file data streams
    // in; one merged cycle follows once the chunks stop.
    installFormulaStreamHold(runtime)
    // The window always starts blank now; still consume the one-shot
    // new-blank flag so it doesn't leak into the next workbook open.
    void window.desktopApi?.consumeNewBlankWorkbook?.()
    // Pull any shell-queued workbook ourselves: the shell's 'open' nudge loop
    // gives up after 30s, and on slow dev cold starts Univer mounts later than
    // that — the tab would strand as a blank in-memory workbook (no save, no
    // shapes) with the queued file silently never opened.
    void window.desktopApi?.hasQueuedWorkbook?.().then((queued) => {
      if (queued) void handleInspectWorkbook()
    })
    // Univer 0.25.1 also badges text parseable as date/time, phone numbers, and
    // other long numeric identifiers with "Number stored as text". Those values
    // should remain text, so clear the view type before the built-in marker
    // interceptor (priority 10). Short numeric text ("007", "20%") keeps its
    // warning.
    const dateTextDisposable = runtime.univer
      .__getInjector()
      .get(SheetInterceptorService)
      .intercept(INTERCEPTOR_POINT.CELL_CONTENT, {
        priority: 11,
        effect: InterceptorEffectEnum.Style,
        handler: (cell, _position, next) => {
          if (cell?.t === CellValueType.STRING && typeof cell.v === 'string') {
            if (dateTextKind(cell.v) === 'date-like') return next({ ...cell, t: undefined })
          }
          return next(cell)
        },
      })
    // Copying in a filtered sheet must skip hidden rows;
    // see filtered-copy.ts for why the built-in hook is not enough.
    const filteredCopyDisposable = installFilteredCopyHook(runtime)
    // A sort that cuts a shared formula group keeps the rest of the group (sort-formula-refs.ts).
    const sortFormulaRefsDisposable = installSortFormulaRefs(runtime)
    // Excel-compatible TSV plain text (TRUE/FALSE, quoted newlines).
    const tsvClipboardDisposable = installTsvClipboardFix(runtime)
    // Formula view: swap formula cells to their formula text per sheet.
    const formulaViewDisposable = installFormulaViewInterceptor(runtime, lazyWorkbookRef)
    // Formula bar shows harvested formula text on streamed workbooks whose
    // closure gave up; display-only, the engine never sees it.
    const formulaTextDisposable = installFormulaTextInterceptor(runtime, lazyWorkbookRef)
    // The fx bar grows to fit a wrapped formula instead of clipping it.
    const formulaBarAutosizeDisposable = installFormulaBarAutosize(runtime)
    const formulaBarSurfaceDisposable = installFormulaBarSurface(runtime)
    const fxButtonDisposable = installFxButtonHook(runtime)
    // A file formula the engine re-computes into an error shows the file's
    // cached result instead; display-only.
    const cachedValueDisposable = installCachedValueFallbackInterceptor(runtime, lazyWorkbookRef)
    // A wrapped formula result with CR/LF renders its line breaks.
    const formulaNewlineDisposable = installFormulaNewlineDisplay(runtime)
    // A file formula calling a function the engine lacks keeps its cached
    // value at install time — even when IFERROR/ISERROR would otherwise
    // swallow the #NAME? into the fallback literal.
    const functionProbeDisposable = installSupportedFunctionProbe(runtime)
    // Excel-parity number-format display: empty sections, text section,
    // _/* padding, General digit fitting, 1904 date-system serial shift.
    const numberFormatFixDisposable = installNumberFormatFix(
      runtime,
      () => lazyWorkbookRef.current?.file.date1904 === true,
    )
    // Decimal-comma regions: the grid, the editors and the formula bar speak
    // the region's notation; the model stays canonical.
    const numberSeparatorsDisposable = installNumberSeparators(runtime)
    const leadingSignFormulaDisposable = installLeadingSignFormula(runtime)
    // Backspace/Delete remove one character in connected scripts too (#3166)
    const graphemeDeleteDisposable = installGraphemeDelete(runtime)
    const errorAlignDisposable = installErrorValueAlignment(runtime)
    // CELL("filename") resolves the session's on-disk path; converted
    // imports (needsSaveAs) count as never-saved, like Excel.
    const cellFilenameDisposable = installCellFilenameFunction(runtime, () => {
      const file = lazyWorkbookRef.current?.file
      // A CSV session's on-disk identity is the original .csv, not the
      // converted temp copy the session streams from.
      return file && !file.needsSaveAs ? (file.csvPath ?? file.path ?? null) : null
    })
    // RATE converges near -100% via bisection instead of erroring.
    const rateFallbackDisposable = installRateFallback(runtime)
    // MINIFS/MAXIFS over zero matching cells return 0, not blank.
    const ifsEmptySetDisposable = installIfsEmptySetFix(runtime)
    // GROUPBY/PIVOTBY with Excel's bare-function argument shape.
    const excel365AggregatorsDisposable = installExcel365Aggregators(runtime)
    const excel365Disposable = installExcel365Functions(runtime)
    // Text numbers coerce by the session's separators, like Excel: "15,68"
    // computes as 15.68 under a comma-decimal language instead of the #VALUE!
    // the engine's en-US parse leaves there (genoffice#2883).
    const localeCoercionDisposable = installFormulaLocaleCoercion(getLang)
    // Repeated *IF(S) '=' compares on text columns survive the inverted-
    // index cache when the criteria was number-coerced ("2026-06").
    const criteriaCompareCacheDisposable = installCriteriaCompareCacheFix()
    // Escaped quotes ("") no longer shift lexer indices and silently
    // rewrite committed formulas.
    const formulaLexerFixDisposable = installFormulaLexerFix(runtime)
    // Renaming a sheet to a case variant of itself is not a duplicate.
    const sheetRenameFixDisposable = installSheetRenameFix()
    // Arrow keys stop at the sheet edge instead of wrapping to the far side.
    const selectionWrapGuardDisposable = installSelectionWrapGuard(runtime)
    // Arrows on a multi-cell selection collapse to the active cell first,
    // then move one step (Excel), instead of stepping past the range edge.
    const arrowCollapseDisposable = installArrowCollapse(runtime)
    const sheetProtectionDisposable = installSheetProtectionGuard(runtime, {
      getState: () => lazyWorkbookRef.current,
      notifyPreview: notifyPreviewWait,
      notify: (message) => {
        setMessage(message)
        showToast(message, 'error')
      },
    })
    const previewPermissionSub = runtime.univer
      .__getInjector()
      .get(SheetPermissionCheckController)
      .triggerPermissionUIEvent$.subscribe(() => {
        if (previewLock.current !== null) notifyPreviewWait()
      })
    const streamedColumnWidthDisposable = installStreamedColumnWidth(runtime, lazyWorkbookRef)
    const ctrlDragFillDisposable = installCtrlDragFill(runtime)
    // A context-menu submenu re-hovered within Univer's close delay stays
    // invisible; re-trigger its positioning (genoffice#337).
    const contextSubmenuReopenDisposable = installContextSubmenuReopenFix()
    // Moving to another item closes the open submenu at once, as a macOS
    // menu does, instead of after Univer's 500 ms delay.
    const contextSubmenuSwitchDisposable = installContextSubmenuSwitch()
    // Enter in a context-menu count box (insert N rows/columns, column
    // width) runs the row's action instead of only committing the number.
    installMenuInputEnter(runtime)
    const cellContextMenuDisposable = installCellContextMenu(runtime)
    // Pasting into an anchor-shaped target (rows a multiple, columns
    // narrower than the copy — or vice versa) repeats like Excel.
    installClipboardAnchorTile(runtime)
    // Row-header double-click autofits every selected row, like Excel.
    const multiRowAutofitDisposable = installMultiRowAutofit(runtime)
    const formatPainterDisposable = installFormatPainter(runtime, (active, turnedOff) => {
      setFormatPainterActive(active)
      if (turnedOff) setMessage('')
    })
    // Ctrl/Cmd+Arrow data-edge jumps must stop at formula cells even when
    // their values are empty strings or not yet materialized (cache mode).
    registerExcelJumpNav(runtime)
    // Ctrl+arrow (mac: Option) word jumps inside the cell editor / formula bar
    registerEditorWordJump(runtime)
    // Excel-standard keys Univer doesn't ship: worksheet-tab switching,
    // Ctrl+Home/End, Home, whole row/column selection. The used-end hint
    // covers streamed workbooks whose cell matrix is a loaded window.
    registerExcelShortcuts(
      runtime,
      (subUnitId) => {
        const state = lazyWorkbookRef.current
        if (!state) return null
        const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
        if (!sheet || sheet.rowCount <= 0 || sheet.columnCount <= 0) return null
        // positional mapping: an insert/delete moves the used end only when it
        // sits at or before it — a distant insert in the empty grid does not
        const ops = state.editJournal.structuralOps.get(subUnitId) ?? []
        const row = lastSurvivingScreenLine(ops, 'row', sheet.rowCount - 1)
        const column = lastSurvivingScreenLine(ops, 'column', sheet.columnCount - 1)
        return row !== null && column !== null ? { row, column } : null
      },
      setCellsDialog,
    )
    // Wide expression CF rules register folded/windowed formula ranges so
    // the engine stops rebuilding millions of per-cell dependency trees on
    // every stream-in recalculation (genoffice#158).
    const cfFormulaFoldDisposable = installCfFormulaFold(runtime)
    // duplicateValues / uniqueValues compare display text like Excel (1981233
    // and "1981233" are duplicates).
    const cfDisplayKeyDisposable = installCfDisplayKeyCompare(runtime)
    // Empty-value formula results (IFERROR/IF/CHOOSE over blank refs)
    // display as 0 like Excel.
    const nullResultDisposable = installFormulaNullResultFix(runtime)
    // Copy/cut load their selection into the lazy window first so streamed
    // workbooks don't serialize blanks for never-viewed rows.
    const copyMaterializeDisposable = installCopyMaterialize(runtime, lazyWorkbookRef, setMessage)
    statusBarStatsFilterRef.current = installStatusBarStatsFilter(
      runtime,
      () => statusBarFuncsRef.current,
    )
    // Footer statistics on streamed workbooks aggregate the real file, not
    // the loaded window (a whole-column count read 191 on a 185k-row file).
    const statusBarFileStatsDisposable = installStatusBarFileStats({
      runtime,
      lazyWorkbookRef,
      aggregate: (sheetId, bounds) =>
        aggregateWorkbookRange(readContext(), sheetId, bounds, { skipFileHiddenRows: true }),
    })
    // Validation dropdowns and input messages follow the active cell, matching Excel.
    const dataValidationChromeDisposable = installActiveCellDataValidationChrome(runtime)
    // Excel shows no invalid-data marker until Circle Invalid Data is run.
    const dataValidationMarkerDisposable = installInvalidDataMarkerSuppression(runtime)
    // A note that carries a picture shows it under Univer's note popup: the
    // popup itself is text-only (see note-pictures.ts).
    const notePopupCardDisposable = installNotePopupCard(runtime, {
      picturesAt: notePictureAt,
      onCard: setNotePopupCard,
    })
    // 网格右键里"对助手隐藏所选单元格"那一项：由 Univer 自己的菜单承载，
    // 不替换它，其余菜单项照常。
    const redactMenuDisposable = installRedactMenu(runtime, onRedactSelection)
    const threadedCommentDisposable = installThreadedCommentAffordances(runtime, {
      theme: () => (isDarkTheme() ? 'dark' : 'light'),
      onHover: setThreadHover,
    })
    threadStore.onChange = (sheetId) => {
      const state = lazyWorkbookRef.current
      if (!state) return
      recordNoteChange(state.editJournal, sheetId)
      setPendingEdits(journalSize(state.editJournal))
    }
    void window.desktopApi.getUserDisplayName?.().then((name) => threadStore.setAuthor(name))
    const offAuthorChanged = window.desktopApi.onUserDisplayNameChanged?.((name) =>
      threadStore.setAuthor(name),
    )
    // Univer's own UI (rule-management panels, dialogs) follows the app
    // language instead of hard-coded English.
    void applyUniverLocale(runtime, getLang())
    // 计算模式默认值来自插件设置（设置页 / 上次在 Ribbon 里的选择）。
    const manualAtBoot = currentSettings().calcMode === 'manual'
    setManualCalculation(runtime, manualAtBoot)
    setCalcManual(manualAtBoot)
    // Rule-management panels show what each rule actually does: list options /
    // source range, CF formula text, ⚠ on #REF! dead rules.
    const ruleDetailDisposable = installRuleDetail(runtime)
    // Ctrl+F covers every row of a streamed workbook, not just the loaded
    // window: the bridge pages the underlying file for out-of-window hits.
    const lazyFindDisposable = installLazyFindBridge({ runtime, lazyWorkbookRef, setMessage })
    // Replace mode searches as you type, like find mode, so Replace / Replace
    // All enable without a separate Find click.
    const replaceAutoSearchDisposable = installReplaceAutoSearch(
      runtime.univer.__getInjector().get(IFindReplaceService),
    )
    // Ctrl+F / Ctrl+H open the app's Excel-style Find & Replace panel; the
    // stock Univer dialog still mounts (it carries the session lifecycle) but
    // a styles.css rule keeps it invisible.
    setFindReplaceService(runtime.univer.__getInjector().get(IFindReplaceService))
    // A canvas extension highlights the active row and column without
    // allocating per-selection float DOM or covering interactive visuals.
    crossHighlightRef.current = installCrossHighlight(runtime, {
      theme: () => (isDarkTheme() ? 'dark' : 'light'),
    })
    // Excel's headers: grey labels, the selected rows/columns in bold green
    const headerEcho = installHeaderEcho(runtime, () => (isDarkTheme() ? 'dark' : 'light'))
    const gutterHost = document.querySelector<HTMLElement>('.workbook-area')
    outlineGutterRef.current = gutterHost
      ? installOutlineGutter({
          runtime,
          host: gutterHost,
          state: () => lazyWorkbookRef.current,
          onToggleGroup: (axis, group, collapsed) =>
            toggleOutlineGroup(dataToolsContext(), axis, group, collapsed),
          onLevel: (axis, level) => showOutlineLevel(dataToolsContext(), axis, level),
        })
      : null
    const scrollDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.Scroll,
      (params) => {
        const { worksheet } = params
        // The event carries the true post-scroll position; getVisibleRange
        // inside loadVisibleRange lags a frame.
        const eventStart = params as { sheetViewStartRow?: number; sheetViewStartColumn?: number }
        void loadVisibleRange(
          runtime,
          lazyWorkbookRef,
          worksheet,
          setMessage,
          typeof eventStart.sheetViewStartRow === 'number' &&
            typeof eventStart.sheetViewStartColumn === 'number'
            ? { row: eventStart.sheetViewStartRow, column: eventStart.sheetViewStartColumn }
            : undefined,
        )
        let visible: ReturnType<typeof worksheet.getVisibleRange>
        try {
          visible = worksheet.getVisibleRange()
        } catch {
          // The lazy loader falls back to the top-left viewport while Univer
          // replaces its scroll controller; visual installation can wait.
          return
        }
        const viewportKey = visible
          ? `${worksheet.getSheetId()}:${visible.startRow}:${visible.endRow}:${visible.startColumn}:${visible.endColumn}`
          : worksheet.getSheetId()
        if (visualViewportKeyRef.current === viewportKey) return
        visualViewportKeyRef.current = viewportKey
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
        queueSparklineInstall(runtime, lazyWorkbookRef, sparklineDisposablesRef, sparklineTimerRef)
      },
    )
    const zoomDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetZoomChanged,
      ({ worksheet }) => {
        setZoomPercent(Math.round(worksheet.getZoom() * 100))
      },
    )
    // In-cell editor open/closed, read by the AutoSave tick: saving reloads
    // the workbook and would wipe an in-progress edit.
    // The main-process close guard only sees what the renderer reports, so an
    // open editor counts as one pending edit until it closes (its commit, if
    // any, then lands in the journal). Reported on open/close only — never per
    // keystroke.
    const syncCellEditorPending = (): void => {
      const state = lazyWorkbookRef.current
      window.desktopApi?.notifyPendingEdits?.(
        pendingEditsForClose(state ? journalSize(state.editJournal) : 0, editingCellRef.current),
      )
    }
    const editStartDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetEditStarted,
      () => {
        editingCellRef.current = true
        syncCellEditorPending()
      },
    )
    const editEndDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SheetEditEnded,
      () => {
        editingCellRef.current = false
        syncCellEditorPending()
        scheduleRecoveryRef.current()
      },
    )
    const sheetDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.ActiveSheetChanged,
      ({ activeSheet }) => {
        setActiveSheetId(activeSheet.getSheetId())
        if (installingFileSkeleton.current) return
        syncProgressivePreview(activeSheet.getSheetId())
        const state = lazyWorkbookRef.current
        const sheetId = activeSheet.getSheetId()
        const viewport = loadVisibleRange(runtime, lazyWorkbookRef, activeSheet, setMessage)
        if (state?.closure.bySheet) {
          const afterViewport = () => loadProgressiveSheetIndexes(runtime, state, sheetId)
          void viewport.then(afterViewport, afterViewport)
        }
        // formula view is per-sheet (sheetView/@showFormulas)
        applyShowFormulasView(runtime, lazyWorkbookRef.current, activeSheet.getSheetId())
        // zoom is per-sheet state; echo the new sheet's level
        setZoomPercent(Math.round(activeSheet.getZoom() * 100))
        refreshSelectionFormatRef.current()
        visualViewportKeyRef.current = ''
        if (!lazyWorkbookRef.current) {
          queueDemoVisualInstall(runtime)
        }
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
        queueSparklineInstall(runtime, lazyWorkbookRef, sparklineDisposablesRef, sparklineTimerRef)
      },
    )
    const editDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.BeforeSheetEditStart,
      (event) => {
        const state = lazyWorkbookRef.current
        if (!state) return
        const sheetId = event.worksheet.getSheetId()
        const sheet = state.file.sheets.find((candidate) => candidate.id === sheetId)
        if (!sheet) return
        if (sheet.progressive && !state.sheetProtections.has(sheetId)) {
          event.cancel = true
          notifyPreviewWait()
          return
        }
        // Pivot output is baked into the worksheet; editing it would corrupt
        // the file's pivot semantics. Protected in every load mode.
        if (
          sheet.pivotRanges.some(
            (range) =>
              event.row >= range.startRow &&
              event.row <= range.endRow &&
              event.column >= range.startColumn &&
              event.column <= range.endColumn,
          )
        ) {
          event.cancel = true
          setMessage(t('appPivotCellNoEdit'))
          return
        }
        // Fully-loaded workbooks have nothing left to stream in.
        if (state.flags.preloadComplete) return
        // Editing a cell whose original content hasn't streamed in yet would
        // silently overwrite data the user never saw. Beyond the file's used
        // range every cell is genuinely empty, so those edits are safe — and
        // so are rows/columns inserted this session (journal-owned, nothing
        // streams into them). Bounds are screen-space: structural ops shift
        // the data extent.
        const ops = state.editJournal.structuralOps.get(sheetId) ?? []
        const beyondData =
          event.row >= sheet.rowCount + netAxisDelta(ops, 'row') ||
          event.column >= sheet.columnCount + netAxisDelta(ops, 'column')
        const journalOwned =
          ops.length > 0 &&
          (screenToFile(ops, 'row', event.row) === null ||
            screenToFile(ops, 'column', event.column) === null)
        const loaded = state.loadedRanges.get(sheetId)
        const inLoaded =
          loaded !== undefined &&
          event.row >= loaded.startRow &&
          event.row <= loaded.endRow &&
          event.column >= loaded.startColumn &&
          event.column <= loaded.endColumn
        // frozen rows and columns (or a split's panes) stay loaded
        const panes = pinnedPanes(state, sheetId, sheet)
        const pinnedRows = pinnedRowBand(panes)
        const pinnedColumns = pinnedColumnBand(panes)
        const inFrozen =
          loaded !== undefined &&
          ((pinnedRows !== null && event.row >= pinnedRows[0] && event.row <= pinnedRows[1]) ||
            (pinnedColumns !== null &&
              event.column >= pinnedColumns[0] &&
              event.column <= pinnedColumns[1]))
        if (!beyondData && !journalOwned && !inLoaded && !inFrozen) {
          event.cancel = true
          setMessage(t('appAreaStreaming'))
        }
      },
    )
    const calcEndDisposable = runtime.univerAPI.getFormula().calculationEnd((executed) => {
      if (executed === FormulaExecutedStateType.SUCCESS) {
        flushPendingChartDataSync(visualSyncContext())
      }
    })
    const journalDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CommandExecuted,
      (event) => {
        if (journalSuppression.active) return
        // The formula engine re-applies cached results with these execution
        // options; they are derived state, never user edits. They can still
        // land inside a chart series' c:f range, so dirty those cells for the
        // live chart sync (the user's own edit already queued its bounds).
        const options = event.options as { fromFormula?: boolean } | undefined
        const resultSync = formulaResultSyncBounds(
          { id: event.id, options, params: event.params },
          (id) => id === SET_RANGE_VALUES_MUTATION,
          cellValueBounds,
        )
        // Only after a user edit: the recalculation on open and volatile
        // cells must not journal a chart edit into an untouched workbook.
        const resultState = lazyWorkbookRef.current
        if (resultSync && (!resultState || journalSize(resultState.editJournal) > 0)) {
          queueChartDataSync(resultSync.sheetId, resultSync.bounds)
        }
        if (options?.fromFormula) return
        // The copy finished (or failed); a stale source must not claim a
        // later, unrelated insert-sheet.
        if (event.id === COPY_SHEET_COMMAND) {
          pendingCopySource = undefined
          return
        }
        const rowColumn = ROW_COLUMN_MUTATIONS[event.id]
        const merge = MERGE_MUTATIONS[event.id]
        const axisAttr = AXIS_ATTR_MUTATIONS[event.id]
        if (
          event.id !== SET_RANGE_VALUES_MUTATION &&
          event.id !== SET_NUMFMT_MUTATION &&
          !rowColumn &&
          !merge &&
          !axisAttr &&
          !SHEET_LIFECYCLE_MUTATIONS.has(event.id) &&
          event.id !== REORDER_RANGE_MUTATION &&
          !FILTER_MUTATIONS.has(event.id) &&
          !CF_MUTATIONS.has(event.id) &&
          !DV_MUTATIONS.has(event.id) &&
          !DEFINED_NAME_MUTATIONS.has(event.id) &&
          !NOTE_MUTATIONS.has(event.id) &&
          event.id !== MOVE_RANGE_MUTATION &&
          event.id !== MOVE_ROWS_MUTATION &&
          event.id !== SET_FROZEN_MUTATION &&
          event.id !== HELD_FREEZE_MUTATION &&
          event.id !== TOGGLE_GRIDLINES_MUTATION &&
          event.id !== SET_RIGHT_TO_LEFT_MUTATION &&
          event.id !== SET_ZOOM_OPERATION &&
          event.id !== SET_ZOOM_COMMAND
        ) {
          return
        }
        const state = lazyWorkbookRef.current
        // docRev：内容型 mutation 推进页面模型身份。视图类操作（缩放 / 网格线 /
        // 冻结 / 反向）不影响单元格坐标，不得计进去，否则 agent 会被无关操作打废。
        if (
          event.id !== SET_FROZEN_MUTATION &&
          event.id !== TOGGLE_GRIDLINES_MUTATION &&
          event.id !== SET_RIGHT_TO_LEFT_MUTATION &&
          event.id !== SET_ZOOM_OPERATION &&
          event.id !== SET_ZOOM_COMMAND
        ) {
          bumpDocRev()
        }
        if (!state) {
          // Demo mode journals nothing, but chart↔data sync still applies.
          if (event.id === SET_RANGE_VALUES_MUTATION) {
            const demoParams = event.params as
              { subUnitId?: string; cellValue?: unknown } | undefined
            const bounds = cellValueBounds(demoParams?.cellValue)
            if (demoParams?.subUnitId && bounds) queueChartDataSync(demoParams.subUnitId, bounds)
          }
          return
        }
        const params = event.params as
          | {
              unitId?: string
              subUnitId?: string
              cellValue?: unknown
              range?: IRange
              ranges?: IRange[]
              order?: Record<number, number>
              name?: string
              sheet?: { id?: string; name?: string }
            }
          | undefined
        if (params?.unitId !== `file-${state.file.sha256}`) return
        if (SHEET_LIFECYCLE_MUTATIONS.has(event.id)) {
          if (event.id === 'sheet.mutation.insert-sheet') {
            const { id, name } = params.sheet ?? {}
            if (typeof id === 'string' && typeof name === 'string') {
              if (pendingCopySource !== undefined) {
                recordSheetDuplicate(state.editJournal, id, name, pendingCopySource)
                threadStore.copySheet(pendingCopySource, id)
                if (
                  lazySheetMeta(state, pendingCopySource) &&
                  !(state.formulaMode && state.flags.preloadComplete)
                ) {
                  state.streamAliases.set(id, pendingCopySource)
                  const resident = state.loadedRanges.get(pendingCopySource)
                  if (resident) state.loadedRanges.set(id, resident)
                  // The copy becomes active before this handler ran; its
                  // first viewport load found no meta and bailed.
                  setTimeout(() => {
                    if (lazyWorkbookRef.current !== state) return
                    const copy = runtime.univerAPI.getActiveWorkbook()?.getSheetBySheetId(id)
                    if (copy) void loadVisibleRange(runtime, lazyWorkbookRef, copy, setMessage)
                  }, 0)
                }
                pendingCopySource = undefined
              } else {
                recordSheetInsert(state.editJournal, id, name)
              }
            }
          } else if (event.id === 'sheet.mutation.remove-sheet') {
            if (typeof params.subUnitId === 'string') {
              recordSheetRemove(state.editJournal, params.subUnitId)
              threadStore.removeSheet(params.subUnitId)
            }
          } else if (event.id === 'sheet.mutation.set-worksheet-order') {
            recordSheetOrderChange(state.editJournal)
          } else if (event.id === 'sheet.mutation.set-worksheet-hidden') {
            const hidden = (params as { hidden?: number | boolean }).hidden
            if (typeof params.subUnitId === 'string' && hidden !== undefined) {
              const originallyHidden =
                state.file.sheets.find((sheet) => sheet.id === params.subUnitId)?.hidden ?? false
              recordSheetHidden(
                state.editJournal,
                params.subUnitId,
                hidden === true || hidden === 1,
                originallyHidden,
              )
            }
          } else if (event.id === 'sheet.mutation.set-tab-color') {
            if (typeof params.subUnitId === 'string') {
              recordSheetTabColor(
                state.editJournal,
                params.subUnitId,
                (params as { color?: unknown }).color,
                state.file.sheets.find((sheet) => sheet.id === params.subUnitId)?.tabColor,
              )
            }
          } else if (typeof params.subUnitId === 'string' && typeof params.name === 'string') {
            const originalName = state.file.sheets.find(
              (sheet) => sheet.id === params.subUnitId,
            )?.name
            // The live sync matches series refs against live sheet names, so
            // in-memory refs must follow the rename (the file's own c:f refs
            // are rewritten independently at save time).
            const previousName =
              state.editJournal.sheets.renamed.get(params.subUnitId) ??
              state.editJournal.sheets.added.get(params.subUnitId)?.name ??
              originalName
            recordSheetRename(state.editJournal, params.subUnitId, params.name, originalName)
            if (previousName !== undefined && previousName !== params.name) {
              renameChartRefsForSheet(state, previousName, params.name)
            }
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Move-range carries its sheet ids inside from/to, not at top level.
        if (event.id === MOVE_RANGE_MUTATION) {
          const move = event.params as
            | {
                from?: { subUnitId?: string; value?: unknown }
                to?: { subUnitId?: string; value?: unknown }
                fromRange?: IRange
                toRange?: IRange
              }
            | undefined
          const fromSheet = move?.from?.subUnitId ?? params.subUnitId
          const toSheet = move?.to?.subUnitId ?? params.subUnitId
          const fromRange = move?.fromRange ?? matrixBounds(move?.from?.value)
          const toRange = move?.toRange ?? matrixBounds(move?.to?.value)
          if (fromSheet && fromRange) journalRangeSnapshot(runtime, state, fromSheet, fromRange)
          if (toSheet && toRange) journalRangeSnapshot(runtime, state, toSheet, toRange)
          if (fromSheet && fromRange && toSheet && toRange) {
            threadStore.moveRange(fromSheet, fromRange, toSheet, toRange)
          }
          // Moved cells feed charts too, same as value mutations.
          if (fromSheet && fromRange) queueChartDataSync(fromSheet, fromRange)
          if (toSheet && toRange) queueChartDataSync(toSheet, toRange)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Workbook-level: defined-name mutations carry no subUnitId.
        if (DEFINED_NAME_MUTATIONS.has(event.id)) {
          recordDefinedNamesChange(state.editJournal)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // The sheets-note mutations name their sheet `sheetId`, not
        // `subUnitId` — they must be handled before the generic subUnitId
        // guard, which silently swallowed every note edit (notes changed on
        // screen but never reached the save).
        if (NOTE_MUTATIONS.has(event.id)) {
          const noteSheetId = (params as { sheetId?: string }).sheetId ?? params.subUnitId
          if (noteSheetId) {
            recordNoteChange(state.editJournal, noteSheetId)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (!params.subUnitId) return
        if (axisAttr) {
          const attrParams = event.params as {
            ranges?: IRange[]
            rowHeight?: number | Record<number, number>
            colWidth?: number | Record<number, number>
            autoHeightInfo?: number | Record<number, number>
          }
          const uniform = axisAttr.axis === 'row' ? attrParams.rowHeight : attrParams.colWidth
          const toFileSize = (pixels: number): number =>
            axisAttr.axis === 'row'
              ? Math.round(pixels * 0.75 * 100) / 100
              : pixelsToCharacterWidth(pixels)
          for (const range of attrParams.ranges ?? []) {
            const start = axisAttr.axis === 'row' ? range.startRow : range.startColumn
            const end = axisAttr.axis === 'row' ? range.endRow : range.endColumn
            if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) continue
            if (end - start >= 100_000) continue
            const sizeKind = axisAttr.axis === 'row' ? 'set-row-size' : 'set-col-size'
            if (axisAttr.kind === 'hidden') {
              recordStructuralOp(state.editJournal, params.subUnitId, {
                kind: axisAttr.axis === 'row' ? 'set-rows-hidden' : 'set-cols-hidden',
                start,
                end,
                hidden: axisAttr.hidden === true,
              })
            } else if (axisAttr.kind === 'auto-size') {
              // Setting an explicit height ALSO emits this mutation with
              // autoHeightInfo=0 (auto off) — only auto ON resets the height.
              const info = attrParams.autoHeightInfo
              if (typeof info === 'number') {
                if (info === 1) {
                  recordStructuralOp(state.editJournal, params.subUnitId, {
                    kind: sizeKind,
                    start,
                    end,
                    size: null,
                  })
                }
              } else if (info && typeof info === 'object') {
                for (let line = start; line <= end; line += 1) {
                  if (info[line] !== 1) continue
                  recordStructuralOp(state.editJournal, params.subUnitId, {
                    kind: sizeKind,
                    start: line,
                    end: line,
                    size: null,
                  })
                }
              }
            } else if (typeof uniform === 'number') {
              recordStructuralOp(state.editJournal, params.subUnitId, {
                kind: sizeKind,
                start,
                end,
                size: toFileSize(uniform),
              })
            } else if (uniform && typeof uniform === 'object') {
              // Per-line sizes (undo restores): one op per line in the range.
              for (let line = start; line <= end; line += 1) {
                const pixels = uniform[line]
                if (typeof pixels !== 'number') continue
                recordStructuralOp(state.editJournal, params.subUnitId, {
                  kind: sizeKind,
                  start: line,
                  end: line,
                  size: toFileSize(pixels),
                })
              }
            }
          }
          // Resizes and hidden lines move the automatic page boundaries.
          if (pageBreakLayersRef.current.has(params.subUnitId)) {
            installPageBreakLayers(params.subUnitId)
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (FILTER_MUTATIONS.has(event.id)) {
          recordFilterChange(state.editJournal, params.subUnitId)
          if (
            event.id === 'sheet.mutation.set-filter-range' &&
            isLargeFilterSheet(state, params.subUnitId)
          ) {
            const worksheet = runtime.univerAPI
              .getActiveWorkbook()
              ?.getSheetBySheetId(params.subUnitId)
            if (worksheet) extendLargeFilterRange(runtime, state, worksheet)
          }
          if (event.id === 'sheet.mutation.remove-filter') {
            resetLargeFilter(state, params.subUnitId)
            const worksheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
            if (worksheet?.getSheetId() === params.subUnitId) {
              void loadVisibleRange(runtime, lazyWorkbookRef, worksheet, setMessage)
            }
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (CF_MUTATIONS.has(event.id)) {
          recordCfChange(state.editJournal, params.subUnitId)
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (DV_MUTATIONS.has(event.id)) {
          if (params.subUnitId) {
            recordDvChange(state.editJournal, params.subUnitId)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        // the freeze a split sheet holds aside is still the sheet's own: saved like one
        const heldFreeze = event.id === HELD_FREEZE_MUTATION
        if (event.id === SET_FROZEN_MUTATION || heldFreeze) {
          const freeze = event.params as
            | {
                subUnitId?: string
                startRow?: number
                startColumn?: number
                ySplit?: number
                xSplit?: number
              }
            | undefined
          if (isViewSplit(event.params)) {
            // A view split is no freeze of the sheet: nothing to journal or
            // save. Its panes stay on screen like frozen ones, so the
            // streaming eviction guard and strip loaders keep and fetch
            // them, wherever the top pane's rows start; once it ends, the
            // sheet's own freeze is what they keep again.
            if (freeze?.subUnitId) {
              setSplitPanes(
                state,
                freeze.subUnitId,
                splitRef.current?.sheetId() === freeze.subUnitId ? panesOfFreeze(freeze) : null,
              )
              state.frozenStripKeys.delete(freeze.subUnitId)
              state.frozenRowStripKeys.delete(freeze.subUnitId)
              const splitSheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
              if (splitSheet?.getSheetId() === freeze.subUnitId) {
                void loadVisibleRange(runtime, lazyWorkbookRef, splitSheet, setMessage)
              }
            }
            return
          }
          // the sheet's own freeze (the split controller has already let a
          // split go when one takes its place)
          if (freeze?.subUnitId && !heldFreeze) setSplitPanes(state, freeze.subUnitId, null)
          // Recording from the mutation (not the ribbon handler) keeps the
          // journal in step with Univer's undo/redo of the freeze.
          if (freeze?.subUnitId && !isSheetRemoved(state.editJournal, freeze.subUnitId)) {
            const frozenRows = Math.max(0, freeze.ySplit ?? 0)
            const frozenColumns = Math.max(0, freeze.xSplit ?? 0)
            recordPageSetup(state.editJournal, freeze.subUnitId, { frozenRows, frozenColumns })
            setPendingEdits(journalSize(state.editJournal))
            // The streaming eviction guard and the frozen strip loaders read
            // the freeze from the parsed file model, which an in-session
            // freeze never reached — the guard stayed off and the next window
            // advance null-wiped the pinned rows (a frozen top row that
            // "unfroze" after scrolling a streamed workbook — really pinned
            // but blank).
            // Keep the model in step with the mutation (ribbon, AI op,
            // undo/redo alike) and refetch the strips for the new split.
            const sheetMeta = state.file.sheets.find(
              (candidate) => candidate.id === freeze.subUnitId,
            )
            if (sheetMeta) {
              sheetMeta.freeze =
                frozenRows === 0 && frozenColumns === 0 ? null : { frozenRows, frozenColumns }
              state.frozenStripKeys.delete(freeze.subUnitId)
              state.frozenRowStripKeys.delete(freeze.subUnitId)
              const frozenSheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
              if (frozenSheet?.getSheetId() === freeze.subUnitId) {
                void loadVisibleRange(runtime, lazyWorkbookRef, frozenSheet, setMessage)
              }
            }
          }
          return
        }
        if (event.id === TOGGLE_GRIDLINES_MUTATION) {
          const gridlines = event.params as
            { subUnitId?: string; showGridlines?: number } | undefined
          if (
            gridlines?.subUnitId &&
            gridlines.showGridlines !== undefined &&
            !isSheetRemoved(state.editJournal, gridlines.subUnitId)
          ) {
            recordPageSetup(state.editJournal, gridlines.subUnitId, {
              showGridlines: gridlines.showGridlines === 1,
            })
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (event.id === SET_RIGHT_TO_LEFT_MUTATION) {
          // Journaling from the mutation (not the ribbon handler) keeps the
          // save in step with Univer's own undo/redo of the direction flip;
          // the rebuild also re-runs the mirrored viewport anchors, which
          // undo/redo dispatches without the command's render side effects.
          const rtl = event.params as { subUnitId?: string; rightToLeft?: number } | undefined
          if (
            rtl?.subUnitId &&
            rtl.rightToLeft !== undefined &&
            !isSheetRemoved(state.editJournal, rtl.subUnitId)
          ) {
            recordPageSetup(state.editJournal, rtl.subUnitId, {
              rightToLeft: rtl.rightToLeft === 1,
            })
            setPendingEdits(journalSize(state.editJournal))
          }
          refreshSheetRender(runtime)
          return
        }
        if (event.id === SET_ZOOM_OPERATION || event.id === SET_ZOOM_COMMAND) {
          // Excel persists the normal-view zoom in the file; without this the
          // save keeps the stored zoom and the post-save session reload snaps
          // the view back to it.
          const zoom = event.params as { subUnitId?: string; zoomRatio?: number } | undefined
          if (
            zoom?.subUnitId &&
            typeof zoom.zoomRatio === 'number' &&
            Number.isFinite(zoom.zoomRatio) &&
            !isSheetRemoved(state.editJournal, zoom.subUnitId)
          ) {
            recordPageSetup(state.editJournal, zoom.subUnitId, {
              zoomScale: Math.min(400, Math.max(10, Math.round(zoom.zoomRatio * 100))),
            })
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (event.id === REORDER_RANGE_MUTATION) {
          if (params.range) {
            journalRangeSnapshot(runtime, state, params.subUnitId, params.range, params.order)
            // Sorted cells feed charts too, same as value mutations.
            queueChartDataSync(params.subUnitId, params.range)
            setPendingEdits(journalSize(state.editJournal))
          }
          return
        }
        if (rowColumn || event.id === MOVE_ROWS_MUTATION) {
          let structuralOp: StructuralJournalOp
          if (rowColumn) {
            const range = params.range
            if (!range) return
            const index = rowColumn.axis === 'row' ? range.startRow : range.startColumn
            const count =
              rowColumn.axis === 'row'
                ? range.endRow - range.startRow + 1
                : range.endColumn - range.startColumn + 1
            if (count <= 0) return
            structuralOp = { kind: rowColumn.kind, index, count }
          } else {
            const move = event.params as { sourceRange?: IRange; targetRange?: IRange } | undefined
            if (!move?.sourceRange || !move.targetRange) return
            const index = move.sourceRange.startRow
            const count = move.sourceRange.endRow - move.sourceRange.startRow + 1
            const before = move.targetRange.startRow
            if (count <= 0 || (before >= index && before <= index + count)) return
            structuralOp = { kind: 'move-rows', index, count, before }
          }
          const structuralSheetId = params.subUnitId
          // Refs are matched by live sheet name (they follow renames).
          const structuralSheetName =
            runtime.univerAPI
              .getActiveWorkbook()
              ?.getSheetBySheetId(structuralSheetId)
              ?.getSheetName() ??
            state.file.sheets.find((sheet) => sheet.id === structuralSheetId)?.name
          // Undo of a filled insert (see below) must still cancel the insert:
          // drop the fill op so the inverse remove meets the insert itself.
          if (rowColumn && rowColumn.kind.startsWith('remove')) {
            const ops = state.editJournal.structuralOps.get(structuralSheetId)
            const fill = ops?.[ops.length - 1]
            const insert = ops?.[ops.length - 2]
            const rows = rowColumn.axis === 'row'
            if (
              fill &&
              insert &&
              'level' in fill &&
              fill.kind === (rows ? 'set-rows-outline' : 'set-cols-outline') &&
              'index' in insert &&
              insert.kind === (rows ? 'insert-rows' : 'insert-cols') &&
              insert.index === structuralOp.index &&
              insert.count === structuralOp.count &&
              fill.start === structuralOp.index &&
              fill.end === structuralOp.index + structuralOp.count - 1
            ) {
              ops.pop()
            }
          }
          recordStructuralOp(
            state.editJournal,
            structuralSheetId,
            structuralOp,
            structuralSheetName,
          )
          if (structuralOp.kind === 'move-rows') {
            const outline = sheetOutline(state, structuralSheetId)
            moveOutlineEntries(
              outline.rows,
              structuralOp.index,
              structuralOp.count,
              structuralOp.before,
            )
            outline.version += 1
          }
          if (rowColumn) {
            const outline = sheetOutline(state, structuralSheetId)
            const filled = shiftOutlineEntries(
              rowColumn.axis === 'row' ? outline.rows : outline.cols,
              structuralOp.index,
              rowColumn.kind.startsWith('insert') ? structuralOp.count : -structuralOp.count,
            )
            if (filled > 0) {
              recordStructuralOp(state.editJournal, structuralSheetId, {
                kind: rowColumn.axis === 'row' ? 'set-rows-outline' : 'set-cols-outline',
                start: structuralOp.index,
                end: structuralOp.index + structuralOp.count - 1,
                level: filled,
              })
            }
            outline.version += 1
          }
          threadStore.applyStructuralOp(structuralSheetId, structuralOp)
          // File visuals shift on-screen too (the save shifts the file's own
          // anchors and c:f refs independently); keeping the in-memory copy in
          // the new space keeps the preview and the live data sync honest.
          state.file.visuals.forEach((visual, at) => {
            state.file.visuals[at] = shiftVisualForStructuralOp(
              visual,
              structuralSheetId,
              structuralSheetName,
              structuralOp,
            )
          })
          refreshLazyVisuals(state)
          // Allow-edit ranges are kept in screen space; the page-break
          // overlay's boundaries moved with the rows/columns too.
          const protectedRanges = state.sheetProtectedRanges.get(structuralSheetId)
          if (protectedRanges && protectedRanges.length > 0) {
            state.sheetProtectedRanges.set(
              structuralSheetId,
              mapProtectedRanges(protectedRanges, [structuralOp]),
            )
          }
          if (pageBreakLayersRef.current.has(structuralSheetId)) {
            installPageBreakLayers(structuralSheetId)
          }
          // Univer shifted its installed cells itself, but the loaded-range
          // bookkeeping and frozen strip are now stale — refetch the viewport
          // through the updated coordinate mapping. Moves are exempt: they
          // are gated to fully loaded sheets, and the refetch would re-install
          // cells through undoable commands, burying the move's undo entry.
          if (structuralOp.kind !== 'move-rows') {
            state.loadedRanges.delete(params.subUnitId)
            state.frozenStripKeys.delete(params.subUnitId)
          }
          // Pinned closure values shift with the model; pinned formulas are
          // dropped — Univer rewrote their references in the model, so a
          // stale snapshot must not be re-applied after eviction.
          const pinnedClosure = state.closure.pinned.get(params.subUnitId)
          if (pinnedClosure && 'index' in structuralOp) {
            const shifted = shiftPinnedCells(pinnedClosure, structuralOp)
            for (const [key, cell] of [...shifted]) {
              if (cell.f !== undefined) shifted.delete(key)
            }
            state.closure.pinned.set(params.subUnitId, shifted)
          }
          // The recalc fallback reads the on-disk file; structural edits
          // desync every coordinate, so its overlays must not re-apply.
          state.recalc.overlay.clear()
          state.recalc.formulaCells.clear()
          const activeSheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
          if (activeSheet?.getSheetId() === params.subUnitId) {
            void loadVisibleRange(runtime, lazyWorkbookRef, activeSheet, setMessage)
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        if (merge) {
          for (const range of params.ranges ?? []) {
            if (range.endRow < range.startRow || range.endColumn < range.startColumn) continue
            recordStructuralOp(state.editJournal, params.subUnitId, {
              kind: merge,
              range: {
                startRow: range.startRow,
                endRow: range.endRow,
                startColumn: range.startColumn,
                endColumn: range.endColumn,
              },
            })
          }
          setPendingEdits(journalSize(state.editJournal))
          return
        }
        // Copy-sheet batches a large source's cellData into follow-up chunk
        // mutations; the save clones the worksheet part, so journaling them
        // as edits would duplicate (and re-encode) content the clone covers.
        // A >20k-cell paste (and its undo/redo) splits into chunks with the
        // same flag but runs them as plain mutations; copy-sheet's real local
        // pass is the idle re-run, which carries onlyLocal.
        const chunkOptions = event.options as { onlyLocal?: boolean } | undefined
        if (
          (event.params as { __splitChunk__?: boolean } | undefined)?.__splitChunk__ &&
          chunkOptions?.onlyLocal
        ) {
          return
        }
        const recorded =
          event.id === SET_NUMFMT_MUTATION
            ? recordSetNumfmt(state.editJournal, params.subUnitId, params)
            : recordSetRangeValues(
                state.editJournal,
                params.subUnitId,
                params.cellValue,
                sharedFormulaResolverFor(runtime, params.subUnitId),
              )
        if (recorded.length === 0) return
        setPendingEdits(journalSize(state.editJournal))
        const contentEdited = recorded.some(
          (entry) => entry.hasValue || entry.formula !== undefined,
        )
        if (contentEdited) {
          const valueEntries = recorded.filter(
            (entry) => entry.hasValue || entry.formula !== undefined,
          )
          queueChartDataSync(params.subUnitId, {
            startRow: Math.min(...valueEntries.map((entry) => entry.row)),
            endRow: Math.max(...valueEntries.map((entry) => entry.row)),
            startColumn: Math.min(...valueEntries.map((entry) => entry.column)),
            endColumn: Math.max(...valueEntries.map((entry) => entry.column)),
          })
          // Sparkline values read live from the grid — re-render them too.
          if (
            state.editJournal.sparklineAdds.length > 0 ||
            state.file.sheets.some((sheet) => sheet.sparklines.length > 0) ||
            [...(state.deferredSparklines?.values() ?? [])].some((groups) => groups.length > 0)
          ) {
            queueSparklineInstall(
              runtime,
              lazyWorkbookRef,
              sparklineDisposablesRef,
              sparklineTimerRef,
            )
          }
        }
        if (
          !state.formulaMode &&
          contentEdited &&
          formulaClosureStatus(
            state,
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId(),
          ) === 'unavailable' &&
          state.recalc.failures < RECALC_MAX_FAILURES
        ) {
          queueFormulaRecalc(runtime, lazyWorkbookRef, setMessage)
        } else if (
          !state.formulaMode &&
          formulaClosureStatus(state, params.subUnitId) !== 'active' &&
          recorded.some((entry) => entry.formula)
        ) {
          setMessage(t('appFormulaRecordedPartial'))
        }
      },
    )
    const structuralDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.BeforeCommandExecute,
      (event) => {
        const state = lazyWorkbookRef.current
        if (journalSuppression.active || !state) return
        if (event.id === SET_RANGE_VALUES_COMMAND || event.id === SET_RANGE_VALUES_MUTATION) {
          // Quadratic array-criteria formulas (distinct-count COUNTIF idioms
          // over 80k+ rows) freeze the main-thread formula engine for
          // minutes; block them at the edit gate. The AI path is rejected
          // earlier with a model-facing message — this covers typing, and the
          // mutation id covers paste/autofill, which apply mutations directly.
          // Engine-derived mutations (result apply, reference rewrites) carry
          // fromFormula and only restate formulas that already passed.
          const options = event.options as { fromFormula?: boolean } | undefined
          if (options?.fromFormula) return
          const params = event.params as
            { subUnitId?: string; value?: unknown; cellValue?: unknown } | undefined
          const formulas = collectCellFormulaTexts(params?.value ?? params?.cellValue)
          if (formulas.length > 0) {
            const subUnitId =
              params?.subUnitId ??
              runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
            const hostName =
              state.file.sheets.find((candidate) => candidate.id === subUnitId)?.name ?? ''
            const costSheets = state.file.sheets.map((candidate) => ({
              name: candidate.name,
              rows: candidate.rowCount,
              columns: candidate.columnCount,
            }))
            if (
              formulas.some(
                (formula) => quadraticFormulaError(formula, hostName, costSheets) !== null,
              )
            ) {
              event.cancel = true
              setMessage(t('appFormulaTooExpensive'))
            }
          }
          return
        }
        if (CF_RULE_COMMAND_PATTERN.test(event.id)) {
          // The Univer panel offers rules base OOXML cannot hold (x14-only
          // icon sets, date-occurring, equal/notEqual average, …); block them
          // here instead of failing the whole save later.
          const rule = (
            event.params as
              | {
                  rule?: { rule?: Record<string, unknown> & { type?: string; config?: unknown } }
                }
              | undefined
          )?.rule?.rule
          if (rule?.type === 'iconSet' && !iconSetSaveable(rule.config)) {
            event.cancel = true
            setMessage(t('appIconSetUnsupported'))
            return
          }
          if (rule && cfRuleUnsaveableReason(rule) !== null) {
            event.cancel = true
            setMessage(t('appCfRuleUnsaveable'))
          }
          return
        }
        if (STRUCTURAL_EDIT_COMMAND_PATTERN.test(event.id)) {
          // Row/column inserts/removals and merges are allowed in every load
          // mode: viewport reads translate screen ↔ file coordinates through
          // the journaled operation stream (view-transform.ts), and the save
          // replays the same stream against the file. Sheets carrying pivot
          // tables are the exception — a shift would desync the baked pivot
          // output from its definition.
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
          if (sheet && sheet.pivotRanges.length > 0) {
            event.cancel = true
            setMessage(t('appPivotSheetNoStructural'))
            return
          }
          // The save aborts when a formula references only the deleted span;
          // reject the removal up front like the AI path does (#1134). The
          // remove commands act on the selection unless a range is given.
          if (sheet && /^sheet\.command\.remove-(row|col)/.test(event.id)) {
            const uiWorkbook = runtime.univerAPI.getActiveWorkbook()
            const range =
              (event.params as { range?: IRange } | undefined)?.range ??
              uiWorkbook?.getActiveRange()?.getRange()
            if (range && uiWorkbook) {
              const removeOp = event.id.includes('remove-row')
                ? {
                    op: 'delete_rows' as const,
                    sheetId: sheet.id,
                    row: range.startRow + 1,
                    count: range.endRow - range.startRow + 1,
                  }
                : {
                    op: 'delete_cols' as const,
                    sheetId: sheet.id,
                    column: columnLabel(range.startColumn),
                    count: range.endColumn - range.startColumn + 1,
                  }
              if (structuralDeleteFormulaErrorSync(state, uiWorkbook, removeOp)) {
                event.cancel = true
                setMessage(t('appDeleteSpanFormulas'))
                return
              }
            }
          }
          return
        }
        if (
          SORT_COMMAND_PATTERN.test(event.id) ||
          FILTER_COMMAND_PATTERN.test(event.id) ||
          event.id === OPEN_FILTER_PANEL_OPERATION ||
          event.id === MOVE_RANGE_COMMAND ||
          event.id === MOVE_ROWS_COMMAND ||
          RANGE_SHIFT_COMMAND_PATTERN.test(event.id)
        ) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          const isFilter =
            FILTER_COMMAND_PATTERN.test(event.id) || event.id === OPEN_FILTER_PANEL_OPERATION
          // 小表/大表统一：快捷排序或选区旁有数据时先弹 WPS 式排序警告，
          // 让用户选择扩展整行/仅当前选区以及是否包含标题。带
          // __hasTitleChosen 标记的命令来自弹窗确认或自定义排序，不再二次拦截。
          if (event.id === 'sheet.command.sort-range' && !sortPromptBypassRef.current) {
            const sortParams = event.params as { __hasTitleChosen?: unknown } | undefined
            if (sortParams && sortParams.__hasTitleChosen !== true) {
              if (requestSortPrompt(event.params, subUnitId)) {
                event.cancel = true
                return
              }
            }
          }
          // Filtering only hides rows, so it is safe on the complete data
          // even without live formulas — after a full preload it unlocks.
          // The panel itself is also gated: opened mid-stream it builds its
          // by-value counts from whatever happens to be loaded and reports
          // them as the column's content (24 rows of a value
          // whose real count was 125, 2 008 phantom blanks).
          if (isFilter && !isAddedSheet && !state.flags.preloadComplete) {
            event.cancel = true
            // A silent footer note read as "filtering is broken" — raise an
            // explicit offer to fully load instead.
            // Formula-mode workbooks preload automatically at open — the gate
            // only holds during that brief window. Any other running
            // preload (Load all, Print / PDF export) shows the same notice.
            const verdict = fullLoadGate({
              formulaMode: state.formulaMode,
              preloadRunning: state.flags.preloadRunning,
              cellCounts: workbookCellCounts(state.file.sheets),
            })
            if (verdict === 'workbookTooLarge' && subUnitId !== undefined) {
              const workbook = runtime.univerAPI.getActiveWorkbook()
              const worksheet = workbook?.getSheetBySheetId(subUnitId)
              const current = () => lazyWorkbookRef.current === state
              const finish = async () => {
                if (!current()) return
                setPendingEdits(journalSize(state.editJournal))
                if (
                  workbook &&
                  worksheet &&
                  workbook.getActiveSheet()?.getSheetId() === subUnitId
                ) {
                  const range = filterModelFor(runtime, worksheet)?.getRange()
                  const anchor = getScrollAnchor(workbook, worksheet)
                  const column = anchor?.column ?? 0
                  if (range && anchor?.row !== range.startRow) {
                    worksheet.scrollToCell(range.startRow, column)
                  }
                  await loadVisibleRange(
                    runtime,
                    lazyWorkbookRef,
                    worksheet,
                    setMessage,
                    range ? { row: range.startRow, column } : undefined,
                  )
                }
                if (current()) setMessage(t('appReadyInitial'))
              }
              if (event.id === OPEN_FILTER_PANEL_OPERATION && worksheet) {
                const column = (event.params as { col?: number } | undefined)?.col
                if (typeof column === 'number') {
                  const target = streamedFilterTarget(
                    runtime,
                    state,
                    worksheet,
                    column,
                    async (criteria) => {
                      await setLargeFilterCriteria(
                        runtime,
                        state,
                        worksheet,
                        column,
                        criteria,
                        current,
                      )
                      if (!current()) return
                      await runtime.univerAPI.executeCommand('sheet.operation.close-filter-panel')
                      await finish()
                    },
                  )
                  if (target) prepareLargeFilterPanel(runtime, lazyWorkbookRef, target)
                }
              }
              const action = worksheet ? largeFilterAction(event.id, event.params, worksheet) : null
              if (!action) {
                event.cancel = false
                return
              }
              setMessage(t('appLargeFilterApplying'))
              void action(runtime, state, current)
                .then(finish)
                .catch((error: unknown) => setMessage(String(error)))
              return
            }
            if (verdict === 'loading') setMessage(t('appFullLoadRunning'))
            else setFullLoadPrompt(verdict === 'offerFullLoad' ? 'ask' : 'tooLarge')
            return
          }
          if (!isFilter) {
            // move-rows journals as a structural op, not a cell snapshot
            const ranges =
              event.id === MOVE_ROWS_COMMAND
                ? []
                : reorderCommandRanges(
                    event.id,
                    event.params,
                    runtime.univerAPI.getActiveWorkbook()?.getActiveRange()?.getRange(),
                    subUnitId === undefined ? null : lazySheetScreenExtent(state, subUnitId),
                  )
            const verdict = reorderGate({
              formulaMode: state.formulaMode,
              preloadComplete: state.flags.preloadComplete,
              preloadRunning: state.flags.preloadRunning,
              isAddedSheet,
              cellCounts: workbookCellCounts(state.file.sheets),
              rangeCells: largestRangeCells(ranges),
              rangeHasStreamedFormulas: () =>
                subUnitId !== undefined && rangeHasStreamedFormulas(state, subUnitId, ranges),
            })
            if (verdict !== 'allow') {
              event.cancel = true
              // 大 CSV 流式会话：就地排序需要整表载入（会闪退/超限），改为
              // 引擎流式「排序并另存副本」——原文件不变，也不把整表拉进页面。
              if (
                state.file.csvPath !== undefined &&
                event.id === 'sheet.command.sort-range' &&
                (verdict === 'workbookTooLarge' || verdict === 'rangeTooLarge')
              ) {
                const params = event.params as
                  | {
                      range?: {
                        startRow?: unknown
                        endRow?: unknown
                        startColumn?: unknown
                        endColumn?: unknown
                      }
                    }
                  | undefined
                const bounds = params?.range
                const startRow = Number(bounds?.startRow)
                const endRow = Number(bounds?.endRow)
                const startColumn = Number(bounds?.startColumn)
                const endColumn = Number(bounds?.endColumn)
                let headerProbe:
                  | { firstRow: unknown[]; secondRow: unknown[] }
                  | undefined
                if (
                  Number.isFinite(startRow) &&
                  Number.isFinite(endRow) &&
                  Number.isFinite(startColumn) &&
                  Number.isFinite(endColumn) &&
                  startRow === 0 &&
                  endRow > 0
                ) {
                  const worksheet =
                    subUnitId === undefined
                      ? undefined
                      : runtime.univerAPI
                          .getActiveWorkbook()
                          ?.getSheetBySheetId(subUnitId)
                  if (worksheet) {
                    const width = Math.min(endColumn - startColumn + 1, 26)
                    const firstRow: unknown[] = []
                    const secondRow: unknown[] = []
                    for (let offset = 0; offset < width; offset += 1) {
                      const column = startColumn + offset
                      try {
                        firstRow.push(worksheet.getRange(0, column).getValue())
                        secondRow.push(worksheet.getRange(1, column).getValue())
                      } catch {
                        firstRow.push(undefined)
                        secondRow.push(undefined)
                      }
                    }
                    headerProbe = { firstRow, secondRow }
                  }
                }
                const request = sortRequestFromSortRangeParams(event.params, headerProbe)
                if (request) {
                  // 大 CSV：像 WPS 一样改当前文件（同目录临时副本 + 原子替换），
                  // 不再弹出另存副本对话框；未保存修改由 runCsvSortRef 根据实时
                  // journal 判定（避免 pendingEdits 状态滞后误拦）。
                  runCsvSortRef.current(request)
                  return
                }
              }
              if (verdict === 'loading') {
                setMessage(t('appFullLoadRunning'))
                showToast(t('appFullLoadRunning'), 'info')
              } else if (verdict === 'offerFullLoad') setFullLoadPrompt('ask')
              else if (verdict === 'workbookTooLarge') {
                if (event.id === MOVE_RANGE_COMMAND && ranges[0]?.rangeType === RANGE_TYPE.COLUMN) {
                  // A full-column selection border can start a drag-move
                  // next to the header's resize handle. Keep a move blocked
                  // without putting a full-load dialog over the grid.
                  const message = t('appMoveRowsColsUnsaved')
                  setMessage(message)
                  showToast(message, 'info')
                } else setFullLoadPrompt('tooLarge')
              } else if (verdict === 'valueModeFormulas') setMessage(t('appSortValueModeFormulas'))
              else setMessage(t('appSortRangeTooLarge'))
              return
            }
          }
          if (
            (event.id === MOVE_RANGE_COMMAND ||
              event.id === MOVE_ROWS_COMMAND ||
              RANGE_SHIFT_COMMAND_PATTERN.test(event.id)) &&
            state.file.sheets.find((candidate) => candidate.id === subUnitId)?.pivotRanges.length
          ) {
            event.cancel = true
            setMessage(t('appPivotSheetNoMove'))
            return
          }
          if (
            FILTER_COMMAND_PATTERN.test(event.id) &&
            subUnitId !== undefined &&
            state.filterOrigins.get(subUnitId)?.origin === 'table'
          ) {
            event.cancel = true
            setMessage(t('appTableFilterNoEdit'))
          }
          return
        }
        if (event.id === AUTO_FILL_COMMAND && !state.flags.preloadComplete) {
          const target = (event.params as { targetRange?: IRange } | undefined)?.targetRange
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const sheet = state.file.sheets.find((candidate) => candidate.id === subUnitId)
          const loaded = subUnitId === undefined ? undefined : state.loadedRanges.get(subUnitId)
          const ops =
            subUnitId === undefined ? [] : (state.editJournal.structuralOps.get(subUnitId) ?? [])
          const beyondRow = sheet === undefined ? 0 : sheet.rowCount + netAxisDelta(ops, 'row')
          const beyondColumn =
            sheet === undefined ? 0 : sheet.columnCount + netAxisDelta(ops, 'column')
          const covered =
            target !== undefined &&
            (target.startRow >= beyondRow ||
              target.startColumn >= beyondColumn ||
              (loaded !== undefined &&
                target.startRow >= loaded.startRow &&
                target.endRow <= loaded.endRow &&
                target.startColumn >= loaded.startColumn &&
                target.endColumn <= loaded.endColumn))
          if (!covered) {
            event.cancel = true
            setMessage(t('appAutofillStreaming'))
          }
          return
        }
        if (DV_EDIT_COMMAND_PATTERN.test(event.id)) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          // The save rewrites the whole section from Univer's model, so the
          // file's own rules must be in the model before any edit.
          if (!isAddedSheet && (subUnitId === undefined || !state.appliedDvSheets.has(subUnitId))) {
            event.cancel = true
            setMessage(t('appDvNeedsIndexed'))
          }
          return
        }
        if (STRUCTURE_LOCK_COMMANDS.has(event.id) && workbookStructureLocked(state)) {
          event.cancel = true
          setMessage(t('appWorkbookStructureLocked'))
          return
        }
        if (event.id === COPY_SHEET_COMMAND) {
          const subUnitId =
            (event.params as { subUnitId?: string } | undefined)?.subUnitId ??
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
          const isAddedSheet =
            subUnitId !== undefined && state.editJournal.sheets.added.has(subUnitId)
          // The Univer-side copy clones only the resident window of a
          // streamed source; the insert-sheet handler below aliases the copy
          // to its source so the rest streams in like any other sheet.
          const sheet = subUnitId === undefined ? undefined : lazySheetMeta(state, subUnitId)
          if (sheet && sheet.pivotRanges.length > 0) {
            event.cancel = true
            setMessage(t('appPivotSheetNoDuplicate'))
            return
          }
          // The save clones the worksheet part and fails closed on
          // sheet-scoped defined names — reject before the copy so the user
          // never sees Duplicate succeed and ⌘S fail. The sidecar flag covers
          // hidden and _xlnm.* built-ins the modeled definedNames omit
          // entirely; the scan remains as the older-sidecar fallback.
          const sourceIndex = state.file.sheets.findIndex((candidate) => candidate.id === sheet?.id)
          const scopedNames =
            sheet?.hasScopedDefinedNames ??
            (sourceIndex >= 0 &&
              (state.file.definedNames ?? []).some((name) => name.sheetIndex === sourceIndex))
          if (!isAddedSheet && scopedNames) {
            event.cancel = true
            setMessage(t('appDuplicateScopedNames'))
            return
          }
          if (subUnitId !== undefined) pendingCopySource = subUnitId
          return
        }
        if (BLOCKED_COMMAND_PATTERN.test(event.id)) {
          event.cancel = true
          setMessage(t('appMoveRowsColsUnsaved'))
        }
      },
    )
    // File-menu accelerators (⌘O/⌘S/⇧⌘S) arrive from the main process.
    const unsubscribeMenu =
      window.desktopApi?.onMenuAction((action) => menuActionRef.current(action)) ??
      (() => undefined)
    // Close guard chose Save: run the journal save and report the outcome.
    const unsubscribeCloseSave =
      window.desktopApi?.onCloseSaveRequest?.(() => void closeSaveRef.current()) ??
      (() => undefined)
    const gridHost = document.getElementById('univer-container')
    const disposePictureTransfer = gridHost
      ? installPictureTransfer(gridHost, {
          isCellEditing: () => editingCellRef.current,
          cellAtPoint: (x, y) => cellAtClientPoint(runtime, x, y),
          insert: (file, anchor) => handleInsertPictureFile(visualContext(), file, anchor),
        })
      : () => undefined
    // Double-click on a cell picture opens the viewer instead of the editor.
    const openCellImagePreview = (row: number, column: number): boolean => {
      const state = lazyWorkbookRef.current
      const worksheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
      if (!state || !worksheet) return false
      const sheetId = worksheet.getSheetId()
      const session = cellImageAddAt(state.editJournal, sheetId, row, column)
      if (session) {
        setViewImage(session.dataUrl)
        return true
      }
      const fileImage = state.file.sheets
        .find((sheet) => sheet.id === sheetId)
        ?.cellImages?.find((image) => image.row === row && image.column === column)
      if (!fileImage) return false
      void window.desktopApi
        .readWorkbookMedia({ sessionId: state.file.sessionId, visualId: fileImage.id })
        .then(async (media) => {
          const next = await workbookMediaDataUrl(media)
          if (next) setViewImage(next)
        })
        .catch((reason: unknown) => {
          console.warn(`cell picture preview unavailable (${fileImage.id})`, reason)
        })
      return true
    }
    const disposeCellImagePreview = gridHost
      ? installCellImagePreview(gridHost, {
          isCellEditing: () => editingCellRef.current,
          cellAtPoint: (x, y) => cellAtClientPoint(runtime, x, y),
          openPreview: openCellImagePreview,
        })
      : () => undefined
    const disposeWheelZoom = gridHost
      ? installWheelZoomSteps(gridHost, {
          isCellEditing: () => editingCellRef.current,
          getZoom: () => runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getZoom(),
          setZoom: (zoom) => {
            runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.zoom(zoom)
          },
        })
      : () => undefined
    const selectionDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.SelectionChanged,
      () => {
        refreshSelectionFormatRef.current()
        // A grid click ends any floating-visual selection.
        clearVisualSelection()
      },
    )
    // Style edits (ribbon, dialog, undo/redo, AI apply) all land as these
    // mutations; re-reading the selection keeps the ribbon echo current.
    const formatEchoDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CommandExecuted,
      ({ id }) => {
        if (
          id === SET_RANGE_VALUES_MUTATION ||
          id === SET_NUMFMT_MUTATION ||
          id === REMOVE_NUMFMT_MUTATION
        ) {
          refreshSelectionFormatRef.current()
        }
      },
    )
    const clickDisposable = runtime.univerAPI.addEvent(
      runtime.univerAPI.Event.CellClicked,
      ({ worksheet, row, column }) => {
        const state = lazyWorkbookRef.current
        if (!state) return
        // A journaled link edit (set, changed, or removed) wins over the
        // file's streamed target.
        const journaled = hyperlinkEditAt(state.editJournal, worksheet.getSheetId(), row, column)
        const target =
          journaled !== undefined
            ? journaled
            : state.hyperlinkTargets.get(worksheet.getSheetId())?.get(`${row}:${column}`)
        if (target?.startsWith('http')) {
          void window.desktopApi.openExternal(target)
        } else if (target?.startsWith('#')) {
          navigateToAnchor(runtime, target.slice(1), setMessage)
        }
      },
    )
    return () => {
      unsubscribeMenu()
      unsubscribeCloseSave()
      offThemeChanged?.()
      offDocThemeChanged?.()
      offAuthorChanged?.()
      undoRedoSub.unsubscribe()
      findRevealDispose()
      gridGrowthDispose()
      split.dispose()
      splitRef.current = null
      virtualScrollbarDispose()
      canvasResizeDispose()
      editorScrollFollow.dispose()
      cellModeDispose()
      wrapMeasureDisposable.dispose()
      prefersDark.removeEventListener('change', applyUniverDark)
      dateTextDisposable.dispose()
      filteredCopyDisposable.dispose()
      sortFormulaRefsDisposable.dispose()
      tsvClipboardDisposable.dispose()
      formulaViewDisposable.dispose()
      formulaTextDisposable.dispose()
      numberSeparatorsDisposable.dispose()
      leadingSignFormulaDisposable.dispose()
      graphemeDeleteDisposable.dispose()
      formulaBarAutosizeDisposable.dispose()
      formulaBarSurfaceDisposable.dispose()
      fxButtonDisposable.dispose()
      cachedValueDisposable.dispose()
      formulaNewlineDisposable.dispose()
      functionProbeDisposable.dispose()
      numberFormatFixDisposable.dispose()
      errorAlignDisposable.dispose()
      cellFilenameDisposable.dispose()
      rateFallbackDisposable.dispose()
      ifsEmptySetDisposable.dispose()
      excel365AggregatorsDisposable.dispose()
      excel365Disposable.dispose()
      localeCoercionDisposable.dispose()
      criteriaCompareCacheDisposable.dispose()
      formulaLexerFixDisposable.dispose()
      sheetRenameFixDisposable.dispose()
      selectionWrapGuardDisposable.dispose()
      arrowCollapseDisposable.dispose()
      sheetProtectionDisposable.dispose()
      previewPermissionSub.unsubscribe()
      const currentWorkbook = runtime.univerAPI.getActiveWorkbook()
      if (currentWorkbook && previewLock.current === currentWorkbook.getId()) {
        setProgressivePreviewEditable(runtime, currentWorkbook, true)
        previewLock.current = null
      }
      streamedColumnWidthDisposable.dispose()
      ctrlDragFillDisposable.dispose()
      contextSubmenuReopenDisposable.dispose()
      contextSubmenuSwitchDisposable.dispose()
      multiRowAutofitDisposable.dispose()
      cellContextMenuDisposable.dispose()
      formatPainterDisposable.dispose()
      cfFormulaFoldDisposable.dispose()
      cfDisplayKeyDisposable.dispose()
      nullResultDisposable.dispose()
      copyMaterializeDisposable.dispose()
      statusBarFileStatsDisposable.dispose()
      statusBarStatsFilterRef.current?.dispose()
      statusBarStatsFilterRef.current = null
      dataValidationChromeDisposable.dispose()
      dataValidationMarkerDisposable.dispose()
      threadedCommentDisposable.dispose()
      redactMenuDisposable.dispose()
      notePopupCardDisposable.dispose()
      threadStore.onChange = null
      ruleDetailDisposable()
      lazyFindDisposable.dispose()
      replaceAutoSearchDisposable.dispose()
      setFindReplaceService(null)
      crossHighlightRef.current?.dispose()
      crossHighlightRef.current = null
      headerEcho.dispose()
      outlineGutterRef.current?.dispose()
      outlineGutterRef.current = null
      scrollDisposable.dispose()
      zoomDisposable.dispose()
      editStartDisposable.dispose()
      editEndDisposable.dispose()
      sheetDisposable.dispose()
      editDisposable.dispose()
      calcEndDisposable.dispose()
      journalDisposable.dispose()
      structuralDisposable.dispose()
      selectionDisposable.dispose()
      formatEchoDisposable.dispose()
      clickDisposable.dispose()
      disposePictureTransfer()
      disposeCellImagePreview()
      disposeWheelZoom()
      if (visualInstallTimerRef.current) clearTimeout(visualInstallTimerRef.current)
      disposeVisuals(visualDisposablesRef.current)
      visualViewportKeyRef.current = ''
      const lazyState = lazyWorkbookRef.current
      lazyWorkbookRef.current = null
      clearLazyState(lazyState)
      if (lazyState) {
        void window.desktopApi.closeWorkbook(lazyState.file.sessionId)
      }
      runtime.univer.dispose()
      univerRef.current = null
    }
  }, [])

  // Canvas render state lives outside React; mirror the toggle into it.
  useEffect(() => {
    crossHighlightRef.current?.setVisible(crossHighlightVisible)
  }, [crossHighlightVisible])

  /// Demo-mode counterpart of queueVisualInstall: charts live in the adapter
  /// snapshot, so every grid rebuild (Apply/undo) and sheet switch re-installs
  /// them from there.
  function queueDemoVisualInstall(runtime: UniverRuntime): void {
    if (demoVisualInstallTimerRef.current) clearTimeout(demoVisualInstallTimerRef.current)
    demoVisualInstallTimerRef.current = setTimeout(function install() {
      demoVisualInstallTimerRef.current = null
      if (lazyWorkbookRef.current) return
      const sheetId = resolveRenderedSheetId(runtime)
      if (!sheetId) return
      if (isVisualDragActive()) {
        demoVisualInstallTimerRef.current = setTimeout(install, 100)
        return
      }
      disposeVisuals(demoVisualDisposablesRef.current)
      const visuals = adapterRef.current
        .getSnapshot()
        .sheets.flatMap((sheet) => sheet.visuals ?? [])
      demoVisualDisposablesRef.current =
        visuals.length === 0
          ? []
          : installWorkbookVisuals(
              runtime,
              { sessionId: 'demo-workbook', visuals },
              sheetId,
              {
                edits: EMPTY_CHART_EDITS,
                onEdit: (editKey, edit) => chartEditRef.current(editKey, edit),
                readVector: (editKey, range) => chartVectorRef.current(editKey, range),
              },
              { onEdit: (visualId, changes) => shapeEditRef.current(visualId, changes) },
            )
    }, 100)
  }

  function queueDemoVisualInstallForActiveSheet(): void {
    const runtime = univerRef.current
    if (runtime) queueDemoVisualInstall(runtime)
  }

  /** Ribbon/dialog edits run the same executor as AI proposals (op-executor.ts). */
  function runUiOps(
    ops: readonly WorkbookOperation[],
    successMessage?: string | null,
  ): Promise<ApplyOutcome> {
    const runtime = univerRef.current
    const state = lazyWorkbookRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!runtime || !state || !workbook) {
      return Promise.resolve({ ok: false, reason: t('appNoWorkbookOpen') })
    }
    let plan: ChangePlan
    try {
      plan = planFromOps(ops, workbook, 'ribbon')
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : t('appApplyTxFailed')
      setMessage(reason)
      return Promise.resolve({ ok: false, reason })
    }
    return applyChangePlan(plan, opExecutorContext(runtime, workbook, state), {
      userFacing: true,
      ...(successMessage === undefined ? {} : { successMessage }),
      // The apply queues behind in-flight applies; the file may be closed or
      // replaced meanwhile — drop the click silently rather than mutate the
      // wrong workbook.
      verifyBeforeApply: () =>
        lazyWorkbookRef.current !== state ||
        univerRef.current !== runtime ||
        runtime.univerAPI.getActiveWorkbook()?.getId() !== workbook.getId()
          ? { ok: false, reason: t('appApplyTxFailed') }
          : null,
    })
  }

  /** App-scope refs/state bundle for the extracted op executors (op-executor.ts). */
  function opExecutorContext(
    runtime: UniverRuntime,
    workbook: ActiveWorkbook,
    state: LazyWorkbookState,
  ): OpExecutorContext {
    return {
      runtime,
      workbook,
      state,
      lazyWorkbookRef,
      sparklineDisposablesRef,
      sparklineTimerRef,
      shapeEditRef,
      chartEditRef,
      setMessage,
      setPendingEdits,
      visualContext,
      pivotContext,
      queueChartDataSync,
    }
  }

  function handleUndo(steps?: number): void {
    if (
      sortUndoRef.current &&
      (lazyWorkbookRef.current ? journalSize(lazyWorkbookRef.current.editJournal) : 0) === 0
    ) {
      runSortUndoRef.current()
      return
    }
    const count =
      typeof steps === 'number' && Number.isFinite(steps) ? Math.max(1, Math.floor(steps)) : 1
    // Mirror ⌘Z: interactive grid edits live on Univer's undo stack even in a
    // blank in-memory workbook, so drain that stack first; the adapter's
    // revision history (AI plan applies) is the fallback once it is empty.
    if (lazyWorkbookRef.current || univerHist.canUndo) {
      const api = univerRef.current?.univerAPI
      if (!api) return
      void (async () => {
        for (let step = 0; step < count; step += 1) await api.undo()
      })()
      return
    }
    try {
      let receipt = adapterRef.current.undo()
      for (let step = 1; step < count; step += 1) receipt = adapterRef.current.undo()
      // Rebuild instead of patching: undo can remove cells and reverse
      // structural changes, neither of which syncUniver can express.
      loadSnapshotIntoUniver(
        univerRef.current,
        adapterRef.current.getSnapshot(),
        'new-workbook',
        'Untitled',
      )
      queueDemoVisualInstallForActiveSheet()
      setRevision(receipt.revision)
      setPreview(null)
      setMessage(t('appUndoCommitted', { revision: receipt.revision }))
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : t('appUndoFailed'))
    }
  }

  /// QAT Redo: workbook history via Univer, same path as the app menu's ⇧⌘Z
  /// (the demo adapter has no redo, matching the menu's behavior).
  function handleRedo(): void {
    void univerRef.current?.univerAPI.redo()
  }

  function disposePageBreakLayers(sheetId: string): void {
    const layers = pageBreakLayersRef.current.get(sheetId) ?? []
    pageBreakLayersRef.current.delete(sheetId)
    for (const layer of layers) {
      try {
        layer.dispose()
      } catch {
        // The float layer already died with a closed workbook.
      }
    }
  }

  /// (Re)installs the overlay for one sheet that has the preview enabled.
  function installPageBreakLayers(sheetId: string): void {
    const runtime = univerRef.current
    const state = lazyWorkbookRef.current
    const worksheet = runtime?.univerAPI.getActiveWorkbook()?.getSheetBySheetId(sheetId)
    if (!runtime || !state || !worksheet) return
    const breaks = effectivePageBreaks(state, sheetId)
    if (breaks === null) return
    disposePageBreakLayers(sheetId)
    pageBreakIdRef.current += 1
    const fileSheet = state.file.sheets.find((sheet) => sheet.id === sheetId)
    const ops = state.editJournal.structuralOps.get(sheetId) ?? []
    pageBreakLayersRef.current.set(
      sheetId,
      installPageBreakPreview(
        runtime,
        worksheet,
        state.editJournal.pageSetup.get(sheetId) ?? {},
        breaks,
        {
          rows: (fileSheet?.rowCount ?? 0) + netAxisDelta(ops, 'row'),
          columns: (fileSheet?.columnCount ?? 0) + netAxisDelta(ops, 'column'),
        },
        `page-break-${pageBreakIdRef.current}`,
        (patch, removed) => {
          const current = lazyWorkbookRef.current
          if (!current) return
          recordPageSetup(current.editJournal, sheetId, patch)
          setPendingEdits(journalSize(current.editJournal))
          const note =
            patch.scale !== undefined
              ? t('appPrintScaleNote', { scale: patch.scale })
              : t(removed ? 'appBreakRemoved' : 'appBreakInserted')
          setMessage(t('appPageSetupRecorded', { note }))
          // The dragged line is one of the layers this replaces.
          setTimeout(() => installPageBreakLayers(sheetId), 0)
        },
      ),
    )
  }

  function refreshPageBreakPreview(): void {
    for (const sheetId of pageBreakPreviewSheets) installPageBreakLayers(sheetId)
  }

  function togglePageBreakPreview(): void {
    const state = lazyWorkbookRef.current
    const worksheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
    const sheetId = worksheet?.getSheetId()
    if (!state || !sheetId) {
      setMessage(t('appPageSetupNeedsFile'))
      return
    }
    if (pageBreakPreviewSheets.has(sheetId)) {
      disposePageBreakLayers(sheetId)
      setPageBreakPreviewSheets((sheets) => {
        const next = new Set(sheets)
        next.delete(sheetId)
        return next
      })
      setMessage(t('appPageBreakPreviewOff'))
      return
    }
    if (effectivePageBreaks(state, sheetId) === null) {
      setMessage(t('appBreaksNeedIndexed'))
      return
    }
    installPageBreakLayers(sheetId)
    setPageBreakPreviewSheets((sheets) => new Set(sheets).add(sheetId))
    setMessage(t('appPageBreakPreviewOn'))
  }

  /** App-scope refs/state bundle for the extracted ribbon dispatcher (ribbon-actions.ts). */
  /// 读者改过的标记和打开时不一致（标记不在 journal 里，保存 tick 看不见）。
  function redactionsPendingSave(): boolean {
    const loaded = loadedRedactionStatesRef.current
    return loaded !== null && hasPendingRedactionChange(redactionStatesRef.current, loaded)
  }

  /**
   * 网格/索引读的坐标系：`redactionStatesRef` 是文件坐标，本会话插删过行列后
   * 网格是另一套坐标，所以索引由 journal 里结构操作"重放"得出，而不是把标记
   * 搬来搬去（撤销时它会跟着回到原位）。
   */
  function rebuildRedactionIndex(): void {
    const journal = lazyWorkbookRef.current?.editJournal
    if (!journal) return
    const sheets = getActiveSheetInfo().sheets
    const idByName = new Map(sheets.map((sheet) => [sheet.name, sheet.id]))
    const onScreen = statesOnScreen(redactionStatesRef.current, (name) => {
      const id = idByName.get(name)
      return id === undefined ? [] : (journal.structuralOps.get(id) ?? [])
    })
    redactionIndexRef.current = indexFor(onScreen, sheets)
  }

  /** 结构变化后重新推导索引：否则标记会覆盖"移位后搬进来"的内容。 */
  function watchStructuralEditsForMarks(): void {
    const api = univerRef.current?.univerAPI
    if (!api) return
    api.onCommandExecuted((command: { id?: string }) => {
      if (!command?.id || !STRUCTURAL_EDIT_COMMAND_PATTERN.test(command.id)) return
      rebuildRedactionIndex()
    })
  }

  /** 右键 → 要么问标签，要么取消已有标记。 */
  function onRedactSelection(request: SelectionRequest): void {
    const state = lazyWorkbookRef.current
    if (!state) return
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const sheetNameOf = (id: string): string | undefined =>
      workbook?.getSheetBySheetId(id)?.getSheetName()
    const intent = redactIntentFor(request, redactionIndexRef.current ?? NO_REDACTIONS, sheetNameOf)
    if (intent.kind === 'ignore') return
    if (intent.kind === 'clear') {
      // 点的是网格上的底色（屏幕坐标），存的是文件坐标：两边都要换算一次。
      const ops = state.editJournal.structuralOps.get(request.sheetId) ?? []
      const startRow = screenToFile(ops, 'row', intent.mark.startRow)
      const endRow = screenToFile(ops, 'row', intent.mark.endRow)
      const startColumn = screenToFile(ops, 'column', intent.mark.startColumn)
      const endColumn = screenToFile(ops, 'column', intent.mark.endColumn)
      if (startRow === null || endRow === null || startColumn === null || endColumn === null) return
      const inFile: MarkKey = { startRow, endRow, startColumn, endColumn }
      const marked = redactionStatesRef.current
        .find((entry) => entry.sheetName === intent.sheetName)
        ?.marks.find(
          (mark) =>
            mark.startRow === startRow &&
            mark.endRow === endRow &&
            mark.startColumn === startColumn &&
            mark.endColumn === endColumn,
        )
      redactionStatesRef.current = clearMark(
        redactionStatesRef.current,
        intent.sheetName,
        inFile,
      )
      rebuildRedactionIndex()
      // 标记唯一碰过用户格式的地方就是底色，取消时要还回去。
      if (marked && workbook) {
        try {
          const runtime = univerRef.current
          const worksheet = workbook.getSheetBySheetId(request.sheetId)
          if (runtime && worksheet) {
            restoreCellFill(
              runtime,
              request.sheetId,
              worksheet.getRange(a1OfIntent(intent.mark)) as never,
              marked.previousFill,
              workbook.getId(),
            )
          }
        } catch {
          // 网格给不出的区域（被筛掉/还没加载）不该阻止取消标记。
        }
      }
      return
    }
    // 单格用自身文本做标签种子，区域留空。
    let seed = ''
    if (request.isSingleCell) {
      try {
        const value = workbook
          ?.getSheetBySheetId(request.sheetId)
          ?.getRange(`${columnLabel(request.startColumn)}${request.startRow + 1}`)
          .getValue()
        seed = typeof value === 'string' ? value.slice(0, 24) : ''
      } catch {
        seed = ''
      }
    }
    setRedactDialog({ ...intent.dialog, seed })
  }

  /** 提交标签：把标记写进状态（文件坐标）+ 画底色（屏幕坐标）。 */
  function onRedactConfirm(label: string): void {
    const pending = redactDialog
    setRedactDialog(null)
    if (!pending) return
    const clean = sanitizeLabel(label)
    if (!clean) return
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getSheetBySheetId(pending.sheetId)
    // 标记要写进文件，所以必须记"文件里是哪一格"：本会话新插的行没有文件坐标，
    // 与其写一个保存时会被再移一次的矩形，不如让读者先保存。
    const ops = lazyWorkbookRef.current?.editJournal.structuralOps.get(pending.sheetId) ?? []
    const startRow = screenToFile(ops, 'row', pending.startRow)
    const endRow = screenToFile(ops, 'row', pending.endRow)
    const startColumn = screenToFile(ops, 'column', pending.startColumn)
    const endColumn = screenToFile(ops, 'column', pending.endColumn)
    if (startRow === null || endRow === null || startColumn === null || endColumn === null) {
      showToast(t('redactNeedsSavedRow'), 'error')
      return
    }
    const inFile: MarkKey = { startRow, endRow, startColumn, endColumn }
    let mark: MarkKey & { label: string; previousFill: string | null } = {
      ...inFile,
      label: clean,
      previousFill: null,
    }
    try {
      if (worksheet) {
        mark = buildMark(worksheet, a1OfIntent(pending), clean, {
          startRow: pending.startRow,
          endRow: pending.endRow,
          startColumn: pending.startColumn,
          endColumn: pending.endColumn,
        })
        // buildMark 回显的是它拿到的（屏幕）边界；存的那份用文件坐标。
        mark = { ...mark, ...inFile }
      }
    } catch {
      // 网格给不出的区域照样记标记，只是屏幕上不画底色。
    }
    redactionStatesRef.current = addMark(redactionStatesRef.current, pending.sheetName, mark)
    rebuildRedactionIndex()
  }

  function a1OfIntent(area: MarkKey): string {
    return (
      `${columnLabel(area.startColumn)}${area.startRow + 1}:` +
      `${columnLabel(area.endColumn)}${area.endRow + 1}`
    )
  }

  /**
   * The pictures put into notes this session, so the pane can show them
   * before the save writes them into the file.
   */
  function pendingNotePictures(): PendingNotePicture[] {
    const journal = lazyWorkbookRef.current?.editJournal
    if (!journal) return []
    return journal.notePictures.map((entry) => ({
      sheetId: entry.sheetId,
      row: entry.row,
      column: entry.column,
      dataUrl: entry.picture?.dataUrl ?? null,
    }))
  }

  /** The note's picture at a cell — what the file has merged with what this
   *  session's journal carries, the same merge the pictures pane shows. */
  function notePictureAt(sheetId: string, row: number, column: number): NotePicture | undefined {
    return collectNotePictures(workbookFileRef.current, pendingNotePictures()).find(
      (entry) => entry.sheetId === sheetId && entry.row === row && entry.column === column,
    )
  }

  function ribbonContext(): RibbonCommandContext {
    return {
      univerRef,
      lazyWorkbookRef,
      runOps: runUiOps,
      traceArrowsRef,
      sparklineDisposablesRef,
      sparklineTimerRef,
      chartEditRef,
      shapeEditRef,
      refreshSelectionFormatRef,
      selectedVisual,
      selectedChart,
      setMessage,
      setChartDialog,
      setSymbolDialogOpen,
      openCellsDialog: setCellsDialog,
      setScreenshotDialogOpen,
      setIconsDialogOpen,
      setEquationDialogOpen,
      openRecommendedCharts: () => {
        void handleRecommendedChartsImpl(visualContext()).then((result) => {
          if (result) setRecommendedCharts(result)
        })
      },
      setPendingEdits,
      visualContext,
      dataToolsContext,
      tableDesignContext,
      visualArrangeContext,
      pivotContext,
      handlePageLayoutCommand: (rest) => handlePageLayoutCommandImpl(pageLayoutContext(), rest),
      handleExportPdf: () => handleExportPdfImpl(pageLayoutContext()),
    }
  }

  const functionArgumentsHost = useMemo(
    () =>
      createFunctionArgumentsHost(
        () => univerRef.current,
        () => t('appWorkbookNotReady'),
      ),
    [],
  )
  const isCellEditing = useCallback((): boolean => {
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook() as
      { isCellEditing?(): boolean } | null | undefined
    return workbook?.isCellEditing?.() === true
  }, [])

  async function readPasteSpecialSourceFromRuntime(): Promise<PasteSpecialSource> {
    const runtime = univerRef.current
    return runtime ? readPasteSpecialSource(runtime) : { kind: 'none' }
  }

  async function handlePasteSpecial(
    source: PasteSpecialSource,
    options: PasteSpecialOptions,
  ): Promise<string | null> {
    const runtime = univerRef.current
    if (!runtime) return t('dlgPasteSpecialNothing')
    const result = await applyPasteSpecial(runtime, source, options)
    if (result.ok) return null
    return t(
      result.reason === 'out-of-bounds'
        ? 'dlgPasteSpecialOutOfBounds'
        : result.reason === 'no-selection'
          ? 'dlgPasteSpecialNoSelection'
          : 'dlgPasteSpecialNothing',
    )
  }

  /// 刷新一条查询（Data ▸ 刷新查询 / 查询对话框）：宿主按工作簿里的连接去联网取数，
  /// 返回值写回 connection 指定的区域（表头/合计行不覆盖、超出固定行的部分明确报出）。
  /// 刷新能力在宿主；页面桥是显式降级 stub 时把 stub 给出的原因显示出来，
  /// 不要吞成笼统的「无法刷新」。
  async function refreshQueryConnection(connectionId: string): Promise<void> {
    const connection = queryConnections.find((candidate) => candidate.id === connectionId)
    const sessionId = workbookFile?.sessionId
    const runtime = univerRef.current
    if (!connection || !sessionId || !runtime) return
    setMessage(t('appQueryRefreshing', { name: connection.name }))
    try {
      const table = await window.desktopApi.refreshWorkbookConnection({
        sessionId,
        connectionId: connection.id,
      })
      const target = a1RangeToTarget(connection.range, connection.sheetName)
      const worksheet = target
        ? runtime.univerAPI.getActiveWorkbook()?.getSheetByName(connection.sheetName)
        : undefined
      if (!target || !worksheet) throw new Error('The query has no target range.')
      if (table.headers.length === 0 && table.rows.length === 0) {
        throw new Error('The query returned no rows.')
      }
      const plan = planTableRefresh(target, table, {
        headerRows: connection.headerRows,
        totalsRows: connection.totalsRows,
        hasTable: connection.hasTable,
      })
      // 只写可写区域：ListObject 的表头行/合计行保持原样。
      if (plan.values.length > 0) {
        const matrix = plan.values.map((row) =>
          row.map((value) => ({ v: value, f: null, si: null, p: null })),
        )
        worksheet
          .getRange(plan.startRow, target.startColumn, plan.values.length, target.width)
          .setValues(matrix as never)
      }
      if (plan.droppedRows > 0) {
        setMessage(
          t('appQueryRefreshedClipped', {
            name: connection.name,
            rows: table.rows.length,
            dropped: plan.droppedRows,
          }),
        )
      } else {
        setMessage(t('appQueryRefreshed', { name: connection.name, rows: table.rows.length }))
      }
    } catch (error: unknown) {
      const detail = error instanceof Error && error.message ? error.message : ''
      const generic = t('appQueryRefreshFailed', { name: connection.name })
      setMessage(detail !== '' && detail !== generic ? `${generic}：${detail}` : generic)
    }
  }

  function handleRibbonCommand(command: string): void {
    if (command.startsWith('query-refresh:')) {
      void refreshQueryConnection(command.slice('query-refresh:'.length))
      return
    }
    if (command === 'watch-window') {
      setWatchOpen((open) => !open)
      return
    }
    if (command === 'external-links-panel') {
      setLinksOpen((open) => !open)
      return
    }
    if (command === 'toggle-page-break-preview') {
      togglePageBreakPreview()
      return
    }
    if (command === 'view-normal' || command === 'view-page-break-preview') {
      setPageLayoutView(false)
      const worksheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
      const previewOn = worksheet ? pageBreakPreviewSheets.has(worksheet.getSheetId()) : false
      if (previewOn !== (command === 'view-page-break-preview')) togglePageBreakPreview()
      return
    }
    if (command === 'view-page-layout') {
      const worksheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
      if (worksheet && pageBreakPreviewSheets.has(worksheet.getSheetId())) togglePageBreakPreview()
      // a split is a Normal-view arrangement: Page Layout shows whole pages
      splitRef.current?.end()
      setPageLayoutResult(null)
      setPageLayoutView(true)
      return
    }
    if (command === 'toggle-ruler') {
      setShowRuler((on) => !on)
      return
    }
    if (command === 'toggle-split') {
      splitRef.current?.toggle()
      return
    }
    if (command === 'toggle-cross-highlight') {
      const next = !crossHighlightVisible
      setCrossHighlightVisible(next)
      storeCrossHighlightPreference(next)
      setMessage(t(next ? 'appCrossHighlightOn' : 'appCrossHighlightOff'))
      return
    }
    if (command === 'spell-check') {
      // the preference gates the whole feature: F7 and the Review button both
      // land here, so a disabled checker is one consistent answer everywhere
      if (!spellcheckOn) {
        setMessage(t('appSpellOff'))
        return
      }
      setSpellDialogOpen(true)
      return
    }
    if (command === 'spellcheck-toggle') {
      const next = !spellcheckOn
      setSpellcheckOn(next)
      storeSpellcheckEnabled(next)
      setMessage(t(next ? 'appSpellOn' : 'appSpellOff'))
      return
    }
    if (command === 'toggle-formula-bar') {
      const next = !formulaBarVisible
      document.getElementById('univer-container')?.classList.toggle('formula-bar-hidden', !next)
      setFormulaBarVisible(next)
      setMessage(t(next ? 'appFormulaBarShown' : 'appFormulaBarHidden'))
      return
    }
    const runtime = univerRef.current
    if (command === 'calc-mode:auto' || command === 'calc-mode:manual') {
      if (!runtime) return
      const manual = command === 'calc-mode:manual'
      setManualCalculation(runtime, manual)
      setCalcManual(manual)
      // 记住选择：下次打开工作簿沿用（设置页也能改）。
      saveSettings({ calcMode: manual ? 'manual' : 'auto' })
      // Excel recalculates when flipping back to automatic.
      if (!manual) calculateNow(runtime)
      setMessage(t(manual ? 'appCalcManualOn' : 'appCalcAutoOn'))
      return
    }
    if (command === 'calculate-now' || command === 'calculate-sheet') {
      if (!runtime) return
      if (command === 'calculate-now') calculateNow(runtime)
      else calculateSheet(runtime)
      setMessage(t('appRecalculated'))
      return
    }
    if (command === 'merge-workbooks') {
      if (!runtime) {
        setMessage(t('appMergeWorkbooksFailed'))
        return
      }
      void mergeWorkbooksIntoCurrent({ runtime, lazyWorkbookRef, setMessage })
      return
    }
    if (command === 'sort:asc' || command === 'sort:desc') {
      handleQuickSortCommand(command === 'sort:asc' ? 'asc' : 'desc')
      return
    }
    if (command.startsWith('sort-custom:')) {
      handleCustomSortCommand(command)
      return
    }
    handleRibbonCommandImpl(ribbonContext(), command)
  }

  /// Adds every cell of the active selection (capped — a whole-column
  /// selection must not spawn a million watches) that isn't watched yet.
  function addWatchSelection(): void {
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getActiveSheet()
    const selection = workbook?.getActiveRange()?.getRange()
    if (!workbook || !worksheet || !selection) return
    const sheetId = worksheet.getSheetId()
    const seen = new Set(watchCells.map(watchKey))
    const added: WatchCell[] = []
    const CAP = 20
    outer: for (let row = selection.startRow; row <= selection.endRow; row += 1) {
      for (let column = selection.startColumn; column <= selection.endColumn; column += 1) {
        if (added.length >= CAP) break outer
        const cell = { sheetId, row, column }
        if (!seen.has(watchKey(cell))) added.push(cell)
      }
    }
    if (added.length > 0) setWatchCells([...watchCells, ...added])
  }

  function resolveWatch(cell: WatchCell): WatchRowValue | null {
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getSheetBySheetId(cell.sheetId)
    if (!worksheet) return null
    const range = worksheet.getRange(cell.row, cell.column, 1, 1)
    return {
      sheetName: worksheet.getSheetName(),
      value: range.getDisplayValue() ?? '',
      formula: range.getFormula() ?? '',
    }
  }

  function selectionStyle(
    range: NonNullable<ReturnType<ActiveWorkbook['getActiveRange']>>,
  ): IStyleData {
    // Resolves interned style references and merges row/col/sheet styles —
    // raw getCellData().s can be a style-id string with no fields on it.
    return range.getCellStyleData() ?? {}
  }

  function anchorCellValue(): number | string | null {
    try {
      const value = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()?.getValue()
      return typeof value === 'number' || typeof value === 'string' ? value : null
    } catch {
      return null
    }
  }

  refreshSelectionFormatRef.current = () => {
    let range: ReturnType<ActiveWorkbook['getActiveRange']> | undefined
    try {
      range = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()
    } catch {
      // Sheet changes briefly retain the previous sheet's selection. If that
      // row or column is outside the new sheet, Univer rejects the stale
      // range; the next selection event will refresh the ribbon normally.
      return
    }
    if (!range) {
      setSelectionFormat(null)
      setSelectedTable(null)
      setActiveCellA1('')
      setPivotSelectionKey(null)
      return
    }
    setActiveCellA1(`${columnLetter(range.getColumn())}${range.getRow() + 1}`)
    setPivotSelectionKey(pivotSelectionKeyImpl(pivotContext()))
    const tableEcho = selectedTableEcho(tableDesignContext())
    setSelectedTable((previous) =>
      selectedTableEquals(previous, tableEcho) ? previous : tableEcho,
    )
    let pattern: string
    try {
      pattern = range.getNumberFormat()
    } catch {
      // A disposing workbook can race the read; keep the last echo.
      return
    }
    const next = toSelectionFormat(selectionStyle(range), pattern, selectionLinkTarget(range))
    setSelectionFormat((previous) => (selectionFormatEquals(previous, next) ? previous : next))
  }

  function selectionLinkTarget(
    range: NonNullable<ReturnType<ActiveWorkbook['getActiveRange']>>,
  ): string | null {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return null
    const row = range.getRow()
    const column = range.getColumn()
    const journaled = hyperlinkEditAt(state.editJournal, sheetId, row, column)
    if (journaled !== undefined) return journaled
    return state.hyperlinkTargets.get(sheetId)?.get(`${row}:${column}`) ?? null
  }

  function notifyPreviewWait(): void {
    const now = Date.now()
    if (now - lastPreviewToast.current < 800) return
    lastPreviewToast.current = now
    const activeSheetId = univerRef.current?.univerAPI
      .getActiveWorkbook()
      ?.getActiveSheet()
      ?.getSheetId()
    const failed =
      activeSheetId && lazyWorkbookRef.current?.metadataScanFailedSheets?.has(activeSheetId)
    showToast(t(failed ? 'appReadOnlyMetadataFailed' : 'appReadOnlyIndexing'), 'info', 'top-right')
  }

  function syncProgressivePreview(sheetId: string): void {
    const state = lazyWorkbookRef.current
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!runtime || !workbook || !state || workbook.getId() !== `file-${state.file.sha256}`) {
      setProgressivePreview(null)
      return
    }
    const preview =
      lazySheetMeta(state, sheetId)?.progressive === true && !state.sheetProtections.has(sheetId)
    if (preview && previewLock.current !== workbook.getId()) {
      setProgressivePreviewEditable(runtime, workbook, false)
      previewLock.current = workbook.getId()
    } else if (!preview && previewLock.current === workbook.getId()) {
      setProgressivePreviewEditable(runtime, workbook, true)
      previewLock.current = null
    }
    setProgressivePreview(
      !preview
        ? null
        : state.metadataScanFailedSheets?.has(sheetId)
          ? 'appReadOnlyMetadataFailed'
          : 'appReadOnlyIndexing',
    )
  }

  function loadProgressiveSheetIndexes(
    runtime: UniverRuntime,
    state: LazyWorkbookState,
    sheetId: string,
  ): void {
    const current = () =>
      lazyWorkbookRef.current === state &&
      runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId() === sheetId
    if (!current()) return
    void loadRowOutlines(state, lazyWorkbookRef, sheetId)
    setTimeout(() => {
      if (!current()) return
      if (formulaClosureStatus(state, sheetId) === 'unavailable') {
        queueFormulaRecalc(runtime, lazyWorkbookRef, setMessage)
      } else {
        void activateFormulaClosure(runtime, lazyWorkbookRef, setMessage)
      }
    }, 1500)
  }

  async function openLazyWorkbook(
    opened: WorkbookFile,
    opts?: {
      onInitialRangeLoaded?: () => void
      onProgress?: (percent: number, stage: OpeningStage) => void
    },
  ): Promise<boolean> {
    if (!(await commitActiveEditor())) return false
    await untilCellFontsLoaded(registerCellFontAliases(workbookFontFamilies(opened)))
    opts?.onProgress?.(30, 'appOpeningStageView')
    const selected: WorkbookFile = {
      ...opened,
      visuals: opened.visuals.map((visual) =>
        visual.kind === 'chart' && visual.chart !== undefined
          ? { ...visual, chart: withDefaultBarLabels(visual.chart) }
          : visual,
      ),
    }
    const cellCounts = workbookCellCounts(selected.sheets)
    const progressive = selected.sheets.some((sheet) => sheet.progressive)
    let initialViewportReady = false
    function scheduleProgressiveFullLoad(): void {
      if (!initialViewportReady || !progressiveFullLoadMode(state.file.sheets)) return
      const load = (): void => {
        const runtime = univerRef.current
        if (!runtime || lazyWorkbookRef.current !== state || state.flags.preloadComplete) return
        if (isCellEditing()) {
          setTimeout(load, AUTO_FULL_LOAD_DELAY_MS)
          return
        }
        void startProgressiveFullLoad(runtime, lazyWorkbookRef, state, setMessage)
      }
      setTimeout(load, AUTO_FULL_LOAD_DELAY_MS)
    }
    setWorkbookFile(selected)
    // Calculation mode is workbook state: the next file starts automatic,
    // in the engine and in the menu alike.
    resetCalculationMode(univerRef.current)
    setCalcManual(false)
    // Values verified against the previous workbook mean nothing for this one.
    clearVerifiedFormulaValues()
    const previous = lazyWorkbookRef.current
    if (previous) {
      clearLazyState(previous)
      void window.desktopApi.closeWorkbook(previous.file.sessionId).catch(() => undefined)
    }
    if (demoVisualInstallTimerRef.current) {
      clearTimeout(demoVisualInstallTimerRef.current)
      demoVisualInstallTimerRef.current = null
    }
    disposeVisuals(demoVisualDisposablesRef.current)
    demoVisualDisposablesRef.current = []
    // The preview's float layers belong to the closed workbook's sheets.
    for (const sheetId of [...pageBreakLayersRef.current.keys()]) disposePageBreakLayers(sheetId)
    setPageBreakPreviewSheets(new Set())
    const state: LazyWorkbookState = {
      file: selected,
      generation: Date.now(),
      loadedRanges: new Map(),
      streamAliases: new Map(),
      loadingKeys: new Map(),
      retryTimers: new Map(),
      appliedMerges: new Map(),
      appliedRowKeys: new Map(),
      measuredWrapRows: new Map(),
      rowColStyleKeys: new Map(),
      sheetProtections: new Map(
        selected.sheets.flatMap(({ id, protection }) =>
          protection ? [[id, fileSheetProtection(protection.sheetProtection)] as const] : [],
        ),
      ),
      sheetPageBreaks: new Map(),
      sheetFilePageSetups: new Map(),
      sheetProtectedRanges: new Map(
        selected.sheets.flatMap(({ id, protection }) =>
          protection ? [[id, mapProtectedRanges(protection.protectedRanges, [])] as const] : [],
        ),
      ),
      uninstalledDefinedNames: new Set(),
      appliedCfSheets: new Set(),
      appliedFilterSheets: new Set(),
      appliedDvSheets: new Set(),
      decorationsPendingSheets: new Set(),
      ...(progressive
        ? {
            deferredSparklines: new Map(),
            metadataScanFailedSheets: new Set(),
            onMetadataScanFailed: (sheetId: string) => {
              if (lazyWorkbookRef.current !== state) return
              const active = univerRef.current?.univerAPI
                .getActiveWorkbook()
                ?.getActiveSheet()
                ?.getSheetId()
              if (active === sheetId) syncProgressivePreview(sheetId)
            },
            onProgressiveSheetReady: (sheetId: string) => {
              const runtime = univerRef.current
              if (!runtime || lazyWorkbookRef.current !== state) return
              const active = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
              if (active !== sheetId) return
              syncProgressivePreview(sheetId)
              if (state.deferredSparklines?.get(sheetId)?.length) {
                queueSparklineInstall(
                  runtime,
                  lazyWorkbookRef,
                  sparklineDisposablesRef,
                  sparklineTimerRef,
                )
              }
            },
            onProgressiveCountsChanged: (recalcFitsBudget: boolean) => {
              if (lazyWorkbookRef.current !== state) return
              setWorkbookFile((file) =>
                file && lazyWorkbookRef.current === state
                  ? { ...file, sheets: state.file.sheets }
                  : file,
              )
              scheduleProgressiveFullLoad()
              const runtime = univerRef.current
              if (initialViewportReady && recalcFitsBudget && runtime) {
                queueFormulaRecalc(runtime, lazyWorkbookRef, setMessage)
              }
            },
          }
        : {}),
      hyperlinkTargets: new Map(),
      frozenStripKeys: new Map(),
      frozenRowStripKeys: new Map(),
      filterOrigins: new Map(),
      restoredFilterSpans: new Map(),
      showFormulaSheets: new Set(
        selected.sheets.filter((sheet) => sheet.showFormulas).map((sheet) => sheet.id),
      ),
      formulaMode: !progressive && opensInFormulaMode(cellCounts),
      editJournal: createEditJournal(),
      flags: { preloadComplete: false, preloadRunning: false },
      closure: {
        status: 'idle',
        pinned: new Map(),
        ...(progressive ? { bySheet: new Map() } : {}),
      },
      formulaText: new Map(),
      formulaTextTruncated: new Set(),
      sharedFormulaGroups: new Map(),
      cachedFormulaValues: new Map(),
      pivotDefinitions: new Map(),
      hiddenFileRows: new Map(),
      hiddenRowsCoveredThrough: new Map(),
      outline: new Map(),
      recalc: {
        timer: null,
        generation: 0,
        failures: 0,
        engineOverBudget: recalcOverBudgetAtOpen(selected.fileBytes, cellCounts.gridCells),
        formulaCells: new Map(),
        overlay: new Map(),
        externalOverlay: new Map(),
        incompleteRuns: new Set(),
        follow: new Map(),
        running: false,
        lastRunAt: 0,
      },
    }
    // Column outline levels arrive with the sheet metadata; seed them now.
    for (const sheet of selected.sheets) {
      for (const columnWidth of sheet.columnWidths) {
        if (columnWidth.outlineLevel === undefined && !columnWidth.collapsed) continue
        const cols = sheetOutline(state, sheet.id).cols
        const endColumn = Math.min(columnWidth.endColumn, sheet.columnCount - 1)
        for (let column = columnWidth.startColumn; column <= endColumn; column += 1) {
          cols.set(column, {
            level: columnWidth.outlineLevel ?? 0,
            collapsed: columnWidth.collapsed ?? false,
          })
        }
      }
    }
    lazyWorkbookRef.current = state
    // 脱敏标记：每次打开读一次。读不出来时索引"全部隐藏"（fail closed），
    // 保存则发 null 保持文件部件不动 —— 见 ai/redact-load.ts。
    redactionIndexRef.current = null
    redactionStatesRef.current = []
    loadedRedactionStatesRef.current = null
    void window.desktopApi.readWorkbookRedactions({ sessionId: state.file.sessionId }).then((result) => {
      // 已被换掉的会话，它的答案不能装进来。
      if (lazyWorkbookRef.current !== state) return
      const session = redactionSessionFor(result, getActiveSheetInfo().sheets, t)
      redactionIndexRef.current = session.index
      redactionStatesRef.current = result.status === 'ok' ? result.states : []
      watchStructuralEditsForMarks()
      loadedRedactionStatesRef.current =
        result.status === 'unreadable' ? null : redactionStatesRef.current
      const redactionMessage = session.error ?? session.notice
      if (redactionMessage !== null) setMessage(redactionMessage)
    }).catch((error: unknown) => {
      if (lazyWorkbookRef.current !== state) return
      const reason = error instanceof Error ? error.message : String(error)
      redactionIndexRef.current = redactionSessionFor(
        { status: 'unreadable', error: reason },
        [],
        t,
      ).index
      setMessage(reason)
    })
    void loadRowOutlines(state, lazyWorkbookRef)
    // Pivot definitions load eagerly so refresh (a synchronous apply step)
    // never waits on IPC. Best effort: a failed parse just disables refresh.
    // Once they are in, the file's own slicer controls restore against them
    // (they need the field/member tables to rebuild panels).
    const pivotDefinitionLoads: Promise<void>[] = []
    for (const sheet of selected.sheets) {
      for (const pivot of sheet.pivotTables) {
        if (pivot.cachePath === null) continue
        pivotDefinitionLoads.push(
          window.desktopApi
            .readPivotDefinition({
              sessionId: selected.sessionId,
              path: pivot.path,
              cachePath: pivot.cachePath,
            })
            .then((definition) => {
              if (lazyWorkbookRef.current === state) {
                state.pivotDefinitions.set(pivot.path, definition)
              }
            })
            .catch(() => undefined),
        )
      }
    }
    void Promise.all(pivotDefinitionLoads)
      .then(() => window.desktopApi.readSlicerState({ sessionId: selected.sessionId }))
      .then((entries) => {
        if (lazyWorkbookRef.current !== state || entries.length === 0) return
        setSlicers(restoreSlicerPanels(state, entries))
      })
      .catch(() => undefined)
    // Dev-only diagnosis hooks: e2e drivers dump journal state and dispatch
    // Univer commands (drag interactions are hard to synthesize over CDP).
    if (import.meta.env.DEV) {
      ;(window as unknown as Record<string, unknown>).__journal = state.editJournal
      ;(window as unknown as Record<string, unknown>).__lazyState = state
      ;(window as unknown as Record<string, unknown>).__univerRuntime = univerRef.current
      ;(window as unknown as Record<string, unknown>).__univerAPI = univerRef.current?.univerAPI
      // Ribbon commands by wire name, so UI-path drivers need no DOM clicks.
      ;(window as unknown as Record<string, unknown>).__ribbonCommand = handleRibbonCommand
    }
    // Built-app e2e hook, off by default: the preload exposes
    // __genofficeDebugHooks only when GENOFFICE_DEBUG_HOOKS=1 (scroll/freeze
    // drivers read Univer's render state through the Facade).
    if ((window as unknown as Record<string, unknown>).__genofficeDebugHooks === true) {
      ;(window as unknown as Record<string, unknown>).__genofficeDebug = {
        univerAPI: univerRef.current?.univerAPI,
        findReplaceService: univerRef.current?.univer.__getInjector().get(IFindReplaceService),
        // ground truth for typing-into-the-adopted-spare failures: the
        // shortcut gate is these context bits plus the focused unit, and a
        // null focusedUnit is exactly the state where character keys die
        // while Enter/arrows keep working
        focusContext: () => {
          const injector = univerRef.current?.univer.__getInjector()
          const active = document.activeElement as HTMLElement | null
          return {
            focusedUnitId:
              injector?.get(IUniverInstanceService).getFocusedUnit()?.getUnitId() ?? null,
            activeWorkbookId: univerRef.current?.univerAPI.getActiveWorkbook()?.getId() ?? null,
            activeUComp: active?.dataset?.uComp ?? null,
            docHasFocus: document.hasFocus(),
          }
        },
      }
    }
    setRevision(0)
    setPreview(null)
    lazyPreviewRef.current = null
    setPendingEdits(0)
    // Slicers/timelines belong to the previous workbook's session only;
    // switching files invalidates them. The file's own controls are restored
    // below, once the pivot definitions they bind to have loaded.
    setSlicers([])
    setSlicerPicker(null)
    setTimelines([])
    setTimelinePicker(null)
    slicersDirtyRef.current = false
    removedSlicerPartsRef.current = []
    disposeVisuals(visualDisposablesRef.current)
    const previousRuntime = univerRef.current
    const previousWorkbook = previousRuntime?.univerAPI.getActiveWorkbook()
    if (previousRuntime && previousWorkbook && previewLock.current === previousWorkbook.getId()) {
      setProgressivePreviewEditable(previousRuntime, previousWorkbook, true)
    }
    previewLock.current = null
    setProgressivePreview(null)
    opts?.onProgress?.(45, 'appOpeningStageView')
    installingFileSkeleton.current = progressive
    try {
      loadWorkbookSkeleton(univerRef.current, selected)
    } finally {
      installingFileSkeleton.current = false
    }
    applyWorkbookNotes(univerRef.current, selected)
    threadStore.load(selected)
    // a save reopens the same workbook: the user goes on with the comment they were on
    threadPane.close()
    applyDefinedNames(univerRef.current, selected, state)
    opts?.onProgress?.(58, 'appOpeningStageRange')
    const runtime = univerRef.current
    if (runtime) {
      requestAnimationFrame(() => {
        const workbook = runtime.univerAPI.getActiveWorkbook()
        if (!workbook) {
          opts?.onProgress?.(95, 'appOpeningStageIndex')
          opts?.onInitialRangeLoaded?.()
          return
        }
        // Register existing file tables under their displayName so Univer
        // renders filter dropdowns and resolves structured references. The
        // journal stays empty for file tables, so failures are swallowed —
        // the data is still usable.
        const tableInstalls: Promise<unknown>[] = []
        const sessionNames = state.editJournal.tableAdds.map((table) => table.name)
        for (const entry of planFileTableRegistrations(selected.sheets, sessionNames)) {
          const ws = workbook.getSheetBySheetId(entry.sheetId)
          if (!ws) continue
          const { tableId, tableName } = entry
          try {
            // File column names must reach Univer, or empty header cells
            // fall back to its locale template ("Column 1" with a space)
            // where Excel shows the table part's names ("Column1").
            const columnOptions = entry.columns
              ? {
                  columns: entry.columns.map((name, columnIndex) => ({
                    id: `${tableId}-col-${columnIndex}`,
                    displayName: name,
                  })),
                }
              : undefined
            const added = ws.addTable(
              tableName,
              entry.range,
              tableId,
              columnOptions as never,
            ) as unknown
            // Univer paints its own lavender default table theme over the
            // cells; file tables carry Excel's real banding in the cell
            // fills (applyTableBanding), so mute the theme to plain.
            tableInstalls.push(
              Promise.resolve(added)
                .then(() =>
                  (
                    ws as unknown as {
                      addTableTheme(id: string, theme: { name: string }): unknown
                    }
                  ).addTableTheme(tableId, { name: `plain-${tableId}` }),
                )
                // Theme muting is cosmetic; the table itself is registered.
                .catch(() => undefined),
            )
          } catch {
            // Best-effort: skip if Univer rejects (e.g. overlapping ranges)
          }
        }
        // Post-save reopen: swap the load-time decoration's undo entries
        // (table/note/name installs are load artifacts, not edits) for the
        // pre-save user history carried across the session swap. Table
        // registration is async and pushes its undo entries (each push also
        // clears the redo stack) only when its command settles — consume
        // strictly after every install, or the artifacts would land on top
        // of the carried history and wipe the carried redos.
        void Promise.allSettled(tableInstalls).then(() => {
          if (lazyWorkbookRef.current !== state) return
          consumePendingUndoCarry(runtime, workbook.getId())
        })
        const worksheet = workbook.getActiveSheet()
        if (!worksheet) {
          opts?.onProgress?.(95, 'appOpeningStageIndex')
          opts?.onInitialRangeLoaded?.()
          return
        }
        // apply the opening sheet's formula view (sheetView/@showFormulas)
        applyShowFormulasView(runtime, state, worksheet.getSheetId())
        setActiveSheetId(worksheet.getSheetId())
        if (progressive) setZoomPercent(Math.round(worksheet.getZoom() * 100))
        syncProgressivePreview(worksheet.getSheetId())
        queueVisualInstall(
          runtime,
          lazyWorkbookRef,
          visualDisposablesRef,
          visualInstallTimerRef,
          chartEditRef,
          chartVectorRef,
          shapeEditRef,
        )
        // A post-save reinstall lands back where the user was; anything else
        // (fresh opens) starts at the active sheet's origin. Falls back to the
        // origin when the stashed sheet no longer exists.
        const restore = viewRestoreRef.current
        viewRestoreRef.current = null
        const restoredSheet = restore ? workbook.getSheetBySheetId(restore.sheetId) : null
        try {
          if (restore && restoredSheet) {
            workbook.setActiveSheet(restoredSheet)
            restoredSheet.getRange(restore.row, restore.column, 1, 1).activate()
            // scrollToCell puts its target at the viewport's top-left, so
            // scroll to the captured viewport origin — not the selection —
            // to reproduce the exact pre-save view.
            restoredSheet.scrollToCell(restore.viewRow, restore.viewColumn)
          } else {
            worksheet.scrollToCell(0, 0)
          }
        } catch {
          // A workbook opened during startup (the shell's queued-open nudge)
          // can land before Univer's Rendered lifecycle registers the scroll
          // render controller, and the facade then throws a redi
          // QuantityCheckError. The fresh view is already at the origin, so
          // skipping the reset is harmless.
        }
        // getVisibleRange lags the jump by a frame (same as name-box goto) —
        // anchor the first stream at the restored cell, not the stale origin.
        opts?.onProgress?.(70, 'appOpeningStageRange')
        const initialRange = loadVisibleRange(
          runtime,
          lazyWorkbookRef,
          restoredSheet ?? worksheet,
          setMessage,
          restore && restoredSheet
            ? { row: restore.viewRow, column: restore.viewColumn }
            : undefined,
          progressive,
        )
        const afterViewport = () => {
          opts?.onProgress?.(92, 'appOpeningStageIndex')
          opts?.onInitialRangeLoaded?.()
          if (progressive) {
            initialViewportReady = true
            scheduleProgressiveFullLoad()
            loadProgressiveSheetIndexes(runtime, state, (restoredSheet ?? worksheet).getSheetId())
          }
        }
        void initialRange.then(afterViewport, (error: unknown) => {
          setMessage(error instanceof Error ? error.message : t('appLoadRangeFailed'))
          afterViewport()
        })
        if (state.formulaMode) {
          void startFullLoad(runtime, lazyWorkbookRef, setMessage)
        } else {
          if (!progressive) {
            setTimeout(() => {
              if (lazyWorkbookRef.current === state) {
                void activateFormulaClosure(runtime, lazyWorkbookRef, setMessage)
              }
            }, 1500)
          }
          // A streamed book within the Full Load budget scrolls badly: every
          // viewport past the ±80-row/±8-column buffer waits on a sidecar
          // round-trip before it paints. Print already makes such books
          // resident silently; take the same path unprompted once open and
          // closure activation have settled, and scrolling stops streaming.
          if (!progressive && autoFullLoadsAtOpen(cellCounts)) {
            setTimeout(() => {
              // Guarded: by now another workbook may own the view, and
              // startFullLoad reads the ref — it would load that one instead.
              // A load Print or Load-all already started keeps its own status.
              if (lazyWorkbookRef.current !== state) return
              if (state.flags.preloadComplete || state.flags.preloadRunning) return
              setMessage(t('appFullLoadRunning'))
              void startFullLoad(runtime, lazyWorkbookRef, setMessage)
            }, AUTO_FULL_LOAD_DELAY_MS)
          }
        }
      })
    } else {
      opts?.onProgress?.(95, 'appOpeningStageIndex')
      opts?.onInitialRangeLoaded?.()
    }
    return true
  }

  // A workbook loaded into an already-mounted view (the prewarmed spare) can
  // leave document focus on a node Univer no longer reads keys from; hand it
  // back to the cell editor unless chrome (AI composer, dialogs) holds it.
  // Runs from finishOpening, in the same tick that clears openingWorkbook: the
  // <main inert> that guarded the load is still in the DOM until React commits,
  // and an inert subtree refuses focus. The shell also hands webContents focus
  // to an adopted spare asynchronously, so the document may not have focus yet.
  function focusSheetGrid(framesLeft = 10): void {
    const runtime = univerRef.current
    if (!runtime) return
    if (!document.hasFocus()) {
      window.addEventListener('focus', () => focusSheetGrid(), { once: true })
      return
    }
    const active = document.activeElement
    const chromeHoldsFocus =
      active !== null &&
      active !== document.body &&
      active.isConnected &&
      !active.closest('#univer-container')
    if (chromeHoldsFocus) return
    const editor = document.querySelector<HTMLElement>('#univer-container [contenteditable="true"]')
    if (editor?.closest('[inert]') && framesLeft > 0) {
      requestAnimationFrame(() => focusSheetGrid(framesLeft - 1))
      return
    }
    runtime.univer.__getInjector().get(ILayoutService).focus()
    if (editor && document.activeElement !== editor) editor.focus()
  }

  async function handleInspectWorkbook(): Promise<void> {
    if (workbookOpeningRef.current) return
    workbookOpeningRef.current = true
    setOpeningProgress({ percent: 5, stage: 'appOpeningStagePrepare' })
    setOpeningWorkbook(true)
    const finishOpening = (): void => {
      reportOpeningProgress(100, 'appOpeningStageIndex')
      workbookOpeningRef.current = false
      setOpeningWorkbook(false)
      focusSheetGrid()
    }
    try {
      if (!window.desktopApi) {
        throw new Error(t('appBridgeUnavailable'))
      }
      reportOpeningProgress(10, 'appOpeningStageModel')
      const selected = (await window.desktopApi.selectWorkbook()) as WorkbookFile | null
      if (!selected) {
        setMessage(t('appOpenCanceled'))
        finishOpening()
        return
      }
      reportOpeningProgress(25, 'appOpeningStageView')
      if (
        !(await openLazyWorkbook(selected, {
          onInitialRangeLoaded: finishOpening,
          onProgress: reportOpeningProgress,
        }))
      ) {
        finishOpening()
        setMessage(t('appOpenFailed'))
        return
      }
      setEmptyCsvNotice(selected.emptyCsv === true)
      setMessage(selected.emptyCsv ? '' : t('appOpened', { name: selected.name }))
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : t('appOpenFailed'))
      finishOpening()
    }
  }

  // 原地排序（CSV/TSV）：引擎写临时副本并原子替换源文件，再重新取 meta +
  // 重建网格；覆盖层显示真实物化进度，不产生副本文件。
  runCsvSortRef.current = (
    request: CsvSortRequest,
    options?: { discardEdits?: boolean },
  ): void => {
    // 以当前状态的实时 editJournal 为准（pendingEdits 只是 React 镜像，重载
    // 边界可能短暂滞后）；真的没有未保存修改就直接排序，有则弹确认框。
    const live = lazyWorkbookRef.current
    const unsaved = live ? journalSize(live.editJournal) : 0
    if (unsaved > 0 && options?.discardEdits !== true) {
      setSortDiscardPrompt(request)
      return
    }
    if (unsaved === 0 && pendingEditsRef.current > 0) setPendingEdits(0)
    const api = window.desktopApi as unknown as {
      sortCsvInPlace?: (
        req: CsvSortRequest & { discardEdits?: boolean },
      ) => Promise<{
        canceled?: boolean
        file?: WorkbookFile | null
        receipt?: { undoToken?: unknown }
      } | null | undefined>
    }
    if (typeof api.sortCsvInPlace !== 'function') {
      setMessage(`${t('appSortInPlaceRunning')}：当前宿主不支持`)
      return
    }
    sortProgressStageRef.current = 'appSortInPlaceRunning'
    setOpeningProgress({ percent: 8, stage: 'appSortInPlaceRunning' })
    setCsvSorting(true)
    void api
      .sortCsvInPlace({ ...request, ...(options?.discardEdits === true ? { discardEdits: true } : {}) })
      .then(async (result) => {
        if (!result || result.canceled === true) {
          setCsvSorting(false)
          return
        }
        const file = result.file ?? null
        if (!file) throw new Error(t('appOpenFailed'))
        reportOpeningProgress(92, 'appOpeningStageRange')
        const opened = await openLazyWorkbook(file, {
          onProgress: reportOpeningProgress,
          onInitialRangeLoaded: () => {
            setCsvSorting(false)
            focusSheetGrid()
          },
        })
        if (!opened) {
          setCsvSorting(false)
          setMessage(t('appOpenFailed'))
          return
        }
        const undoToken =
          typeof result.receipt?.undoToken === 'string' ? result.receipt.undoToken : ''
        if (undoToken) setSortUndo({ token: undoToken, fileName: file.name })
        else setSortUndo(null)
        setMessage(t('appSortInPlaceDone'))
      })
      .catch((error: unknown) => {
        setCsvSorting(false)
        setMessage(error instanceof Error ? error.message : String(error))
      })
  }
  // 撤销最近一次原地排序：恢复排序前备份 → 重新取 meta/重建网格（WPS 式可撤销）。
  runSortUndoRef.current = (): void => {
    const undo = sortUndoRef.current
    if (!undo) return
    const live = lazyWorkbookRef.current
    const unsaved = live ? journalSize(live.editJournal) : 0
    if (unsaved > 0) {
      setMessage(t('appUndoSortNeedsSave'))
      showToast(t('appUndoSortNeedsSave'), 'info')
      return
    }
    if (pendingEditsRef.current > 0) setPendingEdits(0)
    const api = window.desktopApi as unknown as {
      sortCsvUndo?: (req: {
        undoToken: string
      }) => Promise<{ canceled?: boolean; file?: WorkbookFile | null } | null | undefined>
    }
    if (typeof api.sortCsvUndo !== 'function') {
      setMessage(`${t('appSortUndoing')}：当前宿主不支持`)
      return
    }
    sortProgressStageRef.current = 'appSortUndoing'
    setOpeningProgress({ percent: 8, stage: 'appSortUndoing' })
    setCsvSorting(true)
    void api
      .sortCsvUndo({ undoToken: undo.token })
      .then(async (result) => {
        if (!result || result.canceled === true) {
          setCsvSorting(false)
          return
        }
        const file = result.file ?? null
        if (!file) throw new Error(t('appOpenFailed'))
        reportOpeningProgress(92, 'appOpeningStageRange')
        const opened = await openLazyWorkbook(file, {
          onProgress: reportOpeningProgress,
          onInitialRangeLoaded: () => {
            setCsvSorting(false)
            focusSheetGrid()
          },
        })
        if (!opened) {
          setCsvSorting(false)
          setMessage(t('appOpenFailed'))
          return
        }
        setSortUndo(null)
        setMessage(t('appSortUndoDone'))
      })
      .catch((error: unknown) => {
        setCsvSorting(false)
        setMessage(error instanceof Error ? error.message : String(error))
      })
  }

  async function handleSave(
    mode: 'save' | 'save-as' | 'recovery',
    quiet = false,
    explicitTarget?: { path: string; overwrite: boolean },
  ): Promise<SaveOutcome> {
    // Manual and AI saves take the same gate as the timers: a recovery copy
    // written beside a real save would outlive it as a phantom Restore prompt.
    const gate = saveGateRef.current
    if (mode === 'recovery' && gate.busy) return { ok: false }
    return gate.run(async () => {
      if (!(await commitActiveEditor())) return { ok: false }
      return handleSaveImpl(saveContext(), mode, quiet, explicitTarget)
    })
  }
  closeSaveRef.current = async () => {
    if (!(await commitActiveEditor())) {
      window.desktopApi?.reportCloseSaveResult?.(false)
      return
    }
    const state = lazyWorkbookRef.current
    if (!state || journalSize(state.editJournal) === 0) {
      window.desktopApi?.reportCloseSaveResult?.(true)
      return
    }
    await handleSave('save')
    // handleSave swallows errors into the status bar; a drained journal
    // (fresh state after openLazyWorkbook) is the success signal.
    const after = lazyWorkbookRef.current
    window.desktopApi?.reportCloseSaveResult?.(
      after === null || journalSize(after.editJournal) === 0,
    )
  }
  function sortValueReader(worksheet: UniverWorksheet) {
    return (row: number, column: number): unknown => {
      try {
        return worksheet.getRange(row, column).getValue()
      } catch {
        return undefined
      }
    }
  }

  function sortRangeInfo(worksheet: UniverWorksheet, selected: SortRangeBounds) {
    const state = lazyWorkbookRef.current
    const sheetId = worksheet.getSheetId()
    const sheetMeta = state?.file.sheets.find((sheet) => sheet.id === sheetId)
    const cellTotal = state?.file.sheets.reduce(
      (sum, sheet) => sum + sheet.rowCount * sheet.columnCount,
      0,
    ) ?? 0
    const csvStreaming =
      state?.file.csvPath !== undefined &&
      (state.file.sheets.some((sheet) => sheet.progressive === true) || cellTotal > 1_000_000)
    // 整列/整行选区会带出 sheet 维度之外的大量空白行；先把选区收口到文件
    // 实际使用范围，否则扩展成 A:K 后范围格数会瞬间爆表。
    let effective = selected
    if (sheetMeta && sheetMeta.rowCount > 0 && sheetMeta.columnCount > 0) {
      const maxRow = Math.max(0, sheetMeta.rowCount - 1)
      const maxColumn = Math.max(0, sheetMeta.columnCount - 1)
      const startRow = Math.min(selected.startRow, maxRow)
      const startColumn = Math.min(selected.startColumn, maxColumn)
      effective = {
        startRow,
        endRow: Math.max(startRow, Math.min(selected.endRow, maxRow)),
        startColumn,
        endColumn: Math.max(startColumn, Math.min(selected.endColumn, maxColumn)),
      }
    }
    let expanded = effective
    if (csvStreaming && sheetMeta) {
      expanded = {
        startRow: 0,
        endRow: Math.max(effective.endRow, Math.max(0, sheetMeta.rowCount - 1)),
        startColumn: 0,
        endColumn: Math.max(effective.endColumn, Math.max(0, sheetMeta.columnCount - 1)),
      }
    } else {
      const model = worksheet.getSheet() as unknown as {
        getRowCount?: () => number
        getColumnCount?: () => number
        getCellRaw?: (row: number, column: number) => unknown
      }
      const accessor = {
        rowCount: Math.max(
          effective.endRow + 1,
          typeof model.getRowCount === 'function'
            ? model.getRowCount()
            : (sheetMeta?.rowCount ?? effective.endRow + 1),
        ),
        columnCount: Math.max(
          effective.endColumn + 1,
          typeof model.getColumnCount === 'function'
            ? model.getColumnCount()
            : (sheetMeta?.columnCount ?? effective.endColumn + 1),
        ),
        getCell: (row: number, column: number): unknown => {
          try {
            if (typeof model.getCellRaw === 'function') return model.getCellRaw(row, column)
            return worksheet.getRange(row, column).getValue()
          } catch {
            return undefined
          }
        },
      }
      expanded = expandSortRange(effective, accessor)
    }
    return {
      selected: effective,
      expanded,
      adjacent: !sortRangesEqual(effective, expanded),
      csvStreaming,
      probe: buildSortHeaderProbe(expanded, sortValueReader(worksheet)),
    }
  }

  function sortSectionFromParams(rawParams: unknown): {
    unitId: string
    subUnitId: string
    selected: SortRangeBounds
    orderRules: SortRangeOrderRule[]
    worksheet: UniverWorksheet
    hasTitle: boolean
    chosen: boolean
  } | null {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!runtime || !workbook || !rawParams || typeof rawParams !== 'object') return null
    const params = rawParams as {
      unitId?: unknown
      subUnitId?: unknown
      range?: unknown
      orderRules?: unknown
      hasTitle?: unknown
      __hasTitleChosen?: unknown
    }
    const worksheet =
      (typeof params.subUnitId === 'string'
        ? workbook.getSheetBySheetId(params.subUnitId)
        : undefined) ?? workbook.getActiveSheet()
    if (!worksheet) return null
    const selected =
      normalizeSortRange(params.range) ??
      normalizeSortRange(workbook.getActiveRange()?.getRange())
    if (!selected) return null
    const orderRules: SortRangeOrderRule[] = []
    if (Array.isArray(params.orderRules)) {
      for (const raw of params.orderRules) {
        if (!raw || typeof raw !== 'object') continue
        const rule = raw as { colIndex?: unknown; type?: unknown }
        const colIndex = Number(rule.colIndex)
        if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= 16_384) continue
        const typeText = String(rule.type ?? 'asc').toLowerCase()
        orderRules.push({
          type: typeText === 'desc' || typeText === 'd' ? 'desc' : 'asc',
          colIndex,
        })
        if (orderRules.length >= 3) break
      }
    }
    if (orderRules.length === 0) return null
    return {
      unitId: String(params.unitId ?? workbook.getId()),
      subUnitId: String(worksheet.getSheetId()),
      selected,
      orderRules,
      worksheet,
      hasTitle: params.hasTitle === true,
      chosen: params.__hasTitleChosen === true,
    }
  }

  /// 返回 true 表示已弹窗拦截，调用方必须取消原命令。
  function requestSortPrompt(rawParams: unknown, fallbackSheetId?: string): boolean {
    const params = rawParams as { __hasTitleChosen?: unknown } | undefined
    if (!params || params.__hasTitleChosen === true) return false
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!runtime || !workbook) return false
    const patched =
      fallbackSheetId !== undefined &&
      (params as { subUnitId?: unknown }).subUnitId === undefined
        ? { ...(params as Record<string, unknown>), subUnitId: fallbackSheetId }
        : rawParams
    const context = sortSectionFromParams(patched)
    if (!context) return false
    const info = sortRangeInfo(context.worksheet, context.selected)
    const quick = !context.hasTitle
    const defaultHasHeader =
      context.hasTitle ||
      (quick &&
        info.expanded.startRow === 0 &&
        looksLikeCsvHeaderRow(info.probe))
    const shouldPrompt = info.adjacent || (quick && info.selected.startRow === 0)
    if (!shouldPrompt) return false
    setSortRangePrompt({
      unitId: context.unitId,
      subUnitId: context.subUnitId,
      orderRules: context.orderRules,
      selected: info.selected,
      expanded: info.expanded,
      adjacent: info.adjacent,
      expand: info.adjacent,
      hasHeader: defaultHasHeader,
      isCsvStreaming: info.csvStreaming,
      kind: quick ? 'quick' : 'custom',
      quickAsc: context.orderRules[0]?.type !== 'desc',
    })
    return true
  }

  function executeSortRangeCommand(params: Record<string, unknown>): void {
    sortPromptBypassRef.current = true
    setTimeout(() => {
      const runtime = univerRef.current
      if (!runtime) {
        sortPromptBypassRef.current = false
        return
      }
      try {
        void Promise.resolve(
          runtime.univerAPI.executeCommand('sheet.command.sort-range', params),
        ).finally(() => {
          sortPromptBypassRef.current = false
        })
      } catch {
        sortPromptBypassRef.current = false
      }
    }, 0)
  }

  function confirmSortRangePrompt(): void {
    const prompt = sortRangePrompt
    if (!prompt) return
    setSortRangePrompt(null)
    const range = prompt.expand ? prompt.expanded : prompt.selected
    executeSortRangeCommand({
      unitId: prompt.unitId,
      subUnitId: prompt.subUnitId,
      range: { ...range },
      orderRules: prompt.orderRules.map((rule) => ({ ...rule })),
      hasTitle: prompt.hasHeader,
      __hasTitleChosen: true,
    })
    setMessage(
      t(
        prompt.kind === 'quick'
          ? prompt.quickAsc
            ? 'appSortedAsc'
            : 'appSortedDesc'
          : 'appSortedCustom',
      ),
    )
  }

  function handleQuickSortCommand(direction: 'asc' | 'desc'): void {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getActiveSheet()
    const selected = normalizeSortRange(workbook?.getActiveRange()?.getRange())
    if (!runtime || !workbook || !worksheet || !selected) return
    if (selected.endRow - selected.startRow + 1 < 2) {
      setMessage(t('appSortSelectRows'))
      return
    }
    const orderRules: SortRangeOrderRule[] = [
      { type: direction, colIndex: selected.startColumn },
    ]
    const params = {
      unitId: workbook.getId(),
      subUnitId: worksheet.getSheetId(),
      range: { ...selected },
      orderRules,
      hasTitle: false,
    }
    if (requestSortPrompt(params)) return
    executeSortRangeCommand({ ...params, __hasTitleChosen: true })
    setMessage(t(direction === 'asc' ? 'appSortedAsc' : 'appSortedDesc'))
  }

  function handleCustomSortCommand(command: string): void {
    const parts = command.slice('sort-custom:'.length).split(':')
    if (parts.length < 2) return
    let hasHeaderFlag = '1'
    let rangeFlag = '1'
    let rulesPart = ''
    if (parts.length >= 3) {
      ;[hasHeaderFlag, rangeFlag, rulesPart] = parts as [string, string, string]
    } else {
      ;[hasHeaderFlag, rulesPart] = parts as [string, string]
    }
    const orderRules: SortRangeOrderRule[] = rulesPart.split(',').flatMap((token) => {
      const parsed = /^([0-9]+)([ad])$/.exec(token)
      if (!parsed?.[1]) return []
      return [{ type: parsed[2] === 'd' ? ('desc' as const) : ('asc' as const), colIndex: Number(parsed[1]) }]
    })
    if (orderRules.length === 0) return
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getActiveSheet()
    const selected = normalizeSortRange(workbook?.getActiveRange()?.getRange())
    if (!runtime || !workbook || !worksheet || !selected) return
    const info = sortRangeInfo(worksheet, selected)
    const range = rangeFlag !== '0' ? info.expanded : info.selected
    if (range.endRow - range.startRow + 1 < 2) {
      setMessage(t('appSortSelectRows'))
      return
    }
    executeSortRangeCommand({
      unitId: workbook.getId(),
      subUnitId: worksheet.getSheetId(),
      range: { ...range },
      orderRules,
      hasTitle: hasHeaderFlag === '1',
      __hasTitleChosen: true,
    })
    setMessage(t('appSortedCustom'))
  }

  function sortColumnsForRange(
    range: SortRangeBounds,
    worksheet: UniverWorksheet,
  ): { label: string; colIndex: number; header?: string }[] {
    const width = Math.min(range.endColumn - range.startColumn + 1, 64)
    const read = sortValueReader(worksheet)
    return Array.from({ length: width }, (_, offset) => {
      const colIndex = range.startColumn + offset
      const header = sortHeaderLabel(read(range.startRow, colIndex))
      return {
        label: t('appColumnLabel', { col: columnLabel(colIndex) }),
        colIndex,
        ...(header ? { header } : {}),
      }
    })
  }

  function sortDialogModel(): {
    columns: { label: string; colIndex: number; header?: string }[]
    expandedColumns: { label: string; colIndex: number; header?: string }[]
    adjacent: boolean
    defaultExpand: boolean
    initialColumn?: number
    isCsvStreaming: boolean
  } {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    const worksheet = workbook?.getActiveSheet()
    const selected = normalizeSortRange(workbook?.getActiveRange()?.getRange())
    if (!runtime || !workbook || !worksheet || !selected) {
      return {
        columns: [],
        expandedColumns: [],
        adjacent: false,
        defaultExpand: false,
        isCsvStreaming: false,
      }
    }
    const info = sortRangeInfo(worksheet, selected)
    return {
      columns: sortColumnsForRange(info.selected, worksheet),
      expandedColumns: sortColumnsForRange(info.expanded, worksheet),
      adjacent: info.adjacent,
      defaultExpand: info.adjacent,
      initialColumn: info.selected.startColumn,
      isCsvStreaming: info.csvStreaming,
    }
  }

  menuActionRef.current = (action) => {
    if (action !== 'open' && (openingWorkbook || workbookOpeningRef.current)) return
    if (action === 'open') {
      void handleInspectWorkbook()
    } else if (action === 'print') {
      void openPrintPreviewHost(pageLayoutContext()).then(setPrintHost)
    } else if (action === 'export-pdf') {
      void handleExportPdfImpl(pageLayoutContext())
    } else if (action === 'export-csv') {
      void handleExportCsvImpl(csvExportContext(), undefined, {
        neutralizeFormulas: csvNeutralizeFormulasEnabled(),
      })
    } else if (action === 'undo' || action === 'redo') {
      // The shell's own text fields (AI prompt, dialog inputs) keep native
      // text undo; everywhere else ⌘Z means workbook history.
      const active = document.activeElement
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
        document.execCommand(action)
      } else if (action === 'undo') {
        if (
          sortUndoRef.current &&
          (lazyWorkbookRef.current ? journalSize(lazyWorkbookRef.current.editJournal) : 0) === 0
        )
          runSortUndoRef.current()
        else void univerRef.current?.univerAPI.undo()
      } else {
        void univerRef.current?.univerAPI.redo()
      }
    } else {
      void handleSave(action)
    }
  }
  handleSaveRef.current = handleSave

  // MCP visible-grid session (planning/mcp-server.md phase 2): the shell pushes
  // read/apply/save commands; they run through the same executors the built-in
  // AI uses. Handlers go through a ref so the bridge never sees stale closures.
  mcpSheetHandlersRef.current = {
    hasWorkbook: () =>
      univerRef.current?.univerAPI.getActiveWorkbook() != null && lazyWorkbookRef.current != null,
    context: () => getActiveSheetInfo(),
    // The MCP read is machine-facing: `value` is the model value, not the
    // rendered text a number format or a narrow column produced. The rendered
    // text rides along as `display` when the two differ, so a caller can still
    // see what the user sees (see modelCellValue).
    readCells: (addresses, sheetId) => {
      const cells = readCellsImpl(readContext(), addresses, sheetId)
      return Object.fromEntries(
        Object.entries(cells).map(([address, cell]) => {
          const value = modelCellValue(cell)
          return [
            address,
            {
              value,
              ...(cell.value !== value ? { display: cell.value } : {}),
              ...(cell.formula === undefined ? {} : { formula: cell.formula }),
            },
          ]
        }),
      )
    },
    sheets: () => getActiveSheetInfo().sheets.map((sheet) => ({ id: sheet.id, name: sheet.name })),
    // The user is watching this grid, so an edit to a sheet the view is not
    // showing would otherwise land invisibly. Switch the tab and bring the
    // first cell of the batch (or the sheet's top-left) into view — the same
    // jump the find bar performs on a hit.
    focusSheet: (sheetId, address) => {
      const runtime = univerRef.current
      if (!runtime) return
      const workbook = runtime.univerAPI.getActiveWorkbook()
      const worksheet = workbook?.getSheetBySheetId(sheetId)
      if (!workbook || !worksheet) return
      focusWorksheet(worksheet, () => {
        if (worksheet.getSheetId() !== workbook.getActiveSheet()?.getSheetId()) {
          workbook.setActiveSheet(worksheet)
        }
      })
      if (address === undefined) return
      try {
        const { row, column } = parseAddress(address)
        void ensureLazyRangeLoaded(
          runtime,
          lazyWorkbookRef,
          worksheet,
          { startRow: row, endRow: row, startColumn: column, endColumn: column },
          setMessage,
        )
        worksheet.getRange(row, column, 1, 1).activate()
      } catch {
        /* the address is malformed, or the workbook closed mid-jump */
      }
    },
    applyOps: async (ops, dryRun) => {
      const runtime = univerRef.current
      const state = lazyWorkbookRef.current
      const workbook = runtime?.univerAPI.getActiveWorkbook()
      if (!runtime || !state || !workbook) {
        return { ok: false, reason: t('appNoWorkbookOpen') }
      }
      // 排序不进 planFromOps：vendor 的 sort 展开把“区域里有公式”当致命错误整批
      // 拒掉。这里把排序交给 Univer 原生排序（公式随行重锚定、样式随行、undo 由
      // Univer 记账），见 range-sort.ts。
      if (dryRun) {
        const planOps = ops.filter((op) => !isSortRangeOp(op))
        const sortOps = ops.filter(isSortRangeOp)
        try {
          const plan = planOps.length > 0 ? planFromOps(planOps, workbook, 'mcp') : null
          return {
            ok: true,
            dryRun: true,
            structuralChanges: [
              ...(plan?.structuralChanges.map((change) => change.label) ?? []),
              ...sortOps.map((op) => sortRangeLabel(op)),
            ],
            formatChanges: plan?.formatChanges.map((change) => change.label) ?? [],
            cellChanges:
              plan?.cellChanges.slice(0, 100).map((change) => ({
                address: change.address,
                after: change.after.value,
              })) ?? [],
            cellChangeCount: plan?.cellChanges.length ?? 0,
            sheetRenames:
              plan?.sheetRenames.map((rename) => `${rename.before} -> ${rename.after}`) ?? [],
          }
        } catch (error: unknown) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
      }
      // 排序与非排序混在一批时按原顺序分组执行（相邻同类合并）。
      // 整批要么全成、要么全撤：applyChangePlan 在批中出错时只返回
      // partiallyApplied，之前的 op 还留在页面上（随后会被自动保存落盘），
      // 页面代理把错误回报给 agent 后磁盘却已经被改（现场缺陷：被拒的
      // set_note 批落下 3 条批注、被拒的 delete_rows 实际已生效）。
      const depthBefore = undoStackDepth(runtime)
      const rollbackToDepth = (): boolean => {
        let guard = 0
        for (;;) {
          const current = undoStackDepth(univerRef.current)
          if (current <= depthBefore) return true
          if (guard >= 256) return false
          guard += 1
          try {
            workbook.undo()
          } catch {
            return false
          }
          if (undoStackDepth(univerRef.current) >= current) return false
        }
      }
      type RollbackOutcome = ApplyOutcome & { rolledBack?: boolean }
      let outcome: RollbackOutcome = { ok: true }
      let ranGroups = 0
      for (const group of groupSortableOps(ops)) {
        if (group.sort) {
          // 程序化 sort_range 已由调用方确定范围与表头，不弹手工排序警告。
          sortPromptBypassRef.current = true
          try {
            outcome = await runRangeSorts(runtime, lazyWorkbookRef, workbook, group.ops, setMessage)
          } finally {
            sortPromptBypassRef.current = false
          }
        } else {
          outcome = await runUiOps(group.ops)
        }
        if (!outcome.ok) {
          const hadMutations =
            outcome.partiallyApplied === true ||
            ranGroups > 0 ||
            undoStackDepth(univerRef.current) > depthBefore
          if (!hadMutations) return outcome
          const rolledBack = outcome.undoDropped !== true && rollbackToDepth()
          if (rolledBack)
            return {
              ok: false,
              ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
              ...(outcome.notices === undefined ? {} : { notices: outcome.notices }),
              partiallyApplied: true,
              rolledBack: true,
            }
          return { ...outcome, partiallyApplied: true, rolledBack: false }
        }
        ranGroups += 1
      }
      // A formula's text lands synchronously but its result is computed
      // asynchronously, so an immediate read of the cells this batch targeted
      // would show null and an agent could read that as a failed edit. Report
      // the computed values with the result (see formula-values.ts).
      const targets = formulaTargetsFromOps(ops)
      if (targets.length === 0) return outcome
      const values = await awaitFormulaValues(targets, (addresses, sheetId) =>
        readCellsImpl(readContext(), [...addresses], sheetId),
      )
      // Remember which cells settled so the next save can write a real cached
      // <v> for them (the overlay skips the very cells a batch just wrote); the
      // value itself is read live at save time, see formula-values.ts.
      for (const cell of values) {
        rememberFormulaValue(cell.sheetId, cell.address, { formula: cell.formula ?? '' })
      }
      return { ...outcome, formulaValues: values }
    },
    saveTo: async (path, overwrite) => handleSave('save-as', true, { path, overwrite }),
  }
  useEffect(() => {
    const handlers = mcpSheetHandlersRef
    return installSheetsMcpBridge({
      hasWorkbook: () => handlers.current?.hasWorkbook() ?? false,
      context: () => handlers.current?.context(),
      readCells: (addresses: string[], sheetId?: string) =>
        handlers.current?.readCells(addresses, sheetId) ?? {},
      sheets: () => handlers.current?.sheets() ?? [],
      focusSheet: (sheetId: string, address?: string) =>
        handlers.current?.focusSheet(sheetId, address),
      applyOps: async (ops: unknown[], dryRun: boolean) =>
        (await handlers.current?.applyOps(ops as never, dryRun)) ?? {
          ok: false,
          reason: 'not ready',
        },
      saveTo: async (path, overwrite) =>
        (await handlers.current?.saveTo(path, overwrite)) ?? {
          ok: false,
          error: 'the spreadsheet is not ready',
        },
    })
  }, [])
  useEffect(() => {
    const handlers = mcpSheetHandlersRef
    window.__xlsxEditor = {
      hasWorkbook: () => handlers.current?.hasWorkbook() ?? false,
      context: () => handlers.current?.context(),
      readCells: (addresses: string[], sheetId?: string) =>
        handlers.current?.readCells(addresses, sheetId) ?? {},
      sheets: () => handlers.current?.sheets() ?? [],
      focusSheet: (sheetId: string, address?: string) =>
        handlers.current?.focusSheet(sheetId, address),
      findCells: (sheetId: string | undefined, maxResults: number, test: (text: string) => boolean) =>
        findWorkbookCells(readContext(), {
          query: '', regex: false, errorsOnly: false, lookIn: 'both', sheetId, maxResults,
        }, test),
      selectRange: async (sheetId: string, range: string) => {
        const bounds = parseRange(range)
        const rows = bounds.endRow - bounds.startRow + 1
        const columns = bounds.endColumn - bounds.startColumn + 1
        if (rows * columns > 10_000) return { ok: false, error: '定位区域超过 10,000 个单元格' }
        return selectWorkbookRange(readContext(), sheetId, bounds, setMessage)
      },
      applyOps: async (ops: unknown[], dryRun: boolean) =>
        (await handlers.current?.applyOps(ops as never, dryRun)) ?? {
          ok: false,
          reason: 'the spreadsheet is not ready',
        },
      save: () => handleSaveRef.current('save', true),
      // 页面内新鲜度令牌（I13）：docRev = 模型事务计数，structureEpoch = 结构修订号。
      // 它们不进 presenter.data，只供 agent 代理做 op 级校验。
      docRev: () => pageTokens().docRev,
      structureEpoch: () => pageTokens().structureEpoch,
      /// 严格策略的回滚：agent 批次已应用但落盘失败时撤销该撤销单元。
      undo: () => {
        const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
        if (!workbook) return false
        const before = undoStackDepth(univerRef.current)
        if (before === 0) return false
        try {
          workbook.undo()
        } catch {
          return false
        }
        return undoStackDepth(univerRef.current) < before
      },
      undoDepth: () => undoStackDepth(univerRef.current),
    }
    return () => {
      delete window.__xlsxEditor
    }
  }, [])
  /// Re-renders the floating visuals after a journal mutation (edits and
  /// their undo/redo closures share it).
  function refreshLazyVisuals(state: LazyWorkbookState): void {
    const runtime = univerRef.current
    if (!runtime || lazyWorkbookRef.current !== state) return
    setPendingEdits(journalSize(state.editJournal))
    setVisualEditTick((tick) => tick + 1)
    queueVisualInstall(
      runtime,
      lazyWorkbookRef,
      visualDisposablesRef,
      visualInstallTimerRef,
      chartEditRef,
      chartVectorRef,
      shapeEditRef,
    )
  }

  function refreshDemoVisuals(): void {
    if (lazyWorkbookRef.current) return
    setVisualEditTick((tick) => tick + 1)
    queueDemoVisualInstallForActiveSheet()
  }

  const chartSyncRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null
    dirty: Map<string, CellBounds>
    pending: Map<string, CellBounds>
  }>({ timer: null, dirty: new Map(), pending: new Map() })

  function queueChartDataSync(sheetId: string, bounds: CellBounds): void {
    queueChartDataSyncImpl(visualSyncContext(), sheetId, bounds)
  }

  chartEditRef.current = (editKey, edit) => applyChartEditImpl(visualSyncContext(), editKey, edit)
  chartVectorRef.current = (editKey, rangeText) =>
    readChartVectorImpl(visualSyncContext(), editKey, rangeText)
  shapeEditRef.current = (visualId, changes) =>
    applyShapeEditImpl(visualSyncContext(), visualId, changes)

  // Ribbon echo of the selected chart; a live lookup so deletion, file
  // switches, and pending type edits reflect without extra bookkeeping.
  const selectedChart = (() => {
    if (!selectedVisual || selectedVisual.kind !== 'chart') return null
    const state = lazyWorkbookRef.current
    const live: WorkbookVisualObject | undefined = state
      ? [...state.file.visuals, ...state.editJournal.visualAdds].find(
          (candidate) => candidate.id === selectedVisual.id,
        )
      : (adapterRef.current.findVisual(selectedVisual.id) ?? undefined)
    if (!live?.chart || (state && state.editJournal.visualEdits.get(live.id)?.remove)) return null
    const pending =
      state && live.chartPath ? state.editJournal.chartEdits.get(live.chartPath) : undefined
    const currentChart = pending ? applyChartStateEdit(live.chart, pending) : live.chart
    const convertible = convertibleType(live.chart)
    const currentType = pending?.chartType ?? convertible
    const isPie =
      currentType !== null
        ? currentType === 'pie' || currentType === 'doughnut'
        : live.chart.chartTypes.some((type) => type.includes('pie') || type.includes('doughnut'))
    return {
      title: pending?.title ?? live.chart.title,
      convertible,
      currentType,
      canEdit: !state || live.chartPath !== undefined || live.id.startsWith('added-'),
      isPie,
      hasAxes: currentType !== null && !isPie,
      // A pending conversion always lands on a labelable family.
      canLabel: pending?.chartType !== undefined || chartSupportsDataLabels(live.chart.chartTypes),
      seriesCount: currentChart.series.length,
      categoryCount: currentChart.series[0]?.categories.length ?? 0,
      series: currentChart.series,
      legend: pending?.legend ?? live.chart.legend,
      axisTitles: { ...live.chart.axisTitles, ...pending?.axisTitles },
      dataLabels: pending?.dataLabels ?? live.chart.dataLabels,
      grouping: pending?.grouping ?? live.chart.grouping,
    }
  })()

  // Shape Format echo: the selected shape's paint with pending edits applied.
  const selectedShape = ((): SelectedShapeRibbon | null => {
    if (!selectedVisual || selectedVisual.kind !== 'shape') return null
    const state = lazyWorkbookRef.current
    if (!state) return null
    const live = [...state.file.visuals, ...state.editJournal.visualAdds].find(
      (candidate) => candidate.id === selectedVisual.id,
    )
    if (!live || !(isEditableShape(live) || isEditableFileVisual(live))) return null
    const edit = state.editJournal.visualEdits.get(live.id)
    if (edit?.remove) return null
    return {
      fillColor: edit?.fillColor ?? live.fillColor,
      lineColor: edit?.lineColor ?? live.lineColor,
    }
  })()

  // Formula view is per sheet and persisted (sheetView/@showFormulas), so a
  // sheet can open showing formulas instead of values. The status bar says so;
  // without it the sheet reads as a broken one.
  const activeShowFormulas = (() => {
    const state = lazyWorkbookRef.current
    const sheetId =
      univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId() ?? null
    if (!sheetId || !state) return false
    return formulaViewSheets(state).has(sheetId)
  })()

  const activePageLayout = (() => {
    const worksheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
    const journalState = worksheet
      ? (lazyWorkbookRef.current?.editJournal.pageSetup.get(worksheet.getSheetId()) ?? {})
      : {}
    return {
      ...journalState,
      showGridlines:
        journalState.showGridlines ?? (worksheet ? !worksheet.hasHiddenGridLines() : true),
      showHeadings:
        journalState.showHeadings ??
        (worksheet
          ? worksheet.getSheet().getConfig().rowHeader.hidden !== BooleanNumber.TRUE
          : true),
      rightToLeft: journalState.rightToLeft ?? (worksheet ? sheetIsRightToLeft(worksheet) : false),
      pageBreakPreview: worksheet ? pageBreakPreviewSheets.has(worksheet.getSheetId()) : false,
    }
  })()

  // Chart panels resolve their chart live (pending edits applied), so every
  // control reflects the state the next save would write.
  const visualDialogTarget = (() => {
    if (!visualDialog) return null
    const state = lazyWorkbookRef.current
    return state
      ? liveVisual(state, visualDialog.visualId)
      : ((adapterRef.current.findVisual(visualDialog.visualId) as WorkbookVisualObject | null) ??
          null)
  })()
  const chartDialogTarget = (() => {
    if (!chartDialog) return null
    const state = lazyWorkbookRef.current
    const live: WorkbookVisualObject | undefined = state
      ? [...state.file.visuals, ...state.editJournal.visualAdds].find(
          (candidate) =>
            candidate.chartPath === chartDialog.editKey || candidate.id === chartDialog.editKey,
        )
      : (adapterRef.current.findVisual(chartDialog.editKey) ?? undefined)
    // A visual pending removal must not keep a live panel producing edits.
    if (!live?.chart || (state && state.editJournal.visualEdits.get(live.id)?.remove)) return null
    const pending =
      state && live.chartPath ? state.editJournal.chartEdits.get(live.chartPath) : undefined
    return {
      visualId: live.id,
      chart: applyChartStateEdit(live.chart, pending),
      supported: chartSupportsSeriesReplace(live.chart.chartTypes),
    }
  })()

  // genoffice CLI (`open --range`, `selection`): the shell evaluates this hook
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__genofficeControl = (req: ControlRequest) =>
      handleSheetsControl(
        req,
        univerRef.current?.univerAPI.getActiveWorkbook(),
        lazyWorkbookRef.current !== null,
      )
  })

  return (
    <>
      <ToastHost />
      {sortUndo && (
        <div className="xlsx-sort-undo-notice" role="status" aria-live="polite">
          <span>{t('appSortInPlaceDone')}</span>
          <button type="button" onClick={() => runSortUndoRef.current()}>
            {t('appSortUndo')}
          </button>
          <button
            type="button"
            className="xlsx-sort-undo-close"
            aria-label={t('appClose')}
            onClick={() => setSortUndo(null)}
          >
            ×
          </button>
        </div>
      )}
      {recoveryPrompt && (
        <RecoveryDialog
          prompt={recoveryPrompt}
          onChoose={(restore) => {
            setRecoveryPrompt(null)
            window.desktopApi?.replyRecoveryPrompt?.(restore)
          }}
        />
      )}
      {sortRangePrompt && (
        <div className="dialog-backdrop" onClick={() => setSortRangePrompt(null)}>
          <div
            className="format-cells-dialog sort-dialog"
            role="dialog"
            aria-label={t(
              sortRangePrompt.adjacent ? 'appSortWarningTitle' : 'appSortOptionsTitle',
            )}
            onClick={(event) => event.stopPropagation()}
          >
            <header>
              {t(sortRangePrompt.adjacent ? 'appSortWarningTitle' : 'appSortOptionsTitle')}
            </header>
            <div className="dialog-body">
              {sortRangePrompt.adjacent && (
                <p className="dialog-note">{t('appSortAdjacentWarning')}</p>
              )}
              {sortRangePrompt.adjacent && (
                <div
                  className="sort-range-choice"
                  style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '10px' }}
                >
                  <div className="sort-choice-label">{t('appSortRangeChoiceTitle')}</div>
                  <label className="sort-header-check">
                    <input
                      type="radio"
                      name="sort-range-prompt-mode"
                      checked={sortRangePrompt.expand}
                      onChange={() =>
                        setSortRangePrompt((previous) =>
                          previous ? { ...previous, expand: true } : previous,
                        )
                      }
                    />
                    {t('appSortExpandSelection')}
                  </label>
                  <label className="sort-header-check">
                    <input
                      type="radio"
                      name="sort-range-prompt-mode"
                      checked={!sortRangePrompt.expand}
                      disabled={sortRangePrompt.isCsvStreaming}
                      onChange={() =>
                        setSortRangePrompt((previous) =>
                          previous ? { ...previous, expand: false } : previous,
                        )
                      }
                    />
                    {t('appSortCurrentSelection')}
                  </label>
                  {sortRangePrompt.isCsvStreaming && (
                    <p className="dialog-note">{t('appSortCsvWholeRowNote')}</p>
                  )}
                </div>
              )}
              <label className="sort-header-check">
                <input
                  type="checkbox"
                  checked={sortRangePrompt.hasHeader}
                  onChange={(event) =>
                    setSortRangePrompt((previous) =>
                      previous ? { ...previous, hasHeader: event.target.checked } : previous,
                    )
                  }
                />
                {t('appMyDataHasHeaders')}
              </label>
            </div>
            <footer className="dialog-actions">
              <button onClick={() => setSortRangePrompt(null)}>{t('appCancel')}</button>
              <button className="primary" onClick={confirmSortRangePrompt}>
                {t('appSort')}
              </button>
            </footer>
          </div>
        </div>
      )}
      {sortDiscardPrompt && (
        <div className="dialog-backdrop">
          <div
            className="format-cells-dialog recovery-dialog"
            role="dialog"
            aria-label={t('appSortUnsavedTitle')}
          >
            <section className="dialog-body">
              <div className="recovery-heading">
                <h2>{t('appSortUnsavedTitle')}</h2>
              </div>
              <p className="recovery-body">{t('appSortUnsavedBody')}</p>
            </section>
            <div className="dialog-actions">
              <button className="secondary" onClick={() => setSortDiscardPrompt(null)}>
                {t('appDialogCancel')}
              </button>
              <button
                className="primary-action"
                onClick={() => {
                  const request = sortDiscardPrompt
                  setSortDiscardPrompt(null)
                  if (request) runCsvSortRef.current(request, { discardEdits: true })
                }}
              >
                {t('appSortDiscardAndRun')}
              </button>
            </div>
          </div>
        </div>
      )}
      {fullLoadPrompt && (
        <div className="dialog-backdrop">
          <div
            className="format-cells-dialog recovery-dialog"
            role="dialog"
            aria-label={t('appFullLoadFilterTitle')}
          >
            <section className="dialog-body">
              <div className="recovery-heading">
                <h2>{t('appFullLoadFilterTitle')}</h2>
              </div>
              <p className="recovery-body">
                {t(fullLoadPrompt === 'ask' ? 'appFullLoadFilterBody' : 'appFullLoadTooLarge')}
              </p>
            </section>
            <div className="dialog-actions">
              <button className="secondary" onClick={() => setFullLoadPrompt(null)}>
                {t('appDialogCancel')}
              </button>
              {fullLoadPrompt === 'ask' && (
                <button
                  className="primary-action"
                  autoFocus
                  onClick={() => {
                    setFullLoadPrompt(null)
                    const runtime = univerRef.current
                    if (!runtime) return
                    setMessage(t('appFullLoadRunning'))
                    // Joins a load that is already running (e.g. from Print).
                    void startFullLoad(runtime, lazyWorkbookRef, setMessage)
                  }}
                >
                  {t('appFullLoadStart')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {visualDialog && visualDialogTarget && (
        <VisualDialog
          kind={visualDialog.kind}
          visual={visualDialogTarget}
          frame={
            lazyWorkbookRef.current
              ? visualFrameInfo(lazyWorkbookRef.current, visualDialogTarget.id)
              : null
          }
          onApply={(changes) => {
            const state = lazyWorkbookRef.current
            const runtime = univerRef.current
            if (visualDialog.kind === 'size') {
              const { size, editAs } = changes as SizeDialogResult
              const edit =
                size && state && runtime
                  ? frameChangeEdit(state, runtime, visualDialogTarget, size)
                  : null
              if (!edit && !editAs) return
              shapeEditRef.current(visualDialogTarget.id, {
                ...edit,
                ...(editAs ? { editAs } : {}),
              })
              return
            }
            shapeEditRef.current(visualDialogTarget.id, changes as ShapeEditChanges)
          }}
          onClose={() => setVisualDialog(null)}
        />
      )}
      {viewImage && (
        <ImageViewer
          src={viewImage}
          lang={getLang()}
          labels={{
            zoomIn: t('appZoomIn'),
            zoomOut: t('appZoomOut'),
            actualSize: t('appImgActualSize'),
            fitToWindow: t('appImgFitWindow'),
            save: t('appImgSaveAs'),
            close: t('appImgClose'),
          }}
          onClose={() => setViewImage(null)}
        />
      )}
      {chartDialog && chartDialogTarget && chartDialog.kind === 'format' && (
        <ChartFormatPane
          chart={chartDialogTarget.chart}
          element={
            chartElement?.visualId === chartDialogTarget.visualId ? chartElement.element : null
          }
          onEdit={(edit) => chartEditRef.current(chartDialog.editKey, edit)}
          onClose={() => setChartDialog(null)}
        />
      )}
      {spellDialogOpen && (
        <SpellingDialog
          onClose={() => setSpellDialogOpen(false)}
          getWorkbook={() => univerRef.current?.univerAPI.getActiveWorkbook() ?? null}
          isWithheld={(sheetId, row, column) =>
            (redactionIndexRef.current ?? NO_REDACTIONS).labelAt(sheetId, row, column) !== null
          }
          onJumpTo={(sheetId, row, column) => {
            void selectWorkbookRange(
              readContext(),
              sheetId,
              { startRow: row, endRow: row, startColumn: column, endColumn: column },
              setMessage,
            )
          }}
          lazyNote={
            lazyWorkbookRef.current && !lazyWorkbookRef.current.flags.preloadComplete
              ? t('appLoadedRegionOnly')
              : ''
          }
          sessionIgnoredRef={spellSessionIgnoredRef}
          setMessage={setMessage}
        />
      )}
      {chartDialog && chartDialogTarget && chartDialog.kind === 'select-data' && (
        <SelectDataDialog
          chart={chartDialogTarget.chart}
          supported={chartDialogTarget.supported}
          readVector={(range) => chartVectorRef.current(chartDialog.editKey, range)}
          onApply={(edit) => chartEditRef.current(chartDialog.editKey, edit)}
          onClose={() => setChartDialog(null)}
        />
      )}
      <ExcelShell
        openingWorkbook={openingWorkbook}
        queryConnections={queryConnections}
        showFormulas={activeShowFormulas}
        spellcheckOn={spellcheckOn}
        csvSession={lazyWorkbookRef.current?.file.csvPath !== undefined}
        onSortCsvCopy={
          lazyWorkbookRef.current?.file.csvPath !== undefined
            ? (request) => {
                const api = window.desktopApi as unknown as {
                  sortCsvCopy?: (
                    req: typeof request,
                  ) => Promise<{ canceled?: boolean } | null>
                }
                if (typeof api.sortCsvCopy !== 'function') {
                  setMessage(`${t('appSortCopySave')}：当前宿主不支持`)
                  return
                }
                void api
                  .sortCsvCopy(request)
                  .then((result) => {
                    if (result && result.canceled !== true) setMessage(t('appSortCopySave'))
                  })
                  .catch((error: unknown) => {
                    setMessage(error instanceof Error ? error.message : String(error))
                  })
              }
            : undefined
        }
        pageLayout={activePageLayout}
        printHost={printHost}
        onClosePrint={() => setPrintHost(null)}
        calcManual={calcManual}
        onGoalSeek={(setCell, toValue, byCell) => {
          const runtime = univerRef.current
          if (!runtime) return Promise.reject(new Error(t('appWorkbookNotReady')))
          return solveGoalSeek(runtime, { setCell, toValue, byCell })
        }}
        onDataTable={(input) => {
          const runtime = univerRef.current
          if (!runtime) return Promise.reject(new Error(t('appWorkbookNotReady')))
          return applyDataTable(runtime, input)
        }}
        onGetDataTableRange={() => {
          // Excel's flow starts from the selected table region; a single-cell
          // selection cannot be a data table, so the field starts empty.
          const range = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveRange()
          return range && range.getHeight() > 1 && range.getWidth() > 1 ? range.getA1Notation() : ''
        }}
        onFillSeries={(options) => {
          const runtime = univerRef.current
          return runtime ? applyFillSeries(runtime, options, t) : t('appWorkbookNotReady')
        }}
        onGetFillSeriesContext={() =>
          fillSeriesContext(univerRef.current, lazyWorkbookRef.current?.file.date1904 === true)
        }
        selectionFormat={selectionFormat}
        formatPainterActive={formatPainterActive}
        cellMode={cellMode}
        statusMessage={
          openingWorkbook
            ? t('appOpeningWorkbook')
            : progressivePreview
              ? t(progressivePreview)
              : message
        }
        emptyCsvNotice={emptyCsvNotice}
        onOpenWorkbook={() => void handleInspectWorkbook()}
        onDismissEmptyCsvNotice={() => setEmptyCsvNotice(false)}
        onUndo={handleUndo}
        canUndo={univerHist.canUndo || (!lazyWorkbookRef.current && adapterRef.current.canUndo)}
        canRedo={univerHist.canRedo}
        onCommand={handleRibbonCommand}
        onIsCellEditing={isCellEditing}
        zoomPercent={zoomPercent}
        statusBarFuncs={statusBarFuncs}
        onToggleStatusBarFunc={toggleStatusBarStat}
        canSave={pendingEdits > 0 || workbookFile?.unsavedNew === true}
        onSave={() => void handleSave('save')}
        canSaveAs={workbookFile !== null}
        onSaveAs={() => void handleSave('save-as')}
        onRedo={handleRedo}
        autoSave={autoSave}
        onAutoSaveChange={setAutoSave}
        selectedChart={selectedChart}
        selectedShape={selectedShape}
        selectedVisualKind={
          selectedVisual?.kind === 'image' || selectedVisual?.kind === 'shape'
            ? selectedVisual.kind
            : null
        }
        selectedTable={selectedTable}
        outlineSummary={outlineSummarySettings(
          lazyWorkbookRef.current,
          univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId(),
        )}
        tableCreatedSeq={tableCreatedSeq}
        onGetCreateTableRange={() => createTableDefaultRange(tableDesignContext())}
        onGetSortColumns={sortDialogModel}
        onGetSheetProtection={sheetProtectionEcho}
        onProtectSheet={protectActiveSheet}
        onUnprotectSheet={unprotectActiveSheet}
        sheetTabActions={sheetTabActions}
        onGetWorkbookProtection={workbookProtectionEcho}
        formulaBarVisible={formulaBarVisible}
        crossHighlightVisible={crossHighlightVisible}
        splitActive={splitActive}
        pageLayoutView={pageLayoutView}
        showRuler={showRuler}
        pageLayoutResult={pageLayoutResult}
        pageLayoutActiveCell={pageLayoutActiveCell}
        onGetGridCanvas={gridCanvas}
        onPageLayoutSelectCell={(row, column) => selectPageLayoutCell(row, column, false)}
        onPageLayoutOpenCell={(row, column) => selectPageLayoutCell(row, column, true)}
        onGetProtectedRanges={protectedRangesSnapshot}
        onApplyProtectedRanges={applyProtectedRanges}
        onGetDefinedNames={definedNameRows}
        onDefinedNameAction={handleDefinedNameAction}
        onGetPivotFields={(sourceRange) => pivotFieldOptionsImpl(pivotContext(), sourceRange)}
        onGetSourceRange={() => getSourceRangeImpl(pivotContext())}
        onCreatePivot={(request) => handleCreatePivotImpl(pivotContext(), request)}
        onGetPivotEditSeed={() => pivotEditInitialImpl(pivotContext())}
        onEditPivot={(config) => handleEditPivotApplyImpl(pivotContext(), config)}
        onGetPivotFieldMembers={(fieldIndex) => pivotFieldMembersImpl(pivotContext(), fieldIndex)}
        pivotSelectionKey={pivotSelectionKey}
        onRefreshPivot={() => handleRefreshPivotImpl(pivotContext())}
        onIsSelectionInPivot={() => isSelectionInPivotImpl(pivotContext())}
        onGetActiveCell={() => activeCellLabelImpl(dataToolsContext())}
        onGetAnchorValue={anchorCellValue}
        activeCellA1={activeCellA1}
        onGoToReference={(ref) => goToReferenceImpl(dataToolsContext(), ref)}
        onListDefinedNames={() => listDefinedNamesImpl(dataToolsContext())}
        onReadWorkbookQueries={() =>
          workbookFile
            ? window.desktopApi.readWorkbookQueries({ sessionId: workbookFile.sessionId })
            : Promise.resolve([])
        }
        onReadPasteSpecialSource={readPasteSpecialSourceFromRuntime}
        onPasteSpecial={handlePasteSpecial}
        functionArguments={functionArgumentsHost}
        onListFunctions={() => {
          const runtime = univerRef.current
          return runtime ? readLiveFunctionInfos(runtime) : []
        }}
        onCreateSubtotal={(config) => handleCreateSubtotalImpl(dataToolsContext(), config)}
        onCreateConsolidate={(config) => handleCreateConsolidateImpl(dataToolsContext(), config)}
        onGetConsolidateDefault={() => consolidateDefaultReferenceImpl(dataToolsContext())}
        onApplyHeaderFooter={(result) => handleApplyHeaderFooterImpl(pageLayoutContext(), result)}
      />
      {(openingWorkbook || csvSorting) && (
        <div className="workbook-opening-screen" role="status" aria-live="polite">
          <div className="xlsx-open-card">
            <div className="xlsx-open-title">
              {csvSorting
                ? t(
                    openingProgress.stage === 'appSortUndoing'
                      ? 'appSortUndoing'
                      : 'appSortInPlaceRunning',
                  )
                : t('appOpeningWorkbook')}
            </div>
            <div
              className="xlsx-open-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={openingProgress.percent}
            >
              <div
                className="xlsx-open-fill"
                style={{ width: `${openingProgress.percent}%` }}
              />
            </div>
            <div className="xlsx-open-row">
              <span>{openingProgress.percent}%</span>
              <span className="xlsx-open-detail">{t(openingProgress.stage)}</span>
            </div>
            <div className="xlsx-open-elapsed">
              {t('appOpeningElapsed', { seconds: openingElapsedSec.toFixed(1) })}
            </div>
          </div>
        </div>
      )}
      {redactDialog && (
        <RedactDialog
          seed={redactDialog.seed}
          rangeLabel={redactDialog.rangeLabel}
          onSubmit={onRedactConfirm}
          onCancel={() => setRedactDialog(null)}
        />
      )}
      <ThreadedCommentsPane getRuntime={getRuntime} />
      <NotePicturesPane
        file={workbookFile}
        pending={pendingNotePictures()}
        onRemove={(sheetId, row, column) =>
          handleRemoveNotePicture(ribbonContext(), sheetId, row, column)
        }
        getRuntime={getRuntime}
      />
      <NotePictureHoverCard
        card={notePopupCard}
        sessionId={workbookFile?.sessionId}
        onRemove={(sheetId, row, column) => {
          handleRemoveNotePicture(ribbonContext(), sheetId, row, column)
          setNotePopupCard(null)
        }}
      />
      <ThreadHoverCard hover={threadHover} />
      {findReplaceService && (
        <FindReplacePanel
          service={findReplaceService}
          getWorkbook={() =>
            univerRef.current?.univer
              .__getInjector()
              .get(IUniverInstanceService)
              .getCurrentUnitOfType<Workbook>(UniverInstanceType.UNIVER_SHEET) ?? null
          }
          onJumpTo={(sheetId, bounds) =>
            void selectWorkbookRange(readContext(), sheetId, bounds, setMessage)
          }
          onClose={() =>
            univerRef.current?.univer.__getInjector().get(FindReplaceController).closePanel()
          }
          registerContainer={(element) => {
            const disposable = univerRef.current?.univer
              .__getInjector()
              .get(ILayoutService)
              .registerContainerElement(element)
            return () => disposable?.dispose()
          }}
        />
      )}
      {cellsDialog !== null && univerRef.current && (
        <InsertDeleteCellsDialog
          mode={cellsDialog}
          onApply={(choice) => {
            const runtime = univerRef.current
            if (runtime) runCellsChoice(runtime, cellsDialog, choice)
          }}
          onClose={() => setCellsDialog(null)}
        />
      )}
      {advancedFilterColumns !== null && (
        <AdvancedFilterDialog
          columns={advancedFilterColumns}
          onApply={(criteria) => handleApplyAdvancedFilterImpl(dataToolsContext(), criteria)}
          onClose={() => setAdvancedFilterColumns(null)}
        />
      )}
      {symbolDialogOpen && (
        <SymbolDialog
          onInsert={(char) => handleInsertSymbolImpl(dataToolsContext(), char)}
          onClose={() => setSymbolDialogOpen(false)}
        />
      )}
      {screenshotDialogOpen && (
        <ScreenshotDialog
          onInsert={(dataUrl, width, height) =>
            handleInsertScreenshot(visualContext(), dataUrl, width, height)
          }
          onClose={() => setScreenshotDialogOpen(false)}
        />
      )}
      {iconsDialogOpen && (
        <IconsDialog
          onInsert={(dataUrl, size, name) =>
            handleInsertIconImpl(visualContext(), dataUrl, size, name)
          }
          onClose={() => setIconsDialogOpen(false)}
        />
      )}
      {equationDialogOpen && (
        <EquationDialog
          onInsert={(dataUrl, width, height) =>
            handleInsertEquationImpl(visualContext(), dataUrl, width, height)
          }
          onClose={() => setEquationDialogOpen(false)}
        />
      )}
      {recommendedCharts !== null && (
        <RecommendedChartsDialog
          recommendations={recommendedCharts}
          onPick={(kind) => void handleInsertChartImpl(visualContext(), kind)}
          onClose={() => setRecommendedCharts(null)}
        />
      )}
      {slicerPicker !== null && (
        <SlicerFieldPicker
          fields={slicerPicker.fields}
          onPick={(field) => handleCreateSlicerImpl(pivotContext(), field)}
          onClose={() => setSlicerPicker(null)}
        />
      )}
      <SlicerPanels
        slicers={slicers}
        onToggle={(slicerId, member) => handleSlicerToggleImpl(pivotContext(), slicerId, member)}
        onSelectAll={(slicerId) => handleSlicerSelectAllImpl(pivotContext(), slicerId)}
        onRemove={(slicerId) => handleRemoveSlicerImpl(pivotContext(), slicerId)}
      />
      {timelinePicker !== null && (
        <TimelineFieldPicker
          fields={timelinePicker.fields}
          onPick={(field) => handleCreateTimelineImpl(pivotContext(), field)}
          onClose={() => setTimelinePicker(null)}
        />
      )}
      <TimelinePanels
        timelines={timelines}
        onRange={(timelineId, start, end) =>
          handleTimelineRangeImpl(pivotContext(), timelineId, { start, end })
        }
        onClear={(timelineId) => handleTimelineRangeImpl(pivotContext(), timelineId, null)}
        onRemove={(timelineId) => handleRemoveTimelineImpl(pivotContext(), timelineId)}
      />
      {watchOpen && (
        <WatchWindowPanel
          watches={watchCells}
          onResolve={resolveWatch}
          onAddSelection={addWatchSelection}
          onRemove={(key) => setWatchCells(watchCells.filter((cell) => watchKey(cell) !== key))}
          onClose={() => setWatchOpen(false)}
        />
      )}
      {linksOpen && (
        <ExternalLinksPanel
          links={linkStatuses}
          busy={linksBusy}
          notice={linksNotice}
          // 更新值 / 定位源 / 改源需要“读另一个文件”或宿主 shell：先不提供。
          canUpdate={false}
          canReveal={false}
          canChangeSource={false}
          onUpdate={() => undefined}
          onReveal={() => undefined}
          onChangeSource={() => undefined}
          onBreak={(index) => {
            void (async () => {
              const file = lazyWorkbookRef.current?.file
              const sessionId = file && !file.needsSaveAs ? file.sessionId : null
              if (sessionId === null || linksBusy) return
              setLinksBusy(true)
              try {
                await breakExternalLinkFlow({
                  index,
                  readUsage: () => window.desktopApi.readExternalLinkUsage({ sessionId }),
                  journal: async (cells) => {
                    const runtime = univerRef.current
                    if (!runtime) return async () => {}
                    const restore = (await journalExternalLinkLiterals(runtime, cells)).restore
                    const stateAtJournal = lazyWorkbookRef.current
                    return async () => {
                      // 二阶段保存可能先落了第一阶段（带着断开）再失败：文件已经有
                      // 断开，把公式搬回网格就与文件矛盾了。
                      if (lazyWorkbookRef.current !== stateAtJournal) return
                      await restore()
                    }
                  },
                  queue: (ops) => {
                    pendingExternalLinkOpsRef.current = ops
                  },
                  clear: () => {
                    pendingExternalLinkOpsRef.current = null
                  },
                  save: () => handleSaveRef.current('save'),
                })
              } finally {
                setLinksBusy(false)
                refreshLinkStatuses()
              }
            })()
          }}
          onClose={() => setLinksOpen(false)}
        />
      )}
    </>
  )

  /** the active sheet laid out as printed pages, for View ▸ Page Layout */
  async function buildPageLayout(): Promise<PageLayoutResult> {
    const host = await openPrintPreviewHost(pageLayoutContext())
    if (!host) return { ok: false, message: t('appPageLayoutUnavailable') }
    try {
      const job = await host.buildJob('active', {})
      const document = job.documents[0]
      if (!document) return { ok: false, message: t('appPrintNothing') }
      return {
        ok: true,
        build: {
          html: assemblePrintHtml(job.documents).html,
          pages: document.pages.map((record) => record.page),
          paper: document.paper,
          margins: document.margins,
        },
      }
    } catch (error) {
      if (!(error instanceof PrintError)) console.error('Page Layout failed', error)
      return {
        ok: false,
        message: error instanceof PrintError ? error.message : t('appPageLayoutUnavailable'),
      }
    }
  }

  /** the grid canvas Page Layout covers (the formula bar and sheet tabs stay usable) */
  function gridCanvas(): HTMLElement | null {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!runtime || !workbook) return null
    try {
      return (
        runtime.univer
          .__getInjector()
          .get(PageLayoutRenderManager)
          .getRenderById(workbook.getId())
          ?.engine.getCanvasElement() ?? null
      )
    } catch {
      return null
    }
  }

  /** a Page Layout click: select the cell; a double-click edits it back in Normal view */
  function selectPageLayoutCell(row: number, column: number, open: boolean): void {
    const sheet = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
    if (!sheet) return
    try {
      sheet.getRange(row, column, 1, 1).activate()
      setPageLayoutActiveCell({ row, column })
      if (open) setPageLayoutView(false)
    } catch (error) {
      console.error('Page Layout cell selection failed', error)
    }
  }

  function definedNameRows(): {
    names: DefinedNameRow[]
    sheets: { id: string; name: string }[]
    activeSheetId: string | null
  } {
    const workbook = univerRef.current?.univerAPI.getActiveWorkbook()
    const activeSheetId = workbook?.getActiveSheet()?.getSheetId() ?? null
    const sheets =
      workbook?.getSheets().map((sheet) => ({
        id: sheet.getSheetId(),
        name: sheet.getSheetName(),
      })) ?? []
    const sheetNames = new Map(sheets.map((sheet) => [sheet.id, sheet.name]))
    const names = univerDefinedNames(univerRef.current).map((defined) => {
      const localSheetId = defined.getLocalSheetId()
      const scoped = localSheetId !== undefined && localSheetId !== 'AllDefaultWorkbook'
      return {
        name: defined.getName(),
        ref: defined.getFormulaOrRefString(),
        scopeSheetId: scoped ? localSheetId : null,
        scopeLabel: scoped ? (sheetNames.get(localSheetId) ?? localSheetId) : t('appScopeWorkbook'),
      }
    })
    return { names, sheets, activeSheetId }
  }

  function handleDefinedNameAction(action: DefinedNameAction): string | null {
    const runtime = univerRef.current
    const workbook = runtime?.univerAPI.getActiveWorkbook()
    if (!workbook || !lazyWorkbookRef.current) {
      return t('appNamesNeedFile')
    }
    try {
      if (action.kind === 'add') {
        const wb = workbook as unknown as {
          newDefinedNameBuilder(): {
            load(param: Record<string, unknown>): { build(): unknown }
          }
          insertDefinedNameBuilder(param: unknown): void
        }
        wb.insertDefinedNameBuilder(
          wb
            .newDefinedNameBuilder()
            .load({
              name: action.name,
              formulaOrRefString: action.ref.replace(/^=/, ''),
              localSheetId: action.sheetId ?? 'AllDefaultWorkbook',
            })
            .build(),
        )
      } else {
        const target = univerDefinedNames(runtime).find((defined) => {
          const localSheetId = defined.getLocalSheetId()
          const scoped = localSheetId !== undefined && localSheetId !== 'AllDefaultWorkbook'
          const scopeSheetId = scoped ? localSheetId : null
          const originalName = action.kind === 'update' ? action.originalName : action.name
          return defined.getName() === originalName && scopeSheetId === action.scopeSheetId
        })
        if (!target) return t('appNameGone')
        if (action.kind === 'remove') {
          target.delete()
        } else {
          if (action.name !== action.originalName) target.setName(action.name)
          target.setRef(action.ref.replace(/^=/, ''))
        }
      }
    } catch (error: unknown) {
      return error instanceof Error ? error.message : t('appNameApplyFailed')
    }
    setMessage(t('appNamesUpdated'))
    return null
  }

  /// Effective protection of the active sheet: journal override, else file
  /// state; null while unknown (still indexing) or in the demo workbook.
  function sheetProtectionEcho(): { protected: boolean; hasPassword: boolean } | null {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return null
    const info = effectiveSheetProtection(state, sheetId)
    return info ? { protected: info.protected, hasPassword: info.hasPassword } : null
  }

  async function protectActiveSheet(request: {
    password: string | null
    allow: SheetProtectionAllow
  }): Promise<string | null> {
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!sheetId) return t('appProtectionNeedsFile')
    const outcome = await runUiOps(
      [
        {
          op: 'protect_sheet',
          sheetId,
          protected: true,
          allow: request.allow,
          ...(request.password ? { password: request.password } : {}),
        },
      ],
      t('appProtectionWillWrite'),
    )
    return outcome.ok ? null : (outcome.reason ?? t('appApplyTxFailed'))
  }

  async function unprotectActiveSheet(password: string): Promise<string | null> {
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!sheetId) return t('appProtectionNeedsFile')
    const outcome = await runUiOps(
      [{ op: 'protect_sheet', sheetId, protected: false, password }],
      t('appProtectionWillRemove'),
    )
    return outcome.ok ? null : (outcome.reason ?? t('appApplyTxFailed'))
  }

  function workbookProtectionEcho(): boolean | null {
    const state = lazyWorkbookRef.current
    if (!state) return null
    return workbookStructureLocked(state)
  }

  /// The active sheet's allow-edit ranges, or an error the dialog surfaces.
  function protectedRangesSnapshot(): {
    ranges: readonly {
      name: string
      sqref: string
      hasPassword: boolean
      password?: SheetPasswordHash
    }[]
    error: string | null
  } {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return { ranges: [], error: t('appProtectionNeedsFile') }
    const file = state.sheetProtectedRanges.get(sheetId)
    if (!file && !state.editJournal.sheets.added.has(sheetId)) {
      return { ranges: [], error: t('appProtectionNeedsIndexed') }
    }
    return { ranges: file ?? [], error: null }
  }

  async function applyProtectedRanges(ranges: readonly AllowEditRange[]): Promise<string | null> {
    const state = lazyWorkbookRef.current
    const sheetId = univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheetId()
    if (!state || !sheetId) return t('appProtectionNeedsFile')
    const snapshot = protectedRangesSnapshot()
    if (snapshot.error !== null) return snapshot.error
    // A rewrite cannot preserve password hashes it does not know; fail closed.
    // A hash this session computed travels in the request and survives.
    if (snapshot.ranges.some((range) => range.hasPassword && range.password === undefined)) {
      return t('appRangesPasswordBlocked')
    }
    const kept = new Map(snapshot.ranges.map((range) => [range.name, range]))
    const hashed = await Promise.all(
      ranges.map(async (range) => {
        if (range.password) {
          return {
            name: range.name,
            sqref: range.sqref,
            hasPassword: true,
            password: await hashSheetPassword(range.password),
          }
        }
        const prior = kept.get(range.name)
        if (prior?.password !== undefined) {
          return {
            name: range.name,
            sqref: range.sqref,
            hasPassword: true,
            password: prior.password,
          }
        }
        return { name: range.name, sqref: range.sqref, hasPassword: false }
      }),
    )
    state.sheetProtectedRanges.set(sheetId, hashed)
    recordProtectedRangesChange(state.editJournal, sheetId)
    setPendingEdits(journalSize(state.editJournal))
    setMessage(t('appRangesRecorded', { count: ranges.length }))
    return null
  }
}
