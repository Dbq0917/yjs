import { ContentString } from '../structs/Item.js'

/**
 * Canonical character index space shared by every text read path.
 *
 * Yjs text positions are **UTF-16 code unit offsets**, identical to the
 * indices used by JavaScript strings (`str[i]`, `str.slice`,
 * `str.split('')`), by {@link YNode.length} / `Item.length`
 * (`ContentString#getLength` is `str.length`) and by DOM `Range`/`Text`
 * offsets. A supplementary character (e.g. `😀` or a ZWJ emoji sequence)
 * therefore occupies two or more code units and has the same offsets it has
 * in the native string.
 *
 * All reads (`YNode#get`, `YNode#slice`, `YNode#toString`, `YNode#toDelta`)
 * must resolve a landing point through this one index space so that a cursor
 * or annotation index computed by one reader addresses exactly the same
 * character as every other reader — including after deletions, across
 * fragmented items and for out-of-range indices.
 *
 * Reading a code unit from the backing `ContentString.str` directly is
 * semantically identical to `content.getContent()[offset]` (which is
 * `str.split('')[offset]`) but costs O(1) and allocates no per-read array;
 * rebuilding the split array on every read is what made a single lookup take
 * ~170 µs and flooded the GC.
 *
 * @module text-index
 */

/**
 * The indexable sequence backing a countable item's content.
 *
 * For {@link ContentString} this is the raw UTF-16 string (indexing it reads
 * one code unit without splitting); every other content type exposes the
 * element array returned by `getContent()`.
 *
 * @param {import('../structs/Item.js').AbstractContent} content
 * @return {string|Array<any>}
 */
export const contentIndexable = content =>
  content instanceof ContentString ? content.str : content.getContent()

/**
 * Read the code unit (text) or element (generic list) at a local offset
 * inside one item's content.
 *
 * For `ContentString` the offset is a UTF-16 code unit and the result is the
 * one-code-unit string at that offset — the exact value of
 * `content.str[offset]`, with no `split('')` allocation. Out-of-range offsets
 * yield `undefined`, matching native string indexing.
 *
 * @param {import('../structs/Item.js').AbstractContent} content
 * @param {number} offset
 * @return {any}
 */
export const contentCodeUnitAt = (content, offset) =>
  content instanceof ContentString ? content.str[offset] : content.getContent()[offset]

/**
 * Normalize a slice bound against a sequence length using the same rules as
 * `String.prototype.slice` / `Array.prototype.slice`: negative bounds count
 * from the end, then the bound is clamped into `[0, length]`.
 *
 * Without clamping, an over-negative bound (e.g. `slice(-100, -1)` on a
 * short document) produced a negative walk offset and pushed `undefined`
 * entries; an over-large positive bound could walk past the end.
 *
 * @param {number} length
 * @param {number} bound
 * @return {number}
 */
export const normalizeSliceBound = (length, bound) => {
  const value = Math.trunc(bound)
  if (Number.isNaN(value)) return 0
  if (value < 0) return Math.max(0, length + value)
  return Math.min(length, value)
}
