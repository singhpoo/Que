import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { withQue } from 'que'
import { QueView } from 'que/view'
import { tasks } from '../benchmarks/decisions/tasks.mjs'

const local = { offline: true, changes: true }
const page = (html) => 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
const hit = (r, role) => r.changes[0].nodes.find((n) => n.role === role).id
const radio = '<input type=radio aria-label=Old>'
const choices = (body) =>
  page(
    `<aside aria-label=Slots id=panel>
  ` +
      radio.repeat(25) +
      `<input type=radio aria-label=New hidden id=slot>
  <button onclick="count.textContent=+count.textContent+1;` +
      body +
      `">Fetch</button>
  <button onclick="out.textContent='wrong'">Next</button>
  <output id=count>0</output><output id=out>Safe</output></aside>`,
  )
const find = (id) => 'find within ' + id + ' role radio fresh 800'

test('fresh ignores every old match, including hits past the output cap', async () => {
  await withQue(local, async (q) => {
    for (const delay of [false, true]) {
      const url = choices(delay ? 'setTimeout(()=>slot.hidden=false,80)' : 'slot.hidden=false')
      const initial = await q.open(0, url)
      const view = new QueView()
      assert(view.apply(initial))
      const card = hit(initial, 'panel')
      const r = await q.click(0, 'Fetch', {
        fresh: { within: card, role: 'radio', timeoutMs: 800 },
      })
      assert.equal(r.reason, 'new_ui')
      assert.equal(r.remaining, 0)
      assert.equal(r.sentInputs, 1)
      assert.equal(r.query?.count, 1)
      assert.equal(r.query.hits[0].name, 'New')
      assert(view.apply(r))
      assert.equal(view.rows.filter((n) => n.role === 'radio').length, 26)
      const full = await q.run(0, 'full')
      assert.match(full.text, /status:1\n/)
      assert.deepEqual(view.rows, full.changes[0].nodes)
      await q.done(0, 'cancel')
    }
  })
})

test('the first unexpected change holds the fresh wait and all later inputs', async () => {
  await withQue(local, async (q) => {
    const url = choices(
      "setTimeout(()=>panel.insertAdjacentHTML('afterend','<button>Review</button>'),40);setTimeout(()=>slot.hidden=false,240)",
    )
    const id = hit(await q.open(0, url), 'panel')
    const r = await q.run(0, 'click Fetch;' + find(id) + ';click Next')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.query, undefined)
    assert.equal(r.remaining, 2)
    assert.equal(r.sentInputs, 1)
    assert.match(r.text, /button:Review/)
    assert.match((await q.run(0, 'full')).text, /status:Safe/)
    await q.done(0, 'cancel')
  })
})

test('resume after timeout can only repeat the read, never the trigger', async () => {
  await withQue(local, async (q) => {
    await q.open(0, choices(''))
    const first = await q.run(0, 'click Fetch;find role radio fresh 20;click Next')
    assert.equal(first.reason, 'effect_timeout')
    assert.equal(first.remaining, 2)
    assert.equal(first.sentInputs, 1)
    assert.equal(first.dispatched, false)
    const again = await q.run(0, 'resume')
    assert.equal(again.reason, 'effect_timeout')
    assert.equal(again.sentInputs, 0)
    assert.equal(again.remaining, 2)
    assert.match((await q.run(0, 'full')).text, /status:1\n.*status:Safe/)
    await q.done(0, 'cancel')
  })
})

test('fresh matches an exact status transition and omits a stale duplicate', async () => {
  await withQue(local, async (q) => {
    await q.open(
      0,
      page(`<output>Saved</output><output id=out>Draft</output>
      <button onclick="setTimeout(()=>out.textContent='Saved',40)">Save</button>`),
    )
    const r = await q.done(0, 'click Save;find role status name Saved fresh 500')
    assert.equal(r.query.count, 1)
    assert.equal(r.sentInputs, 1)
    assert.equal(r.query.hits[0].name, 'Saved')
  })
})

test('a moved option and an out-of-scope match cannot satisfy a scoped read', async () => {
  await withQue(local, async (q) => {
    const url = page(`<aside aria-label=Slot id=p>Available</aside>
      <input type=radio id=old aria-label=Old>
      <input type=radio hidden id=other aria-label=New>
      <button onclick="p.appendChild(old);other.hidden=false">Move</button>`)
    const id = hit(await q.open(0, url), 'panel')
    const r = await q.run(0, 'click Move;' + find(id))
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.query, undefined)
    assert.equal(r.remaining, 1)
    await q.done(0, 'cancel')
  })
})

test('invalid scope and a partial view stop before dispatch', async () => {
  await withQue(local, async (q) => {
    const url = choices('slot.hidden=false')
    await q.open(0, url)
    for (const c of ['stale_ref', 'partial_view']) {
      if (c === 'partial_view') await q.done(0, 'open ' + JSON.stringify(url) + ' viewport')
      const r = await q.run(0, 'click Fetch;' + find(99999))
      assert.equal(r.reason, c)
      assert.equal(r.remaining, 2)
      assert.equal(r.sentInputs, 0)
      assert.match((await q.run(0, 'full')).text, /status:0/)
      await q.done(0, 'cancel')
    }
  })
})

test('DOM readiness waits for a usable target and preserves a new UI stop', async () => {
  await withQue(local, async (q) => {
    const options = { waitUntil: 'dom', ready: { name: 'Next', role: 'button', timeoutMs: 800 } }
    const url = page(`<button id=b disabled>Next</button><script>
      setTimeout(()=>b.disabled=false,120)</script>`)
    const r = await q.open(0, url, options)
    assert.equal(r.query?.hits[0].enabled, true)
    assert.equal(r.sentInputs, 0)
    if (r.status === 'PAUSE') {
      assert.equal(r.reason, 'new_ui')
      await q.done(0, 'cancel')
    }
    await assert.rejects(q.open(0, url, { waitUntil: 'dom' }), /ready/)
    await assert.rejects(q.click(0, 'Next', { fresh: { role: 'button', within: 0 } }), /parent/)
    await assert.rejects(q.click(0, 'Next', { fresh: { role: 'button', timeoutMs: -1 } }), /10000/)
    await assert.rejects(q.click(0, 'Next', { fresh: { role: 'button' }, expect: [{}] }), /Choose/)
    await assert.rejects(q.click(0, 'Next', { fresh: { role: 'button', extra: true } }), /Invalid/)
  })
})

test('readiness filters distinguish enabled, disabled and hidden controls', async () => {
  await withQue(local, async (q) => {
    await q.open(
      0,
      page('<button hidden>Hidden</button><button disabled>Later</button><button>Now</button>'),
    )
    for (const enabled of [true, false]) {
      const reply = await q.find(0, { role: 'button', enabled, details: true })
      assert.equal(reply.query.count, 1)
      assert.equal(reply.query.hits[0].name, enabled ? 'Now' : 'Later')
      assert.equal(reply.query.hits[0].enabled, enabled)
    }
    await assert.rejects(q.find(0, { enabled: 'false' }), /boolean enabled/)
  })
})

test('dialog reveals revised alternatives and the next click depends on row facts', async () => {
  await withQue(local, async (q) => {
    const data = tasks.fares.url
    const prefix = data.slice(0, data.indexOf(',') + 1)
    const html = decodeURIComponent(data.slice(prefix.length))
    for (const change of ['', 'price', 'eligibility', 'other']) {
      const update =
        {
          price: "document.querySelectorAll('tbody tr')[4].cells[4].textContent='$79'",
          eligibility: "document.querySelectorAll('tbody tr')[4].cells[3].textContent='No'",
          other: "document.querySelectorAll('tbody tr')[0].cells[3].textContent='Yes'",
        }[change] || ''
      const url = page(
        html.replace(
          'warning.close();order.hidden=true">See other routes',
          () => 'warning.close();order.hidden=true;' + update + '">See other routes',
        ),
      )
      const view = new QueView()
      assert(view.apply(await q.open(0, url)))
      const buttons = view.rows.filter((n) => n.name === 'Select')
      assert(view.apply(await q.click(0, buttons[2].id)))
      const dialog = await q.run(0, 'replan;fill Traveler "Sam Vale";click Review')
      assert(view.apply(dialog))
      assert.match(view.alternatives(), /East.*\$59/)
      assert.match(view.alternatives(), /Hill.*\$68/)
      assert.doesNotMatch(view.alternatives(), /Buy|Traveler|Sam Vale|\$52/)
      const r = await q.replan(0, 'click "See other routes";click ' + buttons[4].id)
      assert(view.apply(r))
      assert.equal(view.alternatives(), '')
      if (change === 'price' || change === 'eligibility') {
        assert.equal(r.reason, 'state_changed')
        assert.match(r.text, /ROW_CHANGED/)
        assert.equal(r.remaining, 1)
        assert.equal(r.sentInputs, 1)
        assert.equal((await q.run(0, 'resume')).reason, 'state_changed')
        assert.doesNotMatch((await q.run(0, 'full')).text, /heading:East/)
      } else {
        assert.equal(r.reason, 'new_ui')
        assert.equal(r.sentInputs, 2)
        assert.match(r.text, /heading:East/)
      }
      await q.done(0, 'cancel')
    }
  })
})

test('history commands hold an input even with another read before it', async () => {
  await withQue(local, async (q) => {
    const html = page(
      `<button onclick="out.textContent='marked'">Mark</button><output id=out>safe</output>`,
    )
    await q.open(0, html)
    const r = await q.run(0, 'reload;get Mark;click Mark')
    assert.equal(r.reason, 'navigation')
    assert.equal(r.remaining, 2)
    assert.equal(r.sentInputs, 0)
    assert.match(r.text, /status:safe/)
    const view = new QueView()
    assert(view.apply(r))
    const ready = await q.done(0, 'resume')
    assert.equal(ready.sentInputs, 1)
    assert.match(ready.text, /status:marked/)
  })
})

test('open checks the final URL and history never authorizes a same-label click', async (t) => {
  const service = createServer((req, res) => {
    if (req.url === '/entry') {
      res.writeHead(302, { location: '/other' })
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end(
      '<h1>' +
        (req.url === '/other' ? 'Other' : 'Target') +
        '</h1><button onclick="out.textContent=\'marked\'">Mark</button><output id=out>safe</output>',
    )
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => service.close())
  const base = 'http://127.0.0.1:' + service.address().port
  await withQue({ changes: true }, async (q) => {
    const direct = await q.done(0, 'open ' + base + '/target;click Mark')
    assert.equal(direct.sentInputs, 1)
    assert.match(direct.text, /status:marked/)
    for (const [action, title] of [
      ['open ' + base + '/entry', 'Other'],
      ['back', 'Target'],
      ['forward', 'Other'],
    ]) {
      const held = await q.run(0, action + ';click Mark')
      assert.equal(held.reason, 'navigation')
      assert.equal(held.remaining, 1)
      assert.equal(held.sentInputs, 0)
      assert(held.text.includes('heading:' + title), held.text)
      assert.match(held.text, /status:safe/)
      await q.done(0, 'cancel')
      assert.match((await q.done(0, 'full')).text, /status:safe/)
    }
    const read = await q.open(0, base + '/entry')
    assert.equal(read.status, 'DONE')
    assert.match(read.text, /heading:Other/)
  })
})

test('a fresh result keeps an unexpected button and an unsent write visible', async () => {
  const url = choices(
    "slot.hidden=false;panel.insertAdjacentHTML('afterend','<button>Review</button>')",
  )
  await withQue(local, async (q) => {
    const panel = hit(await q.open(0, url), 'panel')
    const r = await q.run(0, 'click Fetch;' + find(panel) + ';click Next')
    assert.equal(r.sentInputs, 1)
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.remaining, 1)
    assert.equal(r.query.count, 1)
    assert.match(r.text, /button:Review/)
    assert.match((await q.run(0, 'full')).text, /status:Safe/)
    await q.done(0, 'cancel')
  })
})

test('a trusted public receipt must be fresh, unique and confirmed on the same worker', async () => {
  await withQue({ ...local, workers: 2 }, async (q) => {
    const expected = 'Confirmed record 7421'
    const fresh = { role: 'status', name: expected, timeoutMs: 150 }
    const fixture = (extra) =>
      page(
        `<button onclick="receipt.textContent='` +
          expected +
          `'">Save</button>
      <output id=receipt>Pending</output>` +
          extra,
      )
    const attempt = async (w, extra = '') => {
      await q.open(w, fixture(extra))
      return q.click(w, 'Save', { fresh })
    }
    const [a, b] = await Promise.all([attempt(0), attempt(1)])
    assert(a.receiptCandidate)
    assert.equal((await q.verifyReceipt({ ...a, worker: 1 }, expected)).verified, false)
    assert.equal((await q.verifyReceipt(a, 'Unrelated')).verified, false)
    const result = await q.verifyReceipt(a, expected)
    assert(result.verified)
    assert.equal(result.check.sentInputs, 0)
    assert.equal((await q.verifyReceipt(a, expected)).verified, false)
    await q.done(1, 'full')
    assert.equal((await q.verifyReceipt(b, expected)).verified, false)
    for (const extra of [
      '<output>Conflict</output>',
      '<output>' + expected + '</output>',
      '<div role=alert>Investigate</div>',
    ]) {
      const action = await attempt(0, extra)
      assert.equal((await q.verifyReceipt(action, expected)).verified, false)
    }
    await q.open(0, page('<output>' + expected + '</output><button>Save</button>'))
    const stale = await q.click(0, 'Save', { fresh })
    assert.equal(stale.reason, 'effect_timeout')
    assert.equal((await q.verifyReceipt(stale, expected)).verified, false)
    await q.done(0, 'cancel')
    const changing = await attempt(
      0,
      `<script>
    document.querySelector('button').addEventListener('click',()=>setTimeout(()=>receipt.textContent='Revoked',100))
    </script>`,
    )
    assert(changing.receiptCandidate)
    await new Promise((resolve) => setTimeout(resolve, 160))
    const result2 = await q.verifyReceipt(changing, expected)
    assert.equal(result2.verified, false)
    assert.match(result2.check.text, /status:Revoked/)
  })
})

test('unrelated mutations during hit testing never approve a changed table row', async () => {
  await withQue(local, async (q) => {
    await q.open(
      0,
      page(`<table><tr><td id=cost>$59</td><td>
      <button onclick="out.textContent='wrong'">Select</button></td></tr></table>
      <output id=out>Safe</output>
      <div id=mask style="position:fixed;inset:0;background:black"></div>
      <script>setTimeout(()=>{cost.textContent='$79';mask.remove()},160)</script>`),
    )
    const r = await q.click(0, 'Select')
    assert.equal(r.reason, 'state_changed')
    assert.equal(r.sentInputs, 0)
    assert.match(r.text, /\$79/)
    assert.match((await q.run(0, 'full')).text, /status:Safe/)
    await q.done(0, 'cancel')
  })
})
