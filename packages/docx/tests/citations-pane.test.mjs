// 引文侧栏：模块可加载、书目引用格式（作者/年份/标题回退）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.citations-pane-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { CitationsPane } from '../src/editor/components/CitationsPane'",
    "export { citationText, bibliographyLine } from '../src/editor/bibliography'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.citations-pane-${process.pid}.ts`, 'citations-pane')
await rm(entry, { force: true })

test('引文侧栏组件可加载（依赖解析/导出）', () => {
  assert.equal(typeof mod.CitationsPane, 'function')
})

test('引文格式：作者+年份，缺作者回退标题；参考文献行按 APA 拼接', () => {
  const source = { tag: 'Smith2024', author: 'Smith', year: '2024', title: 'Book' }
  assert.equal(mod.citationText(source), '(Smith, 2024)')
  assert.equal(
    mod.citationText({ tag: 'T1', title: 'Untitled' }),
    '(Untitled)',
  )
  assert.equal(
    mod.bibliographyLine({
      tag: 'Smith2024',
      author: 'Smith',
      year: '2024',
      title: 'Book',
      publisher: 'Press',
      url: 'https://example.test',
    }),
    'Smith. (2024). Book. Press. https://example.test',
  )
})
