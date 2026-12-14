// 查找替换 op 的 all 语义：缺省替换全部，all:false 只替换文档顺序的第一处
//
// 这条回归来自一次真实误操作：模型按目录写了 `all:false`（目录里写着“只替换第一处”），
// 实现却既没校验这个字段、也没按它办事——页命令层直接把 `all` 丢掉，于是全文三处全被改了，
// 模型只能用 setText 回改，顺带丢了 run 级格式。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const ops = await bundleEntry('src/editor/ai/ops.ts', 'ai-ops')

const doc = () => ({
  type: 'doc',
  content: [
    { type: 'docParagraph', content: [{ type: 'text', text: '甲方合同 甲方合同' }] },
    { type: 'docParagraph', content: [{ type: 'text', text: '甲方合同 附录' }] },
  ],
})
const newEditor = () => new Editor({ extensions: renderer.editorExtensions, content: doc() })
const texts = (editor) => editor.state.doc.content.content.map((b) => b.textContent)

const run = (editor, ...batch) => ops.executeOps(editor, batch)

test('缺省：替换全部三处', () => {
  const editor = newEditor()
  const out = run(editor, { op: 'findReplace', find: '甲方', replace: '乙方' })
  assert.equal(out.ok, true)
  assert.deepEqual(texts(editor), ['乙方合同 乙方合同', '乙方合同 附录'])
  editor.destroy()
})

test('all:false：只改文档顺序的第一处，后面的甲方保持不动', () => {
  const editor = newEditor()
  const out = run(editor, { op: 'findReplace', find: '甲方', replace: '乙方', all: false })
  assert.equal(out.ok, true)
  assert.deepEqual(texts(editor), ['乙方合同 甲方合同', '甲方合同 附录'])
  editor.destroy()
})

test('all:false + target：target 范围内的第一处（范围外的甲方不动）', () => {
  const editor = newEditor()
  const out = run(editor, {
    op: 'findReplace',
    find: '甲方',
    replace: '乙方',
    all: false,
    target: { blockIndexes: [1] },
  })
  assert.equal(out.ok, true)
  assert.deepEqual(texts(editor), ['甲方合同 甲方合同', '乙方合同 附录'])
  editor.destroy()
})

test('all:true 与缺省同义', () => {
  const editor = newEditor()
  run(editor, { op: 'findReplace', find: '甲方', replace: '乙方', all: true })
  assert.deepEqual(texts(editor), ['乙方合同 乙方合同', '乙方合同 附录'])
  editor.destroy()
})

test('all 不是布尔值时报错，不动文档', () => {
  const editor = newEditor()
  const out = run(editor, { op: 'findReplace', find: '甲方', replace: '乙方', all: 'no' })
  assert.equal(out.ok, false)
  assert.match(JSON.stringify(out), /all must be a boolean/)
  assert.deepEqual(texts(editor), ['甲方合同 甲方合同', '甲方合同 附录'])
  editor.destroy()
})

test('只替换一处时，命中块的计数也是 1（别的块不算改过）', () => {
  const editor = newEditor()
  const out = run(editor, { op: 'findReplace', find: '甲方', replace: '乙方', all: false })
  assert.equal(out.ok, true)
  const result = out.results?.[0]
  assert.equal(result?.changed, 1)
  assert.equal(result?.matched, 1)
  editor.destroy()
})
