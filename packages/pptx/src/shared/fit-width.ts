/**
 * 渲染树的参考视口宽度（px）。
 *
 * page 层（host 里的 `buildSlides`）与编辑器层（`editor/app-constants.ts`）必须
 * 用同一个值：否则打开时会按 960 建一遍、编辑器再按 1280 重建一遍，第一遍
 * 结果直接丢弃；编辑后的重建也会和打开时的坐标系不一致。
 */
export const FIT_WIDTH = 1280
