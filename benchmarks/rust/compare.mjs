// Scripted, matched checkpoints. The solvers use the current observed
// references, never fixture selectors. Keep observation tokens separate
// from tool framing, the hidden final read and all model usage.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { get_encoding } from 'tiktoken'
import { Que } from '../../que.mjs'
import { QueView } from '../../view.mjs'
import { tasks } from '../decisions/tasks.mjs'
import { judge } from '../decisions/grade.mjs'

const [file, count = '12'] = process.argv.slice(2)
const rounds = Number(count)
assert(file && Number.isInteger(rounds) && rounds > 0)
const root = fileURLToPath(new URL('../../', import.meta.url))
const shell = resolve(root, 'benchmarks/isolated-shell.sh')
const rust = resolve(
  process.env.CARGO_TARGET_DIR || resolve(root, 'benchmarks/rust/target'),
  'release/pw-decisions',
)
const executable = process.env.QUE_BINARY || resolve(root, 'bin/que')
const pw = resolve(root, 'node_modules/playwright-core')
const sha = async (path) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const digests = async () => ({
  que: await sha(executable),
  rust: await sha(rust),
  rustSource: await sha(new URL('./main.rs', import.meta.url)),
  lock: await sha(new URL('./Cargo.lock', import.meta.url)),
  runner: await sha(new URL(import.meta.url)),
  tasks: await sha(new URL('../decisions/tasks.mjs', import.meta.url)),
  grade: await sha(new URL('../decisions/grade.mjs', import.meta.url)),
  sdk: await sha(resolve(root, 'que.mjs')),
  view: await sha(resolve(root, 'view.mjs')),
})
const report = {
  rounds,
  builds: await digests(),
  chromium: execFileSync(shell, ['--version'], { encoding: 'utf8' }).trim(),
  rustBinding: 'playwright-rs 0.20.1',
  playwright: JSON.parse(await readFile(resolve(pw, 'package.json'))).version,
  node: process.version,
  encoding: 'o200k_base',
  results: [],
}
const encoding = get_encoding('o200k_base')

// Sensitivity check for hosts that can keep a previous Playwright snapshot.
// Count a lossless line patch as well as the full text, outside the timer.
// Every @@ hunk gives a zero-based start in the old snapshot and the numbers
// of lines to remove and insert. Only use a patch if it costs fewer tokens.
function patch(previous, current) {
  const a = previous.split('\n')
  const b = current.split('\n')
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] =
        a[i] === b[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1])
    }
  }
  let i = 0,
    j = 0
  const hunks = []
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const start = i,
      add = j
    while ((i < a.length || j < b.length) && a[i] !== b[j]) {
      if (j === b.length || (i < a.length && lengths[i + 1][j] >= lengths[i][j + 1])) i++
      else j++
    }
    hunks.push('@@ ' + start + ' -' + (i - start) + ' +' + (j - add), ...b.slice(add, j))
  }
  if (!hunks.length) return 'unchanged'
  const body = hunks.join('\n')
  const lines = body.split('\n'),
    decoded = []
  let from = 0
  for (let h = 0; h < lines.length;) {
    const [, start, remove, insert] = /^@@ (\d+) -(\d+) \+(\d+)$/.exec(lines[h++])
    decoded.push(...a.slice(from, +start), ...lines.slice(h, h + +insert))
    from = +start + +remove
    h += +insert
  }
  assert.equal([...decoded, ...a.slice(from)].join('\n'), current)
  return body
}
const q = new Que({ executable, chromium: shell, offline: true, changes: true, strict: true })
const child = spawn(rust, [], {
  env: {
    ...process.env,
    CHROMIUM_PATH: shell,
    PLAYWRIGHT_NODE_EXE: process.execPath,
    PLAYWRIGHT_CLI_JS: resolve(pw, 'cli.js'),
  },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const done = once(child, 'close')
const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
const next = async () => {
  const line = await stream.next()
  assert(!line.done, 'Rust adapter exited early')
  return line.value
}
function snapshot(text) {
  const nodes = []
  let row
  for (const line of text.split('\n')) {
    const m = /^(\s*)- ([\w-]+)(?: "([^"]*)")?.*?\[ref=([a-z0-9]+)\]/.exec(line)
    if (!m) continue
    const [, indent, role, name = '', id] = m
    if (row && indent.length <= row.depth) row = null
    if (role === 'row') row = { depth: indent.length, cells: [] }
    if (row && role === 'cell' && name) row.cells.push(name)
    nodes.push({
      role: role === 'complementary' ? 'panel' : role,
      name,
      id,
      cells: row?.cells,
      checked: line.includes('[checked]'),
    })
  }
  return nodes
}
function fromView(view) {
  const owners = new Map()
  return view.rows.map((n) => {
    const cells = n.role === 'row' ? [] : owners.get(n.parent)
    if (cells) owners.set(n.id, cells)
    if (cells && n.role === 'cell' && n.name && !n.action && !n.masked) cells.push(n.name)
    return { ...n, cells }
  })
}
const stale = (() => {
  const url = tasks.dispatch.url
  const i = url.indexOf(',') + 1
  const html = decodeURIComponent(url.slice(i))
  const anchor = '<h2 id="parcel">'
  assert.equal(html.split(anchor).length, 2)
  return {
    ...tasks.dispatch,
    url:
      url.slice(0, i) +
      encodeURIComponent(
        html.replace(anchor, '<label><input type=radio name=old>Old slot</label>' + anchor),
      ),
  }
})()

async function trial(engine, task, round) {
  const fixture = task === 'stale' ? stale : tasks[task]
  const native = engine === 'que'
  const view = new QueView()
  let nodes = [],
    held = false,
    inputs = 0
  const transcript = []
  function one(role, name, cells) {
    const matches = nodes.filter(
      (n) =>
        n.role === role &&
        n.name === name &&
        (!cells || JSON.stringify(n.cells) === JSON.stringify(cells)),
    )
    assert.equal(
      matches.length,
      1,
      [role, name, cells, engine, task, transcript.at(-1)?.text.slice(-260)].join(' '),
    )
    return matches[0]
  }
  const click = (id, slots) => ({ op: 'click', id, slots })
  const button = (name, cells) => click(one('button', name, cells).id)
  const fill = (name, text) => ({ op: 'fill', id: one('textbox', name).id, text })
  const simple = (step) =>
    step.op === 'open'
      ? 'open ' + JSON.stringify(step.url)
      : step.op === 'full'
        ? 'full'
        : step.op === 'fill'
          ? 'fill ' + step.id + ' ' + JSON.stringify(step.text)
          : 'click ' +
            step.id +
            (step.slots ? ';find within ' + step.slots + ' role radio fresh 1500' : '')
  async function send(...steps) {
    const expected = steps.filter((s) => ['click', 'fill'].includes(s.op)).length
    let body,
      marker = 'DONE'
    if (native) {
      const cmd = steps.map(simple).join(';')
      const r = await q.run(0, (held ? 'replan;' : '') + cmd)
      held = r.status === 'PAUSE'
      if (held) {
        assert.equal(r.reason, 'new_ui', r.text)
        marker = 'NEW UI step ' + r.at.step + ' sent ' + r.sentInputs + ' remaining ' + r.remaining
      }
      assert.equal(r.remaining, 0)
      assert.equal(r.sentInputs, expected)
      assert(view.apply(r))
      if (steps.some((s) => s.slots)) {
        assert.equal(r.query?.count, 4)
        assert(!r.query.hits.some((n) => n.name === 'Old slot'))
      }
      const context = view.alternatives()
      body = [r.text, context && 'Updated alternatives\n' + context].filter(Boolean).join('\n')
      nodes = fromView(view)
    } else {
      child.stdin.write(JSON.stringify(steps) + '\n')
      const r = JSON.parse(await next())
      assert(!r.error, r.error)
      assert.equal(r.inputs, expected)
      body = r.text
      nodes = snapshot(body)
    }
    inputs += expected
    if (steps[0].op === 'full') return body
    transcript.push({ text: body + '\n' + marker })
    return body
  }
  const start = performance.now()
  await send({ op: 'open', url: fixture.url })
  if (task === 'dispatch' || task === 'stale') {
    await send(button('Manage', ['CT-429', 'Sable', 'East', 'Standard']))
    one('heading', 'CT-429')
    const sms = one('checkbox', 'Send SMS')
    assert(sms.checked)
    const panel = one('panel', 'Reschedule')
    assert.equal(nodes.filter((n) => n.role === 'radio').length, task === 'stale' ? 1 : 0)
    await send(
      fill('Desk reference', 'Q7M'),
      click(sms.id),
      click(one('button', 'Check times').id, panel.id),
    )
    assert.equal(nodes.filter((n) => n.role === 'radio' && n.name !== 'Old slot').length, 4)
    const summary = await send(
      click(one('radio', '15:10 · locker · free').id),
      button('Review change'),
    )
    assert(summary.includes('CT-429 — Q7M — 15:10 · locker · free — SMS off'))
    await send(button('Confirm'))
  } else if (task === 'fares') {
    await send(button('Select', ['Hill', '15:40', '0', 'Yes', '$52']))
    await send(fill('Traveler', 'Sam Vale'), button('Review'))
    one('dialog', 'Fare changed')
    one('button', 'Select', ['Hill', '15:40', '0', 'Yes', '$68'])
    await send(button('See other routes'), button('Select', ['East', '15:51', '0', 'Yes', '$59']))
    one('heading', 'East — $59')
    const summary = await send(button('Review'))
    assert(summary.includes('Sam Vale') && summary.includes('East — $59'))
    await send(button('Buy ticket'))
  } else {
    await send(button('North staging'))
    one('heading', 'North staging')
    assert(one('switch', 'Email').checked)
    assert(!one('switch', 'Pager').checked)
    assert(one('switch', 'Daily digest').checked)
    await send(
      click(one('switch', 'Pager').id),
      click(one('switch', 'Daily digest').id),
      fill('Escalation code', 'SR-08'),
    )
    assert(one('switch', 'Pager').checked)
    assert(!one('switch', 'Daily digest').checked)
    await send(button('Apply rule'))
  }
  assert.equal(inputs, task === 'alerts' ? 5 : 7)
  assert(!held)
  const last = transcript.at(-1).text
  assert(judge(fixture, last, transcript), 'last receipt ' + last.slice(-180))
  const full = await send({ op: 'full' })
  assert(judge(fixture, full, transcript), 'independent receipt ' + full.slice(-180))
  const ms = +(performance.now() - start).toFixed(3)
  const byStep = transcript.map((t) => encoding.encode_ordinary(t.text).length)
  const deltaSteps = native
    ? undefined
    : transcript.map((t, i) =>
        i === 0
          ? byStep[0]
          : Math.min(
              byStep[i],
              encoding.encode_ordinary(patch(transcript[i - 1].text, t.text)).length,
            ),
      )
  return {
    engine,
    task,
    round,
    ms,
    inputs,
    decisions: transcript.length - 1,
    byStep,
    deltaSteps,
    tokens: byStep.reduce((a, b) => a + b, 0),
    passed: true,
  }
}

try {
  assert.equal(await next(), 'ready')
  await q.done(0, 'tabs')
  const tasks = ['dispatch', 'fares', 'alerts', 'stale']
  for (let i = 0; i <= rounds; i++) {
    const offset = i % tasks.length
    for (const task of [...tasks.slice(offset), ...tasks.slice(0, offset)]) {
      for (const engine of (i + tasks.indexOf(task)) % 2 ? ['rust', 'que'] : ['que', 'rust']) {
        const row = await trial(engine, task, i)
        if (i) report.results.push(row)
        if (i === 0) console.log('Warm-up', engine, task, row.ms, row.tokens)
      }
    }
    console.log('Round', i, 'verified')
  }
  assert.deepEqual(await digests(), report.builds)
} finally {
  encoding.free()
  child.stdin.end()
  const [r, p] = await Promise.allSettled([q.close(), done])
  assert.equal(r.status, 'fulfilled', r.reason?.message)
  assert.equal(p.status, 'fulfilled')
  assert.equal(p.value[0], 0)
}
await writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
