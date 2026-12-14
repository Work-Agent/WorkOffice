import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createHarness,
  loadEngine,
  applyOnPageBytes,
  slidePathsOf,
  slideXmlOf,
  waitForRequest,
} from './harness.mjs'

const seed = new Uint8Array(await readFile(new URL('../dist/seed.pptx', import.meta.url)))
const contribution = await loadEngine()
const REF = 'file:///work/sample.pptx'

function harnessWithSeed() {
  const harness = createHarness(contribution, seed)
  harness.files.set(REF, seed)
  return harness
}

test('resource search finds full-width model codes before the presentation is opened', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'workoffice-pptx-grep-'))
  try {
    const edited = await applyOnPageBytes(seed, [{
      op: 'addElement',
      target: { slide: 0 },
      kind: 'textbox',
      offset: { x: 1000000, y: 1000000, cx: 3000000, cy: 1000000 },
      paragraphs: [{ runs: [{ text: '设备型号：ＱＬ－８２０' }] }],
    }])
    assert.equal(edited.ok, true, edited.error)
    const file = join(folder, '验收 报告.pptx')
    await writeFile(file, edited.bytes)
    const ref = pathToFileURL(file).href
    const adapter = contribution.resources.pptx
    assert.equal((await adapter.read(ref))[0].kind, 'deck')
    const hits = await adapter.grep(ref, 'QL-820')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].locator, ref + '#s:0')
    assert.match(hits[0].snippet, /ＱＬ－８２０/)
    assert.deepEqual(await adapter.grep(ref, 'QL820'), [])
    assert.ok((await adapter.read(ref, { searchIndex: true }))[0].segments.some(
      (segment) => segment.locator === ref + '#s:0' && segment.text.includes('ＱＬ－８２０'),
    ))
    await writeFile(file, seed)
    assert.deepEqual(await adapter.grep(ref, 'QL-820'), [])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})


test('create copies an existing template byte-for-byte and rejects an existing destination', async () => {
  const harness = harnessWithSeed()
  try {
    const copy = REF.replace(/\.pptx$/, '-copy.pptx')
    const result = await harness.run('create', { ref: copy, templateRef: REF })
    assert.equal(result.templateRef, REF)
    assert.ok(result.slides >= 1)
    const original = await harness.run('load', { ref: REF })
    const copied = await harness.run('load', { ref: copy })
    assert.equal(copied.hash, original.hash)
    assert.deepEqual(copied.bytes, original.bytes)
    await assert.rejects(harness.run('create', { ref: copy, templateRef: REF }), /resource\.exists/)
  } finally {
    harness.stop()
  }
})

test('large loads send independent pieces from one snapshot without changing the inline load contract', async () => {
  const harness = harnessWithSeed()
  try {
    const bytes = new Uint8Array(9 * 1024 * 1024 + 13)
    bytes.set(seed)
    bytes[bytes.length - 1] = 43
    harness.files.set(REF, bytes)
    const inline = await harness.run('load', { ref: REF })
    assert.deepEqual(inline.bytes, bytes)
    const first = await harness.run('load', { ref: REF, chunked: true })
    const result = new Uint8Array(first.size)
    const { transferId } = first
    assert.ok(transferId && first.next < bytes.length)
    // A file overwritten mid-transfer must not mix bytes from two versions.
    harness.files.set(REF, seed)
    let part = first
    let offset = 0
    for (;;) {
      assert.equal(part.hash, inline.hash)
      assert.equal(part.bytes.buffer.byteLength, part.bytes.byteLength)
      result.set(part.bytes, offset)
      offset = part.next
      if (offset === result.length) break
      part = await harness.run('load', { ref: REF, transferId, offset })
    }
    assert.deepEqual(result, bytes)
    await assert.rejects(harness.run('load', { ref: REF, transferId, offset: 0 }), /command\.stale/)
  } finally {
    harness.stop()
  }
})

test('guide 列出七个分组', async () => {
  const harness = harnessWithSeed()
  try {
    const guide = await harness.run('guide', { ref: REF })
    for (const group of ['text', 'element', 'insert', 'table', 'slide', 'deck', 'chart'])
      assert.ok(guide.includes(group), `缺少分组 ${group}`)
  } finally {
    harness.stop()
  }
})

test('read/check 不需要页面', async () => {
  const harness = harnessWithSeed()
  try {
    const read = await harness.run('read', { ref: REF, what: 'context' })
    assert.match(String(read).toLowerCase(), /slide/)
    // what 必须穿透到 readMany：丢了就永远回 context，模型拿不到 e_* 与框位。
    const slides = await harness.run('read', { ref: REF, what: 'slides' })
    assert.match(String(slides), /^\[0\] s_\d+ .* elements=\d+ hidden=/m)
    const slide = await harness.run('read', { ref: REF, what: 'slide', slide: 0 })
    assert.match(String(slide), /^slide 0 s_\d+ path=/m)
    assert.match(String(slide), /^elements:$/m)
    const audit = await harness.run('check', { ref: REF, audit: true })
    assert.match(String(audit), /几何审计/)
  } finally {
    harness.stop()
  }
})

test('隐藏页：保存后重读 hidden=true，取消隐藏后回到 false', async () => {
  const harness = harnessWithSeed()
  const ref = 'file:///work/hidden.pptx'
  try {
    await harness.run('create', {
      ref,
      slides: JSON.stringify([{ title: '第一页' }, { title: '第二页' }]),
    })
    const attached = await harness.run('attach', { ref, pageId: 'p1' })
    const hide = await harness.startApply({
      ref,
      commands: [{ op: 'setHidden', target: { slide: 1 }, hidden: true }],
    })
    const request = await harness.pending(hide.id)
    const edited = await applyOnPageBytes(harness.files.get(ref), request.commands)
    assert.equal(edited.ok, true, edited.error)
    const receipt = await harness.run('save', {
      ref,
      pageId: 'p1',
      baseHash: attached.hash,
      bytes: edited.bytes,
    })
    await harness.ack(hide.id, true, { receipt })
    await hide.promise
    await harness.run('detach', { ref, pageId: 'p1' })

    // 重开文件（磁盘投影）：<p:sld show="0"> 必须被投影出来，而不是默认 false
    const slides = String(await harness.run('read', { ref, what: 'slides' }))
    assert.match(slides, /^\[0\] s_\d+ "第一页" elements=\d+ hidden=false$/m)
    assert.match(slides, /^\[1\] s_\d+ "第二页" elements=\d+ hidden=true$/m)
    const one = String(await harness.run('read', { ref, what: 'slide', slide: 1 }))
    assert.match(one, /hidden=true/)
    const context = String(await harness.run('read', { ref, what: 'context' }))
    assert.match(context, /^\[1\] .* hidden=true/m)

    // 取消隐藏：同样落盘后重读必须回到 false
    const again = await harness.run('attach', { ref, pageId: 'p2' })
    const show = await harness.startApply({
      ref,
      commands: [{ op: 'setHidden', target: { slide: 1 }, hidden: false }],
    })
    const showReq = await harness.pending(show.id)
    const shown = await applyOnPageBytes(harness.files.get(ref), showReq.commands)
    assert.equal(shown.ok, true, shown.error)
    const showReceipt = await harness.run('save', {
      ref,
      pageId: 'p2',
      baseHash: again.hash,
      bytes: shown.bytes,
    })
    await harness.ack(show.id, true, { receipt: showReceipt })
    await show.promise
    await harness.run('detach', { ref, pageId: 'p2' })
    const after = String(await harness.run('read', { ref, what: 'slides' }))
    assert.match(after, /^\[1\] s_\d+ "第二页" elements=\d+ hidden=false$/m)
  } finally {
    harness.stop()
  }
})

test('无页面 apply 直接拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(
      () => harness.run('apply', { ref: REF, commands: [{ op: 'addElement' }] }),
      /command\.page-unavailable/,
    )
  } finally {
    harness.stop()
  }
})

test('无页面 render 直接拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(() => harness.run('render', { ref: REF }), /command\.page-unavailable/)
  } finally {
    harness.stop()
  }
})

test('非演示文稿扩展名拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(() => harness.run('load', { ref: 'file:///work/a.docx' }), /resource\.not-found/)
  } finally {
    harness.stop()
  }
})

test('create 文字稿', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/new.pptx',
      slides: JSON.stringify([{ title: '年度汇报', bullets: ['收入增长'] }, { title: '第二页' }]),
    })
    const bytes = harness.files.get('file:///work/new.pptx')
    assert.ok(bytes && bytes.byteLength > 0)
    assert.equal(slidePathsOf(bytes).length >= 2, true)
    assert.match(slideXmlOf(bytes), /年度汇报/)
  } finally {
    harness.stop()
  }
})

test('create 设计稿', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/design.pptx',
      pages: JSON.stringify([
        {
          background: '#0E1A2B',
          elements: [
            {
              type: 'text',
              x: 80,
              y: 200,
              w: 900,
              h: 140,
              paragraphs: [{ runs: [{ text: 'Verify deck', sizePt: 54, bold: true }] }],
            },
          ],
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/design.pptx'))
    assert.match(xml, /Verify deck/)
    assert.match(xml, /<p:bg>/)
  } finally {
    harness.stop()
  }
})

test('create 目标已存在时拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(
      () => harness.run('create', { ref: REF, slides: JSON.stringify([{ title: 'x' }]) }),
      /resource\.exists/,
    )
  } finally {
    harness.stop()
  }
})

test('页面队列：attach → apply → save → ack', async () => {
  const harness = harnessWithSeed()
  try {
    const attached = await harness.run('attach', { ref: REF, pageId: 'p1' })
    const { id, promise } = await harness.startApply({
      ref: REF,
      commands: [
        {
          op: 'addElement',
          target: { slide: 0 },
          kind: 'textbox',
          offset: { x: 1000000, y: 1000000, cx: 3000000, cy: 1000000 },
          paragraphs: [{ runs: [{ text: 'Hello pptx' }] }],
        },
      ],
    })
    const request = await harness.pending(id)
    assert.equal(request.type, 'apply')

    const edited = await applyOnPageBytes(harness.files.get(REF), request.commands)
    assert.equal(edited.ok, true, edited.error)

    const receipt = await harness.run('save', {
      ref: REF,
      pageId: 'p1',
      baseHash: attached.hash,
      bytes: edited.bytes,
    })
    assert.match(receipt.hash, /^[0-9a-f]{64}$/)
    assert.match(slideXmlOf(harness.files.get(REF)), /Hello pptx/)

    await harness.ack(id, true, { receipt })
    const settled = await promise
    assert.equal(settled.hash, receipt.hash)
  } finally {
    harness.stop()
  }
})

test('保存：旧 baseHash 报 stale，坏包报 invalid', async () => {
  const harness = harnessWithSeed()
  try {
    const attached = await harness.run('attach', { ref: REF, pageId: 'p1' })
    const edited = await applyOnPageBytes(seed, [
      {
        op: 'addElement',
        target: { slide: 0 },
        kind: 'textbox',
        offset: { x: 1000000, y: 1000000, cx: 3000000, cy: 1000000 },
        paragraphs: [{ runs: [{ text: 'once' }] }],
      },
    ])
    assert.equal(edited.ok, true, edited.error)
    await harness.run('save', { ref: REF, pageId: 'p1', baseHash: attached.hash, bytes: edited.bytes })

    await assert.rejects(
      () => harness.run('save', { ref: REF, pageId: 'p1', baseHash: attached.hash, bytes: edited.bytes }),
      /command\.stale/,
    )
    const hash = (await harness.run('load', { ref: REF })).hash
    await assert.rejects(
      () => harness.run('save', { ref: REF, pageId: 'p1', baseHash: hash, bytes: new Uint8Array([1, 2, 3]) }),
      /command\.invalid/,
    )
  } finally {
    harness.stop()
  }
})

test('助手不能调页面命令', async () => {
  const harness = harnessWithSeed()
  try {
    for (const action of ['load', 'save', 'attach', 'ack', 'report', 'detach', 'pending']) {
      assert.notEqual(contribution.commands[`pptx.${action}`]?.expose?.agent, true, action)
    }
    for (const action of ['guide', 'read', 'check', 'render', 'create', 'apply']) {
      assert.equal(contribution.commands[`pptx.${action}`]?.expose?.agent, true, action)
    }
  } finally {
    harness.stop()
  }
})

test('detach 后写被拒', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('attach', { ref: REF, pageId: 'p1' })
    await harness.run('detach', { ref: REF, pageId: 'p1' })
    await assert.rejects(
      () => harness.run('apply', { ref: REF, commands: [{ op: 'addElement' }] }),
      /command\.page-unavailable/,
    )
  } finally {
    harness.stop()
  }
})

test('插件重载后心跳能把租约补回来', async () => {
  const harness = harnessWithSeed()
  try {
    const attached = await harness.run('attach', { ref: REF, pageId: 'p1' })
    // 宿主 reload = deactivate + activate：leases 被清空，而已经打开的页面
    // 不会重跑 attach，只剩 15s 一次的心跳（report）。
    harness.restart()
    await assert.rejects(() => harness.run('render', { ref: REF }), /command\.page-unavailable/)

    const report = await harness.run('report', {
      ref: REF,
      pageId: 'p1',
      hash: attached.hash,
      docRev: 0,
      dirty: false,
    })
    assert.equal(report.ok, true)
    assert.equal(report.reattached, true)
    assert.equal(report.hash, attached.hash)

    // 持有租约时，别的 pageId 只能拿到 ok:false，抢不走。
    assert.deepEqual(await harness.run('report', { ref: REF, pageId: 'p2' }), { ok: false })

    // 租约真的回来了：页面命令可用（save 直接落盘，不用跑队列）。
    const saved = await harness.run('save', {
      ref: REF,
      pageId: 'p1',
      baseHash: attached.hash,
      bytes: seed,
    })
    assert.equal(saved.hash, attached.hash)
  } finally {
    harness.stop()
  }
})

test('check 长度契约：页数不符报 error', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([{ layout: 'cover_typography_hero', title: '封面' }]),
      length: '2',
    })
    assert.match(String(out), /长度契约/)
    assert.match(String(out), /error/)
  } finally {
    harness.stop()
  }
})

test('check 长度契约：页数符合时通过', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([{ layout: 'cover_typography_hero', title: '封面' }]),
      length: '1',
    })
    assert.match(String(out), /长度契约通过/)
  } finally {
    harness.stop()
  }
})

test('create 长度契约拒绝页数不符', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(
      () =>
        harness.run('create', {
          ref: 'file:///work/len.pptx',
          pages: JSON.stringify([{ layout: 'cover_typography_hero', title: '封面' }]),
          length: '2',
        }),
      /不符合长度契约/,
    )
  } finally {
    harness.stop()
  }
})

test('check 提示不在安全清单的字体', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          background: '#FFFFFF',
          elements: [
            {
              type: 'text',
              x: 40,
              y: 40,
              w: 600,
              h: 100,
              paragraphs: [
                { runs: [{ text: 'Hello', sizePt: 24, color: '#111111', font: 'Comic Sans MS' }] },
              ],
            },
          ],
        },
      ]),
    })
    assert.match(String(out), /字体不在安全清单/)
  } finally {
    harness.stop()
  }
})

test('create chart_with_insight 版式', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/chart.pptx',
      pages: JSON.stringify([
        {
          layout: 'chart_with_insight',
          type: 'data',
          title: '成本结构变化',
          items: [
            { value: '+31%', title: '燃油', note: '2024 vs 2022' },
            { value: '+18%', title: '人力', note: '2024 vs 2022' },
            { value: '-22%', title: '即期运价', note: '2024 vs 2022' },
          ],
          body: ['燃油和人力是主要成本来源'],
          footnote: '来源：公司年报 2024',
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/chart.pptx'))
    assert.match(xml, /成本结构变化/)
    assert.match(xml, /燃油/)
    assert.match(xml, /<a:prstGeom prst="rect"/)
  } finally {
    harness.stop()
  }
})

test('outline 接受插件新增版式', async () => {
  const harness = harnessWithSeed()
  try {
    const outline = {
      topic: '新版式',
      core_hook: '章节、议程、引用都应该能过 outline 校验',
      pages: [
        {
          title: '章节一',
          type: 'cover',
          layout: 'section_divider',
          brief: '大号章节号 + 章节标题 + 一句副标题，说明这一章讲什么。',
          image_queries: [],
        },
        {
          title: '议程',
          type: 'content',
          layout: 'agenda',
          brief: '三到五个议程条目，每条标题 + 一句说明，覆盖本次汇报的范围。',
          image_queries: [],
        },
        {
          title: '一句引用',
          type: 'content',
          layout: 'quote',
          brief: '一句来自客户或管理层的引用，下面标注出处，不要放无关装饰。',
          image_queries: [],
        },
      ],
    }
    const out = await harness.run('check', { ref: REF, outline: JSON.stringify(outline) })
    assert.doesNotMatch(String(out), /not a .* variant/)
    assert.match(String(out), /outline 检查/)
  } finally {
    harness.stop()
  }
})

test('create 新增版式（section/agenda/quote/team/before-after）', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/layouts.pptx',
      pages: JSON.stringify([
        {
          layout: 'section_divider',
          type: 'cover',
          title: '第一章',
          subtitle: '从哪里来，到哪里去',
          items: [{ value: '01' }],
        },
        {
          layout: 'agenda',
          type: 'content',
          title: '今天讲什么',
          items: [
            { title: '背景', note: '为什么现在做' },
            { title: '方案', note: '怎么做' },
            { title: '下一步', note: '谁在什么时候做什么' },
          ],
        },
        {
          layout: 'quote',
          type: 'content',
          title: '真正的成本不在账单上，而在错过的窗口里。',
          subtitle: '区域负责人，2024',
        },
        {
          layout: 'team_grid',
          type: 'content',
          title: '项目团队',
          items: [
            { title: '张三', note: '产品' },
            { title: '李四', note: '设计' },
            { title: '王五', note: '工程' },
          ],
        },
        {
          layout: 'before_after',
          type: 'content',
          title: '改造前后',
          items: [
            { title: '之前', value: '3 天', note: '手工汇总，重复劳动' },
            { title: '之后', value: '4 小时', note: '自动汇总，异常可追' },
          ],
        },
      ]),
    })
    const bytes = harness.files.get('file:///work/layouts.pptx')
    assert.equal(slidePathsOf(bytes).length, 5)
    assert.match(slideXmlOf(bytes, 1), /第一章/)
    assert.match(slideXmlOf(bytes, 2), /今天讲什么/)
    assert.match(slideXmlOf(bytes, 3), /真正的成本/)
    assert.match(slideXmlOf(bytes, 4), /项目团队/)
    assert.match(slideXmlOf(bytes, 5), /改造前后/)
  } finally {
    harness.stop()
  }
})

test('create data_table 版式', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/table.pptx',
      pages: JSON.stringify([
        {
          layout: 'data_table',
          type: 'data',
          title: '成本结构',
          body: ['项目', '金额', '说明'],
          items: [
            { title: '燃油', value: '+31%', note: '2024 vs 2022' },
            { title: '人力', value: '+18%', note: '2024 vs 2022' },
          ],
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/table.pptx'))
    assert.match(xml, /成本结构/)
    assert.match(xml, /燃油/)
    assert.match(xml, /说明/)
  } finally {
    harness.stop()
  }
})

test('check 图片版式缺图时给素材 warning', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          layout: 'image_grid',
          type: 'content',
          title: '现场',
          images: ['https://example.com/a.jpg'],
        },
      ]),
    })
    assert.match(String(out), /素材|图片|image_grid/)
  } finally {
    harness.stop()
  }
})

test('create 支持 Brand Kit 颜色/字体覆盖', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/brand.pptx',
      pages: JSON.stringify([
        {
          layout: 'cover_dark_minimal',
          type: 'cover',
          title: 'Brand check',
          subtitle: 'Brand Kit',
        },
      ]),
      style: JSON.stringify({
        preset: 'minimal-mono',
        brand: {
          name: 'Acme',
          colors: { accent: '#E4572E' },
          fonts: { title: 'Georgia' },
        },
      }),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/brand.pptx'))
    assert.match(xml, /E4572E/)
    assert.match(xml, /Georgia/)
  } finally {
    harness.stop()
  }
})

test('Brand Kit 的 logo / 产品图接入版式', async () => {
  const harness = harnessWithSeed()
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
  try {
    await harness.run('create', {
      ref: 'file:///work/brand-assets.pptx',
      pages: JSON.stringify([
        {
          layout: 'cover_split_image',
          type: 'cover',
          title: 'Brand assets',
          subtitle: 'logo + product image',
        },
      ]),
      style: JSON.stringify({
        preset: 'consulting-navy',
        brand: { name: 'Acme', logo: png, productImages: [png] },
      }),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/brand-assets.pptx'))
    assert.ok((xml.match(/<p:pic>/g) ?? []).length >= 2)
  } finally {
    harness.stop()
  }
})

test('check 对比度不足时给 warning', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          background: '#FFFFFF',
          elements: [
            {
              type: 'text',
              x: 80,
              y: 80,
              w: 600,
              h: 80,
              paragraphs: [
                { runs: [{ text: '看不清', sizePt: 18, color: '#FFFFFF' }] },
              ],
            },
          ],
        },
      ]),
    })
    assert.match(String(out), /对比度不足/)
  } finally {
    harness.stop()
  }
})

test('check 连续同版式给节奏 warning', async () => {
  const harness = harnessWithSeed()
  try {
    const page = {
      layout: 'three_column_cards',
      type: 'content',
      title: '三栏',
      items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }],
    }
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([page, page, page]),
    })
    assert.match(String(out), /连续出现 3 页/)
  } finally {
    harness.stop()
  }
})

test('check 纯项目符号过多给节奏 warning', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          layout: 'title_and_bullets',
          type: 'content',
          title: '清单',
          body: ['一', '二', '三', '四', '五'],
        },
      ]),
    })
    assert.match(String(out), /纯项目符号页/)
  } finally {
    harness.stop()
  }
})

test('create 原生 chart_with_insight', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/native-chart.pptx',
      pages: JSON.stringify([
        {
          layout: 'chart_with_insight',
          type: 'data',
          title: '成本结构变化',
          nativeChart: true,
          items: [
            { value: '+31%', title: '燃油', note: '2024 vs 2022' },
            { value: '+18%', title: '人力', note: '2024 vs 2022' },
          ],
          body: ['燃油和人力是主要成本来源'],
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/native-chart.pptx'))
    assert.match(xml, /graphicFrame|chart/)
  } finally {
    harness.stop()
  }
})

test('create 原生 data_table', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('create', {
      ref: 'file:///work/native-table.pptx',
      pages: JSON.stringify([
        {
          layout: 'data_table',
          type: 'data',
          title: '成本结构',
          nativeTable: true,
          body: ['项目', '金额', '说明'],
          items: [
            { title: '燃油', value: '+31%', note: '2024 vs 2022' },
            { title: '人力', value: '+18%', note: '2024 vs 2022' },
          ],
        },
      ]),
    })
    const xml = slideXmlOf(harness.files.get('file:///work/native-table.pptx'))
    assert.match(xml, /graphicFrame/)
    assert.match(xml, /燃油/)
    assert.match(xml, /说明/)
  } finally {
    harness.stop()
  }
})

test('check 图片中心裁剪过多给 warning', async () => {
  const harness = harnessWithSeed()
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          elements: [
            { type: 'image', x: 80, y: 80, w: 600, h: 100, url: png },
          ],
        },
      ]),
    })
    assert.match(String(out), /中心裁剪/)
  } finally {
    harness.stop()
  }
})

test('assets 返回每页素材计划', async () => {
  const harness = harnessWithSeed()
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='
  try {
    const missing = await harness.run('assets', {
      ref: REF,
      pages: JSON.stringify([{ layout: 'image_grid', type: 'content', title: '现场' }]),
    })
    assert.equal(missing.pages[0].requiresImage, true)
    assert.equal(missing.pages[0].missing, true)

    const filled = await harness.run('assets', {
      ref: REF,
      pages: JSON.stringify([{ layout: 'image_grid', type: 'content', title: '现场' }]),
      style: JSON.stringify({ preset: 'consulting-navy', brand: { productImages: [png] } }),
    })
    assert.equal(filled.pages[0].missing, false)
  } finally {
    harness.stop()
  }
})

test('check 3 条纯文字给视觉焦点 warning', async () => {
  const harness = harnessWithSeed()
  try {
    const out = await harness.run('check', {
      ref: REF,
      pages: JSON.stringify([
        {
          layout: 'title_and_bullets',
          type: 'content',
          title: '三条信息',
          body: ['一', '二', '三'],
        },
      ]),
    })
    assert.match(String(out), /视觉焦点/)
  } finally {
    harness.stop()
  }
})

test('create strictAssets 拒绝缺图页', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(
      () =>
        harness.run('create', {
          ref: 'file:///work/strict-assets.pptx',
          strictAssets: true,
          pages: JSON.stringify([{ layout: 'image_grid', type: 'content', title: '现场' }]),
        }),
      /缺图页/,
    )
  } finally {
    harness.stop()
  }
})

// ─── 状态机：素材来源与视觉评审 ───────────────────────────────────────

const PAGES_ONE_IMAGE = JSON.stringify([
  {
    layout: 'cover_full_image_overlay',
    type: 'cover',
    title: '第十六届中国航展',
    image: 'https://example.com/j35a.jpg',
    imageCaption: '图源：example.com',
    imageQueries: ['第十六届中国航展 歼-35A'],
  },
])

test('assets 记录 visual 与 picks，未确认的 pick 被拒', async () => {
  const harness = harnessWithSeed()
  const ref = 'file:///work/assets-state.pptx'
  try {
    await assert.rejects(
      () =>
        harness.run('assets', {
          ref,
          pages: PAGES_ONE_IMAGE,
          pick: JSON.stringify([{ page: 0, image: 'https://example.com/a.jpg' }]),
        }),
      /asset\.unconfirmed/,
    )

    const plan = await harness.run('assets', {
      ref,
      pages: PAGES_ONE_IMAGE,
      visual: 'web',
      pick: JSON.stringify([
        {
          page: 0,
          image: 'https://example.com/a.jpg',
          caption: '图源：example.com',
          query: '第十六届中国航展 歼-35A',
          domain: 'example.com',
          source: 'web',
          license: 'CC BY 4.0',
          visionApproved: true,
        },
      ]),
    })
    assert.equal(plan.visual, 'web')
    assert.equal(plan.assets.length, 1)
    assert.equal(plan.assets[0].source, 'web')
    assert.equal(plan.assets[0].license, 'CC BY 4.0')
    assert.deepEqual(plan.pages[0].queries, ['第十六届中国航展 歼-35A'])
    // 计划本身要知道这一页需不需要图
    assert.equal(plan.pages[0].requiresImage, true)
    // 状态写在隐藏目录，不进资源树
    assert.match(plan.statePath, /\/\.workstudio\/tmp\/pptx\/[0-9a-f]{8}\/build\.json$/)

    // 没显式给 source 时，按 visual 补默认值（web → web），保证每张图都有来源。
    const inferred = await harness.run('assets', {
      ref,
      pages: PAGES_ONE_IMAGE,
      visual: 'web',
      pick: JSON.stringify([
        {
          page: 0,
          image: 'https://example.com/a.jpg',
          domain: 'example.com',
          pageUrl: 'https://example.com/post',
          visionApproved: true,
        },
      ]),
    })
    assert.equal(inferred.assets[0].source, 'web')
  } finally {
    harness.stop()
  }
})

test('create 在 visual=web 时拒绝未确认的图片 URL', async () => {
  const harness = harnessWithSeed()
  const ref = 'file:///work/unverified.pptx'
  try {
    await harness.run('assets', { ref, pages: PAGES_ONE_IMAGE, visual: 'web' })
    await assert.rejects(
      () => harness.run('create', { ref, pages: PAGES_ONE_IMAGE, style: 'tech-dark' }),
      /asset\.unverified/,
    )
  } finally {
    harness.stop()
  }
})

test('check --deliver 没有渲染就拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(() => harness.run('check', { ref: REF, deliver: true }), /visual\.not-rendered/)
  } finally {
    harness.stop()
  }
})

test('review 没有渲染就拒绝', async () => {
  const harness = harnessWithSeed()
  try {
    await assert.rejects(
      () => harness.run('review', { ref: REF, verdicts: JSON.stringify([{ page: 0, severity: 'ok' }]) }),
      /visual\.not-rendered/,
    )
  } finally {
    harness.stop()
  }
})

// ─── 插图：上游 addPicture op 存在，命令只是替它取字节 ──────────────────

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

test('insertImage 把图片字节写成 addPicture op 并落盘', async () => {
  const harness = harnessWithSeed()
  try {
    const attached = await harness.run('attach', { ref: REF, pageId: 'p1' })
    const from = harness.events.length
    const promise = harness.run('insertImage', {
      ref: REF,
      slide: 0,
      image: `data:image/png;base64,${TINY_PNG}`,
      box: JSON.stringify({ x: 914400, y: 914400, cx: 2000000, cy: 1125000 }),
    })
    promise.catch(() => undefined)

    const id = await waitForRequest(harness.events, from)
    const request = await harness.pending(id)
    assert.equal(request.type, 'apply')
    const op = request.commands[0]
    assert.equal(op.op, 'addPicture')
    assert.equal(op.ext, 'png')
    assert.ok(String(op.bytes).length > 0, '命令应把字节交给 op')

    const edited = await applyOnPageBytes(harness.files.get(REF), request.commands)
    assert.equal(edited.ok, true, edited.error)
    await harness.run('save', { ref: REF, pageId: 'p1', baseHash: attached.hash, bytes: edited.bytes })
    await harness.ack(id, true, { hash: attached.hash, size: edited.bytes.byteLength })

    const result = await promise
    assert.equal(result.slide, 0)
    assert.ok(result.bytes > 0)
    assert.match(slideXmlOf(harness.files.get(REF), 1), /<p:pic>/)
  } finally {
    harness.stop()
  }
})

test('insertImage 拒绝非图片内容', async () => {
  const harness = harnessWithSeed()
  try {
    await harness.run('attach', { ref: REF, pageId: 'p1' })
    await assert.rejects(
      () =>
        harness.run('insertImage', {
          ref: REF,
          slide: 0,
          image: 'data:image/png;base64,aGVsbG8=',
        }),
      /读不出图片尺寸|不是图片/,
    )
  } finally {
    harness.stop()
  }
})

test('insert 组目录不透传隐藏 op（addPicture / 不存在的 insert_web_image）', async () => {
  const harness = harnessWithSeed()
  try {
    const guide = await harness.run('guide', { ref: REF, group: 'insert' })
    assert.doesNotMatch(guide, /insert_web_image/)
    assert.doesNotMatch(guide, /### addPicture/)
    assert.match(guide, /### addTable/)
  } finally {
    harness.stop()
  }
})
