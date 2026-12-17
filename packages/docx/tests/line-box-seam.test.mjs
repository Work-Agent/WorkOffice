// 排版内核批次 4 的行盒接缝：`line-box.ts` 按 layout-kernel 开关在旧/新度量间切换。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

const outdir = join(root, '.test-line-box')
await build({
  entryPoints: [
    join(root, 'src/editor/line-box.ts'),
    join(root, 'src/editor/line-metrics.ts'),
    join(root, 'src/editor/line-metrics-next.ts'),
    join(root, 'src/editor/layout-kernel.ts'),
  ],
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  tsconfig: join(root, 'tsconfig.json'),
  external: [
    'node:*', 'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
    'assert', 'url', 'http', 'https', 'net', 'tls',
  ],
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'dataurl', '.woff2': 'dataurl', '.css': 'empty', '.json': 'json' },
})
const seam = await import(`file://${join(outdir, 'line-box.js').replaceAll('\\', '/')}`)
const legacy = await import(`file://${join(outdir, 'line-metrics.js').replaceAll('\\', '/')}`)
const next = await import(`file://${join(outdir, 'line-metrics-next.js').replaceAll('\\', '/')}`)
const kernel = await import(`file://${join(outdir, 'layout-kernel.js').replaceAll('\\', '/')}`)
await rm(outdir, { recursive: true, force: true })

const FIXTURES = [
  { runs: [{ text: 'The quick brown fox jumps over the lazy dog' }], availWidthPx: 600 },
  { runs: [{ text: 'The quick brown fox jumps over the lazy dog. '.repeat(4) }], availWidthPx: 400 },
  { runs: [{ text: '排版内核对比：这一段中文用来检查换行位置与行高。'.repeat(3) }], availWidthPx: 420 },
  {
    runs: [
      { text: 'Word 的中英混排 line box 规则：' },
      { text: '中文字符与 Latin 之间要有 autospace。' },
    ],
    availWidthPx: 380,
  },
  { runs: [{ text: '한국어 문장은 단어 단위로 줄바꿈됩니다. '.repeat(3) }], availWidthPx: 400 },
  { runs: [{ text: 'a'.repeat(120) }], availWidthPx: 300 },
  {
    runs: [{ text: 'Line spacing one and a half over several wrapped lines of text here.'.repeat(2) }],
    availWidthPx: 420,
    lineRule: 'auto',
    lineRawTwips: 360,
  },
  {
    runs: [{ text: 'Exact line height test across a few wrapped lines of body text.'.repeat(2) }],
    availWidthPx: 420,
    lineRule: 'exact',
    lineRawTwips: 360,
  },
  {
    runs: [{ text: '网格对齐检查：这一段用来触发 docGrid 的行距取整。'.repeat(2) }],
    availWidthPx: 420,
    docGrid: { type: 'lines', linePitch: 312 },
  },
  {
    runs: [{ text: 'Smaller body text at nine points across the available measure of the column.' }],
    availWidthPx: 420,
    defaultFontSizePt: 9,
  },
]

const geom = { marginTop: 1440, headerDist: 720 }
const noteStyle = { sizeHalfPoints: 20, lineRule: 'auto', lineRawTwips: 240 }
const grid = { type: 'lines', linePitch: 312 }
const hfPart = {
  text: 'Header line',
  paras: [{ runs: [{ text: 'Header' }] }],
}

const snapshot = (m) => ({
  lines: FIXTURES.map((input) => m.computeLineMetrics(input)),
  hfGeom: m.hfHeaderGeom(geom),
  hfHeight: m.estimateHfHeight(hfPart, 500, null, m.hfHeaderGeom(geom)),
  noteHeight: m.estimateFootnoteHeight('Footnote text', 400, grid, undefined, noteStyle),
  noteLine: m.noteLineHeightPx(grid, noteStyle),
  footnoteLine: m.footnoteLineHeightPx(grid),
})

test('默认 next：未设置开关时行盒接缝走新内核', () => {
  store.clear()
  assert.equal(kernel.layoutKernel(), 'next')
  assert.equal(kernel.usesNextLineBox(), true)
  assert.deepEqual(snapshot(seam), snapshot(next))
})

test('回退 legacy：行盒接缝输出与旧实现逐个相等', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  assert.equal(kernel.usesNextLineBox(), false)
  assert.deepEqual(snapshot(seam), snapshot(legacy))
  kernel.setLayoutKernel(null)
})

test('next：行盒接缝输出与新内核逐个相等，且 10 个行盒用例与旧内核 0 差异', () => {
  store.clear()
  kernel.setLayoutKernel('next')
  assert.equal(kernel.usesNextLineBox(), true)
  assert.deepEqual(snapshot(seam), snapshot(next))
  for (const input of FIXTURES) {
    const a = legacy.computeLineMetrics(input)
    const b = seam.computeLineMetrics(input)
    assert.equal(b.lineCount, a.lineCount)
    assert.equal(b.lineHeights.length, a.lineHeights.length)
    for (let i = 0; i < a.lineHeights.length; i += 1) {
      assert.ok(Math.abs(a.lineHeights[i] - b.lineHeights[i]) < 0.5)
    }
  }
  kernel.setLayoutKernel(null)
})

test('URL 参数优先切换行盒开关', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  globalThis.location = { search: '?layoutKernel=next' }
  assert.equal(kernel.usesNextLineBox(), true)
  globalThis.location = { search: '' }
  assert.equal(kernel.usesNextLineBox(), false)
  delete globalThis.location
  kernel.setLayoutKernel(null)
})
