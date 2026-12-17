// 表格公式：求值 / 数字格式 / 域写回 / 单元格编辑后自动重算 / 拒绝场景
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.table-formula-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { Editor } from '@tiptap/core'",
    "export { TextSelection } from '@tiptap/pm/state'",
    "export {",
    "  NO_TABLE, NO_CELL, FORMULA_FUNCTIONS, FORMULA_NUMBER_FORMATS,",
    "  parseFormulaInstr, formulaInstr, formulaResult, evaluateFormula,",
    "  formatFormulaResult, insertTableFormula, refreshTableFormulas,",
    "  formulaFieldAt, suggestedFormula, formulaPlace, isFormulaInstr,",
    "} from '../src/editor/editor/table-formula'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.table-formula-${process.pid}.ts`, 'table-formula')
await rm(entry, { force: true })

function cell(text) {
  return {
    type: 'docTableCell',
    content: [
      {
        type: 'docParagraph',
        attrs: { docxIndex: null, styleId: null, aiChanged: false },
        content: text ? [{ type: 'text', text }] : [],
      },
    ],
  }
}
function row(cells) {
  return { type: 'docTableRow', content: cells.map(cell) }
}

test('公式求值与数字格式：SUM(ABOVE) / 单元格区域 / 书签上下文', () => {
  const grid = {
    rows: 4,
    cols: 2,
    text(r, c) {
      const table = [
        ['Item', 'Value'],
        ['A', '10'],
        ['B', '20'],
        ['Total', ''],
      ]
      return table[r]?.[c] ?? null
    },
  }
  assert.equal(mod.formulaResult('=SUM(ABOVE)', grid, { row: 3, col: 1 }), '30')
  assert.equal(mod.formulaResult('=SUM(A2:B3)', grid, { row: 3, col: 1 }), '30')
  assert.equal(mod.formulaResult('=SUM(ABOVE) \\# "0.00"', grid, { row: 3, col: 1 }), '30.00')
  assert.equal(mod.formulaResult('=(2+3)*4', mod.NO_TABLE, mod.NO_CELL), '20')
  assert.equal(mod.formulaResult('=MAX(1,5,3)', mod.NO_TABLE, mod.NO_CELL), '5')
  assert.equal(
    mod.formulaResult('=2*Rate', mod.NO_TABLE, mod.NO_CELL, {
      bookmark: (name) => (name.toUpperCase() === 'RATE' ? '1.5' : null),
      table: () => null,
    }),
    '3',
  )
  assert.equal(mod.evaluateFormula('=NOPE(1)', mod.NO_TABLE, mod.NO_CELL), null)
  assert.deepEqual(mod.parseFormulaInstr('=SUM(ABOVE) \\# "0.00"'), {
    expr: 'SUM(ABOVE)',
    format: '0.00',
  })
  assert.equal(mod.formulaInstr('SUM(ABOVE)', '0.00'), '=SUM(ABOVE) \\# "0.00"')
  assert.equal(mod.isFormulaInstr('=SUM(ABOVE)'), true)
  assert.equal(mod.formatFormulaResult(1234.5, '#,##0.00'), '1,234.50')
  assert.ok(mod.FORMULA_FUNCTIONS.includes('SUM'))
  assert.ok(mod.FORMULA_NUMBER_FORMATS.includes('0.00'))
})

function tableEditor() {
  const editor = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          attrs: { blockId: 'tbl-formula' },
          content: [
            row(['Item', 'Value']),
            row(['A', '10']),
            row(['B', '20']),
            row(['Total', '']),
          ],
        },
      ],
    },
  })
  const positions = {}
  editor.state.doc.descendants((node, pos) => {
    if (node.isText) positions[node.text] = pos
    if (node.type.name === 'docParagraph' && node.content.size === 0 && node.textContent === '') {
      positions.empty = pos + 1
    }
  })
  return { editor, positions }
}

test('插入表格公式：在单元格写入 =SUM(ABOVE) 域并显示结果', () => {
  const { editor, positions } = tableEditor()
  try {
    editor.commands.setTextSelection(positions.empty)
    assert.equal(mod.formulaPlace(editor.state), true)
    assert.equal(mod.insertTableFormula(editor, '=SUM(ABOVE)'), null)
    const field = mod.formulaFieldAt(editor.state)
    assert.ok(field)
    assert.equal(field.instr, '=SUM(ABOVE)')
    const text = editor.state.doc.textBetween(field.from, field.to, '')
    assert.equal(text, '30')
    // 再插入会替换同一个公式域而不是并排加第二个
    editor.commands.setTextSelection(field.from)
    assert.equal(mod.insertTableFormula(editor, '=SUM(ABOVE) \\# "0.00"'), null)
    const updated = mod.formulaFieldAt(editor.state)
    assert.equal(updated.instr, '=SUM(ABOVE) \\# "0.00"')
    assert.equal(editor.state.doc.textBetween(updated.from, updated.to, ''), '30.00')
  } finally {
    editor.destroy()
  }
})

test('表格内编辑触发公式自动重算', () => {
  const { editor, positions } = tableEditor()
  try {
    editor.commands.setTextSelection(positions.empty)
    assert.equal(mod.insertTableFormula(editor, '=SUM(ABOVE)'), null)
    const field = mod.formulaFieldAt(editor.state)
    assert.equal(editor.state.doc.textBetween(field.from, field.to, ''), '30')
    // 把 A 行的 10 改成 15：TableFormulaExtension appendTransaction 自动重算
    const at = positions['10']
    editor.view.dispatch(editor.state.tr.insertText('15', at, at + 2))
    const updated = mod.formulaFieldAt(editor.state)
    assert.ok(updated)
    assert.equal(editor.state.doc.textBetween(updated.from, updated.to, ''), '35')
  } finally {
    editor.destroy()
  }
})

test('正文公式与拒绝场景：=A1 在表格外、未知函数、正文公式可插入', () => {
  const editor = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          attrs: { docxIndex: null, styleId: null, aiChanged: false },
          content: [{ type: 'text', text: 'Body ' }],
        },
      ],
    },
  })
  try {
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    assert.equal(mod.formulaPlace(editor.state), true)
    assert.equal(mod.suggestedFormula(editor.state), '=')
    assert.equal(mod.insertTableFormula(editor, '=A1'), 'outsideTable')
    assert.equal(mod.insertTableFormula(editor, '=(2+3)*4'), null)
    const field = mod.formulaFieldAt(editor.state)
    assert.ok(field)
    assert.equal(editor.state.doc.textBetween(field.from, field.to, ''), '20')
    assert.match(editor.state.doc.textContent, /Body 20/)
  } finally {
    editor.destroy()
  }
  const { editor: inTable, positions } = tableEditor()
  try {
    inTable.commands.setTextSelection(positions.empty)
    assert.equal(mod.insertTableFormula(inTable, '=NOPE(1)'), 'unsupported')
  } finally {
    inTable.destroy()
  }
})
