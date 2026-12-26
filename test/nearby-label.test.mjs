import assert from 'node:assert/strict'
import test from 'node:test'
import { withQue } from 'que'

const config = { offline: true, changes: true }
const page = (body) => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)

test('details can include the visible label beside an unassociated field without making it a locator', async () => {
  await withQue(config, async (q) => {
    const start = await q.open(
      0,
      page(`<form>
      <div><label>First name</label> <input></div>
      <div><label>Email</label><input type=email placeholder="Work"></div>
      <div><label>Notes</label><textarea></textarea></div>
      <div><label>Region</label><select><option>West</option></select></div>
      <div><label>Ship date</label><input type=date></div>
    </form>`),
    )
    assert(!start.text.includes('nearbyLabel'))
    const fields = start.changes[0].nodes.filter((n) => n.action)
    assert.equal(fields.length, 5)
    assert(fields.every((n) => !Object.hasOwn(n, 'nearbyLabel')))
    const details = await q.done(0, fields.map((n) => 'get ' + n.id).join(';'))
    assert.deepEqual(
      details.queries.map((n) => n.nearbyLabel),
      ['First name', 'Email', 'Notes', 'Region', 'Ship date'],
    )
    assert.equal(details.queries[0].name, '')
    assert.equal(details.queries[1].name, 'Work')
    const found = await q.find(0, { role: 'textbox', details: true })
    assert.deepEqual(
      found.query.hits.map((n) => n.nearbyLabel),
      ['First name', 'Email', 'Notes'],
    )
    const basic = await q.find(0, { role: 'textbox' })
    assert(basic.query.hits.every((n) => !Object.hasOwn(n, 'nearbyLabel')))
    const associated = await q.find(0, { label: 'First name' })
    assert.equal(associated.query.count, 0)
    const denied = await q.run(0, 'fill "First name" Taylor')
    assert.equal(denied.sentInputs, 0)
    assert.equal(denied.reason, 'stale_ref')
    if (denied.status === 'PAUSE') await q.done(0, 'cancel')
    const result = await q.done(0, 'fill ' + fields[0].id + ' Taylor;get ' + fields[0].id)
    assert.equal(result.sentInputs, 1)
    assert.equal(result.query.value, 'Taylor')
  })
})

test('details omit unrelated, hidden, bound, masked and ambiguous captions', async () => {
  const html = `
   <div><label hidden>Hidden</label><input></div>
   <div><label aria-hidden=true>Suppressed</label><input></div>
   <div><label style="opacity:0">Invisible</label><input></div>
   <div><label>Group</label><input><input></div>
   <div><label>Attention</label>Another caption<input></div>
   <div><label for=elsewhere>Elsewhere</label><input></div>
   <div><label for=f>Field</label><input id=f></div>
   <div><label>Outer<input></label></div>
   <div><label>Visible</label><input aria-label=Actual></div>
   <span id=label>Given</span><div><label>Display</label><input aria-labelledby=label></div>
   <div><label>Secret</label><input type=password value=never-print></div>
   <div><label><span>Nested</span></label><input></div>
   <div><label>Duplicate</label><input placeholder=Duplicate></div>
   <div><label>${'Long'.repeat(43)}</label><input></div>`
  await withQue(config, async (q) => {
    await q.open(0, page(html))
    const result = await q.find(0, { role: 'textbox', details: true })
    assert.equal(result.query.count, 15)
    assert(!JSON.stringify(result).includes('never-print'))
    assert(result.query.hits.every((r) => r.nearbyLabel === undefined))
    assert.equal((await q.find(0, { label: 'Field' })).query.count, 1)
  })
})

test('a live label read follows changes and disappears when another control joins', async () => {
  const html = `<div id="group"><label id="caption">From</label><input></div>
    <button onclick="caption.textContent='To'">Switch</button>
    <button onclick="group.append(document.createElement('input'))">Add</button>`
  await withQue(config, async (q) => {
    const start = await q.open(0, page(html))
    const field = start.changes[0].nodes.find((n) => n.role === 'textbox')
    const read = async () => (await q.done(0, 'get ' + field.id)).query.nearbyLabel
    assert.equal(await read(), 'From')
    await q.done(0, 'click Switch')
    assert.equal(await read(), 'To')
    const changed = await q.run(0, 'click Add')
    assert.equal(changed.reason, 'new_ui')
    await q.done(0, 'cancel')
    assert.equal(await read(), undefined)
  })
})
