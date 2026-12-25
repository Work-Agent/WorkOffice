// ─── CSV → XLSX 基线（快速流式归档器）─────────────────────────────────
//
// 大 CSV 打开/排序后重建基线都要把整张表写成 xlsx。之前走 JSZip 的 JS
// deflate：15 MB CSV 的写阶段约 10 s（原生 zlib 只要 ~1 s），是打开与
// 排序后刷新的主要耗时。这里用 Node 原生 zlib 流式压缩 worksheet XML，
// 其余小部件直接 deflateRawSync，按 ZIP 结构拼出单文件基线。
//
// 语义与 `csv-import-xlsx.ts` 的 `csvToXlsxBufferForOpen` 保持一致：
// 同一个 `csvGridShape` + `csvRows` + `worksheetXmlChunks`（数值推断、转义、
// 行列上限都复用同一套实现），只是归档器换成了原生压缩。

import { Buffer } from 'node:buffer'
import { deflateRawSync, createDeflateRaw, crc32 } from 'node:zlib'

import {
  csvGridShape,
  csvRows,
  escapeXml,
  worksheetXmlChunks,
  type CsvImportOptions,
} from '@genoffice/xlsx-gateway/gateway/csv-import'
import { DEFAULT_THEME_XML } from '@genoffice/xlsx-gateway/gateway/xlsx-default-theme'
import { MINIMAL_STYLESHEET_XML } from '@genoffice/xlsx-gateway/gateway/xlsx-default-styles'
import { validateSheetName } from '@genoffice/xlsx-gateway/gateway/xlsx-sheets'

interface ZipInput {
  readonly name: string
  readonly compressed: Buffer
  readonly rawSize: number
  readonly checksum: number
}

function staticEntry(name: string, xml: string): ZipInput {
  const raw = Buffer.from(xml, 'utf8')
  return {
    name,
    compressed: deflateRawSync(raw),
    rawSize: raw.length,
    checksum: crc32(raw),
  }
}

/** 流式压缩 worksheet XML：逐块更新 CRC，按 256KB 批量写入原生 deflate 流。 */
async function worksheetEntry(
  rows: Iterable<readonly string[]>,
  shape: { rows: number; columns: number },
  options?: CsvImportOptions,
): Promise<ZipInput> {
  const name = 'xl/worksheets/sheet1.xml'
  const deflate = createDeflateRaw()
  const compressedParts: Buffer[] = []
  let streamError: Error | null = null
  deflate.on('data', (chunk: Buffer) => compressedParts.push(chunk))
  deflate.on('error', (error: Error) => {
    streamError = error
  })
  const finished = new Promise<void>((resolve, reject) => {
    deflate.on('end', () => resolve())
    deflate.on('error', reject)
  })
  let checksum = 0
  let rawSize = 0
  let pending = ''
  const writeChunk = async (text: string): Promise<void> => {
    const buffer = Buffer.from(text, 'utf8')
    rawSize += buffer.length
    checksum = crc32(buffer, checksum)
    if (!deflate.write(buffer)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          deflate.off('error', onError)
          resolve()
        }
        const onError = (error: Error): void => {
          deflate.off('drain', onDrain)
          reject(error)
        }
        deflate.once('drain', onDrain)
        deflate.once('error', onError)
      })
    }
    if (streamError) throw streamError
  }
  const chunks = worksheetXmlChunks(rows, shape, {
    onRow: (rowsWritten) => {
      options?.onProgress?.({
        phase: 'write',
        fraction: Math.min(rowsWritten / Math.max(shape.rows, 1), 1),
      })
    },
  })
  for (const chunk of chunks) {
    pending += chunk
    if (pending.length >= 256 * 1024) {
      await writeChunk(pending)
      pending = ''
    }
  }
  if (pending !== '') await writeChunk(pending)
  deflate.end()
  await finished
  return {
    name,
    compressed: Buffer.concat(compressedParts),
    rawSize,
    checksum,
  }
}

/** 把已压缩的条目按标准 ZIP（无 ZIP64）结构拼成一个 Buffer。 */
function assembleZip(entries: readonly ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  // 固定 1980-01-01 00:00（DOS 时间 0 / 日期 0x21），保证同一输入字节稳定。
  const dosTime = 0
  const dosDate = 0x21
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(entry.checksum >>> 0, 14)
    local.writeUInt32LE(entry.compressed.length, 18)
    local.writeUInt32LE(entry.rawSize, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, entry.compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(entry.checksum >>> 0, 16)
    central.writeUInt32LE(entry.compressed.length, 20)
    central.writeUInt32LE(entry.rawSize, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += 30 + name.length + entry.compressed.length
  }
  const central = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, central, eocd])
}

export async function csvToXlsxBufferFast(
  csvText: string,
  sheetName = 'Sheet1',
  delimiter = ',',
  options?: CsvImportOptions,
): Promise<{ buffer: Buffer; empty: boolean }> {
  validateSheetName(sheetName)
  const shape = csvGridShape(csvText, delimiter, options)
  const xml = (text: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${text}`
  const entries: ZipInput[] = [
    staticEntry(
      '[Content_Types].xml',
      xml(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          '</Types>',
      ),
    ),
    staticEntry(
      '_rels/.rels',
      xml(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
      ),
    ),
    staticEntry(
      'xl/workbook.xml',
      xml(
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
    ),
    staticEntry(
      'xl/_rels/workbook.xml.rels',
      xml(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
          '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '</Relationships>',
      ),
    ),
    staticEntry('xl/theme/theme1.xml', DEFAULT_THEME_XML),
    staticEntry('xl/styles.xml', MINIMAL_STYLESHEET_XML),
    await worksheetEntry(csvRows(csvText, delimiter), shape, options),
  ]
  return { buffer: assembleZip(entries), empty: shape.rows === 0 }
}
