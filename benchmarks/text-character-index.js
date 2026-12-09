#!/usr/bin/env node
/**
 * Unified character-index acceptance benchmark for long YText documents.
 *
 * The canonical index space is UTF-16 code units — exactly the space used by
 * JavaScript strings (`s[i]`, `s.slice`, `s.split('')`), by `YNode#length` /
 * `Item#length` (`ContentString#getLength` returns `str.length`) and by DOM
 * `Range`/`Text` offsets. Every read path (`YNode#get`, `YNode#slice`,
 * `YNode#toString`, `YNode#toDelta`) must address the same index, including
 * around surrogate pairs (emoji), after deletions/fragmentation and out of
 * bounds.
 *
 * Acceptance targets (from the task):
 *   - average single read  < 2 µs
 *   - 800 reads per frame  <= 3 ms
 *   - 20 000 reads under a 32 MB heap cap trigger <= 50 GC events
 *
 * Run:
 *   node --expose-gc --max-old-space-size=32 benchmarks/text-character-index.js
 *   npm run bench:text-index
 *
 * Environment overrides (used by quick local checks):
 *   DOC_UNITS, READS, FRAMES
 */

import * as Y from '../src/index.js'
import { PerformanceObserver, performance } from 'node:perf_hooks'
import v8 from 'node:v8'

const DOC_UNITS = Number(process.env.DOC_UNITS ?? 120_000)
const READS = Number(process.env.READS ?? 20_000)
const FRAME_CALLS = 800
const FRAMES = Number(process.env.FRAMES ?? 120)

const PER_READ_LIMIT_NS = 2_000
const FRAME_LIMIT_MS = 3
const GC_LIMIT = 50

/**
 * Deterministic PRNG so before/after runs issue identical access patterns.
 * @param {number} seed
 */
const mulberry32 = seed => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Count GC events through the perf_hooks `gc` entry type.
 */
const gcObserver = (() => {
  let events = 0
  let durationMs = 0
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      events++
      durationMs += entry.duration
    }
  })
  observer.observe({ entryTypes: ['gc'] })
  return {
    snapshot: () => ({ count: events, durationMs }),
    async flush () {
      await sleep(120)
      observer.disconnect()
    }
  }
})()

/**
 * Flatten a `YNode#toDelta()` result to plain text (the export read path).
 * @param {any} delta
 * @return {string}
 */
const flattenDeltaText = delta => {
  let out = ''
  for (const op of delta.children) {
    if (typeof op.insert === 'string') {
      out += op.insert
    }
  }
  return out
}

/**
 * Apply a code-unit-indexed edit to a native string. Both the Yjs doc and this
 * reference string receive the same operations, so they must stay index-aligned.
 * @param {string} text
 * @param {number} index
 * @param {number} length
 * @param {string} [insert]
 * @return {string}
 */
const editNative = (text, index, length, insert = '') =>
  text.slice(0, index) + insert + text.slice(index + length)

/**
 * Build the long edited/fragmented document and its native reference text.
 * @return {{ ytext: any, expected: string, length: number }}
 */
const buildDocument = () => {
  // Mix ASCII, BMP (CJK) and supplementary characters (surrogate pairs / ZWJ).
  const pattern = 'aAbBcC0123中文字😀👩‍💻🎉'
  const repeats = Math.ceil(DOC_UNITS / pattern.length)
  let expected = pattern.repeat(repeats)

  const doc = new Y.Doc({ gc: false })
  const ytext = doc.get('article')
  ytext.insert(0, expected)

  /**
   * Find a complete marker at/after a proportional position, falling back to
   * its first occurrence so the workload also works for small DOC_UNITS.
   * @param {string} marker
   * @param {number} fraction
   * @return {number}
   */
  const findMarkerIndex = (marker, fraction) => {
    const from = Math.min(expected.length - marker.length, Math.floor(expected.length * fraction))
    const idx = expected.indexOf(marker, Math.max(0, from))
    return idx >= 0 ? idx : expected.indexOf(marker)
  }

  // Edits at whole-character boundaries; every operation is applied to both
  // the CRDT text and the native reference string using code-unit indices.
  const applyEdit = edit => {
    edit()
  }
  applyEdit(() => {
    const idx = findMarkerIndex('😀', 0.02)
    ytext.delete(idx, 2)
    expected = editNative(expected, idx, 2)
  })
  applyEdit(() => {
    const idx = findMarkerIndex('中文', 0.35)
    ytext.delete(idx, 2)
    expected = editNative(expected, idx, 2)
  })
  applyEdit(() => {
    const idx = findMarkerIndex('👩‍💻', 0.2)
    ytext.delete(idx, 5)
    expected = editNative(expected, idx, 5)
  })
  applyEdit(() => {
    const idx = Math.min(1_000, expected.length)
    ytext.insert(idx, 'INSERTED-段')
    expected = editNative(expected, idx, 0, 'INSERTED-段')
  })
  applyEdit(() => {
    const idx = Math.min(5_000, expected.length)
    ytext.insert(idx, '🎉🎊')
    expected = editNative(expected, idx, 0, '🎉🎊')
  })
  applyEdit(() => {
    const idx = Math.min(12_000, expected.length - 7)
    ytext.delete(idx, 7)
    expected = editNative(expected, idx, 7)
  })

  return { ytext, expected, length: expected.length }
}

/**
 * Verify all read paths agree with native string indexing on one index space.
 * @param {string} label
 * @param {any} ytext
 * @param {string} expected
 */
const assertUnifiedReads = (label, ytext, expected) => {
  const fail = message => {
    throw new Error(`[${label}] index mismatch: ${message}`)
  }

  if (ytext.length !== expected.length) {
    fail(`length ${ytext.length} !== string length ${expected.length}`)
  }
  if (ytext.toString() !== expected) {
    fail('toString() diverged from the reference text')
  }
  if (flattenDeltaText(ytext.toDelta()) !== expected) {
    fail('toDelta() export diverged from the reference text')
  }

  // Reading 1: single code-unit access — including one past the end and -1.
  const boundaryIndexes = new Set([0, 1, expected.length - 1, expected.length, expected.length + 1, -1, -2])
  for (let i = 0; i < expected.length; i++) {
    const code = expected.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      boundaryIndexes.add(i)
      boundaryIndexes.add(i + 1)
    }
  }
  for (const index of boundaryIndexes) {
    const actual = ytext.get(index)
    const wanted = expected[index]
    if (actual !== wanted) {
      fail(`get(${index}) = ${JSON.stringify(actual)} but string[${index}] = ${JSON.stringify(wanted)}`)
    }
  }
  // Full exhaustive get pass on the small fixture is done in the unit tests;
  // here sample every 97th index plus all surrogate boundaries on the big doc.
  for (let i = 0; i < expected.length; i += 97) {
    if (ytext.get(i) !== expected[i]) fail(`get(${i}) sampled mismatch`)
  }

  // Reading 2: range slices — normal, emoji-boundary, negative and out of bounds.
  const ranges = [
    [0, expected.length],
    [0, 0],
    [0, 1],
    [1, 4],
    [-4, -1],
    [-100, -1],
    [-999_999, 999_999],
    [expected.length + 5, expected.length + 10],
    [expected.length + 10, expected.length + 20],
    [5, 2],
    [-1, -1],
    [expected.length - 3, expected.length]
  ]
  for (let i = 0; i < expected.length; i += 5003) {
    ranges.push([i, Math.min(expected.length, i + 17)])
  }
  for (const [start, end] of ranges) {
    const sliced = ytext.slice(start, end)
    const joined = sliced.join('')
    const wantedJoined = expected.slice(start, end)
    if (joined !== wantedJoined) {
      fail(`slice(${start},${end}).join() = ${JSON.stringify(joined)} vs ${JSON.stringify(wantedJoined)}`)
    }
    const wantedArray = wantedJoined.split('')
    if (sliced.length !== wantedArray.length || sliced.some((ch, i) => ch !== wantedArray[i])) {
      fail(`slice(${start},${end}) array differs from String#split('')`)
    }
  }
}

/**
 * Small deterministic fixture mirroring the task's emoji/deletion cases, with
 * an exhaustive parity check over every index and every range.
 */
const checkFixture = () => {
  const source = 'ab😀cd👩‍💻ef'
  const doc = new Y.Doc({ gc: false })
  const ytext = doc.get('article')
  ytext.insert(0, source)

  for (let index = 0; index < source.length; index++) {
    if (ytext.get(index) !== source[index]) throw new Error(`fixture get(${index}) mismatch`)
  }
  if (ytext.get(source.length) !== undefined) throw new Error('fixture get(length) must be undefined')
  if (ytext.get(-1) !== undefined) throw new Error('fixture get(-1) must be undefined')
  if (ytext.slice(0, source.length).join('') !== source) throw new Error('fixture full slice mismatch')
  if (ytext.slice(-4, -1).join('') !== source.slice(-4, -1)) throw new Error('fixture negative slice mismatch')

  ytext.delete(4, 1)
  let expected = source.slice(0, 4) + source.slice(5)
  ytext.delete(0, 2)
  expected = expected.slice(2)
  assertUnifiedReads('edited-fixture', ytext, expected)

  const fragmented = new Y.Doc({ gc: false })
  const fragmentedText = fragmented.get('fragmented')
  fragmentedText.insert(0, 'hello')
  fragmentedText.insert(5, '😀')
  fragmentedText.insert(7, 'world')
  fragmentedText.delete(5, 2)
  assertUnifiedReads('fragmented', fragmentedText, 'helloworld')
}

const formatNs = ns => ns >= 1_000 ? `${(ns / 1_000).toFixed(2)} µs` : `${ns.toFixed(1)} ns`

const main = async () => {
  const heapLimitMb = Math.round(v8.getHeapStatistics().heap_size_limit / 1024 / 1024)
  console.log(`[text-index] node ${process.version}, heap limit ${heapLimitMb} MB, ` +
    `doc units >= ${DOC_UNITS}, reads=${READS}, frames=${FRAMES}x${FRAME_CALLS}`)

  checkFixture()
  console.log('[text-index] correctness: fixture + unified three-read parity OK')

  const { ytext, expected } = buildDocument()
  assertUnifiedReads('long-doc', ytext, expected)
  console.log(`[text-index] correctness: long doc (${expected.length} code units, ` +
    `${ytext._start === null ? 0 : countItems(ytext)} items) three reads agree OK`)

  // Deterministic random access pattern over the visible index space.
  const rng = mulberry32(0x5EED_1234)
  const readIndexes = new Array(READS)
  for (let i = 0; i < READS; i++) readIndexes[i] = Math.floor(rng() * expected.length)
  const frameIndexes = new Array(FRAMES * FRAME_CALLS)
  for (let i = 0; i < frameIndexes.length; i++) frameIndexes[i] = Math.floor(rng() * expected.length)

  let checksum = 0
  const readOnce = index => {
    const ch = ytext.get(index)
    checksum = (checksum + (ch === undefined ? -1 : ch.charCodeAt(0))) | 0
  }

  // Warmup: JIT + search-marker population (markers cap at 80, then mutate).
  for (let i = 0; i < 4_000; i++) readOnce(readIndexes[i % READS])

  if (global.gc) global.gc()
  // Settle so the forced pre-measurement GC entry is delivered before the window.
  await sleep(250)
  const gcBefore = gcObserver.snapshot()
  const heapBefore = process.memoryUsage().heapUsed

  const readsStart = performance.now()
  for (let i = 0; i < READS; i++) readOnce(readIndexes[i])
  const readsMs = performance.now() - readsStart

  const frameMs = new Array(FRAMES)
  for (let frame = 0; frame < FRAMES; frame++) {
    const base = frame * FRAME_CALLS
    const frameStart = performance.now()
    for (let k = 0; k < FRAME_CALLS; k++) readOnce(frameIndexes[base + k])
    frameMs[frame] = performance.now() - frameStart
  }

  const heapAfter = process.memoryUsage().heapUsed
  // Let any GC performance entries from the measured window be delivered.
  await sleep(250)
  const gcAfter = gcObserver.snapshot()
  const gcDuring = gcAfter.count - gcBefore.count
  const gcDuringMs = gcAfter.durationMs - gcBefore.durationMs
  await gcObserver.flush()

  const perReadNs = (readsMs * 1_000_000) / READS
  const sorted = [...frameMs].sort((a, b) => a - b)
  const frameAvg = frameMs.reduce((a, b) => a + b, 0) / FRAMES
  const frameP95 = sorted[Math.floor(FRAMES * 0.95) - 1] ?? sorted[0]
  const frameMax = sorted[sorted.length - 1]

  console.log('[text-index] ---- performance ----')
  console.log(`[text-index] ${READS} reads total ${readsMs.toFixed(2)} ms, ` +
    `avg ${formatNs(perReadNs)} / read (limit < 2 µs)`)
  console.log(`[text-index] frames of ${FRAME_CALLS}: avg ${frameAvg.toFixed(3)} ms, ` +
    `p95 ${frameP95.toFixed(3)} ms, max ${frameMax.toFixed(3)} ms (limit <= 3 ms)`)
  console.log(`[text-index] GC events during measured window: ${gcDuring} (limit <= ${GC_LIMIT}), ` +
    `gc time ${gcDuringMs.toFixed(2)} ms`)
  console.log(`[text-index] heapUsed ${(heapBefore / 1024 / 1024).toFixed(2)} MB -> ` +
    `${(heapAfter / 1024 / 1024).toFixed(2)} MB (process limit ${heapLimitMb} MB)`)
  console.log(`[text-index] checksum ${checksum}`)

  const failures = []
  if (perReadNs >= PER_READ_LIMIT_NS) failures.push(`avg read ${perReadNs.toFixed(0)} ns >= 2000 ns`)
  if (frameAvg > FRAME_LIMIT_MS) failures.push(`avg frame ${frameAvg.toFixed(3)} ms > 3 ms`)
  if (frameP95 > FRAME_LIMIT_MS) failures.push(`p95 frame ${frameP95.toFixed(3)} ms > 3 ms`)
  if (gcDuring > GC_LIMIT) failures.push(`GC events ${gcDuring} > ${GC_LIMIT}`)

  if (failures.length > 0) {
    console.error('[text-index] FAIL:')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
  console.log('[text-index] PASS: all correctness and performance targets met')
}

/**
 * @param {any} ytext
 * @return {number}
 */
function countItems (ytext) {
  let count = 0
  for (let item = ytext._start; item !== null; item = item.right) count++
  return count
}

main().catch(error => {
  console.error('[text-index] benchmark crashed:', error)
  process.exit(1)
})
