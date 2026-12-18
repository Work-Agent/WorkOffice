// PDF → Office 导出（pdf2docx / pdf2pptx / pdf2xlsx）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const fixture = resolve(here, '../../../vendor/genoffice/packages/pdf2docx/tests/fixtures/invoice-text-merge.pdf')
const { workstudio } = await import(pathToFileURL(join(root, 'dist/engine.js')).href)
const command = workstudio.commands['pdf.convert']

function ctxWith() {
  return {
    fs: {
      read: async (ref) => new Uint8Array(await readFile(fileURLToPath(ref))),
      write: async (ref, bytes) => writeFile(fileURLToPath(ref), bytes),
    },
    changed: () => undefined,
    log: { info() {}, warn() {}, error() {} },
  }
}

test('pdf.convert：导出 docx / pptx / xlsx 并返回页面与 warnings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-convert-'))
  try {
    const source = join(dir, 'invoice.pdf')
    await writeFile(source, await readFile(fixture))
    const ref = pathToFileURL(source).href
    for (const [to, magic] of [
      ['docx', 'word/document.xml'],
      ['pptx', 'ppt/presentation.xml'],
      ['xlsx', 'xl/workbook.xml'],
    ]) {
      const result = await command.run({ ref, to }, ctxWith())
      assert.equal(result.format, to)
      assert.equal(result.pages, 1)
      assert.ok(result.size > 1000)
      assert.match(result.hash, /^[0-9a-f]{64}$/)
      assert.ok(Array.isArray(result.warnings))
      const outPath = join(dir, `invoice.${to}`)
      assert.equal(result.target, pathToFileURL(outPath).href)
      assert.equal((await stat(outPath)).size, result.size)
      const bytes = await readFile(outPath)
      assert.equal(bytes[0], 0x50)
      assert.equal(bytes[1], 0x4b)
      // 包内确实有该格式的核心部件
      const { default: JSZip } = await import('jszip')
      const zip = await JSZip.loadAsync(bytes)
      assert.ok(zip.file(magic), `缺少 ${magic}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pdf.convert：拒绝覆盖原 PDF 与错误 target 扩展名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-convert-'))
  try {
    const source = join(dir, 'invoice.pdf')
    await writeFile(source, await readFile(fixture))
    const ref = pathToFileURL(source).href
    await assert.rejects(
      () => command.run({ ref, to: 'docx', target: ref }, ctxWith()),
      /command\.invalid/,
    )
    await assert.rejects(
      () =>
        command.run(
          { ref, to: 'docx', target: pathToFileURL(join(dir, 'out.xlsx')).href },
          ctxWith(),
        ),
      /command\.invalid/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pdf.convertBytes：返回 Office 字节，不落盘', async () => {
  const bytes = await readFile(fixture)
  const result = await workstudio.commands['pdf.convertBytes'].run({
    base64: Buffer.from(bytes).toString('base64'),
    to: 'docx',
  })
  assert.ok(result.pages >= 1)
  assert.ok(Buffer.from(result.bytes, 'base64').subarray(0, 2).equals(Buffer.from('PK')))
})
