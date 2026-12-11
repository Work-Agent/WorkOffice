import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// video-export/timeline.ts is pure but lives in editor code; bundle it to ESM so
// the schedule math can be checked without WebCodecs or the renderer.
const entry = fileURLToPath(new URL('../src/editor/video-export/timeline.ts', import.meta.url))
const [bundle] = (
  await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, platform: 'neutral' })
).outputFiles
const tl = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.text, 'utf8').toString('base64')
)

const { STEP_GAP_MS, ANIM_HOLD_MS, TRANSITION_MS, buildTimeline, totalDurationMs, segmentAt, animCursorAt } =
  tl

const step = (auto, totalMs) => ({ auto, totalMs })

test('a slide without transitions or animations runs for its dwell time', () => {
  const segs = buildTimeline(
    [{ index: 0, transition: 'none', advanceMs: null, narrationMs: 0, steps: [] }],
    { defaultSlideMs: 5000, useTimings: true },
  )
  assert.equal(segs.length, 1)
  assert.equal(segs[0].startMs, 0)
  assert.equal(segs[0].durationMs, 5000)
  assert.equal(segs[0].transition, null)
  assert.equal(segs[0].transitionMs, 0)
})

test('transitions add their length and come before animation steps', () => {
  const segs = buildTimeline(
    [{ index: 3, transition: 'wipe', advanceMs: 1000, narrationMs: 0, steps: [step(false, 400)] }],
    { defaultSlideMs: 5000, useTimings: true },
  )
  const s = segs[0]
  assert.equal(s.transition, 'wipe')
  assert.equal(s.transitionMs, TRANSITION_MS.wipe)
  // first click-driven step waits one gap after the transition
  assert.equal(s.stepStartsMs[0], TRANSITION_MS.wipe + STEP_GAP_MS)
  // animation tail holds the end state before the slide may end
  const animEnd = s.stepStartsMs[0] + 400 + ANIM_HOLD_MS
  assert.equal(s.durationMs, animEnd)
  assert.equal(s.index, 3)
})

test('a first auto step starts right after the transition without a gap', () => {
  const segs = buildTimeline(
    [{ index: 0, transition: 'fade', advanceMs: 600, narrationMs: 0, steps: [step(true, 300)] }],
    { defaultSlideMs: 5000, useTimings: true },
  )
  assert.equal(segs[0].stepStartsMs[0], TRANSITION_MS.fade)
})

test('useTimings honors saved advance times and narration length', () => {
  const slides = [
    { index: 0, transition: 'none', advanceMs: 1500, narrationMs: 4000, steps: [] },
  ]
  const withTimings = buildTimeline(slides, { defaultSlideMs: 5000, useTimings: true })
  assert.equal(withTimings[0].durationMs, 4000)
  const withoutTimings = buildTimeline(slides, { defaultSlideMs: 5000, useTimings: false })
  assert.equal(withoutTimings[0].durationMs, 5000)
})

test('random transitions resolve deterministically from the slide slot', () => {
  const a = buildTimeline(
    [{ index: 0, transition: 'random', advanceMs: null, narrationMs: 0, steps: [] }],
    { defaultSlideMs: 1000, useTimings: false },
  )
  const b = buildTimeline(
    [{ index: 0, transition: 'random', advanceMs: null, narrationMs: 0, steps: [] }],
    { defaultSlideMs: 1000, useTimings: false },
  )
  assert.equal(a[0].transition, b[0].transition)
  assert.notEqual(a[0].transition, null)
})

test('segments chain end to end and segmentAt finds boundaries', () => {
  const segs = buildTimeline(
    [
      { index: 0, transition: 'none', advanceMs: null, narrationMs: 0, steps: [] },
      { index: 1, transition: 'none', advanceMs: null, narrationMs: 0, steps: [] },
      { index: 2, transition: 'none', advanceMs: null, narrationMs: 0, steps: [] },
    ],
    { defaultSlideMs: 1000, useTimings: false },
  )
  assert.deepEqual(segs.map((s) => s.startMs), [0, 1000, 2000])
  assert.equal(totalDurationMs(segs), 3000)
  assert.equal(segmentAt(segs, 0).index, 0)
  assert.equal(segmentAt(segs, 999).index, 0)
  assert.equal(segmentAt(segs, 1000).index, 1)
  assert.equal(segmentAt(segs, 2999).index, 2)
  // past the end the last slide stays on screen
  assert.equal(segmentAt(segs, 99999).index, 2)
})

test('animCursorAt reports the playing step and rests between or after steps', () => {
  const [seg] = buildTimeline(
    [{ index: 0, transition: 'none', advanceMs: 3000, narrationMs: 0, steps: [step(false, 400), step(false, 600)] }],
    { defaultSlideMs: 5000, useTimings: true },
  )
  const s0 = seg.stepStartsMs[0]
  const s1 = seg.stepStartsMs[1]
  // waiting for the first click
  assert.deepEqual(animCursorAt(seg, s0 - 1), { played: 0, activeMs: null })
  // inside the first step
  assert.deepEqual(animCursorAt(seg, s0 + 100), { played: 0, activeMs: 100 })
  // between the steps
  assert.deepEqual(animCursorAt(seg, s0 + 400 + 10), { played: 1, activeMs: null })
  // inside the second step
  assert.deepEqual(animCursorAt(seg, s1 + 50), { played: 1, activeMs: 50 })
  // after the last step
  assert.deepEqual(animCursorAt(seg, s1 + 600 + 1), { played: 2, activeMs: null })
})
