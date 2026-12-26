import test from 'node:test'
import assert from 'node:assert/strict'
import { withQue } from 'que'
import { QueView } from 'que/view'

const config = { offline: true, changes: true }
const page = body => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)

test('a detailed text read keeps each card name and the exact displayed copy on one reference', async () => {
  await withQue(config, async q => {
    const opened = await q.open(0, page(`
      <button onclick="offers.prepend(offers.lastElementChild)">Sort</button>
      <button onclick="first.replaceWith(first.cloneNode(true))">Replace</button>
      <main id=offers>
        <div role=article id=first aria-label="Day pass $24"><pre>$48 total
2 people</pre><span hidden>private</span></div>
        <div role=article aria-label="Day pass $31"><pre>$62 total
2 people</pre></div>
      </main>`))
    const [a, b] = opened.changes[0].nodes.filter(n => n.role === 'article')
    await q.done(0, 'click Sort')
    const r = await q.done(0, `text ${b.id} details;text ${a.id} details;text ${a.id}`)
    assert.equal(r.sentInputs, 0)
    assert.equal(r.executed, 3)
    assert.deepEqual(r.queries, [
      { id: b.id, role: 'article', name: 'Day pass $31', text: '$62 total\n2 people' },
      { id: a.id, role: 'article', name: 'Day pass $24', text: '$48 total\n2 people' },
      { text: '$48 total\n2 people' },
    ])
    assert.doesNotMatch(r.text, /private/)
    const changed = await q.run(0, 'click Replace')
    if (changed.status === 'PAUSE') await q.done(0, 'cancel')
    const old = await q.run(0, `text ${a.id} details;click Sort`)
    assert.equal(old.reason, 'stale_ref')
    assert.equal(old.sentInputs, 0)
    assert.equal(old.queries.length, 0)
    await q.done(0, 'cancel')
  })
})

test('a detailed text read while paused preserves delivery boundaries', async () => {
  await withQue(config, async q => {
    await q.open(0, page(`<button onclick="panel.hidden=false">Review</button>
      <aside id=panel hidden aria-label="Notice"><p>Plan adjusted</p><button>Commit</button></aside>`))
    const first = await q.run(0, 'click Review;click Commit')
    assert.equal(first.reason, 'new_ui')
    const read = await q.run(0, 'text Notice details')
    assert.equal(read.reason, 'held')
    assert.equal(read.sentInputs, 0)
    assert.equal(read.remaining, 1)
    assert.equal(read.query.name, 'Notice')
    assert.equal(read.query.role, 'panel')
    assert.match(read.query.text, /Plan adjusted/)
    await q.done(0, 'cancel')
  })
})

test('expandable cards expose a click ID without losing their role, order or child prices', async () => {
  await withQue(config, async q => {
    const cards = ['Morning','Evening'].map((label, i) =>
      `<div role=article aria-label="${label}" style="cursor:pointer">
        <span>${i + 2} hours</span><span>$${i + 7}0 total</span>
        <section hidden><p>Route #${i + 1}</p><button>Book</button></section></div>`)
    const view = new QueView()
    const opened = await q.open(0, page(`<button onclick="list.prepend(list.lastElementChild)">Sort</button>
      <main id=list>${cards.join('')}</main><output id=o>Nothing booked</output>
      <script>for(const el of list.children){
        el.addEventListener('click',()=>el.querySelector('section').hidden=false)
        el.querySelector('button').onclick=()=>o.textContent='Booked'
      }</script>`))
    assert(view.apply(opened))
    assert.match(opened.text, /article clickable:Evening/)
    const results = () => view.rows.filter(r => r.role === 'article')
    const [a,b] = results()
    assert(a.action && b.action)
    assert(view.apply(await q.done(0, 'click Sort')))
    assert.deepEqual(results().map(n => n.id), [b.id,a.id])
    const before = await q.done(0, `text ${b.id};find within ${a.id} role button`)
    assert.match(before.queries[0].text, /\$80 total/)
    assert.equal(before.queries[1].count, 0)
    const details = await q.run(0, 'click Evening;click Book')
    assert.equal(details.reason, 'new_ui')
    assert.equal(details.sentInputs, 1)
    assert.equal(details.remaining, 1)
    assert(view.apply(details))
    assert(view.rows.some(n => n.name === 'Route #2'))
    assert(view.rows.some(n => n.name === 'Nothing booked'))
    assert.deepEqual(view.rows, (await q.run(0, 'full')).changes[0].nodes)
    await q.done(0, 'cancel')
  })
})

test('the first interactive state of a passive container interrupts a batch', async () => {
  await withQue(config, async q => {
    const opened = await q.open(0, page(`<button onclick="tile.style.cursor='pointer'">Load</button>
      <ul><li id=tile aria-label="Plan">Details</li></ul>
      <div style="cursor:pointer"><div role=article aria-label=Nested>Child</div></div>
      <div role=article aria-label=Static>Text</div>
      <div role=group aria-label=Blocked style="cursor:pointer;pointer-events:none">Disabled</div>
      <div role=group aria-label=Inline onclick="return false">Details</div>
      <output id=o>Idle</output><script>tile.addEventListener('click',()=>o.textContent='Selected')</script>`))
    const row = name => opened.changes[0].nodes.find(n => n.name === name)
    for (const name of ['Plan','Nested','Static','Blocked']) assert(!row(name).action, name)
    assert(row('Inline').action)
    const r = await q.run(0, 'click Load;click Plan')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.sentInputs, 1)
    assert.equal(r.remaining, 1)
    assert(r.changes.some(c => c.upsert?.some(n => n.id === row('Plan').id && n.action)))
    await q.done(0, 'cancel')
    assert.match((await q.done(0, 'click Plan')).text, /status:Selected/)
  })
})

test('targeting a card cannot activate a nested button covering its center', async () => {
  await withQue(config, async q => {
    await q.open(0, page(`<div role=article aria-label="Panel" style="cursor:pointer;width:200px">
      <button style="width:100%" onclick="o.textContent='Ordered'">Order</button></div>
      <output id=o>Not ordered</output>`))
    const r = await q.run(0, 'click Panel;click Order')
    assert.equal(r.reason, 'occluded')
    assert.equal(r.sentInputs, 0)
    assert.equal(r.remaining, 2)
    assert.equal(r.dispatched, false)
    assert.match((await q.run(0, 'full')).text, /status:Not ordered/)
    await q.done(0, 'cancel')
  })
})
