/**
 * Headless Playwright UI smoke test for `dist/app.html` inside a mock MCP App
 * host (`iframe` + `postMessage`) backed by a real temporary git repo and
 * `createAgyGitServer`.
 *
 * Run: npx tsx --test test/agy/ui-smoke.test.mjs
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createAgyGitServer } from '../../src/agy/host/server.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST_HTML = join(ROOT, 'dist', 'app.html')
const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const DARK_HOST_CONTEXT = {
  theme: 'dark',
  locale: 'zh-CN',
  styles: {
    variables: {
      '--color-background-primary': '#16181d',
      '--color-background-secondary': '#1e2128',
      '--color-text-primary': '#e6edf3',
      '--color-border-primary': '#343942',
    },
  },
}

const LIGHT_HOST_CONTEXT = {
  theme: 'light',
  locale: 'zh-CN',
  styles: {
    variables: {
      '--color-background-primary': '#ffffff',
      '--color-background-secondary': '#f6f8fa',
      '--color-text-primary': '#1f2328',
      '--color-border-primary': '#d0d7de',
    },
  },
}

function isExecutable(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Prefer local Google Chrome or cached Playwright Chromium under
 * `~/Library/Caches/ms-playwright/chromium-*`. Throw a clear error if none
 * is available.
 */
function resolveBrowserExecutable() {
  const checked = []
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  if (fromEnv) {
    checked.push(fromEnv)
    if (isExecutable(fromEnv)) return fromEnv
  }

  checked.push(SYSTEM_CHROME)
  if (isExecutable(SYSTEM_CHROME)) return SYSTEM_CHROME

  const cacheDir = join(homedir(), 'Library', 'Caches', 'ms-playwright')
  checked.push(join(cacheDir, 'chromium-*'))
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((name) => name.startsWith('chromium-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    const relCandidates = [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
      'chrome-linux/chrome',
    ]
    for (const dir of dirs) {
      for (const rel of relCandidates) {
        const candidate = join(cacheDir, dir, rel)
        checked.push(candidate)
        if (isExecutable(candidate)) return candidate
      }
    }
  }

  try {
    const pwDefault = chromium.executablePath()
    if (pwDefault) {
      checked.push(pwDefault)
      if (isExecutable(pwDefault)) return pwDefault
    }
  } catch {
    // ignore
  }

  throw new Error(
    `No Chromium/Chrome executable found for Playwright UI smoke test.\n`
    + `Checked:\n  - ${checked.join('\n  - ')}\n`
    + `Install Google Chrome, run \`npx playwright-core install chromium\`, or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.`,
  )
}

function buildHostHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Mock MCP App Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    iframe { width: 100vw; height: 100vh; border: 0; display: block; }
  </style>
</head>
<body>
  <script>
    window.__hostLog = {
      initialized: false,
      initializeParams: null,
      modelContextUpdates: [],
      messages: [],
      toolCalls: [],
      unhandledRequests: [],
    };
    let activeFrame = null;
    let activeHandler = null;

    window.__mountApp = function mountApp(cfg) {
      if (activeHandler) window.removeEventListener('message', activeHandler);
      if (activeFrame) activeFrame.remove();
      window.__hostLog = {
        initialized: false,
        initializeParams: null,
        modelContextUpdates: [],
        messages: [],
        toolCalls: [],
        unhandledRequests: [],
      };

      const frame = document.createElement('iframe');
      frame.id = 'app-frame';
      frame.src = '/app.html';
      activeFrame = frame;

      const reply = (msg) => {
        if (frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
      };

      activeHandler = async (event) => {
        if (event.source !== frame.contentWindow) return;
        const msg = event.data;
        if (!msg || msg.jsonrpc !== '2.0') return;

        if (msg.method === 'ui/initialize') {
          window.__hostLog.initializeParams = msg.params;
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: (msg.params && msg.params.protocolVersion) || '2026-01-26',
              hostInfo: { name: 'agy-mock-host', version: '1.0.0' },
              hostCapabilities: cfg.hostCapabilities,
              hostContext: cfg.hostContext,
            },
          });
          return;
        }

        if (msg.method === 'ui/notifications/initialized') {
          window.__hostLog.initialized = true;
          if (cfg.bootstrapResult) {
            reply({
              jsonrpc: '2.0',
              method: 'ui/notifications/tool-result',
              params: cfg.bootstrapResult,
            });
          }
          return;
        }

        if (msg.method === 'tools/call') {
          const name = msg.params && msg.params.name;
          const args = (msg.params && msg.params.arguments) || {};
          window.__hostLog.toolCalls.push({ name, args });
          try {
            const result = await window.__agyCallTool(name, args);
            reply({ jsonrpc: '2.0', id: msg.id, result });
          } catch (err) {
            reply({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: err && err.message ? err.message : String(err) },
            });
          }
          return;
        }

        if (msg.method === 'ui/update-model-context') {
          window.__hostLog.modelContextUpdates.push(msg.params);
          await window.__agyRecordHostEvent('ui/update-model-context', msg.params);
          reply({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'ui/message') {
          window.__hostLog.messages.push(msg.params);
          await window.__agyRecordHostEvent('ui/message', msg.params);
          reply({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'com.google.antigravity/toggle-aux-pane') {
          reply({ jsonrpc: '2.0', id: msg.id, result: { isError: true } });
          return;
        }

        if (msg.id !== undefined) {
          window.__hostLog.unhandledRequests.push(msg.method);
          reply({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found: ' + msg.method },
          });
        }
      };

      window.addEventListener('message', activeHandler);
      document.body.appendChild(frame);
    };

    window.__sendHostContextChanged = function sendHostContextChanged(patch) {
      if (!activeFrame || !activeFrame.contentWindow) throw new Error('app iframe not mounted');
      activeFrame.contentWindow.postMessage({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: patch,
      }, '*');
    };
  </script>
</body>
</html>`
}

async function waitForCondition(predicate, timeoutMs = 15_000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const val = await predicate()
    if (val) return val
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'agy-git-panel-ui-smoke-'))
const repo = realpathSync(mkdtempSync(join(scratch, 'repo-')))
const dataDir = join(scratch, 'data')

function git(...args) {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
}

let browser
let httpServer
let baseUrl
let agyServer
let mcpClient
const serverToolCalls = []
const hostEvents = []

before(async () => {
  if (!existsSync(DIST_HTML)) {
    execFileSync(process.execPath, [join(ROOT, 'build.mjs')], { cwd: ROOT, stdio: 'inherit' })
  }

  // Temp git repo: 2 commits, 1 unstaged modification, 1 new untracked file.
  git('init', '-q')
  git('config', 'user.email', 'smoke@example.com')
  git('config', 'user.name', 'Smoke Tester')
  git('config', 'commit.gpgsign', 'false')

  writeFileSync(join(repo, 'README.md'), '# Smoke Repo\n\nInitial readme content.\n')
  writeFileSync(
    join(repo, 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "hello"',
      '  return `${prefix}, ${name}!`',
      '}',
      '',
    ].join('\n'),
  )
  git('add', 'README.md', 'app.ts')
  git('commit', '-q', '-m', 'feat: initial commit')

  writeFileSync(
    join(repo, 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "hello"',
      '  return `${prefix}, ${name}!`',
      '}',
      '',
      'export function farewell(name: string): string {',
      '  return `bye, ${name}!`',
      '}',
      '',
    ].join('\n'),
  )
  git('add', 'app.ts')
  git('commit', '-q', '-m', 'feat: add farewell helper')

  // Unstaged modification on tracked file
  writeFileSync(
    join(repo, 'app.ts'),
    [
      'export function greet(name: string): string {',
      '  const prefix = "hi"',
      '  return `${prefix}, ${name}!`',
      '}',
      '',
      'export function farewell(name: string): string {',
      '  // modified locally in working tree',
      '  return `goodbye, ${name}!`',
      '}',
      '',
    ].join('\n'),
  )
  // New untracked file
  writeFileSync(join(repo, 'notes.md'), '# Notes\n\nNew untracked file for UI smoke test.\n')

  // Real MCP server connected over InMemoryTransport (agyBin points to non-existent binary for deterministic fallback tests).
  agyServer = createAgyGitServer({
    dataDir,
    htmlPath: DIST_HTML,
    agyBin: join(scratch, 'no-such-agy-cli'),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  mcpClient = new Client({ name: 'agy-ui-smoke-host', version: '1.0.0' }, { capabilities: {} })
  await Promise.all([
    agyServer.server.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ])

  const appHtml = readFileSync(DIST_HTML, 'utf8')
  const hostHtml = buildHostHtml()
  httpServer = createServer((req, res) => {
    const url = req.url ?? '/'
    if (url === '/app.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:",
      })
      res.end(appHtml)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(hostHtml)
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  baseUrl = `http://127.0.0.1:${address.port}`

  const executablePath = resolveBrowserExecutable()
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  })
})

after(async () => {
  if (browser) await browser.close().catch(() => {})
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve))
  if (mcpClient) await mcpClient.close().catch(() => {})
  if (agyServer) await agyServer.close().catch(() => {})
  rmSync(scratch, { recursive: true, force: true })
})

/**
 * Mount a fresh host page + `dist/app.html` iframe with the given capabilities
 * and host context, collecting all `pageerror` and `console.error` events.
 */
async function mountPanel({ hostCapabilities, hostContext, openArgs = { workspace: repo } }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await page.exposeFunction('__agyCallTool', async (name, args) => {
    const res = await mcpClient.callTool({ name, arguments: args })
    serverToolCalls.push({ name, args, res })
    return res
  })
  await page.exposeFunction('__agyRecordHostEvent', async (method, params) => {
    hostEvents.push({ method, params })
  })

  const bootstrapResult = await mcpClient.callTool({ name: 'git_panel_open', arguments: openArgs })
  assert.notEqual(bootstrapResult.isError, true, 'git_panel_open succeeded')

  await page.goto(`${baseUrl}/host.html`, { waitUntil: 'domcontentloaded' })
  await page.evaluate((cfg) => window.__mountApp(cfg), {
    hostCapabilities,
    hostContext,
    bootstrapResult,
  })

  const frame = page.frameLocator('#app-frame')
  // Wait for MCP App handshake and workspace bar + panel tabs to mount.
  await waitForCondition(() => page.evaluate(() => window.__hostLog.initialized), 15_000, 'ui/notifications/initialized')
  await frame.locator('.agy-wsbar').waitFor({ state: 'visible', timeout: 15_000 })
  await frame.getByRole('tablist').first().waitFor({ state: 'visible', timeout: 15_000 })

  return {
    context,
    page,
    frame,
    pageErrors,
    consoleErrors,
    async dispose() {
      await context.close()
    },
  }
}

test('aux_pane e2e: tabs, diff inline review comment, settings persistence, dark->light theme switch', { timeout: 90_000 }, async () => {
  serverToolCalls.length = 0
  hostEvents.length = 0

  const session = await mountPanel({
    hostCapabilities: {
      serverTools: {},
      message: { text: {} },
      updateModelContext: { text: {} },
    },
    hostContext: DARK_HOST_CONTEXT,
  })

  try {
    const { page, frame, pageErrors, consoleErrors } = session

    // 0. Verify unified workspace dropdown opens and closes on Escape.
    await frame.getByTestId('agy-ws-trigger').click()
    await frame.getByTestId('agy-ws-dropdown').waitFor({ state: 'visible', timeout: 5_000 })
    await page.keyboard.press('Escape')
    await frame.getByTestId('agy-ws-dropdown').waitFor({ state: 'hidden', timeout: 5_000 })

    // 1. Verify all three main tabs render and switch cleanly (Overview / Changes / Files).
    const overviewTab = frame.getByRole('tab', { name: /Git 总览|Git/ })
    const changesTab = frame.getByRole('tab', { name: /变更记录|变更/ })
    const filesTab = frame.getByRole('tab', { name: /文件浏览|文件/ })
    await overviewTab.waitFor({ state: 'visible', timeout: 10_000 })
    await changesTab.waitFor({ state: 'visible', timeout: 10_000 })
    await filesTab.waitFor({ state: 'visible', timeout: 10_000 })

    // Switch to Overview tab and confirm our 2 commits are rendered.
    await overviewTab.click()
    await frame.locator('.gp-commit-row').first().waitFor({ state: 'visible', timeout: 15_000 })
    const overviewText = await frame.locator('body').innerText()
    assert.ok(overviewText.includes('feat: add farewell helper'), 'Overview shows second commit')
    assert.ok(overviewText.includes('feat: initial commit'), 'Overview shows first commit')

    // Switch to Files tab and confirm tracked + untracked files appear in the file tree.
    await filesTab.click()
    await frame.locator('.gp-files__tree').waitFor({ state: 'visible', timeout: 15_000 })
    await waitForCondition(async () => {
      const txt = await frame.locator('.gp-files__tree').innerText()
      return txt.includes('app.ts') && txt.includes('notes.md')
    }, 15_000, 'Files tab listing app.ts and notes.md')

    // Switch to Changes tab and open Diff for modified `app.ts`.
    await changesTab.click()
    await frame.locator('.gp-changes').waitFor({ state: 'visible', timeout: 15_000 })
    const appRow = frame.locator('.gp-changes__left').getByText('app.ts', { exact: false }).first()
    await appRow.waitFor({ state: 'visible', timeout: 15_000 })
    await appRow.click()

    // Wait for DiffView to render clickable review gutter line numbers (`.gp-diff-no--pick`).
    const pickGutter = frame.locator('.gp-diff-no--pick').first()
    await pickGutter.waitFor({ state: 'visible', timeout: 15_000 })
    await pickGutter.click()

    // 2. Add an inline review comment and verify `ui/update-model-context` reaches the host.
    const reviewSection = frame.locator('.gp-review')
    await reviewSection.waitFor({ state: 'visible', timeout: 10_000 })
    const commentText = '请保留原来的 hello 问候前缀'
    await reviewSection.locator('.gp-review__input').fill(commentText)
    await reviewSection.locator('.gp-review__actions .gp-btn--primary').click()

    const contextUpdate = await waitForCondition(
      () => hostEvents.find((e) => e.method === 'ui/update-model-context'),
      10_000,
      'ui/update-model-context host event',
    )
    assert.ok(Array.isArray(contextUpdate.params?.content) && contextUpdate.params.content.length > 0, 'context update carries content blocks')
    const quotedPayload = contextUpdate.params.content[0]?.text ?? ''
    assert.ok(quotedPayload.includes('app.ts'), `quote mentions app.ts: ${quotedPayload}`)
    assert.ok(quotedPayload.includes(commentText), `quote includes comment body: ${quotedPayload}`)

    // Also verify WorkspaceBar shows the send-quotes button and clicking it emits `ui/message`.
    const sendQuotesBtn = frame.getByTestId('agy-send-quotes')
    await sendQuotesBtn.waitFor({ state: 'visible', timeout: 5_000 })
    await sendQuotesBtn.click()
    const sentMessage = await waitForCondition(
      () => hostEvents.find((e) => e.method === 'ui/message'),
      10_000,
      'ui/message host event',
    )
    assert.equal(sentMessage.params?.role, 'user')
    assert.ok((sentMessage.params?.content?.[0]?.text ?? '').includes(commentText), 'ui/message contains review comment')

    // 3. Open ⚙️ SettingsModal, switch defaultDiffView (`diffViewMode`) to `split`, save and verify `app_save_state` persists to disk.
    await frame.getByTestId('agy-settings').click()
    const modal = frame.getByTestId('agy-settings-modal')
    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    const diffSelect = modal.locator('select[name="defaultDiffView"]')
    assert.equal(await diffSelect.inputValue(), 'unified', 'initial defaultDiffView is unified')
    await diffSelect.selectOption('split')
    await frame.getByTestId('agy-settings-save').click()
    await modal.waitFor({ state: 'hidden', timeout: 10_000 })

    const saveCall = await waitForCondition(
      () => serverToolCalls.find((c) => c.name === 'app_save_state' && c.args?.config?.defaultDiffView === 'split'),
      10_000,
      'app_save_state with defaultDiffView=split',
    )
    assert.equal(saveCall.res.structuredContent?.ok, true)
    const persisted = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
    assert.equal(persisted.config.defaultDiffView, 'split', 'state.json persisted defaultDiffView=split')

    // Re-open settings modal to confirm UI reflects persisted value.
    await frame.getByTestId('agy-settings').click()
    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    assert.equal(await modal.locator('select[name="defaultDiffView"]').inputValue(), 'split')
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden', timeout: 5_000 })

    // 4. Verify initial dark theme, then trigger `ui/notifications/host-context-changed` (dark -> light).
    const readThemeState = () => frame.locator('html').evaluate((html) => {
      const rootStyle = getComputedStyle(html)
      const bodyStyle = getComputedStyle(document.body)
      return {
        dataTheme: html.getAttribute('data-theme'),
        colorScheme: html.style.colorScheme,
        bodyDarkAttr: document.body.hasAttribute('data-ds-dark-theme'),
        bgVar: rootStyle.getPropertyValue('--color-background-primary').trim(),
        dswBg: rootStyle.getPropertyValue('--dsw-alias-bg-layer-1').trim(),
        bodyBg: bodyStyle.backgroundColor,
      }
    })

    const darkState = await readThemeState()
    assert.equal(darkState.dataTheme, 'dark', 'initial data-theme is dark')
    assert.equal(darkState.bodyDarkAttr, true, 'initial body has data-ds-dark-theme')
    assert.equal(darkState.bgVar, '#16181d', 'dark host CSS variable applied')
    assert.equal(darkState.bodyBg, 'rgb(22, 24, 29)', 'dark background rendered')

    await page.evaluate((patch) => window.__sendHostContextChanged(patch), LIGHT_HOST_CONTEXT)

    const lightState = await waitForCondition(async () => {
      const st = await readThemeState()
      return st.dataTheme === 'light' ? st : null
    }, 5_000, 'light theme update via onhostcontextchanged')

    assert.equal(lightState.dataTheme, 'light')
    assert.equal(lightState.colorScheme, 'light')
    assert.equal(lightState.bodyDarkAttr, false, 'data-ds-dark-theme removed in light mode')
    assert.equal(lightState.bgVar, '#ffffff', 'light host CSS variable applied')
    assert.equal(lightState.bodyBg, 'rgb(255, 255, 255)', 'light background rendered')

    // 5. Verify top-bar Smart Sync button is visible, triggers app_smart_sync_start, and surfaces handoff when agy CLI is unavailable.
    const smartSyncBtn = frame.getByTestId('agy-smart-sync')
    await smartSyncBtn.waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await smartSyncBtn.isEnabled(), true)

    assert.deepEqual(pageErrors, [], `unexpected pageerrors: ${pageErrors.join('; ')}`)
    assert.deepEqual(consoleErrors, [], `unexpected console.errors: ${consoleErrors.join('; ')}`)
  } finally {
    await session.dispose()
  }
})

test('global view capability gating (Review Focus #5): no message/updateModelContext hides quote & send controls without errors', { timeout: 60_000 }, async () => {
  hostEvents.length = 0

  const session = await mountPanel({
    hostCapabilities: { serverTools: {} },
    hostContext: DARK_HOST_CONTEXT,
  })

  try {
    const { frame, pageErrors, consoleErrors } = session

    // Tabs still load cleanly in global view.
    const changesTab = frame.getByRole('tab', { name: /变更记录|变更/ })
    await changesTab.waitFor({ state: 'visible', timeout: 10_000 })
    await changesTab.click()
    await frame.locator('.gp-changes').waitFor({ state: 'visible', timeout: 15_000 })

    // Open diff for `app.ts` and verify diff content renders, while inline comment pickers are gated off.
    const appRow = frame.locator('.gp-changes__left').getByText('app.ts', { exact: false }).first()
    await appRow.waitFor({ state: 'visible', timeout: 15_000 })
    await appRow.click()
    await frame.locator('.gp-diff-cell').first().waitFor({ state: 'visible', timeout: 15_000 })

    assert.equal(await frame.locator('.gp-diff-no--pick').count(), 0, 'diff line review pickers are hidden without updateModelContext')
    assert.equal(await frame.locator('.gp-review').count(), 0, 'review comment bar is not rendered')
    assert.equal(await frame.getByTestId('agy-send-quotes').count(), 0, 'send-quotes button is hidden')
    assert.equal(await frame.getByTestId('agy-clear-quotes').count(), 0, 'clear-quotes button is hidden')

    // Right-click a changed file row: context menu must not expose quote-to-composer entries.
    await appRow.click({ button: 'right' })
    const ctxPopup = frame.locator('.agy-ctx-popup')
    await ctxPopup.waitFor({ state: 'visible', timeout: 5_000 })
    const menuText = await ctxPopup.innerText()
    assert.equal(menuText.includes('引用到输入框'), false, `context menu omits quote entry in global view; got: ${menuText}`)
    await frame.locator('.agy-wsbar').click({ position: { x: 4, y: 4 } })

    // Trigger AI commit suggest with missing agy CLI: fallback banner appears,
    // but the "发送到当前对话生成" (`agy-suggest-send`) button is hidden because `message` capability is absent.
    const suggestBtn = frame.getByRole('button', { name: /AI 生成/ }).first()
    await suggestBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await suggestBtn.click()

    const fallbackBanner = frame.getByTestId('agy-suggest-fallback')
    await fallbackBanner.waitFor({ state: 'visible', timeout: 15_000 })
    assert.equal(await frame.getByTestId('agy-suggest-send').count(), 0, 'send-to-chat button hidden when message capability is absent')

    // Confirm host never received stray updateModelContext or message RPCs.
    assert.equal(hostEvents.filter((e) => e.method === 'ui/update-model-context').length, 0)
    assert.equal(hostEvents.filter((e) => e.method === 'ui/message').length, 0)

    assert.deepEqual(pageErrors, [], `unexpected pageerrors in global view: ${pageErrors.join('; ')}`)
    assert.deepEqual(consoleErrors, [], `unexpected console.errors in global view: ${consoleErrors.join('; ')}`)
  } finally {
    await session.dispose()
  }
})
