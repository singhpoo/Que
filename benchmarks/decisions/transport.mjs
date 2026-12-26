// Local host benchmark. Both paths use the same driver, token accounting,
// atomic report and independent grade. The one-shot client includes startup.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, readFile, copyFile, symlink, writeFile, rm } from 'node:fs/promises'
const exec = promisify(execFile)
const [out, count = '6'] = process.argv.slice(2)
const rounds = Number(count),
  n = 20
assert(out && Number.isInteger(rounds) && rounds > 0)
const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'que-host-'))
const base = join(dir, 'benchmarks/decisions')
await mkdir(base, { recursive: true })
for (const name of [
  'que.mjs',
  'view.mjs',
  'benchmarks/isolated-shell.sh',
  ...['driver', 'ask', 'run', 'tasks', 'grade'].map((s) => 'benchmarks/decisions/' + s + '.mjs'),
]) {
  await copyFile(join(root, name), join(dir, name))
}
await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
const fixture =
  'data:text/html,' +
  encodeURIComponent(
    '<button onclick="msg.textContent=\'Count \'+(++i)">Next</button><output id=msg>Zero</output><script>let i=0</script>',
  )
await writeFile(
  join(base, 'count.mjs'),
  "import {play} from './driver.mjs'\nawait play({session:process.argv[2],engine:'que',task:'count',goal:'Count',url:" +
    JSON.stringify(fixture) +
    ",judge:view=>view.includes('status:Count " +
    n +
    "')})\n",
)
const data = { rounds, n, runs: [], fixtures: [], rejections: [] }

async function client(mode, session, task, run) {
  const stdio = mode === 'stdio'
  const env = {
    ...process.env,
    QUE_BINARY: process.env.QUE_BINARY || join(root, 'bin/que'),
    QUE_ACTION_RESULTS: '1',
    QUE_DECISION_STDIO: stdio ? '1' : '0',
    QUE_PAUSE_WINDOW_MS: '100',
    QUE_RECAP_ON_CLOSE: '1',
  }
  const child = spawn(
    process.execPath,
    [join(base, task === 'count' ? 'count.mjs' : 'run.mjs'), session, 'que', task],
    { env, stdio: [stdio ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const done = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let seq = 0
  const ask = async (command, override) => {
    const id = override ?? ++seq
    if (!stdio)
      return (
        await exec(process.execPath, [join(base, 'ask.mjs'), session, command], {
          env,
          timeout: 30000,
        })
      ).stdout
    child.stdin.write(JSON.stringify({ id, command }) + '\n')
    const line = await lines.next()
    if (line.done) {
      assert(override !== undefined, stderr)
      return null
    }
    const result = JSON.parse(line.value)
    assert.equal(result.id, id)
    assert.equal(result.terminal, command === 'finish')
    return result.text
  }
  const timer = setTimeout(() => child.kill(), 40000)
  try {
    assert.equal((await lines.next()).value, 'Ready ' + session, stderr)
    const times = await run(ask)
    child.stdin?.end()
    const code = (await done)[0]
    const report = JSON.parse(
      await readFile(join(dir, 'benchmarks/runs/decisions-' + session + '/report.json'), 'utf8'),
    )
    assert.equal(report.transport, mode)
    assert(report.actionResults)
    if (times === null) {
      assert.notEqual(code, 0)
      assert.match(stderr, /Invalid decision envelope/)
      assert(!report.passed)
      assert.equal(report.turns.length, 2)
      assert.equal(report.turns.at(-1).sentInputs, 1)
      return
    }
    assert.equal(code, 0, stderr)
    assert(report.passed && !report.budgetExceeded && !report.buildChanged)
    assert(report.turns.every((t) => !t.failure))
    assert.equal(report.turns.at(-1).request, 'finish')
    data.que ||= report.queSha256
    data.driver ||= report.driverSha256
    assert.equal(data.que, report.queSha256)
    assert.equal(data.driver, report.driverSha256)
    return { times, report }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) child.kill()
  }
}

const trials = {
  async dispatch(ask) {
    const open = await ask('start')
    assert.match(
      open,
      /cell:CT-429[\s\S]*?cell:Sable[\s\S]*?cell:East[\s\S]*?cell:Standard[\s\S]*?37@\d+ button:Manage/,
    )
    const form = await ask('click 37')
    assert.match(
      form,
      /81 panel:Reschedule[\s\S]*?heading:CT-429[\s\S]*?83@81 textbox:Desk reference[\s\S]*?84@81 checkbox \[x\]:Send SMS[\s\S]*?85@81 button:Check times/,
    )
    const result = await ask('fill 83 Q7M;click 84;click 85;find within 81 role radio fresh 800')
    assert.match(
      result,
      /91@\d+ radio \[ \]:15:10 · locker · free[\s\S]*?93@\d+ button:Review change/,
    )
    assert.match(result, /QUERY /)
    assert.match(result, /inputs sent 3/)
    const dialog = await ask('click 91;click 93')
    assert.match(
      dialog,
      /CT-429 — Q7M — 15:10 · locker · free — SMS off[\s\S]*?97@\d+ button:Confirm/,
    )
    assert.match(await ask('click 97'), /Receipt CT-429 • 15:10 • Q7M • SMS off/)
    await ask('finish')
  },
  async fares(ask) {
    assert.match(await ask('start'), /cell:Hill[\s\S]*?cell:\$52[\s\S]*?34@\d+ button:Select/)
    const form = await ask('click 34')
    assert.match(
      form,
      /heading:Hill — \$52[\s\S]*?54@\d+ textbox:Traveler[\s\S]*?55@\d+ button:Review/,
    )
    const alternatives = await ask('fill 54 Sam Vale;click 55')
    assert.match(
      alternatives,
      /60@\d+ button:See other routes[\s\S]*?Updated alternatives[\s\S]*?50 button "Select" \["East","15:51","0","Yes","\$59"\]/,
    )
    assert.match(
      await ask('click 60;click 50'),
      /heading:East — \$59[\s\S]*?Sam Vale[\s\S]*?55@\d+ button:Review/,
    )
    const summary = await ask('click 55')
    assert(
      summary.includes('East — $59') &&
        summary.includes('Sam Vale') &&
        /64@\d+ button:Buy ticket/.test(summary),
      summary,
    )
    assert.match(await ask('click 64'), /Booking E59 • Sam Vale • East • \$59/)
    await ask('finish')
  },
  async alerts(ask) {
    assert.match(await ask('start'), /6@\d+ button:North staging/)
    assert.match(
      await ask('click 6'),
      /heading:North staging[\s\S]*?78@\d+ switch \[ \]:Pager[\s\S]*?79@\d+ switch \[x\]:Daily digest[\s\S]*?80@\d+ textbox:Escalation code[\s\S]*?81@\d+ button:Apply rule/,
    )
    assert.match(
      await ask('click 78;click 79;fill 80 SR-08'),
      /switch \[x\].*Pager[\s\S]*?switch \[ \].*Daily digest[\s\S]*?SR-08/,
    )
    assert.match(await ask('click 81'), /Rule saved • North staging • SR-08/)
    await ask('finish')
  },
}
// Scripted references above are conditional on their visible labels. Never
// look up a locator or use the grading code to decide what to click.
for (const [task, run] of Object.entries(trials)) {
  for (const mode of ['stdio', 'mailbox']) {
    const { report: r } = await client(mode, task + mode, task, run)
    const inputs = r.turns.reduce((s, t) => s + (t.sentInputs || 0), 0)
    assert.equal(inputs, task === 'alerts' ? 5 : 7)
    assert.equal(r.turns.length - 2, { dispatch: 4, fares: 5, alerts: 3 }[task])
    assert(!r.turns.some((t) => t.ack || t.remaining))
    data.fixtures.push({ task, mode, decisions: r.turns.length - 2, inputs, passed: r.passed })
    console.log(task, mode, 'verified')
  }
}
for (const id of [2, 4]) {
  await client('stdio', 'invalid' + id, 'count', async (ask) => {
    assert.match(await ask('start'), /1 button:Next/)
    assert.match(await ask('click 1'), /status:Count 1/)
    assert.equal(await ask('click 1', id), null)
    return null
  })
  data.rejections.push({ id, expected: 3, rejected: true })
}
for (let round = 1; round <= rounds; round++) {
  let previous
  for (const mode of round % 2 ? ['mailbox', 'stdio'] : ['stdio', 'mailbox']) {
    const { times, report: r } = await client(mode, mode + round, 'count', async (ask) => {
      assert.match(await ask('start'), /1 button:Next/)
      const times = []
      for (let i = 1; i <= n; i++) {
        const start = performance.now()
        const body = await ask('click 1')
        times.push(+(performance.now() - start).toFixed(3))
        assert.equal(
          body
            .split('\n')
            .find((l) => l.includes(' status:'))
            ?.split('status:')[1],
          'Count ' + i,
        )
      }
      await ask('finish')
      return times
    })
    const normalized = r.turns.map(({ ms, atMs, ...t }) => t)
    if (previous) assert.deepEqual(normalized, previous)
    previous = normalized
    data.runs.push({
      mode,
      round,
      passed: r.passed,
      times,
      adapter: r.turns.slice(1, -1).map((t) => t.ms),
    })
  }
  console.log('Verified round', round)
}
await writeFile(out, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
await rm(dir, { recursive: true, force: true })
