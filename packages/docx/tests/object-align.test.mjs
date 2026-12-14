// 对象对齐（排列 ▸ 对齐）：几何部分 + 基准的选择
//
// 对齐是纯算术 + 一次坐标写回，几何算错就只能靠眼睛看出来，所以把这几支锁住：
//   - boundsOf：多对象的外接框；
//   - alignedBoxes：8 种模式各自的落点（含等距分布），一次只动一个轴；
//   - effectiveAlignFrame：只有一个对象时「对齐所选对象」没有意义，退到版心/页面。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, bundleEntry } from './editor-harness.mjs'

installDom()

const { boundsOf, alignedBoxes, effectiveAlignFrame } = await bundleEntry(
  'src/editor/editor/object-align.ts',
  'object-align',
)

const box = (left, top, width = 100, height = 50) => ({ left, top, width, height })
const frame = box(0, 0, 400, 200)

test('boundsOf：外接框取最左最上到最右最下', () => {
  const all = boundsOf([box(10, 20), box(120, 60, 50, 30)])
  assert.deepEqual(all, { left: 10, top: 20, width: 160, height: 70 })
})

test('alignedBoxes：左/中/右只动 X，上下不动', () => {
  const one = [box(30, 40)]
  assert.equal(alignedBoxes(one, 'left', frame)[0].left, frame.left)
  assert.equal(alignedBoxes(one, 'center', frame)[0].left, (frame.width - one[0].width) / 2)
  assert.equal(alignedBoxes(one, 'right', frame)[0].left, frame.width - one[0].width)
  for (const mode of ['left', 'center', 'right']) {
    assert.equal(alignedBoxes(one, mode, frame)[0].top, 40, `${mode} 不该动 Y`)
  }
})

test('alignedBoxes：上/中/下只动 Y，左右不动', () => {
  const one = [box(30, 40)]
  assert.equal(alignedBoxes(one, 'top', frame)[0].top, frame.top)
  assert.equal(alignedBoxes(one, 'middle', frame)[0].top, (frame.height - one[0].height) / 2)
  assert.equal(alignedBoxes(one, 'bottom', frame)[0].top, frame.height - one[0].height)
  for (const mode of ['top', 'middle', 'bottom']) {
    assert.equal(alignedBoxes(one, mode, frame)[0].left, 30, `${mode} 不该动 X`)
  }
})

test('alignedBoxes：基准框由调用方给（对齐所选对象时传的是它们自己的外接框）', () => {
  const two = [box(10, 0), box(60, 0, 40, 50)]
  const own = boundsOf(two)
  const out = alignedBoxes(two, 'left', own)
  assert.deepEqual(
    out.map((b) => b.left),
    [10, 10],
  )
  // 传整帧就是贴到版心左边
  assert.deepEqual(
    alignedBoxes(two, 'left', frame).map((b) => b.left),
    [0, 0],
  )
})

test('alignedBoxes：等距分布沿一个轴排开，间距相等，首尾贴住基准框', () => {
  const three = [box(0, 0, 40, 10), box(100, 0, 20, 10), box(300, 0, 60, 10)]
  const out = alignedBoxes(three, 'distribute-h', frame)
  const sorted = [...out].sort((a, b) => a.left - b.left)
  assert.equal(sorted[0].left, 0)
  assert.equal(sorted.at(-1).left + sorted.at(-1).width, frame.width)
  const gap1 = sorted[1].left - (sorted[0].left + sorted[0].width)
  const gap2 = sorted[2].left - (sorted[1].left + sorted[1].width)
  assert.ok(Math.abs(gap1 - gap2) < 1e-6, `gap ${gap1} vs ${gap2}`)
  // 分散对齐不动另一个轴
  assert.ok(out.every((b) => b.top === 0))
})

test('alignedBoxes：只有一个对象时「等距分布」就是居中', () => {
  const out = alignedBoxes([box(0, 0, 100, 50)], 'distribute-h', frame)
  assert.equal(out[0].left, (frame.width - 100) / 2)
})

test('effectiveAlignFrame：只有 1 个对象时「对齐所选对象」退到页面，其余基准照旧', () => {
  assert.equal(effectiveAlignFrame('objects', 2), 'objects')
  assert.equal(effectiveAlignFrame('objects', 1), 'page')
  assert.equal(effectiveAlignFrame('page', 1), 'page')
  assert.equal(effectiveAlignFrame('margin', 1), 'margin')
})
