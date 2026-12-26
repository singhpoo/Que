// Minimal local MCP client. No network transport or test-side page evaluation.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

export async function openServer(binary, chromium) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (/^(RUSTWRIGHT_|CHROME$|CHROMIUM$|BROWSER_)/.test(key)) delete env[key]
  Object.assign(env, {
    RUSTWRIGHT_CHROMIUM: chromium,
    RUSTWRIGHT_MCP_TOOL_TIMEOUT_MS: '5000',
    RUSTWRIGHT_MCP_ALLOW_EVAL: 'false',
  })
  const child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exit = once(child, 'close')
  let next = 0
  function write(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  async function rpc(method, params) {
    const id = ++next
    write({ id, method, params })
    for (;;) {
      const line = await lines.next()
      assert(!line.done, 'Rustwright MCP server closed')
      const answer = JSON.parse(line.value)
      if (answer.id == null) continue
      assert.equal(answer.id, id, 'Out-of-order reply')
      assert(!answer.error, 'RPC error ' + answer.error?.code)
      return answer.result
    }
  }
  async function close() {
    child.stdin.end()
    const [code] = await exit
    assert.equal(code, 0)
  }
  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'local-browser-check', version: '1' },
    })
    write({ method: 'notifications/initialized', params: {} })
    const { tools } = await rpc('tools/list', {})
    const names = new Set(tools.map((t) => t.name))
    async function call(name, args = {}, allowToolError = false) {
      if (!names.has(name)) throw Error('Missing tool ' + name)
      const response = await rpc('tools/call', { name, arguments: args })
      if (!allowToolError) assert(!response.isError, 'Rustwright tool failed ' + name)
      const body = response.content
        .filter((t) => t.type === 'text')
        .map((t) => t.text)
        .join('\n')
      return { body, error: !!response.isError, structured: response.structuredContent }
    }
    return { call, tools, close, info: init.serverInfo }
  } catch (e) {
    await close().catch(() => {})
    throw e
  }
}
