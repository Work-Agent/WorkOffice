// GenOffice renderer fork 的物化清单：App / OCR 覆盖文件必须在源里，
// 且 sync 脚本必须仍指向 vendor 的 apps/pdf/src。页面构建依赖这棵树，
// 这条测试只守护“fork 基础设施没有在重构中丢文件”。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'editor.manifest.json'), 'utf8'))

test('renderer fork manifest points at the PDF app tree', () => {
  assert.equal(manifest.vendorSource, 'apps/pdf/src')
  assert.ok(Array.isArray(manifest.forked) && manifest.forked.length > 0)
  for (const file of manifest.forked) {
    assert.ok(existsSync(join(root, 'src/editor', file)), `missing fork file: ${file}`)
    assert.ok(
      existsSync(join(root, '../../vendor/genoffice', manifest.vendorSource, 'renderer', file)),
      `missing upstream file: ${file}`,
    )
  }
})

test('ocr-layer fork has no dependency on the sparse pdf2docx package', () => {
  const text = readFileSync(join(root, 'src/editor/ocr-layer.tsx'), 'utf8')
  assert.doesNotMatch(text, /from '.*pdf2docx/)
  assert.match(text, /No-space scripts/)
})

test('page OCR renderer accepts host adaptive scale override', () => {
  const layer = readFileSync(join(root, 'src/editor/ocr-layer.tsx'), 'utf8')
  const app = readFileSync(join(root, 'src/editor/App.tsx'), 'utf8')
  const host = readFileSync(join(root, 'src/viewer/genoffice/host.ts'), 'utf8')
  assert.match(layer, /scaleOverride\?: number/)
  assert.match(app, /scaleFor\?\.\(renderGeom\)/)
  assert.match(host, /scaleFor: \(geom: HostGeom\) => geomInfo\(geom\)\.render\.scale/)
  assert.match(host, /renderer-adaptive-2048/)
})

test('sync-renderer materializes vendor + overlays into build/pdf/src', () => {
  const text = readFileSync(join(root, 'scripts/sync-renderer.mjs'), 'utf8')
  assert.match(text, /cpSync\(vendor, buildRoot/)
  assert.match(text, /cpSync\(forkRoot, dest/)
  assert.match(text, /manifest\.removed/)
})
