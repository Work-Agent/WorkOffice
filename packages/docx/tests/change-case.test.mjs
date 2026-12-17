// 更改大小写对话框：模式选项齐全、默认句首；大小写转换结果
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.change-case-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export { CHANGE_CASE_MODES } from '../src/editor/components/ChangeCaseDialog'",
    "export { transformCase } from '../src/editor/editor/case-transform'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.change-case-${process.pid}.ts`, 'change-case')
await rm(entry, { force: true })

test('更改大小写对话框：列出全部模式（含全/半角），首项为句首字母大写', () => {
  assert.deepEqual(
    mod.CHANGE_CASE_MODES.map(([mode, label]) => [mode, label]),
    [
      ['sentence', 'ribbonCaseSentence'],
      ['lower', 'ribbonCaseLower'],
      ['upper', 'ribbonCaseUpper'],
      ['title', 'ribbonCaseTitle'],
      ['toggle', 'ribbonCaseToggle'],
      ['halfWidth', 'ribbonCaseHalfWidth'],
      ['fullWidth', 'ribbonCaseFullWidth'],
    ],
  )
})

test('更改大小写：transformCase 覆盖常见模式', () => {
  assert.equal(mod.transformCase('hello WORLD', 'upper'), 'HELLO WORLD')
  assert.equal(mod.transformCase('HELLO world', 'lower'), 'hello world')
  assert.equal(mod.transformCase('hello world', 'title'), 'Hello World')
  assert.equal(mod.transformCase('hello. world', 'sentence'), 'Hello. World')
  assert.equal(mod.transformCase('AbC', 'toggle'), 'aBc')
  assert.equal(mod.transformCase('abc', 'fullWidth'), 'ａｂｃ')
  assert.equal(mod.transformCase('ａｂｃ', 'halfWidth'), 'abc')
})
