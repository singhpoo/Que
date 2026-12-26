// Interleaved measurements of two native builds on the same loopback fixtures.
// Time the whole worker group and verify every worker outside the timed section.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'

const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const [label, suite, repetitions, count, baseline, candidate] = process.argv.slice(2)
const rounds = Number(repetitions)
const workers = Number(count)
if (!/^[a-z0-9-]+$/.test(label) || !['frames', 'reload', 'all'].includes(suite) ||
    !Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(workers) ||
    workers < 1 || workers > 16 || !baseline || !candidate) {
  throw Error('Use name frames|reload|all rounds workers baseline_binary candidate_binary')
}
for (const key of Object.keys(process.env)) {
  if (key.startsWith('BROWSER_')) delete process.env[key]
}
mkdirSync(local('runs'), { recursive: true })
const output = local('runs/' + label + '.json')
if (existsSync(output)) throw Error('Choose a new run name')
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const binaries = { baseline: resolve(baseline), candidate: resolve(candidate) }
const hashes = () => Object.fromEntries(Object.entries(binaries).map(([k, path]) => [k, digest(path)]))
const report = { suite, rounds, workers, binaries: hashes(), harness: digest(import.meta.filename), trials: [] }
const indexes = Array.from({ length: workers }, (_, i) => i)
const loads = new Map()
const headers = { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }
const site = createServer(async (req, res) => {
  const [, route, key, arg] = req.url.split('/')
  if (route === 'host' && /^\d+-\d+$/.test(key) && ['1', '4', '8'].includes(arg)) {
    const slots = Array.from({ length: Number(arg) }, (_, i) =>
      `<iframe name="slot-${key}-${i}" width="220" height="100" src="${remote}/child/${key}/${i}"></iframe>`)
    res.writeHead(200, headers).end('<!doctype html><h1>Inbox</h1>' + slots.join(''))
  } else if (route === 'child' && /^\d+-\d+$/.test(key) && /^\d$/.test(arg)) {
    res.writeHead(200, headers).end(`<!doctype html><h2>slot-${key}-${arg}</h2><input aria-label="Note">`)
  } else if (route === 'asset') {
    await delay(76)
    res.writeHead(200, { ...headers, 'Content-Type': 'image/svg+xml' })
      .end('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>')
  } else if (['fast', 'slow'].includes(route) && /^(baseline|candidate)-\d+$/.test(key)) {
    const visit = (loads.get(req.url) ?? 0) + 1
    loads.set(req.url, visit)
    const asset = route === 'slow' ? '<img src="/asset" alt="">' : ''
    res.writeHead(200, headers).end(`<!doctype html><output id="out">Waiting</output>${asset}
      <script>onload=()=>out.textContent="Ready ${route} ${key} ${visit}"</script>`)
  } else res.writeHead(404).end()
})
site.listen(0, '127.0.0.1')
await once(site, 'listening')
const origin = 'http://127.0.0.1:' + site.address().port
const remote = origin.replace('127.0.0.1', 'localhost')
const branches = Object.keys(binaries)
const drivers = {}
const group = (fn) => Promise.all(indexes.map(fn))
async function timed(q, command) {
  const start = performance.now()
  const replies = await group((w) => q.done(w, command))
  return { ms: +(performance.now() - start).toFixed(3), replies }
}

async function frames(build, round, size) {
  const q = drivers[build]
  const key = (w) => round + '-' + w
  await group(async (w) => {
    await q.done(w, 'reset')
    const top = await q.done(w, `open ${origin}/host/${key(w)}/${size}`)
    assert.match(top.text, /heading:Inbox/)
  })
  const samples = []
  let original
  for (let i = 0; i <= 5; i++) {
    const { ms, replies } = await timed(q, 'frames')
    const lists = replies.map((r, w) => {
      assert(r.text.startsWith('FRAMES '))
      const rows = JSON.parse(r.text.slice(7))
      assert.equal(rows.length, size)
      assert.equal(new Set(rows.map((f) => f.name)).size, size)
      for (const [j, row] of rows.entries()) {
        assert.equal(row.frame, j + 1)
        assert.equal(row.parent, 0)
        assert.equal(row.active, false)
        const n = Number(row.url.split('/').at(-1))
        assert(Number.isInteger(n) && n >= 0 && n < size)
        assert.equal(row.url, `${remote}/child/${key(w)}/${n}`)
        assert.equal(row.name, `slot-${key(w)}-${n}`)
      }
      return rows
    })
    if (i === 0) original = lists
    else assert.deepEqual(lists, original)
    samples.push(ms)
  }
  await group(async (w) => {
    const slot = original[w].find((f) => f.name === `slot-${key(w)}-${(round + w) % size}`)
    const entered = await q.done(w, 'frame ' + slot.frame)
    assert(entered.text.includes('heading:' + slot.name + '\n'))
    const edit = await q.done(w, 'fill Note ' + key(w) + ';get Note')
    assert.equal(edit.query.value, key(w))
    await q.done(w, 'frame main')
  })
  report.trials.push({ build, round, size, first: samples[0], warm: samples.slice(1) })
}

async function reload(build, round, kind) {
  const q = drivers[build]
  const { ms, replies } = await timed(q, 'reload')
  for (const [w, reply] of replies.entries()) {
    const key = build + '-' + w
    assert.equal(loads.get('/' + kind + '/' + key), round + 1)
    assert(reply.text.split('\n').some((s) => s.endsWith(` status:Ready ${kind} ${key} ${round + 1}`)), reply.text)
  }
  report.trials.push({ build, round, kind, ms })
}

const order = (round) => round % 2 ? branches : [...branches].reverse()
try {
  for (const build of branches) {
    const q = drivers[build] = new Que({
      executable: binaries[build], chromium: local('isolated-shell.sh'), workers, strict: true,
    })
    await group((w) => q.done(w, 'tabs'))
  }
  if (suite !== 'reload') {
    const sizes = [1, 4, 8]
    for (let round = 1; round <= rounds; round++) {
      for (const i of sizes.keys()) {
        for (const build of order(round)) await frames(build, round, sizes[(i + round) % sizes.length])
      }
    }
  }
  if (suite !== 'frames') {
    for (const kind of ['fast', 'slow']) {
      for (const build of branches) {
        await group((w) => drivers[build].done(w, `open ${origin}/${kind}/${build}-${w}`))
      }
      for (let round = 1; round <= rounds; round++) {
        for (const build of order(round)) await reload(build, round, kind)
      }
    }
  }
} finally {
  const closed = await Promise.allSettled(Object.values(drivers).map((q) => q.close()))
  site.close()
  const failed = closed.find((r) => r.status === 'rejected')
  if (failed) throw failed.reason
}
assert.deepEqual(hashes(), report.binaries)

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2
}
function stats(v) {
  return { p50: +median(v).toFixed(3), p95: [...v].sort((a, b) => a - b)[Math.ceil(.95 * v.length) - 1] }
}
const groups = new Map()
function record(key, trial, ms) {
  if (!groups.has(key)) groups.set(key, { baseline: [], candidate: [] })
  groups.get(key)[trial.build].push(ms)
}
for (const row of report.trials) {
  if (row.kind) record(row.kind, row, row.ms)
  else {
    record('first-' + row.size, row, row.first)
    record('warm-' + row.size, row, median(row.warm))
  }
}
report.summary = {}
for (const [key, { baseline: a, candidate: b }] of groups) {
  assert.equal(a.length, rounds)
  assert.equal(b.length, rounds)
  report.summary[key] = {
    baseline: stats(a), candidate: stats(b), wins: b.filter((t, i) => t < a[i]).length,
  }
}
writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(report.summary)
