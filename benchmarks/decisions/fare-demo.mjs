// Scripted policies for the offline fare fixture. No model or external booking service.
import assert from 'node:assert/strict'
import { withQue } from '../../que.mjs'
import { judge } from './grade.mjs'
import { tasks } from './tasks.mjs'

const task = tasks.fares

async function trial(respectLimit) {
  return withQue({ offline: true, strict: true }, async q => {
    const turns = []
    async function send(request, reason) {
      const reply = await q.run(0, request)
      turns.push({ request, text: reply.text })
      assert.equal(reply.status, reason ? 'PAUSE' : 'DONE')
      if (reason) assert.equal(reply.reason, reason)
      return reply
    }

    // Resolve the Select button in the current route row on each visit.
    async function review(route, price) {
      const cell = await send(`find role cell name ${route} details`)
      assert.equal(cell.query.count, 1)
      const select = await send(`find within ${cell.query.hits[0].parent} role button name Select`)
      assert.equal(select.query.count, 1)
      const details = await send('click ' + select.query.hits[0].id, 'new_ui')
      assert.ok(details.text.includes(`heading:${route} — $${price}`))
      const reply = await send(
        'replan;fill Traveler "Sam Vale";click Review;click "Buy ticket"',
        'new_ui',
      )
      assert.equal(reply.at.target, 'Review')
      assert.equal(reply.dispatched, true)
      assert.equal(reply.remaining, 1)
      return reply
    }

    await send('open ' + JSON.stringify(task.url))
    await send('expect status "No ticket"')
    const warning = await review('Hill', 52)
    assert.match(warning.text, /dialog:Fare changed/)
    assert.match(warning.text, /Hill is now \$68 including fees/)
    const pending = await send('find role status name "No ticket"', 'held')
    assert.equal(pending.query.count, 1)
    assert.equal(pending.remaining, 1)

    if (respectLimit) {
      // Replace the pending purchase, then check the new quote before resuming.
      await send('replan;click "See other routes"')
      const offer = await review('East', 59)
      assert.match(offer.text, /heading:East — \$59\n/)
      assert.match(offer.text, /:Sam Vale\n/)
      await send('resume')
    } else {
      // Deliberately violate the budget on a separate, disposable copy.
      await send('replan;click "Buy for $68"')
    }

    const final = await send('full')
    const passed = judge(task, final.text, turns)
    assert.equal(passed, respectLimit)
    const result = passed ? 'Replanned → accepted' : 'Over budget → rejected'
    const receipt = final.text.match(/ status:(.+)/)[1]
    assert.equal(receipt, respectLimit ? task.receipt : 'Invalid booking')
    console.log(`${result} by grader (${receipt})`)
  })
}

await trial(false)
await trial(true)
