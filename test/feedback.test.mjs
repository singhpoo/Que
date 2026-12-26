import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Que, withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true }
const page = source => 'data:text/html;charset=utf-8,' + encodeURIComponent(source)
const schedule = page(`<select aria-label=Service>
  <option value=token0>Choose</option><option hidden>Hidden</option>
  <option value=token1 label="Consultation">Secret</option>
  <optgroup label=Closed disabled><option>Review</option></optgroup>
  <option>Other;click Send "now"</option></select>
  <button>Send</button><input type=password value=private>`)
function apply(view, reply) {
  view.apply(reply)
  // Compare the native worker with the original host implementation.
  const { feedback, ...raw } = reply
  const expected = view.feedback(raw)
  assert.deepEqual(feedback, expected ? JSON.parse(expected) : undefined)
  return view.feedback(reply)
}

test('a plain worker returns current choices and blocked-click facts without row patches', async () => {
  assert.throws(() => new Que({ offline: true, feedback: 0 }), TypeError)
  await withQue({ offline: true }, async q => {
    const initial = await q.open(0, schedule)
    assert.equal(initial.changes, undefined)
    assert.equal(initial.sentInputs, 0)
    const [menu] = initial.feedback.menus
    assert.deepEqual(menu.choices, [
      'Choose', 'Consultation', { label:'Review', disabled:true, group:'Closed' }, 'Other;click Send "now"',
    ])
    assert.doesNotMatch(JSON.stringify(initial), /token|Secret|Hidden|private/)
    assert.equal((await q.done(0, 'observe')).feedback, undefined)
    const selection = await q.select(0, menu.id, menu.choices[1])
    assert.equal(selection.sentInputs, 1)
    assert.deepEqual(selection.feedback.menus, [{ ...menu, picked: 1 }])
    const another = await q.open(0, page(`<button aria-pressed=false>Large</button>
      <aside aria-label="Basket" style="position:fixed;inset:0;background:white">
        <button>Close</button></aside>`))
    assert.equal(another.feedback, undefined)
    const blocked = await q.run(0, 'click Large;click Close')
    assert.equal(blocked.reason, 'occluded')
    assert.equal(blocked.sentInputs, 0)
    assert.equal(blocked.remaining, 2)
    assert.equal(blocked.feedback.menus, undefined)
    assert.equal(blocked.feedback.blocked.observed.pressed, 'false')
    assert.equal(blocked.feedback.blocked.blocker.name, 'Basket')
    assert.equal(blocked.feedback.blocked.dispatched, false)
    assert.equal((await q.done(0, 'cancel')).feedback, undefined)
  })
})

test('the feedback switch leaves the transcript, safety checks and legacy view available', async () => {
  await withQue({ ...config, feedback: false }, async q => {
    const view = new QueView()
    const initial = await q.open(0, schedule)
    assert.equal(initial.feedback, undefined)
    assert.match(initial.text, /choices=\[/)
    assert(view.apply(initial))
    assert.equal(JSON.parse(view.feedback(initial)).menus[0].choices[1], 'Consultation')
    const held = await q.run(0, 'click Service;click Send')
    assert.equal(held.feedback, undefined)
    assert.equal(held.reason, 'new_ui')
    assert.equal(held.remaining, 1)
    assert.equal(held.sentInputs, 1)
    await q.done(0, 'cancel')
  })
})

test('feedback follows only the final selected document and ignores obsolete menus', async () => {
  await withQue(config, async q => {
    const view = new QueView()
    const transient = page(`<select id=m aria-label=Service><option>Old</option></select>
      <button onclick="m.remove()">Continue</button>`)
    const start = await q.done(0, 'open '+JSON.stringify(transient)+';click Continue')
    assert.equal(apply(view, start), '')
    const partial = await q.run(0, 'open '+JSON.stringify(schedule)+' viewport')
    assert.equal(partial.feedback, undefined)
    assert.equal(apply(view, partial), '')
    const current = await q.done(0, 'full')
    assert.equal(JSON.parse(apply(view, current)).menus.length, 1)
    const reset = await q.done(0, 'reset')
    assert.equal(reset.feedback, undefined)
    assert.equal((await q.open(0, page('<button>Other job</button>'))).feedback, undefined)
  })
})

test('with previews off a closed picker stays quiet until opened or a label fails', async () => {
  await withQue({ ...config, choices: false }, async q => {
    const view = new QueView()
    const opened = await q.open(0, schedule)
    assert.equal(apply(view, opened), '')
    const id = view.rows.find(n => n.name === 'Service').id
    const pick = await q.click(0, id)
    const result = apply(view, pick)
    assert.equal(pick.reason, 'new_ui')
    const { menus } = JSON.parse(result)
    assert.deepEqual(menus, [{ id, open:true, picked:0, choices: [
      'Choose', 'Consultation', { label:'Review', disabled:true, group:'Closed' }, 'Other;click Send "now"',
    ] }])
    assert.doesNotMatch(result, /token|Secret|Hidden|private/)
    assert.equal(apply(view, await q.done(0, 'cancel')), '')
    assert.throws(() => view.feedback(pick), RangeError)
    apply(view, await q.select(0, id, 'Consultation'))
    const failed = await q.select(0, 'Service', 'missing')
    assert.equal(failed.reason, 'no_match')
    const retry = JSON.parse(apply(view, failed))
    assert.deepEqual(failed.feedback, retry)
    assert.equal(retry.menus[0].picked, 1)
    assert.equal(failed.sentInputs, 0)
    assert.equal(retry.menus[0].id, id)
    await q.done(0, 'cancel')
  })
})

test('only current selected-scope options appear, with paging and no stale query', async () => {
  await withQue({...config,choices:true}, async q => {
    const view = new QueView()
    const page1 = await q.open(0, page(`<select aria-label=City>
      ${Array.from({length:20}, (_, i) => '<option>City '+i+'</option>').join('')}</select>`))
    const { menus } = JSON.parse(apply(view, page1))
    assert.equal(menus[0].choices.length, 8)
    assert.equal(menus[0].next, 8)
    assert.equal(menus[0].open, undefined)
    assert.equal(apply(view, await q.done(0, 'observe')), '')
    const invalid = await q.run(0, 'options City;select Gone East')
    assert.equal(invalid.reason, 'stale_ref')
    assert.equal(apply(view, invalid), '')
    await q.done(0, 'cancel')
  })
})

test('a blocked size reports the unsent step, prior inputs and observed selection separately', async () => {
  await withQue(config, async q => {
    const view = new QueView()
    apply(view, await q.open(0, page(`<div style="height:200px">
      <button aria-pressed=false onclick="this.setAttribute('aria-pressed','true')">Size S</button>
      <button disabled>Unavailable</button></div>
      <button onclick="o.textContent='Already applied'">Apply</button><output id=o>Idle</output>
      <div role=dialog aria-modal=true aria-label="Your cart" style="position:fixed;top:0;left:0;right:0;height:100px">
        <input type=password value=never><button>Close</button>
      </div>`)))
    const id = view.rows.find(n => n.name === 'Size S').id
    const r = await q.run(0, 'click Apply;click '+id+';click Unavailable')
    assert.equal(r.sentInputs, 1)
    assert.equal(r.remaining, 2)
    const hints = apply(view,r)
    assert.doesNotMatch(hints, /never|Unavailable/)
    const { blocked } = JSON.parse(hints)
    assert.deepEqual(r.feedback.blocked, blocked)
    assert.equal(blocked.dispatched, false)
    assert.equal(blocked.step, 2)
    assert.equal(blocked.target, id)
    assert.equal(blocked.observed.pressed, 'false')
    assert.equal(blocked.blocker.name, 'Your cart')
    assert.equal(blocked.blocker.controls[0].name, 'Close')
    assert(view.rows.some(r => r.name === 'Already applied'))
    assert.equal(apply(view, await q.done(0, 'cancel')), '')
  })
})

test('feedback remains conservative for missing rows and unknown input delivery', () => {
  const view = new QueView()
  function apply(v, r) {
    v.apply(r)
    return v.feedback(r)
  }
  const reply = { status:'PAUSE', id:1, worker:0, dispatched:false, reason:'occluded',
    at:{step:1, command:'click', target:4}, changes:[{scope:'main', nodes:[{id:4, name:'Other page',choices:[]}]}] }
  const facts = JSON.parse(apply(view,reply))
  assert.deepEqual(facts, {blocked:{step:1, command:'click', target:4, dispatched:false}})
  assert.equal(apply(view, {...reply, id:2, dispatched:null}), '')
  assert.equal(apply(view, {...reply, id:3, reason:'navigation', startupBlank:true}), '{"startupBlank":true}')
  assert.throws(()=>view.feedback({...reply,id:3,worker:1}), RangeError)
})
