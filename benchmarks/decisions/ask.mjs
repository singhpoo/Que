// A one-shot local mailbox. Only the benchmark owner launches browsers. An
// independent operator needs the session id and this command, no source code.
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const [session, command] = process.argv.slice(2)
if (!/^[a-z0-9-]{1,32}$/.test(session || '') || !command || command.length > 512)
  throw Error('Usage: node ask.mjs SESSION "COMMAND"')
const id = randomUUID()
const dir = new URL('../runs/decisions-' + session + '/', import.meta.url)
await writeFile(new URL(id + '.tmp', dir), command, { flag: 'wx' })
await rename(new URL(id + '.tmp', dir), new URL(id + '.in', dir))
const end = Date.now() + 25000
for (;;) {
  try {
    process.stdout.write(await readFile(new URL(id + '.out', dir)))
    break
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    if (Date.now() > end)
      throw Error('Lost response. Stop and ask the benchmark owner to inspect delivery.')
    await delay(10)
  }
}
