// Alternate two native builds. Keep navigation, assertions and encoding
// outside the wall clock. Verify each worker's exact UI state after each batch.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'
import { QueView } from '../view.mjs'

const [name, n, count, old, current] = process.argv.slice(2)
const rounds = Number(n), workers = Number(count)
if (!name || !/^[a-z0-9-]+$/.test(name) || !old || !current ||
    !Number.isInteger(rounds) || rounds < 2 ||
    !Number.isInteger(workers) || workers < 1 || workers > 16)
  throw Error('Use name rounds workers baseline_binary candidate_binary')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = path => fileURLToPath(new URL(path, import.meta.url))
const chromium = local('isolated-shell.sh')
mkdirSync(local('runs'), {recursive:true})
const folder = local('runs/' + name)
mkdirSync(folder)
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const group = run => Promise.all(Array.from({length:workers}, (_, i) => run(i)))
const builds = { baseline:resolve(old), candidate:resolve(current) }
const entries = Object.keys(builds)
const evidence = () => Object.fromEntries(Object.entries(builds).map(([k,path])=>[k, hash(path)]))
const report = {
  rounds, workers, builds:evidence(), script:hash(local('read-batches.mjs')),
  chromium:execFileSync(chromium,['--version'],{encoding:'utf8'}).trim(),
  results:[], events:{},
}
const form = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
  <select aria-label=Plan><option>Day</option><option>Week</option></select>
  <input type=date aria-label=Start value="2027-06-01">
  <input type=range aria-label=Seats min=1 max=12 value=1>
  <h1>Review</h1><button onclick="receipt.textContent=String(+receipt.textContent+1)">Apply</button>
  <output id=receipt>0</output>`)
const cases = {
  one: () => 'get Plan',
  eight: () => 'get Plan;options Plan;get Start;get Seats;find role button details;text Review;viewport;find role status',
  click: () => 'click Apply',
  fields: odd => `select Plan ${odd?'Week':'Day'};fill Start 2027-06-0${odd?2:1};set Seats ${odd?2:1};get Seats`,
}
const clients = {}, views = {}
try {
  for (const arm of entries) {
    process.env.BROWSER_TRACE = join(folder, arm + '.csv')
    const q = clients[arm] = new Que({ workers, executable:builds[arm], offline:true, chromium, changes:true, metrics:true })
    views[arm] = await group(async worker=>{
      const v = new QueView()
      assert(v.apply(await q.open(worker, form)))
      return v
    })
  }
  // Four warmups, then a balanced AB/BA order for each type of work.
  for (let i=1; i<=rounds+4; i++) {
    const odd = i % 2
    for (const [job,command] of Object.entries(cases)) {
      const cmd = command(odd)
      const samples = {}
      for (const arm of odd ? entries : entries.toReversed()) {
        const start = performance.now()
        const rs = await group(w=>clients[arm].done(w,cmd))
        const wallUs = Math.round(1000 * (performance.now()-start))
        samples[arm] = rs.map((r,w)=>{
          const view = views[arm][w]
          assert(view.apply(r))
          const field = name=>view.rows.find(x=>x.name===name)
          assert.equal(r.remaining,0)
          assert.equal(r.sentInputs, {one:0,eight:0,click:1,fields:3}[job])
          if (job==='click') assert.equal(view.rows.find(x=>x.role==='status').name,String(i))
          if (job==='fields') {
            assert.equal(field('Plan').value,odd?'Week':'Day')
            assert.equal(field('Start').value,odd?'2027-06-02':'2027-06-01')
            assert.equal(r.query.value,odd?'2':'1')
          } else if (job==='eight') {
            assert.equal(r.queries.length,8)
            assert.equal(r.queries[1].options.length,2)
            assert(r.queries[4].hits[0].enabled)
            assert.equal(r.queries[5].text,'Review')
            assert.equal(r.queries[7].count,1)
          } else if (job==='one') assert.equal(r.query.name,'Plan')
          return {queries:r.queries, rows:view.rows}
        })
        if (i>4) report.results.push({round:i-4,arm,job,wallUs,
          nativeUs:rs.map(r=>r.metrics.elapsedUs),bytes:rs.map(r=>r.metrics.observationBytes)})
      }
      assert.deepEqual(samples.baseline,samples.candidate)
    }
  }
} finally {
  await Promise.all(Object.values(clients).map(q=>q.close()))
}
assert.deepEqual(evidence(),report.builds)
for (const arm of entries) {
  const rows = readFileSync(join(folder,arm+'.csv'),'utf8').trim().split('\n').map(l=>l.split(','))
  const events = report.events[arm] = {calls:rows.length}
  for (const label of ['probe','take','target','edit','semantic','down','up'])
    events[label]=rows.filter(r=>r[2]===label).length
  assert.equal(events.down,workers*(rounds+4))
  assert.equal(events.up,events.down)
  for (const job of Object.keys(cases)) {
    const values=report.results.filter(r=>r.arm===arm&&r.job===job).map(r=>r.wallUs).sort((a,b)=>a-b)
    const quantile=p=>values[Math.ceil(p*values.length)-1]
    console.log(arm,job,'p50',quantile(.50),'p95',quantile(.95),'us')
  }
}
writeFileSync(join(folder,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
