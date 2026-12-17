// ─── 大工作簿：不做整包 TS 解析（卡死/OOM 防线） ─────────────────────
//
// 实测 TS（fast-xml-parser 整棵树）解析：20 万格 ≈ 5 s / 435 MB，
// 500 万格 ≈ 332 s / 2.7 GB。50 万行 / 87 MB 的表格直接在主进程解析 =
// 卡住 + OOM 闪退。这里锁住三层防线：
//   1. xlsx.read 的 context/sheets/range/formulas/find/audit/layout 走 wasm 投影；
//   2. 无页面 apply（需要整包 view）快速拒成 command.too-large；
//   3. 工作区检索（resource worker）不解析：index 给 note，grep 走 wasm find。

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-large-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

const ROWS = 16_000
const COLUMNS = 10

/** 生成 16000×10（16 万格，超过 TS 解析预算 15 万格）的极简 xlsx。 */
async function largeWorkbook(path) {
  const letters = 'ABCDEFGHIJ'.slice(0, COLUMNS).split('')
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    // 隐藏 E、F 列（大文件走 wasm 投影：隐藏列来自 meta.columnWidths）
    '<cols><col min="5" max="6" hidden="1"/></cols>',
    `<dimension ref="A1:J${ROWS}"/><sheetData>`,
  ]
  for (let r = 1; r <= ROWS; r += 1) {
    const cells = []
    for (let ci = 0; ci < COLUMNS; ci += 1) {
      const L = letters[ci]
      if (r === ROWS && ci === COLUMNS - 1) {
        cells.push(`<c r="${L}${r}" t="inlineStr"><is><t>needle-${r}</t></is></c>`)
      } else {
        cells.push(`<c r="${L}${r}"><v>${(r * 31 + ci * 7) % 100000}</v></c>`)
      }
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
        '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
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

test('大工作簿：xlsx.read 走 wasm 投影（不整包解析），apply 快速拒', async () => {
  const ref = await largeWorkbook(join(tempDir, 'large.xlsx'))
  const read = (what, extra = {}) => workstudio.commands['xlsx.read'].run({ ref, what, ...extra }, {})

  const context = await read('context')
  assert.match(context.text, /sheets=1/)
  assert.match(context.text, /- 数据 id=sheet-1 used=A1:J16000/)
  assert.match(context.text, /rows=16000 columns=10/)
  assert.match(context.text, /hiddenCols=E,F/, `wasm context 丢了隐藏列：\n${context.text}`)

  const sheets = await read('sheets')
  assert.match(sheets.text, /# 数据/)
  assert.match(sheets.text, /hiddenCols=E,F/)
  assert.match(sheets.text, /^1\t31\t38\t45/m)

  const range = await read('range', { sheet: '数据', range: 'A1:C2' })
  assert.match(range.text, /^1\t31\t38\t45$/m)
  assert.match(range.text, /^2\t62\t69\t76$/m)

  const capped = await read('range', { sheet: '数据', range: 'A1:J16000' })
  assert.match(capped.text, /超过上限，已截断/)
  // 5000 格 = 500 行（10 列/行）
  const dataRows = capped.text.split('\n').filter((line) => /^\d+\t/.test(line))
  assert.ok(dataRows.length <= 501, `range 投影必须按 5000 格截断（实际 ${dataRows.length} 行）`)

  const formulas = await read('formulas')
  assert.match(formulas.text, /\(no formulas\)/)

  const found = await read('find', { query: 'needle-16000' })
  assert.match(found.text, /hits=1/)
  assert.match(found.text, /数据!J16000\tneedle-16000/)
  assert.equal(found.data?.hits?.[0]?.address, 'J16000')

  const layout = await read('layout', { sheet: '数据' })
  assert.match(layout.text, /source=wasm/)
  assert.match(layout.text, /hiddenCols=E,F/, `wasm layout 丢了隐藏列：\n${layout.text}`)
  const hiddenColumns = layout.data.columns.filter((column) => column.hidden).map((column) => column.column)
  assert.deepEqual(hiddenColumns, ['E', 'F'])

  const audit = await read('audit')
  assert.match(audit.text, /parts=6/)
  assert.match(audit.text, /hiddenCols=数据:E,F/, `wasm audit 丢了隐藏列：\n${audit.text}`)

  // 无页面 apply 需要整包 view：必须快速拒，不能去解析 16 万格
  const applied = await workstudio.commands['xlsx.apply'].run(
    { ref, commands: [{ op: 'set_cell', sheet: '数据', address: 'A1', value: 1 }] },
    { fs: { read: async () => new Uint8Array(), write: async () => undefined } },
  ).then(
    () => null,
    (error) => error,
  )
  assert.ok(applied, '大文件无页面 apply 应被拒')
  assert.equal(applied.code, 'command.too-large')
})

test('大工作簿：工作区索引不解析（note），grep 走 wasm find', async () => {
  const ref = pathToFileURL(join(tempDir, 'large.xlsx')).href
  const adapter = workstudio.resources.xlsx
  const index = await adapter.read(ref, { searchIndex: true })
  assert.equal(index.length, 1)
  assert.equal(index[0].type, 'note')
  assert.match(index[0].text ?? '', /工作簿过大/)
  const hits = await adapter.grep(ref, 'needle-16000')
  const cells = hits.filter((item) => item.type === 'cell')
  assert.equal(cells.length, 1)
  assert.equal(cells[0].address, 'J16000')
  assert.equal(cells[0].sheet, '数据')
})
