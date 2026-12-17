// 公式换行：断点候选、行规划、MathML 分行构造与规则解析
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, `tests/.math-wrap-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export {",
    "  mathWrapRulesOf, breakCandidates, planWrapLines, buildWrapLines,",
    "  WRAP_LINE_CLASS, WRAP_REST_CLASS, wrapDisplayEquation, setMathWrapRules,",
    "} from '../src/editor/editor/math-wrap'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.math-wrap-${process.pid}.ts`, 'math-wrap')
await rm(entry, { force: true })

const el = (name, text) => {
  const node = document.createElementNS('http://www.w3.org/1998/Math/MathML', name)
  if (text) node.textContent = text
  return node
}

test('规则解析：默认值来自引擎 MathPr，wrapRight/缩进换算为 px', () => {
  const r = mod.mathWrapRulesOf(undefined)
  assert.equal(r.wrapRight, false)
  assert.equal(r.wrapIndentPx, 96)
  const custom = mod.mathWrapRulesOf({ brkBin: 'before', brkBinSub: '--', wrapRight: true, wrapIndentTwips: 360 })
  assert.equal(custom.brkBin, 'before')
  assert.equal(custom.wrapRight, true)
  assert.equal(custom.wrapIndentPx, 24)
})

test('断点候选与分行规划：仅在顶层运算符处断，运算符归属 follow brkBin', () => {
  const children = [el('mi', 'a'), el('mo', '+'), el('mi', 'b'), el('mo', '='), el('mi', 'c')]
  assert.deepEqual(mod.breakCandidates(children), [1, 3])
  // 括号内不断
  const bracketed = [el('mo', '('), el('mi', 'a'), el('mo', '+'), el('mi', 'b'), el('mo', ')')]
  assert.deepEqual(mod.breakCandidates(bracketed), [])
  const span = (from, to) => (to - from + 1) * 5
  const lines = mod.planWrapLines(5, [1, 3], span, 6, 6, 'before')
  // before：运算符开始下一行；a 后断在 + 前
  assert.deepEqual(lines, [
    { from: 0, to: 0 },
    { from: 1, to: 2 },
    { from: 3, to: 4 },
  ])
  const after = mod.planWrapLines(5, [1, 3], span, 6, 6, 'after')
  assert.deepEqual(after, [
    { from: 0, to: 1 },
    { from: 2, to: 3 },
    { from: 4, to: 4 },
  ])
})

test('构造分行与 DOM 换行：math 克隆逐行，后续行带 rest 类与缩进', () => {
  const math = document.createElementNS('http://www.w3.org/1998/Math/MathML', 'math')
  math.setAttribute('display', 'block')
  const row = el('mrow')
  const children = [el('mi', 'a'), el('mo', '+'), el('mi', 'b')]
  children.forEach((c) => row.appendChild(c))
  math.appendChild(row)
  const rules = mod.mathWrapRulesOf(undefined)
  const out = mod.buildWrapLines(
    math,
    children,
    [
      { from: 0, to: 0 },
      { from: 1, to: 2 },
    ],
    rules,
    true,
  )
  assert.equal(out.length, 2)
  assert.ok(out[0].classList.contains(mod.WRAP_LINE_CLASS))
  assert.equal(out[0].classList.contains(mod.WRAP_REST_CLASS), false)
  assert.ok(out[1].classList.contains(mod.WRAP_REST_CLASS))
  assert.equal(out[1].firstElementChild.children.length, 2)
  assert.match(out[1].getAttribute('style') ?? '', /margin-left:\d+(\.\d+)?px/)
  assert.equal(out[1].firstElementChild.firstElementChild.getAttribute('form'), 'infix')
})

test('wrapDisplayEquation：隐藏/非正文块/无 MathML 时返回 false', () => {
  const block = document.createElement('div')
  block.setAttribute('data-math-para', 'own')
  assert.equal(mod.wrapDisplayEquation(block), false)
  const host = document.createElement('span')
  host.className = 'doc-formula-math'
  block.appendChild(host)
  assert.equal(mod.wrapDisplayEquation(block), false)
})
