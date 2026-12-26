import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Que, QueError, withQue } from 'que'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { QueView } from 'que/view'

const local = { offline: true, changes: true }
const page = (body) => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)
const embed = (body) =>
  '<iframe id=editor srcdoc="' + body.replaceAll('"', '&quot;') + '"></iframe>'
function portal(remove) {
  const replacement = '<h2>New editor</h2><button onclick="parent.save()">Save</button>'
  return page(`<h1>Portal</h1><output id=out>Draft</output>
  ${embed('<button onclick="parent.update()">Refresh</button><button onclick="parent.save()">Save</button>')}
  <script>
    let refreshes=0, saves=0
    function result() { out.textContent=refreshes+' refreshes '+saves+' saves' }
    function save() { saves++; result() }
    function update() {
      refreshes++
      result()
      ${remove ? 'editor.remove()' : 'editor.srcdoc=' + JSON.stringify(replacement)}
    }
  </script>`)
}
function host(q) {
  const view = new QueView()
  async function run(cmd) {
    const r = await q.run(0, cmd)
    view.apply(r)
    return r
  }
  async function setup(remove) {
    await run('open ' + JSON.stringify(portal(remove)))
    await run('frames')
    const draft = await run('frame 1')
    assert.equal(draft.status, 'DONE')
    assert(view.rows.some((n) => n.name === 'Refresh'))
    return draft
  }
  return { view, run, setup }
}

test('a removed frame after an acknowledged release holds the tail without losing delivery', async () => {
  await withQue(local, async (q) => {
    const { view, run, setup } = host(q)
    await setup(true)
    const r = await run('click Refresh;click Save')
    assert.equal(r.reason, 'navigation', r.text)
    assert.equal(r.status, 'PAUSE')
    assert.equal(r.sentInputs, 1)
    assert.equal(r.dispatched, true)
    assert.equal(r.remaining, 1)
    assert(r.changes.some((c) => c.scope === 'selected' && c.refresh === 'frame'))
    assert.equal(view.ready, false)
    assert.equal((await run('cancel')).status, 'DONE')
    assert.equal((await run('frame main')).status, 'DONE')
    assert(view.ready)
    assert(view.rows.some((n) => n.name === '1 refreshes 0 saves'))
    assert(!view.rows.some((n) => n.role === 'frame'))
    assert.equal((await run('frames')).text, 'FRAMES []')
  })
})

test('a reloaded child must deliver its new snapshot even after leaving and returning', async () => {
  await withQue(local, async (q) => {
    const { view, run, setup } = host(q)
    const initial = await setup(false)
    let r = await run('click Refresh')
    assert.equal(r.sentInputs, 1)
    for (let i = 0; i < 30 && r.status === 'DONE'; i++) {
      await delay(10)
      r = await run('observe')
    }
    assert.equal(r.reason, 'navigation', r.text)
    assert.equal(view.ready, false)
    await run('cancel')
    const parent = await run('frame main')
    assert.equal(parent.status, 'DONE')
    assert(view.ready, 'parent must remain valid')
    assert(view.rows.some((n) => n.name === '1 refreshes 0 saves'))
    await run('frames')
    const child = await run('frame 1')
    assert.equal(child.status, 'DONE')
    assert(
      child.changes.some((c) => c.scope === 'selected' && c.nodes),
      'missing replacement snapshot',
    )
    assert.equal(child.view.context, initial.view.context)
    assert.notEqual(child.view.document, initial.view.document)
    assert(view.ready)
    assert(view.rows.some((n) => n.name === 'New editor'))
    assert(!view.rows.some((n) => n.name === 'Refresh'))
    const save = await run('click Save')
    assert.equal(save.sentInputs, 1)
    if (save.status === 'PAUSE') await run('cancel')
    await run('frame main')
    assert(view.rows.some((n) => n.name === '1 refreshes 1 saves'))
  })
})

test('a frame lost after mouse down leaves the click uncertain and cannot replay it', async () => {
  const q = new Que(local)
  let fault
  try {
    const { run } = host(q)
    const inner = '<button onmousedown="parent.vanish()">Charge</button>'
    const root =
      embed(inner) +
      '<output id=out>0</output><script>function vanish(){ out.textContent=Number(out.textContent)+1;editor.remove() }</script>'
    await run('open ' + JSON.stringify(page(root)))
    await run('frames')
    await run('frame 1')
    await assert.rejects(run('click Charge;click Charge'), (error) => {
      fault = error
      assert(error instanceof QueError)
      assert.equal(error.reply.reason, 'outcome_unknown')
      assert.equal(error.reply.dispatched, null)
      assert.equal(error.reply.remaining, 0)
      return true
    })
    await assert.rejects(q.run(0, 'resume'), /nothing paused/)
    const main = await q.run(0, 'frame main')
    assert.match(main.text, /status:1/)
    if (main.status === 'PAUSE') await q.done(0, 'cancel')
    await assert.rejects(q.close(), (error) => error === fault)
  } finally {
    await q.close().catch(() => {})
  }
})

for (const change of ['cover', 'remove']) {
  test('a cross-site frame can ' + change + ' its owner during mouse-down', async (t) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      if (req.url === '/child') {
        return res.end(`<button onpointerdown="parent.postMessage('down','*')"
          onpointerup="parent.postMessage('up','*')" onclick="parent.postMessage('paid','*')">
          Charge</button>`)
      }
      if (req.url === '/') {
        return res.end(`<iframe id=editor src="http://localhost:${server.address().port}/child"></iframe>
          <div id=mask hidden style="position:fixed;inset:0;background:white">Processing</div>
          <output id=log></output><script>onmessage=e=>{
            log.textContent+=e.data
            if(e.data!=='down')return
            ${change === 'cover' ? 'mask.hidden=false' : 'editor.remove()'}
          }</script>`)
      }
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const q = new Que({ changes: true })
    try {
      await q.done(0, 'open http://127.0.0.1:' + server.address().port + '/')
      const frames = await q.done(0, 'frames ending "/child"')
      const [child] = JSON.parse(frames.text.slice(7))
      await q.done(0, 'frame ' + child.frame)
      await assert.rejects(q.run(0, 'click Charge;click Charge'), (e) => {
        assert(e instanceof QueError)
        assert.equal(e.reply.reason, 'outcome_unknown')
        assert.equal(e.reply.dispatched, null)
        assert.equal(e.reply.remaining, 0)
        return true
      })
      await assert.rejects(q.run(0, 'resume'), /nothing paused/)
      await q.done(0, 'frame main')
      const result = await q.done(0, 'full')
      assert.match(result.text, /status:down(?:\n|$)/)
      if (change === 'cover') assert.match(result.text, /Processing/)
      else assert.doesNotMatch(result.text, / frame\b/)
    } finally {
      await q.close().catch(() => {})
    }
  })
}

test('a full read cannot authorize the old queue against a reloaded editor', async () => {
  await withQue(local, async (q) => {
    const { view, run, setup } = host(q)
    await setup(false)
    const r = await run('click Refresh;click Save')
    assert.equal(r.reason, 'navigation', r.text)
    assert.equal(r.remaining, 1)
    assert.equal(r.sentInputs, 1)
    const reviewed = await run('full')
    assert.equal(reviewed.reason, 'held')
    assert(view.rows.some((n) => n.name === 'New editor'))
    const attempt = await run('resume')
    assert.equal(attempt.sentInputs, 0, attempt.text)
    assert.equal(attempt.dispatched, false)
    assert.equal(attempt.reason, 'cancel_required')
    assert.equal(attempt.remaining, 1)
    await run('cancel')
    await run('frame main')
    assert(view.rows.some((n) => n.name === '1 refreshes 0 saves'))
  })
})

test('the first cross-site view allows a parsing document to deliver its form', async (t) => {
  let stream
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store' })
    if (req.url === '/editor') {
      stream = res
      res.write('<!doctype html><html><head><title>Editor</title></head><body>')
      return
    }
    if (req.url === '/') {
      return res.end(
        '<button onclick="mount()">Show</button><script>function mount(){const f=document.createElement("iframe");f.src="http://localhost:' +
          server.address().port +
          '/editor";document.body.appendChild(f)}</script>',
      )
    }
    res.end('')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await withQue({ changes: true }, async (q) => {
    await q.open(0, 'http://127.0.0.1:' + server.address().port + '/')
    const added = await q.run(0, 'click Show')
    if (added.status === 'PAUSE') await q.done(0, 'cancel')
    let frames = []
    for (let i = 0; i < 40 && !frames.length; i++) {
      const list = await q.done(0, 'frames ending "/editor"')
      frames = JSON.parse(list.text.slice(7))
      if (!frames.length) await delay(15)
    }
    assert.equal(frames.length, 1)
    assert(stream)
    const handle = setTimeout(() => stream.end('<input aria-label=Policy></body></html>'), 65)
    t.after(() => clearTimeout(handle))
    const r = await q.done(0, 'frame ' + frames[0].frame)
    assert(
      r.changes[0].nodes.some((n) => n.name === 'Policy'),
      r.text,
    )
    assert.equal((await q.done(0, 'fill Policy Draft')).sentInputs, 1)
  })
})

test('a later document replacement during review requires cancel even on a direct full read', async () => {
  await withQue(local, async (q) => {
    const { view, run } = host(q)
    const inner =
      '<button onclick="review.hidden=false;setTimeout(()=>parent.swap(),180)">Open</button><button id=review hidden>Review</button><button>Save</button>'
    const url = page(
      embed(inner) +
        '<output id=out>Draft</output><script>function swap(){editor.srcdoc=\'<h2>Replacement</h2><button onclick="parent.out.textContent=1">Save</button>\'}</script>',
    )
    await run('open ' + JSON.stringify(url))
    await run('frames')
    await run('frame 1')
    const r = await run('click Open;click Save')
    assert.equal(r.reason, 'new_ui')
    assert.equal(r.remaining, 1)
    await delay(270)
    const read = await run('full')
    assert.equal(read.reason, 'held')
    assert(view.rows.some((n) => n.name === 'Replacement'))
    for (const cmd of ['resume', 'replan;click Save']) {
      const stopped = await run(cmd)
      assert.equal(stopped.reason, 'cancel_required')
      assert.equal(stopped.dispatched, false)
      assert.equal(stopped.remaining, 1)
      assert.equal(stopped.sentInputs, 0)
    }
    await run('cancel')
    const parent = await run('frame main')
    assert(!parent.text.includes('status:1'))
    assert(view.rows.some((n) => n.name === 'Draft'))
  })
})
