// Local, deterministic agent-interface comparison. Only UI references returned
// by each tool may be used. All receipt and action checks run on both arms.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { get_encoding } from 'tiktoken'
import { Que } from '../../que.mjs'
import { QueView } from '../../view.mjs'
import { tasks } from '../decisions/tasks.mjs'
import { patch } from '../line-patch.mjs'
import { openServer } from './stdio.mjs'

const [file, count = '12', variant, ...extra] = process.argv.slice(2)
assert(extra.length === 0 && (variant === undefined || variant === '--compare-tables'))
const compareTables = variant === '--compare-tables'
const rounds = Number(count)
assert(file && Number.isSafeInteger(rounds) && rounds > 0)
const local = (name) => fileURLToPath(new URL(name, import.meta.url))
const executable = resolve(process.env.QUE_BINARY || local('../../bin/que'))
const binary = resolve(process.env.RUSTWRIGHT_MCP)
const shell = local('../isolated-shell.sh')
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const builds = () => ({
  que: sha(executable),
  mcp: sha(binary),
  chromium: sha(process.env.FRAME_HEADLESS_SHELL),
  client: sha(local('../../que.mjs')),
  view: sha(local('../../view.mjs')),
  agent: sha(local('agent.mjs')),
  tools: sha(local('stdio.mjs')),
  tasks: sha(local('../decisions/tasks.mjs')),
  patch: sha(local('../line-patch.mjs')),
  shell: sha(shell),
})
const report = { rounds, compareTables, builds: builds(), encoding: 'o200k_base', rows: [] }
const enc = get_encoding(report.encoding)
const tokens = (s) => enc.encode_ordinary(s).length
const site = createServer((req, res) => {
  const name = req.url.slice(1)
  if (!Object.hasOwn(tasks, name)) {
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' })
  const url = tasks[name].url
  res.end(decodeURIComponent(url.slice(url.indexOf(',') + 1)))
})
site.listen(0, '127.0.0.1')
await once(site, 'listening')
const origin = 'http://127.0.0.1:' + site.address().port
const arms = ['rustwright', 'que', compareTables ? 'que-tables' : 'que-batch']
const names = ['alerts', 'dispatch', 'fares']

// Extract refs and adjacent visible labels only. Native table records include
// cell roles. MCP may expose the same visible cells as quoted generic nodes.
function mcpRows(body) {
  const rows = []
  const lines = body.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)- ([\w-]+)(?: "([^"]*)")?.*?\[ref=(e\d+)\]/.exec(lines[i])
    if (!match) continue
    const [, indent, role, title, id] = match
    const child = /^(\s*)- (?:text: (.*)|generic "([^"]+)")/.exec(lines[i + 1] || '')
    const name = title || (child && child[1].length > indent.length && (child[2] || child[3])) || ''
    const cells = lines.slice(Math.max(0, i - 5), i).flatMap((l) => {
      const m = /^\s*- (?:cell|generic) "([^"]+)"/.exec(l)
      return m ? [m[1]] : []
    })
    rows.push({ role, name, id, cells })
  }
  return rows
}
function queRows(view) {
  const cells = new Map()
  return view.rows.map((n) => {
    const context = n.role === 'row' ? [] : cells.get(n.parent)
    if (context) {
      cells.set(n.id, context)
      if (n.role === 'cell' && !n.action && !n.masked) context.push(n.name)
    }
    return { ...n, cells: context }
  })
}

const clients = new Map()
let mcp
async function trial(arm, name, round) {
  const native = arm !== 'rustwright'
  const grouped = arm === 'que-batch'
  const q = clients.get(arm)
  let held = false
  const view = new QueView()
  const steps = [],
    calls = []
  let nodes = [],
    inputs = 0,
    stage = 'open',
    visible = '',
    last = ''
  const url = origin + '/' + name
  const control = (role, label, cells = []) => {
    const hits = nodes.filter(
      (n) => n.role === role && n.name === label && cells.every((s) => n.cells?.includes(s)),
    )
    assert.equal(hits.length, 1, 'missing or ambiguous ' + role + ' ' + label)
    return hits[0].id
  }
  const click =
    (label, cells, role = 'button') =>
    () => ({ type: 'click', id: control(role, label, cells) })
  const fill = (label, text) => () => ({ type: 'fill', id: control('textbox', label), text })
  function record(body, started) {
    calls.push({ stage, ms: +(performance.now() - started).toFixed(3) })
    steps.push(body)
    last = body
  }
  async function remote(tool, args) {
    const started = performance.now()
    const { body } = await mcp.call('browser_' + tool, args)
    nodes = mcpRows(body)
    visible = body
    record(body, started)
  }
  async function que(cmd, writes) {
    const started = performance.now()
    const r = await q.run(0, (held ? 'replan;' : '') + cmd)
    held = r.status === 'PAUSE'
    if (held) assert.equal(r.reason, 'new_ui')
    assert.equal(r.sentInputs, writes)
    assert.equal(r.remaining, 0)
    assert(view.apply(r))
    nodes = queRows(view)
    const marker = held ? 'PAUSE new_ui sent=' + r.sentInputs + ' remaining=' + r.remaining : 'DONE'
    const extra = view.alternatives()
    record([r.text, extra, marker].filter(Boolean).join('\n'), started)
    visible = view.rows.map((n) => n.name).join('\n')
  }
  async function send(...specs) {
    if (!grouped && specs.length > 1) {
      for (const one of specs) await send(one)
      return
    }
    const commands = specs.map((fn) => fn())
    if (native) {
      const script = commands.map(({ type, id, text }) =>
        type === 'fill' ? 'fill ' + id + ' ' + JSON.stringify(text) : 'click ' + id,
      )
      if (stage === 'slots') script.push('find role radio fresh 1500')
      await que(script.join(';'), commands.length)
    } else {
      const { id, type, text } = commands[0]
      await remote(
        type === 'fill' ? 'type' : 'click',
        type === 'fill' ? { target: id, text } : { target: id },
      )
      if (stage === 'slots' && !visible.includes('15:10 · locker · free')) {
        await remote('wait_for', { text: '15:10 · locker · free', timeout_ms: 1500 })
        if (!nodes.some((n) => n.role === 'radio')) await remote('snapshot', {})
      }
    }
    inputs += commands.length
  }
  const start = performance.now()
  let ms, failure
  try {
    if (native) await que('open ' + JSON.stringify(url), 0)
    else await remote('navigate', { url })
    if (name === 'dispatch') {
      stage = 'locate shipment'
      await send(click('Manage', ['CT-429', 'Sable', 'East', 'Standard']))
      assert(visible.includes('Desk reference'))
      stage = 'preferences'
      await send(fill('Desk reference', 'Q7M'), click('Send SMS', [], 'checkbox'))
      stage = 'slots'
      await send(click('Check times'))
      assert.equal(nodes.filter((n) => n.role === 'radio').length, 4)
      stage = 'review dispatch'
      await send(click('15:10 · locker · free', [], 'radio'), click('Review change'))
      assert(visible.includes('CT-429 — Q7M — 15:10 · locker · free — SMS off'))
      stage = 'confirm'
      await send(click('Confirm'))
    } else if (name === 'fares') {
      stage = 'select quote'
      await send(click('Select', ['Hill', '15:40', '0', 'Yes', '$52']))
      stage = 'review quote'
      await send(fill('Traveler', 'Sam Vale'), click('Review'))
      assert(visible.includes('Fare changed'))
      assert(visible.includes('$68'))
      stage = 'return'
      await send(click('See other routes'))
      stage = 'choose alternative'
      await send(click('Select', ['East', '15:51', '0', 'Yes', '$59']))
      stage = 'review final'
      await send(click('Review'))
      assert(visible.includes('Sam Vale') && visible.includes('East — $59'))
      stage = 'buy'
      await send(click('Buy ticket'))
    } else {
      stage = 'workspace'
      await send(click('North staging'))
      stage = 'update switches'
      await send(
        click('Pager', [], 'switch'),
        click('Daily digest', [], 'switch'),
        fill('Escalation code', 'SR-08'),
      )
      stage = 'apply'
      await send(click('Apply rule'))
    }
    stage = 'visible receipt'
    ms = performance.now() - start
    assert.equal(inputs, name === 'alerts' ? 5 : 7)
    assert(last.includes(tasks[name].receipt), 'missing current receipt')
    // Check again on the actual page. Exclude this extra read from both
    // latency and tokens. The fixtures invalidate duplicate or wrong writes.
    stage = 'check receipt'
    const verify = native
      ? (await q.run(0, 'full')).text
      : (await mcp.call('browser_snapshot')).body
    assert(verify.includes(tasks[name].receipt), 'missing verification receipt')
  } catch (e) {
    ms ??= performance.now() - start
    failure = { stage, type: e.name }
    if (process.env.QUE_BENCH_DEBUG)
      console.error(arm, name, stage, e.message.slice(0, 160), last.slice(-520))
  }
  if (native && held) {
    await q.done(0, 'cancel')
    held = false
  }
  const textTokens = steps.map(tokens)
  // Sensitivity check for hosts retaining the previous snapshot. Patches
  // include changed refs, use the smaller representation per reply and
  // round-trip through a decoder. Conversion is outside the timer.
  const patchedTokens = native
    ? undefined
    : steps.reduce(
        (sum, text, i) =>
          sum +
          (i === 0 ? textTokens[i] : Math.min(textTokens[i], tokens(patch(steps[i - 1], text)))),
        0,
      )
  return {
    arm,
    name,
    round,
    ok: !failure,
    failure,
    ms: +ms.toFixed(3),
    calls: steps.length,
    inputs,
    tokens: textTokens.reduce((a, b) => a + b, 0),
    textTokens,
    patchedTokens,
    steps: calls,
  }
}
try {
  // Each policy has its own long-lived browser. A monotonically increasing
  // reference consumes more tokens as it grows, so keep page counts equal.
  for (const arm of arms.filter((a) => a !== 'rustwright')) {
    clients.set(
      arm,
      new Que({
        executable,
        chromium: shell,
        changes: true,
        compactTables: arm === 'que-tables',
      }),
    )
  }
  mcp = await openServer(binary, shell)
  report.server = mcp.info
  // Match viewport and pay launch costs before any timed attempt.
  await mcp.call('browser_resize', { width: 1280, height: 720 })
  for (const client of clients.values()) await client.done(0, 'tabs')
  for (let round = 0; round <= rounds; round++) {
    const start = round % names.length
    for (const name of [...names.slice(start), ...names.slice(0, start)]) {
      const offset = (round + names.indexOf(name)) % arms.length
      const order = round % 2 ? [...arms] : arms.toReversed()
      for (const arm of [...order.slice(offset), ...order.slice(0, offset)]) {
        const row = await trial(arm, name, round)
        if (round) report.rows.push(row)
        if (!round || !row.ok)
          console.log(round, name, arm, row.ok, row.ms, row.tokens, row.failure?.stage || '')
      }
    }
  }
  assert.deepEqual(builds(), report.builds)
} finally {
  site.closeAllConnections()
  site.close()
  enc.free()
  await Promise.all([mcp?.close(), ...Array.from(clients.values(), (client) => client.close())])
}
writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
