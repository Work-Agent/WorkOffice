// 校对语言（审阅 ▸ 语言）：w:lang / w:noProof 的模型 + 往返
//
// 这条链条跨三层，任何一环缺了都只是「对话框能开、选了没效果」：
//   1. schema：docTextStyle 要声明 lang / noProof 两个属性（否则 PM 直接丢）；
//   2. 读：engine Run.lang/noProof → mark attrs（blocksToPmDoc / runsToInline）；
//   3. 写：mark attrs → Run.lang/noProof（pmDocToSavePlan），再交给引擎落 w:lang/w:noProof。
// 第 3 步有个坑：runMarks 只在「有格式」时才产生 docTextStyle mark，只有语言/noProof 的 run
// 必须也算有格式，否则保存时语言静默消失——这里用回归钉住。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()

const renderer = await loadRenderer()
const { Editor } = renderer
const proof = await bundleEntry('src/editor/editor/proofing-language.ts', 'proofing-language')
const detect = await bundleEntry('src/editor/editor/language-detect.ts', 'language-detect')
const convert = await bundleEntry('src/editor/editor/convert.ts', 'proofing-convert')

const docWith = (text) => ({
  type: 'doc',
  content: [{ type: 'docParagraph', content: [{ type: 'text', text }] }],
})
const newEditor = () =>
  new Editor({ extensions: renderer.editorExtensions, content: docWith('hello world') })

test('语言标签落到 w:lang 的哪个槽：CJK → eastAsia，阿语/希语 → bidi，其余 → val', () => {
  assert.equal(proof.languageSlot('zh-CN'), 'eastAsia')
  assert.equal(proof.languageSlot('ja-JP'), 'eastAsia')
  assert.equal(proof.languageSlot('ko-KR'), 'eastAsia')
  assert.equal(proof.languageSlot('ar-SA'), 'bidi')
  assert.equal(proof.languageSlot('he-IL'), 'bidi')
  assert.equal(proof.languageSlot('fr-FR'), 'val')
  assert.equal(proof.languageSlot('en-GB'), 'val')
})

test('parseLangAttr：JSON 对象才算，坏值/空值一律 null', () => {
  assert.deepEqual(proof.parseLangAttr('{"val":"fr-FR"}'), { val: 'fr-FR' })
  assert.equal(proof.parseLangAttr('fr-FR'), null)
  assert.equal(proof.parseLangAttr(''), null)
  assert.equal(proof.parseLangAttr(null), null)
})

test('setProofingLanguage：选中文字设为法语的校对语言，读回来一致', () => {
  const editor = newEditor()
  editor.commands.setTextSelection({ from: 1, to: 6 })
  assert.equal(proof.setProofingLanguage(editor, 'fr-FR'), true)
  assert.equal(proof.proofingLanguageOf(editor), 'fr-FR')
  assert.equal(proof.noProofOf(editor), false)
  const mark = editor.state.doc
    .nodeAt(1)
    .marks.find((m) => m.type.name === 'docTextStyle')
  assert.equal(mark.attrs.lang, '{"val":"fr-FR"}')
  editor.destroy()
})

test('schema 声明了 lang/noProof：编辑器自己的 JSON 往返不丢', () => {
  const editor = newEditor()
  editor.commands.setTextSelection({ from: 1, to: 6 })
  proof.setProofingLanguage(editor, 'zh-CN', true)
  const json = editor.getJSON()
  editor.destroy()
  const reopened = new Editor({ extensions: renderer.editorExtensions, content: json })
  reopened.commands.setTextSelection({ from: 1, to: 6 })
  assert.equal(proof.proofingLanguageOf(reopened), 'zh-CN')
  assert.equal(proof.noProofOf(reopened), true)
  reopened.destroy()
})

test('中文走 eastAsia 槽；noProof 可以再显式关掉', () => {
  const editor = newEditor()
  editor.commands.setTextSelection({ from: 1, to: 6 })
  proof.setProofingLanguage(editor, 'ja-JP', true)
  const mark = editor.state.doc.nodeAt(1).marks.find((m) => m.type.name === 'docTextStyle')
  assert.equal(mark.attrs.lang, '{"eastAsia":"ja-JP"}')
  proof.setProofingLanguage(editor, 'ja-JP', false)
  assert.equal(proof.noProofOf(editor), false)
  editor.destroy()
})

test('读：engine Run 的 lang/noProof 进 mark（只有语言的 run 也有 docTextStyle）', () => {
  const blocks = [
    {
      id: 'b1',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: null,
      runs: [{ text: 'bonjour', lang: { val: 'fr-FR' }, noProof: true }],
    },
  ]
  const doc = convert.blocksToPmDoc(blocks, [])
  const mark = doc.content[0].content[0].marks.find((m) => m.type === 'docTextStyle')
  assert.ok(mark, '只有语言/noProof 的 run 也必须带 docTextStyle')
  assert.equal(mark.attrs.lang, '{"val":"fr-FR"}')
  assert.equal(mark.attrs.noProof, true)
})

test('写：mark 的 lang/noProof 回到 Run（不丢，也不多写别的）', () => {
  const blocks = [
    {
      id: 'b1',
      type: 'paragraph',
      docxIndex: 0,
      originalXml: null,
      runs: [{ text: 'bonjour', lang: { eastAsia: 'zh-CN' }, noProof: true }],
    },
  ]
  const doc = convert.blocksToPmDoc(blocks, [])
  const plan = convert.pmDocToSavePlan(doc, blocks)
  const runs = plan.saveBlocks?.[0]?.block?.runs
  assert.deepEqual(runs, [{ text: 'bonjour', lang: { eastAsia: 'zh-CN' }, noProof: true }])
})

test('自动检测语言是偏好开关，默认关；关掉后不写任何东西', () => {
  assert.equal(detect.detectLanguageEnabled(), false)
  detect.setDetectLanguageEnabled(true)
  assert.equal(detect.detectLanguageEnabled(), true)
  detect.setDetectLanguageEnabled(false)
  assert.equal(detect.detectLanguageEnabled(), false)
})

test('自动检测：英文句子认出 en-US，中文句子认出中文槽', () => {
  const english = detect.detectLanguages(
    'the and of to in is that it was for with as his on be at by this had not are but from or have an they which you were',
  )
  assert.equal(english.val, 'en-US')
  const chinese = detect.detectLanguages('这是一个用来测试语言检测的中文句子，里面有足够多的常用汉字。')
  assert.ok(chinese.eastAsia?.startsWith('zh'), JSON.stringify(chinese))
})
