// Compare native defaults, opt-out and named previews on the same binary.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { Que } from '../que.mjs'
import { QueView } from '../view.mjs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const [name, n = '18', binary = 'bin/que'] = process.argv.slice(2)
if (!name || !/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(+n) || +n < 1)
  throw Error('Use name [rounds] [candidate_binary]')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const output = local('runs/' + name),
  exe = resolve(binary)
if (existsSync(output)) throw Error('Choose a new run name')
mkdirSync(output, { recursive: true })
const file = output + '/report.json'
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const workers = 4,
  rounds = +n
const report = { binary: sha(exe), harness: sha(import.meta.filename), workers, rounds, trials: [] }
const branches = ['explicit', 'preview', 'named']
const fixtures = ['discover', 'book', 'filter', 'incidental', 'long']
// The same filter is used for all five tasks, including those that need no choices.
const names = ['List4', 'Service', 'Slot', 'Provider']
const q = {}
const group = (fn) => Promise.all(Array.from({ length: workers }, (_, i) => fn(i)))
const menu = (name, entries, event = '') =>
  `<select aria-label="${name}" onchange="${event}">` +
  entries.map((v, i) => '<option value="v' + i + '">' + v + '</option>').join('') +
  '</select>'
const service = ['Pick', 'Consult', 'Emergency', 'Cleaning', 'Checkup']
const choices = ['Any day', 'Morning', 'Evening', 'Night']
function html(kind) {
  const menus = Array.from({ length: 6 }, (_, i) =>
    menu('List' + i, ['Any', 'Level A', 'Level B', 'Level C', 'Level D', 'Level E', 'Level F', 'Level G']),
  ).join('')
  const update =
    "document.querySelector('[aria-label=Slot]').innerHTML='<option>Choose</option><option>10 am</option><option>2 pm</option>'"
  const form =
    kind === 'book'
      ? menu('Service', service, update) + menu('Slot', ['Unselected'])
      : kind === 'discover'
        ? menu('Service', service) +
          menu('Slot', choices) +
          menu('Provider', ['Any provider', 'Roberts', 'Cheng', 'Ali'])
        : kind === 'long'
          ? menu(
              'District',
              Array.from({ length: 90 }, (_, i) => 'Zone ' + i),
            )
          : menus
  const receipt =
    kind === 'book'
      ? "o.textContent=Array.from(document.querySelectorAll('select'),s=>s.selectedOptions[0].label).join(' / ')"
      : "o.textContent='Reviewed'"
  return (
    'data:text/html;charset=utf-8,' +
    encodeURIComponent(
      `<!doctype html>${form}<button onclick="${receipt}">Review</button><output id=o>Draft</output>`,
    )
  )
}
async function attempt(b, kind, i, url) {
  // Apply every response, including PAUSE and cancel, to the same view.
  const client = q[b],
    view = new QueView(),
    replies = []
  const accept = (r) => {
    assert(view.apply(r))
    replies.push(r)
    return r
  }
  const take = async (who) => {
    const m = view.rows.find((n) => n.name === who)
    if (m.choices) return m.choices
    return accept(await client.options(i, m.id)).query.options
  }
  const choose = async (who, pattern) => {
    const arr = await take(who)
    const target = arr.find((v) => !v.disabled && !v.clipped && pattern.test(v.label))
    assert(target)
    const r = accept(await client.select(i, who, target.label))
    if (b === 'preview' && who === 'Service') {
      const slot = view.rows.find((n) => n.name === 'Slot')
      assert.equal(r.reason, 'new_ui')
      assert.deepEqual(r.feedback.menus.find((m) => m.id === slot.id).choices, ['Choose', '10 am', '2 pm'])
    }
    if (r.status === 'PAUSE') {
      assert.equal(r.reason, 'new_ui')
      assert.equal(r.remaining, 0)
      accept(await client.done(i, 'cancel'))
    }
  }
  const handle = await client.open(i, url)
  const t0 = performance.now()
  accept(handle)
  if (b === 'preview') {
    const menus = view.rows.filter((n) => n.role === 'combobox' && n.choices)
    assert(menus.length > 0 && menus.length <= 6)
    assert.deepEqual(handle.feedback.menus.map((m) => m.id), menus.map((m) => m.id))
    for (const m of menus) assert(m.choices.length <= 8)
  }
  if (kind === 'discover') {
    for (const [name, expect] of [
      ['Service', service],
      ['Slot', choices],
      ['Provider', ['Any provider', 'Roberts', 'Cheng', 'Ali']],
    ]) {
      assert.deepEqual(
        (await take(name)).map((o) => o.label),
        expect,
      )
    }
  } else if (kind === 'book') {
    await choose('Service', /^Cleaning$/)
    await choose('Slot', /^2 pm$/)
    assert.match(accept(await client.done(i, 'click Review')).text, /status:Cleaning \/ 2 pm/)
  } else if (kind === 'filter') {
    assert.equal((await take('List4')).at(-1).label, 'Level G')
  } else if (kind === 'long') {
    const hit = accept(await client.options(i, 'District', { contains: '87' }))
    assert.equal(hit.query.options[0].label, 'Zone 87')
  } else assert.match(accept(await client.done(i, 'click Review')).text, /status:Reviewed/)
  const postOpen = performance.now() - t0
  const sum = (k) => replies.reduce((s, r) => s + r.metrics[k], 0)
  return {
    postOpen,
    calls: replies.length,
    ms: sum('elapsedUs') / 1000,
    bytes: sum('observationBytes'),
    inputs: replies.reduce((s, r) => s + r.sentInputs, 0),
    text: replies.map((r) => r.text),
  }
}
try {
  for (const b of branches) {
    q[b] = new Que({
      executable: exe,
      offline: true,
      workers,
      metrics: true,
      changes: true,
      // Preview runs must exercise an unconfigured client and binary.
      ...(b === 'preview' ? {} : { choices: b === 'named' ? names : false }),
      chromium: local('isolated-shell.sh'),
    })
    await group((i) => q[b].open(i, 'data:text/html,Ready'))
  }
  // Rotate mode and scenario order across rounds to spread warmup costs.
  for (let round = 0; round < rounds; round++) {
    for (const z of fixtures.keys()) {
      const kind = fixtures[(z + round) % fixtures.length],
        url = html(kind)
      for (const ix of branches.keys()) {
        const build = branches[(round + ix + fixtures.indexOf(kind)) % branches.length]
        const begin = performance.now()
        const rows = await group((i) => attempt(build, kind, i, url))
        const ms = performance.now() - begin
        for (const r of rows) assert.equal(r.inputs, kind === 'book' ? 3 : kind === 'incidental' ? 1 : 0)
        report.trials.push({ round, kind, build, ms, rows })
      }
    }
  }
} finally {
  await Promise.all(Object.values(q).map((client) => client.close()))
}
assert.equal(sha(exe), report.binary)
const flat = report.trials.flatMap((t) => t.rows)
const tokens = JSON.parse(
  execFileSync(process.execPath, [local('tokenize.cjs')], {
    input: JSON.stringify(flat.map((r) => r.text)),
    maxBuffer: 8e6,
  }),
)
assert.equal(tokens.length, flat.length)
// Save counters only. The tokenizer runs once, outside browser measurements.
flat.forEach((r, i) => {
  r.tokens = tokens[i]
  delete r.text
})
writeFileSync(file, JSON.stringify(report) + '\n', { flag: 'wx' })
const p50 = (values) => {
  const v = values.sort((a, b) => a - b)
  return (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2
}
for (const kind of fixtures)
  for (const build of branches) {
    const groups = report.trials.filter((t) => t.kind === kind && t.build === build),
      rows = groups.flatMap((t) => t.rows)
    const stats = ['calls', 'tokens', 'ms', 'postOpen']
      .map((k) => k + ' ' + p50(rows.map((t) => t[k])).toFixed(2))
      .join(', ')
    console.log(
      kind,
      build,
      rows.length,
      'passed',
      stats,
      'wall per group',
      p50(groups.map((t) => t.ms)).toFixed(2),
    )
  }
