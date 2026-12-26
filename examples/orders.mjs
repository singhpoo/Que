// Run with node examples/orders.mjs from a build or extracted native archive.
import assert from 'node:assert/strict'
import { withQue } from '../que.mjs'

const url = new URL('./order.html', import.meta.url).href
await withQue(
  { workers: 2, offline: true, strict: true, changes: true, metrics: true },
  async (q) => {
    await Promise.all(
      [0, 1].map(async (worker) => {
        const initial = await q.open(worker, url)
        assert.equal(initial.status, 'DONE')
        const review = await q.run(
          worker,
          'click Review;check Verified;click Confirm;expect status "Approved A17"',
        )
        assert.equal(review.status, 'PAUSE')
        assert.equal(review.reason, 'new_ui')
        assert.equal(review.dispatched, true)
        assert.equal(review.remaining, 3)

        // Check the newly opened order before deciding whether to submit.
        const panel = review.changes
          .flatMap((change) => change.upsert ?? [])
          .find((row) => row.role === 'panel' && row.name === 'Order review')
        assert.ok(panel)
        const inspected = await q.find(worker, { role: 'heading', within: panel.id, details: true })
        assert.equal(inspected.reason, 'held')
        assert.equal(inspected.query.count, 1)
        assert.equal(inspected.query.hits[0].name, 'Order A17')

        // These are independent local test orders. Keep the second one in draft.
        const final =
          worker === 0
            ? await q.done(worker, 'resume')
            : await q.replan(worker, 'expect status "Draft A17"')
        assert.equal(final.status, 'DONE')
        const receipt = await q.find(worker, { role: 'status' })
        assert.equal(receipt.query.hits[0].name, worker === 0 ? 'Approved A17' : 'Draft A17')
        console.log(
          worker,
          receipt.query.hits[0].name,
          review.metrics.observationBytes,
          'review bytes',
        )
      }),
    )
  },
)
