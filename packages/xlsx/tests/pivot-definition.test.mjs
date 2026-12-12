// ─── xlsx.page {op:'pivotDefinition'} ────────────────────────────────
//
// 页面的 `readPivotDefinition` 曾经是 stub（恒 null），于是 refreshPivotTables
// 必然抛 appPivotDefNotLoaded、切片器也无法恢复。这里锁住引擎侧行为：
// 定义从包里两个部件解析出来，坏输入明确报错。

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

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-pivot-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

const call = (ref, op, input = {}) =>
  page.run({ ref, pageId: 'page-pivot', op, input: JSON.stringify(input) }, {})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const PIVOT = 'xl/pivotTables/pivotTable1.xml'
const CACHE = 'xl/pivotCache/pivotCacheDefinition1.xml'

const pivotXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="PivotTable1" cacheId="1">
  <location ref="A10:B14" firstDataRow="1" firstDataCol="1"/>
  <pivotFields count="2">
    <pivotField axis="axisRow"><items count="2"><item x="0"/><item x="1"/></items></pivotField>
    <pivotField dataField="1"/>
  </pivotFields>
  <rowFields count="1"><field x="0"/></rowFields>
  <rowItems count="2"><i><x/></i><i><x v="1"/></i></rowItems>
  <dataFields count="1"><dataField name="Sum of Amount" fld="1" subtotal="sum"/></dataFields>
</pivotTableDefinition>`

const cacheXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Sheet1"/></cacheSource>
  <cacheFields count="2">
    <cacheField name="Category" numFmtId="0"><sharedItems count="2"><s v="A"/><s v="B"/></sharedItems></cacheField>
    <cacheField name="Amount" numFmtId="0"><sharedItems containsNumber="1" minValue="1" maxValue="3"/></cacheField>
  </cacheFields>
</pivotCacheDefinition>`

async function workbook(path) {
  const seed = unzipSync(new Uint8Array(await readFile(join(root, 'assets/seed.xlsx'))))
  seed[PIVOT] = strToU8(pivotXml)
  seed[CACHE] = strToU8(cacheXml)
  await writeFile(path, zipSync(seed))
  return pathToFileURL(path).href
}

test('pivotDefinition：从包内两个部件解析出定义', async () => {
  const path = join(tempDir, 'pivot.xlsx')
  const ref = await workbook(path)
  const definition = await call(ref, 'pivotDefinition', { path: PIVOT, cachePath: CACHE })
  assert.equal(definition.sourceSheet, 'Sheet1')
  assert.equal(definition.sourceRef, 'A1:B3')
  assert.equal(definition.outputRef, 'A10:B14')
  assert.deepEqual(definition.fields.map((field) => field.name), ['Category', 'Amount'])
  assert.deepEqual(definition.rowFields, [0])
  assert.equal(definition.dataFields.length, 1)
  assert.equal(definition.dataFields[0].name, 'Sum of Amount')
  assert.equal(definition.dataFields[0].subtotal, 'sum')
  assert.deepEqual(definition.unsupported, [])
})

test('pivotDefinition：缺部件 / 非法路径 / CSV 会话都明确报错', async () => {
  const path = join(tempDir, 'plain.xlsx')
  const ref = await workbook(path)
  await assert.rejects(
    () => call(ref, 'pivotDefinition', { path: 'xl/pivotTables/missing.xml', cachePath: CACHE }),
    /没有部件/,
  )
  await assert.rejects(
    () => call(ref, 'pivotDefinition', { path: '../secret.xml', cachePath: CACHE }),
    /部件路径/,
  )
  await assert.rejects(() => call(ref, 'pivotDefinition', {}), /部件路径/)

  const csvPath = join(tempDir, 'values.csv')
  await writeFile(csvPath, 'a,b\n1,2\n')
  await assert.rejects(
    () =>
      call(pathToFileURL(csvPath).href, 'pivotDefinition', { path: PIVOT, cachePath: CACHE }),
    /CSV/,
  )
})

const SLICER_PART = 'xl/slicers/slicer1.xml'
const SLICER_CACHE = 'xl/slicerCaches/slicerCache1.xml'
const PIVOT_CACHE = 'xl/pivotCache/pivotCacheDefinition1.xml'
const SHEET_RELS = 'xl/worksheets/_rels/sheet1.xml.rels'

const slicerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<slicers xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main">
  <slicer name="Slicer_Category" cache="Slicer_Cache1" caption="Category"/>
</slicers>`

const slicerCacheXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<slicerCacheDefinition xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" name="Slicer_Cache1" sourceName="Category">
  <tabular pivotCacheId="1">
    <items><i x="0" s="1"/><i x="1"/></items>
  </tabular>
</slicerCacheDefinition>`

const pivotCacheXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Sheet1"/></cacheSource>
  <cacheFields count="2">
    <cacheField name="Category" numFmtId="0"><sharedItems count="2"><s v="A"/><s v="B"/></sharedItems></cacheField>
    <cacheField name="Amount" numFmtId="0"><sharedItems containsNumber="1"/></cacheField>
  </cacheFields>
</pivotCacheDefinition>`

async function slicerWorkbook(path) {
  const entries = unzipSync(new Uint8Array(await readFile(join(root, 'assets/seed.xlsx'))))
  const decode = (name) => strFromU8(entries[name])
  const workbook = decode('xl/workbook.xml').replace(
    '</sheets>',
    '</sheets><pivotCaches><pivotCache cacheId="1" r:id="rId10"/></pivotCaches>',
  )
  const rels = decode('xl/_rels/workbook.xml.rels').replace(
    '</Relationships>',
    '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/></Relationships>',
  )
  entries['xl/workbook.xml'] = strToU8(workbook)
  entries['xl/_rels/workbook.xml.rels'] = strToU8(rels)
  entries['xl/pivotTables/pivotTable1.xml'] = strToU8(pivotXml)
  entries[SLICER_PART] = strToU8(slicerXml)
  entries[SLICER_CACHE] = strToU8(slicerCacheXml)
  entries[PIVOT_CACHE] = strToU8(pivotCacheXml)
  entries[SHEET_RELS] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2007/relationships/slicer" Target="../slicers/slicer1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable" Target="../pivotTables/pivotTable1.xml"/>
</Relationships>`)
  await writeFile(path, zipSync(entries))
  return pathToFileURL(path).href
}

test('slicers：从包里解析出控件与其选中成员', async () => {
  const ref = await slicerWorkbook(join(tempDir, 'slicers.xlsx'))
  const states = await call(ref, 'slicers')
  assert.equal(states.length, 1)
  const [slicer] = states
  assert.equal(slicer.sheetId, 'sheet-1')
  assert.equal(slicer.worksheetPath, 'xl/worksheets/sheet1.xml')
  assert.equal(slicer.partPath, SLICER_PART)
  assert.equal(slicer.cachePath, SLICER_CACHE)
  assert.equal(slicer.name, 'Slicer_Category')
  assert.equal(slicer.cacheName, 'Slicer_Cache1')
  assert.equal(slicer.sourceName, 'Category')
  assert.equal(slicer.caption, 'Category')
  assert.equal(slicer.pivotCacheDefinitionPath, PIVOT_CACHE)
  assert.deepEqual(slicer.selectedItems, [0])
})

test('slicers：没有部件的簿返回空数组', async () => {
  const ref = pathToFileURL(join(root, 'assets/seed.xlsx')).href
  assert.deepEqual(await call(ref, 'slicers'), [])
})

test('保存带 slicerState：部件写回、再读回选中项一致', async () => {
  const path = join(tempDir, 'slicer-save.xlsx')
  const ref = await slicerWorkbook(path)
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async (_target, bytes) => {
        await writeFile(path, bytes)
      },
    },
    changed: () => undefined,
  }
  const attached = await call(ref, 'attach', { pageId: 'page-pivot' })
  const opened = await call(ref, 'open')
  const receipt = await page.run(
    {
      ref,
      pageId: 'page-pivot',
      op: 'save',
      token: attached.token,
      input: {
        baseHash: opened.hash,
        request: {
          edits: [],
          structuralOps: [],
          slicerState: {
            slicers: [
              {
                sheetName: 'Sheet1',
                pivotPath: 'xl/pivotTables/pivotTable1.xml',
                sourceName: 'Category',
                caption: 'Category',
                name: 'Slicer_Category',
                partPath: SLICER_PART,
                cachePath: SLICER_CACHE,
                cacheName: 'Slicer_Cache1',
                items: [
                  { x: 0, selected: false },
                  { x: 1, selected: true },
                ],
              },
            ],
            removals: [],
          },
        },
      },
    },
    ctx,
  )
  assert.match(receipt.hash, /^[0-9a-f]{64}$/)
  const states = await call(ref, 'slicers')
  assert.equal(states.length, 1)
  assert.deepEqual(states[0].selectedItems, [1])
  assert.equal(states[0].partPath, SLICER_PART)
  assert.equal(states[0].cachePath, SLICER_CACHE)
})
