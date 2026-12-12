// 邮件合并引擎侧回归：CSV 数据源解析 + 合并域替换 + 记录遍历。
//
// 只用插件内代码（不碰宿主）：CSV → MergeDataSource → 编辑器里的 instrField 标记
// → substituteMergeFields / mergeAllRecords。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const csv = await bundleEntry('src/editor/mail-merge/csv-source.ts', 'csv-source')
const template = await bundleEntry('src/editor/mail-merge/template.ts', 'merge-template')
const layout = await bundleEntry('src/editor/mail-merge/layout.ts', 'merge-layout')
const { Editor } = renderer

const { csvToDataSource, detectCsvDelimiter, parseCsv, uniqueFieldNames } = csv
const { documentText, mergeAllRecords, mergeFieldNames, substituteMergeFields } = template

test('CSV：逗号 / 分号 / 制表符自动识别', () => {
  assert.equal(detectCsvDelimiter('a,b,c\n1,2,3'), ',')
  assert.equal(detectCsvDelimiter('a;b;c\n1;2;3'), ';')
  assert.equal(detectCsvDelimiter('a\tb\tc\n1\t2\t3'), '\t')
  assert.deepEqual(parseCsv('a;b\n1;2'), [
    ['a', 'b'],
    ['1', '2'],
  ])
})

test('CSV：引号包裹的逗号/换行/转义引号', () => {
  const rows = parseCsv('name,note\n"Ada, A.","line1\nline2"\n"say ""hi""",x')
  assert.deepEqual(rows, [
    ['name', 'note'],
    ['Ada, A.', 'line1\nline2'],
    ['say "hi"', 'x'],
  ])
})

test('CSV：BOM、空行、空表头、重名表头', () => {
  const result = csvToDataSource('\uFEFFa,,a\n1,2,3\n\n4,5,6\n')
  assert.equal(result.ok, true)
  assert.deepEqual(result.source.fields, ['a', '列2', 'a_2'])
  assert.deepEqual(result.source.records, [
    { a: '1', 列2: '2', a_2: '3' },
    { a: '4', 列2: '5', a_2: '6' },
  ])
  assert.equal(result.source.path, '')
  assert.equal(result.source.name, '粘贴的数据')
})

test('CSV：只有表头 / 空文本报错', () => {
  assert.deepEqual(csvToDataSource('a,b\n'), { ok: false, error: 'no-records' })
  assert.deepEqual(csvToDataSource('   '), { ok: false, error: 'empty' })
})

test('表头去重（空名补 列N，重名加 _2）', () => {
  assert.deepEqual(uniqueFieldNames(['x', '', 'x', 'x']), ['x', '列2', 'x_2', 'x_3'])
})

// ─── 合并域替换（在真实编辑器里建 instrField 标记）───────────────────────
const mark = (instr) => ({
  type: 'instrField',
  attrs: { instr, dirty: false },
})
const fieldText = (text, instr) => ({ type: 'text', text, marks: [mark(instr)] })

const makeEditor = (paragraphContent) => {
  const editor = new Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: { type: 'doc', content: [{ type: 'docParagraph', content: paragraphContent }] },
  })
  return editor
}

let editor
after(() => editor?.destroy())

test('MERGEFIELD 取列值，\\* Upper 开关生效', () => {
  editor = makeEditor([
    { type: 'text', text: 'Dear ' },
    fieldText('«Name»', 'MERGEFIELD "Name" \\* Upper'),
  ])
  const out = substituteMergeFields(editor.getJSON(), { Name: 'ada' })
  assert.equal(documentText(out), 'Dear ADA')
})

test('IF 域按条件选分支', () => {
  editor.destroy()
  editor = makeEditor([
    fieldText('«x»', 'IF «Amount» > 100 "big" "small"'),
  ])
  assert.equal(documentText(substituteMergeFields(editor.getJSON(), { Amount: '250' })), 'big')
  assert.equal(documentText(substituteMergeFields(editor.getJSON(), { Amount: '5' })), 'small')
})

test('非合并域（DATE）保持原样', () => {
  editor.destroy()
  editor = makeEditor([fieldText('2026-01-01', 'DATE \\@ "yyyy"')])
  assert.equal(documentText(substituteMergeFields(editor.getJSON(), { Name: 'x' })), '2026-01-01')
})

test('mergeFieldNames 收集模板里的列名（去重、保序）', () => {
  editor.destroy()
  editor = makeEditor([
    fieldText('a', 'MERGEFIELD "Name"'),
    fieldText('b', 'MERGEFIELD "City"'),
    fieldText('c', 'MERGEFIELD "Name"'),
  ])
  assert.deepEqual(mergeFieldNames(editor.getJSON()), ['Name', 'City'])
})

test('mergeAllRecords 把每条记录各排一遍', () => {
  editor.destroy()
  editor = makeEditor([fieldText('«Name»', 'MERGEFIELD "Name"')])
  const out = mergeAllRecords(editor.getJSON(), [{ Name: 'Ada' }, { Name: 'Bob' }])
  const text = documentText(out)
  assert.ok(text.includes('Ada'), text)
  assert.ok(text.includes('Bob'), text)
})

test('标签纸版面：Avery 5160 的网格与纸张尺寸', () => {
  const { AVERY_5160, labelCellSize, twipsOfInches } = layout
  assert.equal(twipsOfInches(8.5), 12240)
  const size = labelCellSize(AVERY_5160)
  assert.ok(size.width > 0 && size.height > 0, JSON.stringify(size))
  assert.equal(AVERY_5160.grid.columns, 3)
  assert.equal(AVERY_5160.grid.rows, 10)
  assert.equal(AVERY_5160.pageWidth, twipsOfInches(8.5))
})
