// 项目符号和编号：统一对话框的数据层（列表样式枚举、库卡片自定义、列表样式增删改与列表应用）
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.bullets-numbering-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { editorExtensions } from '../src/editor/editor/extensions'",
    "export { Editor } from '@tiptap/core'",
    "export { TextSelection } from '@tiptap/pm/state'",
    "export {",
    "  NO_LIST_STYLE_ID, BUILTIN_LIST_STYLES, listStyleEntries, listStylePreview,",
    "  newListStyleId, nineListLevels,",
    "} from '../src/editor/list-styles'",
    "export {",
    "  listLibrary, resetLibraryCard, customizeLibraryCard, libraryCardCustomized,",
    "  bulletPresetLevels, recentListPresets,",
    "} from '../src/editor/list-presets'",
    "export {",
    "  addListStyle, listStyleNum, modifyListStyle, deleteListStyle,",
    "  listStylesInUse, listNumberingState,",
    "} from '../src/editor/numbering-actions'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.bullets-numbering-${process.pid}.ts`, 'bullets-numbering')
await rm(entry, { force: true })

afterEach(() => localStorage.clear())

test('列表样式枚举：内置顺序、无列表、文档自定义与删除/改名覆盖', () => {
  const entries = mod.listStyleEntries()
  assert.equal(entries[0].styleId, mod.NO_LIST_STYLE_ID)
  assert.ok(entries[0].labelKey)
  assert.ok(entries.some((s) => s.label === '1 / 1.1 / 1.1.1'))
  const docStyle = {
    styleId: 'MyLegal',
    name: 'My Legal',
    numId: '9',
    levels: { 0: { numFmt: 'decimal', lvlText: '%1.', indentLeft: 720, hanging: 360 } },
  }
  assert.equal(mod.listStyleEntries([docStyle], [], ['MyLegal']).some((s) => s.styleId === 'MyLegal'), false)
  const edited = mod.listStyleEntries(
    [docStyle],
    [],
    [],
    { levels: new Map(), names: new Map([['MyLegal', 'Renamed Legal']]), defined: new Map() },
  )
  const custom = edited.find((s) => s.styleId === 'MyLegal')
  assert.equal(custom?.name, 'Renamed Legal')
  assert.equal(custom?.custom, true)
  // 内置列表样式加自定义样式
  const added = mod.listStyleEntries(
    [],
    [{ styleId: 'NewStyle', name: 'New Style', levels: mod.nineListLevels([]), numId: '1' }],
    [],
  )
  assert.ok(added.some((s) => s.styleId === 'NewStyle' && s.custom))
  assert.equal(mod.newListStyleId('New Style!!', (id) => id === 'NewStyle'), 'NewStyle1')
  assert.equal(mod.nineListLevels([{ numFmt: 'bullet', lvlText: '•' }]).length, 9)
  assert.ok(mod.listStylePreview(entries[1].levels).length > 0)
})

test('列表库自定义与重置：localStorage 覆盖按卡片位置保存', () => {
  const before = mod.listLibrary('bullets')[0]
  assert.equal(mod.libraryCardCustomized('bullets', 0), false)
  const custom = mod.bulletPresetLevels('→')
  mod.customizeLibraryCard('bullets', 0, custom)
  assert.equal(mod.libraryCardCustomized('bullets', 0), true)
  assert.deepEqual(mod.listLibrary('bullets')[0], custom)
  mod.resetLibraryCard('bullets', 0)
  assert.equal(mod.libraryCardCustomized('bullets', 0), false)
  assert.deepEqual(mod.listLibrary('bullets')[0], before)
})

function makeAssistant() {
  const editor = new mod.Editor({
    element: document.createElement('div'),
    extensions: mod.editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          attrs: { blockId: 'p1', docxIndex: null, styleId: null, aiChanged: false },
          content: [{ type: 'text', text: 'One' }],
        },
        {
          type: 'docParagraph',
          attrs: { blockId: 'p2', docxIndex: null, styleId: null, aiChanged: false },
          content: [{ type: 'text', text: 'Two' }],
        },
      ],
    },
  })
  let pending = {
    newDefs: [],
    restartNums: [],
    levelEdits: [],
    picBullets: [],
    styleNums: [],
    styleDefs: [],
    removedStyles: [],
  }
  const ctx = {
    editor,
    doc: {
      parsed: {
        numbering: new Map(),
        styles: new Map(),
        listStyles: [],
      },
    },
    get pendingNumbering() {
      return pending
    },
    set pendingNumbering(value) {
      pending = value
    },
    setPendingNumbering: (update) => {
      pending = update(pending)
    },
    numIdFloorRef: { current: 0 },
    setStatus: () => {},
  }
  return { editor, ctx, pending: () => pending }
}

test('列表样式：新增/重名拒绝/应用到选区/在用的样式/删除还原段落', () => {
  const { editor, ctx } = makeAssistant()
  try {
    const entries = mod.listStyleEntries([], [], [])
    const styleId = mod.addListStyle(
      ctx,
      'My Numbers',
      [{ numFmt: 'decimal', lvlText: '%1.', indentLeft: 720, hanging: 360 }],
      entries,
    )
    assert.equal(styleId, 'MyNumbers')
    assert.equal(ctx.pendingNumbering.styleDefs.length, 1)
    const shown = mod.listStyleEntries(
      [],
      ctx.pendingNumbering.styleDefs,
      ctx.pendingNumbering.removedStyles,
    )
    assert.equal(
      mod.addListStyle(ctx, 'my numbers', [{ numFmt: 'decimal', lvlText: '%1.' }], shown),
      null,
    )

    const style = shown.find((s) => s.styleId === 'MyNumbers')
    editor.commands.setTextSelection({ from: 1, to: 4 })
    const list = mod.listStyleNum(ctx, style)
    assert.ok(list)
    assert.equal(list.kind, 'ordered')
    editor.chain().setNode('docListItem', { ...list, ilvl: 0 }).run()
    assert.equal(editor.isActive('docListItem'), true)
    assert.deepEqual([...mod.listStylesInUse(editor, new Map()).used], ['MyNumbers'])
    assert.equal(mod.listNumberingState(editor)?.mode, 'restart')

    // 未保存的样式改名/改级别
    assert.equal(
      mod.modifyListStyle(ctx, { ...style, custom: true, inDocument: false }, 'My Numbers 2', [
        { numFmt: 'decimal', lvlText: '%1)', indentLeft: 720, hanging: 360 },
      ]),
      true,
    )
    assert.equal(ctx.pendingNumbering.styleDefs[0].name, 'My Numbers 2')

    // 删除自定义列表样式：列表项回到普通段落，样式从待写列表移除
    mod.deleteListStyle(ctx, { ...style, custom: true })
    assert.equal(editor.state.doc.firstChild.type.name, 'docParagraph')
    assert.equal(ctx.pendingNumbering.styleDefs.length, 0)
    // 只存在于待写态的样式直接从 styleDefs/styleNums 移除；文档内样式才记 removedStyles
    assert.equal(ctx.pendingNumbering.removedStyles.length, 0)
  } finally {
    editor.destroy()
  }
})

test('内置列表样式不可删除；继续编号状态随列表项判断', () => {
  const { editor, ctx } = makeAssistant()
  try {
    const builtIn = mod.listStyleEntries([], [], [])[1]
    mod.deleteListStyle(ctx, builtIn)
    assert.equal(ctx.pendingNumbering.removedStyles.length, 0)
    editor.commands.setTextSelection({ from: 1, to: 4 })
    editor.chain().setNode('docListItem', { kind: 'ordered', numId: '42', ilvl: 0 }).run()
    const state = mod.listNumberingState(editor)
    assert.ok(state)
    assert.equal(state.mode, 'restart')
  } finally {
    editor.destroy()
  }
})
