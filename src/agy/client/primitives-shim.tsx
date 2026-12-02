/**
 * Antigravity shim for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * Exports every symbol declared in `src/client/primitives.d.ts` so upstream
 * `src/client/*` components compile and run cleanly inside an Antigravity
 * MCP App iframe without any external DSH web-shell runtime.
 */
import {
  cloneElement,
  createElement as h,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { StreamLanguage, type Language, type StreamParser } from '@codemirror/language'
import { jsonLanguage } from '@codemirror/lang-json'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { xmlLanguage } from '@codemirror/lang-xml'
import { yamlLanguage } from '@codemirror/lang-yaml'
import { javascript, typescript } from '@codemirror/legacy-modes/mode/javascript'
import { c, cpp, csharp, dart, java, kotlin, scala } from '@codemirror/legacy-modes/mode/clike'
import { css, less, sCSS } from '@codemirror/legacy-modes/mode/css'
import { diff } from '@codemirror/legacy-modes/mode/diff'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { go } from '@codemirror/legacy-modes/mode/go'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { protobuf } from '@codemirror/legacy-modes/mode/protobuf'
import { python } from '@codemirror/legacy-modes/mode/python'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { rust } from '@codemirror/legacy-modes/mode/rust'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { standardSQL } from '@codemirror/legacy-modes/mode/sql'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { html } from '@codemirror/legacy-modes/mode/xml'
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight'

// ---------------------------------------------------------------------------
// Ambient contract types (aligned with src/client/primitives.d.ts)
// ---------------------------------------------------------------------------

export interface MarkdownCodeLabels {
  copyLabel: string
  copiedLabel: string
}

export interface MarkdownLabels {
  code: MarkdownCodeLabels
  footnotes: string
}

export interface HighlightSpan {
  text: string
  style: CSSProperties
}

export type CodeHighlighter = (code: string) => HighlightSpan[][] | undefined

export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

export interface IconProps {
  readonly size?: number
  readonly className?: string
}

export interface MenuItem {
  id: string
  label: ReactNode
  disabled?: boolean
  shortcut?: { keys: readonly string[]; aria?: string | undefined }
  icon?: ReactNode
  danger?: boolean
  submenu?: readonly MenuItem[]
}

export interface MenuSeparator {
  type: 'separator'
  id: string
}

export interface MenuLabel {
  type: 'label'
  id: string
  text: string
}

export type MenuEntry = MenuItem | MenuSeparator | MenuLabel

export interface MenuItemButtonProps {
  children: ReactNode
  shortcut?: MenuItem['shortcut']
  icon?: ReactNode
  disabled?: boolean
  danger?: boolean
  separatorBefore?: boolean
  onSelect: () => void
}

export interface SegmentedTab {
  value: string
  label: ReactNode
  id: string
  panelId: string
}

export interface SegmentedControlOption {
  value: string
  label: string
  disabled?: boolean
  title?: string
}

// ---------------------------------------------------------------------------
// Language resolution & real CodeMirror/Lezer syntax highlighting
// ---------------------------------------------------------------------------

const BASENAME_LANG: Readonly<Record<string, string>> = {
  dockerfile: 'dockerfile',
  makefile: 'shell',
  gnumakefile: 'shell',
  cmakelists: 'properties',
  '.gitignore': 'properties',
  '.gitattributes': 'properties',
  '.gitmodules': 'properties',
  '.dockerignore': 'properties',
  '.editorconfig': 'properties',
  '.npmrc': 'properties',
  '.env': 'properties',
  '.bashrc': 'shell',
  '.zshrc': 'shell',
  '.profile': 'shell',
  'cargo.lock': 'toml',
  'go.mod': 'go',
  'go.sum': 'properties',
  'package-lock.json': 'json',
}

const EXT_LANG: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  xhtml: 'xml',
  csproj: 'xml',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  go: 'go',
  rs: 'rust',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  sql: 'sql',
  toml: 'toml',
  ini: 'properties',
  cfg: 'properties',
  conf: 'properties',
  properties: 'properties',
  env: 'properties',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  java: 'java',
  cs: 'csharp',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  dart: 'dart',
  swift: 'swift',
  rb: 'ruby',
  lua: 'lua',
  diff: 'diff',
  patch: 'diff',
  proto: 'protobuf',
  dockerfile: 'dockerfile',
  ps1: 'powershell',
  psm1: 'powershell',
}

export function languageForPath(path: string): string | undefined {
  if (!path) return undefined
  const normalized = path.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  if (base === '') return undefined
  if (Object.prototype.hasOwnProperty.call(BASENAME_LANG, base)) {
    return BASENAME_LANG[base]
  }
  if (base.startsWith('.env.')) return 'properties'
  if (base.startsWith('dockerfile.')) return 'dockerfile'
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return undefined
  const ext = base.slice(dot + 1)
  return Object.prototype.hasOwnProperty.call(EXT_LANG, ext) ? EXT_LANG[ext] : undefined
}

const TOKEN_STYLES: Readonly<Record<string, CSSProperties>> = {
  kw: { color: 'var(--shiki-token-keyword)' },
  str: { color: 'var(--shiki-token-string)' },
  com: { color: 'var(--shiki-token-comment)', fontStyle: 'italic' },
  num: { color: 'var(--shiki-token-constant)' },
  fn: { color: 'var(--shiki-token-function)' },
  var: { color: 'var(--shiki-token-parameter)' },
  punc: { color: 'var(--shiki-token-punctuation)' },
  link: { color: 'var(--shiki-token-link)', textDecoration: 'underline' },
  head: { color: 'var(--shiki-token-keyword)', fontWeight: 600 },
  strong: { fontWeight: 600 },
  em: { fontStyle: 'italic' },
  strike: { textDecoration: 'line-through' },
  err: { color: 'var(--dsw-alias-state-error-primary)' },
  ins: { color: 'var(--dsw-alias-state-success-primary)' },
  del: { color: 'var(--dsw-alias-state-error-primary)' },
}

const LEZER_HIGHLIGHTER = tagHighlighter([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.tagName], class: 'kw' },
  { tag: [tags.string, tags.special(tags.string), tags.character, tags.regexp, tags.monospace, tags.quote], class: 'str' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.meta, tags.processingInstruction], class: 'com' },
  { tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom, tags.literal, tags.typeName, tags.className, tags.namespace], class: 'num' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName), tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName), tags.labelName], class: 'fn' },
  { tag: [tags.attributeName, tags.variableName, tags.self], class: 'var' },
  { tag: [tags.punctuation, tags.bracket, tags.paren, tags.squareBracket, tags.brace, tags.separator, tags.angleBracket, tags.operator, tags.contentSeparator], class: 'punc' },
  { tag: [tags.link, tags.url], class: 'link' },
  { tag: tags.heading, class: 'head' },
  { tag: tags.strong, class: 'strong' },
  { tag: tags.emphasis, class: 'em' },
  { tag: tags.strikethrough, class: 'strike' },
  { tag: tags.inserted, class: 'ins' },
  { tag: tags.deleted, class: 'del' },
  { tag: tags.invalid, class: 'err' },
])

const languageCache = new Map<string, Language | null>()

function streamLang(parser: StreamParser<unknown>): Language {
  return StreamLanguage.define(parser)
}

function normalizeLanguageName(raw: string): string {
  const lower = raw.trim().toLowerCase()
  switch (lower) {
    case 'ts':
    case 'tsx':
    case 'typescript':
      return 'typescript'
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'javascript':
      return 'javascript'
    case 'json':
    case 'jsonc':
    case 'json5':
      return 'json'
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown'
    case 'yml':
    case 'yaml':
      return 'yaml'
    case 'xml':
    case 'svg':
      return 'xml'
    case 'html':
    case 'htm':
      return 'html'
    case 'css':
      return 'css'
    case 'scss':
    case 'sass':
      return 'scss'
    case 'less':
      return 'less'
    case 'py':
    case 'python':
      return 'python'
    case 'go':
    case 'golang':
      return 'go'
    case 'rs':
    case 'rust':
      return 'rust'
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'shell':
      return 'shell'
    case 'sql':
      return 'sql'
    case 'toml':
      return 'toml'
    case 'ini':
    case 'env':
    case 'properties':
      return 'properties'
    case 'c':
      return 'c'
    case 'c++':
    case 'cpp':
      return 'cpp'
    case 'java':
      return 'java'
    case 'cs':
    case 'csharp':
      return 'csharp'
    case 'kt':
    case 'kotlin':
      return 'kotlin'
    case 'scala':
      return 'scala'
    case 'dart':
      return 'dart'
    case 'swift':
      return 'swift'
    case 'rb':
    case 'ruby':
      return 'ruby'
    case 'lua':
      return 'lua'
    case 'diff':
    case 'patch':
      return 'diff'
    case 'proto':
    case 'protobuf':
      return 'protobuf'
    case 'docker':
    case 'dockerfile':
      return 'dockerfile'
    case 'ps1':
    case 'powershell':
      return 'powershell'
    default:
      return lower
  }
}

function resolveLanguage(language: string | undefined): Language | null {
  if (!language) return null
  const key = normalizeLanguageName(language)
  if (languageCache.has(key)) return languageCache.get(key) ?? null
  let resolved: Language | null = null
  switch (key) {
    case 'json': resolved = jsonLanguage; break
    case 'markdown': resolved = markdownLanguage; break
    case 'xml': resolved = xmlLanguage; break
    case 'yaml': resolved = yamlLanguage; break
    case 'typescript': resolved = streamLang(typescript); break
    case 'javascript': resolved = streamLang(javascript); break
    case 'html': resolved = streamLang(html); break
    case 'css': resolved = streamLang(css); break
    case 'scss': resolved = streamLang(sCSS); break
    case 'less': resolved = streamLang(less); break
    case 'python': resolved = streamLang(python); break
    case 'go': resolved = streamLang(go); break
    case 'rust': resolved = streamLang(rust); break
    case 'shell': resolved = streamLang(shell); break
    case 'sql': resolved = streamLang(standardSQL); break
    case 'toml': resolved = streamLang(toml); break
    case 'properties': resolved = streamLang(properties); break
    case 'c': resolved = streamLang(c); break
    case 'cpp': resolved = streamLang(cpp); break
    case 'java': resolved = streamLang(java); break
    case 'csharp': resolved = streamLang(csharp); break
    case 'kotlin': resolved = streamLang(kotlin); break
    case 'scala': resolved = streamLang(scala); break
    case 'dart': resolved = streamLang(dart); break
    case 'swift': resolved = streamLang(swift); break
    case 'ruby': resolved = streamLang(ruby); break
    case 'lua': resolved = streamLang(lua); break
    case 'diff': resolved = streamLang(diff); break
    case 'protobuf': resolved = streamLang(protobuf); break
    case 'dockerfile': resolved = streamLang(dockerFile); break
    case 'powershell': resolved = streamLang(powerShell); break
    default: resolved = null; break
  }
  languageCache.set(key, resolved)
  return resolved
}

function mergeStyles(classNames: string): CSSProperties {
  const parts = classNames.trim().split(/\s+/)
  if (parts.length === 1) {
    return TOKEN_STYLES[parts[0]] ?? {}
  }
  const merged: CSSProperties = {}
  for (const part of parts) {
    const s = TOKEN_STYLES[part]
    if (s !== undefined) Object.assign(merged, s)
  }
  return merged
}

/**
 * Pure syntax highlighter backed by CodeMirror/Lezer parsers.
 * Splits every token cleanly across `\n` boundaries so line `i`'s spans
 * concatenate to `code.split('\n')[i]`.
 */
export function highlightCode(code: string, language: string | undefined): HighlightSpan[][] | undefined {
  const lang = resolveLanguage(language)
  if (lang === null) return undefined
  if (code === '') return [[]]

  const tree = lang.parser.parse(code)
  const lines: HighlightSpan[][] = [[]]
  let cursor = 0

  const appendSegment = (text: string, style: CSSProperties): void => {
    if (text === '') return
    let start = 0
    while (start < text.length) {
      const nl = text.indexOf('\n', start)
      if (nl === -1) {
        lines[lines.length - 1].push({ text: text.slice(start), style })
        break
      }
      if (nl > start) {
        lines[lines.length - 1].push({ text: text.slice(start, nl), style })
      }
      lines.push([])
      start = nl + 1
    }
  }

  highlightTree(tree, LEZER_HIGHLIGHTER, (from, to, classes) => {
    if (from > cursor) {
      appendSegment(code.slice(cursor, from), {})
    }
    if (to > from) {
      appendSegment(code.slice(from, to), mergeStyles(classes))
    }
    cursor = Math.max(cursor, to)
  })

  if (cursor < code.length) {
    appendSegment(code.slice(cursor), {})
  }

  return lines
}

/** Create a reusable `CodeHighlighter` function for a given language id. */
export function createCodeHighlighter(language: string | undefined): CodeHighlighter {
  const lang = resolveLanguage(language)
  if (lang === null) return () => undefined
  return (code: string) => highlightCode(code, language)
}

export function useCodeHighlighter(language: string | undefined): CodeHighlighter {
  return useMemo(() => createCodeHighlighter(language), [language])
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

export async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback in restricted iframes.
    }
  }
  if (typeof document === 'undefined' || document.body === null) return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-9999px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

export function IconChevronDownOutlineRegular({ size = 16, className }: IconProps): JSX.Element {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true',
  }, h('path', { d: 'M4 6l4 4 4-4' }))
}

export function IconFilesDiffOutlineRegular({ size = 16, className }: IconProps): JSX.Element {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true',
  }, [
    h('path', { key: 'doc', d: 'M3.5 2.5h5.5l3.5 3.5v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z' }),
    h('path', { key: 'plus', d: 'M6 7.5h4M8 5.5v4' }),
    h('path', { key: 'minus', d: 'M6 11.5h4' }),
  ])
}

export function IconCompareSplitOutlineRegular({ size = 16, className }: IconProps): JSX.Element {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true',
  }, [
    h('rect', { key: 'box', x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }),
    h('path', { key: 'split', d: 'M8 2.5v11' }),
  ])
}

export function IconFolderCloseRegular({ size = 16, className }: IconProps): JSX.Element {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true',
  }, h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5Z' }))
}

export function IconFolderOpenRegular({ size = 16, className }: IconProps): JSX.Element {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    className, 'aria-hidden': 'true',
  }, [
    h('path', { key: 'back', d: 'M2 5a1.5 1.5 0 0 1 1.5-1.5h2.8l1.2 1.3h5A1.5 1.5 0 0 1 14 6.3V7' }),
    h('path', { key: 'front', d: 'M2 7h11.2a1 1 0 0 1 .97 1.24l-1.05 4.2A1.5 1.5 0 0 1 11.67 13.5H3.3A1.3 1.3 0 0 1 2 12.2V7Z' }),
  ])
}

function fileAccentColor(path: string): string {
  const lang = languageForPath(path)
  switch (lang) {
    case 'typescript': return '#3178c6'
    case 'javascript': return '#d4a017'
    case 'json': return '#b07d2b'
    case 'markdown': return '#4f8cc9'
    case 'css':
    case 'scss':
    case 'less': return '#563d7c'
    case 'html':
    case 'xml': return '#e34c26'
    case 'yaml':
    case 'toml': return '#8e5ea2'
    case 'python': return '#3572a5'
    case 'rust': return '#dea584'
    case 'go': return '#00add8'
    case 'shell': return '#3fb950'
    default: {
      const lower = path.toLowerCase()
      if (/\.(png|jpe?g|gif|webp|ico|bmp|avif)$/.test(lower)) return '#d97706'
      return 'currentColor'
    }
  }
}

export function FileTypeIcon(
  props: ({ readonly path: string } | { readonly kind: 'folder' }) & { readonly size?: number; readonly className?: string },
): JSX.Element | null {
  const size = props.size ?? 16
  if ('kind' in props && props.kind === 'folder') {
    return h(IconFolderCloseRegular, { size, className: props.className })
  }
  const color = 'path' in props ? fileAccentColor(props.path) : 'currentColor'
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: color, strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round',
    className: props.className, 'aria-hidden': 'true',
  }, [
    h('path', { key: 'doc', d: 'M3.5 2h5.8L12.5 5.2V13a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z' }),
    h('path', { key: 'fold', d: 'M9 2v3.5h3.5' }),
    h('path', { key: 'lines', d: 'M5.5 8.5h5M5.5 11h3.5', opacity: 0.7 }),
  ])
}

// ---------------------------------------------------------------------------
// StateDot
// ---------------------------------------------------------------------------

export function StateDot({ state, size = 14, className }: {
  state: StateDotState
  size?: number
  className?: string
  appearance?: 'dot' | 'step'
}): JSX.Element {
  const cls = `agy-state-dot${className ? ` ${className}` : ''}`
  if (state === 'ongoing') {
    return h('span', { className: cls, 'data-state': state, 'aria-hidden': 'true' },
      h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        className: 'agy-state-dot__spin',
      }, [
        h('circle', { key: 'track', cx: 8, cy: 8, r: 6, stroke: 'currentColor', strokeOpacity: 0.22, strokeWidth: 2 }),
        h('path', { key: 'arc', d: 'M8 2a6 6 0 0 1 6 6', stroke: 'var(--dsw-alias-state-business-primary)', strokeWidth: 2, strokeLinecap: 'round' }),
      ]),
    )
  }
  const fill = state === 'done'
    ? 'var(--dsw-alias-state-success-primary)'
    : state === 'warning'
      ? 'var(--dsw-alias-state-warn-primary)'
      : state === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : 'var(--dsw-alias-label-tertiary)'
  const dotRadius = Math.max(2.5, Math.round(size * 0.28))
  return h('span', { className: cls, 'data-state': state, 'aria-hidden': 'true' },
    h('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}` },
      h('circle', { cx: size / 2, cy: size / 2, r: dotRadius, fill }),
    ),
  )
}

// ---------------------------------------------------------------------------
// SegmentedTabs & SegmentedControl
// ---------------------------------------------------------------------------

export function SegmentedTabs({ items, value, onChange, label, className }: {
  items: readonly SegmentedTab[]
  value: string
  onChange: (value: string) => void
  label: string
  className?: string | undefined
}): JSX.Element {
  const count = Math.max(1, items.length)
  const activeIndex = Math.max(0, items.findIndex((item) => item.value === value))

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (items.length <= 1) return
    let next = -1
    if (e.key === 'ArrowRight') next = (activeIndex + 1) % items.length
    else if (e.key === 'ArrowLeft') next = (activeIndex - 1 + items.length) % items.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = items.length - 1
    if (next >= 0) {
      e.preventDefault()
      onChange(items[next].value)
    }
  }

  return h('div', {
    role: 'tablist',
    'aria-label': label,
    className: `agy-seg${className ? ` ${className}` : ''}`,
    onKeyDown,
  }, [
    h('span', {
      key: 'indicator',
      className: 'agy-seg__indicator',
      'aria-hidden': 'true',
      style: {
        width: `calc((100% - ${4 + (count - 1) * 2}px) / ${count})`,
        transform: `translateX(calc(${activeIndex * 100}% + ${activeIndex * 2}px))`,
      },
    }),
    ...items.map((item) => {
      const selected = item.value === value
      return h('button', {
        key: item.value,
        type: 'button',
        role: 'tab',
        id: item.id,
        'aria-controls': item.panelId,
        'aria-selected': selected,
        tabIndex: selected ? 0 : -1,
        className: 'agy-seg__tab',
        onClick: () => { if (!selected) onChange(item.value) },
      }, item.label)
    }),
  ])
}

export function SegmentedControl({ id, value, options, onChange, label, disabled, className }: {
  id: string
  value: string
  options: readonly SegmentedControlOption[]
  onChange: (next: string) => void
  label: string
  disabled?: boolean
  className?: string | undefined
}): JSX.Element {
  const count = Math.max(1, options.length)
  const activeIndex = Math.max(0, options.findIndex((opt) => opt.value === value))

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (disabled || options.length <= 1) return
    const enabled = options.filter((o) => !o.disabled)
    if (enabled.length <= 1) return
    const cur = enabled.findIndex((o) => o.value === value)
    let next = -1
    if (e.key === 'ArrowRight') next = (cur + 1) % enabled.length
    else if (e.key === 'ArrowLeft') next = (cur - 1 + enabled.length) % enabled.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = enabled.length - 1
    if (next >= 0) {
      e.preventDefault()
      onChange(enabled[next].value)
    }
  }

  return h('div', {
    role: 'tablist',
    'aria-label': label,
    className: `agy-seg${className ? ` ${className}` : ''}`,
    onKeyDown,
  }, [
    h('span', {
      key: 'indicator',
      className: 'agy-seg__indicator',
      'aria-hidden': 'true',
      style: {
        width: `calc((100% - ${4 + (count - 1) * 2}px) / ${count})`,
        transform: `translateX(calc(${activeIndex * 100}% + ${activeIndex * 2}px))`,
      },
    }),
    ...options.map((opt) => {
      const selected = opt.value === value
      const isDisabled = Boolean(disabled || opt.disabled)
      return h('button', {
        key: opt.value,
        type: 'button',
        role: 'tab',
        id: `${id}-${opt.value}`,
        'aria-controls': `${id}-${opt.value}-panel`,
        'aria-selected': selected,
        disabled: isDisabled,
        title: opt.title,
        tabIndex: selected && !isDisabled ? 0 : -1,
        className: 'agy-seg__tab',
        onClick: () => { if (!isDisabled && !selected) onChange(opt.value) },
      }, opt.label)
    }),
  ])
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

export function Tooltip({ label, side = 'bottom', delayMs = 0, portal = true, children }: {
  label: ReactNode
  side?: 'top' | 'bottom' | 'left' | 'right'
  delayMs?: number
  portal?: boolean
  children: JSX.Element
}): JSX.Element {
  const [visible, setVisible] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => () => clearTimer(), [clearTimer])

  const showFor = useCallback((el: HTMLElement | null) => {
    clearTimer()
    if (el === null) return
    const reveal = (): void => {
      const rect = el.getBoundingClientRect()
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768
      let top = rect.bottom + 6
      let left = rect.left + rect.width / 2
      if (side === 'top') top = Math.max(8, rect.top - 30)
      else if (side === 'left') { top = rect.top + rect.height / 2; left = Math.max(8, rect.left - 8) }
      else if (side === 'right') { top = rect.top + rect.height / 2; left = Math.min(vw - 8, rect.right + 8) }
      top = Math.max(8, Math.min(vh - 32, top))
      left = Math.max(8, Math.min(vw - 8, left))
      setCoords({ top, left })
      setVisible(true)
    }
    if (delayMs > 0) timerRef.current = setTimeout(reveal, delayMs)
    else reveal()
  }, [clearTimer, delayMs, side])

  const hide = useCallback(() => {
    clearTimer()
    setVisible(false)
  }, [clearTimer])

  const origProps = children.props as Record<string, unknown>
  const cloned = cloneElement(children, {
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      if (typeof origProps.onMouseEnter === 'function') (origProps.onMouseEnter as (ev: unknown) => void)(e)
      showFor(e.currentTarget)
    },
    onMouseLeave: (e: React.MouseEvent<HTMLElement>) => {
      if (typeof origProps.onMouseLeave === 'function') (origProps.onMouseLeave as (ev: unknown) => void)(e)
      hide()
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (typeof origProps.onFocus === 'function') (origProps.onFocus as (ev: unknown) => void)(e)
      showFor(e.currentTarget)
    },
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      if (typeof origProps.onBlur === 'function') (origProps.onBlur as (ev: unknown) => void)(e)
      hide()
    },
  })

  const transform = side === 'left'
    ? 'translate(-100%, -50%)'
    : side === 'right'
      ? 'translate(0, -50%)'
      : 'translateX(-50%)'

  const bubble = visible && coords !== null && label !== null && label !== undefined && label !== ''
    ? h('div', {
      role: 'tooltip',
      className: 'agy-tooltip',
      style: { top: coords.top, left: coords.left, transform },
    }, label)
    : null

  if (bubble === null) return cloned
  const renderedBubble = portal && typeof document !== 'undefined' && document.body !== null
    ? createPortal(bubble, document.body)
    : bubble

  return h(Fragment, null, cloned, renderedBubble)
}

// ---------------------------------------------------------------------------
// Menu & MenuItemButton
// ---------------------------------------------------------------------------

function isMenuSeparator(entry: MenuEntry): entry is MenuSeparator {
  return 'type' in entry && entry.type === 'separator'
}

function isMenuLabel(entry: MenuEntry): entry is MenuLabel {
  return 'type' in entry && entry.type === 'label'
}

export function MenuItemButton({
  children,
  shortcut,
  icon,
  disabled,
  danger,
  separatorBefore,
  onSelect,
}: MenuItemButtonProps): JSX.Element {
  const btn = h('button', {
    type: 'button',
    role: 'menuitem',
    disabled,
    className: `agy-menu-item${danger ? ' agy-menu-item--danger' : ''}`,
    onClick: () => { if (!disabled) onSelect() },
  }, [
    icon !== undefined ? h('span', { key: 'icon', className: 'agy-menu-item__icon' }, icon) : null,
    h('span', { key: 'label', className: 'agy-menu-item__label' }, children),
    shortcut !== undefined
      ? h('span', { key: 'sc', className: 'agy-menu-item__shortcut', 'aria-label': shortcut.aria }, shortcut.keys.join('+'))
      : null,
  ])

  if (!separatorBefore) return btn
  return h(
    Fragment,
    null,
    h('div', { role: 'separator', className: 'agy-menu-sep' }),
    btn,
  )
}

function clampPopoverPosition(
  anchorRect: DOMRect,
  popoverWidth: number,
  popoverHeight: number,
  side: 'bottom' | 'top' | 'right',
  align: 'start' | 'end',
): { top: number; left: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const margin = 8
  const gap = 4

  let top = anchorRect.bottom + gap
  let left = align === 'end' ? anchorRect.right - popoverWidth : anchorRect.left

  if (side === 'top') {
    top = anchorRect.top - popoverHeight - gap
    if (top < margin && anchorRect.bottom + gap + popoverHeight <= vh - margin) {
      top = anchorRect.bottom + gap
    }
  } else if (side === 'right') {
    top = align === 'end' ? anchorRect.bottom - popoverHeight : anchorRect.top
    left = anchorRect.right + gap
    if (left + popoverWidth > vw - margin) {
      left = anchorRect.left - popoverWidth - gap
    }
  } else if (top + popoverHeight > vh - margin && anchorRect.top - gap - popoverHeight >= margin) {
    top = anchorRect.top - popoverHeight - gap
  }

  return {
    top: Math.max(margin, Math.min(vh - popoverHeight - margin, top)),
    left: Math.max(margin, Math.min(vw - popoverWidth - margin, left)),
  }
}

export function Menu({
  open,
  autoFocus,
  anchor,
  items,
  children,
  footer,
  selectedId,
  selectedIds,
  onSelect,
  onClose,
  align = 'start',
  side = 'bottom',
  portal = true,
  closeOnPointerLeave,
  dense,
  compact,
  selection = 'check',
  className,
  listClassName,
}: {
  open: boolean
  autoFocus?: boolean
  anchor: ReactNode
  items?: readonly MenuEntry[]
  children?: ReactNode
  footer?: readonly MenuEntry[]
  selectedId?: string | undefined
  selectedIds?: readonly string[] | undefined
  onSelect?: (id: string) => void
  onClose: () => void
  align?: 'start' | 'end'
  side?: 'bottom' | 'top' | 'right'
  portal?: boolean
  closeOnPointerLeave?: boolean
  dense?: boolean
  compact?: boolean
  selection?: 'check' | 'fill'
  className?: string | undefined
  listClassName?: string | undefined
}): JSX.Element {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 })
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null)

  const selectedSet = useMemo(() => {
    const set = new Set<string>()
    if (selectedId !== undefined) set.add(selectedId)
    if (selectedIds !== undefined) {
      for (const id of selectedIds) set.add(id)
    }
    return set
  }, [selectedId, selectedIds])

  const reposition = useCallback(() => {
    const anchorEl = anchorRef.current
    const popEl = popoverRef.current
    if (anchorEl === null) return
    const rect = anchorEl.getBoundingClientRect()
    const pw = popEl !== null && popEl.offsetWidth > 0 ? popEl.offsetWidth : 180
    const ph = popEl !== null && popEl.offsetHeight > 0 ? popEl.offsetHeight : 140
    setPos(clampPopoverPosition(rect, pw, ph, side, align))
  }, [side, align])

  useEffect(() => {
    if (!open) {
      setOpenSubmenuId(null)
      return undefined
    }
    reposition()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(reposition) : 0
    if (autoFocus) {
      setTimeout(() => {
        const first = popoverRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        first?.focus()
      }, 0)
    }

    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null
      if (target === null) return
      if (anchorRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    const onResize = (): void => reposition()

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, autoFocus, onClose, reposition])

  const handleListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const pop = popoverRef.current
    if (pop === null) return
    const buttons = Array.from(pop.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'))
    if (buttons.length === 0) return
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      buttons[(idx + 1 + buttons.length) % buttons.length].focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      buttons[(idx - 1 + buttons.length) % buttons.length].focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      buttons[0].focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      buttons[buttons.length - 1].focus()
    }
  }

  const renderEntry = (entry: MenuEntry): JSX.Element => {
    if (isMenuSeparator(entry)) {
      return h('div', { key: entry.id, role: 'separator', className: 'agy-menu-sep' })
    }
    if (isMenuLabel(entry)) {
      return h('div', { key: entry.id, className: 'agy-menu-label' }, entry.text)
    }
    const isSelected = selectedSet.has(entry.id)
    const hasSubmenu = entry.submenu !== undefined && entry.submenu.length > 0
    const cls = [
      'agy-menu-item',
      entry.danger ? 'agy-menu-item--danger' : '',
      isSelected && selection === 'fill' ? 'agy-menu-item--selected-fill' : '',
    ].filter(Boolean).join(' ')

    return h('div', {
      key: entry.id,
      style: { position: 'relative' },
      onMouseEnter: hasSubmenu ? () => setOpenSubmenuId(entry.id) : () => setOpenSubmenuId(null),
    }, [
      h('button', {
        key: 'btn',
        type: 'button',
        role: 'menuitem',
        disabled: entry.disabled,
        'aria-checked': isSelected || undefined,
        className: cls,
        onClick: () => {
          if (entry.disabled) return
          if (hasSubmenu) {
            setOpenSubmenuId((prev) => (prev === entry.id ? null : entry.id))
            return
          }
          onSelect?.(entry.id)
        },
      }, [
        selection === 'check' && (selectedId !== undefined || selectedIds !== undefined)
          ? h('span', { key: 'chk', className: 'agy-menu-item__check', 'aria-hidden': 'true' }, isSelected ? '✓' : '')
          : null,
        entry.icon !== undefined ? h('span', { key: 'icon', className: 'agy-menu-item__icon' }, entry.icon) : null,
        h('span', { key: 'label', className: 'agy-menu-item__label' }, entry.label),
        entry.shortcut !== undefined
          ? h('span', { key: 'sc', className: 'agy-menu-item__shortcut', 'aria-label': entry.shortcut.aria }, entry.shortcut.keys.join('+'))
          : null,
        hasSubmenu ? h('span', { key: 'arrow', className: 'agy-menu-item__arrow', 'aria-hidden': 'true' }, '▸') : null,
      ]),
      hasSubmenu && openSubmenuId === entry.id
        ? h('div', {
          key: 'sub',
          role: 'menu',
          className: 'agy-menu-popover',
          style: { position: 'absolute', top: 0, left: '100%', marginLeft: 4 },
        }, entry.submenu!.map(renderEntry))
        : null,
    ])
  }

  const popoverCls = [
    'agy-menu-popover',
    dense ? 'agy-menu-popover--dense' : '',
    compact ? 'agy-menu-popover--compact' : '',
    listClassName ?? '',
  ].filter(Boolean).join(' ')

  const popover = open
    ? h('div', {
      ref: popoverRef,
      role: 'menu',
      tabIndex: -1,
      className: popoverCls,
      style: { top: pos.top, left: pos.left },
      onKeyDown: handleListKeyDown,
      onPointerLeave: closeOnPointerLeave ? () => onClose() : undefined,
    }, [
      ...(items !== undefined ? items.map(renderEntry) : []),
      children,
      ...(footer !== undefined && footer.length > 0
        ? [
          h('div', { key: '__footer-sep', role: 'separator', className: 'agy-menu-sep' }),
          ...footer.map(renderEntry),
        ]
        : []),
    ])
    : null

  const mountedPopover = popover !== null && portal && typeof document !== 'undefined' && document.body !== null
    ? createPortal(popover, document.body)
    : popover

  return h('span', {
    ref: anchorRef,
    className: `agy-menu-root${className ? ` ${className}` : ''}`,
  }, anchor, mountedPopover)
}

// ---------------------------------------------------------------------------
// Safe MarkdownText renderer (React AST, zero dangerouslySetInnerHTML)
// ---------------------------------------------------------------------------

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  return trimmed
}

function sanitizeImageSrc(
  raw: string,
  pathImages?: { readonly resolve: (destination: string) => string | undefined },
): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);base64,/i.test(trimmed)) return trimmed
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  if (pathImages !== undefined) {
    const resolved = pathImages.resolve(trimmed)
    if (resolved !== undefined && (/^(https?:|blob:|data:image\/)/i.test(resolved) || resolved.startsWith('/'))) {
      return resolved
    }
    return null
  }
  return null
}

function renderInline(
  text: string,
  keyPrefix: string,
  pathImages?: { readonly resolve: (destination: string) => string | undefined },
): ReactNode[] {
  const out: ReactNode[] = []
  let idx = 0
  let tokenKey = 0

  const pattern = /(`[^`\n]+`)|(!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\))|(\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\))|(\*\*([^*]+)\*\*|__([^_]+)__)|(~~([^~]+)~~)|(\*([^*\n]+)\*|_([^_\n]+)_)|(<kbd>([^<\n]+)<\/kbd>)/gi

  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > idx) {
      out.push(text.slice(idx, match.index))
    }
    const k = `${keyPrefix}-${tokenKey++}`
    if (match[1] !== undefined) {
      out.push(h('code', { key: k }, match[1].slice(1, -1)))
    } else if (match[2] !== undefined) {
      const alt = match[3] ?? ''
      const rawDest = (match[4] ?? '').replace(/\s+"[^"]*"$/, '')
      const src = sanitizeImageSrc(rawDest, pathImages)
      if (src !== null) {
        out.push(h('img', { key: k, src, alt }))
      } else {
        out.push(alt)
      }
    } else if (match[5] !== undefined) {
      const labelText = match[6] ?? ''
      const rawHref = (match[7] ?? '').replace(/\s+"[^"]*"$/, '')
      const href = sanitizeHref(rawHref)
      if (href !== null) {
        out.push(h('a', { key: k, href, target: '_blank', rel: 'noopener noreferrer' }, renderInline(labelText, k, pathImages)))
      } else {
        out.push(labelText)
      }
    } else if (match[8] !== undefined) {
      out.push(h('strong', { key: k }, renderInline(match[9] ?? match[10] ?? '', k, pathImages)))
    } else if (match[11] !== undefined) {
      out.push(h('del', { key: k }, renderInline(match[12] ?? '', k, pathImages)))
    } else if (match[13] !== undefined) {
      out.push(h('em', { key: k }, renderInline(match[14] ?? match[15] ?? '', k, pathImages)))
    } else if (match[16] !== undefined) {
      out.push(h('kbd', { key: k }, match[17] ?? ''))
    }
    idx = pattern.lastIndex
  }
  if (idx < text.length) {
    out.push(text.slice(idx))
  }
  return out
}

function MarkdownCodeBlock({
  code,
  lang,
  labels,
}: {
  code: string
  lang: string
  labels: MarkdownCodeLabels
}): JSX.Element {
  const [copied, setCopied] = useState(false)
  const highlighted = useMemo(() => (lang ? highlightCode(code, lang) : undefined), [code, lang])

  const onCopy = (): void => {
    void writeClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    })
  }

  return h('div', { className: 'agy-md__codeblock' }, [
    h('div', { key: 'head', className: 'agy-md__codehead' }, [
      h('span', { key: 'lang' }, lang || 'text'),
      h('button', { key: 'copy', type: 'button', className: 'agy-md__copy', onClick: onCopy }, copied ? labels.copiedLabel : labels.copyLabel),
    ]),
    h('pre', { key: 'pre', className: 'agy-md__pre' },
      h('code', null, highlighted === undefined
        ? code
        : highlighted.map((lineSpans, lineIdx) =>
          h(Fragment, { key: lineIdx }, [
            ...lineSpans.map((span, spanIdx) => h('span', { key: spanIdx, style: span.style }, span.text)),
            lineIdx < highlighted.length - 1 ? '\n' : null,
          ]),
        )),
    ),
  ])
}

type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: Array<{ checked?: boolean; text: string }> }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'paragraph'; text: string }

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

function parseMarkdownBlocks(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') {
      i += 1
      continue
    }

    // Fenced code block
    const fence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line)
    if (fence !== null) {
      const marker = fence[1][0]
      const minLen = fence[1].length
      const lang = fence[2] ?? ''
      const body: string[] = []
      i += 1
      while (i < lines.length) {
        const closeRe = new RegExp(`^ {0,3}${marker}{${minLen},}\\s*$`)
        if (closeRe.test(lines[i])) {
          i += 1
          break
        }
        body.push(lines[i])
        i += 1
      }
      blocks.push({ type: 'code', lang, code: body.join('\n') })
      continue
    }

    // ATX heading
    const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(line)
    if (heading !== null) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        text: heading[2].trim(),
      })
      i += 1
      continue
    }

    // Horizontal rule
    if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // Blockquote
    if (/^ {0,3}>\s?/.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && /^ {0,3}>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^ {0,3}>\s?/, ''))
        i += 1
      }
      blocks.push({ type: 'blockquote', lines: qLines })
      continue
    }

    // GFM table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    // Unordered or ordered list
    const ulMatch = /^ {0,3}[-*+]\s+(.+)$/.exec(line)
    const olMatch = /^ {0,3}\d+\.\s+(.+)$/.exec(line)
    if (ulMatch !== null || olMatch !== null) {
      const ordered = olMatch !== null
      const items: Array<{ checked?: boolean; text: string }> = []
      const itemRe = ordered ? /^ {0,3}\d+\.\s+(.+)$/ : /^ {0,3}[-*+]\s+(.+)$/
      while (i < lines.length) {
        const m = itemRe.exec(lines[i])
        if (m === null) break
        let text = m[1]
        let checked: boolean | undefined
        const task = /^\[([ xX])\]\s+(.*)$/.exec(text)
        if (task !== null) {
          checked = task[1].toLowerCase() === 'x'
          text = task[2]
        }
        items.push(checked === undefined ? { text } : { checked, text })
        i += 1
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }

    // Paragraph
    const pLines: string[] = [line]
    i += 1
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !/^ {0,3}(`{3,}|~{3,}|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|(?:[-*_]\s*){3,}$)/.test(lines[i])
    ) {
      pLines.push(lines[i])
      i += 1
    }
    blocks.push({ type: 'paragraph', text: pLines.join('\n') })
  }

  return blocks
}

export function MarkdownText({
  text,
  labels,
  variant = 'body',
  pathImages,
}: {
  text: string
  labels: MarkdownLabels
  variant?: 'body' | 'compact'
  streaming?: boolean
  pathImages?: { readonly resolve: (destination: string) => string | undefined }
}): JSX.Element {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text])

  return h('div', { className: `agy-md${variant === 'compact' ? ' agy-md--compact' : ''}` },
    blocks.map((block, idx) => {
      const key = `b-${idx}`
      switch (block.type) {
        case 'heading': {
          const tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
          return h(tag, { key }, renderInline(block.text, key, pathImages))
        }
        case 'code':
          return h(MarkdownCodeBlock, { key, code: block.code, lang: block.lang, labels: labels.code })
        case 'hr':
          return h('hr', { key })
        case 'blockquote':
          return h('blockquote', { key },
            block.lines.map((line, lIdx) => h('p', { key: lIdx }, renderInline(line, `${key}-${lIdx}`, pathImages))),
          )
        case 'list': {
          const tag = block.ordered ? 'ol' : 'ul'
          return h(tag, { key },
            block.items.map((item, iIdx) =>
              h('li', { key: iIdx }, [
                item.checked !== undefined
                  ? h('input', { key: 'cb', type: 'checkbox', checked: item.checked, readOnly: true, style: { marginRight: 6 } })
                  : null,
                ...renderInline(item.text, `${key}-${iIdx}`, pathImages),
              ]),
            ),
          )
        }
        case 'table':
          return h('table', { key }, [
            h('thead', { key: 'head' },
              h('tr', null, block.headers.map((cell, cIdx) => h('th', { key: cIdx }, renderInline(cell, `${key}-h-${cIdx}`, pathImages)))),
            ),
            h('tbody', { key: 'body' },
              block.rows.map((row, rIdx) =>
                h('tr', { key: rIdx }, row.map((cell, cIdx) => h('td', { key: cIdx }, renderInline(cell, `${key}-r-${rIdx}-${cIdx}`, pathImages)))),
              ),
            ),
          ])
        case 'paragraph':
          return h('p', { key }, renderInline(block.text, key, pathImages))
      }
    }),
  )
}
