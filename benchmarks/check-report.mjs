// Exercise the offline report in the same isolated headless shell as the trials.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
const require = createRequire(new URL('../package.json', import.meta.url))
const { chromium } = require('playwright')
const app = new URL('comparison.html', import.meta.url)
const exe = fileURLToPath(new URL('./isolated-shell.sh', import.meta.url))
const browser = await chromium.launch({ executablePath: exe, headless: true })
try {
  const page = await browser.newPage({viewport:{width:1280,height:1000},offline:true})
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('request', event => { if (!event.url().startsWith('file:')) errors.push(event.url()) })
  await page.goto(app.href)
  const count = sel => page.locator(sel).count()
  assert.equal(await count('#cards article'), 3)
  assert.match(await page.locator('#cards').innerText(), /450\/450/)
  assert.equal(await count('#detail-table tbody tr'), 8)
  assert.equal(await count('#live-table tbody tr'), 4)
  const screenshot = process.argv[2]
  if (screenshot) await page.screenshot({path:screenshot})
  await page.locator('#workload').selectOption('Public widgets')
  assert.equal(await count('#detail-table tbody tr'), 7)
  assert.match(await page.locator('#live-table').innerText(), /117,261/)
  const suites = await count('#suite option')
  assert.equal(suites, 8)
  for(let s=0;s<suites;s++){
    await page.locator('#suite').selectOption(String(s))
    for (const metric of ['passes','ms','tokens']){
      const option=page.locator('[data-metric="'+metric+'"]')
      if(await option.isDisabled()) {
        assert.equal(s,2)
        assert.equal(metric,'tokens')
        continue
      }
      await option.click()
      assert.equal(await option.getAttribute('aria-pressed'),'true')
      const table=page.locator('#detail-table')
      assert.doesNotMatch(await table.innerText(),/undefined|NaN|Infinity/)
      assert.equal(await count('#detail-table tfoot tr'),1)
      assert.equal(await count('#detail-table tbody tr'),[8,7,18,26,16,9,3,18][s])
    }
  }
  for(let j=0;j<5;j++){
    await page.locator('#jobs').selectOption({index:j})
    assert.equal(await count('#scale-table tbody tr'),[8,3,4,3,4][j])
    assert.doesNotMatch(await page.locator('#scale-table').innerText(),/undefined|NaN|Infinity/)
  }
  await page.setViewportSize({width:390,height:844})
  assert(await page.locator('body').evaluate(e=>e.scrollWidth<=innerWidth))
  if (screenshot) await page.screenshot({path:screenshot.replace(/\.png$/, '-mobile.png')})
  for (const href of await page.locator('a').evaluateAll(items=>items.map(a=>a.href))) {
    if(href.startsWith('file:')) assert(readFileSync(new URL(href)).length>0)
  }
  assert.deepEqual(errors,[])
  console.log('Verified offline report, 8 suites, 5 scaling views, all controls and small-screen bounds')
} finally {await browser.close()}
