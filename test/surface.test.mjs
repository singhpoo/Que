import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

async function surfaceSource() {
  if (!process.env.CHROMIUM_PATH) throw Error('Set CHROMIUM_PATH to the isolated shell')
  const read = (name) => readFile(new URL('../src/' + name, import.meta.url), 'utf8')
  return (await read('surface.js')).replace('/* SEMANTICS */', await read('semantic.js'))
}

// Force a DOM change in the exact gap between a read and an unsent click.
// Integration tests exercise actual CDP input. These probes never dispatch.
test('a fresh hit test on a busy page rejects changed geometry, replacement and a blocked target', async () => {
  const source = await surfaceSource()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ offline: true })
    for (const [event, reason] of Object.entries({
      counter: null,
      disabled: 'disabled',
      moved: 'target_moved',
      replacement: 'stale_ref',
      overlay: 'occluded',
      dialog: 'occluded',
    })) {
      await page.goto(
        'data:text/html,' +
          encodeURIComponent(`<button id=target onclick="out.textContent='sent'">Pause race</button>
        <output id=out>idle</output><p id=clock>0</p>
        <div id=cover hidden style="position:fixed;inset:0;background:#fff">Loading</div>
        <aside id=modal role=dialog hidden>Confirm</aside>`),
      )
      await page.addScriptTag({ content: source })
      const result = await page.evaluate(async (event) => {
        const target = document.querySelector('#target')
        const state = await surface.take(true)
        const ref = state.rows.find((n) => n.name === 'Pause race').id
        document.querySelector('#clock').textContent = '1'
        if (event === 'disabled') target.disabled = true
        if (event === 'moved') target.style.transform = 'translate(60px,0)'
        if (event === 'replacement') target.replaceWith(target.cloneNode(true))
        if (event === 'overlay') document.querySelector('#cover').hidden = false
        if (event === 'dialog') document.querySelector('#modal').hidden = false
        const preflight = surface.target(ref, 'click', true)
        const { answer, patch } = await surface.probe({ kind: 'click', ref }, 0, state.high)
        return { preflight, answer, patch, receipt: document.querySelector('#out').textContent }
      }, event)
      assert.equal(result.preflight.error, 'state_changed', event)
      assert.equal(result.answer.error ?? null, reason, event)
      assert.ok(result.patch.put.some((row) => row.name === '1'))
      assert.equal(result.receipt, 'idle')
      if (!reason) assert.ok(result.answer.x > 0 && result.answer.y > 0)
      if (event === 'dialog') assert.equal(result.answer.modal, true)
      if (event === 'moved') {
        // A host may read again and propose this same, now-stable target.
        // Verify its new point without silently accepting the old one.
        const reviewed = await page.evaluate(async () => {
          const view = await surface.take(true)
          const button = view.rows.find((n) => n.name === 'Pause race')
          const current = surface.target(button.id, 'click', true)
          return {
            enabled: !button.disabled,
            target: document.elementFromPoint(current.x, current.y)?.id,
            receipt: document.querySelector('#out').textContent,
          }
        })
        assert.deepEqual(reviewed, { enabled: true, target: 'target', receipt: 'idle' })
      }
    }
  } finally {
    await browser.close()
  }
})

test('a native edit can pass a background mutation only when the indexed view and target survive', async () => {
  const source = await surfaceSource()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ offline: true })
    for (const event of [
      'spinner', 'day', 'slider', 'hidden-option', 'target', 'new-panel', 'text', 'replace',
      'disable', 'overlay', 'modal', 'locked', 'partial', 'changed-date', 'unseen-choice',
      'other-field', 'next-mutation',
      'scroll', 'scroll-target', 'scroll-resize', 'scroll-dirty', 'scroll-replace',
      'scroll-other-field', 'scroll-microtask', 'scroll-masked', 'scroll-locked',
    ]) {
      await page.goto('data:text/html,' + encodeURIComponent(`
        <select id=trip aria-label=Trip><option>Day</option><option>Night</option></select>
        <input id=day aria-label=Date type=date min="2027-04-01">
        <input id=slider aria-label=Score type=range min=1 max=9 value=2>
        <aside id=notice aria-label=Review hidden><button>Confirm</button></aside>
        <span id=price>Original</span><div aria-hidden=true id=spinner>Loading</div>
        <div hidden id=cover style="position:fixed;inset:0;background:#fff"></div>`))
      await page.addScriptTag({ content: source })
      const result = await page.evaluate(async (event) => {
        const trip = document.querySelector('#trip')
        const date = document.querySelector('#day')
        const calls = []
        for (const type of ['input', 'change'])
          document.addEventListener(type, (e) => calls.push([e.target.id, e.type]))
        const initial = await surface.take(true, 0, event === 'partial')
        const id = (name) => initial.rows.find((r) => r.name === name).id
        const step = ['day', 'changed-date'].includes(event)
          ? { kind: 'fill', ref: id('Date'), text: '2027-04-08' }
          : event === 'slider' ? { kind: 'set', ref: id('Score'), text: '8' }
          : { kind: 'select', ref: id('Trip'), text: 'Night' }
        if (event.startsWith('scroll')) {
          document.dispatchEvent(new Event('scroll'))
          if (event === 'scroll-target') trip.options[1].value = 'different'
          if (event === 'scroll-resize') window.dispatchEvent(new Event('resize'))
          if (event === 'scroll-dirty') document.querySelector('#spinner').dataset.tick = '1'
          if (event === 'scroll-replace') trip.replaceWith(trip.cloneNode(true))
          if (event === 'scroll-other-field') date.value = '2027-04-09'
          if (event === 'scroll-masked') document.querySelector('#cover').hidden = false
          if (event === 'scroll-microtask') queueMicrotask(() => {
            document.querySelector('#notice').hidden = false
          })
        } else document.querySelector('#spinner').dataset.tick = '1'
        if (event === 'target') trip.dataset.tick = '2'
        if (event === 'other-field') date.value = '2027-04-09'
        if (event === 'next-mutation') queueMicrotask(() => {
          document.querySelector('#price').textContent = 'Revised'
        })
        if (event === 'hidden-option') trip.options[1].value = 'different'
        if (event === 'unseen-choice') trip.options[1].disabled = true
        if (event === 'changed-date') date.min = '2028-01-01'
        if (event === 'new-panel') document.querySelector('#notice').hidden = false
        if (event === 'text') document.querySelector('#price').textContent = 'Revised'
        if (event === 'replace') trip.replaceWith(trip.cloneNode(true))
        if (event === 'disable') trip.disabled = true
        if (event === 'overlay') document.querySelector('#cover').hidden = false
        if (event === 'modal') {
          const modal = document.createElement('dialog')
          modal.textContent = 'Review'
          document.body.append(modal)
          modal.showModal()
        }
        const check = await surface.edit(step, event.endsWith('locked') ? null : initial.high)
        const patch = check.patch ?? await surface.take(false, 0, null, initial.high)
        return { check, calls, changed: patch?.put?.map((r) => r.name) }
      }, event)
      const edited = { spinner: 'trip', scroll: 'trip', day: 'day', slider: 'slider' }[event]
      if (edited) {
        assert.equal(result.check.mode, 'ready', event)
        assert.deepEqual(result.calls, [[edited, 'input'], [edited, 'change']], event)
        assert(!result.check.patch, event)
      } else {
        assert.deepEqual(result.calls, [], event)
        assert(['state_changed', 'occluded', 'stale_ref'].includes(result.check.mode), event)
      }
      if (event === 'new-panel' || event === 'text') {
        assert(result.check.patch, event)
        assert(result.changed.includes(event === 'text' ? 'Revised' : 'Confirm'), event)
      }
      if (event === 'other-field') assert(result.changed.includes('Date'))
      if (event === 'scroll-other-field') assert(result.changed.includes('Date'))
      if (event === 'scroll-microtask') assert(result.changed.includes('Confirm'))
      if (event === 'next-mutation') assert(result.changed.includes('Revised'))
    }
  } finally {
    await browser.close()
  }
})

test('a real delayed page scroll requires a fresh read and a single unchanged dropdown', async () => {
  const source = await surfaceSource()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ offline: true })
    for (const change of ['none', 'price', 'replace', 'hide']) {
      await page.goto('data:text/html,' + encodeURIComponent(`
        <select id=sort aria-label=Sort><option>Recent</option><option>Price</option></select>
        <div id=price>Original fare</div><div style="height:3000px"></div>
      `))
      await page.addScriptTag({ content: source })
      const r = await page.evaluate(async (change) => {
        const events = []
        for (const kind of ['input', 'change']) document.addEventListener(kind, () => events.push(kind))
        const initial = await surface.take(true)
        const ref = initial.rows.find((n) => n.name === 'Sort').id
        const target = document.querySelector('#sort')
        const scrolled = new Promise((resolve) => {
          document.addEventListener('scroll', () => {
            if (change === 'price') document.querySelector('#price').textContent = 'Revised fare'
            if (change === 'replace') target.replaceWith(target.cloneNode(true))
            if (change === 'hide') target.hidden = true
            resolve()
          }, { once: true })
        })
        window.scrollTo(0, 800)
        await scrolled
        const scroll = window.scrollY
        const step = { kind: 'select', ref, text: 'Price' }
        const result = await surface.edit(step, initial.high)
        const delta = result.patch ?? await surface.take(false, 0, null, initial.high)
        return { mode:result.mode, events, scroll, value:document.querySelector('#sort').value,
          revised:delta?.put?.some((n) => n.name === 'Revised fare') }
      }, change)
      // Hiding the control can shift the browser's scroll anchor by its height.
      assert(r.scroll > 700, change)
      if (change === 'none') assert.equal(r.scroll, 800)
      assert.equal(r.mode === 'ready', change === 'none', change)
      assert.deepEqual(r.events, change === 'none' ? ['input', 'change'] : [], change)
      assert.equal(r.value, change === 'none' ? 'Price' : 'Recent')
      if (change === 'price') assert(r.revised)
    }
  } finally {
    await browser.close()
  }
})
