// ─── 大表流式保存（Rust save_archive.stream_patches）──────────────────
//
// 目标 sheet XML 解压超阈值 + 纯单元格编辑时，JS 只生成行补丁 JSON，由 Rust
// 逐行拼接；未改动条目压缩流逐字节不变（I1），编辑保留原样式索引。
// 不满足条件（清理格 / 带样式变更）回落原 gateway 路径。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { createHash } from 'node:crypto'

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

async function loadTsModule(entry) {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  })
  const code = built.outputFiles?.[0]?.text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}
const { driftedEntriesFromPaths } = await loadTsModule('src/shared/zip-raw.ts')

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-stream-save-'))
let limitsOverride = null
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
  settings: {
    get: (key, fallback) => (key === 'xlsx.limits' && limitsOverride ? limitsOverride : fallback),
  },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
  limitsOverride = null
})

const pageCall = (ref, op, input = {}, extra = {}) =>
  page.run({ ref, pageId: 'page-stream', op, input: JSON.stringify(input), ...extra }, {})

/** 生成带样式表 + 300 行数据的极简工作簿（A1 带 s="1" 样式）。 */
async function buildWorkbook(path) {
  const ROWS = 300
  const COLS = 5
  const letters = 'ABCDE'.split('')
  const rows = []
  for (let r = 1; r <= ROWS; r += 1) {
    const cells = []
    for (let c = 0; c < COLS; c += 1) {
      const addr = `${letters[c]}${r}`
      const style = r === 1 && c === 0 ? ' s="1"' : ''
      cells.push(`<c r="${addr}"${style}><v>${r * 10 + c}</v></c>`)
    }
    rows.push(`<row r="${r}">${cells.join('')}</row>`)
  }
  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:E${ROWS}"/><sheetData>${rows.join('')}</sheetData></worksheet>`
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
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
        '<borders count="1"><border/></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
        '</styleSheet>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(sheetXml),
  })
  await writeFile(path, zip)
  return { path, ref: pathToFileURL(path).href }
}

async function prepare(path) {
  const ref = pathToFileURL(path).href
  const opened = await pageCall(ref, 'open')
  const attached = await pageCall(ref, 'attach', { pageId: 'page-stream' })
  return { ref, opened, attached }
}

test('流式保存：纯单元格编辑走 stream_patches，保留样式、未改条目逐字节不变', async () => {
  const { path } = await buildWorkbook(join(tempDir, 'stream.xlsx'))
  const before = new Uint8Array(await readFile(path))
  const { ref, opened, attached } = await prepare(path)

  limitsOverride = { maxInlinePatchPartBytes: 1_000 }
  let ctxWriteCalled = false
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async () => {
        ctxWriteCalled = true
      },
    },
    changed: () => undefined,
  }
  let receipt
  try {
    receipt = await page.run(
      {
        ref,
        pageId: 'page-stream',
        op: 'save',
        token: attached.token,
        input: JSON.stringify({
          baseHash: opened.hash,
          request: {
            edits: [
              { sheetName: 'S', row: 0, column: 0, writeValue: true, cell: { value: 'edited' } },
              { sheetName: 'S', row: 10, column: 2, writeValue: true, cell: { formula: '=SUM(A1:A2)' } },
              { sheetName: 'S', row: 2, column: 4, writeValue: true, cell: { value: 123.5 } },
            ],
            structuralOps: [],
          },
        }),
      },
      ctx,
    )
  } finally {
    limitsOverride = null
  }

  assert.equal(receipt.applied, 3)
  assert.ok(
    Array.isArray(receipt.notices) && receipt.notices.some((n) => n.includes('recalc-skipped')),
    `应标记大表流式保存跳过重算：${JSON.stringify(receipt.notices)}`,
  )
  assert.equal(ctxWriteCalled, false, '流式保存应直接落盘，不把整份产物交给 ctx.fs.write')
  const after = new Uint8Array(await readFile(path))
  assert.equal(receipt.size, after.byteLength)
  assert.equal(
    receipt.hash,
    createHash('sha256').update(after).digest('hex'),
  )

  // I1：只有 xl/worksheets/sheet1.xml 被改动，其余条目压缩流逐字节相同
  const beforePath = join(tempDir, 'stream-before.xlsx')
  await writeFile(beforePath, before)
  assert.deepEqual(
    await driftedEntriesFromPaths(beforePath, path, ['xl/worksheets/sheet1.xml']),
    [],
  )

  const saved = unzipSync(after)
  const sheet = strFromU8(saved['xl/worksheets/sheet1.xml'])
  assert.ok(
    sheet.includes('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">edited</t></is></c>'),
    `A1 应保留样式 s=1 并写入新值：\n${sheet.slice(0, 400)}`,
  )
  assert.ok(sheet.includes('<c r="C11"><f>SUM(A1:A2)</f></c>'))
  assert.ok(sheet.includes('<c r="E3"><v>123.5</v></c>'))
  // 未编辑的单元格保持原样
  assert.ok(sheet.includes('<c r="B1"><v>11</v></c>'))
  assert.ok(sheet.includes('<c r="A300"><v>3000</v></c>'))
  assert.equal(strFromU8(saved['xl/styles.xml']), unzipSync(before)['xl/styles.xml'] ? strFromU8(unzipSync(before)['xl/styles.xml']) : '')
})

test('不符合流式条件时回落原 gateway 路径：清空格 / 带样式变更', async () => {
  const { path } = await buildWorkbook(join(tempDir, 'fallback.xlsx'))
  const { ref, opened, attached } = await prepare(path)
  limitsOverride = { maxInlinePatchPartBytes: 1_000 }
  let ctxWriteCalled = false
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async (target, bytes) => {
        ctxWriteCalled = true
        await writeFile(new URL(target), bytes)
      },
    },
    changed: () => undefined,
  }
  try {
    const receipt = await page.run(
      {
        ref,
        pageId: 'page-stream',
        op: 'save',
        token: attached.token,
        input: JSON.stringify({
          baseHash: opened.hash,
          request: {
            edits: [
              { sheetName: 'S', row: 0, column: 0, writeValue: true, cell: { value: null } },
            ],
            structuralOps: [],
          },
        }),
      },
      ctx,
    )
    assert.equal(receipt.applied, 1)
    assert.equal(ctxWriteCalled, true, '回退路径必须走 ctx.fs.write')
    const saved = unzipSync(new Uint8Array(await readFile(path)))
    const sheet = strFromU8(saved['xl/worksheets/sheet1.xml'])
    // 清空 A1：cell 被移除（保留样式时可能留下 <c r="A1" s="1"/>，两者都可接受）
    assert.equal(/<c r="A1"[^>]*><v>10<\/v><\/c>/.test(sheet), false)
  } finally {
    limitsOverride = null
  }
})
