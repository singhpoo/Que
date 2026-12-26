import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withQue } from 'que'
import { QueView } from 'que/view'
import { setTimeout as delay } from 'node:timers/promises'

const config = { offline: true, changes: true }
const page = body => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)
const fare = (price, flight = 'QA 428') => page(`<h1>Search results</h1>
  <article role=article aria-label="${flight} · $${price} each">
    <span>09:20–12:40</span> <span>3h 20m</span> <b>Nonstop</b>
    <span>Total $${price * 2}</span><span hidden>private</span>
  </article><p role=note>Fully refundable</p>
  <button onclick="o.textContent='Paid'">Pay</button><output id=o>Draft</output>`)
const rows = r => r.changes[0].nodes
const refs = r => rows(r).filter(n => ['article','note'].includes(n.role)).map(n => n.id)

test('travel evidence survives Back, Forward and Reload without creating a live target', async () => {
  await withQue(config, async q => {
    const view = new QueView()
    const apply = r => { assert(view.apply(r), r.text); return r }
    const initial = apply(await q.open(0, fare(147)))
    const [flight, policy] = refs(initial)
    const before = apply(await q.done(0, `text ${flight} details;text ${policy} details`))
    const key = 'Outbound;click Pay'
    const receipt = apply(await q.remember(0, key, flight, policy))
    assert.deepEqual(receipt.query, { saved:key, count:2 })
    assert.equal(receipt.sentInputs, 0)
    assert.doesNotMatch(receipt.text, /147|294|Paid/)
    const second = apply(await q.open(0, fare(239, 'QA 129')))
    const more = apply(await q.remember(0, 'Return', refs(second)[0]))
    assert.equal(more.status, 'DONE')
    for (const command of ['back', 'forward', 'reload']) {
      apply(await q.done(0, command))
      const live = view.rows
      const index = apply(await q.notes(0))
      assert.equal(index.sentInputs, 0)
      assert.deepEqual(index.changes, [])
      assert.deepEqual(index.query.keys, [key, 'Return'])
      assert(index.query.bytes > 0)
      assert.doesNotMatch(index.text, /QA 428|QA 129|refundable|items|Paid|Total/)
      const got = apply(await q.recall(0, 'Return', key))
      assert.equal(index.query.bytes, got.query.notes.reduce(
        (n, note) => n + Buffer.byteLength(JSON.stringify(note)), 0))
      assert.deepEqual(got.changes, [])
      assert.deepEqual(view.rows, live)
      assert.equal(got.sentInputs, 0)
      assert.equal(got.query.notes[0].items[0].name, 'QA 129 · $239 each')
      const note = got.query.notes[1]
      assert.equal(note.key, key)
      assert.equal(note.document, initial.changes[0].document)
      assert.equal(note.revision, initial.changes[0].revision)
      assert.deepEqual(note.items, before.queries.map(({ role, name, text }) => ({ role, name, text })))
      assert.match(note.items[0].text, /3h 20m/)
      assert.match(note.items[0].text, /Total \$294/)
      assert.doesNotMatch(got.text, /private|Paid|"id":|"ref":/)
      assert.equal(got.text.split('\n').length, 1)
    }
    const stale = await q.remember(0, 'Stale', flight)
    assert.equal(stale.reason, 'stale_ref')
    assert.equal(stale.query, undefined)
    await q.done(0, 'cancel')
    assert.deepEqual((await q.recall(0, 'Stale')).query, { notes:[], missing:['Stale'] })
    assert.match((await q.done(0, 'full')).text, /status:Draft/)
  })
})

test('notes are explicit and worker-local, with atomic removal and no silent replacement', async () => {
  await withQue({ offline:true, workers:4 }, async q => {
    await Promise.all([0, 1, 2, 3].map(async w => {
      const open = await q.open(w, fare(100 + w))
      const ref = Number(open.text.match(/^(\d+) article/m)[1])
      assert.deepEqual((await q.notes(w)).query, { keys:[], bytes:0 })
      assert.deepEqual((await q.recall(w)).query, { notes:[] })
      assert.equal((await q.remember(w, 'price', ref)).query.saved, 'price')
      const duplicate = await q.remember(w, 'price', ref)
      assert.equal(duplicate.reason, 'note_exists')
      assert.equal(duplicate.sentInputs, 0)
      await q.done(w, 'cancel')
      const miss = await q.forget(w, 'price', 'other')
      assert.deepEqual(miss.query, { forgotten:0, missing:['other'] })
      assert.deepEqual((await q.notes(w)).query.keys, ['price'])
      const entry = (await q.recall(w)).query.notes[0]
      assert.equal(entry.items[0].name, 'QA 428 · $' + (100 + w) + ' each')
      if (w === 0) assert.equal((await q.forget(w, 'price')).query.forgotten, 1)
      else if (w === 1) assert.equal((await q.forgetAll(w)).query.forgotten, 1)
      else await q.done(w, 'reset')
      assert.deepEqual((await q.notes(w)).query, { keys:[], bytes:0 })
      assert.deepEqual((await q.recall(w)).query, { notes:[] })
    }))
  })
})

test('hidden, editable, stale and oversized sources cannot cause a partial save or leak through the receipt', async () => {
  await withQue(config, async q => {
    const initial = await q.open(0, page(`<h1>Public</h1><input type=password aria-label=Password value=blocked>
      <section aria-label=Compound><textarea>Unshared</textarea></section>
      <p contenteditable aria-label=Editor>Private</p>
      <article role=article aria-label=Large>${'α'.repeat(5000)}</article>`))
    const id = name => rows(initial).find(n => n.name === name).id
    for (const [who, reason] of [
      ['Password','not_text'], ['Compound','not_text'], ['Editor','not_text'], ['Large','note_too_large'],
    ]) {
      const result = await q.remember(0, who, id('Public'), id(who))
      assert.equal(result.reason, reason, who + ' ' + result.text.slice(0, 120))
      assert.doesNotMatch(JSON.stringify(result), /blocked|Unshared|Private|αα|Public/)
      assert.equal(result.sentInputs, 0)
      assert.equal(result.query, undefined)
      await q.done(0, 'cancel')
    }
    assert.deepEqual((await q.recall(0)).query, { notes:[] })
    await assert.rejects(q.remember(0, 'bad\nkey', id('Public')), TypeError)
    await assert.rejects(q.remember(0, 'good', 'Public'), TypeError)
    await assert.rejects(q.forget(0), TypeError)
    await assert.rejects(q.forget(0, '*'), TypeError)
    await assert.rejects(q.recall(0, 'a', 'a'), TypeError)
  })
})

test('recalling during a pause leaves the held tail untouched and a changed card must be reviewed before saving', async () => {
  await withQue(config, async q => {
    const initial = await q.open(0, page(`<h1>Route</h1><article role=article aria-label="Flight 751">
      <span id=price>$141</span></article><button onclick="setTimeout(()=>price.textContent='$309',120)">Refresh</button>
      <button onclick="pane.showModal()">Details</button><dialog id=pane><button>Review</button></dialog>
      <button onclick="o.textContent='Paid'">Pay</button><output id=o>Draft</output>`))
    const card = refs(initial)[0]
    await q.done(0, 'click Refresh')
    await delay(220)
    const changed = await q.remember(0, 'price', card)
    assert.equal(changed.reason, 'state_changed')
    assert.equal(changed.query, undefined)
    assert.match(changed.text, /309/)
    await q.done(0, 'cancel')
    assert.deepEqual((await q.recall(0)).query, { notes:[] })
    assert.equal((await q.remember(0, 'price', card)).query.saved, 'price')
    const hold = await q.run(0, 'click Details;click Pay')
    assert.equal(hold.reason, 'new_ui')
    const index = await q.notes(0)
    assert.equal(index.reason, 'held')
    assert.equal(index.remaining, 1)
    assert.equal(index.sentInputs, 0)
    assert.deepEqual(index.query.keys, ['price'])
    assert.doesNotMatch(index.text, /\$309|items/)
    const note = await q.recall(0, 'price')
    assert.equal(note.reason, 'held')
    assert.equal(note.sentInputs, 0)
    assert.equal(note.remaining, 1)
    assert.match(note.query.notes[0].items[0].text, /\$309/)
    await q.done(0, 'cancel')
    assert.match((await q.done(0, 'full')).text, /status:Draft/)
  })
})

test('unrelated price ticks do not block saving but a sibling change in the same quote does', async () => {
  await withQue({ ...config, workers: 2 }, async q => {
    await Promise.all([0,1].map(async w => {
      const target = w === 0 ? 'neighbor' : 'total'
      const initial = await q.open(w, page(`<article role=article aria-label="Nonstop">
        <span id=origin>Seattle</span><span id=total>$142</span></article>
        <article role=article aria-label="One stop"><span id=neighbor>$103</span></article>
        <button onclick="setTimeout(()=>${target}.textContent='$553',100)">Start</button>`))
      const origin = rows(initial).find(n=>n.name==='Seattle')
      await q.done(w, 'click Start')
      await delay(180)
      const r = await q.remember(w, 'route', origin.id)
      assert.match(r.text, /553/)
      assert.equal(r.sentInputs, 0)
      if (w === 0) {
        assert.equal(r.status, 'DONE')
        assert.equal(r.query.saved, 'route')
        assert.equal((await q.recall(w)).query.notes[0].items[0].text, 'Seattle')
      } else {
        assert.equal(r.reason, 'state_changed')
        await q.done(w, 'cancel')
        assert.deepEqual((await q.recall(w)).query.notes, [])
      }
    }))
  })
})
