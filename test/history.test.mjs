import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { withQue } from 'que'

async function routes(t) {
  const server = createServer((req, res) => {
    const key = req.url.split('/')[1]
    const handlers = {
      replace: "history.replaceState({}, '', '/changed')",
      push: "history.pushState({}, '', '/changed')",
      undo: 'history.forward()',
      redirect: "location.replace('/changed')",
      normal: '',
    }
    const act = Object.hasOwn(handlers, key) ? handlers[key] : ''
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    res.end(`<!doctype html>
      <h1 id=heading>Catalog</h1>
      <button onclick="history.pushState({}, '', '/item');heading.textContent='Item'">Details</button>
      <button onclick="receipt.textContent='Applied'">Apply</button>
      <button onclick="history.back()">Go back</button>
      <button onclick="location.assign('about:blank')">Open blank</button>
      <output id=receipt>Draft</output>
      <script>
        function label() {
          heading.textContent = location.pathname === '/item' ? 'Item' :
            location.pathname === '/changed' ? 'Changed' : 'Catalog'
        }
        label()
        onpopstate = () => {
          onpopstate = label
          ${act}
          label()
        }
      </script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}

test('Back exposes a replaced history destination even with no queued action', async (t) => {
  const base = await routes(t)
  await withQue({ workers: 3, changes: true }, async (q) => {
    await Promise.all(['normal', 'replace', 'push'].map(async (route, i) => {
      await q.open(i, base + '/' + route)
      await q.done(i, 'click Details')
      const back = await q.run(i, 'back')
      assert.equal(back.sentInputs, 0)
      assert.equal(back.remaining, 0)
      assert.match(back.text, /status:Draft/)
      if (route === 'normal') {
        assert.equal(back.status, 'DONE')
        assert.match(back.text, /heading:Catalog/)
        assert.match((await q.done(i, 'forward')).text, /heading:Item/)
      } else {
        assert.equal(back.reason, 'navigation', back.text)
        assert.equal(back.status, 'PAUSE')
        assert.match(back.text, /heading:Changed/)
        assert.match((await q.run(i, 'url')).text, /\/changed"/)
        await q.done(i, 'cancel')
      }
    }))
  })
})

test('Back races keep the next click unsent across independent tabs and workers', async (t) => {
  const base = await routes(t)
  await withQue({ workers: 4, changes: true }, async (q) => {
    await Promise.all(['push', 'undo', 'replace', 'redirect'].map(async (route, i) => {
      for (let run = 0; run < 3; run++) {
        await q.open(i, base + '/' + route)
        await q.done(i, 'click Details')
        const reply = await q.run(i, 'back;click Apply')
        assert.equal(reply.status, 'PAUSE', reply.text)
        assert.equal(reply.reason, 'navigation')
        assert.equal(reply.sentInputs, 0)
        assert.equal(reply.remaining, 1)
        await q.done(i, 'cancel')
        const path = route === 'undo' ? '/item' : '/changed'
        const at = await q.run(i, 'wait url ' + path + ' 1500')
        if (at.status === 'PAUSE') {
          assert.equal(at.reason, 'navigation', at.text)
          await q.done(i, 'cancel')
        }
        assert.match((await q.done(i, 'full')).text, /status:Draft/)
        assert.equal((await q.done(i, 'url')).text, 'url ' + JSON.stringify(base + path))
      }
    }))
  })
})

test('Back stops at the first page of a fresh worker and preserves its forward history', async t => {
  const base = await routes(t)
  await withQue({ workers: 4, changes: true }, async q => {
    await Promise.all([0, 1, 2, 3].map(async worker => {
      for (let round = 0; round < 2; round++) {
        if (round) await q.done(worker, 'reset')
        const first = base + '/normal?worker=' + worker
        await q.open(worker, first)
        const link = worker % 2 ? base + '/item' : null
        if (link) await q.open(worker, link)
        else await q.done(worker, 'click Details')
        assert.match((await q.done(worker, 'back')).text, /heading:Catalog/)
        const reply = await q.run(worker, 'back;click Apply')
        assert.equal(reply.status, 'PAUSE', reply.text)
        assert.equal(reply.reason, 'no_history', reply.text)
        assert.equal(reply.dispatched, false)
        assert.equal(reply.sentInputs, 0)
        assert.equal(reply.remaining, 2)
        assert.equal((await q.run(worker, 'url')).text, 'url ' + JSON.stringify(first))
        assert.match((await q.run(worker, 'full')).text, /status:Draft/)
        await q.done(worker, 'cancel')
        assert.match((await q.done(worker, 'forward')).text, /heading:Item/)
      }
    }))
  })
})

test('an explicitly opened blank page is a real history destination', async t => {
  const base = await routes(t)
  await withQue({ workers: 2 }, async q => {
    await Promise.all([0, 1].map(async worker => {
      if (worker) await q.open(worker, base + '/normal')
      await q.open(worker, 'about:blank')
      await q.open(worker, base + '/item')
      assert.equal((await q.done(worker, 'back')).startupBlank, undefined)
      const blank = await q.done(worker, 'url')
      assert.equal(blank.text, 'url "about:blank"')
      assert.equal(blank.startupBlank, undefined)
      assert.match((await q.done(worker, 'forward')).text, /heading:Item/)
    }))
  })
})

test('a page can return to the worker startup entry without Que replaying a click', async t => {
  const base = await routes(t)
  await withQue({ workers: 4, changes: true, strict: true }, async q => {
    await Promise.all([0, 1, 2, 3].map(async worker => {
      const home = base + '/normal?worker=' + worker
      await q.open(worker, home)
      const click = await q.run(worker, 'click "Go back";click Apply')
      assert.equal(click.status, 'PAUSE', click.text)
      assert.equal(click.reason, 'navigation', click.text)
      assert.equal(click.sentInputs, 1)
      assert.equal(click.remaining, 1)
      assert.equal(click.startupBlank, true, click.text)
      assert.match(click.text, /^HISTORY startup_blank$/m)
      assert.equal((await q.run(worker, 'full')).startupBlank, true)
      const blank = await q.run(worker, 'url')
      assert.equal(blank.text, 'url "about:blank"')
      assert.equal(blank.startupBlank, true)
      await q.done(worker, 'cancel')
      const recovered = await q.done(worker, 'forward')
      assert.equal(recovered.startupBlank, undefined)
      assert.match(recovered.text, /status:Draft/)
      assert.equal((await q.done(worker, 'url')).text, 'url ' + JSON.stringify(home))
      // A new blank page in the same tab must not inherit a cached confirmation.
      await q.open(worker, 'about:blank')
      assert.equal((await q.done(worker, 'url')).startupBlank, undefined)
      await q.done(worker, 'reset')
      assert.equal((await q.open(worker, home)).startupBlank, undefined)
    }))
  })
})

test('legitimate in-app Back and deliberate blank links do not report a startup return', async t => {
  const base = await routes(t)
  await withQue({ workers: 2 }, async q => {
    await q.open(0, base + '/normal')
    await q.done(0, 'click Details')
    const back = await q.run(0, 'click "Go back"')
    assert.equal(back.startupBlank, undefined)
    if (back.status === 'PAUSE') await q.done(0, 'cancel')
    assert.equal((await q.done(0, 'url')).text, 'url "' + base + '/normal"')
    await q.open(1, base + '/normal')
    const clicked = await q.run(1, 'click "Open blank"')
    assert.equal(clicked.startupBlank, undefined)
    if (clicked.status === 'PAUSE') await q.done(1, 'cancel')
    assert.equal((await q.done(1, 'full')).startupBlank, undefined)
    const blank = await q.done(1, 'url')
    assert.equal(blank.text, 'url "about:blank"')
    assert.equal(blank.startupBlank, undefined)
  })
})
