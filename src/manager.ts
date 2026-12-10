import crypto from "node:crypto"
import { existsSync } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"
import { createDefaultSpawner, type PtyExit, type PtyHandle, type PtySpawner } from "./driver.js"
import { DEFAULT_PTY_PLUGIN_OPTIONS, type PtyPluginOptions } from "./options.js"

export type PtyStatus = "running" | "exited" | "closed"

export interface PtyResult {
  readonly ptyID: string
  readonly status: PtyStatus
  readonly exitCode: number | null
  readonly signal?: string | number
  readonly output: string
  readonly cursor: number
  readonly timedOut: boolean
  readonly matched?: boolean
}

export interface OpenParams {
  readonly sessionID: string
  readonly command?: string
  readonly workdir: string
  readonly waitFor?: string
  readonly timeout?: number
  readonly cols?: number
  readonly rows?: number
  readonly signal?: AbortSignal
}

export interface WriteParams {
  readonly sessionID: string
  readonly ptyID: string
  readonly input?: string
  readonly interrupt?: boolean
  readonly eof?: boolean
  readonly waitFor?: string
  readonly timeout?: number
  readonly cursor?: number
  readonly signal?: AbortSignal
}

export interface ReadParams {
  readonly sessionID: string
  readonly ptyID: string
  readonly waitFor?: string
  readonly timeout?: number
  readonly cursor?: number
  readonly signal?: AbortSignal
}

export interface CloseParams {
  readonly sessionID: string
  readonly ptyID: string
  readonly cursor?: number
}

interface ManagedPty {
  readonly id: string
  readonly sessionID: string
  readonly handle: PtyHandle
  readonly dataWaiters: Set<() => void>
  readonly exitWaiters: Set<() => void>
  readonly unsubData: () => void
  readonly unsubExit: () => void
  buffer: string
  baseOffset: number
  totalLength: number
  cursor: number
  exited?: PtyExit
  closed: boolean
}

export function normalizeOutput(raw: string): string {
  return raw.replace(/\r\n/g, "\n")
}

export function compileMatcher(pattern: string | undefined): ((text: string) => boolean) | undefined {
  if (!pattern) return undefined
  if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
    const slash = pattern.lastIndexOf("/")
    const source = pattern.slice(1, slash)
    const flags = pattern.slice(slash + 1)
    try {
      const regex = new RegExp(source, flags)
      return (text) => regex.test(text)
    } catch {
      return (text) => text.includes(pattern)
    }
  }
  return (text) => text.includes(pattern)
}

export function formatResultContent(result: PtyResult): string {
  const cleaned = normalizeOutput(result.output)
  const details = [
    `ptyID: ${result.ptyID}`,
    `status: ${result.status}`,
    ...(result.exitCode === null ? [] : [`exitCode: ${result.exitCode}`]),
    ...(result.signal === undefined ? [] : [`signal: ${result.signal}`]),
    `cursor: ${result.cursor}`,
    ...(result.timedOut ? ["timedOut: true"] : []),
    ...(result.matched === undefined ? [] : [`matched: ${result.matched}`]),
  ].join(", ")
  const footer = `[${details}]`
  if (!cleaned) return footer
  return `${cleaned}${cleaned.endsWith("\n") ? "" : "\n"}\n${footer}`
}

export function resolveShell(command: string | undefined): { readonly file: string; readonly args: readonly string[] } {
  if (process.platform === "win32") {
    const shell = process.env.ComSpec || "cmd.exe"
    return command ? { file: shell, args: ["/d", "/s", "/c", command] } : { file: shell, args: [] }
  }
  const candidates = [process.env.SHELL, "/bin/bash", "/bin/sh"].filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  )
  const shell = candidates.find((candidate) => existsSync(candidate)) ?? "/bin/sh"
  return command ? { file: shell, args: ["-c", command] } : { file: shell, args: [] }
}

export function buildChildEnv(sessionID: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  env.TERM = "xterm-256color"
  env.OPENCODE_TERMINAL = "1"
  env.OPENCODE_SESSION_ID = sessionID
  return env
}

export function derivePermissionPattern(command: string | undefined): string {
  const trimmed = command?.trim()
  if (!trimmed) return "*"
  const firstToken = trimmed.split(/\s+/, 1)[0]
  if (!firstToken || /[|&;<>()`$]/.test(firstToken)) return "*"
  return `${firstToken} *`
}

export function isOutsideDirectory(rootDirectory: string, targetDirectory: string): boolean {
  const rel = path.relative(path.resolve(rootDirectory), path.resolve(targetDirectory))
  return rel.startsWith("..") || path.isAbsolute(rel)
}

export async function validateWorkdir(workdir: string): Promise<string> {
  const resolved = path.resolve(workdir)
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new Error(`Working directory does not exist: ${resolved}`)
  }
  if (!info.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`)
  }
  return resolved
}

export class PtyManager {
  private readonly sessions = new Map<string, ManagedPty>()
  private readonly options: PtyPluginOptions
  private readonly spawner: PtySpawner
  private disposed = false

  constructor(options: Partial<PtyPluginOptions> = {}, spawner?: PtySpawner) {
    this.options = { ...DEFAULT_PTY_PLUGIN_OPTIONS, ...options }
    this.spawner = spawner ?? createDefaultSpawner(this.options.driver)
  }

  get activeCount(): number {
    return this.sessions.size
  }

  listForSession(sessionID: string): string[] {
    const ids: string[] = []
    for (const entry of this.sessions.values()) {
      if (entry.sessionID === sessionID) ids.push(entry.id)
    }
    return ids
  }

  private clampTimeout(timeout: number | undefined): number {
    if (timeout === undefined) return this.options.defaultTimeoutMs
    if (!Number.isFinite(timeout) || timeout <= 0) return 0
    return Math.min(Math.floor(timeout), this.options.maxTimeoutMs)
  }

  private clampDimension(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback
    return Math.min(Math.max(Math.floor(value), min), max)
  }

  private countActiveForSession(sessionID: string): number {
    let count = 0
    for (const entry of this.sessions.values()) {
      if (entry.sessionID === sessionID && !entry.exited && !entry.closed) count++
    }
    return count
  }

  private requireOwned(ptyID: string | undefined, sessionID: string): ManagedPty {
    if (!ptyID) {
      throw new Error("`ptyID` is required for `write`, `read`, and `close`.")
    }
    const entry = this.sessions.get(ptyID)
    if (!entry || entry.sessionID !== sessionID) {
      throw new Error(`PTY session "${ptyID}" was not found for this session.`)
    }
    return entry
  }

  private readSlice(entry: ManagedPty, fromCursor: number): { readonly output: string; readonly cursor: number } {
    const start = Math.max(Math.floor(fromCursor), entry.baseOffset)
    const slice = entry.buffer.slice(start - entry.baseOffset)
    return { output: normalizeOutput(slice), cursor: entry.totalLength }
  }

  private async collect(
    entry: ManagedPty,
    fromCursor: number,
    options: {
      readonly payload?: string
      readonly waitFor?: string
      readonly timeout: number
      readonly signal?: AbortSignal
    },
  ): Promise<PtyResult> {
    const matcher = compileMatcher(options.waitFor)

    if (options.payload !== undefined) {
      if (entry.exited || entry.closed) {
        throw new Error(`PTY session ${entry.id} has already exited and cannot accept input.`)
      }
      entry.handle.write(options.payload)
    }

    const immediate = this.readSlice(entry, fromCursor)
    if (matcher && immediate.output && matcher(immediate.output)) {
      entry.cursor = immediate.cursor
      return {
        ptyID: entry.id,
        status: entry.exited ? "exited" : "running",
        exitCode: entry.exited?.exitCode ?? null,
        ...(entry.exited?.signal !== undefined ? { signal: entry.exited.signal } : {}),
        output: immediate.output,
        cursor: immediate.cursor,
        timedOut: false,
        matched: true,
      }
    }

    if (entry.exited || options.timeout === 0 || options.signal?.aborted) {
      entry.cursor = immediate.cursor
      const status: PtyStatus = entry.exited ? "exited" : "running"
      const matched = matcher ? matcher(immediate.output) : undefined
      const timedOut = Boolean(options.signal?.aborted && matcher && !matched && status === "running")
      return {
        ptyID: entry.id,
        status,
        exitCode: entry.exited?.exitCode ?? null,
        ...(entry.exited?.signal !== undefined ? { signal: entry.exited.signal } : {}),
        output: immediate.output,
        cursor: immediate.cursor,
        timedOut,
        ...(matched === undefined ? {} : { matched }),
      }
    }

    type Reason = "matched" | "exited" | "idle" | "timeout" | "aborted"

    const reason = await new Promise<Reason>((resolve) => {
      let settled = false
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let hardTimer: ReturnType<typeof setTimeout> | undefined

      const clearIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
      }

      const finish = (why: Reason) => {
        if (settled) return
        settled = true
        clearIdle()
        if (hardTimer !== undefined) {
          clearTimeout(hardTimer)
          hardTimer = undefined
        }
        entry.dataWaiters.delete(onData)
        entry.exitWaiters.delete(onExit)
        options.signal?.removeEventListener("abort", onAbort)
        resolve(why)
      }

      const scheduleIdle = () => {
        clearIdle()
        idleTimer = setTimeout(() => finish("idle"), this.options.idleSettleMs)
      }

      const onData = () => {
        const snapshot = this.readSlice(entry, fromCursor)
        if (matcher) {
          if (matcher(snapshot.output)) finish("matched")
          return
        }
        scheduleIdle()
      }

      const onExit = () => {
        finish("exited")
      }

      const onAbort = () => {
        finish("aborted")
      }

      entry.dataWaiters.add(onData)
      entry.exitWaiters.add(onExit)
      options.signal?.addEventListener("abort", onAbort, { once: true })

      // If output already exists before waiting (e.g. `read` with unread buffered bytes and no payload),
      // settle once idle rather than waiting the entire hard timeout.
      if (!matcher && options.payload === undefined && immediate.output.length > 0) {
        scheduleIdle()
      }

      hardTimer = setTimeout(() => finish("timeout"), options.timeout)
    })

    const finalSlice = this.readSlice(entry, fromCursor)
    entry.cursor = finalSlice.cursor
    const exitInfo = this.currentExit(entry)
    const status: PtyStatus = exitInfo ? "exited" : "running"
    const matched = matcher ? reason === "matched" || matcher(finalSlice.output) : undefined
    const timedOut = (reason === "timeout" || reason === "aborted") && Boolean(matcher && !matched && status === "running")

    return {
      ptyID: entry.id,
      status,
      exitCode: exitInfo?.exitCode ?? null,
      ...(exitInfo?.signal !== undefined ? { signal: exitInfo.signal } : {}),
      output: finalSlice.output,
      cursor: finalSlice.cursor,
      timedOut,
      ...(matched === undefined ? {} : { matched }),
    }
  }

  private currentExit(entry: ManagedPty): PtyExit | undefined {
    return entry.exited
  }

  async open(params: OpenParams): Promise<PtyResult> {
    if (this.disposed) {
      throw new Error("PTY plugin is shutting down and cannot open new sessions.")
    }
    const active = this.countActiveForSession(params.sessionID)
    if (active >= this.options.maxSessionsPerConversation) {
      throw new Error(
        `Maximum concurrent PTY sessions (${this.options.maxSessionsPerConversation}) reached for this session. Close an existing PTY first.`,
      )
    }

    const workdir = await validateWorkdir(params.workdir)
    const shell = resolveShell(params.command)
    const cols = this.clampDimension(params.cols, this.options.cols, 20, 400)
    const rows = this.clampDimension(params.rows, this.options.rows, 5, 200)
    const handle = this.spawner({
      file: shell.file,
      args: shell.args,
      cwd: workdir,
      env: buildChildEnv(params.sessionID),
      cols,
      rows,
    })

    const id = `pty_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
    const entry: ManagedPty = {
      id,
      sessionID: params.sessionID,
      handle,
      dataWaiters: new Set(),
      exitWaiters: new Set(),
      unsubData: () => {},
      unsubExit: () => {},
      buffer: "",
      baseOffset: 0,
      totalLength: 0,
      cursor: 0,
      closed: false,
    }

    const unsubData = handle.onData((chunk) => {
      if (!chunk) return
      entry.buffer += chunk
      entry.totalLength += chunk.length
      if (entry.buffer.length > this.options.maxBufferChars) {
        const drop = entry.buffer.length - this.options.maxBufferChars
        entry.buffer = entry.buffer.slice(drop)
        entry.baseOffset += drop
      }
      for (const notify of entry.dataWaiters) notify()
    })

    const unsubExit = handle.onExit((exit) => {
      entry.exited = exit
      for (const notify of entry.exitWaiters) notify()
    })

    const mutableEntry = entry as { unsubData: () => void; unsubExit: () => void }
    mutableEntry.unsubData = unsubData
    mutableEntry.unsubExit = unsubExit

    this.sessions.set(id, entry)

    return this.collect(entry, 0, {
      waitFor: params.waitFor,
      timeout: this.clampTimeout(params.timeout),
      signal: params.signal,
    })
  }

  async write(params: WriteParams): Promise<PtyResult> {
    const entry = this.requireOwned(params.ptyID, params.sessionID)
    const payload = `${params.input ?? ""}${params.interrupt ? "\x03" : ""}${params.eof ? "\x04" : ""}`
    if (!payload) {
      throw new Error("PTY `write` requires non-empty `input`, `interrupt: true`, or `eof: true`.")
    }
    const fromCursor = params.cursor ?? entry.cursor
    return this.collect(entry, fromCursor, {
      payload,
      waitFor: params.waitFor,
      timeout: this.clampTimeout(params.timeout),
      signal: params.signal,
    })
  }

  async read(params: ReadParams): Promise<PtyResult> {
    const entry = this.requireOwned(params.ptyID, params.sessionID)
    const fromCursor = params.cursor ?? entry.cursor
    return this.collect(entry, fromCursor, {
      waitFor: params.waitFor,
      timeout: this.clampTimeout(params.timeout),
      signal: params.signal,
    })
  }

  async close(params: CloseParams): Promise<PtyResult> {
    const entry = this.requireOwned(params.ptyID, params.sessionID)
    const fromCursor = params.cursor ?? entry.cursor
    const drained = this.readSlice(entry, fromCursor)
    const exitInfo = await this.terminateEntry(entry)
    return {
      ptyID: entry.id,
      status: "closed",
      exitCode: exitInfo?.exitCode ?? null,
      ...(exitInfo?.signal !== undefined ? { signal: exitInfo.signal } : {}),
      output: drained.output,
      cursor: drained.cursor,
      timedOut: false,
    }
  }

  async closeSession(sessionID: string): Promise<number> {
    const targets = [...this.sessions.values()].filter((entry) => entry.sessionID === sessionID)
    await Promise.all(targets.map((entry) => this.terminateEntry(entry)))
    return targets.length
  }

  async closeAll(): Promise<void> {
    this.disposed = true
    const targets = [...this.sessions.values()]
    await Promise.all(targets.map((entry) => this.terminateEntry(entry)))
  }

  private async terminateEntry(entry: ManagedPty): Promise<PtyExit | undefined> {
    this.sessions.delete(entry.id)
    if (entry.closed) return entry.exited
    entry.closed = true

    if (!entry.exited) {
      const waitExit = new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(killTimer)
          clearTimeout(giveUpTimer)
          entry.exitWaiters.delete(done)
          resolve()
        }
        entry.exitWaiters.add(done)
        const killTimer = setTimeout(() => {
          if (!entry.exited) entry.handle.kill("SIGKILL")
        }, 250)
        const giveUpTimer = setTimeout(done, 800)
        entry.handle.kill("SIGTERM")
      })
      await waitExit
    }

    entry.unsubData()
    entry.unsubExit()
    for (const notify of entry.exitWaiters) notify()
    entry.dataWaiters.clear()
    entry.exitWaiters.clear()
    return entry.exited
  }
}
