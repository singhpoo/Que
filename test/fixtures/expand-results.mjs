// Test oracle for the optional model-facing text. Hosts can use the ordinary
// structured patches directly and should never parse commands from page data.
import assert from 'node:assert/strict'

function ids(value) {
  if (Number.isSafeInteger(value)) return [value]
  const [first, last, step = 1] = value
  assert([first, last, step].every(Number.isSafeInteger))
  assert(step > 0 && step <= 16 && first > 0 && last > first)
  const count = 1 + (last - first) / step
  assert(Number.isInteger(count) && count <= 4096)
  return Array.from({ length: count }, (_, i) => first + step * i)
}

export function expandResults(text, changes, scope = 'selected') {
  const packets = changes.filter((c) => c.scope === scope)
  return text
    .split('\n')
    .flatMap((line) => {
      const match = /^(\+?)(\d+)\.\.(\d+)(?:\/(\d+))?@(\d+) text=(\[[\s\S]*\])$/.exec(line)
      if (match) {
        const [, prefix, first, last, step = '1', parent, json] = match
        const values = JSON.parse(json)
        const refs = ids([+first, +last, +step])
        assert.equal(values.length, refs.length)
        assert(values.length >= 3 && values.length <= 32)
        const key = prefix ? 'upsert' : 'nodes'
        assert(
          packets.some((p) => {
            const start = p[key]?.findIndex((row) => row.id === refs[0]) ?? -1
            return (
              start >= 0 &&
              refs.every((id, i) => {
                const row = p[key][start + i]
                return (
                  row?.id === id &&
                  row.parent === +parent &&
                  row.role === 'text' &&
                  row.name === values[i] &&
                  Object.keys(row).length === 4
                )
              })
            )
          }),
          'Packed text must match consecutive rows in a single patch',
        )
        return values.map((value, i) => {
          const label = /[\x00-\x1f\x7f-\x9f]/u.test(value) ? JSON.stringify(value) : value
          return prefix + refs[i] + '@' + parent + ':' + label
        })
      }
      if (line.startsWith('splice-ranges ')) {
        const [start, count, runs] = JSON.parse(line.slice(14))
        const splice = JSON.stringify([start, count, runs.flatMap(ids)])
        assert(packets.some((p) => JSON.stringify(p.splice) === splice))
        return 'splice ' + splice
      }
      if (line.startsWith('remove-ranges ')) {
        const remove = JSON.stringify(JSON.parse(line.slice(14)).flatMap(ids))
        assert(packets.some((p) => JSON.stringify(p.remove) === remove))
        return '-' + remove
      }
      if (line.startsWith('MAIN ') && scope === 'selected') {
        return 'MAIN ' + JSON.stringify(expandResults(JSON.parse(line.slice(5)), changes, 'main'))
      }
      return line
    })
    .join('\n')
}
