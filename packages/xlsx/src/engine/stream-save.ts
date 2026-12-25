// ─── 大表流式保存（Rust stream_patch 路径）──────────────────────────────
//
// 1M 行的 sheet XML 解压后几百 MB：JS 侧 `planCellEditsToXlsx` 需要把整份
// 工作表读成字符串再重建（V8 字符串上限 ~512MiB + 主进程内存爆）。这里在
// 「目标 sheet 解压体积超过阈值 + 请求只包含纯单元格值/公式编辑」时改走
// Rust `save_archive` 的 `stream_patches`：JS 只生成「行 → 单元格 XML」补丁
// 程序（stream_patch.rs 的 StreamPatchProgram），Rust 逐行拼接，内存 = 一行
// + 一个 IO 块，未改动区域逐字节保留。
//
// 不满足条件（样式/富文本/结构操作/多类变更/共享公式工作表/清空格等）返回
// null，回落到原有 gateway 路径（保持既有语义与测试基线）。

import { randomUUID } from 'node:crypto'
import { copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { spillsDynamicArray, withFutureFunctionMarkers } from '@genoffice/xlsx-gateway/gateway/future-functions'
import { encodeXlsxEscapes } from '@genoffice/xlsx-gateway/gateway/xlsx-escapes'

import type { XlsxSaveRequest } from '../shared/save-request'
import {
  driftedEntriesFromPaths,
  listZipPartsFromPath,
  openZipPartStream,
  readZipPartTextFromPath,
} from '../shared/zip-raw'
import { CommandError, invalid } from './errors'
import { limits } from './limits'
import type { XlsxFile } from './ref'
import type { EngineTransport } from './transport'

export interface StreamSaveResult {
  /** 输出 xlsx 的宿主路径（在 engine.tempDir 内；调用方负责原子落盘后清理）。 */
  outputHostPath: string
  /** 需要调用方在落盘完成后从 engine.tempDir 删除的临时文件名。 */
  tempNames: string[]
  applied: number
  notices: string[]
  touchedEntries: string[]
}

function attrOf(attributes: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1]
}

function decodeXmlText(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function escapeXmlText(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeCellText(input: string): string {
  return escapeXmlText(encodeXlsxEscapes(input))
}

function columnLabel(index: number): string {
  let label = ''
  let value = index + 1
  while (value > 0) {
    const rem = (value - 1) % 26
    label = String.fromCharCode(65 + rem) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

function isEmptyRequestValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === false) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0
  return false
}

interface PlainEdit {
  sheetName: string
  row: number
  column: number
  cell: { value?: unknown; formula?: string; rawValue?: unknown }
}

function plainEditOf(raw: unknown): PlainEdit | null {
  if (!raw || typeof raw !== 'object') return null
  const edit = raw as Record<string, any>
  if (typeof edit['sheetName'] !== 'string' || !edit['sheetName']) return null
  if (!Number.isInteger(edit['row']) || edit['row'] < 0 || edit['row'] >= 1_048_576) return null
  if (!Number.isInteger(edit['column']) || edit['column'] < 0 || edit['column'] >= 16_384)
    return null
  if (edit['writeValue'] !== true) return null
  if (edit['style'] !== undefined && edit['style'] !== null) return null
  if (edit['styleReset'] === true) return null
  if (Array.isArray(edit['rich']) && edit['rich'].length > 0) return null
  const cell = edit['cell']
  if (!cell || typeof cell !== 'object') return null
  const formula = typeof cell.formula === 'string' && cell.formula.length > 0 ? cell.formula : undefined
  if (!formula) {
    // 清空格（value null）在 stream_patch 里无法表达「删除 cell」：回落旧路径。
    if (cell.value === null || cell.value === undefined) return null
  }
  return {
    sheetName: edit['sheetName'],
    row: edit['row'],
    column: edit['column'],
    cell: {
      value: cell.value,
      ...(formula === undefined ? {} : { formula }),
      rawValue: cell.rawValue,
    },
  }
}

function serializeCellXml(
  address: string,
  cell: PlainEdit['cell'],
  styleIndex: string | undefined,
): string {
  const style = styleIndex === undefined ? '' : ` s="${styleIndex}"`
  if (typeof cell.formula === 'string' && cell.formula.length > 0) {
    const formula = cell.formula.replace(/^=/, '')
    const text = escapeXmlText(withFutureFunctionMarkers(formula))
    const ref = spillsDynamicArray(formula) ? address : undefined
    const f = ref === undefined ? `<f>${text}</f>` : `<f t="array" ref="${ref}">${text}</f>`
    return `<c r="${address}"${style}>${f}</c>`
  }
  const value = cell.value
  if (typeof value === 'string')
    return `<c r="${address}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeCellText(value)}</t></is></c>`
  if (typeof value === 'boolean')
    return `<c r="${address}"${style} t="b"><v>${value ? 1 : 0}</v></c>`
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return `<c r="${address}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeCellText(String(value))}</t></is></c>`
    return `<c r="${address}"${style}><v>${value}</v></c>`
  }
  return `<c r="${address}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeCellText(String(value))}</t></is></c>`
}

function resolveWorksheetTarget(target: string): string {
  const clean = target.replace(/\\/g, '/')
  if (clean.startsWith('/')) return clean.slice(1)
  const parts = `xl/${clean}`.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return out.join('/')
}

async function worksheetPaths(sourcePath: string): Promise<Map<string, string>> {
  const workbookXml = await readZipPartTextFromPath(sourcePath, 'xl/workbook.xml')
  const relsXml = await readZipPartTextFromPath(sourcePath, 'xl/_rels/workbook.xml.rels')
  if (!workbookXml || !relsXml) return new Map()
  const targets = new Map<string, string>()
  for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0]
    const id = attrOf(tag, 'Id')
    const type = attrOf(tag, 'Type') ?? ''
    const target = attrOf(tag, 'Target')
    if (!id || !target) continue
    if (!type.endsWith('/worksheet')) continue
    targets.set(id, resolveWorksheetTarget(decodeXmlText(target)))
  }
  const out = new Map<string, string>()
  for (const match of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = match[0]
    const name = attrOf(tag, 'name')
    const rid = attrOf(tag, 'r:id') ?? attrOf(tag, 'id')
    if (!name || !rid) continue
    const path = targets.get(rid)
    if (path) out.set(decodeXmlText(name), path)
  }
  return out
}

/**
 * 流式扫描工作表 XML：收集被编辑单元格的 `s`（样式索引）并检测是否存在
 * 共享公式（`<f t="shared">`）。共享公式未做 follower 展开，命中就回落旧路径。
 */
async function scanCells(
  sourcePath: string,
  part: string,
  targets: Set<string>,
): Promise<{ styles: Map<string, string>; hasSharedFormula: boolean }> {
  const styles = new Map<string, string>()
  const remaining = new Set(targets)
  let hasSharedFormula = false
  const stream = await openZipPartStream(sourcePath, part)
  if (!stream) return { styles, hasSharedFormula }
  const decoder = new TextDecoder('utf-8')
  let tail = ''
  try {
    for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      const text = decoder.decode(bytes, { stream: true })
      const combined = tail + text
      const lastGt = combined.lastIndexOf('>')
      if (lastGt < 0) {
        tail = combined.slice(-16384)
        continue
      }
      const complete = combined.slice(0, lastGt + 1)
      tail = combined.slice(lastGt + 1).slice(-16384)
      if (complete.includes('shared') && /<f\b[^>]*\bt="shared"/.test(complete))
        hasSharedFormula = true
      if (remaining.size > 0) {
        for (const match of complete.matchAll(/<c\b[^>]*>/g)) {
          const tag = match[0]
          const r = attrOf(tag, 'r')
          if (!r || !remaining.has(r)) continue
          const s = attrOf(tag, 's')
          if (s !== undefined) styles.set(r, s)
          remaining.delete(r)
        }
      }
    }
  } finally {
    stream.destroy()
  }
  return { styles, hasSharedFormula }
}

/**
 * 尝试走流式行补丁保存。不满足条件返回 null（调用方回落原 gateway 路径）。
 */
export async function tryStreamPatchSave(
  file: XlsxFile,
  request: XlsxSaveRequest,
  engine: EngineTransport,
  sourcePath: string,
): Promise<StreamSaveResult | null> {
  const editsRaw = (request as { edits?: unknown }).edits
  if (!Array.isArray(editsRaw) || editsRaw.length === 0) return null
  // 只接受「纯单元格编辑」请求：其它任何非空字段都回落 gateway 保证语义。
  for (const [key, value] of Object.entries(request as unknown as Record<string, unknown>)) {
    if (key === 'edits') continue
    if (!isEmptyRequestValue(value)) return null
  }
  const edits: PlainEdit[] = []
  for (const raw of editsRaw) {
    const edit = plainEditOf(raw)
    if (!edit) return null
    edits.push(edit)
  }
  const lim = limits()
  if (edits.length > lim.maxStreamPatchCells)
    throw new CommandError(
      'command.too-large',
      `保存补丁 ${edits.length} 格超过上限 ${lim.maxStreamPatchCells} 格：请分批保存或缩小改动范围。`,
    )

  const sheetPaths = await worksheetPaths(sourcePath)
  if (sheetPaths.size === 0) return null
  let partMeta: Awaited<ReturnType<typeof listZipPartsFromPath>>
  try {
    partMeta = await listZipPartsFromPath(sourcePath)
  } catch {
    return null
  }

  const editsBySheet = new Map<string, PlainEdit[]>()
  for (const edit of edits) {
    const list = editsBySheet.get(edit.sheetName) ?? []
    list.push(edit)
    editsBySheet.set(edit.sheetName, list)
  }
  // 只有目标 sheet XML 解压体积超阈值时才值得走流式补丁（小表走原路径，输出更紧凑）。
  let anyExceeds = false
  for (const sheetName of editsBySheet.keys()) {
    const part = sheetPaths.get(sheetName)
    const meta = part ? partMeta.get(part) : undefined
    if (!part || !meta) return null
    if (meta.uncompressedSize > lim.maxInlinePatchPartBytes) anyExceeds = true
  }
  if (!anyExceeds) return null

  const runId = randomUUID().slice(0, 8)
  const tempNames: string[] = []
  const touchedEntries: string[] = []
  const streamPatches: Array<{ name: string; patchPath: string }> = []
  try {
    let index = 0
    for (const [sheetName, sheetEdits] of editsBySheet) {
      const part = sheetPaths.get(sheetName)
      if (!part) return null
      const targets = new Set(sheetEdits.map((e) => `${columnLabel(e.column)}${e.row + 1}`))
      const scanned = await scanCells(sourcePath, part, targets)
      if (scanned.hasSharedFormula) return null

      const rowMap = new Map<number, Map<number, string>>()
      let cellCount = 0
      for (const edit of sheetEdits) {
        const address = `${columnLabel(edit.column)}${edit.row + 1}`
        const xml = serializeCellXml(address, edit.cell, scanned.styles.get(address))
        if (!xml) return null
        const rowNumber = edit.row + 1
        const colNumber = edit.column + 1
        const cols = rowMap.get(rowNumber) ?? new Map<number, string>()
        cols.set(colNumber, xml)
        rowMap.set(rowNumber, cols)
        cellCount += 1
        if (cellCount > lim.maxStreamPatchCells)
          throw new CommandError(
            'command.too-large',
            `保存补丁超过上限 ${lim.maxStreamPatchCells} 格：请分批保存。`,
          )
      }
      const rows = [...rowMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([rowNumber, cols]) => ({
          row: rowNumber,
          cells: [...cols.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([col, xml]) => ({ col, xml })),
        }))
      const patchName = `stream-patch-${runId}-${index}.json`
      index += 1
      const patchGuest = await engine.writeTemp(patchName, JSON.stringify({ rows }))
      tempNames.push(patchName)
      streamPatches.push({ name: part, patchPath: patchGuest })
      touchedEntries.push(part)
    }

    const sourceName = `stream-save-${runId}-src.xlsx`
    const targetName = `stream-save-${runId}-out.xlsx`
    await copyFile(sourcePath, join(engine.tempDir, sourceName))
    tempNames.push(sourceName, targetName)

    await engine.invoke({
      version: 1,
      requestId: `stream-save-${runId}`,
      command: 'save_archive',
      sourcePath: engine.guestPath(sourceName),
      targetPath: engine.guestPath(targetName),
      replacements: [],
      removals: [],
      additions: [],
      streamPatches,
    })

    const outputHostPath = join(engine.tempDir, targetName)
    const drifted = await driftedEntriesFromPaths(sourcePath, outputHostPath, touchedEntries)
    if (drifted.length > 0)
      throw new CommandError(
        'command.invalid',
        `流式保存改动了未涉及的 ZIP 条目：${drifted.slice(0, 5).join(', ')}`,
      )
    return {
      outputHostPath,
      tempNames,
      applied: edits.length,
      notices: ['recalc-skipped:大表流式保存（保留文件缓存值；公式由 Excel 打开时重算）'],
      touchedEntries,
    }
  } catch (error) {
    for (const name of tempNames) {
      await rm(join(engine.tempDir, name), { force: true }).catch(() => undefined)
    }
    if (error instanceof CommandError) throw error
    invalid(`流式保存失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
