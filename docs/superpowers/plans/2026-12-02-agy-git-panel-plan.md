# agy-git-panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port `xbzbing/dsh-git-panel` (v1.18.0, MIT) to an Antigravity-native plugin and MCP App (`agy-git-panel`) at `/Users/chenbiao/Documents/MyCode/agy-git-panel`, symlinked into `~/.gemini/config/plugins/agy-git-panel`.

**Architecture:** Keep upstream `src/host/*` (minus DSH Cordis entrypoint `index.ts`) and `src/client/*` intact as the Git engine and React UI, wrapped by a thin `src/agy/` adapter layer: Node MCP server + stdio launcher, Node `SubprocessLike`, persistent `${PLUGIN_DATA}/state.json`, isolated headless `agy` CLI suggest jobs, esbuild-aliased `@deepseek-ai/dsh-client-ui-primitives` + `localStorage` shims, Antigravity theme bridge, and single-file HTML bundle (`dist/app.html`).

**Tech Stack:** TypeScript, React 18, Node.js `>=22.19`, esbuild, `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, CodeMirror 6, `node:test`, Playwright (`playwright-core`).

**Spec:** `docs/superpowers/specs/2026-12-02-agy-git-panel-design.md`

## Global Constraints

- **Upstream baseline & MIT compliance:** Baseline is `xbzbing/dsh-git-panel` `v1.18.0` (`7c6b1581eefca2339aaea51c2ec6456cc4ac6458`). Preserve `Copyright (c) 2026 xbzbing` in `LICENSE` and credit upstream in `README.md`. Document any touched upstream file in `UPSTREAM_DIFF.md`.
- **GitHub remote constraint:** Target remote when pushing later is `https://github.com/chenxiang0114/agy-git-panel` (personal account). **Never** add or push to any `ihzxy` org remote.
- **MCP App limits:** `ui://agy-git-panel/app.html` MUST use MIME `text/html;profile=mcp-app`, be a single self-contained HTML `< 10 MiB` (`<= 6 MiB` threshold for optional Mermaid inclusion) with zero external `<script>`/`<link>` URLs, and never rely on `localStorage` for persistence.
- **Concurrency & payload limits:** Client `rpc-bridge.ts` MUST cap in-flight `app.callServerTool` calls at `<= 3` (leaving headroom under Antigravity's 4-call cap) with interactive writes prioritized over background polling. `git_panel_open` MUST return `< 1 MiB` bootstrap metadata.
- **Security & recursion guard:** Never use shell interpolation (`shell: false`) in subprocesses; never pass `--dangerously-skip-permissions` to `agy`; inject `AGY_GIT_PANEL_SUGGEST=1` so `bin/mcp-server.mjs` and `bin/hook-workspace.mjs` exit cleanly without recursion. Reject `/`, `os.homedir()`, and `~/.gemini/config/plugins/*` during automatic workspace resolution.

## Review Focus

1. **`AGY_GIT_PANEL_SUGGEST=1` recursion guard:** When `agy` CLI spawns inside `agy-llm.ts`, Antigravity plugins/hooks load again; `bin/mcp-server.mjs` and `bin/hook-workspace.mjs` must exit early without starting servers or writing `active-workspace.json`. Covered in **Task 2** (`hook-workspace` test) & **Task 4** (`mcp-server` test).
2. **Corrupt `state.json` / `active-workspace.json` recovery:** Truncated or invalid JSON on disk must fall back cleanly to defaults without throwing or crashing MCP startup. Covered in **Task 2** (`host-core.test.mjs`).
3. **Dangerous root rejection (`/`, `~`, plugin dir):** Automatic workspace resolution (`roots/list`, hook, recent) must reject `/`, `os.homedir()`, and plugin install paths rather than running git against the whole disk. Covered in **Task 2** (`host-core.test.mjs`).
4. **RPC concurrency queue (`<= 3`) & priority preemption:** Bursting > 4 simultaneous calls (e.g., polling + user click + save state) must never exceed 3 in-flight calls and must run interactive calls before queued polls. Covered in **Task 4** (`bundle.test.mjs` / `rpc-bridge` unit test).
5. **`global` surface capability gating:** When `app.getHostCapabilities()` omits `message` and `updateModelContext` (global sidebar view), inline review send/quote and AI chat fallback controls must hide or degrade cleanly without throwing. Covered in **Task 5** (`ui-smoke.test.mjs`).

---

### Task 1: Repository Scaffold & Upstream v1.18.0 Baseline Import

**Files:**
- Create: `package.json`, `tsconfig.json`, `plugin.json`, `mcp_config.json`, `hooks.json`, `assets/logo.svg`, `LICENSE`, `README.md`, `UPSTREAM_DIFF.md`, `.gitignore`
- Import (from `xbzbing/dsh-git-panel` `7c6b1581eefca2339aaea51c2ec6456cc4ac6458`): `src/host/*` (excluding `index.ts`), `src/client/*`, `locale/*.json`, `icon.svg`

**Interfaces:**
- Consumes: GitHub tarball/archive of `xbzbing/dsh-git-panel@7c6b1581eefca2339aaea51c2ec6456cc4ac6458`.
- Produces: Clean Node ESM workspace with `npm install` completed, `src/host/*` and `src/client/*` present, valid `plugin.json` (`name: "agy-git-panel"`), `mcp_config.json` (`${PLUGIN_ROOT}/bin/mcp-server.mjs`, `--data-dir`, `${PLUGIN_DATA}`), and `hooks.json` (`SessionStart`, `PreInvocation`).

- [ ] **Step 1: Download and extract upstream `src/host/`, `src/client/`, `locale/`, `icon.svg`, and `LICENSE` from `7c6b1581eefca2339aaea51c2ec6456cc4ac6458`**

Download archive via `gh api repos/xbzbing/dsh-git-panel/tarball/7c6b1581eefca2339aaea51c2ec6456cc4ac6458` into a temp dir, copy `src/host/` (excluding `src/host/index.ts`), `src/client/`, `locale/`, `icon.svg` -> `assets/logo.svg`, and `LICENSE` into `/Users/chenbiao/Documents/MyCode/agy-git-panel/`.

- [ ] **Step 2: Create `LICENSE`, `README.md`, `UPSTREAM_DIFF.md`, `.gitignore`, `plugin.json`, `mcp_config.json`, `hooks.json`, `package.json`, and `tsconfig.json`**

Ensure:
- `LICENSE` retains `Copyright (c) 2026 xbzbing` and appends `Copyright (c) 2026 chenxiang0114`.
- `package.json` includes `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `react` (`18.3.1`), `react-dom` (`18.3.1`), `@codemirror/*`, `@lezer/highlight`, `yaml`, `mermaid`, `esbuild`, `typescript`, `playwright-core`, `@types/node`, `@types/react`, `@types/react-dom`.
- `.gitignore` ignores `node_modules/`, `dist/`, `lib/`, `.DS_Store`.
- `plugin.json` has `"name": "agy-git-panel"`, `"displayName": "Git Panel"`, `"logo": "assets/logo.svg"`, and 3 `suggestedPrompts`.
- `mcp_config.json` configures server `"git-panel"` running `node` with `["${PLUGIN_ROOT}/bin/mcp-server.mjs", "--data-dir", "${PLUGIN_DATA}"]`.
- `hooks.json` configures `SessionStart` and `PreInvocation` calling `node ./bin/hook-workspace.mjs` (`timeout: 5`).

- [ ] **Step 3: Install dependencies and verify baseline files**

Run: `cd /Users/chenbiao/Documents/MyCode/agy-git-panel && npm install`
Expected: `node_modules/` installed with exit code 0, `src/host/core.ts` and `src/client/Panel.tsx` present, `src/host/index.ts` absent.

- [ ] **Step 4: Commit scaffold and upstream baseline**

```bash
git add -A && git commit -m "chore: import dsh-git-panel v1.18.0 baseline and plugin scaffold"
```

---

### Task 2: Host Core Adapters (`Subprocess`, `StateStore`, `WorkspaceResolver`, `AgyLlm`, `Hook`)

**Files:**
- Create: `src/agy/host/subprocess.ts`
- Create: `src/agy/host/state-store.ts`
- Create: `src/agy/host/workspace.ts`
- Create: `src/agy/host/agy-llm.ts`
- Create: `bin/hook-workspace.mjs`
- Test: `test/agy/host-core.test.mjs`

**Interfaces:**
- Consumes: `SubprocessLike` (`src/host/git.ts`), `SnapshotDeps` / `GitPanelConfig` / `DEFAULT_CONFIG` (`src/host/core.ts`), `LlmFace` / `AgentDefaultModelFace` (`src/host/llm-face.ts`), `createFsDeps` (`src/host/fs-deps.ts`), `createGitRunner` (`src/host/git.ts`), `runSuggest` (`src/host/suggest.ts`).
- Produces:
  - `createNodeSubprocess(): SubprocessLike`
  - `StateStore`: `load(): Promise<PersistedState>`, `save(patch: Partial<PersistedState>): Promise<PersistedState>`, `touchWorkspace(workspace: string): Promise<PersistedState>`
  - `PersistedState`: `{ config: GitPanelConfig; uiPrefs: Record<string, unknown>; recentWorkspaces: string[]; pinnedWorkspaces: Record<string, boolean> }`
  - `WorkspaceResolutionSource = 'explicit' | 'roots' | 'hook' | 'recent' | 'none'`
  - `resolveInitialWorkspace(opts: { explicit?: string; listRoots?: () => Promise<string[]>; dataDir: string; state: PersistedState }): Promise<{ workspace: string; source: WorkspaceResolutionSource }>`
  - `isAllowedAutoWorkspace(dir: string): boolean`
  - `createSnapshotDepsForWorkspace(opts: { workspace: string; config: GitPanelConfig; subprocess: SubprocessLike; worktreeCache: Map<string, unknown>; codeWorkspaceCache: Map<string, unknown> }): SnapshotDeps`
  - `SuggestJobStatus = 'running' | 'done' | 'error' | 'cancelled'`
  - `createSuggestManager(opts: { agyBin?: string; subprocess: SubprocessLike; getConfig: () => GitPanelConfig })`: `{ listModels(force?: boolean): Promise<ModelEntry[]>; start(req: GitSuggestRequest & { workspace: string }): { jobId: string }; poll(jobId: string): SuggestJobSnapshot; cancel(jobId: string): { ok: boolean } }`

- [ ] **Step 1: Write failing tests in `test/agy/host-core.test.mjs`**

Cover all 5 behaviors including Review Focus items 1–3:
1. `createNodeSubprocess`: argv execution without shell (`$(echo pwn)` stays literal), stdout/stderr `maxBytes` truncation sets `lossy: true`, `AbortSignal` kills child and resolves.
2. `StateStore`: atomic write + reload, **corrupt `state.json` recovery** (returns defaults without throwing), `recentWorkspaces` deduplication & cap (10).
3. `WorkspaceResolver`: priority order `explicit > roots > hook > recent > none`, lazy `roots/list` 1000ms timeout fallback, **rejects `/`, `os.homedir()`, and `~/.gemini/config/plugins/*` in auto resolution**.
4. `AgyLlm` / `SuggestManager`: mock `agy` binary emitting `stream-json` transitions `running -> done` with generated text; `cancel(jobId)` transitions to `cancelled` and kills process; missing/failing `agy` returns `error` with `code: 'llm-unavailable'` and `promptPreview`; **verifies `AGY_GIT_PANEL_SUGGEST=1` is set in child env and `--dangerously-skip-permissions` is never passed**.
5. `bin/hook-workspace.mjs`: writes `active-workspace.json` from stdin payload, and **exits cleanly with no file write when `AGY_GIT_PANEL_SUGGEST=1`**.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/agy/host-core.test.mjs`
Expected: FAIL (modules do not exist yet).

- [ ] **Step 3: Implement `subprocess.ts`, `state-store.ts`, `workspace.ts`, `agy-llm.ts`, and `bin/hook-workspace.mjs`**

Key implementation rules:
- `subprocess.ts`: `spawn(argv[0], argv.slice(1), { cwd, shell: false, stdio: [...] })`, enforce `maxBytes` + optional `spill`, handle `signal` abort with `SIGTERM` -> `graceMs` -> `SIGKILL`.
- `state-store.ts`: write to `${file}.tmp.${process.pid}.${Date.now()}` then `rename()`; on `JSON.parse` error return safe defaults.
- `workspace.ts`: `isAllowedAutoWorkspace` checks `resolved !== '/'`, `resolved !== os.homedir()`, and not inside `~/.gemini/config/plugins`. `resolveInitialWorkspace` races `listRoots()` against `1000ms` timer.
- `agy-llm.ts`: spawns `agy` in an empty temp dir (`mkdtempSync(join(os.tmpdir(), 'agy-git-suggest-'))`, cleaned up in `finally`) with `['--mode', 'plan', '--sandbox', '--disable-slash-commands', '--effort', 'low', '--print-timeout', '45s', '--output-format', 'stream-json', ...modelArgs, '-p=' + prompt]`, `env: { ...process.env, AGY_GIT_PANEL_SUGGEST: '1' }`. Implements `LlmFace.stream()` and wraps `runSuggest()` in async job manager.
- `bin/hook-workspace.mjs`: if `process.env.AGY_GIT_PANEL_SUGGEST === '1'`, exit 0 immediately; otherwise parse stdin JSON (`cwd` / `workspace`), validate via `isAllowedAutoWorkspace`, atomically update `${dataDir}/active-workspace.json`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/agy/host-core.test.mjs`
Expected: All tests PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/agy/host/ bin/hook-workspace.mjs test/agy/host-core.test.mjs
git commit -m "feat(host): add Node subprocess, state store, workspace resolver, hook, and agy suggest manager"
```

---

### Task 3: Client Shims (`ThemeBridge`, `StorageShim`, `PrimitivesShim`, `ContextMenu`)

**Files:**
- Create: `src/agy/client/theme-bridge.css`
- Create: `src/agy/client/storage-shim.ts`
- Create: `src/agy/client/primitives-shim.tsx`
- Create: `src/agy/client/context-menu.tsx`
- Test: `test/agy/client-shims.test.mjs`

**Interfaces:**
- Consumes: `src/client/primitives.d.ts`, `src/client/menu-types.ts`.
- Produces:
  - `theme-bridge.css`: maps all 14 `--dsw-*` CSS vars to Antigravity `--color-*` / `--font-sans` with light/dark fallbacks.
  - `storage-shim.ts`: `hydrateStorage(prefs: Record<string, unknown>, onSave: (next: Record<string, unknown>) => void): void` and `shimStorage: Storage` (`getItem`, `setItem`, `removeItem`) with 300ms debounced persistence callback.
  - `primitives-shim.tsx`: exports every symbol declared in `src/client/primitives.d.ts` (`SegmentedTabs`, `SegmentedControl`, `Menu`, `MenuItemButton`, `Tooltip`, `StateDot`, `MarkdownText`, `FileTypeIcon`, `useCodeHighlighter`, `languageForPath`, `writeClipboard`, `IconChevronDownOutlineRegular`, `IconFilesDiffOutlineRegular`, `IconCompareSplitOutlineRegular`, `IconFolderCloseRegular`, `IconFolderOpenRegular`).
  - `context-menu.tsx`: `ContextMenuProvider`, `createContextMenusService(): ContextMenusService`, `useAgyContextMenu: UseContextMenu` (renders positioned floating menu on right-click, supports submenus, separators, danger styling, Escape/outside-click close).

- [ ] **Step 1: Write failing tests in `test/agy/client-shims.test.mjs`**

Verify:
1. `storage-shim.ts`: `hydrateStorage` populates initial keys, `setItem` updates in-memory map immediately and invokes `onSave` once after 300ms debounce, `removeItem` deletes key.
2. `primitives-shim.tsx`: `languageForPath('foo.ts')` -> `'typescript'`, `useCodeHighlighter` / highlight helper returns `HighlightSpan[][]`, and every symbol name in `src/client/primitives.d.ts` is exported.
3. `context-menu.tsx`: `createContextMenusService().register(...)` resolves synchronous & async contributions sorted by `order` and `dispose()` removes them cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/agy/client-shims.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement `theme-bridge.css`, `storage-shim.ts`, `primitives-shim.tsx`, and `context-menu.tsx`**

Note: In `primitives-shim.tsx`, implement `useCodeHighlighter` using `@codemirror/language` / `@codemirror/legacy-modes` + `@lezer/highlight` (zero external runtime), and `MarkdownText` using safe React rendering (no `dangerouslySetInnerHTML` on untrusted HTML, preserving ADR-0015 security boundary).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/agy/client-shims.test.mjs`
Expected: All tests PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/agy/client/theme-bridge.css src/agy/client/storage-shim.ts src/agy/client/primitives-shim.tsx src/agy/client/context-menu.tsx test/agy/client-shims.test.mjs
git commit -m "feat(client): add Antigravity theme bridge, storage shim, UI primitives, and context menu service"
```

---

### Task 4: MCP Server, Client Entry, Concurrency Queue, WorkspaceBar, SettingsModal & Single-File Build

**Files:**
- Create: `src/agy/host/server.ts`
- Create: `bin/mcp-server.mjs`
- Create: `src/agy/client/rpc-bridge.ts`
- Create: `src/agy/client/agy-ctx.ts`
- Create: `src/agy/client/WorkspaceBar.tsx`
- Create: `src/agy/client/SettingsModal.tsx`
- Create: `src/agy/client/entry.tsx`
- Create: `build.mjs`
- Test: `test/agy/mcp-server.test.mjs`
- Test: `test/agy/bundle.test.mjs`

**Interfaces:**
- Consumes: Task 2 (`subprocess`, `state-store`, `workspace`, `agy-llm`), Task 3 (`theme-bridge.css`, `storage-shim`, `primitives-shim`, `context-menu`), upstream `src/host/*` (`core`, `queries`, `actions`, `flow-ops`, `open-file`, `write-file`, `version`, `types`), upstream `src/client/Panel.tsx` & `locales`.
- Produces:
  - `build.mjs`: outputs `dist/server.mjs`, `dist/app.html` (single self-contained HTML via esbuild aliases for `@deepseek-ai/dsh-client-ui-primitives`, `./editor-chunk.js`, `./mermaid-chunk.js`, and `localStorage` banner/define), and `test` bundles.
  - `src/agy/host/server.ts`: `createAgyGitServer(opts)` registering `ui://agy-git-panel/app.html`, `git_panel_open`, and all 13 `app_*` tools.
  - `src/agy/client/rpc-bridge.ts`: `createRpcBridge(app, getWorkspace): GitPanelRemote & AgyHostBridge` with `maxConcurrent = 3` priority semaphore (`interactive` > `poll`).

- [ ] **Step 1: Write failing tests in `test/agy/mcp-server.test.mjs` and `test/agy/bundle.test.mjs`**

Test:
1. `mcp-server.test.mjs`: spawns `bin/mcp-server.mjs` over stdio, checks `initialize -> tools/list` (only `git_panel_open` is model-visible; 13 `app_*` tools have `_meta.ui.visibility: ["app"]`), `resources/list` + `resources/read` (`ui://agy-git-panel/app.html`, MIME `text/html;profile=mcp-app`), `git_panel_open({})` returns `< 1 MiB` JSON, `app_snapshot` on a temp git repo succeeds; spawns with `AGY_GIT_PANEL_SUGGEST=1` and verifies empty tools list / no hang.
2. `bundle.test.mjs`: tests `RpcQueue` (**burst 8 calls -> max active never exceeds 3, interactive call jumps ahead of queued polls**, Review Focus #4), and verifies `dist/app.html` exists, `< 10 MiB`, contains zero `http://` or `https://` `<script>`/`<link>` tags.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/agy/mcp-server.test.mjs test/agy/bundle.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement `server.ts`, `bin/mcp-server.mjs`, `rpc-bridge.ts`, `agy-ctx.ts`, `WorkspaceBar.tsx`, `SettingsModal.tsx`, `entry.tsx`, and `build.mjs`**

Key details:
- In `build.mjs`: use esbuild plugin/aliases so upstream `src/client/*` imports of `@deepseek-ai/dsh-client-ui-primitives` resolve to `src/agy/client/primitives-shim.tsx`, and `localStorage` references inside `Panel.tsx` / `resizable.ts` resolve cleanly to `shimStorage`. Check Mermaid bundle size: if `dist/app.html` with Mermaid `<= 6 MiB`, include it; otherwise alias `mermaid-chunk` to a lightweight code-block fallback.
- In `entry.tsx`: instantiate `App`, register `ontoolinput`, `ontoolresult`, `onhostcontextchanged` **before** `await app.connect()`, sync theme variables (`applyDocumentTheme`, `applyHostStyleVariables`), hydrate `storage-shim`, render `<ContextMenuProvider>` + `<WorkspaceBar>` + upstream `<Panel>` + `<SettingsModal>` + review comment bar (`app.updateModelContext` / `app.sendMessage` gated on `app.getHostCapabilities()`).
- In `agy-ctx.ts`: intercept `openFile` to try `com.google.antigravity/toggle-aux-pane` (`tabType: 'fileView'`) first and fall back to `app_open_file`; when `app_suggest` returns `llm-unavailable` with `promptPreview`, expose a 1-click **"发送到当前对话生成"** action when `capabilities.message` is present.

- [ ] **Step 4: Build and run tests**

Run: `node build.mjs && npm run typecheck && node --test test/agy/host-core.test.mjs test/agy/client-shims.test.mjs test/agy/mcp-server.test.mjs test/agy/bundle.test.mjs`
Expected: Build succeeds (`dist/app.html < 10 MiB`), typecheck exits 0, all unit tests PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add build.mjs bin/mcp-server.mjs src/agy/ test/agy/mcp-server.test.mjs test/agy/bundle.test.mjs
git commit -m "feat: add MCP server, client entry, RPC concurrency queue, WorkspaceBar, SettingsModal, and single-file build"
```

---

### Task 5: Headless Playwright UI Smoke Test & Live Antigravity Plugin Integration

**Files:**
- Create: `test/agy/ui-smoke.test.mjs`
- Symlink: `~/.gemini/config/plugins/agy-git-panel -> /Users/chenbiao/Documents/MyCode/agy-git-panel`

**Interfaces:**
- Consumes: `dist/app.html`, `dist/server.mjs` (or mock MCP App host bridge in Playwright).
- Produces: Passing headless UI smoke test covering Review Focus #5 (`global` capability gating) + live registered plugin in Antigravity.

- [ ] **Step 1: Write `test/agy/ui-smoke.test.mjs`**

Using `playwright-core` (Chromium headless), mount `dist/app.html` inside a mock `postMessage` MCP App host harness backed by a real temp git repo + `createAgyGitServer`, and verify:
1. Initial render shows Git Overview / Changes / Files tabs without console/page errors.
2. Switching tabs (Changes -> Files -> Overview), toggling diff view, adding an inline review comment (verifies `ui/update-model-context` JSON-RPC message sent to host).
3. Opening Settings modal (⚙️), changing `diffViewMode`, saving -> `app_save_state` persists to disk.
4. Switching host context `theme: 'dark'` -> `theme: 'light'` updates `document.documentElement` theme & CSS variables.
5. **Global view capability gating (Review Focus #5)**: boot with `hostCapabilities: { serverTools: {} }` (no `message`, no `updateModelContext`) and verify send-to-chat / quote buttons are hidden/disabled and no uncaught errors occur.

- [ ] **Step 2: Run full test suite**

Run: `node --test test/agy/*.test.mjs`
Expected: All tests in `host-core`, `client-shims`, `mcp-server`, `bundle`, and `ui-smoke` PASS.

- [ ] **Step 3: Symlink plugin and verify live discovery in Antigravity**

```bash
ln -sfn /Users/chenbiao/Documents/MyCode/agy-git-panel ~/.gemini/config/plugins/agy-git-panel
curl -sf -H "Content-Type: application/json" \
  -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
  -d '{"serverName": "agy-git-panel_git-panel"}' \
  "http://${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
```
Verify via `lsrpc GetAllPlugins '{}'` (filtered with `jq`) that `agy-git-panel` appears enabled with MCP server `git-panel` and hooks.

- [ ] **Step 4: Commit Task 5**

```bash
git add test/agy/ui-smoke.test.mjs
git commit -m "test(e2e): add Playwright headless UI smoke test for agy-git-panel"
```
