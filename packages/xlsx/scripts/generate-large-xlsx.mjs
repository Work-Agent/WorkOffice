#!/usr/bin/env node
// ─── 大工作簿生成器（流式写 zip，生成器自己也不 OOM）────────────────────
//
// 用法：
//   node scripts/generate-large-xlsx.mjs --out big.xlsx --rows 500000 --cols 10
//
// 生成极简 xlsx（单表 S）：数值格 (行*31 + 列*7) % 100000，最后一行最后一列是
// `needle-<rows>`（给 find/grep 用）。sheet XML 边生成边 deflate 进 Zip，
// 不把整份 XML 拼成一个 JS 字符串；可供基准脚本与 gated 大文件测试复用。

import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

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

export async function generateLargeXlsx(outPath, options = {}) {
  const dataRows = Math.max(1, Math.floor(options.rows ?? 10_000))
  const header = Array.isArray(options.header) ? options.header.map(String) : null
  const cols = Math.max(1, Math.floor(options.cols ?? 10), header ? header.length : 0)
  const totalRows = header ? dataRows + 1 : dataRows
  const startedAt = Date.now()
  await mkdir(dirname(resolve(outPath)), { recursive: true })
  const stream = createWriteStream(outPath)
  let zipError = null
  let finished = false
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      zipError = error
      stream.destroy(error)
      return
    }
    if (chunk && chunk.byteLength > 0) stream.write(Buffer.from(chunk))
    if (final) {
      finished = true
      stream.end()
    }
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
  const writeChunk = async (file, text, final = false) => {
    if (zipError) throw zipError
    const bytes = typeof text === 'string' ? strToU8(text) : text
    file.push(bytes, final)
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
      '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
      '</styleSheet>',
  )

  const sheet = new ZipDeflate('xl/worksheets/sheet1.xml', { level: 6 })
  zip.add(sheet)
  await writeChunk(sheet, sheetXmlHeader(totalRows, cols), false)
  const letters = []
  for (let ci = 0; ci < cols; ci += 1) letters.push(columnLabel(ci))
  const batchSize = 2000
  let pending = ''
  if (header) {
    const cells = []
    for (let ci = 0; ci < cols; ci += 1) {
      const addr = `${letters[ci]}1`
      cells.push(
        `<c r="${addr}" t="inlineStr"><is><t>${escapeXmlText(header[ci] ?? `c${ci}`)}</t></is></c>`,
      )
    }
    pending += `<row r="1">${cells.join('')}</row>`
  }
  for (let r = 1; r <= dataRows; r += 1) {
    const rowNumber = header ? r + 1 : r
    const cells = []
    for (let ci = 0; ci < cols; ci += 1) {
      const addr = `${letters[ci]}${rowNumber}`
      if (rowNumber === totalRows && ci === cols - 1) {
        cells.push(`<c r="${addr}" t="inlineStr"><is><t>needle-${rowNumber}</t></is></c>`)
      } else {
        cells.push(`<c r="${addr}"><v>${(r * 31 + ci * 7) % 100000}</v></c>`)
      }
    }
    pending += `<row r="${rowNumber}">${cells.join('')}</row>`
    if (rowNumber % batchSize === 0) {
      await writeChunk(sheet, pending, false)
      pending = ''
    }
  }
  if (pending) await writeChunk(sheet, pending, false)
  await writeChunk(sheet, '</sheetData></worksheet>', true)
  zip.end()

  await new Promise((resolveDone, rejectDone) => {
    stream.once('finish', resolveDone)
    stream.once('error', rejectDone)
    if (finished) {
      // finished 可能先于 finish 事件；仍等 close/finish 落盘
    }
  })
  const info = await import('node:fs/promises').then((mod) => mod.stat(outPath))
  return {
    outPath,
    rows: totalRows,
    dataRows,
    cols,
    bytes: info.size,
    ms: Date.now() - startedAt,
  }
}

function parseArgs(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
  }
  return {
    out: value('--out', 'large.xlsx'),
    rows: Number(value('--rows', '10000')),
    cols: Number(value('--cols', '10')),
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (invokedPath === import.meta.url) {
  const args = parseArgs(process.argv.slice(2))
  const result = await generateLargeXlsx(args.out, { rows: args.rows, cols: args.cols })
  console.log(
    `generated ${result.outPath}: ${result.rows}×${result.cols}, ` +
      `${(result.bytes / 1048576).toFixed(1)} MB, ${result.ms} ms`,
  )
}
