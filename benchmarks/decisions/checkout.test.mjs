// Run from the repository root with CHROMIUM_PATH set. No external service or model.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { withQue } from '../../que.mjs'

// The two buttons stay in place. A price update changes only the status text.
// Each test owns its quote and its order count on a private loopback server.
async function checkout(change, run) {
  const ledger = { requests: 0, orders: 0 }
  let quoteValid = true
  const page = `<!doctype html>
    <output id="status">Listed $52</output>
    <button id="review">Review</button>
    <button id="buy">Buy</button>
    <script>
      const result = document.querySelector('output')
      document.querySelector('#review').onclick = () => { result.textContent = 'Reviewed $${change === 'visible' ? 68 : 52}' }
      document.querySelector('#buy').onclick = async () => {
        const response = await fetch('/orders/quote-1', { method: 'POST' })
        const receipt = await response.text()
        if (${change !== 'silent'}) result.textContent = receipt
      }
    </script>`

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(page)
    }
    if (req.method === 'POST' && req.url === '/orders/quote-1') {
      ledger.requests++
      if (!quoteValid) {
        res.writeHead(409)
        return res.end('Quote expired')
      }
      ledger.orders++
      return res.end('Booked $52')
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    // Expected assertion timeouts are part of two cases. Check each reply explicitly.
    await withQue({}, async q => {
      const opened = await q.open(0, `http://127.0.0.1:${server.address().port}/`)
      assert.equal(opened.status, 'DONE')
      await q.done(0, 'expect status "Listed $52"')
      await run(q, ledger, () => { quoteValid = false })
    })
  } finally {
    const closed = once(server, 'close')
    server.close()
    await closed
  }
}

const review = 'click Review;expect status "Reviewed $52"'
const purchase = 'click Buy;expect status "Booked $52"'

test('Unchanged quote: one order and one visible receipt', async () => {
  await checkout('none', async (q, ledger) => {
    await q.done(0, review + ';' + purchase)
    assert.deepEqual(ledger, { requests: 1, orders: 1 })
  })
})

test('Visible price change: the check holds Buy before dispatch', async () => {
  await checkout('visible', async (q, ledger, expireQuote) => {
    expireQuote()
    const stopped = await q.run(0, review + ';click Buy')
    assert.equal(stopped.status, 'PAUSE')
    assert.equal(stopped.reason, 'effect_timeout')
    assert.equal(stopped.at.command, 'expect')
    assert.equal(stopped.dispatched, false)
    assert.equal(stopped.sentInputs, 1) // Review
    assert.equal(stopped.remaining, 2) // failed check and Buy
    assert.match(stopped.text, /status:Reviewed \$68/)
    await q.done(0, 'cancel')
    assert.deepEqual(ledger, { requests: 0, orders: 0 })
  })
})

test('Quote changes after review: the server rejects the stale request', async () => {
  await checkout('late', async (q, ledger, expireQuote) => {
    await q.done(0, review)
    expireQuote() // Force the race deterministically, without sleeps.
    await q.done(0, 'click Buy;expect status "Quote expired"')
    assert.deepEqual(ledger, { requests: 1, orders: 0 })
  })
})

test('Missing receipt: a timed-out read can follow a successful purchase', async () => {
  await checkout('silent', async (q, ledger) => {
    await q.done(0, review)
    const stopped = await q.run(0, purchase)
    assert.equal(stopped.status, 'PAUSE')
    assert.equal(stopped.reason, 'effect_timeout')
    assert.equal(stopped.at.command, 'expect')
    assert.equal(stopped.dispatched, false) // The read sent no input.
    assert.equal(stopped.sentInputs, 1) // Buy did.
    await q.done(0, 'cancel')
    assert.deepEqual(ledger, { requests: 1, orders: 1 })
  })
})
