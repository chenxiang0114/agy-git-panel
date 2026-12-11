/**
 * stdio MCP end-to-end: initialize → tools/list → resources/list/read →
 * git_panel_open → app_snapshot / app_save_state / app_set_workspace, plus the
 * AGY_GIT_PANEL_SUGGEST=1 recursion guard and the AGY_GIT_PANEL_HTML override.
 *
 * Spawns `bin/mcp-server.mjs`, which loads `dist/server.mjs` (built on demand
 * when missing).
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const bin = join(root, 'bin', 'mcp-server.mjs')
const APP_TOOLS = [
  'app_snapshot', 'app_query', 'app_run', 'app_version', 'app_open_file', 'app_write_file',
  'app_suggest_start', 'app_suggest_poll', 'app_suggest_cancel',
  'app_smart_sync_start', 'app_smart_sync_poll', 'app_smart_sync_cancel',
  'app_get_state', 'app_save_state', 'app_set_workspace', 'app_list_models',
]

const scratch = mkdtempSync(join(tmpdir(), 'agy-git-panel-mcp-'))
const repo = realpathSync(mkdtempSync(join(scratch, 'repo-')))
const dataDir = join(scratch, 'data')

function git(...args) {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
}

function baseEnv(extra = {}) {
  const emptyProjects = join(scratch, 'empty-projects')
  mkdirSync(emptyProjects, { recursive: true })
  const env = { ...process.env, AGY_GIT_PANEL_PROJECTS_DIR: emptyProjects, ...extra }
  delete env.AGY_GIT_PANEL_SUGGEST
  delete env.AGY_GIT_PANEL_HTML
  for (const [k, v] of Object.entries(extra)) env[k] = v
  return Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === 'string'))
}

async function connect(env = baseEnv()) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, '--data-dir', dataDir],
    env,
    stderr: 'pipe',
  })
  const client = new Client({ name: 'agy-git-panel-test', version: '0.0.0' }, { capabilities: {} })
  await client.connect(transport)
  return client
}

before(() => {
  if (!existsSync(join(root, 'dist', 'server.mjs')) || !existsSync(join(root, 'dist', 'app.html'))) {
    execFileSync(process.execPath, [join(root, 'build.mjs')], { cwd: root, stdio: 'inherit' })
  }
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'init')
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(repo, 'new.txt'), 'new\n')
  writeFileSync(join(repo, 'page.html'), '<p>hi</p>\n')
})

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

test('stdio flow: tools, resource, git_panel_open, app_snapshot, state', { timeout: 60_000 }, async () => {
  const client = await connect()
  try {
    // tools/list: one model tool, 13 app-only tools
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['git_panel_open', ...APP_TOOLS].sort())
    const open = tools.find((t) => t.name === 'git_panel_open')
    assert.equal(open.title, 'Git Panel')
    assert.equal(open._meta.ui.resourceUri, 'ui://agy-git-panel/app.html')
    assert.equal(open._meta.ui.visibility, undefined, 'git_panel_open stays model-visible')
    assert.deepEqual(open._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: 'Git Panel' },
      { type: 'global', title: 'Git Panel' },
    ])
    for (const name of APP_TOOLS) {
      const tool = tools.find((t) => t.name === name)
      assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${name} is app-only`)
    }

    // resources
    const { resources } = await client.listResources()
    const res = resources.find((r) => r.uri === 'ui://agy-git-panel/app.html')
    assert.ok(res, 'app resource listed')
    assert.equal(res.mimeType, 'text/html;profile=mcp-app')
    const read = await client.readResource({ uri: 'ui://agy-git-panel/app.html' })
    assert.equal(read.contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.equal(read.contents[0].text, readFileSync(join(root, 'dist', 'app.html'), 'utf8'))

    // git_panel_open({}) — no roots capability, no hook, no recent → none
    const empty = await client.callTool({ name: 'git_panel_open', arguments: {} })
    assert.notEqual(empty.isError, true)
    assert.ok(JSON.stringify(empty).length < 1024 * 1024, 'bootstrap < 1 MiB')
    for (const key of ['workspace', 'workspaceSource', 'recentWorkspaces', 'config', 'uiPrefs', 'initialTab', 'agyCliAvailable']) {
      assert.ok(key in empty.structuredContent, `bootstrap has ${key}`)
    }
    assert.equal(empty.structuredContent.workspaceSource, 'none')

    // explicit workspace + tab
    const opened = await client.callTool({ name: 'git_panel_open', arguments: { workspace: repo, tab: 'changes' } })
    assert.equal(opened.structuredContent.workspace, repo)
    assert.equal(opened.structuredContent.workspaceSource, 'explicit')
    assert.equal(opened.structuredContent.initialTab, 'changes')
    assert.deepEqual(opened.structuredContent.recentWorkspaces, [repo])
    assert.ok(JSON.stringify(opened).length < 1024 * 1024)

    // app_snapshot on the temp repo
    const snap = await client.callTool({ name: 'app_snapshot', arguments: { workspace: repo, request: { sessionId: repo } } })
    assert.notEqual(snap.isError, true)
    assert.equal(snap.structuredContent.ok, true, JSON.stringify(snap.structuredContent).slice(0, 400))
    const value = snap.structuredContent.value
    assert.equal(realpathSync(value.root), repo)
    assert.equal(value.dirty, true)
    const paths = value.changes.map((c) => c.path)
    assert.ok(paths.includes('a.txt') && paths.includes('new.txt') && paths.includes('page.html'), paths.join(','))

    // a workspace that is not absolute degrades to a typed failure, never a throw
    const bad = await client.callTool({ name: 'app_snapshot', arguments: { workspace: 'relative/dir', request: {} } })
    assert.notEqual(bad.isError, true)
    assert.equal(bad.structuredContent.ok, false)

    // state round trip
    const saved = await client.callTool({ name: 'app_save_state', arguments: { config: { defaultDiffView: 'split' }, uiPrefs: { 'gp.split': '420' } } })
    assert.equal(saved.structuredContent.ok, true)
    assert.equal(saved.structuredContent.state.config.defaultDiffView, 'split')
    const onDisk = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
    assert.equal(onDisk.config.defaultDiffView, 'split')
    assert.equal(onDisk.uiPrefs['gp.split'], '420')
    const snap2 = await client.callTool({ name: 'app_snapshot', arguments: { workspace: repo, request: { sessionId: repo } } })
    assert.equal(snap2.structuredContent.value.defaultDiffView, 'split', 'saved config reaches the snapshot')

    const pinned = await client.callTool({ name: 'app_set_workspace', arguments: { workspace: repo, pinned: true } })
    assert.equal(pinned.structuredContent.ok, true)
    assert.equal(pinned.structuredContent.pinned, true)
    const missing = await client.callTool({ name: 'app_set_workspace', arguments: { workspace: join(scratch, 'nope') } })
    assert.equal(missing.structuredContent.ok, false)

    const state = await client.callTool({ name: 'app_get_state', arguments: {} })
    assert.deepEqual(state.structuredContent.state.recentWorkspaces, [repo])
    assert.equal(state.structuredContent.state.pinnedWorkspaces[repo], true)

    // resolveOnly maps a browse-relative path to its absolute path without opening it
    // (upstream allow-lists .html for the system opener).
    const resolved = await client.callTool({ name: 'app_open_file', arguments: { workspace: repo, request: { sessionId: repo, path: 'page.html' }, resolveOnly: true } })
    assert.equal(resolved.structuredContent.ok, true, JSON.stringify(resolved.structuredContent))
    assert.equal(realpathSync(resolved.structuredContent.absolutePath), join(repo, 'page.html'))
    const escape = await client.callTool({ name: 'app_open_file', arguments: { workspace: repo, request: { sessionId: repo, path: '../outside.html' }, resolveOnly: true } })
    assert.equal(escape.structuredContent.ok, false)

    // suggest job lifecycle surfaces a typed result for unknown jobs
    const poll = await client.callTool({ name: 'app_suggest_poll', arguments: { jobId: 'missing' } })
    assert.equal(poll.structuredContent.status, 'error')
  } finally {
    await client.close()
  }
})

test('AGY_GIT_PANEL_SUGGEST=1 serves no tools and no resources (no recursion, no hang)', { timeout: 20_000 }, async () => {
  const client = await connect(baseEnv({ AGY_GIT_PANEL_SUGGEST: '1' }))
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools, [])
    const { resources } = await client.listResources()
    assert.deepEqual(resources, [])
  } finally {
    await client.close()
  }
})

test('AGY_GIT_PANEL_HTML overrides the served app.html', { timeout: 20_000 }, async () => {
  const override = join(scratch, 'override.html')
  writeFileSync(override, '<!doctype html><title>dev</title>')
  const client = await connect(baseEnv({ AGY_GIT_PANEL_HTML: override }))
  try {
    const read = await client.readResource({ uri: 'ui://agy-git-panel/app.html' })
    assert.equal(read.contents[0].text, '<!doctype html><title>dev</title>')
    assert.equal(read.contents[0].mimeType, 'text/html;profile=mcp-app')
  } finally {
    await client.close()
  }
})
