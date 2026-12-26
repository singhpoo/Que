// Same portal attempts and solver as the sequential benchmark. Give every
// concurrent job a distinct receipt and check for duplicates after shutdown.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { portal, cases, transitions } from './portal.mjs'
import { solve } from './solve.mjs'

const local = path => fileURLToPath(new URL(path,import.meta.url))
const require = createRequire(local('../package.json'))
const { chromium } = require('playwright')
const shell = local('./isolated-shell.sh')
const binary = process.env.QUE_BINARY || local('../bin/que')
const digest = p => createHash('sha256').update(readFileSync(p)).digest('hex')
const [name, subset, reps, cycles, ...modes] = process.argv.slice(2)
if (!/^[a-z0-9-]+$/.test(name) || !['all','remote','depth','skip-remote-scaled','transitions'].includes(subset) ||
    !Number.isInteger(+reps) || +reps<1 || !Number.isInteger(+cycles) || +cycles<1 ||
    !modes.length || modes.some(m=>!/^(pw|shared|rust):([1-9]|1[0-6])$/.test(m)) ||
    (subset==='transitions' && modes.some(m=>!m.startsWith('shared:')))) {
  throw Error('Use name all|remote|depth|skip-remote-scaled|transitions repeats cycles shared:4 [pw:4 rust:4 ...]')
}
mkdirSync(local('runs'), {recursive:true})
const file = local('runs/'+name+'.json')
if (existsSync(file)) throw Error('Choose a new run label')
const selected = subset === 'transitions' ? transitions :
  subset === 'skip-remote-scaled' ? cases.filter(c=>c!=='remote-scaled') :
  subset === 'all' ? cases : subset === 'depth' ? ['remote-wrapper'] :
  ['cross-site','remote-nested','remote-wrapper','sandbox','remote-scaled','cross-site-review']
const rust = modes.some(m=>m.startsWith('rust:')) &&
  resolve(process.env.CARGO_TARGET_DIR || local('rust/target'),'release/pw-portal')
const results = {
  suite:'frames', subset, sha:digest(binary), playwright:require('playwright/package.json').version,
  ...(rust ? { rustSha:digest(rust), rustSolver:digest(local('rust/portal.rs')), rustBinding:'0.20.1' } : {}),
  receiptTimeoutMs:2000, harness:digest(local('frames.mjs')),
  fixture:digest(local('./portal.mjs')), solver:digest(local('./solve.mjs')), runs:[],
}
const site = await portal({trackRefresh:subset==='transitions'})
const ms = start => +(performance.now()-start).toFixed(3)

async function pool(mode,count) {
  if (mode==='pw') {
    const browser = await chromium.launch({executablePath:shell,headless:true})
    try {
      const workers = await Promise.all(Array.from({length:count},async()=>{
        const page = await browser.newPage({ viewport:{width:1280,height:720} })
        page.setDefaultTimeout(results.receiptTimeoutMs)
        return { page, mode:'direct', log:[] }
      }))
      return {workers, close: async()=>{ await browser.close();return 0 }}
    } catch(e) { await browser.close();throw e }
  }
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('BROWSER_')))
  const isRust = mode==='rust'
  if (isRust) Object.assign(env, {
    PLAYWRIGHT_NODE_EXE:process.execPath, PLAYWRIGHT_CLI_JS:local('../node_modules/playwright-core/cli.js'),
  })
  const child = spawn(isRust?rust:binary,isRust?[String(count)]:['--agent','--workers',String(count)],{
    stdio:['pipe','pipe',isRust?'inherit':'ignore'],env:{...env,CHROMIUM_PATH:shell},
  })
  const exit = once(child,'close')
  const awaiting = new Map()
  let seq=0
  const output=createInterface({input:child.stdout})
  output.on('line',line=>{
    const value=JSON.parse(line)
    const req=awaiting.get(value.id)
    if (!req || req.worker!==value.worker) throw Error('mixed worker reply')
    awaiting.delete(value.id)
    req.resolve(value)
  })
  output.on('close',()=>{
    for (const request of awaiting.values()) request.reject(Error('worker exited'))
    awaiting.clear()
  })
  const workers=Array.from({length:count},(_,worker)=>({
    mode:isRust?'rust':'que', log:[], held:false,
    async send(op) {
      const id=++seq
      const r=await new Promise((resolve,reject)=>{
        awaiting.set(id,{worker,resolve,reject})
        child.stdin.write(JSON.stringify({worker,id,batch:op})+'\n')
      })
      this.held=r.status==='PAUSE'
      this.log.push({op:isRust?'job':op.split(' ')[0],text:r.text||'',status:r.status,reason:r.reason,dispatched:r.dispatched})
      if (r.status==='ERROR') throw Error(r.reason)
      return r
    },
    async action(op) {
      let r=await this.send(op)
      let text=r.text
      for (let i=0;this.held && i<4;i++) {
        if (!['state_changed','new_ui'].includes(r.reason) || typeof r.dispatched!=='boolean' ||
          (r.remaining>0 && r.dispatched)) throw Error(r.reason)
        r=await this.send(r.remaining===0?'cancel':'resume')
        text+='\n'+r.text
      }
      if(this.held) throw Error(r.reason)
      return text
    },
  }))
  const close=async()=>{child.stdin.end(); return (await exit)[0]}
  try { await Promise.all(workers.map(w=>w.send('tabs'))) }
  catch(error){await close(); throw error}
  return {workers,close}
}

async function run(spec,round) {
  const [mode,n] = spec.split(':'),count=Number(n)
  const jobs=Array.from({length:+reps},()=>selected).flat().map((name,index)=>
    ({name,index,seed:5100+round*selected.length*Number(reps)+index}))
  const start=performance.now()
  const {workers,close}=await pool(mode,count)
  const boot=ms(start)
  const tasks=[], observations=[], queue=jobs.values(), begin=performance.now()
  let wall,code
  try {
    await Promise.all(workers.map(async(d,worker)=>{
      for (const {name,index,seed} of queue) {
        const attempt=site.trial(name,seed)
        const t=performance.now()
        d.log=[]
        let error
        try {
          if (d.mode==='rust') await d.send({name,seed,url:attempt.url})
          else await solve(d,attempt)
        }
        catch(e) { error=e.message.split('\n')[0].slice(0,100) }
        const raw=d.log
        const row={case:name,index,seed,worker,ms:ms(t),error,events:attempt.events,
          calls:raw.length,interruptions:raw.filter(r=>r.status==='PAUSE').map(r=>r.reason),
          unconfirmed:raw.some(r=>r.status==='ERROR' || r.dispatched===null)}
        tasks.push(row)
        if (subset==='transitions') observations.push(raw.map(r=>r.text))
        if (d.mode==='que' && error) {
          if (d.held) await d.send('cancel')
          await d.action('frame main')
        }
      }
    }))
    wall=ms(begin)
    await delay(80)
  } finally { code=await close() }
  if (observations.length) {
    // Count the measured text after the timed run. Never persist URLs
    // or transcripts. The array order is still task completion order.
    const counts=JSON.parse(execFileSync(process.execPath,[local('tokenize.cjs')],{
      input:JSON.stringify(observations),maxBuffer:16e6,
    }))
    if (counts.length!==tasks.length) throw Error('Incomplete token counts')
    tasks.forEach((t,i)=>t.tokens=counts[i])
    results.encoding='o200k_base'
  }
  tasks.sort((a,b)=>a.index-b.index)
  for (const t of tasks) {
    // The two beacons can arrive out of order. Require exactly one of
    // each in the transition suite, even if the end state looks right.
    t.ok= !t.error && t.events.includes('save-RG'+t.seed) && (subset==='transitions'
      ? t.events.length===2 && t.events.includes('refresh') : t.events.length===1)
    t.clean=t.ok&&!t.unconfirmed
  }
  const failures=tasks.filter(t=>!t.ok)
  console.log(spec,round,tasks.length-failures.length,'/',tasks.length,wall,'ms',
    'exit',code,'uncertain',tasks.filter(t=>t.unconfirmed).length,
    failures.slice(0,5).map(t=>[t.case,t.seed,t.error,t.events]))
  return {mode,count,round,boot,wall,exits:[code],tasks}
}

try {
  for(let r=0;r<Number(cycles);r++) {
    const i=r%modes.length
    for(const spec of [...modes.slice(i),...modes.slice(0,i)]) {
      if(digest(binary)!==results.sha || (rust && digest(rust)!==results.rustSha)) throw Error('binary changed')
      results.runs.push(await run(spec,r))
      if(digest(binary)!==results.sha || (rust && digest(rust)!==results.rustSha)) throw Error('binary changed during run')
      writeFileSync(file,JSON.stringify(results,null,1)+'\n')
    }
  }
} finally {site.close()}
if (subset==='transitions' && results.runs.some(r=>r.exits.some(code=>code!==0) || r.tasks.some(t=>!t.clean)))
  process.exitCode=1
