import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createHarness, loadEngine } from './harness.mjs'

const sharedDir = fileURLToPath(new URL('../src/shared', import.meta.url))
const [bundle] = (
  await build({
    stdin: {
      contents: "export { expandDeck } from './design'",
      resolveDir: sharedDir,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  })
).outputFiles
const { expandDeck } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const items = (n) =>
  Array.from({ length: n }, (_, i) => ({ title: `条目${i + 1}`, note: `说明${i + 1}` }))

test('固定版式超容量 warning：提示会截断并指向参数化版式/拆页，旧元素输出不变', () => {
  const nine = items(9)
  const cards = expandDeck(
    [{ layout: 'three_column_cards', type: 'content', title: '九项', items: nine }],
    'corporate-light',
  )
  assert.ok(
    cards.notes.some(
      (note) =>
        note.includes('版式「three_column_cards」最多显示 4 项（当前 9 项）') &&
        note.includes('截断丢弃') &&
        note.includes('org_chart'),
    ),
    JSON.stringify(cards.notes),
  )
  // 旧版式历史行为不变（仍只摆前 4 项），只是多了显式 warning
  const cardShapes = cards.pages[0].elements.filter(
    (element) => element.type === 'shape' && element.shape === 'roundRect' && element.h === 300,
  )
  assert.equal(cardShapes.length, 4)

  const team = expandDeck(
    [{ layout: 'team_grid', type: 'content', title: '团队', items: nine }],
    'corporate-light',
  )
  assert.ok(team.notes.some((note) => note.includes('最多显示 4 项') && note.includes('org_chart')))

  const timeline = expandDeck(
    [
      {
        layout: 'timeline_horizontal',
        type: 'content',
        title: '六步',
        items: items(6),
      },
    ],
    'corporate-light',
  )
  assert.ok(timeline.notes.some((note) => note.includes('最多显示 5 项') && note.includes('roadmap')))

  const images = expandDeck(
    [
      {
        layout: 'image_grid',
        type: 'content',
        title: '五图',
        images: Array.from({ length: 5 }, (_, i) => `https://example.com/${i}.png`),
        items: Array.from({ length: 5 }, (_, i) => ({ title: `图${i + 1}` })),
      },
    ],
    'corporate-light',
  )
  assert.ok(images.notes.some((note) => note.includes('最多显示 4 张图片（当前 5 张）')))
})

test('固定版式未超容量不提示；参数化版式不使用旧容量提示', () => {
  const ok = expandDeck(
    [{ layout: 'three_column_cards', type: 'content', title: '三项', items: items(3) }],
    'corporate-light',
  )
  assert.ok(!ok.notes.some((note) => note.includes('最多显示')))

  const org = expandDeck(
    [
      {
        layout: 'org_chart',
        type: 'content',
        title: '组织',
        params: {
          items: [
            {
              name: '根',
              children: Array.from({ length: 11 }, (_, i) => ({ name: `节点${i + 1}` })),
            },
          ],
        },
      },
    ],
    'corporate-light',
  )
  assert.deepEqual(org.layoutErrors, [])
  assert.ok(!org.notes.some((note) => note.includes('最多显示')))

  const roadmap = expandDeck(
    [
      {
        layout: 'roadmap',
        type: 'content',
        title: '路线图',
        params: {
          phases: [
            { name: 'A', items: ['1', '2', '3', '4'] },
            { name: 'B', items: ['1'] },
            { name: 'C', items: ['1'] },
            { name: 'D', items: ['1'] },
            { name: 'E', items: ['1'] },
          ],
        },
      },
    ],
    'corporate-light',
  )
  assert.deepEqual(roadmap.layoutErrors, [])
  assert.ok(!roadmap.notes.some((note) => note.includes('最多显示')))
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('check / create 同源输出旧版式超容量 warning', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///capacity-check.pptx', seed)
  try {
    const page = { layout: 'three_column_cards', type: 'content', title: '九项', items: items(9) }
    const check = String(
      await harness.run('check', {
        ref: 'file:///capacity-check.pptx',
        pages: JSON.stringify([page]),
        style: 'corporate-light',
      }),
    )
    assert.match(check, /warning 版式「three_column_cards」最多显示 4 项（当前 9 项）/)
    assert.match(check, /org_chart/)
    assert.match(check, /p0 ok/)

    const created = await harness.run('create', {
      ref: 'file:///capacity.pptx',
      pages: JSON.stringify([page]),
      style: 'corporate-light',
    })
    assert.match(String(created.notes?.join('\n') ?? ''), /最多显示 4 项（当前 9 项）/)
  } finally {
    harness.stop()
  }
})
