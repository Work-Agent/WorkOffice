#!/usr/bin/env node
// XCH2 Direct Column Reader PoC runner.
// 用法：
//   node packages/xlsx/benchmarks/xlsx-materialization/scripts/run-column-reader-poc.mjs \
//     --rows 500000 --cols 20 --dataset mixed --warmup 3 --runs 10 \
//     --validate-all --out packages/xlsx/benchmarks/xlsx-materialization/results/poc-500k-mixed.json
//   ... --alloc-profile ...  # 独立分配统计构建（会干扰计时，勿作正式性能成绩）

import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const crateDir = resolve(here, '../rust')
const argv = process.argv.slice(2)
let allocProfile = false
const forwarded = []
const pathFlags = new Set(['--out', '--fixture-dir'])
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--alloc-profile') {
    allocProfile = true
    continue
  }
  if (pathFlags.has(arg) && argv[index + 1] && !argv[index + 1].startsWith('--')) {
    forwarded.push(arg, resolve(process.cwd(), argv[index + 1]))
    index += 1
    continue
  }
  forwarded.push(arg)
}
const cargoArgs = [
  'run',
  '--release',
  '--offline',
  ...(allocProfile ? ['--features', 'alloc-count'] : []),
  '--',
  ...forwarded,
]
const result = spawnSync(process.env.CARGO || 'cargo', cargoArgs, {
  cwd: crateDir,
  stdio: 'inherit',
})
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
