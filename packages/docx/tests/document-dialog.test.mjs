// 页面设置：字符网格换算、对话框变更集、装订线/边距互逆、默认页面设置存取
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.document-dialog-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  LINE_GRIDS, CHAR_GRIDS, gridBaseSizePt, charPitchPt, charSpaceForPitch,",
    "  charsPerLine, maxCharsPerLine, gridRightIndentPt, charSpaceInRange, charCellSpacingCss,",
    "} from '../src/editor/char-grid'",
    "export {",
    "  documentDialogChanges, marginsWithoutGutter, marginsWithGutter, gutterMoved,",
    "  MIN_LINE_PITCH_TWIPS, GRID_TYPES,",
    "} from '../src/editor/components/DocumentDialog'",
    "export {",
    "  loadDesignDefault, saveDesignDefault, savePageDefault, saveFontDefault,",
    "} from '../src/editor/design-default'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.document-dialog-${process.pid}.ts`, 'document-dialog')
await rm(entry, { force: true })

afterEach(() => localStorage.clear())

test('字符网格：网格基准字号、字符间距换算、每行字数与右缩进余量', () => {
  const styles = new Map([
    ['Normal', { styleId: 'Normal', name: 'Normal', type: 'paragraph', isDefault: true, display: { sizeHalfPoints: 22 } }],
  ])
  assert.equal(mod.gridBaseSizePt(styles, undefined), 11)
  assert.equal(mod.gridBaseSizePt(undefined, { sizeHalfPoints: 24 }), 12)
  assert.equal(mod.gridBaseSizePt(undefined, undefined), 12)
  assert.equal(mod.charPitchPt(11, 0), 11)
  assert.equal(mod.charPitchPt(11, 4096), 12)
  assert.equal(mod.charSpaceForPitch(11, 12), 4096)
  assert.equal(mod.charSpaceForPitch(11, 11), 0)
  // 15.5pt 宽 / 11.5pt 字符 = 1 个字符
  assert.equal(mod.charsPerLine(23, 11.5), 2)
  assert.equal(mod.charsPerLine(10, 11.5), 1)
  assert.ok(mod.maxCharsPerLine(400, 11) >= 35)
  // 10pt 宽 / 3pt 格：整格后余 1pt，扣 2/100 像素舍入
  assert.equal(mod.gridRightIndentPt(10, 3), 0.98)
  assert.equal(mod.gridRightIndentPt(9, 3), 0)
  assert.equal(mod.charSpaceInRange(0, 400, 11), true)
  assert.equal(mod.charSpaceInRange(4096, 400, 11), true)
  assert.equal(mod.charSpaceInRange(-99999, 400, 11), false)
  assert.equal(mod.charSpaceInRange(1.5, 400, 11), false)
  assert.match(mod.charCellSpacingCss(12), /^calc\(round\(up, 1em - 0\.01px, 12pt\) - 1em\)$/)
  assert.deepEqual([...mod.LINE_GRIDS], ['lines', 'linesAndChars', 'snapToChars'])
  assert.deepEqual([...mod.CHAR_GRIDS], ['linesAndChars', 'snapToChars'])
})

const baseValue = {
  margins: { top: 1440, right: 1800, bottom: 1440, left: 1800 },
  mirror: false,
  titlePg: false,
  evenOdd: false,
  headerDist: 720,
  footerDist: 720,
  gutter: 0,
  gutterAtTop: false,
  startType: 'nextPage',
  vAlign: 'top',
  columns: 1,
  gridType: 'default',
  linePitch: 312,
  charSpace: 0,
  textDirection: 'lrTb',
  suppressEndnotes: false,
}

test('documentDialogChanges：只输出实际变化的字段，网格参数随网格类型一起变化', () => {
  assert.deepEqual(mod.documentDialogChanges(baseValue, baseValue), {})

  const margins = mod.documentDialogChanges(baseValue, {
    ...baseValue,
    margins: { ...baseValue.margins, left: 2000 },
  })
  assert.deepEqual(margins.margins, { top: 1440, right: 1800, bottom: 1440, left: 2000 })
  // 装订线是边距的一部分：改边距时一起写出
  assert.equal(margins.mirror, false)
  assert.equal(margins.gutter, 0)
  assert.equal(margins.gutterAtTop, false)
  assert.deepEqual(Object.keys(margins).sort(), ['gutter', 'gutterAtTop', 'margins', 'mirror'])

  const grid = mod.documentDialogChanges(baseValue, {
    ...baseValue,
    gridType: 'linesAndChars',
    linePitch: 360,
    charSpace: 4096,
  })
  assert.equal(grid.gridType, 'linesAndChars')
  assert.equal(grid.linePitch, 360)
  assert.equal(grid.charSpace, 4096)

  // 非网格类型不写 linePitch / charSpace；header/footer、vAlign、columns、栏距独立输出
  const layout = mod.documentDialogChanges(baseValue, {
    ...baseValue,
    gridType: 'default',
    linePitch: 400,
    charSpace: 100,
    headerDist: 800,
    footerDist: 900,
    vAlign: 'center',
    columns: 2,
    textDirection: 'tbRl',
    suppressEndnotes: true,
  })
  assert.equal(layout.linePitch, undefined)
  assert.equal(layout.charSpace, undefined)
  assert.equal(layout.headerDist, 800)
  assert.equal(layout.footerDist, 900)
  assert.equal(layout.vAlign, 'center')
  assert.equal(layout.columns, 2)
  assert.equal(layout.textDirection, 'tbRl')
  assert.equal(layout.suppressEndnotes, true)
})

test('装订线互逆：marginsWithoutGutter / marginsWithGutter / gutterMoved', () => {
  const section = {
    marginTop: 1440,
    marginRight: 1800,
    marginBottom: 1440,
    marginLeft: 2160,
    gutter: 360,
    pageWidth: 11906,
    pageHeight: 16838,
  }
  const without = mod.marginsWithoutGutter(section)
  assert.deepEqual(without, { top: 1440, right: 1800, bottom: 1440, left: 1800 })
  assert.deepEqual(mod.marginsWithGutter(without, section), {
    top: 1440,
    right: 1800,
    bottom: 1440,
    left: 2160,
  })

  const topSection = { ...section, gutterAtTop: true, marginTop: 1800, marginLeft: 1800 }
  assert.deepEqual(mod.marginsWithoutGutter(topSection), without)
  assert.deepEqual(mod.marginsWithGutter(without, topSection), {
    top: 1800,
    right: 1800,
    bottom: 1440,
    left: 1800,
  })

  const moved = mod.gutterMoved(section, true)
  assert.equal(moved.marginTop, 1800)
  assert.equal(moved.marginLeft, 1800)
  assert.equal(moved.gutterAtTop, true)
  const back = mod.gutterMoved(moved, false)
  assert.equal(back.marginTop, 1440)
  assert.equal(back.marginLeft, 2160)
  assert.equal(back.gutterAtTop, undefined)
})

test('默认页面设置：savePageDefault 只替换 page，其余默认保持', () => {
  const page = {
    section: {
      marginTop: 1440,
      marginRight: 1800,
      marginBottom: 1440,
      marginLeft: 1800,
      headerDist: 720,
      footerDist: 720,
      gutter: 0,
      columns: 2,
    },
    mirror: true,
    titlePg: false,
    evenOdd: true,
  }
  mod.savePageDefault(page)
  assert.deepEqual(mod.loadDesignDefault()?.page, page)

  mod.saveDesignDefault({ fonts: { major: 'Calibri', minor: 'Calibri' } })
  assert.equal(mod.loadDesignDefault()?.page?.mirror, true)
  mod.saveFontDefault({ latin: 'Arial', sizeHalfPoints: 22 })
  assert.equal(mod.loadDesignDefault()?.font?.latin, 'Arial')
  assert.equal(mod.loadDesignDefault()?.page?.section.columns, 2)
})
