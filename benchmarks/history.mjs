// Compare two builds on loopback. An unknown move is a failure even if a
// subsequent read finds the correct page. Never retry the history command.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'

const [name, repeat, count, baseline, candidate] = process.argv.slice(2)
const rounds = Number(repeat), workers = Number(count)
if (!/^[a-z0-9-]+$/.test(name) || !Number.isInteger(rounds) || rounds < 1 ||
    !Number.isInteger(workers) || workers < 1 || workers > 16 || !baseline || !candidate)
  throw Error('Use name rounds workers baseline_binary candidate_binary')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = path => fileURLToPath(new URL(path, import.meta.url))
const output = local('runs/' + name)
if (existsSync(output)) throw Error('Choose a new run name')
mkdirSync(output, { recursive: true })
const binaries = { baseline: resolve(baseline), candidate: resolve(candidate) }
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const hashes = () => Object.fromEntries(Object.entries(binaries).map(([k, file]) => [k, digest(file)]))
const report = { rounds, workers, binaries: hashes(), harness: digest(import.meta.filename), trials: [], counts: [] }
const builds = Object.keys(binaries)
const group = fn => Promise.all(Array.from({ length: workers }, (_, i) => fn(i)))
const clients = new Map()
const trace = (key, kind) => output + '/' + kind + '-' + key + '.csv'
const server = createServer((req, res) => {
  const [, mode, worker] = req.url.split('/')
  if (!['same', 'page'].includes(mode) || !/^\d+$/.test(worker)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
  res.end(`<!doctype html><output id=o>Loading</output>
    <button onclick="history.pushState({}, '', './next');update()">Change</button>
    <script>function update(){o.textContent='Ready '+location.pathname}
      onload=onpopstate=update</script>`)
})

async function move(build, kind, round, action) {
  const q = clients.get(build)
  const start = performance.now()
  const rows = await group(async i => {
    try {
      return await q.done(i, action)
    } catch (e) {
      if (e.reply?.reason !== 'outcome_unknown' || e.reply.at?.command !== action) throw e
      return e.reply
    }
  })
  const ms = performance.now() - start
  const ok = rows.map(r => r.status === 'DONE')
  // Verify recovery only after recording the failure. Refuse to issue the
  // next scheduled action if the actual destination is not confirmed.
  if (ok.includes(false)) await delay(300)
  await group(async i => {
    const r = rows[i]
    assert.equal(r.sentInputs, 0)
    const view = ok[i] ? r : await q.done(i, 'full')
    const path = '/' + kind + '/' + i + (action === 'back' ? '/start' : '/next')
    assert(view.text.split('\n').some(line => line.endsWith(' status:Ready ' + path)), view.text)
  })
  report.trials.push({ build, kind, round, action, ms, ok, elapsedUs: rows.map(r => r.metrics.elapsedUs) })
}

async function close(build, kind) {
  const trials = report.trials.filter(t => t.build === build && t.kind === kind)
  const failures = trials.flatMap(t => t.ok).filter(ok => !ok).length
  try {
    await clients.get(build).close()
  } catch (e) {
    // The Node client reports its first error on close as well.
    if (!failures || e.reply?.reason !== 'outcome_unknown') throw e
  }
  clients.delete(build)
  const rows = readFileSync(trace(build, kind), 'utf8').trim().split('\n').map(line => line.split(','))
  const moves = rows.filter(r => r[1] === 'Page.navigateToHistoryEntry')
  const reads = rows.filter(r => r[1] === 'Page.getNavigationHistory')
  assert.equal(moves.length, rounds * workers * 2)
  assert(moves.every(r => r[5] === 'true'))
  const passed = moves.length - failures
  report.counts.push({ build, kind, passed, moves: moves.length, reads: reads.length,
    readErrors: reads.filter(r => r[5] === 'false').length })
  console.log(kind, build, 'passed', passed, '/', moves.length, 'history reads', reads.length)
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const kind of ['same', 'page']) {
    for (const build of builds) {
      process.env.BROWSER_TRACE = trace(build, kind)
      const q = new Que({ executable: binaries[build], workers, metrics: true,
        chromium: local('isolated-shell.sh') })
      clients.set(build, q)
      await group(async i => {
        const base = origin + '/' + kind + '/' + i
        await q.open(i, base + '/start')
        if (kind === 'same') await q.done(i, 'click Change')
        else await q.open(i, base + '/next')
      })
    }
    for (let round = 0; round < rounds; round++) {
      for (const build of round % 2 ? builds : [...builds].reverse()) {
        for (const action of ['back', 'forward']) await move(build, kind, round, action)
      }
    }
    for (const build of builds) await close(build, kind)
  }
} finally {
  await Promise.allSettled([...clients.values()].map(q => q.close()))
  server.close()
}
assert.deepEqual(hashes(), report.binaries)
writeFileSync(output + '/report.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
