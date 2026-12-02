/**
 * Host core adapters: subprocess, state store, workspace resolver,
 * agy suggest manager, workspace hook.
 *
 * Run: npx tsx --test test/agy/host-core.test.mjs
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createNodeSubprocess } from '../../src/agy/host/subprocess.ts'
import { createStateStore } from '../../src/agy/host/state-store.ts'
import { createSnapshotDepsForWorkspace, discoverAgyProjects, isAllowedAutoWorkspace, readActiveWorkspaceRecord, resolveInitialWorkspace } from '../../src/agy/host/workspace.ts'
import { createSuggestManager } from '../../src/agy/host/agy-llm.ts'
import { DEFAULT_CONFIG, resolveWorkspace } from '../../src/host/core.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOOK = join(ROOT, 'bin', 'hook-workspace.mjs')

const temps = []
function tempDir(prefix = 'agy-git-panel-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeoutMs = 10_000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(25)
  }
}

function spec(argv, overrides = {}) {
  return {
    argv,
    cwd: overrides.cwd ?? tmpdir(),
    stdio: {
      stdin: overrides.stdin ?? 'ignore',
      stdout: { collect: { maxBytes: overrides.maxBytes ?? 1024 * 1024, ...(overrides.spill ? { spill: { maxBytes: overrides.spill } } : {}) } },
      stderr: { collect: { maxBytes: overrides.stderrMaxBytes ?? 1024 * 1024 } },
    },
    graceMs: overrides.graceMs ?? 200,
    ...(overrides.signal ? { signal: overrides.signal } : {}),
    ...(overrides.env ? { env: overrides.env } : {}),
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// ---------------------------------------------------------------------------
describe('createNodeSubprocess', () => {
  const sp = createNodeSubprocess()

  test('runs argv without a shell: $(...) and ; stay literal', async () => {
    const cwd = tempDir()
    const payload = '$(echo pwn); touch PWNED `id`'
    const handle = sp.spawn(spec(['/bin/echo', payload], { cwd }))
    const outcome = await handle.done
    assert.equal(outcome.exitCode, 0)
    const out = handle.collected.stdout.readFrom(0)
    assert.equal(out.text, payload + '\n')
    assert.equal(out.lossy, false)
    assert.equal(existsSync(join(cwd, 'PWNED')), false)
  })

  test('stdin data, env merge and stderr collection', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e',
      'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(s+"|"+process.env.AGY_T_FOO);process.stderr.write("err!")})'],
    { stdin: { data: 'hello' }, env: { AGY_T_FOO: 'bar' } }))
    const outcome = await handle.done
    assert.equal(outcome.exitCode, 0)
    assert.equal(handle.collected.stdout.readFrom(0).text, 'hello|bar')
    assert.equal(handle.collected.stderr.readFrom(0).text, 'err!')
  })

  test('maxBytes keeps the tail and flags lossy', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e', 'process.stdout.write("a".repeat(5000)+"END")'], { maxBytes: 100 }))
    await handle.done
    const out = handle.collected.stdout.readFrom(0)
    assert.equal(out.lossy, true)
    assert.equal(Buffer.byteLength(out.text), 100)
    assert.ok(out.text.endsWith('END'))
    assert.equal(out.spillPath, undefined)
  })

  test('stderr maxBytes is enforced too', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e', 'process.stderr.write("e".repeat(4000))'], { stderrMaxBytes: 64 }))
    await handle.done
    const err = handle.collected.stderr.readFrom(0)
    assert.equal(err.lossy, true)
    assert.equal(err.text.length, 64)
  })

  test('spill mirrors the full stream when it outgrows maxBytes', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e', 'process.stdout.write("b".repeat(20000))'], { maxBytes: 100, spill: 1024 * 1024 }))
    await handle.done
    const out = handle.collected.stdout.readFrom(0)
    assert.equal(out.lossy, true)
    assert.ok(out.spillPath)
    assert.equal(readFileSync(out.spillPath, 'utf8').length, 20000)
  })

  test('spill degrades (no spillPath) beyond spill.maxBytes', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e', 'process.stdout.write("c".repeat(50000))'], { maxBytes: 100, spill: 1000 }))
    await handle.done
    const out = handle.collected.stdout.readFrom(0)
    assert.equal(out.lossy, true)
    assert.equal(out.spillPath, undefined)
  })

  test('AbortSignal terminates the child and done resolves', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const handle = sp.spawn(spec([process.execPath, '-e', 'setTimeout(()=>{},60000)'], { signal: controller.signal }))
    setTimeout(() => controller.abort(), 100)
    const outcome = await handle.done
    assert.equal(outcome.signal, 'SIGTERM')
    assert.ok(Date.now() - started < 5000)
  })

  test('SIGTERM-ignoring child is SIGKILLed after graceMs', async () => {
    const controller = new AbortController()
    const handle = sp.spawn(spec([process.execPath, '-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { signal: controller.signal, graceMs: 200 }))
    await sleep(400)
    controller.abort()
    const outcome = await handle.done
    assert.equal(outcome.signal, 'SIGKILL')
  })

  test('already-aborted signal kills immediately', async () => {
    const handle = sp.spawn(spec([process.execPath, '-e', 'setTimeout(()=>{},60000)'], { signal: AbortSignal.abort() }))
    const outcome = await handle.done
    assert.notEqual(outcome.signal, null)
  })

  test('missing binary rejects done (spawn-level failure)', async () => {
    const handle = sp.spawn(spec(['/nonexistent/agy-git-panel-missing-bin']))
    await assert.rejects(handle.done, (err) => err.code === 'ENOENT')
  })
})

// ---------------------------------------------------------------------------
describe('createStateStore', () => {
  test('missing file → defaults', async () => {
    const store = createStateStore(join(tempDir(), 'nested', 'data'))
    const state = await store.load()
    assert.deepEqual(state.config, DEFAULT_CONFIG)
    assert.deepEqual(state.uiPrefs, {})
    assert.deepEqual(state.recentWorkspaces, [])
    assert.deepEqual(state.pinnedWorkspaces, {})
  })

  test('atomic save + reload from a fresh instance, no temp leftovers', async () => {
    const dir = tempDir()
    const store = createStateStore(dir)
    await store.save({ config: { ...DEFAULT_CONFIG, graphStyle: 'compact' }, uiPrefs: { tab: 'changes' }, pinnedWorkspaces: { '/w/a': true } })
    const reloaded = await createStateStore(dir).load()
    assert.equal(reloaded.config.graphStyle, 'compact')
    assert.deepEqual(reloaded.uiPrefs, { tab: 'changes' })
    assert.deepEqual(reloaded.pinnedWorkspaces, { '/w/a': true })
    assert.deepEqual(readdirSync(dir), ['state.json'])
  })

  test('partial config patch merges and is normalized', async () => {
    const dir = tempDir()
    const store = createStateStore(dir)
    await store.save({ config: { ...DEFAULT_CONFIG, graphStyle: 'compact' } })
    const next = await store.save({ config: { defaultDiffView: 'split', maxChanges: -5 } })
    assert.equal(next.config.graphStyle, 'compact')
    assert.equal(next.config.defaultDiffView, 'split')
    assert.equal(next.config.maxChanges, DEFAULT_CONFIG.maxChanges)
  })

  test('corrupt / truncated state.json recovers to defaults without throwing', async () => {
    for (const bad of ['{"config": {"graphStyle": "comp', '', 'null', '[1,2,3]', '\u0000\u0001garbage']) {
      const dir = tempDir()
      writeFileSync(join(dir, 'state.json'), bad)
      const store = createStateStore(dir)
      const state = await store.load()
      assert.deepEqual(state.config, DEFAULT_CONFIG)
      assert.deepEqual(state.recentWorkspaces, [])
      // A later save replaces the bad file atomically.
      await store.save({ uiPrefs: { ok: 1 } })
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).uiPrefs, { ok: 1 })
    }
  })

  test('wrong field shapes are coerced', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ config: 'x', uiPrefs: [1], recentWorkspaces: ['/a', 3, '/a', '/b'], pinnedWorkspaces: { '/a': 'yes', '/b': false } }))
    const state = await createStateStore(dir).load()
    assert.deepEqual(state.config, DEFAULT_CONFIG)
    assert.deepEqual(state.uiPrefs, {})
    assert.deepEqual(state.recentWorkspaces, ['/a', '/b'])
    assert.deepEqual(state.pinnedWorkspaces, { '/b': false })
  })

  test('touchWorkspace dedupes, moves to front and caps at 10', async () => {
    const store = createStateStore(tempDir())
    for (let i = 0; i < 12; i++) await store.touchWorkspace(`/w/${i}`)
    let state = await store.touchWorkspace('/w/5')
    assert.equal(state.recentWorkspaces.length, 10)
    assert.equal(state.recentWorkspaces[0], '/w/5')
    assert.equal(new Set(state.recentWorkspaces).size, 10)
    assert.equal(state.recentWorkspaces.includes('/w/0'), false)
    state = await store.load()
    assert.equal(state.recentWorkspaces[0], '/w/5')
  })

  test('concurrent saves never lose updates', async () => {
    const store = createStateStore(tempDir())
    await Promise.all([0, 1, 2, 3, 4].map((i) => store.save({ uiPrefs: { [`k${i}`]: i } })))
    const state = await store.load()
    assert.deepEqual(Object.keys(state.uiPrefs).sort(), ['k0', 'k1', 'k2', 'k3', 'k4'])
  })
})

// ---------------------------------------------------------------------------
describe('workspace resolver', () => {
  const emptyState = () => ({ config: { ...DEFAULT_CONFIG }, uiPrefs: {}, recentWorkspaces: [], pinnedWorkspaces: {} })

  test('isAllowedAutoWorkspace rejects /, home, plugin dir, relative and empty', () => {
    const home = homedir()
    assert.equal(isAllowedAutoWorkspace('/'), false)
    assert.equal(isAllowedAutoWorkspace(home), false)
    assert.equal(isAllowedAutoWorkspace(home + '/'), false)
    assert.equal(isAllowedAutoWorkspace(join(home, '.gemini', 'config', 'plugins')), false)
    assert.equal(isAllowedAutoWorkspace(join(home, '.gemini', 'config', 'plugins', 'agy-git-panel')), false)
    assert.equal(isAllowedAutoWorkspace(join(home, '.gemini', 'config', 'plugins', 'x', '..', 'y')), false)
    assert.equal(isAllowedAutoWorkspace('relative/dir'), false)
    assert.equal(isAllowedAutoWorkspace(''), false)
    assert.equal(isAllowedAutoWorkspace(tempDir()), true)
  })

  test('explicit wins over everything', async () => {
    const dataDir = tempDir()
    writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ workspace: tempDir() }))
    const res = await resolveInitialWorkspace({ explicit: '/some/explicit/repo', listRoots: async () => [tempDir()], dataDir, state: emptyState() })
    assert.deepEqual(res, { workspace: '/some/explicit/repo', source: 'explicit' })
  })

  test('roots: skips dangerous entries, accepts file:// URIs', async () => {
    const dataDir = tempDir()
    const good = tempDir()
    const res = await resolveInitialWorkspace({ listRoots: async () => ['/', homedir(), pathToFileURL(good).href], dataDir, state: emptyState() })
    assert.deepEqual(res, { workspace: good, source: 'roots' })
  })

  test('roots/list hang is cut at 1000 ms and falls back to hook', async () => {
    const dataDir = tempDir()
    const hooked = tempDir()
    writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ workspace: hooked }))
    const started = Date.now()
    const res = await resolveInitialWorkspace({ listRoots: () => new Promise(() => {}), dataDir, state: emptyState() })
    const elapsed = Date.now() - started
    assert.deepEqual(res, { workspace: hooked, source: 'hook' })
    assert.ok(elapsed >= 900 && elapsed < 2000, `elapsed ${elapsed}`)
  })

  test('roots/list rejection falls through', async () => {
    const dataDir = tempDir()
    const recent = tempDir()
    const state = { ...emptyState(), recentWorkspaces: [recent] }
    const res = await resolveInitialWorkspace({ listRoots: async () => { throw new Error('-32601') }, dataDir, state })
    assert.deepEqual(res, { workspace: recent, source: 'recent' })
  })

  test('dangerous hook entry is ignored', async () => {
    const emptyProjects = tempDir('empty-projects-')
    for (const bad of ['/', homedir(), join(homedir(), '.gemini', 'config', 'plugins', 'agy-git-panel')]) {
      const dataDir = tempDir()
      writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ workspace: bad }))
      const res = await resolveInitialWorkspace({ dataDir, projectsDir: emptyProjects, state: emptyState() })
      assert.deepEqual(res, { workspace: '', source: 'none' })
    }
  })

  test('corrupt active-workspace.json falls back to recent without throwing', async () => {
    const dataDir = tempDir()
    writeFileSync(join(dataDir, 'active-workspace.json'), '{"workspace": "/tm')
    const recent = tempDir()
    const res = await resolveInitialWorkspace({ dataDir, state: { ...emptyState(), recentWorkspaces: [recent] } })
    assert.deepEqual(res, { workspace: recent, source: 'recent' })
  })

  test('recent skips dangerous and missing entries', async () => {
    const dataDir = tempDir()
    const good = tempDir()
    const state = { ...emptyState(), recentWorkspaces: ['/', homedir(), join(good, 'gone'), good] }
    const res = await resolveInitialWorkspace({ dataDir, state })
    assert.deepEqual(res, { workspace: good, source: 'recent' })
  })

  test('nothing usable → none', async () => {
    const res = await resolveInitialWorkspace({ dataDir: tempDir(), projectsDir: tempDir('empty-projects-'), state: emptyState() })
    assert.deepEqual(res, { workspace: '', source: 'none' })
  })

  test('createSnapshotDepsForWorkspace binds every session to the workspace', async () => {
    const repo = tempDir()
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const deps = createSnapshotDepsForWorkspace({
      workspace: repo,
      config: DEFAULT_CONFIG,
      subprocess: createNodeSubprocess(),
      worktreeCache: new Map(),
      codeWorkspaceCache: new Map(),
    })
    assert.equal(deps.sessions.liveCwd('anything'), repo)
    assert.deepEqual(await deps.sessions.persistedMeta('x'), { cwd: repo })
    const run = await deps.run.run(['git', 'rev-parse', '--is-inside-work-tree'], { cwd: repo })
    assert.equal(run.stdout.trim(), 'true')
    const resolved = await resolveWorkspace(deps, 'any-session')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.root, realpathSync(repo))
  })
})

// ---------------------------------------------------------------------------
describe('suggest manager (mock agy)', () => {
  let binDir
  let agyBin
  let recordPath
  let repo
  const savedEnv = {}

  before(() => {
    binDir = tempDir('agy-git-panel-mockbin-')
    agyBin = join(binDir, 'agy')
    recordPath = join(binDir, 'record.json')
    writeFileSync(agyBin, `#!${process.execPath}
const fs = require('fs')
const rec = process.env.MOCK_AGY_RECORD
const mode = process.env.MOCK_AGY_MODE || 'ok'
if (process.argv[2] === 'models') {
  if (rec) fs.appendFileSync(rec + '.models', 'x')
  console.log('Fetching available models...')
  console.log('m-one\\tModel One')
  console.log('m-two\\tModel Two')
  process.exit(0)
}
if (rec) fs.writeFileSync(rec, JSON.stringify({
  argv: process.argv.slice(2), guard: process.env.AGY_GIT_PANEL_SUGGEST,
  cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), pid: process.pid,
}))
if (mode === 'fail') { process.stderr.write('warning: --mode plan has no effect\\nError: not logged in\\n'); process.exit(3) }
if (mode === 'slow') { setInterval(() => {}, 1000); return }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
emit({ event: 'init', conversation_id: 'c1', init: { cwd: process.cwd() } })
emit({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'feat: add ' } })
emit({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'hello' } })
emit({ event: 'result', result: { status: 'SUCCESS', response: 'feat: add hello' } })
`)
    chmodSync(agyBin, 0o755)
    repo = tempDir('agy-git-panel-repo-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    writeFileSync(join(repo, 'hello.txt'), 'hello world\n')
    for (const key of ['MOCK_AGY_RECORD', 'MOCK_AGY_MODE', 'AGY_GIT_PANEL_SUGGEST']) savedEnv[key] = process.env[key]
    delete process.env.AGY_GIT_PANEL_SUGGEST
    process.env.MOCK_AGY_RECORD = recordPath
  })
  after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const manager = (bin) => createSuggestManager({ agyBin: bin, subprocess: createNodeSubprocess(), getConfig: () => DEFAULT_CONFIG })
  const finished = (m, jobId) => waitFor(() => {
    const snap = m.poll(jobId)
    return snap.status !== 'running' ? snap : undefined
  }, 20_000, 'suggest job')

  test('start → running → done with generated text; safe argv, guard env, empty temp cwd', async () => {
    process.env.MOCK_AGY_MODE = 'ok'
    rmSync(recordPath, { force: true })
    const m = manager(agyBin)
    const { jobId } = m.start({ sessionId: 's1', workspace: repo })
    assert.equal(typeof jobId, 'string')
    assert.equal(m.poll(jobId).status, 'running')
    const snap = await finished(m, jobId)
    assert.equal(snap.status, 'done', JSON.stringify(snap))
    assert.equal(snap.result.ok, true)
    assert.equal(snap.result.value.message, 'feat: add hello')

    const rec = JSON.parse(readFileSync(recordPath, 'utf8'))
    assert.deepEqual(rec.argv.slice(0, 11), [
      '--mode', 'plan', '--sandbox', '--disable-slash-commands', '--effort', 'low',
      '--print-timeout', '45s', '--output-format', 'stream-json', rec.argv[10],
    ])
    assert.equal(rec.argv.length, 11)
    assert.ok(rec.argv[10].startsWith('-p='))
    assert.ok(rec.argv[10].includes('hello.txt'))
    assert.equal(rec.argv.includes('--dangerously-skip-permissions'), false)
    assert.equal(rec.argv.some((a) => a.includes('dangerously')), false)
    assert.equal(rec.guard, '1')
    assert.ok(basename(rec.cwd).startsWith('agy-git-panel-suggest-'))
    assert.notEqual(realpathSync(repo), rec.cwd)
    assert.deepEqual(rec.entries, [])
    assert.equal(existsSync(rec.cwd), false, 'temp cwd is cleaned up')
    // repository untouched
    assert.deepEqual(readdirSync(repo).sort(), ['.git', 'hello.txt'])
  })

  test('configured model is passed with --model', async () => {
    process.env.MOCK_AGY_MODE = 'ok'
    rmSync(recordPath, { force: true })
    const m = createSuggestManager({
      agyBin, subprocess: createNodeSubprocess(),
      getConfig: () => ({ ...DEFAULT_CONFIG, suggestProvider: 'agy', suggestModel: 'm-two' }),
    })
    const snap = await finished(m, m.start({ sessionId: 's1', workspace: repo }).jobId)
    assert.equal(snap.status, 'done')
    const rec = JSON.parse(readFileSync(recordPath, 'utf8'))
    const i = rec.argv.indexOf('--model')
    assert.equal(rec.argv[i + 1], 'm-two')
    assert.equal(rec.argv.includes('--dangerously-skip-permissions'), false)
  })

  test('cancel(jobId) → cancelled and kills the agy process', async () => {
    process.env.MOCK_AGY_MODE = 'slow'
    rmSync(recordPath, { force: true })
    const m = manager(agyBin)
    const { jobId } = m.start({ sessionId: 's1', workspace: repo })
    await waitFor(() => existsSync(recordPath), 10_000, 'mock agy start')
    const rec = JSON.parse(readFileSync(recordPath, 'utf8'))
    assert.equal(isAlive(rec.pid), true)
    assert.deepEqual(m.cancel(jobId), { ok: true })
    assert.equal(m.poll(jobId).status, 'cancelled')
    await waitFor(() => !isAlive(rec.pid), 5000, 'agy process exit')
    await waitFor(() => !existsSync(rec.cwd), 5000, 'temp cwd cleanup')
    await sleep(100)
    const snap = m.poll(jobId)
    assert.equal(snap.status, 'cancelled')
    assert.equal(snap.result.error.code, 'cancelled')
    assert.deepEqual(m.cancel(jobId), { ok: false })
  })

  test('missing agy → error llm-unavailable with promptPreview', async () => {
    const m = manager(join(binDir, 'does-not-exist-agy'))
    const snap = await finished(m, m.start({ sessionId: 's1', workspace: repo }).jobId)
    assert.equal(snap.status, 'error')
    assert.equal(snap.result.ok, false)
    assert.equal(snap.result.error.code, 'llm-unavailable')
    assert.match(snap.result.error.message, /not found/)
    assert.equal(typeof snap.result.promptPreview, 'string')
    assert.ok(snap.result.promptPreview.includes('hello.txt'))
  })

  test('failing agy (non-zero exit) → llm-unavailable with promptPreview', async () => {
    process.env.MOCK_AGY_MODE = 'fail'
    const m = manager(agyBin)
    const snap = await finished(m, m.start({ sessionId: 's1', workspace: repo }).jobId)
    assert.equal(snap.status, 'error')
    assert.equal(snap.result.error.code, 'llm-unavailable')
    assert.match(snap.result.error.message, /exited with 3/)
    assert.match(snap.result.error.message, /not logged in/)
    assert.ok(snap.result.promptPreview.length > 0)
  })

  test('non-absolute workspace and unknown job ids', async () => {
    const m = manager(agyBin)
    const snap = await finished(m, m.start({ sessionId: 's1', workspace: 'relative' }).jobId)
    assert.equal(snap.status, 'error')
    assert.equal(snap.result.error.code, 'cwd-unavailable')
    assert.equal(m.poll('nope').status, 'error')
    assert.equal(m.poll('nope').result.error.code, 'not-found')
    assert.deepEqual(m.cancel('nope'), { ok: false })
  })

  test('listModels parses `agy models` and caches for 60s', async () => {
    rmSync(recordPath + '.models', { force: true })
    const m = manager(agyBin)
    const models = await m.listModels()
    assert.deepEqual(models, [{ id: 'm-one', name: 'Model One' }, { id: 'm-two', name: 'Model Two' }])
    await m.listModels()
    assert.equal(readFileSync(recordPath + '.models', 'utf8'), 'x')
    await m.listModels(true)
    assert.equal(readFileSync(recordPath + '.models', 'utf8'), 'xx')
  })

  test('listModels with missing agy → []', async () => {
    assert.deepEqual(await manager(join(binDir, 'missing')).listModels(), [])
  })
})

// ---------------------------------------------------------------------------
describe('bin/hook-workspace.mjs', () => {
  function runHook(payload, env = {}) {
    const childEnv = { ...process.env, ...env }
    if (!('AGY_GIT_PANEL_SUGGEST' in env)) delete childEnv.AGY_GIT_PANEL_SUGGEST
    return spawnSync(process.execPath, [HOOK], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), env: childEnv, timeout: 10_000 })
  }

  test('writes active-workspace.json atomically from stdin cwd', () => {
    const dataDir = join(tempDir(), 'plugin-data')
    const ws = tempDir()
    const res = runHook({ cwd: ws, hook_event_name: 'SessionStart' }, { PLUGIN_DATA: dataDir })
    assert.equal(res.status, 0)
    const written = JSON.parse(readFileSync(join(dataDir, 'active-workspace.json'), 'utf8'))
    assert.equal(written.workspace, ws)
    assert.deepEqual(readdirSync(dataDir), ['active-workspace.json'])
  })

  test('prefers `workspace` over `cwd`', () => {
    const dataDir = tempDir()
    const ws = tempDir()
    runHook({ workspace: ws, cwd: tempDir() }, { PLUGIN_DATA: dataDir })
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'active-workspace.json'), 'utf8')).workspace, ws)
  })

  test('AGY_GIT_PANEL_SUGGEST=1 → exits 0, outputs {}, and writes nothing', () => {
    const dataDir = join(tempDir(), 'plugin-data')
    const res = runHook({ cwd: tempDir() }, { PLUGIN_DATA: dataDir, AGY_GIT_PANEL_SUGGEST: '1' })
    assert.equal(res.status, 0)
    assert.deepEqual(JSON.parse(res.stdout), {})
    assert.equal(existsSync(dataDir), false)
  })

  test('reads Antigravity workspacePaths[0] and outputs {}', () => {
    const dataDir = tempDir()
    const ws = tempDir()
    const res = runHook({ conversationId: 'c1', workspacePaths: [ws] }, { PLUGIN_DATA: dataDir })
    assert.equal(res.status, 0)
    assert.deepEqual(JSON.parse(res.stdout), {})
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'active-workspace.json'), 'utf8')).workspace, ws)
  })

  test('rejects /, home and plugin dir; tolerates garbage stdin', () => {
    const dataDir = join(tempDir(), 'plugin-data')
    for (const cwd of ['/', homedir(), join(homedir(), '.gemini', 'config', 'plugins', 'agy-git-panel')]) {
      assert.equal(runHook({ cwd }, { PLUGIN_DATA: dataDir }).status, 0)
    }
    assert.equal(runHook('{not json', { PLUGIN_DATA: dataDir }).status, 0)
    assert.equal(runHook('', { PLUGIN_DATA: dataDir }).status, 0)
    assert.equal(existsSync(join(dataDir, 'active-workspace.json')), false)
  })

  test('hook output feeds resolveInitialWorkspace as source "hook"', async () => {
    const dataDir = tempDir()
    const ws = tempDir()
    mkdirSync(dataDir, { recursive: true })
    runHook({ cwd: ws }, { PLUGIN_DATA: dataDir })
    const res = await resolveInitialWorkspace({ dataDir, state: { config: DEFAULT_CONFIG, uiPrefs: {}, recentWorkspaces: [], pinnedWorkspaces: {} } })
    assert.deepEqual(res, { workspace: ws, source: 'hook' })
    const rec = await readActiveWorkspaceRecord(dataDir)
    assert.equal(rec?.workspace, ws)
    assert.ok(typeof rec?.updatedAt === 'number' && rec.updatedAt > 0)
  })

  test('discoverAgyProjects prioritizes GitHub repos and skips non-git/sidecar entries', async () => {
    const projectsDir = tempDir('agy-projects-')
    const ghRepo = tempDir('gh-repo-')
    const localRepo = tempDir('local-repo-')
    mkdirSync(join(ghRepo, '.git'), { recursive: true })
    writeFileSync(join(ghRepo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:chenxiang0114/agy-git-panel.git\n')
    mkdirSync(join(localRepo, '.git'), { recursive: true })
    writeFileSync(join(localRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://gitlab.example.com/team/app.git\n')

    writeFileSync(join(projectsDir, 'p1.json'), JSON.stringify({
      id: 'p1',
      name: 'z-github',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(ghRepo).href } }] },
    }))
    writeFileSync(join(projectsDir, 'p2.json'), JSON.stringify({
      id: 'p2',
      name: 'a-local',
      projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(localRepo).href } }] },
    }))
    writeFileSync(join(projectsDir, 'sidecar.json'), JSON.stringify({ id: 'sidecar', name: 'sidecar', projectResources: {} }))

    const discovered = await discoverAgyProjects(projectsDir)
    assert.equal(discovered.length, 2)
    assert.equal(discovered[0].path, ghRepo)
    assert.equal(discovered[0].isGithub, true)
    assert.equal(discovered[0].repoSlug, 'chenxiang0114/agy-git-panel')
    assert.equal(discovered[1].path, localRepo)
    assert.equal(discovered[1].isGithub, false)
  })
})
