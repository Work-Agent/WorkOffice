#!/usr/bin/env node
/**
 * README 一致性检查：文档与 package.json / commands.json 不漂移。
 *
 * 断言（失败即退出码 1）：
 *  1. 包 README 里的 `<id>.<命令>` 都存在于该包 commands.json；
 *  2. 提到的 `@workstudio/plugin-*` 包名都真实存在；
 *  3. `claims` 的每个扩展名在 README 里出现过；
 *  4. README 的「包」行版本号与 package.json 一致；
 *  5. README 里 `pnpm --filter <pkg> <script>` 的脚本真实存在；
 *  6. 相对链接的目标文件存在；
 *  7. 每个包 README 都有统一骨架的必需章节。
 *
 * 主 README 的 `pnpm <script>` 只告警（示例里会出现工作流命令）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const warnings = []
const fail = (msg) => problems.push(msg)

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const REQUIRED_SECTIONS = [
  '## 安装与启用',
  '## 数据与安全',
  '## 构建 / 测试',
  '## 限制与已知缺口',
  '## 故障排查',
  '## 依赖与许可',
]

const rootPkg = readJson(join(root, 'package.json'))
const packagesDir = join(root, 'packages')
const ids = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

const packages = new Map()
for (const id of ids) {
  const dir = join(packagesDir, id)
  if (!existsSync(join(dir, 'package.json'))) continue
  packages.set(id, { dir, pkg: readJson(join(dir, 'package.json')) })
}

/** 相对链接必须指向真实文件 */
function checkLinks(md, baseDir, label) {
  for (const match of md.matchAll(/\[[^\]]*\]\((\.[^)\s]+)\)/g)) {
    const target = match[1].split('#')[0]
    if (!target) continue
    const path = resolve(baseDir, target)
    if (!existsSync(path)) fail(`${label}: 链接指向不存在的文件 ${match[1]}`)
  }
}

/**
 * 抽取 `<id>.xxx` 形式的命令引用。
 * 排除扩展名（`.xlsx`）、文件名（`seed.pptx`）与错误码（`pdf.ocr-unavailable`）：
 * id 前不能是词字符或点，后缀必须是完整标识符。
 */
function commandRefs(md, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\w.])${escaped}\\.([A-Za-z][A-Za-z0-9]*)(?![\\w-])`, 'g')
  return new Set([...md.matchAll(re)].map((match) => `${id}.${match[1]}`))
}

/** 「故障排查」表里「错误码」列的值不是命令，先收起来 */
function errorCodeRefs(md, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\w.])${escaped}\\.[a-z][a-z0-9]*(?![\\w-])`, 'g')
  const found = new Set()
  let inErrorTable = false
  for (const line of md.split('\n')) {
    if (line.startsWith('|')) {
      if (/错误码/.test(line)) inErrorTable = true
      if (inErrorTable) for (const match of line.matchAll(re)) found.add(match[0])
    } else {
      inErrorTable = false
    }
  }
  return found
}

for (const [id, { dir, pkg }] of packages) {
  const readmePath = join(dir, 'README.md')
  if (!existsSync(readmePath)) {
    fail(`${id}: 缺 README.md`)
    continue
  }
  const md = readFileSync(readmePath, 'utf8')
  const label = `packages/${id}/README.md`

  // 7. 骨架
  for (const section of REQUIRED_SECTIONS) {
    if (!md.includes(section)) fail(`${label}: 缺章节「${section}」`)
  }

  // 1. 命令名
  const commandsPath = join(dir, 'commands.json')
  if (existsSync(commandsPath)) {
    const known = new Set((readJson(commandsPath).commands ?? []).map((entry) => entry.name))
    const errorCodes = errorCodeRefs(md, id)
    for (const ref of commandRefs(md, id)) {
      if (errorCodes.has(ref)) continue
      if (!known.has(ref)) fail(`${label}: 提到了不存在的命令 ${ref}（commands.json 里没有）`)
    }
  } else {
    warnings.push(`${label}: 没有 commands.json，跳过命令名检查`)
  }

  // 2. 包名
  for (const match of md.matchAll(/@workstudio\/plugin-[a-z]+/g)) {
    if (![...packages.values()].some((entry) => entry.pkg.name === match[0])) {
      fail(`${label}: 提到了不存在的包 ${match[0]}`)
    }
  }

  // 3. claims 扩展名
  for (const claim of pkg.workstudio?.claims ?? []) {
    for (const ext of claim.extensions ?? []) {
      if (!new RegExp(`\\b${ext}\\b`).test(md)) fail(`${label}: claims 里的扩展名 .${ext} 没有出现`)
    }
  }

  // 4. 版本号
  const versionRow = new RegExp(`\\|\\s*包\\s*\\|\\s*\`${pkg.name}\`\\s*\`([^\`]+)\``).exec(md)
  if (!versionRow) fail(`${label}: 缺「| 包 | \`${pkg.name}\` \`<version>\` |」行`)
  else if (versionRow[1] !== pkg.version) {
    fail(`${label}: 版本号写的是 ${versionRow[1]}，package.json 是 ${pkg.version}`)
  }

  // 5. pnpm --filter 脚本
  for (const match of md.matchAll(/pnpm --filter (@workstudio\/plugin-[a-z]+) ([a-z][\w:-]*)/g)) {
    const target = [...packages.values()].find((entry) => entry.pkg.name === match[1])
    if (!target) fail(`${label}: \`pnpm --filter ${match[1]}\` 的包不存在`)
    else if (!(target.pkg.scripts ?? {})[match[2]]) {
      fail(`${label}: \`pnpm --filter ${match[1]} ${match[2]}\` 的脚本不存在`)
    }
  }

  // 6. 链接
  checkLinks(md, dir, label)
}

// 主 README
const rootReadme = join(root, 'README.md')
if (existsSync(rootReadme)) {
  const md = readFileSync(rootReadme, 'utf8')
  checkLinks(md, root, 'README.md')
  for (const match of md.matchAll(/^\s*pnpm ([a-z][\w:-]*)/gm)) {
    if (!(rootPkg.scripts ?? {})[match[1]]) warnings.push(`README.md: \`pnpm ${match[1]}\` 不是根脚本`)
  }
}

for (const warning of warnings) console.warn(`warn  ${warning}`)
if (problems.length) {
  for (const problem of problems) console.error(`error ${problem}`)
  console.error(`\n${problems.length} 处 README 漂移。改文档，或先跑 \`pnpm gen:commands\`。`)
  process.exit(1)
}
console.log(`README 检查通过：${packages.size} 个包，${warnings.length} 条告警。`)
