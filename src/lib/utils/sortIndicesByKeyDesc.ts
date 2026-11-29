const stack = new Int32Array(128)

const before = (keys: Float64Array, a: number, b: number) => {
  const ka = keys[a]!
  const kb = keys[b]!
  return ka > kb || (ka === kb && a < b)
}

/**
 * Sorts `order[0..count)` (indices into `keys`) by key descending, ties by index ascending, in place and without allocating.
 * TypedArray.prototype.sort with a comparator copies the array on every call in V8: for the blend sort that runs on every camera move,
 * that was one of the biggest main-thread allocations on a phone. Same result as `order.subarray(0, count).sort((a, b) => keys[b] - keys[a] || a - b)`.
 */
export function sortIndicesByKeyDesc(order: Uint32Array, count: number, keys: Float64Array): void {
  let top = 0
  stack[top++] = 0
  stack[top++] = count - 1
  while (top > 0) {
    let hi = stack[--top]!
    let lo = stack[--top]!
    while (hi - lo > 16) {
      // median of three to the middle
      const mid = (lo + hi) >>> 1
      if (before(keys, order[mid]!, order[lo]!)) swap(order, mid, lo)
      if (before(keys, order[hi]!, order[lo]!)) swap(order, hi, lo)
      if (before(keys, order[hi]!, order[mid]!)) swap(order, hi, mid)
      const pivot = order[mid]!
      let i = lo
      let j = hi
      while (i <= j) {
        while (before(keys, order[i]!, pivot)) i++
        while (before(keys, pivot, order[j]!)) j--
        if (i <= j) {
          swap(order, i, j)
          i++
          j--
        }
      }
      // recurse into the smaller part later (keeps the stack within log2(n) entries), loop on the larger one
      if (j - lo < hi - i) {
        if (i < hi) {
          stack[top++] = i
          stack[top++] = hi
        }
        hi = j
      } else {
        if (lo < j) {
          stack[top++] = lo
          stack[top++] = j
        }
        lo = i
      }
    }
    // insertion sort for short runs
    for (let k = lo + 1; k <= hi; k++) {
      const value = order[k]!
      let m = k - 1
      while (m >= lo && before(keys, value, order[m]!)) {
        order[m + 1] = order[m]!
        m--
      }
      order[m + 1] = value
    }
  }
}

function swap(order: Uint32Array, a: number, b: number) {
  const t = order[a]!
  order[a] = order[b]!
  order[b] = t
}
