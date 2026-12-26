// Exercise the same queued action against two local builds. No network or model calls.
// A synthetic receipt records what the page saw, independently of Que's pause reason.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { get_encoding } from 'tiktoken'
import { withQue } from '../que.mjs'
import { QueView } from '../view.mjs'

const [name, before, after, n = '8', w = '4'] = process.argv.slice(2)
const rounds = Number(n),
  workers = Number(w)
if (
  !name ||
  !before ||
  !after ||
  !/^[a-z0-9-]+$/.test(name) ||
  !Number.isSafeInteger(rounds) ||
  rounds < 1 ||
  !Number.isSafeInteger(workers) ||
  workers < 1 ||
  workers > 16
)
  throw Error('Use name old_binary candidate_binary [rounds] [workers]')
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const folder = local('runs/' + name)
assert(!existsSync(folder), 'Choose a new run name')
mkdirSync(folder, { recursive: true })
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const builds = { before: resolve(before), after: resolve(after) }
// Older Que builds hide closed menus by default and predate --no-choices.
// Detect the flag outside the timed region. Each trial verifies the actual row.
const optOut = Object.fromEntries(Object.entries(builds).map(([k, file]) =>
  [k, execFileSync(file, ['--agent', '--help'], {encoding:'utf8'}).includes('--no-choices')]))
const encoding = get_encoding('o200k_base')
const tokens = (text) => encoding.encode(text, [], []).length
const hash = () => ({
  before: sha(builds.before),
  after: sha(builds.after),
  harness: sha(import.meta.filename),
  client: sha(local('../que.mjs')),
  view: sha(local('../view.mjs')),
})
const report = { workers, rounds, binaries: hash(), rows: [] }
const cases = [
  'plain',
  'focused',
  'shadow',
  'hidden',
  'picker',
  'prevented',
  'focus-only',
  'direct',
]
function page(kind, seed) {
  const hide = kind === 'hidden' ? '<option hidden>Private</option>'.repeat(64) : ''
  const form = `<select aria-label="Service"><option value="opaque">Choose</option>${hide}
    <optgroup disabled label="Closed"><option>Archived</option></optgroup>
    <option value="internal" label="Consult ${seed}">Secret</option></select>
    <button>Picker</button><button>Commit</button><output>Draft</output>`
  return (
    'data:text/html;charset=utf-8,' +
    encodeURIComponent(`<!doctype html>
   <div id=host></div><script>
   const root=${kind === 'shadow' ? "host.attachShadow({mode:'open'})" : 'host'};
   root.innerHTML=${JSON.stringify(form)};
   const s=root.querySelector('select'), [picker,save]=root.querySelectorAll('button')
   let count=0, seen=false
   s.addEventListener('click',()=>{seen=s.matches(':open')})
   ${kind === 'prevented' ? 's.onmousedown=e=>e.preventDefault()' : ''}
   picker.onclick=()=>{s.showPicker();seen=s.matches(':open')}
   save.onclick=()=>{
     const choice=s.value==='internal'?'selected':'default'
     root.querySelector('output').textContent=[++count,choice,seen?'shown':'closed'].join(' ')
   }
   </script>`)
  )
}
async function trial(q, w, kind, seed, preview) {
  const view = new QueView()
  const initial = await q.open(w, page(kind, seed))
  assert(view.apply(initial))
  const menu = () => view.rows.find((r) => r.role === 'combobox')
  const receipt = () => view.rows.find((r) => r.role === 'status').name
  assert.equal(receipt(), 'Draft')
  const first = menu()
  // Replanning changes subsequent revision numbers. Compare every structured
  // row, and count the complete transcript including its revision header.
  const initialHash = createHash('sha256').update(JSON.stringify(view.rows)).digest('hex')
  assert.equal(Boolean(first.choices), preview)
  if (kind === 'focused') assert(view.apply(await q.done(w, 'focus Service')))
  const label = `Consult ${seed}`
  const action =
    kind === 'picker'
      ? 'click Picker'
      : kind === 'focus-only'
        ? 'focus Service'
        : kind === 'direct'
          ? `select Service "${label}"`
          : 'click Service'
  const start = performance.now()
  const result = await q.run(w, action + ';click Commit')
  const ms = performance.now() - start
  assert(view.apply(result))
  const open = !!menu().menuOpen
  const paused = result.status === 'PAUSE' && result.reason === 'new_ui'
  const pending = receipt() === 'Draft'
  const closeControl = ['focus-only', 'direct', 'prevented'].includes(kind)
  const useful = menu().choices?.some((r) => r.label === label) ?? false
  const exposed = menu().choices?.length ?? 0
  const next = menu().nextChoice ?? null
  assert.doesNotMatch(result.text, /internal|Secret|Private|opaque/)
  let queries = 0
  if (paused) {
    // Use the labels actually reported by the driver, including pagination.
    let choices = menu().choices ?? []
    if (next !== null) {
      const more = await q.options(w, first.id, { from: next })
      assert.equal(more.sentInputs, 0)
      assert.equal(more.reason, 'held')
      assert.equal(more.query.next, null)
      choices = [...choices, ...more.query.options]
      queries++
    }
    const enabled = choices.filter(
      (x) => !x.clipped && !x.disabled && x.label.startsWith('Consult '),
    )
    assert.equal(enabled.length, 1)
    assert.equal(enabled[0].label, label)
    const recovery = await q.replan(
      w,
      `select Service ${JSON.stringify(enabled[0].label)};click Commit`,
    )
    assert.equal(recovery.status, 'DONE', recovery.text)
    assert.equal(recovery.sentInputs, 2)
    assert(view.apply(recovery))
  }
  const full = await q.done(w, 'full')
  assert(view.apply(full))
  const saved = receipt()
  const ok = closeControl
    ? !paused &&
      !open &&
      result.sentInputs === 2 &&
      saved === (kind === 'direct' ? '1 selected closed' : '1 default closed')
    : paused &&
      pending &&
      open &&
      result.sentInputs === 1 &&
      result.remaining === 1 &&
      saved === '1 selected shown' &&
      (kind === 'hidden' ? exposed === 1 && next === 64 : useful)
  return {
    w,
    seed,
    kind,
    preview,
    closeControl,
    ms,
    paused,
    open,
    pending,
    useful,
    exposed,
    next,
    queries,
    sent: result.sentInputs,
    remaining: result.remaining,
    saved,
    ok,
    initialHash,
    initialTokens: tokens(initial.text),
    updateTokens: tokens(result.text),
    initialBytes: Buffer.byteLength(initial.text),
    updateBytes: Buffer.byteLength(result.text),
  }
}
for (const preview of [false, true])
  for (const key of preview ? ['after', 'before'] : ['before', 'after']) {
    await withQue(
      {
        executable: builds[key],
        workers,
        offline: true,
        strict: true,
        changes: true,
        choices: preview || (optOut[key] ? false : undefined),
      },
      async (q) => {
        for (let round = 0; round < rounds; round++)
          for (let j = 0; j < cases.length; j++) {
            const rows = await Promise.all(
              Array.from({ length: workers }, (_, w) =>
                trial(q, w, cases[(j + w + round) % cases.length], round * workers + w, preview),
              ),
            )
            report.rows.push(...rows.map((r) => ({ build: key, ...r })))
          }
      },
    )
  }
assert.deepEqual(hash(), report.binaries)
encoding.free()
writeFileSync(folder + '/report.json', JSON.stringify(report, null, 2) + '\n')
for (const key of ['before', 'after']) {
  for (const k of cases) {
    const rows = report.rows.filter((r) => r.build === key && r.kind === k)
    console.log(
      key,
      k,
      rows.filter((r) => r.ok).length + '/' + rows.length,
      [...new Set(rows.map((r) => r.saved))].join(', '),
    )
  }
}
const old = report.rows.filter((r) => r.build === 'before')
const recent = report.rows.filter((r) => r.build === 'after')
assert.equal(old.length, rounds * workers * cases.length * 2)
assert.equal(old.length, recent.length)
for (const [i, row] of recent.entries()) {
  for (const key of ['w', 'seed', 'kind', 'preview', 'initialHash', 'initialTokens'])
    assert.equal(row[key], old[i][key], key)
  assert(row.ok, JSON.stringify(row))
}
