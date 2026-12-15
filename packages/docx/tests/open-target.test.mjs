// 页面打开的是哪份文档：宿主交来的 pending open 与本页 ref 的一致性判定
//
// 两个新文档同时起标签时，宿主的「待打开」一格可能把另一个文档的打开结果交到这个页面；
// 页面若照单全收，就会出现「标签是文档2、编辑与保存落到文档1」——一次写入两份文档都变，
// 而按 ref 读回来又是旧内容。这里锁住判定本身（含 Windows 路径/中文文件名/编码差异）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundleEntry } from './editor-harness.mjs'

const { localPathOfRef, normalizeLocalPath, pendingMatchesRef } = await bundleEntry(
  'src/editor/open-target.ts',
  'open-target',
)

test('localPathOfRef：file: URL 解出本机路径（含中文与百分号编码），裸路径原样，别的协议不算', () => {
  const win = 'file:///C:/Users/dev/%E6%96%B0%E5%BB%BA%E6%96%87%E6%A1%A32.docx'
  assert.equal(localPathOfRef(win), 'C:/Users/dev/新建文档2.docx')
  assert.equal(localPathOfRef('file:///tmp/a.docx'), '/tmp/a.docx')
  assert.equal(localPathOfRef('C:\\docs\\a.docx'), 'C:\\docs\\a.docx')
  assert.equal(localPathOfRef('workstudio://doc/1'), null)
  assert.equal(localPathOfRef(''), null)
})

test('normalizeLocalPath：斜杠方向、大小写、尾斜杠、百分号编码都不影响比较', () => {
  assert.equal(
    normalizeLocalPath('C:\\Docs\\New\\A.DOCX'),
    normalizeLocalPath('c:/docs/new/a.docx'),
  )
  assert.equal(normalizeLocalPath('C:/docs/a%20b.docx'), normalizeLocalPath('C:/docs/a b.docx'))
})

test('pendingMatchesRef：宿主交来的 pending.path 就是 ref（file: URL）时必须算匹配', () => {
  // 回归：页面宿主的 consumePendingOpenDocx() 返回 path = ref（file: URL），
  // 归一化若只删 file:// 会留下 /d:/…，与 D:/… 比不了 → 每个文档都被判成“不一致”。
  const ref = 'file:///D:/A_TEST/Tesco中国历险记.docx'
  assert.equal(pendingMatchesRef(ref, ref), true)
  assert.equal(normalizeLocalPath(ref), normalizeLocalPath('D:\\A_TEST\\Tesco中国历险记.docx'))
  assert.equal(pendingMatchesRef('file:///C:/docs/a.docx', 'file:///C:/docs/a.docx'), true)
})

test('pendingMatchesRef：同一份文档（路径写法不同）算匹配', () => {
  assert.equal(
    pendingMatchesRef('C:\\Users\\dev\\新建文档2.docx', 'file:///C:/Users/dev/%E6%96%B0%E5%BB%BA%E6%96%87%E6%A1%A32.docx'),
    true,
  )
  assert.equal(pendingMatchesRef('/tmp/a.docx', 'file:///tmp/a.docx'), true)
})

test('pendingMatchesRef：两个同名内容的文档（文档1 / 文档2）绝不混为一谈', () => {
  const ref2 = 'file:///C:/Users/dev/%E6%96%B0%E5%BB%BA%E6%96%87%E6%A1%A32.docx'
  assert.equal(pendingMatchesRef('C:\\Users\\dev\\新建文档1.docx', ref2), false)
})

test('pendingMatchesRef：任一边没有本地路径就无从比较，按「匹配」放行（不挡正常打开）', () => {
  assert.equal(pendingMatchesRef(null, 'file:///C:/a.docx'), true)
  assert.equal(pendingMatchesRef('C:/a.docx', null), true)
  assert.equal(pendingMatchesRef('C:/a.docx', 'workstudio://doc/1'), true)
})
