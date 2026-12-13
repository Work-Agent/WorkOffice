// 中文版式（格式 › 段落 › 中文版式）
//
// 锁住三件事：
//   - 读：段落属性 → 对话框状态（Word 默认「全部开」，只有写下来的才覆盖）；
//   - 写：只有改动过的项才变成直接 pPr，自动间距按拉丁/数字三态合成一个 autoSpace；
//   - schema 认识 kinsoku / topLinePunct / textAlignment 三个属性（否则写了也存不下去）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.asian-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/components/paragraph-asian-typography'",
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { getSchema } from '@tiptap/core'",
    '',
  ].join('\n'),
)
const { asianTypographyFromAttrs, asianTypographyAttrs, editorExtensions, getSchema } =
  await bundleEntry(`tests/.asian-entry-${process.pid}.ts`, 'asian')
await rm(entry, { force: true })

test('读：没有写下来的项按 Word 默认（全部开、Auto 对齐）', () => {
  assert.deepEqual(asianTypographyFromAttrs({}), {
    textAlignment: 'auto',
    kinsoku: true,
    topLinePunct: false,
    latinWrap: false,
    hangingPunct: true,
    autoSpaceLatin: true,
    autoSpaceDigits: true,
  })
})

test('读：写下来的项覆盖默认值（wordWrap=false 表示允许西文断词）', () => {
  const state = asianTypographyFromAttrs({
    kinsoku: false,
    topLinePunct: true,
    wordWrap: false,
    overflowPunct: false,
    autoSpace: 'digits',
    textAlignment: 'center',
  })
  assert.equal(state.kinsoku, false)
  assert.equal(state.topLinePunct, true)
  assert.equal(state.latinWrap, true)
  assert.equal(state.hangingPunct, false)
  assert.equal(state.autoSpaceLatin, false)
  assert.equal(state.autoSpaceDigits, true)
  assert.equal(state.textAlignment, 'center')
})

test('写：只吐改动过的项，自动间距合成三态', () => {
  const initial = asianTypographyFromAttrs({})
  // 关掉禁则 + 只留数字间距
  const patch = asianTypographyAttrs(
    { ...initial, kinsoku: false, autoSpaceLatin: false },
    initial,
  )
  assert.equal(patch.kinsoku, false)
  assert.equal(patch.autoSpace, 'digits')
  assert.equal(patch.textAlignment, undefined)

  // 两边都关 → false；都开 → true
  assert.equal(
    asianTypographyAttrs(
      { ...initial, autoSpaceLatin: false, autoSpaceDigits: false },
      initial,
    ).autoSpace,
    false,
  )
  assert.equal(asianTypographyAttrs({ ...initial, textAlignment: 'auto' }, initial).textAlignment, undefined)
})

test('schema：段落认得三个中文版式属性', () => {
  const schema = getSchema(editorExtensions)
  const attrs = schema.nodes.docParagraph.spec.attrs ?? {}
  for (const key of ['kinsoku', 'topLinePunct', 'textAlignment']) {
    assert.ok(key in attrs, `docParagraph 缺少属性 ${key}`)
    assert.equal(attrs[key].default, null)
  }
})
