// Compare false pauses on a stable native select while a hidden animation ticks.
// Run with the isolated headless shell and two release binaries. No model calls.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { withQue } from '../que.mjs'

const [output, original, updated, size = '160'] = process.argv.slice(2)
const jobs = Number(size)
if (!output || !original || !updated || !Number.isSafeInteger(jobs) || jobs < 1)
  throw Error('Use output.csv baseline_binary candidate_binary [jobs_per_worker]')
const arms = [original, updated].map((p, i) => ({
  name: i ? 'candidate' : 'baseline', executable: resolve(p),
  sha256: createHash('sha256').update(readFileSync(p)).digest('hex'),
}))
assert.notEqual(arms[0].sha256, arms[1].sha256, 'Provide two different binaries')

const fixture = (busy) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`
  <select id=trip aria-label=Trip><option>Day</option><option>Night</option></select>
  <output id=receipt>Events 0/0</output>
  <div id=spinner aria-hidden=true>Loading</div>
  <script>
    let inputs=0,changes=0,ticks=0
    trip.oninput=()=>++inputs
    trip.onchange=()=>receipt.textContent='Events '+inputs+'/'+(++changes)
    if (${busy}) setInterval(()=>spinner.dataset.tick=String(++ticks),4)
  </script>`)

async function trial(arm, workers, busy) {
  const options = { executable: arm.executable, workers, offline: true, changes: true }
  return withQue(options, async (q) => {
    const url = fixture(busy)
    const indices = Array.from({ length:workers }, (_, i) => i)
    const ids = await Promise.all(indices.map(async (i) => {
      const first = await q.open(i, url)
      return first.changes[0].nodes.find(n => n.role === 'combobox').id
    }))
    const start = performance.now()
    const counts = await Promise.all(indices.map(async (i) => {
      let sent = 0
      for (let k = 0; k < jobs; k++) {
        const r = await q.run(i, 'select ' + ids[i] + (sent % 2 ? ' Day' : ' Night'))
        if (r.status === 'PAUSE') {
          assert.equal(r.reason, 'state_changed')
          assert.equal(r.dispatched, false)
          assert.equal(r.sentInputs, 0)
          assert.equal(r.remaining, 1)
          assert(!r.changes.some(c =>
            c.nodes || c.remove || c.upsert || c.splice || c.refresh || c.revision !== c.from))
          await q.done(i, 'cancel')
          continue
        }
        assert.equal(r.status, 'DONE')
        assert.equal(r.sentInputs, 1)
        sent++
      }
      return sent
    }))
    const elapsedUs = Math.round(1000 * (performance.now() - start))
    await Promise.all(counts.map((sent, i) =>
      q.done(i, `expect status "Events ${sent}/${sent}"`)))
    const completed = counts.reduce((n, c) => n + c, 0)
    return [workers * jobs, completed, workers * jobs - completed, elapsedUs]
  })
}

const rows = ['pair,position,driver,sha256,workers,spinner,attempts,confirmed,paused,elapsed_us']
for (const busy of [false, true]) {
  for (let pair = 1; pair <= 4; pair++) {
    const order = pair % 2 ? arms : [...arms].reverse()
    for (const count of pair % 2 ? [1, 8, 16] : [16, 8, 1]) {
      for (const [index, arm] of order.entries()) {
        const result = await trial(arm, count, busy)
        rows.push([pair, index + 1, arm.name, arm.sha256, count, +busy, ...result].join(','))
      }
    }
  }
}
writeFileSync(output, rows.join('\n') + '\n', { flag:'wx' })
console.log('Verified event counts in', rows.length - 1, 'runs')
