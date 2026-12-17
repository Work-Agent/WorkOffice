// 脚注分栏：栏数解析、栏宽、行盒拆分与分栏面积计算
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.note-columns-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  noteColumnsOf, noteColumnLayout, noteColumnWidth, noteLines,",
    "  noteAreaHeight, noteAreaIncrements, noteAreaPx, noteColumnsClass, noteColumnsStyle,",
    "  MAX_NOTE_COLUMNS,",
    "} from '../src/editor/note-columns'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.note-columns-${process.pid}.ts`, 'note-columns')
await rm(entry, { force: true })

test('栏数：兼容模式<15 恒为 1；否则 w15:footnoteColumns 优先，否则跟随节栏数', () => {
  const sec = { columns: 3, colSpace: 720, colSep: true, footnoteColumns: undefined }
  assert.equal(mod.noteColumnsOf(sec, 14), 1)
  assert.equal(mod.noteColumnsOf(sec, 15), 3)
  assert.equal(mod.noteColumnsOf({ ...sec, footnoteColumns: 2 }, 15), 2)
  assert.equal(mod.noteColumnsOf({ ...sec, footnoteColumns: 99 }, 15), mod.MAX_NOTE_COLUMNS)
  assert.equal(mod.noteColumnsOf({ ...sec, columns: 1, footnoteColumns: 4 }, 15), 4)
})

test('布局与宽度：Match section 继承节间距/分隔线；显式栏数使用默认间距', () => {
  const match = mod.noteColumnLayout(
    { columns: 2, colSpace: 480, colSep: true, footnoteColumns: undefined },
    15,
  )
  assert.deepEqual(match, { count: 2, gapPx: 32, rule: true })
  const own = mod.noteColumnLayout(
    { columns: 3, colSpace: 480, colSep: true, footnoteColumns: 2 },
    15,
  )
  assert.deepEqual(own, { count: 2, gapPx: 48 })
  assert.equal(mod.noteColumnLayout({ columns: 1, footnoteColumns: 1 }, 15), null)
  assert.equal(mod.noteColumnWidth(500, null), 500)
  assert.equal(mod.noteColumnWidth(500, { count: 2, gapPx: 48 }), 226)
})

test('行盒与分栏高度：短注可拆分行，分栏高度为最高栏；增量单调且样式输出', () => {
  assert.deepEqual(mod.noteLines(48, 16), [16, 16, 16])
  assert.deepEqual(mod.noteLines(36, 16), [20, 16])
  assert.deepEqual(mod.noteLines(10, 16), [10])
  // 4 条 2 行注分成 2 栏：每栏 4 行 = 64
  const lines = [
    [16, 16],
    [16, 16],
    [16, 16],
    [16, 16],
  ]
  assert.equal(mod.noteAreaHeight(lines, 1), 128)
  assert.equal(mod.noteAreaHeight(lines, 2), 64)
  const inc = mod.noteAreaIncrements(lines, 2)
  assert.equal(inc.length, 4)
  assert.ok(inc.every((n) => n >= 0))
  assert.equal(inc.reduce((a, b) => a + b, 0), 64)
  const items = lines.map((_, i) => ({ height: 32, lineHeightPx: 16 }))
  assert.equal(mod.noteAreaPx(items, null), 128)
  assert.equal(mod.noteAreaPx(items, { count: 2, gapPx: 48 }), 64)
  assert.equal(mod.noteColumnsClass({ count: 2, gapPx: 48, rule: true }), 'note-columns note-columns-rule')
  assert.deepEqual(mod.noteColumnsStyle(items, { count: 2, gapPx: 48 }), {
    columnCount: '2',
    columnGap: '48px',
    height: '65px',
  })
})
