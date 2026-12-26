// A local interruption test. No model or network connection required.
import assert from 'node:assert/strict'
import { withQue } from '../que.mjs'
import { QueView } from '../view.mjs'

const html = `<!doctype html>
  <label>Service <select id="service">
    <option>Choose</option>
    <option disabled>Sold out</option>
    <option value="private-code">Consultation</option>
  </select></label>
  <button onclick="state.textContent='Committed'">Commit</button>
  <output id="state">Draft</output>`

await withQue({ offline: true, changes: true, strict: true, choices: false }, async (q) => {
  const view = new QueView()
  const start = await q.open(0, 'data:text/html;charset=utf-8,' + encodeURIComponent(html))
  assert(view.apply(start))
  const field = view.rows.find((r) => r.name === 'Service')
  assert.equal(field.choices, undefined)

  // Queue Commit only to prove it stays unsent in this fixture.
  const pause = await q.run(0, `click ${field.id};click Commit`)
  assert(view.apply(pause))
  assert.equal(pause.reason, 'new_ui')
  assert.equal(pause.sentInputs, 1)
  assert.equal(pause.remaining, 1)

  // A custom model prompt should retain the open menu from the updated view.
  // The compact text alone can say choices=same after an earlier preview.
  const menu = view.rows.find((r) => r.id === field.id && r.menuOpen)
  assert(menu)
  const observation = {
    reason: pause.reason,
    sent: pause.sentInputs,
    remaining: pause.remaining,
    id: menu.id,
    name: menu.name,
    choices: menu.choices,
    next: menu.nextChoice ?? null,
  }
  console.log(JSON.stringify(observation))

  // Stand in for the next model turn with a known, exact user request.
  // On a partial list, inspect q.options(0, menu.id, { from: observation.next }) first.
  assert.equal(observation.next, null)
  const requested = 'Consultation'
  const matches = observation.choices.filter(
    (c) => !c.disabled && !c.clipped && c.label === requested,
  )
  assert.equal(matches.length, 1)
  const corrected = await q.replan(0, `select ${menu.id} ${JSON.stringify(matches[0].label)}`)
  assert.equal(corrected.status, 'DONE')
  assert.equal(corrected.sentInputs, 1)
  assert(view.apply(corrected))
  assert.equal(view.rows.find((r) => r.id === menu.id).value, requested)

  const final = await q.done(0, 'full')
  assert(view.apply(final))
  assert.equal(view.rows.find((r) => r.role === 'status').name, 'Draft')
  assert.equal(view.rows.find((r) => r.id === menu.id).value, requested)
  console.log('Consultation selected. Commit stayed unsent.')
})
