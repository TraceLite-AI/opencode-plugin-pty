import { createRequire } from "node:module"
import type { PtyDriverPreference } from "./options.js"

export interface SpawnOptions {
  readonly file: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly cols: number
  readonly rows: number
}

export interface PtyExit {
  readonly exitCode: number | null
  readonly signal?: number | string
}

export interface PtyHandle {
  readonly pid: number
  readonly backend: "bun" | "node-pty"
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: NodeJS.Signals): void
  onData(listener: (chunk: string) => void): () => void
  onExit(listener: (exit: PtyExit) => void): () => void
}

export type PtySpawner = (options: SpawnOptions) => PtyHandle

interface BunTerminal {
  write(data: string | Uint8Array): number
  resize(cols: number, rows: number): void
  close(): void
}

interface BunSubprocessWithTerminal {
  readonly pid: number
  readonly terminal?: BunTerminal
  readonly exited: Promise<number>
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: number | NodeJS.Signals): void
}

type BunGlobalLike = {
  spawn?: (
    cmd: string[],
    options: {
      cwd?: string
      env?: Record<string, string | undefined>
      terminal: {
        cols: number
        rows: number
        data: (term: BunTerminal, data: Uint8Array) => void
      }
    },
  ) => BunSubprocessWithTerminal
}

function canUseBunTerminal(): boolean {
  if (process.platform === "win32") return false
  const bun = (globalThis as { Bun?: BunGlobalLike }).Bun
  return typeof bun?.spawn === "function"
}

function killProcessTree(pid: number, fallbackKill: (signal?: NodeJS.Signals) => void, signal: NodeJS.Signals = "SIGTERM") {
  if (process.platform !== "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall through to direct child kill when the process is not a process-group leader or already exited.
    }
  }
  try {
    fallbackKill(signal)
  } catch {
    // Ignore ESRCH / already-exited errors during teardown.
  }
}

export function spawnWithBunTerminal(options: SpawnOptions): PtyHandle {
  const bun = (globalThis as { Bun?: BunGlobalLike }).Bun
  if (typeof bun?.spawn !== "function") {
    throw new Error("Bun native terminal PTY driver is only available under the Bun runtime on POSIX.")
  }

  const dataListeners = new Set<(chunk: string) => void>()
  const exitListeners = new Set<(exit: PtyExit) => void>()
  const decoder = new TextDecoder("utf-8")
  let exited: PtyExit | undefined
  let closed = false

  const emitData = (chunk: string) => {
    if (!chunk) return
    for (const listener of dataListeners) listener(chunk)
  }

  const emitExit = (info: PtyExit) => {
    if (exited) return
    exited = info
    const trailing = decoder.decode()
    if (trailing) emitData(trailing)
    for (const listener of exitListeners) listener(info)
    if (!closed) {
      closed = true
      try {
        proc.terminal?.close()
      } catch {
        // Ignore double-close errors.
      }
    }
  }

  const proc = bun.spawn([options.file, ...options.args], {
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: options.cols,
      rows: options.rows,
      data(_term, bytes) {
        const text = decoder.decode(bytes, { stream: true })
        emitData(text)
      },
    },
  })

  void proc.exited.then(
    (code) => {
      // Give the PTY master a brief tick to flush trailing output bytes before finalizing exit.
      const signal = proc.signalCode ?? undefined
      setTimeout(() => {
        emitExit({ exitCode: signal ? null : code, ...(signal ? { signal } : {}) })
      }, 20)
    },
    () => {
      emitExit({ exitCode: null })
    },
  )

  return {
    pid: proc.pid,
    backend: "bun",
    write(data) {
      if (exited || closed) return
      proc.terminal?.write(data)
    },
    resize(cols, rows) {
      if (exited || closed) return
      try {
        proc.terminal?.resize(cols, rows)
      } catch {
        // Ignore resize races if the PTY is closing.
      }
    },
    kill(signal = "SIGTERM") {
      killProcessTree(proc.pid, (sig) => proc.kill(sig), signal)
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener) {
      if (exited) {
        listener(exited)
        return () => {}
      }
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },
  }
}

interface NodePtyProc {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string>
    },
  ): NodePtyProc
}

let cachedNodePty: NodePtyModule | undefined

function loadNodePty(): NodePtyModule {
  if (cachedNodePty) return cachedNodePty
  const req = createRequire(import.meta.url)
  const target = process.env.OPENCODE_NODE_PTY_PATH ?? "@lydell/node-pty"
  cachedNodePty = req(target) as NodePtyModule
  return cachedNodePty
}

export function spawnWithNodePty(options: SpawnOptions): PtyHandle {
  const nodePty = loadNodePty()
  const proc = nodePty.spawn(options.file, [...options.args], {
    name: options.env.TERM ?? "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env,
  })

  let exited: PtyExit | undefined
  const exitListeners = new Set<(exit: PtyExit) => void>()

  proc.onExit((event) => {
    const info: PtyExit = {
      exitCode: typeof event.exitCode === "number" ? event.exitCode : null,
      ...(event.signal !== undefined && event.signal !== 0 ? { signal: event.signal } : {}),
    }
    exited = info
    for (const listener of exitListeners) listener(info)
  })

  return {
    pid: proc.pid,
    backend: "node-pty",
    write(data) {
      if (exited) return
      proc.write(data)
    },
    resize(cols, rows) {
      if (exited) return
      try {
        proc.resize(cols, rows)
      } catch {
        // Ignore resize races if the PTY is exiting.
      }
    },
    kill(signal = "SIGTERM") {
      killProcessTree(proc.pid, (sig) => proc.kill(sig), signal)
    },
    onData(listener) {
      const disp = proc.onData(listener)
      return () => disp.dispose()
    },
    onExit(listener) {
      if (exited) {
        listener(exited)
        return () => {}
      }
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },
  }
}

export function createDefaultSpawner(preference: PtyDriverPreference = "auto"): PtySpawner {
  if (preference === "bun") return spawnWithBunTerminal
  if (preference === "node-pty") return spawnWithNodePty
  if (canUseBunTerminal()) return spawnWithBunTerminal
  return spawnWithNodePty
}
