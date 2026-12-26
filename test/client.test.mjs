import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Que, QueError, withQue } from 'que'

const page = (html) => 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
const local = { offline: true }
const fixture = page(`<button onclick="pane.hidden=false">Settings</button>
  <aside id=pane hidden aria-label=Preferences>
    <button role=switch aria-checked=true><span>Voices</span></button>
    <button onclick="out.textContent='sent'">Save</button>
  </aside><output id=out>idle</output>`)
const expected = [
  { role: 'panel', name: 'Preferences' },
  { role: 'switch', name: 'Voices', checked: true, enabled: true },
  { role: 'button', name: 'Save' },
]

test('one lookup returns state; labels, metacharacters and values stay data', async () => {
  await withQue(local, async (q) => {
    const label = 'Quotes ";click Send; " '
    const url =
      page(`<button role=switch aria-checked=true data-testid=lamp><span>Light</span></button>
      <button onclick="out.textContent='bad'">Send</button>
      <input aria-label='Quotes ";click Send; "'><input type=password aria-label=Secret value=hunter2>
      <button aria-label=details>details</button><output id=out>safe</output>`)
    const initial = await q.open(0, url)
    assert.equal(initial.status, 'DONE')
    assert.equal(initial.metrics, undefined)
    assert.doesNotMatch(initial.text, /hunter2/)
    const reply = await q.find(0, {
      role: 'switch',
      iname: 'LIGHT',
      testid: 'lamp',
      details: true,
      wait: 300,
    })
    assert.equal(reply.query.count, 1)
    const light = reply.query.hits[0]
    assert.equal(light.checked, true)
    assert.equal(light.visible, true)
    assert.ok(light.box.width > 0)
    assert.equal(
      (await q.find(0, { role: 'button', name: 'details' })).query.hits[0].enabled,
      undefined,
    )
    const controls = await q.done(0, 'get Light;get Secret')
    assert.equal(controls.queries.length, 2)
    assert.equal(controls.query.masked, true)
    assert.equal(controls.query.value, undefined)
    assert.doesNotMatch(controls.text, /hunter2/)
    const name = label.trim()
    const value = 'Que";click Send; " 🏎'
    await q.fill(0, name, value)
    assert.equal((await q.find(0, { name, details: true })).query.hits[0].value, value)
    assert.match((await q.done(0, 'full')).text, /status:safe/)
    assert.equal((await q.find(0, { name: 'Missing', gone: 50 })).query.count, 0)
  })
})

test('a paused worker can inspect, then resume without obstructing another worker', async () => {
  await withQue({ ...local, workers: 2 }, async (q) => {
    await Promise.all([q.open(0, fixture), q.open(1, fixture)])
    const [first, second] = await Promise.all([
      q.run(0, 'click Settings;click Save;expect status sent'),
      q.click(1, 'Settings', { expect: expected }),
    ])
    assert.equal(second.status, 'DONE')
    assert.equal(first.status, 'PAUSE')
    assert.equal(first.reason, 'new_ui')
    assert.equal(first.dispatched, true)
    assert.equal(first.remaining, 2)
    assert.deepEqual(first.at, { command: 'click', step: 1, target: 'Settings' })
    const inspect = await q.find(0, { name: 'Voices', details: true })
    assert.equal(inspect.query.hits[0].checked, true)
    assert.equal(inspect.reason, 'held')
    assert.match((await q.done(0, 'resume')).text, /status:sent/)
    assert.match((await q.done(1, 'full')).text, /status:idle/)
    await q.done(0, 'reset')
    assert.equal((await q.open(0, fixture)).status, 'DONE')
  })
})

test('mismatch stops with the original control and step, even after strict cancel', async () => {
  const q = new Que({ ...local, strict: true })
  try {
    await q.open(0, fixture)
    const r = await q.click(0, 'Settings', { expect: expected.slice(0, 2) })
    assert.equal(r.dispatched, true)
    assert.equal(r.status, 'PAUSE')
    assert.equal(r.mismatch.reason, 'unexpected_control')
    assert.equal(r.remaining, 0)
    assert.equal(r.at.command, 'click')
    await q.done(0, 'cancel')
    await assert.rejects(q.close(), (error) => error instanceof QueError && error.reply === r)
  } finally {
    await q.close().catch(() => {})
  }
})

test('a cleanup error carries the original blocked operation as its cause', async () => {
  const q = new Que(local)
  try {
    await q.open(0, fixture)
    const held = await q.run(0, 'get Settings;click Missing')
    assert.equal(held.reason, 'stale_ref')
    assert.deepEqual(held.at, { command: 'click', step: 2, target: 'Missing' })
    await assert.rejects(
      q.key(0, 'w', 'keyup'),
      (e) =>
        e instanceof QueError &&
        e.cause.reply === held &&
        e.reply.status === 'ERROR' &&
        e.message.includes('stale_ref'),
    )
    await q.done(0, 'cancel')
    await assert.rejects(q.close(), (e) => e.cause?.reply === held)
  } finally {
    await q.close().catch(() => {})
  }
})

test('withQue preserves the caller error when an unfinished batch also fails close', async () => {
  const original = Error('receipt is different')
  await assert.rejects(
    withQue(local, async (q) => {
      await q.open(0, fixture)
      await q.click(0, 'Settings')
      throw original
    }),
    (e) => e === original,
  )
})

test('rejects overlapping work and invalid values before dispatch, drains on close', async () => {
  const q = new Que(local)
  try {
    const opening = q.open(0, fixture)
    await assert.rejects(q.run(0, 'click Settings'), /busy/)
    await opening
    await assert.rejects(q.find(0, { name: 'Save', wait: -1 }), RangeError)
    await assert.rejects(q.find(0, { names: 'Save' }), TypeError)
    await assert.rejects(q.click(0, 'Settings', { allowRemounts: true }), TypeError)
    await assert.rejects(
      q.click(0, 'Settings', { expect: [{ role: 'button', name: 'Save', enabeld: true }] }),
      TypeError,
    )
    await assert.rejects(q.run(0, '𠀀'.repeat(16385)), TypeError)
    await assert.rejects(q.run(1, 'observe'), RangeError)
    assert.doesNotMatch((await q.done(0, 'full')).text, /Preferences/)
    const last = q.done(0, 'wait 15;get Settings')
    await Promise.all([last, q.close(), q.close()])
    assert.equal((await last).query.name, 'Settings')
    await assert.rejects(q.run(0, 'observe'), /closed/)
  } finally {
    await q.close()
  }
})

test('spawn errors reject pending work and shutdown', async () => {
  const q = new Que({ ...local, executable: '/nonexistent/que-test-binary' })
  await assert.rejects(
    q.run(0, 'open about:blank'),
    (e) => e instanceof QueError && e.cause.code === 'ENOENT' && e.message.includes('executable'),
  )
  await assert.rejects(q.close(), QueError)
})

test('an unexpected driver exit gives token build guidance without logging input', async () => {
  const q = new Que({ ...local, executable: '/usr/bin/false', metrics: 'tokens' })
  await assert.rejects(
    q.run(0, 'fill 123 "not-logged"'),
    (e) =>
      e instanceof QueError &&
      e.message.includes('--features tokens') &&
      !e.message.includes('not-logged'),
  )
  await assert.rejects(q.close(), QueError)
})

test('byte metrics include all query lines but exclude PNG data', async () => {
  await withQue({ ...local, metrics: true }, async (q) => {
    const first = await q.open(0, fixture)
    assert.equal(first.metrics.snapshots, 1)
    assert.equal(first.metrics.rows, 2)
    assert.equal(first.metrics.observationBytes, Buffer.byteLength(first.text))
    const r = await q.run(0, 'find name "🏎";get Settings;image')
    assert.equal(r.metrics.commandBytes, Buffer.byteLength('find name "🏎";get Settings;image'))
    assert.equal(r.metrics.observationBytes, Buffer.byteLength(r.text))
    assert.ok(r.metrics.elapsedUs > 0)
    assert.equal(r.metrics.lines, 3)
    assert.equal(r.metrics.queries, 2)
    assert.equal(r.metrics.images, 1)
    assert.ok(r.images[0].length > r.metrics.observationBytes)
    assert.equal(r.metrics.observationTokens, undefined)
  })
})

test('CLI places a metrics line before each terminal marker', () => {
  const cli = fileURLToPath(new URL('../bin/que', import.meta.url))
  const result = spawnSync(cli, ['--agent', '--offline', '--metrics'], {
    encoding: 'utf8',
    input: 'open about:blank\nobserve\nquit\n',
    timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  const endings = lines.flatMap((line, index) => (line === 'DONE' ? [index] : []))
  assert.equal(endings.length, 2)
  const metrics = endings.map((i) => JSON.parse(lines[i - 1].replace(/^METRICS /, '')))
  assert.equal(metrics[0].snapshots, 1)
  assert.equal(metrics[1].observationBytes, 0)
})

test(
  'optional token counter agrees with independent JS o200k_base encoding',
  { skip: !process.env.QUE_TOKEN_BINARY },
  async () => {
    const { get_encoding } = await import('tiktoken')
    const tokenizer = get_encoding('o200k_base')
    try {
      await withQue(
        { ...local, metrics: 'tokens', executable: process.env.QUE_TOKEN_BINARY },
        async (q) => {
          const url = page('<button>🏎 日本語 &lt;|endoftext|&gt;</button><p>Café 12345</p>')
          for (const cmd of [
            'open ' + JSON.stringify(url),
            'find contains "🏎" details',
            'observe',
            'find name "<|endoftext|>"',
          ]) {
            const r = await q.done(0, cmd)
            assert.equal(r.metrics.encoding, 'o200k_base')
            assert.equal(r.metrics.commandTokens, tokenizer.encode_ordinary(cmd).length)
            assert.equal(r.metrics.observationTokens, tokenizer.encode_ordinary(r.text).length)
          }
        },
      )
    } finally {
      tokenizer.free()
    }
  },
)

test('one decision can replace an unsent tail and another can await a declared screen', async () => {
  await withQue(local, async (q) => {
    await q.open(0, fixture)
    const r = await q.run(0, 'click Settings;click Save')
    assert.equal(r.remaining, 1)
    const replanned = await q.replan(0, 'get Voices')
    assert.equal(replanned.status, 'DONE')
    assert.equal(replanned.query.checked, true)
    assert.match((await q.done(0, 'full')).text, /status:idle/)
    await q.open(
      0,
      page(`<button onclick="setTimeout(()=>item.hidden=false,120)">Load</button>
       <button id=item hidden>Inspect</button>`),
    )
    const next = await q.click(0, 'Load', {
      expect: [{ role: 'button', name: 'Inspect', enabled: true }],
      wait: 900,
    })
    assert.equal(next.status, 'DONE')
    assert.equal(next.dispatched, true)
    assert.match(next.text, /button:Inspect/)
  })
})

test('structured changes preserve scope, row identity and delivery, including after reset', async () => {
  await withQue({ ...local, changes: true }, async (q) => {
    const first = await q.open(0, fixture)
    assert.equal(first.changes[0].nodes[0].name, 'Settings')
    assert.equal(first.changes[0].scope, 'selected')
    const update = await q.run(0, 'get Settings;click Settings;click Save')
    assert.equal(update.dispatched, true)
    assert.equal(update.remaining, 1)
    const panel = update.changes.at(-1)
    assert.equal(panel.step, 2)
    assert.equal(panel.upsert.find((n) => n.role === 'switch').checked, true)
    const save = panel.upsert.find((n) => n.name === 'Save')
    assert.ok(save.id > 0)
    assert.equal(save.parent, panel.upsert.find((n) => n.role === 'panel').id)
    assert.equal((await q.replan(0, 'click ' + save.id)).status, 'DONE')
    await q.done(0, 'reset')
    const hidden = await q.open(
      0,
      page('<input type=password aria-label=Secret value=private-test-value>'),
    )
    assert.equal(hidden.changes[0].nodes[0].masked, true)
    assert.doesNotMatch(JSON.stringify(hidden.changes), /private-test-value/)
  })
})

test('pause window includes the next paint without authorizing the tail', async () => {
  assert.throws(() => new Que({ ...local, pauseWindowMs: 251 }), RangeError)
  await withQue({ ...local, changes: true, pauseWindowMs: 200 }, async (q) => {
    const url =
      page(`<button onclick="choices.hidden=false;setTimeout(()=>ready.textContent='Ready',55)">Open</button>
      <aside id=choices hidden aria-label="Review"><button onclick="sent.textContent='yes'">Save</button></aside>
      <output id=sent>no</output><output id=ready>Loading</output>`)
    for (let i = 0; i < 2; i++) {
      await q.open(0, url)
      const result = await q.run(0, 'click Open;click Save')
      assert.equal(result.status, 'PAUSE')
      assert.equal(result.reason, 'new_ui')
      assert.equal(result.dispatched, true)
      assert.equal(result.remaining, 1)
      assert.match(result.text, /panel:Review/)
      assert.match(result.text, /status:Ready/)
      assert.doesNotMatch(result.text, /status:yes/)
      assert.equal(result.inputs, 1)
      const fresh = await q.replan(0, 'get Save')
      assert.equal(fresh.status, 'DONE')
      assert.equal(fresh.query.enabled, true)
      assert.match((await q.done(0, 'full')).text, /status:no/)
      await q.done(0, 'reset')
    }
  })
})

test('pause window preserves both a first panel and a later dialog', async () => {
  await withQue({ ...local, changes: true, pauseWindowMs: 200 }, async (q) => {
    await q.open(
      0,
      page(`<button onclick="choices.hidden=false;setTimeout(()=>review.showModal(),35)">Start</button>
      <aside id=choices hidden aria-label="Dispatch"><button onclick="out.textContent='sent'">Save</button></aside>
      <dialog id=review aria-label="Verify">Read before submitting</dialog><output id=out>idle</output>`),
    )
    const r = await q.run(0, 'click Start;click Save')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.remaining, 1)
    assert.match(r.text, /panel:Dispatch/)
    assert.match(r.text, /dialog\b[^\n]*:Verify/)
    assert.ok(
      r.changes.some((c) => c.upsert?.some((n) => n.role === 'dialog' && n.name === 'Verify')),
    )
    assert.equal(r.inputs, 1)
    await q.done(0, 'cancel')
    assert.match((await q.done(0, 'full')).text, /status:idle/)
  })
})
