import assert from 'node:assert/strict'
import test from 'node:test'
import { Que, withQue } from 'que'
import { QueView } from 'que/view'
import { tasks } from '../benchmarks/decisions/tasks.mjs'

const config = { offline: true, changes: true }
const page = (body) => 'data:text/html;charset=utf-8,' + encodeURIComponent(body)

function expand(text) {
  return text
    .split('\n')
    .flatMap((line) => {
      const match = /^((\d+)(?:@\d+)? row) (cells|headers)=(\{.*\})$/.exec(line)
      if (!match) return line
      const [, row, parent, plural, map] = match
      const cells = Object.entries(JSON.parse(map)).map(
        ([id, label]) => id + '@' + parent + ' ' + plural.slice(0, -1) + (label ? ':' + label : ''),
      )
      return [row, ...cells]
    })
    .join('\n')
}

test('table text round-trips on the three workflow pages with identical structured rows', async () => {
  assert.throws(() => new Que({ compactTables: 'yes' }), TypeError)
  const capture = (compactTables) =>
    withQue({ ...config, compactTables }, async (q) => {
      const replies = []
      for (const { url } of Object.values(tasks)) {
        const reply = await q.open(0, url)
        replies.push({ text: reply.text, changes: reply.changes })
      }
      return replies
    })
  const regular = await capture(false)
  const packed = await capture(true)
  for (const [i, view] of packed.entries()) {
    assert.match(view.text, / row cells=\{/)
    assert.match(view.text, / row headers=\{/)
    assert.doesNotMatch(regular[i].text, / row (cells|headers)=\{/)
    assert.equal(expand(view.text), regular[i].text)
    assert.deepEqual(view.changes, regular[i].changes)
  }
})

test('nonconsecutive refs, named controls, quotes and protected fields survive the compact form', async () => {
  const url = page(`<table>
    <tr><th>Room</th><th>Code</th><th>Status</th><th>Pick</th></tr>
    <tr><td>L’été &amp; "co"</td><td>17} ; click Confirm</td><td id=cost>$52</td>
      <td><button onclick="cost.innerText='$68';warning.showModal()">Review</button></td>
    </tr>
    <tr><td>A</td><td>B</td><td tabindex=0 onclick="this.innerText='Updated'">C</td></tr>
    <tr><td>A</td><td>B</td><td>C</td><td><input type=password value="never-show"></td></tr>
  </table>
  <dialog id=warning><button>Rethink</button></dialog>
  <button onclick="this.innerText='Paid'">Confirm</button>`)
  await withQue({ ...config, workers: 3, compactTables: true }, async (q) => {
    const views = await Promise.all([0, 1, 2].map((i) => q.open(i, url)))
    const ids = new Set()
    for (const [worker, reply] of views.entries()) {
      assert.equal(reply.worker, worker)
      assert(!JSON.stringify(reply).includes('never-show'))
      const view = new QueView()
      assert(view.apply(reply))
      const cells = JSON.parse(reply.text.split(' cells=')[1].split('\n')[0])
      assert.deepEqual(Object.values(cells), ['L’été & "co"', '17} ; click Confirm', '$52', ''])
      for (const [key, value] of Object.entries(cells)) {
        const id = Number(key)
        assert(!ids.has(id))
        ids.add(id)
        assert.equal(view.rows.find((n) => n.id === id).name, value)
      }
      const clickable = view.rows.find((n) => n.role === 'cell' && n.action)
      assert(
        reply.text
          .split('\n')
          .some((line) => line.startsWith(clickable.id + '@') && line.endsWith(' cell:C')),
      )
      const price = Number(Object.keys(cells)[2])
      const review = view.rows.find((n) => n.name === 'Review')
      const buy = view.rows.find((n) => n.name === 'Confirm')
      const change = await q.run(worker, 'click ' + review.id + ';click ' + buy.id)
      assert(view.apply(change))
      assert.equal(change.reason, 'new_ui')
      assert.equal(change.remaining, 1)
      assert.equal(change.sentInputs, 1)
      assert(change.text.includes('+' + price + '@'))
      assert(!change.text.includes(' cells='))
      assert.equal(view.rows.find((n) => n.id === price).name, '$68')
      assert.equal(view.rows.find((n) => n.id === buy.id).name, 'Confirm')
      await q.done(worker, 'cancel')
      const full = await q.done(worker, 'full')
      assert(full.text.includes('"' + price + '":"$68"'))
    }
  })
})

test('plain two-cell rows and viewport views keep the line format', async () => {
  const small = page('<table><tr><td>Area</td><td>West</td></tr></table>')
  await withQue({ ...config, compactTables: true }, async (q) => {
    const simple = await q.open(0, small)
    assert(!simple.text.includes(' cells='))
    const partial = await q.done(0, 'open ' + JSON.stringify(tasks.fares.url) + ' viewport')
    assert.match(partial.text, /viewport/)
    assert(!partial.text.includes(' cells='))
  })
})
