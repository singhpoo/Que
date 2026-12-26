import assert from 'node:assert/strict'
import test from 'node:test'
import { withQue } from 'que'

const config = { offline: true, changes: true }
const page = (body) => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)
const rows = (reply) => reply.changes[0].nodes
const field = (reply, name) => rows(reply).find((n) => n.action && n.name === name)

test('inspect native choices without dispatch, hidden labels or private values', async () => {
  await withQue(config, async (q) => {
    const opened = await q.open(0, page(`<label>Service <select id=s>
      <option value="">Choose one</option>
      <option hidden>Hidden</option><option style="display:none">Secret</option>
      <optgroup label="Internal" hidden><option>Deluxe</option></optgroup>
      <optgroup label="Waitlist" disabled><option value="internal">Earlier</option></optgroup>
      <optgroup label="Book"><option label="Deluxe" value="8">Other text</option></optgroup>
      <option disabled>Later</option><option aria-hidden="true">Hidden ARIA</option>
      </select></label><output id=o>Untouched</output>
      <script>let n=0;s.onchange=()=>o.textContent='Confirmed '+(++n)+' '+s.value</script>`))
    const id = field(opened, 'Service').id
    assert.doesNotMatch(opened.text, /Internal|Secret|Hidden|Other text/)
    assert.deepEqual(opened.feedback.menus[0].choices, [
      'Choose one', { label:'Earlier', group:'Waitlist', disabled:true },
      { label:'Deluxe', group:'Book' }, { label:'Later', disabled:true },
    ])
    assert.equal((await q.find(0, { label: 'Service' })).query.count, 1)
    const result = await q.options(0, 'Service')
    assert.equal(result.status, 'DONE')
    assert.equal(result.sentInputs, 0)
    assert.deepEqual(result.query, { id, next: null, options: [
      { label: 'Choose one', selected: true },
      { label: 'Earlier', group: 'Waitlist', disabled: true },
      { label: 'Deluxe', group: 'Book' },
      { label: 'Later', disabled: true },
    ] })
    assert.equal((await q.done(0, 'get Service')).query.focused, false)
    const applied = await q.select(0, id, result.query.options[2].label)
    assert.equal(applied.sentInputs, 1)
    assert.match(applied.text, /status:Confirmed 1 8/)
    const verify = await q.options(0, id, { contains: 'LuX' })
    assert.deepEqual(verify.query.options, [{ label: 'Deluxe', selected: true, group: 'Book' }])
  })
})

test('paged options and text filters preserve order and quote command-like labels', async () => {
  await withQue(config, async (q) => {
    const entries = Array.from({length: 43}, (_, i) =>
      `<option value="v${i}">Service ${i}</option><option hidden>Omit</option>`)
    const label = 'Other;click Order "today"'
    const opened = await q.open(0, page(`<label for=s>Plan</label><select id=s>
      ${entries.join("")}<option>${label}</option><option>${"a".repeat(239)}😀More</option>
      </select><button onclick="this.textContent='Ordered'">Order</button>`))
    const id = field(opened, 'Plan').id
    const seen = []
    let from = 0
    for (const length of [20,20,3]) {
      const { query, sentInputs } = await q.options(0, id, { contains: 'service', from })
      assert.equal(sentInputs, 0)
      assert.equal(query.options.length, length)
      seen.push(...query.options.map((o) => o.label))
      from = query.next
    }
    assert.equal(from, null)
    assert.deepEqual(seen, Array.from({length:43}, (_, i) => 'Service ' + i))
    const long = await q.options(0, id, { contains: 'more' })
    assert.equal(long.query.options[0].clipped, true)
    assert(long.query.options[0].label.length <= 240)
    const match = await q.options(0, id, { contains: label })
    assert.deepEqual(match.query.options, [{label}])
    assert.equal((await q.select(0, id, label)).sentInputs, 1)
    assert.doesNotMatch((await q.done(0, 'full')).text, /Ordered/)
    for (const n of [-1, 0.2, 2 ** 32])
      await assert.rejects(q.options(0, id, { from: n }), RangeError)
    await assert.rejects(q.options(0, id, { unknown: true }), TypeError)
  })
})

test('select rechecks duplicates, hidden groups, disabled options and remounts', async () => {
  await withQue(config, async (q) => {
    const first = await q.open(0, page(`<select aria-label=Plan id=s>
      <option>Basic</option><option>Duplicate</option><option>Duplicate</option>
      <optgroup hidden label=Old><option>Retired</option></optgroup>
      <option disabled>Locked</option></select>
      <button onclick="s.replaceWith(s.cloneNode(true))">Replace</button>`))
    const id = field(first, 'Plan').id
    for (const [label, reason] of [['Duplicate','ambiguous'], ['Locked','no_match'], ['Retired','no_match']]) {
      const attempt = await q.select(0, id, label)
      assert.equal(attempt.reason, reason)
      assert.equal(attempt.sentInputs, 0)
      await q.done(0, 'cancel')
    }
    const replacement = await q.run(0, 'click Replace;click Replace')
    assert.equal(replacement.reason, 'new_ui')
    const during = await q.options(0, 'Plan')
    assert.equal(during.reason, 'held')
    assert.notEqual(during.query.id, id)
    assert.equal(during.sentInputs, 0)
    await q.done(0, 'cancel')
    assert.equal((await q.options(0, id)).reason, 'stale_ref')
    await q.done(0, 'cancel')
    assert.equal((await q.options(0, 'Replace')).reason, 'unsupported_control')
    await q.done(0, 'cancel')
  })
})

test('native date and time fields commit real values with fill and form', async () => {
  await withQue(config, async (q) => {
    const values = [
      ['date', '2028-02-29'], ['month', '2027-04'], ['time', '08:20'],
      ['week', '2027-W16'], ['datetime-local', '2027-04-16T08:20'],
    ]
    const fields = values.map(([type], i) => `<input aria-label="When${i}" type="${type}">`)
    const html = page(`${fields.join("")}<button id=read>Read</button><output id=o>None</output>
      <script>let events=[];
        for(const e of document.querySelectorAll('input')) {
          e.oninput=()=>events.push('i');
          e.onchange=()=>events.push(e.value);
        }
        read.onclick=()=>o.textContent=events.join('|');
      </script>`)
    for (const form of [false, true]) {
      const open = await q.open(0, html)
      const edits = values.map(([type, value], i) => {
        const input = field(open, 'When' + i)
        assert.equal(input.inputType, type)
        return input.id + ' ' + JSON.stringify(value)
      })
      const batch = form ? 'form ' + edits.join(' ') : edits.map((s) => 'fill ' + s).join(';')
      const result = await q.done(0, batch)
      assert.equal(result.sentInputs, values.length)
      const receipt = await q.done(0, 'click Read')
      assert(receipt.text.includes('status:' + values.map(([,value]) => 'i|' + value).join('|')))
      const state = await q.done(0, 'full')
      for (const [i, [,value]] of values.entries()) assert.equal(field(state, 'When' + i).value, value)
      await q.done(0, 'reset')
    }
  })
})

test('rejected temporal edits leave the previous value and queued button untouched', async () => {
  await withQue(config, async (q) => {
    await q.open(0, page(`<input type=date aria-label=Visit min=2027-01-01 value=2027-05-11>
      <input type=time aria-label=Clock step=900><input type=date readonly aria-label=Locked>
      <button onclick="this.textContent='Sent'">Commit</button>`))
    for (const [command, cause] of [
      ['fill Visit 2027-02-29','invalid_date'], ['form Visit 2026-12-31','value_out_of_range'],
      ['fill Clock 08:07','value_out_of_range'], ['form Clock 40:00','value_out_of_range'],
      ['fill Locked 2027-04-16','not_editable'],
    ]) {
      const r = await q.run(0, command + ';click Commit')
      assert.equal(r.reason, cause, r.text)
      assert.equal(r.sentInputs, 0)
      assert.equal(r.remaining, 2)
      await q.done(0, 'cancel')
    }
    const current = await q.done(0, 'full')
    assert.equal(field(current, 'Visit').value, '2027-05-11')
    assert.doesNotMatch(current.text, /Sent/)
    await q.done(0, 'fill Visit ""')
    assert.equal((await q.done(0, 'get Visit')).query.value, '')
  })
})

test('a date edit that opens another control pauses a form before the next field', async () => {
  await withQue(config, async (q) => {
    await q.open(0, page(`<input type=date aria-label=Visit onchange="review.hidden=false">
      <input aria-label=Name><button hidden id=review>Review</button>`))
    const reply = await q.run(0, 'form Visit 2027-04-16 Name Pending')
    assert.equal(reply.reason, 'new_ui')
    assert.equal(reply.sentInputs, 1)
    assert.equal(reply.remaining, 1)
    assert.match(reply.text, /button:Review/)
    assert.equal((await q.run(0, 'get Name')).query.value, '')
    await q.done(0, 'cancel')
  })
})

test('a reused option index or changed constraint cannot authorize a queued order', async () => {
  await withQue(config, async (q) => {
    for (const [kind, event, handler] of [
      ['select', 'onchange', "this.options[1].value='other'"],
      ['select', 'oninput', "this.options[1].text='Another'"],
      ['select', 'oninput', 'this.options[1].remove();this.selectedIndex=1'],
      ['select', 'onchange', 'this.options[1].disabled=true'],
      ['select', 'onchange', "this.options[1].parentElement.label='Other group'"],
      ['select', 'onchange', "queueMicrotask(()=>this.options[1].value='changed')"],
      ['date', 'onchange', "this.min='2029-01-01'"],
      ['date', 'onchange', "this.setCustomValidity('Unavailable')"],
      ['range', 'onchange', "this.step='3'"],
    ]) {
      const attr = event + '="' + handler + '"'
      const control = kind === 'select'
        ? `<select aria-label=Plan ${attr}><option>Choose</option>
             <optgroup label=Standard><option value=d>Deluxe</option><option value=x>Other</option></optgroup>
           </select>`
        : `<input type=${kind} aria-label=Plan ${attr}>`
      const open = await q.open(0, page(control + `<button onclick="o.textContent='Ordered'">Order</button>
        <output id=o>Draft</output>`))
      const ref = field(open, 'Plan').id
      const cmd = kind === 'select' ? 'select Plan Deluxe' : kind === 'date' ? 'fill Plan 2028-05-15' : 'set Plan 11'
      const blocked = await q.run(0, cmd + ';click Order')
      assert.equal(blocked.reason, 'value_unconfirmed', handler + ' ' + blocked.text)
      assert.equal(blocked.sentInputs, 1)
      assert.equal(blocked.remaining, 1)
      assert.equal(blocked.unconfirmedRef, ref)
      assert.match(blocked.text, new RegExp('UNCONFIRMED ' + ref + '\\b'))
      assert.equal((await q.run(0, 'resume')).reason, 'cancel_required')
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      await q.done(0, 'cancel')
    }
  })
})

test('recheck earlier edits across reads, a wait and an unsent click blocked by a mask', async () => {
  await withQue({ ...config, workers: 3 }, async (q) => {
    await Promise.all([0, 1, 2].map(async (worker) => {
      const change = worker === 2 ? '' : "s.options[1].label='Replacement'"
      const cover = worker === 1 ? 'mask.hidden=false;setTimeout(()=>mask.remove(),330)' : ''
      const open = await q.open(worker, page(`<select id=s aria-label=Plan><option>Basic</option>
          <option value=7>Deluxe</option></select>
        <input aria-label=When type=date onchange="setTimeout(()=>{${change}},120);${cover}">
        <button onclick="o.textContent='Ordered'">Order</button>
        <output id=o>Draft</output><div id=mask hidden style="position:fixed;inset:0">Loading</div>`))
      const actions = 'select Plan Deluxe;fill When 2028-05-15;'
      const reads = worker === 1 ? '' : 'get When;wait 260;'
      const result = await q.run(worker, actions + reads + 'click Order')
      if (worker === 2) {
        assert.equal(result.status, 'DONE', result.text)
        assert.equal(result.sentInputs, 3)
        assert.match(result.text, /status:Ordered/)
      } else {
        assert.equal(result.reason, 'value_unconfirmed', result.text)
        assert.equal(result.dispatched, false)
        assert.equal(result.sentInputs, 2)
        assert.equal(result.remaining, 1)
        assert(result.text.includes('UNCONFIRMED ' + field(open, 'Plan').id))
        assert.equal((await q.run(worker, 'resume')).reason, 'cancel_required')
        assert.match((await q.run(worker, 'full')).text, /status:Draft/)
        await q.done(worker, 'cancel')
        // A fresh plan can inspect and choose from the new labels.
        assert.equal((await q.options(worker, 'Plan')).query.options[1].label, 'Replacement')
      }
    }))
  })
})

test('an intentional second choice supersedes the first confirmation', async () => {
  await withQue(config, async (q) => {
    await q.open(0, page(`<select id=s aria-label=Plan><option>Basic</option>
      <option value=7>Deluxe</option></select><button onclick="o.textContent=s.value">Order</button>
      <output id=o>Draft</output>`))
    const result = await q.done(0, 'select Plan Deluxe;select Plan Basic;click Order')
    assert.equal(result.sentInputs, 3)
    assert.match(result.text, /status:Basic/)
  })
})

test('an interrupted native event cannot continue with the old queued input', async () => {
  await withQue(config, async (q) => {
    const opened = await q.open(0, page(`<select aria-label=Plan oninput="this.options[1].value='other';review.hidden=false">
        <option>Basic</option><option>Pro</option></select>
      <button id=review hidden>Review</button>
      <button onclick="o.textContent='Sent'">Order</button><output id=o>Draft</output>`))
    const pause = await q.run(0, 'select Plan Pro;click Order')
    assert.equal(pause.reason, 'new_ui')
    assert.equal(pause.unconfirmedRef, field(opened, 'Plan').id)
    assert.equal(pause.sentInputs, 1)
    assert.equal(pause.remaining, 1)
    assert.equal((await q.run(0, 'resume')).reason, 'cancel_required')
    assert.match((await q.run(0, 'full')).text, /status:Draft/)
    await q.done(0, 'cancel')
  })
})

test('a new control still interrupts a failed edit even when its menu also changes', async () => {
  await withQue(config, async q => {
    for (const update of ["this.options[1].text='Repriced';review.hidden=false", "this.outerHTML='<input aria-label=Plan>'"]) {
      const start = await q.open(0, page(`<select aria-label=Plan onchange="${update}">
        <option>Basic</option><option>Pro</option></select><button hidden id=review>Review</button>
        <button onclick="o.innerText='Sent'">Order</button><output id=o>Draft</output>`))
      const held = await q.run(0, 'select Plan Pro;click Order')
      assert.equal(held.reason, 'new_ui', held.text)
      assert.equal(held.unconfirmedRef, field(start, 'Plan').id)
      assert.equal(held.feedback.unconfirmedRef, held.unconfirmedRef)
      assert.equal(held.sentInputs, 1)
      assert.equal(held.remaining, 1)
      assert.equal((await q.run(0, 'resume')).reason, 'cancel_required')
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      await q.done(0, 'cancel')
    }
  })
})

test('resume rechecks a selected item even if its visible label alone changed during review', async () => {
  await withQue({ ...config, workers: 3 }, async (q) => {
    await Promise.all([0, 1, 2].map(async (worker) => {
      const update = [
        "setTimeout(()=>this.options[1].label='Replacement',100)",
        "setTimeout(()=>this.options[1].value='updated',100)",
        '',
      ][worker]
      const opened = await q.open(worker, page(`<select aria-label=Plan onchange="review.hidden=false;${update}">
          <option>Basic</option><option value=original>Pro</option></select>
        <button id=review hidden>Review</button>
        <button onclick="o.textContent='Sent'">Order</button><output id=o>Draft</output>`))
      const pause = await q.run(worker, 'select Plan Pro;click Order')
      assert.equal(pause.reason, 'new_ui', pause.text)
      assert.equal(pause.unconfirmedRef, undefined)
      assert.equal(pause.remaining, 1)
      await new Promise(resolve => setTimeout(resolve, 200))
      let result = await q.run(worker, 'resume')
      if (result.reason === 'state_changed') {
        assert.equal(result.sentInputs, 0)
        assert.equal(result.remaining, 1)
        result = await q.run(worker, 'resume')
      }
      if (worker === 2) {
        assert.equal(result.status, 'DONE', result.text)
        assert.equal(result.sentInputs, 1)
        assert.match(result.text, /status:Sent/)
      } else {
        assert.equal(result.reason, 'value_unconfirmed', result.text)
        assert.equal(result.unconfirmedRef, field(opened, 'Plan').id)
        assert.equal(result.sentInputs, 0)
        assert.equal(result.remaining, 1)
        assert.match((await q.run(worker, 'full')).text, /status:Draft/)
        await q.done(worker, 'cancel')
      }
    }))
  })
})

test('native dropdown observations use visible labels and a failed selection offers a safe retry', async () => {
  await withQue(config, async q => {
    const initial = await q.open(0, page(`<select aria-label="Trip type" id=s>
      <option value=round_trip>Round trip</option>
      <option value=one_way label="One way">Unused copy</option>
      <option value=multi_city>Multi-city</option>
      <option hidden value=hidden_value>Private</option>
      <option disabled value=internal>Unavailable</option>
      <option>Cost;click Pay "now"</option></select>
      <button onclick="o.textContent='Paid'">Pay</button><output id=o>Draft</output>
      <script>let changes=0;s.onchange=()=>o.textContent='Change '+(++changes)</script>`))
    const trip = field(initial, 'Trip type')
    assert.equal(trip.value, 'Round trip')
    assert.match(initial.text, /choices=\["Round trip","One way",.* picked=0:Trip type/)
    assert.doesNotMatch(JSON.stringify(initial), /round_trip|one_way|Unused copy|Private|internal/)
    for (const label of ['one_way', 'One-way']) {
      const miss = await q.run(0, 'select ' + trip.id + ' "' + label + '";click Pay')
      assert.equal(miss.status, 'PAUSE')
      assert.equal(miss.reason, 'no_match')
      assert.equal(miss.remaining, 2)
      assert.equal(miss.sentInputs, 0)
      assert.equal(miss.dispatched, false)
      assert.deepEqual(miss.query, { id: trip.id, next: null, options: [
        { label: 'Round trip', selected: true }, { label: 'One way' }, { label: 'Multi-city' },
        { label: 'Unavailable', disabled: true }, { label: 'Cost;click Pay "now"' },
      ] })
      assert.doesNotMatch(miss.text, /round_trip|one_way|internal|Private|Paid|Change 1/)
      await q.done(0, 'cancel')
    }
    const picked = await q.select(0, trip.id, 'One way')
    assert.equal(picked.sentInputs, 1)
    assert.equal(picked.status, 'DONE')
    assert.equal(picked.query, undefined)
    assert.match(picked.text, /status:Change 1/)
    assert.match(picked.text, /choices=same picked=1:Trip type/)
    assert.equal(picked.feedback.menus[0].picked, 1)
    assert.doesNotMatch(JSON.stringify(picked), /one_way|Unused copy|Paid/)
    const explicit = await q.done(0, 'get ' + trip.id)
    assert.equal(explicit.query.value, 'one_way')
    assert.equal(explicit.query.selectedLabel, 'One way')
    const found = await q.find(0, { name:'Trip type', details:true })
    assert.equal(found.query.hits[0].selectedLabel, 'One way')
    assert.equal(found.query.hits[0].value, 'one_way')
  })
})

test('dropdown feedback is bounded and leaves hidden selections and internal values out of observations', async () => {
  await withQue(config, async q => {
    const first = await q.open(0, page(`<select aria-label=City id=c>
      <optgroup hidden label=Old><option value=old_code selected>Private</option></optgroup>
      <option value=a>North</option><option value=b>North</option>
      ${Array.from({ length:16 }, (_,i) => '<option value="internal' + i + '">Zone ' + i + '</option>').join('')}
      </select><button onclick="c.selectedIndex=17">Change</button>`))
    assert.doesNotMatch(JSON.stringify(first), /Private|old_code|internal/)
    const city = field(first, 'City')
    const duplicate = await q.select(0, city.id, 'North')
    assert.equal(duplicate.reason, 'ambiguous')
    assert.equal(duplicate.sentInputs, 0)
    assert.equal(duplicate.query.options.length, 8)
    assert.equal(duplicate.query.next, 9)
    assert.doesNotMatch(duplicate.text, /Private|old_code|internal|Zone 6/)
    await q.done(0, 'cancel')
    const more = await q.options(0, city.id, { from: duplicate.query.next })
    assert.equal(more.query.options[0].label, 'Zone 6')
    const changed = await q.done(0, 'click Change')
    assert.match(changed.text, /value="Zone 14":City/)
    assert.doesNotMatch(changed.text, /internal/)
  })
})
