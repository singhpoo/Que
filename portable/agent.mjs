#!/usr/bin/env node
// Driver for Firefox and WebKit. Reuse the native parser, batch guards,
// compact view and embedded JS. The browser bridge runs on inherited fds only.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

if (process.argv.includes('--remote-debugging-pipe')) {
  const { serve } = await import('./bridge.mjs')
  const engine = process.env.BROWSER_PORTABLE_ENGINE
  if (!['firefox', 'webkit'].includes(engine))
    throw Error('unknown portable engine')
  const require = createRequire(import.meta.url)
  const module = process.env.PLAYWRIGHT_CORE
    ? resolve(process.env.PLAYWRIGHT_CORE)
    : require.resolve('playwright-core')
  await serve(require(module)[engine])
} else {
  const [flag, engine, ...args] = process.argv.slice(2)
  if (flag !== '--engine' || !['firefox', 'webkit'].includes(engine)) {
    console.error(
      'Usage: node portable/agent.mjs --engine firefox|webkit [--offline] [--script FILE]',
    )
    process.exit(2)
  }
  for (const key of [
    'BROWSER_PROFILE',
    'BROWSER_UPLOADS',
    'BROWSER_DOWNLOADS',
  ]) {
    if (process.env[key])
      throw Error(key + ' requires the native Chromium backend')
  }
  const binary =
    process.env.QUE_BINARY ||
    fileURLToPath(new URL('../bin/que', import.meta.url))
  const child = spawn(binary, ['--agent', ...args], {
    env: {
      ...process.env,
      CHROMIUM_PATH: fileURLToPath(import.meta.url),
      BROWSER_PORTABLE_ENGINE: engine,
    },
    stdio: 'inherit',
  })
  child.on('exit', (code) => {
    process.exitCode = code ?? 1
  })
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => child.kill(signal))
}
