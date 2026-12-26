// Check Back at the start of Chromium history, including intentional blank entries.
// Verify both the navigation receipt and the page state after each move.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'

const [name, n, count, baseline, candidate] = process.argv.slice(2)
const rounds = Number(n),
  workers = Number(count)
if (
  !name ||
  !/^[a-z0-9-]+$/.test(name) ||
  !Number.isSafeInteger(rounds) ||
  rounds < 5 ||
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

const old = resolve(baseline),
  current = resolve(candidate)
const out = output + '/report'
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const report = {
  rounds,
  workers,
  old: sha(old),
  current: sha(current),
  harness: sha(import.meta.filename),
  batches: [],
  counts: {},
}
const group = (fn) => Promise.all(Array.from({ length: workers }, (_, i) => fn(i)))
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
  res.end(`<!doctype html><title>First page study</title><h2 id=h></h2>
 <button onclick="history.pushState({}, '', './detail');update()">Details</button>
 <button onclick="o.textContent='Acted'">Save</button><output id=o>Ready</output>
 <script>function update(){h.textContent=location.pathname}onpopstate=update;update()</script>`)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const clients = {}
const kinds = ['first', 'same', 'page', 'blankFirst', 'blankLater']
const builds = ['old', 'current']
try {
  for (const b of builds) {
    process.env.BROWSER_TRACE = out + '-' + b + '.csv'
    clients[b] = new Que({
      chromium,
      executable: b === 'old' ? old : current,
      workers,
      metrics: true,
      changes: true,
    })
  }
  for (let r = 0; r < rounds; r++) {
    const kind = kinds[r % kinds.length]
    const blank = kind.startsWith('blank')
    for (const build of r % 2 ? builds : builds.toReversed()) {
      const q = clients[build]
      // Reset every worker between rounds so each starts with a fresh history.
      if (r) await group((i) => q.done(i, 'reset'))
      const base = (i) => origin + '/' + r + '/' + i + '/'
      const start = performance.now()
      const first = await group((i) => q.open(i, kind === 'blankFirst' ? 'about:blank' : base(i) + 'home'))
      const openMs = performance.now() - start
      const rows = await group(async (i) => {
        const home = base(i) + 'home',
          detail = base(i) + 'detail'
        const url = async () => (await q.run(i, 'url')).text
        if (kind === 'blankLater') await q.open(i, 'about:blank')
        if (kind === 'same') await q.done(i, 'click Details')
        if (kind === 'page' || blank) await q.open(i, detail)
        if (kind === 'page' || kind === 'same') {
          await q.done(i, 'back')
          assert.equal(await url(), 'url ' + JSON.stringify(home))
        }
        // Queue a potentially unsafe action on half of the boundary checks.
        const result = await q.run(i, blank || i % 2 ? 'back' : 'back;click Save')
        const at = await url()
        const actual =
          at === 'url "about:blank"' ? 'blank' : at === 'url ' + JSON.stringify(home) ? 'home' : 'other'
        const ok = blank
          ? result.status === 'DONE' && actual === 'blank'
          : result.status === 'PAUSE' &&
            result.reason === 'no_history' &&
            actual === 'home' &&
            result.dispatched === false
        assert.equal(result.sentInputs, 0)
        if (result.status === 'PAUSE') await q.done(i, 'cancel')
        if (!blank && actual === 'home') assert.match((await q.done(i, 'full')).text, /status:Ready/)
        if ((ok && kind !== 'first') || blank) {
          await q.done(i, 'forward')
          assert.equal(await url(), 'url ' + JSON.stringify(detail))
        }
        return {
          ok,
          actual,
          reason: result.reason,
          us: result.metrics.elapsedUs,
          openUs: first[i].metrics.elapsedUs,
        }
      })
      report.batches.push({ kind, build, r, openMs, rows })
    }
    if (r % 10 === 9) console.log('rounds', r + 1)
  }
} finally {
  await Promise.all(Object.values(clients).map((c) => c.close()))
  server.close()
}
const mid = (v) => {
  v.sort((a, b) => a - b)
  return (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2
}
for (const build of builds) {
  const trace = readFileSync(out + '-' + build + '.csv', 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(','))
  const moves = trace.filter((r) => r[1] === 'Page.navigateToHistoryEntry')
  const reads = trace.filter((r) => r[1] === 'Page.getNavigationHistory')
  const batches = report.batches.filter((b) => b.build === build)
  for (const kind of kinds) {
    const rows = batches.filter((b) => b.kind === kind).flatMap((b) => b.rows)
    console.log(
      build,
      kind,
      rows.filter((t) => t.ok).length,
      '/',
      rows.length,
      'p50 us',
      mid(rows.map((t) => t.us)),
    )
  }
  // A legitimate Back and Forward pair sends two moves. A first page
  // with no prior navigation should send none. Count every actual move,
  // including when an old build enters the implicit blank page.
  let expected = 0
  for (const { kind, rows } of batches) {
    if (kind.startsWith('blank')) {
      expected += 2 * rows.length
      continue
    }
    for (const row of rows) {
      if (kind !== 'first') expected += row.ok ? 2 : 1
      if (row.actual === 'blank') expected++
    }
  }
  report.counts[build] = {
    moves: moves.length,
    expected,
    reads: reads.length,
    medianBatchOpen: mid(batches.map((b) => b.openMs)),
  }
  console.log(build, report.counts[build])
  assert.equal(moves.length, expected)
  assert(moves.every((row) => row[5] === 'true'))
}
assert.equal(sha(old), report.old)
assert.equal(sha(current), report.current)
writeFileSync(out + '.json', JSON.stringify(report) + '\n', { flag: 'wx' })
assert(
  report.batches
    .filter((b) => b.build === 'current' || b.kind.startsWith('blank'))
    .flatMap((b) => b.rows)
    .every((t) => t.ok),
)
