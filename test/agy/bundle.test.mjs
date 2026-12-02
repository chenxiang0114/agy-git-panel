/**
 * Client RPC queue (<= 3 in flight, interactive before queued polls), the
 * suggest start → poll → cancel bridge, and the single-file `dist/app.html`
 * contract (< 10 MiB, zero external script/link URLs).
 */
import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RpcConcurrencyQueue, createRpcBridge } from '../../src/agy/client/rpc-bridge.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const html = join(root, 'dist', 'app.html')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const tick = () => new Promise((r) => setImmediate(r))

before(() => {
  if (!existsSync(html)) execFileSync(process.execPath, [join(root, 'build.mjs')], { cwd: root, stdio: 'inherit' })
})

test('RpcConcurrencyQueue: burst of 8 never exceeds 3 in flight; interactive jumps queued polls', async () => {
  const queue = new RpcConcurrencyQueue(3)
  const gates = []
  const started = []
  const submit = (label, priority) => queue.run(async () => {
    started.push(label)
    const gate = deferred()
    gates.push(gate)
    await gate.promise
    return label
  }, { priority })

  const results = []
  for (let i = 0; i < 6; i += 1) results.push(submit(`poll${i}`, 'poll'))
  await tick()
  assert.equal(queue.active, 3)
  assert.equal(queue.pending, 3)
  // A user click and a save arrive while polls are queued.
  results.push(submit('click', 'interactive'))
  results.push(submit('save', 'interactive'))
  await tick()
  assert.equal(queue.active, 3)
  assert.equal(queue.pending, 5)

  // Release one slot at a time; the interactive calls must start next.
  gates[0].resolve()
  await tick(); await tick()
  assert.equal(started[3], 'click')
  gates[1].resolve()
  await tick(); await tick()
  assert.equal(started[4], 'save')

  // Drain everything.
  while (started.length < 8 || gates.some((g) => !g.done)) {
    for (const g of gates) { if (!g.done) { g.done = true; g.resolve() } }
    await tick(); await tick()
    if (started.length === 8 && gates.every((g) => g.done)) break
  }
  const settled = await Promise.all(results)
  assert.equal(settled.length, 8)
  assert.ok(queue.peakActive <= 3, `peak ${queue.peakActive}`)
  assert.equal(queue.peakActive, 3)
  assert.equal(queue.active, 0)
  assert.deepEqual(started.slice(0, 3), ['poll0', 'poll1', 'poll2'])
})

test('RpcConcurrencyQueue: aborting a queued call rejects it and frees its place', async () => {
  const queue = new RpcConcurrencyQueue(1)
  const gate = deferred()
  const first = queue.run(() => gate.promise)
  const controller = new AbortController()
  let ran = false
  const second = queue.run(async () => { ran = true }, { signal: controller.signal, priority: 'poll' })
  await tick()
  controller.abort()
  await assert.rejects(second, (e) => e.name === 'AbortError')
  gate.resolve('ok')
  assert.equal(await first, 'ok')
  await tick()
  assert.equal(ran, false)
  assert.equal(queue.pending, 0)
})

function fakeApp(handlers, log = []) {
  return {
    log,
    async callServerTool({ name, arguments: args }) {
      log.push({ name, args })
      const value = await handlers[name]?.(args)
      if (value === undefined) return { isError: true, content: [{ type: 'text', text: `no handler for ${name}` }] }
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: value }
    },
  }
}

test('bridge: git calls carry the workspace explicitly', async () => {
  const app = fakeApp({ app_snapshot: async () => ({ ok: true, value: { root: '/w' } }) })
  const bridge = createRpcBridge(app, (sid) => (sid?.startsWith('/') ? sid : '/fallback'))
  const res = await bridge.snapshot({ sessionId: '/repo/a' })
  assert.equal(res.ok, true)
  assert.equal(app.log[0].args.workspace, '/repo/a')
  await bridge.snapshot({ sessionId: '' })
  assert.equal(app.log[1].args.workspace, '/fallback')
  const failed = await bridge.query({ sessionId: '/repo/a', query: { kind: 'branches' } })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'transport')
})

test('bridge: suggest() wraps start → poll and reports llm-unavailable with promptPreview', async () => {
  let polls = 0
  const app = fakeApp({
    app_suggest_start: async () => ({ jobId: 'j1' }),
    app_suggest_poll: async () => {
      polls += 1
      if (polls < 2) return { jobId: 'j1', status: 'running' }
      return { jobId: 'j1', status: 'error', result: { ok: false, error: { code: 'llm-unavailable', message: 'agy CLI not found' }, promptPreview: 'PROMPT' } }
    },
  })
  const bridge = createRpcBridge(app, () => '/repo', { pollIntervalMs: 5 })
  const seen = []
  bridge.onSuggestUnavailable((info) => seen.push(info))
  const res = await bridge.suggest({ sessionId: '/repo' })
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'llm-unavailable')
  assert.deepEqual(seen, [{ promptPreview: 'PROMPT', message: 'agy CLI not found' }])
  assert.equal(app.log[0].args.workspace, '/repo')
})

test('bridge: aborting suggest() cancels the job', async () => {
  const app = fakeApp({
    app_suggest_start: async () => ({ jobId: 'j2' }),
    app_suggest_poll: async () => ({ jobId: 'j2', status: 'running' }),
    app_suggest_cancel: async () => ({ ok: true }),
  })
  const bridge = createRpcBridge(app, () => '/repo', { pollIntervalMs: 5 })
  const controller = new AbortController()
  const pending = bridge.suggest({ sessionId: '/repo' }, controller.signal)
  await new Promise((r) => setTimeout(r, 30))
  controller.abort()
  const res = await pending
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'cancelled')
  await tick()
  assert.ok(app.log.some((c) => c.name === 'app_suggest_cancel' && c.args.jobId === 'j2'))
})

test('dist/app.html: single self-contained file under 10 MiB with zero external links', () => {
  const size = statSync(html).size
  assert.ok(size > 0, 'non-empty')
  assert.ok(size < 10 * 1024 * 1024, `size ${size}`)
  const text = readFileSync(html, 'utf8')
  assert.match(text, /^<!doctype html>/i)
  assert.match(text, /<div id="root"><\/div>/)
  assert.doesNotMatch(text, /<script[^>]*\bsrc\s*=/i, 'no external <script src>')
  assert.doesNotMatch(text, /<link[^>]*\bhref\s*=\s*["']?(https?:)?\/\//i, 'no external <link href>')
  assert.doesNotMatch(text, /@import\s+(url\()?["']?https?:/i, 'no remote CSS imports')
  // The DSH ModuleLoader hooks are rewritten at bundle time.
  assert.doesNotMatch(text, /require\.async/)
  assert.doesNotMatch(text, /\blocalStorage\b/)
})
