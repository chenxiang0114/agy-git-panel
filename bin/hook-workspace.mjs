#!/usr/bin/env node
/**
 * agy-git-panel workspace hook (SessionStart / PreInvocation).
 *
 * Records the session's working directory into
 * `${PLUGIN_DATA}/active-workspace.json` so a newly opened Git Panel can follow it.
 *
 * - Inside a nested `agy` run started by the panel's AI suggest job
 *   (`AGY_GIT_PANEL_SUGGEST=1`) it exits immediately and writes nothing.
 * - Refuses `/`, the home directory and the plugin install dir.
 * - Writes atomically (temp file + rename) and always writes `{}` to stdout
 *   before exiting (Antigravity hook I/O contract).
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

function writeAndExit() {
  let exited = false
  const done = () => {
    if (exited) return
    exited = true
    process.exit(0)
  }
  const failsafe = setTimeout(done, 150)
  failsafe.unref()
  process.stdout.on('error', done)
  try {
    process.stdout.write('{}\n', done)
  } catch {
    done()
  }
}

if (process.env.AGY_GIT_PANEL_SUGGEST === '1') {
  writeAndExit()
} else {
  const STDIN_TIMEOUT_MS = 2000
  const STDIN_MAX_BYTES = 1024 * 1024

  function realOrSelf(path) {
    try { return realpathSync(path) } catch { return path }
  }

  function isSameOrInside(dir, base) {
    return dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep)
  }

  /** Mirror of src/agy/host/workspace.ts `isAllowedAutoWorkspace` (kept dependency-free). */
  function isAllowedAutoWorkspace(dir) {
    if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\u0000')) return false
    if (!isAbsolute(dir)) return false
    const lexical = resolve(dir)
    const home = resolve(homedir())
    const plugins = join(home, '.gemini', 'config', 'plugins')
    const homes = [home, realOrSelf(home)]
    const pluginDirs = [plugins, realOrSelf(plugins)]
    for (const candidate of [lexical, realOrSelf(lexical)]) {
      if (parse(candidate).root === candidate) return false
      if (homes.includes(candidate)) return false
      if (pluginDirs.some((p) => isSameOrInside(candidate, p))) return false
    }
    return true
  }

  function toPath(value) {
    if (typeof value !== 'string' || value === '') return undefined
    if (value.startsWith('file:')) {
      try { return fileURLToPath(value) } catch { return undefined }
    }
    return value
  }

  function pick(value) {
    const path = toPath(value)
    if (path === undefined || !isAllowedAutoWorkspace(path)) return undefined
    const resolved = resolve(path)
    try { return statSync(resolved).isDirectory() ? resolved : undefined } catch { return undefined }
  }

  function pickArray(values) {
    if (!Array.isArray(values)) return undefined
    for (const item of values) {
      const hit = pick(item)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  function readStdin() {
    return new Promise((resolveRead) => {
      if (process.stdin.isTTY) { resolveRead(''); return }
      const chunks = []
      let size = 0
      const done = () => {
        clearTimeout(timer)
        process.stdin.removeAllListeners()
        process.stdin.pause()
        resolveRead(Buffer.concat(chunks).toString('utf8'))
      }
      const timer = setTimeout(done, STDIN_TIMEOUT_MS)
      process.stdin.on('data', (buf) => {
        size += buf.length
        if (size > STDIN_MAX_BYTES) { done(); return }
        chunks.push(buf)
      })
      process.stdin.on('end', done)
      process.stdin.on('error', done)
    })
  }

  function dataDir() {
    const fromEnv = process.env.PLUGIN_DATA
    if (typeof fromEnv === 'string' && fromEnv !== '' && isAbsolute(fromEnv)) return fromEnv
    return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-git-panel')
  }

  function pickProject(projectId) {
    if (typeof projectId !== 'string' || projectId === '' || projectId === 'outside-of-project') return undefined
    try {
      const file = join(homedir(), '.gemini', 'config', 'projects', `${projectId}.json`)
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const resources = Array.isArray(raw?.projectResources?.resources) ? raw.projectResources.resources : []
      for (const res of resources) {
        const hit = pick(res?.gitFolder?.folderUri)
        if (hit !== undefined) return hit
      }
    } catch {
      return undefined
    }
    return undefined
  }

  async function main() {
    const text = await readStdin()
    let payload
    try { payload = JSON.parse(text) } catch { return }
    if (payload === null || typeof payload !== 'object') return
    const workspace =
      pickArray(payload.workspacePaths)
      ?? pickArray(payload.workspace_paths)
      ?? pick(payload.workspace)
      ?? pick(payload.workspacePath)
      ?? pick(payload.workspace_path)
      ?? pick(payload.cwd)
      ?? pickProject(payload.projectId ?? payload.project_id ?? process.env.ANTIGRAVITY_PROJECT_ID)
    if (workspace === undefined) return
    const dir = dataDir()
    const file = join(dir, 'active-workspace.json')
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmp, JSON.stringify({ workspace, updatedAt: new Date().toISOString() }) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch { /* never created */ }
    }
  }

  main().then(writeAndExit, writeAndExit)
}
