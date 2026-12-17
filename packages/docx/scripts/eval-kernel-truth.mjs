#!/usr/bin/env node
// 用上游 Word 探针 truth.json 评估旧/新排版内核：字体行高因子与表格 autofit 列宽。
// 不替代人工确认，只回答“哪个内核更接近 Word 探针值”。
import { build } from 'esbuild'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm, readFile, readdir, writeFile } from 'node:fs/promises'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(root, '../..')
const truthsDir = join(repo, 'vendor/genoffice/packages/docx-engine/tests/fixtures/truths')
const verbose = process.argv.includes('--verbose')

const entry = join(root, '.eval-truth-entry.ts')
await writeFile(
  entry,
  [
    "export { parseDocx } from '@genoffice/docx-engine'",
    "export * as legacy from './src/editor/line-metrics.ts'",
    "export * as next from './src/editor/text-layout/font-rules/index.ts'",
    "export { setFontMetricsProvider, prefetchFaces } from './src/editor/font-resolve.ts'",
    "export * as convert from './src/editor/editor/convert.ts'",
    "export * as table from './src/editor/table-layout/index.ts'",
    "export { isCjk } from './src/editor/line-metrics.ts'",
    '',
  ].join('\n'),
)
const outfile = join(root, '.eval-truth-bundle.mjs')
await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  tsconfig: join(root, 'tsconfig.json'),
  external: [
    'node:*', 'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
    'assert', 'url', 'http', 'https', 'net', 'tls',
  ],
  loader: { '.json': 'json', '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'dataurl', '.woff2': 'dataurl' },
})
const mod = await import(`file://${outfile.replaceAll('\\', '/')}`)
await rm(entry, { force: true })
await rm(outfile, { force: true })

const truths = []
for (const name of (await readdir(truthsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
  try {
    const raw = JSON.parse(await readFile(join(truthsDir, name, 'truth.json'), 'utf8'))
    truths.push({ ...raw, id: raw.id ?? name, dir: join(truthsDir, name) })
  } catch {
    /* skip non-truth dirs */
  }
}

async function parseProbe(dir, docx = 'probe.docx') {
  try {
    return await mod.parseDocx(new Uint8Array(await readFile(join(dir, docx))))
  } catch {
    return null
  }
}

async function stubInstalledFaces(faces) {
  const byKey = new Map(faces.map((f) => [f.family.normalize('NFKC').toLowerCase(), f]))
  mod.setFontMetricsProvider(async (family) => {
    const f = byKey.get(family)
    return f ? ({ ...f, xAvgCharWidth: f.xAvgCharWidth ?? null }) : null
  })
  await mod.prefetchFaces(faces.map((f) => f.family))
}

const near = (a, b, tol) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= tol
const fmt = (n) => (typeof n === 'number' ? (Math.round(n * 10000) / 10000).toString() : String(n))

// ─── 字体 truth ───────────────────────────────────────────────────────
const FONT_KINDS = new Set([
  'factor', 'cjkFactor', 'aliasFace', 'simsunGap', 'embeddedFactor', 'latinLineFactor', 'cssFamilyIncludes',
])
const fontStats = { cases: 0, oldPass: 0, newPass: 0, both: 0, oldOnly: 0, newOnly: 0, neither: 0, skipped: 0 }
const fontDetails = []
for (const t of truths) {
  if (t.class !== 'pure') continue
  const cases = (t.cases ?? []).filter((c) => FONT_KINDS.has(c.kind))
  if (cases.length === 0) continue
  if (t.status === 'failing') {
    fontStats.skipped += cases.length
    continue
  }
  if (t.installed) await stubInstalledFaces(t.installed)
  else mod.setFontMetricsProvider(undefined)
  const parsedCache = new Map()
  const parsedFor = async (docx) => {
    const key = docx ?? 'probe.docx'
    if (!parsedCache.has(key)) parsedCache.set(key, await parseProbe(t.dir, key))
    return parsedCache.get(key)
  }
  for (const [i, c] of cases.entries()) {
    if (c.status === 'failing') {
      fontStats.skipped += 1
      continue
    }
    const parsed = await parsedFor(c.docx)
    const fontTable = parsed?.fontTable ?? null
    mod.legacy.setDocFontTable?.(fontTable)
    mod.next.setDocFontTable?.(fontTable)
    const tol = c.tol ?? 0.0001
    let isPass = (val) => near(val, c.expect, tol)
    let oldVal
    let newVal
    const font = c.font
    if (c.kind === 'factor') {
      oldVal = mod.legacy.lineHeightFactor(font)
      newVal = mod.next.lineHeightFactor(font)
    } else if (c.kind === 'cjkFactor') {
      oldVal = mod.legacy.cjkDeclaredLineFactor(font)
      newVal = mod.next.cjkDeclaredLineFactor(font)
      isPass = (val) => val === c.expect
    } else if (c.kind === 'aliasFace') {
      oldVal = mod.legacy.wordMetricAliasFace(font)
      newVal = mod.next.wordMetricAliasFace(font)
      isPass = (val) => val === c.expect
    } else if (c.kind === 'simsunGap') {
      oldVal = mod.legacy.simsunGapLineFactor(font)
      newVal = mod.next.simsunGapLineFactor(font)
      isPass = (val) => val === c.expect
    } else if (c.kind === 'cssFamilyIncludes') {
      oldVal = mod.legacy.cssFontFamily(font).includes(c.expect)
      newVal = mod.next.cssFontFamily(font).includes(c.expect)
      isPass = (val) => val === true
    } else if (c.kind === 'latinLineFactor') {
      oldVal = undefined
      newVal = mod.next.latinLineFactor(font)
      isPass = (val) => near(val, c.expect, c.tol ?? 0.0001)
    } else if (c.kind === 'embeddedFactor') {
      const embedded = [{
        family: c.family,
        ascent: c.ascent,
        descent: c.descent,
        lineGap: c.lineGap,
        styled: false,
      }]
      mod.legacy.setEmbeddedLineMetrics?.(embedded)
      mod.next.setEmbeddedLineMetrics?.(embedded)
      oldVal = mod.legacy.lineHeightFactor(c.family)
      newVal = mod.next.lineHeightFactor(c.family)
      mod.legacy.setEmbeddedLineMetrics?.([])
      mod.next.setEmbeddedLineMetrics?.([])
      isPass = (val) => near(val, c.expect, c.tol ?? 0.0001)
    } else {
      continue
    }
    const oldOk = oldVal === undefined ? false : isPass(oldVal)
    const newOk = newVal === undefined ? false : isPass(newVal)
    fontStats.cases += 1
    if (oldOk) fontStats.oldPass += 1
    if (newOk) fontStats.newPass += 1
    if (oldOk && newOk) fontStats.both += 1
    else if (oldOk) fontStats.oldOnly += 1
    else if (newOk) fontStats.newOnly += 1
    else fontStats.neither += 1
    if (oldOk !== newOk || !oldOk && !newOk || verbose) {
      fontDetails.push({
        truth: t.id,
        kind: c.kind,
        font,
        expect: c.expect,
        tol,
        oldVal,
        newVal,
        oldOk,
        newOk,
        note: c.note,
      })
    }
  }
}
if (fontStats.installedCleanup) mod.setFontMetricsProvider(undefined)

console.log('字体 truth 评估（Word 探针期望 vs 旧/新内核）')
console.log(
  `用例 ${fontStats.cases} · 旧通过 ${fontStats.oldPass} · 新通过 ${fontStats.newPass} · 都过 ${fontStats.both} · 仅旧过 ${fontStats.oldOnly} · 仅新过 ${fontStats.newOnly} · 都不过 ${fontStats.neither} · 跳过 ${fontStats.skipped}`,
)
const showFont = verbose ? fontDetails : fontDetails.filter((d) => !d.oldOk && !d.newOk || d.oldOk !== d.newOk)
if (showFont.length > 0) {
  console.log('\n差异/失败明细：')
  for (const d of showFont.slice(0, 120)) {
    console.log(
      `- [${d.truth}] ${d.kind} ${d.font ?? ''} 期望 ${fmt(d.expect)} ±${d.tol}｜旧 ${fmt(d.oldVal)} ${d.oldOk ? '✓' : '✗'}｜新 ${fmt(d.newVal)} ${d.newOk ? '✓' : '✗'}` +
        (d.note ? `（${d.note}）` : ''),
    )
  }
}

// ─── 表格 autofit truth ────────────────────────────────────────────────
function advanceProvider(c) {
  const regular = c.advancesEm
  const bold = { ...regular, ...(c.boldAdvancesEm ?? {}) }
  return {
    metrics: (style) => ({ ascent: 0, descent: 0, lineHeight: style.fontSizePx }),
    measure: (text, style) =>
      [...text].reduce(
        (sum, ch) =>
          sum +
          ((style.bold ? bold : regular)[ch] ?? (mod.isCjk(ch.codePointAt(0) ?? 0) ? 1 : 0.5)) *
            style.fontSizePx,
        0,
      ),
  }
}
function advanceMeasure(c) {
  return mod.table.textMeasureOf(advanceProvider(c))
}

const tableCases = []
for (const t of truths) {
  if (t.class !== 'pure') continue
  for (const [i, c] of (t.cases ?? []).entries()) {
    if (c.kind === 'autofitCols') tableCases.push({ truth: t, c, i })
  }
}
const tableStats = { cases: 0, oldPass: 0, newPass: 0, both: 0, oldOnly: 0, newOnly: 0, neither: 0, skipped: 0 }
const tableDetails = []
const parsedByDoc = new Map()
for (const { truth: t, c, i } of tableCases) {
  if (t.status === 'failing' || c.status === 'failing') {
    tableStats.skipped += 1
    continue
  }
  const key = t.dir + '|' + (c.docx ?? t.docx ?? 'probe.docx')
  if (!parsedByDoc.has(key)) parsedByDoc.set(key, await parseProbe(t.dir, c.docx ?? t.docx ?? 'probe.docx'))
  const parsed = parsedByDoc.get(key)
  if (!parsed) {
    tableStats.skipped += 1
    continue
  }
  const block = parsed.blocks.find((b) => b.docxIndex === c.block)
  const model = block?.table
  if (!model) {
    tableStats.skipped += 1
    continue
  }
  const avail = c.availTwips
  const fit = c.fitTwips ?? avail
  const want = Array.isArray(c.expect) ? c.expect : null
  if (!want) {
    tableStats.skipped += 1
    continue
  }
  const tol = c.tol ?? 1
  let oldWidths
  let newWidths
  if (c.advancesEm) {
    const measure = advanceMeasure(c)
    const defaults = mod.convert.pmDocOptions(parsed).defaultRun
    const legacyFlag = c.legacy === true
    oldWidths = mod.convert.expandAutofitColWidthsLegacy(model, avail, fit, advanceProvider(c), false, legacyFlag, defaults).colWidthsTwips ?? []
    newWidths = mod.table.layoutTableColumns(model, { avail, fit }, measure, { legacy: legacyFlag, defaults }).widths ?? []
  } else {
    const legacyFlag = c.legacy === true
    oldWidths = mod.convert.expandAutofitColWidthsLegacy(model, avail, fit, null, false, legacyFlag)?.colWidthsTwips ?? []
    newWidths = mod.table.expandAutofitColWidths(model, avail, fit, null, false, legacyFlag)?.colWidthsTwips ?? []
  }
  const passWidths = (widths) =>
    widths.length === want.length && widths.every((w, k) => Math.abs(w - want[k]) <= tol)
  const oldOk = passWidths(oldWidths)
  const newOk = passWidths(newWidths)
  tableStats.cases += 1
  if (oldOk) tableStats.oldPass += 1
  if (newOk) tableStats.newPass += 1
  if (oldOk && newOk) tableStats.both += 1
  else if (oldOk) tableStats.oldOnly += 1
  else if (newOk) tableStats.newOnly += 1
  else tableStats.neither += 1
  if (oldOk !== newOk || (!oldOk && !newOk) || verbose) {
    tableDetails.push({
      truth: t.id,
      idx: i,
      note: c.note,
      expect: want,
      tol,
      oldWidths,
      newWidths,
      oldOk,
      newOk,
    })
  }
}
console.log('\n表格 autofit truth 评估（Word 探针列宽 vs 旧/新内核）')
console.log(
  `用例 ${tableStats.cases} · 旧通过 ${tableStats.oldPass} · 新通过 ${tableStats.newPass} · 都过 ${tableStats.both} · 仅旧过 ${tableStats.oldOnly} · 仅新过 ${tableStats.newOnly} · 都不过 ${tableStats.neither} · 跳过 ${tableStats.skipped}`,
)
const showTable = verbose ? tableDetails : tableDetails.filter((d) => !d.oldOk && !d.newOk || d.oldOk !== d.newOk)
if (showTable.length > 0) {
  console.log('\n差异/失败明细：')
  for (const d of showTable.slice(0, 60)) {
    console.log(
      `- [${d.truth}#${d.idx}] 期望 [${d.expect.join(', ')}] ±${d.tol}｜旧 [${d.oldWidths.join(', ')}] ${d.oldOk ? '✓' : '✗'}｜新 [${d.newWidths.join(', ')}] ${d.newOk ? '✓' : '✗'}` +
        (d.note ? `（${d.note}）` : ''),
    )
  }
}
