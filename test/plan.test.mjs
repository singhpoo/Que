import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Que, withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true, metrics: true }
const page = body => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)
const controls = page(`<select aria-label=Plan><option>Day</option><option>Monthly</option></select>
  <button onclick="o.textContent='Saved'">Save</button><output id=o>Draft</output>`)

// Count actual CDP round trips, independently of logical query counts.
async function trace(run) {
  const folder = await mkdtemp(join(tmpdir(), 'que-plan-'))
  const file = join(folder, 'counts.csv')
  const previous = process.env.BROWSER_TRACE
  try {
    let q
    try {
      process.env.BROWSER_TRACE = file
      q = new Que(config)
    } finally {
      if (previous === undefined) delete process.env.BROWSER_TRACE
      else process.env.BROWSER_TRACE = previous
    }
    try { await run(q) } finally { await q.close() }
    const lines = (await readFile(file, 'utf8')).trim().split('\n').map(l => l.split(','))
    return label => lines.filter(l => l[2] === label).length
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

test('mixed reads preserve answers and order across bounded renderer calls', async () => {
  const count = await trace(async q => {
    const first = await q.open(0, controls)
    const plan = first.changes[0].nodes.find(n => n.name === 'Plan')
    const commands = ['get Plan', 'find role button details', 'text Draft', 'options Plan', 'viewport']
    const r = await q.done(0, Array.from({length: 17}, (_, i) => commands[i % 5]).join(';'))
    assert.equal(r.metrics.queries, 17)
    assert.equal(r.queries.length, 17)
    assert.equal(r.executed, 17)
    assert.equal(r.sentInputs, 0)
    assert.equal(r.queries[0].id, plan.id)
    assert.equal(r.queries[1].hits[0].enabled, true)
    assert.deepEqual(r.queries[2], {text: 'Draft'})
    assert.equal(r.queries[3].options[1].label, 'Monthly')
    assert(r.queries[4].width > 0)
    assert.deepEqual(r.query, r.queries[1])
  })
  assert.equal(count('probe'), 3)
})

test('the first failed read leaves its suffix held at the exact step', async () => {
  await withQue(config, async q => {
    await q.open(0, controls)
    // An unresolved name holds the step before execution. A read that
    // reached the renderer counts as executed even if the control is gone.
    for (const [bad, reason, left] of [
      ['options Save', 'unsupported_control', 2],
      ['text Plan details', 'not_text', 2],
      ['text 8888 details', 'stale_ref', 2],
      ['get absent', 'stale_ref', 3],
      ['get 8888', 'stale_ref', 2],
    ]) {
      const r = await q.run(0, 'get Plan;viewport;' + bad + ';text Draft;click Save')
      assert.equal(r.reason, reason)
      assert.equal(r.at.step, 3)
      assert.equal(r.queries.length, 2)
      assert.equal(r.remaining, left)
      assert.equal(r.executed, 5 - left)
      assert.equal(r.sentInputs, 0)
      assert.equal(r.dispatched, false)
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      await q.done(0, 'cancel')
    }
    const clean = await q.done(0, 'text Draft;find role button')
    assert.deepEqual(clean.queries[0], {text: 'Draft'})
    assert.equal(clean.queries.length, 2)
  })
})

test('a pending change interrupts before speculative results or a dependent action escape', async () => {
  await withQue(config, async q => {
    const view = new QueView()
    assert(view.apply(await q.open(0, page(`<output id=o>Pending</output>
      <button onclick="setTimeout(()=>review.hidden=false,80)">Load</button>
      <button onclick="o.textContent='Saved'">Save</button><button id=review hidden>Review</button>`))))
    assert(view.apply(await q.done(0, 'click Load')))
    await delay(140)
    const r = await q.run(0, 'find role button;get Save;viewport;click Save')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.sentInputs, 0)
    assert.equal(r.queries.length, 1)
    assert.equal(r.query.count, 3)
    assert.equal(r.remaining, 3)
    assert(view.apply(r))
    assert(view.rows.some(n => n.name === 'Review'))
    assert.equal((await q.run(0, 'text Pending')).query.text, 'Pending')
    await q.done(0, 'cancel')
  })
})

test('edits, waits and input use the latest observation even between runs of reads', async () => {
  await withQue(config, async q => {
    await q.open(0, controls)
    const r = await q.done(0, 'get Plan;options Plan;select Plan Monthly;options Plan;get Plan;find role button wait 300;click Save;text Saved;get Plan')
    assert.equal(r.queries[0].selectedLabel, 'Day')
    assert.equal(r.queries[1].options[0].selected, true)
    assert.equal(r.queries[2].options[1].selected, true)
    assert.equal(r.queries[3].selectedLabel, 'Monthly')
    assert.equal(r.queries[4].hits[0].name, 'Save')
    assert.equal(r.queries[5].text, 'Saved')
    assert.equal(r.queries[6].selectedLabel, 'Monthly')
    assert.equal(r.sentInputs, 2)
    assert.equal(r.executed, 9)

    await q.open(0, page(`<select aria-label=Slot id=s onchange="setTimeout(()=>s.selectedIndex=0,60)">
      <option>Morning</option><option>Afternoon</option></select>
      <button onclick="o.textContent='Booked'">Book</button><output id=o>Idle</output>`))
    const blocked = await q.run(0, 'select Slot Afternoon;wait 130;get Slot;options Slot;click Book')
    assert.equal(blocked.reason, 'value_unconfirmed')
    assert.equal(blocked.sentInputs, 1)
    assert.equal(blocked.at.step, 5)
    assert.equal(blocked.dispatched, false)
    assert.equal(blocked.queries[0].selectedLabel, 'Morning')
    assert.match((await q.run(0, 'full')).text, /status:Idle/)
    await q.done(0, 'cancel')
  })
})

test('a stationary click uses the preflight point and observes the receipt once', async () => {
  const count = await trace(async q => {
    await q.open(0, controls)
    const r = await q.done(0, 'click Save')
    assert.equal(r.sentInputs, 1)
    assert.match(r.text, /status:Saved/)
  })
  assert.equal(count('probe'), 1)
  assert.equal(count('target'), 0)
  assert.equal(count('down'), 1)
  assert.equal(count('up'), 1)
})

test('repeated filters only count actual input events and keep edit guards alive', async () => {
  const count = await trace(async q => {
    await q.open(0, page(`<input type=checkbox aria-label=Include checked onchange="o.textContent=+o.textContent+1">
      <output id=o>0</output><select id=s aria-label=Day onchange="setTimeout(()=>s.selectedIndex=0,70)">
      <option>Mon</option><option>Tue</option></select><button onclick="o.textContent='Booked'">Book</button>`))
    const r = await q.done(0, 'check Include;uncheck Include;uncheck Include')
    assert.equal(r.inputs, 3)
    assert.equal(r.sentInputs, 1)
    assert.equal(r.dispatched, false)
    assert.equal(r.executed, 3)
    assert.match(r.text, /status:1/)
    const changed = await q.run(0, 'select Day Tue;uncheck Include;wait 150;click Book')
    assert.equal(changed.reason, 'value_unconfirmed')
    assert.equal(changed.sentInputs, 1)
    assert.equal(changed.dispatched, false)
    assert.match((await q.run(0, 'full')).text, /status:1/)
    await q.done(0, 'cancel')
  })
  assert.equal(count('down'), 1)
  assert.equal(count('up'), 1)
  assert.equal(count('edit'), 1)
  assert.equal(count('semantic'), 0)
})
