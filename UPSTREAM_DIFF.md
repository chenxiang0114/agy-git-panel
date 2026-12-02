# Upstream Diff Log

- **Upstream Repository:** `https://github.com/xbzbing/dsh-git-panel`
- **Baseline Version:** `v1.18.0`
- **Baseline Commit:** `7c6b1581eefca2339aaea51c2ec6456cc4ac6458`

## Excluded Upstream Entrypoints
- `src/host/index.ts` (DSH Cordis + typert gateway entrypoint; replaced by `src/agy/host/server.ts`)
- `src/client/index.ts` (DSH Cordis slot registration; replaced by `src/agy/client/entry.tsx`)

## Modifications to Upstream Files
None at baseline import. Any subsequent minimal adaptations required during integration will be recorded below with rationale.

- **MCP server / client entry / single-file build (Task 4):** still **no source edits** under `src/host/*` or `src/client/*`. All adaptations happen at bundle time in `build.mjs`:
  - `@deepseek-ai/dsh-client-ui-primitives` → esbuild `alias` to `src/agy/client/primitives-shim.tsx`.
  - Free `localStorage` references (`Panel.tsx`, `resizable.ts`) → esbuild `define` to `shimStorage`, provided by `inject` of `src/agy/client/storage-shim.ts` (preferences persist to `${PLUGIN_DATA}/state.json` via `app_save_state`).
  - DSH ModuleLoader `require.async('./client.editor.js' | './client.mermaid.js')` (`FileEditor.tsx`, `MermaidFigure.tsx`) → esbuild `define` of `require.async` to an injected in-bundle loader: `src/client/editor-chunk.ts` (CodeMirror 6 + `yaml`) is always inlined; `src/client/mermaid-chunk.ts` is inlined only while the whole `dist/app.html` stays `<= 6 MiB`, otherwise its chunk rejects and upstream `MermaidFigure` falls back to a plain code block. At this baseline the Mermaid build measures ~7.3 MiB, so the fallback ships (~2.2 MiB HTML).
  - Upstream `src/host/index.ts` wiring (`snapshot` / `run` / `query` / `version` / `openFile` / `writeFile`) is re-expressed in `src/agy/host/server.ts`; `suggest` runs through the async agy job manager (`src/agy/host/agy-llm.ts`).
