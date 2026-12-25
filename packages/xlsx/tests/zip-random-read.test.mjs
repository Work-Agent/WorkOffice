// ─── zip 按路径随机读（大文件不整份进内存）─────────────────────────────
//
// `shared/zip-raw.ts` 的 `openZipReader` / `listZipPartsFromPath` /
// `readZipPartFromPath`：读尾部 EOCD + 中央目录，只读目标 entry 的压缩段。
// 用 esbuild 把 TS 源打成 ESM（与 host-model 测试同一套路）。

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

import { strToU8, zipSync } from 'fflate'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-zip-random-'))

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
  assert.ok(code, `esbuild 没有产出 ${entry}`)
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const { openZipReader, listZipPartsFromPath, readZipPartFromPath, Zip64UnsupportedError } =
  await loadTsModule('src/shared/zip-raw.ts')

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

test('随机读：列出部件、读 stored/deflate 内容、缺部件返回 null', async () => {
  const path = join(tempDir, 'sample.xlsx')
  const stored = 'hello stored part'
  const deflated = 'x'.repeat(4096) + '<t>中文内容</t>'
  await writeFile(
    path,
    zipSync({
      '[Content_Types].xml': strToU8('<Types/>'),
      'xl/workbook.xml': strToU8('<workbook/>'),
      'xl/sharedStrings.xml': [strToU8(deflated), { level: 0 }],
      'xl/stored.txt': [strToU8(stored), { level: 0 }],
    }),
  )

  const parts = await listZipPartsFromPath(path)
  assert.equal(parts.size, 4)
  assert.ok(parts.has('xl/worksheets/sheet1.xml') === false)

  assert.equal(
    new TextDecoder().decode(await readZipPartFromPath(path, 'xl/sharedStrings.xml')),
    deflated,
  )
  assert.equal(
    new TextDecoder().decode(await readZipPartFromPath(path, 'xl/stored.txt')),
    stored,
  )
  assert.equal(await readZipPartFromPath(path, 'xl/missing.xml'), null)

  const reader = await openZipReader(path)
  try {
    assert.equal(reader.has('xl/workbook.xml'), true)
    assert.equal(await reader.readText('xl/missing.xml'), null)
    assert.equal(await reader.readText('xl/stored.txt'), stored)
  } finally {
    await reader.close()
  }
})

test('随机读：非 zip 文件报错（不静默返回空包）', async () => {
  const path = join(tempDir, 'not-zip.bin')
  await writeFile(path, new Uint8Array(128).fill(7))
  await assert.rejects(() => listZipPartsFromPath(path), /ZIP|zip|EOCD/)
  // 导出类存在（zip64 分支错误类型）
  assert.equal(typeof Zip64UnsupportedError, 'function')
})
