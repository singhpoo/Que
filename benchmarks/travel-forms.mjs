// Entirely local, synthetic travel controls. Never submit a booking.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'
import { QueView } from '../view.mjs'

const [name, n, count, baseline, candidate] = process.argv.slice(2)
const rounds = Number(n),
  workers = Number(count)
if (
  !name ||
  !/^[a-z0-9-]+$/.test(name) ||
  !Number.isSafeInteger(rounds) ||
  rounds < 1 ||
  !Number.isInteger(workers) ||
  workers < 1 ||
  workers > 16 ||
  !baseline ||
  !candidate
)
  throw Error('Use name rounds workers baseline_binary candidate_binary')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const output = local('runs/' + name)
if (existsSync(output)) throw Error('Choose a new run name')
mkdirSync(output, { recursive: true })
const chromium = local('isolated-shell.sh')

const before = resolve(baseline),
  after = resolve(candidate)
const file = output + '/report.json'
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const hashes = { before: sha(before), after: sha(after), script: sha(import.meta.filename) }
const makeUrl = (s) => 'data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html>' + s)
const trip = `<select aria-label="Trip type" id=s>
 <option value=round_trip>Round trip</option>
 <option value=one_way>One way</option>
 <option value=multi_city>Multi-city</option>
 <option disabled value=reserved>Waitlisted</option>
 <optgroup label=Hidden hidden><option value=staff>Staff</option></optgroup></select>
 <button onclick="o.textContent='Submitted'">Submit</button><output id=o>Draft</output>
 <script>let changes=0;s.onchange=()=>o.textContent='Change '+(++changes)+' '+s.selectedOptions[0].label</script>`
const details = (name, count) => `<details id=d>
    <summary>${name}</summary>
    <section><label>Arrival <input type=date></label><label>Departure <input type=date></label>
    ${Array.from({ length: count }, (_, i) => '<button>Seat ' + i + '</button>').join('')}</section>
    </details><output id=o>Draft</output>
    <button onclick="o.textContent='Submitted'">Submit</button>
    <script>let changes=0;d.onchange=()=>o.textContent='Change '+(++changes)</script>`
const tasks = ['dates', 'bulk', 'list', 'code', 'hyphen', 'valid']
const variants = ['before', 'after']
const group = (fn) => Promise.all(Array.from({ length: workers }, (_, i) => fn(i)))
const clients = {}
const batches = []
function median(v) {
  v.sort((a, b) => a - b)
  return (v[v.length >> 1] + v[(v.length - 1) >> 1]) / 2
}
async function play(q, worker, task, build) {
  const replies = [],
    view = new QueView()
  const apply = (r) => {
    replies.push(r)
    assert(view.apply(r))
    return r
  }
  const run = async (cmd) => apply(await q.run(worker, cmd))
  const cancel = async () => apply(await q.done(worker, 'cancel'))
  const text = () => replies.map((r) => r.text)
  const base = () => ({
    ms: replies.reduce((n, r) => n + r.metrics.elapsedUs, 0) / 1000,
    text: text(),
    inputs: replies.reduce((n, r) => n + r.sentInputs, 0),
    calls: replies.length,
  })
  if (['dates', 'list', 'bulk'].includes(task)) {
    const count = task === 'bulk' ? 300 : 0
    const url = makeUrl(
      task === 'list'
        ? Array.from(
            { length: 25 },
            (_, i) =>
              '<details><summary>Room ' +
              i +
              '</summary><div><input type=date aria-label=Arrival><input type=date aria-label=Departure></div></details>',
          ).join('')
        : details('Manual dates', count),
    )
    apply(await q.open(worker, url))
    const initial = view.rows.length
    const hidden = view.rows.filter(
      (n) => n.role === 'date' || n.name === 'Arrival' || n.name === 'Departure' || n.name.startsWith('Seat'),
    ).length
    const reveal = view.rows.filter(
      (n) => n.role === 'button' && n.name.startsWith(task === 'list' ? 'Room' : 'Manual'),
    ).length
    assert.equal(reveal, task === 'list' ? 25 : 1)
    if (build === 'after') assert.equal(hidden, 0)
    if (task !== 'dates') return { ...base(), initial, hidden }
    const opened = await run('click "Manual dates";click Submit')
    if (opened.status === 'PAUSE') await cancel()
    const leaked = opened.sentInputs !== 1 || view.rows.some((r) => r.name === 'Submitted')
    assert.equal(leaked, false, 'The queued submit must stay unsent')
    const [arrive, depart] = view.rows.filter((n) => n.role === 'date')
    const edited = await run('form ' + arrive.id + ' 2027-04-16 ' + depart.id + ' 2027-04-19')
    assert.equal(edited.sentInputs, 2)
    assert.match(edited.text, /status:Change 2/)
    if (edited.status === 'PAUSE') await cancel()
    const collapse = await run('click "Manual dates"')
    if (collapse.status === 'PAUSE') await cancel()
    const retained = view.rows.filter((n) => n.role === 'date' && n.value).length
    const full = await run('full')
    const retainedFull = view.rows.filter((n) => n.role === 'date' && n.value).length
    if (build === 'after') {
      assert.equal(retained + retainedFull, 0)
      assert.doesNotMatch(full.text, /2027-04/)
    }
    return { ...base(), initial, hidden, leaked, retained, retainedFull }
  }
  apply(await q.open(worker, makeUrl(trip)))
  const menu = view.rows.find((n) => n.name === 'Trip type')
  const shown = menu.value === 'Round trip'
  if (build === 'after') assert(shown)
  let hint = null
  if (task !== 'valid') {
    const word = task === 'code' ? 'one_way' : 'One-way'
    const r = await run('select ' + menu.id + ' ' + word + ';click Submit')
    assert.equal(r.reason, 'no_match')
    assert.equal(r.sentInputs, 0)
    assert.equal(r.remaining, 2)
    hint = !!r.query
    // Older drivers need a second request while the selection is paused.
    const choices = r.query ?? (await run('options ' + menu.id)).query
    assert.deepEqual(
      choices.options.map((c) => c.label),
      ['Round trip', 'One way', 'Multi-city', 'Waitlisted'],
    )
    assert.equal(choices.options[3].disabled, true)
    if (build === 'after') assert(hint)
    await cancel()
  }
  const chosen = apply(await q.select(worker, menu.id, 'One way'))
  assert.equal(chosen.status, 'DONE')
  assert.equal(chosen.sentInputs, 1)
  assert.match(chosen.text, /status:Change 1 One way/)
  assert.doesNotMatch(text().join('\n'), /Submitted|Staff|Hidden/)
  const verified = view.rows.find((n) => n.id === menu.id).value === 'One way'
  if (build === 'after') {
    assert(verified)
    assert.doesNotMatch(text().join('\n'), /one_way|round_trip|multi_city/)
  }
  return { ...base(), shown, hint, verified }
}
try {
  for (const b of variants) {
    clients[b] = new Que({
      chromium,
      workers,
      metrics: true,
      changes: true,
      offline: true,
      executable: b === 'before' ? before : after,
    })
    await group((i) => clients[b].open(i, makeUrl('Warm')))
  }
  // Rotate tasks and alternate which binary gets the first run.
  for (let r = 0; r < rounds; r++) {
    for (let x = 0; x < tasks.length; x++) {
      const task = tasks[(x + r) % tasks.length]
      for (const build of (r + tasks.indexOf(task)) % 2 ? variants : variants.toReversed()) {
        const start = performance.now()
        const rows = await group((i) => play(clients[build], i, task, build))
        const wall = performance.now() - start
        batches.push({ task, build, round: r, wall, rows })
      }
    }
  }
} finally {
  await Promise.all(Object.values(clients).map((q) => q.close()))
}
const all = batches.flatMap((b) => b.rows)
// Keep the tokenizer off the timed path. Discard text after counting.
const tokens = JSON.parse(
  execFileSync(process.execPath, [local('tokenize.cjs')], {
    input: JSON.stringify(all.map((r) => r.text)),
    maxBuffer: 16e6,
  }),
)
assert.equal(tokens.length, all.length)
all.forEach((row, i) => {
  row.tokens = tokens[i]
  delete row.text
})
const stats = {}
for (const task of tasks)
  for (const build of variants) {
    const rows = batches.filter((b) => b.task === task && b.build === build).flatMap((b) => b.rows)
    const fields = Object.keys(rows[0])
    const v = { n: rows.length }
    for (const k of fields) {
      if (typeof rows[0][k] === 'boolean') v[k] = rows.filter((r) => r[k]).length
      if (typeof rows[0][k] === 'number') v[k] = +median(rows.map((r) => r[k])).toFixed(3)
    }
    if (task === 'dates') v.committed = rows.filter((r) => r.leaked).length
    stats[build + '-' + task] = v
    console.log(build, task, JSON.stringify(v))
  }
assert.equal(sha(before), hashes.before)
assert.equal(sha(after), hashes.after)
writeFileSync(file, JSON.stringify({ hashes, workers, rounds, batches, stats }) + '\n', { flag: 'wx' })
