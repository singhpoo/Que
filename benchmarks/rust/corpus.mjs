// Replay a local checkout of the historical Que benchmark fixtures. Reuse
// the same seeded solvers, grading and trial order. Work in a scratch copy
// so neither the old runner nor its saved scores need to be modified.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, join, dirname } from 'node:path'

const [fixtures, output, ...flags] = process.argv.slice(2)
assert(
  fixtures && output,
  'Use corpus.mjs /path/to/benchmarks new-directory [--rustwright] [--guarded] [--smoke]',
)
const smoke = flags.includes('--smoke')
const motion = flags.includes('--motion')
const guarded = flags.includes('--guarded')
const explicitCenter = flags.includes('--explicit-center')
const python = flags.includes('--rustwright') ? process.env.RUSTWRIGHT_PYTHON || 'python3' : null
assert(!guarded || python, 'The guarded comparison uses the Rustwright adapter')
assert(!explicitCenter || guarded, 'Explicit center requires --guarded')
assert(!(guarded && motion))
const selected = flags.filter(
  (a) => !['--motion', '--guarded', '--explicit-center', '--smoke', '--rustwright'].includes(a),
)
const names = ['mini', 'stress', 'holdout', 'webgames', 'iframe', 'iframe-stress']
assert(selected.every((s) => names.includes(s)))
assert(!motion || (selected.length > 0 && selected.every((s) => ['stress', 'holdout'].includes(s))))
const base = resolve(fixtures),
  out = resolve(output)
const project = fileURLToPath(new URL('../../', import.meta.url))
const shell = join(project, 'benchmarks/isolated-shell.sh')
const target = resolve(process.env.CARGO_TARGET_DIR || join(project, 'benchmarks/rust/target'))
const binary = resolve(process.env.QUE_BINARY || join(project, 'bin/que'))
const cli = join(project, 'node_modules/playwright-core')
const identify = () =>
  JSON.parse(
    execFileSync(python, [join(project, 'benchmarks/rust/skyvern.py'), '--identify'], {
      encoding: 'utf8',
    }),
  )
const engine = python ? identify() : null
const version = engine
  ? 'rustwright ' + engine.version
  : JSON.parse(await readFile(join(cli, 'package.json'))).version
const log = {
  smoke,
  motion,
  guarded,
  explicitCenter,
  version,
  rustBinding: engine ? version : '0.20.1',
  ...(engine && { engine }),
  node: process.version,
  original: {},
  adapted: {},
  files: {},
}
const hash = (s) => createHash('sha256').update(s).digest('hex')
const builds = async () => ({
  que: hash(await readFile(binary)),
  rust: engine ? identify().native : hash(await readFile(join(target, 'release/pw-actions'))),
  adapter: hash(await readFile(new URL('./actions.mjs', import.meta.url))),
  source: hash(await readFile(new URL(engine ? './skyvern.py' : './actions.rs', import.meta.url))),
  runner: hash(await readFile(new URL(import.meta.url))),
  shell: hash(await readFile(shell)),
})
log.builds = await builds()
await mkdir(out)
const work = await mkdtemp(join(tmpdir(), 'que-corpus-'))
const copy = async (path, edit = (v) => v) => {
  const file = join(work, path)
  await mkdir(dirname(file), { recursive: true })
  const original = await readFile(join(base, path), 'utf8')
  const text = edit(original)
  log.original[path] = hash(original)
  log.adapted[path] = hash(text)
  await writeFile(file, text)
}
function change(text, find, replace) {
  const result = text.replace(find, () => replace)
  assert.notEqual(result, text, 'Unrecognized corpus source ' + find)
  return result
}
await copy('head-to-head/driver.mjs', (text) => {
  const api = pathToFileURL(join(project, 'benchmarks/rust/actions.mjs')).href
  let s = change(
    text,
    /const requirePW = createRequire\([\s\S]*?\nconst chrome =/,
    'import {actions} from ' +
      JSON.stringify(api) +
      '\nexport const version=' +
      JSON.stringify(version) +
      '\nconst chrome =',
  )
  s = change(
    s,
    /  async start\(\) \{\n    this\.browser = await chromium\.launch[\s\S]*?\n  async view\(/,
    '  async start() {\n    this.browser=await actions()\n    this.build=this.browser.build\n    this.active=this.page=this.browser.page\n  }\n  async close() {await this.browser.close()}\n  async view(',
  )
  assert(!s.includes('chromium.launch'))
  return s
})
await copy('head-to-head/run.mjs', (text) => {
  if (!motion && !guarded) return text
  let s = motion
    ? change(text, 'for (const task of suite) {', "for (const task of ['moving-button']) {")
    : text
  if (guarded)
    s = change(
      s,
      "      await d.button('ONE')",
      "      if (d.native) await d.button('ONE')\n      else await d.page.getByRole('button', {name:'ONE',exact:true}).first().clickVisiblePoint(" +
        JSON.stringify({ explicitCenter }) +
        ')',
    )
  return change(
    s,
    "      await d.button('Continue')",
    "      if (!d.native) await d.page.waitForMotion()\n      await d.button('Continue')",
  )
})
for (const path of [
  'head-to-head/fixtures.mjs',
  'external/site.mjs',
  'frames/run.mjs',
  'frames/portal.mjs',
])
  await copy(path)
await copy('frames/solve.mjs', (text) => {
  if (guarded) {
    text = change(
      text,
      "  const child=await frame('editor','editor')",
      `  if(!v && name==='temporary-mask') await p.locator('#mask').waitFor({state:'hidden',timeout:1600})
  const child=await frame('editor','editor')
  if(!v && name==='late-blade') await child.getByRole('textbox',{name:'Policy'}).waitFor({state:'visible',timeout:1600})`,
    )
  }
  return change(
    text,
    'const frame=async (key,part)=>{',
    `const frame=async (key,part)=>{
    if(!v){
      let owner=p
      if(key==='editor' && ['remote-nested','remote-wrapper','scaled-chain','three-blades'].includes(name))
        owner=owner.frameLocator('iframe[name=workspace]')
      if(name==='three-blades')owner=owner.frameLocator('iframe[name=policy]')
      return owner.frameLocator('iframe[name='+key+'][src$="/'+part+'"]')
    }`,
  )
})
await copy('external/run.mjs', (text) =>
  change(
    text,
    /      const leaf = f =>.*\n      const f = p\.frames.*\n/,
    `      const depth=path.endsWith('hard')?8:path.endsWith('easy')?2:5
      let f=p
      for(let i=depth;i>=0;i--)f=f.frameLocator('iframe[src$="/iframe-content/'+i+'"]')
      await f.getByRole('button',{name:'Click me to complete!'}).waitFor({timeout:3500})
`,
  ),
)
await symlink(join(base, 'miniwob'), join(work, 'miniwob'), 'dir')
await mkdir(join(work, 'external/.cache'), { recursive: true })
await symlink(join(base, 'external/.cache/webgames'), join(work, 'external/.cache/webgames'), 'dir')
await mkdir(join(work, 'cycles/paired'), { recursive: true })
const env = {
  ...process.env,
  QUE_CORPUS_RUSTWRIGHT: python || '',
  CARGO_TARGET_DIR: target,
  BENCH_V2_BINARY: binary,
  CHROMIUM_PATH: shell,
}
const store = async () => writeFile(join(out, 'manifest.json'), JSON.stringify(log, null, 2) + '\n')
await store()
for (const name of names) {
  if (selected.length && !selected.includes(name)) continue
  const frames = name.startsWith('iframe'),
    web = name === 'webgames'
  const dir = join(work, frames ? 'frames' : web ? 'external' : 'head-to-head')
  const args = frames
    ? [name, ...(name.endsWith('stress') ? ['--stress'] : [])]
    : ['--cycle=paired', ...(web ? ['--filtered-frames'] : ['--outline', '--' + name])]
  if (smoke) args.push(web ? '--pilot' : '--smoke')
  const filename = frames
    ? join(dir, name + '.json')
    : web && smoke
      ? join(dir, '.cache/pilot.json')
      : join(work, 'cycles/paired', name + (smoke ? '-pilot' : '') + '.json')
  console.log('Running', name)
  assert.deepEqual(log.builds, await builds())
  const child = spawn(process.execPath, ['run.mjs', ...args], { env, cwd: dir, stdio: 'inherit' })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, name + ' runner')
  assert.deepEqual(log.builds, await builds())
  const raw = await readFile(filename)
  const result = JSON.parse(raw)
  assert.equal(result.sha, log.builds.que)
  assert.equal(result.version, version)
  const modes = new Set(result.rows.map((r) => r.mode))
  assert(modes.has('direct') && modes.has('v2'))
  await writeFile(join(out, name + '.json'), raw, { flag: 'wx' })
  log.files[name] = hash(raw)
  await store()
}
await rm(work, { recursive: true, force: true })
