// Tokenize only after scoring. Exclude JSON framing, page data stays in memory.
const { createRequire } = require('node:module')
const path = require('node:path')
const get = createRequire(path.resolve(__dirname, '../package.json'))
const enc = get('tiktoken').get_encoding('o200k_base')
const tasks = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
const count = (text) => enc.encode_ordinary(text).length
process.stdout.write(JSON.stringify(tasks.map(turns => turns.reduce((n,s) => n+count(s),0))))
enc.free()
