import assert from 'node:assert/strict'
import test from 'node:test'
import { Que, withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true }
const page = body => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)
const menus = reply => reply.changes[0].nodes.filter(n => n.role === 'combobox')
const items = n => Array.from({ length: n }, (_, i) => '<option>Item ' + i + '</option>').join('')

test('shared previews refer only to a fully printed equal list in this patch', async () => {
  await withQue(config, async q => {
    const selected = items(8).replace('<option>Item 3', '<option selected>Item 3')
    const initial = await q.open(0, page(`<select aria-label=First>${items(8)}</select>
      <select aria-label=Second>${selected}<option>More</option></select>
      <select aria-label=Third>${selected.replace('<option>', '<option disabled>')}</select>`))
    const [a, b, c] = menus(initial)
    assert.match(initial.text, new RegExp('choices=like\\(' + a.id + '\\) nextChoice=8 picked=3|choices=like\\(' + a.id + '\\) picked=3 nextChoice=8'))
    assert.equal(initial.text.split('choices=[').length, 3)
    assert.deepEqual(initial.feedback.menus.map(x => x.picked), [0, 3, 3])
    assert.deepEqual(initial.feedback.menus[0].choices, initial.feedback.menus[1].choices)
    assert.equal(b.choices[3].selected, true)
    assert.equal(c.choices[0].disabled, true)
    assert.equal(b.nextChoice, 8)
    const edit = await q.select(0, b.id, 'Item 4')
    assert.match(edit.text, /choices=same picked=4/)
    assert.doesNotMatch(edit.text, /like\(/)
    assert.equal(edit.feedback.menus[0].choices[4], 'Item 4')
    assert.equal(edit.feedback.menus[0].picked, 4)
  })
})

test('default native previews match options, respect opt-out and cannot mutate the retained view', async () => {
  assert.throws(() => new Que({ ...config, choices: 1 }), TypeError)
  const url = page(`<select aria-label="Region">
    <option value="">Choose</option>
    <optgroup disabled label=Closed><option>North</option></optgroup>
    <option hidden>Hidden</option>
    <optgroup style="display:none" label=Off><option>South</option></optgroup>
    <option value="opaque" label="West">Secret</option>
    <option>Go;click Save "now"</option></select>
    <button onclick="o.textContent='Saved'">Save</button><output id=o>Draft</output>`)
  await withQue({ ...config, choices: false }, async q => {
    const opened = await q.open(0, url)
    assert.equal(menus(opened)[0].choices, undefined)
    assert.doesNotMatch(opened.text, /North|West|Secret|opaque/)
  })
  await withQue(config, async q => {
    const view = new QueView()
    const opened = await q.open(0, url)
    assert.equal(opened.sentInputs, 0)
    assert.doesNotMatch(JSON.stringify(opened), /Hidden|South|Secret|opaque/)
    assert.match(opened.text, /choices=\["Choose",\{"disabled":true,"group":"Closed","label":"North"\},"West"/)
    assert.match(opened.text, /picked=0/)
    const [menu] = menus(opened)
    assert.deepEqual(menu.choices, [
      { label: 'Choose', selected: true }, { label: 'North', group: 'Closed', disabled: true },
      { label: 'West' }, { label: 'Go;click Save "now"' },
    ])
    assert.equal(menu.nextChoice, undefined)
    assert(view.apply(opened))
    const current = () => view.rows.find(n => n.id === menu.id)
    assert.throws(() => { current().choices[1].label = 'altered' }, TypeError)
    assert.throws(() => current().choices.pop(), TypeError)
    menu.choices[0].label = 'mutated input'
    assert.equal(current().choices[0].label, 'Choose')
    const check = await q.options(0, menu.id)
    assert.deepEqual(current().choices, check.query.options)
    assert(view.apply(check))
    const edit = await q.select(0, menu.id, current().choices.at(-1).label)
    assert.equal(edit.status, 'DONE', edit.text)
    assert.match(edit.text, /choices=same picked=3/)
    assert.doesNotMatch(edit.text, /West|North/)
    assert(view.apply(edit))
    assert.equal(current().choices.at(-1).selected, true)
    assert.equal(current().choices[0].selected, undefined)
    const refreshed = await q.done(0, 'full')
    assert.match(refreshed.text, /status:Draft/)
    assert.match(refreshed.text, /North/)
    assert.match(refreshed.text, /picked=3/)
  })
})

test('dependent choices pause the next action and unchanged menus stay out of the delta', async () => {
  await withQue(config, async q => {
    const opened = await q.open(0, page(`<select aria-label=Area onchange="s.options[1].label='Tomorrow'">
      <option>North</option><option>South</option></select>
      <select id=s aria-label=Slot><option>Choose</option><option>Today</option></select>
      <button onclick="o.textContent='Booked'">Book</button>
      <button onclick="o.textContent='Reviewed'">Review</button><output id=o>Draft</output>`))
    const slot = menus(opened).find(n => n.name === 'Slot')
    const changed = await q.run(0, 'select Area South;click Book')
    assert.equal(changed.reason, 'new_ui', changed.text)
    assert.equal(changed.remaining, 1)
    assert.equal(changed.sentInputs, 1)
    assert.match(changed.text, /choices=\["Choose","Tomorrow"\]/)
    const delta = changed.changes.flatMap(c => c.upsert ?? []).find(n => n.id === slot.id)
    assert.equal(delta.choices[1].label, 'Tomorrow')
    assert.doesNotMatch(changed.text, /Booked/)
    await q.done(0, 'cancel')
    const review = await q.done(0, 'click Review')
    assert.match(review.text, /status:Reviewed/)
    assert.doesNotMatch(review.text, /choices=|Tomorrow/)
    const found = await q.done(0, 'get Slot')
    assert.deepEqual(found.query.choices, delta.choices)
    assert.equal((await q.done(0, 'observe')).text, '')
  })
})

test('preview limits are resumable and exclude disabled menus and custom comboboxes', async () => {
  await withQue(config, async q => {
    const hidden = '<option hidden>Secret</option>'.repeat(70)
    const long = '🙂'.repeat(70)
    const opened = await q.open(0, page(`<input role=combobox aria-label=Custom>
      <select disabled aria-label=Locked>${items(2)}</select>
      <select aria-label=Many>${items(25)}</select>
      <select aria-label=Late>${hidden}<option>Available</option></select>
      <select aria-label=Long><option>${long}</option><option>${long}y</option></select>
      ${[0,1,2,3].map(i => '<select aria-label=Menu' + i + '>' + items(2) + '</select>').join('')}`))
    const native = menus(opened).filter(n => n.choices)
    assert.equal(native.length, 6)
    assert.deepEqual(native.map(n => n.name), ['Many', 'Late', 'Long', 'Menu0', 'Menu1', 'Menu2'])
    const [many, late, wide] = native
    assert.equal(many.choices.length, 8)
    assert.equal(many.nextChoice, 8)
    assert.equal((await q.options(0, many.id, { from: many.nextChoice })).query.options[0].label, 'Item 8')
    assert.deepEqual(late.choices, [])
    assert.equal(late.nextChoice, 64)
    assert.equal((await q.options(0, late.id, { from: late.nextChoice })).query.options[0].label, 'Available')
    assert.equal(wide.choices[0].label, long)
    assert.equal(wide.nextChoice, 1)
    assert.equal((await q.options(0, wide.id, { from: wide.nextChoice })).query.options[0].label, long + 'y')
  })
})

test('named previews match exact menu labels, even beyond the first six menus', async () => {
  for (const choices of [[], [''], [' '], ['\0'], Array(2), ['x'.repeat(1201)], Array(7).fill('Name')])
    assert.throws(() => new Que({ ...config, choices }), TypeError)
  const name = 'Desk "West"; click Save'
  await withQue({ ...config, choices: [name] }, async q => {
    const open = await q.open(0, page(`${Array.from({length: 8}, (_, i) =>
      '<select aria-label="Other ' + i + '"><option value=1>Initial</option><option>Unrelated</option></select>').join('')}
      <select aria-label='Desk "West"; click Save'><option value=0>Choose</option><option>Booking</option></select>
      <button onclick="o.textContent='Saved'">Save</button><output id=o>Draft</output>`))
    const visible = menus(open).filter(n => n.choices)
    assert.equal(visible.length, 1)
    assert.equal(visible[0].name, name)
    assert.equal(visible[0].choices[1].label, 'Booking')
    assert.doesNotMatch(open.text, /Unrelated|Saved/)
    assert.equal((await q.options(0, 'Other 1')).query.options[1].label, 'Unrelated')
  })
})

test('previews follow menu order when a new dropdown displaces an old one', async () => {
  await withQue(config, async q => {
    const view = new QueView()
    const open = await q.open(0, page(`<select aria-label=First id=f hidden>${items(2)}</select>
      ${Array.from({length: 6}, (_, i) => '<select aria-label=Menu' + i + '>' + items(2) + '</select>').join('')}
      <button onclick="f.hidden=false">Show</button><button onclick="f.hidden=true">Hide</button>`))
    assert(view.apply(open))
    const last = () => view.rows.find(n => n.name === 'Menu5')
    assert.equal(last().choices.length, 2)
    const add = await q.run(0, 'click Show')
    assert.equal(add.reason, 'new_ui')
    assert(view.apply(add))
    assert.equal(last().choices, undefined)
    assert(view.apply(await q.done(0, 'cancel')))
    const remove = await q.run(0, 'click Hide')
    assert(view.apply(remove))
    assert.deepEqual(last().choices.map(o => o.label), ['Item 0', 'Item 1'])
    assert.match(remove.text, /choices=\["Item 0","Item 1"\]/)
    if (remove.status === 'PAUSE') await q.done(0, 'cancel')
  })
})

test('a preview names the selection once and keeps the label when it lies beyond the first page', async () => {
  await withQue(config, async q => {
    const long = 'Z'.repeat(239) + '😀long'
    const initial = await q.open(0, page(`<select aria-label=Trip id=s>
      <option value=round_trip>Round trip</option>${items(10)}
      <option value=long>${long}</option></select>
      <button onclick="s.selectedIndex=11">Last</button>`))
    assert.equal(menus(initial)[0].value, 'Round trip')
    assert.equal(initial.text.match(/Round trip/g)?.length, 1)
    assert.doesNotMatch(initial.text, /round_trip|value=/)
    const middle = await q.select(0, 'Trip', 'Item 9')
    assert.match(middle.text, /value="Item 9":Trip/)
    assert.doesNotMatch(middle.text, /picked=/)
    const last = await q.done(0, 'click Last')
    const row = last.changes.flatMap(c => c.upsert ?? []).find(n => n.name === 'Trip')
    assert.equal(row.valueClipped, true)
    assert.equal(row.value.length, 240)
    assert(row.value.isWellFormed())
    assert.match(last.text, /valueClipped/)
  })
})
