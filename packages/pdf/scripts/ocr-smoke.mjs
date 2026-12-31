#!/usr/bin/env node
// OCR 冒烟：不打开 WorkStudio，直接用构建好的 engine 调 pdf.read。
//
//   node packages/pdf/scripts/ocr-smoke.mjs           # 用本机真实 OCR
//   node packages/pdf/scripts/ocr-smoke.mjs --fake    # 用假 OCR 验证插件链路
//   ... --engine <path/to/dist/engine.js>              # 测已安装副本
//   ... --pdf <path/to/scan.pdf>                       # 用真实文件
//
// 真实模式需要：
//   - 系统 tesseract + pdftoppm/mutool/gs，或
//   - WORKSTUDIO_PDF_OCR_CMD（外部 OCR 命令）
//
// 假模式只测「协议 / 门控 / 版面 / pdf.read 接线」，不代表识别质量。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fake = process.argv.includes('--fake')
const pdfAt = process.argv.indexOf('--pdf')
const requestedPdf =
  pdfAt >= 0 && process.argv[pdfAt + 1] ? resolve(process.argv[pdfAt + 1]) : null
const engineAt = process.argv.indexOf('--engine')
const enginePath =
  engineAt >= 0 && process.argv[engineAt + 1]
    ? resolve(process.argv[engineAt + 1])
    : join(root, 'dist/engine.js')
const work = await mkdtemp(join(tmpdir(), 'pdf-ocr-smoke-'))

async function makeSample() {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([595, 842])
  page.drawText('OCR smoke test', { x: 60, y: 760, size: 24, font, color: rgb(0, 0, 0) })
  page.drawText('Invoice 12345 total 678.90', {
    x: 60,
    y: 710,
    size: 16,
    font,
    color: rgb(0, 0, 0),
  })
  const path = join(work, 'ocr-sample.pdf')
  await writeFile(path, await pdf.save())
  return path
}

async function installFakeOcr() {
  const adapter = join(work, 'fake-ocr.mjs')
  await writeFile(
    adapter,
    `let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  JSON.parse(input)
  process.stdout.write(JSON.stringify({
    engine: 'fake-ocr',
    paperShare: 0.9,
    lines: [
      { text: 'OCR smoke test', confidence: 0.94, box: [0.10, 0.89, 0.35, 0.03] },
      { text: 'Invoice 12345 total 678.90', confidence: 0.91, box: [0.10, 0.83, 0.55, 0.025] },
    ],
  }))
})
`,
  )
  process.env.WORKSTUDIO_PDF_OCR_CMD = JSON.stringify([process.execPath, adapter])
  console.log('OCR engine: fake external command')
}

async function main() {
  if (fake) await installFakeOcr()
  else if (process.env.WORKSTUDIO_PDF_OCR_CMD) {
    console.log(`OCR engine: external ${process.env.WORKSTUDIO_PDF_OCR_CMD}`)
  } else {
    console.log('OCR engine: system tesseract + rasterizer (if installed)')
  }

  const pdfPath = requestedPdf ?? (await makeSample())
  const ref = pathToFileURL(pdfPath).href
  console.log(`engine: ${enginePath}`)
  const engine = await import(`${pathToFileURL(enginePath).href}?v=${Date.now()}`)
  const plugin = engine.workstudio
  const saveTarget = join(work, 'copy.pdf')
  plugin.lifecycle?.activate?.({
    pluginId: 'pdf',
    dataDir: work,
    tempDir: work,
    settings: { get: (_k, fallback) => fallback, set: () => undefined, watch: () => () => undefined },
    secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
    credentials: {},
    events: { emit: () => undefined },
    files: {
      resolveInput: () => {
        throw new Error('not used')
      },
      resolveSave: () => saveTarget,
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
  const ctx = {
    fs: {
      read: async (target) => new Uint8Array(await readFile(new URL(target))),
      write: async (target, bytes) => writeFile(new URL(target), bytes),
    },
    access: {},
    settings: { get: () => undefined, watch: () => () => undefined },
    credentials: {},
    changed: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
  const read = plugin.commands['pdf.read']

  const context = await read.run({ ref, what: 'context' }, ctx)
  console.log('\n--- context ---')
  console.log(context)

  try {
    const text = await read.run({ ref, what: 'text', page: 1, ocr: true, forceOcr: true }, ctx)
    console.log('\n--- text (ocr) ---')
    console.log(text)

    const blocks = await read.run(
      { ref, what: 'blocks', page: 1, ocr: true, forceOcr: true, limit: 1 },
      ctx,
    )
    console.log('\n--- blocks (ocr) ---')
    console.log(
      JSON.stringify(
        {
          source: blocks.pages?.[0]?.source,
          confidence: blocks.pages?.[0]?.confidence,
          warnings: blocks.pages?.[0]?.warnings,
          blocks: blocks.pages?.[0]?.blocks,
        },
        null,
        2,
      ),
    )

    const found = await read.run(
      { ref, what: 'find', page: 1, query: 'Invoice', ocr: true, forceOcr: true },
      ctx,
    )
    console.log('\n--- find (ocr) ---')
    console.log(JSON.stringify(found, null, 2))
    console.log('\nOCR smoke passed.')
  } catch (error) {
    console.log('\nOCR smoke failed:')
    console.log(error instanceof Error ? error.message : String(error))
    console.log('\n检查：')
    console.log('  1. tesseract --version')
    console.log('  2. pdftoppm -v 或 mutool -v 或 gs --version')
    console.log('  3. 或设置 WORKSTUDIO_PDF_OCR_CMD')
    process.exitCode = 1
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

await main()
