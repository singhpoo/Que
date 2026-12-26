// Same action grammar for both native browser interfaces. No application
// selectors, action planning, hidden input retries or model calls here.
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'
import { get_encoding } from 'tiktoken'
import { Que } from '../../que.mjs'
import { QueView } from '../../view.mjs'

const shell = fileURLToPath(new URL('../isolated-shell.sh', import.meta.url))
const binary = process.env.QUE_BINARY || fileURLToPath(new URL('../../bin/que', import.meta.url))
const sha256 = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
const limit = 24
const pauseWindowMs = Number(process.env.QUE_PAUSE_WINDOW_MS || 0)
const recapOnClose = process.env.QUE_RECAP_ON_CLOSE === '1'
const actionResults = process.env.QUE_ACTION_RESULTS === '1'
const useStdio = process.env.QUE_DECISION_STDIO === '1'
const encoding = get_encoding('o200k_base')
const tokens = (s) => encoding.encode_ordinary(s).length

export function parse(text, allowResults = false) {
  const steps = text.split(';').map((s) => s.trim())
  if (steps.length > 6) throw Error('At most six steps per decision')
  return steps.map((s, index) => {
    if (s === 'replan' && index === 0 && steps.length > 1) return [s]
    if (['start', 'finish', 'cancel', 'resume', 'full', 'reload'].includes(s) && steps.length === 1)
      return [s]
    const click = /^click ((?:f\d+)?e?\d+)$/.exec(s)
    if (click) return ['click', click[1]]
    const fresh = /^find within e?([1-9]\d*) role ([a-z]{1,24}) fresh (\d{1,4})$/.exec(s)
    if (allowResults && fresh && +fresh[3] <= 1500 && Number.isSafeInteger(+fresh[1]) &&
        /^click e?[1-9]\d*$/.test(steps[index-1] ?? ''))
      return ['find', 'within '+fresh[1]+' role '+fresh[2]+' fresh '+fresh[3]]
    const field = /^(fill|set) ((?:f\d+)?e?\d+) (.{1,80})$/.exec(s)
    if (field) return field.slice(1)
    const key = /^press (Enter|Tab|Escape|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.exec(s)
    if (key) return ['press', key[1]]
    const wait = /^wait (\d{1,4})$/.exec(s)
    if (wait && +wait[1] <= 1500) return ['wait', wait[1]]
    throw Error('Unknown command. Use the listed syntax and a current reference.')
  })
}

async function native(url, offline) {
  const view = recapOnClose || actionResults ? new QueView() : undefined
  const browser = new Que({
    chromium: shell,
    offline,
    pauseWindowMs,
    changes: Boolean(view),
    metrics: true,
    executable: binary,
  })
  let held = false,
    reviewed = false
  const control = async (cmd) => {
    const r = await browser.run(0, cmd)
    view?.apply(r)
    held = r.status === 'PAUSE'
    return r
  }
  return {
    async step(steps) {
      const op = steps[0][0]
      let acknowledgements = 0
      // Only empty tails on an already delivered action are acknowledged.
      // The operator has seen that observation and chosen the next command.
      if (reviewed && !['resume', 'cancel', 'replan', 'full'].includes(op)) {
        if (actionResults && ['click', 'fill', 'set', 'press', 'wait'].includes(op)) {
          steps = [['replan'], ...steps]
        } else {
          await control('cancel')
          acknowledgements++
        }
        reviewed = false
      }
      const cmd = steps
        .map(([kind, arg, value]) => {
          if (kind === 'start') return 'open ' + JSON.stringify(url)
          if (kind === 'click' || kind === 'fill' || kind === 'set')
            return (
              kind +
              ' ' +
              arg.replace(/^e/, '') +
              (value === undefined ? '' : ' ' + JSON.stringify(value))
            )
          return [kind, arg].filter(Boolean).join(' ')
        })
        .join(';')
      const r = await control(cmd)
      if (r.reason !== 'held')
        reviewed = held && r.reason === 'new_ui' && !r.remaining &&
          (r.dispatched === true || (actionResults && r.sentInputs > 0))
      const marker = !held
        ? 'DONE'
        : reviewed
          ? 'NEW UI, sent, no pending input'
          : 'PAUSE ' + r.reason + ' sent=' + r.dispatched + ' remaining=' + r.remaining
      const alternatives = actionResults && r.reason === 'new_ui' ? view.alternatives() : ''
      const recap =
        recapOnClose && !held && view?.closedLayer && r.changes.every((c) => c.remove && !c.upsert && !c.nodes)
          ? view.recap()
          : ''
      const delivery = actionResults && held
        ? ' (step ' + r.at.step + ' ' + r.at.command + ', inputs sent ' + r.sentInputs + ')' : ''
      return {
        text: [r.text, alternatives && 'Updated alternatives\n' + alternatives,
          recap && 'Remaining actions\n' + recap, marker + delivery].filter(Boolean).join('\n'),
        recap: Boolean(recap),
        alternatives: Boolean(alternatives),
        sentInputs: r.sentInputs,
        ack: acknowledgements,
        inputs: r.inputs,
        stop: r.reason || null,
        failure: held && !['new_ui', 'held', 'state_changed', 'navigation'].includes(r.reason),
        dispatched: r.dispatched,
        remaining: r.remaining,
        bytes: r.metrics.observationBytes,
      }
    },
    async grade() {
      return (await control('full')).text
    },
    async close() {
      try {
        if (held) await control('cancel')
      } finally {
        await browser.close()
      }
    },
  }
}

async function standard(url, offline) {
  const browser = await chromium.launch({
    executablePath: shell,
    args: ['--enable-unsafe-swiftshader'],
  })
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, offline })
  const page = await context.newPage()
  page.setDefaultTimeout(2000)
  const snapshot = () => page.ariaSnapshot({ mode: 'ai' })
  return {
    async step(steps) {
      let inputs = 0,
        stop = null
      for (const [kind, arg, value] of steps) {
        try {
          if (kind === 'start') await page.goto(url, { waitUntil: 'load', timeout: 15000 })
          else if (kind === 'reload') await page.reload({ waitUntil: 'load', timeout: 15000 })
          else if (kind === 'wait') await delay(Number(arg))
          else if (kind === 'press') {
            inputs++
            await page.keyboard.press(arg)
          } else if (['click', 'fill', 'set'].includes(kind)) {
            inputs++
            const target = page.getByRef(/^\d+$/.test(arg) ? 'e' + arg : arg)
            if (kind === 'click') await target.click()
            else await target.fill(value)
          } else if (kind !== 'full') throw Error('No pending batch in this session')
        } catch (error) {
          stop = error.message.split('\n')[0].slice(0, 160)
          break
        }
      }
      const body = await snapshot()
      return {
        text: [body, stop ? 'STOP ' + stop : 'DONE'].filter(Boolean).join('\n'),
        inputs,
        stop,
        failure: Boolean(stop),
        bytes: Buffer.byteLength(body),
      }
    },
    grade: snapshot,
    close: () => browser.close(),
  }
}

export async function play({ session, engine, task, goal, url, judge, offline = true }) {
  if (!/^[a-z0-9-]{1,32}$/.test(session || '') || !['que', 'playwright'].includes(engine))
    throw Error('Use a new alphanumeric session id and que or playwright')
  const dir = new URL('../runs/decisions-' + session + '/', import.meta.url)
  await mkdir(new URL('../runs/', import.meta.url), { recursive: true })
  await mkdir(dir)
  const report = {
    engine,
    queSha256: engine === 'que' ? await sha256(binary) : undefined,
    driverSha256: await sha256(new URL(import.meta.url)),
    chromium: execFileSync(shell, ['--version'], { encoding: 'utf8' }).trim(),
    node: process.version,
    pauseWindowMs: engine === 'que' ? pauseWindowMs : 0,
    recapOnClose: engine === 'que' && recapOnClose,
    actionResults: engine === 'que' && actionResults,
    transport: useStdio ? 'stdio' : 'mailbox',
    task,
    goal,
    session,
    encoding: 'o200k_base',
    turns: [],
    passed: false,
    playwright: (await import('playwright/package.json', { with: { type: 'json' } })).default
      .version,
  }
  const driver = await (engine === 'que' ? native : standard)(url, offline)
  const save = async () => {
    const path = new URL('report.json.tmp', dir)
    await writeFile(path, JSON.stringify(report, null, 2) + '\n')
    await rename(path, new URL('report.json', dir))
  }
  const stream = useStdio ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : null
  const requests = stream?.[Symbol.asyncIterator]()
  let start = 0,
    last = performance.now()
  const seen = new Set()
  const now = () => Math.round(performance.now())
  try {
    await save()
    console.log('Ready ' + session)
    while (performance.now() - last < 600000) {
      let name, request
      if (requests) {
        // One in-order id per command. A duplicated or malformed envelope
        // stops the session before dispatch, never replays a possible write.
        const timer = setTimeout(() => stream.close(), 600000)
        const item = await requests.next().finally(() => clearTimeout(timer))
        if (item.done) throw Error('Session closed before finish')
        const packet = JSON.parse(item.value)
        if (packet?.id !== report.turns.length + 1 || typeof packet.command !== 'string' ||
            packet.command.length > 512) throw Error('Invalid decision envelope')
        name = packet.id
        request = packet.command.trim()
      } else {
        name = (await readdir(dir)).find((f) => f.endsWith('.in') && !seen.has(f))
        if (!name) {
          await delay(15)
          continue
        }
        seen.add(name)
        request = (await readFile(new URL(name, dir), 'utf8')).trim()
      }
      const t = now()
      if (!start) start = t
      let result,
        finished = false
      try {
        const steps = parse(request, engine === 'que' && actionResults)
        if (!report.turns.length !== (request === 'start'))
          throw Error('Use start once as the first command')
        if (request === 'finish' || report.turns.length > limit) {
          report.finalView = await driver.grade()
          report.passed = Boolean(await judge(report.finalView, report.turns))
          report.budgetExceeded = request !== 'finish'
          if (report.budgetExceeded) report.passed = false
          result = { text: 'Session ended. Return your brief conclusion.', terminal: true }
          finished = true
        } else result = await driver.step(steps)
      } catch (error) {
        result = { failure: true, text: 'Error: ' + error.message.split('\n')[0].slice(0, 240) }
      }
      const ms = now() - t
      report.turns.push({
        request,
        ...result,
        ms,
        atMs: t - start,
        requestTokens: tokens(request),
        observationTokens: finished ? 0 : tokens(result.text),
      })
      report.elapsedMs = t - start + ms
      if (finished) {
        // Detect a rebuild during a trial without charging the measurement
        // for local filesystem or hashing work. Never silently rescore it.
        report.buildChanged =
          report.driverSha256 !== (await sha256(new URL(import.meta.url))) ||
          (engine === 'que' && report.queSha256 !== (await sha256(binary)))
        if (report.buildChanged) report.passed = false
      }
      await save()
      if (requests) {
        console.log(JSON.stringify({ id: name, text: result.text, terminal: finished }))
      } else {
        const output = name.slice(0, -3) + '.out'
        await writeFile(new URL(output + '.tmp', dir), result.text)
        await rename(new URL(output + '.tmp', dir), new URL(output, dir))
      }
      if (finished) {
        if (!requests) console.log(session, report.passed ? 'PASS' : 'FAIL', report.turns.length - 2, 'decisions')
        return
      }
      last = now()
    }
    throw Error('Session expired')
  } finally {
    stream?.close()
    await driver.close()
  }
}
