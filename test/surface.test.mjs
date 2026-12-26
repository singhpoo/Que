import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

// Force a DOM change in the exact gap between a read and an unsent click.
// Integration tests exercise actual CDP input. These probes never dispatch.
test('a fresh hit test on a busy page rejects changed geometry, replacement and a blocked target', async () => {
  if (!process.env.CHROMIUM_PATH) throw Error('Set CHROMIUM_PATH to the isolated shell')
  const read = (name) => readFile(new URL('../src/' + name, import.meta.url), 'utf8')
  const source = (await read('surface.js')).replace('/* SEMANTICS */', await read('semantic.js'))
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
    }
  } finally {
    await browser.close()
  }
})
