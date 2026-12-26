import assert from 'node:assert/strict'
import test from 'node:test'
import { withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true }
const page = (html) => 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
const field = (r, name) => r.changes[0].nodes.find((n) => n.action && n.name === name)

test('a rejected date returns its observed bounds without dispatching or repeating edits', async () => {
  await withQue(config, async (q) => {
    const view = new QueView()
    const open = await q.open(0, page(`
      <input aria-label=City>
      <input aria-label=Departure type=date min="2027-06-01" max="2027-07-01" step="2"
             oninput="note.textContent='Edited'">
      <button onclick="note.textContent='Searched'">Search</button><output id=note>Draft</output>`))
    assert(view.apply(open))
    assert(!open.text.includes('2027-06-01'))
    const departure = field(open, 'Departure')
    assert(!Object.hasOwn(departure, 'limits'))
    const fail = await q.run(0, 'fill City Oslo;fill Departure 2027-05-31;click Search')
    view.apply(fail)
    assert.equal(fail.status, 'PAUSE')
    assert.equal(fail.reason, 'value_out_of_range')
    assert.equal(fail.sentInputs, 1)
    assert.equal(fail.dispatched, false)
    assert.equal(fail.remaining, 2)
    const bounds = { min: '2027-06-01', max: '2027-07-01', step: '2' }
    assert.deepEqual(fail.limits, { target: departure.id, inputType: 'date', ...bounds })
    assert.deepEqual(JSON.parse(view.feedback(fail)), { limits: fail.limits })
    const lines = fail.text.split('\n').filter((s) => s.startsWith('LIMITS '))
    assert.equal(lines.length, 1)
    assert.deepEqual(JSON.parse(lines[0].slice(7)), fail.limits)
    assert.equal(fail.queries.length, 0)
    assert(!fail.text.includes('Edited') && !fail.text.includes('Searched'))
    const check = await q.run(0, 'get Departure;get City')
    assert.equal(check.reason, 'held')
    assert.deepEqual(check.queries[0].limits, bounds)
    assert.equal(check.queries[0].value || '', '')
    assert.equal(check.queries[1].value, 'Oslo')
    const ok = await q.replan(0, 'fill Departure 2027-06-03;expect status Edited')
    assert.equal(ok.status, 'DONE')
    assert.equal(ok.sentInputs, 1)
    assert.equal(ok.limits, undefined)
    await q.done(0, 'expect status Edited')
  })
})

test('get and detailed matches expose current limits, including changes without a new view', async () => {
  await withQue(config, async (q) => {
    const start = await q.open(0, page(`
      <input type=date id=trip aria-label=Trip min="2027-04-01" max="2028-04-01">
      <button onclick="trip.min='2026-04-01';trip.removeAttribute('max')">Load</button>`))
    const id = field(start, 'Trip').id
    const before = await q.done(0, 'get Trip;find role date details')
    const bounds = { min: '2027-04-01', max: '2028-04-01' }
    assert.deepEqual(before.queries[0].limits, bounds)
    assert.deepEqual(before.queries[1].hits[0].limits, bounds)
    assert(!Object.hasOwn((await q.find(0, { role:'date' })).query.hits[0], 'limits'))
    const rejected = await q.run(0, 'date Trip 2026-08-07')
    assert.equal(rejected.dispatched, false)
    assert.equal(rejected.limits.min, '2027-04-01')
    await q.done(0, 'cancel')
    await q.done(0, 'click Load')
    assert.deepEqual((await q.done(0, 'get ' + id)).query.limits, { min:'2026-04-01' })
    const success = await q.done(0, 'date Trip 2026-08-07')
    assert.equal(success.sentInputs, 1)
    assert.equal(rejected.limits.max, '2028-04-01')
  })
})

test('only declared parseable native bounds are reported, with no value or attribute leakage', async () => {
  await withQue(config, async (q) => {
    const input = (type, name, attrs) => `<input type="${type}" aria-label="${name}" ${attrs}>`
    const forms = [
      ['number', 'Cost', 'min=-0.5 max=25.75 step=0.25', {min:'-0.5', max:'25.75', step:'0.25'}],
      ['range', 'Score', 'min=-5 max=20 step=ANY', {min:'-5', max:'20', step:'any'}],
      ['time', 'Clock', 'min=23:00 max=01:00 step=900', {min:'23:00', max:'01:00', step:'900'}],
      ['datetime-local', 'Visit', 'min="2028-01-02T14:30" step=60', {min:'2028-01-02T14:30', step:'60'}],
      ['month', 'Billing', 'max=2027-11', {max:'2027-11'}],
      ['week', 'Shipping', 'min=2027-W05 step=2', {min:'2027-W05', step:'2'}],
      ['date', 'Empty', 'min=2026-02-29 max=private-mark step=-1'],
      ['number', 'Overflow', 'min=1e999 max=NaN step=0'],
      ['number', 'Length', 'min=' + '0'.repeat(60) + '1 max=private-mark step=private-mark'],
      ['range', 'Default', ''],
      ['password', 'Secret', 'min=18 max=90 step=1 value=private-mark'],
      ['text', 'Memo', 'min=18 max=90 step=1'],
    ]
    const open = await q.open(0, page(forms.map((v) => input(...v)).join('')))
    const details = await q.done(0, forms.map(([, name]) => 'get ' + field(open, name).id).join(';'))
    assert.equal(details.queries.length, forms.length)
    for (const [i, item] of forms.entries()) assert.deepEqual(details.queries[i].limits, item[3], item[1])
    assert(!JSON.stringify(details).includes('private-mark'))
    const range = await q.run(0, 'set Score 24')
    assert.equal(range.reason, 'value_out_of_range')
    assert.equal(range.sentInputs, 0)
    assert.deepEqual(range.limits, {target:field(open,'Score').id, inputType:'range', ...forms[1][3]})
    await q.done(0, 'cancel')
    const invalid = await q.run(0, 'fill Empty 2027-02-29')
    assert.equal(invalid.reason, 'invalid_date')
    assert.equal(invalid.limits, undefined)
    await q.done(0, 'cancel')
  })
})
