// ─── 外部链接：列表 / 引用单元格 / 断开 ────────────────────────────────
//
// 面板此前是死代码：插件的 `listExternalLinks` / `readExternalLinkUsage` 没有
// 实现，`breakExternalLinkFlow` 无从下手。这里锁住引擎侧三件事：
//   1. 从包内 XML 列出链接（rawTarget + 解析后的 source + 源表名）；
//   2. 公式里带 `[n]` 的单元格及其缓存值（按 number/text/bool/error 定型）；
//   3. 保存时带 `externalLinkOps.broken` → 引用/关系/部件消失，公式变字面量。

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

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-links-'))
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
  page.run({ ref, pageId: 'page-links', op, input: JSON.stringify(input) }, {})

const LINK_PART = 'xl/externalLinks/externalLink1.xml'
const LINK_RELS = 'xl/externalLinks/_rels/externalLink1.xml.rels'

const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1"><f>[1]Sheet1!A1</f><v>42</v></c><c r="B1"><f>1+1</f><v>2</v></c></row>
    <row r="2"><c r="A2" t="str"><f>[1]Sheet1!B1</f><v>hello</v></c></row>
    <row r="3"><c r="A3" t="b"><f>[1]Sheet1!C1</f><v>1</v></c></row>
    <row r="4"><c r="A4" t="e"><f>[1]Sheet1!D1</f><v>#REF!</v></c></row>
  </sheetData>
</worksheet>`

async function linkWorkbook(path, target = 'file:///C:/data/source.xlsx') {
  const entries = unzipSync(new Uint8Array(await readFile(join(root, 'assets/seed.xlsx'))))
  const text = (name) => strFromU8(entries[name])
  entries['xl/workbook.xml'] = strToU8(
    text('xl/workbook.xml').replace(
      '</sheets>',
      '</sheets><externalReferences><externalReference r:id="rId20"/></externalReferences>',
    ),
  )
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    text('xl/_rels/workbook.xml.rels').replace(
      '</Relationships>',
      '<Relationship Id="rId20" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="externalLinks/externalLink1.xml"/></Relationships>',
    ),
  )
  entries[LINK_PART] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<externalLinks xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <externalBook r:id="rId1"><sheetNames><sheetName val="Data"/></sheetNames></externalBook>
</externalLinks>`)
  entries[LINK_RELS] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" Target="${target}" TargetMode="External"/>
</Relationships>`)
  entries['xl/worksheets/sheet1.xml'] = strToU8(sheetXml)
  await writeFile(path, zipSync(entries))
  return pathToFileURL(path).href
}

test('externalLinks：列出索引 / rawTarget / 解析后的源路径 / 源表名', async () => {
  const ref = await linkWorkbook(join(tempDir, 'links.xlsx'))
  const result = await call(ref, 'externalLinks')
  assert.equal(result.links.length, 1)
  const [link] = result.links
  assert.equal(link.index, 1)
  assert.equal(link.rawTarget, 'file:///C:/data/source.xlsx')
  assert.equal(link.source, 'C:\\data\\source.xlsx')
  assert.deepEqual(link.sheetNames, ['Data'])
})

// Target 是文件里写死的值，解析不能跟着宿主平台变（CI 是 Linux，开发机是 Windows）。
test('externalLinks：file:// Target 按 URL 自身形态解析，不随宿主平台变', async () => {
  const cases = [
    ['file:///C:/data/source.xlsx', 'C:\\data\\source.xlsx'],
    ['file:///D:/a%20b/%E8%A1%A8.xlsx', 'D:\\a b\\表.xlsx'],
    ['file://server/share/source.xlsx', '\\\\server\\share\\source.xlsx'],
    ['file:///srv/share/source.xlsx', '/srv/share/source.xlsx'],
    ['https://example.com/source.xlsx', null],
  ]
  for (const [at, [target, expected]] of cases.entries()) {
    const ref = await linkWorkbook(join(tempDir, `target-${at}.xlsx`), target)
    const [link] = (await call(ref, 'externalLinks')).links
    assert.equal(link.rawTarget, target)
    assert.equal(link.source, expected, `Target ${target}`)
  }
})

test('externalLinkUsage：按缓存值定型 number / text / bool / error', async () => {
  const ref = await linkWorkbook(join(tempDir, 'usage.xlsx'))
  const result = await call(ref, 'externalLinkUsage')
  assert.equal(result.links.length, 1)
  const cells = result.links[0].cells
  const byCell = new Map(cells.map((cell) => [`${cell.row}:${cell.column}`, cell.value]))
  assert.deepEqual(byCell.get('0:0'), { kind: 'number', value: 42 })
  assert.deepEqual(byCell.get('1:0'), { kind: 'text', value: 'hello' })
  assert.deepEqual(byCell.get('2:0'), { kind: 'bool', value: true })
  assert.deepEqual(byCell.get('3:0'), { kind: 'error', value: '#REF!' })
  // B1 的公式不带 [n]：不应被算进链接引用
  assert.equal(byCell.has('0:1'), false)
})

test('保存带 externalLinkOps.broken：引用/关系/部件消失，公式冻结成字面量', async () => {
  const path = join(tempDir, 'break.xlsx')
  const ref = await linkWorkbook(path)
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async (_target, bytes) => {
        await writeFile(path, bytes)
      },
    },
    changed: () => undefined,
  }
  const attached = await call(ref, 'attach', { pageId: 'page-links' })
  const opened = await call(ref, 'open')
  await page.run(
    {
      ref,
      pageId: 'page-links',
      op: 'save',
      token: attached.token,
      input: {
        baseHash: opened.hash,
        request: {
          edits: [],
          structuralOps: [],
          externalLinkOps: { broken: [1], retargets: [] },
        },
      },
    },
    ctx,
  )
  const saved = unzipSync(new Uint8Array(await readFile(path)))
  const workbook = strFromU8(saved['xl/workbook.xml'])
  assert.equal(/<externalReference\b/.test(workbook), false)
  assert.equal(/externalLink1\.xml/.test(strFromU8(saved['xl/_rels/workbook.xml.rels'])), false)
  assert.equal(saved[LINK_PART], undefined)
  const sheet = strFromU8(saved['xl/worksheets/sheet1.xml'])
  assert.equal(sheet.includes('[1]'), false, '断链后不应再残留 [1] 引用')
  assert.match(sheet, /<c r="A1"><v>42<\/v><\/c>|<c r="A1"[^>]*><v>42<\/v><\/c>/)
  // 列表也应为空
  assert.deepEqual((await call(ref, 'externalLinks')).links, [])
})

test('externalLinkUsage：大文件走 wasm 分页查找（不整包 parseWorkbook）', async () => {
  // 生成 20000×8 = 16 万格（超过 TS 解析 15 万格预算）的极简工作簿，其中
  // A1 带 [1] 外部链接公式、B1 是普通数字、A2 带 [1] 文本缓存值。
  const ROWS = 20_000
  const COLS = 8
  const letters = 'ABCDEFGH'.split('')
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    `<dimension ref="A1:H${ROWS}"/><sheetData>`,
  ]
  for (let r = 1; r <= ROWS; r += 1) {
    const cells = []
    for (let c = 0; c < COLS; c += 1) {
      const addr = `${letters[c]}${r}`
      if (r === 1 && c === 0) cells.push(`<c r="${addr}"><f>[1]Sheet1!A1</f><v>42</v></c>`)
      else if (r === 1 && c === 1) cells.push(`<c r="${addr}"><v>7</v></c>`)
      else if (r === 2 && c === 0) cells.push(`<c r="${addr}" t="str"><f>[1]Sheet1!B1</f><v>hello</v></c>`)
      else cells.push(`<c r="${addr}"><v>${(r * 31 + c * 7) % 100000}</v></c>`)
    }
    parts.push(`<row r="${r}">${cells.join('')}</row>`)
  }
  parts.push('</sheetData></worksheet>')

  const entries = unzipSync(new Uint8Array(await readFile(join(root, 'assets/seed.xlsx'))))
  const text = (name) => strFromU8(entries[name])
  entries['xl/workbook.xml'] = strToU8(
    text('xl/workbook.xml').replace(
      '</sheets>',
      '</sheets><externalReferences><externalReference r:id="rId20"/></externalReferences>',
    ),
  )
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    text('xl/_rels/workbook.xml.rels').replace(
      '</Relationships>',
      '<Relationship Id="rId20" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="externalLinks/externalLink1.xml"/></Relationships>',
    ),
  )
  entries[LINK_PART] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<externalLinks xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <externalBook r:id="rId1"><sheetNames><sheetName val="Data"/></sheetNames></externalBook>
</externalLinks>`)
  entries[LINK_RELS] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" Target="file:///C:/data/source.xlsx" TargetMode="External"/>
</Relationships>`)
  entries['xl/worksheets/sheet1.xml'] = strToU8(parts.join(''))
  const path = join(tempDir, 'usage-large.xlsx')
  await writeFile(path, zipSync(entries))
  const ref = pathToFileURL(path).href

  const result = await call(ref, 'externalLinkUsage')
  assert.equal(result.links.length, 1)
  const byCell = new Map(result.links[0].cells.map((cell) => [`${cell.row}:${cell.column}`, cell.value]))
  assert.deepEqual(byCell.get('0:0'), { kind: 'number', value: 42 })
  assert.deepEqual(byCell.get('1:0'), { kind: 'text', value: 'hello' })
  // 普通数字不引用链接
  assert.equal(byCell.has('0:1'), false)
})
