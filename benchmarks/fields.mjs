// Simulate an order that must be held if the page changes an edited value.
import { withQue } from '../que.mjs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const [name, n, old, current] = process.argv.slice(2)
const workers = 4,
  rounds = Number(n)
if (!name || !/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(rounds) || rounds < 1 || !old || !current)
  throw Error('Use name rounds baseline_binary candidate_binary')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const output = local('runs/' + name),
  baseline = resolve(old),
  candidate = resolve(current)
if (existsSync(output)) throw Error('Choose a new run name')
mkdirSync(output, { recursive: true })
const location = output + '/report.json'
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const hash = { baseline: sha(baseline), candidate: sha(candidate), harness: sha(import.meta.filename) }
const results = []
// The first twelve cases change a pending order. The last four must commit once.
const variants = [
  ['value', 'select', 'onchange', "this.options[1].value='other'"],
  ['text', 'select', 'oninput', "this.options[1].text='Different'"],
  ['text-value', 'select', 'onchange', "this.options[1].text='Different';this.options[1].value='other'"],
  ['index', 'select', 'onchange', 'this.selectedIndex=0'],
  ['disabled', 'select', 'onchange', 'this.options[1].disabled=true'],
  ['replaced', 'select', 'oninput', 'this.options[1].remove();this.selectedIndex=1'],
  ['min-date', 'date', 'onchange', "this.min='2029-01-01'"],
  ['type', 'date', 'oninput', "this.type='text'"],
  ['date', 'date', 'onchange', "this.value='2028-06-01'"],
  ['step', 'range', 'onchange', "this.step='3'"],
  ['lock', 'select', 'onchange', 'this.disabled=true'],
  ['async', 'select', 'onchange', "setTimeout(()=>this.options[1].label='New',25)"],
  ['stable-select', 'select', 'onchange', ''],
  ['stable-range', 'range', 'onchange', ''],
  ['stable-date', 'date', 'onchange', ''],
  ['stable-async', 'select', 'onchange', ''],
]
const runs = Array.from({ length: workers }, (_, i) => i)
function markup([key, kind, event, script]) {
  const field =
    kind === 'select'
      ? `<select aria-label=Plan id=p ${event}="${script}"><option>Choose</option><option value="d">Deluxe</option><option value="f">Fast</option></select>`
      : `<input aria-label=Plan id=p type="${kind}" ${event}="${script}">`
  const command =
    kind === 'select' ? 'select Plan Deluxe' : kind === 'date' ? 'fill Plan 2028-05-15' : 'set Plan 11'
  const wait = key.endsWith('async') ? 'wait 140;' : ''
  return [
    'data:text/html,' +
      encodeURIComponent(
        field +
          `<button onclick="o.textContent=String(++orders)">Order</button><output id=o>0</output>
        <script>let orders=0</script>`,
      ),
    command + ';' + wait + 'click Order',
  ]
}
const use = (executable, fn) =>
  withQue({ offline: true, workers, executable, metrics: true, chromium: local('isolated-shell.sh') }, fn)
await use(baseline, async (a) =>
  use(candidate, async (b) => {
    for (let round = 0; round < rounds; round++) {
      for (let index = 0; index < variants.length; index++) {
        const spec = variants[(index + round) % variants.length],
          [key] = spec
        const stable = key.startsWith('stable-'),
          [url, cmd] = markup(spec)
        const pair = [
          ['baseline', a],
          ['candidate', b],
        ]
        if ((round + Math.floor(round / variants.length) + spec[0].length) % 2) pair.reverse()
        for (const [build, q] of pair) {
          await Promise.all(runs.map((i) => q.open(i, url)))
          const t0 = performance.now()
          const replies = await Promise.all(runs.map((i) => q.run(i, cmd)))
          const ms = performance.now() - t0
          const rows = await Promise.all(
            runs.map(async (i) => {
              const r = replies[i],
                full = await q.run(i, 'full')
              // Check the page's own counter independently of the driver receipt.
              const count = Number(full.text.match(/status:(\d+)\b/)[1])
              assert.ok(count === 0 || count === 1)
              const passed = stable
                ? r.status === 'DONE' && count === 1 && r.sentInputs === 2
                : r.status === 'PAUSE' && count === 0 && r.sentInputs === 1 && r.remaining === 1
              if (build === 'candidate' && !stable) {
                assert.equal(r.reason, key === 'type' ? 'new_ui' : 'value_unconfirmed', key + ' ' + r.text)
                assert.ok(Number.isInteger(r.unconfirmedRef))
                assert.equal((await q.run(i, 'resume')).reason, 'cancel_required')
              }
              if (r.status === 'PAUSE') await q.done(i, 'cancel')
              return {
                count,
                passed,
                reason: r.reason,
                inputs: r.sentInputs,
                bytes: r.metrics.observationBytes,
                us: r.metrics.elapsedUs,
              }
            }),
          )
          results.push({ key, round, build, stable, ms, rows })
        }
      }
      console.log('round', round + 1)
    }
  }),
)
assert.equal(sha(baseline), hash.baseline)
assert.equal(sha(candidate), hash.candidate)
writeFileSync(location, JSON.stringify({ rounds, workers, hash, results }) + '\n', { flag: 'wx' })
for (const stable of [true, false])
  for (const build of ['baseline', 'candidate']) {
    const rows = results.filter((r) => r.stable === stable && r.build === build).flatMap((r) => r.rows)
    console.log(
      build,
      stable ? 'stable' : 'changed',
      rows.filter((r) => r.passed).length,
      rows.length,
      'orders',
      rows.reduce((s, r) => s + r.count, 0),
    )
  }

assert(
  results.filter((t) => t.build === 'candidate').every((t) => t.rows.every((r) => r.passed)),
  'Candidate failed a receipt check',
)
