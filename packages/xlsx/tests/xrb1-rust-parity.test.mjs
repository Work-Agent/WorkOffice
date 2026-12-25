// XRB1 跨语言对拍：
//  1. JS 参考 Encoder 输出 === committed golden .xrb（由 Rust/JS 共同锁定的字节）
//  2. golden .xrb 可被纯 TS Decoder 解码（覆盖 Rust 输出）
//  3. 若本机有 cargo，则实时运行 Rust example 生成帧，逐字节比对并解码。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { buildFixtures, FIXTURE_NAMES, fixtureSpecs } from './helpers/xrb1-fixtures.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixtureDir = join(root, 'tests/fixtures/xrb1')
const cargoManifest = join(root, 'rust/xrb1/Cargo.toml')

const { build } = await import('esbuild')
const built = await build({
  entryPoints: [join(root, 'src/engine/analysis/xrb1.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const xrb1 = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles?.[0]?.text ?? '').toString('base64')}`
)

const descriptorFor = (spec) => {
  if (!spec?.columns) return undefined
  return {
    columns: spec.columns.map((column, ordinal) => ({
      ordinal,
      sourceColumn: column.sourceColumn ?? ordinal,
      name: column.name ?? `c${ordinal}`,
      type: column.type,
      ...(column.system ? { system: column.system } : {}),
    })),
  }
}

test('golden fixtures：JS 参考 Encoder 与提交的 .xrb 逐字节一致 + TS Decoder 可解码', async () => {
  const specs = fixtureSpecs()
  const frames = buildFixtures()
  for (const name of FIXTURE_NAMES) {
    const golden = new Uint8Array(await readFile(join(fixtureDir, `${name}.xrb`)))
    assert.deepEqual(
      frames[name],
      golden,
      `fixture ${name}: JS 参考 Encoder 与 golden 字节不一致`,
    )
    const spec = specs[name]
    const batch = xrb1.decodeXrb1Frame(golden, { descriptor: descriptorFor(spec) })
    if (spec.status === 'error' || spec.status === 'cancelled') {
      assert.equal(batch.status, spec.status)
      assert.equal(batch.done, true)
      assert.equal(batch.rowCount, 0)
      assert.equal(batch.error.code, spec.error.code)
      assert.equal(batch.error.message, spec.error.message)
      continue
    }
    assert.equal(batch.status, 'ok')
    assert.equal(batch.done, spec.last === true)
    assert.equal(batch.sequence, spec.sequence)
    assert.equal(batch.rowOffset, spec.rowOffset)
    assert.equal(batch.columns.length, spec.columns.length)
    assert.equal(batch.rowCount, spec.columns[0]?.values.length ?? 0)
    assert.equal(batch.sideRecords.length, spec.sideRecords?.length ?? 0)
  }
})

test('方向性数值/UTF-8/side table 断言（golden 解码）', async () => {
  const basic = xrb1.decodeXrb1Frame(
    new Uint8Array(await readFile(join(fixtureDir, 'basic.xrb'))),
    { descriptor: descriptorFor(fixtureSpecs().basic) },
  )
  assert.equal(basic.columns[0].values[0], 0.1)
  assert.equal(xrb1.isXrb1CellNull(basic.columns[0], 1), true)
  assert.equal(basic.columns[2].values[1], '')
  assert.equal(xrb1.isXrb1CellNull(basic.columns[2], 1), false)
  assert.equal(basic.columns[3].values[0], 9007199254740993n)
  assert.equal(basic.columns[3].values[1], -9223372036854775808n)
  assert.equal(basic.columns[3].values[2], 9223372036854775807n)
  assert.equal(basic.columns[4].type, 'int64')

  const side = xrb1.decodeXrb1Frame(
    new Uint8Array(await readFile(join(fixtureDir, 'side-table.xrb'))),
    { descriptor: descriptorFor(fixtureSpecs()['side-table']) },
  )
  assert.equal(side.sideRecords.length, 8)
  assert.equal(side.sideRecords[0].aux, '=A1*2')
  assert.equal(
    side.sideRecords[0].flags,
    xrb1.Xrb1FormulaFlags.AuxIsFormulaText |
      xrb1.Xrb1FormulaFlags.CachedValueExists |
      xrb1.Xrb1FormulaFlags.CachedValueExported,
  )
  assert.equal(side.sideRecords[2].aux, '')
  assert.equal(side.sideRecords[5].aux, '=SUM(中文😀)')

  const dense = xrb1.decodeXrb1Frame(
    new Uint8Array(await readFile(join(fixtureDir, 'dense-side.xrb'))),
    { descriptor: descriptorFor(fixtureSpecs()['dense-side']) },
  )
  assert.equal(dense.sideRecords.length, 30)
  assert.ok(dense.sideRecords.filter((record) => record.rowOffset === 0).length >= 5)
  assert.ok(dense.sideRecords.some((record) => record.aux.includes('中文😀')))
})

const cargoCheck = spawnSync('cargo', ['--version'], { encoding: 'utf8' })
const hasCargo = cargoCheck.status === 0

test(
  'Rust 纯 Encoder → 字节与 golden 一致 → TS Decoder 解码一致（实时对拍）',
  { skip: !hasCargo },
  async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'xrb1-rust-'))
    try {
      const result = spawnSync(
        'cargo',
        [
          'run',
          '--quiet',
          '--manifest-path',
          cargoManifest,
          '--example',
          'encode_fixtures',
          '--',
          outDir,
        ],
        { encoding: 'utf8', timeout: 120_000 },
      )
      assert.equal(
        result.status,
        0,
        `cargo run encode_fixtures 失败：${result.stderr || result.stdout}`,
      )
      const specs = fixtureSpecs()
      for (const name of FIXTURE_NAMES) {
        const rustBytes = new Uint8Array(await readFile(join(outDir, `${name}.xrb`)))
        const golden = new Uint8Array(await readFile(join(fixtureDir, `${name}.xrb`)))
        assert.deepEqual(rustBytes, golden, `Rust 输出与 golden 不一致：${name}`)
        const batch = xrb1.decodeXrb1Frame(rustBytes, {
          descriptor: descriptorFor(specs[name]),
        })
        if (specs[name].status === 'error' || specs[name].status === 'cancelled') {
          assert.equal(batch.status, specs[name].status)
        } else {
          assert.equal(batch.status, 'ok')
          assert.equal(batch.rowCount, specs[name].columns[0]?.values.length ?? 0)
        }
      }
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined)
    }
  },
)
