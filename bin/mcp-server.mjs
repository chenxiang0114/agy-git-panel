#!/usr/bin/env node
/**
 * agy-git-panel MCP server launcher (stdio).
 *
 *   node bin/mcp-server.mjs --data-dir ${PLUGIN_DATA}
 *
 * Loads the bundled `dist/server.mjs` (built by `npm run build`).
 *
 * Recursion guard: inside a nested `agy` run started by the panel's AI suggest
 * job (`AGY_GIT_PANEL_SUGGEST=1`) this starts a minimal server with no tools
 * and no resources, so the nested session can never open a panel or start
 * another suggest job.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const GUARD = process.env.AGY_GIT_PANEL_SUGGEST === '1'

/** `--data-dir <dir>` or `--data-dir=<dir>`; an unexpanded `${...}` placeholder is ignored. */
function parseDataDir(argv) {
  let value
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--data-dir') value = argv[i + 1]
    else if (arg.startsWith('--data-dir=')) value = arg.slice('--data-dir='.length)
  }
  if (typeof value === 'string' && value !== '' && !value.includes('${') && isAbsolute(value)) return value
  const fromEnv = process.env.PLUGIN_DATA
  if (typeof fromEnv === 'string' && fromEnv !== '' && isAbsolute(fromEnv)) return fromEnv
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-git-panel')
}

const serverPath = fileURLToPath(new URL('../dist/server.mjs', import.meta.url))
if (!existsSync(serverPath)) {
  process.stderr.write('agy-git-panel: dist/server.mjs is missing; run `npm run build` in the plugin directory\n')
  process.exit(1)
}

const mod = await import(pathToFileURL(serverPath).href)

// The stdio transport does not exit on its own when the host closes the pipe.
process.stdin.on('close', () => process.exit(0))

if (GUARD) {
  await mod.startSuggestGuardServer()
} else {
  await mod.startAgyGitServer({ dataDir: parseDataDir(process.argv.slice(2)) })
}
