import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function loadTs(entry) {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const code = built.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

test('扩展选区：单列选择扩展为整块连续数据，整表选择保持不变', async () => {
  const { expandSortRange, sortRangesEqual } = await loadTs('src/shared/sort-range-prompt.ts')
  const grid = [
    ['订单ID', '订单日期', '数量', '单价'],
    ['O0000001', '2025/2/3', 1, 10],
    ['O0000002', '2025/2/4', 2, 20],
  ]
  const accessor = {
    rowCount: 1000,
    columnCount: 100,
    getCell: (row, column) => {
      const value = grid[row]?.[column]
      return value === undefined ? undefined : { v: value }
    },
  }
  const single = { startRow: 0, endRow: 999, startColumn: 2, endColumn: 2 }
  const expanded = expandSortRange(single, accessor)
  assert.deepEqual(expanded, { startRow: 0, endRow: 2, startColumn: 0, endColumn: 3 })

  const full = { startRow: 0, endRow: 2, startColumn: 0, endColumn: 3 }
  assert.equal(sortRangesEqual(expanded, full), true)
  assert.equal(sortRangesEqual(single, expanded), false)
})

test('表头探测：整表带空列/单列订单编码/显式取消勾选', async () => {
  const { buildSortHeaderProbe, sortHeaderLabel } = await loadTs('src/shared/sort-range-prompt.ts')
  const { looksLikeCsvHeaderRow, sortRequestFromSortRangeParams } = await loadTs(
    'src/shared/csv-sort-request.ts',
  )
  const probe = buildSortHeaderProbe(
    { startRow: 0, endRow: 10, startColumn: 0, endColumn: 3 },
    (row, column) =>
      [
        ['订单ID', '订单日期', '数量', '金额'],
        ['O0000001', '2025/2/3', 1, 128.5],
      ][row]?.[column],
  )
  assert.equal(looksLikeCsvHeaderRow(probe), true)
  assert.equal(
    looksLikeCsvHeaderRow({ firstRow: ['姓名', '城市'], secondRow: ['张三', '北京'] }),
    true,
  )
  assert.equal(
    looksLikeCsvHeaderRow({ firstRow: ['O0000001', 'C001'], secondRow: ['O0000002', 'C002'] }),
    false,
  )
  assert.equal(sortHeaderLabel(' 折扣率 '), '折扣率')
  assert.equal(sortHeaderLabel(''), '')
  assert.equal(sortHeaderLabel({ body: {} }), '')

  // 用户在弹窗/自定义排序里明确取消勾选时，不能被启发式改回 true
  const explicitNoHeader = sortRequestFromSortRangeParams(
    {
      range: { startRow: 0, endRow: 200, startColumn: 0, endColumn: 3 },
      orderRules: [{ colIndex: 2, type: 'asc' }],
      hasTitle: false,
      __hasTitleChosen: true,
    },
    probe,
  )
  assert.equal(explicitNoHeader?.hasHeader, false)
})

test('排序 UI 接线：警告弹窗、范围选项、表头列名与自定义命令格式', async () => {
  const app = await readFile(join(root, 'src/editor/App.tsx'), 'utf8')
  for (const needle of [
    'requestSortPrompt',
    'handleQuickSortCommand',
    'handleCustomSortCommand',
    'sortDialogModel',
    'appSortWarningTitle',
    'appSortExpandSelection',
    'appSortCurrentSelection',
    '__hasTitleChosen',
    'sortHeaderLabel',
  ]) {
    assert.ok(app.includes(needle), `App.tsx missing ${needle}`)
  }
  const shell = await readFile(join(root, 'src/editor/ExcelShell.tsx'), 'utf8')
  for (const needle of [
    'SortDialogModel',
    'model.expandedColumns',
    'column.header',
    'appSortRangeChoiceTitle',
    'appSortExpandSelection',
    'hasExpanded ? 1 : 0',
  ]) {
    assert.ok(shell.includes(needle), `ExcelShell.tsx missing ${needle}`)
  }
  const i18nDir = join(root, 'src/editor/i18n/app')
  const files = (await readdir(i18nDir)).filter((file) => file.endsWith('.ts'))
  for (const file of files) {
    const text = await readFile(join(i18nDir, file), 'utf8')
    for (const key of [
      'appSortWarningTitle',
      'appSortExpandSelection',
      'appSortCurrentSelection',
      'appSortCsvWholeRowNote',
    ]) {
      assert.ok(text.includes(`${key}:`), `${file} missing ${key}`)
    }
  }
})
