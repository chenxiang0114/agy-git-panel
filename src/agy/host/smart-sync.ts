/**
 * One-click Smart Sync engine:
 *   inspect → sensitive-file guard → AI commit → fetch & merge →
 *   auto-resolve text conflicts via sandboxed agy CLI → push (never --force).
 *
 * When a step cannot be safely completed automatically (e.g. local agy CLI is
 * unavailable, sensitive files are modified, binary/delete-modify conflicts, or
 * AI conflict resolution leaves markers), the job stops cleanly without leaving
 * a dirty merge state and returns `needsAgentHandoff` + `handoffPrompt` so the
 * user can hand off to the current Antigravity chat with one click.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import type { GitPanelConfig } from '../../host/core.js'
import type { SubprocessLike } from '../../host/git.js'
import { splitRemoteTrackingRef } from '../../host/actions.js'
import { AGY_DEFAULT_MODEL, runAgyPrompt, type SuggestManager } from './agy-llm.js'

export type SmartSyncJobStatus = 'running' | 'done' | 'error' | 'cancelled'
export type SmartSyncPhase = 'inspect' | 'suggest' | 'commit' | 'fetch' | 'merge' | 'resolve-conflicts' | 'push' | 'done'
export type SmartSyncErrorCode =
  | 'cwd-unavailable'
  | 'not-a-repo'
  | 'detached-head'
  | 'operation-in-progress'
  | 'sensitive-files'
  | 'llm-unavailable'
  | 'no-remote'
  | 'fetch-error'
  | 'merge-error'
  | 'conflict-needs-agent'
  | 'push-error'
  | 'cancelled'
  | 'not-found'

export type SmartSyncResult =
  | {
    readonly ok: true
    readonly branch: string
    readonly commitHash?: string
    readonly commitMessage?: string
    readonly pulledCommits: number
    readonly merged: boolean
    readonly resolvedConflicts: readonly string[]
    readonly pushed: boolean
    readonly published: boolean
    readonly summary: string
  }
  | {
    readonly ok: false
    readonly phase: SmartSyncPhase
    readonly error: { readonly code: SmartSyncErrorCode; readonly message: string }
    readonly conflictedFiles?: readonly string[]
    readonly sensitiveFiles?: readonly string[]
    readonly committed?: boolean
    readonly commitHash?: string
    readonly commitMessage?: string
    readonly needsAgentHandoff?: boolean
    readonly handoffPrompt?: string
  }

export interface SmartSyncJobSnapshot {
  readonly jobId: string
  readonly status: SmartSyncJobStatus
  readonly phase: SmartSyncPhase
  readonly detail?: string
  readonly result?: SmartSyncResult
}

export type ConflictFileResolver = (input: {
  readonly filePath: string
  readonly content: string
  readonly branch: string
  readonly targetRef: string
  readonly remoteSubjects: readonly string[]
  readonly localCommitMessage?: string
  readonly signal: AbortSignal
}) => Promise<{ readonly ok: true; readonly content: string } | { readonly ok: false; readonly message: string }>

export interface SmartSyncManager {
  start(req: { workspace: string }): { jobId: string }
  poll(jobId: string): SmartSyncJobSnapshot
  cancel(jobId: string): { ok: boolean }
}

const JOB_RETENTION_MS = 10 * 60_000
const GIT_STDOUT_MAX = 4 * 1024 * 1024
const GIT_STDERR_MAX = 256 * 1024
const CONFLICT_FILE_LIMIT = 8
const CONFLICT_MAX_BYTES = 150 * 1024
const RESOLVED_START = '<<<AGY_RESOLVED_START>>>'
const RESOLVED_END = '<<<AGY_RESOLVED_END>>>'

const SENSITIVE_NAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
])
const SENSITIVE_ENV_EXEMPT = new Set(['.example', '.sample', '.template', '.dist', '.schema'])
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx'])

export function isSensitivePath(relPath: string): boolean {
  const name = basename(relPath)
  const lower = name.toLowerCase()
  if (lower === '.env') return true
  if (lower.startsWith('.env.')) {
    const ext = extname(lower)
    return !SENSITIVE_ENV_EXEMPT.has(ext)
  }
  if (SENSITIVE_NAMES.has(lower)) return true
  return SENSITIVE_EXTS.has(extname(lower))
}

export function hasConflictMarkers(text: string): boolean {
  return /^(<{7}|={7}|>{7})(?: |$)/m.test(text)
}

export function extractResolvedContent(raw: string): string | null {
  const startIdx = raw.indexOf(RESOLVED_START)
  if (startIdx < 0) return null
  const afterStart = startIdx + RESOLVED_START.length
  const endIdx = raw.indexOf(RESOLVED_END, afterStart)
  if (endIdx < 0) return null
  let inner = raw.slice(afterStart, endIdx)
  if (inner.startsWith('\r\n')) inner = inner.slice(2)
  else if (inner.startsWith('\n')) inner = inner.slice(1)
  if (inner.endsWith('\r\n')) inner = inner.slice(0, -2)
  else if (inner.endsWith('\n')) inner = inner.slice(0, -1)
  return inner
}

interface PorcelainEntry {
  readonly xy: string
  readonly path: string
}

function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  const tokens = stdout.split('\0')
  const entries: PorcelainEntry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined || token.length < 4) continue
    const xy = token.slice(0, 2)
    const path = token.slice(3)
    entries.push({ xy, path })
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1
    }
  }
  return entries
}

function isUnmergedXY(xy: string): boolean {
  return xy.includes('U') || xy === 'AA' || xy === 'DD'
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

function nonFastForward(stderr: string, stdout: string): boolean {
  return /non-fast-forward|fetch first|rejected/i.test(`${stderr}\n${stdout}`)
}

export function createSmartSyncManager(opts: {
  readonly agyBin?: string
  readonly subprocess: SubprocessLike
  readonly suggest: SuggestManager
  readonly getConfig: () => GitPanelConfig
  readonly resolveConflictFile?: ConflictFileResolver
}): SmartSyncManager {
  const agyBin = opts.agyBin ?? 'agy'
  const subprocess = opts.subprocess

  interface Job {
    status: SmartSyncJobStatus
    phase: SmartSyncPhase
    detail?: string
    result?: SmartSyncResult
    controller: AbortController
  }
  const jobs = new Map<string, Job>()

  async function gitExec(
    cwd: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; cancelled: boolean }> {
    const handle = subprocess.spawn({
      argv: ['git', ...args],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { collect: { maxBytes: GIT_STDOUT_MAX } },
        stderr: { collect: { maxBytes: GIT_STDERR_MAX } },
      },
      graceMs: 500,
      ...(signal !== undefined ? { signal } : {}),
    })
    const outcome = await handle.done
    return {
      exitCode: outcome.exitCode,
      stdout: handle.collected.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected.stderr?.readFrom(0).text ?? '',
      cancelled: outcome.signal !== null && signal?.aborted === true,
    }
  }

  const defaultConflictResolver: ConflictFileResolver = async (input) => {
    const cfg = opts.getConfig()
    const model = cfg.suggestModel !== undefined && cfg.suggestModel !== '' && cfg.suggestModel !== AGY_DEFAULT_MODEL
      ? cfg.suggestModel
      : undefined
    const prompt = [
      'You are resolving a Git merge conflict for one file.',
      `File path: ${input.filePath}`,
      `Current branch: ${input.branch}`,
      `Merging ref: ${input.targetRef}`,
      ...(input.localCommitMessage !== undefined ? [`Local commit message: ${input.localCommitMessage}`] : []),
      ...(input.remoteSubjects.length > 0 ? [`Recent commits from ${input.targetRef}:\n${input.remoteSubjects.map((s) => `- ${s}`).join('\n')}`] : []),
      'Merge BOTH local and remote intent cleanly without dropping valid changes from either side.',
      'Remove all Git conflict markers (<<<<<<<, =======, >>>>>>>).',
      `Return ONLY the complete resolved file content wrapped strictly between ${RESOLVED_START} and ${RESOLVED_END} with no extra commentary.`,
      '',
      'Conflicted file content:',
      input.content,
    ].join('\n')

    const res = await runAgyPrompt({
      agyBin,
      subprocess,
      prompt,
      timeoutSec: 60,
      ...(model !== undefined ? { model } : {}),
      signal: input.signal,
    })
    if (!res.ok) return { ok: false, message: res.message }
    const extracted = extractResolvedContent(res.text)
    if (extracted === null) return { ok: false, message: 'AI response did not include resolved file markers' }
    if (hasConflictMarkers(extracted)) return { ok: false, message: 'AI output still contains conflict markers' }
    return { ok: true, content: extracted }
  }

  const resolveConflictFile = opts.resolveConflictFile ?? defaultConflictResolver

  function finish(jobId: string, job: Job, status: SmartSyncJobStatus, result: SmartSyncResult): void {
    if (job.status === 'running') {
      job.status = status
      job.phase = result.ok ? 'done' : result.phase
      delete job.detail
      job.result = result
    }
    setTimeout(() => { jobs.delete(jobId) }, JOB_RETENTION_MS).unref()
  }

  async function detectBusy(root: string, signal: AbortSignal): Promise<boolean> {
    for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      const p = await gitExec(root, ['rev-parse', '--git-path', marker], signal)
      if (p.exitCode === 0) {
        const resolved = p.stdout.trim()
        const abs = isAbsolute(resolved) ? resolved : join(root, resolved)
        if (existsSync(abs)) return true
      }
    }
    return false
  }

  async function abortOwnMerge(root: string, headBefore: string, targetTip: string): Promise<void> {
    try {
      const headNow = await gitExec(root, ['rev-parse', 'HEAD'])
      const mergeHead = await gitExec(root, ['rev-parse', 'MERGE_HEAD'])
      if (headNow.exitCode === 0 && mergeHead.exitCode === 0 && headNow.stdout.trim() === headBefore && mergeHead.stdout.trim() === targetTip) {
        await gitExec(root, ['merge', '--abort'])
      }
    } catch {
      // best effort cleanup
    }
  }

  async function runJob(jobId: string, job: Job, workspace: string): Promise<void> {
    const signal = job.controller.signal
    let commitHash: string | undefined
    let commitMessage: string | undefined
    let committed = false
    const resolvedConflicts: string[] = []
    let pulledCommits = 0
    let merged = false
    let pushed = false
    let published = false

    const fail = (
      code: SmartSyncErrorCode,
      message: string,
      extra?: {
        conflictedFiles?: readonly string[]
        sensitiveFiles?: readonly string[]
        needsAgentHandoff?: boolean
        handoffPrompt?: string
      },
    ): void => {
      finish(jobId, job, code === 'cancelled' ? 'cancelled' : 'error', {
        ok: false,
        phase: job.phase,
        error: { code, message },
        ...(committed ? { committed: true } : {}),
        ...(commitHash !== undefined ? { commitHash } : {}),
        ...(commitMessage !== undefined ? { commitMessage } : {}),
        ...(extra?.conflictedFiles !== undefined ? { conflictedFiles: extra.conflictedFiles } : {}),
        ...(extra?.sensitiveFiles !== undefined ? { sensitiveFiles: extra.sensitiveFiles } : {}),
        ...(extra?.needsAgentHandoff ? { needsAgentHandoff: true } : {}),
        ...(extra?.handoffPrompt !== undefined ? { handoffPrompt: extra.handoffPrompt } : {}),
      })
    }

    try {
      // ── 1. inspect ──────────────────────────────────────────────────────
      job.phase = 'inspect'
      if (workspace === '' || !isAbsolute(workspace) || !isDirectory(workspace)) {
        fail('cwd-unavailable', 'workspace must be an existing directory')
        return
      }
      const top = await gitExec(workspace, ['rev-parse', '--show-toplevel'], signal)
      if (signal.aborted) { fail('cancelled', 'cancelled'); return }
      if (top.exitCode !== 0 || top.stdout.trim() === '') {
        fail('not-a-repo', top.stderr.trim() || 'not a git repository')
        return
      }
      const root = top.stdout.trim()

      const sym = await gitExec(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal)
      if (signal.aborted) { fail('cancelled', 'cancelled'); return }
      const branch = sym.exitCode === 0 ? sym.stdout.trim() : ''
      if (branch === '') {
        fail('detached-head', 'HEAD is detached; switch to a branch first')
        return
      }

      if (await detectBusy(root, signal)) {
        fail('operation-in-progress', 'a merge, rebase or cherry-pick is already in progress', {
          needsAgentHandoff: true,
          handoffPrompt: `请帮我检查仓库 ${root} 中未完成的 Git 合并/变基状态，解决冲突后完成提交并推送到远端。`,
        })
        return
      }

      const statusRes = await gitExec(root, ['status', '--porcelain=v1', '-z', '-uall'], signal)
      if (signal.aborted) { fail('cancelled', 'cancelled'); return }
      if (statusRes.exitCode !== 0) {
        fail('not-a-repo', statusRes.stderr.trim() || 'git status failed')
        return
      }
      const dirtyEntries = parsePorcelainZ(statusRes.stdout)
      const sensitive = dirtyEntries.map((e) => e.path).filter((p) => isSensitivePath(p))
      if (sensitive.length > 0) {
        fail('sensitive-files', `Refused to auto-commit sensitive files: ${sensitive.join(', ')}`, {
          sensitiveFiles: sensitive,
        })
        return
      }

      // ── 2. suggest + commit ─────────────────────────────────────────────
      if (dirtyEntries.length > 0) {
        job.phase = 'suggest'
        const suggested = await opts.suggest.generate({ sessionId: root, workspace: root }, signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        if (!suggested.ok) {
          const msg = suggested.error.message ?? 'AI commit message unavailable'
          fail('llm-unavailable', msg, {
            needsAgentHandoff: true,
            handoffPrompt: `请对仓库 ${root} 执行 /git：检查改动并生成提交信息后提交，如有远端新提交先拉取并自动解决冲突再推送。`,
          })
          return
        }
        const message = suggested.value.message.trim()
        if (message === '') {
          fail('llm-unavailable', 'AI returned an empty commit message', {
            needsAgentHandoff: true,
            handoffPrompt: `请对仓库 ${root} 执行 /git：检查改动并生成提交信息后提交，再拉取合并并推送。`,
          })
          return
        }

        job.phase = 'commit'
        const staged = await gitExec(root, ['add', '-A'], signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        if (staged.exitCode !== 0) {
          fail('merge-error', staged.stderr.trim() || 'git add -A failed')
          return
        }
        const commitRes = await gitExec(root, ['commit', '-m', message], signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        if (commitRes.exitCode !== 0) {
          fail('merge-error', commitRes.stderr.trim() || commitRes.stdout.trim() || 'git commit failed')
          return
        }
        committed = true
        commitMessage = message
        const hashRes = await gitExec(root, ['rev-parse', '--short', 'HEAD'], signal)
        if (hashRes.exitCode === 0) commitHash = hashRes.stdout.trim()
      }

      // ── 3. fetch + merge + conflict resolution + push ───────────────────
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        job.phase = 'fetch'
        delete job.detail

        const upstreamProbe = await gitExec(root, ['rev-parse', '--symbolic-full-name', '@{upstream}'], signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        const remotesProbe = await gitExec(root, ['remote'], signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        const remotes = remotesProbe.exitCode === 0
          ? remotesProbe.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '')
          : []

        let hasUpstream = false
        let targetRef: string | null = null
        let primaryRemote: string | undefined

        if (upstreamProbe.exitCode === 0) {
          const ref = upstreamProbe.stdout.trim()
          if (ref.startsWith('refs/remotes/')) {
            const split = splitRemoteTrackingRef(ref, remotes)
            if (split === null) {
              fail('no-remote', `upstream ${ref} has no configured remote`)
              return
            }
            const fetched = await gitExec(root, ['fetch', '--prune', split.remote], signal)
            if (signal.aborted) { fail('cancelled', 'cancelled'); return }
            if (fetched.exitCode !== 0) {
              fail('fetch-error', fetched.stderr.trim() || 'git fetch failed')
              return
            }
            const verified = await gitExec(root, ['rev-parse', '--quiet', '--verify', ref], signal)
            if (verified.exitCode !== 0) {
              fail('fetch-error', `upstream ref ${ref} no longer exists`)
              return
            }
            hasUpstream = true
            targetRef = ref
          } else if (ref.startsWith('refs/heads/')) {
            hasUpstream = true
            targetRef = ref
          }
        }

        if (!hasUpstream) {
          primaryRemote = remotes.includes('origin') ? 'origin' : remotes[0]
          if (primaryRemote === undefined) {
            fail('no-remote', 'no git remote configured')
            return
          }
          const fetched = await gitExec(root, ['fetch', '--prune', primaryRemote], signal)
          if (signal.aborted) { fail('cancelled', 'cancelled'); return }
          if (fetched.exitCode !== 0) {
            fail('fetch-error', fetched.stderr.trim() || 'git fetch failed')
            return
          }
          const candidateRef = `refs/remotes/${primaryRemote}/${branch}`
          const verified = await gitExec(root, ['rev-parse', '--quiet', '--verify', candidateRef], signal)
          if (verified.exitCode === 0) targetRef = candidateRef
        }

        if (targetRef !== null) {
          const countRes = await gitExec(root, ['rev-list', '--count', `HEAD..${targetRef}`], signal)
          if (signal.aborted) { fail('cancelled', 'cancelled'); return }
          const behind = countRes.exitCode === 0 ? Number(countRes.stdout.trim()) : 0
          if (Number.isSafeInteger(behind) && behind > 0) {
            job.phase = 'merge'
            const headBefore = (await gitExec(root, ['rev-parse', 'HEAD'], signal)).stdout.trim()
            const targetTip = (await gitExec(root, ['rev-parse', targetRef], signal)).stdout.trim()
            const mergeRes = await gitExec(root, ['merge', '--ff', '--no-edit', '--no-autostash', '--end-of-options', targetRef], signal)
            if (signal.aborted) {
              await abortOwnMerge(root, headBefore, targetTip)
              fail('cancelled', 'cancelled')
              return
            }
            if (mergeRes.exitCode === 0) {
              merged = true
              pulledCommits += behind
            } else {
              const conflictStatus = await gitExec(root, ['status', '--porcelain=v1', '-z'], signal)
              const unmerged = parsePorcelainZ(conflictStatus.stdout).filter((e) => isUnmergedXY(e.xy))
              if (unmerged.length === 0) {
                await abortOwnMerge(root, headBefore, targetTip)
                fail('merge-error', mergeRes.stderr.trim() || mergeRes.stdout.trim() || 'git merge failed')
                return
              }

              const conflictedFiles = unmerged.map((e) => e.path)
              const handoff = `请帮我同步仓库 ${root}（分支 ${branch}）：拉取并合并 ${targetRef} 时出现冲突文件（${conflictedFiles.join(', ')}），请自动分析并安全合并冲突后完成提交并推送。`

              const allTextKinds = unmerged.every((e) => e.xy === 'UU' || e.xy === 'AA')
              if (!allTextKinds || unmerged.length > CONFLICT_FILE_LIMIT) {
                await abortOwnMerge(root, headBefore, targetTip)
                fail('conflict-needs-agent', `Conflict requires manual/agent resolution: ${conflictedFiles.join(', ')}`, {
                  conflictedFiles,
                  needsAgentHandoff: true,
                  handoffPrompt: handoff,
                })
                return
              }

              const loaded: Array<{ path: string; text: string }> = []
              let eligible = true
              for (const entry of unmerged) {
                try {
                  const buf = await readFile(join(root, entry.path))
                  if (buf.length > CONFLICT_MAX_BYTES || buf.includes(0)) {
                    eligible = false
                    break
                  }
                  const text = buf.toString('utf8')
                  if (!hasConflictMarkers(text)) {
                    eligible = false
                    break
                  }
                  loaded.push({ path: entry.path, text })
                } catch {
                  eligible = false
                  break
                }
              }

              if (!eligible) {
                await abortOwnMerge(root, headBefore, targetTip)
                fail('conflict-needs-agent', `Binary or oversized conflict requires agent resolution: ${conflictedFiles.join(', ')}`, {
                  conflictedFiles,
                  needsAgentHandoff: true,
                  handoffPrompt: handoff,
                })
                return
              }

              job.phase = 'resolve-conflicts'
              const logRes = await gitExec(root, ['log', '--oneline', '-n', '5', 'MERGE_HEAD'], signal)
              const remoteSubjects = logRes.exitCode === 0
                ? logRes.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '')
                : []

              for (let i = 0; i < loaded.length; i += 1) {
                const file = loaded[i]!
                job.detail = `${i + 1}/${loaded.length} ${file.path}`
                const solved = await resolveConflictFile({
                  filePath: file.path,
                  content: file.text,
                  branch,
                  targetRef,
                  remoteSubjects,
                  ...(commitMessage !== undefined ? { localCommitMessage: commitMessage } : {}),
                  signal,
                })
                if (signal.aborted) {
                  await abortOwnMerge(root, headBefore, targetTip)
                  fail('cancelled', 'cancelled')
                  return
                }
                if (!solved.ok || hasConflictMarkers(solved.content)) {
                  await abortOwnMerge(root, headBefore, targetTip)
                  fail('conflict-needs-agent', solved.ok ? 'Resolved output still had conflict markers' : solved.message, {
                    conflictedFiles,
                    needsAgentHandoff: true,
                    handoffPrompt: handoff,
                  })
                  return
                }
                await writeFile(join(root, file.path), solved.content, 'utf8')
                const addRes = await gitExec(root, ['add', '--', file.path], signal)
                if (addRes.exitCode !== 0) {
                  await abortOwnMerge(root, headBefore, targetTip)
                  fail('conflict-needs-agent', addRes.stderr.trim() || `git add failed for ${file.path}`, {
                    conflictedFiles,
                    needsAgentHandoff: true,
                    handoffPrompt: handoff,
                  })
                  return
                }
              }

              const leftUnmerged = await gitExec(root, ['diff', '--name-only', '--diff-filter=U'], signal)
              if (leftUnmerged.stdout.trim() !== '') {
                await abortOwnMerge(root, headBefore, targetTip)
                fail('conflict-needs-agent', 'Unmerged paths remain after conflict resolution', {
                  conflictedFiles,
                  needsAgentHandoff: true,
                  handoffPrompt: handoff,
                })
                return
              }

              const mergeCommit = await gitExec(root, ['commit', '--no-edit'], signal)
              if (mergeCommit.exitCode !== 0) {
                await abortOwnMerge(root, headBefore, targetTip)
                fail('merge-error', mergeCommit.stderr.trim() || 'git commit --no-edit failed')
                return
              }
              merged = true
              pulledCommits += behind
              resolvedConflicts.push(...conflictedFiles)
            }
          }
        }

        // ── push ────────────────────────────────────────────────────────
        job.phase = 'push'
        delete job.detail
        if (!hasUpstream && primaryRemote !== undefined) {
          const pushRes = await gitExec(root, ['push', '-u', primaryRemote, 'HEAD'], signal)
          if (signal.aborted) { fail('cancelled', 'cancelled'); return }
          if (pushRes.exitCode === 0) {
            pushed = true
            published = true
            break
          }
          if (attempt === 0 && nonFastForward(pushRes.stderr, pushRes.stdout)) continue
          fail('push-error', pushRes.stderr.trim() || pushRes.stdout.trim() || 'git push failed')
          return
        }

        const aheadRes = await gitExec(root, ['rev-list', '--count', '@{upstream}..HEAD'], signal)
        const ahead = aheadRes.exitCode === 0 ? Number(aheadRes.stdout.trim()) : 0
        if (Number.isSafeInteger(ahead) && ahead === 0) {
          pushed = false
          break
        }
        const pushRes = await gitExec(root, ['push'], signal)
        if (signal.aborted) { fail('cancelled', 'cancelled'); return }
        if (pushRes.exitCode === 0) {
          pushed = true
          break
        }
        if (attempt === 0 && nonFastForward(pushRes.stderr, pushRes.stdout)) continue
        fail('push-error', pushRes.stderr.trim() || pushRes.stdout.trim() || 'git push failed')
        return
      }

      const parts: string[] = []
      if (commitHash !== undefined) parts.push(`已提交 ${commitHash}`)
      if (pulledCommits > 0) parts.push(`拉取合并 ${pulledCommits} 个远端提交`)
      if (resolvedConflicts.length > 0) parts.push(`自动解决 ${resolvedConflicts.length} 个冲突文件`)
      if (published) parts.push(`已发布并推送 ${branch}`)
      else if (pushed) parts.push(`已推送到远端`)
      else if (parts.length === 0) parts.push(`${branch} 已是最新状态`)

      finish(jobId, job, 'done', {
        ok: true,
        branch,
        ...(commitHash !== undefined ? { commitHash } : {}),
        ...(commitMessage !== undefined ? { commitMessage } : {}),
        pulledCommits,
        merged,
        resolvedConflicts,
        pushed,
        published,
        summary: parts.join('，'),
      })
    } catch (error) {
      if (signal.aborted) fail('cancelled', 'cancelled')
      else fail('merge-error', error instanceof Error ? error.message : String(error))
    }
  }

  return {
    start(req) {
      const jobId = randomUUID()
      const job: Job = { status: 'running', phase: 'inspect', controller: new AbortController() }
      jobs.set(jobId, job)
      void runJob(jobId, job, req.workspace)
      return { jobId }
    },

    poll(jobId) {
      const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined
      if (job === undefined) {
        return {
          jobId,
          status: 'error',
          phase: 'inspect',
          result: { ok: false, phase: 'inspect', error: { code: 'not-found', message: 'unknown smart sync job' } },
        }
      }
      return {
        jobId,
        status: job.status,
        phase: job.phase,
        ...(job.detail !== undefined ? { detail: job.detail } : {}),
        ...(job.result !== undefined ? { result: job.result } : {}),
      }
    },

    cancel(jobId) {
      const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined
      if (job === undefined || job.status !== 'running') return { ok: false }
      job.status = 'cancelled'
      job.result = { ok: false, phase: job.phase, error: { code: 'cancelled', message: 'cancelled' } }
      job.controller.abort()
      setTimeout(() => { jobs.delete(jobId) }, JOB_RETENTION_MS).unref()
      return { ok: true }
    },
  }
}
