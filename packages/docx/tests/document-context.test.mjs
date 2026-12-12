// 文档级东亚字体三方规则 `src/editor/text-layout/document-context.ts` 的回归测试。
//
// 用例来自上游 `apps/docs/tests/document-context.test.ts`（vitest → node:test 改写），
// 对应 Word 探针 2026-11-04 e1–e20 与 truth 429：
//   - Normal 槽位里是东亚字体名 → 就是它（declared）
//   - 主题槽位为空 → 取 themeFontLang 的语言字体
//   - eastAsia 槽位里是拉丁名 → 退回 SimSun / Batang
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const outdir = join(root, '.test-doc-context')
await build({
  entryPoints: [join(root, 'src/editor/text-layout/document-context.ts')],
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  tsconfig: join(root, 'tsconfig.json'),
})
const mod = await import(`file://${join(outdir, 'document-context.js').replaceAll('\\', '/')}`)
await rm(outdir, { recursive: true, force: true })

const { documentTextContext, eaFaceForCjkFactor, eaFaceForGridStrut, eaFaceForKrFactor } = mod

function parsedWith(normal, docDefaults, themeFonts, extra = {}) {
  const styles = new Map()
  if (normal)
    styles.set('Normal', { styleId: 'Normal', type: 'paragraph', isDefault: true, display: normal })
  return { styles, docDefaults, blocks: [], themeFonts, ...extra }
}
const face = (p) => documentTextContext(p).bodyEaFace
const matches = (actual, expected) => {
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(actual[k], v, `key ${k}`)
}

test('an East Asian face in the Normal slot is the face (e: declared)', () => {
  matches(
    face(
      parsedWith(
        { font: '宋体', fontAscii: 'Calibri' },
        { asciiFont: 'Calibri', eastAsiaFont: 'Calibri' },
      ),
    ),
    { face: '宋体', hangulFace: 'Batang', source: 'normal', declared: true },
  )
})

test('one East Asian name in every Normal slot is an East Asian choice', () => {
  matches(face(parsedWith({ font: 'Malgun Gothic', fontAscii: 'Malgun Gothic' }, {})), {
    face: 'Malgun Gothic',
    hangulFace: 'Malgun Gothic',
    source: 'normal',
  })
  assert.equal(face(parsedWith({ font: 'Meiryo', fontAscii: 'Meiryo' }, {})).hangulFace, 'Malgun Gothic')
})

test('a Latin face in the eastAsia slot falls back to SimSun / Batang (e2, e5, e19, e20)', () => {
  const tnrAll = parsedWith(
    { font: 'Times New Roman', fontAscii: 'Times New Roman', eastAsiaFont: 'Times New Roman' },
    { asciiFont: 'Aptos', eastAsiaFont: 'Aptos', eaThemeSlot: true },
    { minor: 'Aptos', eaLang: 'ko-KR', minorScripts: { Hang: 'Malgun Gothic' } },
  )
  assert.deepEqual(face(tnrAll), {
    face: 'SimSun',
    hangulFace: 'Batang',
    source: 'latinSlot',
    declared: false,
  })
  const ddCalibri = parsedWith(undefined, { asciiFont: 'Calibri', eastAsiaFont: 'Calibri' })
  assert.equal(face(ddCalibri).source, 'latinSlot')
  assert.equal(eaFaceForCjkFactor(documentTextContext(ddCalibri)), 'SimSun')
  assert.equal(eaFaceForGridStrut(documentTextContext(ddCalibri)), undefined)
})

test('an empty theme slot on Normal keeps the docDefaults East Asian face as the grid strut', () => {
  const theme = { eaLang: 'zh-CN', minorEastAsiaScripts: { Hans: '宋体' } }
  const declared = documentTextContext(
    parsedWith(
      { fontAscii: 'Calibri', eaSlotEmpty: true },
      { asciiFont: 'Times New Roman', eastAsiaFont: '宋体' },
      theme,
    ),
  )
  assert.equal(declared.bodyEaFace.source, 'emptySlot')
  assert.equal(eaFaceForGridStrut(declared), '宋体')
  const latin = documentTextContext(
    parsedWith(
      { fontAscii: 'Calibri', eaSlotEmpty: true },
      { asciiFont: 'Calibri', eastAsiaFont: 'Calibri' },
      theme,
    ),
  )
  assert.equal(eaFaceForGridStrut(latin), undefined)
})

test('a Latin-only Normal inherits the docDefaults slot', () => {
  const f = face(
    parsedWith(
      { font: 'Calibri', fontAscii: 'Calibri' },
      { asciiFont: 'Calibri', eastAsiaFont: 'Malgun Gothic' },
    ),
  )
  matches(f, { face: 'Malgun Gothic', source: 'docDefaults', declared: true })
  assert.equal(
    eaFaceForKrFactor(
      documentTextContext(
        parsedWith(
          { font: 'Calibri', fontAscii: 'Calibri' },
          { asciiFont: 'Calibri', eastAsiaFont: 'Malgun Gothic' },
        ),
      ),
    ),
    'Malgun Gothic',
  )
})

test('an empty theme slot takes the themeFontLang face, SimSun without a language (e1, e6, e16-e18)', () => {
  const empty = (theme) =>
    face(parsedWith({ font: 'Calibri', fontAscii: 'Calibri' }, { asciiFont: 'Calibri', eaThemeSlot: true }, theme))
  matches(empty({ minor: 'Calibri' }), { face: 'SimSun', hangulFace: 'Batang', source: 'emptySlot' })
  matches(empty({ minor: 'Calibri', eaLang: 'ko-KR', minorScripts: { Hang: 'Malgun Gothic' } }), {
    face: 'Malgun Gothic',
    hangulFace: 'Malgun Gothic',
  })
  matches(empty({ minor: 'Calibri', eaLang: 'ja-JP' }), { face: 'Yu Mincho', hangulFace: 'Batang' })
  matches(empty({ minor: 'Calibri', eaLang: 'ja-JP', minorScripts: { Jpan: 'ＭＳ 明朝' } }), {
    face: 'ＭＳ 明朝',
    hangulFace: 'Malgun Gothic',
  })
  assert.equal(empty({ minor: 'Calibri', eaLang: 'zh-CN', minorScripts: { Hans: '宋体' } }).face, '宋体')
})

test('the balanced-space switch needs a declared East Asian face or useFELayout', () => {
  const declared = parsedWith(undefined, { eastAsiaFont: '宋体' }, undefined, {
    balanceDbcsSpacing: true,
  })
  assert.equal(documentTextContext(declared).balancedSpaces, true)
  const latin = parsedWith(undefined, { eastAsiaFont: 'Calibri' }, undefined, {
    balanceDbcsSpacing: true,
  })
  assert.equal(documentTextContext(latin).balancedSpaces, false)
  const fe = parsedWith(undefined, { eastAsiaFont: 'Calibri' }, undefined, {
    balanceDbcsSpacing: true,
    useFELayout: true,
  })
  assert.equal(documentTextContext(fe).balancedSpaces, true)
})
