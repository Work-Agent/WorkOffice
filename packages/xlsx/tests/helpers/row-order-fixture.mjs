// B-R5 真实引擎行序夹具：正常 XML 顺序 / 跨 chunk / 稀疏空行 /
// 行内乱序列 / 乱序行 / 重复单元格引用。全部运行时生成，不提交二进制。
import { writeFile } from 'node:fs/promises'
import { strToU8, zipSync } from 'fflate'

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '</Types>'

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>'

const WORKBOOK =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>'

const WORKBOOK_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '</Relationships>'

const sheetXml = (rows, dim) =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  `<dimension ref="${dim}"/><sheetData>${rows}</sheetData></worksheet>`

function contentFor(kind) {
  if (kind === 'ordered') {
    const rows = []
    for (let row = 1; row <= 300; row += 1) {
      if (row % 7 === 0) continue // sparse gap
      // row 1/2 intentionally write B before A to cover in-row column order
      const cells =
        row <= 2
          ? `<c r="B${row}"><v>${row * 2}</v></c><c r="A${row}"><v>${row}</v></c>`
          : `<c r="A${row}"><v>${row}</v></c><c r="B${row}"><v>${row * 2}</v></c>` +
            (row % 5 === 0 ? `<c r="C${row}"><f>A${row}+B${row}</f><v>${row * 3}</v></c>` : '')
      rows.push(`<row r="${row}">${cells}</row>`)
    }
    return { xml: sheetXml(rows.join(''), 'A1:C300'), rowCount: 300 }
  }
  if (kind === 'crossChunk') {
    const rows = []
    for (const row of [1, 2, 254, 255, 256, 257, 258, 300]) {
      rows.push(
        `<row r="${row}"><c r="A${row}"><v>${row}</v></c>` +
          `<c r="B${row}"><v>${row * 2}</v></c></row>`,
      )
    }
    return { xml: sheetXml(rows.join(''), 'A1:B300'), rowCount: 300 }
  }
  if (kind === 'outOfOrderRows') {
    const rows =
      '<row r="5"><c r="B5"><v>20</v></c><c r="A5"><f>5*2</f><v>10</v></c></row>' +
      '<row r="2"><c r="A2"><v>4</v></c><c r="B2"><f>1+7</f><v>8</v></c></row>' +
      '<row r="10"><c r="A10"><v>100</v></c></row>'
    return { xml: sheetXml(rows, 'A1:B10'), rowCount: 10 }
  }
  if (kind === 'duplicateCells') {
    const rows =
      '<row r="1">' +
      '<c r="A1"><v>1</v></c><c r="A1"><v>2</v></c>' +
      '<c r="B1" t="inlineStr"><is><t>first</t></is></c>' +
      '<c r="B1" t="inlineStr"><is><t>second</t></is></c>' +
      '</row>' +
      '<row r="2">' +
      '<c r="A2"><v>3</v></c>' +
      '<c r="B2" t="inlineStr"><is><t>row2</t></is></c>' +
      '</row>'
    return { xml: sheetXml(rows, 'A1:B2'), rowCount: 2 }
  }
  throw new Error(`unknown row-order fixture kind: ${kind}`)
}

export async function writeRowOrderFixture(outPath, kind) {
  const { xml, rowCount } = contentFor(kind)
  const zip = zipSync(
    {
      '[Content_Types].xml': strToU8(CONTENT_TYPES),
      '_rels/.rels': strToU8(ROOT_RELS),
      'xl/workbook.xml': strToU8(WORKBOOK),
      'xl/_rels/workbook.xml.rels': strToU8(WORKBOOK_RELS),
      'xl/worksheets/sheet1.xml': strToU8(xml),
    },
    { level: 6 },
  )
  await writeFile(outPath, zip)
  return { rowCount }
}
