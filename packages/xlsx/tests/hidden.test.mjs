// ─── 隐藏列 / 隐藏行：读投影必须如实报出来（含隐藏的空白列） ─────────
//
// 现场缺陷：部门清单.xlsx 隐藏了 E、F 列，助手答「没有隐藏列」。
// 原因有两层：
//   1. `context` / `sheets` / `audit` 投影根本没有隐藏信息，TS 解析器
//      （xlsx-parse.ts）还直接丢掉了 `<col hidden>` / `<row hidden>`；
//   2. `layout` 默认范围只按 `<dimension>`（已用区域），隐藏的空白列超出
//      已用区域就被过滤掉了；TS 兜底还把 hidden 硬编码成 false。
// 这里锁住：context / sheets / layout / audit 都报 hiddenCols / hiddenRows，
// 隐藏空白列也算，显式范围超出表尺寸也能读到隐藏列。

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-hidden-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: () => undefined },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const read = (ref, what, extra = {}) => workstudio.commands['xlsx.read'].run({ ref, what, ...extra }, {})

function buildWorkbook(path, { colsXml = '', rowsXml = '' }) {
  const R = (xml) => strToU8(xml)
  const zip = zipSync({
    '[Content_Types].xml': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    ),
    'xl/workbook.xml': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="部门清单" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
    ),
    'xl/styles.xml': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
        '<borders count="1"><border/></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
        '</styleSheet>',
    ),
    'xl/worksheets/sheet1.xml': R(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        colsXml +
        '<sheetData>' +
        rowsXml +
        '</sheetData></worksheet>',
    ),
  })
  return writeFile(path, zip).then(() => pathToFileURL(path).href)
}

const textCell = (r, c, v) => `<c r="${c}${r}" t="inlineStr"><is><t>${v}</t></is></c>`

test('隐藏列（含空白列）：context / sheets / layout / audit 都要报出来', async () => {
  const ref = await buildWorkbook(join(tempDir, 'dept.xlsx'), {
    // A-C 有值（used=A1:C2）；D、E 隐藏且完全空白（没有宽度）；F 隐藏有宽度；
    // 第 2 行隐藏。
    colsXml:
      '<cols><col min="4" max="5" hidden="1"/><col min="6" max="6" width="10" hidden="1"/></cols>',
    rowsXml:
      `<row r="1">${textCell(1, 'A', '部门')}${textCell(1, 'B', '负责人')}${textCell(1, 'C', '人数')}</row>` +
      `<row r="2" hidden="1">${textCell(2, 'A', '研发部')}${textCell(2, 'B', '张三')}${textCell(2, 'C', '12')}</row>`,
  })

  const context = await read(ref, 'context')
  assert.match(
    context.text,
    /- 部门清单 id=sheet-1 .* hiddenCols=D,E,F hiddenRows=2/,
    `context 没报隐藏列/行：\n${context.text}`,
  )

  const sheets = await read(ref, 'sheets')
  assert.match(sheets.text, /used=A1:C2 hiddenCols=D,E,F hiddenRows=2/)

  // 默认范围：隐藏的空白列 D/E/F 在已用区域之外，也必须列出来
  const layout = await read(ref, 'layout', { sheet: '部门清单' })
  assert.match(layout.text, /hiddenCols=D,E,F/, `layout 缺 hiddenCols：\n${layout.text}`)
  assert.match(layout.text, /hiddenRows=2/)
  const cols = new Map(layout.data.columns.map((column) => [column.column, column]))
  for (const column of ['D', 'E', 'F']) {
    assert.ok(cols.has(column), `layout.columns 缺少隐藏列 ${column}：${JSON.stringify(layout.data.columns)}`)
    assert.equal(cols.get(column).hidden, true, `${column} 应标 hidden=true`)
  }

  // 显式范围越过表尺寸（A1:H10）：不能因为 read_range 越界就退成空结果
  const wide = await read(ref, 'layout', { sheet: '部门清单', range: 'A1:H10' })
  assert.match(wide.text, /hiddenCols=D,E,F/, `显式范围丢了隐藏列：\n${wide.text}`)
  assert.equal(wide.data.source, 'wasm')
  const wideRows = new Map(wide.data.rows.map((row) => [row.row, row]))
  assert.equal(wideRows.get(2)?.hidden, true, `显式范围丢了隐藏行：${JSON.stringify(wide.data.rows)}`)

  const audit = await read(ref, 'audit')
  assert.match(audit.text, /hiddenCols=部门清单:D,E,F/)
  assert.match(audit.text, /hiddenRows=部门清单:2/)
})

test('纯空白表 + 隐藏列：TS layout 兜底也不能把 hidden 写成 false', async () => {
  const ref = await buildWorkbook(join(tempDir, 'blank-hidden.xlsx'), {
    colsXml: '<cols><col min="2" max="3" hidden="1"/></cols>',
    rowsXml: '',
  })
  const layout = await read(ref, 'layout', { sheet: '部门清单' })
  assert.match(layout.text, /hiddenCols=B,C/, `空白表丢了隐藏列：\n${layout.text}`)
  const hidden = layout.data.columns.filter((column) => column.hidden).map((column) => column.column)
  assert.deepEqual(hidden, ['B', 'C'])
})
