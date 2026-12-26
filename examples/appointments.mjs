// Run with CHROMIUM_PATH set to a Chromium headless shell.
import assert from 'node:assert/strict'
import { withQue } from '../que.mjs'
import { QueView } from '../view.mjs'

const html = `<!doctype html>
  <label>Service
    <select onchange="slot.replaceChildren(new Option('Morning'),new Option('Afternoon'))">
      <option>Choose</option><option value="2">Consultation</option>
    </select>
  </label>
  <label>Slot <select id="slot"><option>Choose a service first</option></select></label>
  <button onclick="state.textContent='Reviewed '+slot.value">Review</button>
  <output id="state">Draft</output>`

await withQue({
  offline: true, changes: true, choices: ['Service', 'Slot'], strict: true,
}, async q => {
  const view = new QueView()
  const menu = name => view.rows.find(row => row.role === 'combobox' && row.name === name)
  const start = await q.open(0, 'data:text/html,' + encodeURIComponent(html))
  assert(view.apply(start))
  console.log(start.text)
  const service = menu('Service')
  const choice = service.choices.find(item => item.label === 'Consultation')
  assert(choice && !choice.disabled && !choice.clipped)

  // The slot list changes in place. The review click stays queued.
  const update = await q.run(0, `select ${service.id} ${JSON.stringify(choice.label)};click Review`)
  assert(view.apply(update))
  assert.equal(update.reason, 'new_ui')
  assert.equal(update.sentInputs, 1)
  assert.equal(update.remaining, 1)
  assert(view.rows.some(row => row.role === 'status' && row.name === 'Draft'))
  console.log(update.text)
  assert(view.apply(await q.done(0, 'cancel')))

  // Decide from the new menu and verify the local receipt.
  const slot = menu('Slot')
  assert.equal(slot.nextChoice, undefined)
  const match = slot.choices.filter(item => item.label === 'Afternoon' && !item.disabled && !item.clipped)
  assert.equal(match.length, 1)
  const selected = await q.select(0, slot.id, match[0].label)
  assert.equal(selected.status, 'DONE')
  assert(view.apply(selected))
  assert(menu('Slot').choices.some(item => item.label === 'Afternoon' && item.selected))
  const result = await q.done(0, 'click Review;expect status "Reviewed Afternoon"')
  assert(view.apply(result))
  console.log(result.text)
})
