// Thin client for the chosen local driver. Locators are data only.
// Terminal calls go over stdin individually for both bindings.
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

class Target {
  constructor(send, path = []) {
    this.send = send
    this.path = path
  }
  child(...step) {
    return new Target(this.send, [...this.path, step])
  }
  locator(selector) {
    return this.child('selector', selector)
  }
  getByRole(role, options) {
    return this.child('role', role, options)
  }
  getByText(text, options) {
    return this.child('text', text, options)
  }
  getByTitle(title) {
    return this.child('title', title)
  }
  frameLocator(selector) {
    return this.child('frame', selector)
  }
  first() {
    return this.nth(0)
  }
  nth(index) {
    return this.child('nth', index)
  }
  and(other) {
    return this.child('and', other.path)
  }
  filter({ has, hasText }) {
    return has ? this.child('has', has.path) : this.child('contains', hasText)
  }
}
for (const op of [
  'click',
  'goto',
  'waitForMotion',
  'clickVisiblePoint',
  'innerText',
  'check',
  'focus',
  'fill',
  'selectOption',
  'isVisible',
  'waitFor',
  'ariaSnapshot',
]) {
  Target.prototype[op] = function (...args) {
    return this.send({ op, args, path: this.path })
  }
}

export async function actions() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const shell = resolve(root, 'benchmarks/isolated-shell.sh')
  const target = process.env.CARGO_TARGET_DIR || resolve(root, 'benchmarks/rust/target')
  const build = execFileSync(shell, ['--version'], { encoding: 'utf8' }).trim()
  const python = process.env.QUE_CORPUS_RUSTWRIGHT
  const child = spawn(
    python || resolve(target, 'release/pw-actions'),
    python ? [resolve(root, 'benchmarks/rust/skyvern.py')] : [],
    {
      env: {
        ...process.env,
        CHROMIUM_PATH: shell,
        PLAYWRIGHT_NODE_EXE: process.execPath,
        PLAYWRIGHT_CLI_JS: resolve(root, 'node_modules/playwright-core/cli.js'),
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  )
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  assert.equal((await lines.next()).value, 'ready')
  let seq = 0,
    busy = false
  const send = async (details) => {
    assert(!busy, 'await each scripted operation')
    busy = true
    try {
      const id = ++seq
      child.stdin.write(JSON.stringify({ id, ...details }) + '\n')
      const line = await lines.next()
      assert(!line.done, 'Browser adapter stopped')
      const r = JSON.parse(line.value)
      assert.equal(r.id, id)
      if (r.error) throw Error(r.error)
      return r.result
    } finally {
      busy = false
    }
  }
  const page = new Target(send)
  page.mouse = {
    move: (...args) => send({ op: 'move', args }),
    wheel: (...args) => send({ op: 'wheel', args }),
  }
  page.keyboard = { press: (...args) => send({ op: 'press', args }) }
  return {
    build,
    page,
    async close() {
      child.stdin.end()
      const [code] = await closed
      assert.equal(code, 0, 'Browser adapter exit')
    },
  }
}
