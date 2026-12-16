import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 页面桥（src/page/host.ts）给 slidesApi 挂两层：真实现写在 `const api: any = {…}` 或
// `api.X = …`，上游 pin 带来的兜底桩写 `stubs.X = …`，块尾 fill 只补空位。
// 这里守的是那次线上事故的形状：桩把 newBlank/openPptx/consumePendingOpen/save/undo
// 盖成「带原因的拒绝」，页面卡在「正在打开…」。
const hostPath = fileURLToPath(new URL('../src/page/host.ts', import.meta.url))
const source = readFileSync(hostPath, 'utf8')

const setup = (prefix) =>
  new Set([...source.matchAll(new RegExp(`^\\s*${prefix}\\.([\\w$]+)\\s*=`, 'gm'))].map((m) => m[1]))

const stubbed = setup('stubs')
const assigned = setup('api')

// `const api: any = { … }` 字面量里的成员（4 空格缩进的一层键 / 简写键）。
const literalStart = source.indexOf('const api: any = {')
const literalText = source.slice(literalStart)
const literalEnd = literalText.search(/\r?\n {2}\}\r?\n/)
const literal = new Set(
  [...literalText.slice(0, literalEnd).matchAll(/^ {4}([A-Za-z_$][\w$]*)\s*[:,]/gm)].map((m) => m[1]),
)
const real = new Set([...assigned, ...literal])

/** 有意用 op 实现升级的四个成员：桩表里有，真实现也有，块尾显式再挂一次。 */
const UPGRADES = ['addComment', 'deleteComment', 'pasteSlide', 'setNotes']

test('fill 只在空位写：真实现优先，桩不许盖真实现', () => {
  const loop = source.slice(source.indexOf('Object.entries(stubs)'))
  assert.match(loop.slice(0, 200), /if \(!\(member in api\)\)/, 'fill 必须带 “空位才写” 守卫')
  // 被桩表提到、但已有真实现的成员（含 4 个有意升级）在 fill 后仍然拿真实现。
  for (const name of UPGRADES) assert.ok(real.has(name), `${name} 应当真实现优先`)
  assert.ok(stubbed.has('newBlank'), '样例：桩表仍声明 newBlank（但 fill 会跳过）')
})

test('打开 / 保存 / 撤销这条主链留在真实现上（不是拒绝桩）', () => {
  for (const name of [
    'newBlank',
    'openPptx',
    'openPptxPath',
    'consumePendingOpen',
    'save',
    'saveAs',
    'undo',
    'redo',
    'isDirty',
    'onOpened',
    'onHistoryChanged',
    'getTheme',
    'getLayouts',
    'getLanguage',
  ]) {
    assert.ok(real.has(name), `${name} 应当是真实现`)
  }
})

test('fill 出现在桩表之后、slidesApi 暴露之前', () => {
  const fill = source.indexOf('Object.entries(stubs)')
  assert.ok(fill > 0, '缺少 stubs 的 fill 回路')
  assert.ok(fill > source.lastIndexOf('stubs.webSearch ='), 'fill 必须在桩表之后')
  const expose = source.indexOf('window as unknown as { slidesApi: unknown }')
  assert.ok(expose > 0 && fill < expose, 'fill 必须在暴露 slidesApi 之前')
})

// 用户清单里的剩余项：现在都是真实现（字面量或 api.X），不再只靠兜底桩。
test('pin 剩余项已是真实现（只读投影 / 局部写 / 剪贴板 / 大纲 / 链接放映）', () => {
  const implemented = [
    // 大纲导入
    'importOutline',
    // 只读投影
    'getPageHeaderFooter',
    'getThemeColors',
    'getThemePalette',
    'getTransitionInfo',
    'getNotesEquations',
    'handoutPageTexts',
    'notesPageFrames',
    'notesPageTexts',
    'listObjects',
    'listReplaceableFonts',
    'listStyleTemplates',
    'loadStyleTemplate',
    'saveStyleTemplate',
    'loadStyleSidecar',
    'saveStyleSidecar',
    'masterGuides',
    'inheritedGuides',
    'getViewSettings',
    'pictureEffectSource',
    'imageThumbs',
    'getComments',
    'clipboardContents',
    // 局部写
    'deleteInk',
    'replaceInk',
    'addInkToSlides',
    'editGroupMember',
    'masterSetGuides',
    'masterSetHandoutSetup',
    'masterSetPlaceholder',
    'setTableCellMargins',
    'setTableCellVert',
    'setTextEffects',
    'setThemeColors',
    'setTransitionOptions',
    'setTransitionSound',
    'setViewSettings',
    'applyTransitionToAll',
    'applyPageHeaderFooter',
    'setShowSetup',
    'setCustomShows',
    'setObjectsHidden',
    'setObjectsLocked',
    'setObjectOrder',
    'moveObject',
    'renameObject',
    'replaceFont',
    'distributeTable',
    'editPictureOpacity',
    'editPictureSrcRects',
    'formatPicture',
    'mergeShapes',
    'convertToSmartArt',
    'smartArtEdit',
    'rerouteConnectors',
    'equationLatex',
    'insertEquation',
    'insertImageUrl',
    'replacePictureUrl',
    'compressPictures',
    // 剪贴板
    'copySlides',
    'pasteSlide',
    'repasteSlide',
    'hasSlideClipboard',
    // 外部打开
    'openObject',
    'openActionFile',
    // 连接放映
    'openLinkedDeck',
    'activateLinkedDeck',
    'closeLinkedDeck',
    'getLinkedDeckSlides',
    'keepLinkedDeckInk',
    // 宿主事件/状态：无通道的订阅改为合法 no-op；字符查看器回退应用内对话框
    'onReadOnly',
    'onReadOnlyBlocked',
    'reportCommandState',
    'showCharacterViewer',
  ]
  for (const name of implemented) assert.ok(real.has(name), `${name} 应当是真实现`)
  /** 剩下的纯兜底桩只能是本插件不做（AI）或宿主阻塞的。 */
  const allowed = new Set([
    'aiGskLogin',
    'aiGskStatus',
    'aiSnapshotRestore',
    'aiStream',
    'aiStreamCancel',
    'analyzeMedia',
    'applyEditScript',
    'generateImage',
    'getAiSettings',
    'imageSearch',
    'localPageDraft',
    'moveFile',
    'newFromTemplate',
    'onAiPanelPrefsChanged',
    'onAiSettingsChanged',
    'onAiStream',
    'onGskLoginLanded',
    'openAiModelSettings',
    'openSkillsSettings',
    'renameFile',
    'saveAsTemplate',
    'setAiPanelPrefs',
    'setAiSettings',
    'skillText',
    'skillsList',
    'webSearch',
  ])
  const leftover = [...stubbed].filter((name) => !real.has(name) && !allowed.has(name))
  assert.deepEqual(leftover.sort(), [], '清单内的兜底桩还没实现')
})
