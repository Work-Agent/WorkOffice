// Commit B 生产版 Direct Reader 的 Rust 语义/损坏夹具测试：
// 通过 benchmark crate 的 cfg(test) harness 只读纳入 production
// `rust/xlsx-engine/direct_reader.rs` 与 `chunks.rs`，验证：
//   1. 边界/跨 chunk/稀疏/六种列类型/选项矩阵与 C0 的 XRB1 字节一致；
//   2. C0 拒绝的损坏 XCH2（窗口外 UTF-8 / formula / array_ref / rich JSON /
//      未选中中间列 / trailing / truncated / invalid offsets）Direct Reader
//      同样以 SidecarError::Io 类别拒绝；
//   3. 非单调行、递减 offset、截断 header/directory 等不安全布局结构化拒绝。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = join(root, 'benchmarks/xlsx-materialization/rust/Cargo.toml')
const sourcePath = join(root, 'rust/xlsx-engine/direct_reader.rs')

const cargoCheck = spawnSync('cargo', ['--version'], { encoding: 'utf8' })
const hasCargo = cargoCheck.status === 0

test('生产 Direct Reader：无 panic / 静默截断原语静态检查', async () => {
  const source = await readFile(sourcePath, 'utf8')
  const code = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
  assert.equal(code.includes('.expect('), false, 'direct_reader.rs 不得含 .expect(')
  assert.equal(code.includes('debug_assert!'), false, 'direct_reader.rs 不得含 debug_assert!')
  assert.equal(code.includes('.unwrap('), false, 'direct_reader.rs 不得含 .unwrap(')
  assert.equal(/\bas\s+(u32|usize|u16|u64)\b/.test(code), false, 'direct_reader.rs 不得静默截断整数 as u32/usize/u16/u64')
})

test(
  '生产 Direct Reader：边界 parity + 损坏/布局错误语义（Rust cargo test）',
  { skip: !hasCargo },
  async () => {
    const result = spawnSync(
      'cargo',
      ['test', '--quiet', '--manifest-path', manifest, '--lib', 'production_direct_reader'],
      { encoding: 'utf8', timeout: 180_000 },
    )
    assert.equal(
      result.status,
      0,
      `cargo test 失败：\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    )
    assert.match(result.stdout ?? '', /6 passed/)
  },
)
