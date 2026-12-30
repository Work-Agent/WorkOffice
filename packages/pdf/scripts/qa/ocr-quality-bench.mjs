#!/usr/bin/env node
// ─── FU-08：OCR 质量基准（真实离线 tesseract-wasm 引擎） ─────────────
//
// 对三份小型基准样本比较默认 / binarize / adaptiveDpi 三种渲染设置：
//   - CJK 表单：tests/fixtures/ocr-acceptance.pdf
//   - 模糊低清晰度表单：tests/fixtures/ocr-blurred-acceptance.pdf
//   - 拉丁表格（运行时用 pdf-lib 合成）：Model / Qty / Price
//
// 输出指标体系：
//   - 表单文字精确命中（TL-410 / 设备验收单 / 合格）
//   - field 模式字段识别状态与值（设备编号）
//   - 模糊样本的 recognized / unrecognized 字段分布
//   - 表格预期 token 命中率与 OCR 文本片段
//   - 平均页置信度 / warning 数 / prompt 行数
//
// 运行：
//   pnpm --filter @workstudio/plugin-pdf build
//   pnpm --filter @workstudio/plugin-pdf qa:quality -- --out <result.json>

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outArg = process.argv.indexOf('--out')
const outFile =
  outArg >= 0 && process.argv[outArg + 1]
    ? resolve(process.argv[outArg + 1])
    : join(root, '.cache/fu01/quality-result.json')
const engine = await import(`${pathToFileURL(join(root, 'dist/engine.js')).href}?quality=${Date.now()}`)

const variants = [
  { id: 'default', settings: { adaptiveDpi: false, preprocess: 'none' } },
  { id: 'binarize', settings: { adaptiveDpi: false, preprocess: 'binarize' } },
  { id: 'adaptive', settings: { adaptiveDpi: true, preprocess: 'none' } },
]

const acceptance = new URL('../../tests/fixtures/ocr-acceptance.pdf', import.meta.url)
const blurred = new URL('../../tests/fixtures/ocr-blurred-acceptance.pdf', import.meta.url)

async function makeTableFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-ocr-quality-'))
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([595, 842])
  const rows = [
    ['Model', 'Qty', 'Price'],
    ['TL-410', '12', '680.00'],
    ['BK-716', '3', '120.50'],
    ['MX-220', '8', '49.90'],
  ]
  const xs = [70, 320, 440]
  for (let i = 1; i < rows.length; i++) {
    const y = 700 - i * 90
    page.drawLine({
      start: { x: 60, y },
      end: { x: 540, y },
      thickness: 1.5,
      color: rgb(0, 0, 0),
    })
  }
  for (let i = 0; i < rows.length; i++) {
    const y = 730 - i * 90
    rows[i].forEach((text, col) => {
      page.drawText(text, { x: xs[col], y, size: 24, font, color: rgb(0, 0, 0) })
    })
  }
  const path = join(dir, 'table.pdf')
  await writeFile(path, await doc.save())
  return { dir, path }
}

function contextFor() {
  return {
    fs: {
      read: async (ref) => new Uint8Array(await readFile(new URL(ref))),
      write: async () => undefined,
    },
    access: {},
    settings: { get: () => undefined, watch: () => () => undefined },
    credentials: {},
    changed: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }
}

function activate(dataDir, ocrSettings) {
  engine.workstudio.lifecycle?.activate?.({
    pluginId: 'pdf',
    dataDir,
    tempDir: dataDir,
    settings: {
      get: (key, fallback) => (key === 'ocr' ? { ...ocrSettings } : fallback),
      set: () => undefined,
      watch: () => () => undefined,
    },
    secrets: { availability: () => ({ available: false }), get: async () => null, set: async () => undefined },
    credentials: {},
    events: { emit: () => undefined },
    files: {
      resolveInput: () => {
        throw new Error('not used')
      },
      resolveSave: () => {
        throw new Error('not used')
      },
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
}

function expectedTokensOf(text) {
  return ['Model', 'Qty', 'Price', 'TL-410', 'BK-716', 'MX-220', '680.00', '120.50', '49.90'].filter(
    (token) => text.toUpperCase().includes(token.toUpperCase()),
  )
}

async function runVariant(variant, tablePath) {
  const dir = await mkdtemp(join(tmpdir(), `pdf-ocr-quality-${variant.id}-`))
  const previousCmd = process.env.WORKSTUDIO_PDF_OCR_CMD
  const previousPreprocess = process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
  const previousAdaptive = process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
  delete process.env.WORKSTUDIO_PDF_OCR_CMD
  delete process.env.WORKSTUDIO_PDF_OCR_PREPROCESS
  delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
  try {
    activate(dir, variant.settings)
    const ctx = contextFor()
    const read = (ref, input) => engine.workstudio.commands['pdf.read'].run({ ref, ...input }, ctx)

    const acceptanceText = await read(acceptance.href, {
      what: 'text',
      page: 1,
      ocr: true,
      forceOcr: true,
    })
    const acceptanceBlocks = await read(acceptance.href, {
      what: 'blocks',
      page: 1,
      ocr: true,
      forceOcr: true,
    })
    const acceptanceFields = await read(acceptance.href, {
      what: 'find',
      fromPage: 1,
      query: '设备编号',
      ocr: true,
      mode: 'field',
    })
    const blurredFields = await read(blurred.href, {
      what: 'find',
      fromPage: 1,
      query: '设备编号',
      ocr: true,
      mode: 'field',
    })
    const tableBlocks = await read(pathToFileURL(tablePath).href, {
      what: 'blocks',
      page: 1,
      ocr: true,
      forceOcr: true,
    })
    const tablePage = tableBlocks.pages?.[0] ?? {}
    const tableText = (tablePage.blocks ?? []).map((block) => block.text ?? '').join('\n')
    const tableTokens = expectedTokensOf(tableText)
    const expectedTokens = ['Model', 'Qty', 'Price', 'TL-410', 'BK-716', 'MX-220', '680.00', '120.50', '49.90']
    const acceptancePage = acceptanceBlocks.pages?.[0] ?? {}
    const acceptanceTokens = ['设备验收单', 'TL-410', '合格'].filter((token) =>
      acceptanceText.includes(token),
    )
    return {
      variant: variant.id,
      acceptance: {
        expected: ['设备验收单', 'TL-410', '合格'],
        matched: acceptanceTokens,
        exact: acceptanceTokens.length,
        confidence: acceptancePage.confidence ?? null,
        warnings: acceptancePage.warnings ?? [],
        source: acceptancePage.source ?? null,
        blocks: (acceptancePage.blocks ?? []).length,
        field: acceptanceFields.hits?.[0]?.field ?? null,
        textSnippet: String(acceptanceText).slice(0, 160),
      },
      blurred: {
        scanned: blurredFields.scanned ?? null,
        fields: (blurredFields.hits ?? []).map((hit) => ({
          page: hit.page,
          field: hit.field ?? null,
        })),
        recognized: (blurredFields.hits ?? []).filter(
          (hit) => hit.field?.status === 'recognized',
        ).length,
        unrecognized: (blurredFields.hits ?? []).filter(
          (hit) => hit.field?.status === 'unrecognized',
        ).length,
      },
      table: {
        expectedCount: expectedTokens.length,
        matchedCount: tableTokens.length,
        matched: tableTokens,
        missing: expectedTokens.filter((token) => !tableTokens.includes(token)),
        confidence: tablePage.confidence ?? null,
        warnings: tablePage.warnings ?? [],
        blocks: (tablePage.blocks ?? []).length,
        textSnippet: tableText.slice(0, 200),
      },
    }
  } finally {
    if (previousCmd !== undefined) process.env.WORKSTUDIO_PDF_OCR_CMD = previousCmd
    if (previousPreprocess !== undefined) process.env.WORKSTUDIO_PDF_OCR_PREPROCESS = previousPreprocess
    if (previousAdaptive !== undefined) process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI = previousAdaptive
    else delete process.env.WORKSTUDIO_PDF_OCR_ADAPTIVE_DPI
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const table = await makeTableFixture()
const report = {
  generatedAt: new Date().toISOString(),
  engine: 'tesseract-wasm (fixtures via pdf.read ocr:true forceOcr:true)',
  languages: ['chi_sim', 'eng'],
  variants: {},
}
try {
  for (const variant of variants) {
    report.variants[variant.id] = await runVariant(variant, table.path)
  }
  await (await import('node:fs/promises')).mkdir(dirname(outFile), { recursive: true })
  await writeFile(outFile, JSON.stringify(report, null, 2))
  console.log(JSON.stringify({
    outFile,
    variants: Object.fromEntries(
      Object.entries(report.variants).map(([id, value]) => [
        id,
        {
          acceptanceExact: `${value.acceptance.exact}/${value.acceptance.expected.length}`,
          acceptanceConfidence: value.acceptance.confidence,
          acceptanceField: value.acceptance.field?.value ?? value.acceptance.field?.status ?? null,
          blurredRecognized: value.blurred.recognized,
          blurredUnrecognized: value.blurred.unrecognized,
          tableMatch: `${value.table.matchedCount}/${value.table.expectedCount}`,
          tableMissing: value.table.missing,
        },
      ]),
    ),
  }, null, 2))
} finally {
  await rm(table.dir, { recursive: true, force: true })
}
