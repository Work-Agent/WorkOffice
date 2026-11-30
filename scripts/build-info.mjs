/**
 * 构建指纹：回答「这份 dist 是哪份源码、有没有脏、内容是不是这份」。
 *
 * 为什么不用 `vendor/genoffice` 的 commit 当指纹：PDF 插件根本不 import
 * GenOffice（见 packages/pdf/vite.config.ts 顶部注释），那个字段对本插件零信息。
 * 而且 dist/ 与 release/ 都在 .gitignore 里，产物只能靠内容哈希自证。
 *
 * 写进 dist/build.json：
 *   version      插件版本（必须跟着行为变化涨）
 *   repoCommit   本仓库 HEAD
 *   dirty        工作树有未提交改动（脏树不许发版）
 *   vendorCommit vendor/genoffice 的 HEAD
 *   vendorUsed   本插件是否真的 import 了 GenOffice
 *   distHash     排除 build.json / shared/ 之后的 dist 内容哈希
 *   builtAt      构建时间
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'

export const BUILD_INFO_FILE = 'build.json'

/** 与产物身份无关、不进安装包的文件：算哈希时跳过，避免自我指涉。 */
const SKIP_PREFIXES = ['shared/', 'build.json', '.build-test.json']

function skip(relPath) {
  const posix = relPath.replaceAll('\\', '/')
  return SKIP_PREFIXES.some((prefix) => posix === prefix || posix.startsWith(prefix))
}

function git(repoRoot, args) {
  try {
    return execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

export function gitInfo(repoRoot) {
  const status = git(repoRoot, ['status', '--porcelain', '--untracked-files=no'])
  return {
    repoCommit: git(repoRoot, ['rev-parse', 'HEAD']) || 'unknown',
    dirty: status.length > 0,
    vendorCommit: git(join(repoRoot, 'vendor/genoffice'), ['rev-parse', 'HEAD']) || 'unknown',
  }
}

/** 目录 → [[相对路径, 字节], …]（跳过 build.json 与 shared/）。 */
export function distFiles(distDir) {
  if (!existsSync(distDir)) return []
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) {
        const rel = relative(distDir, file).replaceAll('\\', '/')
        if (!skip(rel)) out.push([rel, readFileSync(file)])
      }
    }
  }
  walk(distDir)
  return out.sort(([a], [b]) => a.localeCompare(b))
}

/** 内容哈希：路径 + 每个文件自己的 sha256，与顺序无关但可复现。 */
export function digestFiles(files) {
  const hash = createHash('sha256')
  const sorted = [...files].sort(([a], [b]) => String(a).localeCompare(String(b)))
  for (const [rel, bytes] of sorted) {
    hash.update(String(rel).replaceAll('\\', '/'))
    hash.update('\0')
    hash.update(createHash('sha256').update(bytes).digest())
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function distDigest(distDir) {
  const files = distFiles(distDir)
  if (files.length === 0) return 'missing'
  return digestFiles(files)
}

/**
 * 写 dist/build.json。
 *
 * 只在**全量构建**调用：`--engine-only` / `--shared-only` 是测试入口，
 * 跑一次测试就把产物指纹改掉会让「跑的是哪份代码」永远对不上。
 */
export function writeBuildInfo({ pkgRoot, repoRoot, vendorUsed = false, file = BUILD_INFO_FILE }) {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const distDir = join(pkgRoot, 'dist')
  const info = {
    name: pkg.name,
    version: pkg.version,
    ...gitInfo(repoRoot),
    vendorUsed,
    distHash: distDigest(distDir),
    builtAt: new Date().toISOString(),
  }
  writeFileSync(join(distDir, file), `${JSON.stringify(info, null, 2)}\n`)
  return info
}

/** 读某个 dist 目录里的 build.json；没有就返回 null。 */
export function readBuildInfo(distDir) {
  const file = join(distDir, BUILD_INFO_FILE)
  if (!existsSync(file) || !statSync(file).isFile()) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
