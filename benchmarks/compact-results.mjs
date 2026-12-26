// Compare text formats on the same executable. No model or network access.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { get_encoding } from 'tiktoken'
import { Que } from '../que.mjs'
import { expandResults } from '../test/fixtures/expand-results.mjs'
import { resultPage } from '../test/fixtures/result-list.mjs'

const [name, rounds = '4', binary = 'bin/que', ...sizes] = process.argv.slice(2)
if (
  !name ||
  !/^[a-z0-9-]+$/.test(name) ||
  !Number.isSafeInteger(+rounds) ||
  +rounds < 1 ||
  !sizes.length ||
  sizes.some((n) => !/^([1-9]|1[0-6])$/.test(n)) ||
  new Set(sizes).size !== sizes.length
)
  throw Error('Use run-name rounds binary workers [workers ...]')
for (const key of Object.keys(process.env)) if (key.startsWith('BROWSER_')) delete process.env[key]
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const out = local('runs/' + name + '.json')
mkdirSync(local('runs'), { recursive: true })
if (existsSync(out)) throw Error('Choose a new run label')
const exe = resolve(binary)
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const data = {
  binary: sha(exe),
  harness: sha(local('compact-results.mjs')),
  fixture: sha(local('../test/fixtures/result-list.mjs')),
  cards: 200,
  rounds: +rounds,
  samples: [],
}
const operations = ['open', 'reverse', 'reprice', 'prune', 'full', 'review']
const enc = get_encoding('o200k_base')

async function trial(q, worker) {
  const results = []
  for (const command of [
    'open ' + resultPage(data.cards, worker),
    'click Reverse',
    'click Reprice',
    'click Prune',
    'full',
  ]) {
    results.push(await q.done(worker, command))
  }
  const rows = results.at(-1).changes[0].nodes
  const cards = rows.filter((row) => row.role === 'article')
  assert.equal(cards.length, data.cards / 2)
  assert.equal(cards[0].name, 'Trip ' + worker + ' 199')
  assert(rows.some((row) => row.parent === cards[0].id && row.name === '$306'))
  const target = rows.find((row) => row.parent === cards[0].id && row.role === 'button')
  const receipt = await q.done(worker, 'click ' + target.id)
  assert.match(receipt.text, new RegExp('status:Reviewed ' + worker + ' 199'))
  results.push(receipt)
  assert.deepEqual(
    results.map((r) => r.sentInputs),
    [0, 1, 1, 1, 0, 1],
  )
  return results
}
async function measure(workers) {
  const clients = []
  try {
    for (const compactResults of [false, true]) {
      clients.push(
        new Que({
          workers,
          compactResults,
          offline: true,
          changes: true,
          metrics: true,
          chromium: local('isolated-shell.sh'),
          executable: exe,
        }),
      )
    }
    for (let round = 0; round < +rounds; round++) {
      const paired = []
      for (const arm of round % 2 ? [1, 0] : [0, 1]) {
        paired[arm] = await Promise.all(
          Array.from({ length: workers }, (_, worker) => trial(clients[arm], worker)),
        )
      }
      for (let worker = 0; worker < workers; worker++) {
        for (const [i, op] of operations.entries()) {
          const [a, b] = paired.map((group) => group[worker][i])
          assert.deepEqual(a.changes, b.changes)
          assert.equal(a.text, expandResults(b.text, b.changes))
          assert(Buffer.byteLength(b.text) <= Buffer.byteLength(a.text))
          const tokens = [a, b].map((r) => enc.encode_ordinary(r.text).length)
          data.samples.push({
            workers,
            round,
            worker,
            op,
            tokens,
            us: [a.metrics.elapsedUs, b.metrics.elapsedUs],
          })
        }
      }
    }
  } finally {
    await Promise.all(clients.map((q) => q.close()))
  }
  const trials = data.samples.filter((r) => r.workers === workers)
  const total = [0, 1].map((i) => trials.reduce((s, r) => s + r.tokens[i], 0))
  console.log(workers, 'workers', trials.length, 'verified replies', total, 'tokens')
}
try {
  for (const size of sizes) await measure(+size)
  assert.equal(sha(exe), data.binary)
  writeFileSync(out, JSON.stringify(data), { flag: 'wx' })
} finally {
  enc.free()
}
