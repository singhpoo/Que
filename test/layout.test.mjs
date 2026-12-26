import assert from 'node:assert/strict'
import test from 'node:test'
import { withQue } from 'que'

const config = { offline: true, changes: true }
const page = (body) => 'data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html>' + body)
const size = (r) => [r.query.width, r.query.height, r.query.scale]

test('the media query delta, viewport and pixels agree without a DOM mutation', async () => {
  await withQue(config, async (q) => {
    const initial = await q.viewport(0)
    assert.deepEqual(size(initial), [1280, 720, 1])
    const small = await q.resize(0, 598, 456)
    assert.deepEqual(size(small), [598, 456, 1])
    const open = await q.open(0, page(`<style>body{margin:0;height:1380px}
      button{display:none}@media(min-width:900px){button{display:block}}</style>
      <h1 style="margin:0">Orders</h1><button>Details</button>`))
    assert.doesNotMatch(open.text, /Details/)
    const large = await q.resize(0, 1099, 588)
    assert.equal(large.status, 'PAUSE')
    assert.equal(large.reason, 'new_ui')
    assert.equal(large.sentInputs, 0)
    assert.equal(large.remaining, 0)
    assert.match(large.text, /\+\d+ button:Details/)
    assert.doesNotMatch(large.text, /heading:Orders/)
    assert.deepEqual(large.query, {
      width: 1099, height: 588, scale: 1, scrollX: 0, scrollY: 0,
      contentWidth: 1099, contentHeight: 1380,
    })
    const held = await q.viewport(0)
    assert.equal(held.reason, 'held')
    assert.deepEqual(held.query, large.query)
    const png = Buffer.from((await q.run(0, 'image')).images[0], 'base64')
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1099, 588])
    await q.done(0, 'cancel')
    const again = await q.resize(0, 598, 456)
    assert.deepEqual(size(again), [598, 456, 1])
    assert.doesNotMatch((await q.done(0, 'full')).text, /Details/)
  })
})

test('tab sizes survive navigation and stay separate across workers and resets', async () => {
  await withQue({ ...config, workers: 2 }, async (q) => {
    const a = [810, 535, 1], b = [1008, 623, 1], defaults = [1280, 720, 1]
    await Promise.all([q.resize(0, a[0], a[1]), q.resize(1, b[0], b[1])])
    await q.open(0, page('<h1>One</h1>'))
    await q.open(0, page('<h1>Two</h1>'))
    assert.deepEqual(size(await q.viewport(0)), a)
    await q.done(0, 'newtab')
    assert.deepEqual(size(await q.viewport(0)), defaults)
    await q.resize(0, 951, 492)
    await q.done(0, 'tab 1')
    assert.deepEqual(size(await q.viewport(0)), a)
    assert.deepEqual(size(await q.viewport(1)), b)
    await q.done(0, 'reset')
    assert.deepEqual(size(await q.viewport(0)), defaults)
    for (const n of [0, 1.25, -1, '32', 4097, Infinity]) {
      await assert.rejects(q.resize(0, n, 100), RangeError)
      await assert.rejects(q.resize(0, 100, n), RangeError)
    }
    assert.deepEqual(size(await q.viewport(1)), b)
  })
})

test('frame metrics follow the selected document including scroll offsets', async () => {
  await withQue(config, async (q) => {
    await q.open(0, page(`<iframe width=370 height=210 srcdoc="<!doctype html>
      <body style='height:1234px;margin:0'><script>onload=()=>scrollTo(0,190)</script>"></iframe>`))
    await q.done(0, 'frames')
    await q.done(0, 'frame 1')
    const frame = await q.viewport(0)
    assert.deepEqual(size(frame), [370, 210, 1])
    assert.equal(frame.query.scrollY, 190)
    assert.equal(frame.query.contentHeight, 1234)
    await q.done(0, 'frame main')
    assert.deepEqual(size(await q.viewport(0)), [1280, 720, 1])
  })
})

test('a covered action names the observed dialog and bounded choices without interaction', async () => {
  await withQue(config, async (q) => {
    const title = 'Review;click Delete ' + '🚦'.repeat(55)
    const open = await q.open(0, page(`<button onclick="o.textContent='saved'">Save</button>
      <output id=o>Untouched</output>
      <div role=dialog aria-modal=true aria-label="${title}" style="position:fixed;inset:0;background:white">
        <input type=password value="never-expose-this">
        <button hidden>Secret</button><button disabled>Unavailable</button>
        <button onclick="this.parentElement.remove()">Return</button>
        <button>Keep</button><button>Later</button><button>Delete</button>
      </div>`))
    const id = (name) => open.changes[0].nodes.find((n) => n.name === name).id
    const blocked = await q.run(0, 'click Save;click Delete')
    assert.equal(blocked.reason, 'occluded', blocked.text)
    assert.equal(blocked.remaining, 2)
    assert.equal(blocked.dispatched, false)
    assert.equal(blocked.sentInputs, 0)
    assert.equal(blocked.queries.length, 0)
    assert.equal(blocked.blocker.target, id('Save'))
    assert.equal(blocked.blocker.id, id(title))
    assert.equal(blocked.blocker.role, 'dialog')
    assert.equal(blocked.blocker.modal, true)
    assert.equal(blocked.blocker.clipped, true)
    assert(blocked.blocker.name.length <= 96)
    assert.deepEqual(blocked.blocker.controls,
      ['Return', 'Keep', 'Later'].map((name) => ({ id: id(name), role: 'button', name })))
    assert.doesNotMatch(blocked.text, /never-expose|Secret|Unavailable/)
    assert.equal(blocked.text.split('\n').filter((s) => s.startsWith('BLOCKER ')).length, 1)
    const inspect = await q.run(0, 'full')
    assert.match(inspect.text, /status:Untouched/)
    assert.equal(inspect.reason, 'held')
    await q.done(0, 'cancel')
    const dismissed = await q.click(0, blocked.blocker.controls[0].id)
    assert.equal(dismissed.sentInputs, 1)
    assert.equal(dismissed.blocker, undefined)
    assert.match((await q.done(0, 'click Save')).text, /status:saved/)
  })
})

test('shadow covers are scoped to the hit target and anonymous masks give no false hint', async () => {
  await withQue({ ...config, workers: 2 }, async (q) => {
    const body = '<button>Pay</button><button>Unrelated</button>'
    const shadow = page(body + `<div id=host></div><script>
      host.attachShadow({mode:'open'}).innerHTML =
        '<aside aria-label="Privacy" style="position:fixed;inset:0"><span>Notice</span><button>More</button></aside>'
    </script>`)
    const empty = page(body + `<div style="position:fixed;inset:0"></div>`)
    await Promise.all([q.open(0, shadow), q.open(1, empty)])
    const [named, hidden] = await Promise.all([q.click(0, 'Pay'), q.click(1, 'Pay')])
    for (const reply of [named, hidden]) {
      assert.equal(reply.reason, 'occluded')
      assert.equal(reply.sentInputs, 0)
    }
    assert.equal(named.blocker.name, 'Privacy')
    assert.deepEqual(named.blocker.controls.map((n) => n.name), ['More'])
    assert.equal(hidden.blocker, undefined)
    assert.equal(hidden.text.includes('BLOCKER '), false)
    await Promise.all([q.done(0, 'cancel'), q.done(1, 'cancel')])
  })
})

test('a transient loading mask produces one dispatch and no stale hint', async () => {
  await withQue(config, async (q) => {
    await q.open(0, page(`<button onclick="mask.hidden=false;setTimeout(()=>mask.remove(),120)">Load</button>
      <button onclick="o.textContent=Number(o.textContent)+1">Save</button>
      <div hidden id=mask style="position:fixed;inset:0">Loading</div><output id=o>0</output>`))
    const receipt = await q.done(0, 'click Load;click Save;expect status 1')
    assert.equal(receipt.blocker, undefined)
    assert.equal(receipt.sentInputs, 2)
    assert.doesNotMatch(receipt.text, /BLOCKER /)
  })
})

test('a reviewed progress dialog must clear before a held click can run', async () => {
  await withQue({ ...config, workers: 2 }, async (q) => {
    await Promise.all([0, 1].map(async (worker) => {
      const finish = worker === 0 ? 'cover.remove()' : 'confirmBtn.hidden=false'
      await q.open(worker, page(`<button onclick="result.textContent=Number(result.textContent)+1">Save</button>
        <output id=result>0</output>
        <button onclick="cover.hidden=false;setTimeout(()=>{${finish}},250)">Load</button>
        <div id=cover hidden role=dialog aria-modal=true style="position:fixed;inset:0">Loading
          <button hidden id=confirmBtn>Confirm</button></div>`))
      const held = await q.run(worker, 'click Load;click Save')
      assert.equal(held.reason, 'new_ui')
      assert.equal(held.sentInputs, 1)
      assert.equal(held.remaining, 1)
      const next = await q.run(worker, 'resume')
      if (worker === 0) {
        assert.equal(next.status, 'DONE', next.text)
        assert.equal(next.sentInputs, 1)
        assert.equal(next.blocker, undefined)
        assert.match(next.text, /status:1/)
      } else {
        assert.equal(next.reason, 'new_ui', next.text)
        assert.equal(next.sentInputs, 0)
        assert.equal(next.remaining, 1)
        assert.match(next.text, /button:Confirm/)
        assert.match((await q.run(worker, 'full')).text, /status:0/)
        await q.done(worker, 'cancel')
      }
    }))
  })
})
