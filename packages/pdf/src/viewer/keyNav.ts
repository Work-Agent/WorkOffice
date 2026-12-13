// ─── 键盘导航语义（纯函数） ─────────────────────────────────────────
//
// 当前 pin 的上游已有 apps/pdf/src/renderer/keyNav.ts，按 R2 直接复用，
// 本地只做接缝（类型声明 + 统一出口），不在本仓库维护第二份键位表：
//   - PageDown / 空格：整屏向下；PageUp：整屏向上
//   - Home / End：文档首尾
//   - 缩略图侧栏里有焦点时 ↑↓ 按页步进，否则小步滚动
//   - ←→ 始终按页步进
//
// App.tsx 把返回的 NavAction 落到滚动容器 / 翻页回调上。

export { navAction, shouldHandleDocumentUndo } from '@pdf/renderer/keyNav'
export type { NavAction } from '@pdf/renderer/keyNav'
