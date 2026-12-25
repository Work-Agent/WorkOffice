#!/usr/bin/env node
// 把构建结果安装到 WorkStudio 的插件目录。
//
//   node scripts/install.mjs
//     → <userData>/plugins/installed/<id>/
//
//   node scripts/install.mjs --target ../WorkStudio/src/plugins
//     → 内置插件目录（仅开发/随应用构建时使用）
//
// 只复制 package.json 与 dist/；源码、node_modules、测试不进入宿主。
// 新机制按目录扫描插件，不需要 npm install。

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 默认装全部插件：扫描 packages 下声明了 workstudio 的包。
const pluginIds = []
for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const manifestPath = join(root, 'packages', entry.name, 'package.json')
  // 目录里只剩构建产物（源码被 stash / 已 pin 走）时不该让整次安装失败：
  // 装的是 packages/* 里**声明了 workstudio 的包**，不是目录清单。
  if (!existsSync(manifestPath)) continue
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (pkg.workstudio) pluginIds.push(entry.name)
}
pluginIds.sort()

// WorkStudio 的插件根：<profile>/data/plugins/installed。
//
// 运行档（profile）有两个且互不可见：正式档 `WorkStudio`、开发档 `WorkStudio Dev`
// （见 WorkStudio src/main/platform/profile.ts 的 DEV_NAME_SUFFIX）。
// 以前这里写死 `WorkStudio`，于是 `pnpm dev` 跑的是开发档——装完提示成功，
// 应用里还是旧副本，改了半天看不到效果。
const PRODUCT = 'WorkStudio'
const DEV_PROFILE = `${PRODUCT} Dev`

function appDataDir() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') {
    return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  }
  return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
}

function installedDirOf(profile) {
  return join(appDataDir(), profile, 'data', 'plugins', 'installed')
}

/** 只有存在 installed 目录的运行档才是可安装目标。 */
function existingProfiles() {
  return [PRODUCT, DEV_PROFILE].filter((name) => existsSync(installedDirOf(name)))
}

function resolveProfile(flags) {
  const at = flags.indexOf('--profile')
  if (at >= 0) {
    const name = flags[at + 1]
    if (!name) throw new Error('--profile 需要一个参数，例如 --profile "WorkStudio Dev"')
    return name
  }
  const found = existingProfiles()
  if (found.length === 1) return found[0]
  if (found.length === 0) {
    throw new Error(
      `没找到可安装的运行档（${PRODUCT} / ${DEV_PROFILE}）：` +
        '先启动一次 WorkStudio 让它建好数据根，或用 --target 指定目录',
    )
  }
  throw new Error(
    `发现多个运行档：${found.join(' / ')}；用 --profile 指定（例如 --profile "${DEV_PROFILE}"）`,
  )
}

const args = process.argv.slice(2)
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined
if (onlyArg) {
  const wanted = onlyArg.split(',').map((id) => id.trim()).filter(Boolean)
  for (const id of wanted)
    if (!pluginIds.includes(id)) throw new Error(`没有这个插件：packages/${id}`)
  pluginIds.splice(0, pluginIds.length, ...wanted)
}
const targetArg = args.includes('--target') ? args[args.indexOf('--target') + 1] : undefined
const profile = targetArg ? null : resolveProfile(args)
const target = targetArg
  ? resolve(targetArg.replace(/^~(?=$|\/|\\)/, homedir()))
  : installedDirOf(profile)
if (!existsSync(target)) {
  throw new Error(`安装目录不存在：${target}（运行档 ${profile}）—— 先启动一次 WorkStudio，或用 --target 指定`)
}
console.log(`target ${target}${profile ? `（运行档 ${profile}）` : ''}`)

if (/[/\\]node_modules$/.test(target)) {
  console.warn(
    '警告：plugins/node_modules 已不是 WorkStudio 的插件扫描目录；' +
      '请使用 plugins/installed，或通过设置 → 插件添加本地目录。',
  )
}

function checkManifest(id, pkgRoot) {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const ws = pkg.workstudio ?? {}
  // 目录名只是组织方式：安装目录取清单里的 workstudio.id。
  if (!ws.id) throw new Error(`${id}: 缺少 workstudio.id`)
  if (!pkg.version) throw new Error(`${id}: 缺少 version`)

  // WorkStudio SDK 新插件：exports['./workstudio'] + pages.content + commands.json
  if (pkg.exports?.['./workstudio']) {
    if (!ws.pages?.content) throw new Error(`${id}: 缺少 workstudio.pages.content`)
    for (const file of [pkg.exports['./workstudio'], ws.pages.content, 'commands.json']) {
      if (!existsSync(join(pkgRoot, file))) throw new Error(`${id}: 文件不存在 ${file}`)
    }
    for (const dir of ws.skills ?? []) {
      if (typeof dir !== 'string' || !existsSync(join(pkgRoot, dir)))
        throw new Error(`${id}: 技能目录不存在 ${String(dir)}`)
    }
    return pkg
  }

  // 旧 URA 插件
  if (ws.apiVersion !== 1 && ws.apiVersion !== 2)
    throw new Error(`${id}: workstudio.apiVersion 必须为 1 或 2`)
  if (ws.apiVersion === 2 && ws.write === 'plan' && !ws.engine?.exec)
    throw new Error(`${id}: write: 'plan' 必须声明 engine.exec`)
  const ura = pkg.exports?.['./ura']
  if (!ura) throw new Error(`${id}: exports["./ura"] 缺失`)
  for (const file of [ura, ws.page]) {
    if (!file || !existsSync(join(pkgRoot, file))) throw new Error(`${id}: 文件不存在 ${file}`)
  }
  for (const file of Object.values(ws.engine ?? {})) {
    if (typeof file !== 'string') continue
    if (!existsSync(join(pkgRoot, file))) throw new Error(`${id}: 执行点模块不存在 ${file}`)
  }
  for (const skill of ws.skills ?? []) {
    if (skill?.dir && !existsSync(join(pkgRoot, skill.dir)))
      throw new Error(`${id}: 技能目录不存在 ${skill.dir}`)
  }
  return pkg
}

mkdirSync(target, { recursive: true })
for (const id of pluginIds) {
  const pluginSource = join(root, 'packages', id)
  if (!existsSync(join(pluginSource, 'dist'))) {
    console.error(`缺少 packages/${id}/dist，请先运行 pnpm build`)
    process.exit(1)
  }
  const pkg = checkManifest(id, pluginSource)
  const pluginTarget = join(target, pkg.workstudio.id)
  rmSync(pluginTarget, { recursive: true, force: true })
  mkdirSync(pluginTarget, { recursive: true })
  cpSync(join(pluginSource, 'package.json'), join(pluginTarget, 'package.json'))
  cpSync(join(pluginSource, 'dist'), join(pluginTarget, 'dist'), { recursive: true })
  for (const file of ['commands.json', 'api.json', 'api.d.ts', 'NOTICE', 'LICENSE']) {
    if (existsSync(join(pluginSource, file))) cpSync(join(pluginSource, file), join(pluginTarget, file))
  }
  const thirdParty = join(pluginSource, 'third-party')
  if (existsSync(thirdParty)) {
    cpSync(thirdParty, join(pluginTarget, 'third-party'), { recursive: true })
  }
  for (const skill of pkg.workstudio?.skills ?? []) {
    const dir = typeof skill === 'string' ? skill : skill?.dir
    if (dir) cpSync(join(pluginSource, dir), join(pluginTarget, dir), { recursive: true })
  }
  console.log(`installed ${pkg.workstudio.id}@${pkg.version} → ${pluginTarget}`)
}
console.log('\n重启 WorkStudio 后生效。')
