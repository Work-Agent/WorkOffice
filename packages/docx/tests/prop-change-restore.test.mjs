// 表格属性修订回退：旧 tblPr/trPr/tcPr/tblGrid XML → 节点属性（纯函数，取自上游）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const pcr = await bundleEntry('src/editor/editor/prop-change-restore.ts', 'prop-change-restore')

test('tblPrRestoreAttrs：对齐/样式/缩进/底纹/单元格边距/tblLook/自动调整/标题描述都还原', () => {
  const xml =
    '<w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:type="pct" w:w="5000"/>' +
    '<w:jc w:val="center"/><w:tblInd w:w="720"/><w:shd w:val="clear" w:fill="eeeeee"/>' +
    '<w:tblCellMar><w:top w:w="60"/><w:left w:w="120"/><w:bottom w:w="60"/><w:right w:w="120"/></w:tblCellMar>' +
    '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>' +
    '<w:tblCaption w:val="成绩表"/><w:tblDescription w:val="说明"/></w:tblPr>'
  const out = pcr.tblPrRestoreAttrs(xml)
  assert.equal(out.tblAlign, 'center')
  assert.equal(out.tblStyleId, 'TableGrid')
  assert.equal(out.indentTwips, 720)
  assert.equal(out.tblFill, 'EEEEEE')
  assert.deepEqual(out.cellMar, { top: 60, left: 120, bottom: 60, right: 120 })
  assert.deepEqual(out.tblLook, {
    firstRow: true,
    lastRow: false,
    firstColumn: false,
    lastColumn: false,
    bandedRows: true,
    bandedColumns: false,
  })
  assert.equal(out.tblAutoFit, 'window')
  assert.equal(out.tblCaption, '成绩表')
  assert.equal(out.tblDescription, '说明')
})

test('trPrRestoreAttrs：行高与规则、重复标题行、禁止跨页', () => {
  const out = pcr.trPrRestoreAttrs(
    '<w:trPr><w:tblHeader/><w:trHeight w:val="600" w:hRule="exact"/><w:cantSplit/></w:trPr>',
  )
  assert.equal(out.heightTwips, 600)
  assert.equal(out.heightRule, 'exact')
  assert.equal(out.repeatHeader, true)
  assert.equal(out.cantSplit, true)
  const none = pcr.trPrRestoreAttrs('<w:trPr/>')
  assert.equal(none.heightTwips, null)
  assert.equal(none.heightRule, null)
  assert.equal(none.repeatHeader, false)
})

test('tcPrRestoreAttrs：底纹/垂直对齐/文字方向/边距/noWrap/fitText', () => {
  const out = pcr.tcPrRestoreAttrs(
    '<w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:shd w:val="clear" w:fill="c00000"/>' +
      '<w:vAlign w:val="bottom"/><w:textDirection w:val="tbRlV"/>' +
      '<w:tcMar><w:left w:w="100"/></w:tcMar><w:noWrap/><w:tcFitText/></w:tcPr>',
  )
  assert.equal(out.fill, 'C00000')
  assert.equal(out.vAlign, 'bottom')
  assert.equal(out.textDirection, 'tbRl')
  assert.deepEqual(out.cellMar, { left: 100 })
  assert.equal(out.noWrap, true)
  assert.equal(out.fitText, true)
})

test('gridColTwips：从 tblGrid 读每列宽度；空/无 tblGrid 返回空数组', () => {
  assert.deepEqual(
    pcr.gridColTwips('<w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="3600"/></w:tblGrid>'),
    [2400, 3600],
  )
  assert.deepEqual(pcr.gridColTwips('<w:tbl><w:tblPr/></w:tbl>'), [])
})
