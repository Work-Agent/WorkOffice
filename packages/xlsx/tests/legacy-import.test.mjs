// 旧版工作簿导入：.xls / .ods → 同目录 .xlsx 副本（wasm convert_workbook）。
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']
const fixtures = join(root, '../../vendor/genoffice/apps/sheets/native/xlsx-engine/tests/fixtures')

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-legacy-'))
workstudio.lifecycle.activate({
  pluginId: 'xlsx',
  tempDir,
  dataDir: tempDir,
  files: { resolveSave: () => join(tempDir, 'unused.xlsx') },
})

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

const call = (ref, op, input = {}, extra = {}) =>
  page.run({ ref, pageId: 'legacy-page', op, input: JSON.stringify(input), ...extra }, {})

test('.xls：读取与页面打开都落到 .xlsx 副本，原文件不动', async () => {
  const source = join(tempDir, 'legacy.xls')
  const copy = join(tempDir, 'legacy.xlsx')
  await copyFile(join(fixtures, 'cell-styles.xls'), source)
  await rm(copy, { force: true })
  const ref = pathToFileURL(source).href

  const read = await workstudio.commands['xlsx.read'].run({ ref, what: 'context' }, {})
  assert.match(read.text, /sheets=1/)
  assert.ok((await stat(copy)).size > 0, '应生成 .xlsx 副本')

  const opened = await call(ref, 'open')
  assert.equal(opened.format, 'xls')
  assert.equal(opened.name, 'legacy.xlsx')
  assert.equal(opened.importRef, pathToFileURL(copy).href)

  const meta = await call(ref, 'meta')
  assert.equal(meta.format, 'xls')
  assert.ok(meta.sheets.length >= 1)
  const sheetId = meta.sheets[0].id
  const range = await call(ref, 'range', {
    sheetId,
    range: { startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 },
  })
  assert.ok(range.rows.length > 0)

  // 保存落到副本，源 .xls 不变。
  const original = await readFile(source)
  const attached = await call(ref, 'attach', { pageId: 'legacy-page' })
  const saved = await page.run(
    {
      ref,
      pageId: 'legacy-page',
      op: 'save',
      token: attached.token,
      input: JSON.stringify({ baseHash: opened.hash, request: { edits: [] } }),
    },
    {
      fs: {
        read: async () => new Uint8Array(await readFile(copy)),
        write: async (_target, bytes) => writeFile(copy, bytes),
      },
      changed: () => undefined,
    },
  )
  assert.equal(saved.savedRef, pathToFileURL(copy).href)
  assert.deepEqual(await readFile(source), original)
})

test('.ods：同样导入为 .xlsx 副本并可读', async () => {
  const source = join(tempDir, 'legacy.ods')
  await copyFile(join(fixtures, 'cross-sheet-references.ods'), source)
  await rm(join(tempDir, 'legacy.xlsx'), { force: true })
  const ref = pathToFileURL(source).href

  const meta = await call(ref, 'meta')
  assert.equal(meta.format, 'ods')
  assert.ok(meta.sheets.length >= 1)
  assert.ok((await stat(join(tempDir, 'legacy.xlsx'))).size > 0)
})

test('create：拒绝新建 .xls / .ods', async () => {
  for (const name of ['new.xls', 'new.ods']) {
    await assert.rejects(
      () => workstudio.commands['xlsx.create'].run({ ref: pathToFileURL(join(tempDir, name)).href }, {}),
      /command\.invalid/,
    )
  }
})
