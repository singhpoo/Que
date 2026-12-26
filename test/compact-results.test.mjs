import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Que, withQue } from 'que'
import { QueView } from 'que/view'
import { resultPage } from './fixtures/result-list.mjs'
import { expandResults } from './fixtures/expand-results.mjs'

const config = { offline: true, changes: true }
const page = (body) => 'data:text/html,' + encodeURIComponent(body)

test('packing changes only reply text on a multi-worker search, sort, edit and removal', async () => {
  assert.throws(() => new Que({ ...config, compactResults: 1 }), /compactResults/)
  async function capture(compactResults) {
    return withQue({ ...config, compactResults, workers: 3 }, (q) =>
      Promise.all(
        [0, 1, 2].map(async (w) => {
          const view = new QueView()
          const commands = [
            'open ' + resultPage(12, w),
            'click Reverse',
            'click Reprice',
            'click Prune',
            'full',
          ]
          const replies = []
          for (const cmd of commands) {
            const reply = await q.done(w, cmd)
            assert(view.apply(reply))
            const { text, changes } = reply
            replies.push({ text: expandResults(text, changes), changes, raw: text })
          }
          const [open, sort, reprice, prune, full] = replies
          if (compactResults) {
            assert.match(open.raw, /\d+\.\.\d+\/3@\d+ text=\[/)
            assert.match(sort.raw, /^splice-ranges /m)
            assert.match(reprice.raw, /^\+\d+\.\.\d+\/3@/m)
            assert.match(prune.raw, /^remove-ranges /m)
            assert.match(full.raw, / text=\[/)
            for (const reply of replies) assert(reply.raw.length < reply.text.length)
          } else {
            for (const reply of replies) assert.equal(reply.text, reply.raw)
          }
          const cards = view.rows.filter((row) => row.role === 'article')
          assert.equal(cards.length, 6)
          assert.equal(cards[0].name, 'Trip ' + w + ' 11')
          const price = view.rows.find((row) => row.parent === cards[0].id && row.name === '$118')
          assert(price)
          await q.remember(w, 'quote', price.id)
          const note = await q.recall(w, 'quote')
          assert.equal(note.query.notes[0].items[0].name, '$118')
          const button = view.rows.find(
            (row) => row.parent === cards[0].id && row.role === 'button',
          )
          assert(full.raw.includes(button.id + '@' + cards[0].id + ' button:Review ' + w + ' 11'))
          const receipt = await q.done(w, 'click ' + button.id)
          assert.equal(receipt.sentInputs, 1)
          assert.match(receipt.text, new RegExp('status:Reviewed ' + w + ' 11'))
          return replies.map(({ text, changes }) => ({ text, changes }))
        }),
      ),
    )
  }
  assert.deepEqual(await capture(true), await capture(false))
})

test('a changed item inside a packed result still holds the pending click', async () => {
  await withQue({ ...config, compactResults: true }, async (q) => {
    const first = await q.done(0, 'open ' + resultPage(10))
    assert.match(first.text, /\d+\.\.\d+@\d+ text=\[/)
    const r = await q.run(0, 'click Reprice;click "Review A 0"')
    assert.equal(r.reason, 'state_changed', r.text.slice(-200))
    assert.equal(r.sentInputs, 1)
    assert.equal(r.remaining, 1)
    assert.equal(r.dispatched, false)
    assert.match(r.text, /ITEM_CHANGED/)
    await q.done(0, 'cancel')
    assert.match((await q.done(0, 'full')).text, /status:Draft/)
  })
})

test('text packing keeps interactive controls, masked fields and dropdown previews visible', async () => {
  await withQue({ ...config, compactResults: true, compactTables: true }, async (q) => {
    const url = page(`<article><div>one</div><div>two</div><div>three</div>
      <div>four</div><div>five</div><div>six</div><div>seven</div><div>eight</div><div>nine</div>
      <select aria-label=Fare><option>Flex</option><option>Saver</option></select>
      <input type=password aria-label=Code value=private>
      <button onclick="ok.hidden=false">Show</button><button id=ok hidden>Pay</button>
      <table><tr><td>tax</td><td>fare</td><td>total</td></tr></table></article>`)
    const result = await q.done(0, 'open ' + url)
    const expanded = expandResults(result.text, result.changes)
    assert.match(result.text, / text=\[/)
    assert.match(expanded, / cells=/)
    assert.match(expanded, /button:Show/)
    assert.match(expanded, /masked/)
    assert.doesNotMatch(expanded, /private/)
    assert.match(expanded, /choices=.*Flex.*Saver/)
    const r = await q.run(0, 'click Show; click Pay')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.sentInputs, 1)
    assert.match(r.text, /button:Pay/)
    await q.done(0, 'cancel')
  })
})
