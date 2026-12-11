/**
 * Integration tests for Smart Sync (src/agy/host/smart-sync.ts) against real
 * temporary git repositories and bare remotes.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../src/host/core.ts'
import { createNodeSubprocess } from '../../src/agy/host/subprocess.ts'
import { createSuggestManager } from '../../src/agy/host/agy-llm.ts'
import { createSmartSyncManager, extractResolvedContent, hasConflictMarkers, isSensitivePath } from '../../src/agy/host/smart-sync.ts'

const scratch = mkdtempSync(join(tmpdir(), 'agy-smart-sync-test-'))
after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeFakeAgy(mode = 'ok') {
  const dir = mkdtempSync(join(scratch, 'bin-'))
  const bin = join(dir, 'agy')
  const script = mode === 'missing'
    ? join(dir, 'nope-agy')
    : bin
  if (mode !== 'missing') {
    writeFileSync(bin, `#!/usr/bin/env node
const mode = ${JSON.stringify(mode)};
if (mode === 'fail') {
  process.stderr.write('not signed in\\n');
  process.exit(1);
}
if (process.argv[2] === 'models') {
  process.stdout.write('gemini-4\\tGemini 4\\n');
  process.exit(0);
}
const msg = 'feat: auto-generated sync commit';
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: msg } }) + '\\n');
`)
    chmodSync(bin, 0o755)
  }
  return script
}

function initRemoteAndClones(name) {
  const base = mkdtempSync(join(scratch, `${name}-`))
  const bare = join(base, 'remote.git')
  const local = join(base, 'local')
  const peer = join(base, 'peer')

  git(base, 'init', '--bare', '-q', bare)
  git(base, 'clone', '-q', bare, local)
  git(local, 'config', 'user.email', 'local@example.com')
  git(local, 'config', 'user.name', 'Local')
  git(local, 'config', 'commit.gpgsign', 'false')
  git(local, 'checkout', '-q', '-b', 'main')
  writeFileSync(join(local, 'app.txt'), 'line1\nline2\nline3\n')
  git(local, 'add', 'app.txt')
  git(local, 'commit', '-q', '-m', 'init')
  git(local, 'push', '-q', '-u', 'origin', 'main')

  git(base, 'clone', '-q', '-b', 'main', bare, peer)
  git(peer, 'config', 'user.email', 'peer@example.com')
  git(peer, 'config', 'user.name', 'Peer')
  git(peer, 'config', 'commit.gpgsign', 'false')

  return { bare: realpathSync(bare), local: realpathSync(local), peer: realpathSync(peer) }
}

async function runSync(manager, workspace) {
  const { jobId } = manager.start({ workspace })
  for (let i = 0; i < 200; i += 1) {
    const snap = manager.poll(jobId)
    if (snap.status !== 'running') return snap
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('smart sync timed out')
}

test('helpers: isSensitivePath, extractResolvedContent, hasConflictMarkers', () => {
  assert.equal(isSensitivePath('.env'), true)
  assert.equal(isSensitivePath('config/.env.production'), true)
  assert.equal(isSensitivePath('.env.example'), false)
  assert.equal(isSensitivePath('.env.sample'), false)
  assert.equal(isSensitivePath('certs/server.key'), true)
  assert.equal(isSensitivePath('src/index.ts'), false)

  assert.equal(
    extractResolvedContent('noise\n<<<AGY_RESOLVED_START>>>\nhello\nworld\n<<<AGY_RESOLVED_END>>>\ntrailer'),
    'hello\nworld',
  )
  assert.equal(extractResolvedContent('no markers here'), null)
  assert.equal(hasConflictMarkers('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n'), true)
  assert.equal(hasConflictMarkers('clean file\n'), false)
})

test('dirty repo -> AI commit -> push to bare remote', async () => {
  const { local, bare } = initRemoteAndClones('basic')
  writeFileSync(join(local, 'feature.txt'), 'new feature\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'done', JSON.stringify(snap))
  assert.equal(snap.result.ok, true)
  assert.equal(snap.result.pushed, true)
  assert.equal(snap.result.commitMessage, 'feat: auto-generated sync commit')
  assert.equal(git(local, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'refs/heads/main'))
})

test('local dirty + remote ahead (non-conflicting) -> commits, merges remote, pushes', async () => {
  const { local, peer, bare } = initRemoteAndClones('nonconflict')

  writeFileSync(join(peer, 'remote-only.txt'), 'from peer\n')
  git(peer, 'add', 'remote-only.txt')
  git(peer, 'commit', '-q', '-m', 'peer commit')
  git(peer, 'push', '-q')

  writeFileSync(join(local, 'local-only.txt'), 'from local\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'done', JSON.stringify(snap))
  assert.equal(snap.result.ok, true)
  assert.equal(snap.result.merged, true)
  assert.equal(snap.result.pulledCommits, 1)
  assert.equal(snap.result.pushed, true)
  assert.equal(existsSync(join(local, 'remote-only.txt')), true)
  assert.equal(existsSync(join(local, 'local-only.txt')), true)
  assert.equal(git(local, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'refs/heads/main'))
})

test('local dirty + remote ahead with text conflict -> auto-resolves conflict, commits merge, pushes', async () => {
  const { local, peer, bare } = initRemoteAndClones('conflict-ok')

  writeFileSync(join(peer, 'app.txt'), 'line1\npeer-line2\nline3\n')
  git(peer, 'add', 'app.txt')
  git(peer, 'commit', '-q', '-m', 'peer updates line2')
  git(peer, 'push', '-q')

  writeFileSync(join(local, 'app.txt'), 'line1\nlocal-line2\nline3\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({
    agyBin,
    subprocess,
    suggest,
    getConfig: () => DEFAULT_CONFIG,
    resolveConflictFile: async ({ filePath, content }) => {
      assert.equal(filePath, 'app.txt')
      assert.equal(hasConflictMarkers(content), true)
      return { ok: true, content: 'line1\npeer-line2\nlocal-line2\nline3\n' }
    },
  })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'done', JSON.stringify(snap))
  assert.equal(snap.result.ok, true)
  assert.deepEqual(snap.result.resolvedConflicts, ['app.txt'])
  assert.equal(snap.result.pushed, true)
  assert.equal(readFileSync(join(local, 'app.txt'), 'utf8'), 'line1\npeer-line2\nlocal-line2\nline3\n')
  assert.equal(git(local, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'refs/heads/main'))
})

test('unresolvable conflict (markers left by resolver) -> aborts merge cleanly and returns handoff', async () => {
  const { local } = initRemoteAndClones('conflict-abort')

  const baseDir = join(local, '..')
  const peer = join(baseDir, 'peer')
  writeFileSync(join(peer, 'app.txt'), 'line1\npeer-change\nline3\n')
  git(peer, 'add', 'app.txt')
  git(peer, 'commit', '-q', '-m', 'peer conflict')
  git(peer, 'push', '-q')

  writeFileSync(join(local, 'app.txt'), 'line1\nlocal-change\nline3\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({
    agyBin,
    subprocess,
    suggest,
    getConfig: () => DEFAULT_CONFIG,
    resolveConflictFile: async () => ({ ok: true, content: '<<<<<<< HEAD\nbroken\n=======\nstill broken\n>>>>>>> origin/main\n' }),
  })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'error', JSON.stringify(snap))
  assert.equal(snap.result.ok, false)
  assert.equal(snap.result.error.code, 'conflict-needs-agent')
  assert.equal(snap.result.needsAgentHandoff, true)
  assert.deepEqual(snap.result.conflictedFiles, ['app.txt'])
  assert.equal(existsSync(join(local, '.git', 'MERGE_HEAD')), false, 'MERGE_HEAD cleaned up')
  assert.equal(readFileSync(join(local, 'app.txt'), 'utf8'), 'line1\nlocal-change\nline3\n')
})

test('sensitive file guard blocks before staging or committing', async () => {
  const { local } = initRemoteAndClones('sensitive')
  writeFileSync(join(local, '.env'), 'SECRET_KEY=12345\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'error')
  assert.equal(snap.result.ok, false)
  assert.equal(snap.result.error.code, 'sensitive-files')
  assert.deepEqual(snap.result.sensitiveFiles, ['.env'])
  assert.equal(git(local, 'diff', '--cached', '--name-only'), '')
})

test('clean repo behind remote -> skips commit and fast-forward merges', async () => {
  const { local, peer } = initRemoteAndClones('clean-behind')
  writeFileSync(join(peer, 'docs.txt'), 'hello\n')
  git(peer, 'add', 'docs.txt')
  git(peer, 'commit', '-q', '-m', 'docs')
  git(peer, 'push', '-q')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'done', JSON.stringify(snap))
  assert.equal(snap.result.ok, true)
  assert.equal(snap.result.commitHash, undefined)
  assert.equal(snap.result.merged, true)
  assert.equal(snap.result.pulledCommits, 1)
  assert.equal(existsSync(join(local, 'docs.txt')), true)
})

test('branch with no upstream -> publishes with push -u origin HEAD', async () => {
  const { local, bare } = initRemoteAndClones('no-upstream')
  git(local, 'checkout', '-q', '-b', 'feat/demo')
  writeFileSync(join(local, 'demo.txt'), 'demo\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('ok')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'done', JSON.stringify(snap))
  assert.equal(snap.result.ok, true)
  assert.equal(snap.result.published, true)
  assert.equal(snap.result.pushed, true)
  assert.equal(git(local, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'refs/heads/feat/demo'))
})

test('agy CLI unavailable -> returns llm-unavailable with agent handoff', async () => {
  const { local } = initRemoteAndClones('agy-down')
  writeFileSync(join(local, 'change.txt'), 'x\n')

  const subprocess = createNodeSubprocess()
  const agyBin = makeFakeAgy('missing')
  const suggest = createSuggestManager({ agyBin, subprocess, getConfig: () => DEFAULT_CONFIG })
  const sync = createSmartSyncManager({ agyBin, subprocess, suggest, getConfig: () => DEFAULT_CONFIG })

  const snap = await runSync(sync, local)
  assert.equal(snap.status, 'error')
  assert.equal(snap.result.ok, false)
  assert.equal(snap.result.error.code, 'llm-unavailable')
  assert.equal(snap.result.needsAgentHandoff, true)
  assert.ok(typeof snap.result.handoffPrompt === 'string' && snap.result.handoffPrompt.includes('/git'))
})
