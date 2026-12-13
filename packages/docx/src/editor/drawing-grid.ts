/**
 * The drawing grid of Format > Document > Drawing Grid: what
 * View > Gridlines draws and what the dialog edits.
 *
 * The engine pinned by vendor/genoffice has no DrawingGrid model yet (it was
 * added upstream after the pin), so this module owns the settings.xml side
 * locally: read the six w:drawingGrid* elements, write them back in the
 * CT_Settings order, and turn them into the CSS the page grid is painted with.
 * The values are plain OOXML, so files written here open in Word unchanged.
 */
import { strFromU8, unzipSync } from 'fflate'

/** word/settings.xml drawing-grid fields, in twips (mirrors upstream's DrawingGrid). */
export interface DrawingGrid {
  /** w:drawingGridHorizontalSpacing */
  horizontalSpacing?: number
  /** w:drawingGridVerticalSpacing */
  verticalSpacing?: number
  /** w:displayHorizontalDrawingGridEvery: a vertical gridline every n horizontal units, 0 for none */
  displayHorizontalEvery?: number
  /** w:displayVerticalDrawingGridEvery: a horizontal gridline every n vertical units, 0 for none */
  displayVerticalEvery?: number
  /** w:doNotUseMarginsForDrawingGridOrigin: the origin is measured from the page edge */
  ownOrigin?: boolean
  /** w:drawingGridHorizontalOrigin */
  horizontalOrigin?: number
  /** w:drawingGridVerticalOrigin */
  verticalOrigin?: number
}

const TWIPS_PER_PX = 15
/** an eighth of an inch: the spacing a file without one is drawn with */
export const DEFAULT_GRID_SPACING_TWIPS = 180
export const DEFAULT_GRID_DISPLAY_EVERY = 2
export const DEFAULT_GRID_ORIGIN_TWIPS = { horizontal: 1800, vertical: 1440 }
const MIN_SPACING_TWIPS = 15

export const SNAP_TO_GRID_KEY = 'aidocs.snapToDrawingGrid'
export const SNAP_TO_OBJECTS_KEY = 'aidocs.snapToObjects'

export const snapToGridEnabled = (): boolean => localStorage.getItem(SNAP_TO_GRID_KEY) === '1'
export const setSnapToGridEnabled = (on: boolean): void =>
  localStorage.setItem(SNAP_TO_GRID_KEY, on ? '1' : '0')
export const snapToObjectsEnabled = (): boolean =>
  localStorage.getItem(SNAP_TO_OBJECTS_KEY) === '1'
export const setSnapToObjectsEnabled = (on: boolean): void =>
  localStorage.setItem(SNAP_TO_OBJECTS_KEY, on ? '1' : '0')

/** the word/settings.xml text of a .docx package, or null when it has no settings part */
export function readSettingsXml(bytes: Uint8Array): string | null {
  try {
    const files = unzipSync(bytes)
    const entry = files['word/settings.xml']
    return entry ? strFromU8(entry) : null
  } catch {
    return null
  }
}

const GRID_ELEMENTS = [
  'drawingGridHorizontalSpacing',
  'drawingGridVerticalSpacing',
  'displayHorizontalDrawingGridEvery',
  'displayVerticalDrawingGridEvery',
  'drawingGridHorizontalOrigin',
  'drawingGridVerticalOrigin',
] as const

/** read the grid out of settings.xml; undefined when the file states none */
export function parseDrawingGrid(xml: string): DrawingGrid | undefined {
  const num = (name: string): number | undefined => {
    const val = new RegExp(`<w:${name}\\b[^>]*\\sw:val="(-?\\d+)"`).exec(xml)?.[1]
    return val === undefined ? undefined : parseInt(val, 10)
  }
  const grid: DrawingGrid = {
    horizontalSpacing: num('drawingGridHorizontalSpacing'),
    verticalSpacing: num('drawingGridVerticalSpacing'),
    displayHorizontalEvery: num('displayHorizontalDrawingGridEvery'),
    displayVerticalEvery: num('displayVerticalDrawingGridEvery'),
    ownOrigin: /<w:doNotUseMarginsForDrawingGridOrigin(?=[\s/>])/.test(xml) || undefined,
    horizontalOrigin: num('drawingGridHorizontalOrigin'),
    verticalOrigin: num('drawingGridVerticalOrigin'),
  }
  for (const key of Object.keys(grid) as Array<keyof DrawingGrid>)
    if (grid[key] === undefined) delete grid[key]
  return Object.keys(grid).length > 0 ? grid : undefined
}

/** the drawing grid of a .docx's bytes; undefined when the file states none */
export function readDrawingGrid(bytes: Uint8Array): DrawingGrid | undefined {
  const xml = readSettingsXml(bytes)
  return xml ? parseDrawingGrid(xml) : undefined
}

const removeElement = (xml: string, localName: string): string =>
  xml.replace(new RegExp(`<w:${localName}(?=[\\s/>])[^>]*>(?:</w:${localName}>)?`), '')

/** CT_Settings elements that come after the drawing-grid block, in schema order */
const GRID_SUCCESSORS = [
  'doNotShadeFormData',
  'noPunctuationKerning',
  'characterSpacingControl',
  'strictFirstAndLastChars',
  'noLineBreaksAfter',
  'noLineBreaksBefore',
  'savePreviewPicture',
  'doNotValidateAgainstSchema',
  'ignoreMixedContent',
  'updateFields',
  'compat',
  'docVars',
  'rsids',
  'mathPr',
]

/** insert the grid block at its CT_Settings position (after the bookFold block, before the rest) */
function insertGridBlock(xml: string, block: string): string {
  const close = /<\/(?:[A-Za-z0-9._-]+:)?settings>/.exec(xml)
  if (!close || close.index === undefined) return xml
  // after the last bookFold element when the file has one
  const bookFold = /<w:bookFoldPrintingSheets\b[^>]*\/>/.exec(xml)
  if (bookFold?.index !== undefined) {
    const at = bookFold.index + bookFold[0].length
    return xml.slice(0, at) + block + xml.slice(at)
  }
  let anchor = close.index
  for (const name of GRID_SUCCESSORS) {
    const m = new RegExp(`<w:${name}(?=[\\s/>])`).exec(xml)
    if (m?.index !== undefined && m.index < anchor) anchor = m.index
  }
  return xml.slice(0, anchor) + block + xml.slice(anchor)
}

/**
 * Write the drawing grid into settings.xml. An absent field removes its
 * element (Word then falls back to its own default); `null` removes every
 * grid element. Returns the input unchanged when the file has no settings.
 */
export function applyDrawingGrid(xml: string, grid: DrawingGrid | null): string {
  let out = xml
  for (const name of GRID_ELEMENTS) out = removeElement(out, name)
  out = removeElement(out, 'doNotUseMarginsForDrawingGridOrigin')
  if (!grid) return out
  const parts: string[] = []
  const val = (name: string, v: number | undefined) => {
    if (v === undefined || !Number.isFinite(v)) return
    parts.push(`<w:${name} w:val="${Math.round(v)}"/>`)
  }
  val('drawingGridHorizontalSpacing', grid.horizontalSpacing)
  val('drawingGridVerticalSpacing', grid.verticalSpacing)
  val('displayHorizontalDrawingGridEvery', grid.displayHorizontalEvery)
  val('displayVerticalDrawingGridEvery', grid.displayVerticalEvery)
  if (grid.ownOrigin) parts.push('<w:doNotUseMarginsForDrawingGridOrigin/>')
  val('drawingGridHorizontalOrigin', grid.horizontalOrigin)
  val('drawingGridVerticalOrigin', grid.verticalOrigin)
  return parts.length > 0 ? insertGridBlock(out, parts.join('')) : out
}

export interface GridGeometry {
  /** px between grid points */
  stepX: number
  stepY: number
  /** a vertical gridline every n horizontal steps; 0 draws none */
  everyX: number
  /** a horizontal gridline every n vertical steps */
  everyY: number
  /** px from the page edge, when the grid does not start at the margins */
  origin: { x: number; y: number } | null
}

const spacingOf = (twips: number | undefined): number =>
  (twips !== undefined && twips >= MIN_SPACING_TWIPS ? twips : DEFAULT_GRID_SPACING_TWIPS) /
  TWIPS_PER_PX

export function gridGeometry(grid: DrawingGrid | null | undefined): GridGeometry {
  return {
    stepX: spacingOf(grid?.horizontalSpacing),
    stepY: spacingOf(grid?.verticalSpacing),
    everyX: Math.max(0, grid?.displayHorizontalEvery ?? DEFAULT_GRID_DISPLAY_EVERY),
    // horizontal lines have no off state of their own
    everyY: Math.max(1, grid?.displayVerticalEvery ?? DEFAULT_GRID_DISPLAY_EVERY),
    origin: grid?.ownOrigin
      ? {
          x: (grid.horizontalOrigin ?? 0) / TWIPS_PER_PX,
          y: (grid.verticalOrigin ?? 0) / TWIPS_PER_PX,
        }
      : null,
  }
}

const px = (n: number) => `${Math.round(n * 1000) / 1000}px`

/**
 * CSS custom properties for `.show-grid .doc-page`. The defaults in styles.css
 * keep the old 24px alignment grid when the file states no drawing grid.
 */
export function gridlinesCss(grid: DrawingGrid | null | undefined): string {
  if (!grid) return ''
  const g = gridGeometry(grid)
  const layers = [
    ...(g.everyX === 0
      ? []
      : ['linear-gradient(to right, var(--docs-paper-grid) 1px, transparent 1px)']),
    'linear-gradient(to bottom, var(--docs-paper-grid) 1px, transparent 1px)',
  ]
  return [
    `--docs-grid-image:${layers.join(', ')}`,
    `--docs-grid-size:${px(g.stepX * Math.max(1, g.everyX))} ${px(g.stepY * g.everyY)}`,
    ...(g.origin
      ? [
          '--docs-grid-box:border-box',
          `--docs-grid-at:${px(g.origin.x)} ${px(g.origin.y)}`,
        ]
      : []),
  ].join('; ')
}
