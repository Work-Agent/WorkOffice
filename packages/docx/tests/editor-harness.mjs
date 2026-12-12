// 编辑器级 test harness：jsdom + tiptap。
//
// 页面模块是 bundler 风格（免扩展名 import、`@genoffice/*` 走 tsconfig paths、
// 资源用 vite loader），node 不能直接跑，所以这里：
//   1. 起一个 jsdom，把 DOM 全局挂到 globalThis；
//   2. 用 esbuild 把 `src/editor/editor/extensions.ts` 打成一个 ESM 包；
//   3. 每个测试自己 `new Editor({ extensions: editorExtensions, content })`。
//
// 用途：给“只能在编辑器里才能验证”的行为（修订记录 / move 配对 / 接受拒绝 /
// 目录重建…）留下回归点，这些以前只能手测。
import { JSDOM } from 'jsdom'
import { build } from 'esbuild'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { rm } from 'node:fs/promises'

const root = fileURLToPath(new URL('..', import.meta.url))
/** 每个测试进程一个唯一后缀：node --test 并行跑多个文件时，
 *  临时入口/产物名不能撞（撞了就会互相读到别人半成品或删掉对方的包）。 */
const RUN_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`

const DOM_GLOBALS = [
  'document', 'navigator', 'DOMParser', 'XMLSerializer', 'Node', 'Element', 'HTMLElement',
  'HTMLDivElement', 'HTMLSpanElement', 'HTMLCanvasElement', 'Text', 'Range', 'DocumentFragment',
  'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  'localStorage', 'Event', 'KeyboardEvent', 'MouseEvent', 'InputEvent', 'ClipboardEvent',
  'DataTransfer', 'File', 'FileReader', 'Blob', 'CSS', 'NodeFilter', 'DOMRect',
]

/** 起 jsdom 并挂全局；必须在 import 打包产物之前调用 */
export function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  for (const key of DOM_GLOBALS) {
    const value = dom.window[key]
    if (value === undefined) continue
    try {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    } catch {
      /* already a read-only global */
    }
  }
  // jsdom 没有 canvas：让依赖 canvas 的度量走降级分支而不是抛错
  dom.window.HTMLCanvasElement.prototype.getContext = () => null
  return dom
}

/** 打包页面模块并 import（同一进程只打包一次）
 *
 * 入口是一个临时文件，同时 re-export `@tiptap/core` 的 Editor：测试里如果单独
 * `import '@tiptap/core'`，会拿到另一份 ProseMirror 实例，prosemirror 会报
 * “Adding different instances of a keyed plugin”。
 */
/** 通用：把任意页面模块打成一个 ESM 包并 import（jsdom 全局需先装好） */
export async function bundleEntry(entry, name = 'bundle') {
  const outfile = join(root, `.test-${name}-${RUN_ID}.mjs`)
  await build({
    entryPoints: [join(root, entry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'import', 'default'],
    logLevel: 'error',
    tsconfig: join(root, 'tsconfig.json'),
    external: [
      'node:*',
      'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
      'assert', 'url', 'http', 'https', 'net', 'tls',
    ],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'dataurl', '.woff2': 'dataurl', '.css': 'empty', '.json': 'json' },
  })
  const mod = await import(`file://${outfile.replaceAll('\\', '/')}`)
  await rm(outfile, { force: true })
  return mod
}

let bundlePromise = null
export function loadRenderer(entry = 'src/editor/editor/extensions.ts') {
  bundlePromise ??= (async () => {
    const entryFile = join(root, `.test-renderer-entry-${RUN_ID}.ts`)
    const outfile = join(root, `.test-editor-bundle-${RUN_ID}.mjs`)
    await writeFile(
      entryFile,
      [
        `export * from './${entry.replace(/^src\//, 'src/')}'`,
        "export { Editor } from '@tiptap/core'",
        "export { collectRevisions, acceptCurrentRevision, rejectCurrentRevision } from './src/editor/editor/revisions'",
        "export { TextSelection } from '@tiptap/pm/state'",
        '',
      ].join('\n'),
    )
    await build({
      entryPoints: [entryFile],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      mainFields: ['browser', 'module', 'main'],
      conditions: ['browser', 'import', 'default'],
      logLevel: 'error',
      tsconfig: join(root, 'tsconfig.json'),
      external: [
        'node:*',
        'stream', 'fs', 'path', 'events', 'util', 'buffer', 'os', 'crypto', 'zlib',
        'assert', 'url', 'http', 'https', 'net', 'tls',
      ],
      loader: { '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'dataurl', '.woff2': 'dataurl', '.css': 'empty' },
    })
    const mod = await import(`file://${outfile.replaceAll('\\', '/')}`)
    await rm(outfile, { force: true })
    await rm(entryFile, { force: true })
    return mod
  })()
  return bundlePromise
}
