import type { ResourceAdapter } from '@work-studio/sdk'
import { searchProjection, type SearchProjectionOptions } from '../../../../shared/search-projection'
import { resourceWorker } from '../../../../shared/resource-worker'

import { hashOfFile } from './hash'
import { loadView } from './read'
import { cellText, findCells, type WorkbookView } from '../shared/workbook'
import { cellLocator } from '../shared/search-location'
import { assertXlsxFile, tierOf } from './ref'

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

export const xlsxResourcesWorker = resourceWorker<
  { type: 'index'; ref: string } | { type: 'grep'; ref: string; query: string },
  Awaited<ReturnType<ResourceAdapter['read']>>
>(import.meta.url, async (input) => {
  const file = await assertXlsxFile(input.ref)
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
