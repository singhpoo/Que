import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { chromium } from 'playwright'
import { tasks } from '../benchmarks/decisions/tasks.mjs'
import { parse } from '../benchmarks/decisions/driver.mjs'
import { judge } from '../benchmarks/decisions/grade.mjs'

test('the action channel accepts only the trial grammar', () => {
  const fresh = 'click e4;find within 3 role radio fresh 800'
  assert.throws(() => parse(fresh))
  assert.deepEqual(parse(fresh, true), [
    ['click', 'e4'],
    ['find', 'within 3 role radio fresh 800'],
  ])
  for (const s of [
    'find within 3 role radio fresh 5',
    fresh + '0',
    'click 1;find role radio fresh 4',
    'wait 1;find within 1 role button fresh 50',
    'click 2;find within x role button fresh 6',
  ])
    assert.throws(() => parse(s, true))
  assert.deepEqual(parse('click f1e2; set e4 1.4; fill 31 Sam Vale'), [
    ['click', 'f1e2'],
    ['set', 'e4', '1.4'],
    ['fill', '31', 'Sam Vale'],
  ])
  for (const s of [
    'click 1;resume',
    'eval alert(1)',
    'fill 1 ok;open example.org',
    'click 1;replan;click 3',
    'wait 5000',
    'click e3;finish',
    'start;full',
    ';',
  ])
    assert.throws(() => parse(s))
})

test('a receipt must be an exact status row and survive the action history', () => {
  const { receipt } = tasks.alerts
  for (const row of ['34 status:' + receipt, '  - status [ref=e7]: ' + receipt]) {
    assert.equal(judge(tasks.alerts, row, []), true)
    assert.equal(judge(tasks.alerts, row + ' extra', []), false)
    assert.equal(judge(tasks.alerts, row, [{ text: '+34 status:Invalid rule' }]), false)
  }
  assert.equal(judge(tasks.alerts, '7 textbox value="status:' + receipt + '"', []), false)
})

test('each receipt requires a valid final state; wrong and duplicate commits fail', async () => {
  if (!process.env.CHROMIUM_PATH) throw Error('Set CHROMIUM_PATH to the isolated shell')
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ offline: true })
    page.setDefaultTimeout(3000)
    const snap = () => page.ariaSnapshot({ mode: 'ai' })
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    for (const [name, task] of Object.entries(tasks)) {
      for (const correct of [false, true]) {
        await page.goto(task.url)
        assert.equal(judge(task, await snap(), []), false)
        if (name === 'dispatch') {
          await page.getByRole('row').filter({ hasText: 'CT-429' }).getByRole('button').click()
          await page.getByLabel('Desk reference').fill('Q7M')
          if (correct) await page.getByLabel('Send SMS').uncheck()
          await click('Check times')
          await page.getByLabel(/15:10/).check()
          await click('Review change')
          await click('Confirm')
        } else if (name === 'fares') {
          const route = async (title) =>
            page.getByRole('row').filter({ hasText: title }).getByRole('button').click()
          await route('Hill')
          await page.getByLabel('Traveler').fill('Sam Vale')
          await click('Review')
          if (correct) {
            await click('See other routes')
            await route('East')
            await click('Review')
            await click('Buy ticket')
          } else await click('Buy for $68')
        } else {
          await click(correct ? 'North staging' : 'North production')
          await page.getByRole('switch', { name: 'Pager' }).click()
          await page.getByRole('switch', { name: 'Daily digest' }).click()
          await page.getByLabel('Escalation code').fill('SR-08')
          await click('Apply rule')
        }
        const result = await snap()
        assert.equal(judge(task, result, []), correct, name + ' ' + result.slice(-180))
        assert.equal(judge(task, result, [{ request: 'reload' }]), false)
        if (correct && name === 'alerts') {
          await click('North staging')
          await click('Apply rule')
          assert.equal(judge(task, await snap(), []), false)
        }
      }
    }
  } finally {
    await browser.close()
  }
})
