// OCR-002 生命周期与接线守卫：浏览器真实页面验收仍需手工 / E2E，
// 这里用源码断言固定 pass-scoped Session、取消透传、setup 失败与缓存接线不被回退。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

test('OCR-002: viewer/ocr.ts owns a pass-scoped session with abort/reset/dispose', () => {
  const src = read('src/viewer/ocr.ts')
  assert.match(src, /export class OcrWorkerSession/)
  assert.match(src, /async recognizeImage/)
  assert.match(src, /this\.dispose\(\)/)
  assert.match(src, /signal\.addEventListener\('abort'/)
  assert.match(src, /this\.resetWorker\(\)/)
  assert.match(src, /worker\?\.terminate\(\)/)
  assert.match(src, /return null/)
  // Legacy recognizeImageBase64 is a thin one-shot wrapper, not a second lifecycle
  assert.match(src, /const session = new OcrWorkerSession\(\)/)
  assert.match(src, /finally \{\s*session\.dispose\(\)/)
  // No per-page worker creation in host anymore
  const host = read('src/viewer/genoffice/host.ts')
  assert.doesNotMatch(host, /recognizeImageBase64\(/)
  assert.match(host, /createOcrPass/)
  assert.match(host, /new OcrWorkerSession\(\)/)
  assert.match(host, /ocrCacheGet/)
  assert.match(host, /ocrCachePut/)
})

test('OCR-002/005: fork pass uses cached lookup before render, passes AbortSignal, and disposes in finally', () => {
  const layer = read('src/editor/ocr-layer.tsx')
  const cachedAt = layer.indexOf('opts.loadCached')
  const renderAt = layer.indexOf('opts.render(')
  assert.ok(cachedAt > 0 && renderAt > cachedAt)
  assert.match(layer, /loadCached\?:/)
  assert.match(layer, /recognize\?:/)
  assert.match(layer, /opts\.recognize\(image, geom, queue\[at\]!, opts\.signal\)/)
  assert.match(layer, /opts\.render\(opts\.doc, queue\[at\]!, geom, opts\.signal\)/)
  assert.match(layer, /AnnotationMode\.DISABLE/)
  assert.match(layer, /canvas\.width = 0/)
  assert.match(layer, /needsReview/)
  const app = read('src/editor/App.tsx')
  assert.match(app, /createOcrPass\?\.\(\)/)
  assert.match(app, /ocrPass\?\.dispose\?\.\(\)/)
  assert.match(app, /startOcrPass\(null, 0, Number\.POSITIVE_INFINITY, true\)/)
  assert.match(app, /loadCached: \(origIdx, geom\) => ocrPass\.loadCached/)
  assert.match(app, /recognize: \(image, geom, origIdx, signal\) =>/)
})

test('FU-04 security: encrypted session clears engine L1 on dispose; store only allows L1 for encrypted PDFs', () => {
  const host = read('src/viewer/genoffice/host.ts')
  assert.match(host, /boot\.data\.encrypted === true/)
  assert.match(host, /ocrCacheClear/)
  assert.match(host, /scope: 'memory'/)
  assert.match(host, /documentFingerprint: boot\.version/)
  const store = read('src/engine/ocr/store.ts')
  assert.match(store, /if \(encrypted\) return \{ stored: 'l1' \}/)
  assert.match(store, /withStoreWriteLock/)
})
