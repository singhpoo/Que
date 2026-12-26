import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { withQue } from 'que'
import { QueView } from 'que/view'

const local = { offline: true, changes: true }
const page = (html) => 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
const layouts = [
  ['article', 'article'],
  ['li', 'listitem'],
  ['div', 'row', 'role=row'],
  ['div', 'group', 'role=group'],
  ['section', 'region'],
  ['div', 'text'],
]
function offers([tag, , flags = ''], update, outer = '') {
  return `<button onclick="${update}">Refresh</button>
    <${tag} ${flags} aria-label="Outbound">
      <h2>QA 428</h2><span id=cost>$214</span>
      <button onclick="out.textContent='Reserved '+cost.textContent">Reserve</button>
    </${tag}>
    <article aria-label="Return"><span id=other>$301</span></article>
    <button onclick="out.textContent='Paid'">Pay</button>
    <output id=out>Draft</output>${outer}`
}
const row = (r, name) => r.changes[0].nodes.find((n) => n.name === name)
function verifyHeld(r, initial, target, sent, left) {
  const owner = row(initial, 'Outbound')
  assert.equal(r.status, 'PAUSE')
  assert.equal(r.reason, 'state_changed', r.text)
  assert.equal(r.dispatched, false)
  assert.equal(r.sentInputs, sent)
  assert.equal(r.remaining, left)
  assert.deepEqual(r.feedback.changed, {
    target,
    container: owner.id,
    role: owner.role,
    dispatched: false,
  })
  assert(r.text.includes((owner.role === 'row' ? 'ROW_CHANGED ' : 'ITEM_CHANGED ') + target))
  assert.doesNotMatch(r.text, /Reserved|Paid/)
}

test('a reused card cannot authorize a repriced reservation, including after inspection or resume', async () => {
  await withQue({ ...local, workers: layouts.length }, async (q) => {
    await Promise.all(
      layouts.map(async (layout, w) => {
        const initial = await q.open(w, page(offers(layout, "cost.textContent='$530'")))
        assert.equal(row(initial, 'Outbound').role, layout[1])
        const target = row(initial, 'Reserve').id
        const r = await q.run(w, 'click Refresh;click ' + target + ';click Pay')
        verifyHeld(r, initial, target, 1, 2)
        assert.match(r.text, /\$530/)
        assert.equal((await q.run(w, 'get ' + target)).reason, 'held')
        assert.equal((await q.recall(w)).remaining, 2)
        verifyHeld(await q.run(w, 'resume'), initial, target, 0, 2)
        assert.match((await q.run(w, 'full')).text, /status:Draft/)
        // An explicit new decision targets the reviewed offer, dropping Pay.
        const reviewed = await q.replan(w, 'click ' + target)
        assert.equal(reviewed.status, 'DONE')
        assert.equal(reviewed.sentInputs, 1)
        assert.match(reviewed.text, /Reserved \$530/)
        assert.doesNotMatch(reviewed.text, /Paid/)
      }),
    )
  })
})

test('changes to a different card, ordinary form edits and focus do not reject a valid choice', async () => {
  await withQue({ ...local, workers: layouts.length }, async (q) => {
    await Promise.all(
      layouts.map(async (layout, w) => {
        const initial = await q.open(w, page(offers(layout, "other.textContent='$530'")))
        const target = row(initial, 'Reserve').id
        const r = await q.done(w, 'click Refresh;focus ' + target + ';click ' + target)
        assert.equal(r.sentInputs, 3)
        assert.match(r.text, /Reserved \$214/)
        assert.doesNotMatch(r.text, /CHANGED/)
      }),
    )
    const opened = await q.open(
      0,
      page(`<article><h2>Seat 4A</h2><input aria-label=Name>
      <button onclick="o.textContent='Ready'">Review</button></article><output id=o>Draft</output>`),
    )
    const review = row(opened, 'Review').id
    assert.equal((await q.done(0, 'fill Name Ava;click ' + review)).sentInputs, 2)
  })
})

test('changes during a decision, between reads and behind a busy mask never send a stale click', async () => {
  await withQue({ ...local, workers: 3 }, async (q) => {
    await Promise.all(
      [0, 1, 2].map(async (w) => {
        const mask = w === 2 ? 'cover.hidden=false;setTimeout(()=>cover.remove(),450);' : ''
        const initial = await q.open(
          w,
          page(
            offers(
              layouts[0],
              mask + "setTimeout(()=>cost.textContent='$530',130)",
              '<div id=cover hidden style="position:fixed;inset:0;background:white">Updating</div>',
            ),
          ),
        )
        const target = row(initial, 'Reserve').id
        let r
        if (w === 0) {
          await q.done(w, 'click Refresh')
          await delay(240)
          r = await q.click(w, 'Reserve')
        } else {
          const wait = w === 1 ? 'wait 250;text ' + row(initial, 'Outbound').id + ' details;' : ''
          r = await q.run(w, 'click Refresh;' + wait + 'click ' + target)
        }
        verifyHeld(r, initial, target, w === 0 ? 0 : 1, 1)
        assert.match((await q.run(w, 'full')).text, /status:Draft/)
        await q.done(w, 'cancel')
      }),
    )
  })
})

test('reference double-clicks, context clicks and the card itself all bind the visible result', async () => {
  await withQue(local, async (q) => {
    for (const command of ['dblclick', 'rightclick', 'click']) {
      const html = offers(layouts[0], "cost.textContent='$530'").replace(
        '<article  aria-label="Outbound"',
        '<article onclick="out.textContent=`fired`" aria-label="Outbound"',
      )
      const initial = await q.open(0, page(html))
      const card = row(initial, 'Outbound')
      assert.equal(card.action, true)
      const target = command === 'click' ? card.id : row(initial, 'Reserve').id
      const blocked = await q.run(0, 'click Refresh;' + command + ' ' + target)
      verifyHeld(blocked, initial, target, 1, 1)
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      await q.done(0, 'cancel')
    }
  })
})

test('a real dialog preserves the original guard when the page reprices on return', async () => {
  await withQue(local, async (q) => {
    const initial = await q.open(
      0,
      page(offers(layouts[1], "if(confirm('Recalculate?')) cost.textContent='$530'")),
    )
    const target = row(initial, 'Reserve').id
    const dialog = await q.run(0, 'click Refresh;click ' + target)
    assert.equal(dialog.reason, 'dialog')
    assert.equal(dialog.remaining, 1)
    const answered = await q.run(0, 'accept')
    assert.equal(answered.remaining, 1)
    let r = await q.run(0, 'resume')
    if (!r.feedback?.changed && r.reason === 'state_changed') r = await q.run(0, 'resume')
    verifyHeld(r, initial, target, 0, 1)
    assert.match((await q.run(0, 'full')).text, /status:Draft/)
    await q.done(0, 'cancel')
  })
})

test('parent review within an iframe does not erase the held result guard', async () => {
  await withQue(local, async (q) => {
    const v = new QueView()
    const child = offers(layouts[0], "cost.textContent='$530';parent.postMessage('changed','*')")
    const main = page(`<output id=message>Waiting</output>
      <script>onmessage=()=>message.textContent='Repriced'</script>
      <iframe srcdoc="${child.replaceAll('"', '&quot;')}"></iframe>`)
    assert(v.apply(await q.open(0, main)))
    assert(v.apply(await q.done(0, 'frames')))
    const frame = await q.done(0, 'frame 1')
    assert(v.apply(frame))
    const target = row(frame, 'Reserve').id
    const r = await q.run(0, 'click Refresh;click ' + target)
    assert(v.apply(r))
    verifyHeld(r, frame, target, 1, 1)
    assert(v.rows.some((n) => n.name === 'Draft'))
    assert(v.apply(await q.done(0, 'cancel')))
    assert(v.apply(await q.done(0, 'frame main')))
    assert(v.rows.some((n) => n.name === 'Repriced'))
  })
})

test('a single-action group keeps its note and its click tied to the same quote', async () => {
  await withQue({ ...local, workers: 3 }, async (q) => {
    await Promise.all(
      layouts.slice(3).map(async (layout, w) => {
        const opened = await q.open(
          w,
          page(offers(layout, "setTimeout(()=>cost.textContent='$530',130)")),
        )
        const ref = row(opened, 'QA 428').id
        await q.done(w, 'click Refresh')
        await delay(230)
        const save = await q.remember(w, 'fare', ref)
        assert.equal(save.reason, 'state_changed')
        assert.equal(save.sentInputs, 0)
        assert.equal(save.query, undefined)
        assert.deepEqual((await q.recall(w)).query.notes, [])
        await q.done(w, 'cancel')
      }),
    )
  })
})

test('a group with multiple independent controls is not one result', async () => {
  await withQue(local, async (q) => {
    const opened = await q.open(
      0,
      page(`<section aria-label="Search">
      <h2>Finder</h2><span id=total>0 matches</span>
      <button onclick="total.textContent='3 matches'">Filter</button>
      <button onclick="o.textContent='Sorted'">Sort</button></section>
      <output id=o>Draft</output>`),
    )
    const result = await q.done(0, 'click Filter;click ' + row(opened, 'Sort').id)
    assert.equal(result.sentInputs, 2)
    assert.match(result.text, /Sorted/)
  })
})

test('the guard works without a change stream and when optional feedback is off', async () => {
  for (const feedback of [true, false]) {
    await withQue({ offline: true, feedback }, async (q) => {
      await q.open(0, page(offers(layouts[0], "cost.textContent='$530'")))
      const r = await q.run(0, 'click Refresh;click Reserve')
      assert.equal(r.reason, 'state_changed')
      assert.equal(r.dispatched, false)
      assert.match(r.text, /ITEM_CHANGED/)
      assert.equal(r.changes, undefined)
      if (feedback) assert.equal(r.feedback.changed.role, 'article')
      else assert.equal(r.feedback, undefined)
      assert.equal(r.sentInputs, 1)
      assert.equal(r.remaining, 1)
      await q.done(0, 'cancel')
    })
  }
})

test('a plan starting with navigation binds to the new document before its first edit', async () => {
  await withQue(local, async (q) => {
    const route = page(offers(layouts[0], "cost.textContent='$530'"))
    const initial = 'open ' + JSON.stringify(route)
    for (const navigation of [initial, 'reload', 'back', 'forward']) {
      if (navigation === 'back') {
        await q.open(0, route + '#fresh')
        await q.open(0, page('<h1>A different page</h1>'))
      }
      if (navigation === 'forward') {
        await q.open(0, route)
        await q.done(0, 'back')
      }
      let r = await q.run(0, navigation + ';click Refresh;click Reserve')
      if (navigation !== initial) {
        assert.equal(r.reason, 'navigation')
        assert.equal(r.sentInputs, 0)
        assert.equal(r.remaining, 2)
        assert.match(r.text, /\$214/)
        r = await q.run(0, 'resume')
      }
      assert.equal(r.reason, 'state_changed', navigation.slice(0, 6) + ' ' + r.text)
      assert.equal(r.sentInputs, 1)
      assert.equal(r.remaining, 1)
      assert.equal(r.dispatched, false)
      assert.equal(r.feedback.changed.role, 'article')
      assert.match((await q.run(0, 'full')).text, /status:Draft/)
      assert.equal((await q.run(0, 'resume')).sentInputs, 0)
      await q.done(0, 'cancel')
    }
  })
})

test('the first open can pause and resume an unchanged result on the same page', async () => {
  await withQue(local, async (q) => {
    const url = page(
      offers(layouts[0], 'extra.hidden=false', '<button id=extra hidden>Review</button>'),
    )
    const pause = await q.run(0, 'open ' + JSON.stringify(url) + ';click Refresh;click Reserve')
    assert.equal(pause.reason, 'new_ui')
    assert.equal(pause.remaining, 1)
    assert.equal(pause.sentInputs, 1)
    assert.match(pause.text, /Review/)
    const r = await q.run(0, 'resume')
    assert.equal(r.status, 'DONE', r.text)
    assert.equal(r.sentInputs, 1)
    assert.match(r.text, /Reserved \$214/)
  })
})
