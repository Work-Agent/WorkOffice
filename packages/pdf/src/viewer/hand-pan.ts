// ─── 手型工具：拖动平移 ──────────────────────────────────────────────
//
// 开启后，在页面滚动容器上按住拖动即平移（scrollLeft / scrollTop）。
// 位移超过阈值才进入平移，普通点击（链接、按钮）仍然生效；拖完吞掉
// 紧随其后的 click，避免误触链接。
//
// 语义与上游 hand-pan.ts 一致（当前 pin 没有该文件 → 本地实现）。

import { useEffect, type RefObject } from 'react'

/** 按下后超过这个位移才算拖动，点击不受影响。 */
const DRAG_THRESHOLD = 4

/** 这些元素保留自己的行为（输入、按钮、链接）。 */
const PASS_THROUGH =
  'input, textarea, select, button, a, [contenteditable="true"], .pdf-link'

export const PANNING_CLASS = 'pdf-panning'
/** 容器上的手型光标类由 App 添加；这里只加拖动中的 grabbing。 */

export function attachHandPan(container: HTMLElement): () => void {
  let start: { x: number; y: number; left: number; top: number; id: number } | null = null
  let panning = false

  const onDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    const target = event.target as Element | null
    if (target?.closest(PASS_THROUGH)) return
    // 按在滚动条上：交给浏览器
    const box = container.getBoundingClientRect()
    if (event.clientX - box.left >= container.clientWidth) return
    if (event.clientY - box.top >= container.clientHeight) return
    start = {
      x: event.clientX,
      y: event.clientY,
      left: container.scrollLeft,
      top: container.scrollTop,
      id: event.pointerId,
    }
    panning = false
  }

  const onMove = (event: PointerEvent): void => {
    if (!start || event.pointerId !== start.id) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (!panning) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      panning = true
      container.classList.add(PANNING_CLASS)
      try {
        container.setPointerCapture(start.id)
      } catch {
        // 指针已经抬起：window 监听仍能结束手势
      }
    }
    container.scrollLeft = start.left - dx
    container.scrollTop = start.top - dy
  }

  const end = (event: PointerEvent): void => {
    if (!start || event.pointerId !== start.id) return
    start = null
    container.classList.remove(PANNING_CLASS)
    if (!panning) return
    // 拖动后的 click 不应激活指针下的链接
    const swallow = (click: MouseEvent): void => {
      click.stopPropagation()
      click.preventDefault()
    }
    window.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
  }

  container.addEventListener('pointerdown', onDown)
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', end)
  return () => {
    container.removeEventListener('pointerdown', onDown)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', end)
    window.removeEventListener('pointercancel', end)
    container.classList.remove(PANNING_CLASS)
  }
}

export function useHandPan(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const element = ref.current
    if (!active || !element) return
    return attachHandPan(element)
  }, [ref, active])
}
