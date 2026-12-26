import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withQue } from 'que'
import { QueView } from 'que/view'
import { tasks } from '../benchmarks/decisions/tasks.mjs'

const local = { changes: true, offline: true }
const html = (source) => 'data:text/html;charset=utf-8,' + encodeURIComponent(source)

test('dismissing a price change can return unchanged action references with updated table context', async () => {
  await withQue(local, async (q) => {
    const view = new QueView()
    async function send(cmd, reason) {
      const r = await q.run(0, cmd)
      assert.equal(r.status, reason ? 'PAUSE' : 'DONE', r.reason)
      if (reason) assert.equal(r.reason, reason)
      assert.ok(view.apply(r), cmd)
      return r
    }
    const first = await q.open(0, tasks.fares.url)
    assert.equal(view.apply(first), true)
    const select = view.rows.filter((n) => n.name === 'Select')
    assert.equal(select.length, 5)
    await send('click ' + select[2].id, 'new_ui')
    await send('cancel')
    await send('fill Traveler "Sam Vale";click Review', 'new_ui')
    await send('cancel')
    const dismissed = await send('click "See other routes"')
    assert.equal(view.closedLayer, true)
    assert.match(dismissed.text, /^-\[/)
    const recap = view.recap()
    const east = recap.split('\n').find((line) => line.includes('East'))
    assert.ok(east.startsWith(select[4].id + ' button "Select"'))
    assert.ok(east.includes('$59'))
    assert.ok(recap.includes('$68'))
    assert.doesNotMatch(recap, /Sam Vale|Buy for|\$52/)
    assert.ok(view.recap(2).endsWith('… 3 more actions'))
    const cached = view.rows
    const current = await send('full')
    assert.deepEqual(cached, current.changes[0].nodes)
    assert.equal(view.closedLayer, false)
    await send('click ' + select[4].id, 'new_ui')
    assert.ok(view.rows.some((n) => n.name === 'East — $59'))
    await send('cancel')
    await send('click Review', 'new_ui')
    await send('cancel')
    const done = await send('click "Buy ticket"')
    assert.ok(done.text.includes(tasks.fares.receipt))
    assert.equal(view.apply(await q.done(0, 'reset')), false)
    assert.equal(view.recap(), '')
    assert.deepEqual(view.rows, [])
  })
})

test('ordered insertions, removals and moves follow the browser without leaking input values', async () => {
  await withQue(local, async (q) => {
    const view = new QueView()
    const page =
      html(`<button id=reorder onclick="container.prepend(last);middle.remove();first.insertAdjacentHTML('beforebegin','&lt;button&gt;New&lt;/button&gt;')">Change</button>
      <input type=password aria-label=Password value=secret>
      <input aria-label=Email value=example-private-value>
      <div id=container><button id=first>First</button><button id=middle>Middle</button><button id=last>Last</button></div>`)
    assert.ok(view.apply(await q.open(0, page)))
    assert.doesNotMatch(view.recap(), /Password|secret|example-private-value/)
    const r = await q.click(0, 'Change')
    assert.equal(r.reason, 'new_ui')
    assert.ok(r.changes.some((c) => c.splice))
    assert.ok(view.apply(r))
    const prev = view.rows
    assert.deepEqual(
      prev.filter((n) => n.role === 'button').map((n) => n.name),
      ['Change', 'Last', 'New', 'First'],
    )
    assert.throws(() => {
      prev[0].name = 'other'
    }, TypeError)
    view.apply(await q.done(0, 'cancel'))
    const full = await q.done(0, 'full')
    assert.deepEqual(prev, full.changes[0].nodes)
  })
})

test('stale or partial patches cannot be mistaken for a complete view', () => {
  const view = new QueView()
  let i = 0
  const reply = (change) => ({
    worker: 0,
    id: ++i,
    status: 'DONE',
    dispatched: false,
    changes: [{ scope: 'selected', document: 1, ...change }],
  })
  const read = () =>
    reply({
      nodes: [{ id: 1, name: 'Open', action: true, role: 'button', parent: 0 }],
      revision: 2,
    })
  const first = read()
  assert.equal(view.apply(first), true)
  assert.throws(() => view.apply(first), RangeError)
  assert.throws(() => view.apply({ ...read(), worker: 1 }), RangeError)
  assert.equal(view.apply(reply({ scope: 'main', remove: [1], from: 2, revision: 3 })), true)
  assert.ok(view.recap().includes('Open'))
  for (const change of [
    { from: 4, revision: 5, remove: [1] },
    { document: 2, from: 2, revision: 3, remove: [1] },
    { refresh: 'document' },
    { brief: { indexed: 50 } },
    { nodes: [], outline: true },
    { nodes: [], viewport: true },
    { from: 2, revision: 3, splice: [0, 1, [22]] },
  ]) {
    assert.ok(view.apply(read()))
    assert.equal(view.apply(reply(change)), false)
    assert.equal(view.recap(), '')
    assert.deepEqual(view.rows, [])
  }
  assert.ok(view.apply(read()))
  assert.equal(view.apply({ ...reply({}), dispatched: null }), false)
  assert.throws(() => view.recap(-1), RangeError)
})
