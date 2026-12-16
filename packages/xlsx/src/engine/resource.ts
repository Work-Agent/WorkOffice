import type { ResourceAdapter } from '@work-studio/sdk'
import { searchProjection, type SearchProjectionOptions } from '../../../../shared/search-projection'
import { resourceWorker } from '../../../../shared/resource-worker'

import { hashOfFile } from './hash'
import { loadView, tsParseBudget } from './read'
import { cellText, findCells, type WorkbookView } from '../shared/workbook'
import { cellLocator } from '../shared/search-location'
import { assertXlsxFile, tierOf } from './ref'
import { wasmFindCells, wasmSession } from './wasm-read'
import { formatAddress } from '@genoffice/xlsx-gateway/domain/cell-address'

function* searchableCells(view: WorkbookView) {
  for (const sheet of view.sheets) {
    for (const [address, cell] of Object.entries(sheet.cells)) {
      const value = cellText({ ...cell, formula: undefined })
      const text = [value, cell.formula].filter(Boolean).join('\n')
      if (text) yield { locator: cellLocator(sheet.name, address), text }
    }
  }
}

export const xlsxResource: ResourceAdapter = {
  ls: async () => [],
  find: async () => [],
  grep: (ref, query) => xlsxResourcesWorker.request({ type: 'grep', ref, query }),
  read: async (ref, options?: SearchProjectionOptions) => {
    if (options?.searchIndex) return xlsxResourcesWorker.request({ type: 'index', ref })
    const file = await assertXlsxFile(ref)
    return [
      {
        locator: 'xlsx:file',
        ref,
        name: file.name,
        size: file.size,
        mtime: file.mtime,
        hash: await hashOfFile(file),
        tier: tierOf(file.size),
      },
    ]
  },
  open: async (ref, locator) => ({ ref, ...(locator ? { locator } : {}) }),
}

/** 大文件（不走整包 TS 解析）的内容检索：wasm 分页 find_cells。 */
async function grepLarge(
  file: Awaited<ReturnType<typeof assertXlsxFile>>,
  hash: string,
  query: string,
): Promise<Array<{ sheet: string; address: string; text: string }> | null> {
  const battery = await wasmSession(file, hash)
  if (!battery) return null
  const nameById = new Map((battery.meta.sheets ?? []).map((sheet) => [sheet.id, sheet.name]))
  const hits: Array<{ sheet: string; address: string; text: string }> = []
  let cursor: { sheetId: string; row: number; column: number } | undefined
  for (let page = 0; page < 8 && hits.length < 100; page += 1) {
    let result = await wasmFindCells(file, hash, {
      query,
      ...(cursor === undefined ? {} : { resumeAt: cursor }),
      limit: 101 - hits.length,
    })
    if (!result) return null
    let waited = 0
    while (!result.indexingComplete && !result.complete && waited < 20) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      waited += 1
      const retried = await wasmFindCells(file, hash, {
        query,
        ...(cursor === undefined ? {} : { resumeAt: cursor }),
        limit: 101 - hits.length,
      })
      if (!retried) break
      result = retried
    }
    for (const match of result.matches) {
      const sheet = nameById.get(match.sheetId) ?? match.sheetId
      const address = formatAddress(match.row, match.column)
      const text = match.valueText ?? (match.value == null ? '' : String(match.value)) ?? ''
      hits.push({ sheet, address, text: text || match.formulaText || '' })
      if (hits.length >= 100) break
    }
    if (result.complete || !result.nextCursor) break
    cursor = result.nextCursor
  }
  return hits
}

export const xlsxResourcesWorker = resourceWorker<
  { type: 'index'; ref: string } | { type: 'grep'; ref: string; query: string },
  Awaited<ReturnType<ResourceAdapter['read']>>
>(import.meta.url, async (input) => {
  const file = await assertXlsxFile(input.ref)
  const budget = await tsParseBudget(file)
  if (budget.exceeded) {
    // 大文件：绝不让 fast-xml-parser 在主/工作线程里解析整包（500 万格 ≈ 332 s / 2.7 GB）。
    if (input.type === 'index') {
      return [
        {
          type: 'note',
          ref: file.ref,
          locator: 'xlsx:file',
          text: `工作簿过大（${budget.detail}）：未建立全文索引；请在页面内查找，或用 xlsx.read find`,
        },
      ]
    }
    const hash = budget.hash ?? (await hashOfFile(file))
    const hits = await grepLarge(file, hash, input.query)
    if (!hits)
      throw new Error(`工作簿过大（${budget.detail}），且 wasm 引擎不可用：无法检索；请在页面内查找`)
    const items = hits.slice(0, 100).map((hit) => ({
      type: 'cell',
      ref: file.ref,
      name: file.name,
      locator: cellLocator(hit.sheet, hit.address),
      sheet: hit.sheet,
      address: hit.address,
      snippet: hit.text.slice(0, 240),
      hash,
    }))
    return hits.length >= 100
      ? [
          ...items,
          {
            type: 'note',
            ref: file.ref,
            locator: 'xlsx:file',
            truncated: true,
            text: '仅返回前 100 个单元格匹配',
          },
        ]
      : items
  }
  const entry = await loadView(file)
  if (input.type === 'index') {
    return [{ locator: 'xlsx:file', ...searchProjection(searchableCells(entry.view)) }]
  }
  const { hits, truncated } = findCells(entry.view, input.query, { limit: 100 })
  const items = hits.map((hit) => ({
    type: 'cell',
    ref: file.ref,
    name: file.name,
    locator: cellLocator(hit.sheet, hit.address),
    sheet: hit.sheet,
    address: hit.address,
    snippet: hit.text.slice(0, 240),
    hash: entry.hash,
  }))
  return truncated ? [...items, {
    type: 'note', ref: file.ref, locator: 'xlsx:file',
    truncated: true, text: '仅返回前 100 个单元格匹配',
  }] : items
})
