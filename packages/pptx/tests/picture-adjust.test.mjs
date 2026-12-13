import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHarness, loadEngine, slideXmlOf, vendorOps } from './harness.mjs'

const {
  normalizePictureAdjust,
  adjustBlipNodes,
  applyPictureAdjust,
  recolorPresetKey,
  previewFilter,
  effectsOfNode,
  PICTURE_ADJUST_OP,
  openPptx,
  savePptx,
  runTxn,
} = await vendorOps()

test('normalizePictureAdjust clamps numbers and normalizes duotone colors', () => {
  assert.deepEqual(normalizePictureAdjust({ brightness: 2, contrast: -3 }), {
    brightness: 1,
    contrast: -1,
    recolor: null,
  })
  assert.deepEqual(normalizePictureAdjust({ recolor: { kind: 'duotone', colors: ['#0e1a2b', 'ffb000'] } }), {
    brightness: 0,
    contrast: 0,
    recolor: { kind: 'duotone', colors: ['0E1A2B', 'FFB000'] },
  })
  assert.deepEqual(normalizePictureAdjust({ recolor: { kind: 'gray' } })?.recolor, { kind: 'gray' })
  assert.equal(normalizePictureAdjust({ recolor: { kind: 'duotone', colors: ['navy', '#fff'] } }), null)
  assert.equal(normalizePictureAdjust({ recolor: { kind: 'sepia' } }), null)
  assert.equal(normalizePictureAdjust(null), null)
})

test('adjustBlipNodes keeps recolor before lum and quotes per-100k values', () => {
  assert.equal(
    adjustBlipNodes({
      brightness: 0.2,
      contrast: -0.4,
      recolor: { kind: 'blackWhite', threshold: 0.25 },
    }),
    '<a:biLevel thresh="25000"/><a:lum bright="20000" contrast="-40000"/>',
  )
  assert.equal(adjustBlipNodes({ brightness: 0, contrast: 0, recolor: { kind: 'gray' } }), '<a:grayscl/>')
  assert.equal(adjustBlipNodes({ brightness: 0, contrast: 0, recolor: null }), '')
})

test('applyPictureAdjust replaces the previous effects and keeps extLst last', () => {
  const xml =
    '<p:pic><a:blip r:embed="rId1"><a:lum bright="1" contrast="2"/>' +
    '<a:grayscl/><a:extLst><a:ext uri="u"/></a:extLst></a:blip></p:pic>'
  const next = applyPictureAdjust(xml, {
    brightness: 0,
    contrast: 0,
    recolor: { kind: 'duotone', colors: ['111111', 'EEEEEE'] },
  })
  assert.equal((next.match(/<a:lum /g) ?? []).length, 0)
  assert.equal((next.match(/<a:grayscl/g) ?? []).length, 0)
  assert.match(next, /<a:duotone><a:srgbClr val="111111"\/><a:srgbClr val="EEEEEE"\/><\/a:duotone><a:extLst>/)
  // 清空效果：只留原有节点
  assert.equal(
    applyPictureAdjust(next, { brightness: 0, contrast: 0, recolor: null }),
    '<p:pic><a:blip r:embed="rId1"><a:extLst><a:ext uri="u"/></a:extLst></a:blip></p:pic>',
  )
})

test('recolorPresetKey maps a state back to the gallery entry', () => {
  assert.equal(recolorPresetKey(null), 'none')
  assert.equal(recolorPresetKey({ kind: 'gray' }), 'gray')
  assert.equal(recolorPresetKey({ kind: 'blackWhite', threshold: 0.5 }), 'bw50')
  assert.equal(recolorPresetKey({ kind: 'duotone', colors: ['3A2416', 'F3E5CC'] }), 'sepia')
  assert.equal(recolorPresetKey({ kind: 'duotone', colors: ['111111', '222222'] }), 'custom')
})

test('previewFilter picks a thumbnail look per preset', () => {
  assert.equal(previewFilter(null), 'none')
  assert.equal(previewFilter({ kind: 'gray' }), 'grayscale(1)')
  assert.equal(previewFilter({ kind: 'duotone', colors: ['3A2416', 'F3E5CC'] }), 'sepia(1)')
  assert.equal(previewFilter({ kind: 'duotone', colors: ['B7B7B7', 'FFFFFF'] }), 'grayscale(1) brightness(1.7) contrast(0.5)')
  assert.match(previewFilter({ kind: 'blackWhite', threshold: 0.25 }), /^grayscale\(1\) brightness\(2.00\) contrast\(50\)$/)
  // 未知双色调：退化成灰度缩略图
  assert.equal(previewFilter({ kind: 'duotone', colors: ['111111', '222222'] }), 'grayscale(1)')
})

test('effectsOfNode reads lum/duotone/biLevel back from a render node', () => {
  assert.deepEqual(effectsOfNode({}), { brightness: 0, contrast: 0, recolor: null })
  assert.deepEqual(effectsOfNode({ lum: { bright: 0.2, contrast: -0.2 } }), {
    brightness: 0.2,
    contrast: -0.2,
    recolor: null,
  })
  assert.deepEqual(effectsOfNode({ duotone: ['#000000', '#FFFFFF'] }).recolor, { kind: 'gray' })
  assert.deepEqual(effectsOfNode({ biLevel: 0.75 }).recolor, { kind: 'blackWhite', threshold: 0.75 })
})

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAEUlEQVR4nGNwKTqCFTEMpAQArWJG4bDXCocAAAAASUVORK5CYII='

/**
 * Apply the op on one already-open deck. Element ids come from the engine's parse
 * counter, so they only hold for the parse that produced them — reopening would
 * hand out different ids (the same rule the app follows after a save).
 */
async function applyAdjust(opened, el, adjust) {
  const result = runTxn(opened, {
    ops: [{ op: PICTURE_ADJUST_OP, target: { slide: 0, el }, adjust }],
  })
  assert.equal(result.applied, true, result.failures?.[0]?.error)
  return slideXmlOf(await savePptx(opened), 1)
}

test('setPictureAdjust writes 校正/重新着色 into the blip', async () => {
  const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
  const harness = createHarness(await loadEngine(), seed)
  const ref = 'file:///work/picture-adjust.pptx'
  try {
    await harness.run('create', {
      ref,
      style: 'consulting-navy',
      pages: JSON.stringify([
        { layout: 'left_text_right_image', type: 'content', title: 'Adjust', body: ['pic'], image: PNG },
      ]),
    })
    const opened = await openPptx(harness.files.get(ref))
    const el = opened.deck.slides[0].elements.find((item) => item.type === 'picture').id

    assert.match(
      await applyAdjust(opened, el, { brightness: 0.2, contrast: -0.2, recolor: null }),
      /<a:lum bright="20000" contrast="-20000"\/>/,
    )

    const gray = await applyAdjust(opened, el, {
      brightness: 0.2,
      contrast: -0.2,
      recolor: { kind: 'gray' },
    })
    assert.match(gray, /<a:grayscl\/>/)
    assert.match(gray, /<a:lum bright="20000" contrast="-20000"\/>/)

    const blackWhite = await applyAdjust(opened, el, {
      brightness: 0,
      contrast: 0,
      recolor: { kind: 'blackWhite', threshold: 0.75 },
    })
    assert.match(blackWhite, /<a:biLevel thresh="75000"\/>/)
    assert.equal((blackWhite.match(/<a:lum /g) ?? []).length, 0)

    // 清空：所有效果节点消失（“重设图片”的效果部分）
    const reset = await applyAdjust(opened, el, { brightness: 0, contrast: 0, recolor: null })
    for (const node of ['<a:lum ', '<a:grayscl', '<a:biLevel']) {
      assert.equal((reset.match(new RegExp(node, 'g')) ?? []).length, 0, node)
    }
  } finally {
    harness.stop()
  }
})

test('setPictureAdjust refuses non-picture elements with a guided error', async () => {
  const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
  const harness = createHarness(await loadEngine(), seed)
  const ref = 'file:///work/picture-adjust-bad.pptx'
  try {
    await harness.run('create', {
      ref,
      style: 'consulting-navy',
      pages: JSON.stringify([{ layout: 'title', type: 'title', title: 'Only text' }]),
    })
    const opened = await openPptx(harness.files.get(ref))
    const id = opened.deck.slides[0].elements.find((item) => item.type === 'text').id
    const result = runTxn(opened, {
      ops: [
        {
          op: PICTURE_ADJUST_OP,
          target: { slide: 0, el: id },
          adjust: { brightness: 0.2, contrast: 0, recolor: null },
        },
      ],
    })
    assert.equal(result.applied, false)
    assert.match(result.failures?.[0]?.error ?? '', /is not a picture/)
  } finally {
    harness.stop()
  }
})
