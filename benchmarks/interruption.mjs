// Compare two local executables using identical actions, one client and no model.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Que } from '../que.mjs'

const [label, repetitions, count, baseline, candidate] = process.argv.slice(2)
const rounds = Number(repetitions), workers = Number(count)
if (!/^[a-z0-9-]+$/.test(label) || !baseline || !candidate ||
    !Number.isInteger(rounds) || rounds < 1 ||
    !Number.isInteger(workers) || workers < 1 || workers > 16)
  throw Error('Use name rounds workers baseline_binary candidate_binary')
for (const k of Object.keys(process.env)) if (k.startsWith('BROWSER_')) delete process.env[k]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
mkdirSync(local('runs/'), { recursive: true })
const output = local('runs/' + label + '.json')
if (existsSync(output)) throw Error('Choose a new run name')
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const binaries = { baseline: resolve(baseline), candidate: resolve(candidate) }
const hashes = () => Object.fromEntries(Object.entries(binaries).map(([k, path]) => [k, digest(path)]))
const report = { rounds, workers, binaries: hashes(), harness: digest(import.meta.filename), trials: [] }
const clients = {}
const ids = Array.from({ length: workers }, (_, id) => id)

function fixture(kind) {
  const style = 'position:fixed;inset:0;background:white'
  const mask = kind === 'mask'
    ? `<button onclick="cover.hidden=false;setTimeout(()=>cover.remove(),180)">Load</button>
       <div hidden id=cover role=dialog aria-modal=true style="${style}">Loading</div>`
    : `<aside role=dialog aria-label=Decision aria-modal=true style="${style}">
         <button onclick="this.parentElement.remove()">Return</button></aside>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!doctype html><button onclick="result.textContent=Number(result.textContent)+1">Save</button>
     <output id=result>0</output>${mask}`)
}

async function run(build, round, kind) {
  const q = clients[build]
  const url = fixture(kind)
  await Promise.all(ids.map((i) => q.open(i, url)))
  const t0 = performance.now()
  const replies = await Promise.all(ids.map(async (i) => {
    if (kind === 'modal') return [await q.run(i, 'click Save;click Save')]
    // The newly opened dialog must get a decision, even if it is temporary.
    const held = await q.run(i, 'click Load;click Save')
    assert.equal(held.reason, 'new_ui')
    assert.equal(held.remaining, 1)
    assert.equal(held.sentInputs, 1)
    assert.match(held.text, /dialog:Loading/)
    return [held, await q.run(i, 'resume')]
  }))
  const elapsedMs = performance.now() - t0
  const rows = await Promise.all(replies.map(async (steps, i) => {
    const r = steps.at(-1)
    if (kind === 'modal') {
      assert.equal(r.reason, 'occluded')
      assert.equal(r.status, 'PAUSE')
      assert.equal(r.remaining, 2)
      assert.equal(r.sentInputs, 0)
      assert.equal(r.dispatched, false)
      if (build === 'candidate') {
        assert.equal(r.blocker?.modal, true)
        assert.equal(r.blocker.name, 'Decision')
        assert.deepEqual(r.blocker.controls.map((b) => b.name), ['Return'])
      }
      const held = await q.run(i, 'full')
      assert.match(held.text, /status:0\b/)
      assert.equal(held.reason, 'held')
      await q.done(i, 'cancel')
      // A fresh plan explicitly chooses the same public label on both builds.
      await q.done(i, 'click Return;click Save')
    } else if (r.status === 'PAUSE') {
      // Count an extra decision as a miss. Never replace it with a retry.
      assert.equal(r.remaining, 1)
      assert.equal(r.dispatched, false)
      assert.equal(r.sentInputs, 0)
      await q.done(i, 'cancel')
    } else {
      assert.equal(r.status, 'DONE')
      assert.equal(r.blocker, undefined)
      assert.equal(r.sentInputs, 1)
    }
    const passed = kind === 'modal' || r.status === 'DONE'
    assert.match((await q.done(i, 'full')).text, passed ? /status:1\b/ : /status:0\b/)
    return { elapsedUs: steps.reduce((sum, s) => sum + s.metrics.elapsedUs, 0),
      bytes: steps.reduce((sum, s) => sum + s.metrics.observationBytes, 0),
      passed, reason: r.reason,
      hint: !!r.blocker, sentInputs: steps.reduce((sum, s) => sum + s.sentInputs, 0) }
  }))
  report.trials.push({ build, round, kind, elapsedMs, rows })
}
try {
  for (const [key, executable] of Object.entries(binaries)) {
    clients[key] = new Que({ workers, executable, offline: true, metrics: true,
      chromium: local('isolated-shell.sh') })
  }
  for (let round = 0; round < rounds; round++) {
    const order = ['baseline', 'candidate']
    if (round % 2) order.reverse()
    for (const kind of ['modal', 'mask']) {
      for (const key of order) await run(key, round, kind)
      order.reverse()
    }
  }
} finally {
  await Promise.all(Object.values(clients).map((q) => q.close()))
}
assert.deepEqual(hashes(), report.binaries)
writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' })
for (const kind of ['modal', 'mask']) {
  for (const build of ['baseline', 'candidate']) {
    const times = report.trials.filter((t) => t.kind === kind && t.build === build)
      .map((t) => t.elapsedMs).sort((a, b) => a - b)
    const p50 = (times[Math.floor((rounds - 1) / 2)] + times[Math.floor(rounds / 2)]) / 2
    const rows = report.trials.filter((t) => t.kind === kind && t.build === build).flatMap(t => t.rows)
    console.log(kind, build, 'group p50 ms', p50.toFixed(2), 'passed',
      rows.filter(r => r.passed).length, '/', rows.length)
  }
}
