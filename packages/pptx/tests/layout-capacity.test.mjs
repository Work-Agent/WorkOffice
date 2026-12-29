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

const items = (n, prefix = '容量条目') =>
  Array.from({ length: n }, (_, i) => ({
    title: `${prefix}${i + 1}`,
    value: String(i + 1),
    note: `说明${i + 1}`,
  }))

function allTextRuns(elements) {
  return elements
    .filter((element) => element.type === 'text')
    .flatMap((element) => element.paragraphs ?? [])
    .flatMap((paragraph) => (paragraph.runs ?? []).map((run) => run.text))
}

// 与 src/shared/design.ts FIXED_LAYOUT_CAPACITY 保持一致：全部旧版式都是 slice(0, N) 保留前 N 项/张
const CAPACITIES = {
  three_column_cards: 4,
  kpi_cards_row: 4,
  chart_with_insight: 4,
  two_column_comparison: 2,
  two_by_two_grid: 4,
  team_grid: 4,
  before_after: 2,
  timeline_horizontal: 5,
  agenda: 6,
  data_table: 8,
  image_grid: 4,
}

test('固定版式超容量 warning：保留前 N 项/张 + 实际丢弃数量，与输入/输出元素数量一致', () => {
  for (const [layout, max] of Object.entries(CAPACITIES)) {
    const inputCount = max + 3
    const inputItems = items(inputCount, `${layout}-条目`)
    const images =
      layout === 'image_grid'
        ? Array.from({ length: inputCount }, (_, i) => `https://example.com/cap-${i + 1}.png`)
        : undefined
    const page = {
      layout,
      type: 'content',
      title: `容量测试 ${layout}`,
      items: inputItems,
      ...(images ? { images } : {}),
    }
    const deck = expandDeck([page], 'corporate-light')
    const dropped = inputCount - max
    const expected =
      layout === 'image_grid'
        ? `容量上限 ${max} 张图片（当前 ${inputCount} 张）：保留前 ${max} 张，丢弃 ${dropped} 张`
        : `容量上限 ${max} 项（当前 ${inputCount} 项）：保留前 ${max} 项，丢弃 ${dropped} 项`
    assert.ok(
      deck.notes.some((note) => note.includes(expected)),
      `${layout}: warning 缺失或不匹配 → ${JSON.stringify(deck.notes)}`,
    )

    // 实际输出 = 输入前 max 项（截断规则保留前 N，不是保留末尾/任意删减）
    const runs = allTextRuns(deck.pages[0].elements)
    const keptTitles = inputItems.slice(0, max).map((item) => item.title)
    const droppedTitles = inputItems.slice(max).map((item) => item.title)
    for (const title of keptTitles)
      assert.ok(runs.includes(title), `${layout}: 应输出前 ${max} 项中的 ${title}`)
    for (const title of droppedTitles)
      assert.ok(!runs.includes(title), `${layout}: 超出项 ${title} 不应输出`)
    const outputCount = keptTitles.filter((title) => runs.includes(title)).length
    assert.equal(outputCount, max, `${layout}: 输出项数`)
    assert.equal(inputCount - outputCount, dropped, `${layout}: 丢弃数`)
    if (layout === 'image_grid') {
      const imageEls = deck.pages[0].elements.filter((element) => element.type === 'image')
      assert.equal(imageEls.length, max)
      assert.deepEqual(
        imageEls.map((element) => element.url),
        images.slice(0, max),
      )
    }
  }
})

test('固定版式未超容量不提示；参数化版式不使用旧容量提示', () => {
  const ok = expandDeck(
    [{ layout: 'three_column_cards', type: 'content', title: '三项', items: items(3) }],
    'corporate-light',
  )
  assert.ok(!ok.notes.some((note) => note.includes('容量上限')))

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
  assert.ok(!org.notes.some((note) => note.includes('容量上限')))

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
  assert.ok(!roadmap.notes.some((note) => note.includes('容量上限')))
})

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()

test('check / create 调用同一容量逻辑并输出一致的保留/丢弃说明', async () => {
  const harness = createHarness(contribution, seed)
  harness.files.set('file:///capacity-check.pptx', seed)
  try {
    const page = {
      layout: 'three_column_cards',
      type: 'content',
      title: '十一项容量',
      items: items(11, '十一项-条目'),
    }
    const check = String(
      await harness.run('check', {
        ref: 'file:///capacity-check.pptx',
        pages: JSON.stringify([page]),
        style: 'corporate-light',
      }),
    )
    assert.match(
      check,
      /warning 版式「three_column_cards」容量上限 4 项（当前 11 项）：保留前 4 项，丢弃 7 项/,
    )
    assert.match(check, /org_chart/)
    assert.match(check, /p0 ok/)

    const created = await harness.run('create', {
      ref: 'file:///capacity.pptx',
      pages: JSON.stringify([page]),
      style: 'corporate-light',
    })
    const createNotes = String(created.notes?.join('\n') ?? '')
    assert.match(createNotes, /容量上限 4 项（当前 11 项）：保留前 4 项，丢弃 7 项/)
    // check 与 create 的容量 warning 文本核心一致（同源 fixedLayoutCapacityNote）
    const core = '版式「three_column_cards」容量上限 4 项（当前 11 项）：保留前 4 项，丢弃 7 项'
    assert.ok(check.includes(core))
    assert.ok(createNotes.includes(core))
  } finally {
    harness.stop()
  }
})
