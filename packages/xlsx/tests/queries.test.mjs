// ─── 查询和连接：只读列表 ─────────────────────────────────────────────
//
// gateway 的 listWorkbookQueries 负责解析 connections.xml + queryTable/table
// 关系 + 目标区域；插件侧只需提供基于 zip 的 PartReader。这里锁住整条读链。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-queries-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-queries', op, input: JSON.stringify(input) }, {})

async function queryWorkbook(path) {
  const entries = unzipSync(new Uint8Array(await readFile(join(root, 'assets/seed.xlsx'))))
  const text = (name) => (entries[name] ? strFromU8(entries[name]) : '')
  entries['xl/workbook.xml'] = strToU8(
    text('xl/workbook.xml').replace(
      '</workbook>',
      '<definedNames><definedName name="ExternalData_1">Sheet1!$A$1:$C$11</definedName></definedNames></workbook>',
    ),
  )
  entries['xl/connections.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<connections xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <connection id="1" name="Sales Web" description="Sales feed">
    <webPr url="https://example.com/data.csv"/>
  </connection>
</connections>`)
  entries['xl/queryTables/queryTable1.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<queryTable xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" connectionId="1" name="ExternalData_1" headers="1"/>`)
  entries['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/queryTable" Target="../queryTables/queryTable1.xml"/>
</Relationships>`)
  await writeFile(path, zipSync(entries))
  return pathToFileURL(path).href
}

test('queries：列出连接与被查询加载到的区域', async () => {
  const ref = await queryWorkbook(join(tempDir, 'queries.xlsx'))
  const queries = await call(ref, 'queries')
  assert.equal(queries.length, 1)
  const [query] = queries
  assert.equal(query.name, 'Sales Web')
  assert.equal(query.kind, 'web')
  assert.equal(query.source, 'https://example.com/data.csv')
  assert.equal(query.description, 'Sales feed')
  assert.deepEqual(query.destination, {
    sheet: 'Sheet1',
    hasTable: false,
    range: 'A1:C11',
    headerRows: 1,
    totalsRows: 0,
    rows: 10,
  })
})

test('queries：没有 connections 部件时返回空列表（CSV 同理）', async () => {
  const ref = pathToFileURL(join(root, 'assets/seed.xlsx')).href
  assert.deepEqual(await call(ref, 'queries'), [])
  const csv = join(tempDir, 'none.csv')
  await writeFile(csv, 'a,b\n1,2\n')
  assert.deepEqual(await call(pathToFileURL(csv).href, 'queries'), [])
})
