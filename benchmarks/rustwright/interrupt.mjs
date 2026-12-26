// Behavioral probe of multi-field submission, independent of model policy.
// The page records the actual inputs. The controller never sees the log.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { get_encoding } from 'tiktoken'
import { Que } from '../../que.mjs'
import { openServer } from './stdio.mjs'

const [file, n = '8'] = process.argv.slice(2)
const rounds = Number(n)
assert(file && Number.isSafeInteger(rounds) && rounds > 0)
const local = (name) => fileURLToPath(new URL(name, import.meta.url))
const exe = resolve(process.env.QUE_BINARY || local('../../bin/que'))
const bin = resolve(process.env.RUSTWRIGHT_MCP)
const shell = local('../isolated-shell.sh')
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const hashes = () => ({
  que: sha(exe),
  client: sha(local('../../que.mjs')),
  mcp: sha(bin),
  chromium: sha(process.env.FRAME_HEADLESS_SHELL),
  shell: sha(shell),
  script: sha(local('interrupt.mjs')),
  tools: sha(local('stdio.mjs')),
})
const enc = get_encoding('o200k_base')
const report = { rounds, builds: hashes(), rows: [] }
const changes = {
  quiet: 'state.textContent="Draft updated"',
  panel: 'panel.hidden=false',
  dialog: 'modal.showModal()',
  replacement: 'second.replaceWith(second.cloneNode())',
  late: 'setTimeout(reveal,150)',
  watched: 'setTimeout(reveal,150)',
}
const pages = new Map()
const app = createServer((req, res) => {
  const [, key, event, index] = req.url.split('/')
  if (key === 'end') {
    res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
    res.end('<!doctype html><title>Finished</title>')
    return
  }
  const record = pages.get(key)
  if (!record) {
    res.writeHead(404)
    res.end()
    return
  }
  if (event) {
    if (req.method === 'POST' && event === 'end' && /^\d+$/.test(index))
      record.expectedEvents = Number(index)
    if (
      req.method === 'POST' &&
      ['first', 'second', 'replacement', 'shown'].includes(event) &&
      /^\d$/.test(index)
    )
      record.events[Number(index)] = event
    res.writeHead(204)
    res.end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(`<!doctype html><title>Routing</title>
    <label>Region<input id="first"></label><label>Team<input id="second"></label>
    <aside id="panel" aria-label="Review changes" hidden>
       The policy has changed. <button>Review changes</button></aside>
    <dialog id="modal" aria-label="Review changes">The policy has changed. <button>Review changes</button></dialog>
    <output id="state">Draft</output>
    <script>
      const first=document.querySelector('#first'), second=document.querySelector('#second')
      const panel=document.querySelector('#panel'), modal=document.querySelector('#modal')
      const state=document.querySelector('#state')
      let seq=0
      function record(event){navigator.sendBeacon(location.pathname+'/'+event+'/'+seq++,'')}
      addEventListener('pagehide',()=>navigator.sendBeacon(location.pathname+'/end/'+seq,''))
      function reveal(){panel.hidden=false;record('shown')}
      document.addEventListener('input',e=>{
        const event=e.target===first?'first':e.target===second?'second':'replacement'
        record(event)
        if(event==='first'){${changes[record.kind]}}
      })
    </script>`)
})
app.listen(0, '127.0.0.1')
await once(app, 'listening')
const origin = 'http://127.0.0.1:' + app.address().port
let q, m
async function trial(kind, arm, round) {
  const key = String(pages.size + 1),
    url = origin + '/' + key
  const record = { kind, arm, round, events: [] }
  pages.set(key, record)
  let result
  if (arm === 'que') {
    const r = await q.open(0, url)
    const ref = (name) => r.changes[0].nodes.find((n) => n.name === name && n.action).id
    const command =
      kind === 'watched'
        ? `fill ${ref('Region')} North;find role button name "Review changes" wait 1200;fill ${ref('Team')} Red`
        : `form ${ref('Region')} North ${ref('Team')} Red`
    const start = performance.now()
    const response = await q.run(0, command)
    record.ms = performance.now() - start
    result = response.text
    record.reason = response.reason || response.status
    record.status = response.status
    record.sent = response.sentInputs
    record.remaining = response.remaining
    if (response.status === 'PAUSE') await q.done(0, 'cancel')
    await q.done(0, 'full')
  } else {
    const r = await m.call('browser_navigate', { url })
    const fields = ['Region', 'Team'].map((name, index) => {
      const line = r.body.split('\n').find((l) => l.includes('textbox "' + name + '"'))
      return {
        target: line.match(/\[ref=(e\d+)\]/)[1],
        type: 'textbox',
        name,
        value: index ? 'Red' : 'North',
      }
    })
    const start = performance.now()
    // Separate host policy for a known delayed review. Type only the
    // first field, request the review, and return it for inspection.
    let response
    if (kind === 'watched') {
      const first = await m.call('browser_type', {
        target: fields[0].target,
        text: fields[0].value,
      })
      const next = await m.call(
        'browser_wait_for',
        { text: 'Review changes', timeout_ms: 1200 },
        true,
      )
      response = { ...next, body: [first.body, next.body].join('\n') }
    } else response = await m.call('browser_fill_form', { fields }, true)
    record.ms = performance.now() - start
    result = response.body
    record.status = response.error ? 'tool error' : 'returned'
    if (process.env.QUE_BENCH_DEBUG && round === 0) console.log(kind, response.body.slice(-230))
    await m.call('browser_snapshot', {}, true)
  }
  record.ms = +record.ms.toFixed(3)
  record.tokens = enc.encode_ordinary(result).length
  record.reviewReturned = result.includes('Review changes')
  if (kind === 'late' || kind === 'watched') {
    const until = performance.now() + 1800
    while (!record.events.includes('shown') && performance.now() < until) await delay(10)
    assert(record.events.includes('shown'), 'Expected delayed review')
  }
  return record
}
try {
  q = new Que({ executable: exe, chromium: shell, changes: true })
  m = await openServer(bin, shell)
  report.server = m.info
  await m.call('browser_resize', { width: 1280, height: 720 })
  await q.done(0, 'tabs')
  for (let round = 0; round <= rounds; round++) {
    for (const [index, kind] of Object.keys(changes).entries()) {
      for (const arm of (round + index) % 2 ? ['que', 'rustwright'] : ['rustwright', 'que']) {
        const record = await trial(kind, arm, round)
        if (round) report.rows.push(record)
      }
    }
  }
  // A pagehide beacon reports the final event count out of band. A missing
  // or delayed POST must never be interpreted as a prevented field edit.
  await q.open(0, origin + '/end')
  await m.call('browser_navigate', { url: origin + '/end' })
  const complete = () =>
    [...pages.values()].every(
      (r) => r.expectedEvents === r.events.length && Array.from(r.events).every(Boolean),
    )
  const until = performance.now() + 2500
  while (!complete() && performance.now() < until) await delay(10)
  assert(complete(), 'Incomplete page event records')
  assert.deepEqual(report.builds, hashes())
} finally {
  try {
    await Promise.all([q?.close(), m?.close()])
  } finally {
    app.closeAllConnections()
    app.close()
    enc.free()
  }
}
for (const row of report.rows) {
  assert.equal(row.events[0], 'first', 'Missing first input event')
  console.log(row.arm, row.kind, row.events.join(','), row.status, row.ms)
}
writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
