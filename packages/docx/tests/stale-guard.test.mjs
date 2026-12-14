// 修订接受/拒绝的新鲜度守卫（executeTool 的「文档被改过，重读后再试」）
//
// 真实故障：Agent 用引擎命令链路（docx.read / docx.apply）干活，先 findReplace 改了一处，
// 接着调 accept_changes —— 被守卫判成「The document was edited by the user since it was
// last read」，而用户全程没动文档；按提示重读（docx.read）也没用，因为只有编辑器内的
// get_document_context / read_blocks 会刷新基线。
//
// 这里锁住两件事：
//   1. accept/reject 带 `all: true`（或 author / type / before）时不受新鲜度守卫阻挡——
//      这些选择器与位置无关；只有位置型的 ids / blockIndex / blockRange 才需要「重读」；
//   2. 其它按块下标写入的工具（replace_blocks 等）在外部改动后仍然被守卫挡住。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const tools = await bundleEntry('src/editor/ai/tools.ts', 'ai-tools')

const NUM_IDS = { bullet: null, ordered: null }
const baseDoc = () => ({
  type: 'doc',
  content: [
    { type: 'docParagraph', content: [{ type: 'text', text: 'Alpha beta' }] },
    { type: 'docParagraph', content: [{ type: 'text', text: 'Gamma' }] },
  ],
})

/** 打开修订后插一段文字，得到一条待处理修订 */
const editorWithRevision = () => {
  const editor = new Editor({ extensions: renderer.editorExtensions, content: baseDoc() })
  editor.storage.trackChanges.enabled = true
  editor.storage.trackChanges.author = 'Tester'
  editor.chain().insertContentAt(1, 'NEW ').run()
  editor.storage.trackChanges.enabled = false
  return editor
}
/** 模拟“用户又改了一下文档”（不经过工具，因此基线不刷新） */
const userEdit = (editor) => editor.chain().insertContentAt(editor.state.doc.content.size - 1, '!').run()
const call = (editor, name, input) =>
  tools.executeTool(editor, { id: 't', name, input }, NUM_IDS)
/** 文档里还有没有修订标记（ins / del） */
const hasRevisionMarks = (editor) => {
  let found = false
  editor.state.doc.descendants((node) => {
    if (node.marks.some((m) => m.type.name === 'ins' || m.type.name === 'del')) found = true
  })
  return found
}

test('基线是新的：accept_changes 正常接受全部修订', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  const out = call(editor, 'accept_changes', { all: true })
  assert.equal(out.isError, undefined)
  assert.equal(out.mutated, true)
  assert.equal(hasRevisionMarks(editor), false, '接受后不再有 ins/del 标记')
  assert.ok(editor.state.doc.textContent.includes('NEW'), '接受插入：文字留下')
  editor.destroy()
})

test('文档被改过：accept_changes { all: true } 仍应放行（与位置无关，不该被守卫挡）', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  userEdit(editor) // 基线过期
  const out = call(editor, 'accept_changes', { all: true })
  assert.equal(out.isError, undefined, JSON.stringify(out.output))
  assert.equal(out.mutated, true)
  editor.destroy()
})

test('文档被改过：reject_changes { all: true } 同样放行', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  userEdit(editor)
  const out = call(editor, 'reject_changes', { all: true })
  assert.equal(out.isError, undefined, JSON.stringify(out.output))
  assert.equal(hasRevisionMarks(editor), false, '拒绝后不再有 ins/del 标记')
  assert.ok(!editor.state.doc.textContent.includes('NEW'), '拒绝插入：文字消失')
  editor.destroy()
})

test('文档被改过：按位置型选择器（ids）的 accept_changes 仍被守卫挡住并要求重读', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  userEdit(editor)
  const out = call(editor, 'accept_changes', { ids: ['r1'] })
  assert.equal(out.isError, true)
  assert.match(out.output, /edited since it was last read/)
  assert.match(out.output, /re-read/i)
  editor.destroy()
})

test('重读（markDocSeen）之后，ids 选择器恢复可用', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  userEdit(editor)
  tools.markDocSeen(editor)
  const out = call(editor, 'accept_changes', { ids: ['r1'] })
  assert.equal(out.isError, undefined, JSON.stringify(out.output))
  editor.destroy()
})

test('按块下标写入的工具：文档被改过时仍被守卫挡住', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  userEdit(editor)
  const out = call(editor, 'replace_blocks', {
    startBlockIndex: 0,
    endBlockIndex: 0,
    html: '<p>rewritten</p>',
  })
  assert.equal(out.isError, true)
  assert.match(out.output, /edited since it was last read/)
  editor.destroy()
})

test('只改镜像属性的文档事务（保存后的 blockId/docxIndex 重锚）：carryDocSeen 续上基线，不算用户编辑', () => {
  const editor = editorWithRevision()
  tools.markDocSeen(editor)
  // 模拟 syncAnchorMap：换 attrs 的文档事务，但内容与块序没变
  const before = editor.state.doc
  const tr = editor.state.tr.setNodeMarkup(0, undefined, {
    ...editor.state.doc.child(0).attrs,
    docxIndex: 7,
  })
  tr.setMeta('docMirror', true)
  editor.view.dispatch(tr)
  tools.carryDocSeen(editor, before)
  const out = call(editor, 'accept_changes', { ids: ['r1'] })
  assert.equal(out.isError, undefined, JSON.stringify(out.output))
  editor.destroy()
})

test('carryDocSeen 不吞掉真实的用户编辑：基线指向更早的文档时仍判过期', () => {
  const editor = editorWithRevision()
  const firstSeen = editor.state.doc
  tools.markDocSeen(editor)
  userEdit(editor) // 用户编辑：基线指向 firstSeen，不再是当前文档
  const before = editor.state.doc
  // 又一次页面内部重锚（比如保存），carryDocSeen 传入的是用户编辑后的那份
  const tr = editor.state.tr.setNodeMarkup(0, undefined, {
    ...editor.state.doc.child(0).attrs,
    docxIndex: 7,
  })
  tr.setMeta('docMirror', true)
  editor.view.dispatch(tr)
  tools.carryDocSeen(editor, before)
  assert.notEqual(editor.state.doc, firstSeen)
  const out = call(editor, 'accept_changes', { ids: ['r1'] })
  assert.equal(out.isError, true, '用户的编辑没有被镜像事务洗掉：位置型选择器仍要求重读')
  assert.match(out.output, /edited since it was last read/)
  editor.destroy()
})
