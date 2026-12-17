// 排版内核批次 4 的字体解析接缝：`font-seam.ts` 按 layout-kernel 开关在旧
// `line-metrics` 与新 `text-layout/font-rules` 之间切换字体链与行高因子。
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

const outdir = join(root, '.test-font-seam')
await build({
  entryPoints: [
    join(root, 'src/editor/font-seam.ts'),
    join(root, 'src/editor/line-metrics.ts'),
    join(root, 'src/editor/text-layout/font-rules/index.ts'),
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
const seam = await import(`file://${join(outdir, 'font-seam.js').replaceAll('\\', '/')}`)
const legacy = await import(`file://${join(outdir, 'line-metrics.js').replaceAll('\\', '/')}`)
const next = await import(`file://${join(outdir, 'text-layout/font-rules/index.js').replaceAll('\\', '/')}`)
const kernel = await import(`file://${join(outdir, 'layout-kernel.js').replaceAll('\\', '/')}`)
await rm(outdir, { recursive: true, force: true })

const FONT_NAMES = [
  'Calibri', 'Arial', 'Times New Roman', 'Cambria', 'Courier New', 'Tahoma',
  '宋体', 'ＭＳ ゴシック', '맑은 고딕', 'Yu Mincho', 'Batang', 'SimSun',
  'Helvetica', 'Inter', 'Segoe UI Emoji', 'Liberation Sans', 'Carlito',
  'PT Astra Serif', 'Zebra Not A Font', 'Kozuka Gothic Pro',
]

const snapshot = (m) => ({
  chains: FONT_NAMES.map((name) => m.cssFontFamily(name)),
  factors: FONT_NAMES.map((name) => m.lineHeightFactor(name)),
  cjk: FONT_NAMES.map((name) => m.cjkDeclaredLineFactor(name)),
  dual: m.cssDualFontFamily('Calibri', '宋体'),
  ea: m.cssEaOnlyFontFamily('宋体'),
  latin: m.docLatinChainCss('Calibri'),
  run: m.cssRunFontFamily('Calibri', '宋体'),
  cs: m.cssCsFontFamily('Arial', 'Calibri', '宋体'),
})

test('默认 next：未设置开关时字体接缝走新内核', () => {
  store.clear()
  assert.equal(kernel.layoutKernel(), 'next')
  assert.equal(kernel.usesNextFonts(), true)
  assert.deepEqual(snapshot(seam), snapshot(next))
})

test('回退 legacy：字体接缝输出与旧实现逐个相等', () => {
  store.clear()
  kernel.setLayoutKernel('legacy')
  assert.equal(kernel.usesNextFonts(), false)
  assert.deepEqual(snapshot(seam), snapshot(legacy))
  kernel.setLayoutKernel(null)
})

test('旧导出经 font-seam 原样可达（常量与未分发函数）', () => {
  store.clear()
  assert.equal(seam.FOOTNOTE_SEPARATOR_H, legacy.FOOTNOTE_SEPARATOR_H)
  assert.equal(seam.DEFAULT_FONT_FAMILY, legacy.DEFAULT_FONT_FAMILY)
  assert.equal(seam.textHasCjk('中文'), true)
  assert.equal(seam.textHasCjk('Latin'), false)
  assert.equal(typeof seam.computeLineMetrics, 'function')
})
