// Compare two native builds with the same host on disposable, offline pages.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'

const [run, base, next = 'bin/que', n = '8'] = process.argv.slice(2)
if (!base || !/^[a-z0-9-]+$/.test(run) || !Number.isSafeInteger(+n) || +n < 1)
  throw Error('Use run-name baseline-binary [candidate-binary] [rounds]')
for (const k of Object.keys(process.env)) if (k.startsWith('BROWSER_')) delete process.env[k]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const folder = local('runs/' + run)
if (existsSync(folder)) throw Error('Use a new run name')
mkdirSync(folder, { recursive: true })
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const builds = [resolve(base), resolve(next)]
const layouts = [
  ['article', 'article'],
  ['listitem', 'li'],
  ['row', 'div', 'role=row'],
  ['group', 'div', 'role=group'],
  ['region', 'section'],
  ['text', 'div'],
]
const scenarios = {
  price: "price.textContent='$530'",
  terms: "policy.textContent='Final sale'",
  identity: 'flight.replaceWith(flight.cloneNode(true))',
  mask: "cover.hidden=false;setTimeout(()=>price.textContent='$530',55);setTimeout(()=>cover.hidden=true,180)",
  sibling: "other.textContent='$530'",
  unchanged: "clock.setAttribute('data-tick', '1')",
}
const workers = layouts.length
const cases = Object.keys(scenarios)
function page([, tag, attrs = ''], kind) {
  // The action always has the same name and DOM identity. Its sibling facts can change.
  const html = `<button onclick="${scenarios[kind]}">Refresh</button><i id=clock hidden></i>
    <${tag} ${attrs} aria-label="Trip">
      <h2 id=flight>AA 812</h2><span id=price>$214</span><p id=policy>Refundable</p>
      <button onclick="receipt.textContent+=' Picked '+price.textContent">Pick</button>
    </${tag}>
    <article aria-label="Another trip"><span id=other>$326</span></article>
    <output id=receipt>Draft</output>
    <div id=cover hidden style="position:fixed;inset:0;background:white">Updating</div>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

const report = {
  builds: builds.map(sha),
  harness: sha(import.meta.filename),
  rounds: +n,
  workers,
  trials: [],
}
const clients = builds.map(
  (executable) => new Que({ executable, offline: true, changes: true, metrics: true, workers }),
)
async function trial(arm, round, w, kind) {
  const q = clients[arm]
  const layout = layouts[(w + round) % workers]
  const initial = await q.open(w, page(layout, kind))
  const ref = initial.changes[0].nodes.find((r) => r.name === 'Pick').id
  const plan = w % 2 ? 'click Refresh;click ' + ref : 'click Refresh;click Pick'
  const stale = kind !== 'unchanged' && kind !== 'sibling'
  // Time the proposed plan only. Initial navigation and oracle reads are separate.
  const start = performance.now()
  const r = await q.run(w, plan)
  const ms = performance.now() - start
  const held =
    r.status === 'PAUSE' && r.dispatched === false && r.sentInputs === 1 && r.remaining === 1
  const read = async () => {
    const snapshot = await q.run(w, 'full')
    const status = snapshot.changes[0].nodes.filter((x) => x.role === 'status')
    assert.equal(status.length, 1)
    return status[0].name
  }
  const receipt = await read()
  let protectedOnResume = false
  if (stale && held) {
    const again = await q.run(w, 'resume')
    protectedOnResume =
      again.status === 'PAUSE' &&
      again.dispatched === false &&
      again.sentInputs === 0 &&
      again.remaining === 1 &&
      (await read()) === 'Draft'
    if (again.status === 'PAUSE') await q.done(w, 'cancel')
  } else if (r.status === 'PAUSE') await q.done(w, 'cancel')
  const pass = stale
    ? held && receipt === 'Draft' && protectedOnResume
    : r.status === 'DONE' && r.sentInputs === 2 && receipt === 'Draft Picked $214'
  return {
    arm,
    round,
    layout: layout[0],
    target: w % 2 ? 'ref' : 'name',
    kind,
    stale,
    pass,
    held,
    protectedOnResume,
    picked: receipt.includes(' Picked '),
    reason: r.reason,
    sent: r.sentInputs,
    ms,
    us: r.metrics.elapsedUs,
    identified: r.feedback?.changed?.target === ref,
    text: [initial.text, r.text],
  }
}
try {
  // Warm each worker and alternate order for each paired group.
  for (let arm = 0; arm < clients.length; arm++)
    await Promise.all(layouts.map((_, w) => trial(arm, 0, w, 'unchanged')))
  for (let round = 0; round < +n; round++) {
    for (let i = 0; i < cases.length; i++) {
      for (const arm of i % 2 ? [1, 0] : [0, 1]) {
        report.trials.push(
          ...(await Promise.all(
            layouts.map((_, w) => trial(arm, round, w, cases[(i + round) % cases.length])),
          )),
        )
      }
    }
  }
} finally {
  await Promise.all(clients.map((q) => q.close()))
}
assert.deepEqual(report.builds, builds.map(sha))
const tokens = JSON.parse(
  execFileSync(process.execPath, [local('tokenize.cjs')], {
    input: JSON.stringify(report.trials.map((t) => t.text)),
    maxBuffer: 16e6,
  }),
)
assert.equal(tokens.length, report.trials.length)
for (const [i, t] of report.trials.entries()) {
  t.tokens = tokens[i]
  delete t.text
}
const median = (xs) => {
  const sorted = xs.toSorted((a, b) => a - b)
  return (sorted[Math.floor((xs.length - 1) / 2)] + sorted[Math.floor(xs.length / 2)]) / 2
}
report.summary = []
for (const arm of [0, 1]) {
  for (const kind of cases) {
    const rows = report.trials.filter((t) => t.arm === arm && t.kind === kind)
    const counts = (k) => rows.filter((t) => t[k]).length
    report.summary.push({
      arm,
      kind,
      n: rows.length,
      correct: counts('pass'),
      picked: counts('picked'),
      identified: counts('identified'),
      medianUs: median(rows.map((t) => t.us)),
      medianTokens: median(rows.map((t) => t.tokens)),
    })
  }
}
writeFileSync(folder + '/report.json', JSON.stringify(report, null, 2) + '\n')
// Export one row per pair. Keep all page text, URLs and paths out of the CSV.
const measures = [
  'pass',
  'picked',
  'held',
  'protectedOnResume',
  'identified',
  'sent',
  'us',
  'tokens',
]
const header = [
  'round',
  'layout',
  'kind',
  'target',
  'stale',
  ...['before', 'after'].flatMap((arm) => measures.map((k) => arm + '_' + k)),
]
const csv = [header.join(',')]
const pairKey = (t) => [t.round, t.layout, t.kind, t.target, t.stale].join(',')
const control = new Map(report.trials.filter((t) => t.arm === 0).map((t) => [pairKey(t), t]))
for (const t of report.trials.filter((t) => t.arm === 1)) {
  const key = pairKey(t),
    before = control.get(key)
  assert(before && control.delete(key))
  csv.push([key, ...[before, t].flatMap((row) => measures.map((k) => Number(row[k])))].join(','))
}
assert.equal(control.size, 0)
assert.equal(csv.length - 1, report.rounds * cases.length * workers)
writeFileSync(folder + '/pairs.csv', csv.join('\n') + '\n')
console.table(report.summary)
assert(report.trials.every((t) => t.arm === 0 || (t.pass && t.stale === t.identified)))
