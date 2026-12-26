// One decision per checkpoint, with synthetic, locally generated appointments.
// The solver receives no seed, fixture state, answer key or application script.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { get_encoding } from 'tiktoken'
import { Que } from '../../que.mjs'
import { QueView } from '../../view.mjs'
import { actions } from './actions.mjs'

const [name, n = '20'] = process.argv.slice(2)
const rounds = Number(n)
if (!name || !/^[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(rounds) || rounds < 1)
  throw Error('Use name [rounds]')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const out = local('../runs/' + name)
if (existsSync(out)) throw Error('Choose a new run name')
const exe = resolve(process.env.QUE_BINARY || local('../../bin/que'))
const rust = resolve(process.env.CARGO_TARGET_DIR || local('target'), 'release/pw-actions')
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const hashes = () => ({
  que: sha(exe),
  rust: sha(rust),
  runner: sha(import.meta.filename),
  adapter: sha(local('actions.mjs')),
  lock: sha(local('Cargo.lock')),
  rustSource: sha(local('actions.rs')),
  client: sha(local('../../que.mjs')),
  view: sha(local('../../view.mjs')),
})
const builds = hashes()
mkdirSync(out, { recursive: true })
const tasks = ['lookup', 'booking', 'reschedule', 'status']
const modes = ['demand', 'named', 'all', 'scoped', 'full']
const rotate = (a, i) => a.slice(i % a.length).concat(a.slice(0, i % a.length))
// Labels and DOM values differ. Replacing Slot also changes its available choices.
function fixture(task, seed) {
  const providers = ['Chen', 'Kelly', 'Diaz', 'Bell']
  const times = ['09:00', '09:30', '10:00', '11:15', '13:30', '16:00']
  const available = providers.filter((_, i) => i !== seed % providers.length)
  const who = available.toSorted()[0]
  const schedules = providers.map((_, i) => times.filter((_, j) => j >= ((seed + i) % 3) + 1))
  const menu = (name, entries, disabled = []) =>
    '<select aria-label="' +
    name +
    '">' +
    entries
      .map(
        (s, i) =>
          '<option value="k' + i + '"' + (disabled.includes(s) ? ' disabled' : '') + '>' + s + '</option>',
      )
      .join('') +
    '</select>'
  const filters = Array.from({ length: 5 }, (_, i) =>
    menu('Filter ' + i, ['Any', 'Today', 'Tonight', 'Tomorrow', 'Later']),
  ).join('')
  const panel =
    menu('Provider', ['Pick', ...rotate(providers, seed)], [providers[seed % providers.length]]) +
    '<span id=target>' +
    menu('Slot', ['Pick provider']) +
    '</span><button id=review disabled>Review</button>'
  const hidden = Array.from(
    { length: 18 },
    (_, i) =>
      '<details><summary>Visit ' +
      (i + 1) +
      '</summary>' +
      panel.replaceAll('id=', 'data-id=') +
      '</details>',
  ).join('')
  const change = '<details><summary>Change appointment</summary>' + panel + '</details>'
  const status = task === 'status' || task === 'lookup'
  const slots = schedules[providers.indexOf(who)]
  const target = who + ' at ' + slots[0]
  const options = menu(
    'Slot',
    ['Pick', ...rotate(times, seed)],
    times.filter((t) => !slots.includes(t)),
  )
  const body = status
    ? filters + options + '<button id=track>Track request</button>'
    : task === 'booking'
      ? panel
      : change + hidden
  const scripts = status
    ? `document.getElementById('track').onclick=()=>note.textContent='Waiting for review'`
    : `
  const names=${JSON.stringify(providers)}
  const times=${JSON.stringify(rotate(times, seed))}
  const schedules=${JSON.stringify(schedules)}
  const provider=document.querySelector('[aria-label=Provider]')
  const deck=document.getElementById('target')
  const review=document.getElementById('review')
  const dlg=document.getElementById('approval')
  let providerChanges=0, slotChanges=0, reviews=0, submissions=0
  provider.onchange=()=>{
    providerChanges++
    const label=provider.selectedOptions[0].label
    const available=schedules[names.indexOf(label)]
    const select=document.createElement('select')
    select.setAttribute('aria-label','Slot')
    select.add(new Option('Pick',''))
    times.forEach((time,index)=>{
      const item=new Option(time,'time'+index)
      item.disabled=!available.includes(time)
      select.add(item)
    })
    deck.replaceChildren(select)
    review.disabled=true
    note.textContent='Schedule for '+label
    select.onchange=()=>{
      slotChanges++
      const detail=label+' at '+select.selectedOptions[0].label
      review.disabled=false
      note.textContent='Ready '+detail
      review.onclick=()=>{
        reviews++
        dlg.setAttribute('aria-label','Approve '+detail)
        dlg.showModal()
      }
      document.getElementById('approve').onclick=()=>{
        submissions++
        dlg.close()
        note.textContent='Saved '+detail
        navigator.sendBeacon(location.pathname+'/receipt',
          JSON.stringify([detail,providerChanges,slotChanges,reviews,submissions]))
      }
    }
  }`
  return {
    html: `<!doctype html><meta charset=utf-8><title>Local appointment</title><h1>Appointments</h1>
   ${body}<output id=note>Not saved</output>
   <dialog id=approval><button id=approve>Confirm</button></dialog>
   <script>const note=document.getElementById('note');${scripts}</script>`,
    expected: task === 'lookup' ? slots[0] : task === 'status' ? 'Waiting for review' : 'Saved ' + target,
    receipts: status ? [] : [JSON.stringify([target, 1, 1, 1, 1])],
  }
}

const pages = new Map()
const server = createServer(async (req, res) => {
  const target = pages.get(req.url)
  if (req.method === 'GET' && target) {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end(target.html)
    return
  }
  if (req.method === 'POST' && req.url.endsWith('/receipt')) {
    const record = pages.get(req.url.slice(0, -8))
    if (record) {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) break
      }
      record.received.push(body)
      res.writeHead(204).end()
      return
    }
  }
  res.writeHead(404).end()
})
const one = (entries, what) => {
  assert.equal(entries.length, 1, what)
  return entries[0]
}
// Both drivers use the same selection rule. The order changes every round.
function decide(options) {
  const valid = options.filter((x) => !x.disabled && x.label !== 'Pick').map((x) => x.label)
  assert(valid.length)
  return valid.sort()[0]
}
async function solve(driver, task, url) {
  await driver.open(url)
  if (task === 'lookup') return decide(await driver.read('Slot'))
  if (task === 'status') {
    await driver.inspect('Track request')
    await driver.click('Track request')
    return driver.status()
  }
  if (task === 'reschedule') {
    await driver.inspect('Change appointment')
    await driver.click('Change appointment')
  }
  const provider = decide(await driver.read('Provider'))
  await driver.select('Provider', provider)
  const slot = decide(await driver.read('Slot'))
  await driver.select('Slot', slot)
  const detail = provider + ' at ' + slot
  assert.equal(await driver.status(), 'Ready ' + detail)
  await driver.click('Review')
  await driver.confirm('Approve ' + detail)
  await driver.click('Confirm')
  return driver.status()
}

function onQue(client, result) {
  const view = new QueView()
  let paused = false
  const row = (role, name) =>
    one(
      view.rows.filter((r) => r.role === role && (!name || r.name === name)),
      role + ' ' + name,
    )
  async function send(cmd, inputs = 0, query = false) {
    const prefix = paused && !query ? 'replan;' : ''
    result.calls++
    const r = await client.run(0, prefix + cmd)
    result.observations.push(r.text)
    assert(view.apply(r), r.reason)
    assert.equal(r.sentInputs, inputs)
    result.inputs += r.sentInputs
    if (!query) {
      paused = r.status === 'PAUSE'
      assert.equal(r.status, paused ? 'PAUSE' : 'DONE')
      if (paused) assert.equal(r.reason, 'new_ui')
      assert.equal(r.remaining, 0)
    }
    return r
  }
  return {
    open: (url) => send('open ' + JSON.stringify(url)),
    inspect: (name) => row('button', name),
    read: async (name) => {
      const menu = row('combobox', name)
      if (menu.choices) {
        assert.equal(menu.nextChoice, undefined)
        return menu.choices
      }
      const reply = await send('options ' + menu.id, 0, true)
      assert.equal(reply.query.next, null)
      return reply.query.options
    },
    select: (name, label) => send('select ' + row('combobox', name).id + ' ' + JSON.stringify(label), 1),
    click: (name) => send('click ' + row('button', name).id, 1),
    confirm: (name) => {
      assert(paused, 'Review must pause for the modal')
      row('dialog', name)
      row('button', 'Confirm')
    },
    status: () => row('status').name,
  }
}
function onRust(page, result, full) {
  const body = page.locator('body')
  const menu = (name) => page.locator('select[aria-label="' + name + '"]:visible')
  const button = (name) =>
    name === 'Change appointment'
      ? page.getByText(name, { exact: true })
      : page.getByRole('button', { name, exact: true })
  async function action(call) {
    result.calls++
    await call
    result.inputs++
  }
  async function read(target, plain = false) {
    result.calls++
    const reply = full
      ? await body.ariaSnapshot()
      : plain
        ? await target.innerText()
        : await target.ariaSnapshot()
    result.observations.push(reply)
    return reply
  }
  return {
    async open(url) {
      result.calls++
      await page.goto(url)
    },
    async inspect(name) {
      assert((await read(button(name))).includes(name))
    },
    async read(name) {
      const snapshot = await read(menu(name))
      const lines = snapshot.split('\n')
      const i = lines.findIndex((line) => line.trim().startsWith('- combobox "' + name + '"'))
      assert(i >= 0, 'Missing menu ' + name)
      const choices = []
      for (const line of lines.slice(i + 1)) {
        const m = line.match(/^\s*- option "([^"]+)"(.*)$/)
        if (!m) break
        choices.push({ label: m[1], disabled: m[2].includes('[disabled]') })
      }
      return choices
    },
    select: (name, label) => action(menu(name).selectOption({ label })),
    click: (name) => action(button(name).click()),
    async confirm(name) {
      const content = await read(page.locator('dialog'))
      assert(content.includes('dialog "' + name + '"') && content.includes('button "Confirm"'))
    },
    async status() {
      const text = await read(page.locator('output'), true)
      if (!full) return text
      return one([...text.matchAll(/^\s*- status: (.+)$/gm)], 'status')[1]
    },
  }
}

const report = {
  builds,
  rounds,
  node: process.version,
  encoding: 'o200k_base',
  chromium: '',
  playwright: JSON.parse(readFileSync(local('../../node_modules/playwright-core/package.json'))).version,
  cases: [],
}
const drivers = {}
let play
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
async function trial(task, mode, seed, warm = false) {
  const path = '/' + pages.size
  const scenario = { ...fixture(task, seed), received: [] }
  pages.set(path, scenario)
  const result = { mode, task, seed, calls: 0, inputs: 0, observations: [] }
  const driver = drivers[mode] ? onQue(drivers[mode], result) : onRust(play.page, result, mode === 'full')
  const start = performance.now()
  const answer = await solve(driver, task, origin + path)
  result.ms = performance.now() - start
  assert.equal(answer, scenario.expected)
  assert.equal(result.inputs, { lookup: 0, status: 1, booking: 4, reschedule: 5 }[task])
  if (!warm) {
    scenario.result = result
    report.cases.push(result)
  }
}
try {
  play = await actions()
  report.chromium = play.build
  for (const mode of ['demand', 'all', 'named'])
    drivers[mode] = new Que({
      executable: exe,
      chromium: local('../isolated-shell.sh'),
      workers: 1,
      changes: true,
      choices: mode === 'named' ? ['Provider', 'Slot'] : mode === 'all',
    })
  for (const mode of modes) await trial('booking', mode, 0, true)
  for (let seed = 0; seed < rounds; seed++) {
    for (const task of rotate(tasks, seed)) {
      for (const mode of rotate(modes, seed + tasks.indexOf(task))) await trial(task, mode, seed)
    }
    console.log('Round', seed + 1, 'of', rounds)
  }
  // Verify the independent loopback ledger outside the timed region.
  for (let i = 0; i < 50 && [...pages.values()].some((r) => r.received.length < r.receipts.length); i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
} finally {
  try {
    await Promise.all([...Object.values(drivers).map((q) => q.close()), play?.close()])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}
for (const r of pages.values()) {
  assert.deepEqual(r.received, r.receipts)
  if (r.result) r.result.receipts = r.received.length
}
assert.deepEqual(builds, hashes())
assert.equal(report.cases.length, rounds * modes.length * tasks.length)
const encoder = get_encoding(report.encoding)
for (const r of report.cases) {
  r.tokens = r.observations.reduce((n, text) => n + encoder.encode_ordinary(text).length, 0)
  r.observationCount = r.observations.length
  delete r.observations
}
encoder.free()
const median = (values) => {
  const v = values.toSorted((a, b) => a - b)
  return (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2
}
for (const task of tasks)
  for (const mode of modes) {
    const rows = report.cases.filter((r) => r.task === task && r.mode === mode)
    assert.equal(rows.length, rounds)
    console.log(
      task,
      mode,
      ...['ms', 'tokens', 'calls'].map((k) => k + '=' + Number(median(rows.map((r) => r[k])).toFixed(2))),
    )
  }
writeFileSync(out + '/report.json', JSON.stringify(report) + '\n', { flag: 'wx' })
