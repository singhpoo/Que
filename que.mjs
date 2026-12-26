// Dependency-free Node client for Que's native JSON lines protocol.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const binary = fileURLToPath(new URL('./bin/que', import.meta.url))

export class QueError extends Error {
  constructor(message, reply, cause) {
    super(message, { cause })
    this.name = 'QueError'
    this.reply = reply
  }
}

function failure(reply, cause) {
  const target =
    reply.at?.target === undefined ? '' : ' ' + JSON.stringify(reply.at.target).slice(0, 160)
  const location = reply.at ? ' step ' + reply.at.step + ' (' + reply.at.command + target + ')' : ''
  const reason = reply.mismatch?.reason ?? reply.reason
  const message = 'Que worker ' + reply.worker + location + ' stopped on ' + reason
  return new QueError(cause ? message + ' after ' + cause.message : message, reply, cause)
}

const reviewStops = new Set([
  'new_ui',
  'held',
  'dialog',
  'dialog_handled',
  'popup',
  'navigation',
  'state_changed',
])
const filters = new Set([
  'role',
  'name',
  'iname',
  'contains',
  'label',
  'title',
  'text',
  'alt',
  'testid',
  'placeholder',
])
const states = new Map([
  ['enabled', ['disabled', 'enabled']],
  ['checked', ['unchecked', 'checked']],
  ['pressed', ['unpressed', 'pressed']],
  ['selected', ['unselected', 'selected']],
])

function quote(value) {
  if (typeof value !== 'string') throw new TypeError('Expected a string')
  return JSON.stringify(value)
}

function reference(value) {
  if (typeof value === 'string' && value) return quote(value)
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  throw new TypeError('Expected a control name or positive reference')
}

function noteKeys(keys) {
  if (keys.length > 32 || new Set(keys).size !== keys.length || keys.some(k =>
    typeof k !== 'string' || !k || k.trim() !== k || k === '*' || Buffer.byteLength(k) > 64 ||
    /[\p{Cc}\p{Cs}]/u.test(k)))
    throw new TypeError('Expected distinct note keys of 1–64 bytes')
  return keys.map(quote)
}

function resultQuery(spec, fresh) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec))
    throw new TypeError('Expected a result condition')
  const { role, name, within, timeoutMs = 2000, ...extra } = spec
  if (Object.keys(extra).length || typeof role !== 'string' || !role.trim() ||
      (!fresh && within !== undefined) || (!fresh && name === undefined) ||
      (name !== undefined && (typeof name !== 'string' || !name.trim())))
    throw new TypeError('Invalid result condition')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 10000)
    throw new RangeError('Expected 0–10000 ms')
  const terms = ['find']
  if (within !== undefined) {
    if (!Number.isSafeInteger(within) || within < 1) throw new RangeError('Invalid parent reference')
    terms.push('within', String(within))
  }
  terms.push('role', quote(role))
  if (name !== undefined) terms.push('name', quote(name))
  if (fresh) terms.push('fresh')
  else terms.push('enabled', 'true', 'details', 'wait')
  return terms.join(' ') + ' ' + timeoutMs
}

function expected({ role, name, ...flags }) {
  const words = ['expect-ui', quote(role), quote(name)]
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value !== 'boolean' || !states.has(key))
      throw new TypeError('Invalid expected state ' + key)
    words.push(states.get(key)[Number(value)])
  }
  return words.join(' ')
}

/** A driver error rejects the request. A pause is a normal decision unless done() was used. */
export class Que {
  #child
  #exit
  #closed = false
  #workers
  #strict
  #next = 0
  #pending = new Map()
  #held = new Map()
  #receipts = new Map()
  #firstError
  #fatal

  constructor({
    workers = 1,
    executable = binary,
    chromium = process.env.CHROMIUM_PATH,
    offline = false,
    strict = false,
    changes = false,
    compactTables = false,
    compactResults = false,
    choices,
    feedback = true,
    pauseWindowMs = 0,
    metrics = false,
    stderr = 'ignore',
  } = {}) {
    if (!Number.isInteger(workers) || workers < 1 || workers > 16)
      throw new RangeError('Expected 1–16 workers')
    if (!chromium) throw new TypeError('Set CHROMIUM_PATH or pass chromium')
    if (typeof compactTables !== 'boolean') throw new TypeError('Expected compactTables to be a boolean')
    if (typeof compactResults !== 'boolean') throw new TypeError('Expected compactResults to be a boolean')
    if (typeof feedback !== 'boolean') throw new TypeError('Expected feedback to be a boolean')
    if (choices !== undefined && typeof choices !== 'boolean' && (!Array.isArray(choices) || !choices.length ||
        choices.length > 6 || Array.from(choices).some(name =>
          typeof name !== 'string' || !name.trim() || name.includes('\0') || name.length > 1200)))
      throw new TypeError('Expected choices to be a boolean or 1–6 dropdown names')
    if (!Number.isInteger(pauseWindowMs) || pauseWindowMs < 0 || pauseWindowMs > 250)
      throw new RangeError('Expected pauseWindowMs between 0 and 250')
    if (![false, true, 'tokens'].includes(metrics)) throw new TypeError('Invalid metrics option')
    if (!['ignore', 'inherit'].includes(stderr))
      throw new TypeError('Use ignore or inherit for stderr')
    this.#workers = workers
    this.#strict = strict
    const args = ['--agent', '--workers', String(workers)]
    if (offline) args.push('--offline')
    if (strict) args.push('--strict')
    if (changes) args.push('--changes')
    if (compactTables) args.push('--compact-tables')
    if (compactResults) args.push('--compact-results')
    if (choices === true) args.push('--choices')
    if (choices === false) args.push('--no-choices')
    if (!feedback) args.push('--no-feedback')
    if (Array.isArray(choices)) for (const name of choices) args.push('--choices-for', name)
    if (pauseWindowMs) args.push('--pause-window', String(pauseWindowMs))
    if (metrics) args.push(metrics === 'tokens' ? '--tokens' : '--metrics')
    const child = (this.#child = spawn(executable, args, {
      env: { ...process.env, CHROMIUM_PATH: chromium },
      stdio: ['pipe', 'pipe', stderr],
    }))
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      try {
        this.#receive(JSON.parse(line))
      } catch (cause) {
        this.#abort(new QueError('Invalid Que response', undefined, cause))
      }
    })
    const hint =
      metrics === 'tokens' ? ' Token metrics require a Que build with --features tokens.' : ''
    const abort = (cause) =>
      this.#abort(
        new QueError(
          cause.code === 'ENOENT' || cause.code === 'EACCES'
            ? 'Cannot start the Que executable (' + cause.code + '). Check the executable option.'
            : 'Lost Que transport, check the outcome before retrying.' + hint,
          undefined,
          cause,
        ),
      )
    lines.on('error', abort)
    child.on('error', abort)
    child.stdin.on('error', abort)
    this.#exit = new Promise((resolve) =>
      child.once('close', (code, signal) => {
        if (this.#pending.size || !this.#closed) {
          this.#abort(
            new QueError(
              'Que exited before replying (' +
                (signal || code) +
                ').' +
                hint +
                ' Use stderr: "inherit" for local driver diagnostics. Check delivery before retrying.',
            ),
          )
        }
        resolve(code)
      }),
    )
  }

  #abort(error) {
    this.#fatal ??= error
    for (const request of this.#pending.values()) request.reject(this.#fatal)
    this.#pending.clear()
    if (this.#child.exitCode === null && !this.#child.killed) this.#child.kill()
  }

  #receive(reply) {
    const request = this.#pending.get(reply.worker)
    if (!request || request.id !== reply.id || !['DONE', 'PAUSE', 'ERROR'].includes(reply.status)) {
      throw new Error('Unexpected request ID, worker or status')
    }
    reply.queries = reply.text?.includes('QUERY ')
      ? reply.text
          .split('\n')
          .filter((line) => line.startsWith('QUERY '))
          .map((line) => JSON.parse(line.slice(6)))
      : []
    reply.query = reply.queries.at(-1)
    if (reply.reason === 'occluded') {
      const line = reply.text?.split('\n').find((s) => s.startsWith('BLOCKER '))
      if (line) reply.blocker = JSON.parse(line.slice(8))
    }
    this.#pending.delete(reply.worker)
    if (reply.status === 'DONE' && reply.receiptCandidate && reply.sentInputs === 1 &&
        !reply.remaining && reply.query?.count === 1) {
      this.#receipts.set(reply.worker, {
        ...reply.receiptCandidate,
        packet: reply,
        name: reply.query.hits[0].name,
      })
    }
    if (reply.status === 'ERROR') {
      const error = failure(reply, this.#held.get(reply.worker))
      this.#firstError ??= error
      request.reject(error)
      return
    }
    if (reply.status === 'DONE') this.#held.delete(reply.worker)
    else if (reply.reason !== 'held' || !this.#held.has(reply.worker)) {
      const error = failure(reply)
      if (this.#strict && (reply.mismatch || !reviewStops.has(reply.reason)))
        this.#firstError ??= error
      this.#held.set(reply.worker, error)
    }
    request.resolve(reply)
  }

  async run(worker, batch) {
    if (this.#fatal) throw this.#fatal
    if (this.#closed) throw new QueError('Que is closed')
    if (!Number.isInteger(worker) || worker < 0 || worker >= this.#workers)
      throw new RangeError('Invalid worker')
    if (typeof batch !== 'string' || !batch.trim() || Buffer.byteLength(batch) > 65536) {
      throw new TypeError('Expected a nonempty batch up to 64 KiB')
    }
    if (this.#pending.has(worker))
      throw new QueError('Worker busy, await its reply before issuing another batch')
    const id = ++this.#next
    this.#receipts.delete(worker)
    return new Promise((resolve, reject) => {
      this.#pending.set(worker, { id, resolve, reject })
      this.#child.stdin.write(JSON.stringify({ worker, id, batch }) + '\n')
    })
  }

  async done(worker, batch) {
    const reply = await this.run(worker, batch)
    if (reply.status !== 'DONE') throw this.#held.get(worker) ?? failure(reply)
    return reply
  }

  /** Verify a known public status with a second read. Does not send inputs or finish a task. */
  async verifyReceipt(action, expected) {
    if (typeof expected !== 'string' || !expected.trim()) throw new TypeError('Expected public status')
    const proof = this.#receipts.get(action?.worker)
    if (!proof || proof.packet !== action || proof.name !== expected) return { verified: false }
    const check = await this.run(action.worker, 'full')
    const snapshot = check.changes?.find(c => c.scope === 'selected' && c.nodes)
    const outcomes = snapshot?.nodes.filter(n =>
      ['status', 'dialog', 'alert', 'alertdialog'].includes(n.role))
    const verified = check.status === 'DONE' && !check.remaining && !check.sentInputs &&
      snapshot?.document === proof.document && snapshot.revision === proof.revision &&
      !snapshot.viewport && !snapshot.outline && !snapshot.brief &&
      outcomes.length === 1 && outcomes[0].id === proof.id && outcomes[0].role === 'status' &&
      outcomes[0].name === expected && !outcomes[0].text && !outcomes[0].masked
    return { verified, check }
  }

  async open(worker, url, { waitUntil = 'load', ready, ...extra } = {}) {
    if (Object.keys(extra).length || !['dom', 'load'].includes(waitUntil) ||
        (waitUntil === 'dom' && ready === undefined))
      throw new TypeError('Use load or dom with a ready condition')
    const cmd = 'open ' + quote(url) + (waitUntil === 'dom' ? ' dom' : '')
    return this.run(worker, ready === undefined ? cmd : cmd + ';' + resultQuery(ready, false))
  }

  async click(worker, target, options = {}) {
    const { allowRemounts = false, expect = [], wait, fresh, ...extra } = options
    if (Object.keys(extra).length || typeof allowRemounts !== 'boolean' || !Array.isArray(expect))
      throw new TypeError('Invalid click options')
    if (allowRemounts && typeof target !== 'number')
      throw new TypeError('allowRemounts needs a numeric reference')
    const command = 'click ' + reference(target) + (allowRemounts ? ' allow-remounts' : '')
    if (fresh !== undefined) {
      if (expect.length || wait !== undefined) throw new TypeError('Choose fresh or expect')
      return this.run(worker, command + ';' + resultQuery(fresh, true))
    }
    if (
      wait !== undefined &&
      (!expect.length || !Number.isInteger(wait) || wait < 0 || wait > 10000)
    )
      throw new RangeError('Wait needs expected controls and 0–10000 ms')
    return this.run(
      worker,
      [command, ...expect.map(expected)].join(';') + (wait === undefined ? '' : ' wait ' + wait),
    )
  }

  async replan(worker, batch) {
    if (typeof batch !== 'string' || !batch.trim())
      throw new TypeError('Expected a replacement batch')
    return this.run(worker, 'replan;' + batch)
  }

  async fill(worker, target, value) {
    return this.run(worker, 'fill ' + reference(target) + ' ' + quote(value))
  }

  /** Save one group of observed public facts on this worker. No input is sent. */
  async remember(worker, key, ...refs) {
    if (!refs.length || refs.length > 8 || new Set(refs).size !== refs.length ||
        refs.some(n => !Number.isSafeInteger(n) || n <= 0))
      throw new TypeError('Expected 1–8 distinct numeric references')
    return this.run(worker, ['remember', ...noteKeys([key]), ...refs].join(' '))
  }

  async notes(worker) {
    return this.run(worker, 'notes')
  }

  async recall(worker, ...keys) {
    return this.run(worker, ['recall', ...noteKeys(keys)].join(' '))
  }

  async forget(worker, ...keys) {
    if (!keys.length) throw new TypeError('Specify note keys or call forgetAll')
    return this.run(worker, ['forget', ...noteKeys(keys)].join(' '))
  }

  async forgetAll(worker) {
    return this.run(worker, 'forget *')
  }

  /** Inspect a page of native single-select choices without opening the menu. */
  async options(worker, target, { contains, from = 0, ...extra } = {}) {
    if (Object.keys(extra).length) throw new TypeError('Unknown options filter')
    if (!Number.isInteger(from) || from < 0 || from > 0xffffffff)
      throw new RangeError('Invalid option offset')
    const terms = ['options', reference(target)]
    if (contains !== undefined) terms.push('contains', quote(contains))
    if (from) terms.push('from', String(from))
    return this.run(worker, terms.join(' '))
  }

  async select(worker, target, label) {
    return this.run(worker, 'select ' + reference(target) + ' ' + quote(label))
  }

  async viewport(worker) {
    return this.run(worker, 'viewport')
  }

  async resize(worker, width, height) {
    if (![width, height].every((n) => Number.isInteger(n) && n >= 1 && n <= 4096))
      throw new RangeError('Viewport dimensions must be integers in 1..4096')
    return this.run(worker, `resize ${width} ${height}`)
  }

  async set(worker, target, value) {
    if (typeof value !== 'string' && !Number.isFinite(value))
      throw new TypeError('Expected a value')
    return this.run(worker, 'set ' + reference(target) + ' ' + quote(String(value)))
  }

  async key(worker, key, command = 'press') {
    if (!['press', 'keydown', 'keyup'].includes(command)) throw new TypeError('Invalid key command')
    return this.run(worker, command + ' ' + quote(key))
  }

  /** Return the query together with its delivery status, including on PAUSE. */
  async find(worker, { within, nth, enabled, details = false, wait, gone, ...criteria } = {}) {
    const terms = ['find']
    for (const [key, value] of Object.entries(criteria)) {
      if (!filters.has(key)) throw new TypeError('Unknown filter ' + key)
      if (value === undefined) continue
      terms.push(key, quote(value))
    }
    if (within !== undefined) {
      if (!Number.isSafeInteger(within) || within < 1)
        throw new RangeError('Invalid parent reference')
      terms.push('within', String(within))
    }
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new TypeError('Expected boolean enabled')
      terms.push('enabled', String(enabled))
    }
    if (terms.length === 1) throw new TypeError('find needs a filter')
    if (nth !== undefined) {
      if (!Number.isSafeInteger(nth) || nth < 0 || gone !== undefined)
        throw new RangeError('Invalid nth filter')
      terms.push('nth', String(nth))
    }
    if (typeof details !== 'boolean') throw new TypeError('Expected boolean details')
    if (details) terms.push('details')
    if (wait !== undefined && gone !== undefined) throw new TypeError('Choose wait or gone')
    if (wait !== undefined || gone !== undefined) {
      const ms = wait !== undefined ? wait : gone
      if (!Number.isInteger(ms) || ms < 0 || ms > 10000) throw new RangeError('Expected 0–10000 ms')
      terms.push(wait !== undefined ? 'wait' : 'gone', String(ms))
    }
    return this.run(worker, terms.join(' '))
  }

  async close() {
    if (!this.#closed) {
      this.#closed = true
      this.#child.stdin.end()
    }
    const code = await this.#exit
    if (this.#fatal) throw this.#fatal
    if (code !== 0) {
      throw (
        this.#firstError ??
        this.#held.values().next().value ??
        new QueError('Que exited with errors or a failed strict check')
      )
    }
  }
}

/** Preserve the original exception when cleanup also fails. */
export async function withQue(options, use) {
  const browser = new Que(options)
  let value
  try {
    value = await use(browser)
  } catch (error) {
    await browser.close().catch(() => {})
    throw error
  }
  await browser.close()
  return value
}
