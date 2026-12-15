// 表格属性修订（w:tblPrChange / w:tblGridChange）：采集 + 接受/拒绝把旧属性落回节点
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer, bundleEntry } from './editor-harness.mjs'

installDom()
const renderer = await loadRenderer()
const rev = await bundleEntry('src/editor/editor/revisions.ts', 'revisions-tbl-prop')

let editor
after(() => editor?.destroy())

const OLD_XML = '<w:tblPr><w:jc w:val="center"/><w:shd w:val="clear" w:fill="eeeeee"/></w:tblPr>'
const RECORD = { id: '1', author: '张三', date: '2026-01-01T00:00:00Z', oldXml: OLD_XML }

const make = (record = RECORD) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          attrs: {
            tblAlign: 'right',
            tblPrChange: JSON.stringify(record),
            docxIndex: 0,
          },
          content: [
            {
              type: 'docTableRow',
              content: [
                {
                  type: 'docTableCell',
                  content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'A' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
  })
  return editor
}

test('采集：无 resolved 的 tblPrChange 记成修订；已 accept 的跳过', () => {
  make()
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblPrChange')
  assert.equal(ranges.length, 1)
  assert.equal(ranges[0].author, '张三')
  assert.equal(ranges[0].date, '2026-01-01T00:00:00Z')

  make({ ...RECORD, resolved: 'accept' })
  assert.equal(
    rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblPrChange').length,
    0,
  )
})

test('拒绝：旧 tblPr 属性落回节点（居中 + 底纹），记录标 resolved=reject', () => {
  make()
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblPrChange')
  rev.applyRevisions(editor, ranges, 'reject')
  const table = editor.state.doc.child(0)
  assert.equal(table.attrs.tblAlign, 'center')
  assert.equal(table.attrs.tblFill, 'EEEEEE')
  const record = JSON.parse(String(table.attrs.tblPrChange))
  assert.equal(record.resolved, 'reject')
  assert.equal(record.oldXml, OLD_XML)
})

test('接受：属性保持当前值，记录标 resolved=accept（保存时引擎删元素）', () => {
  make()
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblPrChange')
  rev.applyRevisions(editor, ranges, 'accept')
  const table = editor.state.doc.child(0)
  assert.equal(table.attrs.tblAlign, 'right')
  assert.equal(JSON.parse(String(table.attrs.tblPrChange)).resolved, 'accept')
  // 已接受的不再采集
  assert.equal(
    rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblPrChange').length,
    0,
  )
})

test('tblGridChange：采集与 resolved 往返，不改表格属性', () => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          attrs: {
            tblAlign: 'right',
            tblGridChange: JSON.stringify({ author: '李四', oldXml: '<w:gridCol w:w="2400"/>' }),
            docxIndex: 0,
          },
          content: [
            {
              type: 'docTableRow',
              content: [
                {
                  type: 'docTableCell',
                  content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'A' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
  })
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tblGridChange')
  assert.equal(ranges.length, 1)
  assert.equal(ranges[0].author, '李四')
  rev.applyRevisions(editor, ranges, 'reject')
  const table = editor.state.doc.child(0)
  assert.equal(table.attrs.tblAlign, 'right')
  assert.equal(JSON.parse(String(table.attrs.tblGridChange)).resolved, 'reject')
})

const makeRowCell = (trXml, tcXml) => {
  editor?.destroy()
  editor = new renderer.Editor({
    extensions: renderer.editorExtensions,
    element: document.createElement('div'),
    content: {
      type: 'doc',
      content: [
        {
          type: 'docTable',
          attrs: { docxIndex: 0 },
          content: [
            {
              type: 'docTableRow',
              attrs: { trPrChange: JSON.stringify({ author: '王五', oldXml: trXml }) },
              content: [
                {
                  type: 'docTableCell',
                  attrs: { tcPrChange: JSON.stringify({ author: '赵六', oldXml: tcXml }) },
                  content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'A' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
  })
  return editor
}

test('行属性修订（trPrChange）：采集 + 拒绝落回行高/重复标题行/禁止跨页', () => {
  const trXml = '<w:trPr><w:tblHeader/><w:trHeight w:val="600" w:hRule="exact"/><w:cantSplit/></w:trPr>'
  makeRowCell(trXml, '')
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'trPrChange')
  assert.equal(ranges.length, 1)
  assert.equal(ranges[0].author, '王五')
  rev.applyRevisions(editor, ranges, 'reject')
  const row = editor.state.doc.child(0).child(0)
  assert.equal(row.attrs.repeatHeader, true)
  assert.equal(row.attrs.heightTwips, 600)
  assert.equal(row.attrs.heightRule, 'exact')
  assert.equal(row.attrs.cantSplit, true)
  assert.equal(JSON.parse(String(row.attrs.trPrChange)).resolved, 'reject')
})

test('单元格属性修订（tcPrChange）：采集 + 拒绝落回底纹/垂直对齐；接受只标 resolved', () => {
  const tcXml = '<w:tcPr><w:shd w:val="clear" w:fill="C00000"/><w:vAlign w:val="bottom"/></w:tcPr>'
  makeRowCell('<w:trPr/>', tcXml)
  const ranges = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tcPrChange')
  assert.equal(ranges.length, 1)
  assert.equal(ranges[0].author, '赵六')
  rev.applyRevisions(editor, ranges, 'reject')
  const cell = editor.state.doc.child(0).child(0).child(0)
  assert.equal(cell.attrs.fill, 'C00000')
  assert.equal(cell.attrs.vAlign, 'bottom')
  assert.equal(JSON.parse(String(cell.attrs.tcPrChange)).resolved, 'reject')

  makeRowCell('<w:trPr/>', tcXml)
  const again = rev.collectRevisions(editor.state.doc).filter((r) => r.kind === 'tcPrChange')
  rev.applyRevisions(editor, again, 'accept')
  const kept = editor.state.doc.child(0).child(0).child(0)
  assert.equal(kept.attrs.fill, null)
  assert.equal(JSON.parse(String(kept.attrs.tcPrChange)).resolved, 'accept')
})
