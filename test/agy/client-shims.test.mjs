import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  getPersistedPrefs,
  hydrateStorage,
  shimStorage,
} from '../../src/agy/client/storage-shim.ts'
import * as primitives from '../../src/agy/client/primitives-shim.tsx'
import {
  ContextMenuProvider,
  createContextMenusService,
  createUseContextMenu,
  useAgyContextMenu,
} from '../../src/agy/client/context-menu.tsx'

const ROOT = process.cwd()

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('theme-bridge.css maps all 14 required --dsw-*/--dsh-* variables for light & dark themes', () => {
  const css = readFileSync(join(ROOT, 'src/agy/client/theme-bridge.css'), 'utf8')
  const requiredVars = [
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-module-platform',
    '--dsw-alias-border-l2',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-font-mono',
    '--dsh-composer-height',
  ]
  for (const name of requiredVars) {
    assert.ok(css.includes(name), `missing CSS variable ${name}`)
  }
  assert.ok(css.includes('data-theme="dark"'), 'missing dark theme selector')
  assert.ok(css.includes('data-theme="light"'), 'missing light theme selector')
  assert.ok(css.includes('--color-background-primary'), 'missing Antigravity --color-* mapping')
  assert.ok(css.includes('--font-sans'), 'missing Antigravity --font-sans mapping')
})

test('storage-shim hydrates, implements Storage synchronously, and debounces onSave by 300ms', async () => {
  const saves = []
  hydrateStorage({ fontStep: '1', splitWidth: 320 }, (next) => {
    saves.push(next)
  })

  assert.equal(shimStorage.length, 2)
  assert.equal(shimStorage.getItem('fontStep'), '1')
  assert.equal(shimStorage.getItem('splitWidth'), '320')
  assert.equal(shimStorage.getItem('missing'), null)
  assert.equal(shimStorage.key(0), 'fontStep')
  assert.equal(shimStorage.key(1), 'splitWidth')
  assert.equal(shimStorage.key(2), null)
  assert.deepEqual(getPersistedPrefs(), { fontStep: '1', splitWidth: '320' })

  // Burst multiple mutations; should coalesce into one save after 300ms
  shimStorage.setItem('panel.tab', 'changes')
  shimStorage.setItem('panel.tab', 'files')
  shimStorage.setItem('diff.mode', 'split')
  assert.equal(shimStorage.getItem('panel.tab'), 'files')
  assert.equal(shimStorage.length, 4)

  await delay(150)
  assert.equal(saves.length, 0, 'onSave must not fire before 300ms debounce window')

  await delay(230)
  assert.equal(saves.length, 1, 'burst writes must coalesce into one onSave call')
  assert.deepEqual(saves[0], {
    fontStep: '1',
    splitWidth: '320',
    'panel.tab': 'files',
    'diff.mode': 'split',
  })

  // removeItem deletes key synchronously and triggers debounced save
  shimStorage.removeItem('splitWidth')
  assert.equal(shimStorage.getItem('splitWidth'), null)
  assert.equal(shimStorage.length, 3)

  await delay(360)
  assert.equal(saves.length, 2)
  assert.equal('splitWidth' in saves[1], false)

  // clear empties map and cancels cleanly on re-hydrate
  shimStorage.clear()
  assert.equal(shimStorage.length, 0)
  const savesAfterRehydrate = []
  hydrateStorage({ fresh: 'yes' }, (next) => savesAfterRehydrate.push(next))
  await delay(350)
  assert.equal(saves.length, 2, 're-hydration must cancel prior pending timer')
  assert.equal(savesAfterRehydrate.length, 0)
  assert.equal(shimStorage.getItem('fresh'), 'yes')
})

test('primitives-shim exports every runtime symbol declared in src/client/primitives.d.ts', () => {
  const expectedExports = [
    'languageForPath',
    'useCodeHighlighter',
    'writeClipboard',
    'FileTypeIcon',
    'MarkdownText',
    'StateDot',
    'MenuItemButton',
    'Menu',
    'IconChevronDownOutlineRegular',
    'IconFilesDiffOutlineRegular',
    'IconCompareSplitOutlineRegular',
    'IconFolderCloseRegular',
    'IconFolderOpenRegular',
    'Tooltip',
    'SegmentedTabs',
    'SegmentedControl',
  ]
  for (const symbol of expectedExports) {
    assert.equal(
      typeof primitives[symbol],
      'function',
      `expected primitives-shim to export function "${symbol}"`,
    )
  }
})

test('primitives-shim languageForPath and CodeMirror/Lezer highlighter produce exact HighlightSpan[][]', () => {
  assert.equal(primitives.languageForPath('src/foo.ts'), 'typescript')
  assert.equal(primitives.languageForPath('src/App.tsx'), 'typescript')
  assert.equal(primitives.languageForPath('scripts/build.mjs'), 'javascript')
  assert.equal(primitives.languageForPath('package.json'), 'json')
  assert.equal(primitives.languageForPath('README.md'), 'markdown')
  assert.equal(primitives.languageForPath('config.yaml'), 'yaml')
  assert.equal(primitives.languageForPath('main.py'), 'python')
  assert.equal(primitives.languageForPath('main.rs'), 'rust')
  assert.equal(primitives.languageForPath('main.go'), 'go')
  assert.equal(primitives.languageForPath('Dockerfile'), 'dockerfile')
  assert.equal(primitives.languageForPath('.env.production'), 'properties')
  assert.equal(primitives.languageForPath('README.unknownext'), undefined)

  const tsCode = [
    'const count: number = 42',
    '// greeting comment',
    'export function greet(name: string) { return `hi ${name}` }',
  ].join('\n')

  const hl = primitives.createCodeHighlighter('typescript')
  const lines = hl(tsCode)
  assert.ok(Array.isArray(lines), 'expected HighlightSpan[][]')
  assert.equal(lines.length, 3)

  const inputLines = tsCode.split('\n')
  let styledCount = 0
  for (let i = 0; i < inputLines.length; i++) {
    const joined = lines[i].map((s) => s.text).join('')
    assert.equal(joined, inputLines[i], `line ${i} span text must round-trip verbatim`)
    for (const span of lines[i]) {
      if (span.style && Object.keys(span.style).length > 0) styledCount += 1
    }
  }
  assert.ok(styledCount >= 4, `expected real syntax highlighting styles, got ${styledCount} styled spans`)

  const jsonLines = primitives.highlightCode('{"name": "agy", "ok": true}', 'json')
  assert.ok(Array.isArray(jsonLines) && jsonLines.length === 1)
  assert.equal(jsonLines[0].map((s) => s.text).join(''), '{"name": "agy", "ok": true}')
  assert.ok(jsonLines[0].some((s) => typeof s.style.color === 'string'))

  assert.equal(primitives.highlightCode('plain text', undefined), undefined)
  assert.equal(primitives.highlightCode('plain text', 'nonexistent-lang'), undefined)
})

test('primitives-shim MarkdownText renders safe React markup without XSS injection', () => {
  const md = [
    '# Title',
    '',
    'Hello **bold** and *italic* and `code` and <script>alert(1)</script>',
    '',
    '[safe](https://example.com) and [xss](javascript:alert(1))',
    '',
    '![local](diagram.png) and ![missing](missing.png)',
    '',
    '- item one',
    '- item two',
    '',
    '```ts',
    'const x = 1',
    '```',
  ].join('\n')

  const html = renderToStaticMarkup(
    h(primitives.MarkdownText, {
      text: md,
      labels: { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' },
      pathImages: {
        resolve: (dest) => (dest === 'diagram.png' ? 'data:image/png;base64,AAAA' : undefined),
      },
    }),
  )

  assert.ok(html.includes('<h1>Title</h1>'))
  assert.ok(html.includes('<strong>bold</strong>'))
  assert.ok(html.includes('<em>italic</em>'))
  assert.ok(html.includes('<code>code</code>'))
  assert.ok(html.includes('href="https://example.com"'))
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'))
  assert.ok(!html.includes('<script>'), 'raw <script> must be escaped as text')
  assert.ok(!html.includes('javascript:alert'), 'javascript: URLs must be blocked')
  assert.ok(html.includes('<ul><li>item one</li><li>item two</li></ul>'))
  assert.ok(html.includes('复制'))
})

test('primitives-shim UI components & icons render cleanly with ARIA roles', () => {
  const html = renderToStaticMarkup(
    h('div', null, [
      h(primitives.SegmentedTabs, {
        key: 'tabs',
        label: 'Git 视图',
        value: 'changes',
        onChange: () => {},
        items: [
          { value: 'overview', label: '总览', id: 'tab-ov', panelId: 'panel-ov' },
          { value: 'changes', label: '变更', id: 'tab-ch', panelId: 'panel-ch' },
        ],
      }),
      h(primitives.SegmentedControl, {
        key: 'ctrl',
        id: 'mode',
        label: '预览模式',
        value: 'render',
        onChange: () => {},
        options: [
          { value: 'source', label: '源码' },
          { value: 'render', label: '预览' },
        ],
      }),
      h(primitives.Menu, {
        key: 'menu',
        open: true,
        portal: false,
        onClose: () => {},
        selectedId: 'commit',
        items: [
          { id: 'commit', label: '提交' },
          { type: 'separator', id: 'sep-1' },
          { type: 'label', id: 'lbl-1', text: '更多' },
          { id: 'danger', label: '丢弃', danger: true },
        ],
        anchor: h('button', { type: 'button' }, '操作'),
      }),
      h(primitives.MenuItemButton, { key: 'mib', separatorBefore: true, onSelect: () => {} }, '自定义项'),
      h(primitives.Tooltip, { key: 'tip', label: '提示', portal: false }, h('button', { type: 'button' }, '悬停')),
      h(primitives.StateDot, { key: 'dot', state: 'ongoing', size: 14 }),
      h(primitives.FileTypeIcon, { key: 'ft1', path: 'src/index.ts', size: 16 }),
      h(primitives.FileTypeIcon, { key: 'ft2', kind: 'folder', size: 16 }),
      h(primitives.IconChevronDownOutlineRegular, { key: 'ic1', size: 12 }),
      h(primitives.IconFilesDiffOutlineRegular, { key: 'ic2', size: 16 }),
      h(primitives.IconCompareSplitOutlineRegular, { key: 'ic3', size: 16 }),
      h(primitives.IconFolderCloseRegular, { key: 'ic4', size: 16 }),
      h(primitives.IconFolderOpenRegular, { key: 'ic5', size: 16 }),
    ]),
  )
  assert.ok(html.includes('role="tablist"'))
  assert.ok(html.includes('aria-selected="true"'))
  assert.ok(html.includes('role="menu"'))
  assert.ok(html.includes('role="menuitem"'))
  assert.ok(html.includes('agy-menu-item--danger'))
  assert.ok(html.includes('agy-state-dot__spin'))
})

test('context-menu service registers, sorts sync/async contributions by order & id, observes updates, and cleans up', async () => {
  const service = createContextMenusService()
  let ran = []
  let observeListener = null
  let version = 1

  const offLate = service.register({
    id: 'z-late',
    target: 'gitPanel.file',
    order: 200,
    resolve: () => [{ id: 'late-act', label: 'Late', run: () => { ran.push('late') } }],
  })

  const offAsync = service.register({
    id: 'a-async',
    target: 'gitPanel.file',
    order: 100,
    resolve: async (_val, signal) => {
      await delay(20)
      if (signal.aborted) return []
      return [{ id: 'async-act', label: 'Async Borrowed', run: () => { ran.push('async') } }]
    },
  })

  const offSync = service.register({
    id: 'b-sync',
    target: 'gitPanel.file',
    order: 100,
    observe: () => [{
      subscribe: (listener) => {
        observeListener = listener
        return () => { observeListener = null }
      },
    }],
    resolve: (val) => [{
      id: 'sync-act',
      label: `Sync ${val.path} v${version}`,
      children: [{ id: 'sub-act', label: 'Nested', run: () => { ran.push('nested') } }],
    }],
  })

  // Duplicate id for same target must throw
  assert.throws(() => {
    service.register({
      id: 'b-sync',
      target: 'gitPanel.file',
      order: 100,
      resolve: () => [],
    })
  })

  const res = service.resolve({ kind: 'gitPanel.file', value: { path: 'a.ts' } })
  // Synchronous contributions are available immediately before `ready`
  assert.deepEqual(
    res.source.getSnapshot().map((a) => a.id),
    ['sync-act', 'late-act'],
  )

  await res.ready
  // After async settles, order is: (100, 'a-async') -> (100, 'b-sync') -> (200, 'z-late')
  assert.deepEqual(
    res.source.getSnapshot().map((a) => a.id),
    ['async-act', 'sync-act', 'late-act'],
  )

  // Reactive observe triggers re-resolve
  version = 2
  assert.ok(typeof observeListener === 'function')
  observeListener()
  assert.equal(res.source.getSnapshot()[1].label, 'Sync a.ts v2')

  // Select leaf and nested submenu actions
  res.select('async-act')
  res.select('sub-act')
  assert.deepEqual(ran, ['async', 'nested'])

  // Unregistering removes contribution cleanly from active resolution and future resolutions
  offLate()
  assert.deepEqual(
    res.source.getSnapshot().map((a) => a.id),
    ['async-act', 'sync-act'],
  )

  res.dispose()
  assert.equal(observeListener, null, 'dispose must unsubscribe observed sources')

  // Unregister remaining and confirm empty resolution
  offAsync()
  offSync()
  const emptyRes = service.resolve({ kind: 'gitPanel.file', value: { path: 'a.ts' } })
  await emptyRes.ready
  assert.deepEqual(emptyRes.source.getSnapshot(), [])
  emptyRes.dispose()
})

test('context-menu non-hook UseContextMenu binding opens popup and updates active snapshot', async () => {
  const service = createContextMenusService()
  service.register({
    id: 'demo',
    target: 'gitPanel.commit',
    order: 100,
    resolve: () => [{ id: 'copy-sha', label: 'Copy SHA' }],
  })

  const activeEvents = []
  const offActive = service.active.subscribe(() => activeEvents.push(service.active.getSnapshot()))

  const useMenu = createUseContextMenu(service)
  const bindings = useMenu()
  const props = bindings.getTriggerProps(() => ({ kind: 'gitPanel.commit', value: { sha: 'abc123' } }))

  let prevented = false
  let stopped = false
  props.onContextMenu({
    clientX: 120,
    clientY: 80,
    defaultPrevented: false,
    preventDefault() { prevented = true; this.defaultPrevented = true },
    stopPropagation() { stopped = true },
  })

  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.deepEqual(service.active.getSnapshot(), { kind: 'gitPanel.commit', value: { sha: 'abc123' } })
  assert.equal(activeEvents.length, 1)

  service.close()
  assert.equal(service.active.getSnapshot(), null)
  assert.equal(activeEvents.length, 2)
  offActive()

  // ContextMenuProvider & useAgyContextMenu render cleanly in SSR
  assert.equal(typeof useAgyContextMenu, 'function')
  const markup = renderToStaticMarkup(
    h(ContextMenuProvider, { service }, h('div', null, 'panel')),
  )
  assert.equal(markup, '<div>panel</div>')
})
