// ─── CSV 原编码写回：UTF-16 LE/BE ─────────────────────────────────────
//
// 编码写回以前统一 UTF-8，UTF-16 源保存后整份变
// UTF-8。现在方言里记的编码会一路带到 `encodeCsvBytes`：UTF-16 LE/BE 按源
// 编码写回（BOM 字节随方言），legacy（GB18030 等）仍统一 UTF-8。

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const page = workstudio.commands['xlsx.page']

const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-csv-encoding-'))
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
  page.run({ ref, pageId: 'page-csv-enc', op, input: JSON.stringify(input) }, {})

/** UTF-16 文本 → 带/不带 BOM 的字节。 */
function utf16Bytes(text, little, bom) {
  const bytes = new Uint8Array(text.length * 2 + (bom ? 2 : 0))
  let at = 0
  if (bom) {
    bytes[at++] = little ? 0xff : 0xfe
    bytes[at++] = little ? 0xfe : 0xff
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    bytes[at++] = little ? code & 0xff : code >> 8
    bytes[at++] = little ? code >> 8 : code & 0xff
  }
  return bytes
}

async function saveCsv(path, bytes, text, encoding) {
  await writeFile(path, bytes)
  const ref = pathToFileURL(path).href
  const meta = await call(ref, 'meta')
  assert.equal(meta.csvDialect.encoding, encoding)
  const opened = await call(ref, 'open')
  const attached = await call(ref, 'attach', { pageId: 'page-csv-enc' })
  const ctx = {
    fs: {
      read: async () => new Uint8Array(await readFile(path)),
      write: async (_target, output) => {
        await writeFile(path, output)
      },
    },
    changed: () => undefined,
  }
  await page.run(
    {
      ref,
      pageId: 'page-csv-enc',
      op: 'save',
      token: attached.token,
      input: { baseHash: opened.hash, csvText: text },
    },
    ctx,
  )
  return new Uint8Array(await readFile(path))
}

test('UTF-16 LE 源：保存后仍是 UTF-16 LE + BOM', async () => {
  const path = join(tempDir, 'le.csv')
  const out = await saveCsv(path, utf16Bytes('a,b\r\n1,2\r\n', true, true), 'a,b\r\n3,4\r\n', 'utf-16le')
  assert.deepEqual([...out.slice(0, 2)], [0xff, 0xfe])
  assert.equal(new TextDecoder('utf-16le').decode(out.slice(2)), 'a,b\r\n3,4\r\n')
})

test('UTF-16 BE 源：保存后仍是 UTF-16 BE + BOM', async () => {
  const path = join(tempDir, 'be.csv')
  const out = await saveCsv(path, utf16Bytes('a,b\r\n1,2\r\n', false, true), 'a,b\r\n5,6\r\n', 'utf-16be')
  assert.deepEqual([...out.slice(0, 2)], [0xfe, 0xff])
  assert.equal(new TextDecoder('utf-16be').decode(out.slice(2)), 'a,b\r\n5,6\r\n')
})

test('UTF-8 源保持 UTF-8 + BOM（回归）', async () => {
  const path = join(tempDir, 'utf8.csv')
  const original = new TextEncoder().encode('a,b\r\n1,2\r\n')
  const withBom = new Uint8Array(original.length + 3)
  withBom.set([0xef, 0xbb, 0xbf])
  withBom.set(original, 3)
  const out = await saveCsv(path, withBom, 'a,b\r\n7,8\r\n', 'utf-8')
  assert.deepEqual([...out.slice(0, 3)], [0xef, 0xbb, 0xbf])
  assert.equal(new TextDecoder('utf-8').decode(out.slice(3)), 'a,b\r\n7,8\r\n')
})
