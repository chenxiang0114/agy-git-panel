#!/usr/bin/env node
/**
 * Build agy-git-panel:
 *   dist/server.mjs  Node ESM bundle of src/agy/host/server.ts (self-contained)
 *   dist/app.html    single self-contained HTML (inline JS + CSS, no external URLs)
 *
 * Upstream client adaptations happen here, at bundle time, so `src/client/*`
 * stays byte-identical to the v1.18.0 baseline:
 *   - `@deepseek-ai/dsh-client-ui-primitives` → src/agy/client/primitives-shim.tsx
 *   - free `localStorage` → `shimStorage` (src/agy/client/storage-shim.ts)
 *   - DSH ModuleLoader `require.async('./client.editor.js' | './client.mermaid.js')`
 *     → an in-bundle chunk loader: the CodeMirror editor chunk is always
 *     inlined; Mermaid is inlined only while the whole HTML stays <= 6 MiB,
 *     otherwise its chunk rejects and upstream falls back to a code block.
 */
import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const abs = (...parts) => join(root, ...parts)
const MiB = 1024 * 1024
const MERMAID_INLINE_MAX = 6 * MiB
const HTML_HARD_MAX = 10 * MiB

const CHUNKS_ID = 'agy-chunks'

/** Virtual module exporting `__agyRequireAsync`, the stand-in for DSH `require.async`. */
function chunksPlugin(withMermaid) {
  const editor = JSON.stringify(abs('src/client/editor-chunk.ts'))
  const mermaid = JSON.stringify(abs('src/client/mermaid-chunk.ts'))
  const contents = `
export function __agyRequireAsync(spec) {
  if (spec === './client.editor.js') return import(${editor})
  if (spec === './client.mermaid.js') {
    ${withMermaid
      ? `return import(${mermaid})`
      : `return Promise.resolve({ renderMermaid: () => Promise.reject(new Error('mermaid is not bundled in this build')) })`}
  }
  return Promise.reject(new Error('unknown chunk ' + spec))
}
`
  return {
    name: 'agy-chunks',
    setup(b) {
      b.onResolve({ filter: new RegExp(`^${CHUNKS_ID}$`) }, () => ({ path: CHUNKS_ID, namespace: CHUNKS_ID }))
      b.onLoad({ filter: /.*/, namespace: CHUNKS_ID }, () => ({ contents, loader: 'js', resolveDir: root }))
    },
  }
}

async function bundleApp(withMermaid) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [abs('src/agy/client/entry.tsx')],
    bundle: true,
    write: false,
    outfile: abs('dist/app.js'),
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    minify: true,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives': abs('src/agy/client/primitives-shim.tsx'),
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      localStorage: 'shimStorage',
      'require.async': '__agyRequireAsync',
    },
    inject: [abs('src/agy/client/storage-shim.ts'), CHUNKS_ID],
    plugins: [chunksPlugin(withMermaid)],
  })
  const js = result.outputFiles.find((f) => f.path.endsWith('.js'))
  if (js === undefined) throw new Error('esbuild produced no JS output')
  return js.text
}

/** Keep inline script text from closing its own tag or opening an HTML comment. */
function escapeInlineScript(js) {
  return js.replace(/<\/(script)/gi, '\\x3C/$1').replace(/<!--/g, '\\x3C!--')
}

function renderHtml(js, css) {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Git Panel</title>',
    `<style>${css.replace(/<\/(style)/gi, '<\\/$1')}</style>`,
    '</head>',
    '<body>',
    '<div id="root"></div>',
    `<script>${escapeInlineScript(js)}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

async function buildServer() {
  await build({
    absWorkingDir: root,
    entryPoints: [abs('src/agy/host/server.ts')],
    outfile: abs('dist/server.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    legalComments: 'none',
    logLevel: 'warning',
    // CJS dependencies inside the ESM bundle still call require().
    banner: { js: "import { createRequire as __agyCreateRequire } from 'node:module';\nconst require = __agyCreateRequire(import.meta.url);" },
  })
}

async function buildApp() {
  const css = await readFile(abs('src/agy/client/theme-bridge.css'), 'utf8')
  const withMermaid = renderHtml(await bundleApp(true), css)
  const withSize = Buffer.byteLength(withMermaid)
  let html = withMermaid
  let mermaid = true
  if (withSize > MERMAID_INLINE_MAX) {
    html = renderHtml(await bundleApp(false), css)
    mermaid = false
  }
  const size = Buffer.byteLength(html)
  if (size >= HTML_HARD_MAX) throw new Error(`dist/app.html is ${size} bytes (limit ${HTML_HARD_MAX})`)
  await writeFile(abs('dist/app.html'), html)
  return { size, withMermaidSize: withSize, mermaid }
}

const started = Date.now()
await mkdir(abs('dist'), { recursive: true })
await buildServer()
const app = await buildApp()
const mib = (n) => (n / MiB).toFixed(2)
process.stdout.write(
  `built dist/server.mjs + dist/app.html (${mib(app.size)} MiB; with mermaid ${mib(app.withMermaidSize)} MiB → mermaid ${app.mermaid ? 'inlined' : 'fallback to code block'}) in ${Date.now() - started} ms\n`,
)
