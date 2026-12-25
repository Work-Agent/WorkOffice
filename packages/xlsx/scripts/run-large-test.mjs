/**
 * 独立大文件 gated 测试入口：
 *   pnpm --filter @workstudio/plugin-xlsx test:large
 * 启用 XLSX_LARGE_TEST=1 运行 tests/large-file-perf.test.mjs；
 * 可选 XLSX_LARGE_ROWS / XLSX_LARGE_COLS 覆盖规模。
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const result = spawnSync(
  process.execPath,
  ['--test', 'tests/large-file-perf.test.mjs'],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, XLSX_LARGE_TEST: '1' },
  },
)
process.exit(result.status ?? 1)
