// 真实 XLSX 语义夹具：公式缓存/无缓存/公式错误、错误值、空字符串/空值、
// 布尔、日期序列 + 样式、混合列、共享公式、汇总行、date1904。
import { writeFile } from 'node:fs/promises'
import { zipSync, strToU8 } from 'fflate'

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
  '</Types>'

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>'

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
  '<borders count="1"><border/></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="3">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '</styleSheet>'

const SHEET_DATA =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<dimension ref="A1:E6"/><sheetData>' +
  // row1 headers
  '<row r="1">' +
  '<c r="A1" t="inlineStr"><is><t>日期</t></is></c>' +
  '<c r="B1" t="inlineStr"><is><t>地区</t></is></c>' +
  '<c r="C1" t="inlineStr"><is><t>金额</t></is></c>' +
  '<c r="D1" t="inlineStr"><is><t>公式结果</t></is></c>' +
  '<c r="E1" t="inlineStr"><is><t>备注</t></is></c>' +
  '</row>' +
  // row2: date style1, formula cached 201, text "5"
  '<row r="2">' +
  '<c r="A2" s="1"><v>45000</v></c>' +
  '<c r="B2" t="inlineStr"><is><t>华东</t></is></c>' +
  '<c r="C2"><v>100.5</v></c>' +
  '<c r="D2"><f>C2*2</f><v>201</v></c>' +
  '<c r="E2" t="inlineStr"><is><t>5</t></is></c>' +
  '</row>' +
  // row3: formula uncached, "ABC" mismatch, number 7
  '<row r="3">' +
  '<c r="A3" s="1"><v>45001</v></c>' +
  '<c r="B3" t="inlineStr"><is><t>华北</t></is></c>' +
  '<c r="C3" t="inlineStr"><is><t>ABC</t></is></c>' +
  '<c r="D3"><f>C3*2</f></c>' +
  '<c r="E3"><v>7</v></c>' +
  '</row>' +
  // row4: blank A, error C, formula cached error D, bool E
  '<row r="4">' +
  '<c r="B4" t="inlineStr"><is><t>华东</t></is></c>' +
  '<c r="C4" t="e"><v>#DIV/0!</v></c>' +
  '<c r="D4" t="e"><f>C4/0</f><v>#DIV/0!</v></c>' +
  '<c r="E4" t="b"><v>1</v></c>' +
  '</row>' +
  // row5: date, number, utf8 emoji, empty inline string
  '<row r="5">' +
  '<c r="A5" s="1"><v>45002</v></c>' +
  '<c r="B5" t="inlineStr"><is><t>华东</t></is></c>' +
  '<c r="C5"><v>12.5</v></c>' +
  '<c r="D5" t="inlineStr"><is><t>中文😀</t></is></c>' +
  '<c r="E5" t="inlineStr"><is><t></t></is></c>' +
  '</row>' +
  // row6: summary-ish row, string in A/C? A string, B empty string, C number 313, D text
  '<row r="6">' +
  '<c r="A6" t="inlineStr"><is><t>合计</t></is></c>' +
  '<c r="B6" t="inlineStr"><is><t></t></is></c>' +
  '<c r="C6"><v>313</v></c>' +
  '<c r="D6" t="inlineStr"><is><t>备注</t></is></c>' +
  '</row>' +
  '</sheetData></worksheet>'

const SHEET_SHARED =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<dimension ref="A1:B2"/><sheetData>' +
  '<row r="1">' +
  '<c r="A1"><v>10</v></c>' +
  '<c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>20</v></c>' +
  '</row>' +
  '<row r="2">' +
  '<c r="A2"><v>20</v></c>' +
  '<c r="B2"><f t="shared" si="0"/><v>40</v></c>' +
  '</row>' +
  '</sheetData></worksheet>'

export async function writeExportRelationFixture(outPath, options = {}) {
  const date1904 = options.date1904 === true
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    (date1904 ? '<workbookPr date1904="1"/>' : '') +
    '<sheets>' +
    '<sheet name="Data" sheetId="1" r:id="rId1"/>' +
    '<sheet name="Shared" sheetId="2" r:id="rId2"/>' +
    '</sheets></workbook>'
  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>'
  const zip = zipSync(
    {
      '[Content_Types].xml': strToU8(CONTENT_TYPES),
      '_rels/.rels': strToU8(ROOT_RELS),
      'xl/workbook.xml': strToU8(workbook),
      'xl/_rels/workbook.xml.rels': strToU8(workbookRels),
      'xl/styles.xml': strToU8(STYLES),
      'xl/worksheets/sheet1.xml': strToU8(SHEET_DATA),
      'xl/worksheets/sheet2.xml': strToU8(SHEET_SHARED),
    },
    { level: 6 },
  )
  await writeFile(outPath, zip)
  return outPath
}
