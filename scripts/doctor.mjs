#!/usr/bin/env node
// ─── 一致性体检：源码 → dist → 各运行档的安装副本 → release 包 ─────────
//
// 存在的理由：这个仓库的产物全在 .gitignore 里（dist/、release/），
// 而版本号不随内容变化。于是“应用里跑的是哪份代码”只能靠指纹回答：
//   源码 = git HEAD + dirty
//   产物 = dist/build.json 的 repoCommit/dirty/distHash
//   安装 = <profile>/data/plugins/installed/<id>/dist/build.json
//   发布 = release/<id>-<version>.manifest.json（含 zip 的 sha256）
//
// 用法：
//   node scripts/doctor.mjs            # 打表，有问题退出码 1
//   node scripts/doctor.mjs --json     # 机器可读
//   node scripts/doctor.mjs --quiet    # 只报问题

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { digestFiles, distDigest, gitInfo, readBuildInfo } from './build-info.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const quiet = argv.includes('--quiet')

/** 与 WorkStudio `src/main/platform/profile.ts` 对齐：正式档 / 开发档。 */
const PROFILES = ['WorkStudio', 'WorkStudio Dev']

const problems = []
const report = { git: null, plugins: [] }

const short = (hash) => (!hash || hash === 'unknown' ? 'unknown' : String(hash).slice(0, 8))
const mark = (ok) => (ok ? '✓' : '✗')

function appDataDir() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') {
    return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  }
  return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
}

function pluginMetas() {
  const packages = join(root, 'packages')
  if (!existsSync(packages)) return []
  return readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const pkgRoot = join(packages, entry.name)
      const file = join(pkgRoot, 'package.json')
      if (!existsSync(file)) return null
      const pkg = JSON.parse(readFileSync(file, 'utf8'))
      const id = pkg.workstudio?.id
      return id ? { dir: entry.name, id, pkgRoot, version: pkg.version } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id))
}

const git = gitInfo(root)
report.git = git

for (const plugin of pluginMetas()) {
  const entry = {
    id: plugin.id,
    version: plugin.version,
    dist: null,
    installed: [],
    release: null,
  }
  report.plugins.push(entry)

  // ── 1. 仓库 dist ────────────────────────────────────────────────
  const distDir = join(plugin.pkgRoot, 'dist')
  const info = readBuildInfo(distDir)
  if (!info) {
    // 没构建过的包不算问题（dist 在 .gitignore 里，clone 下来本来就没有）。
    if (existsSync(distDir)) {
      problems.push(`${plugin.id}: 有 dist 但缺 build.json（旧产物，重新跑 pnpm build:${plugin.id}）`)
    } else if (!quiet) {
      console.log(`- ${plugin.id.padEnd(10)} 未构建（跳过）`)
    }
    continue
  }
  const actualDist = distDigest(distDir)
  entry.dist = {
    version: info.version,
    repoCommit: info.repoCommit,
    dirty: info.dirty,
    distHash: info.distHash,
    actualDistHash: actualDist,
    builtAt: info.builtAt,
    matches: actualDist === info.distHash,
  }
  if (info.version !== plugin.version) {
    problems.push(
      `${plugin.id}: dist 是 ${info.version}，package.json 是 ${plugin.version}（重新构建）`,
    )
  }
  if (actualDist !== info.distHash) {
    problems.push(`${plugin.id}: dist 内容与 build.json 的 distHash 不符（产物被改过或混进旧文件）`)
  }
  if (info.repoCommit !== git.repoCommit) {
    problems.push(
      `${plugin.id}: dist 构建于 ${short(info.repoCommit)}，当前源码 ${short(git.repoCommit)}（重新构建）`,
    )
  }
  if (info.dirty) {
    problems.push(`${plugin.id}: dist 由脏树构建（${short(info.repoCommit)}+dirty），不能发版`)
  }

  // ── 2. 各运行档里的安装副本 ─────────────────────────────────────
  for (const profile of PROFILES) {
    const dir = join(appDataDir(), profile, 'data', 'plugins', 'installed', plugin.id)
    if (!existsSync(dir)) continue
    const installed = readBuildInfo(join(dir, 'dist'))
    if (!installed) {
      problems.push(`${plugin.id}@${profile}: 已安装但缺 dist/build.json（旧包或手拷）`)
      entry.installed.push({ profile, missing: true })
      continue
    }
    const installedDist = distDigest(join(dir, 'dist'))
    entry.installed.push({
      profile,
      version: installed.version,
      repoCommit: installed.repoCommit,
      dirty: installed.dirty,
      distHash: installed.distHash,
      matchesDist: installed.distHash === info.distHash && installedDist === installed.distHash,
    })
    if (installed.version !== info.version) {
      problems.push(
        `${plugin.id}@${profile}: 安装副本 ${installed.version} ≠ 仓库 dist ${info.version}`,
      )
    } else if (installed.distHash !== info.distHash) {
      problems.push(
        `${plugin.id}@${profile}: 版本号相同但内容不同（装 ${short(installed.distHash)} / 源 ${short(info.distHash)}）—— 需要重新安装`,
      )
    }
  }

  // ── 3. release 包 ───────────────────────────────────────────────
  const releaseDir = join(root, 'release')
  const manifestPath = join(releaseDir, `${plugin.id}-${plugin.version}.manifest.json`)
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const zipPath = join(releaseDir, manifest.zip ?? `${plugin.id}-${plugin.version}.zip`)
    let zipOk = false
    if (existsSync(zipPath)) {
      const bytes = readFileSync(zipPath)
      const sha = createHash('sha256').update(bytes).digest('hex')
      const entries = unzipSync(new Uint8Array(bytes))
      const distEntries = Object.entries(entries)
        .filter(([name]) => name.startsWith('dist/'))
        .filter(([name]) => !name.startsWith('dist/shared/'))
        .filter(([name]) => name !== 'dist/build.json' && name !== 'dist/.build-test.json')
        .map(([name, value]) => [name.slice('dist/'.length), value])
      zipOk = sha === manifest.sha256 && digestFiles(distEntries) === manifest.distHash
      if (sha !== manifest.sha256) {
        problems.push(`${plugin.id}: release zip 的 sha256 与清单不符（zip 被替换或清单过期）`)
      }
      if (digestFiles(distEntries) !== manifest.distHash) {
        problems.push(`${plugin.id}: release zip 内容与清单 distHash 不符`)
      }
      if (manifest.dirty) problems.push(`${plugin.id}: release 清单记录的是脏树构建`)
    } else {
      problems.push(`${plugin.id}: release 清单指向的 zip 不存在：${zipPath}`)
    }
    entry.release = {
      zip: manifest.zip,
      sha256: String(manifest.sha256).slice(0, 12),
      repoCommit: manifest.repoCommit,
      dirty: manifest.dirty,
      distHash: manifest.distHash,
      matches: zipOk,
      stale: manifest.distHash !== info.distHash,
    }
    if (manifest.distHash !== info.distHash) {
      problems.push(`${plugin.id}: release 包与当前源码产物不是同一份（重新 pack）`)
    }
  } else if (existsSync(join(releaseDir, `${plugin.id}-${plugin.version}.zip`))) {
    problems.push(`${plugin.id}: 有 zip 但没有 .manifest.json（旧包，重新 pack）`)
  }
}

if (asJson) {
  console.log(JSON.stringify({ ...report, problems }, null, 2))
} else {
  if (!quiet) {
    console.log(
      `源码  ${short(git.repoCommit)}${git.dirty ? '+dirty' : ''}  (vendor/genoffice ${short(git.vendorCommit)})`,
    )
    console.log('')
    for (const plugin of report.plugins) {
      const dist = plugin.dist
      if (!dist) {
        console.log(`${mark(false)} ${plugin.id.padEnd(10)} 缺 dist/build.json`)
        continue
      }
      console.log(
        `${mark(dist.matches && !dist.dirty)} ${plugin.id.padEnd(10)} ${dist.version}@${short(dist.repoCommit)}${dist.dirty ? '+dirty' : ''}  dist ${String(dist.distHash).slice(0, 12)}`,
      )
      for (const installed of plugin.installed) {
        if (installed.missing) {
          console.log(`    ${mark(false)} ${installed.profile}: 缺 build.json`)
          continue
        }
        console.log(
          `    ${mark(installed.matchesDist)} ${installed.profile.padEnd(15)} ${installed.version}@${short(installed.repoCommit)}${installed.dirty ? '+dirty' : ''}`,
        )
      }
      if (plugin.release) {
        console.log(
          `    ${mark(plugin.release.matches && !plugin.release.stale)} release/${plugin.release.zip}  dist ${String(plugin.release.distHash).slice(0, 12)}${plugin.release.stale ? '（过期）' : ''}`,
        )
      }
    }
  }
  if (problems.length > 0) {
    console.log(`\n${problems.length} 个问题：`)
    for (const problem of problems) console.log(`  - ${problem}`)
    process.exitCode = 1
  } else {
    console.log('\n四处指纹一致')
  }
}

if (asJson && problems.length > 0) process.exitCode = 1
