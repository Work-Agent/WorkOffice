// 字体解析规则 `src/editor/text-layout/font-rules/*` + `stand-in-chains.generated.ts` 的回归测试。
//
// 用例来自上游 `apps/docs/tests/font-rules.test.ts`（vitest → node:test 改写）。
// 覆盖：resolveFace 的路由分类（shipped / prefix / altName / charset / fallback / script）、
// lineHeightFactor 的 resolver / pin / embedded / table / fallback 分层、以及
// STAND_IN_CHAINS 与 `packages/font-metrics/measurements/families` 清单的一致性。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const outdir = join(root, '.test-font-rules')

await build({
  entryPoints: [
    join(root, 'src/editor/text-layout/font-rules/index.ts'),
    join(root, 'src/editor/stand-in-chains.generated.ts'),
    join(root, 'src/editor/text-layout/font-rules/css-chains.ts'),
  ],
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  outdir: outdir,
  logLevel: 'error',
  tsconfig: join(root, 'tsconfig.json'),
})

const load = async (rel) => import(`file://${join(outdir, `${rel}.js`).replaceAll('\\', '/')}`)
const rules = await load('text-layout/font-rules/index')
const cssChains = await load('text-layout/font-rules/css-chains')
const generated = await load('stand-in-chains.generated')
await rm(outdir, { recursive: true, force: true })

const {
  arabicAltNameFace,
  arabicCodePageFace,
  cssFontFamily,
  krCharsetRoute,
  lineHeightFactor,
  resolveFace,
  setDocFontTable,
  setEmbeddedLineMetrics,
  tableLineHeightFactor,
} = rules
const { shadowedStandInRows, STAND_IN_CHAINS } = cssChains
const { STAND_IN_ALIAS_CHAINS } = generated

afterEach(() => {
  setDocFontTable([])
  setEmbeddedLineMetrics([])
})

test('resolveFace wraps the legacy answers for a face Word ships', () => {
  const d = resolveFace('Calibri')
  assert.equal(d.declared, 'calibri')
  assert.equal(d.face, 'Calibri')
  assert.equal(d.source, 'shipped')
  assert.equal(d.substituted, false)
  assert.equal(d.lineFactor, lineHeightFactor('Calibri'))
  assert.equal(d.chain, cssFontFamily('Calibri'))
  assert.equal(d.standIn, 'Carlito GO')
  assert.equal(d.kr, null)
  assert.equal(d.missingLatin, null)
})

test('classifies the PT name-prefix rule', () => {
  setDocFontTable([{ name: 'PT Astra Serif', panose: '020A0603040505020204' }])
  const d = resolveFace('PT Astra Serif')
  assert.equal(d.face, 'Arial')
  assert.equal(d.source, 'prefix')
  assert.equal(d.substituted, true)
  assert.deepEqual(d.path, ['pt astra serif', 'arial'])
})

test('paces a style-suffixed name by its base family', () => {
  setDocFontTable([
    { name: 'Bookman Old Style Bold', panose: '02050604050505020204', family: 'roman' },
    { name: 'Arial Bold', panose: '020B0604020202090204', family: 'swiss' },
  ])
  const bookman = resolveFace('Bookman Old Style Bold')
  assert.equal(bookman.face, 'Bookman Old Style')
  assert.equal(bookman.source, 'shipped')
  assert.equal(bookman.lineFactor, lineHeightFactor('Bookman Old Style'))
  assert.equal(bookman.lineFactor, 1.1738)
  assert.equal(lineHeightFactor('Arial Bold'), lineHeightFactor('Arial'))
  assert.equal(lineHeightFactor('Monotype Corsiva Italic'), lineHeightFactor('Monotype Corsiva'))
})

test('classifies a fontTable altName route', () => {
  setDocFontTable([{ name: 'Zebra Alt Probe', altName: 'Cambria' }])
  assert.equal(resolveFace('Zebra Alt Probe').face, 'Cambria')
  assert.equal(resolveFace('Zebra Alt Probe').source, 'altName')
})

test('classifies the charset-81 route and the Latin fallback', () => {
  setDocFontTable([
    { name: 'Zebra Hangul Probe', charset: '81', family: 'swiss' },
    { name: 'Zebra Plain Probe', family: 'swiss' },
  ])
  const kr = resolveFace('Zebra Hangul Probe')
  assert.equal(kr.source, 'charset')
  assert.equal(kr.kr, krCharsetRoute('Zebra Hangul Probe'))
  assert.equal(kr.kr, 'malgun')
  const latin = resolveFace('Zebra Plain Probe')
  assert.equal(latin.source, 'fallback')
  assert.equal(latin.face, 'Calibri')
  assert.equal(latin.missingLatin, 'calibri')
})

test('reads the Arabic code-page step from the resolver, chain and face agreeing', () => {
  setDocFontTable([
    { name: 'Zebra Kufi', charset: '00', csb0: '00000041' },
    { name: 'Zebra Kufi Alt', charset: '00', csb0: '00000041', altName: 'Verdana' },
  ])
  const sig = resolveFace('Zebra Kufi')
  assert.equal(sig.face, 'Arial')
  assert.deepEqual(sig.path, ['zebra kufi', 'arial'])
  assert.equal(arabicCodePageFace('Zebra Kufi'), 'Arial')
  assert.equal(sig.chain.startsWith("'Arial','Arial Arabic GO'"), true)
  assert.equal(arabicCodePageFace('Zebra Kufi Alt'), null)
  assert.equal(arabicAltNameFace('Zebra Kufi Alt'), 'Verdana')
  assert.equal(resolveFace('Zebra Kufi Alt').source, 'altName')
})

test('classifies a hangul-lettered name as a script route', () => {
  const d = resolveFace('한글테스트')
  assert.equal(d.source, 'script')
  assert.equal(d.face, 'Batang')
})

test('lineHeightFactor: a face Word lays out for real paces at its file metrics', () => {
  assert.equal(lineHeightFactor('Arial'), 1.1499)
  assert.equal(lineHeightFactor('Calibri'), 1.2207)
  assert.equal(lineHeightFactor('Courier New'), 1.1328)
  assert.equal(lineHeightFactor('Tahoma'), 1.207)
  assert.equal(lineHeightFactor('Verdana Pro'), 1.2153)
  assert.equal(resolveFace('Arial').factorSource, 'resolver')
})

test('lineHeightFactor: a behavioural substitution paces as its target face', () => {
  assert.equal(lineHeightFactor('Liberation Sans'), lineHeightFactor('Arial'))
  assert.equal(lineHeightFactor('Carlito'), lineHeightFactor('Calibri'))
  assert.equal(lineHeightFactor('Liberation Serif'), lineHeightFactor('Times New Roman'))
})

test('lineHeightFactor: pins keep the probed value', () => {
  assert.equal(lineHeightFactor('Times'), 1.15)
  assert.equal(lineHeightFactor('Courier'), 1.1333)
  assert.equal(lineHeightFactor('Helvetica'), 1.2)
  assert.equal(lineHeightFactor('Inter'), 1.21)
  assert.equal(resolveFace('Times').factorSource, 'pin')
})

test('lineHeightFactor: the Calibri / Cambria fallback and the shadow table column', () => {
  assert.equal(lineHeightFactor('Zebra Probe Noentry'), 1.1724)
  setDocFontTable([{ name: 'Zebra Probe Sans', panose: '00000700' }])
  assert.equal(lineHeightFactor('Zebra Probe Sans'), 1.2207)
  assert.equal(tableLineHeightFactor('Arial'), 1.1724)
})

test('factorSource names the layer that answered', () => {
  assert.equal(resolveFace('Calibri').factorSource, 'resolver')
  assert.equal(resolveFace('Helvetica').factorSource, 'pin')
  assert.equal(resolveFace('Segoe UI Emoji').factorSource, 'pin')
  assert.equal(resolveFace('Zebra Fixture Sans').factorSource, 'fallback')
  setDocFontTable([{ name: 'Zebra Fixture Sans', altName: 'Arial' }])
  assert.equal(resolveFace('Zebra Fixture Sans').factorSource, 'resolver')
  setEmbeddedLineMetrics([{ family: 'Zebra Embedded', ascent: 0.9, descent: 0.25, lineGap: 0 }])
  const embedded = resolveFace('Zebra Embedded')
  assert.equal(embedded.lineFactor, 1.15)
  assert.equal(embedded.factorSource, 'embedded')
  const kozuka = resolveFace('Kozuka Gothic Pro')
  assert.equal(kozuka.lineFactor, lineHeightFactor('SimSun'))
  assert.equal(kozuka.factorSource, 'table')
})

test('STAND_IN_CHAINS keys by the canonical family', () => {
  const english = resolveFace('MS Gothic')
  const twin = resolveFace('ＭＳ ゴシック')
  assert.equal(twin.face, 'ＭＳ ゴシック')
  assert.equal(twin.standIn, 'MS Gothic GO')
  assert.equal(
    twin.chain.replace(/^'[^']+',/, ''),
    english.chain.replace(/^'[^']+',/, ''),
  )
  assert.equal(
    resolveFace('맑은 고딕').chain,
    `'맑은 고딕',${resolveFace('Malgun Gothic').chain}`,
  )
  for (const key of Object.keys(STAND_IN_CHAINS)) assert.match(key, /^[\x20-\x7e]+$/)
})

test('every alias-led row comes from its manifest or a hand row, none shadows', () => {
  const dir = join(root, '../../vendor/genoffice/packages/font-metrics/measurements/families')
  const generatedRows = new Map()
  const hand = new Map()
  for (const f of readdirSync(dir)) {
    const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    if (!m.standsInFor) continue
    ;(m.standInChain ? generatedRows : hand).set(m.standsInFor.toLowerCase(), m.family)
  }
  for (const [key, lead] of generatedRows)
    assert.equal(STAND_IN_ALIAS_CHAINS[key]?.[0][0], lead)
  const handLeads = new Set(hand.values())
  const rows = new Map()
  for (const [key, [families]] of Object.entries(STAND_IN_CHAINS))
    if (handLeads.has(families[0])) rows.set(key, families[0])
  assert.deepEqual(Object.fromEntries(rows), Object.fromEntries(hand))
  assert.deepEqual(shadowedStandInRows(), [])
})
