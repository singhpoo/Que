import assert from 'node:assert/strict'

// Sensitivity check for hosts that can keep a previous snapshot.
// Count a lossless line patch as well as the full text, outside the timer.
// Every @@ hunk gives a zero-based start in the old snapshot and the numbers
// of lines to remove and insert. Only use a patch if it costs fewer tokens.
export function patch(previous, current) {
  const a = previous.split('\n')
  const b = current.split('\n')
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] =
        a[i] === b[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1])
    }
  }
  let i = 0,
    j = 0
  const hunks = []
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const start = i,
      add = j
    while ((i < a.length || j < b.length) && a[i] !== b[j]) {
      if (j === b.length || (i < a.length && lengths[i + 1][j] >= lengths[i][j + 1])) i++
      else j++
    }
    hunks.push('@@ ' + start + ' -' + (i - start) + ' +' + (j - add), ...b.slice(add, j))
  }
  if (!hunks.length) return 'unchanged'
  const body = hunks.join('\n')
  const lines = body.split('\n'),
    decoded = []
  let from = 0
  for (let h = 0; h < lines.length;) {
    const [, start, remove, insert] = /^@@ (\d+) -(\d+) \+(\d+)$/.exec(lines[h++])
    decoded.push(...a.slice(from, +start), ...lines.slice(h, h + +insert))
    from = +start + +remove
    h += +insert
  }
  assert.equal([...decoded, ...a.slice(from)].join('\n'), current)
  return body
}
