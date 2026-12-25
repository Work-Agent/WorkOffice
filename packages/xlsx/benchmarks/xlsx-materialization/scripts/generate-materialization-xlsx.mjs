#!/usr/bin/env node
// Deterministic real XLSX generator for WASM materialization benchmarks.
// Datasets: mixed / strings. (numeric uses packages/xlsx/scripts/generate-large-xlsx.mjs)

import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Zip, ZipDeflate, strToU8 } from 'fflate'

const COLUMN_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
function columnLabel(index) {
  let label = ''
  let value = index + 1
  while (value > 0) {
    const rem = (value - 1) % 26
    label = COLUMN_LETTERS[rem] + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

function contentTypes() {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>'
  )
}

function sheetXmlHeader(rows, cols) {
  const lastCol = columnLabel(Math.max(0, cols - 1))
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:${lastCol}${rows}"/><sheetData>`
  )
}

function escapeXmlText(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const REGIONS = ['华东', '华南', '华北', '西南', '华中', '东北', '西北']
const NOTES = [
  '订单商品明细说明-华东仓-批次备货核对备注',
  '备注：客户要求加急发货 🚚✨ 请核对收货地址与发票信息',
  '商品规格：标准装/礼盒装，含税单价与折扣说明',
  '跨区调拨记录：入库批次、质检状态与库位编码',
  '客户反馈：包装完好，配送及时，请勿拆分包裹',
  '财务备注：月结客户，对账单编号与税率说明',
  '仓储说明：恒温保存，避免阳光直射，先进先出',
  '售后备注：七天内支持换货，保留原始包装与吊牌',
]
const CHANNELS = ['直营', '经销商', '电商', '商超', '团购', '跨境', '代理', '门店', '其他']

function cellXml(addr, dataset, col, row) {
  if (dataset === 'strings') {
    // 高字符串密度：所有列都是 inline string；少量空串/缺失/Unicode长文本。
    if ((row + col * 13) % 97 === 0) return ''
    if ((row + col * 7) % 53 === 0) {
      return `<c r="${addr}" t="inlineStr"><is><t xml:space="preserve"></t></is></c>`
    }
    const text =
      col % 5 === 0
        ? NOTES[(row + col) % NOTES.length]
        : col % 5 === 1
          ? `SKU-${String((row * 37 + col * 11) % 50000).padStart(6, '0')}`
          : col % 5 === 2
            ? `描述-${(row + col * 3) % 997}-客户订单备注`
            : col % 5 === 3
              ? REGIONS[(row + col) % REGIONS.length]
              : CHANNELS[(row + col) % CHANNELS.length]
    return `<c r="${addr}" t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(text)}</t></is></c>`
  }

  if (dataset === 'rich' && col === 0) {
    return (
      `<c r="${addr}" t="inlineStr"><is>` +
      `<r><rPr><b/><color rgb="FFFF0000"/><sz val="11"/><rFont val="Calibri"/></rPr>` +
      `<t>rich-${row}-文字😀</t></r>` +
      `<r><rPr><i/></rPr><t>run2-${row % 50}</t></r>` +
      `</is></c>`
    )
  }

  const kind = col % 20
  // sparse missing cells
  if (
    (kind === 2 && row % 19 === 0) ||
    (kind === 13 && row % 29 === 0) ||
    (kind === 3 && row % 31 === 0) ||
    (kind === 19 && row % 5 === 0)
  ) {
    return ''
  }
  const style = kind === 15 ? ' s="1"' : kind === 16 && row % 3 === 0 ? ' s="1"' : ''
  switch (kind) {
    case 0:
      return `<c r="${addr}"><v>${((row * 2027 + 11) % 100000)}</v></c>`
    case 1:
      return `<c r="${addr}"><v>${(((row * 31 + 7) % 100000) / 3).toFixed(3)}</v></c>`
    case 2:
      return `<c r="${addr}"><v>${row % 5000}</v></c>`
    case 3:
      return `<c r="${addr}"><v>${(((row * 17) % 10007) / 7).toFixed(3)}</v></c>`
    case 4:
      return `<c r="${addr}"><v>${(row * 13 + 3) % 50000}</v></c>`
    case 5:
      return `<c r="${addr}"><v>${(((row * 29 + 5) % 50000) / 9).toFixed(3)}</v></c>`
    case 6:
      return `<c r="${addr}"><v>${(row * 43 + 9) % 100000}</v></c>`
    case 7:
      return `<c r="${addr}"><v>${(((row * 19 + 1) % 100000) / 11).toFixed(3)}</v></c>`
    case 8:
      return `<c r="${addr}"><v>${row % 20000}</v></c>`
    case 9:
      return `<c r="${addr}"><v>${(((row * 23 + 4) % 100000) / 13).toFixed(3)}</v></c>`
    case 10:
      return `<c r="${addr}" t="inlineStr"><is><t>${REGIONS[(row + col) % REGIONS.length]}</t></is></c>`
    case 11: {
      const sku = `SKU-${String((row * 37 + col * 11) % 50000).padStart(6, '0')}`
      return `<c r="${addr}" t="inlineStr"><is><t>${sku}</t></is></c>`
    }
    case 12: {
      const text = NOTES[(row + col) % NOTES.length]
      return `<c r="${addr}" t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(text)}</t></is></c>`
    }
    case 13: {
      if (row % 23 === 0) {
        return `<c r="${addr}" t="inlineStr"><is><t xml:space="preserve"></t></is></c>`
      }
      const text = `描述-${(row + col) % 997}`
      return `<c r="${addr}" t="inlineStr"><is><t>${text}</t></is></c>`
    }
    case 14:
      return `<c r="${addr}" t="b"><v>${row % 2 === 0 ? 1 : 0}</v></c>`
    case 15:
      return `<c r="${addr}"${style}><v>${45000 + (row % 3000)}</v></c>`
    case 16:
      switch ((row + col) % 6) {
        case 0:
          return `<c r="${addr}"${style}><v>${row % 1000}</v></c>`
        case 1:
          return `<c r="${addr}"${style} t="inlineStr"><is><t>文本-${row % 500}</t></is></c>`
        case 2:
          return `<c r="${addr}"${style} t="b"><v>${row % 2 === 0 ? 1 : 0}</v></c>`
        case 3:
          return `<c r="${addr}"${style} t="e"><v>#DIV/0!</v></c>`
        case 4:
          return `<c r="${addr}"${style}><v>${row * 0.5}</v></c>`
        default:
          return `<c r="${addr}"${style} t="inlineStr"><is><t>混合</t></is></c>`
      }
    case 17:
      if (row % 8 === 0) {
        return `<c r="${addr}"><f>C${row + 1}+1</f><v>${row % 1000}</v></c>`
      }
      return `<c r="${addr}"><v>${row % 1000}</v></c>`
    case 18:
      if (row % 11 === 0) {
        return `<c r="${addr}"><f>SUM(A${row + 1}:A${row + 5})</f></c>`
      }
      return `<c r="${addr}"><v>${(((row * 13) % 10000) / 4).toFixed(2)}</v></c>`
    case 19:
      return `<c r="${addr}" t="inlineStr"><is><t>${CHANNELS[(Math.floor(row / 5) + col) % CHANNELS.length]}</t></is></c>`
    default:
      return `<c r="${addr}"><v>${row}</v></c>`
  }
}

export async function generateMaterializationXlsx(outPath, options = {}) {
  const rows = Math.max(1, Math.floor(options.rows ?? 10_000))
  const cols = Math.max(1, Math.floor(options.cols ?? 20))
  const dataset = ['strings', 'rich'].includes(options.dataset) ? options.dataset : 'mixed'
  const startedAt = Date.now()
  await mkdir(dirname(resolve(outPath)), { recursive: true })
  const stream = createWriteStream(outPath)
  let zipError = null
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      zipError = error
      stream.destroy(error)
      return
    }
    if (chunk && chunk.byteLength > 0) stream.write(Buffer.from(chunk))
    if (final) stream.end()
  })
  const finished = new Promise((resolveDone, rejectDone) => {
    stream.once('finish', resolveDone)
    stream.once('error', rejectDone)
  })
  const waitDrain = () =>
    new Promise((resolveDrain, rejectDrain) => {
      if (zipError) return rejectDrain(zipError)
      const cleanup = () => {
        stream.off('drain', onDrain)
        stream.off('error', onError)
      }
      const onDrain = () => {
        cleanup()
        resolveDrain()
      }
      const onError = (error) => {
        cleanup()
        rejectDrain(error)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
    })
  const writeZip = async (file, text, final = false) => {
    if (zipError) throw zipError
    file.push(typeof text === 'string' ? strToU8(text) : text, final)
    if (stream.writableNeedDrain) await waitDrain()
  }
  const addStatic = (name, text) => {
    const file = new ZipDeflate(name, { level: 6 })
    zip.add(file)
    file.push(strToU8(text), true)
  }

  addStatic('[Content_Types].xml', contentTypes())
  addStatic(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
  )
  addStatic(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
  )
  addStatic(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>',
  )
  addStatic(
    'xl/styles.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
      '<borders count="1"><border/></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '</cellXfs>' +
      '</styleSheet>',
  )

  const sheet = new ZipDeflate('xl/worksheets/sheet1.xml', { level: 3 })
  zip.add(sheet)
  await writeZip(sheet, sheetXmlHeader(rows, cols), false)
  const letters = []
  for (let ci = 0; ci < cols; ci += 1) letters.push(columnLabel(ci))
  const batchSize = 2000
  let pending = ''
  for (let row = 0; row < rows; row += 1) {
    const rowNumber = row + 1
    let rowXml = `<row r="${rowNumber}">`
    for (let col = 0; col < cols; col += 1) {
      const addr = `${letters[col]}${rowNumber}`
      rowXml += cellXml(addr, dataset, col, row)
    }
    rowXml += '</row>'
    pending += rowXml
    if (rowNumber % batchSize === 0) {
      await writeZip(sheet, pending, false)
      pending = ''
    }
    if (zipError) throw zipError
  }
  if (pending) await writeZip(sheet, pending, false)
  await writeZip(sheet, '</sheetData></worksheet>', true)
  zip.end()
  await finished
  const bytes = (await (await import('node:fs/promises')).stat(outPath)).size
  return {
    ms: Date.now() - startedAt,
    rows,
    cols,
    bytes,
    dataset,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const value = (name, fallback) => {
    const at = args.indexOf(name)
    return at >= 0 && args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : fallback
  }
  const out = value('--out', '')
  if (!out) {
    console.error('usage: generate-materialization-xlsx.mjs --out <file.xlsx> [--rows N] [--cols N] [--dataset mixed|strings]')
    process.exit(1)
  }
  const info = await generateMaterializationXlsx(out, {
    rows: Number(value('--rows', 500000)),
    cols: Number(value('--cols', 20)),
    dataset: value('--dataset', 'mixed'),
  })
  console.log(JSON.stringify(info, null, 2))
}
