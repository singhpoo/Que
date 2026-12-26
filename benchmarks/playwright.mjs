// Public Playwright comparator. One fresh context per slot, the same queue
// and browser binary as Que. No runtime JavaScript from page data or callers.
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'

const require = createRequire(new URL('../package.json', import.meta.url))
const { chromium } = require('playwright')
const slots = Number(process.argv[2])
const snapshots = process.argv[3] === 'pw-ax'
const shell = fileURLToPath(new URL('./isolated-shell.sh', import.meta.url))

async function trial(page, job) {
  const { name, url, index, options, lookup, setup } = job
  const operations = [], bodies = []
  const flags = options.split(' ').filter(Boolean)
  assert(flags.every(f => f === 'dom'))
  async function operation(op, fn, observe=false) {
    const start = performance.now()
    await fn()
    const text = observe && snapshots ? await page.locator(':root').ariaSnapshot() : ''
    if (text) bodies.push(text)
    operations.push({ op, status:'DONE', ms: +(performance.now() - start).toFixed(3), size:Buffer.byteLength(text) })
  }
  const by = (role, name, exact=true) => page.getByRole(role, {name, exact})
  const visible = locator => locator.first().waitFor({state:'visible'})
  const open = () => operation('open', () => page.goto(url, {
    waitUntil:flags.includes('dom') ? 'domcontentloaded' : 'load', timeout:15000,
  }), true)
  try {
    if (setup || !['burst','dense','queries'].includes(name)) await open()
    if (setup) return { status:'DONE' }
    if (['slow','fast','large','burst','dense'].includes(name)) {
      const code = 'R'+index
      if (!['burst','dense'].includes(name)) {
        await operation('expect',()=>visible(by('heading','Order '+index)))
      }
      await operation('fill',()=>by('textbox','Code').fill(code),true)
      await operation('click',()=>by('button','Check').click(),true)
      await operation('expect',()=>visible(page.getByRole('status').filter({hasText:new RegExp('^'+code+' OK$')})))
    } else if (name === 'queries') {
      const label = 'Edit '+(index%360), button = by('button',label)
      await operation('find',async()=>assert.equal(await button.count(),1))
      await operation('get',async()=>assert.equal(await button.innerText(), label))
    } else if (name === 'jquery' || name === 'nested') {
      const frame = page.frame({ url:name === 'jquery' ? /\/default\.html$/ : /\/frame_middle$/ })
      assert(frame && frame.parentFrame())
      if (snapshots) bodies.push(await frame.locator('body').ariaSnapshot())
      if (name === 'nested') {
        assert(frame.parentFrame().parentFrame())
        await operation('find',()=>visible(frame.getByText('MIDDLE',{exact:true})))
      } else {
        const tab = frame.getByRole('tab',{name:'Section 2',exact:true})
        await operation('click',()=>tab.click())
        if (snapshots) bodies.push(await frame.locator('body').ariaSnapshot())
        await operation('get',async()=>{
          assert.equal(await tab.getAttribute('aria-expanded'),'true')
          assert.equal(await tab.getAttribute('aria-selected'),'true')
        })
      }
    } else if (name === 'reveal') {
      const box = page.getByRole('textbox')
      await operation('find',async()=>assert.equal(await box.count(),0))
      await operation('click',()=>by('button','Reveal a new input').click(),true)
      await operation('find',()=>visible(box),true)
      await operation('fill',()=>box.fill('Temporary'),true)
      await operation('get',async()=>assert.equal(await box.inputValue(),'Temporary'))
    } else if (name === 'mui') {
      const button = by('button','Accordion 1').first()
      await operation('click',()=>button.click(),true)
      await operation('get',async()=>assert.equal(await button.getAttribute('aria-expanded'),'true'))
    } else if (['bootstrap','dialog','radix'].includes(name)) {
      const [label,title] = {
        dialog:['Add Delivery Address','Add Delivery Address'],
        bootstrap:['Launch demo modal','Modal title'],
        radix:['Edit profile','Edit profile'],
      }[name]
      const modal = by('dialog',title)
      await operation('click',()=>by('button',label).first().click(),true)
      await operation('find',async()=>{
        await visible(modal)
        assert.equal(await modal.count(),1)
      },true)
      if (name==='dialog') {
        await operation('find',async()=>assert((await modal.getByRole('textbox').count())>=4))
        await operation('click',()=>modal.getByRole('button',{name:'Cancel',exact:true}).click(),true)
      } else if (name==='bootstrap') {
        await operation('find',async()=>assert.equal(await modal.getByRole('button',{name:'Save changes'}).count(),1))
        await operation('click',()=>modal.getByRole('button',{name:'Close',exact:true}).nth(1).click(),true)
      } else {
        await operation('find',async()=>assert.equal(await modal.getByRole('textbox',{name:'Username'}).count(),1))
        await operation('press',()=>page.keyboard.press('Escape'),true)
      }
      await operation('hidden',()=>modal.waitFor({state:'hidden'}))
    } else if (name === 'selenium') {
      const box = by('textbox','Text input'), tick = by('checkbox','Default checkbox')
      await operation('fill',()=>box.fill('safe draft'),true)
      await operation('check',()=>tick.check(),true)
      await operation('get',async()=>assert.equal(await box.inputValue(),'safe draft'))
      await operation('get',async()=>assert.equal(await tick.isChecked(),true))
    } else if (name === 'todo') {
      const box = page.getByPlaceholder('What needs to be done?',{exact:true})
      const title = 'Sample '+index
      await operation('fill',()=>box.fill(title),true)
      await operation('press',()=>box.press('Enter'),true)
      await operation('find',()=>visible(page.getByText(title,{exact:true})))
    } else if (name === 'w3c') {
      const button = by('button','Billing Address')
      await operation('find',async()=>assert.equal(await button.count(),1))
      await operation('click',()=>button.click(),true)
      await operation('get',async()=>assert.equal(await button.getAttribute('aria-expanded'),'true'))
      await operation('find',()=>visible(by('textbox','Zip Code',false)))
    } else {
      const [heading,role,label] = lookup
      await operation('find',()=>visible(by('heading',heading,false)))
      await operation('find',()=>visible(by(role,label,false)))
    }
    return {status:'DONE', operations, bodies}
  } catch (error) {
    // No page contents, URLs, cookies or locator logs in the output.
    return {status:'ERROR', operations, bodies, reason:error.name+' at step '+(1+operations.length)}
  }
}

const browser = await chromium.launch({executablePath:shell,headless:true})
const pages = await Promise.all(Array.from({length:slots},async()=>{
  const ctx = await browser.newContext({viewport:{width:1280,height:720}, acceptDownloads:false})
  const page = await ctx.newPage()
  page.setDefaultTimeout(3000)
  return page
}))
const rl = createInterface({ input:process.stdin, crlfDelay:Infinity })
const pending = new Set()
rl.on('line', line => {
  const {id,worker,batch} = JSON.parse(line)
  const p = (async()=>{
    const reply = batch === 'tabs' ? {status:'DONE'} : await trial(pages[worker],batch)
    process.stdout.write(JSON.stringify({id,worker,...reply})+'\n')
  })()
  pending.add(p)
  p.finally(()=>pending.delete(p))
})
await once(rl,'close')
await Promise.all(pending)
await browser.close()
