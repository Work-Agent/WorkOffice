import { strFromU8, unzipSync } from 'fflate'
import type { MergeDataSource } from '../../shared/ipc'
import { uniqueFieldNames } from './csv-source'

/**
 * The first worksheet of an .xlsx/.xlsm as a mail-merge source.
 *
 * Values are the file's cached results (`<v>`), not formulas: a recipient list
 * is data, and a formula that references another workbook would not resolve
 * here. Dates stay as the file's serial numbers; this is the same read-only
 * view the sheet importer uses for a recipient list.
 */

const textOf = (path: string, zip: Record<string, Uint8Array>): string => {
  const file = zip[path]
  return file ? strFromU8(file) : ''
}

const decodeXml = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

const textNodes = (xml: string): string =>
  [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1] ?? '')).join('')

const relIdOf = (attrs: string): string => /\br:id="([^"]*)"/.exec(attrs)?.[1] ?? ''

const columnOf = (ref: string): number => {
  const letters = /^([A-Z]+)/i.exec(ref)?.[1]?.toUpperCase() ?? ''
  let column = 0
  for (const ch of letters) column = column * 26 + (ch.charCodeAt(0) - 64)
  return Math.max(0, column - 1)
}

const cellText = (attrs: string, body: string, shared: readonly string[]): string => {
  const type = /\bt="([^"]*)"/.exec(attrs)?.[1] ?? ''
  if (type === 'inlineStr') return textNodes(body)
  const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
  if (type === 's') {
    const index = Number(value)
    return Number.isInteger(index) ? (shared[index] ?? '') : ''
  }
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE'
  return decodeXml(value)
}

function firstSheetPath(zip: Record<string, Uint8Array>): string {
  const workbook = textOf('xl/workbook.xml', zip)
  const sheet = /<sheet\b([^>]*?)\/?>/.exec(workbook)?.[1] ?? ''
  const rid = relIdOf(sheet)
  const rels = textOf('xl/_rels/workbook.xml.rels', zip)
  if (rid) {
    for (const match of rels.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const attrs = match[1] ?? ''
      if (/\bId="([^"]*)"/.exec(attrs)?.[1] !== rid) continue
      const target = /\bTarget="([^"]*)"/.exec(attrs)?.[1] ?? ''
      if (target) return target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
    }
  }
  return 'xl/worksheets/sheet1.xml'
}

function sheetRows(xml: string, shared: readonly string[]): string[][] {
  const rows: string[][] = []
  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNumber = Number(/\br="(\d+)"/.exec(rowMatch[1] ?? '')?.[1] ?? rows.length + 1)
    const cells: string[] = []
    for (const cellMatch of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1] ?? ''
      const ref = /\br="([^"]*)"/.exec(attrs)?.[1] ?? ''
      const column = columnOf(ref)
      cells[column] = cellText(attrs, cellMatch[2] ?? '', shared)
    }
    rows[Math.max(0, rowNumber - 1)] = Array.from(cells, (value) => value ?? '')
  }
  return rows.filter((row) => row.some((cell) => cell.trim() !== ''))
}

export function xlsxToDataSource(
  bytes: Uint8Array,
  name = '工作簿',
): { ok: true; source: MergeDataSource } | { ok: false; error: string } {
  try {
    const zip = unzipSync(bytes)
    const sharedXml = textOf('xl/sharedStrings.xml', zip)
    const shared = [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) =>
      textNodes(m[1] ?? ''),
    )
    const rows = sheetRows(textOf(firstSheetPath(zip), zip), shared)
    if (rows.length === 0) return { ok: false, error: 'empty' }
    const fields = uniqueFieldNames(rows[0] ?? [])
    if (rows.length === 1) return { ok: false, error: 'no-records' }
    const records = rows.slice(1).map((row) => {
      const record: Record<string, string> = {}
      fields.forEach((field, index) => {
        record[field] = row[index] ?? ''
      })
      return record
    })
    return { ok: true, source: { path: '', name, fields, records } }
  } catch {
    return { ok: false, error: 'unreadable' }
  }
}
