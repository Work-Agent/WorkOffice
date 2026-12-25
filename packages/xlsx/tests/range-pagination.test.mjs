// xlsx.read range 分页：cols / maxRows / where / cursor；小表 TS 与大表 wasm 同形。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const readCmd = workstudio.commands['xlsx.read']
const createCmd = workstudio.commands['xlsx.create']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-range-page-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const read = (input) => readCmd.run(input, {})
const ctxFor = (path) => ({
  fs: {
    read: async () => new Uint8Array(await readFile(path)),
    write: async (target, bytes) => writeFile(new URL(target), bytes),
  },
  changed: () => undefined,
})

async function smallRef(name) {
  const path = join(tempDir, name)
  const ref = pathToFileURL(path).href
  await createCmd.run(
    {
      ref,
      sheets: [
        {
          name: 'S',
          rows: [
            ['姓名', '地区', '金额', '状态', '备注'],
            ['张三', '华东', 100, '完成', null],
            ['李四', '华北', null, '进行中', '备注A'],
            ['王五', '华东', 200, '完成', '#DIV/0!'],
            ['合计', null, 300, null, null],
          ],
        },
      ],
    },
    ctxFor(path),
  )
  return ref
}

test('小表 TS：cols/maxRows 分页 + cursor 续读 + 冲突/过期校验', async () => {
  const ref = await smallRef('small-page.xlsx')
  const first = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'A1:E5',
    cols: 'A,C',
    maxRows: 2,
  })
  assert.equal(first.data.source, 'ts')
  assert.equal(first.data.complete, false)
  assert.equal(first.data.truncated, true)
  assert.ok(typeof first.data.nextCursor === 'string' && first.data.nextCursor.length > 0)
  assert.deepEqual(first.data.cols, ['A', 'C'])
  assert.deepEqual(first.data.rows.map((row) => row.row), [1, 2])
  assert.deepEqual(first.data.rows[0].cells, [
    { ref: 'A1', text: '姓名' },
    { ref: 'C1', text: '金额' },
  ])
  assert.deepEqual(first.data.rows[1].cells, [
    { ref: 'A2', text: '张三' },
    { ref: 'C2', text: '100' },
  ])
  assert.match(first.text, /^# S!A1:E5/m)
  assert.match(first.text, /^1\t姓名\t金额$/m)
  assert.match(first.text, /^2\t张三\t100$/m)
  assert.match(first.text, /nextCursor=/)

  const second = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'A1:E5',
    cols: 'A,C',
    maxRows: 2,
    cursor: first.data.nextCursor,
  })
  assert.deepEqual(second.data.rows.map((row) => row.row), [3, 4])
  assert.equal(second.data.complete, false)
  assert.equal(second.data.source, 'ts')

  const third = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'A1:E5',
    cols: 'A,C',
    maxRows: 2,
    cursor: second.data.nextCursor,
  })
  assert.deepEqual(third.data.rows.map((row) => row.row), [5])
  assert.equal(third.data.complete, true)
  assert.equal(third.data.nextCursor, undefined)
  assert.equal(third.data.truncated, false)

  const all = [...first.data.rows, ...second.data.rows, ...third.data.rows]
  assert.deepEqual(
    all.map((row) => row.cells.map((cell) => cell.text)),
    [
      ['姓名', '金额'],
      ['张三', '100'],
      ['李四', ''],
      ['王五', '200'],
      ['合计', '300'],
    ],
  )

  await assert.rejects(
    () =>
      read({
        ref,
        what: 'range',
        sheet: 'S',
        range: 'A1:E5',
        cols: 'A',
        cursor: first.data.nextCursor,
      }),
    /cursor 与 cols 冲突/,
  )
  await assert.rejects(
    () =>
      read({
        ref,
        what: 'range',
        sheet: 'S',
        range: 'A1:D5',
        cols: 'A,C',
        cursor: first.data.nextCursor,
      }),
    /cursor 与 range 冲突/,
  )

  const otherPath = join(tempDir, 'small-other.xlsx')
  const otherRef = pathToFileURL(otherPath).href
  await createCmd.run(
    { ref: otherRef, sheets: [{ name: 'S', rows: [['other'], [1]] }] },
    ctxFor(otherPath),
  )
  await assert.rejects(
    () =>
      read({
        ref: otherRef,
        what: 'range',
        sheet: 'S',
        range: 'A1:E5',
        cols: 'A,C',
        cursor: first.data.nextCursor,
      }),
    /工作簿已变化|cursor\.hash/,
  )
})

test('小表 TS：where 过滤（number/error/text/blank/formula）', async () => {
  const ref = await smallRef('small-where.xlsx')
  const numbers = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'C2:C5',
    where: 'number',
    maxRows: 2,
  })
  assert.equal(numbers.data.source, 'ts')
  assert.equal(numbers.data.where, 'number')
  assert.equal(numbers.data.complete, false)
  assert.deepEqual(numbers.data.cells, [{ ref: 'C2', value: 100 }])
  assert.match(numbers.text, /hits=1 \(truncated\)/)
  const numbersNext = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'C2:C5',
    where: 'number',
    maxRows: 2,
    cursor: numbers.data.nextCursor,
  })
  assert.equal(numbersNext.data.complete, true)
  assert.deepEqual(numbersNext.data.cells, [
    { ref: 'C4', value: 200 },
    { ref: 'C5', value: 300 },
  ])

  const errors = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'E1:E5',
    where: 'error',
  })
  assert.deepEqual(errors.data.cells, [{ ref: 'E4', value: '#DIV/0!' }])

  const texts = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'A2:B3',
    where: 'text',
  })
  assert.deepEqual(
    texts.data.cells.map((cell) => cell.ref),
    ['A2', 'B2', 'A3', 'B3'],
  )

  const blanks = await read({
    ref,
    what: 'range',
    sheet: 'S',
    range: 'A3:C3',
    where: 'blank',
  })
  assert.deepEqual(blanks.data.cells, [{ ref: 'C3', value: null }])

  const formulaPath = join(tempDir, 'small-formula.xlsx')
  const formulaRef = pathToFileURL(formulaPath).href
  await createCmd.run(
    {
      ref: formulaRef,
      sheets: [{ name: 'F', rows: [['a', 'b', 'sum'], [1, 2, '=A2+B2']] }],
    },
    ctxFor(formulaPath),
  )
  const formulas = await read({
    ref: formulaRef,
    what: 'range',
    sheet: 'F',
    range: 'A1:C2',
    where: 'formula',
  })
  assert.equal(formulas.data.cells.length, 1)
  assert.equal(formulas.data.cells[0].ref, 'C2')
  assert.match(formulas.data.cells[0].formula, /^=/)
})

// 16000×10 超过 TS 解析预算，强制走 wasm 投影路径
const LARGE_ROWS = 16_000
const LARGE_COLS = 10
async function largeWorkbook(path) {
  const letters = 'ABCDEFGHIJ'.slice(0, LARGE_COLS).split('')
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    `<dimension ref="A1:J${LARGE_ROWS}"/><sheetData>`,
  ]
  for (let r = 1; r <= LARGE_ROWS; r += 1) {
    const cells = []
    for (let ci = 0; ci < LARGE_COLS; ci += 1) {
      const L = letters[ci]
      if (r === LARGE_ROWS && ci === LARGE_COLS - 1) {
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

test('大表 wasm：cols/maxRows/cursor/where 同形返回', async () => {
  const ref = await largeWorkbook(join(tempDir, 'large-range.xlsx'))

  const first = await read({
    ref,
    what: 'range',
    sheet: '数据',
    range: 'A1:J10',
    cols: 'A,C',
    maxRows: 3,
  })
  assert.equal(first.data.source, 'wasm')
  assert.equal(first.data.complete, false)
  assert.deepEqual(first.data.rows.map((row) => row.row), [1, 2, 3])
  assert.deepEqual(first.data.rows[0].cells, [
    { ref: 'A1', text: '31' },
    { ref: 'C1', text: '45' },
  ])
  assert.deepEqual(first.data.rows[2].cells, [
    { ref: 'A3', text: '93' },
    { ref: 'C3', text: '107' },
  ])

  const second = await read({
    ref,
    what: 'range',
    sheet: '数据',
    range: 'A1:J10',
    cols: 'A,C',
    maxRows: 3,
    cursor: first.data.nextCursor,
  })
  assert.deepEqual(second.data.rows.map((row) => row.row), [4, 5, 6])
  assert.equal(second.data.complete, false)

  const numbers = await read({
    ref,
    what: 'range',
    sheet: '数据',
    range: 'A1:C4',
    where: 'number',
    maxRows: 2,
  })
  assert.equal(numbers.data.source, 'wasm')
  assert.deepEqual(numbers.data.cells.map((cell) => cell.ref), [
    'A1',
    'B1',
    'C1',
    'A2',
    'B2',
    'C2',
  ])
  assert.deepEqual(numbers.data.cells[0], { ref: 'A1', value: 31 })

  const text = await read({
    ref,
    what: 'range',
    sheet: '数据',
    range: 'J16000:J16000',
    where: 'text',
  })
  assert.equal(text.data.source, 'wasm')
  assert.equal(text.data.complete, true)
  assert.deepEqual(text.data.cells, [{ ref: 'J16000', value: 'needle-16000' }])

  // 默认上限：16000×10 单页 500 行（5000 格）并给 nextCursor
  const capped = await read({ ref, what: 'range', sheet: '数据', range: 'A1:J16000' })
  assert.equal(capped.data.source, 'wasm')
  assert.equal(capped.data.complete, false)
  assert.equal(capped.data.rows.length, 500)
  assert.ok(capped.data.nextCursor)
  assert.match(capped.text, /超过上限，已截断/)
})
