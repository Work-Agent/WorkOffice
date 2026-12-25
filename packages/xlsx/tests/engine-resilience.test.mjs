// ─── 引擎韧性：崩溃自愈 / 请求超时 / wasm 降级上限 / 协议字段 ──────────
//
// 覆盖 Phase 0 的宿主引擎防线：
//   1. worker 崩溃（模拟 terminate）后 sessions 缓存必须复位，再读能自愈；
//   2. 引擎事件 `engine-crashed` 走 `scope.events.emit`（页面宿主据此走恢复）；
//   3. 请求超时按 `limits.timeouts` 终止 worker、清会话，下一次请求重启成功；
//   4. range 的 mode / preloadPlan 透传与 10 万格上限校验；
//   5. wasm 降级上限（wasmMaxBytes/Cells/Rows）超限明确拒成 command.too-large。

import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio, __xlsxTest } = await import(
  pathToFileURL(join(root, 'dist/engine.js')).href
)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-resilience-'))

/** 可调的 fake scope：events 收集广播；settings 支持覆盖 `xlsx.limits`。 */
const events = []
let limitsOverride = null
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  events: { emit: (name, data) => events.push({ name, data }) },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' && limitsOverride ? limitsOverride : fallback),
  },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-A', op, input: JSON.stringify(input) }, {})

async function seedCopy(name) {
  const path = join(tempDir, name)
  await copyFile(join(root, 'assets/seed.xlsx'), path)
  return { path, ref: pathToFileURL(path).href }
}

/** 生成 rows×cols 的极简 xlsx（让 open 有可测的耗时）。 */
async function moderateWorkbook(path, rows, cols) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, cols).split('')
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    `<dimension ref="A1:${letters[cols - 1]}${rows}"/><sheetData>`,
  ]
  for (let r = 1; r <= rows; r += 1) {
    const cells = []
    for (let c = 0; c < cols; c += 1) {
      cells.push(`<c r="${letters[c]}${r}"><v>${r * 31 + c * 7}</v></c>`)
    }
    parts.push(`<row r="${r}">${cells.join('')}</row>`)
  }
  parts.push('</sheetData></worksheet>')
  const zip = zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
    ),
    'xl/styles.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
        '<borders count="1"><border/></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
        '</styleSheet>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(parts.join('')),
  })
  await writeFile(path, zip)
  return pathToFileURL(path).href
}

test('status：诚实上报 degraded 与 limits', async () => {
  const { ref } = await seedCopy('status.xlsx')
  const status = await call(ref, 'status')
  assert.ok(Array.isArray(status.degraded))
  assert.ok(status.degraded.includes('single-thread-full-index'))
  assert.ok(status.degraded.includes('cancel-unavailable'))
  assert.equal(status.limits.maxRangeCells, 100_000)
  assert.equal(status.limits.maxRows, 1_048_576)
})

test('range：mode 校验 / 10 万格上限 / status / preloadPlan 透传', async () => {
  const { ref } = await seedCopy('range.xlsx')
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm')
  const sheetId = meta.sheets[0].id
  const small = { startRow: 0, endRow: 4, startColumn: 0, endColumn: 4 }

  await assert.rejects(
    () => call(ref, 'range', { sheetId, range: small, mode: 'bogus' }),
    /mode 非法/,
  )
  await assert.rejects(
    () => call(ref, 'range', { sheetId, range: { startRow: 0, endRow: 1000, startColumn: 0, endColumn: 200 } }),
    /超过单次上限 100000 格/,
  )
  await assert.rejects(
    () => call(ref, 'range', { sheetId, range: { startRow: 0, endRow: 1_048_576, startColumn: 0, endColumn: 0 } }),
    /越过工作表上限/,
  )

  const statusRead = await call(ref, 'range', { sheetId, range: small, mode: 'status' })
  assert.equal(typeof statusRead, 'object')
  const plan = await call(ref, 'range', { sheetId, range: small, mode: 'status', preloadPlan: true })
  assert.equal(typeof plan, 'object')
  const normal = await call(ref, 'range', { sheetId, range: small, mode: 'viewport', foreground: true })
  assert.ok(Array.isArray(normal.cells))
})

test('崩溃自愈：worker 被终止后 session 缓存复位、再读自动重建', async () => {
  const { ref } = await seedCopy('crash.xlsx')
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm')
  const sheetId = meta.sheets[0].id
  const range = { startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 }
  const first = await call(ref, 'range', { sheetId, range })
  assert.ok(Array.isArray(first.cells))
  assert.ok(__xlsxTest.sessionKeys().length > 0)

  events.length = 0
  await __xlsxTest.killActiveWorker()
  // onDeath 必须清掉 session 缓存并广播崩溃事件
  assert.deepEqual(__xlsxTest.sessionKeys(), [])
  const crashEvent = events.find((entry) => entry.name === 'engine-crashed')
  assert.ok(crashEvent, 'worker 退出应广播 engine-crashed 事件')
  assert.equal(crashEvent.data.reason, 'crash')

  // 再读：新 worker + 新会话，不能卡在 Unknown workbook session
  const after = await call(ref, 'range', { sheetId, range })
  assert.ok(Array.isArray(after.cells))
  const meta2 = await call(ref, 'meta')
  assert.equal(meta2.source, 'wasm')
})

test('超时：open 超过预算被终止→engine.timeout→新请求重启成功', async () => {
  const path = join(tempDir, 'timeout.xlsx')
  const ref = await moderateWorkbook(path, 6000, 6)
  events.length = 0
  limitsOverride = { timeouts: { open: 1 } }
  try {
    let failure = null
    try {
      await call(ref, 'meta')
    } catch (error) {
      failure = error
    }
    assert.ok(failure, 'open 应在 1ms 预算下超时')
    assert.match(String(failure.message ?? failure), /超时/)
    assert.equal(failure.code, 'engine.timeout')
    const timeoutEvent = events.find((entry) => entry.name === 'engine-crashed')
    assert.ok(timeoutEvent, '超时应广播 engine-crashed 事件')
    assert.equal(timeoutEvent.data.reason, 'timeout')
    assert.deepEqual(__xlsxTest.sessionKeys(), [])
  } finally {
    limitsOverride = null
  }

  // 预算恢复后同一 ref 应能正常打开（worker/session 已重建）
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm')
})

test('findCells / rowOutline：页面流式查找分页与行大纲', async () => {
  const ref = await moderateWorkbook(join(tempDir, 'find.xlsx'), 200, 5)
  const meta = await call(ref, 'meta')
  const sheetId = meta.sheets[0].id

  await assert.rejects(() => call(ref, 'findCells', { sheetId, query: '' }), /缺少 query/)
  await assert.rejects(
    () => call(ref, 'findCells', { sheetId, query: '62', lookIn: 'bogus' }),
    /lookIn 非法/,
  )

  // 精确匹配：row2col0 = 2*31+0 = 62（唯一匹配）。
  const exact = await call(ref, 'findCells', {
    sheetId,
    query: '62',
    matchCase: true,
    matchEntireCell: true,
    lookIn: 'values',
    wildcards: false,
    limit: 100,
  })
  assert.equal(exact.matches.length, 1)
  assert.equal(exact.matches[0].row, 1)
  assert.equal(exact.matches[0].column, 0)
  assert.equal(exact.matches[0].sheetId, sheetId)
  assert.equal(exact.matches[0].value, 62)
  assert.equal(exact.complete, true)

  // 分页：子串 '1' 命中很多格，limit=1 必须给出 nextCursor 继续翻页。
  const page1 = await call(ref, 'findCells', {
    sheetId,
    query: '1',
    lookIn: 'values',
    limit: 1,
  })
  assert.equal(page1.matches.length, 1)
  assert.equal(page1.complete, false)
  assert.ok(page1.nextCursor)
  const page2 = await call(ref, 'findCells', {
    sheetId,
    query: '1',
    lookIn: 'values',
    limit: 2,
    resumeAt: page1.nextCursor,
  })
  assert.ok(page2.matches.length >= 1)
  assert.notDeepEqual(
    [page2.matches[0].row, page2.matches[0].column],
    [page1.matches[0].row, page1.matches[0].column],
  )
  assert.equal(typeof page2.complete, 'boolean')
  assert.equal(typeof page2.indexingComplete, 'boolean')

  const outline = await call(ref, 'rowOutline', { sheetId })
  assert.ok(Array.isArray(outline.rows))
  assert.equal(typeof outline.indexingComplete, 'boolean')
})

test('wasm 降级上限：超限明确拒成 command.too-large', async () => {
  const ref = await moderateWorkbook(join(tempDir, 'limit.xlsx'), 200, 5)
  limitsOverride = { wasmMaxBytes: 1 }
  try {
    await assert.rejects(() => call(ref, 'meta'), /超过 wasm 引擎上限/)
  } finally {
    limitsOverride = null
  }
  limitsOverride = { wasmMaxCells: 1 }
  try {
    await assert.rejects(() => call(ref, 'meta'), /超过 wasm 引擎上限/)
  } finally {
    limitsOverride = null
  }
  limitsOverride = { wasmMaxRows: 1 }
  try {
    await assert.rejects(() => call(ref, 'meta'), /超过 wasm 引擎上限/)
  } finally {
    limitsOverride = null
  }
  // 恢复默认后正常打开
  const meta = await call(ref, 'meta')
  assert.equal(meta.source, 'wasm')
})
