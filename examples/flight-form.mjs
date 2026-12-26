// Run with CHROMIUM_PATH set to a Chromium headless shell.
// Rejected proposals show what to return to the decision maker.
// The requested label and ISO date come from the task, never from a guess.
import assert from 'node:assert/strict'
import { withQue } from '../que.mjs'
import { QueView } from '../view.mjs'

const request = { trip: 'One way', departure: '2027-04-16' }
const html = `<!doctype html>
  <select id="trip" aria-label="Trip type">
    <option value="round_trip">Round trip</option>
    <option value="one_way">One way</option>
    <option disabled>Waitlisted</option>
  </select>
  <details><summary>Travel dates</summary>
    <input id="depart" aria-label="Departure" type="date" min="2027-04-01" max="2027-05-01">
  </details>
  <button id="preview">Preview</button><output id="receipt">Draft</output>
  <script>
    let previews = 0
    preview.onclick = () => {
      receipt.textContent = [++previews, trip.selectedOptions[0].label, depart.value].join(' / ')
    }
  </script>`

// An interactive session must be able to handle expected rejections.
// Strict test mode remembers a rejected command even after recovery.
await withQue({ offline: true, changes: true }, async q => {
  const view = new QueView()
  const apply = reply => {
    assert(view.apply(reply), 'Expected a synchronized view')
    return reply
  }
  const row = name => {
    const matches = view.rows.filter(item => item.name === name)
    assert.equal(matches.length, 1, name)
    return matches[0]
  }
  const reject = async (cmd, reason) => {
    const reply = apply(await q.run(0, cmd + ';click Preview'))
    assert.equal(reply.status, 'PAUSE')
    assert.equal(reply.reason, reason)
    assert.equal(reply.dispatched, false)
    assert.equal(reply.sentInputs, 0)
    assert.equal(reply.remaining, 2)
    assert.equal(row('Draft').role, 'status')
    console.log(reason, reply.query?.options ?? reply.limits ?? 'Use a verified YYYY-MM-DD date')
    return reply
  }

  const initial = apply(await q.open(0, 'data:text/html,' + encodeURIComponent(html)))
  const trip = row('Trip type')
  assert.equal(trip.value, 'Round trip')
  const menu = initial.feedback.menus.find(m => m.id === trip.id)
  assert.equal(menu.choices[menu.picked], trip.value)
  assert(menu.choices.includes(request.trip))
  // Deliberately send the site's internal code to test recovery. In normal
  // use, choose the exact visible label from the initial preview.
  const miss = await reject(`select ${trip.id} "one_way"`, 'no_match')

  // Keep the error's options when forwarding a pause to an agent.
  // Stop on partial lists, ambiguity or a missing requested label.
  assert.equal(miss.query.id, trip.id)
  assert.equal(miss.query.next, null)
  const candidates = miss.query.options.filter(
    option => !option.disabled && !option.clipped && option.label === request.trip,
  )
  assert.equal(candidates.length, 1)
  apply(await q.done(0, 'cancel'))
  const selected = apply(await q.select(0, trip.id, candidates[0].label))
  assert.equal(selected.status, 'DONE')
  assert.equal(row('Trip type').value, request.trip)

  // Revealing a field changes the UI. Discard the old plan before editing.
  const opened = apply(await q.run(0, 'click "Travel dates";click Preview'))
  assert.equal(opened.reason, 'new_ui')
  assert.equal(opened.sentInputs, 1)
  assert.equal(opened.remaining, 1)
  apply(await q.done(0, 'cancel'))
  const date = row('Departure')
  assert.equal(date.inputType, 'date')
  await reject(`fill ${date.id} "04/16/2027"`, 'invalid_date')
  apply(await q.done(0, 'cancel'))
  const outside = await reject(`fill ${date.id} 2027-03-31`, 'value_out_of_range')
  const { limits } = outside.feedback
  assert.equal(limits.target, date.id)
  assert.equal(limits.inputType, 'date')
  // Compare the known ISO date. Never substitute a different travel date.
  assert(limits.min <= request.departure && request.departure <= limits.max)
  apply(await q.done(0, 'cancel'))
  const edited = apply(await q.fill(0, date.id, request.departure))
  assert.equal(edited.status, 'DONE')
  assert.equal(row('Departure').id, date.id)
  assert.equal(row('Departure').value, request.departure)
  assert.equal(row('Trip type').value, request.trip)
  assert.equal(row('Draft').role, 'status')

  // Only a confirmed pair of edits should reach the local preview button.
  const receipt = apply(await q.done(0, 'click Preview'))
  assert.equal(receipt.sentInputs, 1)
  assert.equal(row(`1 / ${request.trip} / ${request.departure}`).role, 'status')
  console.log(receipt.text)
})
