import { scriptFontHtml } from './editor/script-fonts'
import {
  carryDocSeen,
  type AiCommentsAccess,
  type AiDocAccess,
  type AiDocExtras,
  type AiHeaderFooterAccess,
} from './ai/tools'
import { DOC_CSS_COMMITTED_EVENT } from './editor/cjk-punct-shrink'
import { justifyShrinkPluginKey } from './editor/justify-shrink'
import { headingCollapseKey } from './editor/heading-collapse'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, SetStateAction } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import { handleDocsControl, type ControlRequest } from './control'
import {
  DOMParser as PmDOMParser,
  Fragment,
  type Mark as PmMark,
  type Node as PmNode,
  Slice as PmSlice,
} from '@tiptap/pm/model'
import { NodeSelection, TextSelection, type Command, type Transaction } from '@tiptap/pm/state'
import {
  Dropdown,
  ImageViewer,
  createZoomWheelClassifier,
  useAutoSavePref,
} from '@genoffice/ui'
import { wordRangeAtCaret } from './editor/comments'
import { isCommandLetter } from './command-letter'
import {
  DEFAULT_REVISION_FILTER,
  revisionAuthorCss as revisionAuthorCssFor,
  type RevisionFilter,
} from './editor/revision-filters'
import { setFieldInstr, toggleAllFieldCodes, type FieldRange } from './editor/field-codes'
import { linkTarget } from './editor/link-actions'
import { FieldDialog } from './components/FieldDialog'
import { markdownPasteHtml } from './editor/markdown-paste'
import { pasteTextSlice, singleCellPasteText } from './editor/paste-text'
import {
  imageFilesFromDataTransfer,
  insertImageFilesAtCoords,
  isImageFileDrag,
} from './editor/image-drop'
import {
  caretFontSlots,
  fillMissingRunFonts,
  isForeignPasteHtml,
  pushDownWebInlineStyles,
} from './editor/paste-web-html'
import {
  beginForeignPaste,
  caretParaFormat,
  caretStyleMark,
  consumeForeignPaste,
  defaultPasteMode,
  lastForeignPasteMode,
  mergeFormattingFragment,
  stashPastePayload,
  takeTextReroute,
} from './editor/paste-options'
import { PasteOptionsChip } from './components/PasteOptionsChip'
import {
  BLANK_BULLET_NUM_ID,
  BLANK_ORDERED_NUM_ID,
  DEFAULT_SECTION,
  applyPageNumType,
  customLevelFromNumberingLevel,
  applySectionSettings,
  applySectionStartType,
  applyTitlePg,
  verifyProtectionPassword,
  type Block,
  type CommentInfo,
  type CustomNumberingLevel,
  type NumberingDef,
  type DocProtection,
  type WriteProtection,
  nextNoteId,
  PAGE_MARK,
  type HeaderFooter,
  type HfImage,
  type NoteInfo,
  type ParsedDocFull,
  type PropertyChanges,
  type SectionInfo,
  type SectionSettings,
  pendingHeadingLevel,
  pictureWatermarkPreviewImage,
  previewFontSettings,
  readDocxStylesXml,
  styleSetUpserts,
  customStyleSetUpserts,
  styleRestoreUpserts,
  styleSetXmlOf,
  STYLE_SET_IDS,
  themedDocxBytes,
  type ThemeEdit,
  readSections,
  type StyleInfo,
  type StyleSetId,
  type StyleUpsert,
  type DefaultFonts,
  type ThemeColors,
  type ThemeFonts,
  type PictureWatermarkSpec,
  type WatermarkSpec,
} from '@genoffice/docx-engine'
import { DEFAULT_MATH_PR, type MathPr } from '@genoffice/docx-engine'
import { citationText, type BibliographySource } from './bibliography'
import type { AiSettings, MenuCommand, OpenDocxResult } from '../shared/ipc'
import { AI_PROVIDERS } from '../shared/ipc'
import { ZoteroDocumentController } from './zotero/controller'
import { pickAndInsertFile, type InsertFileNotes } from './editor/insert-file'
import { insertLinkedFileBody } from './link-fields'
import { InsertFileRangeDialog } from './components/InsertFileRangeDialog'
const AI_REVISION_AUTHOR = 'AI Assistant'
import {
  patchPendingSectPr,
  pendingSectionAt,
  sectionIndexAtBlock,
} from './ai/pending-sections'
import {
  applyResolvedPageSetup,
  describeSection,
  type AiPageSetupAccess,
} from './ai/page-setup'
import { protectedNoteMarkBlock, type AiNotesAccess } from './ai/note-ops'
import type { AiStyleInfo } from './ai/style-ops'
import { applyHfText, hfEditText } from './editor/hf-text'
import {
  insertHfField,
  insertHfInstrField,
  mountHfEditor,
  type HfEditorHandle,
} from './editor/hf-editor'
import type { HfAction, HfEditingInfo } from './components/ribbon-hf-tab'
import { hfCommitTarget, hfLinked, ownHf, resolveHf, withHfLink, type HfSectionState } from './hf-sections'
import { hfFooterLine, hfLayoutResolved, hfPhantomSpec, hfWithPhantom } from './hf-phantom'
import { textColorValue } from './editor/text-color'
import { textOutlineCssValue } from './editor/text-outline'
import {
  asianCharCount,
  countWords,
  documentTextForWordCount,
  nonAsianWordCount,
  selectedWordCount,
} from './word-count'
import { CommentsPanel } from './components/CommentsPanel'
import { usePaneWidth } from './components/pane-width'
import { EquationModal } from './components/EquationModal'
import { HeaderFooterArea } from './components/HeaderFooterArea'
import { PageFootnotes, PageEndnotes } from './components/PageNoteAreas'
import { noteMarkText, type NoteKind } from './note-format'
import { PaginationPreview } from './components/PaginationPreview'
import { imageParaPaginationMeta, paraPaginationMeta, tableWidowOff } from './editor/para-flags'
import { PrintDialog } from './components/PrintDialog'
import {
  appendEndnotesBlock,
  appendFloatSpillBlock,
  assignSections,
  bumpLineSampleFontEpoch,
  carryStreamedSamples,
  endnotesAnchorY,
  createLineRectsCache,
  anchorElement,
  lineStartAnchor,
  liveSections,
  nextLineAnchor,
  measureBlocks,
  docGridPitchPt,
  type LineAnchor,
  hfVariantOf,
  pageNumbers,
  sliceWithLineSplit,
  type SliceOutputs,
  tableRowFlags,
  type BlockBox,
  type BlockMeta,
  type PageNoteItem,
  pageAt,
  singleCutCell,
  columnLayoutSpecs,
  widthPassGate,
  newWidthPassState,
  resetWidthPassHistory,
  vAlignShiftSpecs,
  verticalTextSpecs,
  blockInlineExtraPx,
  sectionVertical,
  sectionTopMarginSpecs,
  sectionWidthSpecs,
  mirrorMarginSpecs,
  paperWidthPx,
  pageLeftPx,
  sectionGridPitchPt,
  sectionGridPitchSpecs,
  docCharSpacePt,
  sectionCharSpaceSpecs,
  type ColumnBlockPlacement,
  sectionBidi,
  sectionColGeom,
  sectionColumns,
  sectionFirstPages,
  sectionGeoms,
  sectionPageBox,
  canvasContentTopPx,
  effectiveTopPx,
  effectiveBottomPx,
  formatPageNumber,
  visiblePageCount,
  type SectionGeom,
  type SectionHfHeights,
  isResumePage,
  type PageSlice,
  type PassResume,
} from './pagination'
import {
  GAP_BAND,
  alignGapHfStrips,
  alignTableGapFills,
  clearFloatShifts,
  floatFlowChangedMeta,
  insideFloatTable,
  setFloatVShifts,
  setOversizeClips,
  setPageGaps,
  rowFillsSig,
  setRowFills,
  syncAnchorBands,
  syncCutOverlays,
  syncFloatShifts,
  syncPageBorders,
  syncPageSheets,
  clampCellBoxTops,
  clampCellImageTops,
  pinCellBoxesToPage,
  pinPageRelXPictures,
  pinParagraphRelVPictures,
  pageBorderStyleOf,
  type PageGapSpec,
  LayoutBatch,
  pageFramesFromGaps,
  type PageFrame,
} from './editor/pagination-gaps'
import { syncWrapObstacles } from './editor/wrap-obstacles'
import { MultipageGrid, snapshotCanvas, type CanvasSnapshot } from './components/MultipageGrid'
import { layoutMultipage, multipageColumns, multipageZoomForColumns } from './multipage'
import { setColumnLayout } from './editor/column-layout'
import { pageMargins } from './page-margins'
import {
  gridlinesCss,
  setSnapToGridEnabled,
  setSnapToObjectsEnabled,
  snapToGridEnabled,
  snapToObjectsEnabled,
  type DrawingGrid,
} from './drawing-grid'
import { DrawingGridDialog, type DrawingGridResult } from './components/DrawingGridDialog'
import { VerticalRuler, vrulerBarWidth } from './components/VerticalRuler'
import { syncLineNumbers } from './editor/line-numbers'
import {
  MARKUP_AREA_W,
  clearMarginAnnotations,
  syncMarginAnnotations,
  type MarginHandlers,
} from './editor/margin-annotations'
import {
  bumpHfProbeFontEpoch,
  hfHasPageField,
  hfHasVisibleContent,
  hfReservedHeightPx,
  hfWithoutPageMarks,
  hfStripGeom,
  makeGapHfEl,
  hfImageHangsOnPara,
  makeHfFloatImgEl,
  type HfFloatBox,
} from './editor/hf-dom'
import {
  cssFontFamily,
  resolveNoteStyle,
  noteRunStyle,
  FOOTNOTE_SEPARATOR_H,
  takeSettledMetricFaces,
  textHasCjk,
} from './font-seam'
import {
  estimateFootnoteHeight,
  hfHeaderGeom,
  footnoteLineHeightPx,
  noteLineHeightPx,
} from './line-box'
import { spellcheckEnabled, setSpellcheckEnabled, subscribeSpellcheck } from './spellcheck-pref'
import { autoSaveDefaultApi, saveSettings } from '../shared/settings-store'
import { usePluginSettings } from './settings-hooks'
import { cachedByDoc } from './doc-cache'
import { useShallowStable, useStableCallbacks } from './use-stable'
import { FindPanel } from './components/FindPanel'
import { ZoomDialog } from './components/ZoomDialog'
import type { PageLayout } from './editor/goto'
import { Ribbon } from './components/Ribbon'
import {
  AdjustListIndentsDialog,
  DefineBulletDialog,
  DefineMultilevelDialog,
  DefineNumberFormatDialog,
  SetNumberingValueDialog,
  type ListDialogKind,
} from './components/ListDialogs'
import {
  bulletPresetLevels,
  customizeLibraryCard,
  documentListPresets,
  listLibrary,
  numberPresetLevels,
  recentListPresets,
  rememberListPreset,
} from './list-presets'
import { NO_LIST_STYLE_ID, listStyleEdits, listStyleEntries } from './list-styles'
import { BulletsNumberingDialog } from './components/BulletsNumberingDialog'
import { computeFormatState } from './components/ribbon-format-state'
import {
  IconOutlineView,
  IconDraftView,
  IconPrintLayout,
  IconReadMode,
  IconRedo,
  IconSave,
  IconUndo,
  IconWebLayout,
} from './components/icons'
import { ToastHost } from './components/toast'
import { StoryFontPicker } from './components/StoryFontPicker'
import { loadStoryFace, saveStoryFace, storyFaceRule } from './story-font'
import { storyEscLeavesView } from './editor/story-view'
import {
  LinkInsertModal,
  TableInsertModal,
  applyParagraphStyle,
  clearParagraphFormatting,
  insertImageFromDataUrl,
  insertImageViaDialog,
  insertPageBreakAt,
  activeParaAttrs,
  setParaAttrs,
  type InkPenSettings,
  type RevisionDisplayMode,
  type ViewMode,
} from './components/ribbon-tabs'
import { ComparePanel } from './components/ComparePanel'
import { MailMergeDialog } from './components/MailMergeDialog'
import { createLabelSheet, updateLabels } from './mail-merge/label-sheet'
import { layoutSection } from './mail-merge/layout'
import { PageNumbersDialog } from './components/PageNumbersDialog'
import {
  bordersShadingAttrs,
  bordersShadingFromAttrs,
  type BordersShadingValue,
} from './borders-shading'
import { BordersShadingDialog } from './components/BordersShadingDialog'
import { CellBordersShadingDialog } from './components/CellBordersShadingDialog'
import { insertHorizontalLine } from './editor/horizontal-line'
import { nextNoteRefPos, noteRefNear } from './editor/note-nav'
import {
  DEFAULT_CELL_BORDERS,
  applyCellBordersShading,
  type CellBordersShadingValue,
} from './cell-borders-shading'
import { PropertiesDialog } from './components/PropertiesDialog'
import { FootnoteOptionsDialog } from './components/FootnoteOptionsDialog'
import { CompareDocumentsDialog } from './components/CompareDocumentsDialog'
import { TextEffectsDialog } from './components/TextEffectsDialog'
import { PhoneticGuideDialog } from './components/PhoneticGuideDialog'
import { EquationOptionsDialog } from './components/EquationOptionsDialog'
import { IndexTablesDialog } from './components/IndexTablesDialog'
import { CITATION_CATEGORY_LABELS, MarkCitationDialog } from './components/MarkCitationDialog'
import { MarkIndexEntryDialog } from './components/MarkIndexEntryDialog'
import {
  captionLabels,
  indexTablesAtSelection,
  insertIndex,
  insertTableOfAuthorities,
  insertTableOfFigures,
  insertToc,
  markCitation,
} from './commands/reference-commands'
import { pickAndAutoMark } from './editor/index-automark'
import {
  indexEntrySwitches,
  indexEntryTerm,
  markIndexEntries,
  occurrenceEnds,
} from './editor/index-entry'
import { mathDefaultsCss, setMathLimits } from './editor/math-defaults'
import { MATH_WRAP_CHANGED_EVENT, setMathWrapRules } from './editor/math-wrap'
import { applyRuby, rubyTargetOf, type RubyTarget } from './editor/phonetic-guide'
import { SortDialog } from './components/SortDialog'
import { AutoTextDialog } from './components/AutoTextDialog'
import {
  documentAutoText,
  entryFromSelection,
  insertAutoText,
  insertDocumentAutoText,
  loadAutoText,
  saveAutoText,
  type AutoTextEntry,
  withEntry,
  withoutEntry,
} from './auto-text'
import { RevealFormattingDialog, revealedStyleName } from './components/RevealFormattingDialog'
import { HyphenationDialog } from './components/HyphenationDialog'
import { AsianTypographyDialog } from './components/AsianTypographyDialog'
import { AsianLayoutDialog } from './components/AsianLayoutDialog'
import { FitTextDialog } from './components/FitTextDialog'
import { DateTimeDialog } from './components/DateTimeDialog'
import { DropCapDialog, dropCapValueOf } from './components/DropCapDialog'
import { ColumnsDialog } from './components/ColumnsDialog'
import { EncloseCharactersDialog } from './components/EncloseCharactersDialog'
import { SizePositionDialog } from './components/SizePositionDialog'
import { ManualHyphenationDialog } from './components/ManualHyphenationDialog'
import { hyphenationDictFor } from './manual-hyphenation'
import { ShapeSizeDialog } from './components/ShapeSizeDialog'
import { selectedPictureGeometry, applyPictureGeometry } from './editor/picture-props'
import { selectedShapeSize, applyShapeSize } from './editor/shape-size'
import { eqLayoutTargetOf, applyEqLayout, type EqLayoutTarget } from './editor/eq-layout'
import { withColumns, type ColumnsPayload } from './section-columns'
import { dropCapFontOf, setDropCapFont } from './editor/drop-cap'
import { fitTextOf, setFitText } from './editor/asian-layout'
import { formatDatePicture, toFullWidth } from './editor/date-picture'
import { DEFAULT_ASIAN_TYPOGRAPHY, type AsianTypography } from './asian-typography'
import {
  DEFAULT_HYPHENATION,
  hyphenationCss,
  type Hyphenation,
} from './hyphenation'
import { sortScope, sortSelection, type SortOptions, type SortScope } from './editor/sort-paragraphs'
import { loadBuiltInTableStyleInfos } from './table-style-catalog'
import { setAutoCaptionBlocks } from './caption'
import { DocumentDialog } from './components/DocumentDialog'
import { ChangeCaseDialog } from './components/ChangeCaseDialog'
import { ReduceFileSizeDialog } from './components/ReduceFileSizeDialog'
import { reduceFileSize } from './reduce-file-size'
import { selectedPictureSources } from './reduce-pictures'
import { CitationsPane } from './components/CitationsPane'
import type { SectionScope } from './components/ApplyToSelect'
import { savePageDefault } from './design-default'
import { defaultParagraphStyleId } from './style-gallery'
import { CHAR_GRIDS, LINE_GRIDS } from './char-grid'
import { formulaPlace, refreshTableFormulas, setFormulaSourceBlocks } from './editor/table-formula'
import { keyOverrides, runKeyOverride } from './key-overrides'
import {
  DEFAULT_TEXT_EFFECTS,
  textEffectsAttrs,
  textEffectsValue,
  type TextEffectsValue,
} from './editor/text-effects'
import { mergePropertyChanges } from './doc-properties'
import {
  applyNotePropsToEditor,
  defaultNoteProps,
  mergeSectionNoteProps,
  notePropsDelta,
  notePropsOf,
  sectionNotePropsOf,
  type NotePropsValues,
} from './note-props'
import {
  EditorContextMenu,
  FontDialog,
  ParagraphDialog,
  type ContextMenuState,
} from './components/ContextMenu'
import { RedactDialog } from './editor/RedactDialog'
import {
  CellMarginsDialog,
  DeleteCellsDialog,
  InsertCellsDialog,
  SplitCellsDialog,
  type TableDialogKind,
} from './components/TableDialogs'
import { TablePropertiesDialog } from './components/TablePropertiesDialog'
import { showToast } from './components/toast-bus'
import { setTableAutoFit, toggleRepeatHeaderRows } from './editor/table-properties'
import { distributeSelectedColumns } from './editor/table-sizing'
import {
  distributeRowsEvenly,
  editableOrToast,
  ensureCaretInTable,
  insertRowsOrColumns,
  inTableOrSelected,
  selectTablePart,
  splitTableAtSelection,
} from './editor/table-ops'
import { deleteColumn, deleteRow, deleteTable, mergeCells } from '@tiptap/pm/tables'
import { PromptModal } from './components/PromptModal'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { WordCountDialog, type DocStats } from './components/WordCountDialog'
import { AutoCorrectDialog } from './components/AutoCorrectDialog'
import { PreferencesDialog } from './components/PreferencesDialog'
import { applyCase, nextCaseMode, selectionText } from './editor/case-transform'
import { attachCommentUndoSync } from './editor/comment-undo-sync'
import { offerCopiesAsLinkSource } from './editor/paste-link'
import { setMathClipboardDocument } from './editor/math-clipboard'
import { documentKeysEditable, layerDocKeys, type DocKey } from './doc-keymaps'
import { effectiveKeyOverrides, setDocumentKeyLayer } from './key-overrides'
import {
  GoBackExtension,
  cutToSpike,
  goBack,
  goToField,
  insertSpike,
  setFieldsLocked,
  shiftOutlineLevel,
  unlinkFields,
} from './editor/word-keys'
import { onEditableChange, setEditorEditable } from './editor/editable'
import { retintThemeRuns } from './editor/theme-retint'
import { rethemeBody, type BodyReading } from './editor/theme-retheme'
import {
  partsReading,
  rethemedNotes,
  rethemedValue,
  type PartsReading,
} from './editor/theme-retheme-parts'
import { blocksToPmDoc, pmDocOptions } from './editor/convert'
import { parseDocxOffThread } from './parse-off-thread'
import { setPermRegionsEnabled } from './editor/perm-regions'
import { syncDraftBreaks } from './editor/draft-view'
import {
  customStyleSets,
  deleteCustomStyleSet,
  saveCustomStyleSet,
  type CustomStyleSet,
} from './custom-style-sets'
import type { StyleSetSource } from './style-set-previews'
import { loadSavedThemes, type SavedTheme } from './saved-themes'
import { StyleArea } from './components/StyleArea'
import { useStyleAreaTwips } from './use-measurement'
import {
  extendModeKey,
  extendModeOn,
  growSelection,
  shrinkSelection,
} from './editor/extend-selection'
import { stepHangingIndent, stepParagraphIndent } from './editor/indent'
import { PasswordDialog } from './components/PasswordDialog'
import { ProtectDialog, type ProtectDialogResult } from './components/ProtectDialog'
import { LanguageDialog } from './components/LanguageDialog'
import { FontSubstitutionDialog } from './components/BordersShadingDialog'
import { checkMissingFonts, collectDocFonts } from './font-check'
import { fontSubstituteOf, setFontSubstitute } from './font-substitutes'
import { convertFontsInEditor } from './editor/convert-fonts'
import { localPathOfRef, pendingMatchesRef } from './open-target'
import { setGroupFileBlocks } from './editor/object-group'
import {
  replayedFontConversions,
  withFontsConverted,
  withFontsReverted,
  type FontConversions,
} from './editor/font-conversion-history'
import { noProofOf, proofingLanguageOf, setProofingLanguage, languageSlot } from './editor/proofing-language'
import { t, useI18n, type StringKey } from './i18n/locale'
import {
  getActiveSubEditor,
  setActiveSubEditor,
  subscribeSubEditorState,
} from './editor/active-editor'
import { installSelectionBar } from './editor/selection-bar'
import type { CompareEntry } from './editor/compare'
import { collectHeadings } from './editor/headings'
import { applyTocPageDisplays, backfillTocPageDom } from './editor/toc-refresh'
import { setSelectionAlign } from './editor/direction'

import {
  editorExtensions,
  findFloatImageAt,
  resolvedCommentsPluginKey,
  revisionDisplayState,
} from './editor/extensions'
import { setDkColor } from './editor/dark-page'
import { resolveDarkPage, writeDarkPagePref } from './dark-page-pref'
import { useDocThemeIsDark, useUiThemeIsDark } from './ui-theme'
import { type InkAnnotation, type InkTool } from './editor/ink'
import { InkOverlay } from './components/InkOverlay'
import {
  TRACK_IGNORE,
  collectRevisions,
  nextRevision,
  revisionCount,
  selectRevision,
  type RevisionRange,
  type TrackChangesStorage,
} from './editor/revisions'
import { initialMarkupMode, revisionHiddenIn } from './editor/revision-view'
import {
  collectHfRevisions,
  collectNoteRevisions,
  collectTextboxRevisions,
  liveStoryRevision,
  resolveHfValue,
  resolveNotes,
  resolveTextboxes,
  type StoryRevision,
} from './editor/story-revisions'
import { formattingMarksPluginKey, sectionBreakMap } from './editor/formatting-marks'
import { NavPane } from './components/NavPane'
import { StylesPane } from './components/StylesPane'
import { SelectionPane } from './components/SelectionPane'
import { ReviewingPane } from './components/ReviewingPane'
import { ZoteroQuickCite } from './components/ZoteroQuickCite'
import { ZoteroLibraryPane } from './components/ZoteroLibraryPane'
import { citeFromZotero, hasZoteroFields } from './zotero/quick-cite'
import {
  loadZoteroAutoRefresh,
  saveZoteroAutoRefresh,
  shouldAutoRefresh,
} from './zotero/auto-refresh'
import { TrackChangesOptionsDialog } from './components/TrackChangesOptionsDialog'
import { HighlightChangesDialog, displayForPrint } from './components/HighlightChangesDialog'
import {
  ConvertTableToTextDialog,
  ConvertTextToTableDialog,
  FormulaDialog,
} from './components/TableConvertDialogs'
import {
  loadTrackChangesOptions,
  saveTrackChangesOptions,
  trackChangesOptionsCss,
  trackChangesOptionsState,
  type TrackChangesOptions,
} from './editor/track-changes-options'
import { Ruler } from './components/Ruler'
import { docBodyFont, docHasCjk, docLineFactor, docStyleCss, docThemeCss } from './doc-style-css'
import { isDocDirty, runGuardedCandidate, runGuardedDocumentAction } from './doc-dirty'
import {
  EMPTY_HF_VARIANTS,
  restingHfAreaVariant,
  type DocState,
  type HfVariantKey,
  type HfVariantsState,
  type HfView,
  EMPTY_PENDING_NUMBERING,
  pendingNumberingDirty,
  type PendingNumbering,
} from './doc-state'
import {
  buildDocBytes,
  exportPdf as exportPdfImpl,
  exportHtml as exportHtmlImpl,
  exportMarkdown as exportMarkdownImpl,
  exportImages as exportImagesImpl,
  loadFile as loadFileImpl,
  newFile as newFileImpl,
  save as saveImpl,
  type FileActionContext,
  type PendingPdfExport,
} from './file-actions'
import {
  buildMailMergeFiles,
  type MailMergeRequest,
  type MailMergeResponse,
} from './mail-merge/output'
import { BlockIndex } from './pagination-index'
import { isPhasedContentPending } from './phased-content'
import { sameSectionInfos } from './pagination-sections'
import {
  blocksKeepSlicing,
  firstChangedTopLevelIndex,
  singleInlineEditIndex,
  type FastPassBlock,
} from './editor/pagination-fast-path'

type SaveTarget = {
  name: string
  createWritable(): Promise<{
    write(data: Uint8Array): Promise<void>
    close(): Promise<void>
  }>
}

type DirectoryTarget = {
  name: string
  getFileHandle(name: string, options?: { create?: boolean }): Promise<SaveTarget>
}

const filePicker = (
  window as unknown as {
    showSaveFilePicker?: (options: {
      suggestedName?: string
      types?: Array<{ description: string; accept: Record<string, string[]> }>
    }) => Promise<SaveTarget>
  }
).showSaveFilePicker

const directoryPicker = (
  window as unknown as {
    showDirectoryPicker?: () => Promise<DirectoryTarget>
  }
).showDirectoryPicker

/** Save generated .docx bytes to a user-chosen file; null when the picker is cancelled. */
async function saveDocxBytes(name: string, bytes: Uint8Array): Promise<string | null> {
  if (filePicker) {
    const handle = await filePicker({
      suggestedName: name,
      types: [
        {
          description: 'Word',
          accept: {
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
          },
        },
      ],
    })
    const writable = await handle.createWritable()
    await writable.write(bytes)
    await writable.close()
    return handle.name
  }
  const url = URL.createObjectURL(
    new Blob([bytes as unknown as BlobPart], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return name
}

/** min gap between whole-document pagination passes while a phased open streams its tail */
const STREAMING_PASS_GAP_MS = 1500
/** passes wait at least this many times their own duration while streaming */
const STREAMING_PASS_DUTY = 4
const STREAMING_PASS_GAP_MAX_MS = 15_000
/** after an edit, the pass waits this many times its own last duration (300 ms floor) */
const EDIT_PASS_DUTY = 3
const EDIT_PASS_DEBOUNCE_MAX_MS = 2000
/** a pass re-running for its own late-applied widths / suppression: nobody is
 *  typing, so it only waits for the previous pass's DOM writes to commit */
const FOLLOW_UP_PASS_DELAY_MS = 100
const WORD_COUNT_THROTTLE_MS = 400
/** consecutive follow-up passes a pass may schedule for itself */
const MAX_FOLLOW_UP_PASSES = 6
import { runHeadlessDocumentExport } from './headless-export'
import {
  clampDocsZoom,
  DOCS_ZOOM_MAX,
  DOCS_ZOOM_MIN,
  nextDocsZoom,
  stepDocsZoom,
  type ZoomFitMode,
} from './wheel-zoom'
import {
  allocateListNumId as allocateListNumIdImpl,
  addPictureBullet,
  changeListLevel as changeListLevelImpl,
  continueNumbering as continueNumberingImpl,
  currentListTarget as currentListTargetImpl,
  currentListValue,
  editListLevel as editListLevelImpl,
  hasPreviousList,
  setNumberingValue as setNumberingValueImpl,
  createCustomListDef as createCustomListDefImpl,
  listStyleNum as listStyleNumImpl,
  addListStyle as addListStyleImpl,
  modifyListStyle as modifyListStyleImpl,
  deleteListStyle as deleteListStyleImpl,
  listStylesInUse,
  listNumberingState,
  restartNumbering as restartNumberingImpl,
  type NumberingContext,
} from './numbering-actions'
import {
  addInk as addInkImpl,
  addCommentAt as addCommentAtImpl,
  cancelNewComment as cancelNewCommentImpl,
  clearInks as clearInksImpl,
  commentThreadAtCaret as commentThreadAtCaretImpl,

  compareSideTracked,
  convertNotes as convertNotesImpl,
  deleteAllComments as deleteAllCommentsImpl,
  deleteComment as deleteCommentImpl,
  deleteCommentAtCaret as deleteCommentAtCaretImpl,
  deleteNote as deleteNoteImpl,
  editComment as editCommentImpl,
  gotoComment as gotoCommentImpl,
  handleRevision as handleRevisionImpl,
  pickCompareFile,
  removeInks as removeInksImpl,
  replyToComment as replyToCommentImpl,
  resolveComment as resolveCommentImpl,
  runCompare,
  startNewComment as startNewCommentImpl,
  submitNewComment as submitNewCommentImpl,
  submitNote as submitNoteImpl,
  type NoteConversion,
  type NotePrompt,
  type ReviewContext,
} from './review-actions'
import { authorName, onAuthorNameChanged } from './author-name'

const IS_MAC = navigator.platform.toLowerCase().includes('mac')

const twipsToPx = (twips: number) => (twips / 1440) * 96

/** tiny stable string hash for decoration keys */
function hashStr(str: string): number {
  let h = 0
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0
  return h
}

const EMPTY_BLOCKS: Block[] = []

/** counts shown before the statistics are taken (a properties tab opened on an empty doc) */
const EMPTY_STATS: DocStats = {
  pages: 0,
  words: 0,
  asianChars: 0,
  nonAsianWords: 0,
  charsNoSpace: 0,
  charsWithSpace: 0,
  paragraphs: 0,
  lines: 0,
}

// O(doc) derivations cached by PM doc reference: caret moves and unrelated
// state updates reuse the last result instead of re-walking the whole document
const wordCountOfDoc = cachedByDoc((d) => countWords(documentTextForWordCount(d)))
const revisionCountOfDoc = cachedByDoc((d) => revisionCount(collectRevisions(d)))

/**
 * Document position of a measured line-start DOM anchor. posAtDOM works from the DOM
 * tree, unlike posAtCoords whose viewport hit-testing returns degenerate positions for
 * lines scrolled off-screen (which misplaced page-break markers into table bodies,
 * inflating the canvas table by a phantom anonymous row and skewing pagination).
 */
function posFromAnchor(view: Editor['view'], anchor: LineAnchor): number | undefined {
  try {
    // element anchors (picture-only lines): address the position before the
    // element via its parent + child index (offset semantics inside an atom
    // leaf's own DOM are undefined)
    const pos =
      anchor.node instanceof Element
        ? anchor.node.parentNode
          ? view.posAtDOM(
              anchor.node.parentNode,
              Array.prototype.indexOf.call(anchor.node.parentNode.childNodes, anchor.node),
            )
          : -1
        : view.posAtDOM(anchor.node, anchor.charOffset)
    return pos >= 0 ? pos : undefined
  } catch {
    return undefined
  }
}

/** Clean pasted Word/web HTML: mso conditional comments, <o:p>, and unwrapping <li><p>x</p></li>;
 *  foreign fragments also get block-level font/size/color pushed down onto
 *  spans so whole-paragraph web copies keep their formatting (r181) */
function cleanPastedHtml(html: string): string {
  const cleaned = unwrapSingleCellTable(
    html
      .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/g, '')
      .replace(/<o:p>[\s\S]*?<\/o:p>/g, '')
      .replace(/<li([^>]*)>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/li>/g, '<li$1>$2</li>'),
  )
  return isForeignPasteHtml(html) ? pushDownWebInlineStyles(cleaned) : cleaned
}

/** Plain text for a text-mode paste whose clipboard carries no text/plain
 *  flavor (some apps write HTML only) — the fragment's text content with
 *  block boundaries as line breaks. */
function htmlFallbackText(html: string): string {
  if (!html) return ''
  try {
    const body = new window.DOMParser().parseFromString(html, 'text/html').body
    for (const block of body.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,br')) {
      block.after(body.ownerDocument.createTextNode('\n'))
    }
    return (body.textContent ?? '').replace(/\n{2,}/g, '\n').trim()
  } catch {
    return ''
  }
}

// The per-paste foreign-HTML handshake (mode selection, chip payload) lives
// in editor/paste-options.ts: the paste DOM handler and the ribbon Paste
// button arm it (the clipboard is parsed BEFORE handlePaste runs, so the
// mode must be decided when the paste event arrives), transformPasted and
// the handlePaste lanes consume it. Our own clipboard HTML keeps its exact
// run marks, plain-text pastes go through pasteTextSlice, and drops never
// arm anything.

/**
 * Word parity: pasting a copy of a SINGLE spreadsheet cell inserts its
 * content as text, not a 1x1 table (a lone cell copied from Sheets/Excel
 * pasted into Docs as a table and flipped the ribbon into table tools). Only a payload whose entire content is one table with one
 * cell unwraps; anything else — multi-cell tables, tables mixed with prose —
 * stays intact.
 */
function unwrapSingleCellTable(html: string): string {
  if (!/<table/i.test(html)) return html
  try {
    const doc = new window.DOMParser().parseFromString(html, 'text/html')
    const body = doc.body
    const tables = body.querySelectorAll('table')
    if (tables.length !== 1) return html
    const table = tables[0]!
    // The table must be the only real content of the paste. Text equality
    // covers prose ANYWHERE outside the table — including inside wrappers
    // that also contain it — and Element.textContent excludes HTML comments,
    // so Excel's StartFragment markers don't block the unwrap.
    if ((body.textContent ?? '').trim() !== (table.textContent ?? '').trim()) return html
    // text-less content outside the table (images, separators) also keeps it
    if (
      [...body.querySelectorAll('img,svg,video,hr')].some((element) => !table.contains(element))
    ) {
      return html
    }
    const cells = table.querySelectorAll('td,th')
    if (cells.length !== 1) return html
    if (cells[0]!.querySelector('table')) return html
    return cells[0]!.innerHTML
  } catch {
    return html
  }
}

/** All runs a footnote/endnote reference may live in: paragraph runs, plus table
 *  cell paragraphs (incl. nested tables) — refs inside cells still print their
 *  note at the page bottom like Word */
function blockNoteScanRuns(b: Block): NonNullable<Block['runs']> {
  const out: NonNullable<Block['runs']> = []
  if (b.runs) out.push(...b.runs)
  const walkTable = (table: NonNullable<Block['table']> | undefined): void => {
    for (const row of table?.rows ?? []) {
      for (const cell of row) {
        for (const p of cell.richParas ?? []) out.push(...p.runs)
        for (const nested of cell.nestedTables ?? []) walkTable(nested)
      }
    }
  }
  if (b.table) walkTable(b.table)
  return out
}

/** Note entry content: superscript number + styled runs (shared by the canvas gap area and the hidden height measurer) */
function appendNoteRuns(
  row: HTMLElement,
  it: Omit<PageNoteItem, 'height' | 'id'>,
  kind: NoteKind,
): void {
  if (!it.noRefMark) {
    const sup = document.createElement('sup')
    sup.textContent = noteMarkText(kind, it.no)
    row.append(sup)
  }
  if (it.richParas) {
    it.richParas.forEach((para, pi) => {
      if (pi > 0) row.append(document.createElement('br'))
      for (const run of para) {
        const span = document.createElement('span')
        span.textContent = run.text
        if (run.bold) span.style.fontWeight = '600'
        if (run.italic) span.style.fontStyle = 'italic'
        const deco = [run.underline && 'underline', run.strike && 'line-through'].filter(Boolean)
        if (deco.length > 0) span.style.textDecoration = deco.join(' ')
        if (run.color) {
          span.style.color = textColorValue(run.color)
          // dark-page twin; the authored color stays the declaration
          if (run.color !== 'auto') setDkColor(span, run.color)
        }
        if (run.sizeHalfPoints) span.style.fontSize = `${run.sizeHalfPoints / 2}pt`
        if (run.fontAscii) span.style.fontFamily = cssFontFamily(run.fontAscii)
        if (run.textOutline) span.style.webkitTextStroke = textOutlineCssValue(run.textOutline)
        if (run.caps === 'all') span.style.textTransform = 'uppercase'
        else if (run.caps === 'small') span.style.fontVariantCaps = 'small-caps'
        row.append(span)
      }
    })
  } else {
    const span = document.createElement('span')
    span.textContent = it.text
    row.append(span)
  }
}

/**
 * Hidden DOM measurement of one note entry at the renderers' exact styles: the
 * char-width estimate undercounts complex scripts (prod100r4/022 Arabic notes
 * overprinted each other), so reservation and drawing share the DOM wrap truth.
 */
let noteMeasureHost: HTMLDivElement | null = null
function measureNoteHeightDom(
  entry: Pick<PageNoteItem, 'no' | 'text' | 'richParas' | 'noRefMark'>,
  kind: NoteKind,
  widthPx: number,
  lineHeightPx: number,
  fontSizePt: number,
  fontFamily?: string,
): number | null {
  if (typeof document === 'undefined' || !document.body || widthPx <= 0) return null
  if (!noteMeasureHost || !noteMeasureHost.isConnected) {
    noteMeasureHost = document.createElement('div')
    noteMeasureHost.style.cssText =
      'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;text-align:left;text-indent:0;'
    document.body.appendChild(noteMeasureHost)
  }
  noteMeasureHost.style.fontFamily =
    fontFamily ?? "Calibri, 'DengXian', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif"
  noteMeasureHost.style.width = `${widthPx}px`
  noteMeasureHost.style.fontSize = `${fontSizePt}pt`
  noteMeasureHost.style.lineHeight = `${lineHeightPx}px`
  const row = document.createElement('div')
  appendNoteRuns(row, entry, kind)
  // the renderers' sup style (CSS classes don't reach the detached host)
  const sup = row.querySelector('sup')
  if (sup) {
    sup.style.fontSize = '0.65em'
    sup.style.marginRight = '4px'
  }
  noteMeasureHost.replaceChildren(row)
  const h = row.getBoundingClientRect().height
  noteMeasureHost.replaceChildren()
  return h > 0 ? h : null
}

/** Footnote area at the top of a page gap (previous page's bottom): absolutely positioned in the content area, double-click an entry to edit */
function makeGapNotesEl(
  items: PageNoteItem[],
  leftPx: number,
  widthPx: number,
  heightPx: number,
  lineHeightPx: number,
  onEdit: (id: string) => void,
): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'page-gap-notes'
  wrap.style.left = `${leftPx}px`
  // paper x: block gaps start at the paper edge, mid-paragraph gaps at their page's
  // edge — alignGapHfStrips re-anchors from the actual gap origin
  wrap.dataset.paperX = leftPx.toFixed(1)
  wrap.style.width = `${widthPx}px`
  wrap.style.height = `${heightPx}px`
  // same line height as the reservation model; min-height keeps rows at the
  // reserved size while letting long entries overflow instead of clipping
  wrap.style.lineHeight = `${lineHeightPx}px`
  for (const it of items) {
    const row = document.createElement('div')
    row.className = 'page-gap-note'
    row.title = t('appDblclickEditFootnote')
    row.style.minHeight = `${it.height}px`
    // per-note resolved style: the entry's line boxes must match its reservation
    if (it.lineHeightPx) row.style.lineHeight = `${it.lineHeightPx}px`
    if (it.fontSizePt) row.style.fontSize = `${it.fontSizePt}pt`
    if (it.fontFamily) row.style.fontFamily = it.fontFamily
    appendNoteRuns(row, it, 'footnote')
    row.addEventListener('dblclick', () => onEdit(it.id))
    wrap.appendChild(row)
  }
  return wrap
}

const DEFAULT_SETTINGS: AiSettings = {
  provider: 'anthropic',
  providers: Object.fromEntries(
    AI_PROVIDERS.map((p) => [
      p.id,
      { apiKey: '', model: p.defaultModel, baseUrl: p.needsBaseUrl ? '' : undefined },
    ]),
  ) as AiSettings['providers'],
}

/** Table menu items that are plain editor commands (the dialogs and Distribute Rows are handled inline) */
const TABLE_MENU_COMMANDS: Partial<Record<MenuCommand, (widthPx: number) => Command>> = {
  'table-insert-rows-above': (w) => insertRowsOrColumns(1, 'above', w),
  'table-insert-rows-below': (w) => insertRowsOrColumns(1, 'below', w),
  'table-insert-cols-left': (w) => insertRowsOrColumns(1, 'left', w),
  'table-insert-cols-right': (w) => insertRowsOrColumns(1, 'right', w),
  'table-delete-table': () => deleteTable,
  'table-delete-columns': () => deleteColumn,
  'table-delete-rows': () => deleteRow,
  'table-select-table': () => selectTablePart('table'),
  'table-select-column': () => selectTablePart('column'),
  'table-select-row': () => selectTablePart('row'),
  'table-select-cell': () => selectTablePart('cell'),
  'table-merge-cells': () => mergeCells,
  'table-split-table': () => splitTableAtSelection(),
  'table-autofit-contents': (w) => setTableAutoFit('contents', w),
  'table-autofit-window': (w) => setTableAutoFit('window', w),
  'table-autofit-fixed': (w) => setTableAutoFit('fixed', w),
  'table-distribute-columns': (w) => distributeSelectedColumns(w),
  'table-repeat-header': () => toggleRepeatHeaderRows(),
}

/** heading level after a define_style patch: null outlineLevel drops heading status, a number sets it, absent keeps the current */
/** An encrypted file is not a document yet: the replace guard waits until the
 *  password prompt has decrypted one (submitDocPwd), so a cancelled or wrong
 *  password never saves or discards the document that is still open. */
function replacesDocument(result: NonNullable<OpenDocxResult>): boolean {
  return !('needsPassword' in result)
}

interface ThemeReading extends BodyReading {
  parts: PartsReading
}

function bodyReading(editor: Editor, parsed: ParsedDocFull): ThemeReading {
  const json = blocksToPmDoc(parsed.blocks, readSections(parsed), pmDocOptions(parsed))
  return {
    blocks: parsed.blocks,
    doc: editor.schema.nodeFromJSON(json),
    parts: partsReading(parsed),
  }
}

export function App() {
  // subscribe to language switches for re-render; strings all go through module-level t, so memoized callbacks never capture stale closures
  const { lang } = useI18n()
  const [doc, setDoc] = useState<DocState | null>(null)
  /** a phased open is still streaming the document tail: editor stays read-only */
  const [docLoading, setDocLoading] = useState(false)
  /** true until the pending-open / new-blank boot checks settle; the start screen stays hidden meanwhile */
  const bootPendingRef = useRef<Promise<[OpenDocxResult, boolean]> | null>(null)
  const bootHandledRef = useRef(false)
  /** password prompt for an ECMA-376 encrypted docx; submit retries via openDocxDecrypt */
  const [docPwdPrompt, setDocPwdPrompt] = useState<{
    path: string
    name: string
    value: string
    /** i18n key of the inline failure line ('' = none) */
    errorKey: '' | 'appDocPwdWrong' | 'appDocPwdUnsupported'
    busy: boolean
  } | null>(null)
  /** Review > Protect: the combined Word-style Protect Document dialog */
  const [showProtectDialog, setShowProtectDialog] = useState(false)
  /** 审阅 ▸ 语言：被设校对语言的那个编辑器（正文或页眉页脚） */
  const [languageTarget, setLanguageTarget] = useState<Editor | null>(null)
  /** 文件 ▸ 字体替换…：缺字体列表 + 本机替身选择 */
  const [showFontSub, setShowFontSub] = useState(false)
  // 替身换过之后要重新算一次缺字体表（canvas 探针结果会变）
  const [fontSubsEpoch, setFontSubsEpoch] = useState(0)
  /** 「永久替换」：编辑器改了 run，存盘时换样式/页眉/脚注/编号/主题里的字 */
  const [fontConversions, setFontConversions] = useState<FontConversions | null>(null)
  /** prompt for a document with a password to modify (w:writeProtection): enter it or open read-only */
  const [modifyPwdPrompt, setModifyPwdPrompt] = useState<{
    value: string
    errorKey: '' | 'appDocPwdWrong'
  } | null>(null)
  const [_recent, setRecent] = useState<string[]>([])
  const [settings, setSettings] = useState<AiSettings>(DEFAULT_SETTINGS)
  // Settings › "show the AI sidebar" off hides the panel and its rail the way Word
  // treats the Copilot pane: an explicit Ask-AI action (ribbon, context menu,
  // shortcut, preset) still opens the panel for this document, and closing it
  // returns to hidden. The dock stays mounted either way, so panel state and
  // in-flight runs survive; the hook closes it when the switch itself goes off.
  const [spellcheck, setSpellcheck] = useState(spellcheckEnabled)
  // 设置页改「拼写检查」时同步过来（页面写入 localStorage 并派发 aidocs:spellcheck）
  useEffect(() => subscribeSpellcheck(() => setSpellcheck(spellcheckEnabled())), [])
  const [largeDocSpellOff, setLargeDocSpellOff] = useState(false)
  const spellcheckActive = spellcheck && !largeDocSpellOff
  const spellcheckActiveRef = useRef(spellcheckActive)
  spellcheckActiveRef.current = spellcheckActive
  const [ribbonTabRequest, setRibbonTabRequest] = useState<{ tab: string; nonce: number } | null>(
    null,
  )
  const [status, setStatus] = useState('')
  const [zoom, setZoom] = useState(100)
  const scrollContainerRef = useRef<HTMLElement>(null)
  /** bumps after every pagination pass: the canvas' page gaps are in place */
  const [layoutRev, setLayoutRev] = useState(0)
  /** Multiple Pages grid: page index under the live editor, null while single-column */
  const multipageActiveRef = useRef<number | null>(null)
  const mpFramesRef = useRef<PageFrame[]>([])
  // Word-style dark page (editor/dark-page.ts): the shell's document-page-theme
  // setting (genoffice#1811) decides which theme the page follows; a light
  // page theme never shows a dark page, in the dark one it is on by default
  // until the user switches it off, and that choice sticks (dark-page-pref.ts)
  const themeDark = useUiThemeIsDark()
  const docThemeDark = useDocThemeIsDark()
  const [darkPage, setDarkPage] = useState(() => resolveDarkPage(docThemeDark))
  useEffect(() => {
    setDarkPage(resolveDarkPage(docThemeDark))
  }, [docThemeDark])
  // for toggle-by-one in the menu path, whose closure is not re-created per render
  const darkPageRef = useRef(darkPage)
  darkPageRef.current = darkPage
  /** View ▸ Dark Mode (menu and ribbon): remember the choice, then apply it */
  const updateDarkPage = useCallback(
    (next: boolean) => {
      if (docThemeDark) writeDarkPagePref(next)
      setDarkPage(next)
    },
    [docThemeDark],
  )
  const [section, setSection] = useState<SectionSettings | null>(null)
  /** All sections (readSections): pagination/preview use per-section geometry; layout edits apply to the cursor's section */
  const [sections, setSections] = useState<SectionInfo[]>([])
  const [sectionDirty, setSectionDirty] = useState(false)
  /** Index of the cursor's section (maintained by selectionUpdate) */
  const [activeSection, setActiveSection] = useState(0)
  // displayed number of the caret's page: a mirrored document's ruler follows its parity
  const [caretPageNo, setCaretPageNo] = useState(1)
  const locateCaretPageRef = useRef<() => void>(() => {})
  /** Indexes of edited non-final sections (their section-break paragraphs' sectPr is rewritten on save) */
  const [sectionsDirty, setSectionsDirty] = useState<number[]>([])
  /** Start type pending write to the trailing sectPr after inserting a continuous section break */
  const [trailingStartType, setTrailingStartType] = useState<SectionInfo['startType'] | null>(null)
  const [pageColor, setPageColor] = useState<string | null>(null)
  const [pageColorDirty, setPageColorDirty] = useState(false)
  const [drawingGrid, setDrawingGrid] = useState<DrawingGrid | null>(null)
  const [drawingGridDirty, setDrawingGridDirty] = useState(false)
  const [showDrawingGridDialog, setShowDrawingGridDialog] = useState(false)
  /** docProps edits from File > Properties, written by the next save */
  const [propertyChanges, setPropertyChanges] = useState<PropertyChanges | null>(null)
  const [showProperties, setShowProperties] = useState(false)
  /** 脚注/尾注选项 (formatting dialog), written into settings.xml on save */
  const [noteProps, setNoteProps] = useState<NotePropsValues | null>(null)
  const [notePropsDirty, setNotePropsDirty] = useState(false)
  const [showFnOptions, setShowFnOptions] = useState(false)
  const [header, setHeader] = useState<HeaderFooter | null>(null)
  const [headerDirty, setHeaderDirty] = useState(false)
  const [footer, setFooter] = useState<HeaderFooter | null>(null)
  const [footerDirty, setFooterDirty] = useState(false)
  const [hfVariants, setHfVariants] = useState<HfVariantsState>(EMPTY_HF_VARIANTS)
  const [hfVariantsDirty, setHfVariantsDirty] = useState<HfVariantKey[]>([])
  const [titlePg, setTitlePg] = useState(false)
  const [titlePgDirty, setTitlePgDirty] = useState(false)
  const [evenOddHf, setEvenOddHf] = useState(false)
  const [evenOddHfDirty, setEvenOddHfDirty] = useState(false)
  const [mirrorMargins, setMirrorMargins] = useState(false)
  const [mirrorMarginsDirty, setMirrorMarginsDirty] = useState(false)
  /** settings.xml w:gutterAtTop as set in this session; null when untouched */
  const [gutterAtTopEdit, setGutterAtTopEdit] = useState<boolean | null>(null)
  const [showDocumentDialog, setShowDocumentDialog] = useState(false)
  const [showChangeCase, setShowChangeCase] = useState(false)
  const [showReduceFileSize, setShowReduceFileSize] = useState(false)
  const [reduceSelection, setReduceSelection] = useState<string[]>([])
  const [showCitationsPane, setShowCitationsPane] = useState(false)
  const [pageInfo, setPageInfo] = useState({ current: 1, total: 1 })
  // last page's number for the document-end footer: text for the page marker, num for
  // even/odd parity (section restarts / pageNumberFmt make both differ from the physical count)
  const [lastPageNo, setLastPageNo] = useState<{ text: string; num: number } | null>(null)
  /** Page-number-format dialog + pending final-section pgNumType write (non-final sections rewrite sectPr via pgNumDirtySections) */
  const [pgNumModal, setPgNumModal] = useState<{ fmt: string; start: string } | null>(null)
  const [pgNumEdit, setPgNumEdit] = useState<{ fmt?: string; start?: number } | null>(null)
  const [pgNumDirtySections, setPgNumDirtySections] = useState<number[]>([])
  /** Pending numbering definitions to append (saved via SaveOptions.numbering; restart numbering / new list definitions) */
  const [pendingNumbering, setPendingNumbering] =
    useState<PendingNumbering>(EMPTY_PENDING_NUMBERING)
  const numberingDirty = pendingNumberingDirty(pendingNumbering)
  /** Header/footer edits for non-final sections (key = `${lastBlockIndex}:${kind}`), saved via SaveOptions.sectionHf */
  const [sectionHfEdits, setSectionHfEdits] = useState<Record<string, HeaderFooter>>({})
  /** Link to Previous switched on for `${sectionIdx}:${kind}`: the section's own default reference goes on save */
  const [hfLinks, setHfLinks] = useState<Record<string, true>>({})
  /** the strip whose editor is open (drives the contextual Header & Footer tab) */
  const [hfEditing, setHfEditing] = useState<{
    kind: 'header' | 'footer'
    section: number
    variant: HfView
    /** absolute page index of the strip (formatted numbers repeat across restarted sections) */
    pageIdx: number
    /** section whose part the strip showed when the editor opened */
    owner: number
  } | null>(null)
  const hfEditingRef = useRef(hfEditing)
  hfEditingRef.current = hfEditing
  /** an edge strip commits to the variant its editor opened with, not the view a toggle switched to meanwhile */
  const edgeHfTarget = (kind: 'header' | 'footer', view: HfView) => {
    const open = hfEditingRef.current
    return open?.kind === kind
      ? { variant: open.variant, owner: open.owner }
      : { variant: view, owner: undefined }
  }
  /** bumps on document changes so derived section state follows deleted break paragraphs */
  const [docVersion, setDocVersion] = useState(0)
  const hfEditorRef = useRef<HfEditorHandle | null>(null)
  const [hfAreaEditRequest, setHfAreaEditRequest] = useState<{
    kind: 'header' | 'footer'
    nonce: number
  } | null>(null)
  const multiHf = sections.length > 1
  /** Variant an on-canvas edge area shows/edits: like Word, it follows its page — the header area is page 1 and the footer area the last page */
  const areaView = (kind: 'header' | 'footer'): HfView =>
    restingHfAreaVariant(kind, {
      titlePg,
      evenOddHf,
      pageCount: pageInfo.total,
      ...(lastPageNo ? { lastPageNo: lastPageNo.num } : {}),
    })
  const headerAreaView = areaView('header')
  const footerAreaView = areaView('footer')

  /** the AI header/footer tool edits the strip the matching edge area shows */
  const commitHf = (kind: 'header' | 'footer', next: HeaderFooter, viewOverride?: HfView) => {
    commitHfAt(
      kind === 'header' ? 0 : lastSectionIdx,
      kind,
      viewOverride ?? (kind === 'header' ? headerAreaView : footerAreaView),
      next,
    )
  }
  /** "Different first page" toggle (ribbon checkbox); page 1's header/footer become the first-page variant, as in Word */
  const toggleTitlePg = (on: boolean) => {
    hfEditorRef.current?.exit()
    setTitlePg(on)
    setTitlePgDirty(true)
    setStatus(on ? t('appTitlePgOn') : t('appTitlePgOff'))
  }
  const [showMarks, setShowMarks] = useState(false)
  const [showRuler, setShowRuler] = useState(false)
  const [showNav, setShowNav] = useState(() => localStorage.getItem('aidocs.showNav') === '1')
  const closeNav = useCallback(() => setShowNav(false), [])
  const [viewMode, setViewMode] = useState<ViewMode>('print')
  const draftBreaksRef = useRef<HTMLDivElement>(null)
  const [readMode, setReadMode] = useState(false)
  // 写作视图自己的字体（视图偏好，不改文档字体）；'' = 视图默认字体栈
  const [storyFace, setStoryFace] = useState(loadStoryFace)
  // Story Focus：只留光标所在句，其余变淡（story-view.ts 画 dim 区间）
  const [storyFocus, setStoryFocus] = useState(false)
  // 关掉写作视图时回到进入前的视图（Leave Story / Esc）
  const [storyReturnView, setStoryReturnView] = useState<ViewMode>('print')
  const [storyFontOpen, setStoryFontOpen] = useState(false)
  const [showGrid, setShowGrid] = useState(false)
  const [splitView, setSplitView] = useState(false)
  const [showPagePreview, setShowPagePreview] = useState(false)
  const [splitHtml, setSplitHtml] = useState('')
  const [showFind, setShowFind] = useState(false)
  const [imageDragOver, setImageDragOver] = useState(false)
  const [findFocusInput, setFindFocusInput] = useState(0)
  const [findFocusReplace, setFindFocusReplace] = useState(0)
  const [findFocusGoTo, setFindFocusGoTo] = useState(0)
  // last pagination pass, read by the Go To tab (page / section / line targets)
  const pageLayoutRef = useRef<PageLayout | null>(null)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showAutoCorrect, setShowAutoCorrect] = useState(false)
  const [showPreferences, setShowPreferences] = useState(false)
  const ribbonActionsRef = useRef<{
    stepFontSize?: (dir: 1 | -1) => void
    nudgeFontSize?: (dir: 1 | -1) => void
  }>({})
  const [showComments, setShowComments] = useState(false)
  const [showStylesPane, setShowStylesPane] = useState(false)
  const [showMailMerge, setShowMailMerge] = useState(false)
  const [showPageNumbers, setShowPageNumbers] = useState(false)
  const [showSelectionPane, setShowSelectionPane] = useState(false)
  // 侧栏宽度可拖拽（Word 的窗格宽度记忆），落 localStorage
  const commentsPane = usePaneWidth('aidocs.commentsPaneWidth', 264, 200, 560)
  const stylesPane = usePaneWidth('aidocs.stylesPaneWidth', 264, 200, 560)
  const [showReviewPane, setShowReviewPane] = useState(false)
  // 审阅窗格的筛选提到 App：隐藏作者同时作用于文档渲染（Word 的 Specific People）
  const [revisionFilter, setRevisionFilter] = useState<RevisionFilter>(DEFAULT_REVISION_FILTER)
  const [commentFocus, setCommentFocus] = useState<{ id: string; nonce: number } | null>(null)
  /** Style definitions pending write-back (key = styleId), saved via SaveOptions.styleUpserts */
  const [defaultFonts, setDefaultFonts] = useState<DefaultFonts>()
  const fontSettingsVersionRef = useRef(0)
  const fontSettingsPendingRef = useRef<Promise<void> | null>(null)
  const [styleUpserts, setStyleUpserts] = useState<Record<string, StyleUpsert>>({})
  const [comments, setCommentsState] = useState<CommentInfo[]>([])
  // Synchronous mirror of the comments state: an agent turn can run several
  // reply_comment calls with no render in between, and each id allocation
  // must see the previous write (stale reads minted duplicate comment ids).
  const commentsLiveRef = useRef<CommentInfo[]>([])
  const setComments = useCallback((action: SetStateAction<CommentInfo[]>) => {
    commentsLiveRef.current =
      typeof action === 'function' ? action(commentsLiveRef.current) : action
    setCommentsState(commentsLiveRef.current)
  }, [])
  const [commentsDirty, setCommentsDirty] = useState(false)
  const [watermark, setWatermark] = useState<string | null>(null)
  const [watermarkDirty, setWatermarkDirty] = useState(false)
  const [watermarkStyle, setWatermarkStyle] = useState<Omit<WatermarkSpec, 'text'> | null>(null)
  const [watermarkPicture, setWatermarkPicture] = useState<PictureWatermarkSpec | null>(null)
  // the pending picture watermark as the header image it will parse back as,
  // sized against the last section's margin box like the save path
  const pendingWatermarkImage = useMemo(() => {
    if (!watermarkDirty || !watermarkPicture) return null
    const s = sections[sections.length - 1]?.settings ?? section
    const box = s
      ? {
          widthPt: (s.pageWidth - s.marginLeft - s.marginRight) / 20,
          heightPt: (s.pageHeight - s.marginTop - s.marginBottom) / 20,
        }
      : null
    return pictureWatermarkPreviewImage(watermarkPicture, box)
  }, [watermarkDirty, watermarkPicture, sections, section])
  /** 水印 store：文字 / 图片 / 清除都落到 save 使用的同一组 state。 */
  const applyWatermark = useCallback((spec: WatermarkSpec | PictureWatermarkSpec | null) => {
    if (spec && 'image' in spec) {
      setWatermark(null)
      setWatermarkStyle(null)
      setWatermarkPicture(spec)
    } else if (spec) {
      const { text, ...style } = spec
      setWatermark(text)
      setWatermarkStyle(Object.keys(style).length > 0 ? style : null)
      setWatermarkPicture(null)
    } else {
      setWatermark(null)
      setWatermarkStyle(null)
      setWatermarkPicture(null)
    }
    setWatermarkDirty(true)
  }, [])
  const [inkAnnotations, setInkAnnotations] = useState<InkAnnotation[]>([])
  const [inksDirty, setInksDirty] = useState(false)
  const [inkTool, setInkTool] = useState<InkTool>('select')
  const [inkPen, setInkPen] = useState<InkPenSettings>({ color: 'C00000', width: 2 })
  const [inkHighlighter, setInkHighlighter] = useState<InkPenSettings>({
    color: 'FFFF00',
    width: 10,
  })
  const [footnotes, setFootnotes] = useState<NoteInfo[]>([])
  /** Footnote ids already shown in canvas page gaps (the end-of-document list skips them to avoid duplication) */
  const [gapNoteIds, setGapNoteIds] = useState<Set<string>>(new Set())
  const [endnotes, setEndnotes] = useState<NoteInfo[]>([])
  /** Endnote-area anchor: measured flow-end Y (layout px from the page-wrap top); null until measured */
  const [endnotesAreaTop, setEndnotesAreaTop] = useState<number | null>(null)
  const [notesDirty, setNotesDirty] = useState(false)
  const [sources, setSources] = useState<BibliographySource[]>([])
  const [sourcesDirty, setSourcesDirty] = useState(false)
  const [docKeys, setDocKeys] = useState<DocKey[]>([])
  const [docKeysDirty, setDocKeysDirty] = useState(false)
  const [zoteroDocumentData, setZoteroDocumentDataState] = useState('')
  const [zoteroDocumentDataDirty, setZoteroDocumentDataDirty] = useState(false)
  const zoteroDocumentDataRef = useRef('')
  const setZoteroDocumentData = useCallback((value: string) => {
    zoteroDocumentDataRef.current = value
    setZoteroDocumentDataState(value)
  }, [])
  const zoteroNoteFields =
    footnotes.some((note) => note.zoteroField) || endnotes.some((note) => note.zoteroField)
  const zoteroNoteFieldsRef = useRef(zoteroNoteFields)
  zoteroNoteFieldsRef.current = zoteroNoteFields
  const [zoteroInstalled, setZoteroInstalled] = useState(false)
  const [showZoteroQuickCite, setShowZoteroQuickCite] = useState(false)
  const [showZoteroLibrary, setShowZoteroLibrary] = useState(false)
  const [zoteroAutoRefresh, setZoteroAutoRefreshState] = useState(loadZoteroAutoRefresh)
  const zoteroAutoRefreshRef = useRef(zoteroAutoRefresh)
  zoteroAutoRefreshRef.current = zoteroAutoRefresh
  const toggleZoteroAutoRefresh = useCallback(() => {
    setZoteroAutoRefreshState((on) => {
      saveZoteroAutoRefresh(!on)
      return !on
    })
  }, [])
  const [themeFonts, setThemeFonts] = useState<ThemeFonts | null>(null)
  const [themeFontsDirty, setThemeFontsDirty] = useState(false)
  const [themeColors, setThemeColors] = useState<ThemeColors | null>(null)
  const [themeColorsDirty, setThemeColorsDirty] = useState(false)
  const [commentComposing, setCommentComposing] = useState(false)
  const [trackChanges, setTrackChanges] = useState(false)
  const [tcOptions, setTcOptions] = useState<TrackChangesOptions>(loadTrackChangesOptions)
  const [showTcOptions, setShowTcOptions] = useState(false)
  /** 审阅 ▸ 突出显示修订…；`printHighlight` null = 打印时跟屏幕一致 */
  const [showHighlightChanges, setShowHighlightChanges] = useState(false)
  /** 表格工具 ▸ 布局 ▸ 数据：表格 ↔ 文本互转 */
  const [tableConvert, setTableConvert] = useState<'tableToText' | 'textToTable' | null>(null)
  const [printHighlight, setPrintHighlight] = useState<boolean | null>(null)
  const [revisions, setRevisions] = useState<RevisionRange[]>([])
  const [revisionDisplay, setRevisionDisplay] = useState<RevisionDisplayMode>('all')
  /** the user picked a Markup view this session: opening another document keeps it */
  const markupPickedRef = useRef(false)
  const revisionDisplayRef = useRef(revisionDisplay)
  revisionDisplayRef.current = revisionDisplay
  // the original view restores old formatting via decorations: sync the mode and trigger one repaint
  useEffect(() => {
    revisionDisplayState.mode = revisionDisplay
    if (editor) editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revisionDisplay])
  // section breaks on tracked-deleted paragraph marks don't break in Word's
  // markup views (only the Original view restores them)
  const delSectBreaks = useMemo(
    () =>
      revisionDisplay === 'original'
        ? undefined
        : new Set(
            (doc?.parsed.blocks ?? [])
              .filter((b) => b.paraMarkDel && b.docxIndex != null)
              .map((b) => b.docxIndex as number),
          ),
    [doc, revisionDisplay],
  )
  const [protection, setProtection] = useState<DocProtection | null>(null)
  const [protectionDirty, setProtectionDirty] = useState(false)
  const [writeProtection, setWriteProtection] = useState<WriteProtection | null>(null)
  const [writeProtectionDirty, setWriteProtectionDirty] = useState(false)
  const [removePersonalInfo, setRemovePersonalInfo] = useState(false)
  const [removePersonalInfoDirty, setRemovePersonalInfoDirty] = useState(false)
  /** modify password entered (or set by the user this session) — false = write-locked, document read-only */
  const [modifyUnlocked, setModifyUnlocked] = useState(true)
  const [compareResult, setCompareResult] = useState<{
    otherName: string
    entries: CompareEntry[]
  } | null>(null)
  const [compareDialog, setCompareDialog] = useState<'compare' | 'combine' | null>(null)
  const [autoSave, setAutoSave] = useAutoSavePref('aidocs.autoSave', useMemo(() => autoSaveDefaultApi(), []))
  const pluginSettings = usePluginSettings()
  const autoSaveIntervalMs = pluginSettings.autoSave.intervalSec * 1000
  // tab closed but this renderer kept alive (shell freeze workaround): go inert
  const [tornDown, setTornDown] = useState(false)
  const [docCss, setDocCss] = useState('')
  // Live CJK-ness of the body while editing; overrides docCss's --doc-line-factor
  const [liveDocCjk, setLiveDocCjk] = useState<boolean | null>(null)
  // header/footer push-down re-measures after the doc-scoped <style> elements
  // commit: the DOM probe (hfReservedHeightPx) keys on the mounted CSS content,
  // so a value computed in the render pass that introduced new CSS is replaced
  // by a post-commit measure instead of going stale
  const [hfMeasureEpoch, setHfMeasureEpoch] = useState(0)
  // docCss already carries the parse-time factor: the live override only
  // exists once the body's CJK-ness differs from what parsing saw. Keying the
  // commit event on it (not on liveDocCjk) spares the shrink measurers a
  // second whole-document pass when the first live recompute agrees.
  const parsedDocCjk = useMemo(() => (doc ? docHasCjk(doc.parsed) : false), [doc])
  const liveLineFactor =
    doc && liveDocCjk != null && liveDocCjk !== parsedDocCjk
      ? docLineFactor(doc.parsed, liveDocCjk)
      : null
  useEffect(() => {
    setHfMeasureEpoch((e) => e + 1)
    // measurement views that read computed alignment/spacing re-run once the
    // stylesheet is in the DOM (setContent measured against the previous one)
    document.dispatchEvent(new Event(DOC_CSS_COMMITTED_EVENT))
  }, [docCss, liveLineFactor, themeFonts, themeColors])
  const [stats, setStats] = useState<DocStats | null>(null)
  const [showLinkModal, setShowLinkModal] = useState(false)
  const [fieldEdit, setFieldEdit] = useState<FieldRange | null>(null)
  const [showTableModal, setShowTableModal] = useState(false)
  const [showZoomDialog, setShowZoomDialog] = useState(false)
  const [showEquationModal, setShowEquationModal] = useState(false)
  const [eqEditTarget, setEqEditTarget] = useState<{
    pos: number
    latex: string
    kind: 'inline' | 'block'
  } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null)
  const ctxSeq = useRef(0)
  useEffect(() => {
    window.desktop.armContextMenu?.()
    return window.desktop.onContextMenuRequest?.((req) => {
      setCtxMenu((prev) =>
        prev && prev.seq === req.seq
          ? {
              ...prev,
              spell: req.misspelledWord
                ? { word: req.misspelledWord, suggestions: req.suggestions }
                : null,
            }
          : prev,
      )
    })
  }, [])
  const [viewImage, setViewImage] = useState<string | null>(null)
  useEffect(() => window.desktop.onViewImage?.((src) => setViewImage(src)), [])
  const saveImageAs = useCallback((src: string) => void window.desktop.saveImageAs(src), [])
  const [showFontDialog, setShowFontDialog] = useState(false)
  const [showParaDialog, setShowParaDialog] = useState(false)
  const [showBsDialog, setShowBsDialog] = useState(false)
  const [showCellBsDialog, setShowCellBsDialog] = useState(false)
  /** 文字效果 dialog: the opening selection's effects, edited then applied as a mark patch */
  const [showTextEffects, setShowTextEffects] = useState(false)
  /** 拼音指南：要加注音的那段文字（打开对话框时从选区算出来） */
  const [rubyTarget, setRubyTarget] = useState<RubyTarget | null>(null)
  const [textEffectsInitial, setTextEffectsInitial] =
    useState<TextEffectsValue>(DEFAULT_TEXT_EFFECTS)
  /** 排序 dialog: what the selection offers as keys, captured on open */
  const [showSort, setShowSort] = useState(false)
  /** 显示格式 (Shift+F1): what formatting the caret carries */
  const [showReveal, setShowReveal] = useState(false)
  /** 自动图文集：新建/插入对话框与条目（localStorage） */
  const [autoTextDialog, setAutoTextDialog] = useState<{
    mode: 'new' | 'insert'
    suggestedName: string
  } | null>(null)
  const [autoTextEntries, setAutoTextEntries] = useState<AutoTextEntry[]>(loadAutoText)
  /** 断字 (settings.xml), 保存时写回；未声明时 null */
  const [hyphenation, setHyphenation] = useState<Hyphenation | null>(null)
  const [hyphenationDirty, setHyphenationDirty] = useState(false)
  /** 公式选项：session 内改过的 m:mathPr（null = 没动过，跟文档一致） */
  const [mathPrEdit, setMathPrEdit] = useState<MathPr | null>(null)
  /** 制表位对话框改过的文档默认制表位（twips）；null = 没动 */
  const [defaultTabStopEdit, setDefaultTabStopEdit] = useState<number | null>(null)
  const [showEquationOptions, setShowEquationOptions] = useState(false)
  /** 索引和目录…：目录/图表目录/索引/引文目录 */
  const [showIndexTables, setShowIndexTables] = useState(false)
  /** 标记引文（TA）/ 标记索引项（XE）的对话框 */
  const [citationTarget, setCitationTarget] = useState<{ text: string; at: number } | null>(null)
  const [indexEntryTarget, setIndexEntryTarget] = useState<{ text: string; at: number } | null>(
    null,
  )
  // 公式的文档级默认来自 settings.xml 的 m:mathPr；对话框改过的值优先（session 内）
  const mathPr: MathPr = mathPrEdit ?? doc?.parsed.mathPr ?? DEFAULT_MATH_PR
  // OMML 里没写 m:limLoc 的 n 元算子按文档默认摆上下限
  const [mathWrapTick, setMathWrapTick] = useState(0)
  useEffect(() => {
    setMathLimits(mathPr)
    setMathWrapRules(mathPr)
    const onWrap = () => setMathWrapTick((n) => n + 1)
    document.addEventListener(MATH_WRAP_CHANGED_EVENT, onWrap)
    return () => document.removeEventListener(MATH_WRAP_CHANGED_EVENT, onWrap)
  }, [mathPr])
  const [showHyphDialog, setShowHyphDialog] = useState(false)
  const [showAsianDialog, setShowAsianDialog] = useState(false)
  const [showAsianLayout, setShowAsianLayout] = useState(false)
  const [showFitText, setShowFitText] = useState(false)
  const [showDateTime, setShowDateTime] = useState(false)
  const [showDropCap, setShowDropCap] = useState(false)
  const [showColumnsDialog, setShowColumnsDialog] = useState(false)
  const [encloseTarget, setEncloseTarget] = useState<{ editor: Editor; target: EqLayoutTarget } | null>(null)
  const [showSizePosition, setShowSizePosition] = useState(false)
  const [manualHyphenation, setManualHyphenation] = useState<{ editor: Editor; dict: string } | null>(null)
  const [asianTypography, setAsianTypography] = useState<AsianTypography | null>(null)
  const [asianTypographyDirty, setAsianTypographyDirty] = useState(false)
  const [sortDialogScope, setSortDialogScope] = useState<SortScope | null>(null)
  /** label the reader gives a span they are withholding from the model */
  const [redactTarget, setRedactTarget] = useState<{
    from: number
    to: number
    seed: string
  } | null>(null)
  /** Word's table dialogs, shared by the ribbon, the right-click menu and the Table menu */
  const [tableDialog, setTableDialog] = useState<TableDialogKind | null>(null)
  const [tableGridlines, setTableGridlines] = useState(
    () => localStorage.getItem('aidocs.tableGridlines') === '1',
  )
  const toggleTableGridlines = useCallback(
    () =>
      setTableGridlines((on) => {
        localStorage.setItem('aidocs.tableGridlines', on ? '0' : '1')
        return !on
      }),
    [],
  )
  // section content width the table commands / dialogs fit the grid into (same formula as the ribbon)
  const tableSection = sections[activeSection]?.settings ?? section
  const tableSectionWidthPx = tableSection
    ? Math.max(
        1,
        (tableSection.pageWidth - tableSection.marginLeft - tableSection.marginRight) / 15,
      )
    : 624
  const [, forceRender] = useReducer((x: number) => x + 1, 0)
  const dirtyRef = useRef(false)
  /** Agent accessor：每次渲染后更新，页面桥 window.__docx.agentAccess() 读它 */
  const aiAccessRef = useRef<AiDocAccess>({})
  // serializes save(): overlapping saves (Cmd+S vs autosave timer vs blur) would
  // otherwise race on the write + reparse + setContent sequence
  const saveInFlightRef = useRef(false)
  // set when a save wrote successfully but the editor changed while it was in
  // flight, so the file on disk is already one step behind. save() still counts
  // as succeeded; callers that must not lose data (the close guard) save again.
  const saveIncompleteRef = useRef(false)

  const editorRef = useRef<Editor | null>(null)
  const zoteroControllerRef = useRef<ZoteroDocumentController | null>(null)
  const editor = useEditor({
    extensions: [...editorExtensions, GoBackExtension],
    content: { type: 'doc', content: [{ type: 'docParagraph' }] },
    editorProps: {
      // Word checks spelling as you type by default; user toggle in Review → Spelling.
      // useEditor re-applies these options on every render, so the value must
      // be the effective one or a re-render undoes the large-document override
      attributes: { class: 'doc-page', spellcheck: spellcheckActive ? 'true' : 'false' },
      // Word/web HTML cleanup: strip mso comments and <o:p>, unwrap <li><p>x</p></li>
      // (docListItem is an inline container; block-level p would shatter the list)
      transformPastedHTML: cleanPastedHtml,
      // plain-text paste takes the insertion point's formatting like typing
      // (Word Keep Text Only) — the default parser misses storedMarks (r172)
      clipboardTextParser: (text, $context, _plain, view) => pasteTextSlice(text, $context, view),
      handleDOMEvents: {
        paste: (_view, event) => {
          const html = event.clipboardData?.getData('text/html') ?? ''
          const armed = beginForeignPaste(html)
          stashPastePayload(
            armed
              ? {
                  html,
                  text: event.clipboardData?.getData('text/plain') ?? '',
                  mode: defaultPasteMode(),
                }
              : null,
          )
          return false
        },
      },
      // foreign-HTML paste, by the armed mode: 'source' fills runs that still
      // have no concrete font after the parse (generic-only family chains
      // like `sans-serif`) with the insertion point's font slots (r181);
      // 'merge' formats the whole fragment like typing at the insertion
      // point, keeping emphasis and structure; 'text' passes through — the
      // handlePaste reroute below sends it down the plain-text lane
      transformPasted: (slice, view) => {
        // A pasted block must get a fresh blockId; keeping the copied one would
        // let two blocks claim the same saved-file coordinate.
        slice = new PmSlice(
          Fragment.fromArray(
            slice.content.content.map((node) =>
              'blockId' in node.attrs
                ? node.type.create(
                    { ...node.attrs, blockId: null },
                    node.content,
                    node.marks,
                  )
                : node,
            ),
          ),
          slice.openStart,
          slice.openEnd,
        )
        const mode = consumeForeignPaste()
        if (!mode || mode === 'text') return slice
        const schema = view.state.schema
        const markType = schema.marks.docTextStyle
        if (!markType) return slice
        const marks = view.state.storedMarks ?? view.state.selection.$from.marks()
        if (mode === 'merge') {
          return new PmSlice(
            mergeFormattingFragment(
              slice.content,
              schema,
              caretStyleMark(marks, schema),
              caretParaFormat(view.state.selection.$from, schema),
            ),
            slice.openStart,
            slice.openEnd,
          )
        }
        const slots = caretFontSlots(marks, markType)
        if (!slots) return slice
        return new PmSlice(
          fillMissingRunFonts(slice.content, slots, schema),
          slice.openStart,
          slice.openEnd,
        )
      },
      // image files dragged from the OS (or a browser) land as inline pictures
      // at the drop point, like Word; other drops keep the default handling
      handleDrop: (_view, event) => {
        const ed = editorRef.current
        const files = imageFilesFromDataTransfer(event.dataTransfer)
        if (!ed || files.length === 0) return false
        return insertImageFilesAtCoords(ed, files, { left: event.clientX, top: event.clientY })
      },
      // clipboard images (screenshots/copied images): become inline images; mixed content
      // with HTML still uses default parsing (text in the HTML takes priority)
      handlePaste: (view, event) => {
        const data = event.clipboardData
        if (!data) return false
        const html = data.getData('text/html')
        // text-mode foreign paste (default setting or chip choice): the whole
        // payload goes down the plain-text lane, formatting like typing
        if (takeTextReroute()) {
          const plain = data.getData('text/plain') || htmlFallbackText(html)
          if (plain) {
            const slice = pasteTextSlice(plain, view.state.selection.$from, view)
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
            return true
          }
        }
        // a lone unformatted spreadsheet cell is a text paste (the r146 unwrap
        // turns it into text) and takes the insertion point's formatting like
        // typing (r172) — the HTML lanes below keep no marks for it and would
        // land it in the theme font (r176: Sheets cell → Docs pasted as Aptos)
        if (html) {
          const cellText = singleCellPasteText(html)
          if (cellText !== null) {
            const slice = pasteTextSlice(cellText, view.state.selection.$from, view)
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
            return true
          }
        }
        // web-copied images (r139): "Copy image" in a browser puts a bitmap +
        // an <img src="http..."> HTML fragment + often the URL as text/plain
        // on the clipboard. Detect image-only HTML so the bitmap wins over
        // text parsing, and so a bitmap-less copy can fetch the referenced
        // image instead of pasting nothing (our parse rules are data:-only).
        let htmlImgSrcs: string[] = []
        let htmlHasText = false
        if (html) {
          try {
            const imgDom = new window.DOMParser().parseFromString(html, 'text/html')
            htmlImgSrcs = [...imgDom.querySelectorAll('img')]
              .map((img) => img.getAttribute('src') ?? '')
              .filter(Boolean)
            htmlHasText = (imgDom.body.textContent ?? '').trim().length > 0
          } catch {
            /* unparseable html: treat as not-an-image copy */
          }
        }
        // remote-only: in-app data: copies carry data-image-meta and must keep
        // going through the DocProtected parse rules (size/align/wrap round-trip
        // preserved); only web copies divert to bitmap/fetch handling
        const imageOnlyHtml =
          htmlImgSrcs.length > 0 &&
          !htmlHasText &&
          htmlImgSrcs.every((src) => /^https?:\/\//i.test(src))
        // pasting block HTML onto an empty paragraph: replace wholesale (ProseMirror's default
        // first-block merge would demote headings to body text; Word keeps the source block format on empty paragraphs)
        const { $from, empty: selEmpty } = view.state.selection
        if (
          !imageOnlyHtml &&
          html &&
          selEmpty &&
          $from.parent.isTextblock &&
          $from.parent.content.size === 0 &&
          $from.depth === 1
        ) {
          try {
            const dom = new window.DOMParser().parseFromString(cleanPastedHtml(html), 'text/html')
            const parsed = PmDOMParser.fromSchema(view.state.schema).parse(dom.body)
            if (parsed.content.childCount > 0) {
              // this lane re-parses and dispatches itself, bypassing
              // transformPasted — apply the armed paste mode to foreign
              // fragments here too (r181; the empty paragraph's pilcrow
              // memory lives in storedMarks, caret-marks.ts)
              let content = parsed.content
              if (isForeignPasteHtml(html)) {
                const schema = view.state.schema
                const markType = schema.marks.docTextStyle
                const marks = view.state.storedMarks ?? $from.marks()
                if (lastForeignPasteMode() === 'merge') {
                  content = mergeFormattingFragment(
                    content,
                    schema,
                    caretStyleMark(marks, schema),
                    caretParaFormat($from, schema),
                  )
                } else {
                  const slots = markType ? caretFontSlots(marks, markType) : null
                  if (slots) content = fillMissingRunFonts(content, slots, schema)
                }
              }
              view.dispatch(view.state.tr.replaceWith($from.before(1), $from.after(1), content))
              return true
            }
          } catch {
            /* fall back to default paste on parse failure */
          }
        }
        const imageFile = [...data.items]
          .find((item) => item.type.startsWith('image/'))
          ?.getAsFile()
        const text = data.getData('text/plain')
        // image-only copies keep the bitmap even when text/plain carries the
        // source URL (browser "Copy image" does that) — Word pastes the picture
        if (imageFile && (!text.trim() || imageOnlyHtml)) {
          const reader = new FileReader()
          reader.onload = () => {
            const ed = editorRef.current
            if (ed && typeof reader.result === 'string') {
              void insertImageFromDataUrl(ed, reader.result, 'Image (pasted)')
            }
          }
          reader.readAsDataURL(imageFile)
          return true
        }
        // bitmap-less web image copy: fetch the referenced image(s) through the
        // hardened main-process fetcher (SSRF-guarded, CDN headers) and insert
        if (!imageFile && imageOnlyHtml) {
          void (async () => {
            for (const src of htmlImgSrcs.slice(0, 10)) {
              const ed = editorRef.current
              if (!ed) return
              const fetched = await window.desktop.fetchImage(src)
              if (fetched) {
                await insertImageFromDataUrl(
                  ed,
                  `data:${fetched.mime};base64,${fetched.base64}`,
                  'Image (pasted)',
                )
              }
            }
          })()
          return true
        }
        // text/plain-only Markdown (code blocks, terminals, .md files, LLM
        // output): convert and insert as formatted content instead of literal
        // "## Heading" / "**bold**" characters
        if (!html && text) {
          const markdownHtml = markdownPasteHtml(text)
          if (markdownHtml !== null) {
            try {
              // cleanPastedHtml unwraps <li><p>…</p></li> from loose lists —
              // docListItem only allows inline content and would shatter them.
              const dom = new window.DOMParser().parseFromString(
                cleanPastedHtml(markdownHtml),
                'text/html',
              )
              const parser = PmDOMParser.fromSchema(view.state.schema)
              if (
                selEmpty &&
                $from.parent.isTextblock &&
                $from.parent.content.size === 0 &&
                $from.depth === 1
              ) {
                // same wholesale replace as block HTML onto an empty paragraph
                const parsed = parser.parse(dom.body)
                if (parsed.content.childCount > 0) {
                  view.dispatch(
                    view.state.tr.replaceWith($from.before(1), $from.after(1), parsed.content),
                  )
                  return true
                }
              } else {
                view.dispatch(
                  view.state.tr.replaceSelection(parser.parseSlice(dom.body)).scrollIntoView(),
                )
                return true
              }
            } catch {
              /* fall back to default literal paste on parse failure */
            }
          }
        }
        return false
      },
    },
    onSelectionUpdate: () => forceRender(),
    // typing in the main document takes ribbon routing back from any textbox
    onFocus: () => setActiveSubEditor(null),
    onUpdate: () => {
      dirtyRef.current = true
      forceRender()
    },
  })

  // every header/footer consumer (strips, gaps, heights, preview, AI, save) reads
  // through one resolver, so pending edits, Link to Previous and inheritance agree
  // the section list as Word sees it right now: a deleted break paragraph merges its
  // section into the next, pending breaks are already in `sections`. Derived from the
  // document itself (not the paint-time measurement), so a strip edit lands in the right
  // slot even before the canvas has re-measured
  const hfSectionsMemoRef = useRef<SectionInfo[] | null>(null)
  const hfSections = useMemo(() => {
    if (!editor || sections.length <= 1) return sections
    const present: Array<{ docxIndex: number }> = []
    editor.state.doc.forEach((node) => {
      const di = node.attrs?.docxIndex
      if (typeof di === 'number') present.push({ docxIndex: di })
    })
    const next = liveSections(sections, present as BlockBox[], undefined, delSectBreaks)
    // every transaction re-runs this memo, and a streaming open appends a
    // chunk per frame: a fresh array per chunk re-ran the pagination effect
    // (a synchronous whole-document pass each) for every chunk. Unchanged
    // content keeps the previous identity.
    const prev = hfSectionsMemoRef.current
    if (prev && sameSectionInfos(prev, next)) return prev
    hfSectionsMemoRef.current = next
    return next
    // docVersion: the doc identity is what changes, and it is not a React value
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, sections, delSectBreaks, docVersion])
  const hfState = useMemo<HfSectionState>(
    () => ({
      sections: hfSections,
      edits: sectionHfEdits,
      links: hfLinks,
      docStrips: { header, footer, variants: hfVariants },
      parsed: doc?.parsed ?? null,
    }),
    [hfSections, sectionHfEdits, hfLinks, header, footer, hfVariants, doc],
  )
  const hfResolveAt = useCallback(
    (si: number, kind: 'header' | 'footer', variant: HfView) =>
      resolveHf(hfState, si, kind, variant),
    [hfState],
  )
  const hfValueAt = useCallback(
    (si: number, kind: 'header' | 'footer', variant: HfView) =>
      resolveHf(hfState, si, kind, variant).value,
    [hfState],
  )
  const hfLinkedAt = (si: number, kind: 'header' | 'footer', variant: HfView) =>
    hfLinked(hfState, si, kind, variant)
  const lastSectionIdx = Math.max(0, hfSections.length - 1)
  const shownHeader = hfValueAt(0, 'header', headerAreaView)
  const shownFooter = hfValueAt(lastSectionIdx, 'footer', footerAreaView)
  /** images of the strip an edge area shows (logos etc., display-only; floating shapes render separately) */
  const hfImagesOf = (kind: 'header' | 'footer') =>
    hfResolveAt(
      kind === 'header' ? 0 : lastSectionIdx,
      kind,
      kind === 'header' ? headerAreaView : footerAreaView,
    ).images?.filter((img) => !img.floating)
  /**
   * Write an edit made on section `si`'s strip to the part that owns it. `ownerAtOpen`
   * (the owner when the editor opened) refuses a write whose owner moved to an earlier
   * section meanwhile: Link to Previous under an open editor must not overwrite the
   * strip it reconnects to.
   */
  const commitHfAt = (
    si: number,
    kind: 'header' | 'footer',
    variant: HfView,
    next: HeaderFooter,
    ownerAtOpen?: number,
  ): boolean => {
    const target = hfCommitTarget(hfState, si, kind, variant, ownerAtOpen)
    if (!target) return false
    // functional: two commits in one turn (Remove Page Numbers on both strips, an
    // editor exit racing an AI set) must both land
    setSectionHfEdits((m) => ({ ...m, [target.key]: next }))
    return true
  }
  const setHfLink = (si: number, kind: 'header' | 'footer', variant: HfView, on: boolean) => {
    if (
      on &&
      !window.confirm(t(kind === 'header' ? 'appHfLinkConfirmHeader' : 'appHfLinkConfirmFooter'))
    )
      return
    // the open editor holds the strip being discarded: it must not commit it anywhere
    if (on) hfEditorRef.current?.discard()
    if (!withHfLink(hfState, si, kind, variant, on)) return
    setSectionHfEdits(
      (m) => withHfLink({ ...hfState, edits: m }, si, kind, variant, on)?.edits ?? m,
    )
    setHfLinks((l) => withHfLink({ ...hfState, links: l }, si, kind, variant, on)?.links ?? l)
  }
  const setHfDistance = (si: number, kind: 'header' | 'footer', twips: number) => {
    // `si` indexes the live list; the saved list (what the save rewrites) is matched by its break paragraph
    const live = hfSections[si]
    const saved = live ? sections.findIndex((s) => s.lastBlockIndex === live.lastBlockIndex) : -1
    const cur = (saved >= 0 ? sections[saved].settings : undefined) ?? section
    if (!cur) return
    const next = { ...cur, [kind === 'header' ? 'headerDist' : 'footerDist']: twips }
    if (saved >= 0)
      setSections((prev) => prev.map((s, i) => (i === saved ? { ...s, settings: next } : s)))
    if (sections.length <= 1 || saved < 0 || saved === sections.length - 1) {
      setSection(next)
      setSectionDirty(true)
    } else setSectionsDirty((d) => (d.includes(saved) ? d : [...d, saved]))
  }

  // textbox sub-editors: re-render the ribbon on focus/selection changes and
  // mark the document dirty when their content changes
  useEffect(
    () =>
      subscribeSubEditorState((docChanged) => {
        if (docChanged) dirtyRef.current = true
        forceRender()
      }),
    [],
  )

  useEffect(() => {
    void window.desktop.getRecentFiles().then(setRecent)
    const loadSettings = () => void window.desktop.getAiSettings().then(setSettings)
    loadSettings()
    return window.desktop.onAiSettingsChanged?.(loadSettings)
  }, [])


  useEffect(() => {
    localStorage.setItem('aidocs.showNav', showNav ? '1' : '0')
  }, [showNav])

  const spellcheckWasOn = useRef(spellcheckActive)
  const respellKickBusy = useRef(false)
  // bumped by the context menu after Add to Dictionary / a language change:
  // the session checker is updated but existing squiggles only refresh on typing
  const [respellNonce, setRespellNonce] = useState(0)
  const respellNonceSeen = useRef(0)
  // spell-diag trace: squiggle losses in the field are intermittent and
  // platform-bound, so the toggle/kick lifecycle leaves a line in
  // userData/spell-diag.log for support to collect (never breaks the app)
  const spellDiag = (line: string) => {
    try {
      window.desktop.spellDiag?.(line)
    } catch {
      /* diagnostics only */
    }
  }
  useEffect(() => {
    let cancelRespellKick = () => {}
    setSpellcheckEnabled(spellcheck)
    spellDiag(
      `toggle spellcheck=${spellcheckActive} platform=${navigator.platform} composing=${editor.view.composing}`,
    )
    // setOptions (not a direct DOM write): ProseMirror re-applies editorProps
    // attributes on every updateState, so only the props route sticks
    editor.setOptions({
      editorProps: {
        ...editor.options.editorProps,
        attributes: {
          ...(editor.options.editorProps.attributes as Record<string, string>),
          spellcheck: spellcheckActive ? 'true' : 'false',
        },
      },
    })
    // Blink only respells an editable as a consequence of real (trusted)
    // typing of a word-committing character inside it. A retest ruled
    // everything else out pixel by pixel: attribute flips, focus cycles (the
    // first attempt at this fix), script or execCommand edits, fresh DOM
    // nodes, session spellchecker kicks, synthetic clicks and arrow keys —
    // even a typed zero-width space — existing typos stay unmarked. So on the
    // re-enable transition, have the main process type one trusted space at
    // the caret and remove it again by script (a trusted Backspace would work
    // too, but its deletion re-suppresses the caret paragraph's markers).
    // ProseMirror must not see any of it: its DOM observer is paused (no
    // transaction, no history entry, no dirty flag) and a capture-phase key
    // shield keeps its keymap and other key handlers out of the round trip —
    // the same shield also tells us when the keystroke has actually landed.
    const respellRequested = respellNonce !== respellNonceSeen.current
    if (spellcheckActive && (!spellcheckWasOn.current || respellRequested)) {
      let attempts = 0
      // cancel a pending retry/rAF if the effect re-runs (another off/on) or the
      // component unmounts — two overlapping kick chains would each pause the DOM
      // observer and install the key shield, swallowing keystrokes twice
      let cancelled = false
      let rafId = 0
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      cancelRespellKick = () => {
        cancelled = true
        if (rafId) cancelAnimationFrame(rafId)
        if (retryTimer !== undefined) clearTimeout(retryTimer)
      }
      const runKick = () => {
        if (cancelled) return
        const view = editor.view
        const dom = view.dom
        if (!dom.isConnected) return spellDiag('kick abandoned: editor gone')
        if (!spellcheckActiveRef.current) return spellDiag('kick canceled: toggled off again')
        // a live IME composition (French dead keys, CJK input) or an in-flight
        // kick used to make the re-enable return silently, so existing typos
        // were never re-marked (one "the toggle worked only once" path).
        // Retry for a few seconds instead of dropping the kick.
        if (view.composing || respellKickBusy.current) {
          spellDiag(
            `kick deferred composing=${view.composing} busy=${respellKickBusy.current} attempt=${attempts}`,
          )
          if (attempts++ < 8) retryTimer = setTimeout(runKick, 600)
          else spellDiag('kick gave up after retries')
          return
        }
        respellKickBusy.current = true
        spellDiag('kick start')
        const sub = getActiveSubEditor()
        const prev = document.activeElement as HTMLElement | null
        // the caret can sit pages away from the viewport (last edit position);
        // focusing and typing there scrolls it into view and the toggle
        // "jumps to another page". Pin the scroller
        // for the whole round trip: the reset runs inside the scroll event,
        // before paint, so no jump ever shows.
        const scroller = scrollContainerRef.current
        const pinTop = scroller?.scrollTop ?? 0
        const pinLeft = scroller?.scrollLeft ?? 0
        const pinScroll = () => {
          if (!scroller) return
          if (scroller.scrollTop !== pinTop) scroller.scrollTop = pinTop
          if (scroller.scrollLeft !== pinLeft) scroller.scrollLeft = pinLeft
        }
        scroller?.addEventListener('scroll', pinScroll, true)
        view.focus() // puts the DOM caret where the state says it is
        const sel = window.getSelection()
        // typing over a range would replace it — kick from a caret instead;
        // view.focus() below restores the real selection from PM state after
        if (sel && !sel.isCollapsed) sel.collapseToEnd()
        // the kick inserts exactly one space at the caret; snapshot the caret
        // text node so the scrub can restore it byte-identically
        const caretNode = sel?.anchorNode
        const caretText = caretNode instanceof Text ? caretNode : null
        const caretData = caretText?.data ?? null
        let sawKick = false
        let kickDown = false
        let kickPress = false
        // shield: PM's keymap must not see the kick, and the user's own keys
        // must not mutate the DOM while the observer is paused (the dwell
        // below makes that window user-noticeable on Windows) — swallow them.
        // Exactly one space keydown and the keypress it produces pass (the
        // kick); a later user space would land behind PM's back too
        const shield = (e: KeyboardEvent) => {
          let pass = false
          if (e.key === ' ') {
            if (e.type === 'keydown' && !kickDown) pass = kickDown = true
            else if (e.type === 'keypress' && !kickPress) pass = kickPress = true
          }
          if (pass && e.type === 'keypress') sawKick = true
          else if (!pass) e.preventDefault()
          e.stopPropagation()
        }
        document.addEventListener('keydown', shield, true)
        document.addEventListener('keypress', shield, true)
        const observer = (
          view as unknown as { domObserver: { stop: () => void; start: () => void } }
        ).domObserver
        observer.stop()
        const scrub = () => {
          // caret in a text node: remove exactly the one inserted character.
          // deleteData keeps the node's other spell markers alive — a whole
          // `data` reassignment would wipe the paragraph's fresh squiggles.
          if (caretText && caretData !== null && caretText.data !== caretData) {
            const now = caretText.data
            if (now.length === caretData.length + 1) {
              let i = 0
              while (i < caretData.length && now[i] === caretData[i]) i++
              caretText.deleteData(i, 1)
            }
            if (caretText.data !== caretData) caretText.data = caretData
            return
          }
          // the space landed elsewhere: Blink canonicalizes the insertion point
          // (end of a link, mark boundary, empty paragraph) into a sibling or
          // fresh text node — the caret it left sits right after the space
          if (!sawKick) return
          const after = window.getSelection()
          const node = after?.anchorNode
          if (!(node instanceof Text) || !after || after.anchorOffset === 0) return
          if (node === caretText) return
          const ch = node.data[after.anchorOffset - 1]
          if (ch === ' ' || ch === '\u00a0') node.deleteData(after.anchorOffset - 1, 1)
        }
        void window.desktop
          .respellKick()
          .catch(() => undefined)
          .then(async () => {
            try {
              // the IPC can resolve before the input pipeline delivers the
              // keystroke — wait for the shield to see it (or give up quietly:
              // a kick that never landed left nothing to scrub)
              const deadline = Date.now() + 800
              while (!sawKick && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 30))
              }
              // Blink respells from an idle task and drops the answer if the text
              // changed meanwhile: scrub behind the task and the checker's reply
              if (sawKick) {
                await new Promise<void>((r) => {
                  if (typeof requestIdleCallback === 'function')
                    requestIdleCallback(() => r(), { timeout: 400 })
                  else setTimeout(r, 250)
                })
                await new Promise((r) => setTimeout(r, /win/i.test(navigator.platform) ? 900 : 150))
              }
              scrub()
            } finally {
              // a throw anywhere above must not leave the DOM observer stopped,
              // the capture-phase key shield swallowing the user's keystrokes,
              // or the busy latch held — any of those outlives the toggle and
              // reads as "spellcheck died for good, even new typing").
              observer.start()
              document.removeEventListener('keydown', shield, true)
              document.removeEventListener('keypress', shield, true)
              respellKickBusy.current = false
              spellDiag(`kick done landed=${sawKick}`)
              // the kick already focused the main editor and collapsed the
              // range, so the selection/textbox-routing/focus resync must run
              // whenever the editor is still live — including a still-mounted
              // re-toggle (cancelled) — or the user is left typing in the body
              // with a dropped selection. Only a detached/destroyed view (where
              // focus would throw) is skipped.
              if (dom.isConnected) {
                view.focus() // resync the DOM selection from PM state
                // ribbon toggle during textbox editing: keep the routing and
                // hand the keyboard back where it was — typing must not replace
                // the box
                if (sub) {
                  setActiveSubEditor(sub)
                  if (prev && prev !== dom) prev.focus({ preventScroll: true })
                }
                // unpin after the focus resync so its selection scroll is caught too
                pinScroll()
              }
              // always drop the pin listener, even on a torn-down round trip
              scroller?.removeEventListener('scroll', pinScroll, true)
            }
          })
      }
      rafId = requestAnimationFrame(runKick)
    }
    spellcheckWasOn.current = spellcheckActive
    respellNonceSeen.current = respellNonce
    return () => cancelRespellKick()
  }, [editor, spellcheck, spellcheckActive, respellNonce])

  // Ctrl/⌘+wheel zoom: Chromium delivers a trackpad pinch as ctrlKey wheel
  // events with small fractional deltas (kept continuous), while a mouse notch
  // steps ten percentage points. Must be non-passive to preventDefault.
  // The viewport point under the cursor is stashed for the zoom layout effect
  // below so the content there stays put (public #238); set only when the zoom
  // actually changes, else a clamped tick would leave a stale anchor behind.
  const zoomAnchorRef = useRef<{ vx: number; vy: number } | null>(null)
  useEffect(() => {
    const zoomWheel = createZoomWheelClassifier()
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      if (!(e.target as HTMLElement | null)?.closest?.('.editor-scroll')) return
      e.preventDefault()
      const intent = zoomWheel.feed(e, e.timeStamp)
      if (!intent) return
      const rect = scrollContainerRef.current?.getBoundingClientRect()
      const anchor = rect ? { vx: e.clientX - rect.left, vy: e.clientY - rect.top } : null
      setZoom((z) => {
        const next = nextDocsZoom(z, intent, e.deltaY)
        if (next !== z) zoomAnchorRef.current = anchor
        return next
      })
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

  // Keep the document point under the anchor (cursor for wheel zoom, viewport
  // center otherwise) fixed across a zoom change. Runs after the zoomed layout
  // is committed, so the page box is read post-zoom and the pre-zoom box is
  // derived from it: CSS zoom scales the box linearly, the top edge is a fixed
  // scroller padding, and `.doc-zoom` is margin-auto centered until it overflows.
  // The pre-zoom scroll offsets come from the last scroll event: a zoom-out can
  // shrink the overflow and clamp them before this effect gets to read them.
  const scrollPosRef = useRef({ left: 0, top: 0 })
  const prevZoomRef = useRef(zoom)

  // ---- protection enforcement (Review > Protect Document) ----
  const editRestriction = protection?.enforced ? protection.edit : null
  /** modify password set but not entered: honor-system write lock, document read-only */
  const writeLocked = !!writeProtection?.hash && !modifyUnlocked
  /** body is read-only (readOnly/forms/comments restriction or write lock) */
  const isProtected =
    writeLocked ||
    editRestriction === 'readOnly' ||
    editRestriction === 'forms' ||
    editRestriction === 'comments'
  /** comments restriction: body read-only but adding comments stays allowed */
  const commentsAllowed = !writeLocked && editRestriction === 'comments'
  /**
   * Read-only protection with regions open to everyone (Word's editing
   * exceptions): those regions stay editable and highlighted.
   */
  const permRegionsActive = useMemo(
    () =>
      !writeLocked &&
      editRestriction === 'readOnly' &&
      !!doc?.parsed.blocks.some(
        (block) =>
          block.permEditable === true ||
          !!block.table?.rows.some((row) => row.some((cell) => cell.permEditable === true)),
      ),
    [writeLocked, editRestriction, doc],
  )
  /** trackedChanges restriction: editing allowed, revision recording forced on */
  const trackChangesForced = !writeLocked && editRestriction === 'trackedChanges'

  // the trackedChanges restriction keeps the recorder on (the ribbon toggle is disabled)
  useEffect(() => {
    if (trackChangesForced && !trackChanges) setTrackChanges(true)
  }, [trackChangesForced, trackChanges])

  // Read Mode / Protect Document: the document becomes read-only; Esc leaves Read Mode.
  // A phased open stays editable (the append boundary is guarded by
  // StreamingTailGuardExtension; saves wait for the full content).
  useEffect(() => {
    if (!editor) return
    setEditorEditable(editor, !readMode && (!isProtected || permRegionsActive))
    setPermRegionsEnabled(editor, !readMode && permRegionsActive)
    if (!readMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setReadMode(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editor, readMode, isProtected, permRegionsActive])

  useEffect(() => (editor ? onEditableChange(editor, forceRender) : undefined), [editor])

  // a copy made in a saved document can be pasted elsewhere as a link to it
  useEffect(() => {
    if (!editor) return
    return offerCopiesAsLinkSource(editor, () => !!fileCtxRef.current.doc?.filePath)
  }, [editor])
  useEffect(() => {
    if (editor) setMathClipboardDocument(editor, doc?.parsed.blocks ?? [])
  }, [editor, doc])

  // comment metadata rides PM undo/redo: deleted comments come back whole,
  // undo of an add removes them again (Word parity)
  useEffect(() => {
    if (!editor) return
    return attachCommentUndoSync(
      editor,
      () => commentsLiveRef.current,
      (entries) => {
        setComments(entries)
        setCommentsDirty(true)
      },
    )
  }, [editor, setComments])

  // 取消组合「文件里的组合」要原文件块（w:group 的 XML），打开/存盘后跟着换
  useEffect(() => {
    setGroupFileBlocks(doc?.parsed.blocks ?? [])
  }, [doc])

  // Track Changes: the recorder plugin reads its toggle from extension storage
  useEffect(() => {
    if (!editor) return
    const storage = editor.storage.trackChanges as TrackChangesStorage
    storage.enabled = trackChanges
    storage.author = authorName()
    return onAuthorNameChanged(() => {
      storage.author = authorName()
    })
  }, [editor, trackChanges])

  // Outline view: fold/expand headings in the page (Word View → Outline).
  useEffect(() => {
    if (!editor) return
    editor.commands.setOutlineViewActive(viewMode === 'outline')
  }, [editor, viewMode])

  // Heading folds stop at a section's last paragraph; their triangles use localized labels.
  useEffect(() => {
    if (!editor) return
    const storage = editor.storage.headingCollapse
    if (!storage) return
    storage.sectionEnds = new Set(sections.slice(0, -1).map((s) => s.lastBlockIndex))
    storage.labels = { expand: t('appHeadingExpand'), collapse: t('appHeadingCollapse') }
    if (headingCollapseKey.getState(editor.state)?.collapsed.length)
      editor.view.dispatch(
        editor.state.tr
          .setMeta(headingCollapseKey, { refresh: true })
          .setMeta('addToHistory', false),
      )
  }, [editor, sections, lang])

  // Story view: one column of text, document formatting hidden. Focus dims
  // everything but the caret's sentence, inside the view only.
  useEffect(() => {
    if (!editor) return
    editor.commands.setStoryViewActive(viewMode === 'story')
    editor.commands.setStoryViewFocus(storyFocus && viewMode === 'story')
  }, [editor, viewMode, storyFocus])

  // 进入写作视图时记住原来的视图，Leave Story（和 Esc）回到那里
  const viewBeforeStoryRef = useRef<ViewMode>('print')
  useEffect(() => {
    if (viewMode === 'story') {
      if (viewBeforeStoryRef.current !== 'story') setStoryReturnView(viewBeforeStoryRef.current)
      viewBeforeStoryRef.current = 'story'
    } else {
      viewBeforeStoryRef.current = viewMode
    }
  }, [viewMode])

  // Esc 退出写作视图：被字体选择器 / 链接对话框用掉的 Esc 不算
  // （storyEscLeavesView 只在没有浮层接管时才认这个 Esc）
  useEffect(() => {
    if (viewMode !== 'story') return
    const onKey = (e: KeyboardEvent) => {
      if (storyFontOpen && storyEscLeavesView(e, false)) {
        setStoryFontOpen(false)
        return
      }
      if (!storyEscLeavesView(e, !!(showLinkModal || ctxMenu || storyFontOpen))) return
      setViewMode(storyReturnView)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewMode, showLinkModal, ctxMenu, storyFontOpen, storyReturnView])

  // Track Changes Options: application preference, never written into the document.
  const tcOptionsStyle = useMemo(() => trackChangesOptionsCss(tcOptions), [tcOptions])
  useEffect(() => {
    saveTrackChangesOptions(tcOptions)
    trackChangesOptionsState.current = tcOptions
    if (!editor) return
    const storage = editor.storage.trackChanges as TrackChangesStorage
    storage.trackFormatting = tcOptions.trackFormatting
    storage.trackMoves = tcOptions.trackMoves
  }, [tcOptions, editor])
  const storyRevisions = useMemo<StoryRevision[]>(() => {
    if (!editor || !doc) return []
    const pmDoc = editor.state.doc
    return [
      ...collectHfRevisions(hfState),
      ...collectTextboxRevisions(pmDoc),
      ...collectNoteRevisions(pmDoc, 'footnote', footnotes),
      ...collectNoteRevisions(pmDoc, 'endnote', endnotes),
    ]
  }, [editor, doc, hfState, footnotes, endnotes, revisions])
  const allRevisions = useMemo(
    () => (storyRevisions.length ? [...revisions, ...storyRevisions] : revisions),
    [revisions, storyRevisions],
  )
  const handleStoryRevision = useCallback(
    (mode: 'accept' | 'reject', target: StoryRevision): void => {
      const live = liveStoryRevision(storyRevisions, target)
      if (!live) return
      const loc = live.story
      if (loc.kind === 'footnote' || loc.kind === 'endnote') {
        const current = loc.kind === 'footnote' ? footnotes : endnotes
        const next = resolveNotes(current, [loc], mode)
        if (loc.kind === 'footnote') setFootnotes(next)
        else setEndnotes(next)
        setNotesDirty(true)
        return
      }
      if (loc.hf) {
        const { section: si, kind, variant } = loc.hf
        let value = ownHf(hfState, si, kind, variant)?.value
        if (!value) return
        let pending = Object.values(hfState.edits).includes(value)
        const open = hfEditingRef.current
        const handle = hfEditorRef.current
        if (handle && open && open.kind === kind && open.section === si) {
          const typed = handle.changed()
          handle.discard()
          if (typed) {
            value = typed
            pending = true
          }
        }
        const next = resolveHfValue(value, [loc], mode, pending, false)
        commitHfAt(si, kind, variant, next)
        return
      }
      if (loc.textbox && editor) {
        const tr = editor.state.tr.setMeta(TRACK_IGNORE, true)
        const node = tr.doc.nodeAt(loc.textbox.pos)
        const boxes = node?.attrs?.textboxes as unknown[] | undefined
        if (!node || !boxes) return
        tr.setNodeMarkup(loc.textbox.pos, undefined, {
          ...node.attrs,
          textboxes: resolveTextboxes(boxes as never, [loc], mode),
        })
        if (tr.docChanged) editor.view.dispatch(tr)
      }
    },
    [storyRevisions, footnotes, endnotes, hfState, commitHfAt, editor],
  )
  const handleStoryBulk = useCallback(
    (
      mode: 'accept' | 'reject',
      author?: string,
      keep?: (rev: RevisionRange) => boolean,
    ): void => {
      // 审阅窗格的筛选（隐藏作者 / 插入删除 / 格式）由窗格算成 keep：故事修订不
      // 在正文坐标里，正文循环的过滤对它不生效，只能在这里再叠一次。
      const all = storyRevisions.filter((r) =>
        keep ? keep(r as unknown as RevisionRange) : !author || r.author === author,
      )
      if (all.length === 0) return
      for (const kind of ['footnote', 'endnote'] as const) {
        const targets = all.filter((r) => r.story.kind === kind).map((r) => r.story)
        if (targets.length === 0) continue
        const current = kind === 'footnote' ? footnotes : endnotes
        const next = resolveNotes(current, targets, mode, true)
        if (kind === 'footnote') setFootnotes(next)
        else setEndnotes(next)
        setNotesDirty(true)
      }
      const slots = new Map<string, StoryRevision[]>()
      for (const r of all) {
        const hf = r.story.hf
        if (!hf) continue
        const key = `${hf.section}:${hf.kind}:${hf.variant}`
        slots.set(key, [...(slots.get(key) ?? []), r])
      }
      for (const revs of slots.values()) {
        const hf = revs[0]!.story.hf!
        let value = ownHf(hfState, hf.section, hf.kind, hf.variant)?.value
        if (!value) continue
        let pending = Object.values(hfState.edits).includes(value)
        const open = hfEditingRef.current
        const handle = hfEditorRef.current
        if (handle && open && open.kind === hf.kind && open.section === hf.section) {
          const typed = handle.changed()
          handle.discard()
          if (typed) {
            value = typed
            pending = true
          }
        }
        const next = resolveHfValue(
          value,
          revs.map((r) => r.story),
          mode,
          pending,
          true,
        )
        commitHfAt(hf.section, hf.kind, hf.variant, next)
      }
      if (editor) {
        const tr = editor.state.tr.setMeta(TRACK_IGNORE, true)
        const byPos = new Map<number, StoryRevision[]>()
        for (const r of all) {
          const box = r.story.textbox
          if (!box) continue
          byPos.set(box.pos, [...(byPos.get(box.pos) ?? []), r])
        }
        for (const [pos, revs] of byPos) {
          const node = tr.doc.nodeAt(pos)
          const boxes = node?.attrs?.textboxes as unknown[] | undefined
          if (!node || !boxes) continue
          tr.setNodeMarkup(pos, undefined, {
            ...node.attrs,
            textboxes: resolveTextboxes(boxes as never, revs.map((r) => r.story), mode),
          })
        }
        if (tr.docChanged) editor.view.dispatch(tr)
      }
    },
    [storyRevisions, footnotes, endnotes, hfState, commitHfAt, editor],
  )
  const revisionAuthorNames = useMemo(
    () => [...new Set(allRevisions.map((r) => r.author))],
    [allRevisions],
  )
  // Show Markup → Specific People：被取消勾选的作者在文档里也按“已接受”渲染
  const revisionAuthorCss = useMemo(
    () => revisionAuthorCssFor(revisionAuthorNames, revisionFilter.hiddenAuthors),
    [revisionAuthorNames, revisionFilter.hiddenAuthors],
  )

  // Formatting marks: section-break chips need the section table, so the App syncs it.
  useEffect(() => {
    if (!editor) return
    editor.view.dispatch(
      editor.state.tr
        .setMeta(formattingMarksPluginKey, { on: showMarks, breaks: sectionBreakMap(sections) })
        .setMeta('addToHistory', false),
    )
  }, [editor, showMarks, sections])

  // forms protection locks the body but the form's own checkboxes stay
  // clickable; Read Mode and a still-loading document keep them read-only
  useEffect(() => {
    if (!editor) return
    editor.storage.checkboxToggle.formsFill =
      !writeLocked && editRestriction === 'forms' && !readMode && !docLoading
  }, [editor, writeLocked, editRestriction, readMode, docLoading])

  // window title follows the document, so the OS window list and Switch Window show file names
  useEffect(() => {
    document.title = doc ? doc.fileName : 'GenOffice Docs'
  }, [doc])

  // Recompute the document-level line-height factor while editing:
  // docStyleCss decides it once at parse time, so typing CJK into a blank document
  // kept the Western factor until save/reopen (whole page ~8% shorter than the file).
  useEffect(() => {
    setLiveDocCjk(null)
  }, [doc])
  useEffect(() => {
    if (!editor) return
    const recompute = () => {
      let has = false
      editor.state.doc.descendants((node) => {
        if (has) return false
        if (node.isText && node.text && textHasCjk(node.text)) has = true
        return !has
      })
      setLiveDocCjk(has)
    }
    let timer = 0
    const onUpdate = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(recompute, 300)
    }
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [editor])

  // Split pane: keep the read-only bottom copy in sync with the editor (debounced)
  useEffect(() => {
    if (!splitView || !editor) return
    const sync = () => setSplitHtml(scriptFontHtml(editor.getHTML()))
    sync()
    let timer = 0
    const onUpdate = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(sync, 300)
    }
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [splitView, editor])

  // Mixed-paper menu export: after the preview mounts and renders, the merge export resumes automatically
  const pendingMixedExportRef = useRef<PendingPdfExport | false>(false)
  // deferrals bump this so the effect re-arms even when the preview is already open
  const [pendingExportTick, setPendingExportTick] = useState(0)
  // Print dialog (Word-style preview + range); the pagination preview is its print source
  const [showPrintDialog, setShowPrintDialog] = useState(false)
  const showPrintDialogRef = useRef(false)
  showPrintDialogRef.current = showPrintDialog
  /**
   * 「在打印的文档中突出显示修订」：本地打印打的是预览页（打印对话框开着时取的快照），
   * 所以打印对话框开着期间把显示模式换成打印要的那种，关掉就换回去。
   */
  const displayBeforePrintRef = useRef<RevisionDisplayMode | null>(null)
  useEffect(() => {
    if (printHighlight === null) return
    if (showPrintDialog) {
      if (displayBeforePrintRef.current !== null) return
      displayBeforePrintRef.current = revisionDisplayRef.current
      const next = displayForPrint(revisionDisplayRef.current, printHighlight)
      if (next !== revisionDisplayRef.current) setRevisionDisplay(next)
      return
    }
    if (displayBeforePrintRef.current === null) return
    setRevisionDisplay(displayBeforePrintRef.current)
    displayBeforePrintRef.current = null
  }, [showPrintDialog, printHighlight])
  // Chromium is capturing the live .pv-page sheets: Escape / Close must not unmount them
  const [exportLocksPreview, setExportLocksPreview] = useState(false)
  // the dialog auto-opened the pagination preview: close it again with the dialog
  const printAutoOpenedPreviewRef = useRef(false)

  /** App state bundle for the extracted file actions (file-actions.ts); refreshed every render. */
  const fileCtxRef = useRef<FileActionContext>(null as unknown as FileActionContext)
  const anchorMapRef = useRef<Map<string, number | null>>(new Map())
  // style-pane previews patch the parsed styles; a font-settle rebuild must keep them
  const liveStylesRef = useRef<{
    parsed: ParsedDocFull
    styles: Map<string, StyleInfo>
    theme?: Pick<ParsedDocFull, 'docDefaults' | 'themeFonts' | 'themeColors'>
  } | null>(null)
  fileCtxRef.current = {
    editor,
    doc,
    anchorMapRef,
    dirtyRef,
    saveInFlightRef,
    saveIncompleteRef,
    pendingMixedExportRef,
    bumpPendingExportTick: () => setPendingExportTick((n) => n + 1),
    printAutoOpenedPreviewRef,
    setShowPrintDialog,
    setStatus,
    setRecent,
    setDoc,
    setDocCss,
    setDocLoading,
    setReadMode,
    setLargeDocSpellOff,
    setShowPagePreview,
    section,
    sectionDirty,
    sections,
    sectionsDirty,
    trailingStartType,
    setSection,
    setSections,
    setSectionDirty,
    setSectionsDirty,
    setTrailingStartType,
    pageColor,
    pageColorDirty,
    setPageColor,
    setPageColorDirty,
    drawingGrid,
    drawingGridDirty,
    setDrawingGrid,
    setDrawingGridDirty,
    propertyChanges,
    setPropertyChanges,
    noteProps,
    notePropsDirty,
    setNoteProps,
    setNotePropsDirty,
    hyphenation,
    hyphenationDirty,
    asianTypography,
    asianTypographyDirty,
    setAsianTypography,
    setAsianTypographyDirty,
    mathPrDirty: mathPrEdit !== null,
    mathPr: mathPrEdit,
    defaultTabStopEdit,
    setDefaultTabStopEdit,
    fontConversions,
    setFontConversions,
    setHyphenation,
    setHyphenationDirty,
    header,
    headerDirty,
    footer,
    footerDirty,
    setHeader,
    setHeaderDirty,
    setFooter,
    setFooterDirty,
    hfVariants,
    hfVariantsDirty,
    setHfVariants,
    setHfVariantsDirty,
    sectionHfEdits,
    setSectionHfEdits,
    pageCount: pageInfo.total,
    hfLinks,
    setHfLinks,
    titlePg,
    titlePgDirty,
    evenOddHf,
    evenOddHfDirty,
    setTitlePg,
    setTitlePgDirty,
    setEvenOddHf,
    setEvenOddHfDirty,
    mirrorMargins,
    mirrorMarginsDirty,
    gutterAtTopEdit,
    setMirrorMargins,
    setMirrorMarginsDirty,
    pgNumEdit,
    pgNumDirtySections,
    setPgNumEdit,
    setPgNumDirtySections,
    pendingNumbering,
    numberingDirty,
    setPendingNumbering,
    styleUpserts,
    setStyleUpserts,
    defaultFonts,
    setDefaultFonts,
    fontSettingsVersionRef,
    settleFontSettings: async () => {
      await fontSettingsPendingRef.current?.catch(() => {})
      return fileCtxRef.current
    },
    comments,
    commentsDirty,
    setComments,
    setCommentsDirty,
    setShowComments,
    setCommentComposing,
    watermark,
    watermarkDirty,
    setWatermark,
    setWatermarkDirty,
    watermarkStyle,
    setWatermarkStyle,
    watermarkPicture,
    setWatermarkPicture,
    inkAnnotations,
    inksDirty,
    setInkAnnotations,
    setInksDirty,
    setInkTool,
    footnotes,
    endnotes,
    notesDirty,
    setFootnotes,
    setEndnotes,
    setNotesDirty,
    sources,
    sourcesDirty,
    setSources,
    setSourcesDirty,
    docKeys,
    docKeysDirty,
    setDocKeys,
    setDocKeysDirty,
    zoteroDocumentData,
    zoteroDocumentDataDirty,
    setZoteroDocumentData,
    setZoteroDocumentDataDirty,
    themeFonts,
    themeFontsDirty,
    themeColors,
    themeColorsDirty,
    setThemeFonts,
    setThemeFontsDirty,
    setThemeColors,
    setThemeColorsDirty,
    setTrackChanges,
    protection,
    protectionDirty,
    setProtection,
    setProtectionDirty,
    writeProtection,
    writeProtectionDirty,
    setWriteProtection,
    setWriteProtectionDirty,
    removePersonalInfo,
    removePersonalInfoDirty,
    setRemovePersonalInfo,
    setRemovePersonalInfoDirty,
    onWriteProtectionLoaded: (wp) => {
      setModifyUnlocked(!wp?.hash)
      setModifyPwdPrompt(wp?.hash ? { value: '', errorKey: '' } : null)
    },
    onRevisionsLoaded: (has) =>
      setRevisionDisplay((prev) => initialMarkupMode(prev, markupPickedRef.current, has)),
    setCompareResult,
    promptDocxPassword: (info) =>
      setDocPwdPrompt({ path: info.path, name: info.name, value: '', errorKey: '', busy: false }),
  }

  // ─── docx 页面桥 ─────────────────────────────────────────────────
  // 计划型写需要两个句柄：live 编辑器（agent 事务）与纯序列化入口
  // （buildDocBytes，不改变任何状态）。全局名只在本插件页面里使用。
  ;(window as unknown as { __docx?: unknown }).__docx = {
    getCtx: () => fileCtxRef.current,
    getEditor: () => fileCtxRef.current.editor,
    agentAccess: () => aiAccessRef.current,
    serialize: () => buildDocBytes(fileCtxRef.current),
  }

  const loadFile = useCallback(async (result: OpenDocxResult) => {
    const outcome = await loadFileImpl(fileCtxRef.current, result)
    // a failed open with no document yet (boot, or the open that superseded the
    // boot open) must land on blank instead of the "Opening…" screen
    if (outcome === 'failed' && !fileCtxRef.current.doc) await newFileImpl(fileCtxRef.current)
    return outcome
  }, [])
  const resetFile = useCallback(() => newFileImpl(fileCtxRef.current), [])
  const commitOpenedFile = useCallback(
    async (result: OpenDocxResult) => {
      if (!result) return
      await loadFile(result)
    },
    [loadFile],
  )

  useEffect(() => {
    if (!editor) return
    // 页面会话只投递一份文档；不再接受 GenOffice 的外部 open 事件。
    const boot = (bootPendingRef.current ??= Promise.all([
      window.desktop.consumePendingOpenDocx(),
      window.desktop.consumeNewBlankDoc(),
    ]))
    void boot
      .then(async ([pending]) => {
        if (bootHandledRef.current) return
        bootHandledRef.current = true
        // 页面 URL 上的 ref 才是本页要打开的那份文档：宿主交来的 pending 属于别的标签时
        // （两个新文档同时起标签）宁可按 ref 重开自己这份，也不能照单加载（否则本页编辑、
        // 保存的全是另一个文档）。
        const pageRef = new URLSearchParams(location.search).get('ref')
        if (pending && !pendingMatchesRef(pending.path, pageRef)) {
          console.warn('[docx] pending open 与页面 ref 不一致，按 ref 重新打开：', pending.path, pageRef)
          const refPath = pageRef ? localPathOfRef(pageRef) : null
          const own = refPath
            ? await window.desktop.openDocxPath(refPath).catch(() => null)
            : null
          if (own && pendingMatchesRef(own.path, pageRef)) {
            await loadFile(own)
            return
          }
          // 宿主给的是另一份文档，本页又没法按 ref 重开：宁可报错，也不要默默变空白文档
          const mismatch = t('appOpenFailed', { error: `文档打开目标不一致（${pageRef ?? ''}）` })
          setStatus(mismatch)
          showToast(mismatch, 'error')
          return
        }
        const outcome = pending ? await loadFile(pending) : 'canceled'
        if (outcome === 'canceled') await resetFile()
      })
      .catch((error: unknown) => {
        // 打开失败必须看得见：以前这里静默回退到空白文档，用户以为文件“打不开”了
        const message = t('appOpenFailed', { error: String(error) })
        showToast(message, 'error')
        setStatus(message)
        if (bootHandledRef.current) return
        bootHandledRef.current = true
        void resetFile().catch(() => {})
      })
  }, [editor, loadFile, resetFile])

  const openRecent = useCallback(
    (path: string) =>
      runGuardedCandidate(
        () => window.desktop.confirmDocumentReplace(),
        () => window.desktop.openDocxPath(path),
        commitOpenedFile,
        replacesDocument,
      ),
    [commitOpenedFile],
  )

  /** decrypt-and-open retry loop for the password prompt (wrong password stays in the dialog) */
  const submitDocPwd = async () => {
    if (!docPwdPrompt || docPwdPrompt.busy || !docPwdPrompt.value) return
    setDocPwdPrompt({ ...docPwdPrompt, busy: true, errorKey: '' })
    const res = await window.desktop.openDocxDecrypt(docPwdPrompt.path, docPwdPrompt.value)
    if (res.ok) {
      // Open deferred the replace guard for the encrypted file (see
      // replacesDocument); it runs once, here, now that a real document exists.
      // Declining keeps both the prompt and the current document.
      if (!(await window.desktop.confirmDocumentReplace())) {
        setDocPwdPrompt((current) => (current ? { ...current, busy: false } : current))
        return
      }
      setDocPwdPrompt(null)
      await commitOpenedFile(res.result)
      return
    }
    setDocPwdPrompt({
      ...docPwdPrompt,
      value: res.reason === 'wrong-password' ? '' : docPwdPrompt.value,
      busy: false,
      errorKey: res.reason === 'wrong-password' ? 'appDocPwdWrong' : 'appDocPwdUnsupported',
    })
  }

  const cancelDocPwd = () => {
    setDocPwdPrompt(null)
    // canceling a boot-time open leaves no document: land on blank, not "Opening…"
    if (!fileCtxRef.current.doc) void resetFile()
  }

  /** apply the diff the Protect Document dialog produced (undefined field = unchanged) */
  const applyProtectDialog = async (result: ProtectDialogResult) => {
    setShowProtectDialog(false)
    let changed = false
    if (result.openPassword !== undefined) {
      const cur = fileCtxRef.current.doc
      const res = await window.desktop.setDocPassword(cur?.filePath ?? null, result.openPassword)
      if (!res.ok) showToast('当前插件不支持设置打开密码', 'error')
      if (res.ok) {
        setDoc((d) => (d ? { ...d, encrypted: !!result.openPassword } : d))
        // the on-disk file only changes on the next save
        dirtyRef.current = true
        changed = true
      }
    }
    if (result.writeProtection !== undefined) {
      setWriteProtection(result.writeProtection)
      setWriteProtectionDirty(true)
      // the user set (or removed) the modify password themselves: never lock them out
      setModifyUnlocked(true)
      dirtyRef.current = true
      changed = true
    }
    if (result.protection !== undefined) {
      setProtection(result.protection)
      setProtectionDirty(true)
      dirtyRef.current = true
      changed = true
    }
    if (result.removePersonalInfo !== undefined) {
      setRemovePersonalInfo(result.removePersonalInfo)
      setRemovePersonalInfoDirty(true)
      dirtyRef.current = true
      changed = true
    }
    if (changed) setStatus(t('appProtectUpdated'))
  }

  /** modify-password prompt (write-protected document): verify, or fall back to read-only */
  const submitModifyPwd = async () => {
    if (!modifyPwdPrompt || !writeProtection) return
    if (await verifyProtectionPassword(modifyPwdPrompt.value, writeProtection)) {
      setModifyUnlocked(true)
      setModifyPwdPrompt(null)
    } else {
      setModifyPwdPrompt({ value: '', errorKey: 'appDocPwdWrong' })
    }
  }

  const save = useCallback(
    (saveAs: boolean, auto = false) => saveImpl(fileCtxRef.current, saveAs, auto),
    [],
  )

  // inserting a section break needs one save for the new section to take effect; the
  // flag is consumed in the render after state commit, guaranteeing the save closure
  // sees the latest sectionsDirty/trailingStartType
  const pendingSectionSaveRef = useRef(false)
  useEffect(() => {
    if (pendingSectionSaveRef.current && doc?.filePath) {
      pendingSectionSaveRef.current = false
      void save(false, true)
    }
  })

  /**
   * Insert a section break: the new break paragraph takes a copy of the current
   * section's sectPr (content before the break keeps the original
   * section's settings); "continuous" is written to the following section's (the
   * original current section sectPr's) w:type.
   */
  /**
   * A section's sectPr as save would write it now: unsaved Layout-tab / AI edits
   * applied on top of the parsed XML (a break copies this, not the stale file bytes).
   */
  const effectiveSectPrXml = (idx: number): string | null => {
    const sec = sections[idx]
    if (!sec) return null
    if (sec.pendingBreak) return sec.sectPrXml
    const isLast = idx === sections.length - 1
    let xml = sec.sectPrXml
    if (isLast ? sectionDirty : sectionsDirty.includes(idx)) {
      xml = applySectionSettings(xml, (isLast && section) || sec.settings)
      xml = applyTitlePg(xml, isLast ? titlePg : sec.titlePg)
    } else if (isLast && titlePgDirty) {
      xml = applyTitlePg(xml, titlePg)
    }
    if (isLast ? pgNumEdit !== null : pgNumDirtySections.includes(idx)) {
      const pg = isLast ? pgNumEdit : { fmt: sec.pageNumberFmt, start: sec.pageNumberStart }
      xml = applyPageNumType(xml, pg?.fmt, pg?.start)
    }
    return xml
  }

  const insertSectionBreak = useCallback(
    (
      type: SectionInfo['startType'],
      afterBlockIndex?: number,
      // the AI tool's own section mirror (fresh between renders) and the sectPr copy it chose
      ai?: { sectPr: string; sections: SectionInfo[] },
    ) => {
      if (!editor || !doc) return
      const pmDoc = editor.state.doc
      const live = ai?.sections ?? sections
      // an explicit block (AI tool) targets that block's section instead of the cursor's
      const targetSection =
        afterBlockIndex === undefined
          ? activeSection
          : sectionIndexAtBlock(pmDoc, live, Math.max(afterBlockIndex, 0))
      const target = live[targetSection]
      const sectPrCopy =
        ai?.sectPr ||
        effectiveSectPrXml(targetSection) ||
        applySectionSettings(
          '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>',
          section ?? sections[0]?.settings ?? DEFAULT_SECTION,
        )
      const genXml = `<w:p><w:pPr>${sectPrCopy}</w:pPr></w:p>`
      // an unsaved section's sectPr lives in its own break paragraph: write the
      // type there before the copy goes in (the copy carries the same XML)
      const pendingXml = target?.pendingBreak ? applySectionStartType(target.sectPrXml, type) : null
      if (pendingXml) patchPendingSectPr(editor, live, targetSection, pendingXml)
      const { $head } = editor.state.selection
      let pos = $head.depth > 0 ? $head.after(1) : $head.pos
      if (afterBlockIndex !== undefined) {
        pos = 0
        for (let i = 0; i <= afterBlockIndex && i < pmDoc.childCount; i++)
          pos += pmDoc.child(i).nodeSize
      }
      editor
        .chain()
        .focus()
        .insertContentAt(pos, {
          type: 'docProtected',
          attrs: {
            blockType: 'passthrough',
            label: 'Section break paragraph',
            previewText: '',
            genXml,
          },
        })
        .run()
      // the section after the break is terminated by the "original current section sectPr",
      // whose w:type decides how the new section starts: always write the chosen type back
      // (including a nextPage reset, so a leftover continuous from the original section doesn't linger)
      if (pendingXml) {
        setSections((prev) =>
          prev.map((s, i) =>
            i === targetSection ? { ...s, startType: type, sectPrXml: pendingXml } : s,
          ),
        )
      } else if (live.length === 0 || targetSection === live.length - 1) {
        setTrailingStartType(type)
      } else {
        setSections((prev) =>
          prev.map((s, i) => (i === targetSection ? { ...s, startType: type } : s)),
        )
        setSectionsDirty((d) => (d.includes(targetSection) ? d : [...d, targetSection]))
      }
      const labels: Record<SectionInfo['startType'], string> = {
        nextPage: t('appBreakNextPage'),
        continuous: t('appBreakContinuous'),
        evenPage: t('appBreakEvenPage'),
        oddPage: t('appBreakOddPage'),
        // parse-only start type (single-column: acts like next page); the UI never inserts it
        nextColumn: t('appBreakNextPage'),
      }
      if (doc.filePath) {
        pendingSectionSaveRef.current = true
        setStatus(t('appSectionBreakInserted', { type: labels[type] }))
      } else {
        setStatus(t('appSectionBreakPending'))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- effectiveSectPrXml is rebuilt per render from the state listed here
    [
      editor,
      doc,
      sections,
      activeSection,
      section,
      sectionDirty,
      sectionsDirty,
      titlePg,
      titlePgDirty,
      pgNumEdit,
      pgNumDirtySections,
    ],
  )
  const insertSectionBreakRef = useRef(insertSectionBreak)
  insertSectionBreakRef.current = insertSectionBreak

  // ---- List numbering: restart numbering / new lists reuse document definitions (numbering.xml write-back) ----

  /** Floor of numIds allocated within the same render cycle (prevents double allocation before setState commits) */
  const numIdFloorRef = useRef(0)

  /** Allocate an unused numId (above parsed definitions + pending appends + this cycle's allocations) */
  /** App state bundle for the extracted numbering actions (numbering-actions.ts); refreshed every render. */
  const numberingCtxRef = useRef<NumberingContext>(null as unknown as NumberingContext)
  numberingCtxRef.current = {
    editor,
    doc,
    pendingNumbering,
    setPendingNumbering,
    numIdFloorRef,
    setStatus,
    linkStyle: (styleId, numId, ilvl) =>
      setStyleUpserts((prev) => ({
        ...prev,
        [styleId]: {
          ...(prev[styleId] ?? { styleId }),
          styleId,
          pPr: { ...(prev[styleId]?.pPr ?? {}), numPr: { numId, ilvl } },
        },
      })),
    renameStyle: (styleId, name) =>
      setStyleUpserts((prev) => ({
        ...prev,
        [styleId]: { ...(prev[styleId] ?? { styleId }), styleId, name },
      })),
  }

  const createCustomListDef = useCallback(
    (levels: CustomNumberingLevel[]) => createCustomListDefImpl(numberingCtxRef.current, levels),
    [],
  )
  const allocateListNumId = useCallback(
    (kind: 'bullet' | 'ordered') => allocateListNumIdImpl(numberingCtxRef.current, kind),
    [],
  )
  const restartNumbering = useCallback(() => restartNumberingImpl(numberingCtxRef.current), [])
  const continueNumbering = useCallback(() => continueNumberingImpl(numberingCtxRef.current), [])

  /** which list dialog is open (ribbon galleries and the right-click menu open them) */
  const [listDialog, setListDialog] = useState<ListDialogKind | null>(null)
  const [listCard, setListCard] = useState<number | null>(null)
  const [showBulletsNumbering, setShowBulletsNumbering] = useState(false)
  const [addedListStyle, setAddedListStyle] = useState<string | undefined>()
  const [modifiedListStyle, setModifiedListStyle] = useState<string | null>(null)
  const [listRecentsEpoch, setListRecentsEpoch] = useState(0)
  const recentLists = useMemo(
    () => ({
      bullets: recentListPresets('bullets'),
      numbers: recentListPresets('numbers'),
      multi: recentListPresets('multi'),
    }),
    // recomputed after every pick
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listRecentsEpoch],
  )
  const documentLists = useMemo(() => {
    if (!doc) return undefined
    const defs = new Map(doc.parsed.numbering)
    for (const d of pendingNumbering.newDefs) {
      const overlay = (
        editor?.storage.listNumbering as { defs?: Map<string, NumberingDef> } | undefined
      )?.defs?.get(d.numId)
      if (overlay) defs.set(d.numId, overlay)
    }
    return documentListPresets(defs.values())
  }, [doc, pendingNumbering.newDefs, editor])
  const listStyles = useMemo(
    () =>
      listStyleEntries(
        doc?.parsed.listStyles,
        pendingNumbering.styleDefs,
        pendingNumbering.removedStyles,
        doc
          ? listStyleEdits(
              doc.parsed,
              pendingNumbering,
              new Map(
                Object.values(styleUpserts).flatMap((up) =>
                  up.name && !up.remove ? [[up.styleId, up.name] as const] : [],
                ),
              ),
            )
          : undefined,
      ),
    [doc, pendingNumbering, styleUpserts],
  )
  const applyListStyle = useCallback(
    (styleId: string) => {
      if (!editor) return
      if (styleId === NO_LIST_STYLE_ID) {
        if (editor.isActive('docListItem')) editor.chain().focus().setNode('docParagraph').run()
        return
      }
      const style = listStyles.find((s) => s.styleId === styleId)
      const list = style ? listStyleNumImpl(numberingCtxRef.current, style) : null
      if (!list) return
      const levels: Array<[number, number]> = []
      const { from, to } = editor.state.selection
      editor.state.doc.nodesBetween(from, to, (node, pos) => {
        const ilvl = node.type.name === 'docListItem' ? Number(node.attrs.ilvl) || 0 : 0
        if (ilvl > 0) levels.push([pos, ilvl])
        return !node.isTextblock
      })
      editor
        .chain()
        .focus()
        .setNode('docListItem', { ...list, ilvl: 0 })
        .command(({ tr }) => {
          for (const [pos, ilvl] of levels) tr.setNodeAttribute(pos, 'ilvl', ilvl)
          return true
        })
        .run()
    },
    [editor, listStyles],
  )
  const applyDefinedList = useCallback(
    (levels: CustomNumberingLevel[], kind: 'bullets' | 'numbers' | 'multi') => {
      if (!editor) return
      const numId = createCustomListDefImpl(numberingCtxRef.current, levels)
      if (!numId) return
      rememberListPreset(kind, levels)
      setListRecentsEpoch((n) => n + 1)
      const ilvl = editor.isActive('docListItem')
        ? Number(editor.getAttributes('docListItem').ilvl) || 0
        : 0
      editor
        .chain()
        .focus()
        .setNode('docListItem', {
          kind: levels[0]?.numFmt === 'bullet' ? 'bullet' : 'ordered',
          numId,
          ilvl,
        })
        .run()
      setListDialog(null)
    },
    [editor],
  )
  const changeListLevel = useCallback(
    (ilvl: number) => {
      if (editor) changeListLevelImpl(editor, ilvl)
    },
    [editor],
  )
  const listTarget = listDialog ? currentListTargetImpl(numberingCtxRef.current) : null

  // typed "- " / "1. " lists get real numbering definitions, like the ribbon buttons
  useEffect(() => {
    if (!editor) return
    const storage = editor.storage.autocorrect
    storage.hooks = {
      bulletNumId: () => allocateListNumId('bullet'),
      numberedNumId: (numFmt, pattern, start) => {
        const levels = numberPresetLevels(numFmt, pattern)
        if (start > 1) levels[0] = { ...levels[0], start }
        return createCustomListDef(levels)
      },
      defineStyle: (up) => {
        upsertStyleDef(up)
      },
    }
    return () => {
      storage.hooks = null
    }
  }, [editor, allocateListNumId, createCustomListDef])

  // ---- Inline fields: insertion and F9 update (cached results recomputed locally) ----

  const fieldValue = useCallback(
    (instr: string): string => {
      const kw = instr.trim().split(/\s+/)[0]?.toUpperCase()
      const now = new Date()
      switch (kw) {
        case 'DATE':
        case 'CREATEDATE':
        case 'SAVEDATE':
          return now.toLocaleDateString('zh-CN')
        case 'TIME':
          return now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        case 'NUMPAGES':
          return String(pageInfo.total)
        case 'PAGE':
          return String(pageInfo.current)
        case 'FILENAME':
          return doc?.fileName ?? ''
        default:
          return ''
      }
    },
    [pageInfo, doc],
  )

  const insertField = useCallback(
    (instr: string) => {
      if (!editor) return
      const value = fieldValue(instr) || ' '
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'text',
          text: value,
          marks: [{ type: 'instrField', attrs: { instr } }],
        })
        .unsetMark('instrField')
        .run()
      setStatus(t('appFieldInserted', { instr }))
    },
    [editor, fieldValue],
  )

  /** F9: recompute all inline field caches (PAGE/NUMPAGES/date-time/file name); REF/TOC are recomputed when Word opens the file */
  const updateFields = useCallback(() => {
    if (!editor) return
    const { state, view } = editor
    const jobs: Array<{ from: number; to: number; text: string; marks: readonly PmMark[] }> = []
    state.doc.descendants((node, pos) => {
      if (!node.isText) return
      const mark = node.marks.find((m) => m.type.name === 'instrField')
      if (!mark) return
      const next = fieldValue(String(mark.attrs.instr))
      if (next && next !== node.text) {
        jobs.push({ from: pos, to: pos + node.nodeSize, text: next, marks: node.marks })
      }
    })
    let tr = state.tr
    for (const j of jobs.sort((a, b) => b.from - a.from)) {
      tr = tr.replaceWith(j.from, j.to, state.schema.text(j.text, [...j.marks]))
    }
    const formulas = refreshTableFormulas(tr)
    if (!tr.docChanged) {
      setStatus(t('appNoFieldsToUpdate'))
      return
    }
    view.dispatch(tr)
    setStatus(t('appFieldsUpdated', { n: jobs.length + formulas }))
  }, [editor, fieldValue])

  // editorRef: lets the handlePaste closure (the useEditor config exists before the instance) reach the instance
  useEffect(() => {
    editorRef.current = editor
    zoteroControllerRef.current = null
  }, [editor])

  useEffect(
    () =>
      window.desktop.onZoteroRequest(async (request) => {
        try {
          const activeEditor = editorRef.current
          if (!activeEditor) throw new Error('No active GenOffice document')
          const controller =
            zoteroControllerRef.current ??
            new ZoteroDocumentController(activeEditor, {
              get: () => zoteroDocumentDataRef.current,
              set: (value) => {
                setZoteroDocumentData(value)
                setZoteroDocumentDataDirty(true)
              },
            })
          zoteroControllerRef.current = controller
          const result = await controller.handle(request)
          window.desktop.respondToZotero({ requestId: request.requestId, ok: true, result })
        } catch (error) {
          window.desktop.respondToZotero({
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }),
    [setZoteroDocumentData],
  )

  useEffect(() => {
    let live = true
    const check = () =>
      void window.desktop.zoteroAvailable?.().then((found) => live && setZoteroInstalled(found))
    check()
    window.addEventListener('focus', check)
    return () => {
      live = false
      window.removeEventListener('focus', check)
    }
  }, [])

  /** Quick Cite / 文库面板：在光标处插入 Zotero 引文域，返回失败时的提示键 */
  const citeZoteroItems = useCallback(async (keys: string[]): Promise<StringKey | null> => {
    const target = editorRef.current
    if (!target) return 'zoteroCannotInsert'
    const result = await citeFromZotero(target, keys, {
      documentData: zoteroDocumentDataRef.current,
      noteFields: zoteroNoteFieldsRef.current,
      citeData: (wanted, style) => window.desktop.zoteroCiteData(wanted, style),
      refresh: async () => {
        const refreshed = await window.desktop.zoteroCommand('refresh')
        if (!refreshed.ok) throw new Error(refreshed.error ?? 'Zotero refresh failed')
      },
      isCurrent: () => editorRef.current === target,
    })
    return result.ok ? null : result.error
  }, [])

  const zoteroAutoRefreshedRef = useRef<DocState | null>(null)
  useEffect(() => {
    if (!doc || !editor || !zoteroInstalled) return
    if (zoteroAutoRefreshedRef.current === doc) return
    zoteroAutoRefreshedRef.current = doc
    if (
      !shouldAutoRefresh({
        enabled: zoteroAutoRefreshRef.current,
        zoteroInstalled,
        editable: editor.isEditable,
        hasDocumentData: Boolean(zoteroDocumentDataRef.current),
        hasFields: hasZoteroFields(editor),
        noteFields: zoteroNoteFieldsRef.current,
      })
    )
      return
    void window.desktop.zoteroCommand('refresh').catch(() => undefined)
  }, [doc, editor, zoteroInstalled])

  /** Pasted list items lacking a numId (schema default null; saving would lose list semantics):
   *  reuse the numId of an existing same-kind instance, otherwise fall back to creating a definition */
  useEffect(() => {
    if (!editor) return
    const fill = () => {
      const missing: Array<{ pos: number; attrs: Record<string, unknown> }> = []
      const reuse: Partial<Record<'bullet' | 'ordered', string>> = {}
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== 'docListItem') return
        const kind = (node.attrs.kind as 'bullet' | 'ordered') ?? 'bullet'
        if (node.attrs.numId !== null) {
          if (!reuse[kind]) reuse[kind] = String(node.attrs.numId)
          return
        }
        missing.push({ pos, attrs: node.attrs })
      })
      if (missing.length === 0) return
      const idOf: Partial<Record<'bullet' | 'ordered', string | null>> = {}
      let tr = editor.state.tr
      for (const item of missing) {
        const kind = (item.attrs.kind as 'bullet' | 'ordered') ?? 'bullet'
        if (!(kind in idOf)) idOf[kind] = reuse[kind] ?? allocateListNumId(kind)
        const numId = idOf[kind]
        if (numId) tr = tr.setNodeMarkup(item.pos, undefined, { ...item.attrs, numId })
      }
      if (tr.docChanged) {
        const before = editor.state.doc
        editor.view.dispatch(tr)
        carryDocSeen(editor, before)
      }
    }
    editor.on('update', fill)
    return () => {
      editor.off('update', fill)
    }
  }, [editor, allocateListNumId])

  /** Open the page-number-format dialog (initial value = the cursor section's pgNumType) */
  const openPgNumModal = useCallback(() => {
    const sec = sections[Math.min(activeSection, sections.length - 1)]
    setPgNumModal({
      fmt: sec?.pageNumberFmt ?? 'decimal',
      start: sec?.pageNumberStart !== undefined ? String(sec.pageNumberStart) : '',
    })
  }, [sections, activeSection])

  /** Apply the page-number format to the cursor's section: final section via SaveOptions.pgNumType, others rewrite their sectPr */
  const applyPgNumFormat = useCallback(() => {
    if (!pgNumModal) return
    const fmt = pgNumModal.fmt === 'decimal' ? undefined : pgNumModal.fmt
    const start =
      pgNumModal.start.trim() === '' ? undefined : Math.max(0, parseInt(pgNumModal.start, 10) || 0)
    const idx = sections.length > 0 ? Math.min(activeSection, sections.length - 1) : -1
    if (idx >= 0) {
      setSections((prev) =>
        prev.map((s, i) => (i === idx ? { ...s, pageNumberFmt: fmt, pageNumberStart: start } : s)),
      )
    }
    if (idx < 0 || idx === sections.length - 1) {
      setPgNumEdit({
        ...(fmt !== undefined ? { fmt } : {}),
        ...(start !== undefined ? { start } : {}),
      })
    } else {
      setPgNumDirtySections((d) => (d.includes(idx) ? d : [...d, idx]))
    }
    setPgNumModal(null)
    setStatus(t('appPgNumFormatSet'))
  }, [pgNumModal, sections, activeSection])

  const exportPdf = useCallback(
    (outPath?: string) => exportPdfImpl(fileCtxRef.current, outPath),
    [],
  )
  const exportHtml = useCallback(
    (outPath?: string) => exportHtmlImpl(fileCtxRef.current, outPath),
    [],
  )
  const exportMarkdown = useCallback(
    (outPath?: string) => exportMarkdownImpl(fileCtxRef.current, outPath),
    [],
  )
  const exportImages = useCallback(() => exportImagesImpl(fileCtxRef.current), [])

  // for real-device verification: trigger export directly via CDP (same as __pageDebug)
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__exportPdf = exportPdf
    ;(window as unknown as Record<string, unknown>).__exportImages = exportImages
    ;(window as unknown as Record<string, unknown>).__openPagePreview = () =>
      setShowPagePreview(true)
  }, [exportPdf, exportImages])

  // Headless export mode (--headless-export): this renderer lives in a hidden
  // window whose only job is to run the File menu's PDF or HTML export against
  // a path the CLI chose, then report back so the main process can quit.
  const headlessExportStartedRef = useRef(false)
  useEffect(() => {
    if (headlessExportStartedRef.current) return
    headlessExportStartedRef.current = true
    void (async () => {
      const target = await window.desktop.consumeHeadlessExport()
      if (!target) return
      const report = await runHeadlessDocumentExport(
        target.outPath,
        // A failed open falls back to an untitled blank document (filePath
        // null); exporting that would hand the CLI a blank PDF and call it
        // success, so only a document that came from disk counts as ready.
        () => {
          const doc = fileCtxRef.current.doc
          return { opened: typeof doc?.filePath === 'string', failed: doc?.filePath === null }
        },
        target.format === 'html' ? exportHtml : target.format === 'md' ? exportMarkdown : exportPdf,
      )
      window.desktop.headlessExportDone(report)
    })()
  }, [exportPdf, exportHtml, exportMarkdown])

  useEffect(() => {
    const pending = pendingMixedExportRef.current
    if (pending === false) return
    if (!showPagePreview) {
      // preview dismissed while the export was parked: settle as canceled
      pendingMixedExportRef.current = false
      pending.resolve(false)
      setStatus(t('appExportPdfCanceled'))
      return
    }
    // The ref keeps holding `pending` while the wait runs; every settle path
    // must claim it (identity check + clear in one sync segment), so a loop
    // superseded by a newer deferral dies silently instead of double-settling
    // or exporting concurrently.
    const claim = () => {
      if (pendingMixedExportRef.current !== pending) return false
      pendingMixedExportRef.current = false
      return true
    }
    const timer = window.setTimeout(async () => {
      // preview pages mount asynchronously; the export needs at least one.
      // Never re-enter exportPdf without a page: the pageless paths would
      // defer again (unbounded loop) or repeat an already-failed direct print.
      for (let i = 0; i < 40 && !document.querySelector('.pv-page'); i++) {
        await new Promise((r) => window.setTimeout(r, 250))
        if (pendingMixedExportRef.current !== pending) return
        if (!document.querySelector('.pagination-preview')) {
          if (!claim()) return
          pending.resolve(false)
          setStatus(t('appExportPdfCanceled'))
          return
        }
      }
      if (!claim()) return
      if (!document.querySelector('.pv-page')) {
        pending.resolve(false)
        setStatus(t('appExportPdfFailed', { error: 'pagination preview produced no pages' }))
        return
      }
      setExportLocksPreview(true)
      const ok = await exportPdf(pending.outPath).catch(() => false)
      setExportLocksPreview(false)
      // a Print the user started meanwhile owns the preview now
      if (pending.closePreview && !showPrintDialogRef.current) setShowPagePreview(false)
      pending.resolve(ok)
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [showPagePreview, pendingExportTick, exportPdf])

  const closePrintDialog = useCallback(() => {
    setShowPrintDialog(false)
    if (printAutoOpenedPreviewRef.current) {
      printAutoOpenedPreviewRef.current = false
      setShowPagePreview(false)
    }
  }, [])

  // ---- References: footnotes / endnotes ----

  const [notePrompt, setNotePrompt] = useState<NotePrompt | null>(null)
  const [insertFileRange, setInsertFileRange] = useState<{
    fileName: string
    bookmarks: string[]
    answer: (options: { range: string | null; link: boolean } | undefined) => void
  } | null>(null)

  /** App state bundle for the extracted review actions (review-actions.ts); refreshed every render. */
  const reviewCtxRef = useRef<ReviewContext>(null as unknown as ReviewContext)
  reviewCtxRef.current = {
    editor,
    doc,
    dirtyRef,
    setStatus,
    notePrompt,
    setNotePrompt,
    footnotes,
    endnotes,
    setFootnotes,
    setEndnotes,
    setNotesDirty,
    // a getter into the live mirror, not a render-time reference: AI tool
    // calls run several review actions between renders, and each one must
    // see the previous write (setComments replaces the array)
    get comments() {
      return commentsLiveRef.current
    },
    setComments,
    setCommentsDirty,
    setCommentComposing,
    setShowComments,
    setCommentFocus,
    setInkAnnotations,
    setInksDirty,
    setCompareResult,
    currentDocBytes: () => buildDocBytes(fileCtxRef.current),
  }

  /** 文档里的脚注/尾注，供插入文件把来源文档的注释并入本文档 */
  const insertFileNotes = (): InsertFileNotes => {
    const notesOf = (kind: 'footnote' | 'endnote') =>
      kind === 'footnote' ? reviewCtxRef.current.footnotes : reviewCtxRef.current.endnotes
    return {
      list: notesOf,
      add: (kind, notes) => {
        const ctx = reviewCtxRef.current
        const next = [...notesOf(kind), ...notes]
        ;(kind === 'footnote' ? ctx.setFootnotes : ctx.setEndnotes)(next)
        ctx.setNotesDirty(true)
      },
    }
  }

  // ---- Agent accessors：页面队列把 App 状态交给 executeTool ----

  // 一次 agent 批次内多个 note 调用之间没有 render：列表镜像保证新 id 立即可见。
  const aiNotesMirror = useRef<Record<'footnote' | 'endnote', NoteInfo[] | null>>({
    footnote: null,
    endnote: null,
  })
  useEffect(() => {
    aiNotesMirror.current = { footnote: null, endnote: null }
  }, [footnotes, endnotes])

  const aiCommentsAccess = useMemo<AiCommentsAccess>(
    () => ({
      list: () => reviewCtxRef.current.comments,
      reply: (parentId, text) =>
        replyToCommentImpl(reviewCtxRef.current, parentId, text, authorName()),
      resolve: (id) => {
        const ctx = reviewCtxRef.current
        if (!ctx.comments.some((c) => c.id === id)) return false
        resolveCommentImpl(ctx, id, true)
        return true
      },
      add: (range, text, meta) =>
        addCommentAtImpl(
          reviewCtxRef.current,
          range,
          text,
          meta.author ?? authorName(),
          meta.initials,
        ),
      remove: (id) => {
        const ctx = reviewCtxRef.current
        if (!ctx.comments.some((c) => c.id === id)) return false
        deleteCommentImpl(ctx, id)
        return true
      },
    }),
    [],
  )

  const aiNotesAccess = useMemo<AiNotesAccess>(() => {
    const list = (kind: 'footnote' | 'endnote') =>
      aiNotesMirror.current[kind] ??
      (kind === 'footnote' ? reviewCtxRef.current.footnotes : reviewCtxRef.current.endnotes)
    const commit = (kind: 'footnote' | 'endnote', next: NoteInfo[]) => {
      aiNotesMirror.current[kind] = next
      ;(kind === 'footnote' ? reviewCtxRef.current.setFootnotes : reviewCtxRef.current.setEndnotes)(
        next,
      )
      reviewCtxRef.current.setNotesDirty(true)
    }
    return {
      list,
      add: (kind, text) => {
        const id = nextNoteId(list(kind))
        commit(kind, [...list(kind), { id, text }])
        return id
      },
      remove: (kind, id) => {
        const current = list(kind)
        if (!current.some((n) => n.id === id)) return false
        commit(
          kind,
          current.filter((n) => n.id !== id),
        )
        return true
      },
      replace: (kind, id, next) => {
        const current = list(kind)
        if (!current.some((n) => n.id === id)) return false
        commit(
          kind,
          current.map((n) => (n.id === id ? next : n)),
        )
        return true
      },
      protectedMarkBlock: (kind, id) => {
        const { editor: currentEditor, doc: currentDoc } = reviewCtxRef.current
        if (!currentEditor || !currentDoc) return null
        return protectedNoteMarkBlock(
          currentEditor.state.doc,
          (block) =>
            typeof block.attrs.genXml === 'string'
              ? block.attrs.genXml
              : typeof block.attrs.docxIndex === 'number'
                ? (currentDoc.parsed.blocks[block.attrs.docxIndex]?.originalXml ?? '')
                : '',
          kind,
          id,
        )
      },
    }
  }, [])

  // 页眉页脚的 accessor 读/写走和画布编辑相同的 commitHf；overlay 让同批次
  // 的后续 set 读到前一次写入（React state 尚未 render）。
  const aiHfCtx = {
    overlay: new Map<string, HeaderFooter>(),
    valueOf(kind: 'header' | 'footer', view: HfView): HeaderFooter | null {
      const pending = this.overlay.get(`${kind}:${view}`)
      if (pending) return pending
      return hfValueAt(kind === 'header' ? 0 : lastSectionIdx, kind, view)
    },
    commit: commitHf,
    titlePg,
    evenOddHf,
    multiHf,
    locked: isProtected || readMode,
  }
  const aiHfCtxRef = useRef(aiHfCtx)
  aiHfCtxRef.current = aiHfCtx
  const aiHfAccess = useMemo<AiHeaderFooterAccess>(
    () => ({
      read: () => {
        const ctx = aiHfCtxRef.current
        const textOf = (kind: 'header' | 'footer', view: HfView) => {
          const value = ctx.valueOf(kind, view)
          return value ? hfEditText(value) : ''
        }
        return {
          header: textOf('header', 'default'),
          footer: textOf('footer', 'default'),
          headerFirst: ctx.titlePg ? textOf('header', 'first') : null,
          footerFirst: ctx.titlePg ? textOf('footer', 'first') : null,
          headerEven: ctx.evenOddHf ? textOf('header', 'even') : null,
          footerEven: ctx.evenOddHf ? textOf('footer', 'even') : null,
          titlePg: ctx.titlePg,
          evenOddHf: ctx.evenOddHf,
          multiSection: ctx.multiHf,
        }
      },
      set: (kind, view, text) => {
        const ctx = aiHfCtxRef.current
        if (ctx.locked) return 'the document is read-only; headers/footers cannot be edited'
        if (view === 'first' && !ctx.titlePg) {
          setTitlePg(true)
          setTitlePgDirty(true)
          ctx.titlePg = true
        }
        if (view === 'even' && !ctx.evenOddHf) {
          setEvenOddHf(true)
          setEvenOddHfDirty(true)
          ctx.evenOddHf = true
        }
        const next = applyHfText(ctx.valueOf(kind, view), text)
        ctx.commit(kind, next, view)
        ctx.overlay.set(`${kind}:${view}`, next)
        return null
      },
    }),
    [],
  )

  // 页面设置 accessor：mirror 让同批次后续调用看到前一次 set/insertBreak 的结果。
  const aiPageCtx = {
    sections: sections.map((s) => ({ ...s })),
    effective: sections.map((_s, i) => effectiveSectPrXml(i) ?? ''),
    locked: isProtected || readMode,
    isBlank: !doc,
  }
  const aiPageCtxRef = useRef(aiPageCtx)
  aiPageCtxRef.current = aiPageCtx
  const aiPageSetupAccess = useMemo<AiPageSetupAccess>(
    () => ({
      list: () => {
        const ctx = aiPageCtxRef.current
        if (!editor || ctx.isBlank || ctx.sections.length === 0) return []
        const pmDoc = editor.state.doc
        const ranges = ctx.sections.map(() => ({ first: -1, last: -1 }))
        for (let i = 0; i < pmDoc.childCount; i++) {
          const r = ranges[sectionIndexAtBlock(pmDoc, ctx.sections, i)]!
          if (r.first < 0) r.first = i
          r.last = i
        }
        return ctx.sections.map((sec, i) =>
          describeSection(sec, i, Math.max(ranges[i]!.first, 0), Math.max(ranges[i]!.last, 0)),
        )
      },
      current: (index) => aiPageCtxRef.current.sections[index],
      set: (index, resolved) => {
        const ctx = aiPageCtxRef.current
        if (ctx.locked) return 'the document is read-only; the page setup cannot be changed'
        const sec = ctx.sections[index]
        if (!sec || !editor) return `section ${index} does not exist`
        const nextXml = applyResolvedPageSetup(ctx.effective[index] ?? sec.sectPrXml, resolved)
        const next: SectionInfo = {
          ...sec,
          settings: resolved.settings,
          titlePg: resolved.titlePg ?? sec.titlePg,
          ...(resolved.pgNum
            ? { pageNumberStart: resolved.pgNum.start, pageNumberFmt: resolved.pgNum.fmt }
            : {}),
        }
        if (sec.pendingBreak) {
          if (!patchPendingSectPr(editor, ctx.sections, index, nextXml))
            return `section ${index} was removed from the document`
          next.sectPrXml = nextXml
        }
        ctx.sections[index] = next
        ctx.effective[index] = nextXml
        setSections((prev) => prev.map((s, i) => (i === index ? next : s)))
        if (sec.pendingBreak) return null
        if (ctx.sections.length <= 1 || index === ctx.sections.length - 1) {
          setSection(resolved.settings)
          setSectionDirty(true)
          if (resolved.titlePg !== undefined) {
            setTitlePg(resolved.titlePg)
            setTitlePgDirty(true)
          }
          if (resolved.pgNum) setPgNumEdit(resolved.pgNum)
        } else {
          setSectionsDirty((d) => (d.includes(index) ? d : [...d, index]))
          if (resolved.pgNum) setPgNumDirtySections((d) => (d.includes(index) ? d : [...d, index]))
        }
        return null
      },
      insertBreak: (type, afterBlockIndex) => {
        const ctx = aiPageCtxRef.current
        if (ctx.locked) return 'the document is read-only; a section break cannot be inserted'
        if (!editor || ctx.isBlank) return 'no document is open'
        const pmDoc = editor.state.doc
        const ownerIdx = sectionIndexAtBlock(pmDoc, ctx.sections, Math.max(afterBlockIndex, 0))
        const owner = ctx.sections[ownerIdx]
        const copyXml = ctx.effective[ownerIdx]
        insertSectionBreakRef.current(
          type,
          afterBlockIndex,
          copyXml ? { sectPr: copyXml, sections: ctx.sections } : undefined,
        )
        if (!owner || !copyXml) return null
        // insertSectionBreak committed the new section to state; the mirror follows
        const created = pendingSectionAt(pmDoc, owner, afterBlockIndex, copyXml)
        const remainderXml = applySectionStartType(copyXml, type)
        const ownerNext: SectionInfo = {
          ...owner,
          firstBlockIndex: created.lastBlockIndex + 1,
          startType: type,
          ...(owner.pendingBreak ? { sectPrXml: remainderXml } : {}),
        }
        ctx.sections.splice(ownerIdx, 0, created)
        ctx.sections[ownerIdx + 1] = ownerNext
        ctx.effective.splice(ownerIdx, 0, copyXml)
        ctx.effective[ownerIdx + 1] = remainderXml
        return null
      },
    }),
    [editor],
  )

  const insertNote = useCallback((kind: 'footnote' | 'endnote') => {
    setNotePrompt({ kind })
  }, [])

  const editNote = useCallback((kind: 'footnote' | 'endnote', id: string) => {
    setNotePrompt({ kind, id })
  }, [])

  const nextFootnote = useCallback(() => {
    const ed = getActiveSubEditor() ?? editor
    if (!ed || !ed.isEditable || !doc) return
    const pos = nextNoteRefPos(ed.state.doc, ed.state.selection.to, 'footnote')
    if (pos === null) {
      setStatus(t('ribbonNoNotes'))
      return
    }
    ed.view.dispatch(
      ed.state.tr.setSelection(NodeSelection.create(ed.state.doc, pos)).scrollIntoView(),
    )
    ed.commands.focus()
  }, [editor, doc])

  const showNoteAtCaret = useCallback(() => {
    const ed = getActiveSubEditor() ?? editor
    if (!ed || !doc) return
    const note = noteRefNear(ed.state.doc, ed.state.selection.from)
    if (!note) {
      setStatus(t('ribbonNoNotes'))
      return
    }
    editNote(note.kind, note.id)
  }, [editor, doc, editNote])

  const submitNote = useCallback((text: string) => submitNoteImpl(reviewCtxRef.current, text), [])

  const deleteNote = useCallback(
    (kind: 'footnote' | 'endnote', id: string) => deleteNoteImpl(reviewCtxRef.current, kind, id),
    [],
  )

  const convertNotesInDoc = useCallback(
    (mode: NoteConversion) => convertNotesImpl(reviewCtxRef.current, mode),
    [],
  )

  // Word: body shading of resolved threads is hidden
  useEffect(() => {
    if (!editor) return
    const done = new Set(comments.filter((c) => c.done).map((c) => c.id))
    editor.view.dispatch(editor.state.tr.setMeta(resolvedCommentsPluginKey, done))
  }, [editor, comments])

  const cancelNewComment = useCallback(() => cancelNewCommentImpl(reviewCtxRef.current), [])
  const startNewComment = useCallback(() => startNewCommentImpl(reviewCtxRef.current), [])
  /**
   * Capture the range now, while the menu still knows what was selected: the
   * dialog takes seconds to answer and a click elsewhere would otherwise move
   * the span the reader asked to withhold.
   */
  const startRedaction = useCallback(() => {
    if (!editor) return
    const { from, to } = editor.state.selection
    if (from === to) return
    setRedactTarget({
      from,
      to,
      seed: editor.state.doc.textBetween(from, to, ' ').trim().slice(0, 24),
    })
  }, [editor])

  /**
   * Stop withholding whatever the selection carries.
   *
   * The command reads the selection itself and clears the mark across it, so
   * the same selection the menu decided on is the one that gets cleaned: the
   * menu closes before this runs, but closing a menu does not move a caret.
   * No dialog, because there is nothing to ask — the words were never replaced,
   * so there is no label to revise and nothing to confirm.
   */
  const clearRedaction = useCallback(() => {
    if (!editor) return
    editor.commands.unsetRedaction()
  }, [editor])

  const submitNewComment = useCallback(
    (text: string) => submitNewCommentImpl(reviewCtxRef.current, text),
    [],
  )
  const replyToComment = useCallback(
    (parentId: string, text: string) => replyToCommentImpl(reviewCtxRef.current, parentId, text),
    [],
  )
  const editComment = useCallback(
    (id: string, text: string) => editCommentImpl(reviewCtxRef.current, id, text),
    [],
  )
  const resolveComment = useCallback(
    (id: string, done: boolean) => resolveCommentImpl(reviewCtxRef.current, id, done),
    [],
  )
  const deleteComment = useCallback((id: string) => deleteCommentImpl(reviewCtxRef.current, id), [])
  const handleRevision = useCallback(
    (action: 'accept' | 'reject', all: boolean) =>
      handleRevisionImpl(reviewCtxRef.current, action, all),
    [],
  )
  const addInk = useCallback(
    (annotation: InkAnnotation) => addInkImpl(reviewCtxRef.current, annotation),
    [],
  )
  const removeInks = useCallback((ids: string[]) => removeInksImpl(reviewCtxRef.current, ids), [])
  const clearInks = useCallback(() => clearInksImpl(reviewCtxRef.current), [])

  // open comment threads add the markup column right of the paper: width-fit
  // zoom must count it or the canvas overflows the pane
  // (Simple Markup collapses threads to glyphs inside the page margin: no column)
  const markupExtra = useMemo(() => {
    const commentsW =
      revisionDisplay !== 'simple' && comments.some((c) => !c.parentId && !c.done)
        ? MARKUP_AREA_W
        : 0
    const balloonsW =
      revisionDisplay === 'all' && viewMode === 'print' ? tcOptions.balloonWidth : 0
    return Math.max(commentsW, balloonsW)
  }, [comments, revisionDisplay, tcOptions.balloonWidth, viewMode])

  /** Uncapped width-fit ratio (%) from the scroller's measured size */
  const rawFitWidth = useCallback(() => {
    if (!section) return null
    const scroller = document.querySelector('.editor-scroll')
    if (!scroller) return null
    return ((scroller.clientWidth - 48) / (twipsToPx(section.pageWidth) + markupExtra)) * 100
  }, [section, markupExtra])

  /** Last auto-fit: if current zoom still equals its value → "fit mode", re-fit on size changes */
  const lastFitRef = useRef<{ mode: ZoomFitMode; value: number } | null>(null)
  const zoomLiveRef = useRef(zoom)
  useEffect(() => {
    zoomLiveRef.current = zoom
  }, [zoom])

  /** Word's page-width / text-width / whole-page zoom: the zoom ratio for the current window size */
  const fitZoomFor = useCallback(
    (mode: ZoomFitMode): number | null => {
      if (!section) return null
      const scroller = document.querySelector('.editor-scroll')
      if (!scroller) return null
      const pad = 48
      const wFit =
        ((scroller.clientWidth - pad) / (twipsToPx(section.pageWidth) + markupExtra)) * 100
      const hFit = ((scroller.clientHeight - pad) / twipsToPx(section.pageHeight)) * 100
      const textW = twipsToPx(section.pageWidth - section.marginLeft - section.marginRight)
      const tFit = ((scroller.clientWidth - pad) / (textW + markupExtra)) * 100
      if (mode === 'multi') {
        // Word: a whole page tall and as many across as fit, never fewer than two
        const slotW = twipsToPx(section.pageWidth) + markupExtra
        const byHeight = clampDocsZoom(Math.floor(hFit))
        if (multipageColumns(scroller.clientWidth, slotW, byHeight) >= 2) return byHeight
        return clampDocsZoom(Math.floor(multipageZoomForColumns(scroller.clientWidth, slotW, 2)))
      }
      // whole page = the entire page visible, so it must fit both dimensions;
      // floor, not round: rounding up would push the page past the pane edge
      const next = mode === 'width' ? wFit : mode === 'text' ? tFit : Math.min(wFit, hFit)
      return clampDocsZoom(Math.floor(next))
    },
    [section, markupExtra],
  )
  // Word: Multiple Pages turns the side-by-side arrangement on and it stays
  // through later zooming (a manual zoom-out alone keeps the single column);
  // One Page / Page Width / Text Width turn it off
  const [multipageMode, setMultipageMode] = useState(false)
  /** fit without touching the arrangement: the resize follow-up / overflow clamp below */
  const refitZoom = useCallback(
    (mode: ZoomFitMode) => {
      const applied = fitZoomFor(mode)
      if (applied == null) return
      lastFitRef.current = { mode, value: applied }
      setZoom(applied)
    },
    [fitZoomFor],
  )
  const zoomFit = useCallback(
    (mode: ZoomFitMode) => {
      setMultipageMode(mode === 'multi')
      refitZoom(mode)
    },
    [refitZoom],
  )

  // On scroller size changes (window/AI-dock/nav-pane toggles): follow with a
  // re-fit while in fit mode, and clamp any manual zoom back down to width-fit
  // whenever the page no longer fits horizontally — the canvas must never
  // overflow the pane on a resize (same contract as the slides stage). A manual
  // zoom smaller than fit is left alone.
  useEffect(() => {
    const el = document.querySelector('.editor-scroll')
    if (!doc || !el) return
    let lastWidth = -1
    const ro = new ResizeObserver(() => {
      const raw = rawFitWidth()
      if (raw == null) return
      const widthChanged = el.clientWidth !== lastWidth
      lastWidth = el.clientWidth
      const lf = lastFitRef.current
      if (lf != null && Math.abs(zoomLiveRef.current - lf.value) <= 0.5) {
        refitZoom(lf.mode) // fit mode: follow the container in the user's chosen fit
        return
      }
      // The overflow test uses the uncapped ratio: a manual zoom that still
      // fits (or is smaller than fit) is the user's choice and must be kept.
      // A height-only change (a classic horizontal scrollbar appearing for the
      // zoomed-in page) must not clamp a zoom the user just chose.
      if (!widthChanged || zoomLiveRef.current <= raw + 0.5) return
      refitZoom('width')
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [doc, refitZoom, rawFitWidth])

  // markup column appearing/disappearing changes the canvas width without a
  // pane resize: apply the same follow/clamp rules as the ResizeObserver above
  useEffect(() => {
    if (!doc) return
    const raw = rawFitWidth()
    if (raw == null) return
    const lf = lastFitRef.current
    if (lf != null && Math.abs(zoomLiveRef.current - lf.value) <= 0.5) refitZoom(lf.mode)
    else if (zoomLiveRef.current > raw + 0.5) refitZoom('width')
  }, [doc, markupExtra, rawFitWidth, refitZoom])

  // Read Mode opens at 1:1 — the same page size as the Page Preview — and the
  // user's zoom / fit mode is restored on exit (wheel zoom still works inside).
  // Layout effect: it must snapshot/restore before the ResizeObserver reacts to
  // the .read-mode chrome toggling (RO callbacks fire at layout time, after
  // layout effects but before passive effects), or zoomFit would rewrite
  // lastFitRef first; zoomLiveRef is synced here for the same reason.
  const preReadZoomRef = useRef<{
    zoom: number
    fit: { mode: ZoomFitMode; value: number } | null
  } | null>(null)
  useLayoutEffect(() => {
    if (readMode) {
      preReadZoomRef.current = { zoom: zoomLiveRef.current, fit: lastFitRef.current }
      lastFitRef.current = null
      zoomLiveRef.current = 100
      setZoom(100)
    } else if (preReadZoomRef.current) {
      const prev = preReadZoomRef.current
      preReadZoomRef.current = null
      lastFitRef.current = prev.fit
      zoomLiveRef.current = prev.zoom
      setZoom(prev.zoom)
    }
  }, [readMode])

  // note paragraph metrics per pStyle + direct spacing (notes without either use Normal/docDefaults)
  const noteStyleOf = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof resolveNoteStyle>>()
    return (note?: Pick<NoteInfo, 'styleId' | 'spacing' | 'richParas'>) => {
      const runStyle = noteRunStyle(note?.richParas)
      const key = `${note?.styleId ?? ''}|${JSON.stringify(note?.spacing ?? null)}|${runStyle.fontFamily ?? ''}|${runStyle.sizeHalfPoints ?? ''}`
      let v = cache.get(key)
      if (!v) {
        v = doc
          ? { ...resolveNoteStyle(doc.parsed, note?.styleId, note?.spacing), ...runStyle }
          : {}
        cache.set(key, v)
      }
      return v
    }
  }, [doc])

  // per-note render metrics: resolved style line height/size plus the entry's
  // height at the renderers' exact styles (DOM wrap truth; the char-width
  // estimate stays as the DOM-less fallback and the parity runner's model)
  const noteRenderInfoOf = useMemo(() => {
    const cache = new Map<
      string,
      { height: number; lineHeightPx: number; fontSizePt: number; fontFamily?: string }
    >()
    return (
      fn: NoteInfo | undefined,
      no: number,
      sec: SectionSettings,
      kind: NoteKind,
    ): { height: number; lineHeightPx: number; fontSizePt: number; fontFamily?: string } => {
      const contentW = twipsToPx(sec.pageWidth - sec.marginLeft - sec.marginRight)
      const key = `${kind}|${fn?.id ?? ''}|${no}|${Math.round(contentW)}|${fn?.styleId ?? ''}|${fn?.text ?? ''}`
      let v = cache.get(key)
      if (!v) {
        const style = noteStyleOf(fn)
        const lineHeightPx = noteLineHeightPx(sec.docGrid, style)
        const fontSizePt = style.sizeHalfPoints ? style.sizeHalfPoints / 2 : 10
        const fontFamily = style.fontFamily ? cssFontFamily(style.fontFamily) : undefined
        const height =
          measureNoteHeightDom(
            {
              no,
              text: fn?.text ?? '',
              ...(fn?.richParas ? { richParas: fn.richParas } : {}),
              ...(fn?.noRefMark ? { noRefMark: true as const } : {}),
            },
            kind,
            contentW,
            lineHeightPx,
            fontSizePt,
            fontFamily,
          ) ??
          estimateFootnoteHeight(
            fn?.text ?? '',
            contentW,
            sec.docGrid,
            undefined,
            style,
            fn?.richParas,
          )
        v = { height, lineHeightPx, fontSizePt, ...(fontFamily ? { fontFamily } : {}) }
        cache.set(key, v)
      }
      return v
    }
    // note-list deps only reset the cache (keys carry the note text, but
    // formatting-only edits keep it — a fresh map re-measures them)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [footnotes, endnotes, noteStyleOf])

  // the numbers the body shows right now: inserting or deleting a note renumbers
  // its in-text marks in document order, and the note areas must say the same
  const noteMarkNumbers = useMemo(() => {
    const out = new Map<string, number>()
    editorRef.current?.state.doc.descendants((node) => {
      if (node.type.name !== 'docNoteRef') return true
      const key = `${node.attrs.kind}:${node.attrs.id}`
      if (!out.has(key)) out.set(key, Number(node.attrs.num))
      return false
    })
    return out
    // the lists change whenever marks are added or removed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [footnotes, endnotes, doc])

  // display number of a note: the mark in the body, else the engine's body-order
  // numbering (numStart / eachSect applied), else the list position
  const noteNo = useCallback(
    (kind: 'footnote' | 'endnote', id: string, index: number): number =>
      noteMarkNumbers.get(`${kind}:${id}`) ??
      doc?.parsed.noteNumbers?.[`${kind}:${id}`] ??
      index + 1,
    [noteMarkNumbers, doc],
  )

  // page-bottom heights (px) reserved for footnote references inside a block, one per
  // reference in run order, measured with the marker the page will draw
  const footnoteBandsOf = useCallback(
    (b: Block): Array<{ heightPx: number }> => {
      const runs = blockNoteScanRuns(b)
      if (runs.length === 0 || footnotes.length === 0) return []
      const noOf = new Map(footnotes.map((f, i) => [f.id, noteNo('footnote', f.id, i)]))
      const bands: Array<{ heightPx: number }> = []
      for (const run of runs) {
        if (run.noteRef?.kind !== 'footnote') continue
        const sec =
          sections.find((s) => (b.docxIndex ?? 0) <= s.lastBlockIndex)?.settings ?? section
        if (!sec) continue
        const fn = footnotes.find((f) => f.id === run.noteRef!.id)
        bands.push({
          heightPx: noteRenderInfoOf(fn, noOf.get(run.noteRef!.id) ?? 0, sec, 'footnote').height,
        })
      }
      // the once-per-page separator is charged by the pagination engine, not per block
      return bands
    },
    [footnotes, sections, section, noteRenderInfoOf, noteNo],
  )

  // typed w:docGrid line pitch (pt) when every section shares one; null = no snapping
  const gridPitchPt = useMemo(() => docGridPitchPt(sections), [sections])
  // mixed grids: .doc-page keeps the first typed pitch as the inheritance
  // fallback (floats/notes/web view); print blocks get per-section overrides
  // via sectionGridPitchSpecs on the layout channel
  const mixedGridPitchPt = useMemo(() => {
    if (gridPitchPt != null) return null
    for (const s of sections) {
      const p = sectionGridPitchPt(s)
      if (p != null) return p
    }
    return null
  }, [sections, gridPitchPt])

  // w:docGrid charSpace character grid: uniform per-character letter-spacing
  // delta (pt); mixed docs deliver it per block via sectionCharSpaceSpecs
  const charSpacePt = useMemo(() => docCharSpacePt(sections), [sections])

  // page color: Word lays out one extra blank Normal paragraph under section 1's header
  const hfPhantom = useMemo(
    () => (doc && pageColor ? hfPhantomSpec(doc.parsed) : null),
    [doc, pageColor],
  )

  // single-section header/footer push-down: body top = max(marginTop, headerDist + header height)
  const singleHfPx = useMemo((): SectionHfHeights => {
    if (!section) return { headerPx: 0, footerPx: 0 }
    const contentW = twipsToPx(section.pageWidth - section.marginLeft - section.marginRight)
    const h = hfLayoutResolved('header', hfResolveAt(0, 'header', 'default'), hfPhantom)
    const f = hfLayoutResolved('footer', hfResolveAt(0, 'footer', 'default'), hfPhantom)
    const hFirst = hfLayoutResolved('header', hfResolveAt(0, 'header', 'first'), hfPhantom)
    const fFirst = hfLayoutResolved('footer', hfResolveAt(0, 'footer', 'first'), hfPhantom)
    return {
      headerPx: hfReservedHeightPx('header', h.value, contentW, h.images, hfHeaderGeom(section)),
      footerPx: hfReservedHeightPx('footer', f.value, contentW, f.images),
      // live titlePg: the first page draws the live first-page variant (pageHfOf),
      // so its reserved heights track the live state, not the parsed parts
      ...(titlePg
        ? {
            firstHeaderPx: hfReservedHeightPx(
              'header',
              hFirst.value,
              contentW,
              hFirst.images,
              hfHeaderGeom(section),
            ),
            firstFooterPx: hfReservedHeightPx('footer', fFirst.value, contentW, fFirst.images),
          }
        : {}),
    }
    // hfMeasureEpoch: re-measure once the doc-scoped styles have committed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, hfResolveAt, hfPhantom, titlePg, hfMeasureEpoch])
  const effTopSingle = section ? effectiveTopPx(section, singleHfPx.headerPx) : 0
  const effBottomSingle = section ? effectiveBottomPx(section, singleHfPx.footerPx) : 0
  const canvasSection = sections[0]?.settings ?? section
  const canvasBox = canvasSection ? sectionPageBox(canvasSection) : null
  const canvasTop = section ? canvasContentTopPx(sections, section, singleHfPx.headerPx) : 0
  const canvasBottom = canvasSection ? effectiveBottomPx(canvasSection, singleHfPx.footerPx) : 0

  // titlePg: the document's first page renders the first-page header/footer
  // variant (pageHfOf), so single-section slicing gives it its own capacity
  const singleFirstContentH = useMemo(() => {
    if (!section || singleHfPx.firstHeaderPx === undefined) return undefined
    return (
      twipsToPx(section.pageHeight) -
      effectiveTopPx(section, singleHfPx.firstHeaderPx) -
      effectiveBottomPx(section, singleHfPx.firstFooterPx ?? 0)
    )
  }, [section, singleHfPx])

  // multi-section: estimated heights of each section's default-variant header/footer (capacity per section, variant differences ignored)
  const hfHeightsOf = useCallback(
    (secs: SectionInfo[]): SectionHfHeights[] => {
      // pending section breaks make `secs` differ from the saved list: resolve against them
      const liveState: HfSectionState = { ...hfState, sections: secs }
      return secs.map((s, i) => {
        const set = s.settings
        const contentW = twipsToPx(set.pageWidth - set.marginLeft - set.marginRight)
        const strip = (kind: 'header' | 'footer', variant: HfView) =>
          hfLayoutResolved(kind, resolveHf(liveState, i, kind, variant), hfPhantom)
        const pick = (kind: 'header' | 'footer') => strip(kind, 'default').value
        const imagesOf = (kind: 'header' | 'footer') => strip(kind, 'default').images
        // titlePg first-page variant: the section's first page renders these
        // strips (pageHfOf), so its slice capacity must match. A lone section
        // draws the live first-page state, so its capacity tracks the toggle too.
        const firstOn = secs.length === 1 ? titlePg : s.titlePg
        const firstPart = (kind: 'header' | 'footer') => strip(kind, 'first').value
        const firstImagesOf = (kind: 'header' | 'footer') => strip(kind, 'first').images
        return {
          headerPx: hfReservedHeightPx(
            'header',
            pick('header'),
            contentW,
            imagesOf('header'),
            hfHeaderGeom(set),
          ),
          footerPx: hfReservedHeightPx('footer', pick('footer'), contentW, imagesOf('footer')),
          ...(firstOn
            ? {
                firstHeaderPx: hfReservedHeightPx(
                  'header',
                  firstPart('header'),
                  contentW,
                  firstImagesOf('header'),
                  hfHeaderGeom(set),
                ),
                firstFooterPx: hfReservedHeightPx(
                  'footer',
                  firstPart('footer'),
                  contentW,
                  firstImagesOf('footer'),
                ),
              }
            : {}),
        }
      })
    },
    // hfMeasureEpoch: re-measure once the doc-scoped styles have committed
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hfState, hfPhantom, titlePg, hfMeasureEpoch],
  )

  // paragraphs without w:pStyle take the default paragraph style's constraints (widowControl off in Normal)
  const defaultParaStyle = useMemo(
    () =>
      doc
        ? [...doc.parsed.styles.values()].find((s) => s.type === 'paragraph' && s.isDefault)
        : undefined,
    [doc],
  )
  // pagination-constraint injection: docxIndex → parse-layer semantics (keepNext/keepLines/widow/table-row flags).
  // DOM measurement only has geometry; these constraints decide page cut points (no orphan headings / unbreakable lines / repeated table headers).
  const blockByDocxIndex = useMemo(() => {
    const m = new Map<number, Block>()
    for (const b of doc?.parsed.blocks ?? [])
      if (b.docxIndex !== null && !m.has(b.docxIndex)) m.set(b.docxIndex, b)
    return m
  }, [doc])
  const blockMetaOf = useCallback(
    (docxIndex: number): BlockMeta | undefined => {
      const b = blockByDocxIndex.get(docxIndex)
      if (!b) return undefined
      if (b.type === 'table') {
        // notes referenced inside cells reserve their page-bottom area like a
        // paragraph's: the slicer charges them to the rows holding the marks
        const fnBands = footnoteBandsOf(b)
        const fnExtra = fnBands.reduce((s, band) => s + band.heightPx, 0)
        const styleKeepNext = (id: string) => doc?.parsed.styles.get(id)?.display?.keepNext === true
        const xml = b.originalXml ?? ''
        const flagged =
          /tblHeader|cantSplit|keepNext|<w:trHeight\b/.test(xml) ||
          [...xml.matchAll(/<w:pStyle w:val="([^"]+)"/g)].some((m) => styleKeepNext(m[1]))
        const modern = (doc?.parsed.compatibilityMode ?? 0) >= 15
        if (!flagged && fnExtra === 0 && !modern) return undefined
        const cellWidowOff =
          modern &&
          tableWidowOff(
            xml,
            defaultParaStyle?.display?.widowControl ?? doc?.parsed.docDefaults?.widowControl,
            (id) => doc?.parsed.styles.get(id)?.display?.widowControl,
          )
        return {
          ...(flagged ? { tableRowFlags: tableRowFlags(xml, styleKeepNext) } : {}),
          ...(modern ? { modernTableHeaders: true } : {}),
          ...(cellWidowOff ? { cellWidowOff: true } : {}),
          ...(fnExtra > 0 ? { footnoteExtraPx: fnExtra, footnoteBands: fnBands } : {}),
        }
      }
      const styleOf = (id: string | undefined) =>
        (id ? doc?.parsed.styles.get(id) : defaultParaStyle)?.display
      const flags =
        b.type === 'image'
          ? imageParaPaginationMeta(b.originalXml, styleOf, doc?.parsed.docDefaults)
          : paraPaginationMeta(b.format, styleOf(b.styleId), doc?.parsed.docDefaults)
      const fnBands = footnoteBandsOf(b)
      const fnExtra = fnBands.reduce((s, band) => s + band.heightPx, 0)
      if (!flags && fnExtra === 0) return undefined
      return {
        ...flags,
        ...(fnExtra > 0 ? { footnoteExtraPx: fnExtra, footnoteBands: fnBands } : {}),
      }
    },
    [doc, blockByDocxIndex, defaultParaStyle, footnoteBandsOf],
  )

  // per-page footnote collection: the page of the referencing block → that page's footnote entries (number/text/estimated height)
  const pageFootnotesOf = useCallback(
    (blocks: BlockBox[], slices: PageSlice[]): PageNoteItem[][] => {
      const out: PageNoteItem[][] = slices.map(() => [])
      if (!doc || footnotes.length === 0 || !section) return out
      const noOf = new Map(footnotes.map((f, i) => [f.id, noteNo('footnote', f.id, i)]))
      for (const b of blocks) {
        if (b.docxIndex === undefined) continue
        const pb = blockByDocxIndex.get(b.docxIndex)
        if (!pb) continue
        const ids = blockNoteScanRuns(pb)
          .filter((r) => r.noteRef?.kind === 'footnote')
          .map((r) => r.noteRef!.id)
        if (ids.length === 0) continue
        const blockPage = pageAt(slices, b.top + 0.5) - 1
        const sec = sections.find((s) => b.docxIndex! <= s.lastBlockIndex)?.settings ?? section
        for (let ri = 0; ri < ids.length; ri++) {
          const id = ids[ri]
          const fn = footnotes.find((f) => f.id === id)
          if (!fn) continue
          // notes go to the page holding their reference line (a split
          // paragraph spreads its notes like Word); marker offsets were
          // resolved into noteBands (run order) by applyBlockMeta
          const band = b.noteBands?.length === ids.length ? b.noteBands[ri] : undefined
          const page = band
            ? pageAt(slices, b.top + (b.spaceBeforePx ?? 0) + band.offset + 0.5) - 1
            : blockPage
          const info = noteRenderInfoOf(fn, noOf.get(id) ?? 0, sec, 'footnote')
          out[page]?.push({
            no: noOf.get(id) ?? 0,
            id,
            text: fn.text,
            ...(fn.richParas ? { richParas: fn.richParas } : {}),
            ...(fn.noRefMark ? { noRefMark: true as const } : {}),
            height: info.height,
            lineHeightPx: info.lineHeightPx,
            fontSizePt: info.fontSizePt,
            ...(info.fontFamily ? { fontFamily: info.fontFamily } : {}),
          })
        }
      }
      return out
    },
    [doc, blockByDocxIndex, footnotes, sections, section, noteRenderInfoOf, noteNo],
  )

  // endnote-area entries (placed together at the document end, shared by pagination preview and page slicing): height measured with the final section's content width
  const endnoteItems = useMemo<PageNoteItem[]>(() => {
    if (!section || endnotes.length === 0) return []
    const sec = sections[sections.length - 1]?.settings ?? section
    return endnotes.map((n, i) => {
      const no = noteNo('endnote', n.id, i)
      const info = noteRenderInfoOf(n, no, sec, 'endnote')
      return {
        no,
        id: n.id,
        text: n.text,
        ...(n.richParas ? { richParas: n.richParas } : {}),
        ...(n.noRefMark ? { noRefMark: true as const } : {}),
        height: info.height,
        lineHeightPx: info.lineHeightPx,
        fontSizePt: info.fontSizePt,
        ...(info.fontFamily ? { fontFamily: info.fontFamily } : {}),
      }
    })
  }, [endnotes, sections, section, noteRenderInfoOf, noteNo])

  // canvas column mode:
  //  - 'uniform': every section shares one equal-width multi-column spec (and is LTR) —
  //    whole-page CSS multicol renders it (browser splits paragraphs across columns natively)
  //  - 'mixed': some multi-column section coexists with other specs (or RTL columns) —
  //    per-block column-layout decorations paint the engine's regions (block granularity)
  //  - 'none': no multi-column sections.
  // equalWidth="0" (unequal local layout columns) is not modeled, matching the engine's scope
  const colMode = useMemo<'none' | 'uniform' | 'mixed'>(() => {
    if (sections.length === 0) return 'none'
    if (!sections.some((s) => sectionColumns(s) > 1)) return 'none'
    const g0 = sectionColGeom(sections[0])
    const uniform =
      !sections.some(sectionBidi) &&
      // a same-count nextColumn boundary advances a column and a continuous one
      // balances the closed columns mid-page — whole-page CSS multicol can't
      // paint either, so such documents go through mixed mode
      !sections.some(
        (s, i) => i > 0 && (s.startType === 'nextColumn' || s.startType === 'continuous'),
      ) &&
      sections.every((s) => {
        const g = sectionColGeom(s)
        return (
          g.cols === g0.cols &&
          g.cols > 1 &&
          g.equalWidth &&
          Math.abs(g.colWidthPx - g0.colWidthPx) < 0.5 &&
          Math.abs(g.gapPx - g0.gapPx) < 0.5
        )
      })
    return uniform ? 'uniform' : 'mixed'
  }, [sections])

  // uniform-mode geometry for the whole-page CSS multicol path / measuring width swap
  const colFlow = useMemo(
    () => (colMode === 'uniform' ? sectionColGeom(sections[0]) : null),
    [colMode, sections],
  )

  // sectPr w:vAlign pages carry visual block translates (vAlignShiftSpecs), so
  // measurement must neutralize them exactly like mixed-column translates
  const hasVAlign = useMemo(
    () => sections.some((s) => s.settings.vAlign === 'center' || s.settings.vAlign === 'bottom'),
    [sections],
  )
  // vertical-text sections (verticalTextSpecs) ride the same translate channel
  const hasVertical = useMemo(() => sections.some((s) => sectionVertical(s.settings)), [sections])

  // single-flow measuring state for the columned canvas: uniform mode temporarily drops
  // the CSS columns and sets the width to the column width; mixed mode neutralizes the
  // per-block translates/gap compression (widths stay — line boxes must reflect column
  // wrapping). Either way DOM measurement yields 1-D coordinates matching the engine's
  // column flow (synchronous layout round-trip, no visible flicker)
  const measureSingleFlow = useCallback(
    function run<T>(pm: HTMLElement, fn: () => T): T {
      if (
        (colMode === 'none' && !hasVAlign && !hasVertical && !mirrorMargins) ||
        viewMode !== 'print'
      )
        return fn()
      pm.classList.add('measuring-columns')
      try {
        return fn()
      } finally {
        pm.classList.remove('measuring-columns')
      }
    },
    [colMode, hasVAlign, hasVertical, mirrorMargins, viewMode],
  )

  // column-flow geometry gate: when the canvas column layout is inactive, measure as full-width single flow; the geometry must drop cols to match
  const colGeomsFor = useCallback(
    (geoms: SectionGeom[]): SectionGeom[] => {
      if (colMode !== 'none' && viewMode === 'print') return geoms
      for (const g of geoms) if (g.cols) g.cols = undefined
      return geoms
    },
    [colMode, viewMode],
  )

  // real TOC page-number backfill: compute each heading's (docHeading) page from the current real page slicing.
  // Returns page numbers matching docHeadings in document order 1:1; returns null when not computable (page numbers left blank).
  const headingPages = useCallback((): number[] | null => {
    if (!editor || !section) return null
    const pm = document.querySelector('.editor-scroll .ProseMirror') as HTMLElement | null
    if (!pm) return null
    const factor = zoom / 100
    const { mBlocks, slices, secs } = measureSingleFlow(pm, () => {
      const origin = pm.getBoundingClientRect().top + canvasTop * factor
      const { blocks, totalHeight, sectBreaks } = measureBlocks(pm, origin, factor)
      const live = liveSections(sections, blocks, sectBreaks, delSectBreaks)
      let s: PageSlice[]
      // same row-split mode as the canvas pass, or TOC page numbers drift
      const splitOut: SliceOutputs = { rowSplits: [] }
      if (live.length > 0) {
        assignSections(blocks, live)
        s = sliceWithLineSplit(
          blocks,
          colGeomsFor(sectionGeoms(live, hfHeightsOf(live))),
          totalHeight,
          factor,
          blockMetaOf,
          splitOut,
        )
      } else {
        const contentH = twipsToPx(section.pageHeight) - effTopSingle - effBottomSingle
        s = sliceWithLineSplit(
          blocks,
          [
            {
              contentHeight: contentH,
              forceBreak: false,
              ...(singleFirstContentH !== undefined
                ? { firstContentHeight: singleFirstContentH }
                : {}),
            },
          ],
          totalHeight,
          factor,
          blockMetaOf,
          splitOut,
        )
      }
      return { mBlocks: blocks, slices: s, secs: live }
    })
    // same page-number algorithm as the footer path (w:pgNumType start offsets apply to single-section docs too)
    const nums = secs.length > 0 ? pageNumbers(slices, secs) : slices.map((_, i) => i + 1)
    const byEl = new Map(mBlocks.filter((b) => b.el).map((b) => [b.el as HTMLElement, b.top]))
    const pages: number[] = []
    for (const h of collectHeadings(editor.state.doc, editor.storage.listNumbering?.styles)) {
      const dom = editor.view.nodeDOM(h.pos) as HTMLElement | null
      const top = dom ? byEl.get(dom) : undefined
      const idx = top === undefined ? 1 : pageAt(slices, top + 1)
      pages.push(nums[Math.min(Math.max(idx, 1), nums.length) - 1] ?? idx)
    }
    return pages
  }, [
    editor,
    section,
    sections,
    delSectBreaks,
    zoom,
    blockMetaOf,
    canvasTop,
    effTopSingle,
    effBottomSingle,
    singleFirstContentH,
    hfHeightsOf,
    measureSingleFlow,
    colGeomsFor,
  ])

  /**
   * 位置 → 页码（索引 / 图表目录 / 引文目录都要）：与 headingPages 同一套测量与编号算法，
   * 只是喂给它的是一组任意 PM 位置。算不出来时返回 null，调用方把页码留空。
   */
  const positionsToPages = useCallback(
    (positions: number[], edge: 'top' | 'bottom' = 'top'): number[] | null => {
      if (!editor || !section || positions.length === 0) return null
      const pm = document.querySelector('.editor-scroll .ProseMirror') as HTMLElement | null
      if (!pm) return null
      const factor = zoom / 100
      const { mBlocks, slices, secs } = measureSingleFlow(pm, () => {
        const origin = pm.getBoundingClientRect().top + canvasTop * factor
        const { blocks, totalHeight, sectBreaks } = measureBlocks(pm, origin, factor)
        const live = liveSections(sections, blocks, sectBreaks, delSectBreaks)
        let sliced: PageSlice[]
        const splitOut: SliceOutputs = { rowSplits: [] }
        if (live.length > 0) {
          assignSections(blocks, live)
          sliced = sliceWithLineSplit(
            blocks,
            colGeomsFor(sectionGeoms(live, hfHeightsOf(live))),
            totalHeight,
            factor,
            blockMetaOf,
            splitOut,
          )
        } else {
          const contentH = twipsToPx(section.pageHeight) - effTopSingle - effBottomSingle
          sliced = sliceWithLineSplit(
            blocks,
            [
              {
                contentHeight: contentH,
                forceBreak: false,
                ...(singleFirstContentH !== undefined
                  ? { firstContentHeight: singleFirstContentH }
                  : {}),
              },
            ],
            totalHeight,
            factor,
            blockMetaOf,
            splitOut,
          )
        }
        return { mBlocks: blocks, slices: sliced, secs: live }
      })
      const nums = secs.length > 0 ? pageNumbers(slices, secs) : slices.map((_, i) => i + 1)
      const byEl = new Map(
        mBlocks.filter((b) => b.el).map((b) => [b.el as HTMLElement, { top: b.top, h: b.height }]),
      )
      return positions.map((pos) => {
        const dom = editor.view.nodeDOM(pos) as HTMLElement | null
        const box = dom ? byEl.get(dom) : undefined
        if (!box) return 1
        const y = edge === 'bottom' ? box.top + (box.h ?? 0) - 1 : box.top + 1
        const idx = pageAt(slices, y)
        return nums[Math.min(Math.max(idx, 1), nums.length) - 1] ?? idx
      })
    },
    [
      editor,
      section,
      sections,
      delSectBreaks,
      zoom,
      blockMetaOf,
      canvasTop,
      effTopSingle,
      effBottomSingle,
      singleFirstContentH,
      hfHeightsOf,
      measureSingleFlow,
      colGeomsFor,
    ],
  )

  // status-bar page number: real page slicing (same algorithm as the pagination preview). Edits remeasure with debounce; scrolling only relocates
  useEffect(() => {
    if (!doc || !section) {
      setPageInfo({ current: 1, total: 1 })
      setLastPageNo(null)
      pageLayoutRef.current = null
      return
    }
    const scroller = document.querySelector('.editor-scroll')
    if (!scroller) return
    // Blink lays text out at the zoomed font size and snaps line boxes to device
    // pixels, so block heights read under a 10% (or 88%) canvas zoom differ from
    // the 100% layout by up to a pixel per line — enough to move page breaks and
    // to park a paragraph in the wrong column of an unequal-width section
    // (genoffice#1970). Passes measure the canvas at zoom 1 and restore the
    // view zoom before the viewport-dependent reads (locate).
    let factor = zoom / 100
    const mTopPx = canvasTop
    // shared paper = the widest section's page; narrower pages are centered on it
    const paperWPx = paperWidthPx(sections, sections[0]?.settings ?? section)
    const pageLeftOf = (set: SectionSettings) => pageLeftPx(set, paperWPx)
    const mixedPaper = sections.some((s) => pageLeftOf(s.settings) > 0.5)
    const contentH = twipsToPx(section.pageHeight) - effTopSingle - effBottomSingle
    let slices: PageSlice[] = []
    let timer: number | null = null
    let suppressSig = ''
    let rowFillSig = ''
    // passes a pass schedules for itself (widths / suppression applied late);
    // a document whose column widths never settle must not paginate forever
    let followUps = 0
    let selfScheduled = false
    let retrigger: string[] = []
    // several reasons in one pass debounce into one follow-up: count passes, not reasons
    // decoration-only re-decisions (justify shrink, float flow) arrive after a
    // pass and re-run it from the changed block: they count against the same
    // cap, or a flip-flopping decision paginates forever
    const followUpAt = (why: string, dirtyIndex: number | null) => {
      retrigger.push(why)
      if (followUps >= MAX_FOLLOW_UP_PASSES) return
      selfScheduled = true
      onUpdate(null, dirtyIndex, true)
    }
    const followUp = (why: string) => followUpAt(why, null)
    let secWidthSig = ''
    let charSpaceSig = ''
    const colWidthPass = newWidthPassState()
    const pmEl = () => document.querySelector('.editor-scroll .ProseMirror') as HTMLElement | null
    const locate = () => {
      const pm = pmEl()
      if (!pm || slices.length === 0) return
      const pmRect = pm.getBoundingClientRect()
      const scrollRect = scroller.getBoundingClientRect()
      const origin = pmRect.top + mTopPx * factor
      // Multiple Pages: the active page is the one under the live window, probe its
      // first content line instead of the viewport middle
      const mpIdx = multipageActiveRef.current
      const mpFrame = mpIdx == null ? null : mpFramesRef.current[mpIdx]
      const wrapTop = pm.closest('.page-wrap')?.getBoundingClientRect().top ?? pmRect.top
      const midScreen = mpFrame
        ? wrapTop + (mpFrame.top + mTopPx + 1) * factor
        : Math.min(scrollRect.top + scrollRect.height / 2, pmRect.bottom)
      // slices use gapless virtual coordinates; subtract the page-gap height above the midpoint
      // (including mid-paragraph inline gaps and repeated-header clone rows, which carry
      // page-repeat-header but not page-gap)
      // page-turn gaps only, like the page frames: a split floating table's
      // in-table gaps count (they are page turns) while its carry spacer does
      // not — the two sums agree past the spacer, and inside the float's pages
      // only the former maps the midpoint onto the page shown there. Its
      // repeated-header clones are float content (the carry covers only the
      // gap bands; the continuation's page starts at the gap's bottom)
      let gapAbove = 0
      // mixed-column pages pull their gap (and everything below) up over the
      // vacated stacked space: add that back to land in the gapless coordinates
      let pullUpAbove = 0
      for (const gap of pm.querySelectorAll<HTMLElement>(
        '.page-gap:not(.page-gap-carry), .page-repeat-header',
      )) {
        if (gap.classList.contains('page-repeat-header') && insideFloatTable(gap)) continue
        const r = gap.getBoundingClientRect()
        if (r.top < midScreen) {
          gapAbove += Math.min(r.height, midScreen - r.top)
          pullUpAbove += Math.max(0, -parseFloat(gap.style.marginTop) || 0)
        }
      }
      const midY = (midScreen - origin - gapAbove) / factor + pullUpAbove
      // visible-page numbering so the status bar and F9 NUMPAGES agree with the gap widgets
      const current = visiblePageCount(slices, pageAt(slices, midY))
      const total = visiblePageCount(slices)
      setPageInfo((prev) =>
        prev.current === current && prev.total === total ? prev : { current, total },
      )
    }
    let lastPassAt = 0
    let lastPassMs = 0
    let lastBlocks: BlockBox[] = []
    let lastPre: PageSlice[] = []
    let lastOut: SliceOutputs | null = null
    let lastSecSig = ''
    /** top-level child count at the last pass: a streaming pass whose only
     *  trigger is the appended tail (dirty ≥ this) may carry the prefix's
     *  line/row samples; any user edit below the frontier (dirty < this)
     *  disables the carry — a same-height edit would otherwise keep stale
     *  line boxes that the height gate cannot see */
    let lastPassChildCount = 0
    let carriedSamples = 0
    /** first top-level index a transaction touched since the last pass; null once a trigger needs the whole document */
    let dirtyFrom: number | null = null
    let resumePasses = 0
    let resumeReject = ''
    let resumePage = -1
    let resumeDiag: Record<string, unknown> = {}
    /** top-level indices edited since the last pass; null once any other trigger disqualified the fast path */
    let fastEdits: Set<number> | null = new Set()
    let fastPasses = 0
    let fastReject = ''
    const sameBox = (a: BlockBox, b: BlockBox) =>
      a.el === b.el &&
      Math.abs(a.top - b.top) < 0.01 &&
      Math.abs(a.height - b.height) < 0.01 &&
      a.section === b.section &&
      a.docxIndex === b.docxIndex &&
      !!a.floated === !!b.floated &&
      !!a.emptyPara === !!b.emptyPara &&
      (a.spaceBeforePx ?? 0) === (b.spaceBeforePx ?? 0)
    // pages above the first changed block paginate as before: slice again from
    // the page before the one holding that block (keep-with-next and widow
    // rules reach back at most one page), provided that page opens on a block top
    const resumeFor = (
      blocks: BlockBox[],
      secSig: string,
      dirty: number | null,
    ): PassResume | null => {
      const reject = (why: string) => {
        resumeReject = why
        return null
      }
      if (dirty === null) return reject('trigger')
      if (!editor || !lastOut || lastPre.length < 2 || lastBlocks.length === 0)
        return reject('state')
      if (secSig !== lastSecSig) return reject('sections')
      if (viewMode === 'print' && hasVertical) return reject('layout')
      const n = Math.min(blocks.length, lastBlocks.length)
      let d = 0
      while (d < n && sameBox(blocks[d], lastBlocks[d])) d++
      const geomDiff = d
      const { doc: pmDoc } = editor.state
      let trBlock = -1
      if (dirty < pmDoc.childCount) {
        let pos = 0
        for (let i = 0; i < dirty; i++) pos += pmDoc.child(i).nodeSize
        const el = editor.view.nodeDOM(pos)
        const bi = blocks.findIndex((b) => b.el === el)
        if (bi < 0) return reject('block')
        trBlock = bi
        d = Math.min(d, bi)
      }
      const a = blocks[geomDiff]
      const b = lastBlocks[geomDiff]
      resumeDiag = {
        dirty,
        trBlock,
        geomDiff,
        geomField:
          a && b
            ? (
                [
                  'el',
                  'top',
                  'height',
                  'section',
                  'docxIndex',
                  'floated',
                  'emptyPara',
                  'spaceBeforePx',
                ] as const
              ).find((f) =>
                f === 'top' || f === 'height'
                  ? Math.abs((a[f] ?? 0) - (b[f] ?? 0)) >= 0.01
                  : (a[f] ?? null) !== (b[f] ?? null),
              )
            : 'length',
        counts: [blocks.length, lastBlocks.length],
      }
      if (d <= 0) return reject('top')
      if (d >= blocks.length) d = blocks.length - 1
      const dirtyPage = pageAt(lastPre, blocks[d].top + 0.5) - 1
      for (let p = dirtyPage - 1; p > 0; p--) {
        if (!isResumePage(lastPre, p)) continue
        const page = lastPre[p]
        let k = -1
        for (let i = 0; i < d; i++) {
          if (Math.abs(blocks[i].top - page.start) < 0.5) {
            k = i
            break
          }
        }
        if (k < 0 || blocks[k].floated) continue
        // line samples and row boxes of the blocks above are geometry of the
        // unchanged pages: carry them over instead of sampling the DOM again
        for (let i = 0; i < k; i++) {
          const prev = lastBlocks[i]
          if (prev.lineBoxes) blocks[i].lineBoxes = prev.lineBoxes
          if (prev.lineLeadPx !== undefined) blocks[i].lineLeadPx = prev.lineLeadPx
          if (prev.tableRows) blocks[i].tableRows = prev.tableRows
          if (prev.colWraps) blocks[i].colWraps = prev.colWraps
          if (prev.oversizeLineH !== undefined) blocks[i].oversizeLineH = prev.oversizeLineH
        }
        resumePage = p
        return { prevSlices: lastPre, page: p, block: k, prevOut: lastOut }
      }
      return reject('page')
    }
    // a keystroke that leaves its paragraph the same height moves no page
    // boundary: keep the previous slicing instead of re-measuring the document
    const tryFastPass = (edited: Set<number>): boolean => {
      const reject = (why: string) => {
        fastReject = why
        return false
      }
      if (!editor || isPhasedContentPending() || lastBlocks.length === 0) return reject('state')
      // column/vAlign placement only translates blocks (heights compare as
      // measured); vertical-text blocks are shown as writing-mode boxes
      if (viewMode === 'print' && hasVertical) return reject('layout')
      const { doc: pmDoc } = editor.state
      const items: FastPassBlock[] = []
      let pos = 0
      let i = 0
      for (const idx of [...edited].sort((a, b) => a - b)) {
        if (idx >= pmDoc.childCount) return reject('index')
        for (; i < idx; i++) pos += pmDoc.child(i).nodeSize
        const el = editor.view.nodeDOM(pos) as HTMLElement | null
        const prev = el ? lastBlocks.find((b) => b.el === el) : undefined
        if (!el || !prev) return reject('block')
        items.push({ el, prev })
      }
      return blocksKeepSlicing(items, slices, factor) || reject('geometry')
    }
    const remeasure = () => {
      timer = null
      lastPassAt = performance.now()
      const edited = fastEdits
      fastEdits = new Set()
      const dirty = dirtyFrom
      dirtyFrom = Infinity
      try {
        const zoomEl = scroller.querySelector<HTMLElement>('.doc-zoom')
        const swapZoom = zoomEl !== null && Math.abs(zoom - 100) > 0.01
        const scrollTop = scroller.scrollTop
        const scrollLeft = scroller.scrollLeft
        if (swapZoom) {
          zoomEl.style.zoom = '1'
          factor = 1
        }
        let fast = false
        try {
          fast = Boolean(edited && edited.size > 0 && tryFastPass(edited))
          if (!fast) {
            if (!edited) fastReject = 'trigger'
            else if (edited.size === 0) fastReject = 'none'
            remeasurePass(dirty)
          }
        } finally {
          if (swapZoom) {
            zoomEl.style.zoom = String(zoom / 100)
            factor = zoom / 100
            scroller.scrollTop = scrollTop
            scroller.scrollLeft = scrollLeft
          }
        }
        if (fast) {
          fastPasses++
          const dbg = (window as unknown as Record<string, Record<string, unknown>>).__pageDebug
          if (dbg) dbg.fastPasses = fastPasses
        }
        locate()
      } finally {
        lastPassMs = performance.now() - lastPassAt
        // a pass that threw between the add and the pre-setPageGaps remove
        // must not leave the gap widgets hidden
        pmEl()?.classList.remove('measuring-natural')
      }
    }
    const remeasurePass = (dirty: number | null) => {
      const pm = pmEl()
      if (!pm) return
      followUps = selfScheduled ? followUps + 1 : 0
      selfScheduled = false
      retrigger = []
      const tStart = performance.now()
      let tMeasure = 0
      let tSlice = 0
      let sliceIters = 0
      let sliceSplit = ''
      // consecutive anchor-paragraph runs collapse onto their band union before
      // measurement (layout-affecting, idempotent)
      syncAnchorBands(pm, factor, (doc?.parsed.compatibilityMode ?? 0) >= 15)
      // later blocks were read before this pass's writes landed: one more
      // pass settles the chain (bounded by MAX_FOLLOW_UP_PASSES)
      const obstaclesChanged = syncWrapObstacles(pm, factor, editor.view)
      // natural-flow measuring state: in-paragraph gap widgets force a line break
      // at the PREVIOUS pass's cut, so measuring with them in layout re-confirms
      // that cut even after decoration-only reflows (justify space-shrink) moved
      // the natural wrap points — a justified page-last line then stayed
      // stretched sparse until an at-boundary edit (r177). Hidden, sampling AND
      // cut-anchor resolution below see the natural wrap; removed before
      // setPageGaps so widget building and later display-state reads (strip
      // alignment, cut overlays, locate) run against the real layout.
      pm.classList.add('measuring-natural')
      // a columned canvas measures + slices in the single-flow measuring state (fillLineBoxes
      // also reads the DOM for line sampling, so it must share the state); display-state DOM
      // reads like gap positioning happen outside the measuring state
      const measured = measureSingleFlow(pm, () => {
        const t0 = performance.now()
        const origin = pm.getBoundingClientRect().top + mTopPx * factor
        const { blocks, totalHeight, floats, sectBreaks } = measureBlocks(pm, origin, factor)
        if (hasVertical)
          for (const b of blocks) if (b.el && !b.floated) b.inlineExtraPx = blockInlineExtraPx(b.el)
        carriedSamples += carryStreamedSamples(blocks, lastBlocks, {
          pending: isPhasedContentPending(),
          dirty,
          lastPassChildCount,
        })
        tMeasure = performance.now() - t0
        // multi-section: assign blocks to sections by docxIndex; each section has its own content height / forced breaks.
        // liveSections: when a section-break block is deleted, that section merges into the next in real time (effective before saving)
        const secList =
          sections.length > 0 ? liveSections(sections, blocks, sectBreaks, delSectBreaks) : null
        if (secList) assignSections(blocks, secList)
        // the endnote area takes part in page slicing (placed together at the document end; overflows continue on later pages)
        const withEndnotes = appendEndnotesBlock(
          blocks,
          totalHeight,
          endnoteItems,
          FOOTNOTE_SEPARATOR_H,
        )
        // floating boxes below the flow end still need pages to land on; boxes
        // reaching only into the last page's bottom margin stay there (Word
        // draws anchored objects over the margin instead of opening a page)
        const lastSec = secList?.[secList.length - 1]?.settings ?? section
        const flowWithFloats = appendFloatSpillBlock(
          blocks,
          withEndnotes?.totalHeight ?? totalHeight,
          floats,
          lastSec ? twipsToPx(lastSec.marginBottom) : 0,
        )
        const flowH = flowWithFloats ?? withEndnotes?.totalHeight ?? totalHeight
        const hfHs = secList ? hfHeightsOf(secList) : null
        const secSig = secList
          ? secList
              .map((s) => `${s.firstBlockIndex}:${s.lastBlockIndex}:${s.startType ?? ''}`)
              .join('|')
          : ''
        const resume = resumeFor(blocks, secSig, dirty)
        if (resume) resumePasses++
        const t1 = performance.now()
        // rowSplits enables the per-cell row split; the canvas only needs the
        // matching row heights (the preview applies the cell shifts)
        const sliceOut: SliceOutputs = {
          rowFills: [],
          rowSplits: [],
          floatVShifts: [],
          floatFlows: [],
          floatSplits: [],
          oversizeClips: [],
        }
        const s = secList
          ? sliceWithLineSplit(
              blocks,
              colGeomsFor(sectionGeoms(secList, hfHs!)),
              flowH,
              factor,
              blockMetaOf,
              sliceOut,
              resume ?? undefined,
            )
          : sliceWithLineSplit(
              blocks,
              [
                {
                  contentHeight: contentH,
                  forceBreak: false,
                  ...(singleFirstContentH !== undefined
                    ? { firstContentHeight: singleFirstContentH }
                    : {}),
                },
              ],
              flowH,
              factor,
              blockMetaOf,
              sliceOut,
              resume ?? undefined,
            )
        tSlice = performance.now() - t1
        lastPre = sliceOut.preParity ?? []
        lastOut = sliceOut
        lastSecSig = secSig
        sliceIters = sliceOut.iterations ?? 0
        sliceSplit = `${Math.round(sliceOut.fillMs ?? 0)}+${Math.round(sliceOut.sliceRunMs ?? 0)}`
        return {
          blocks,
          secList,
          hfHs,
          s,
          floats,
          rowFills: sliceOut.rowFills ?? [],
          floatVShifts: sliceOut.floatVShifts ?? [],
          floatFlows: sliceOut.floatFlows ?? [],
          floatSplits: sliceOut.floatSplits ?? [],
          oversizeClips: sliceOut.oversizeClips ?? [],
        }
      })
      const {
        blocks,
        secList,
        hfHs,
        floats,
        rowFills,
        floatVShifts,
        floatFlows,
        floatSplits,
        oversizeClips,
      } = measured
      slices = measured.s
      lastBlocks = blocks
      lastPassChildCount = editor?.state.doc.childCount ?? lastPassChildCount
      pageLayoutRef.current = { blocks, slices, sections: secList ?? [] }
      if (mirrorMargins) locateCaretPageRef.current()
      const blockIndex = new BlockIndex(blocks)
      // document-end footer shows the last page's displayed number, not the physical count
      if (slices.length > 0) {
        const lastIdx = slices.length - 1
        const num = secList ? pageNumbers(slices, secList)[lastIdx] : slices.length
        setLastPageNo({
          num,
          text: secList
            ? formatPageNumber(
                num,
                secList[Math.min(slices[lastIdx].section, secList.length - 1)]?.pageNumberFmt,
              )
            : String(num),
        })
      }
      // Auto-refresh TOC page numbers from the fresh slicing, like Word's field
      // update. Gated on dirtyRef — our pagination approximates Word's, so a
      // pristine open keeps the file's numbers. History-exempt: a field result
      // change is not an edit to undo.
      if (editor && dirtyRef.current && slices.length > 0) {
        const nums = secList ? pageNumbers(slices, secList) : slices.map((_, n) => n + 1)
        const byEl = new Map(blocks.filter((b) => b.el).map((b) => [b.el as HTMLElement, b.top]))
        const headings = collectHeadings(editor.state.doc, editor.storage.listNumbering?.styles)
        // formatted with the owning section's pgNumType, like the header/footer numbers
        const displays = headings.map((h) => {
          const dom = editor.view.nodeDOM(h.pos) as HTMLElement | null
          const top = dom ? byEl.get(dom) : undefined
          if (top === undefined) return undefined
          const idx = Math.min(Math.max(pageAt(slices, top + 1), 1), nums.length)
          const fmt =
            secList?.[Math.min(slices[idx - 1].section, secList.length - 1)]?.pageNumberFmt
          return formatPageNumber(nums[idx - 1] ?? idx, fmt)
        })
        const tr = editor.state.tr
        if (applyTocPageDisplays(editor.state.doc, tr, headings, displays)) {
          tr.setMeta('addToHistory', false)
          const before = editor.state.doc
          editor.view.dispatch(tr)
          // a field refresh is not a user edit: keep the AI freshness baseline
          carryDocSeen(editor, before)
        }
      }
      // M4 always-on pagination in the canvas: render page gaps before page-leading blocks
      // (print view only; gaps don't count as content — measureBlocks subtracts them, so
      // slice results are gap-independent and refresh is idempotent)
      let tGapsBuild: number | undefined
      let tSetGaps: number | undefined
      let tCommit: number | undefined
      const tGaps0 = performance.now()
      if (editor) {
        const gaps: PageGapSpec[] = []
        // in-table gap height per split floating table (its anchor paragraph
        // skips the same distance to start beside the last portion)
        const carryGaps = new Map<number, number>()
        const overlayCutAnchors: LineAnchor[] = []
        const lineRectsOf = createLineRectsCache()
        const gapIds = new Set<string>()
        let firstPageFloats: { els: HTMLElement[]; key: string } | undefined
        if (viewMode === 'print' && !readMode) {
          const pmRect = pm.getBoundingClientRect()
          const pageNotes = pageFootnotesOf(blocks, slices)
          // per-page header/footer for the gaps (previous page's footer + next page's
          // header), variant-selected like the pagination preview (first page / odd-even /
          // per-section references), with real page numbers for the '#' marker
          const nums = secList ? pageNumbers(slices, secList) : slices.map((_, n) => n + 1)
          const firsts = sectionFirstPages(slices)
          const parsed = doc.parsed
          // floating shapes (watermarks) must not stack into the strip (mirrors
          // PaginationPreview); they render separately as per-page behind-text images
          // measured and document-derived section lists agree except mid-transition:
          // bridge them by the break paragraph so the strip matches what an edit targets
          const resolveLive = (si: number, kind: 'header' | 'footer', variant: HfView) => {
            const end = secList?.[si]?.lastBlockIndex
            const hsi =
              end === undefined ? -1 : hfSections.findIndex((s) => s.lastBlockIndex === end)
            return hfResolveAt(hsi >= 0 ? hsi : si, kind, variant)
          }
          const pageHfOf = (
            pageIdx: number,
            kind: 'header' | 'footer',
          ): {
            value: HeaderFooter | null
            images?: HfImage[]
            floats: HfImage[]
            section: number
            variant: HfView
          } => {
            const pageNo = nums[pageIdx]
            // row-anchored logos render inside the strip (off their anchor row), not on the float layer
            const split = (imgs?: HfImage[] | null) => ({
              images: imgs?.filter((img) => !img.floating || hfImageHangsOnPara(img)),
              floats: [
                ...(kind === 'header' && pendingWatermarkImage ? [pendingWatermarkImage] : []),
                ...(imgs?.filter(
                  (img) =>
                    img.floating &&
                    !hfImageHangsOnPara(img) &&
                    !(watermarkDirty && (img.wordArt || img.watermark)),
                ) ?? []),
              ],
            })
            const pageSlice = slices[pageIdx]
            const si = secList ? Math.min(pageSlice.section, secList.length - 1) : 0
            const variant: HfView =
              !secList || secList.length <= 1
                ? titlePg && pageIdx === 0
                  ? 'first'
                  : evenOddHf && pageNo % 2 === 0
                    ? 'even'
                    : 'default'
                : hfVariantOf(secList[si].titlePg, firsts[pageIdx], evenOddHf, pageNo)
            const resolved = resolveLive(si, kind, variant)
            return { value: resolved.value, ...split(resolved.images), section: si, variant }
          }
          // Like Word there is no variant switcher: a header/footer part is edited on a
          // page that shows it. The edge areas cover page 1's header and the last page's
          // footer; a gap strip for any other (section, variant) pair is kept even while
          // the part is empty so it still has a double-click target (an empty even-page
          // header, a first-page footer on a multi-page document, ...)
          const edgeHeaderHf = slices.length > 0 ? pageHfOf(0, 'header') : null
          const edgeFooterHf = slices.length > 0 ? pageHfOf(slices.length - 1, 'footer') : null
          const gapStripNeeded = (
            gap: ReturnType<typeof pageHfOf>,
            edge: ReturnType<typeof pageHfOf> | null,
          ) =>
            hfHasVisibleContent(gap.value, gap.images) ||
            gap.variant !== edge?.variant ||
            gap.section !== edge.section
          /** page geometry a page's floating header images position against */
          const floatBoxOf = (pageIdx: number): HfFloatBox => {
            const s = secList?.[slices[pageIdx].section]?.settings ?? section
            const hfH = hfHs?.[slices[pageIdx].section] ?? singleHfPx
            const side = pageMargins(s, nums[pageIdx], mirrorMargins)
            return {
              pageW: twipsToPx(s.pageWidth),
              pageH: twipsToPx(s.pageHeight),
              marginLeft: twipsToPx(side.left),
              marginRight: twipsToPx(side.right),
              marginTop: effectiveTopPx(s, hfH.headerPx),
              marginBottom: effectiveBottomPx(s, hfH.footerPx),
              headerDist: twipsToPx(s.headerDist ?? 720),
              sectMarginTop: twipsToPx(s.marginTop),
              sectMarginBottom: twipsToPx(s.marginBottom),
              paperX: pageLeftOf(s),
              hostLeft: twipsToPx(s.marginLeft),
            }
          }
          const pageNoTextOf = (pageIdx: number) =>
            formatPageNumber(
              nums[pageIdx],
              secList?.[Math.min(slices[pageIdx].section, secList.length - 1)]?.pageNumberFmt,
            )
          const hfSig = (v: HeaderFooter | null | undefined) =>
            v ? `${v.text}·${v.pageNumber ? 1 : 0}·${v.paras?.length ?? 0}` : ''
          // identity + placement of floating header images: widget keys must change
          // when the watermark image or its position changes, not just its count
          // (dataUrl hashed over the edges only — enough to tell images apart
          // without walking megabytes of base64 per page per rebuild)
          const floatSig = (imgs: HfImage[]) =>
            imgs
              .map(
                (f) =>
                  `${f.dataUrl.length}:${hashStr(f.dataUrl.slice(0, 1024) + f.dataUrl.slice(-1024))}:${f.posXPx ?? f.posH ?? ''}:${f.posYPx ?? f.posV ?? ''}:${f.posHRel ?? ''}${f.posVRel ?? ''}:${f.widthPx ?? ''}x${f.heightPx ?? ''}${f.washout ? ':w' : ''}${f.rotationDeg ? `:r${f.rotationDeg}` : ''}${f.wordArt ? `:t${f.wordArt.text}` : ''}`,
              )
              .join('|')
          const visiblePages = visiblePageCount(slices)
          const canvasPaperW = pmRect.width / factor
          const canvasSet = secList?.[0]?.settings ?? section
          const canvasContentWPx = canvasSet
            ? twipsToPx(canvasSet.pageWidth - canvasSet.marginLeft - canvasSet.marginRight)
            : 0
          // mirrored documents pin the strips too: even pages read the swapped margins
          const mixedWidths =
            mixedPaper ||
            mirrorMargins ||
            (canvasSet != null &&
              (secList ?? []).some(
                (s) =>
                  Math.abs(
                    twipsToPx(
                      s.settings.pageWidth - s.settings.marginLeft - s.settings.marginRight,
                    ) - canvasContentWPx,
                  ) > 0.5,
              ))
          // equal-width docs: strip centered, clamped to the canvas paper. Differing-width
          // docs: strip gets its section's width and is aligned to the body blocks' left
          // edge afterwards by measurement (alignGapHfStrips) — gap-box origins vary per
          // gap kind, so no static left works here
          const sizeGapHf = (el: HTMLElement, box: { contentWidth: number }) => {
            if (mixedWidths) {
              el.style.width = `${box.contentWidth}px`
              el.style.left = '0px'
              el.style.transform = 'none'
            } else {
              el.style.width = `${Math.min(box.contentWidth, canvasPaperW)}px`
            }
          }
          // page x of a gap strip's left edge, mirroring sizeGapHf (centered, or on the body's left margin)
          const gapStripLeft = (
            set: SectionSettings,
            box: { contentWidth: number },
            pageIdx: number,
          ) =>
            mixedWidths
              ? twipsToPx(pageMargins(set, nums[pageIdx], mirrorMargins).left)
              : (canvasPaperW - Math.min(box.contentWidth, canvasPaperW)) / 2
          // paper x of a page's body left edge: its section's page offset plus the
          // page's own (mirrored) left margin
          const bodyLeftOf = (set: SectionSettings, pageIdx: number) =>
            pageLeftOf(set) + twipsToPx(pageMargins(set, nums[pageIdx], mirrorMargins).left)
          // strip geometry baked in at creation (sizeGapHf, --hf-ml): the gap key's
          // mKey carries the NEXT section's side margins only, while the footer strip
          // is sized and inset by the PREVIOUS section — a left-margin edit on that
          // section alone must not reuse the old footer widget at its stale inset
          const stripGeomSig = (set: typeof canvasSet, pageIdx: number) => {
            if (!set) return ''
            const b = sectionPageBox(set)
            return [bodyLeftOf(set, pageIdx), b.contentWidth, b.headerDist, b.footerDist]
              .map((v) => v.toFixed(1))
              .join(',')
          }
          slices.slice(1).forEach((slice, k) => {
            // a same-start predecessor that is zero-height is a deliberate blank page
            // (leading/double w:br, even/odd parity): it needs its own gap band so the
            // blank sheet paints (pad below covers its full paper height); other
            // same-start duplicates draw only one band
            if (slice.start === slices[k].start && slices[k].end > slices[k].start) return
            // gap = previous page's (its section's) bottom margin + inter-page band + this page's (its section's) top margin
            const prevSec = secList?.[slices[k].section]?.settings ?? section
            const nextSec = secList?.[slice.section]?.settings ?? section
            // effective margins after header/footer push-down (an over-tall header pushes
            // the body down); a titlePg section's first page uses the first-page variant's
            // heights so the gap band matches the slice capacity (firstContentHeight)
            const hfOfPage = (idx: number): { headerPx: number; footerPx: number } => {
              const h = hfHs?.[slices[idx].section] ?? singleHfPx
              return firsts[idx]
                ? {
                    headerPx: h.firstHeaderPx ?? h.headerPx,
                    footerPx: h.firstFooterPx ?? h.footerPx,
                  }
                : h
            }
            const nextHf = hfOfPage(k + 1)
            const prevHf = hfOfPage(k)
            const metrics = {
              marginTop: effectiveTopPx(nextSec, nextHf.headerPx),
              marginBottom: effectiveBottomPx(prevSec, prevHf.footerPx),
              marginLeft: twipsToPx(nextSec.marginLeft),
              marginRight: twipsToPx(nextSec.marginRight),
              // header/footer strip inset on the paper (alignGapHfStrips): survives
              // the inline/in-cell gaps below overriding marginLeft/Right with the host
              // block's paper offset (which folds in paragraph indents and cell positions)
              sectionMarginLeft: bodyLeftOf(nextSec, k + 1),
              sectionMarginRight: twipsToPx(nextSec.marginRight),
              sectionMarginTop: twipsToPx(nextSec.marginTop),
              ...(mixedPaper
                ? { pageLeft: pageLeftOf(nextSec), pageWidth: twipsToPx(nextSec.pageWidth) }
                : {}),
            }
            // a page ended early (explicit break / section break / keepNext) leaves unused
            // content height; pad the gap so the canvas paints the full paper height and the
            // footer stays at the paper bottom. Uniform multi-column pages span columns ×
            // height with the browser compressing the flow, skip; mixed-column pages use the
            // engine's physical height and pull the gap up over the vacated stacked space.
            const prevContentH =
              twipsToPx(prevSec.pageHeight) -
              effectiveTopPx(prevSec, prevHf.headerPx) -
              metrics.marginBottom
            const used = slices[k].end - slices[k].start + (slices[k].repeatHeader?.height ?? 0)
            const items = pageNotes[k] ?? []
            const fnH =
              items.length > 0 ? items.reduce((s, n) => s + n.height, 0) + FOOTNOTE_SEPARATOR_H : 0
            const physUsed = slices[k].regions
              ? colMode === 'mixed'
                ? (slices[k].physHeight ?? used)
                : null
              : used
            const remaining = physUsed === null ? 0 : Math.max(0, prevContentH - physUsed)
            const pullUp = physUsed === null ? 0 : Math.max(0, used - physUsed)
            // used excludes the reserved footnote height (footnoteExtraPx inflates capacity
            // bookkeeping, not DOM coordinates), and the notes area already extends the gap
            // by fnH: pad covers only the rest of the shortfall
            const pad = Math.max(0, Math.round(remaining - fnH))
            // previous page's footer (bottom-margin band) + next page's header (top-margin
            // band), so the canvas shows headers/footers on every page like Word
            const gapFooter = pageHfOf(k, 'footer')
            const gapHeader = pageHfOf(k + 1, 'header')
            const hfEls: HTMLElement[] = []
            if (gapStripNeeded(gapFooter, edgeFooterHf)) {
              const box = sectionPageBox(prevSec)
              const el = makeGapHfEl({
                kind: 'footer',
                value: gapFooter.value ?? { text: '' },
                images: gapFooter.images,
                pageNo: pageNoTextOf(k),
                pageTotal: visiblePages,
                geom: { ...hfStripGeom(prevSec), stripLeft: gapStripLeft(prevSec, box, k) },
              })
              Object.assign(el.dataset, {
                hfKind: 'footer',
                hfSection: String(gapFooter.section),
                hfVariant: gapFooter.variant,
                hfPageIdx: String(k),
                hfPage: pageNoTextOf(k),
                hfTotal: String(visiblePages),
              })
              el.style.top = 'auto'
              el.style.bottom = `${GAP_BAND + metrics.marginTop + box.footerDist}px`
              sizeGapHf(el, box)
              // the footer belongs to the page ABOVE the gap: its own section's
              // left margin, not the next section's (alignGapHfStrips)
              el.style.setProperty('--hf-ml', `${bodyLeftOf(prevSec, k)}px`)
              hfEls.push(el)
            }
            if (gapStripNeeded(gapHeader, edgeHeaderHf)) {
              const box = sectionPageBox(nextSec)
              // the strip cannot start below the body top: a top margin under headerDist pins it higher
              const headerStripTop = Math.min(box.headerDist, metrics.marginTop)
              const el = makeGapHfEl({
                kind: 'header',
                value: gapHeader.value ?? { text: '' },
                images: gapHeader.images,
                pageNo: pageNoTextOf(k + 1),
                pageTotal: visiblePages,
                geom: {
                  ...hfStripGeom(nextSec),
                  headerStripTop,
                  stripLeft: gapStripLeft(nextSec, box, k + 1),
                },
              })
              Object.assign(el.dataset, {
                hfKind: 'header',
                hfSection: String(gapHeader.section),
                hfVariant: gapHeader.variant,
                hfPageIdx: String(k + 1),
                hfPage: pageNoTextOf(k + 1),
                hfTotal: String(visiblePages),
              })
              el.style.bottom = 'auto'
              el.style.top = `calc(100% - ${metrics.marginTop - headerStripTop}px)`
              sizeGapHf(el, box)
              el.style.setProperty('--hf-ml', `${bodyLeftOf(nextSec, k + 1)}px`)
              hfEls.push(el)
            }
            // next page's floating header images (picture watermarks): behind-text,
            // positioned from that page's origin (the gap's bottom edge is marginTop
            // above it), like PaginationPreview's per-page watermark layer
            for (const img of gapHeader.floats) {
              hfEls.push(makeHfFloatImgEl(img, floatBoxOf(k + 1), 'gap'))
            }
            const hfProps =
              hfEls.length > 0
                ? {
                    hfEls,
                    // key must cover everything baked into the widgets (both pages'
                    // formatted numbers + total count, both sections' strip geometry,
                    // and the (section, variant) each strip edits — a Different First
                    // Page / Odd & Even toggle can swap the variant behind identical
                    // text), or stale PAGE/NUMPAGES / strip insets / edit targets
                    // survive reuse
                    hfKey: `${pageNoTextOf(k)}·${pageNoTextOf(k + 1)}·${visiblePages}·${gapFooter.section}${gapFooter.variant[0]}·${gapHeader.section}${gapHeader.variant[0]}·${hfSig(gapFooter.value)}·${hfSig(gapHeader.value)}·f${floatSig(gapHeader.floats)}·g${mixedWidths ? 1 : 0}:${stripGeomSig(prevSec, k)}:${stripGeomSig(nextSec, k + 1)}`,
                  }
                : {}
            // previous page's footnotes: rendered into the top of the gap (page-bottom area), with the gap enlarged by the reserved height.
            // in-table gaps carry no footnote area (absolute positioning inside a table-row is unreliable); footnotes stay in the end-of-document list
            let notes: HTMLElement | undefined
            let notesKey: string | undefined
            let notesMetrics = metrics
            if (items.length > 0) {
              const contentW = twipsToPx(
                prevSec.pageWidth - prevSec.marginLeft - prevSec.marginRight,
              )
              const notesLeft = bodyLeftOf(prevSec, k)
              notes = makeGapNotesEl(
                items,
                notesLeft,
                contentW,
                fnH,
                footnoteLineHeightPx(prevSec.docGrid),
                (id) => editNote('footnote', id),
              )
              notesKey = `${Math.round(fnH)}:${notesLeft.toFixed(1)}:${items.map((n) => `${n.no}${n.text}`).join('|')}`
              notesMetrics = { ...metrics, marginBottom: metrics.marginBottom + fnH }
            }
            const markShown = () => items.forEach((n) => gapIds.add(n.id))
            // split floating table: the boundary is one of its row cuts, so the
            // page turn is an in-table gap of the float; the anchor paragraph
            // below it shares that top and must not take a block gap
            const fsplit = floatSplits.find((f) =>
              f.cutYs.some((y) => Math.abs(y - slice.start) < 0.5),
            )
            const fsBlock = fsplit
              ? blocks[blockIndex.firstAtTop(fsplit.blockTop, (bb) => !!bb.el && !!bb.floatTable)]
              : undefined
            const i = fsBlock ? -1 : blockIndex.firstAtTop(slice.start)
            if (i >= 0 && blocks[i].el) {
              // footnotes sit at the paper bottom (Word): shift past the padding
              if (notes && pad > 0) notes.style.top = `${5 + pad}px`
              gaps.push({
                el: blocks[i].el!,
                boundaryY: slice.start,
                metrics:
                  pad > 0
                    ? { ...notesMetrics, marginBottom: notesMetrics.marginBottom + pad }
                    : notesMetrics,
                ...(pullUp > 0.5 ? { pullUp } : {}),
                ...(blocks[i].breakBefore || (i > 0 && blocks[i - 1].breakAfter)
                  ? { suppressLeadMt: true }
                  : {}),
                ...(notes ? { notes, notesKey } : {}),
                ...hfProps,
              })
              markShown()
              return
            }
            // mid-paragraph page break (line-level cut point): insert an inline gap at the broken line. In-table cut points are not decorated yet
            const b = fsBlock ?? blockIndex.containing(slice.start, (bb) => !!bb.el)
            if (!b?.el) {
              // deliberate trailing blank page (document ends with a page break): no
              // anchor block exists — hang the gap at the document end so the blank
              // sheet paints (min-height extension below covers its paper height)
              if (k + 2 === slices.length) {
                gaps.push({
                  pos: editor.state.doc.content.size,
                  kind: 'inline',
                  boundaryY: slice.start,
                  metrics:
                    pad > 0
                      ? { ...notesMetrics, marginBottom: notesMetrics.marginBottom + pad }
                      : notesMetrics,
                  ...(pullUp > 0.5 ? { pullUp } : {}),
                  ...hfProps,
                })
                markShown()
              }
              return
            }
            // block-relative Y of the cut (a shifted float's rows start at its --tblp-dy)
            const cutOff =
              slice.start - b.top - (b.spaceBeforePx ?? 0) - (fsBlock ? fsplit!.dyPx : 0)
            if (b.el.querySelector('tr')) {
              // in-table cut point: insert an in-table gap row (display:table-row widget)
              // before the broken row (next page's first row). Positioning must subtract the
              // gap's own height: a tr's DOM offset includes in-table gaps above it, so
              // subtract them before comparing with the slice's gapless virtual coordinates
              const gapRects = Array.from(b.el.querySelectorAll('.page-gap-inline')).map((g) =>
                g.getBoundingClientRect(),
              )
              const elTop = b.el.getBoundingClientRect().top
              let matched = false
              let cutRow: Element | null = null
              for (const tr of Array.from(b.el.querySelectorAll('tr')).filter(
                (r) =>
                  !r.closest('.doc-nested-table') && !r.classList.contains('page-repeat-header'),
              )) {
                const trTop = tr.getBoundingClientRect().top
                const gapsAbove = gapRects.reduce((s, g) => (g.top <= trTop ? s + g.height : s), 0)
                const off = (trTop - elTop - gapsAbove) / factor
                // last real row starting at/above the cut = the row the cut falls inside
                if (!tr.classList.contains('page-gap') && off <= cutOff + 0.5) cutRow = tr
                if (Math.abs(off - cutOff) < 1.5) {
                  matched = true
                  try {
                    const $pos = editor.view.state.doc.resolve(editor.view.posAtDOM(tr, 0))
                    // w:tblHeader repetition: the engine reserved slice.repeatHeader.height
                    // at the top of this page's column, so cloning the source header rows
                    // below the gap fills exactly that space. Clones are decorations —
                    // page-gap-inline keeps them out of the virtual coordinates.
                    let repeatHeaderEls: HTMLElement[] | undefined
                    if (slice.repeatHeader) {
                      const tableEl = tr.closest('table')
                      const srcRows = tableEl
                        ? (Array.from(tableEl.querySelectorAll(':scope > tbody > tr')).filter(
                            (r) =>
                              !r.classList.contains('page-gap') &&
                              !r.classList.contains('page-repeat-header'),
                          ) as HTMLElement[])
                        : []
                      const els: HTMLElement[] = []
                      let acc = 0
                      for (const row of srcRows) {
                        if (acc >= slice.repeatHeader.height - 1.5) break
                        const clone = row.cloneNode(true) as HTMLElement
                        clone.classList.add('page-gap-inline', 'page-repeat-header')
                        clone.setAttribute('contenteditable', 'false')
                        els.push(clone)
                        acc += row.getBoundingClientRect().height / factor
                      }
                      if (els.length > 0) repeatHeaderEls = els
                    }
                    // the spanning gap cell must cover exactly the table's column
                    // grid: a wider colSpan adds phantom columns, which collapses
                    // colgroup-less fixed-layout tables to ~1px columns (makeGapEl)
                    const gridCols = Math.max(
                      1,
                      ...Array.from(
                        tr
                          .closest('table')
                          ?.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr') ?? [],
                      )
                        .filter(
                          (r) =>
                            !r.classList.contains('page-gap') &&
                            !r.classList.contains('page-repeat-header'),
                        )
                        .map((r) => Array.from(r.cells).reduce((s, c) => s + c.colSpan, 0)),
                    )
                    for (let d = $pos.depth; d > 0; d--) {
                      if ($pos.node(d).type.name === 'docTableRow') {
                        // no notes area in table gaps: pad the full remainder
                        const tablePad = Math.round(remaining)
                        gaps.push({
                          pos: $pos.before(d),
                          kind: 'table',
                          cols: gridCols,
                          boundaryY: slice.start,
                          metrics:
                            tablePad > 0
                              ? { ...metrics, marginBottom: metrics.marginBottom + tablePad }
                              : metrics,
                          ...hfProps,
                          ...(repeatHeaderEls
                            ? {
                                repeatHeaderEls,
                                // content signature: header edits with unchanged height
                                // must still rebuild the widgets (same rule as hfKey)
                                repeatHeaderKey: `${repeatHeaderEls.length}-${Math.round(slice.repeatHeader!.height)}-${hashStr(repeatHeaderEls.map((e) => e.innerHTML).join('§'))}`,
                              }
                            : {}),
                        })
                        if (fsplit) {
                          const gapH =
                            metrics.marginBottom + tablePad + GAP_BAND + metrics.marginTop
                          carryGaps.set(
                            fsplit.blockTop,
                            (carryGaps.get(fsplit.blockTop) ?? 0) + gapH,
                          )
                        }
                        break
                      }
                    }
                  } catch {
                    /* if posAtDOM fails, skip decorating this round */
                  }
                  break
                }
              }
              if (!matched) {
                // in-row cut point (page break between a cell's lines): anchor at the first line after it
                const anchor = nextLineAnchor(b.el, cutOff, factor, lineRectsOf)
                if (anchor == null) return
                // anchors inside the read-only nested-table NodeView have no distinct PM
                // position (posAtDOM collapses them all to the node start): overlay markers
                if (anchorElement(anchor)?.closest('.doc-nested-table')) {
                  overlayCutAnchors.push(anchor)
                  return
                }
                const pos = posFromAnchor(editor.view, anchor)
                if (pos == null) return
                const cutCell = singleCutCell(cutRow, anchor)
                if (cutCell) {
                  // single-column row: insert a real inline gap band; bleed to the paper
                  // edges from the anchor's block (the widget's containing block)
                  const r = (
                    anchorElement(anchor)?.closest('td > *, th > *') ?? cutCell
                  ).getBoundingClientRect()
                  gaps.push({
                    pos,
                    kind: 'cell',
                    boundaryY: slice.start,
                    metrics: {
                      ...metrics,
                      // rect offsets from the paper edge already include the page margins
                      marginLeft: (r.left - pmRect.left) / factor - pageLeftOf(nextSec),
                      marginRight: (pmRect.right - r.right) / factor - pageLeftOf(nextSec),
                    },
                    ...(pullUp > 0.5 ? { pullUp } : {}),
                    ...hfProps,
                  })
                } else {
                  // multi-cell row: keep the zero-height dashed marker (no hfProps — it can't host header/footer strips)
                  gaps.push({ pos, kind: 'cut', metrics })
                }
              }
              return
            }
            // fallback: font-load reflow can leave lineStartAnchor's exact-offset match
            // just outside tolerance; the first line after the cut still gets the gap
            const anchor =
              lineStartAnchor(b.el, cutOff, factor, lineRectsOf) ??
              nextLineAnchor(b.el, cutOff, factor, lineRectsOf)
            const pos = anchor ? posFromAnchor(editor.view, anchor) : undefined
            if (pos == null) {
              console.warn('[pagination] no line anchor at page boundary', slice.start)
              return
            }
            // fold the block's offset from the paper edge (page margin + indent) into negative margins so the gap spans exactly the paper width
            const elRect = b.el.getBoundingClientRect()
            gaps.push({
              pos,
              boundaryY: slice.start,
              metrics: {
                ...notesMetrics,
                marginLeft: (elRect.left - pmRect.left) / factor - pageLeftOf(nextSec),
                marginRight: (pmRect.right - elRect.right) / factor - pageLeftOf(nextSec),
              },
              ...(pullUp > 0.5 ? { pullUp } : {}),
              ...(notes ? { notes, notesKey } : {}),
              ...hfProps,
            })
            markShown()
          })
          // first page has no gap widget; its floating header images ride a
          // dedicated zero-height widget at the document start
          if (slices.length > 0) {
            const floats = pageHfOf(0, 'header').floats
            if (floats.length > 0) {
              const box = floatBoxOf(0)
              firstPageFloats = {
                els: floats.map((img) => makeHfFloatImgEl(img, box, 'lead')),
                key: `${floatSig(floats)}·${Math.round(box.pageW)}x${Math.round(box.pageH)}·${Math.round(box.marginLeft)}·${Math.round(box.hostLeft ?? 0)}·${Math.round(box.marginTop)}·${Math.round(box.sectMarginTop)}·${Math.round(box.paperX ?? 0)}`,
              }
            }
          }
          // silently dropped boundaries merge two pages into one giant page — surface them
          const boundaries = slices.slice(1).filter((s, k) => s.start !== slices[k].start).length
          if (gaps.length + overlayCutAnchors.length !== boundaries)
            console.warn(
              `[pagination] ${gaps.length + overlayCutAnchors.length} page gaps built for ${boundaries} boundaries`,
            )
          // DOM-only (contenteditable=false subtrees the save path never reads);
          // a pristine open keeps the file's cached results like the refresh above
          const tocLines = pm.querySelectorAll<HTMLElement>('.doc-toc-line[data-toc-anchor]')
          if (tocLines.length > 0 && slices.length > 0) {
            const anchorIdx = new Map<string, number>()
            for (const b of parsed.blocks) {
              if (b.docxIndex == null) continue
              for (const a of b.hiddenBookmarks ?? []) anchorIdx.set(a, b.docxIndex)
            }
            const topByIdx = new Map<number, number>()
            for (const b of blocks) {
              if (b.docxIndex != null) topByIdx.set(b.docxIndex, b.top)
            }
            backfillTocPageDom(
              tocLines,
              (anchor) => {
                const idx = anchorIdx.get(anchor)
                const top = idx === undefined ? undefined : topByIdx.get(idx)
                if (top === undefined) return undefined
                // pageAt is 1-based; pageNoTextOf indexes nums/slices 0-based
                return pageNoTextOf(
                  Math.max(0, Math.min(pageAt(slices, top + 1) - 1, slices.length - 1)),
                )
              },
              dirtyRef.current,
            )
          }
        }
        tGapsBuild = performance.now() - tGaps0
        const tSet0 = performance.now()
        const syncMs: Array<[string, number]> = []
        let tStage = tSet0
        const stage = (name: string) => {
          const now = performance.now()
          syncMs.push([name, Math.round(now - tStage)])
          tStage = now
        }
        const layoutBatch = new LayoutBatch(editor.view)
        // split declared-height rows: resolve the engine's target heights to tr elements
        const rowFillEls: Array<{ el: Element; targetPx: number; extraPx?: number }> = []
        for (const f of rowFills) {
          const b = blocks[blockIndex.firstAtTop(f.blockTop, (bb) => !!bb.tableRows)]
          if (!b?.el) continue
          const trs = Array.from(b.el.querySelectorAll('tr')).filter(
            (tr) =>
              !tr.closest('.doc-nested-table') &&
              !tr.classList.contains('page-gap') &&
              !tr.classList.contains('page-repeat-header'),
          )
          const tr = trs[f.row]
          if (tr)
            rowFillEls.push({
              el: tr,
              targetPx: f.targetPx,
              ...(f.extraPx ? { extraPx: f.extraPx } : {}),
            })
        }
        setRowFills(editor.view, rowFillEls, layoutBatch)
        stage('rowFills')
        // oversized single-line blocks: resolve the engine's page-bottom clips to their elements
        const oversizeEls: Array<{ el: HTMLElement; clipPx: number }> = []
        for (const c of oversizeClips) {
          const b =
            blocks[blockIndex.firstAtTop(c.blockTop, (bb) => bb.oversizeLineH !== undefined)]
          if (b?.el) oversizeEls.push({ el: b.el, clipPx: c.clipPx })
        }
        setOversizeClips(editor.view, oversizeEls)
        stage('oversize')
        // page/margin-anchored floated tables: resolve the engine's Y shifts to table elements
        const floatVEls: Array<{
          el: Element
          dyPx: number
          flow?: boolean
          carryPx?: number
        }> = []
        // blocks by rounded top: a scan per shift was floats × blocks on picture-heavy
        // documents; the first match in document order wins, as the scan did
        const blockAtTop = (pred: (b: BlockBox) => boolean) => {
          const byTop = new Map<number, Array<{ i: number; bb: BlockBox }>>()
          blocks.forEach((bb, i) => {
            if (!pred(bb)) return
            const k = Math.round(bb.top)
            const list = byTop.get(k)
            if (list) list.push({ i, bb })
            else byTop.set(k, [{ i, bb }])
          })
          return (top: number): BlockBox | undefined => {
            const k = Math.round(top)
            let hit: { i: number; bb: BlockBox } | undefined
            for (const kk of [k - 1, k, k + 1]) {
              const c = byTop.get(kk)?.find((e) => Math.abs(e.bb.top - top) < 0.5)
              if (c && (!hit || c.i < hit.i)) hit = c
            }
            return hit?.bb
          }
        }
        const pageRelBlockAt = blockAtTop((bb) => bb.pageRelVyPx !== undefined)
        for (const f of floatVShifts) {
          const b = pageRelBlockAt(f.blockTop)
          if (b?.el) floatVEls.push({ el: b.el, dyPx: f.dyPx })
        }
        const floatTableAt = blockAtTop((bb) => Boolean(bb.floatTable))
        for (const f of floatFlows) {
          const b = floatTableAt(f.blockTop)
          if (b?.el) floatVEls.push({ el: b.el, dyPx: 0, flow: true })
        }
        // split floating table: its anchor paragraph (the next block) starts
        // beside the last portion — a flow spacer carries it past the earlier
        // portions, a gap-sized spacer past the table's in-table gaps
        for (const f of floatSplits) {
          const bi = blockIndex.firstAtTop(f.blockTop, (bb) => !!bb.el && !!bb.floatTable)
          const anchor = bi >= 0 ? blocks[bi + 1] : undefined
          if (!anchor?.el || anchor.floated) continue
          const carry = f.blockTop + f.carryPx - (anchor.top - (anchor.carryAppliedPx ?? 0))
          if (carry > 0.5) floatVEls.push({ el: anchor.el, dyPx: 0, carryPx: carry })
          const gapPx = carryGaps.get(f.blockTop) ?? 0
          if (gapPx > 0.5)
            gaps.push({
              el: anchor.el,
              carryPx: gapPx,
              metrics: { marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 },
            })
        }
        setFloatVShifts(editor.view, floatVEls, layoutBatch)
        stage('floatV')
        pm.classList.remove('measuring-natural')
        setPageGaps(editor.view, gaps, firstPageFloats, layoutBatch)
        stage('pageGaps')
        {
          const draftLayer = draftBreaksRef.current
          if (draftLayer) {
            const tops: number[] = []
            if (viewMode === 'draft' && colMode === 'none' && !hasVertical) {
              const layerTop = draftLayer.getBoundingClientRect().top
              const pmTop = pm.getBoundingClientRect().top
              const flowTop = blocks[0]?.top ?? 0
              for (let i = 1; i < slices.length; i++) {
                const st = slices[i].start
                if (Math.abs(st - slices[i - 1].start) < 0.5) continue
                const block = blocks.find((bb) => Math.abs(bb.top - st) < 0.75)
                const top = block?.el
                  ? block.el.getBoundingClientRect().top
                  : pmTop + (st - flowTop) * factor
                const y = top - layerTop
                if (tops.length === 0 || Math.abs(tops[tops.length - 1] - y) > 1) tops.push(y)
              }
            }
            syncDraftBreaks(draftLayer, tops)
          }
        }
        // mixed-column canvas: paint the engine's regions via per-block width/translate decorations
        const colSpecs =
          viewMode === 'print' && !readMode && colMode === 'mixed' && secList
            ? columnLayoutSpecs(blocks, slices, secList)
            : []
        // unequal columns: a block's width follows the column it lands in,
        // which follows its measured height — one more pass per change, and a
        // block ping-ponging between columns is pinned to its narrower width
        const colGranted = widthPassGate(colWidthPass, colSpecs)
        // sectPr w:vAlign pages ride the same visual-translate channel
        const vaSpecs =
          viewMode === 'print' && !readMode && secList && hfHs
            ? vAlignShiftSpecs(blocks, slices, secList, sectionGeoms(secList, hfHs))
            : []
        // sections whose content width differs from the canvas section: per-block wrap widths
        const secWSpecs =
          viewMode === 'print' && !readMode && secList && hfHs
            ? sectionWidthSpecs(blocks, secList, sectionGeoms(secList, hfHs), paperWPx)
            : []
        // sections disagreeing on the typed docGrid pitch: per-block pitch vars
        const gridSpecs =
          viewMode === 'print' && !readMode && secList ? sectionGridPitchSpecs(blocks, secList) : []
        // sections disagreeing on the docGrid charSpace delta: per-block letter-spacing vars
        const charSpecs =
          viewMode === 'print' && !readMode && secList ? sectionCharSpaceSpecs(blocks, secList) : []
        // sections disagreeing on the top margin: per-block --doc-margin-top for page-relative anchors
        const topSpecs =
          viewMode === 'print' && !readMode && secList ? sectionTopMarginSpecs(blocks, secList) : []
        // w:mirrorMargins: even pages translate onto the swapped text column
        const mirrorSpecs =
          viewMode === 'print' && !readMode && mirrorMargins
            ? mirrorMarginSpecs(
                blocks,
                slices,
                secList ?? [],
                section,
                secList ? pageNumbers(slices, secList) : slices.map((_, n) => n + 1),
              )
            : []
        // sectPr w:textDirection sections: writing-mode boxes placed sideways (width wins)
        const vertSpecs =
          viewMode === 'print' && !readMode && secList && hfHs
            ? verticalTextSpecs(blocks, slices, secList, sectionGeoms(secList, hfHs))
            : []
        // one spec per block: mixed-column placement wins the width, translates add up
        const specLists = [
          gridSpecs,
          charSpecs,
          topSpecs,
          secWSpecs,
          mirrorSpecs,
          colSpecs,
          vaSpecs,
          vertSpecs,
        ].filter((l) => l.length > 0)
        let layoutSpecs = specLists.flat()
        if (specLists.length > 1) {
          const mergedSpecs = new Map<HTMLElement, ColumnBlockPlacement>()
          for (const s of layoutSpecs) {
            const prev = mergedSpecs.get(s.el)
            mergedSpecs.set(
              s.el,
              prev ? { ...prev, ...s, dx: prev.dx + s.dx, dy: prev.dy + s.dy } : s,
            )
          }
          layoutSpecs = [...mergedSpecs.values()]
        }
        setColumnLayout(editor.view, layoutSpecs, layoutBatch)
        stage('columnLayout')
        const tCommit0 = performance.now()
        layoutBatch.commit()
        tCommit = performance.now() - tCommit0
        stage('commit')
        // in-table gap bands live in the spanning cell's coordinate space:
        // re-anchor them to the paper before the strips are measured/aligned
        alignTableGapFills(pm, factor)
        stage('tableGapFills')
        if ((secWSpecs.length > 0 || mirrorMargins) && section) {
          const cSet = secList?.[0]?.settings ?? section
          alignGapHfStrips(pm, pageLeftOf(cSet) + twipsToPx(cSet.marginLeft), factor)
        }
        stage('hfStrips')
        // after setPageGaps: widget insertion is synchronous, so anchor rects are final
        syncFloatShifts(
          pm,
          floats,
          pm.getBoundingClientRect().top + mTopPx * factor,
          factor,
          mTopPx - twipsToPx((sections[0]?.settings ?? section)?.marginTop ?? 0),
        )
        stage('floatShifts')
        // Word keeps anchored objects on the page: cell boxes lifted past the
        // paper top by a negative anchor offset are pushed back down
        clampCellBoxTops(pm, pm.getBoundingClientRect().top, factor)
        clampCellImageTops(pm, factor)
        pinCellBoxesToPage(pm, factor)
        pinPageRelXPictures(pm, factor)
        pinParagraphRelVPictures(pm)
        stage('clampCells')
        syncCutOverlays((pm.closest('.page-wrap') as HTMLElement) ?? pm, overlayCutAnchors, factor)
        stage('cutOverlays')
        {
          // page border (w:pgBorders): per-page overlay boxes (w:display can
          // exclude pages; the border must not run through the page gaps)
          const pbSec = secList?.[0]?.settings ?? section
          const borderStyle = pbSec ? pageBorderStyleOf(pbSec) : null
          const wrapEl = (pm.closest('.page-wrap') as HTMLElement) ?? pm
          const firstFrame = pbSec
            ? { left: pageLeftOf(pbSec), width: twipsToPx(pbSec.pageWidth) }
            : undefined
          syncPageBorders(wrapEl, borderStyle, factor, firstFrame)
          stage('pageBorders')
          syncLineNumbers(wrapEl, pm, blocks, secList ?? [], factor, blockMetaOf, firstFrame)
          stage('lineNumbers')
          // differing-width documents paint one sheet per page (the shared paper is transparent)
          syncPageSheets(
            wrapEl,
            factor,
            mixedPaper && viewMode === 'print' && !readMode ? (firstFrame ?? null) : null,
          )
        }
        syncMarginAnnotations(
          (pm.closest('.page-wrap') as HTMLElement) ?? pm,
          pm,
          comments,
          factor,
          doc.parsed.blocks,
          editor.view,
          marginHandlersRef.current,
        )
        stage('sheets+annotations')
        tSetGaps = performance.now() - tSet0
        // suppression collapses the DOM after this pass sliced; one follow-up remeasure re-syncs (sig goes stable, no loop)
        const sig = gaps.reduce((s, g, n) => (g.suppressLeadMt ? `${s},${n}` : s), '')
        if (sig !== suppressSig) {
          suppressSig = sig
          followUp('suppress')
        }
        if (obstaclesChanged) followUp('obstacles')
        // a fill just applied to a split row changed the table height under the slices
        const fSig = rowFillsSig(rowFills)
        if (fSig !== rowFillSig) {
          rowFillSig = fSig
          followUp('rowFills')
        }
        // freshly applied wrap widths (section widths, unequal column widths,
        // vertical-text line lengths) change line breaks: one follow-up remeasure with them in the DOM
        const wSig = [...secWSpecs, ...colSpecs, ...vertSpecs]
          .map((s) => `${Math.round(s.widthPx ?? -1)}:${Math.round(s.contentWPx ?? -1)}`)
          .join(',')
        if (wSig !== secWidthSig) {
          secWidthSig = wSig
          followUp('width')
        }
        if (colGranted) followUp('columns')
        // freshly applied per-block letter-spacing changes line breaks the same way
        const cSig =
          charSpecs.length === 0
            ? ''
            : `${charSpecs.length}:${[...new Set(charSpecs.map((s) => s.charSpacePt))].join(',')}`
        if (cSig !== charSpaceSig) {
          charSpaceSig = cSig
          followUp('charSpace')
        }
        // the last page paints as a full sheet like the ones above it:
        // extend the canvas to that page's paper bottom, measured from the last gap
        const gapEls = pm.querySelectorAll('.page-gap:not(.page-gap-carry)')
        const lastGapEl = gapEls[gapEls.length - 1]
        if (lastGapEl && slices.length > 1) {
          const last = slices[slices.length - 1]
          const lastSec = secList?.[last.section]?.settings ?? section
          const lastHf = hfHs?.[last.section] ?? singleHfPx
          const paperTop =
            (lastGapEl.getBoundingClientRect().bottom - pm.getBoundingClientRect().top) / factor -
            effectiveTopPx(lastSec, lastHf.headerPx)
          const paperH = Math.round(paperTop + twipsToPx(lastSec.pageHeight))
          pm.style.minHeight = `${paperH}px`
          // a mixed-column last page keeps its columns stacked in the flow with no
          // following gap to pull up over the vacated space: pin the box to the
          // paper bottom (the stacked tail below holds nothing visible)
          const stackedTail = last.regions && colMode === 'mixed' && (last.physHeight ?? 0) > 0
          if (stackedTail) pm.style.height = `${paperH}px`
          else pm.style.removeProperty('height')
        } else {
          pm.style.removeProperty('min-height')
          pm.style.removeProperty('height')
        }
        // endnote area: Word puts it right after the last body line, not at the page
        // bottom — anchor it to the flow end measured in the final display state
        setEndnotesAreaTop(
          endnoteItems.length > 0
            ? endnotesAnchorY(
                pm,
                (pm.closest('.page-wrap') ?? pm).getBoundingClientRect().top,
                factor,
              )
            : null,
        )
        // for real-device verification/troubleshooting: current slices and block geometry (read-only snapshot, no functional dependency)
        ;(window as unknown as Record<string, unknown>).__pageDebug = {
          slices,
          fastPasses,
          fastReject,
          carriedSamples,
          resumePasses,
          resumeReject,
          resumePage,
          resumeDiag,
          colMode,
          retrigger,
          followUps,
          colSpecs: colSpecs.map((s) => ({
            w: s.widthPx === undefined ? null : Math.round(s.widthPx),
            dx: Math.round(s.dx),
            dy: Math.round(s.dy),
            cls: s.el.className.slice(0, 30),
          })),
          secs: secList?.map((s, i) => ({
            startType: s.startType,
            cols: sectionColumns(s),
            first: s.firstBlockIndex,
            last: s.lastBlockIndex,
            contentH: hfHs
              ? Math.round(sectionGeoms(secList, hfHs)[i]?.contentHeight ?? -1)
              : undefined,
          })),
          blocks: blocks.map((b) => ({
            top: b.top,
            height: b.height,
            docxIndex: b.docxIndex,
            section: b.section,
            empty: b.emptyPara,
            nLines: b.lineBoxes?.length,
            oversize: b.oversizeLineH,
          })),
          tableRows: blocks
            .filter((b) => b.tableRows)
            .map((b) => ({
              top: b.top,
              rows: b.tableRows!.map((r) => ({
                h: Math.round(r.height),
                cb: r.contentBottom === undefined ? null : Math.round(r.contentBottom),
                cuts: r.cutYs?.map((c) => Math.round(c)) ?? null,
              })),
            })),
          remeasureMs: performance.now() - tStart,
          measureMs: tMeasure,
          sliceMs: tSlice,
          sliceIters,
          sliceSplit,
          commitMs: tCommit,
          syncMs,
          gapsBuildMs: tGapsBuild,
          setGapsMs: tSetGaps,
        }
        requestAnimationFrame(() => {
          const tf = performance.now()
          requestAnimationFrame(() => {
            const dbg = (window as unknown as Record<string, Record<string, unknown>>).__pageDebug
            if (dbg) dbg.frameMs = performance.now() - tf
          })
        })
        setGapNoteIds((prev) => {
          if (prev.size === gapIds.size && [...gapIds].every((id) => prev.has(id))) return prev
          return gapIds
        })
      }
      setLayoutRev((v) => v + 1)
    }
    const onUpdate = (
      fastIndex: number | null = null,
      dirtyIndex: number | null = fastIndex,
      isFollowUp = false,
    ) => {
      if (fastIndex === null) fastEdits = null
      else fastEdits?.add(fastIndex)
      dirtyFrom = dirtyIndex === null || dirtyFrom === null ? null : Math.min(dirtyFrom, dirtyIndex)
      // while the tail streams, chunks land every few frames: a plain debounce
      // would either never fire (dense chunks) or pay a whole-document pass
      // per chunk (sparse ones); keep the pass already due and pace new ones
      if (isPhasedContentPending()) {
        if (timer) return
        // a whole-document pass grows with the streamed content; keep it to a
        // fraction of the streaming time so the tail lands sooner
        const gap = Math.min(
          STREAMING_PASS_GAP_MAX_MS,
          Math.max(STREAMING_PASS_GAP_MS, lastPassMs * STREAMING_PASS_DUTY),
        )
        const delay = Math.max(300, gap - (performance.now() - lastPassAt))
        timer = window.setTimeout(remeasure, delay)
        return
      }
      if (timer) window.clearTimeout(timer)
      // a whole-document pass after every pause blocks typing on long
      // documents: wait longer when the last pass was slow (Word paginates in
      // the background too); short documents keep the 300 ms feel. A typed
      // edit arriving after a follow-up re-arms the timer with the edit delay.
      timer = window.setTimeout(
        remeasure,
        isFollowUp
          ? FOLLOW_UP_PASS_DELAY_MS
          : Math.min(EDIT_PASS_DEBOUNCE_MAX_MS, Math.max(300, lastPassMs * EDIT_PASS_DUTY)),
      )
    }
    // while a phased open streams its tail, this effect re-runs as the section
    // state fills in: a synchronous whole-document pass per run made a long
    // open quadratic, so the paced scheduler takes it (the last chunk's update
    // still lands a full pass once the tail has settled)
    if (isPhasedContentPending()) onUpdate()
    else remeasure()
    // async @font-face loading triggers a full reflow (line-break points change); pagination
    // must be remeasured, and cached line samples invalidated (block heights may not change)
    // header/footer strips probed under a fallback face re-measure too
    // (debounced: loadingdone fires per face, thousands of times on CJK documents)
    let hfTimer: number | undefined
    const onFontsChanged = (reprobeHf: boolean) => {
      bumpLineSampleFontEpoch()
      // strut metrics measured under a fallback face before a bundled font loaded
      if (takeSettledMetricFaces()) {
        const parsed = fileCtxRef.current.doc?.parsed
        const live = liveStylesRef.current
        if (parsed) {
          setDocCss(
            docStyleCss(
              live?.parsed === parsed
                ? { ...parsed, styles: live.styles, ...(live.theme ?? {}) }
                : parsed,
            ),
          )
        }
      }
      if (reprobeHf) {
        bumpHfProbeFontEpoch()
        if (hfTimer) window.clearTimeout(hfTimer)
        hfTimer = window.setTimeout(() => setHfMeasureEpoch((e) => e + 1), 300)
      }
      onUpdate()
    }
    // the epoch bump re-runs this effect; an already-settled ready promise must not re-probe
    const fontsLoading = document.fonts.status === 'loading'
    document.fonts.ready.then(() => onFontsChanged(fontsLoading)).catch(() => {})
    const onLoadingDone = () => onFontsChanged(true)
    document.fonts.addEventListener('loadingdone', onLoadingDone)
    scroller.addEventListener('scroll', locate, { passive: true })
    const onDocUpdate = ({ transaction }: { transaction: Transaction }) => {
      resetWidthPassHistory(colWidthPass)
      onUpdate(singleInlineEditIndex(transaction), firstChangedTopLevelIndex(transaction))
    }
    editor?.on('update', onDocUpdate)
    // justify-shrink re-decides via decoration-only transactions that move the
    // wrap points of justified paragraphs; tiptap 'update' fires only on doc
    // changes, so without this the inline gap widgets keep their pre-shrink cut
    // positions and force a stretched-sparse page-last line (r177). The stale
    // block re-samples via the shrink fingerprint in lineSampleSig.
    // the shrink list covers every justified paragraph; only the entries that
    // differ from the last list moved a wrap point, so the pass resumes there
    let shrinkSig = new Map<number, string>()
    const onShrinkTr = (props: {
      transaction: Transaction
      appendedTransactions?: Transaction[]
    }) => {
      // a heading folded or opened without an edit: the same blocks at other heights
      const batch = [props.transaction, ...(props.appendedTransactions ?? [])]
      if (
        batch.some((tr) => tr.getMeta(headingCollapseKey)) &&
        !batch.some((tr) => tr.docChanged)
      ) {
        resetWidthPassHistory(colWidthPass)
        onUpdate()
      }
      const decos = props.transaction.getMeta(justifyShrinkPluginKey) as
        Array<{ from: number; to: number; type?: { attrs?: { style?: string } } }> | undefined
      if (decos && editor) {
        const next = new Map<number, string>()
        // guard: DecorationSet.create nulls out consumed entries of the array
        // it is handed — a plugin seeing this meta first must not crash us
        for (const d of decos) if (d) next.set(d.from, `${d.to}:${d.type?.attrs?.style ?? ''}`)
        let minPos = Infinity
        for (const [from, sig] of next)
          if (shrinkSig.get(from) !== sig) minPos = Math.min(minPos, from)
        for (const from of shrinkSig.keys()) if (!next.has(from)) minPos = Math.min(minPos, from)
        shrinkSig = next
        if (minPos === Infinity) return
        const { doc: pmDoc } = editor.state
        followUpAt('justify-shrink', pmDoc.resolve(Math.min(minPos, pmDoc.content.size)).index(0))
        return
      }
      if (props.transaction.getMeta(floatFlowChangedMeta)) followUp('float-flow')
    }
    editor?.on('transaction', onShrinkTr)
    return () => {
      if (timer) window.clearTimeout(timer)
      if (hfTimer) window.clearTimeout(hfTimer)
      document.fonts.removeEventListener('loadingdone', onLoadingDone)
      scroller.removeEventListener('scroll', locate)
      editor?.off('update', onDocUpdate)
      editor?.off('transaction', onShrinkTr)
    }
  }, [
    doc,
    section,
    sections,
    zoom,
    editor,
    viewMode,
    readMode,
    blockMetaOf,
    pageFootnotesOf,
    endnoteItems,
    editNote,
    canvasTop,
    effTopSingle,
    effBottomSingle,
    singleFirstContentH,
    singleHfPx,
    hfHeightsOf,
    measureSingleFlow,
    colGeomsFor,
    header,
    footer,
    hfVariants,
    titlePg,
    evenOddHf,
    mirrorMargins,
    hfState,
    hfSections,
    hfResolveAt,
    comments,
    // display-mode toggles reflow the text (No Markup hides deletions) and gate
    // the change bars, but dispatch no doc change: remeasure must follow them
    revisionDisplay,
    delSectBreaks,
    pendingWatermarkImage,
    mathWrapTick,
  ])

  // section at the cursor: the target the Layout tab acts on
  useEffect(() => {
    if (!editor || sections.length === 0) {
      setActiveSection(0)
      return
    }
    const locateSection = () => {
      const { $head } = editor.state.selection
      const topIndex = $head.depth > 0 ? $head.index(0) : 0
      setActiveSection(sectionIndexAtBlock(editor.state.doc, sections, topIndex))
      if (!mirrorMargins) return
      const layout = pageLayoutRef.current
      const el = $head.depth > 0 ? editor.view.nodeDOM($head.before(1)) : null
      // a fresh layout decoration redraws the node, so the measured element may be
      // the block's previous DOM: fall back to its data-idx identity
      const idx = el instanceof HTMLElement ? el.dataset.idx : undefined
      const block =
        layout && el
          ? layout.blocks.find(
              (b) => b.el === el || (idx !== undefined && String(b.docxIndex) === idx),
            )
          : undefined
      setCaretPageNo(
        block && layout
          ? (pageNumbers(layout.slices, layout.sections as SectionInfo[])[
              pageAt(layout.slices, block.top + 1) - 1
            ] ?? 1)
          : 1,
      )
    }
    locateCaretPageRef.current = locateSection
    locateSection()
    editor.on('selectionUpdate', locateSection)
    return () => {
      editor.off('selectionUpdate', locateSection)
    }
  }, [editor, sections, mirrorMargins])

  // status-bar word count: the whole text is re-walked per doc, so pace it
  // (Word refreshes its count on idle too). A trailing throttle, not a
  // debounce: the streamed tail of a phased open would keep resetting one
  const [wordCount, setWordCount] = useState(0)
  // Word's "selected/total" pair; 0 means no selection, so the bar falls back
  // to the plain total. Cheap enough (a text range, not a document walk) to
  // follow the selection directly rather than ride the throttle above.
  const [selectionWordCount, setSelectionWordCount] = useState(0)
  // the ribbon's revision badge walks every block too: same pacing
  const [revisionCount, setRevisionCount] = useState(0)
  useEffect(() => {
    if (!editor) return
    const refreshSelection = () =>
      setSelectionWordCount(selectedWordCount(editor.state.doc, editor.state.selection))
    refreshSelection()
    editor.on('selectionUpdate', refreshSelection)
    return () => {
      editor.off('selectionUpdate', refreshSelection)
    }
  }, [editor])
  useEffect(() => {
    if (!editor) return
    let timer = 0
    const refresh = () => {
      timer = 0
      setWordCount(wordCountOfDoc(editor.state.doc))
      const next = doc ? collectRevisions(editor.state.doc) : []
      setRevisions(next)
      setRevisionCount(next.length)
      setSelectionWordCount(selectedWordCount(editor.state.doc, editor.state.selection))
    }
    const onUpdate = () => {
      if (!timer) timer = window.setTimeout(refresh, WORD_COUNT_THROTTLE_MS)
    }
    refresh()
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [editor, doc, docLoading])

  /** Word's counts for the open document (Word Count dialog and File > Properties) */
  const computeDocStats = useCallback((): DocStats | null => {
    if (!editor) return null
    const text = documentTextForWordCount(editor.state.doc)
    const pm = document.querySelector('.ProseMirror')
    const zoomFactor = zoom / 100
    let lines = 0
    if (pm) {
      for (const el of Array.from(pm.children) as HTMLElement[]) {
        const cs = getComputedStyle(el)
        let lh = parseFloat(cs.lineHeight)
        if (!Number.isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.2
        lines += Math.max(1, Math.round(el.getBoundingClientRect().height / zoomFactor / lh))
      }
    }
    // Word's paragraph figure counts non-empty paragraphs, including those
    // inside table cells (descendants, not just top-level children)
    let paragraphs = 0
    editor.state.doc.descendants((node) => {
      if (node.isTextblock && documentTextForWordCount(node).trim() !== '') paragraphs++
      return true
    })
    return {
      pages: pageInfo.total,
      words: countWords(text),
      asianChars: asianCharCount(text),
      nonAsianWords: nonAsianWordCount(text),
      charsNoSpace: text.replace(/\s/g, '').length,
      charsWithSpace: text.replace(/\n/g, '').length,
      paragraphs,
      lines,
    }
  }, [editor, zoom, pageInfo.total])

  /** Word word-count dialog: pages/lines estimated from the current layout */
  const openStats = useCallback(() => {
    const next = computeDocStats()
    if (next) setStats(next)
  }, [computeDocStats])

  /** File > Properties: the stats tab shows the counts as of opening */
  const [propertyStats, setPropertyStats] = useState<DocStats | null>(null)
  const openProperties = useCallback(() => {
    setPropertyStats(computeDocStats() ?? EMPTY_STATS)
    setShowProperties(true)
  }, [computeDocStats])

  // "has unsaved changes" check shared by the close guard and autosave; refreshed on every
  // render (all edit paths forceRender), so the guard's query reads the latest value
  const anyDirtyRef = useRef(false)
  const hasUnsavedChanges = isDocDirty(fileCtxRef.current)
  anyDirtyRef.current = hasUnsavedChanges

  // autosave: every N seconds (plugin setting) and on window blur, silently persist pending changes
  useEffect(() => {
    if (tornDown || !autoSave || !doc || !doc.filePath) return
    const tick = () => {
      if (!isDocDirty(fileCtxRef.current)) return
      if (editor?.view.composing) return // don't interrupt IME input
      const active = document.activeElement as HTMLElement | null
      if (active?.closest('td[contenteditable], .doc-textbox')) return // mid in-place edit
      void save(false, true)
    }
    const id = window.setInterval(tick, autoSaveIntervalMs)
    window.addEventListener('blur', tick)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('blur', tick)
    }
  }, [tornDown, autoSave, doc, editor, save, autoSaveIntervalMs])

  // After an AI run finishes on a never-saved document, silently save it once: the
  // first save derives the file name from the first heading (see deriveAutoFileName
  // in file-actions), which also renames the shell tab — mirrors slides, where AI
  // generation names and persists the draft deck.
  useEffect(() => {
    const handler = () => {
      const cur = fileCtxRef.current
      if (!cur.doc || cur.doc.filePath || !anyDirtyRef.current) return
      if (editor?.view.composing) return
      void save(false, true)
    }
    window.addEventListener('ai-docs-run-done', handler)
    return () => window.removeEventListener('ai-docs-run-done', handler)
  }, [editor, save])

  useEffect(() => {
    // editing shortcuts only fire when focus is in an editor surface (main
    // ProseMirror, textbox sub-editor, in-place table cell) or nowhere at all —
    // never while typing in the find box, AI input or other form fields
    const focusInEditor = () => {
      const el = document.activeElement
      if (!el || el === document.body) return true
      return !!(el as HTMLElement).closest('.ProseMirror, td[contenteditable]')
    }
    const handler = (e: KeyboardEvent) => {
      const canEdit = !!editor?.isEditable && focusInEditor()
      // 自定义键盘：按下的键命中改绑的键位就执行对应命令（内置分支对已改绑的 id 让路）
      const O = effectiveKeyOverrides()
      const sub = getActiveSubEditor() ?? editor
      if (
        runKeyOverride(e, O, {
          save: () => void save(false),
          find: () => {
            if (!doc) return
            setShowFind(true)
            setFindFocusInput((n) => n + 1)
          },
          replace: () => {
            if (!doc) return
            setShowFind(true)
            setFindFocusReplace((n) => n + 1)
          },
          goto: () => {
            if (!doc) return
            setShowFind(true)
            setFindFocusGoTo((n) => n + 1)
          },
          'font-dialog': () => {
            if (doc && canEdit) setShowFontDialog(true)
          },
          'paragraph-dialog': () => {
            if (doc && canEdit) setShowParaDialog(true)
          },
          link: () => {
            if (doc && canEdit) setShowLinkModal(true)
          },
          'formatting-marks': () => {
            if (doc) setShowMarks((v) => !v)
          },
          'track-changes': () => {
            if (doc && !trackChangesForced) setTrackChanges((v) => !v)
          },
          'word-count': () => {
            if (doc) openStats()
          },
          'update-fields': () => {
            if (editor?.isEditable) updateFields()
          },
          'toggle-field-codes': () => {
            if (doc && editor) toggleAllFieldCodes(editor.view)
          },
          comment: () => {
            if (doc && canEdit) {
              setShowComments(true)
              startNewComment()
            }
          },
          'align-left': () => {
            if (editor && canEdit && sub) setSelectionAlign(sub, 'left')
          },
          'align-center': () => {
            if (editor && canEdit && sub) setSelectionAlign(sub, 'center')
          },
          'align-right': () => {
            if (editor && canEdit && sub) setSelectionAlign(sub, 'right')
          },
          'align-justify': () => {
            if (editor && canEdit && sub) setSelectionAlign(sub, 'justify')
          },
          'spacing-1': () => {
            if (editor && canEdit && sub)
              setParaAttrs(sub, { lineSpacing: 1, lineRule: null, lineRawTwips: null })
          },
          'spacing-15': () => {
            if (editor && canEdit && sub)
              setParaAttrs(sub, { lineSpacing: 1.5, lineRule: null, lineRawTwips: null })
          },
          'spacing-2': () => {
            if (editor && canEdit && sub)
              setParaAttrs(sub, { lineSpacing: 2, lineRule: null, lineRawTwips: null })
          },
          'style-normal': () => {
            if (editor && canEdit && !getActiveSubEditor())
              applyParagraphStyle(editor, 'p', ribbonStylesRef.current)
          },
          'style-h1': () => {
            if (editor && canEdit && !getActiveSubEditor())
              applyParagraphStyle(editor, 'h1', ribbonStylesRef.current)
          },
          'style-h2': () => {
            if (editor && canEdit && !getActiveSubEditor())
              applyParagraphStyle(editor, 'h2', ribbonStylesRef.current)
          },
          'style-h3': () => {
            if (editor && canEdit && !getActiveSubEditor())
              applyParagraphStyle(editor, 'h3', ribbonStylesRef.current)
          },
        })
      )
        return
      // Word's Extend Selection mode: F8 grows word → sentence → paragraph → document,
      // Shift+F8 shrinks; while on, arrows/characters extend and Escape leaves it
      if (e.key === 'F8' && doc && editor && canEdit) {
        e.preventDefault()
        const target = getActiveSubEditor() ?? editor
        if (e.shiftKey) shrinkSelection(target)
        else growSelection(target)
        return
      }
      if (
        extendModeOn() &&
        extendModeKey(e, null, () => {})
      ) {
        e.preventDefault()
        return
      }
      if (!O.save && (e.metaKey || e.ctrlKey) && isCommandLetter(e, 's')) {
        e.preventDefault()
        void save(false)
      }
      if (!O.find && (e.metaKey || e.ctrlKey) && isCommandLetter(e, 'f')) {
        e.preventDefault()
        if (doc) {
          // bump even when the panel is already open: focus returns to the find box
          setShowFind(true)
          setFindFocusInput((n) => n + 1)
        }
      }
      // Word's replace: Ctrl+H everywhere (macOS Cmd+H is the system hide role,
      // which never reaches the renderer, so this branch is Ctrl+H there too)
      if (!O.replace && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && isCommandLetter(e, 'h')) {
        e.preventDefault()
        if (doc) {
          setShowFind(true)
          setFindFocusReplace((n) => n + 1)
        }
      }
      // Go To: ⌥⌘G on the Mac (Word for Mac), Ctrl+G elsewhere (⇧⌘G stays Word Count)
      if (
        !O.goto &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        e.altKey === IS_MAC &&
        e.code === 'KeyG' &&
        doc
      ) {
        e.preventDefault()
        setShowFind(true)
        setFindFocusGoTo((n) => n + 1)
      }
      // Word dialog shortcuts: Font ⌘D / Paragraph ⌥⌘M / Hyperlink ⌘K
      if (
        !O['font-dialog'] &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        isCommandLetter(e, 'd') &&
        doc &&
        canEdit
      ) {
        e.preventDefault()
        setShowFontDialog(true)
      }
      if (!O['paragraph-dialog'] && (e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyM' && doc && canEdit) {
        e.preventDefault()
        setShowParaDialog(true)
      }
      if (!O.link && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && isCommandLetter(e, 'k') && doc && canEdit) {
        e.preventDefault()
        setShowLinkModal(true)
      }
      // Word field / spike / go-back / outline keys
      if (doc && editor && canEdit) {
        const target = getActiveSubEditor() ?? editor
        if ((e.metaKey || e.ctrlKey) && e.key === 'F11') {
          e.preventDefault()
          setFieldsLocked(target, !e.shiftKey)
          return
        }
        if (e.key === 'F11' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          goToField(target, 1)
          return
        }
        if (e.key === 'F11' && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          goToField(target, -1)
          return
        }
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'F3') {
          e.preventDefault()
          if (e.shiftKey) insertSpike(target)
          else cutToSpike(target)
          return
        }
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'F9') {
          e.preventDefault()
          unlinkFields(target)
          return
        }
        if (e.key === 'F5' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          goBack(target)
          return
        }
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'ArrowLeft') {
          e.preventDefault()
          shiftOutlineLevel(target, -1, ribbonStylesRef.current)
          return
        }
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'ArrowRight') {
          e.preventDefault()
          shiftOutlineLevel(target, 1, ribbonStylesRef.current)
          return
        }
      }
      if (!O['toggle-field-codes'] && e.key === 'F9' && e.altKey && doc && editor) {
        e.preventDefault()
        toggleAllFieldCodes(editor.view)
      } else if (!O['update-fields'] && e.key === 'F9' && doc && editor?.isEditable) {
        e.preventDefault()
        updateFields()
      }
      // Word alignment shortcuts
      const ALIGN_KEYS: Record<string, 'left' | 'center' | 'right' | 'justify'> = {
        l: 'left',
        e: 'center',
        r: 'right',
        j: 'justify',
      }
      if (
        !(O['align-left'] || O['align-center'] || O['align-right'] || O['align-justify']) &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key in ALIGN_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        // route into a focused textbox sub-editor, like the ribbon does
        const target = getActiveSubEditor() ?? editor
        setSelectionAlign(target, ALIGN_KEYS[e.key])
      }
      // Word line-spacing shortcuts ⌘1 / ⌘2 / ⌘5; e.code because shifted-digit
      // layouts (AZERTY) make e.key unreliable
      const SPACING_KEYS: Record<string, number> = { Digit1: 1, Digit2: 2, Digit5: 1.5 }
      if (
        !(O['spacing-1'] || O['spacing-15'] || O['spacing-2']) &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.code in SPACING_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        const attrs = { lineSpacing: SPACING_KEYS[e.code], lineRule: null, lineRawTwips: null }
        setParaAttrs(getActiveSubEditor() ?? editor, attrs)
      }
      // Paragraph styles ⌥⌘0 Normal / ⌥⌘1..3 headings (Ctrl+Shift+N is taken by New Window)
      const STYLE_KEYS: Record<string, 'p' | 'h1' | 'h2' | 'h3'> = {
        Digit0: 'p',
        Digit1: 'h1',
        Digit2: 'h2',
        Digit3: 'h3',
      }
      if (
        !(O['style-normal'] || O['style-h1'] || O['style-h2'] || O['style-h3']) &&
        (e.metaKey || e.ctrlKey) &&
        e.altKey &&
        !e.shiftKey &&
        e.code in STYLE_KEYS &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        // textboxes have no heading nodes — same gate as the ribbon style gallery
        if (!getActiveSubEditor())
          applyParagraphStyle(editor, STYLE_KEYS[e.code], ribbonStylesRef.current)
      }
      // Word grow/shrink font ⇧⌘. / ⇧⌘, — via the ribbon closure so bursts stay coalesced
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        (e.code === 'Period' || e.code === 'Comma') &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        ribbonActionsRef.current.stepFontSize?.(e.code === 'Period' ? 1 : -1)
      }
      // Word's one-point nudge ⌘] / ⌘[
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.code === 'BracketRight' || e.code === 'BracketLeft') &&
        editor &&
        canEdit
      ) {
        e.preventDefault()
        ribbonActionsRef.current.nudgeFontSize?.(e.code === 'BracketRight' ? 1 : -1)
      }
      // Superscript / subscript. Word's own ⌘= / ⇧⌘= collide with the zoom
      // accelerators for the "=" half only, so the unshifted pair is on ⌘. / ⌘,
      // (the same keys the shifted grow/shrink pair uses).
      const vertAlign = e.shiftKey
        ? e.code === 'Equal'
          ? 'superscript'
          : null
        : e.code === 'Period'
          ? 'superscript'
          : e.code === 'Comma'
            ? 'subscript'
            : null
      if ((e.metaKey || e.ctrlKey) && !e.altKey && vertAlign && editor && canEdit) {
        e.preventDefault()
        const target = getActiveSubEditor() ?? editor
        const current = target.getAttributes('docTextStyle').vertAlign
        target
          .chain()
          .focus()
          .setMark('docTextStyle', { vertAlign: current === vertAlign ? null : vertAlign })
          .run()
      }
      // Word's Shift+F3 case ring
      if (e.shiftKey && e.key === 'F3' && editor && canEdit) {
        e.preventDefault()
        const target = getActiveSubEditor() ?? editor
        applyCase(target, nextCaseMode(selectionText(target)))
      }
      // Clear character formatting ⌃␣ (Word uses Ctrl+Space on both platforms)
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'Space' && canEdit) {
        e.preventDefault()
        ;(getActiveSubEditor() ?? editor)?.chain().focus().unsetAllMarks().run()
      }
      // Indent ⌃M / outdent ⌃⇧M and hanging indent ⌘T / ⇧⌘T. Ctrl-only on both
      // platforms: ⌘M minimizes the window, and indenting a paragraph on the way
      // out would be a silent edit.
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyM' && editor && canEdit) {
        e.preventDefault()
        if (!getActiveSubEditor()) stepParagraphIndent(editor, e.shiftKey ? -1 : 1)
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'KeyT' && editor && canEdit) {
        e.preventDefault()
        if (!getActiveSubEditor()) stepHangingIndent(editor, e.shiftKey ? -1 : 1)
      }
      // Clear paragraph formatting — Word's Ctrl+Q (⌘Q quits on macOS)
      if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.code === 'KeyQ' && canEdit) {
        e.preventDefault()
        if (editor && !getActiveSubEditor()) clearParagraphFormatting(editor)
      }
      // Formatting marks: ⌘8 in Word for Mac, Ctrl+Shift+8 on Windows
      if (!O['formatting-marks'] && (e.metaKey || e.ctrlKey) && !e.altKey && e.code === 'Digit8' && doc) {
        e.preventDefault()
        setShowMarks((v) => !v)
      }
      // Track changes ⇧⌘E; forced by an editing restriction it cannot be turned off
      if (!O['track-changes'] && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyE' && doc) {
        e.preventDefault()
        if (!trackChangesForced) setTrackChanges((v) => !v)
      }
      // Word count ⇧⌘G
      if (!O['word-count'] && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyG' && doc) {
        e.preventDefault()
        openStats()
      }
      // New comment ⌥⌘A (Word for Mac; Windows Word's Ctrl+Alt+M stays on the
      // Paragraph dialog here)
      if (!O.comment && (e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyA' && doc && canEdit) {
        e.preventDefault()
        setShowComments(true)
        startNewComment()
      }
      // Footnote ⌥⌘F, endnote ⌥⌘E on the Mac / Ctrl+Alt+D on Windows. The
      // endnote key is platform-exclusive: ⌥⌘D belongs to the macOS Dock.
      if ((e.metaKey || e.ctrlKey) && e.altKey && doc && canEdit) {
        const endnoteCode = IS_MAC ? 'KeyE' : 'KeyD'
        const note = e.code === 'KeyF' ? 'footnote' : e.code === endnoteCode ? 'endnote' : null
        if (note) {
          e.preventDefault()
          insertNote(note)
        }
      }
      // Date / time fields ⌥⇧D / ⌥⇧T
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && doc && canEdit) {
        const instr = e.code === 'KeyD' ? 'DATE' : e.code === 'KeyT' ? 'TIME' : null
        if (instr) {
          e.preventDefault()
          insertField(instr)
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [
    save,
    editor,
    doc,
    updateFields,
    openStats,
    startNewComment,
    insertNote,
    insertField,
    trackChangesForced,
  ])

  // double-click an inline equation / click an equation block's edit button (ones with LaTeX source) → reopen the equation dialog for editing
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ pos: number; latex: string; kind?: 'inline' | 'block' }>)
        .detail
      if (editor && doc && detail) setEqEditTarget({ kind: 'inline', ...detail })
    }
    window.addEventListener('ai-docs-edit-inline-math', handler)
    return () => window.removeEventListener('ai-docs-edit-inline-math', handler)
  }, [editor, doc])

  // Resolve the bookmark anchor against the original block XML, fall back to
  // matching the heading text of a TOC entry.
  const jumpToAnchor = useCallback(
    (anchor: string, tocTitle = '') => {
      let target: Element | null = null
      if (anchor && doc) {
        const block = doc.parsed.blocks.find((b) => b.originalXml?.includes(`w:name="${anchor}"`))
        if (block && block.docxIndex !== null) {
          target = document.querySelector(`.ProseMirror [data-idx="${block.docxIndex}"]`)
        }
      }
      const title = tocTitle.replace(/\s+/g, '')
      if (!target && title) {
        target =
          [
            ...document.querySelectorAll(
              '.ProseMirror h1, .ProseMirror h2, .ProseMirror h3, .ProseMirror h4, .ProseMirror h5, .ProseMirror h6',
            ),
          ].find((h) => (h.textContent ?? '').replace(/\s+/g, '') === title) ?? null
      }
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    [doc],
  )

  /** ⌘-click / Open Hyperlink: browser for http(s) (main-process openExternal), in-document jump for #bookmark */
  const openLink = useCallback(
    (href: string, tocTitle = '') => {
      const target = linkTarget(href)
      if (target?.kind === 'external') window.open(target.url)
      else if (target?.kind === 'anchor' || tocTitle) {
        jumpToAnchor(target?.kind === 'anchor' ? target.name : '', tocTitle)
      }
    },
    [jumpToAnchor],
  )

  // Word: links and TOC entries jump on ⌘/Ctrl+click only; a plain click just
  // places the caret.
  const onDocClick = useCallback(
    (e: ReactMouseEvent) => {
      const commentSpan = (e.target as HTMLElement).closest('.doc-comment') as HTMLElement | null
      if (commentSpan) {
        const ids = (commentSpan.dataset.commentIds ?? '').split(' ')
        if (comments.some((c) => !c.done && ids.includes(c.id))) setShowComments(true)
      }
      const mod = e.metaKey || e.ctrlKey
      // read-only display anchors are outside contenteditable and would navigate
      // the renderer in place
      const a = (e.target as HTMLElement).closest('a[href]') as HTMLAnchorElement | null
      if (a) {
        e.preventDefault()
        if (mod) openLink(a.getAttribute('href') ?? '')
        return
      }
      if (!mod) return
      const line = (e.target as HTMLElement).closest('.doc-toc-line') as HTMLElement | null
      if (line) jumpToAnchor(line.dataset.tocAnchor ?? '', line.dataset.tocTitle ?? '')
    },
    [comments, openLink, jumpToAnchor],
  )

  /** Editor right-click menu, only inside the document body */
  const onDocContextMenu = useCallback(
    (e: ReactMouseEvent) => {
      if (readMode || isProtected) return
      if (!(e.target as HTMLElement).closest('.doc-page')) return
      // no preventDefault: Blink must still request a context menu so the main
      // process receives the misspelling data it relays to this menu
      const seq = ++ctxSeq.current
      window.desktop.claimContextMenu?.(seq)
      // keyboard-invoked (Shift+F10 / menu key): no pointer, open at the caret
      const fromKeyboard = e.clientX === 0 && e.clientY === 0
      let x = e.clientX
      let y = e.clientY
      let pos: number | null = null
      if (fromKeyboard && editor) {
        pos = editor.state.selection.head
        const c = editor.view.coordsAtPos(pos)
        x = c.left
        y = c.bottom
      }
      let imageSrc: string | null = null
      // Word behavior: right-clicking outside the selection moves the cursor there first (menu items act on the clicked block)
      if (editor) {
        // Right-clicking directly on an image / floating object selects it as a
        // node (Word shows Wrap Text / Position on a plain right-click), so the
        // context menu can offer wrap + z-order without a prior left-click.
        let protectedEl = (e.target as HTMLElement).closest(
          ".doc-protected[data-doc-protected='image'], .doc-protected.doc-img-float",
        ) as HTMLElement | null
        // behind-text pictures live under the text layer's hit box: when the
        // press hits no glyph, fall through to the picture painted below
        // (Word selects it there too)
        if (!protectedEl && !fromKeyboard) {
          const under = findFloatImageAt(x, y)
          if (under) protectedEl = under.closest('.doc-protected') as HTMLElement | null
        }
        const img = (e.target as HTMLElement).closest('img') ?? protectedEl?.querySelector('img')
        imageSrc = img?.getAttribute('src') || null
        let selectedNode = false
        if (protectedEl) {
          const dom = editor.view.nodeDOM.bind(editor.view)
          let nodePos = -1
          editor.state.doc.descendants((node, pos) => {
            if (nodePos !== -1) return false
            if (node.type.name === 'docProtected' && dom(pos) === protectedEl) nodePos = pos
            return nodePos === -1
          })
          if (nodePos !== -1) {
            const tr = editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, nodePos))
            editor.view.dispatch(tr)
            selectedNode = true
          }
        }
        if (!selectedNode && !fromKeyboard) {
          const hit = editor.view.posAtCoords({ left: x, top: y })
          if (hit) {
            pos = hit.pos
            const { from, to } = editor.state.selection
            if (hit.pos < from || hit.pos > to) {
              editor.commands.setTextSelection(hit.pos)
            }
          }
        }
      }
      const anchorEl = (e.target as HTMLElement).closest('a[href]') as HTMLAnchorElement | null
      const tocLine = (e.target as HTMLElement).closest('.doc-toc-line') as HTMLElement | null
      const link = anchorEl
        ? { href: anchorEl.getAttribute('href') ?? '' }
        : tocLine
          ? {
              href: `#${tocLine.dataset.tocAnchor ?? ''}`,
              toc: true,
              tocTitle: tocLine.dataset.tocTitle ?? '',
            }
          : null
      setCtxMenu({ x, y, seq, pos, imageSrc, link })
    },
    [readMode, isProtected, editor],
  )

  /** double-click on a page-gap strip: edit that page's header/footer in place */
  const startGapHfEdit = (el: HTMLElement) => {
    if (readMode || isProtected || hfEditorRef.current) return
    const kind = el.dataset.hfKind as 'header' | 'footer' | undefined
    if (!kind) return
    const si = Number(el.dataset.hfSection ?? 0)
    const variant = (el.dataset.hfVariant as HfView | undefined) ?? 'default'
    const pageIdx = Number(el.dataset.hfPageIdx ?? 0)
    const page = el.dataset.hfPage ?? '1'
    const resolved = hfResolveAt(si, kind, variant)
    const value = resolved.value ?? { text: '' }
    let host = el
    let saved = Array.from(el.childNodes)
    el.replaceChildren()
    el.classList.add('page-hf-editing')
    let committed = false
    const handle = mountHfEditor(el, {
      value,
      pageNo: page,
      pageTotal: el.dataset.hfTotal ?? '1',
      spellcheck: spellcheckActive,
      onCommit: (next) => {
        committed = true
        // the ribbon may have unlinked the section since the editor opened
        commitHfAtRef.current(si, kind, variant, next, resolved.owner)
      },
      onExit: () => {
        host.classList.remove('page-hf-editing')
        if (!committed) host.replaceChildren(...saved)
        if (hfEditorRef.current === handle) hfEditorRef.current = null
        setHfEditing(null)
      },
    })
    hfEditorRef.current = handle
    setHfEditing({ kind, section: si, variant, pageIdx, owner: resolved.owner })
    // a re-pagination (Link to Previous, distance, another strip's commit) rebuilds the
    // gap widgets: the open editor moves into the strip's new element instead of dying
    const selector = `.page-gap-hf.page-hf-${kind}[data-hf-page-idx="${pageIdx}"]`
    const watch = () => {
      if (hfEditorRef.current !== handle) return
      if (!host.isConnected) {
        const next = document.querySelector<HTMLElement>(selector)
        if (!next) {
          handle.exit()
          return
        }
        saved = Array.from(next.childNodes)
        next.replaceChildren(handle.editor.view.dom)
        next.classList.add('page-hf-editing')
        host = next
        // detaching dropped the focus with the old widget
        handle.editor.view.focus()
      }
      requestAnimationFrame(watch)
    }
    requestAnimationFrame(watch)
  }
  const startGapHfEditRef = useRef(startGapHfEdit)
  startGapHfEditRef.current = startGapHfEdit
  const commitHfAtRef = useRef(commitHfAt)
  commitHfAtRef.current = commitHfAt
  const firstPageNoText = formatPageNumber(
    sections[0]?.pageNumberStart ?? 1,
    sections[0]?.pageNumberFmt,
  )
  const lastPageNoText = lastPageNo?.text ?? String(pageInfo.total)
  const lastPageIdx = Math.max(0, pageInfo.total - 1)
  /** open the strip editor for `kind` on page `pageIdx` (default: the document's first header / last footer) */
  const openHfEditor = (kind: 'header' | 'footer', pageIdx?: number) => {
    hfEditorRef.current?.exit()
    const edge =
      pageIdx === undefined || (kind === 'header' ? pageIdx === 0 : pageIdx === lastPageIdx)
    const el = edge
      ? null
      : document.querySelector<HTMLElement>(
          `.page-gap-hf.page-hf-${kind}[data-hf-page-idx="${pageIdx}"]`,
        )
    if (el) startGapHfEdit(el)
    else setHfAreaEditRequest({ kind, nonce: Date.now() })
  }
  /** Open / select the story a review-pane entry belongs to. */
  const locateStoryRevision = (rev: RevisionRange & { story?: { kind: string; id: string; noteId?: string; hf?: { section: number; kind: 'header' | 'footer'; variant: HfView }; textbox?: { pos: number } } }): void => {
    if (!editor) return
    const story = rev.story
    if (!story) return
    if (story.hf) {
      const { section: si, kind } = story.hf
      const last = Math.max(0, hfSections.length - 1)
      const edge = kind === 'header' ? si === 0 : si === last
      if (edge) openHfEditor(kind)
      else {
        const strip = document.querySelector<HTMLElement>(
          `.page-gap-hf.page-hf-${kind}[data-hf-section="${si}"]`,
        )
        if (strip) startGapHfEditRef.current(strip)
        else openHfEditor(kind)
      }
      return
    }
    if (story.textbox) {
      /* 文本框修订的 story 坐标是持有 textboxes 属性的块节点位置（与
         handleStoryRevision 里的 nodeAt 一致），不是正文的修订区间：选中该块、
         把框滚进视野，与页脚/脚注的定位手感保持一致。 */
      const size = editor.state.doc.content.size
      const pos = Math.max(0, Math.min(story.textbox.pos, size))
      const tr = editor.state.tr
      tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1))
      tr.scrollIntoView()
      tr.setMeta(TRACK_IGNORE, true)
      editor.view.dispatch(tr)
      editor.view.focus()
      const host = editor.view.nodeDOM(pos)
      const box =
        host && typeof (host as HTMLElement).querySelector === 'function'
          ? (host as HTMLElement).querySelector<HTMLElement>('.doc-textbox')
          : null
      if (box) {
        box.scrollIntoView({ block: 'center' })
        box.classList.add('rev-target')
        window.setTimeout(() => box.classList.remove('rev-target'), 1500)
      }
      return
    }
    if (rev.from >= 0 && rev.from <= editor.state.doc.content.size) {
      const tr = editor.state.tr
      tr.setSelection(TextSelection.near(tr.doc.resolve(rev.from), 1))
      tr.scrollIntoView()
      tr.setMeta(TRACK_IGNORE, true)
      editor.view.dispatch(tr)
      editor.view.focus()
    }
    if (story.noteId) {
      window.setTimeout(() => {
        const row = document.querySelector<HTMLElement>(
          `.page-gap-note[data-note-id="${CSS.escape(story.noteId!)}"]`,
        )
        if (!row) return
        row.scrollIntoView({ block: 'nearest' })
        row.classList.add('rev-target')
        window.setTimeout(() => row.classList.remove('rev-target'), 1500)
      }, 50)
    }
  }
  const toggleEvenOddHf = (on: boolean) => {
    hfEditorRef.current?.exit()
    setEvenOddHf(on)
    setEvenOddHfDirty(true)
    setStatus(on ? t('appEvenOddOn') : t('appEvenOddOff'))
  }
  const onHfAction = (action: HfAction) => {
    const cur = hfEditing
    const sub = hfEditorRef.current?.editor
    // the ribbon button took the focus; Word keeps the caret in the strip
    const refocus = () => {
      if (hfEditorRef.current) sub?.commands.focus()
    }
    const sectionOf = (kind: 'header' | 'footer') =>
      cur?.section ?? (kind === 'header' ? 0 : lastSectionIdx)
    const variant = cur?.variant ?? 'default'
    switch (action.type) {
      case 'close':
        hfEditorRef.current?.exit()
        break
      case 'goto':
      case 'edit':
        openHfEditor(action.kind, cur?.pageIdx)
        break
      case 'remove':
        hfEditorRef.current?.exit()
        commitHfAt(sectionOf(action.kind), action.kind, variant, { text: '' })
        break
      case 'pageNumber':
        hfEditorRef.current?.exit()
        commitHfAt(sectionOf(action.kind), action.kind, variant, {
          text: PAGE_MARK,
          pageNumber: true,
          paras: [{ align: action.align, runs: [{ text: PAGE_MARK }] }],
        })
        break
      case 'pageNumberHere':
        if (sub) insertHfField(sub, 'PAGE')
        break
      case 'numPages':
        if (sub) insertHfField(sub, 'NUMPAGES')
        break
      case 'pageNumberFormat':
        openPgNumModal()
        break
      case 'removePageNumbers':
        hfEditorRef.current?.exit()
        for (const kind of ['header', 'footer'] as const) {
          const v = hfValueAt(sectionOf(kind), kind, variant)
          if (hfHasPageField(v)) commitHfAt(sectionOf(kind), kind, variant, hfWithoutPageMarks(v!))
        }
        break
      case 'field':
        if (sub) insertHfInstrField(sub, action.instr, fieldValue(action.instr))
        break
      case 'linkToPrevious':
        if (cur) setHfLink(cur.section, cur.kind, cur.variant, action.on)
        if (!action.on) refocus()
        break
      case 'distance':
        setHfDistance(cur?.section ?? activeSection, action.kind, action.twips)
        refocus()
        break
      case 'titlePg':
        toggleTitlePg(action.on)
        refocus()
        break
      case 'evenOddHf':
        toggleEvenOddHf(action.on)
        refocus()
        break
    }
  }
  const hfEditingInfo: HfEditingInfo | null = hfEditing
    ? {
        kind: hfEditing.kind,
        section: hfEditing.section,
        sectionCount: hfSections.length,
        variant: hfEditing.variant,
        linked: hfLinkedAt(hfEditing.section, hfEditing.kind, hfEditing.variant),
        headerDistTwips: (hfSections[hfEditing.section]?.settings ?? section)?.headerDist ?? 720,
        footerDistTwips: (hfSections[hfEditing.section]?.settings ?? section)?.footerDist ?? 720,
        titlePg,
        evenOddHf,
      }
    : null
  const hfSectionLabel = (kind: 'header' | 'footer', si: number) =>
    hfSections.length > 1
      ? t(kind === 'header' ? 'appHfHeaderSectionTag' : 'appHfFooterSectionTag', { n: si + 1 })
      : null

  // Word: double-clicking a picture only selects it (the press already did);
  // the image viewer stays on the context menu
  const onDocDoubleClick = useCallback((e: ReactMouseEvent) => {
    const target = e.target as HTMLElement
    if (!target.closest('.doc-page')) return
    const gap = target.closest('.page-gap-hf') as HTMLElement | null
    if (gap) startGapHfEditRef.current(gap)
  }, [])

  // genoffice CLI (`open --block`, `selection`): the shell evaluates this hook
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__genofficeControl = (req: ControlRequest) =>
      handleDocsControl(req, editor, doc !== null)
  })

  useEffect(() => (editor ? installSelectionBar(editor) : undefined), [editor])

  // e2e/automation hook: lets tests drive open/edit/save without native dialogs
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__aidocs = {
      editor,
      openPath: (path: string) => openRecent(path),
      save: () => save(false),
      getStatus: () => status,
      exportPdfTo: (path: string) => exportPdf(path),
      exportHtmlTo: (path: string) => exportHtml(path),
      exportMarkdownTo: (path: string) => exportMarkdown(path),
    }
  }, [editor, openRecent, save, status, exportPdf, exportHtml, exportMarkdown])

  // Pending style definitions (Styles pane / AI define_style) show before the
  // save writes them: styles.xml is re-resolved with the patches applied and
  // the live map feeds the gallery, the pane, the format state and the doc CSS.
  const [customSets, setCustomSets] = useState<CustomStyleSet[]>(customStyleSets)
  const [savedThemes, setSavedThemes] = useState<SavedTheme[]>([])
  useEffect(() => {
    void loadSavedThemes().then(setSavedThemes)
  }, [])
  const [liveStyles, setLiveStyles] = useState<{
    parsed: ParsedDocFull
    styles: Map<string, StyleInfo>
    theme?: Pick<ParsedDocFull, 'docDefaults' | 'themeFonts' | 'themeColors'>
  } | null>(null)
  const themeEdit = useMemo<ThemeEdit | null>(
    () =>
      themeFontsDirty || themeColorsDirty
        ? {
            ...(themeFontsDirty && themeFonts ? { fonts: themeFonts } : {}),
            ...(themeColorsDirty && themeColors ? { colors: themeColors } : {}),
          }
        : null,
    [themeFonts, themeFontsDirty, themeColors, themeColorsDirty],
  )
  const styleSetSource = useMemo<StyleSetSource | null>(
    () =>
      doc
        ? {
            parsed: doc.parsed,
            pending: Object.values(styleUpserts),
            defaultFonts,
            theme: themeEdit ?? undefined,
            custom: customSets,
          }
        : null,
    [doc, styleUpserts, defaultFonts, themeEdit, customSets],
  )
  const liveParsed = useCallback((parsed: ParsedDocFull): ParsedDocFull => {
    const live = liveStylesRef.current
    return live?.parsed === parsed
      ? { ...parsed, styles: live.styles, ...(live.theme ?? {}) }
      : parsed
  }, [])
  useEffect(() => {
    const parsed = doc?.parsed
    const upserts = Object.values(styleUpserts)
    if (!parsed || (upserts.length === 0 && !themeEdit)) {
      const shown = liveStylesRef.current
      liveStylesRef.current = null
      setLiveStyles(null)
      if (parsed && editor && shown?.parsed === parsed) {
        editor.storage.listNumbering.styles = parsed.styles
        editor.storage.listNumbering.docDefaults = parsed.docDefaults
        if (shown.theme && parsed.themeColors) {
          retintThemeRuns(editor, parsed.themeColors)
        }
        setDocCss(docStyleCss(liveParsed(parsed)))
      }
      return
    }
    let cancelled = false
    previewFontSettings(parsed, upserts, defaultFonts, themeEdit ?? undefined)
      .then((r) => {
        // a document switch or a save re-parse while resolving: their open path already set fresh styles
        if (cancelled || fileCtxRef.current.doc?.parsed !== parsed) return
        const theme = themeEdit
          ? { docDefaults: r.docDefaults, themeFonts: r.themeFonts, themeColors: r.themeColors }
          : undefined
        liveStylesRef.current = { parsed, styles: r.styles, theme }
        setLiveStyles({ parsed, styles: r.styles, theme })
        editor.storage.listNumbering.styles = r.styles
        if (theme) {
          editor.storage.listNumbering.docDefaults = r.docDefaults
          if (r.themeColors) retintThemeRuns(editor, r.themeColors)
        }
        setDocCss(docStyleCss(liveParsed(parsed)))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [doc, styleUpserts, defaultFonts, themeEdit, editor, liveParsed])
  // Tables, shapes, charts and runs on a theme face hold what the file read as:
  // the body is read again under the picked theme and the difference put on the page.
  const bodyThemeRef = useRef<{
    parsed: ParsedDocFull
    shown: ThemeReading
    readings: Map<string, ThemeReading>
  } | null>(null)
  useEffect(() => {
    const parsed = doc?.parsed
    if (!parsed || !editor) {
      bodyThemeRef.current = null
      return
    }
    if (bodyThemeRef.current?.parsed !== parsed) {
      bodyThemeRef.current = null
      if (!themeEdit) return
      const own = bodyReading(editor, parsed)
      bodyThemeRef.current = { parsed, shown: own, readings: new Map([['', own]]) }
    }
    const body = bodyThemeRef.current
    if (!body) return
    const key = themeEdit ? JSON.stringify([themeEdit.fonts ?? null, themeEdit.colors ?? null]) : ''
    let cancelled = false
    const show = (reading: ThemeReading) => {
      if (cancelled || fileCtxRef.current.doc?.parsed !== parsed) return
      rethemeBody(editor, body.shown.doc, reading.doc)
      const from = body.shown.parts
      const to = reading.parts
      setHeader((v) => rethemedValue(v, from.strips.header, to.strips.header))
      setFooter((v) => rethemedValue(v, from.strips.footer, to.strips.footer))
      setHfVariants((v) => rethemedValue(v, from.strips.variants, to.strips.variants))
      setFootnotes((v) => rethemedNotes(v, from.footnotes, to.footnotes))
      setEndnotes((v) => rethemedNotes(v, from.endnotes, to.endnotes))
      body.shown = reading
    }
    const read = body.readings.get(key)
    if (read) show(read)
    else if (themeEdit) {
      void themedDocxBytes(parsed.internal.originalBytes, themeEdit)
        .then((bytes) => parseDocxOffThread(bytes, { owned: true }))
        .then((themed) => {
          if (bodyThemeRef.current !== body) return
          const reading = bodyReading(editor, themed)
          const stale = [...body.readings.keys()].filter((k) => k !== '').slice(0, -2)
          for (const k of stale) body.readings.delete(k)
          body.readings.set(key, reading)
          show(reading)
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
    }
  }, [doc, editor, themeEdit])
  // shallow-stable snapshot of every editor read the ribbon displays: caret moves
  // that change none of it keep the reference, so the memoized Ribbon skips
  const formatState = useShallowStable(
    computeFormatState(
      editor,
      liveStyles?.parsed === doc?.parsed ? liveStyles?.styles : doc?.parsed.styles,
      doc ? liveParsed(doc.parsed).docDefaults : undefined,
    ),
  )

  // 内置表格样式（表格设计 ▸ 内置样式画廊）：按文档主题解析一次，主题变了才重算
  const [builtInTableStyles, setBuiltInTableStyles] = useState<Map<
    string,
    import('@genoffice/docx-engine').StyleInfo
  > | null>(null)
  const docThemeColors = doc?.parsed.themeColors ?? null
  useEffect(() => {
    let cancelled = false
    void loadBuiltInTableStyleInfos(docThemeColors)
      .then((infos) => {
        if (!cancelled) setBuiltInTableStyles(infos)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [docThemeColors])

  // table style condition layer: keep each styled table's cells in step with its style/look
  useEffect(() => {
    if (!editor) return
    const storage = editor.storage.tableStyleLayer as { lookup: ((id: string) => unknown) | null } | undefined
    if (!storage) return
    storage.lookup = (styleId: string) => {
      const own = (liveStyles?.parsed === doc?.parsed ? liveStyles?.styles : doc?.parsed.styles)?.get(styleId)
      return own?.tableDisplay ?? builtInTableStyles?.get(styleId)?.tableDisplay
    }
  }, [editor, doc, liveStyles, builtInTableStyles])

  // 自动插入题注：题注要从原 XML 读 SEQ 字段，这里接上当前文档的 blocks 来源
  useEffect(() => {
    setAutoCaptionBlocks(() => fileCtxRef.current.doc?.parsed.blocks ?? [])
  }, [])
  useEffect(() => {
    setGutterAtTopEdit(null)
  }, [doc])
  // the open document's Customizations key maps sit over this computer's shortcuts
  useEffect(() => {
    setDocumentKeyLayer(docKeys.length > 0 ? layerDocKeys(keyOverrides(), docKeys) : null)
  }, [docKeys])
  // 表格公式引用的书签要读原 XML 的精确范围，这里接上当前文档的 blocks 来源
  useEffect(() => {
    setFormulaSourceBlocks(() => fileCtxRef.current.doc?.parsed.blocks ?? [])
  }, [])

  const ribbonStyles = useMemo(
    () =>
      doc
        ? liveStyles?.parsed === doc.parsed
          ? liveStyles.styles
          : new Map(doc.parsed.styles)
        : undefined,
    [doc, liveStyles],
  )
  const ribbonStylesRef = useRef(ribbonStyles)
  const gridFont = useMemo(() => {
    const styleId = defaultParagraphStyleId(ribbonStyles) ?? 'Normal'
    const d = ribbonStyles?.get(styleId)?.display
    const dd = doc?.parsed.docDefaults
    return {
      latin: d?.fontAscii ?? d?.font ?? dd?.asciiFont ?? '',
      eastAsia: d?.eastAsiaFont ?? dd?.eastAsiaFont ?? '',
      sizeHalfPoints: d?.sizeHalfPoints ?? dd?.sizeHalfPoints ?? 24,
      bold: (d?.bold ?? dd?.bold) === true,
      italic: (d?.italic ?? dd?.italic) === true,
    }
  }, [ribbonStyles, doc])
  const activeTitlePg =
    activeSection >= sections.length - 1 ? titlePg : (sections[activeSection]?.titlePg ?? false)
  const applySectionScoped = (
    scope: SectionScope | undefined,
    update: (s: SectionSettings) => SectionSettings,
  ) => {
    const current = sections[activeSection]?.settings ?? section
    if (!current) return
    if (scope === 'whole' || scope === 'forward') {
      const indices = sections
        .map((_, i) => i)
        .filter((i) => scope === 'whole' || i >= activeSection)
      setSections((prev) =>
        prev.map((s, i) => (indices.includes(i) ? { ...s, settings: update(s.settings) } : s)),
      )
      const last = sections.length - 1
      if (indices.includes(last)) {
        setSection(update(sections[last]!.settings))
        setSectionDirty(true)
      }
      const earlier = indices.filter((i) => i < last)
      if (earlier.length > 0)
        setSectionsDirty((d) => [...new Set([...d, ...earlier])])
      return
    }
    const next = update(current)
    setSections((prev) =>
      prev.map((s, i) => (i === activeSection ? { ...s, settings: next } : s)),
    )
    if (sections.length <= 1 || activeSection === sections.length - 1) {
      setSection(next)
      setSectionDirty(true)
    } else {
      setSectionsDirty((d) => (d.includes(activeSection) ? d : [...d, activeSection]))
      setStatus(t('appSectionSettingsApplied', { n: activeSection + 1 }))
    }
  }
  const applyDocumentDialogChanges = (
    changes: Partial<import('./components/DocumentDialog').DocumentDialogValue> & {
      scope?: SectionScope
    },
  ) => {
    const {
      titlePg: nextTitlePg,
      evenOdd: nextEvenOdd,
      gridFont: fontChanges,
      scope,
      ...sectionChanges
    } = changes
    if (fontChanges) {
      const styleId = defaultParagraphStyleId(ribbonStyles) ?? 'Normal'
      const { latin, eastAsia, ...rest } = fontChanges
      upsertStyleDef({
        styleId,
        ...(ribbonStyles?.has(styleId) ? {} : { builtIn: true }),
        rPr: {
          ...rest,
          ...(latin !== undefined ? { font: latin } : {}),
          ...(eastAsia !== undefined ? { eastAsiaFont: eastAsia } : {}),
        },
      })
    }
    if (sectionChanges.gutterAtTop !== undefined) setGutterAtTopEdit(sectionChanges.gutterAtTop)
    applySectionScoped(scope, (base) => {
      const next: SectionSettings = { ...base }
      const m = sectionChanges.margins
      if (m) {
        next.marginTop = m.top
        next.marginRight = m.right
        next.marginBottom = m.bottom
        next.marginLeft = m.left
      }
      if (sectionChanges.headerDist !== undefined) next.headerDist = sectionChanges.headerDist
      if (sectionChanges.footerDist !== undefined) next.footerDist = sectionChanges.footerDist
      if (sectionChanges.gutter !== undefined) next.gutter = sectionChanges.gutter
      if (sectionChanges.gutterAtTop !== undefined)
        next.gutterAtTop = sectionChanges.gutterAtTop || undefined
      if (sectionChanges.vAlign !== undefined) next.vAlign = sectionChanges.vAlign
      if (sectionChanges.columns !== undefined) next.columns = sectionChanges.columns
      if (sectionChanges.textDirection !== undefined)
        next.textDirection = sectionChanges.textDirection
      if (sectionChanges.suppressEndnotes !== undefined)
        next.noEndnote = sectionChanges.suppressEndnotes || undefined
      const gridType = sectionChanges.gridType
      if (gridType !== undefined) {
        const grid = { ...(base.docGrid ?? { type: 'default' as const }), type: gridType }
        if (LINE_GRIDS.includes(gridType) && sectionChanges.linePitch !== undefined)
          grid.linePitch = sectionChanges.linePitch
        if (CHAR_GRIDS.includes(gridType) && sectionChanges.charSpace !== undefined)
          grid.charSpace = sectionChanges.charSpace
        next.docGrid = grid
      } else {
        if (
          base.docGrid &&
          LINE_GRIDS.includes(base.docGrid.type) &&
          sectionChanges.linePitch !== undefined
        )
          next.docGrid = { ...base.docGrid, linePitch: sectionChanges.linePitch }
        if (
          base.docGrid &&
          CHAR_GRIDS.includes(base.docGrid.type) &&
          sectionChanges.charSpace !== undefined
        )
          next.docGrid = { ...(next.docGrid ?? base.docGrid), charSpace: sectionChanges.charSpace }
      }
      return next
    })
    if (nextTitlePg !== undefined) toggleTitlePg(nextTitlePg)
    if (nextEvenOdd !== undefined) toggleEvenOddHf(nextEvenOdd)
  }
  ribbonStylesRef.current = ribbonStyles

  /** every function prop of the memoized Ribbon, with stable identities (dispatches into the latest render's closures) */
  // The upserts ref mirrors the state synchronously: the Styles pane can queue
  // several definitions between renders, and the next read must see them.
  const styleUpsertsRef = useRef(styleUpserts)
  styleUpsertsRef.current = styleUpserts
  const upsertStyleDef = useCallback((up: StyleUpsert): string | null => {
    const ctx = fileCtxRef.current
    if (!ctx.doc) return 'no document is open'
    const prev = styleUpsertsRef.current[up.styleId]
    const next = {
      ...styleUpsertsRef.current,
      [up.styleId]: prev
        ? {
            ...prev,
            ...up,
            pPr: up.pPr || prev.pPr ? { ...prev.pPr, ...up.pPr } : undefined,
            rPr: up.rPr || prev.rPr ? { ...prev.rPr, ...up.rPr } : undefined,
          }
        : up,
    }
    styleUpsertsRef.current = next
    setStyleUpserts(next)
    return null
  }, [])

  const aiDocExtras = useMemo<AiDocExtras>(
    () => ({
      styles: {
        list: () => {
          const ctx = fileCtxRef.current
          const out = new Map<string, AiStyleInfo>()
          for (const s of ctx.doc?.parsed.styles.values() ?? []) {
            if (s.linkedCharShell) continue
            out.set(s.styleId, {
              styleId: s.styleId,
              name: s.name,
              type: s.type,
              ...(s.basedOn ? { basedOn: s.basedOn } : {}),
              ...(s.headingLevel ? { headingLevel: s.headingLevel } : {}),
            })
          }
          const upserts = styleUpsertsRef.current
          const parsed = (id: string) => ctx.doc?.parsed.styles.get(id)
          for (const up of Object.values(upserts)) {
            const cur = out.get(up.styleId)
            const headingLevel = pendingHeadingLevel(up.styleId, (id) => upserts[id], parsed)
            out.set(up.styleId, {
              styleId: up.styleId,
              name: up.name ?? cur?.name ?? up.styleId,
              type: cur?.type ?? up.type ?? 'paragraph',
              ...(up.basedOn === undefined
                ? cur?.basedOn
                  ? { basedOn: cur.basedOn }
                  : {}
                : up.basedOn
                  ? { basedOn: up.basedOn }
                  : {}),
              ...(headingLevel ? { headingLevel } : {}),
              pending: true,
            })
          }
          return [...out.values()]
        },
        upsert: upsertStyleDef,
      },
      watermark: {
        current: () => fileCtxRef.current.watermark,
        set: (spec) => {
          if (!fileCtxRef.current.doc) return 'no document is open'
          applyWatermark(spec)
          return null
        },
      },
    }),
    [upsertStyleDef, applyWatermark],
  )

  // 页面队列每次执行 action 时读取这组 accessor。
  aiAccessRef.current = {
    comments: aiCommentsAccess,
    notes: aiNotesAccess,
    hf: aiHfAccess,
    pageSetup: aiPageSetupAccess,
    extras: aiDocExtras,
  }

  const mergeMail = useCallback(
    async (request: MailMergeRequest): Promise<MailMergeResponse> => {
      try {
        const files = await buildMailMergeFiles(fileCtxRef.current, request)
        if (files.length === 0) return { ok: false, error: t('ribbonMailingsMergeFailed') }
        if (files.length === 1) {
          const path = await saveDocxBytes(files[0]!.name, files[0]!.bytes)
          return path
            ? { ok: true, count: 1, path }
            : { ok: true, canceled: true }
        }
        if (directoryPicker) {
          try {
            const dir = await directoryPicker()
            for (const file of files) {
              const handle = await dir.getFileHandle(file.name, { create: true })
              const writable = await handle.createWritable()
              await writable.write(file.bytes)
              await writable.close()
            }
            return { ok: true, count: files.length, folder: dir.name }
          } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError')
              return { ok: true, canceled: true }
            throw error
          }
        }
        for (const file of files) await saveDocxBytes(file.name, file.bytes)
        return { ok: true, count: files.length, folder: 'Downloads' }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : t('ribbonMailingsMergeFailed'),
        }
      }
    },
    [t],
  )

  const ribbonActions = useStableCallbacks({
    allocateNumId: (kind: 'bullet' | 'ordered') => allocateListNumId(kind),
    createListDef: (levels: CustomNumberingLevel[]) => {
      setListRecentsEpoch((n) => n + 1)
      return createCustomListDef(levels)
    },
    onListDialog: (kind: ListDialogKind) => setListDialog(kind),
    onBulletsNumbering: () => setShowBulletsNumbering(true),
    onDocumentDialog: () => setShowDocumentDialog(true),
    onChangeCaseDialog: () => setShowChangeCase(true),
    onReduceFileSize: () => {
      const ed = getActiveSubEditor() ?? editor
      setReduceSelection(ed ? selectedPictureSources(ed.state) : [])
      setShowReduceFileSize(true)
    },
    onParagraphDialog: () => setShowParaDialog(true),
    onBordersShadingDialog: () => {
      // Word's dialog follows the selection: inside a table it formats the
      // selected cells, elsewhere the paragraphs
      const active = getActiveSubEditor() ?? editor
      if (active && inTableOrSelected(active.state)) setShowCellBsDialog(true)
      else setShowBsDialog(true)
    },
    onPasteDefaults: () => setShowAutoCorrect(true),
    onTableDialog: (kind: TableDialogKind) => {
      if (
        editor &&
        editableOrToast(editor) &&
        ensureCaretInTable(editor.state, editor.view.dispatch)
      )
        setTableDialog(kind)
    },
    onTableFormula: () => {
      if (!editor || !editableOrToast(editor)) return
      if (inTableOrSelected(editor.state) || formulaPlace(editor.state)) setTableDialog('formula')
      else showToast(t('ribbonFormulaNotInCell'), 'error')
    },
    onToggleTableGridlines: toggleTableGridlines,
    onSave: () => void save(false),
    onConvert: (format: 'html' | 'md' | 'print') => {
      if (format === 'html') void exportHtml()
      else if (format === 'md') void exportMarkdown()
      else window.print()
    },
    onSection: (next: SectionSettings) => {
      // layout applies to the cursor's section; the final section's sectPr goes through SaveOptions.section (also drives canvas geometry)
      setSections((prev) =>
        prev.map((s, i) => (i === activeSection ? { ...s, settings: next } : s)),
      )
      if (sections.length <= 1 || activeSection === sections.length - 1) {
        setSection(next)
        setSectionDirty(true)
      } else {
        setSectionsDirty((d) => (d.includes(activeSection) ? d : [...d, activeSection]))
        setStatus(t('appSectionSettingsApplied', { n: activeSection + 1 }))
      }
    },
    onPaperSizeAll: (
      portraitW: number,
      portraitH: number,
      orientation: SectionSettings['orientation'],
    ) => {
      const sized = (s: SectionSettings): SectionSettings =>
        orientation === 'landscape'
          ? { ...s, orientation, pageWidth: portraitH, pageHeight: portraitW }
          : { ...s, orientation, pageWidth: portraitW, pageHeight: portraitH }
      setSections((prev) => prev.map((s) => ({ ...s, settings: sized(s.settings) })))
      if (section) {
        setSection(sized(section))
        setSectionDirty(true)
      }
      const earlier = sections.slice(0, -1).map((_, i) => i)
      if (earlier.length > 0) setSectionsDirty((d) => [...new Set([...d, ...earlier])])
    },
    onMirrorMargins: (on: boolean) => {
      if (on === mirrorMargins) return
      setMirrorMargins(on)
      setMirrorMarginsDirty(true)
    },
    onInsertSectionBreak: (type: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage') =>
      insertSectionBreak(type),
    onPageColor: (next: string | null) => {
      setPageColor(next)
      setPageColorDirty(true)
    },
    onWatermark: (next: string | null) => {
      setWatermark(next)
      setWatermarkDirty(true)
      setWatermarkStyle(null)
      setWatermarkPicture(null)
      setStatus(next ? t('appWatermarkSet', { text: next }) : t('appWatermarkRemoved'))
    },
    onThemeFonts: (fonts: ThemeFonts) => {
      setThemeFonts(fonts)
      setThemeFontsDirty(true)
      setStatus(t('appThemeFontsChanged'))
    },
    onThemeColors: (colors: ThemeColors) => {
      setThemeColors(colors)
      setThemeColorsDirty(true)
      setStatus(t('appThemeColorsApplied', { name: colors.name ?? '' }))
    },
    onStyleSet: (key: string) => {
      const parsed = doc?.parsed
      if (!parsed) return
      void readDocxStylesXml(parsed.internal.originalBytes, Object.values(styleUpserts)).then(
        (xml) => {
          let upserts: StyleUpsert[] = []
          if (key.startsWith('custom:')) {
            const saved = customSets.find((s) => s.id === key.slice('custom:'.length))
            if (saved) upserts = customStyleSetUpserts(saved.xml, xml)
          } else if (STYLE_SET_IDS.includes(key as StyleSetId)) {
            upserts = styleSetUpserts(key as StyleSetId, xml)
          }
          if (upserts.length === 0) return
          setStyleUpserts((prev) => {
            const next = { ...prev }
            for (const up of upserts) {
              const base = next[up.styleId]
              next[up.styleId] = base
                ? { ...base, ...up, pPr: up.pPr ?? base.pPr, rPr: up.rPr ?? base.rPr }
                : up
            }
            styleUpsertsRef.current = next
            return next
          })
          setStatus(t('ribbonStyleSets'))
        },
      )
    },
    onStyleSetReset: () => {
      const parsed = doc?.parsed
      if (!parsed) return
      void readDocxStylesXml(parsed.internal.originalBytes).then((opened) => {
        const upserts = styleRestoreUpserts(opened)
        setStyleUpserts((prev) => {
          const next = { ...prev }
          for (const up of upserts) next[up.styleId] = up
          styleUpsertsRef.current = next
          return next
        })
        setStatus(t('appStyleSetReset'))
      })
    },
    onStyleSetSave: (name: string) => {
      const parsed = doc?.parsed
      if (!parsed) return
      void readDocxStylesXml(parsed.internal.originalBytes, Object.values(styleUpserts)).then(
        (xml) => {
          if (!saveCustomStyleSet(name, styleSetXmlOf(xml))) return
          setCustomSets(customStyleSets())
          setStatus(t('appStyleSetSaved', { name: name.trim() }))
        },
      )
    },
    onStyleSetDelete: (id: string) => {
      deleteCustomStyleSet(id)
      setCustomSets(customStyleSets())
    },
    onInkTool: setInkTool,
    onInkPen: setInkPen,
    onInkHighlighter: setInkHighlighter,
    onInkClearAll: clearInks,
    onInsertNote: insertNote,
    onAddSource: (source: BibliographySource) => {
      setSources((prev) => [...prev, source])
      setSourcesDirty(true)
      setStatus(t('appSourceAdded', { title: source.title }))
    },
    headingPages,
    onZoom: setZoom,
    onZoomFit: zoomFit,
    onZoomDialog: () => setShowZoomDialog(true),
    onDarkPage: updateDarkPage,
    onHeader: (next: HeaderFooter) => commitHfAt(0, 'header', headerAreaView, next),
    onPageNumFormat: openPgNumModal,
    onInsertField: insertField,
    onFooter: (next: HeaderFooter) => commitHfAt(lastSectionIdx, 'footer', footerAreaView, next),
    onHfAction: (action: HfAction) => onHfAction(action),
    onHfEdit: (kind: 'header' | 'footer') => openHfEditor(kind),
    onShowMarks: setShowMarks,
    onShowRuler: setShowRuler,
    onShowNav: setShowNav,
    onShowComments: () => setShowComments(true),
    onNewComment: startNewComment,
    onDeleteComment: () => deleteCommentAtCaretImpl(reviewCtxRef.current),
    onDeleteAllComments: (resolvedOnly: boolean) =>
      deleteAllCommentsImpl(reviewCtxRef.current, resolvedOnly),
    onGotoComment: (dir: 1 | -1) => gotoCommentImpl(reviewCtxRef.current, dir),
    onTrackChanges: setTrackChanges,
    onSpellcheck: (on: boolean) => {
      if (largeDocSpellOff) setLargeDocSpellOff(false)
      setSpellcheck(on)
      saveSettings({ spellcheck: on })
    },
    onRevisionDisplay: (mode: RevisionDisplayMode) => {
      markupPickedRef.current = true
      setRevisionDisplay(mode)
    },
    onAcceptRevision: (all: boolean) => handleRevision('accept', all),
    onRejectRevision: (all: boolean) => handleRevision('reject', all),
    onTrackChangesOptions: () => setShowTcOptions(true),
    onGotoRevision: (dir: 1 | -1) => {
      if (!editor) return
      const target = nextRevision(editor, dir)
      if (!target) return
      // Word: navigating onto a change hidden by the current view shows All
      // Markup; the view switch must commit before the scroll can find the text
      if (revisionHiddenIn(revisionDisplayRef.current, target.kind)) {
        setRevisionDisplay('all')
        window.setTimeout(() => selectRevision(editor, target), 0)
      } else selectRevision(editor, target)
    },
    onProtectDoc: () => setShowProtectDialog(true),
    onProofingLanguage: () => setLanguageTarget(getActiveSubEditor() ?? editor ?? null),
    onFontSubstitution: () => setShowFontSub(true),
    onHighlightChanges: () => setShowHighlightChanges(true),
    onTableConvert: (mode: 'tableToText' | 'textToTable') => setTableConvert(mode),
    onCompare: () => setCompareDialog('compare'),
    onCombine: () => setCompareDialog('combine'),
    onMailMerge: () => setShowMailMerge(true),
    onUpdateLabels: () => {
      const ed = getActiveSubEditor() ?? editor
      if (!ed?.isEditable) return
      if (updateLabels(ed)) setStatus(t('ribbonUpdateLabels'))
    },
    onPageNumbers: () => setShowPageNumbers(true),
    onViewMode: setViewMode,
    onReadMode: setReadMode,
    onShowGrid: setShowGrid,
    onDrawingGrid: (result: DrawingGridResult) => {
      setDrawingGrid(result.grid)
      setDrawingGridDirty(true)
      setShowGrid(result.show)
      setSnapToGridEnabled(result.snap)
      setSnapToObjectsEnabled(result.snapObjects)
    },
    onSplitView: setSplitView,
    onPagePreview: () => setShowPagePreview(true),
    onPropertiesDialog: openProperties,
    onNoteOptions: () => setShowFnOptions(true),
    onRevealFormatting: () => setShowReveal(true),
    onInsertFile: () => {
      if (!editor) return
      void pickAndInsertFile(editor, {
        notes: insertFileNotes(),
        askOptions: (fileName, bookmarks) =>
          new Promise((answer) => setInsertFileRange({ fileName, bookmarks, answer })),
        insertLinked: (source, notes, instr) => insertLinkedFileBody(editor, source, notes, instr),
      }).then((result) => {
        if (result.status === 'password') setStatus(t('appDocPwdTitle'))
        else if (result.status === 'empty') setStatus(t('ribbonInsertFileEmpty'))
        else if (result.status === 'failed')
          setStatus(t('ribbonInsertFileFailed', { error: result.error }))
        else if (result.status === 'inserted' && result.unlinked)
          setStatus(t('ribbonLinksNotLinked'))
        else if (result.status === 'inserted' && result.leftOut > 0)
          setStatus(t('ribbonInsertFileLeftOut', { count: String(result.leftOut) }))
        // as after a section break: the layout follows the sections of the file
        if (result.status === 'inserted' && result.sections && doc?.filePath) {
          pendingSectionSaveRef.current = true
        }
      })
    },
    onAutoText: (mode: 'new' | 'insert') => {
      const active = getActiveSubEditor() ?? editor
      const selection = active?.state.selection
      const picked =
        active && selection
          ? active.state.doc.textBetween(selection.from, selection.to, ' ').trim().slice(0, 24)
          : ''
      if (mode === 'new' && !picked) {
        showToast(t('ribbonAutoTextSelect'), 'error')
        return
      }
      setAutoTextEntries(loadAutoText())
      setAutoTextDialog({ mode, suggestedName: picked })
      // 文档自带的 glossary 条目（模板带出来的）一并列出，排在后面
      const bytes = fileCtxRef.current.doc?.parsed.internal.originalBytes
      if (bytes) {
        void documentAutoText(bytes).then((extra) => {
          if (extra.length === 0) return
          setAutoTextEntries((current) => [
            ...current.filter((e) => e.from !== 'document'),
            ...extra,
          ])
        })
      }
    },
    onHyphenation: (mode: 'none' | 'auto') => {
      setHyphenation({ ...(hyphenation ?? DEFAULT_HYPHENATION), auto: mode === 'auto' })
      setHyphenationDirty(true)
    },
    onHyphenationDialog: () => setShowHyphDialog(true),
    onAsianTypographyDialog: () => setShowAsianDialog(true),
    onAsianLayoutDialog: () => setShowAsianLayout(true),
    onFitTextDialog: () => setShowFitText(true),
    onDateTimeDialog: () => setShowDateTime(true),
    onDropCapDialog: () => setShowDropCap(true),
    onColumnsDialog: () => setShowColumnsDialog(true),
    onSizePositionDialog: () => setShowSizePosition(true),
    onManualHyphenation: () => {
      const active = getActiveSubEditor() ?? editor
      if (!active) return
      const lang = proofingLanguageOf(active) || doc?.parsed.docDefaults?.lang || 'en-US'
      const dict = hyphenationDictFor(lang)
      if (!dict) {
        setStatus(t('ribbonHyphNoPatterns'))
        return
      }
      setManualHyphenation({ editor: active, dict })
    },
    onEncloseDialog: () => {
      const active = getActiveSubEditor() ?? editor
      if (!active) return
      const target = eqLayoutTargetOf(active.state, 'enclose')
      if (target) setEncloseTarget({ editor: active, target })
    },
    onSortDialog: () => {
      const active = getActiveSubEditor() ?? editor
      if (!active) return
      const scope = sortScope(active.state)
      if (typeof scope === 'string') {
        showToast(t(scope === 'mergedCells' ? 'ribbonSortMergedCells' : 'ribbonSortNeedsParagraphs'), 'error')
        return
      }
      setSortDialogScope(scope)
      setShowSort(true)
    },
    onEquationOptions: () => setShowEquationOptions(true),
    onIndexTables: () => setShowIndexTables(true),
    onPhoneticGuide: () => {
      const active = getActiveSubEditor() ?? editor
      if (!active) return
      const target = rubyTargetOf(active.state)
      if (!target) {
        showToast(t('ribbonPgSelect'), 'error')
        return
      }
      setRubyTarget(target)
    },
    onTextEffectsDialog: () => {
      const active = getActiveSubEditor() ?? editor
      setTextEffectsInitial(
        active
          ? textEffectsValue(active.getAttributes('docTextStyle') as Record<string, unknown>)
          : DEFAULT_TEXT_EFFECTS,
      )
      setShowTextEffects(true)
    },
  })

  const closeCommentsPanel = useCallback(() => {
    setShowComments(false)
    cancelNewComment()
  }, [cancelNewComment])

  // Simple Markup overlay callbacks (the overlay is rebuilt per pagination
  // frame; a stable object keeps the DOM listeners on the current editor)
  const marginHandlersRef = useRef<MarginHandlers>({})
  marginHandlersRef.current = {
    onChangeBar: (pos) => {
      setRevisionDisplay('all')
      if (!editor) return
      // the bar sits on the change's own line, so it is already in view: just
      // select it; row / cell bars carry a node position, so snap to the nearest text
      const { doc, tr } = editor.state
      const $pos = doc.resolve(Math.min(pos, doc.content.size))
      editor.view.dispatch(tr.setSelection(TextSelection.near($pos, 1)).setMeta(TRACK_IGNORE, true))
    },
    onCommentBalloon: (id) => {
      setShowComments(true)
      setCommentFocus({ id, nonce: Date.now() })
    },
  }

  const hasDoc = !!doc
  // Undo/redo availability: refreshed on every transaction so the QAT buttons grey out when empty
  const [histState, setHistState] = useState({ canUndo: false, canRedo: false })
  useEffect(() => {
    if (!editor) return
    const refresh = ({ transaction }: { transaction?: { docChanged: boolean } } = {}) => {
      setHistState({ canUndo: editor.can().undo(), canRedo: editor.can().redo() })
      if (transaction?.docChanged) setDocVersion((v) => v + 1)
    }
    refresh()
    editor.on('transaction', refresh)
    return () => {
      editor.off('transaction', refresh)
    }
  }, [editor])
  const quickActions = useMemo(
    () => (
      <>
        <button
          className="qa-btn"
          data-tip={t('appSaveShortcutTip')}
          aria-label={t('appSaveShortcutTip')}
          disabled={!hasDoc || !hasUnsavedChanges}
          onClick={() => void save(false)}
        >
          <IconSave size={16} />
        </button>
        <button
          className="qa-btn"
          data-tip={t('appUndo')}
          aria-label={t('appUndo')}
          disabled={!hasDoc || !histState.canUndo}
          onClick={() => editor?.chain().focus().undo().run()}
        >
          <IconUndo size={16} />
        </button>
        <button
          className="qa-btn"
          data-tip={t('appRedo')}
          aria-label={t('appRedo')}
          disabled={!hasDoc || !histState.canRedo}
          onClick={() => editor?.chain().focus().redo().run()}
        >
          <IconRedo size={16} />
        </button>
        <label className={`autosave-toggle ${autoSave ? 'on' : ''}`} data-tip={t('appAutoSaveTip')}>
          <span className="autosave-knob" />
          <span className="autosave-text">{t('appAutoSave')}</span>
          <input
            type="checkbox"
            checked={autoSave}
            onChange={(e) => {
              setAutoSave(e.target.checked)
              saveSettings({ autoSave: { on: e.target.checked } })
            }}
          />
        </label>
        <span className="qa-sep" aria-hidden="true" />
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hasDoc, hasUnsavedChanges, autoSave, editor, save, lang, histState],
  )

  // ---- Multiple Pages: the grid is a function of zoom × pane width ----
  const [paneW, setPaneW] = useState(0)
  useEffect(() => {
    const el = scrollContainerRef.current
    if (!doc || !el) return
    const ro = new ResizeObserver(() => setPaneW(el.clientWidth))
    ro.observe(el)
    setPaneW(el.clientWidth)
    return () => ro.disconnect()
  }, [doc])
  const mpPaperW = canvasBox ? paperWidthPx(sections, canvasSection) : 0
  const mpSlotW = mpPaperW + markupExtra
  // differing paper widths keep the single column (their sheets are drawn per page)
  const mpUniform = !sections.some((s) => pageLeftPx(s.settings, mpPaperW) > 0.5)
  const mpCols =
    doc && viewMode === 'print' && !readMode && mpUniform && multipageMode
      ? multipageColumns(paneW, mpSlotW, zoom)
      : 1
  const mpWanted = mpCols >= 2
  const [mpFrames, setMpFrames] = useState<PageFrame[]>([])
  const canvasPageH = canvasBox?.height ?? 0
  useEffect(() => {
    if (!mpWanted) {
      setMpFrames((prev) => (prev.length ? [] : prev))
      return
    }
    const wrap = editor?.view.dom.closest<HTMLElement>('.page-wrap')
    if (!wrap) return
    const frames = pageFramesFromGaps(wrap, zoom / 100)
    // the canvas ends where the content ends; the grid shows the last sheet whole
    const last = frames[frames.length - 1]
    if (last && last.bottom - last.top < canvasPageH) last.bottom = last.top + canvasPageH
    setMpFrames(frames)
  }, [doc, editor, mpWanted, zoom, layoutRev, canvasPageH])
  const multipage = mpWanted && mpFrames.length >= 2
  const mpLayout = useMemo(
    () =>
      multipage
        ? // every slot is a full sheet: a mid-paragraph cut leaves its canvas frame a
          // few px short of the paper, and Word's grid is equal-height
          layoutMultipage(
            mpFrames.map((f) => Math.max(canvasPageH, f.bottom - f.top)),
            mpCols,
            mpSlotW,
          )
        : null,
    [multipage, mpFrames, mpCols, mpSlotW, canvasPageH],
  )
  const [mpActive, setMpActive] = useState(0)
  const mpActiveIdx = Math.max(0, Math.min(mpActive, mpFrames.length - 1))
  multipageActiveRef.current = multipage ? mpActiveIdx : null
  mpFramesRef.current = mpFrames

  const [mpSnap, setMpSnap] = useState<CanvasSnapshot | null>(null)
  useEffect(() => {
    if (!multipage) {
      setMpSnap(null)
      return
    }
    const wrap = editor?.view.dom.closest<HTMLElement>('.page-wrap')
    if (!wrap) return
    const raf = requestAnimationFrame(() => setMpSnap(snapshotCanvas(wrap, zoom / 100)))
    return () => cancelAnimationFrame(raf)
  }, [multipage, editor, zoom, layoutRev, mpFrames, mpActiveIdx])

  /** the page under the caret, so the live window follows selection moves and page turns */
  const mpFollowCaret = useCallback(() => {
    if (!editor || multipageActiveRef.current == null) return
    const frames = mpFramesRef.current
    const wrap = editor.view.dom.closest<HTMLElement>('.page-wrap')
    if (!wrap || frames.length === 0) return
    let y: number
    try {
      y = editor.view.coordsAtPos(editor.state.selection.head).top
    } catch {
      return
    }
    const canvasY = (y - wrap.getBoundingClientRect().top) / (zoomLiveRef.current / 100)
    let idx = 0
    for (let i = 1; i < frames.length; i++) if (frames[i].top <= canvasY + 0.5) idx = i
    setMpActive(idx)
  }, [editor])
  useEffect(() => {
    if (!editor || !multipage) return
    const onTr = ({ transaction }: { transaction: Transaction }) => {
      // a typed change settles on its page after the next pagination pass
      if (!transaction.docChanged && transaction.selectionSet) mpFollowCaret()
    }
    editor.on('transaction', onTr)
    return () => {
      editor.off('transaction', onTr)
    }
  }, [editor, multipage, mpFollowCaret])
  useEffect(() => {
    if (multipage) mpFollowCaret()
  }, [multipage, mpFrames, mpFollowCaret])

  /**
   * 「永久替换」的撤销/重做：转换在历史里是一步（FontConversionStep），
   * 步里有这次换过的字体表，所以撤销时要把待写入的转换也撤掉。
   */
  useEffect(() => {
    if (!editor) return
    const onTr = ({ transaction }: { transaction: Transaction }) => {
      const steps = replayedFontConversions(transaction)
      if (steps.length === 0) return
      setFontConversions((prev) => {
        let next = prev
        for (const step of steps)
          next = step.converting
            ? withFontsConverted(next, step.fonts)
            : withFontsReverted(next, step.fonts)
        return next
      })
    }
    editor.on('transaction', onTr)
    return () => {
      editor.off('transaction', onTr)
    }
  }, [editor])

  /** a click on a painted page moves the live editor there and lands the caret under the pointer */
  const mpPickRef = useRef<{ x: number; y: number } | null>(null)
  const onMpPick = useCallback((index: number, x: number, y: number) => {
    mpPickRef.current = { x, y }
    setMpActive(index)
  }, [])
  useLayoutEffect(() => {
    const pick = mpPickRef.current
    if (!pick || !editor) return
    mpPickRef.current = null
    const view = editor.view
    const wrap = view.dom.closest<HTMLElement>('.page-wrap')
    const frames = mpFramesRef.current
    const frame = frames[mpActiveIdx]
    if (!wrap || !frame) return
    const z = zoomLiveRef.current / 100
    const wrapTop = wrap.getBoundingClientRect().top
    const pageOf = (pos: number): number => {
      const y = (view.coordsAtPos(pos).top - wrapTop) / z
      let idx = 0
      for (let i = 1; i < frames.length; i++) if (frames[i].top <= y + 0.5) idx = i
      return idx
    }
    let pos = view.posAtCoords({ left: pick.x, top: pick.y })?.pos ?? null
    if (pos != null && pageOf(pos) !== mpActiveIdx) pos = null
    if (pos == null) {
      // the pointer is on blank paper whose nearest caret slot is another
      // page's: take the picked page's block nearest to the pointer instead
      const canvasY = (pick.y - wrapTop) / z
      let best: { el: HTMLElement; d: number; r: DOMRect } | null = null
      for (const el of Array.from(view.dom.children) as HTMLElement[]) {
        if (el.classList.contains('ProseMirror-widget')) continue
        const r = el.getBoundingClientRect()
        const top = (r.top - wrapTop) / z
        const bottom = (r.bottom - wrapTop) / z
        if (bottom <= frame.top || top >= frame.bottom) continue
        const d = canvasY < top ? top - canvasY : canvasY > bottom ? canvasY - bottom : 0
        if (!best || d < best.d) best = { el, d, r }
      }
      if (best) {
        const x = Math.min(Math.max(pick.x, best.r.left + 1), best.r.right - 1)
        const y = Math.min(Math.max(pick.y, best.r.top + 1), best.r.bottom - 1)
        pos = view.posAtCoords({ left: x, top: y })?.pos ?? null
      }
    }
    if (pos != null) {
      const sel = TextSelection.near(view.state.doc.resolve(pos), 1)
      view.dispatch(view.state.tr.setSelection(sel))
    }
    view.focus()
  }, [mpActiveIdx, editor])

  /** scroller offset of the active slot's top edge (CSS px) */
  const mpActiveSlotTop = useCallback((): number | null => {
    const scroller = scrollContainerRef.current
    const grid = scroller?.querySelector<HTMLElement>('.doc-zoom')
    const slot = mpLayout?.slots[mpActiveIdx]
    if (!scroller || !grid || !slot) return null
    const gridTop =
      grid.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    return gridTop + slot.top * (zoom / 100)
  }, [mpLayout, mpActiveIdx, zoom])
  // a caret-driven page turn may land on a slot outside the viewport (zoom
  // changes keep their own anchoring below)
  const mpSeenActiveRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current
    const seen = mpSeenActiveRef.current
    mpSeenActiveRef.current = multipage ? mpActiveIdx : null
    if (!multipage || !scroller || !mpLayout || seen === mpActiveIdx) return
    const top = mpActiveSlotTop()
    if (top == null) return
    const slot = mpLayout.slots[mpActiveIdx]
    const bottom = top + slot.height * (zoom / 100)
    const viewTop = scroller.scrollTop
    const viewBottom = viewTop + scroller.clientHeight
    if (bottom > viewTop && top < viewBottom) return
    scroller.scrollTop = Math.max(0, top - 26)
    scrollPosRef.current = { left: scroller.scrollLeft, top: scroller.scrollTop }
  }, [multipage, mpActiveIdx, mpLayout, mpActiveSlotTop, zoom])

  const multipagePrevRef = useRef({ on: false, cols: 1 })
  useLayoutEffect(() => {
    const prevZoom = prevZoomRef.current
    prevZoomRef.current = zoom
    const anchor = zoomAnchorRef.current
    zoomAnchorRef.current = null
    const container = scrollContainerRef.current
    const page = container?.querySelector<HTMLElement>('.doc-zoom')
    if (!container || !page) return
    // the Multiple Pages grid re-flows when its column count changes: keep
    // the active page in view instead of a point that no longer exists
    const prevMp = multipagePrevRef.current
    const colsNow = multipage ? mpCols : 1
    multipagePrevRef.current = { on: multipage, cols: colsNow }
    if (multipage !== prevMp.on || colsNow !== prevMp.cols) {
      let top = mpActiveSlotTop()
      if (top == null && editor) {
        // grid collapsed: the caret's page in the single column
        try {
          const c = editor.view.coordsAtPos(editor.state.selection.head)
          top = c.top - container.getBoundingClientRect().top + container.scrollTop - 120
        } catch {
          top = null
        }
      }
      if (top != null) {
        container.scrollTop = Math.max(0, top - 26)
        scrollPosRef.current = { left: container.scrollLeft, top: container.scrollTop }
      }
      return
    }
    if (prevZoom === zoom) return

    const ratio = zoom / prevZoom
    const vx = anchor ? anchor.vx : container.clientWidth / 2
    const vy = anchor ? anchor.vy : container.clientHeight / 2
    const cs = getComputedStyle(container)
    const padLeft = parseFloat(cs.paddingLeft) || 0
    const innerWidth = container.clientWidth - padLeft - (parseFloat(cs.paddingRight) || 0)
    const containerRect = container.getBoundingClientRect()
    const pageRect = page.getBoundingClientRect()
    const pageLeft = pageRect.left - containerRect.left + container.scrollLeft
    const pageTop = pageRect.top - containerRect.top + container.scrollTop
    const prevPageLeft = padLeft + Math.max(0, (innerWidth - pageRect.width / ratio) / 2)
    const prev = scrollPosRef.current

    const docX = Math.max(0, prev.left + vx - prevPageLeft)
    const docY = Math.max(0, prev.top + vy - pageTop)
    container.scrollLeft = pageLeft + docX * ratio - vx
    container.scrollTop = pageTop + docY * ratio - vy
    scrollPosRef.current = { left: container.scrollLeft, top: container.scrollTop }
  }, [zoom, multipage, mpCols, mpActiveSlotTop, editor])

  if (!editor) return null

  // canvas geometry is anchored to the first section (stable across cursor moves);
  // sections with a different content width carry per-block width decorations
  // the shared paper must cover the widest section or its content lays out past
  // the paper edge onto the editor background (a white band down the right side);
  // narrower pages are centered on it (pageLeftPx) and paint their own sheets
  const paperW = canvasBox ? paperWidthPx(sections, canvasSection) : 0
  const pageLeftOf = (set: SectionSettings) => pageLeftPx(set, paperW)
  const mixedPaper =
    viewMode === 'print' && !readMode && sections.some((s) => pageLeftOf(s.settings) > 0.5)
  // the trailing footer strip belongs to the LAST page, which is always in the
  // last section; on differing-width docs the stylesheet centering (50% of the
  // first-section paper) puts it at the wrong x, so pin it to its own section
  const lastSection = sections[sections.length - 1]?.settings ?? section
  const lastBox = lastSection ? sectionPageBox(lastSection) : null
  // pin whenever the shared paper is wider than the footer's own section (a wider
  // middle section widens the paper too) or the strip width differs from the
  // first-section default
  // mirrored documents pin the first/last page's strips to that page's own (parity)
  // margin: inside/outside differ, so the stylesheet's centering would miss the body
  const firstPageMargins = canvasSection
    ? pageMargins(canvasSection, sections[0]?.pageNumberStart ?? 1, mirrorMargins)
    : null
  const lastPageMargins = lastSection
    ? pageMargins(lastSection, lastPageNo?.num ?? 1, mirrorMargins)
    : null
  const edgeFooterStyle =
    lastBox &&
    canvasBox &&
    lastPageMargins &&
    (paperW - lastBox.width > 0.5 ||
      Math.abs(lastBox.contentWidth - canvasBox.contentWidth) > 0.5 ||
      mirrorMargins)
      ? {
          width: `${lastBox.contentWidth}px`,
          left: `${pageLeftOf(lastSection!) + twipsToPx(lastPageMargins.left)}px`,
          transform: 'none',
          bottom: `${lastBox.footerDist}px`,
        }
      : undefined
  // symmetric pin for the leading header (it belongs to the first section): the
  // widened shared paper would otherwise re-center it at the wrong x
  const edgeHeaderStyle =
    canvasBox &&
    canvasSection &&
    firstPageMargins &&
    (paperW - canvasBox.width > 0.5 || mirrorMargins)
      ? {
          width: `${canvasBox.contentWidth}px`,
          left: `${pageLeftOf(canvasSection) + twipsToPx(firstPageMargins.left)}px`,
          transform: 'none',
        }
      : undefined
  const rulerBase = sections[activeSection]?.settings ?? section
  const rulerSwap = mirrorMargins && caretPageNo % 2 === 0
  const rulerSection =
    rulerBase && rulerSwap
      ? { ...rulerBase, marginLeft: rulerBase.marginRight, marginRight: rulerBase.marginLeft }
      : rulerBase
  const vRulerShown = Boolean(doc && showRuler && rulerSection && !multipage)
  const docZoomStyle = {
    zoom: zoom / 100,
    '--page-w': canvasBox ? `${paperW}px` : undefined,
    '--page-h': canvasBox ? `${canvasBox.height}px` : undefined,
    '--section-content-w': canvasBox ? `${canvasBox.contentWidth}px` : undefined,
    '--page-pad': canvasSection
      ? `${canvasTop}px ${twipsToPx(canvasSection.marginRight)}px ${canvasBottom}px ${twipsToPx(canvasSection.marginLeft)}px`
      : undefined,
    '--page-mt': canvasSection ? `${canvasTop}px` : undefined,
    '--page-mb': canvasSection ? `${canvasBottom}px` : undefined,
    '--page-ml': canvasSection ? `${twipsToPx(canvasSection.marginLeft)}px` : undefined,
    '--page-mr': canvasSection ? `${twipsToPx(canvasSection.marginRight)}px` : undefined,
    '--header-dist': canvasBox ? `${canvasBox.headerDist}px` : undefined,
    '--footer-dist': canvasBox ? `${canvasBox.footerDist}px` : undefined,
    '--page-bg': pageColor ? `#${pageColor}` : undefined,
    '--page-cols': colFlow && viewMode === 'print' ? colFlow.cols : undefined,
    // end-of-document footnote area sits on the last page's sheet
    '--last-page-w': mixedPaper && lastBox ? `${lastBox.width}px` : undefined,
    '--last-page-x': mixedPaper && lastSection ? `${pageLeftOf(lastSection)}px` : undefined,
  } as CSSProperties

  // page-dark: dark paper + remapped colors (styles.css @media screen block); a
  // document with its own page color keeps it, Word-style. workspace-dark: the
  // gray canvas band around the dark paper when the chrome itself is light.
  const workspaceClass = [
    'workspace',
    darkPage && !pageColor ? 'page-dark' : '',
    darkPage && !themeDark ? 'workspace-dark' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const docZoomClass = [
    'doc-zoom',
    multipage ? 'multipage' : '',
    showMarks ? 'show-marks' : '',
    `view-${viewMode}`,
    viewMode === 'story' && storyFocus ? 'story-focus-on' : '',
    showGrid ? 'show-grid' : '',
    tableGridlines ? 'show-table-gridlines' : '',
  ]
    .filter(Boolean)
    .join(' ')

  // 文件 ▸ 字体替换：本文档声明了、这台电脑没有的字体（选过替身的也要列）
  const missingFonts = useMemo(
    () => (doc ? checkMissingFonts(collectDocFonts(doc.parsed), fontSubstituteOf) : []),
    // fontSubsEpoch: 换过替身后重新算一次
    [doc, fontSubsEpoch],
  )

  // 选定的写作字体骑在视图自己的字体栈前面：缺字体就往下掉，跟默认栈一样
  const storyFaceStyle = viewMode === 'story' ? storyFaceRule(storyFace) : ''
  const styleAreaTwips = useStyleAreaTwips()
  const styleAreaPx =
    (viewMode === 'draft' || viewMode === 'outline') && !readMode ? twipsToPx(styleAreaTwips) : 0

  return (
    <div
      style={{ '--comments-pane-w': `${commentsPane.width}px`, '--styles-pane-w': `${stylesPane.width}px` } as React.CSSProperties}
      className={`app ${readMode ? 'read-mode' : ''}${viewMode === 'story' ? ' story-chrome' : ''}${revisionDisplay !== 'all' ? ` rev-display-${revisionDisplay}` : ''}${revisionDisplay === 'all' && viewMode === 'print' ? ' rev-balloon' : ''}`}
    >
      <ToastHost />
      {docCss && <style data-doc-css="">{docCss}</style>}
      <style data-math-defaults="">{mathDefaultsCss(mathPr)}</style>
      {doc && drawingGrid && (
        <style data-drawing-grid="">{`.show-grid .doc-page { ${gridlinesCss(drawingGrid)} }`}</style>
      )}
      {tcOptionsStyle && <style data-rev-options="">{tcOptionsStyle}</style>}
      {hyphenation?.auto && (
        <style data-hyphenation="">{`.doc-page { ${hyphenationCss(hyphenation)} }`}</style>
      )}
      {revisionAuthorCss && <style data-rev-authors="">{revisionAuthorCss}</style>}
      {storyFaceStyle && <style data-story-face="">{storyFaceStyle}</style>}
      {liveLineFactor != null && (
        <style data-doc-css="">{`.doc-page { --doc-line-factor:${liveLineFactor} }`}</style>
      )}
      {doc && (gridPitchPt ?? mixedGridPitchPt) != null && (
        // typed w:docGrid: line-height round(up) expressions snap to this pitch
        <style>{`.doc-page { --doc-grid-pitch:${gridPitchPt ?? mixedGridPitchPt}pt }`}</style>
      )}
      {doc && charSpacePt != null && (
        // w:docGrid charSpace: every character advances natural width + this delta
        <style>{`.doc-page { --doc-char-space:${Math.round(charSpacePt * 10000) / 10000}pt }`}</style>
      )}
      {doc && section && (
        // over-wide tables may spill into the margins (Word/LO), capped at the paper edge
        <style>{`.doc-page { --doc-margin-left:${twipsToPx(section.marginLeft)}px; --doc-margin-right:${twipsToPx(section.marginRight)}px; --doc-margin-top:${twipsToPx((canvasSection ?? section).marginTop)}px }`}</style>
      )}
      {/* Theme CSS comes from live state, so a Design ▸ Themes/Fonts/Colors pick shows
          on the page immediately instead of only in the saved file */}
      {doc && (
        <style data-doc-css="">
          {docThemeCss(themeFonts, themeColors, !!docBodyFont(doc.parsed))}
        </style>
      )}
      {colFlow && viewMode === 'print' && (
        // columns (sectPr w:cols): column gap follows the document's w:space; measuring-columns
        // is the single-flow measuring state (columns removed, content-box width = column width,
        // toggled instantaneously for measurement, invisible).
        // .doc-page is border-box, so the measured width must add back the left/right margin padding
        <style>{`.editor-scroll .doc-page { column-count: ${colFlow.cols}; column-gap: ${colFlow.gapPx}px; column-fill: balance; ${colFlow.sep ? 'column-rule: 1px solid var(--border, #d0d0d0);' : ''} }
.editor-scroll .doc-page.measuring-columns { column-count: auto; width: ${colFlow.colWidthPx + twipsToPx(canvasSection?.marginLeft ?? section?.marginLeft ?? 0) + twipsToPx(canvasSection?.marginRight ?? section?.marginRight ?? 0)}px; }`}</style>
      )}
      <Ribbon
      styleSetSource={styleSetSource}
      savedThemes={savedThemes}
        actionsRef={ribbonActionsRef}
        quickActions={quickActions}
        editor={editor}
        formatState={formatState}
        hasDoc={!!doc}
        onFind={() => {
          setShowFind(true)
          setFindFocusInput((n) => n + 1)
        }}
        onReplace={() => {
          setShowFind(true)
          setFindFocusReplace((n) => n + 1)
        }}
        blocks={doc?.parsed.blocks ?? EMPTY_BLOCKS}
        styles={ribbonStyles}
        builtInTableStyles={builtInTableStyles}
        docDefaults={doc?.parsed.docDefaults}
        onStyleDef={upsertStyleDef}
        documentListPresets={documentLists}
        recentListPresets={recentLists}
        section={sections[activeSection]?.settings ?? section}
        tableGridlines={tableGridlines}
        activeSection={sections.length > 1 ? activeSection : null}
        mirrorMargins={mirrorMargins}
        pageColor={pageColor}
        watermark={watermark}
        watermarkStyle={watermarkStyle}
        watermarkPicture={watermarkPicture}
        onApplyWatermark={applyWatermark}
        onPageBorderAll={(props) => {
          const apply = (settings: SectionSettings): SectionSettings => {
            const { pageBorderProps: _drop, ...rest } = settings
            return props
              ? { ...rest, pageBorder: true, pageBorderProps: props }
              : { ...rest, pageBorder: false }
          }
          setSections((prev) => prev.map((s) => ({ ...s, settings: apply(s.settings) })))
          if (section) {
            setSection(apply(section))
            setSectionDirty(true)
          }
          const earlier = sections.slice(0, -1).map((_, i) => i)
          if (earlier.length > 0) setSectionsDirty((d) => [...new Set([...d, ...earlier])])
        }}
        themeFonts={themeFonts}
        themeColors={themeColors}
        inkTool={inkTool}
        inkPen={inkPen}
        inkHighlighter={inkHighlighter}
        inkCount={inkAnnotations.length}
        sources={sources}
        zoteroNoteFields={zoteroNoteFields}
        zoteroLibraryOpen={showZoteroLibrary}
        zoteroAutoRefresh={zoteroAutoRefresh}
        onZoteroQuickCite={() => setShowZoteroQuickCite(true)}
        onToggleZoteroLibrary={() => setShowZoteroLibrary((v) => !v)}
        onToggleZoteroAutoRefresh={toggleZoteroAutoRefresh}
        zoom={Math.round(zoom)}
        darkPage={darkPage}
        tabRequest={ribbonTabRequest}
        header={shownHeader}
        footer={shownFooter}
        hfEditing={hfEditingInfo}
        showMarks={showMarks}
        showRuler={showRuler}
        showNav={showNav}
        showStylesPane={showStylesPane}
        onShowStylesPane={setShowStylesPane}
        showSelectionPane={showSelectionPane}
        onShowSelectionPane={setShowSelectionPane}
        showReviewPane={showReviewPane}
        onToggleReviewPane={() => setShowReviewPane((v) => !v)}
        commentCount={comments.length}
        openCommentCount={comments.filter((c) => !c.parentId && c.done !== true).length}
        resolvedCommentCount={comments.filter((c) => !c.parentId && c.done === true).length}
        commentAtCaret={commentThreadAtCaretImpl(reviewCtxRef.current) !== null}
        canComment={!editor.state.selection.empty || wordRangeAtCaret(editor) !== null}
        trackChanges={trackChanges}
        spellcheck={spellcheckActive}
        revisionDisplay={revisionDisplay}
        revisionCount={revisionCount}
        isProtected={isProtected}
        commentsAllowed={commentsAllowed}
        trackChangesForced={trackChangesForced}
        protectActive={
          isProtected || trackChangesForced || (doc?.encrypted ?? false) || !!writeProtection?.hash
        }
        filePath={doc?.filePath ?? null}
        viewMode={viewMode}
        readMode={readMode}
        showGrid={showGrid}
        onDrawingGridDialog={() => setShowDrawingGridDialog(true)}
        onCellBordersShadingDialog={() => setShowCellBsDialog(true)}
        splitView={splitView}
        {...ribbonActions}
      />

      <div className="app-main">
        <div className="app-content">
          <div className={workspaceClass}>
            {doc && showFind && (
              <FindPanel
                editor={editor}
                onClose={() => {
                  setShowFind(false)
                  // else the next plain ⌘F remount would still see a truthy nonce
                  // and land focus on the replace / go-to field
                  setFindFocusReplace(0)
                  setFindFocusGoTo(0)
                }}
                focusFindNonce={findFocusInput}
                focusReplaceNonce={findFocusReplace}
                focusGoToNonce={findFocusGoTo}
                layout={() => pageLayoutRef.current}
              />
            )}
            {doc && showNav && (
              <NavPane
                editor={editor}
                doc={editor.state.doc}
                zoom={zoom / 100}
                pageInfo={pageInfo}
                onClose={closeNav}
              />
            )}

            {doc && <PasteOptionsChip editor={editor} />}
            <div
              className={vRulerShown ? 'editor-area with-rulers' : 'editor-area'}
              style={
                vRulerShown
                  ? ({ '--vruler-w': `${vrulerBarWidth(zoom / 100)}px` } as CSSProperties)
                  : undefined
              }
            >
              {vRulerShown && rulerSection && (
                <VerticalRuler
                  section={rulerSection}
                  editor={editor}
                  zoom={zoom / 100}
                  onMarginsChange={({ top, bottom }) => {
                    const sec = sections[activeSection]?.settings ?? section
                    if (sec) ribbonActions.onSection({ ...sec, marginTop: top, marginBottom: bottom })
                  }}
                />
              )}
              <main
                className={`editor-scroll${imageDragOver ? ' image-drop-target' : ''}${doc ? '' : ' start-screen-host'}${doc && styleAreaPx > 0 ? ' has-style-area' : ''}`}
                style={
                  doc && styleAreaPx > 0
                    ? ({ '--style-area-w': `${styleAreaPx}px` } as CSSProperties)
                    : undefined
                }
                ref={scrollContainerRef}
                onScroll={(e) => {
                  scrollPosRef.current = {
                    left: e.currentTarget.scrollLeft,
                    top: e.currentTarget.scrollTop,
                  }
                }}
                onDragOver={(e) => {
                  if (!editor?.isEditable || !isImageFileDrag(e.dataTransfer)) return
                  e.preventDefault()
                  if (!imageDragOver) setImageDragOver(true)
                }}
                onDragLeave={(e) => {
                  const next = e.relatedTarget as Node | null
                  if (!next || !e.currentTarget.contains(next)) setImageDragOver(false)
                }}
                onDrop={(e) => {
                  setImageDragOver(false)
                  const files = imageFilesFromDataTransfer(e.dataTransfer)
                  if (files.length === 0) return
                  // a drop the editor's own handler did not take (read-only
                  // islands, the page margin) still must not navigate the window
                  const handledByEditor = e.isDefaultPrevented()
                  e.preventDefault()
                  if (handledByEditor || !editor) return
                  if (editor.view.dom.contains(e.target as Node)) {
                    insertImageFilesAtCoords(editor, files, { left: e.clientX, top: e.clientY })
                  }
                }}
              >
                {doc && viewMode === 'draft' && (
                  <div className="draft-breaks" ref={draftBreaksRef} />
                )}
                {doc && editor && styleAreaPx > 0 && (
                  <StyleArea editor={editor} widthPx={styleAreaPx} styles={ribbonStyles} />
                )}
                {doc ? (
                  <div
                    className={docZoomClass}
                    onClick={onDocClick}
                    onContextMenu={onDocContextMenu}
                    onDoubleClick={onDocDoubleClick}
                    style={
                      multipage && mpLayout
                        ? { ...docZoomStyle, width: mpLayout.width, height: mpLayout.height }
                        : docZoomStyle
                    }
                  >
                    <div
                      className="doc-live"
                      style={
                        multipage && mpLayout
                          ? {
                              left: mpLayout.slots[mpActiveIdx].left,
                              top: mpLayout.slots[mpActiveIdx].top,
                              width: mpLayout.slots[mpActiveIdx].width,
                              height: mpLayout.slots[mpActiveIdx].height,
                            }
                          : undefined
                      }
                    >
                      {showRuler && rulerSection && !multipage && (
                        <Ruler
                          section={rulerSection}
                          editor={editor}
                          onTabStopsChange={(stops) => {
                            if (!editor) return
                            setParaAttrs(editor, { tabStops: stops ? JSON.stringify(stops) : null })
                          }}
                          onIndentsChange={(attrs) => {
                            if (editor) setParaAttrs(editor, { ...attrs })
                          }}
                          onMarginsChange={({ left, right }) => {
                            const sec = sections[activeSection]?.settings ?? section
                            ribbonActions.onSection({
                              ...sec,
                              marginLeft: rulerSwap ? right : left,
                              marginRight: rulerSwap ? left : right,
                            })
                          }}
                        />
                      )}
                      <div
                        className={`${mixedPaper ? 'page-wrap paper-mixed' : 'page-wrap'}${hfEditing ? ' hf-editing' : ''}`}
                        style={
                          multipage
                            ? {
                                marginTop: -mpFrames[mpActiveIdx].top,
                                clipPath: `inset(${mpFrames[mpActiveIdx].top}px 0 calc(100% - ${mpFrames[mpActiveIdx].bottom}px) 0)`,
                              }
                            : undefined
                        }
                      >
                        {watermark && watermarkDirty && (
                          <div className="page-watermark" aria-hidden="true">
                            {watermark}
                          </div>
                        )}
                        {/* Boolean(): a trailing 0 (empty non-floating image list) must not render as a literal "0" text node */}
                        {Boolean(
                          multiHf ||
                          headerAreaView !== 'default' ||
                          hfAreaEditRequest?.kind === 'header' ||
                          hfHasVisibleContent(shownHeader, hfImagesOf('header')),
                        ) && (
                          <HeaderFooterArea
                            kind="header"
                            value={shownHeader ?? { text: '' }}
                            images={hfImagesOf('header')}
                            readOnly={isProtected || readMode}
                            onCommit={(next) => {
                              const target = edgeHfTarget('header', headerAreaView)
                              commitHfAt(0, 'header', target.variant, next, target.owner)
                            }}
                            pageNo={firstPageNoText}
                            pageTotal={pageInfo.total}
                            sectionLabel={hfSectionLabel('header', 0)}
                            editRequest={
                              hfAreaEditRequest?.kind === 'header' ? hfAreaEditRequest.nonce : null
                            }
                            onEditingChange={(editing, handle) => {
                              hfEditorRef.current = editing ? handle : null
                              if (!editing) setHfAreaEditRequest(null)
                              setHfEditing(
                                editing
                                  ? {
                                      kind: 'header',
                                      section: 0,
                                      variant: headerAreaView,
                                      pageIdx: 0,
                                      owner: hfResolveAt(0, 'header', headerAreaView).owner,
                                    }
                                  : null,
                              )
                            }}
                            style={edgeHeaderStyle}
                            boxGeom={
                              canvasSection && canvasBox
                                ? {
                                    ...hfStripGeom(canvasSection),
                                    stripLeft: edgeHeaderStyle
                                      ? twipsToPx(firstPageMargins!.left)
                                      : (paperW - canvasBox.contentWidth) / 2,
                                  }
                                : undefined
                            }
                          />
                        )}
                        <EditorContent editor={editor} />
                        {/* footnotes already shown per page in page gaps aren't repeated at the end (last page's footnotes still live here) */}
                        <PageFootnotes
                          notes={footnotes}
                          skipIds={gapNoteIds}
                          numberOf={(n, i) => noteNo('footnote', n.id, i)}
                          onEdit={(id) => editNote('footnote', id)}
                          onDelete={(id) => deleteNote('footnote', id)}
                        />
                        <PageEndnotes
                          notes={endnotes}
                          top={endnotesAreaTop}
                          numberOf={(n, i) => noteNo('endnote', n.id, i)}
                          onEdit={(id) => editNote('endnote', id)}
                          onDelete={(id) => deleteNote('endnote', id)}
                        />
                        {Boolean(
                          multiHf ||
                          footerAreaView !== 'default' ||
                          hfAreaEditRequest?.kind === 'footer' ||
                          hfHasVisibleContent(shownFooter, hfImagesOf('footer')),
                        ) && (
                          <HeaderFooterArea
                            kind="footer"
                            value={shownFooter ?? { text: '' }}
                            images={hfImagesOf('footer')}
                            readOnly={isProtected || readMode}
                            onCommit={(next) => {
                              const target = edgeHfTarget('footer', footerAreaView)
                              commitHfAt(
                                lastSectionIdx,
                                'footer',
                                target.variant,
                                next,
                                target.owner,
                              )
                            }}
                            pageNo={lastPageNoText}
                            pageTotal={pageInfo.total}
                            linked={hfLinkedAt(lastSectionIdx, 'footer', footerAreaView)}
                            sectionLabel={hfSectionLabel('footer', lastSectionIdx)}
                            editRequest={
                              hfAreaEditRequest?.kind === 'footer' ? hfAreaEditRequest.nonce : null
                            }
                            onEditingChange={(editing, handle) => {
                              hfEditorRef.current = editing ? handle : null
                              if (!editing) setHfAreaEditRequest(null)
                              setHfEditing(
                                editing
                                  ? {
                                      kind: 'footer',
                                      section: lastSectionIdx,
                                      variant: footerAreaView,
                                      pageIdx: lastPageIdx,
                                      owner: hfResolveAt(lastSectionIdx, 'footer', footerAreaView)
                                        .owner,
                                    }
                                  : null,
                              )
                            }}
                            style={edgeFooterStyle}
                            boxGeom={
                              lastSection && lastBox
                                ? {
                                    ...hfStripGeom(lastSection),
                                    stripLeft: edgeFooterStyle
                                      ? twipsToPx(lastPageMargins!.left)
                                      : (paperW - lastBox.contentWidth) / 2,
                                  }
                                : undefined
                            }
                          />
                        )}
                        {(inkAnnotations.length > 0 || inkTool !== 'select') && !readMode && (
                          <InkOverlay
                            tool={isProtected ? 'select' : inkTool}
                            color={inkTool === 'highlighter' ? inkHighlighter.color : inkPen.color}
                            width={inkTool === 'highlighter' ? inkHighlighter.width : inkPen.width}
                            zoom={zoom}
                            annotations={inkAnnotations}
                            onAdd={addInk}
                            onRemove={removeInks}
                          />
                        )}
                      </div>
                    </div>
                    {/* after the live editor in DOM order: first-match lookups of
                        .ProseMirror / .doc-page / .page-wrap must find the editor */}
                    {multipage && mpLayout && (
                      <MultipageGrid
                        frames={mpFrames}
                        layout={mpLayout}
                        active={mpActiveIdx}
                        snap={mpSnap}
                        scroller={scrollContainerRef.current}
                        onPick={onMpPick}
                      />
                    )}
                  </div>
                ) : (
                  <div className="start-screen start-booting">{t('appStartOpening')}</div>
                )}
              </main>
              {doc && splitView && (
                <div className="split-pane">
                  <div className="split-pane-bar">
                    <span>{t('appSplitPaneLabel')}</span>
                    <button
                      className="split-pane-close"
                      data-tip={t('appRemoveSplit')}
                      aria-label={t('appRemoveSplit')}
                      onClick={() => setSplitView(false)}
                    >
                      ×
                    </button>
                  </div>
                  <div className="split-pane-scroll">
                    <div className={docZoomClass.replace(' multipage', '')} style={docZoomStyle}>
                      <div className="page-wrap">
                        <div
                          className="doc-page ProseMirror split-doc"
                          dangerouslySetInnerHTML={{ __html: splitHtml }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
            {readMode && (
              <button className="read-exit" onClick={() => setReadMode(false)}>
                {t('appExitReadMode')}
              </button>
            )}
            {doc && editor && viewMode === 'story' && !readMode && (
              <div className="story-bar" role="toolbar" aria-label={t('ribbonStoryView')}>
                <button
                  type="button"
                  className="story-bar-btn"
                  onClick={() => editor.chain().focus().toggleMark('bold').run()}
                >
                  {t('ribbonMarkerBold')}
                </button>
                <button
                  type="button"
                  className="story-bar-btn"
                  onClick={() => editor.chain().focus().toggleMark('italic').run()}
                >
                  {t('ribbonMarkerItalic')}
                </button>
                <button
                  type="button"
                  className="story-bar-btn"
                  onClick={() => setShowLinkModal(true)}
                >
                  {t('ribbonLink')}
                </button>
                <button
                  type="button"
                  className="story-bar-btn"
                  onClick={() => applyDefinedList(bulletPresetLevels('•'), 'bullets')}
                >
                  {t('storyBarList')}
                </button>
                <StoryFontPicker
                  value={storyFace}
                  open={storyFontOpen}
                  onOpenChange={setStoryFontOpen}
                  onChange={(family) => {
                    setStoryFace(family)
                    saveStoryFace(family)
                  }}
                />
                <span className="story-bar-gap" />
                <button
                  type="button"
                  className={`story-bar-btn${trackChanges ? ' on' : ''}`}
                  aria-pressed={trackChanges}
                  disabled={isProtected || trackChangesForced}
                  onClick={() => setTrackChanges((v) => !v)}
                >
                  {t('ribbonTrackChanges')}
                </button>
                <button
                  type="button"
                  className={`story-bar-btn${storyFocus ? ' on' : ''}`}
                  aria-pressed={storyFocus}
                  onClick={() => setStoryFocus((v) => !v)}
                >
                  {t('storyBarFocus')}
                </button>
                <span className="story-bar-count">{t('appWordCountN', { n: wordCount })}</span>
                <button
                  type="button"
                  className="story-bar-btn"
                  onClick={() => setViewMode(storyReturnView)}
                >
                  {t('storyBarLeave')}
                </button>
              </div>
            )}
            {doc && showComments && (
              <div
                className="pane-resizer"
                role="separator"
                aria-orientation="vertical"
                onPointerDown={commentsPane.onResizeStart}
              />
            )}
            {doc && showComments && (
              <CommentsPanel
                comments={comments}
                docNode={editor.state.doc}
                composing={commentComposing}
                onSubmitNew={submitNewComment}
                onReply={replyToComment}
                onEdit={editComment}
                onResolve={resolveComment}
                onCancelNew={cancelNewComment}
                onDelete={deleteComment}
                onClose={closeCommentsPanel}
                focus={commentFocus}
              />
            )}
            {doc && showReviewPane && !showComments && (
              <div
                className="pane-resizer"
                role="separator"
                aria-orientation="vertical"
                onPointerDown={commentsPane.onResizeStart}
              />
            )}
            {doc && showReviewPane && (
              <ReviewingPane
                editor={editor}
                revisions={allRevisions as unknown as RevisionRange[]}
                onStoryAction={
                  handleStoryRevision as unknown as (
                    mode: 'accept' | 'reject',
                    rev: RevisionRange & { story?: { text: string } },
                  ) => void
                }
                onStoryBulk={handleStoryBulk}
                filter={revisionFilter}
                onFilterChange={setRevisionFilter}
                onStoryLocate={
                  locateStoryRevision as unknown as (
                    rev: RevisionRange & { story?: { kind: string; id: string } },
                  ) => void
                }
                onClose={() => setShowReviewPane(false)}
              />
            )}
            {doc && showStylesPane && (
              <div
                className="pane-resizer"
                role="separator"
                aria-orientation="vertical"
                onPointerDown={stylesPane.onResizeStart}
              />
            )}
            {doc && showStylesPane && (
              <StylesPane
                editor={editor}
                styles={ribbonStyles}
                docDefaults={doc.parsed.docDefaults}
                fs={formatState}
                canEdit={formatState.editable}
                pending={styleUpserts}
                onUpsert={upsertStyleDef}
                onNotice={setStatus}
                docName={doc.fileName}
                docBytes={doc.parsed.internal.originalBytes}
                onClose={() => setShowStylesPane(false)}
              />
            )}
            {doc && showSelectionPane && (
              <SelectionPane editor={editor} onClose={() => setShowSelectionPane(false)} />
            )}
            {doc && showCitationsPane && (
              <CitationsPane
                sources={sources}
                canInsert={!!editor?.isEditable}
                onInsert={(tag) => {
                  const source = sources.find((s) => s.tag === tag)
                  if (!source || !editor) return
                  editor
                    .chain()
                    .focus()
                    .insertContent({ type: 'text', text: citationText(source) } as never)
                    .run()
                }}
                onClose={() => setShowCitationsPane(false)}
              />
            )}
            {doc && showZoteroLibrary && (
              <ZoteroLibraryPane
                onCite={citeZoteroItems}
                onClose={() => setShowZoteroLibrary(false)}
              />
            )}
            {doc && showZoteroQuickCite && (
              <ZoteroQuickCite
                onCite={citeZoteroItems}
                onClose={() => {
                  setShowZoteroQuickCite(false)
                  editorRef.current?.view.focus()
                }}
              />
            )}
            {doc && compareResult && (
              <ComparePanel
                otherName={compareResult.otherName}
                entries={compareResult.entries}
                onClose={() => setCompareResult(null)}
              />
            )}
            {insertFileRange && (
              <InsertFileRangeDialog
                fileName={insertFileRange.fileName}
                bookmarks={insertFileRange.bookmarks}
                onAnswer={(options) => {
                  insertFileRange.answer(options)
                  setInsertFileRange(null)
                }}
              />
            )}
            {doc && showMailMerge && (
              <MailMergeDialog
                editor={editor}
                docName={doc.fileName}
                onInsertField={insertField}
                onMerge={mergeMail}
                onLabelSheet={(layout) => {
                  if (!editor) return
                  if (!createLabelSheet(editor, layout)) return
                  const sec = sections[activeSection]?.settings ?? section ?? null
                  ribbonActions.onSection(layoutSection(layout, sec))
                  setShowMailMerge(false)
                }}
                onClose={() => setShowMailMerge(false)}
              />
            )}
            {doc && showPageNumbers && (
              <PageNumbersDialog
                showOnFirst={!titlePg}
                firstLocked={sections.length > 1}
                onApply={(place, align, showOnFirst) => {
                  const side: 'left' | 'center' | 'right' =
                    align === 'inside' ? 'left' : align === 'outside' ? 'right' : align
                  onHfAction({ type: 'pageNumber', kind: place, align: side })
                  if (showOnFirst === titlePg) toggleTitlePg(!showOnFirst)
                }}
                onFormat={() => {
                  setShowPageNumbers(false)
                  openPgNumModal()
                }}
                onClose={() => setShowPageNumbers(false)}
              />
            )}
          </div>

          <footer className="status-bar">
            <div className="status-left">
              {doc && (
                <>
                  <button
                    className="status-item status-btn status-page"
                    data-tip={t('appGoToTitle')}
                    onClick={() => {
                      setShowFind(true)
                      setFindFocusGoTo((n) => n + 1)
                    }}
                  >
                    {t('appPageOf', { current: pageInfo.current, total: pageInfo.total })}
                  </button>
                  <button
                    className="status-item status-btn status-wordcount"
                    data-tip={t('appWordCountTitle')}
                    onClick={openStats}
                  >
                    {selectionWordCount > 0
                      ? t('appWordCountSelection', {
                          selected: selectionWordCount,
                          total: wordCount,
                        })
                      : t('appWordCountN', { n: wordCount })}
                  </button>
                  <button
                    className={`status-item status-btn status-track${trackChanges ? ' on' : ''}`}
                    data-tip={t('ribbonTrackChangesTip')}
                    aria-pressed={trackChanges}
                    disabled={isProtected || trackChangesForced}
                    onClick={() => setTrackChanges((v) => !v)}
                  >
                    {t(trackChanges ? 'appTrackChangesOn' : 'appTrackChangesOff')}
                  </button>
                </>
              )}
              {!doc && t('appReady')}
              {status && <span className="status-msg"> — {status}</span>}
            </div>
            <div className="status-right">
              {doc && (
                <div className="status-views" role="group">
                  <button
                    className={`status-view-btn${viewMode === 'draft' ? ' on' : ''}`}
                    data-tip={t('ribbonDraft')}
                    aria-label={t('ribbonDraft')}
                    onClick={() => {
                      setViewMode(viewMode === 'draft' ? 'print' : 'draft')
                      setReadMode(false)
                    }}
                  >
                    <IconDraftView size={14} />
                  </button>
                  <button
                    className={`status-view-btn${viewMode === 'print' && !readMode ? ' on' : ''}`}
                    data-tip={t('ribbonPrintLayout')}
                    aria-label={t('ribbonPrintLayout')}
                    onClick={() => {
                      setViewMode('print')
                      setReadMode(false)
                    }}
                  >
                    <IconPrintLayout size={14} />
                  </button>
                  <button
                    className={`status-view-btn${viewMode === 'web' ? ' on' : ''}`}
                    data-tip={t('ribbonWebLayout')}
                    aria-label={t('ribbonWebLayout')}
                    onClick={() => setViewMode('web')}
                  >
                    <IconWebLayout size={14} />
                  </button>
                  <button
                    className={`status-view-btn${viewMode === 'outline' ? ' on' : ''}`}
                    data-tip={t('ribbonOutlineView')}
                    aria-label={t('ribbonOutlineView')}
                    onClick={() => setViewMode('outline')}
                  >
                    <IconOutlineView size={14} />
                  </button>
                  <button
                    className={`status-view-btn${readMode ? ' on' : ''}`}
                    data-tip={t('ribbonReadMode')}
                    aria-label={t('ribbonReadMode')}
                    onClick={() => setReadMode((v) => !v)}
                  >
                    <IconReadMode size={14} />
                  </button>
                </div>
              )}
              <button className="zoom-btn" onClick={() => setZoom((z) => stepDocsZoom(z, -1))}>
                −
              </button>
              <input
                className="zoom-slider"
                type="range"
                min={DOCS_ZOOM_MIN}
                max={DOCS_ZOOM_MAX}
                step={10}
                value={Math.round(zoom)}
                onChange={(e) => setZoom(Number(e.target.value))}
              />
              <button className="zoom-btn" onClick={() => setZoom((z) => stepDocsZoom(z, 1))}>
                +
              </button>
              <button
                className="zoom-value"
                data-tip={t('ribbonZoomDialog')}
                disabled={!doc}
                onClick={() => setShowZoomDialog(true)}
              >
                {Math.round(zoom)}%
              </button>
            </div>
          </footer>
        </div>
      </div>

      {showShortcuts && (
        <ShortcutsDialog
          onClose={() => setShowShortcuts(false)}
          documentName={doc?.fileName ?? null}
          docKeys={docKeys}
          documentEditable={
            !!doc && documentKeysEditable(doc.parsed.keyCustomizations)
          }
          onDocKeysChange={(next) => {
            setDocKeys(next)
            setDocKeysDirty(true)
            dirtyRef.current = true
          }}
        />
      )}
      {showLinkModal && <LinkInsertModal editor={editor} onClose={() => setShowLinkModal(false)} />}
      {fieldEdit && (
        <FieldDialog
          instr={fieldEdit.instr}
          onClose={() => setFieldEdit(null)}
          onSubmit={(instr) => {
            if (!editor || !setFieldInstr(editor, fieldEdit, instr, fieldValue(instr))) return
            const tr = editor.state.tr
            refreshTableFormulas(tr)
            if (tr.docChanged) editor.view.dispatch(tr.setMeta('appendedTransaction', tr))
          }}
        />
      )}
      {showTableModal && (
        <TableInsertModal
          editor={editor}
          onClose={() => setShowTableModal(false)}
          onInserted={() => setRibbonTabRequest({ tab: 'tableDesign', nonce: Date.now() })}
        />
      )}
      {showZoomDialog && (
        <ZoomDialog
          zoom={zoom}
          fitValue={fitZoomFor}
          onApply={(target) => (typeof target === 'number' ? setZoom(target) : zoomFit(target))}
          onClose={() => setShowZoomDialog(false)}
        />
      )}
      {showEquationModal && editor && (
        <EquationModal editor={editor} onClose={() => setShowEquationModal(false)} />
      )}
      {eqEditTarget && editor && (
        <EquationModal
          editor={editor}
          editTarget={eqEditTarget}
          onClose={() => setEqEditTarget(null)}
        />
      )}

      {doc && ctxMenu && (
        <EditorContextMenu
          editor={editor}
          menu={ctxMenu}
          onClose={() => setCtxMenu(null)}
          onFontDialog={() => setShowFontDialog(true)}
          onParagraphDialog={() => setShowParaDialog(true)}
          onLink={() => setShowLinkModal(true)}
          onNewComment={startNewComment}
          onRedact={startRedaction}
          onUnredact={clearRedaction}
          onViewImage={setViewImage}
          onSaveImageAs={saveImageAs}
          onRestartNumbering={restartNumbering}
          onContinueNumbering={continueNumbering}
          onSetNumberingValue={() => setListDialog('value')}
          onAdjustListIndents={() => setListDialog('indents')}
          onChangeListLevel={changeListLevel}
          onUpdateFields={updateFields}
          onEditField={setFieldEdit}
          onOpenLink={(href) => openLink(href, ctxMenu.link?.tocTitle)}
          onRespell={() => requestAnimationFrame(() => setRespellNonce((n) => n + 1))}
          onTableDialog={ribbonActions.onTableDialog}
          sectionContentWidthPx={tableSectionWidthPx}
        />
      )}
      {viewImage && (
        <ImageViewer
          src={viewImage}
          lang={lang}
          labels={{
            zoomIn: t('ribbonZoomIn'),
            zoomOut: t('ribbonZoomOut'),
            actualSize: t('appImgActualSize'),
            fitToWindow: t('appImgFitWindow'),
            save: t('appSaveImageAs'),
            close: t('appCloseEsc'),
          }}
          onClose={() => setViewImage(null)}
          onSave={() => saveImageAs(viewImage)}
        />
      )}
      {doc && showFontDialog && (
        <FontDialog editor={editor} onClose={() => setShowFontDialog(false)} />
      )}
      {doc && showParaDialog && (
        <ParagraphDialog
          editor={editor}
          styles={ribbonStyles}
          pageWidth={section?.pageWidth}
          onDefaultTabStop={setDefaultTabStopEdit}
          onClose={() => setShowParaDialog(false)}
        />
      )}
      {doc && editor && showBsDialog && (
        <BordersShadingDialog
          initial={bordersShadingFromAttrs(activeParaAttrs(getActiveSubEditor() ?? editor))}
          onApply={(value: BordersShadingValue) =>
            setParaAttrs(getActiveSubEditor() ?? editor, bordersShadingAttrs(value))
          }
          onHorizontalLine={() => {
            const active = getActiveSubEditor() ?? editor
            if (active?.isEditable) insertHorizontalLine(active)
          }}
          onClose={() => setShowBsDialog(false)}
        />
      )}
      {doc && editor && showAsianLayout && (
        <AsianLayoutDialog editor={getActiveSubEditor() ?? editor} onClose={() => setShowAsianLayout(false)} />
      )}
      {doc && editor && showFitText && (
        <FitTextDialog
          width={fitTextOf(getActiveSubEditor() ?? editor)}
          onApply={(twips) => {
            const active = getActiveSubEditor() ?? editor
            if (active) setFitText(active, twips)
          }}
          onClose={() => setShowFitText(false)}
        />
      )}
      {manualHyphenation && (
        <ManualHyphenationDialog
          editor={manualHyphenation.editor}
          dict={manualHyphenation.dict}
          caps={hyphenation?.caps ?? true}
          onClose={() => setManualHyphenation(null)}
        />
      )}
      {editor && showSizePosition && (() => {
        const active = getActiveSubEditor() ?? editor
        const picture = selectedPictureGeometry(active)
        if (picture) {
          return (
            <SizePositionDialog
              current={picture}
              onApply={(next) => applyPictureGeometry(active, next)}
              onClose={() => setShowSizePosition(false)}
            />
          )
        }
        const shape = selectedShapeSize(active)
        const sec = sections[activeSection]?.settings ?? section
        if (!shape) return null
        return (
          <ShapeSizeDialog
            current={shape}
            section={sec}
            title={t('appSizeAndPosition').replace(/(?:\u2026|\.{3})$/, '')}
            onApply={(next) => applyShapeSize(active, next, sec)}
            onClose={() => setShowSizePosition(false)}
          />
        )
      })()}
      {encloseTarget && (
        <EncloseCharactersDialog
          text={encloseTarget.target.existing?.b ?? encloseTarget.target.text}
          enclosure={encloseTarget.target.existing?.a ?? null}
          style={encloseTarget.target.existing?.style ?? null}
          onApply={(layout) =>
            applyEqLayout(
              encloseTarget.editor,
              encloseTarget.target,
              layout && { kind: 'enclose', ...layout },
            )
          }
          onClose={() => setEncloseTarget(null)}
        />
      )}
      {doc && editor && showColumnsDialog && (() => {
        const base = sections[activeSection]?.settings ?? section ?? DEFAULT_SECTION
        return (
          <ColumnsDialog
            key={activeSection}
            section={base}
            multiSection={sections.length > 1}
            canApplyForward={false}
            onApply={(value) => {
              const payload = value as ColumnsPayload
              if (payload.scope === 'whole') {
                setSections((prev) =>
                  prev.map((s) => ({ ...s, settings: withColumns(s.settings, payload, base) })),
                )
                if (section) {
                  setSection(withColumns(section, payload, base))
                  setSectionDirty(true)
                }
              } else {
                const idx =
                  sections.length > 0 ? Math.min(activeSection, sections.length - 1) : -1
                if (idx < 0) return
                setSections((prev) =>
                  prev.map((s, i) =>
                    i === idx ? { ...s, settings: withColumns(s.settings, payload, base) } : s,
                  ),
                )
                if (idx === sections.length - 1) {
                  if (section) setSection(withColumns(section, payload, base))
                  setSectionDirty(true)
                } else {
                  setSectionsDirty((d) => (d.includes(idx) ? d : [...d, idx]))
                }
              }
              setStatus(t('appSectionSettingsApplied', { n: activeSection + 1 }))
            }}
            onClose={() => setShowColumnsDialog(false)}
          />
        )
      })()}
      {doc && editor && showDropCap && (() => {
        const active = getActiveSubEditor() ?? editor
        const attr = active.getAttributes('docParagraph').dropCap
        const info = dropCapFontOf(active.state)
        const formatState = active.getAttributes('docTextStyle')
        const shown = info.eastAsian ? formatState.eastAsiaFont : formatState.font
        return (
          <DropCapDialog
            current={dropCapValueOf(attr)}
            font={info.font || String(shown ?? '') || ''}
            onApply={(value, font) => {
              const next =
                value.position === 'none'
                  ? null
                  : JSON.stringify({
                      type: value.position,
                      lines: value.lines,
                      ...(value.gap > 0 ? { hSpace: value.gap } : {}),
                    })
              setParaAttrs(active, { dropCap: next })
              if (font) setDropCapFont(active, font)
            }}
            onClose={() => setShowDropCap(false)}
          />
        )
      })()}
      {doc && editor && showDateTime && (
        <DateTimeDialog
          language={proofingLanguageOf(getActiveSubEditor() ?? editor)}
          onInsert={({ picture, asField, lang, fullWidth }) => {
            const active = getActiveSubEditor() ?? editor
            if (!active) return
            if (!asField) {
              const text = formatDatePicture(new Date(), picture, lang)
              active
                .chain()
                .focus()
                .insertContent({ type: 'text', text: fullWidth ? toFullWidth(text) : text })
                .run()
              return
            }
            const instr = `DATE \\@ "${picture}"${fullWidth ? ' \\* DBCHAR' : ''}`
            const value = fieldValue(instr) || ' '
            const langAttrs = lang
              ? { lang: JSON.stringify({ [languageSlot(lang)]: lang }) }
              : null
            active
              .chain()
              .focus()
              .insertContent({
                type: 'text',
                text: value,
                marks: [
                  { type: 'instrField', attrs: { instr } },
                  ...(langAttrs ? [{ type: 'docTextStyle', attrs: langAttrs }] : []),
                ],
              } as never)
              .unsetMark('instrField')
              .unsetMark('docTextStyle')
              .run()
          }}
          onClose={() => setShowDateTime(false)}
        />
      )}
      {doc && showAsianDialog && (
        <AsianTypographyDialog
          initial={asianTypography ?? DEFAULT_ASIAN_TYPOGRAPHY}
          onApply={(value) => {
            setAsianTypography(value)
            setAsianTypographyDirty(true)
          }}
          onClose={() => setShowAsianDialog(false)}
        />
      )}
      {doc && showHyphDialog && (
        <HyphenationDialog
          initial={hyphenation}
          onApply={(value: Hyphenation) => {
            setHyphenation(value)
            setHyphenationDirty(true)
          }}
          onClose={() => setShowHyphDialog(false)}
        />
      )}
      {doc && autoTextDialog && (
        <AutoTextDialog
          mode={autoTextDialog.mode}
          suggestedName={autoTextDialog.suggestedName}
          entries={autoTextEntries}
          onSave={(name) => {
            const active = getActiveSubEditor() ?? editor
            if (!active) return
            const entry = entryFromSelection(active, name)
            if (!entry) return
            const next = withEntry(autoTextEntries, entry)
            setAutoTextEntries(next)
            saveAutoText(next)
          }}
          onInsert={(entry) => {
            const active = getActiveSubEditor() ?? editor
            if (!active) return
            if (entry.from === 'document') {
              const bytes = fileCtxRef.current.doc?.parsed.internal.originalBytes
              if (bytes) void insertDocumentAutoText(active, bytes, entry.name)
              return
            }
            insertAutoText(active, entry)
          }}
          onDelete={(name) => {
            const next = withoutEntry(autoTextEntries, name)
            setAutoTextEntries(next)
            saveAutoText(next)
          }}
          onClose={() => setAutoTextDialog(null)}
        />
      )}
      {showFontSub && (
        <FontSubstitutionDialog
          fonts={missingFonts}
          onSubstitute={async (name, substitute) => {
            const ok = await setFontSubstitute(name, substitute)
            if (ok) setFontSubsEpoch((n) => n + 1)
            return ok
          }}
          onConvert={(fonts) => {
            const active = getActiveSubEditor() ?? editor
            // run 的改动由编辑器做；状态由下面的 transaction 监听器从历史步骤里取（撤销也一样）
            if (active) convertFontsInEditor(active, fonts)
            setFontSubsEpoch((n) => n + 1)
          }}
          onClose={() => setShowFontSub(false)}
        />
      )}
      {languageTarget && (
        <LanguageDialog
          current={proofingLanguageOf(languageTarget)}
          noProof={noProofOf(languageTarget)}
          onApply={(tag, skip) => setProofingLanguage(languageTarget, tag, skip)}
          onClose={() => setLanguageTarget(null)}
        />
      )}
      {doc && showReveal && (
        <RevealFormattingDialog
          format={formatState}
          styleName={revealedStyleName(formatState.paraStyleId, ribbonStyles)}
          onClose={() => setShowReveal(false)}
        />
      )}
      {doc && editor && showSort && (
        <SortDialog
          scope={sortDialogScope}
          onSort={(options: SortOptions) => {
            const active = getActiveSubEditor() ?? editor
            if (!active) return
            const refusal = sortSelection(active, options)
            if (refusal) {
              showToast(
                t(refusal === 'mergedCells' ? 'ribbonSortMergedCells' : 'ribbonSortNeedsParagraphs'),
                'error',
              )
            }
          }}
          onClose={() => setShowSort(false)}
        />
      )}
      {doc && editor && showTextEffects && (
        <TextEffectsDialog
          initial={textEffectsInitial}
          onApply={(value: TextEffectsValue) => {
            const active = getActiveSubEditor() ?? editor
            active?.chain().focus().setMark('docTextStyle', textEffectsAttrs(value)).run()
          }}
          onClose={() => setShowTextEffects(false)}
        />
      )}
      {doc && editor && showIndexTables && (
        <IndexTablesDialog
          captionLabels={captionLabels(editor, doc.parsed.blocks)}
          existing={indexTablesAtSelection(editor, doc.parsed.blocks)}
          styles={ribbonStyles}
          pendingStyles={styleUpserts}
          onUpsertStyle={upsertStyleDef}
          onApply={(kind, spec, formatStyles) => {
            formatStyles.forEach((up) => upsertStyleDef(up))
            if (kind === 'toc') insertToc(editor, doc.parsed.blocks, headingPages, spec)
            else if (kind === 'figures')
              insertTableOfFigures(editor, doc.parsed.blocks, positionsToPages, undefined, spec)
            else if (kind === 'index') insertIndex(editor, doc.parsed.blocks, positionsToPages, spec)
            else
              insertTableOfAuthorities(
                editor,
                doc.parsed.blocks,
                positionsToPages,
                (category) => t(CITATION_CATEGORY_LABELS[category] ?? 'ribbonToaOther'),
                undefined,
                spec,
              )
          }}
          onAutoMark={() => {
            void pickAndAutoMark(editor).then((result) => {
              if (result.status === 'marked')
                setStatus(
                  result.count > 0
                    ? t('ribbonItAutoMarked', { count: String(result.count) })
                    : t('ribbonItAutoMarkNone'),
                )
              else if (result.status === 'failed')
                setStatus(t('ribbonItAutoMarkFailed', { error: result.error }))
            })
          }}
          onMarkCitation={() => {
            const { from, to, empty } = editor.state.selection
            setCitationTarget({
              text: empty ? '' : editor.state.doc.textBetween(from, to, ' ').trim(),
              at: to,
            })
          }}
          onMarkEntry={() => {
            const { from, to, empty } = editor.state.selection
            setIndexEntryTarget({
              text: empty ? '' : editor.state.doc.textBetween(from, to, ' ').trim(),
              at: to,
            })
          }}
          onClose={() => setShowIndexTables(false)}
        />
      )}
      {citationTarget && (
        <MarkCitationDialog
          selected={citationTarget.text}
          onMark={(citation, all) => {
            const at = citationTarget.at
            setCitationTarget(null)
            markCitation(editor, at, citation, all ? occurrenceEnds(editor, citation.short ?? '') : [])
          }}
          onClose={() => setCitationTarget(null)}
        />
      )}
      {indexEntryTarget && (
        <MarkIndexEntryDialog
          selected={indexEntryTarget.text}
          bookmarks={[]}
          onMark={(entry, all) => {
            const at = indexEntryTarget.at
            const term = indexEntryTerm(entry)
            setIndexEntryTarget(null)
            markIndexEntries(
              editor,
              all ? occurrenceEnds(editor, term) : [at],
              term,
              indexEntrySwitches(entry),
            )
          }}
          onClose={() => setIndexEntryTarget(null)}
        />
      )}
      {doc && showEquationOptions && (
        <EquationOptionsDialog
          current={mathPr}
          onApply={(next) => setMathPrEdit(next)}
          onClose={() => setShowEquationOptions(false)}
        />
      )}
      {doc && editor && rubyTarget && (
        <PhoneticGuideDialog
          base={rubyTarget.base}
          rt={rubyTarget.rt}
          align={rubyTarget.align}
          reading={rubyTarget.reading}
          onApply={(edit) => {
            const active = getActiveSubEditor() ?? editor
            if (active)
              applyRuby(
                active,
                rubyTarget,
                edit,
                String(doc.parsed.docDefaults?.eastAsiaLang ?? 'zh-CN'),
              )
          }}
          onClose={() => setRubyTarget(null)}
        />
      )}
      {doc && editor && showFnOptions && (
        <FootnoteOptionsDialog
          initial={
            noteProps ?? {
              footnote: defaultNoteProps('footnote'),
              endnote: defaultNoteProps('endnote'),
            }
          }
          counts={{ footnote: footnotes.length, endnote: endnotes.length }}
          multiSection={sections.length > 1}
          onConvert={(mode: NoteConversion) => {
            convertNotesInDoc(mode)
            setShowFnOptions(false)
          }}
          onApply={(value: NotePropsValues, scope: 'document' | 'section') => {
            const base = noteProps ?? {
              footnote: defaultNoteProps('footnote'),
              endnote: defaultNoteProps('endnote'),
            }
            if (scope === 'section') {
              const idx = sections.length > 0 ? Math.min(activeSection, sections.length - 1) : -1
              if (idx < 0) return
              const delta = notePropsDelta(base, value)
              const merge = (settings: SectionSettings): SectionSettings => {
                const foot = sectionNotePropsOf(delta.footnote)
                const end = sectionNotePropsOf(delta.endnote)
                return {
                  ...settings,
                  ...(Object.keys(foot).length > 0
                    ? { footnotePr: { ...settings.footnotePr, ...foot } }
                    : {}),
                  ...(Object.keys(end).length > 0
                    ? { endnotePr: { ...settings.endnotePr, ...end } }
                    : {}),
                }
              }
              setSections((prev) =>
                prev.map((s, i) => (i === idx ? { ...s, settings: merge(s.settings) } : s)),
              )
              if (idx === sections.length - 1) {
                if (section) setSection(merge(section))
                setSectionDirty(true)
              } else {
                setSectionsDirty((d) => (d.includes(idx) ? d : [...d, idx]))
              }
              const active = getActiveSubEditor() ?? editor
              if (active) {
                const merged = mergeSectionNoteProps(base, delta)
                applyNotePropsToEditor(active, {
                  footnote: notePropsOf(merged.footnote, 'footnote'),
                  endnote: notePropsOf(merged.endnote, 'endnote'),
                })
              }
              setStatus(t('appSectionSettingsApplied', { n: idx + 1 }))
              return
            }
            setNoteProps(value)
            setNotePropsDirty(true)
            const active = getActiveSubEditor() ?? editor
            if (active) {
              applyNotePropsToEditor(active, {
                footnote: notePropsOf(value.footnote, 'footnote'),
                endnote: notePropsOf(value.endnote, 'endnote'),
              })
            }
          }}
          onClose={() => setShowFnOptions(false)}
        />
      )}
      {compareDialog && doc && (
        <CompareDocumentsDialog
          mode={compareDialog}
          currentName={doc.fileName}
          userName={authorName()}
          canWrite={false}
          onPick={pickCompareFile}
          hasTracked={(side) => compareSideTracked(reviewCtxRef.current, side)}
          onRun={(request) => void runCompare(reviewCtxRef.current, request)}
          onClose={() => setCompareDialog(null)}
        />
      )}
      {doc && editor && showCellBsDialog && (
        <CellBordersShadingDialog
          initial={DEFAULT_CELL_BORDERS}
          onApply={(value: CellBordersShadingValue) =>
            applyCellBordersShading(getActiveSubEditor() ?? editor, value)
          }
          onClose={() => setShowCellBsDialog(false)}
        />
      )}
      {doc && showProperties && (
        <PropertiesDialog
          fileName={doc.fileName}
          properties={doc.parsed.properties}
          pending={propertyChanges}
          stats={propertyStats ?? EMPTY_STATS}
          created={doc.parsed.properties.core.created}
          modified={doc.parsed.properties.core.modified}
          lastModifiedBy={doc.parsed.properties.core.lastModifiedBy}
          revision={doc.parsed.properties.core.revision}
          onApply={(changes) =>
            setPropertyChanges((pending: PropertyChanges | null) =>
              mergePropertyChanges(pending, changes),
            )
          }
          onClose={() => setShowProperties(false)}
        />
      )}
      {doc && redactTarget && (
        <RedactDialog
          seed={redactTarget.seed}
          onCancel={() => setRedactTarget(null)}
          onSubmit={(label) => {
            // re-assert the captured range: the command marks the selection,
            // and the reader may have clicked somewhere while deciding
            if (editor)
              editor
                .chain()
                .setTextSelection({ from: redactTarget.from, to: redactTarget.to })
                .setRedaction(label)
                .run()
            setRedactTarget(null)
          }}
        />
      )}
      {doc && tableDialog === 'properties' && (
        <TablePropertiesDialog
          editor={editor}
          sectionContentWidthPx={tableSectionWidthPx}
          onClose={() => setTableDialog(null)}
        />
      )}
      {doc && tableDialog === 'splitCells' && (
        <SplitCellsDialog editor={editor} onClose={() => setTableDialog(null)} />
      )}
      {doc && tableDialog === 'insertCells' && (
        <InsertCellsDialog
          editor={editor}
          sectionContentWidthPx={tableSectionWidthPx}
          onClose={() => setTableDialog(null)}
        />
      )}
      {doc && tableDialog === 'deleteCells' && (
        <DeleteCellsDialog editor={editor} onClose={() => setTableDialog(null)} />
      )}
      {doc && tableDialog === 'cellMargins' && (
        <CellMarginsDialog
          editor={editor}
          sectionContentWidthPx={tableSectionWidthPx}
          onClose={() => setTableDialog(null)}
        />
      )}
      {doc && tableDialog === 'formula' && (
        <FormulaDialog editor={editor} onClose={() => setTableDialog(null)} />
      )}
      {doc && listDialog === 'bullet' && (
        <DefineBulletDialog
          ilvl={listCard === null ? (listTarget?.ilvl ?? 0) : 0}
          initial={listCard === null ? undefined : listLibrary('bullets')[listCard]?.[0]}
          onApply={(levels, picture) => {
            if (picture) {
              const id = addPictureBullet(numberingCtxRef.current, picture)
              const at = listCard === null ? (listTarget?.ilvl ?? 0) : 0
              levels = levels.map((l, i) => (i === at ? { ...l, picBulletId: id } : l))
            } else if (listCard !== null) customizeLibraryCard('bullets', listCard, levels)
            applyDefinedList(levels, 'bullets')
          }}
          onClose={() => setListDialog(null)}
        />
      )}
      {doc && listDialog === 'number' && (
        <DefineNumberFormatDialog
          ilvl={listCard === null ? (listTarget?.ilvl ?? 0) : 0}
          initial={listCard === null ? undefined : listLibrary('numbers')[listCard]?.[0]}
          onApply={(levels) => {
            if (listCard !== null) customizeLibraryCard('numbers', listCard, levels)
            applyDefinedList(levels, 'numbers')
          }}
          onClose={() => setListDialog(null)}
        />
      )}
      {doc && listDialog === 'multi' && (
        <DefineMultilevelDialog
          styles={[...doc.parsed.styles.values()]}
          initial={listCard === null ? undefined : listLibrary('multi')[listCard]}
          onApply={(levels) => {
            if (listCard !== null) customizeLibraryCard('multi', listCard, levels)
            applyDefinedList(levels, 'multi')
          }}
          onClose={() => setListDialog(null)}
        />
      )}
      {doc && listDialog === 'style' && (
        <DefineMultilevelDialog
          styles={[]}
          takenStyleNames={[
            ...listStyles.map((s) => s.name.toLowerCase()),
            ...[...doc.parsed.styles.values()].map((s) => s.name.toLowerCase()),
          ]}
          onApply={(levels, name) => {
            const styleId = addListStyleImpl(numberingCtxRef.current, name, levels, listStyles)
            if (!styleId) return
            setListDialog(null)
            setAddedListStyle(styleId)
            setShowBulletsNumbering(true)
          }}
          onClose={() => setListDialog(null)}
        />
      )}
      {doc &&
        listDialog === 'styleModify' &&
        (() => {
          const style = listStyles.find((s) => s.styleId === modifiedListStyle)
          if (!style) return null
          const own = style.name.toLowerCase()
          return (
            <DefineMultilevelDialog
              key={style.styleId}
              styles={[]}
              initial={style.levels}
              modify={{
                name: style.labelKey ? t(style.labelKey) : (style.label ?? style.name),
                builtIn: !style.custom,
              }}
              takenStyleNames={[
                ...listStyles.map((s) => s.name.toLowerCase()),
                ...[...doc.parsed.styles.values()].map((s) => s.name.toLowerCase()),
              ].filter((name) => name !== own)}
              onApply={(levels, name) => {
                if (!modifyListStyleImpl(numberingCtxRef.current, style, name, levels)) return
                setListDialog(null)
                setAddedListStyle(style.styleId)
                setShowBulletsNumbering(true)
              }}
              onClose={() => setListDialog(null)}
            />
          )
        })()}
      {doc && listDialog === 'value' && listTarget && (
        <SetNumberingValueDialog
          numFmt={listTarget.level?.numFmt ?? 'decimal'}
          lvlText={listTarget.level?.lvlText ?? '%1.'}
          currentValue={currentListValue(editor, listTarget.numId, listTarget.ilvl)}
          canContinue={hasPreviousList(editor, listTarget.numId)}
          onApply={(mode, value) => {
            setNumberingValueImpl(numberingCtxRef.current, { mode, value })
            setListDialog(null)
            editor?.commands.focus()
          }}
          onClose={() => setListDialog(null)}
        />
      )}
      {doc && listDialog === 'indents' && listTarget && (
        <AdjustListIndentsDialog
          level={
            listTarget.level
              ? customLevelFromNumberingLevel(listTarget.level)
              : { numFmt: 'decimal', lvlText: '%1.', indentLeft: 720, hanging: 360 }
          }
          onApply={(patch) => {
            editListLevelImpl(numberingCtxRef.current, patch)
            setListDialog(null)
            editor?.commands.focus()
          }}
          onClose={() => setListDialog(null)}
        />
      )}

      {showBulletsNumbering && (
        <BulletsNumberingDialog
          onApply={({ kind, levels }) => {
            if (levels) applyDefinedList(levels, kind)
            else if (editor?.isActive('docListItem')) editor.chain().focus().setNode('docParagraph').run()
          }}
          onCustomize={(kind, card) => {
            setListCard(card ?? null)
            setShowBulletsNumbering(false)
            setListDialog(kind)
          }}
          listStyles={listStyles}
          listStylesInUse={listStylesInUse(editor, doc?.parsed.numbering)}
          initialStyleId={addedListStyle}
          onAddListStyle={() => {
            setShowBulletsNumbering(false)
            setListDialog('style')
          }}
          onModifyListStyle={(styleId) => {
            setShowBulletsNumbering(false)
            setModifiedListStyle(styleId)
            setListDialog('styleModify')
          }}
          onDeleteListStyle={(styleId) => {
            const style = listStyles.find((s) => s.styleId === styleId)
            if (style) deleteListStyleImpl(numberingCtxRef.current, style)
          }}
          onApplyListStyle={(styleId) => applyListStyle(styleId)}
          numbering={listNumberingState(editor)}
          onNumbering={(mode) => (mode === 'restart' ? restartNumbering() : continueNumbering())}
          onClose={() => {
            setShowBulletsNumbering(false)
            setAddedListStyle(undefined)
          }}
        />
      )}
      {doc && notePrompt && (
        <PromptModal
          title={
            notePrompt.id !== undefined
              ? notePrompt.kind === 'footnote'
                ? t('appEditFootnote')
                : t('appEditEndnote')
              : notePrompt.kind === 'footnote'
                ? t('appInsertFootnote')
                : t('appInsertEndnote')
          }
          placeholder={
            notePrompt.kind === 'footnote'
              ? t('appFootnotePlaceholder')
              : t('appEndnotePlaceholder')
          }
          initial={
            notePrompt.id !== undefined
              ? ((notePrompt.kind === 'footnote' ? footnotes : endnotes).find(
                  (n) => n.id === notePrompt.id,
                )?.text ?? '')
              : ''
          }
          multiline
          onSubmit={submitNote}
          onClose={() => setNotePrompt(null)}
        />
      )}

      {doc && showPagePreview && section && (
        <PaginationPreview
          section={section}
          canvasTop={canvasTop}
          sections={sections}
          mirrorMargins={mirrorMargins}
          delSectBreaks={delSectBreaks}
          hfParts={doc.parsed.hfParts ?? {}}
          colFlow={viewMode === 'print' ? colFlow : null}
          colMode={viewMode === 'print' ? colMode : 'none'}
          hf={{
            header: hfPhantom ? hfWithPhantom(header, hfPhantom, doc.parsed.headerImages) : header,
            footer: hfPhantom ? hfFooterLine(footer, hfPhantom) : footer,
            ...hfVariants,
            ...(hfPhantom
              ? {
                  footerFirst: hfFooterLine(hfVariants.footerFirst, hfPhantom),
                  footerEven: hfFooterLine(hfVariants.footerEven, hfPhantom),
                  headerFirst: hfWithPhantom(
                    hfVariants.headerFirst,
                    hfPhantom,
                    doc.parsed.headerFirst?.images,
                  ),
                  headerEven: hfWithPhantom(
                    hfVariants.headerEven,
                    hfPhantom,
                    doc.parsed.headerEven?.images,
                  ),
                }
              : {}),
            titlePg,
            evenOddHf,
            images: {
              header: doc.parsed.headerImages ?? undefined,
              footer: doc.parsed.footerImages ?? undefined,
              headerFirst: doc.parsed.headerFirst?.images,
              footerFirst: doc.parsed.footerFirst?.images,
              headerEven: doc.parsed.headerEven?.images,
              footerEven: doc.parsed.footerEven?.images,
            },
          }}
          watermark={watermark}
          watermarkDirty={watermarkDirty}
          watermarkPicture={pendingWatermarkImage}
          blockMetaOf={blockMetaOf}
          pageFootnotesOf={pageFootnotesOf}
          compatibilityMode={doc?.parsed.compatibilityMode ?? 15}
          footnotesBeneathText={doc.parsed.footnoteProps?.pos === 'beneathText'}
          endnoteItems={endnoteItems}
          resolveHf={(secs, si, kind, variant) =>
            hfLayoutResolved(
              kind,
              resolveHf({ ...hfState, sections: secs }, si, kind, variant),
              hfPhantom,
            )
          }
          comments={comments}
          anchorBlocks={doc.parsed.blocks}
          revisionView={revisionDisplay === 'all' && viewMode === 'print' ? editor?.view : null}
          clearPageGaps={() => {
            // column-layout decorations stay: the preview measures with the block widths
            // (line boxes must keep column wrapping); transforms are neutralized by its
            // measuring-columns state. Row-fill heights stay too: a split declared-height
            // row keeps its stretched height as real layout for the preview measure.
            if (editor) setPageGaps(editor.view, [])
            const wrap = document.querySelector('.editor-scroll .page-wrap')
            if (wrap) {
              syncCutOverlays(wrap as HTMLElement, [], 1)
              syncPageBorders(wrap as HTMLElement, null, 1)
              syncLineNumbers(wrap as HTMLElement, wrap as HTMLElement, [], [], 1)
              syncPageSheets(wrap as HTMLElement, 1, null)
              clearMarginAnnotations(wrap as HTMLElement)
              clearFloatShifts(wrap as HTMLElement)
            }
          }}
          onExportPdf={() => void exportPdf()}
          onClose={() => {
            if (!exportLocksPreview) setShowPagePreview(false)
          }}
          suppressEscape={showPrintDialog || exportLocksPreview}
        />
      )}

      {doc && showPrintDialog && <PrintDialog editor={editor} onClose={closePrintDialog} setStatus={setStatus} />}

      {doc && showReduceFileSize && (
        <ReduceFileSizeDialog
          selectedPictures={reduceSelection.length}
          onReduce={(ppi, deleteCropped, selectedOnly) =>
            reduceFileSize(fileCtxRef.current, {
              ppi,
              deleteCropped,
              ...(selectedOnly ? { only: reduceSelection } : {}),
            })
          }
          onClose={() => setShowReduceFileSize(false)}
        />
      )}

      {showChangeCase && (
        <ChangeCaseDialog
          onApply={(mode) => {
            if (editor?.isEditable) {
              applyCase(editor, mode)
              editor.commands.focus()
            }
          }}
          onClose={() => setShowChangeCase(false)}
        />
      )}

      {showDocumentDialog && (sections[activeSection]?.settings ?? section) && (
        <DocumentDialog
          key={activeSection}
          sectionIndex={activeSection}
          section={(sections[activeSection]?.settings ?? section)!}
          startType={sections[activeSection]?.startType ?? 'nextPage'}
          startLocked={true}
          gutterAtTop={gutterAtTopEdit ?? doc?.parsed.gutterAtTop ?? false}
          multiSection={sections.length > 1}
          mirror={mirrorMargins}
          titlePg={activeTitlePg}
          titlePgLocked={activeSection < sections.length - 1}
          evenOdd={evenOddHf}
          gridFont={gridFont}
          canApplyForward={false}
          canSuppressEndnotes={
            doc?.parsed.endnoteProps?.pos === 'sectEnd' && activeSection < sections.length - 1
          }
          onApply={applyDocumentDialogChanges}
          drawingGrid={drawingGrid}
          snapToGrid={snapToGridEnabled()}
          snapToObjects={snapToObjectsEnabled()}
          showGrid={showGrid}
          onDrawingGrid={ribbonActions.onDrawingGrid}
          onDefault={(page) => {
            savePageDefault(page)
            setStatus(t('ribbonDocDefaultDone'))
          }}
          onPageSetup={() => {
            setShowDocumentDialog(false)
            setRibbonTabRequest({ tab: 'layout', nonce: Date.now() })
          }}
          onBorders={() => {
            setShowDocumentDialog(false)
            setShowBsDialog(true)
          }}
          onLineNumbers={() => setShowDocumentDialog(false)}
          onClose={() => setShowDocumentDialog(false)}
        />
      )}

      {tableConvert && (getActiveSubEditor() ?? editor) && (
        tableConvert === 'tableToText' ? (
          <ConvertTableToTextDialog
            editor={(getActiveSubEditor() ?? editor)!}
            onClose={() => setTableConvert(null)}
          />
        ) : (
          <ConvertTextToTableDialog
            editor={(getActiveSubEditor() ?? editor)!}
            sectionContentWidthPx={Math.max(
              1,
              ((section?.pageWidth ?? 12240) -
                (section?.marginLeft ?? 1800) -
                (section?.marginRight ?? 1800)) /
                15,
            )}
            onClose={() => setTableConvert(null)}
          />
        )
      )}
      {showHighlightChanges && (
        <HighlightChangesDialog
          trackChanges={trackChanges}
          trackLocked={isProtected || trackChangesForced}
          display={revisionDisplay}
          print={printHighlight}
          trackMoves={tcOptions.trackMoves}
          onApply={(next) => {
            setTrackChanges(next.track)
            setTcOptions((prev) => ({ ...prev, trackMoves: next.moves }))
            if (next.display) setRevisionDisplay(next.display)
            setPrintHighlight(next.print)
          }}
          onOptions={() => setShowTcOptions(true)}
          onClose={() => setShowHighlightChanges(false)}
        />
      )}
      {showTcOptions && (
        <TrackChangesOptionsDialog
          options={tcOptions}
          onApply={setTcOptions}
          onClose={() => setShowTcOptions(false)}
        />
      )}

      {stats && <WordCountDialog stats={stats} onClose={() => setStats(null)} />}

      {showAutoCorrect && <AutoCorrectDialog onClose={() => setShowAutoCorrect(false)} />}
      {showPreferences && <PreferencesDialog onClose={() => setShowPreferences(false)} />}
      {showDrawingGridDialog && (
        <DrawingGridDialog
          grid={drawingGrid}
          snap={snapToGridEnabled()}
          snapObjects={snapToObjectsEnabled()}
          show={showGrid}
          onApply={ribbonActions.onDrawingGrid}
          onClose={() => setShowDrawingGridDialog(false)}
        />
      )}

      {docPwdPrompt && (
        <PasswordDialog
          title={t('appDocPwdTitle')}
          body={t('appDocPwdBody', { name: docPwdPrompt.name })}
          label={t('appDocPwdLabel')}
          placeholder={t('appDocPwdPlaceholder')}
          value={docPwdPrompt.value}
          error={docPwdPrompt.errorKey ? t(docPwdPrompt.errorKey) : ''}
          busy={docPwdPrompt.busy}
          submitLabel={docPwdPrompt.busy ? t('appStartOpening') : t('appOk')}
          cancelLabel={t('appCancel')}
          onChange={(value) => setDocPwdPrompt({ ...docPwdPrompt, value, errorKey: '' })}
          onSubmit={() => void submitDocPwd()}
          onCancel={cancelDocPwd}
        />
      )}

      {showProtectDialog && (
        <ProtectDialog
          encrypted={doc?.encrypted ?? false}
          writeProtection={writeProtection}
          protection={protection}
          removePersonalInfo={removePersonalInfo}
          onCancel={() => setShowProtectDialog(false)}
          onApply={(result) => void applyProtectDialog(result)}
        />
      )}

      {modifyPwdPrompt && doc && (
        <PasswordDialog
          title={t('appModifyPwdTitle')}
          body={t('appModifyPwdBody', { name: doc.fileName })}
          label={t('appDocPwdLabel')}
          placeholder={t('appModifyPwdPlaceholder')}
          value={modifyPwdPrompt.value}
          error={modifyPwdPrompt.errorKey ? t(modifyPwdPrompt.errorKey) : ''}
          submitLabel={t('appOk')}
          cancelLabel={t('appOpenReadOnly')}
          onChange={(value) => setModifyPwdPrompt({ value, errorKey: '' })}
          onSubmit={() => void submitModifyPwd()}
          onCancel={() => setModifyPwdPrompt(null)}
        />
      )}
      {pgNumModal && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => e.target === e.currentTarget && setPgNumModal(null)}
        >
          <div className="modal">
            <h2>{t('appPageNumFormatTitle')}</h2>
            <label className="pgnum-row">
              {t('appNumberFormat')}
              <Dropdown
                value={pgNumModal.fmt}
                ariaLabel={t('appNumberFormat')}
                options={[
                  { value: 'decimal', label: '1, 2, 3, …' },
                  { value: 'numberInDash', label: '- 1 -, - 2 -, - 3 -, …' },
                  { value: 'lowerLetter', label: 'a, b, c, …' },
                  { value: 'upperLetter', label: 'A, B, C, …' },
                  { value: 'lowerRoman', label: 'i, ii, iii, …' },
                  { value: 'upperRoman', label: 'I, II, III, …' },
                  { value: 'chineseCounting', label: '一, 二, 三, …' },
                ]}
                onPick={(v) => setPgNumModal({ ...pgNumModal, fmt: v })}
              />
            </label>
            <label className="pgnum-row">
              {t('appStartAt')}
              <input
                type="number"
                min={0}
                placeholder={t('appContinueFromPrev')}
                value={pgNumModal.start}
                onChange={(e) => setPgNumModal({ ...pgNumModal, start: e.target.value })}
              />
            </label>
            <p className="pgnum-hint">
              {t('appPgNumHintBlank')}
              {sections.length > 1
                ? t('appPgNumAppliesTo', { n: Math.min(activeSection, sections.length - 1) + 1 })
                : ''}
            </p>
            <div className="modal-actions">
              <button onClick={() => setPgNumModal(null)}>{t('appCancel')}</button>
              <button className="btn-primary" onClick={applyPgNumFormat}>
                {t('appOk')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
