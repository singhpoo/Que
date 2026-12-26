import test from 'node:test'
import assert from 'node:assert/strict'
import { withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true, strict: true }
const form = (options, extra = '') =>
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(`<label>Service<select id=s ${extra}>${options}</select></label>
    <button onclick="s.showPicker()">Picker</button>
    <button onclick="o.textContent='Saved '+s.selectedIndex+' x'+(++count)">Commit</button>
    <output id=o>Draft</output><script>let count=0</script>`)
const choices = `<option value="code">Choose</option>
  <option hidden>Internal</option><optgroup label="Closed" disabled><option>Busy</option></optgroup>
  <option label="Consultation" value="machine">Private</option>`
const menu = (view) => view.rows.find((n) => n.name === 'Service')
const selected = [
  { label: 'Choose', selected: true },
  { label: 'Busy', group: 'Closed', disabled: true },
  { label: 'Consultation' },
]

test('an open native menu holds the next input and returns only visible labels', async () => {
  await withQue({ ...config, choices: false }, async (q) => {
    const view = new QueView()
    assert(view.apply(await q.open(0, form(choices))))
    const id = menu(view).id
    assert.equal(menu(view).choices, undefined)
    assert(view.apply(await q.done(0, 'focus Service')))
    assert.equal(menu(view).menuOpen, undefined)
    const paused = await q.run(0, 'click Service;click Commit')
    assert.deepEqual(
      [paused.status, paused.reason, paused.sentInputs, paused.remaining],
      ['PAUSE', 'new_ui', 1, 1],
    )
    assert(view.apply(paused))
    assert.equal(menu(view).id, id)
    assert.equal(menu(view).menuOpen, true)
    assert.deepEqual(menu(view).choices, selected)
    assert.match(paused.text, /menuOpen/)
    assert.doesNotMatch(JSON.stringify(paused), /Internal|Private|machine|code|Saved/)
    const held = await q.run(0, 'full')
    assert.equal(held.reason, 'held')
    assert.match(held.text, /status:Draft/)
    assert(view.apply(held))
    const recovery = await q.replan(0, 'select Service Consultation;click Commit')
    assert.equal(recovery.sentInputs, 2)
    assert.equal(recovery.status, 'DONE')
    assert(view.apply(recovery))
    assert.equal(menu(view).value, 'Consultation')
    assert.equal(menu(view).menuOpen, undefined)
    assert.equal(menu(view).choices, undefined)
    assert.match(recovery.text, /status:Saved 3 x1/)
  })
})

test('opening a previewed dropdown is new UI even with unchanged or disabled choices', async () => {
  await withQue({ ...config, choices: ['Service'] }, async (q) => {
    const view = new QueView()
    assert(view.apply(await q.open(0, form(choices))))
    assert.deepEqual(menu(view).choices, selected)
    for (const trigger of ['click Picker', 'click Service']) {
      const held = await q.run(0, trigger + ';click Commit')
      assert.deepEqual([held.reason, held.sentInputs, held.remaining], ['new_ui', 1, 1])
      assert(view.apply(held))
      assert.equal(menu(view).menuOpen, true)
      assert.deepEqual(menu(view).choices, selected)
      assert.match(held.text, /choices=same/)
      assert(view.apply(await q.done(0, 'cancel')))
      assert(view.apply(await q.done(0, 'click Service')))
      assert.equal(menu(view).menuOpen, undefined)
      assert.deepEqual(menu(view).choices, selected)
    }
    assert.match((await q.done(0, 'full')).text, /status:Draft/)
  })
})

test('an open picker with no visible labels in its preview can still be paged while held', async () => {
  await withQue(config, async (q) => {
    const view = new QueView()
    const options = '<option hidden>Hidden</option>'.repeat(64) + '<option>Consult</option>'
    assert(view.apply(await q.open(0, form(options))))
    const held = await q.run(0, 'click Service;click Commit')
    assert.equal(held.reason, 'new_ui')
    assert(view.apply(held))
    assert.deepEqual(menu(view).choices, [])
    assert.equal(menu(view).nextChoice, 64)
    assert.equal(menu(view).menuOpen, true)
    const rest = await q.options(0, menu(view).id, { from: menu(view).nextChoice })
    assert.equal(rest.reason, 'held')
    assert.equal(rest.sentInputs, 0)
    assert.deepEqual(rest.query.options, [{ label: 'Consult' }])
    assert.equal(rest.query.next, null)
    assert.match((await q.run(0, 'full')).text, /status:Draft/)
    await q.done(0, 'cancel')
  })
})

test('focus, a prevented click and a direct select do not create a popup', async () => {
  await withQue(config, async (q) => {
    const url = form(choices, 'onmousedown="event.preventDefault()"')
    for (const action of ['focus Service', 'click Service', 'select Service Consultation']) {
      await q.open(0, url)
      const r = await q.done(0, action + ';click Commit')
      assert.equal(r.sentInputs, 2)
      assert.match(r.text, action.startsWith('select') ? /status:Saved 3 x1/ : /status:Saved 0 x1/)
      assert.doesNotMatch(r.text, /menuOpen|choices=\[/)
      assert(!r.feedback?.menus?.some(m => m.open))
    }
  })
})

test('trusted keyboard input and a picker opened through another control use the same guard', async () => {
  await withQue(config, async (q) => {
    for (const [flags, trigger] of [
      ['', 'focus Service;press Space'],
      ['role=status', 'click Picker'],
      ['aria-disabled=true', 'click Picker'],
    ]) {
      const view = new QueView()
      assert(view.apply(await q.open(0, form(choices, flags))))
      const paused = await q.run(0, trigger + ';click Commit')
      assert.equal(paused.reason, 'new_ui')
      assert.equal(paused.remaining, 1)
      assert(view.apply(paused))
      assert.equal(menu(view).menuOpen, true)
      if (flags.includes('disabled')) assert(menu(view).choices.every((x) => x.disabled))
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      await q.done(0, 'cancel')
    }
  })
})

test('declaring the combobox cannot approve an unseen native popup', async () => {
  await withQue({ ...config, strict: false }, async (q) => {
    await q.open(0, form(choices))
    const paused = await q.run(0, 'click Service;expect-ui combobox Service;click Commit')
    assert.equal(paused.reason, 'new_ui')
    assert.equal(paused.mismatch.reason, 'review_required')
    assert.equal(paused.sentInputs, 1)
    assert.equal(paused.remaining, 1)
    assert.match((await q.run(0, 'full')).text, /status:Draft/)
    await q.done(0, 'cancel')
  })
})
