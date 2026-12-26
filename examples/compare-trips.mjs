// Run with CHROMIUM_PATH set to a Chromium headless shell. Two local pages,
// two quotes and a later comparison. No accounts, network or booking.
import assert from 'node:assert/strict'
import { withQue } from '../que.mjs'

const page = (flight, unit, duration, policy) =>
  'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
    <article role="article" aria-label="${flight}, $${unit} per traveler">
      <h2>${flight}</h2>
      <p>${duration} · nonstop</p>
      <strong>Total for two $${unit * 2}</strong>
    </article>
    <p role="note">${policy}</p>`)

const routes = [
  ['early', page('QA 428', 147, '3h 20m', 'Changes cost $40')],
  ['late', page('QA 956', 162, '2h 55m', 'Free changes')],
]

await withQue({ offline: true, changes: true }, async q => {
  for (const [key, url] of routes) {
    const opened = await q.open(0, url)
    assert.equal(opened.status, 'DONE')
    const rows = opened.changes[0].nodes
    const card = rows.find(row => row.role === 'article')
    const policy = rows.find(row => row.role === 'note')
    // Capture both parts together. Stop if Que reports a changed page.
    const saved = await q.remember(0, key, card.id, policy.id)
    assert.equal(saved.status, 'DONE', saved.reason)
    assert.deepEqual(saved.query, { saved: key, count: 2 })
    assert.equal(saved.sentInputs, 0)
  }
  await q.done(0, 'back')
  // On a long trip the original keys may have left the agent's context.
  const index = await q.notes(0)
  assert.equal(index.status, 'DONE')
  assert.deepEqual(index.query.keys, ['early', 'late'])
  const answer = await q.recall(0, ...index.query.keys)
  assert.equal(answer.status, 'DONE')
  assert.equal(answer.query.missing, undefined)
  const comparison = answer.query.notes.map(({ key, items: [card, policy] }) => ({
    key,
    label: card.name,
    quote: card.text.replace(/\s+/g, ' '),
    policy: policy.text,
  }))
  assert.match(comparison[0].quote, /3h 20m · nonstop.*Total for two \$294/)
  assert.match(comparison[1].quote, /2h 55m · nonstop.*Total for two \$324/)
  assert.equal(comparison[1].policy, 'Free changes')
  console.table(comparison)
  // These are earlier quotes. Recheck the live offer before any purchase.
  assert.equal((await q.forgetAll(0)).query.forgotten, 2)
})
