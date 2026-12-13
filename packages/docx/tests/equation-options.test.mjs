// 公式选项（插入 › 公式 › 公式选项）
//
// 文档级设置住在 settings.xml 的 m:mathPr，引擎 pin 已经会读（readMathPr），
// 写回走 SaveOptions.mathPr（引擎 patch.ts 内部调 saveMathPr，只写变了的子元素）。
// 渲染侧只有两处：mathDefaultsCss()（显示式公式的对齐/边距/字体）
// 与 ommlFollowsLimitDefaults()（n 元算子是否跟随文档默认摆上下限）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDom, bundleEntry } from './editor-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
installDom()

const entry = join(root, `tests/.eq-options-entry-${process.pid}.ts`)
await writeFile(
  entry,
  [
    "export * from '../src/editor/editor/math-defaults'",
    "export { DEFAULT_MATH_PR, DEFAULT_MATH_BREAKS, readMathPr } from '@genoffice/docx-engine'",
    '',
  ].join('\n'),
)
const mod = await bundleEntry(`tests/.eq-options-entry-${process.pid}.ts`, 'eq-options')
await rm(entry, { force: true })

const { mathDefaultsCss, mathJcVars, ommlFollowsLimitDefaults, WORD_MATH_FONT, DEFAULT_MATH_PR, readMathPr } =
  mod

const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:defaultTabStop w:val="420"/></w:settings>`

const MATH_PR =
  '<m:mathPr><m:brkBin m:val="after"/><m:smallFrac/><m:defJc m:val="left"/><m:lMargin m:val="240"/></m:mathPr>'

test('默认值：无 m:mathPr 时引擎给 Word 的默认（内容居中、边距 0）', () => {
  assert.equal(readMathPr(SETTINGS), undefined)
  assert.deepEqual(DEFAULT_MATH_PR, {
    dispDef: true,
    defJc: 'centerGroup',
    lMarginTwips: 0,
    rMarginTwips: 0,
    intLim: 'subSup',
    naryLim: 'undOvr',
  })
})

test('CSS：默认把显示式公式居中，并把左右边距写成 0pt', () => {
  const css = mathDefaultsCss(DEFAULT_MATH_PR)
  assert.match(css, /\.doc-page \{/)
  assert.match(css, /--doc-math-jc:center/)
  assert.match(css, /--doc-math-lm:0pt/)
  assert.match(css, /--doc-math-rm:0pt/)
})

test('CSS：dispDef 关掉后公式跟随段落对齐（换成 para 变量）', () => {
  const css = mathDefaultsCss({ ...DEFAULT_MATH_PR, dispDef: false })
  assert.match(css, /\[data-math-para=.default.\]/)
  assert.match(css, /--doc-math-jc:var\(--doc-math-para-jc, left\)/)
  assert.ok(mathJcVars('right', true).includes('--doc-math-para-jc:right'))
})

test('CSS：自定义数学字体进 --doc-math-font，Word 自带字体不写', () => {
  assert.doesNotMatch(mathDefaultsCss(DEFAULT_MATH_PR), /--doc-math-font/)
  const css = mathDefaultsCss({ ...DEFAULT_MATH_PR, mathFont: 'STIX Two Math' })
  assert.match(css, /--doc-math-font:'STIX Two Math'/)
  assert.equal(WORD_MATH_FONT, 'Cambria Math')
})

test('n 元算子：没写 m:limLoc 的算「跟随文档默认」', () => {
  assert.equal(ommlFollowsLimitDefaults('<m:nary><m:naryPr/></m:nary>'), true)
  assert.equal(
    ommlFollowsLimitDefaults('<m:nary><m:naryPr><m:limLoc m:val="subSup"/></m:naryPr></m:nary>'),
    false,
  )
})

test('读回：m:mathPr 只覆盖写了的孩子，其余落回 Word 默认', () => {
  const withPr = SETTINGS.replace('<w:defaultTabStop', MATH_PR + '<w:defaultTabStop')
  const pr = readMathPr(withPr)
  assert.equal(pr.brkBin, 'after')
  assert.equal(pr.smallFrac, true)
  assert.equal(pr.defJc, 'left')
  assert.equal(pr.lMarginTwips, 240)
  // 没写孩子的落回默认
  assert.equal(pr.intLim, DEFAULT_MATH_PR.intLim)
  assert.equal(pr.naryLim, DEFAULT_MATH_PR.naryLim)
  assert.equal(pr.rMarginTwips, 0)
  assert.equal(pr.dispDef, true)
})
