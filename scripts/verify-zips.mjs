#!/usr/bin/env node
// ─── 发布前最后一道闸：校验 release/*.zip ──────────────────────────────
//
// 用 node 读 zip（fflate）而不是 shell + unzip，原因：
//   1. `unzip -l "$ZIP" | grep -q ...` 在 `set -o pipefail` 下是真 bug：
//      grep -q 命中即退 → unzip 后续 write 拿到 SIGPIPE(141) → pipefail 让整步失败。
//      列表小的时候还会时红时绿，非常难查。
//   2. sha256 从"格式检查"升级成"内容比对"（以前只 grep 了 64 位十六进制）。
//   3. 少一个系统依赖（unzip），本地/CI 行为一致。
//
// 校验内容：
//   · 每个插件的 zip 与 .sha256 都在，且 sha256 就是该 zip 的哈希
//   · 条目齐全：package.json / dist/engine.js / dist/page/index.html / skills/**
//   · xlsx 额外要求 dist/xlsx-engine.wasm + .json、dist/wasm-worker.mjs、
//     dist/duckdb/*（manifest 版本/体积/sha256 与字节一致）以及 NOTICE / LICENSE / third-party/
//   · 包内 package.json：id / version 对得上，且没有 dependencies / devDependencies
//   · 不带 node_modules/、不带 dist/shared/**（那是测试入口，不进安装包）
//
// 用法：node scripts/verify-zips.mjs [--dir release] [--allow-dirty] [--only id1,id2]

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { digestFiles } from './build-info.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const allowDirty = argv.includes('--allow-dirty')
const onlyIndex = argv.indexOf('--only')
const onlyArg = onlyIndex >= 0 ? argv[onlyIndex + 1] : undefined
const dirIndex = argv.indexOf('--dir')
const releaseDir = dirIndex >= 0 ? resolve(argv[dirIndex + 1]) : join(root, 'release')

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const mb = (bytes) => `${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB`

/** 需要在 zip 里出现的精确条目。 */
const REQUIRED_ENTRIES = ['package.json', 'dist/engine.js', 'dist/page/index.html', 'dist/build.json']
const FORBIDDEN_PREFIXES = ['node_modules/', 'dist/shared/']
const XLSX_ENTRIES = [
  'dist/xlsx-engine.wasm',
  'dist/xlsx-engine.json',
  'dist/wasm-worker.mjs',
  'dist/duckdb/manifest.json',
  'dist/duckdb/duckdb-node.cjs',
  'dist/duckdb/duckdb-node-mvp.worker.cjs',
  'dist/duckdb/duckdb-mvp.wasm',
  'NOTICE',
  'LICENSE',
  'third-party/duckdb-wasm-LICENSE.txt',
  'third-party/apache-arrow-LICENSE.txt',
  'third-party/apache-arrow-NOTICE.txt',
  'third-party/genoffice-NOTICE.txt',
  'third-party/rust-crates.txt',
]
const DUCKDB_FILES = [
  'duckdb-node.cjs',
  'duckdb-node-mvp.worker.cjs',
  'duckdb-mvp.wasm',
]

const failures = []

function fail(label, message) {
  failures.push(`${label}: ${message}`)
  console.error(`✗ ${label}: ${message}`)
}

function pluginManifests() {
  const packagesDir = join(root, 'packages')
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const path = join(packagesDir, entry.name, 'package.json')
      if (!existsSync(path)) return null
      const pkg = JSON.parse(readFileSync(path, 'utf8'))
      const id = pkg.workstudio?.id
      return id ? { id, version: pkg.version, pkg } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id))
}

function verifyOne({ id, version, pkg: sourcePkg }) {
  const label = `${id}-${version}.zip`
  const zipPath = join(releaseDir, label)
  const shaPath = `${zipPath}.sha256`

  if (!existsSync(zipPath)) return fail(label, `缺文件（先跑 pnpm pack:plugins）：${zipPath}`)
  if (!existsSync(shaPath)) return fail(label, `缺文件：${shaPath}`)

  const bytes = readFileSync(zipPath)
  const actual = sha256(bytes)

  // sha256 内容比对：以前只校验"是不是 64 位十六进制"，写错了也能过。
  const declared = readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0].toLowerCase()
  if (declared !== actual) fail(label, `sha256 不匹配（清单 ${declared.slice(0, 12)}… / 实际 ${actual.slice(0, 12)}…）`)

  let entries
  try {
    entries = unzipSync(new Uint8Array(bytes))
  } catch (error) {
    return fail(label, `不是合法 zip：${error instanceof Error ? error.message : error}`)
  }

  const names = Object.keys(entries)
  const has = (name) => names.includes(name)

  for (const name of REQUIRED_ENTRIES)
    if (!has(name)) fail(label, `缺条目 ${name}`)
  if (!names.some((name) => name.startsWith('skills/'))) fail(label, '缺 skills/（清单声明了 skills，缺目录宿主会静默跳过）')
  for (const prefix of FORBIDDEN_PREFIXES) {
    const hit = names.find((name) => name.startsWith(prefix))
    if (hit) fail(label, `不该包含 ${hit}`)
  }
  if (id === 'xlsx') {
    for (const name of XLSX_ENTRIES) if (!has(name)) fail(label, `缺条目 ${name}（否则发的是降级/缺依赖包）`)
    if (has('NOTICE')) {
      const notice = new TextDecoder().decode(entries['NOTICE'])
      for (const token of ['DuckDB-Wasm', 'Apache Arrow', 'xlsx-engine WASM'])
        if (!notice.includes(token)) fail(label, `NOTICE 缺少第三方声明：${token}`)
    }
    if (has('dist/duckdb/manifest.json')) {
      const manifest = JSON.parse(
        new TextDecoder().decode(entries['dist/duckdb/manifest.json']),
      )
      const expected = sourcePkg?.dependencies?.['@duckdb/duckdb-wasm']
      const expectedVersion = expected ? String(expected).replace(/^[^0-9]*/, '') : null
      if (expectedVersion && manifest.version !== expectedVersion)
        fail(label, `duckdb manifest 版本 ${manifest.version} ≠ package.json ${expectedVersion}`)
      for (const name of DUCKDB_FILES) {
        const entryName = `dist/duckdb/${name}`
        const declared = manifest.files?.[name]
        if (!declared) {
          fail(label, `duckdb manifest 缺 ${name}`)
          continue
        }
        if (!has(entryName)) continue
        const bytes = entries[entryName]
        if (declared.size !== bytes.byteLength)
          fail(label, `duckdb ${name} 体积与 manifest 不一致（${declared.size} vs ${bytes.byteLength}）`)
        if (declared.sha256 !== sha256(bytes))
          fail(
            label,
            `duckdb ${name} sha256 与 manifest 不一致（清单 ${String(declared.sha256).slice(0, 12)}… / 实际 ${sha256(bytes).slice(0, 12)}…）`,
          )
      }
      const extra = Object.keys(manifest.files ?? {}).filter((name) => !DUCKDB_FILES.includes(name))
      if (extra.length) fail(label, `duckdb manifest 含未校验条目：${extra.join(', ')}`)
    }
    if (has('dist/xlsx-engine.wasm') && has('dist/xlsx-engine.json')) {
      const manifest = JSON.parse(new TextDecoder().decode(entries['dist/xlsx-engine.json']))
      const wasmSha = sha256(entries['dist/xlsx-engine.wasm'])
      if (manifest.sha256 !== wasmSha)
        fail(
          label,
          `wasm 与清单 sha256 不一致（清单 ${String(manifest.sha256).slice(0, 12)}… / 实际 ${wasmSha.slice(0, 12)}…）`,
        )
      if (manifest.size !== entries['dist/xlsx-engine.wasm'].byteLength)
        fail(label, `wasm 与清单体积不一致（${manifest.size} vs ${entries['dist/xlsx-engine.wasm'].byteLength}）`)
    }
  }

  if (has('package.json')) {
    const pkg = JSON.parse(new TextDecoder().decode(entries['package.json']))
    if (pkg.workstudio?.id !== id) fail(label, `包内 manifest id 是 ${pkg.workstudio?.id}，期望 ${id}`)
    if (pkg.version !== version) fail(label, `包内版本是 ${pkg.version}，期望 ${version}`)
    if (pkg.dependencies) fail(label, '包内 manifest 不该带 dependencies（运行时依赖必须已 bundle）')
    if (pkg.devDependencies) fail(label, '包内 manifest 不该带 devDependencies')
  }

  // 产物溯源：版本号不够（同一版本号可以被反复重打包），要用提交 + 内容哈希。
  if (has('dist/build.json')) {
    const info = JSON.parse(new TextDecoder().decode(entries['dist/build.json']))
    if (info.version !== version)
      fail(label, `build.json 版本是 ${info.version}，期望 ${version}`)
    if (info.dirty && !allowDirty) fail(label, 'build.json 记录的是脏树构建（dirty=true），不能发版')
    if (!info.repoCommit || info.repoCommit === 'unknown')
      fail(label, 'build.json 缺 repoCommit（无法定位源码）')
    const distEntries = Object.entries(entries)
      .filter(([name]) => name.startsWith('dist/'))
      .filter(([name]) => !name.startsWith('dist/shared/'))
      .filter(([name]) => name !== 'dist/build.json' && name !== 'dist/.build-test.json')
      .map(([name, bytes]) => [name.slice('dist/'.length), bytes])
    const actualDist = digestFiles(distEntries)
    if (info.distHash !== actualDist)
      fail(
        label,
        `distHash 与包内容不一致（记录 ${String(info.distHash).slice(0, 12)}… / 实际 ${actualDist.slice(0, 12)}…）`,
      )

    // pack 写的清单：zip 名只带版本号，溯源信息（提交 / 内容哈希）在这里。
    const manifestPath = `${zipPath.replace(/\.zip$/, '')}.manifest.json`
    if (!existsSync(manifestPath)) {
      fail(label, '缺 .manifest.json（先跑 pnpm pack:plugins，不要手写 zip）')
    } else {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.sha256 !== actual) fail(label, `manifest.sha256 与 zip 不一致`)
      if (manifest.version !== version) fail(label, `manifest.version 是 ${manifest.version}`)
      if (manifest.distHash !== info.distHash)
        fail(label, 'manifest.distHash 与包内 build.json 不一致（zip 与清单不是同一产物）')
    }
  }

  const ok = !failures.some((entry) => entry.startsWith(`${label}:`))
  console.log(`${ok ? '✓' : '✗'} ${label.padEnd(24)} ${String(names.length).padStart(4)} 个条目  ${mb(bytes)}`)
}

let plugins = pluginManifests()
if (onlyArg) {
  const wanted = onlyArg.split(',').map((id) => id.trim()).filter(Boolean)
  for (const id of wanted)
    if (!plugins.some((plugin) => plugin.id === id))
      fail('args', `没有这个插件：${id}`)
  plugins = plugins.filter((plugin) => wanted.includes(plugin.id))
}
if (plugins.length === 0) {
  console.error('✗ 没找到任何带 workstudio.id 的插件')
  process.exit(1)
}
if (!existsSync(releaseDir) || !statSync(releaseDir).isDirectory()) {
  console.error(`✗ release 目录不存在：${releaseDir}（先跑 pnpm pack:plugins）`)
  process.exit(1)
}

for (const plugin of plugins) verifyOne(plugin)

if (failures.length > 0) {
  console.error(`\n${failures.length} 项未通过`)
  process.exit(1)
}
console.log(`\n全部通过：${plugins.length} 个插件 zip`)
