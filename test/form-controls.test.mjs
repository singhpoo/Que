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
    assert.doesNotMatch(opened.text, /Deluxe|Internal|Secret|Hidden|Earlier|Other text/)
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
