import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// Both seams are pure (no DOM / WebCodecs); bundle them to ESM and exercise the
// fallbacks the plugin relies on when the host lacks a capability.
const bundleOf = async (relative) => {
  const entry = fileURLToPath(new URL(relative, import.meta.url))
  const [bundle] = (
    await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
  ).outputFiles
  return import('data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64'))
}

const { callHost } = await bundleOf('../src/shared/host-bridge.ts')
const { assembleVideo, videoFileName } = await bundleOf('../src/shared/video-file.ts')

const bridgeOf = (command) => ({ command })

test('callHost returns null when the bridge or command is missing', async () => {
  assert.equal(await callHost(undefined, 'shell', 'native', 'print'), null)
  assert.equal(await callHost({}, 'shell', 'native', 'print'), null)
  assert.equal(await callHost(null, 'shell', 'native', 'print'), null)
})

test('callHost returns null when the host denies or throws', async () => {
  const denied = bridgeOf(async () => ({ ok: false, error: { message: 'denied' } }))
  assert.equal(await callHost(denied, 'shell', 'native', 'listPrinters'), null)
  const broken = bridgeOf(async () => {
    throw new Error('ipc down')
  })
  assert.equal(await callHost(broken, 'shell', 'native', 'listPrinters'), null)
  const empty = bridgeOf(async () => null)
  assert.equal(await callHost(empty, 'shell', 'native', 'listPrinters'), null)
})

test('callHost passes the address through and returns data on ok', async () => {
  const calls = []
  const bridge = bridgeOf(async (...args) => {
    calls.push(args)
    return { ok: true, data: { ok: true } }
  })
  const result = await callHost(bridge, 'shell', 'native', 'print', { html: '<p>x</p>' })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(calls, [['shell', 'native', 'print', { html: '<p>x</p>' }]])
})

test('assembleVideo honours byte offsets and out-of-order chunks', () => {
  const bytes = assembleVideo([
    { position: 2, data: new Uint8Array([3, 4]) },
    { position: 0, data: new Uint8Array([1, 2]) },
  ])
  assert.deepEqual([...bytes], [1, 2, 3, 4])
})

test('assembleVideo handles gaps, overlaps and empty input', () => {
  const withGap = assembleVideo([{ position: 3, data: new Uint8Array([9]) }])
  assert.equal(withGap.length, 4)
  assert.deepEqual([...withGap], [0, 0, 0, 9])
  const overlapped = assembleVideo([
    { position: 0, data: new Uint8Array([1, 2, 3]) },
    { position: 1, data: new Uint8Array([8]) },
  ])
  assert.deepEqual([...overlapped], [1, 8, 3])
  assert.equal(assembleVideo([]).length, 0)
})

test('videoFileName takes the basename and falls back for empty paths', () => {
  assert.equal(videoFileName('C:\\Users\\me\\deck.mp4'), 'deck.mp4')
  assert.equal(videoFileName('/tmp/pitch 2026.mp4'), 'pitch 2026.mp4')
  assert.equal(videoFileName(''), 'slides.mp4')
  assert.equal(videoFileName('C:\\'), 'slides.mp4')
})
