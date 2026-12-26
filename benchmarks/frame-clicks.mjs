// Compare two binaries with the same client. The page must report exactly
// one extra click in each worker before the next wave starts.
import { Que } from '../que.mjs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const [name, before, after, rounds = '6', ...sizes] = process.argv.slice(2)
if (
  !name ||
  !/^[a-z0-9-]+$/.test(name) ||
  !before ||
  !after ||
  !Number.isSafeInteger(+rounds) ||
  +rounds < 1 ||
  !sizes.length ||
  sizes.some((s) => !/^([1-9]|1[0-6])$/.test(s)) ||
  new Set(sizes).size !== sizes.length
)
  throw Error('Use name before-binary after-binary rounds workers [workers ...]')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (p) => fileURLToPath(new URL(p, import.meta.url))
const out = local('runs/' + name + '.json')
mkdirSync(local('runs'), { recursive: true })
if (existsSync(out)) throw Error('Choose a new run label')
const arms = [resolve(before), resolve(after)]
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const per = 16
const report = {
  suite: 'frame-clicks',
  repeat: +rounds,
  per,
  build: arms.map(sha),
  harness: sha(local('frame-clicks.mjs')),
  groups: [],
}
const server = createServer((req, res) => {
  res.writeHead(200, { 'Cache-Control': 'no-store', 'content-type': 'text/html;charset=utf-8' })
  const frame = (base, path, atts = '') =>
    '<iframe src="' +
    base +
    '/' +
    path +
    '" style="width:440px;height:215px;' +
    atts +
    '"></iframe>'
  switch (req.url) {
    case '/local':
      return res.end(frame(base, 'step'))
    case '/remote':
      return res.end(frame(far, 'step', 'transform:scale(.8);transform-origin:0 0;'))
    case '/nested':
      return res.end(
        frame(far, 'inside', 'width:650px;height:380px;transform:scale(.9);transform-origin:0 0;'),
      )
    case '/inside':
      return res.end(frame(base, 'step'))
    case '/step':
      return res.end(
        '<button onclick="o.textContent=++steps">Tick</button><output id=o>0</output><script>let steps=0</script>',
      )
    default:
      return res.end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port,
  far = base.replace('127.0.0.1', 'localhost')
const median = (xs) => {
  const sorted = xs.toSorted((a, b) => a - b)
  return (sorted[Math.floor(xs.length / 2)] + sorted[Math.floor((xs.length - 1) / 2)]) / 2
}
async function run(workers) {
  const clients = []
  const group = (fn) => Promise.all(Array.from({ length: workers }, (_, w) => fn(w)))
  try {
    for (const executable of arms)
      clients.push(
        new Que({ executable, workers, metrics: true, chromium: local('isolated-shell.sh') }),
      )
    for (const type of ['local', 'remote', 'nested']) {
      for (const q of clients)
        await group(async (w) => {
          await q.done(w, 'open ' + base + '/' + type)
          const frames = JSON.parse((await q.done(w, 'frames ending "/step"')).text.slice(7))
          assert.equal(frames.length, 1)
          await q.done(w, 'frame ' + frames[0].frame)
        })
      const pairs = []
      const sent = [0, 0]
      // Each side warms up once. Alternate block order so both builds go first.
      for (let n = -1; n < +rounds; n++) {
        const entries = []
        for (const arm of n % 2 === 0 ? [0, 1] : [1, 0]) {
          const start = performance.now()
          const measures = []
          for (let j = 0; j < per; j++) {
            sent[arm]++
            const times = await group(async (w) => {
              const r = await clients[arm].done(w, 'click Tick')
              assert.equal(r.sentInputs, 1)
              assert.match(r.text, new RegExp('status:' + sent[arm] + '(?![0-9])'))
              return r.metrics.elapsedUs
            })
            measures.push(...times)
          }
          entries[arm] = { times: measures, wall: (performance.now() - start) / per }
        }
        if (n >= 0) pairs.push(entries)
      }
      report.groups.push({ workers, type, pairs })
      const deltas = pairs.map(([a, b]) => 100 * (b.wall / a.wall - 1))
      const times = [0, 1].map((i) => median(pairs.map((p) => p[i].wall)).toFixed(2))
      console.log(
        workers,
        type,
        ...times,
        'median paired change',
        median(deltas).toFixed(1) + '%',
        'faster',
        deltas.filter((d) => d < 0).length,
      )
      for (const q of clients) await group((w) => q.done(w, 'frame main'))
    }
  } finally {
    await Promise.all(clients.map((q) => q.close()))
  }
}
try {
  for (const workers of sizes) await run(+workers)
  assert.deepEqual(report.build, arms.map(sha))
  writeFileSync(out, JSON.stringify(report), { flag: 'wx' })
} finally {
  server.closeAllConnections()
  server.close()
}
