import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { withQue } from 'que'
import { QueView } from 'que/view'

const local = { offline:true, changes:true }
const page = html => 'data:text/html;charset=utf-8,' + encodeURIComponent(html)

test('closing a comparison tab restores an unchanged result list without another snapshot', async () => {
  await withQue(local, async q => {
    const v = new QueView()
    async function send(cmd) {
      const r = await q.done(0, cmd)
      assert(v.apply(r), r.text.slice(0, 120))
      return r
    }
    const items = Array.from({length:47}, (_,i)=>'<li>Price $'+(i+110)+'<button>Details</button></li>').join('')
    const first = await send('open '+JSON.stringify(page('<ul>'+items+'</ul>')))
    const cards = v.rows.filter(n => n.role==='listitem')
    assert.equal(cards.length,47)
    await send('remember Best '+cards[0].id)
    const original = v.rows
    const compare = await send('newtab')
    assert.equal(v.rows.length, 0)
    assert.notEqual(compare.view.context, first.view.context)
    const second = await send('open '+JSON.stringify(page('<button>Other page</button>')))
    assert.equal(second.view.context, compare.view.context)
    assert.equal(v.rows[0].name, 'Other page')
    const history = await send('recall Best')
    assert.equal(history.query.notes[0].context, first.view.context)
    assert.equal(history.query.notes[0].tab, first.view.tab)
    assert.equal(v.rows.length, 1)
    const back = await send('closetab')
    assert.equal(back.closedTab, second.view.tab)
    assert.deepEqual(back.view, first.view)
    assert.deepEqual(back.changes, [])
    assert.deepEqual(v.rows, original)
    assert.equal(v.rows[0], original[0])
    const full = await send('full')
    assert.deepEqual(v.rows, full.changes[0].nodes)
    assert.deepEqual(v.rows, original)
    assert.equal(v.apply(await q.done(0, 'reset')), false)
    assert.deepEqual(v.rows, [])
    assert.equal((await q.recall(0)).query.notes.length, 0)
  })
})

test('remote siblings with equal document revisions keep separate rows through reordering and parent changes', async t => {
  const server = createServer((req, res) => {
    const {port} = server.address()
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
    const frame = name => `<iframe name="${name}" src="http://localhost:${port}/${name}"></iframe>`
    if (req.url === '/') return res.end(`<h1>Compare offers</h1><output id=total>Draft</output>
      <button onclick="holder.insertAdjacentHTML('afterbegin','<iframe name=&quot;new&quot; srcdoc=&quot;New&quot;></iframe>')">Reorder</button>
      <div id=holder>${frame('East')}${frame('West')}</div>
      <script>onmessage=e=>{ if(e.data==='reprice') total.innerText='Price updated' }</script>`)
    if (!['/East','/West'].includes(req.url)) return res.end('')
    const name = req.url.slice(1)
    res.end(`<h1>${name}</h1><button onclick="parent.postMessage('reprice','*')">Update</button>
      <select aria-label="Zone"><option>${name}</option></select>`)
  })
  server.listen(0,'127.0.0.1')
  await once(server, 'listening')
  t.after(()=>{server.closeAllConnections(); server.close()})
  await withQue({ changes:true, workers:2 }, async q => {
    await Promise.all([0,1].map(async w => {
      const view = new QueView()
      async function run(cmd) {
        const r = await q.run(w,cmd)
        assert(view.apply(r), cmd+' '+r.text.slice(0,100))
        if(r.status==='PAUSE') {
          assert.equal(r.reason,'new_ui',r.text)
          assert(view.apply(await q.done(w,'cancel')))
        }
        return r
      }
      const opened = await run('open http://127.0.0.1:'+server.address().port)
      const list = async() => JSON.parse((await run('frames')).text.slice(7))
      const original = await list()
      const east = await run('frame '+original.find(f=>f.name==='East').frame)
      assert.equal(east.view.frame, true)
      const heading = () => view.rows.find(row=>row.role==='heading')
      const eastRef = heading().id
      assert.equal(heading().name,'East')
      await run('remember east '+eastRef)
      const west = await run('frame '+original.find(f=>f.name==='West').frame)
      assert.equal(west.view.document, east.view.document)
      assert.equal(west.view.revision, east.view.revision)
      assert.notEqual(west.view.context,east.view.context)
      assert.notEqual(heading().id,eastRef)
      assert.equal(heading().name,'West')
      await run('remember west '+heading().id)
      await run('click Update')
      assert.equal(heading().name,'West')
      const top = await run('frame main')
      assert.equal(top.view.context, opened.view.context)
      assert.equal(heading().name,'Compare offers')
      if (!view.rows.some(n=>n.name==='Price updated')) await run('find name "Price updated" wait 1000')
      assert(view.rows.some(n=>n.name==='Price updated'))
      await run('click Reorder')
      const now = await list()
      const left = now.find(f=>f.name==='East')
      assert.notEqual(left.frame,original.find(f=>f.name==='East').frame)
      const restored = await run('frame '+left.frame)
      assert.equal(restored.view.context,east.view.context)
      assert.equal(heading().name,'East')
      assert.equal(heading().id,eastRef)
      assert.equal(view.rows.find(row=>row.name==='Zone').choices[0].label,'East')
      const r=await run('recall east west')
      assert.deepEqual(r.query.notes.map(n=>n.context),[east.view.context,west.view.context])
      assert.deepEqual(r.query.notes.map(n=>n.items[0].text),['East','West'])
      assert(r.query.notes.every(n=>n.frame))
      const current = view.rows
      await run('full')
      assert.deepEqual(view.rows,current)
    }))
  })
})

test('an evicted, partial, closed, or out-of-date context requires a fresh baseline', () => {
  const v = new QueView()
  let id=0
  function packet(context, revision=1, full=false) {
    const view = {context,tab:context,document:1,revision}
    return {status:'DONE',worker:0,id:++id,view,changes:full?[{
      scope:'selected', document:1,revision,nodes:[{id:context,name:'T'+context,role:'button'}],
    }]:[]}
  }
  for(let n=1;n<=10;n++) assert(v.apply(packet(n,1,true)))
  assert(!v.apply(packet(1)))
  assert.deepEqual(v.rows,[])
  assert(v.apply(packet(1,1,true)))
  assert(v.apply(packet(10)))
  assert.equal(v.rows[0].name,'T10')
  assert(!v.apply(packet(1,2)))
  assert(v.apply(packet(1,2,true)))
  assert(v.apply({...packet(10),closedTab:1}))
  assert(!v.apply(packet(1,2)))
  const partial = packet(1,2,true)
  partial.changes[0].brief={indexed:80}
  assert(!v.apply(partial))
  assert(v.apply(packet(10)))
  assert(!v.apply(packet(1,2)))
  assert(v.apply(packet(1,3,true)))
  assert(!v.apply({...packet(1),dispatched:null}))
  assert(!v.apply(packet(10)))
})
