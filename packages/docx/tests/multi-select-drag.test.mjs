// 多选拖拽跟随：本地拖拽管线接线
//
// `object-group.ts` 注册了 follower（`setObjectDragFollower(beginObjectDrag)`）与
// 「共享段落多图形」的接管（`setSharedDrawingDrag(dragSharedDrawing)`），但本地
// `floatingObjectDragPlugin` 是老分支：按下、移动、松手三处都没有调它，于是选中多个
// 对象拖其中一个时，别的对象原地不动。这三处接上才算完整。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, loadRenderer } from './editor-harness.mjs'

installDom()
// jsdom 没有布局/命中测试接口，拖拽管线里用到的几个补一下（不影响几何断言）
document.caretRangeFromPoint = () => null
document.elementsFromPoint = () => []
document.elementFromPoint = () => null

const r = await loadRenderer()

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function mountedEditor() {
  const el = document.createElement('div')
  document.body.append(el)
  const doc = {
    type: 'doc',
    content: [
      { type: 'docParagraph', content: [{ type: 'text', text: '前一段' }] },
      {
        type: 'docProtected',
        attrs: {
          blockType: 'image',
          imageWrap: 'square-left',
          imageOffsetXEmu: 0,
          imageOffsetYEmu: 0,
          imageWidthPx: 100,
          imageHeightPx: 80,
          imageDataUrl: PNG,
        },
      },
      { type: 'docParagraph', content: [{ type: 'text', text: '后一段' }] },
    ],
  }
  return { editor: new r.Editor({ element: el, extensions: r.editorExtensions, content: doc }), el }
}

function drag(target, from, to) {
  target.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: from.x,
      clientY: from.y,
    }),
  )
  window.dispatchEvent(new MouseEvent('mousemove', { clientX: to.x, clientY: to.y }))
  window.dispatchEvent(new MouseEvent('mouseup', { clientX: to.x, clientY: to.y }))
}

test('拖动浮动图片：按下报 begin、移动报位移、松手报 drop（别的选中对象才跟得上）', () => {
  const { editor, el } = mountedEditor()
  const calls = []
  r.setObjectDragFollower((_view, pos) => {
    calls.push(['begin', pos])
    return {
      move: (dx, dy) => calls.push(['move', Math.round(dx), Math.round(dy)]),
      drop: (at) => calls.push(['drop', at]),
    }
  })
  try {
    const img = el.querySelector('.doc-img-wrap')
    assert.ok(img, '浮动图片应渲染出 .doc-img-wrap')
    drag(img, { x: 50, y: 50 }, { x: 70, y: 60 })
    assert.deepEqual(calls, [
      ['begin', 5],
      ['move', 20, 10],
      ['drop', 5],
    ])
  } finally {
    r.setObjectDragFollower(null)
    editor.destroy()
  }
})

test('只是单击（没过 3px 阈值）：报 begin + drop，不报 move（不误移动其它对象）', () => {
  const { editor, el } = mountedEditor()
  const calls = []
  r.setObjectDragFollower((_view, pos) => {
    calls.push(['begin', pos])
    return {
      move: (dx, dy) => calls.push(['move', dx, dy]),
      drop: (at) => calls.push(['drop', at]),
    }
  })
  try {
    const img = el.querySelector('.doc-img-wrap')
    drag(img, { x: 50, y: 50 }, { x: 51, y: 51 })
    assert.deepEqual(calls, [
      ['begin', 5],
      ['drop', 5],
    ])
  } finally {
    r.setObjectDragFollower(null)
    editor.destroy()
  }
})

test('拖拽管线与 object-group 注册点同名互斥：注册为 null 时拖拽照常工作', () => {
  const { editor, el } = mountedEditor()
  r.setObjectDragFollower(null)
  try {
    const img = el.querySelector('.doc-img-wrap')
    assert.doesNotThrow(() => drag(img, { x: 50, y: 50 }, { x: 90, y: 80 }))
  } finally {
    editor.destroy()
  }
})
