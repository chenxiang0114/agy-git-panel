/**
 * Node implementation of the upstream `SubprocessLike` face (src/host/git.ts).
 *
 * - argv only, never a shell (`shell: false`): no interpolation of `$(...)`, `;`, globs.
 * - Each collected stream keeps its in-memory *tail* bounded by `collect.maxBytes`
 *   (the head is dropped, matching the upstream host service the parsers expect);
 *   a read that lost bytes is flagged `lossy: true`.
 * - Optional `collect.spill`: once the stream outgrows `maxBytes`, the whole stream
 *   is mirrored into a private temp file (up to `spill.maxBytes`) so the git runner
 *   can recover the full text. Spill files are removed shortly after the read
 *   window and on process exit.
 * - `signal` abort: SIGTERM first, SIGKILL after `graceMs`; `done` still resolves.
 * - Spawn-level failures (binary or cwd missing) reject `done`.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, unlinkSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessLike } from '../../host/git.js'

type SpawnSpec = Parameters<SubprocessLike['spawn']>[0]
type SpawnHandle = ReturnType<SubprocessLike['spawn']>
type OutputRead = { readonly text: string; readonly lossy: boolean; readonly spillPath?: string }

/** How long a spill file outlives the process that produced it. */
const SPILL_TTL_MS = 120_000

/** After `exit`, how long to wait for stdio `close` before forcing it (a grandchild may hold the pipe). */
const CLOSE_FALLBACK_MS = 1_000

const liveSpills = new Set<string>()
let exitHookInstalled = false

function trackSpill(path: string): void {
  liveSpills.add(path)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const p of liveSpills) {
        try { unlinkSync(p) } catch { /* already gone */ }
      }
    })
  }
}

function releaseSpill(path: string): void {
  liveSpills.delete(path)
  unlink(path).catch(() => { /* already gone */ })
}

class Collector {
  private chunks: Buffer[] = []
  private size = 0
  private total = 0
  private spillStream: WriteStream | undefined
  private spillPath: string | undefined
  private spillDegraded = false
  private spillClosed: Promise<void> | undefined

  constructor(private readonly maxBytes: number, private readonly spillMaxBytes: number | undefined) {}

  push(buf: Buffer): void {
    const nextTotal = this.total + buf.length
    if (this.spillMaxBytes !== undefined && !this.spillDegraded) {
      if (nextTotal > this.spillMaxBytes) {
        this.degradeSpill()
      } else if (this.spillStream === undefined && nextTotal > this.maxBytes) {
        this.openSpill()
      }
      if (this.spillStream !== undefined) this.spillStream.write(buf)
    }
    this.total = nextTotal
    this.chunks.push(buf)
    this.size += buf.length
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const excess = this.size - this.maxBytes
      const first = this.chunks[0]!
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.size -= excess
      }
    }
  }

  private openSpill(): void {
    const path = join(tmpdir(), `agy-git-panel-spill-${randomUUID()}`)
    try {
      const stream = createWriteStream(path, { flags: 'wx', mode: 0o600 })
      trackSpill(path)
      this.spillPath = path
      this.spillStream = stream
      this.spillClosed = new Promise<void>((resolve) => {
        stream.once('close', () => resolve())
        stream.once('error', () => { this.degradeSpill(); resolve() })
      })
      // Nothing has been trimmed yet: memory still holds the whole stream so far.
      for (const chunk of this.chunks) stream.write(chunk)
    } catch {
      this.degradeSpill()
    }
  }

  private degradeSpill(): void {
    this.spillDegraded = true
    const stream = this.spillStream
    const path = this.spillPath
    this.spillStream = undefined
    this.spillPath = undefined
    if (stream !== undefined) stream.destroy()
    if (path !== undefined) releaseSpill(path)
  }

  async finalize(): Promise<void> {
    const stream = this.spillStream
    if (stream !== undefined) {
      stream.end()
      await this.spillClosed
    }
    const path = this.spillPath
    if (path !== undefined) {
      setTimeout(() => releaseSpill(path), SPILL_TTL_MS).unref()
    }
  }

  readFrom(fromByte: number): OutputRead {
    const tail = Buffer.concat(this.chunks, this.size)
    const tailStart = this.total - tail.length
    const from = Math.max(0, Math.floor(Number.isFinite(fromByte) ? fromByte : 0))
    if (from >= tailStart) {
      return { text: tail.subarray(Math.min(from - tailStart, tail.length)).toString('utf8'), lossy: false }
    }
    return {
      text: tail.toString('utf8'),
      lossy: true,
      ...(this.spillPath !== undefined && !this.spillDegraded ? { spillPath: this.spillPath } : {}),
    }
  }
}

function mergedEnv(extra: SpawnSpec['env']): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
  return env
}

function failedHandle(error: unknown): SpawnHandle {
  const done = Promise.reject(error instanceof Error ? error : new Error(String(error)))
  done.catch(() => { /* surfaced to whoever awaits `done` */ })
  return { done, collected: {} }
}

export function createNodeSubprocess(): SubprocessLike {
  return {
    spawn(spec: SpawnSpec): SpawnHandle {
      const [file, ...args] = spec.argv
      if (file === undefined || file === '') return failedHandle(new Error('empty argv'))
      const stdinData = spec.stdio.stdin === 'ignore' ? undefined : spec.stdio.stdin.data
      const outCollector = new Collector(Math.max(0, spec.stdio.stdout.collect.maxBytes), spec.stdio.stdout.collect.spill?.maxBytes)
      const errCollector = new Collector(Math.max(0, spec.stdio.stderr.collect.maxBytes), spec.stdio.stderr.collect.spill?.maxBytes)

      let child: ChildProcess
      try {
        child = spawn(file, args, {
          cwd: spec.cwd,
          shell: false,
          env: mergedEnv(spec.env),
          stdio: [stdinData === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        return failedHandle(error)
      }

      child.stdout?.on('data', (buf: Buffer) => outCollector.push(buf))
      child.stderr?.on('data', (buf: Buffer) => errCollector.push(buf))
      if (stdinData !== undefined && child.stdin) {
        child.stdin.on('error', () => { /* child closed stdin early (EPIPE) */ })
        child.stdin.end(stdinData)
      }

      let exited = false
      let killTimer: NodeJS.Timeout | undefined
      const signal = spec.signal
      const onAbort = (): void => {
        if (exited) return
        child.kill('SIGTERM')
        killTimer ??= setTimeout(() => {
          if (!exited) child.kill('SIGKILL')
        }, Math.max(0, spec.graceMs))
      }

      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        let settled = false
        let exitInfo: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined
        let fallback: NodeJS.Timeout | undefined
        const cleanup = (): void => {
          if (killTimer !== undefined) clearTimeout(killTimer)
          if (fallback !== undefined) clearTimeout(fallback)
          signal?.removeEventListener('abort', onAbort)
        }
        const finish = (): void => {
          if (settled) return
          settled = true
          cleanup()
          const info = exitInfo ?? { exitCode: child.exitCode, signal: child.signalCode }
          void Promise.all([outCollector.finalize(), errCollector.finalize()]).then(() => resolve(info))
        }
        child.once('error', (error) => {
          // Only a failed spawn rejects; a later error (e.g. kill on a dead pid) is ignored.
          if (settled || child.pid !== undefined) return
          settled = true
          exited = true
          cleanup()
          void Promise.all([outCollector.finalize(), errCollector.finalize()]).then(() => reject(error))
        })
        child.once('exit', (code, sig) => {
          exited = true
          if (killTimer !== undefined) clearTimeout(killTimer)
          exitInfo = { exitCode: code, signal: sig }
          fallback = setTimeout(() => {
            child.stdout?.destroy()
            child.stderr?.destroy()
            finish()
          }, CLOSE_FALLBACK_MS)
        })
        child.once('close', (code, sig) => {
          exitInfo ??= { exitCode: code, signal: sig }
          finish()
        })
      })
      done.catch(() => { /* surfaced to whoever awaits `done` */ })

      if (signal !== undefined) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }

      return {
        done,
        collected: {
          stdout: { readFrom: (fromByte: number) => outCollector.readFrom(fromByte) },
          stderr: { readFrom: (fromByte: number) => errCollector.readFrom(fromByte) },
        },
      }
    },
  }
}
