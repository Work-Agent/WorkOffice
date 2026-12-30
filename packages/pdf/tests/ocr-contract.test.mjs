import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OCR_SCHEMA_VERSION,
  buildOcrIdentity,
  canonicalJson,
  chooseCompatibleOcrResult,
  displayNormBoxToPdfRect,
  endsNoSpaceScript,
  identityKeyOf,
  isCompatibleOcrResult,
  normalizeLanguages,
  normalizePageGeometry,
  normalizedBoxToUserRect,
  ocrResultToEntryData,
  pageGeometryHash,
  resultKeyOf,
  sha256Hex,
  variantFingerprintOf,
} from '../dist/shared/ocr-contract.mjs'
import {
  MIN_TEXT_CHARS,
  classifyPageText,
  evaluateOcrQuality,
  inspectPageTextSummary,
  isScannedText,
} from '../dist/shared/ocr-policy.mjs'
import { scaleToDpi, selectOcrScale } from '../dist/shared/ocr-dpi.mjs'
import {
  endsNoSpaceScript as endsNoSpace,
  joinOcrLines,
  needsSpaceBetween,
  shouldDehyphenate,
  wordSeparator,
} from '../dist/shared/ocr-text-rules.mjs'

const geometry = (overrides = {}) => ({
  widthPt: 600,
  heightPt: 800,
  rotate: 0,
  cropBox: [0, 0, 600, 800],
  userUnit: 1,
  ...overrides,
})

const makeResult = (overrides = {}) => {
  const page = normalizePageGeometry(overrides.page ?? geometry())
  const languages = overrides.languages ?? ['chi_sim', 'eng']
  const identity =
    overrides.identity ??
    buildOcrIdentity({
      documentFingerprint: 'doc-a',
      pageIndex: 0,
      page,
      languages,
    })
  const engine = {
    id: 'tesseract.js',
    backend: 'tesseract.js',
    version: '6.0.1',
    languages,
    configHash: 'cfg-renderer',
    ...(overrides.engine ?? {}),
  }
  const render = {
    scale: 2.5,
    maxEdge: 4096,
    maxPixels: 5_000_000,
    grayscale: false,
    preprocess: 'renderer-2048',
    ...(overrides.render ?? {}),
  }
  return {
    schemaVersion: OCR_SCHEMA_VERSION,
    identity,
    page,
    status: overrides.status ?? 'completed',
    source: overrides.source ?? 'ocr',
    engine,
    render,
    pageConfidence: overrides.pageConfidence ?? { value: 0.91, source: 'engine' },
    quality: overrides.quality ?? {
      status: 'accepted',
      warnings: [],
      metrics: { meanConfidence: 0.91, weightedConfidence: 0.91, charCount: 20 },
    },
    lines: overrides.lines ?? [
      {
        text: 'Invoice 12345',
        bbox: [60, 700, 300, 720],
        confidence: { value: 0.91, source: 'engine' },
        words: [
          { text: 'Invoice', bbox: [60, 700, 150, 720], confidence: { value: 0.95, source: 'engine' } },
          {
            text: '12345',
            bbox: [160, 700, 240, 720],
            confidence: { value: 0.9, source: 'engine' },
            separatorBefore: ' ',
          },
        ],
      },
    ],
    warnings: overrides.warnings ?? [],
    createdAt: overrides.createdAt ?? 1000,
  }
}

test('sha256 + canonical JSON are deterministic', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }))
  assert.deepEqual(normalizeLanguages([' eng ', 'chi_sim', 'eng']), ['chi_sim', 'eng'])
})

test('identity ignores engine / render and is stable across language order and geometry precision', () => {
  const a = makeResult()
  const b = makeResult({
    engine: { backend: 'tesseract-wasm', id: 'tesseract-wasm', version: '5.1.0', configHash: 'cfg-offline' },
    render: { scale: 2.5, grayscale: true, preprocess: 'pdfium-gray' },
  })
  assert.equal(identityKeyOf(a.identity), identityKeyOf(b.identity))
  assert.notEqual(variantFingerprintOf(a), variantFingerprintOf(b))
  assert.notEqual(resultKeyOf(a).resultKey, resultKeyOf(b).resultKey)

  const c = makeResult({ languages: ['eng', 'chi_sim'] })
  assert.equal(identityKeyOf(a.identity), identityKeyOf(c.identity))
  const rotated = makeResult({ page: geometry({ rotate: 90 }) })
  assert.notEqual(pageGeometryHash(a.page), pageGeometryHash(rotated.page))
  const cropped = makeResult({ page: geometry({ cropBox: [10, 20, 610, 820] }) })
  assert.notEqual(pageGeometryHash(a.page), pageGeometryHash(cropped.page))
  const rounded = makeResult({ page: geometry({ widthPt: 600.0001 }) })
  assert.equal(pageGeometryHash(a.page), pageGeometryHash(rounded.page))
})

test('compatible selection: cross-engine hit, exactOnly, low-confidence and rejected rules', () => {
  const stored = makeResult()
  const request = {
    identity: stored.identity,
    requested: {
      engine: { ...stored.engine, id: 'tesseract-wasm', backend: 'tesseract-wasm', configHash: 'cfg-offline' },
      render: stored.render,
    },
  }
  // identity matches across engines (compat), exactOnly blocks compatible path in store; helper checks rules
  assert.equal(isCompatibleOcrResult(stored, { identity: stored.identity }), true)
  assert.equal(
    isCompatibleOcrResult(stored, {
      identity: stored.identity,
      requirement: { allowCrossEngine: false },
    }),
    false,
  )
  assert.equal(
    isCompatibleOcrResult(stored, {
      identity: stored.identity,
      requirement: { minPageConfidence: 0.95 },
    }),
    false,
  )
  const low = makeResult({
    quality: { status: 'low-confidence', warnings: ['ocr-low-confidence'] },
    pageConfidence: { value: 0.4, source: 'derived' },
  })
  assert.equal(
    isCompatibleOcrResult(low, {
      identity: stored.identity,
      requirement: { acceptLowConfidence: false },
    }),
    false,
  )
  assert.equal(isCompatibleOcrResult(low, { identity: stored.identity }), true)
  const rejected = makeResult({ quality: { status: 'rejected', warnings: ['ocr-rejected:sparse'] } })
  assert.equal(isCompatibleOcrResult(rejected, { identity: stored.identity }), false)
  const failed = makeResult({ status: 'failed' })
  assert.equal(isCompatibleOcrResult(failed, { identity: stored.identity }), false)
  const otherLang = makeResult({ languages: ['eng'] })
  assert.equal(isCompatibleOcrResult(otherLang, { identity: stored.identity }), false)

  const chosen = chooseCompatibleOcrResult([low, stored], { identity: stored.identity })
  assert.equal(chosen, stored)
  assert.equal(request.identity.documentFingerprint, 'doc-a')
})

test('confidence source and status semantics remain distinct', () => {
  const low = makeResult({
    status: 'completed',
    pageConfidence: { value: 0.4, source: 'derived' },
    quality: { status: 'low-confidence', warnings: ['ocr-low-confidence'] },
  })
  assert.equal(low.status, 'completed')
  assert.equal(low.quality.status, 'low-confidence')
  assert.equal(low.pageConfidence.source, 'derived')
  const failed = makeResult({ status: 'failed' })
  assert.equal(failed.status, 'failed')
  const unavailable = makeResult({
    lines: [{ text: 'abc', bbox: [0, 0, 10, 10], confidence: { source: 'unavailable' } }],
    pageConfidence: { source: 'unavailable' },
  })
  assert.equal(unavailable.pageConfidence.source, 'unavailable')
})

test('page classification matrix and forceOcr separation', () => {
  assert.equal(MIN_TEXT_CHARS, 8)
  assert.equal(isScannedText('1'), true)
  assert.equal(isScannedText('页码 1'), true)
  assert.equal(isScannedText('设备验收单编号 TL-410'), false)

  const native = classifyPageText('设备验收单编号 TL-410')
  assert.equal(native.kind, 'text')
  assert.equal(native.decision, 'use-text-layer')

  const pageNumberOnly = classifyPageText('1')
  assert.equal(pageNumberOnly.decision, 'ocr')
  assert.equal(pageNumberOnly.kind, 'scanned')

  const mixed = classifyPageText('1', { hasImages: true })
  assert.equal(mixed.kind, 'mixed')
  assert.equal(mixed.decision, 'ocr')

  const blank = classifyPageText('', { blankHint: true })
  assert.equal(blank.kind, 'blank')
  assert.equal(blank.decision, 'skip-blank')

  const forced = classifyPageText('设备验收单编号 TL-410', { forceOcr: true })
  assert.equal(forced.decision, 'ocr-forced')
  const forcedSummary = inspectPageTextSummary(2, 'abcdefghij', { forceOcr: true })
  assert.equal(forcedSummary.decision, 'ocr-forced')
  assert.equal(forcedSummary.pageIndex, 2)
})

test('shared quality gate preserves low-confidence lines and marks needsReview', () => {
  const outcome = evaluateOcrQuality({
    lines: [
      { text: '设备验收单编号:', confidence: 0.92, box: [0.1, 0.8, 0.3, 0.05] },
      { text: 'TL-410', confidence: 0.21, box: [0.45, 0.8, 0.2, 0.05] },
    ],
    pageShare: undefined,
    hasConfidence: true,
  })
  assert.equal(outcome.accepted, true)
  assert.equal(outcome.qualityStatus, 'low-confidence')
  assert.equal(outcome.lines.length, 2)
  assert.equal(outcome.lines[1].needsReview, true)
  assert.equal(outcome.usableLines.length, 1)
  assert.equal(outcome.confidence.source, 'derived')
  assert.ok(outcome.warnings.includes('ocr-low-confidence'))

  const rejected = evaluateOcrQuality({
    lines: [{ text: 'x', confidence: 0.9, box: [0.1, 0.1, 0.01, 0.01] }],
    hasConfidence: true,
  })
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.qualityStatus, 'rejected')
  assert.ok(rejected.warnings.includes('ocr-rejected:too-few-chars'))

  const noConfidence = evaluateOcrQuality({
    lines: [{ text: '设备验收单编号X', box: [0.1, 0.1, 0.3, 0.05] }],
    hasConfidence: false,
  })
  assert.equal(noConfidence.confidence.source, 'unavailable')
  assert.equal(noConfidence.qualityStatus, 'needs-review')
})

test('OCR coordinates: crop origin, rotation, userUnit and entry conversion', () => {
  assert.deepEqual(
    normalizedBoxToUserRect([0.5, 0.25, 0.25, 0.5], { x: 32, y: 24, width: 668, height: 306 }),
    [366, 100.5, 533, 253.5],
  )
  const small = displayNormBoxToPdfRect([0.1, 0.2, 0.4, 0.6], { pw: 400, ph: 600, rot: 0 })
  assert.deepEqual(small, [40, 120, 160, 360])
  const rotated = displayNormBoxToPdfRect([0.1, 0.2, 0.4, 0.6], {
    pw: 400,
    ph: 600,
    rot: 90,
    x0: 10,
    y0: 20,
  })
  assert.deepEqual(rotated, [170, 80, 330, 260])

  const result = makeResult()
  const data = ocrResultToEntryData(result)
  assert.equal(data.text, 'Invoice 12345')
  assert.equal(data.words.length, 2)
  assert.equal(data.words[0].spaceAfter, true)
  assert.equal(endsNoSpace('设备'), true)
})

test('OCR DPI selection and CJK / hyphen text rules', () => {
  const base = selectOcrScale({ widthPt: 595, heightPt: 842, minScale: 1.5, maxScale: 4, adaptive: false })
  assert.ok(base >= 1.5 && base <= 4)
  const adaptiveSmall = selectOcrScale({
    widthPt: 100,
    heightPt: 120,
    targetEdgePx: 2048,
    minScale: 1.5,
    maxScale: 4,
    adaptive: true,
  })
  assert.ok(adaptiveSmall >= 2)
  const capped = selectOcrScale({
    widthPt: 2000,
    heightPt: 4000,
    maxEdgePx: 4096,
    maxPixels: 5_000_000,
    minScale: 1,
    maxScale: 4,
  })
  assert.ok(capped <= 4096 / 4000 + 1e-9)
  assert.ok(capped <= Math.sqrt(5_000_000 / 8_000_000) + 1e-9)
  assert.equal(scaleToDpi(2.5), 180)

  assert.equal(wordSeparator('设备', '编号'), '')
  assert.equal(wordSeparator('编号', ':'), '')
  assert.equal(wordSeparator('Hello', 'world'), ' ')
  assert.equal(needsSpaceBetween('设备', '编号', true), false)
  assert.equal(needsSpaceBetween('Hello', 'world', true), true)
  assert.equal(shouldDehyphenate('inter-', 'national'), true)
  assert.equal(joinOcrLines(['inter-', 'national', '设备', '编号']), 'international\n设备\n编号')
})
