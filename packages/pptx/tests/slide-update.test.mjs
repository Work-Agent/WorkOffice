import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'

// slide-update.ts 是纯逻辑，没有运行时依赖；用 esbuild 单独打包后测试，
// 避免为了一个 55 行模块去构建整个引擎。
const dir = mkdtempSync(join(tmpdir(), 'pptx-slide-update-'))
const outfile = join(dir, 'slide-update.mjs')
await esbuild({
  entryPoints: [fileURLToPath(new URL('../src/shared/slide-update.ts', import.meta.url))],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'silent',
})
const { setDeckRefresh, tryMergeSlideUpdate, mergeSlideUpdate, mergeBroadcastUpdate } = await import(
  `file://${outfile.replace(/\\/g, '/')}`
)
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const slide = (partPath, marker = '') => ({ partPath, marker })

test('tryMergeSlideUpdate merges changed pages into the current order', () => {
  const current = [slide('s1', 'old'), slide('s2'), slide('s3')]
  const merged = tryMergeSlideUpdate(current, {
    order: ['s1', 's2', 's3', 's4'],
    slides: [slide('s1', 'new'), slide('s4')],
  })
  assert.deepEqual(
    merged?.map((s) => s.partPath),
    ['s1', 's2', 's3', 's4'],
  )
  assert.equal(merged?.[0].marker, 'new')
})

test('tryMergeSlideUpdate returns null when order names an unknown page', () => {
  assert.equal(
    tryMergeSlideUpdate([slide('s1')], { order: ['s1', 'missing'], slides: [] }),
    null,
  )
})

test('mergeSlideUpdate falls back to refreshDeck when a page is missing', async () => {
  const current = [slide('s1')]
  let refreshed = 0
  setDeckRefresh(() => {
    refreshed += 1
  })
  const merged = mergeSlideUpdate(current, { order: ['s1', 'new'], slides: [] })
  assert.equal(merged, current)
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(refreshed, 1)
  setDeckRefresh(null)
})

test('mergeBroadcastUpdate refreshes for a full resync or unknown page', async () => {
  let refreshed = 0
  const refresh = () => {
    refreshed += 1
  }
  assert.equal(mergeBroadcastUpdate(null, { order: ['s1'], slides: [slide('s1')] }, refresh), null)
  const kept = mergeBroadcastUpdate(
    [slide('s1')],
    { order: ['s1', 'new'], slides: [] },
    refresh,
  )
  assert.deepEqual(
    kept?.map((s) => s.partPath),
    ['s1'],
  )
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(refreshed, 2)
})

test('mergeBroadcastUpdate merges a partial update with known pages', () => {
  const current = [slide('s1', 'old'), slide('s2')]
  const merged = mergeBroadcastUpdate(
    current,
    { order: ['s2', 's1'], slides: [slide('s1', 'new')] },
    () => {},
  )
  assert.deepEqual(
    merged?.map((s) => s.partPath),
    ['s2', 's1'],
  )
  assert.equal(merged?.[1].marker, 'new')
})
