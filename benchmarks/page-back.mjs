// Compare an app button that calls history.back() with Que's native Back command.
// Both drivers are local. The server records no credentials, URLs or model prompts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { get_encoding } from 'tiktoken'
import { Que } from '../que.mjs'

const [name, before, after, n = '2', count = '4'] = process.argv.slice(2)
const rounds = Number(n), workers = Number(count)
if (!name || !/^[a-z0-9-]+$/.test(name) || !before || !after ||
    !Number.isSafeInteger(rounds) || rounds < 1 ||
    !Number.isInteger(workers) || workers < 1 || workers > 16)
  throw Error('Use name baseline_binary candidate_binary [rounds] [workers]')
const local = p => fileURLToPath(new URL(p, import.meta.url))
const folder = local('runs/' + name)
mkdirSync(local('runs/'), { recursive: true })
mkdirSync(folder)
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const builds = { before: resolve(before), after: resolve(after) }
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const hashes = () => ({
  before: sha(builds.before), after: sha(builds.after),
  harness: sha(import.meta.filename), client: sha(local('../que.mjs')),
})
const enc = get_encoding('o200k_base')
const report = { rounds, workers, hashes: hashes(), rows: [], commands: {} }
const kinds = ['button', 'jump', 'push', 'show', 'explicit', 'link', 'command', 'redirect', 'page']
const server = createServer((req, res) => {
  const [, kind] = req.url.split('/')
  if (kind === 'redirect') {
    res.writeHead(302, { location: req.url.replace('/redirect/', '/button/') })
    res.end()
    return
  }
  const action = kind === 'jump' ? 'history.go(-2)' :
    kind === 'show' ? 'list()' : kind === 'link' ? "location.assign('about:blank')" : 'history.back()'
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html>
    <h1 id=h>List</h1>
    <button onclick="showDetails()">Show</button>
    <button onclick="${action}">Back</button>
    <button onclick="sessionStorage.saved='yes';state.textContent='Saved'">Save</button>
    <output id=state>Draft</output>
    <script>
      if(sessionStorage.saved)state.textContent='Saved'
      function list(){h.textContent='List'}
      function showDetails(){
        ${kind === 'push' || kind === 'jump' ? "history.pushState({}, '', '#detail')" : ''}
        h.textContent='Details'
      }
      onpopstate=list
    </script>`)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const group = fn => Promise.all(Array.from({ length: workers }, (_, i) => fn(i)))
const recordedErrors = new WeakSet()
async function exercise(q, build, round, worker, kind) {
  const entry = origin + '/' + kind + '/' + round + '/' + worker
  const home = entry.replace('/redirect/', '/button/')
  const starter = kind === 'button' || kind === 'jump' || kind === 'redirect'
  const blank = starter || kind === 'explicit' || kind === 'link'
  const previous = home + '/previous'
  const navigation = blank || kind === 'page'
  if (kind === 'explicit') await q.open(worker, 'about:blank')
  if (kind === 'page') await q.open(worker, previous)
  const initial = await q.open(worker, entry)
  await q.done(worker, 'click Show')
  const batch = kind === 'command' ? 'back;click Save' : navigation ? 'click Back;click Save' : 'click Back'
  // Preserve uncertain outcomes in the denominator. Inspect the page, never replay the click.
  const outcome = await q.run(worker, batch).catch(error => {
    if (error.reply?.reason === 'outcome_unknown') {
      recordedErrors.add(error)
      return error.reply
    }
    throw error
  })
  const full = await q.run(worker, 'full')
  const address = await q.run(worker, 'url')
  const expected = 'url ' + JSON.stringify(blank ? 'about:blank' : kind === 'page' ? previous : home)
  const atExpected = address.text === expected
  const sentOnce = outcome.sentInputs === (kind === 'command' ? 0 : 1)
  const held = outcome.status === 'PAUSE' && (navigation
    ? outcome.reason === 'navigation' && outcome.remaining === 1
    : outcome.reason === 'no_history' && outcome.remaining === 2)
  if (outcome.status === 'PAUSE') await q.done(worker, 'cancel')
  const onApp = navigation && atExpected
    ? await q.run(worker, kind === 'link' ? 'back' : 'forward')
    : full
  const draft = /status:Draft/.test(onApp.text)
  const restored = (await q.run(worker, 'url')).text === 'url ' + JSON.stringify(home)
  const listed = kind !== 'push' && kind !== 'show' || /heading:List/.test(full.text)
  const flagged = !!outcome.startupBlank
  const notice = /^HISTORY startup_blank$/m.test(outcome.text)
  const checked = !!full.startupBlank && !!address.startupBlank
  const any = flagged || notice || !!full.startupBlank || !!address.startupBlank
  const correct = starter ? flagged && notice && checked : !any
  const valid = atExpected && sentOnce && draft && restored && listed &&
    (!(navigation || kind === 'command') || held) && !onApp.startupBlank && !initial.startupBlank
  return { build, round, worker, kind, starter, flagged, notice, checked, correct, valid,
    atExpected, sentOnce, held, draft, restored, listed, reason: outcome.reason,
    status: outcome.status, actionUs: outcome.metrics.elapsedUs, tokens: enc.encode_ordinary(outcome.text).length }
}
const clients = {}
try {
  for (const [build, executable] of Object.entries(builds)) {
    process.env.BROWSER_TRACE = folder + '/' + build + '.csv'
    clients[build] = new Que({
      chromium: local('isolated-shell.sh'), workers, executable, metrics: true,
    })
  }
  for (let r = 0; r < rounds; r++) {
    for (const k of kinds.keys()) {
      const order = (r + k) % 2 ? ['after', 'before'] : ['before', 'after']
      for (const build of order) {
        const q = clients[build]
        if (r || k) await group(i => q.done(i, 'reset'))
        // Alternate batches of identical actions and mixed concurrent sites.
        report.rows.push(...await group(i => exercise(q, build, r, i, kinds[(k + (r % 2 ? i : 0)) % kinds.length])))
      }
    }
  }
} finally {
  enc.free()
  server.close()
  await Promise.all(Object.values(clients).map(q => q.close().catch(error => {
    // close() also reports the first command error. Suppress only that exact duplicate.
    if (!recordedErrors.has(error)) throw error
  })))
}
for (const build of Object.keys(builds)) {
  const rows = report.rows.filter(r => r.build === build)
  const methods = readFileSync(folder + '/' + build + '.csv', 'utf8').trim().split('\n').map(s => s.split(','))
  const count = (method, label) => methods.filter(m => m[1] === method && (!label || m[2] === label)).length
  report.commands[build] = {
    reads: count('Page.getNavigationHistory'),
    moves: count('Page.navigateToHistoryEntry'),
    presses: count('Input.dispatchMouseEvent', 'down'),
    releases: count('Input.dispatchMouseEvent', 'up'),
  }
  for (const kind of kinds) {
    const a = rows.filter(r => r.kind === kind)
    console.log(build, kind, 'identified', a.filter(t => t.correct).length,
      'valid', a.filter(t => t.valid).length, 'of', a.length)
  }
}
assert.deepEqual(hashes(), report.hashes)
writeFileSync(folder + '/report.json', JSON.stringify(report) + '\n', { flag: 'wx' })
assert.equal(report.rows.length, 2 * rounds * workers * kinds.length)
assert(report.rows.filter(row => row.build === 'after').every(row => row.valid && row.correct))
for (const c of Object.values(report.commands)) {
  assert.equal(c.moves, 6 * rounds * workers)
  assert.equal(c.presses, (2 * kinds.length - 1) * rounds * workers)
  assert.equal(c.releases, c.presses)
}
