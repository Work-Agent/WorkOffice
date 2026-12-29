import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine, slideXmlOf } from './harness.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: "export { normalizeOpsTypography, typographyOpsNote } from './ops'",
      resolveDir: sharedDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
).outputFiles
const typo = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

test('P0-A2 apply：normalizeOpsTypography 规范化 setText / setNotes，返回变更说明', () => {
  const { ops, changes } = typo.normalizeOpsTypography([
    {
      op: 'setText',
      target: { slide: 0, el: 'e1' },
      paragraphs: [{ runs: [{ text: '收入550.4万元', sizePt: 18 }, { text: '第1季度', sizePt: 18 }] }],
    },
    { op: 'setNotes', target: { slide: 0 }, text: '2025年完成1200万元' },
    { op: 'setTransform', target: { slide: 0, el: 'e1' }, box: { x: 0, y: 0, cx: 1, cy: 1 } },
  ])
  assert.equal(ops[0].paragraphs[0].runs[0].text, '收入550.4 万元')
  assert.equal(ops[0].paragraphs[0].runs[1].text, '第 1 季度')
  assert.equal(ops[1].text, '2025 年完成1,200 万元')
  assert.deepEqual(ops[2], {
    op: 'setTransform',
    target: { slide: 0, el: 'e1' },
    box: { x: 0, y: 0, cx: 1, cy: 1 },
  })
  assert.equal(changes.length, 3)
  assert.match(typo.typographyOpsNote(changes), /排版规范化 3 处/)
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('P0-A2 create 自动规范化并写 notes；check 检查原始文本为 blocking 且不自动修复', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///typo-check.pptx', seed)
  try {
    const rawPage = {
      layout: 'kpi_cards_row',
      type: 'data',
      title: '2025年度经营',
      items: [
        { value: '550.4万元', title: '营收', note: '11615人' },
        { value: '9.2万单', title: '订单', note: '第1季度' },
      ],
    }
    // check 原始输入：blocking，且不自动改文案
    const checked = String(
      await harness.run('check', {
        ref: 'file:///typo-check.pptx',
        pages: JSON.stringify([rawPage]),
        style: 'corporate-light',
      }),
    )
    assert.match(checked, /p0 blocking: title: 文本排版未规范化：2025年度经营 → 2025 年度经营/)
    assert.match(checked, /p0 blocking: items\[0\]\.value: 文本排版未规范化：550\.4万元 → 550\.4 万元/)

    // 合规输入通过
    const normalizedPage = {
      ...rawPage,
      title: '2025 年度经营',
      items: [
        { value: '550.4 万元', title: '营收', note: '11,615 人' },
        { value: '9.2 万单', title: '订单', note: '第 1 季度' },
      ],
    }
    const okCheck = String(
      await harness.run('check', {
        ref: 'file:///typo-check.pptx',
        pages: JSON.stringify([normalizedPage]),
        style: 'corporate-light',
      }),
    )
    assert.doesNotMatch(okCheck, /blocking: .*排版未规范化/)
    assert.match(okCheck, /p0 ok/)

    // create 自动规范化并写 notes
    const created = await harness.run('create', {
      ref: 'file:///typo-created.pptx',
      pages: JSON.stringify([rawPage]),
      style: 'corporate-light',
    })
    assert.match(String(created.notes?.join('\n') ?? ''), /排版规范化 \d+ 处/)
    const xml = slideXmlOf(harness.files.get('file:///typo-created.pptx'), 1)
    assert.match(xml, /2025 年度经营/)
    assert.match(xml, /550\.4 万元/)
    assert.match(xml, /11,615 人/)
    assert.match(xml, /9\.2 万单/)
    assert.match(xml, /第 1 季度/)
  } finally {
    harness.stop()
  }
})
