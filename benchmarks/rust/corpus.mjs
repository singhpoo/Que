// Replay a local checkout of the historical Que benchmark fixtures. Reuse
// the same seeded solvers, grading and trial order. Work in a scratch copy
// so neither the old runner nor its saved scores need to be modified.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, join, dirname } from 'node:path'

const [fixtures, output, ...flags] = process.argv.slice(2)
assert(fixtures && output, 'Use corpus.mjs /path/to/benchmarks new-directory [--smoke]')
const smoke = flags.includes('--smoke')
const motion = flags.includes('--motion')
const selected = flags.filter((a) => !['--motion','--smoke'].includes(a))
const names=['mini','stress','holdout','webgames','iframe','iframe-stress']
assert(selected.every(s=>names.includes(s)))
assert(!motion || (selected.length>0 && selected.every(s=>['stress','holdout'].includes(s))))
const base = resolve(fixtures),
  out = resolve(output)
const project = fileURLToPath(new URL('../../', import.meta.url))
const shell = join(project, 'benchmarks/isolated-shell.sh')
const target = resolve(process.env.CARGO_TARGET_DIR || join(project, 'benchmarks/rust/target'))
const binary = resolve(process.env.QUE_BINARY || join(project, 'bin/que'))
const cli = join(project, 'node_modules/playwright-core')
const version = JSON.parse(await readFile(join(cli, 'package.json'))).version
const log = {
  smoke,
  motion,
  version,
  rustBinding: '0.20.1',
  node: process.version,
  original: {},
  adapted: {},
  files: {},
}
const hash = (s) => createHash('sha256').update(s).digest('hex')
const builds = async () => ({
  que: hash(await readFile(binary)),
  rust: hash(await readFile(join(target, 'release/pw-actions'))),
  adapter: hash(await readFile(new URL('./actions.mjs', import.meta.url))),
  source: hash(await readFile(new URL('./actions.rs', import.meta.url))),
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
await copy('head-to-head/run.mjs',text=>{
  if(!motion)return text
  let s=change(text,'for (const task of suite) {',"for (const task of ['moving-button']) {")
  return change(s,"      await d.button('Continue')",
    "      if (!d.native) await d.page.waitForMotion()\n      await d.button('Continue')")
})
for (const path of [
  'head-to-head/fixtures.mjs',
  'external/site.mjs',
  'frames/run.mjs',
  'frames/portal.mjs',
])
  await copy(path)
await copy('frames/solve.mjs', (text) =>
  change(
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
  ),
)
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
