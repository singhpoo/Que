import assert from 'node:assert/strict'
import test from 'node:test'
import { withQue } from 'que'
import { QueView } from 'que/view'

const page = markup => 'data:text/html;charset=utf-8,' + encodeURIComponent(markup)
const config = { offline: true, changes: true, choices: true }

test('a collapsed disclosure hides its dates and retained values across full and incremental views', async () => {
  const html = `<details id=dates><summary>Manual dates</summary>
    Book privately
    <label>Arrival <input type=date></label>
    <label>Departure <input type=date></label>
    <select aria-label=Plan><option>Special</option></select>
    <button onclick="out.textContent='Sent'">Submit</button>
  </details>
  <output id=out>Draft</output>
  <script>let edits=0;dates.onchange=()=>out.textContent='Edited '+(++edits)</script>`
  await withQue(config, async q => {
    const view = new QueView()
    const hidden = /Arrival|Departure|Book privately|Submit|Special|2027-04/
    const apply = r => { assert(view.apply(r), r.text); return r }
    const initial = apply(await q.open(0, page(html)))
    assert.doesNotMatch(initial.text, hidden)
    const summary = view.rows.find(n => n.name === 'Manual dates')
    assert.equal(summary.role, 'button')
    assert.equal(summary.expanded, 'false')
    assert.equal((await q.find(0, { role: 'date' })).query.count, 0)
    const shown = apply(await q.run(0, 'click ' + summary.id + ';click Submit'))
    assert.equal(shown.reason, 'new_ui', shown.text)
    assert.equal(shown.sentInputs, 1)
    assert.equal(shown.remaining, 1)
    assert.match(shown.text, /Special/)
    assert.equal(view.rows.find(n => n.id === summary.id).expanded, 'true')
    apply(await q.done(0, 'cancel'))
    const dates = view.rows.filter(n => n.role === 'date')
    assert.deepEqual(dates.map(n => n.name), ['Arrival', 'Departure'])
    const edit = 'form ' + dates[0].id + ' 2027-04-16 ' + dates[1].id + ' 2027-04-19'
    const modified = apply(await q.done(0, edit))
    assert.equal(modified.sentInputs, 2)
    assert.match(modified.text, /status:Edited 2/)
    const closed = apply(await q.run(0, 'click ' + summary.id))
    assert.equal(closed.sentInputs, 1)
    if (closed.status === 'PAUSE') {
      assert.equal(closed.reason, 'new_ui')
      apply(await q.done(0, 'cancel'))
    }
    assert.equal(view.rows.find(n => n.id === summary.id).expanded, 'false')
    assert.doesNotMatch(JSON.stringify(view.rows), hidden)
    assert.doesNotMatch(closed.text, hidden)
    assert.doesNotMatch(apply(await q.done(0, 'full')).text, hidden)
    const stale = await q.run(0, edit)
    assert.equal(stale.sentInputs, 0)
    assert.equal(stale.reason, 'stale_ref')
    await q.done(0, 'cancel')
    assert.match((await q.run(0, 'click ' + summary.id)).text, /2027-04-19/)
    await q.done(0, 'cancel')
  })
})

test('only the first direct summary and its own controls survive a closed details element', async () => {
  const contents = `<details id=d>Private body<div><summary>Nested decoy</summary></div>
    <summary>More <button onclick="o.textContent='Help opened'">Help</button></summary>
    <summary>Extra summary</summary>
    <details open><summary>Private summary</summary><input aria-label=Secret value=Hidden></details>
  </details><output id=o>Waiting</output>`
  await withQue(config, async q => {
    const opened = await q.open(0, page(contents))
    assert.doesNotMatch(opened.text, /Private|Nested|Extra|Secret|Hidden/)
    const nodes = opened.changes[0].nodes
    assert.equal(nodes.find(n => n.name === 'More').expanded, 'false')
    const help = nodes.find(n => n.name === 'Help')
    assert.equal(help.role, 'button')
    assert.match((await q.done(0, 'click ' + help.id)).text, /status:Help opened/)
    assert.doesNotMatch((await q.done(0, 'full')).text, /Private|Nested|Extra|Secret|Hidden/)
  })
})

test('nested disclosures and a programmatic collapse in an open shadow root update the same view', async () => {
  const url = page(`<div id=root></div><script>
    const box=root.attachShadow({mode:'open'})
    box.innerHTML='<button>Collapse all</button><details open><summary>Parent</summary>' +
      '<details><summary>Child</summary><button>Reserve</button></details></details>'
    box.querySelector('button').onclick=()=>box.querySelector('details').open=false
  </script>`)
  await withQue(config, async q => {
    const first = await q.open(0, url)
    assert.match(first.text, /Child/)
    assert.doesNotMatch(first.text, /Reserve/)
    const open = await q.run(0, 'click Child')
    assert.equal(open.reason, 'new_ui')
    assert.match(open.text, /Reserve/)
    await q.done(0, 'cancel')
    const closed = await q.done(0, 'click "Collapse all"')
    assert(closed.changes.some(c => c.remove?.length >= 2))
    assert.doesNotMatch((await q.done(0, 'full')).text, /Reserve|Child/)
  })
})
