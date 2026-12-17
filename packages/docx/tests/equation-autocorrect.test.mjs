// 公式自动更正：函数名直立化、数学符号词条替换、文本组不触发、开关生效
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.equation-autocorrect-${process.pid}.ts`)
await writeFile(
  entry,
  ["export { equationAutoCorrect } from '../src/editor/components/equation-autocorrect'", ''].join('\n'),
)
const mod = await bundleEntry(`tests/.equation-autocorrect-${process.pid}.ts`, 'equation-autocorrect')
await rm(entry, { force: true })

afterEach(() => localStorage.clear())

test('公式函数名：已知 LaTeX 函数加反斜杠，其他已识别函数用 operatorname', () => {
  assert.equal(mod.equationAutoCorrect('sin', 'sin '), '\\sin ')
  assert.equal(mod.equationAutoCorrect('cos', 'cos('), '\\cos(')
  assert.equal(mod.equationAutoCorrect('Pr', 'Pr '), '\\operatorname{Pr} ')
  assert.equal(mod.equationAutoCorrect('x', 'x '), 'x ')
  // 非空格/括号不触发
  assert.equal(mod.equationAutoCorrect('sin', 'sina'), 'sina')
})

test('数学符号词条：空格后替换；\\text{…} 内不触发', () => {
  assert.equal(mod.equationAutoCorrect('\\alpha', '\\alpha '), '\\alpha ')
  assert.equal(mod.equationAutoCorrect('+-', '+- '), '± ')
  assert.equal(mod.equationAutoCorrect('->', '-> '), '→ ')
  assert.equal(mod.equationAutoCorrect('\\text{sin', '\\text{sin '), '\\text{sin ')
})

test('开关：enabled=false 全部关闭；mathInside=false 保留函数直立但停用词条替换', () => {
  localStorage.setItem('aidocs.autocorrect.equation', JSON.stringify({ enabled: false }))
  assert.equal(mod.equationAutoCorrect('sin', 'sin '), 'sin ')
  localStorage.setItem('aidocs.autocorrect.equation', JSON.stringify({ mathInside: false }))
  assert.equal(mod.equationAutoCorrect('sin', 'sin '), '\\sin ')
  assert.equal(mod.equationAutoCorrect('\\alpha', '\\alpha '), '\\alpha ')
})
