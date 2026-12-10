import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PtyManager, derivePermissionPattern, formatResultContent, isOutsideDirectory } from "../src/manager.js"

const tempDirs: string[] = []
const managers: PtyManager[] = []

function makeWorkdir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-pty-test-"))
  tempDirs.push(dir)
  return dir
}

function track(manager: PtyManager): PtyManager {
  managers.push(manager)
  return manager
}

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()!.closeAll()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("PtyManager (real PTY sessions)", () => {
  test("drives an interactive python3 REPL across multiple turns with waitFor and closes cleanly", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 80 }))

    const opened = await manager.open({
      sessionID: "ses_repl",
      command: "python3 -q",
      workdir,
      waitFor: ">>> ",
      timeout: 5_000,
    })
    expect(opened.status).toBe("running")
    expect(opened.matched).toBe(true)
    expect(opened.timedOut).toBe(false)
    expect(opened.output).toContain(">>>")

    const step1 = await manager.write({
      sessionID: "ses_repl",
      ptyID: opened.ptyID,
      input: "value = 21 * 2\n",
      waitFor: ">>> ",
      timeout: 5_000,
    })
    expect(step1.status).toBe("running")
    expect(step1.matched).toBe(true)

    const step2 = await manager.write({
      sessionID: "ses_repl",
      ptyID: opened.ptyID,
      input: "print('ANSWER=' + str(value))\n",
      waitFor: "/ANSWER=42/",
      timeout: 5_000,
    })
    expect(step2.status).toBe("running")
    expect(step2.matched).toBe(true)
    expect(step2.output).toContain("ANSWER=42")
    expect(step2.cursor).toBeGreaterThan(step1.cursor)

    const closed = await manager.close({ sessionID: "ses_repl", ptyID: opened.ptyID })
    expect(closed.status).toBe("closed")
    expect(manager.activeCount).toBe(0)
  })

  test("supports Ctrl+D (eof: true) to cleanly finish an EOF-driven command", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 80 }))

    const opened = await manager.open({
      sessionID: "ses_eof",
      command: "sh -c 'stty -echo; echo READY; cat'",
      workdir,
      waitFor: "READY",
      timeout: 5_000,
    })
    expect(opened.status).toBe("running")

    const written = await manager.write({
      sessionID: "ses_eof",
      ptyID: opened.ptyID,
      input: "line-one\nline-two\n",
      waitFor: "line-two",
      timeout: 5_000,
    })
    expect(written.output).toContain("line-one")
    expect(written.output).toContain("line-two")

    const ended = await manager.write({
      sessionID: "ses_eof",
      ptyID: opened.ptyID,
      eof: true,
      timeout: 5_000,
    })
    expect(ended.status).toBe("exited")
    expect(ended.exitCode).toBe(0)
  })

  test("supports Ctrl+C (interrupt: true) to interrupt a busy process inside the PTY", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 80 }))

    const opened = await manager.open({
      sessionID: "ses_int",
      command:
        'python3 -u -c "import time; print(\'WAITING\', flush=True)\ntry:\n  time.sleep(30)\nexcept KeyboardInterrupt:\n  print(\'CAUGHT_SIGINT\', flush=True)"',
      workdir,
      waitFor: "WAITING",
      timeout: 5_000,
    })
    expect(opened.status).toBe("running")

    const interrupted = await manager.write({
      sessionID: "ses_int",
      ptyID: opened.ptyID,
      interrupt: true,
      waitFor: "CAUGHT_SIGINT",
      timeout: 5_000,
    })
    expect(interrupted.output).toContain("CAUGHT_SIGINT")
  })

  test("supports incremental reads, explicit cursor replay, and monotonic cursors under ring-buffer trim", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 60, maxBufferChars: 4_096 }))

    const opened = await manager.open({
      sessionID: "ses_cursor",
      command: "python3 -u -c \"print('A' * 3000); print('TAIL_MARKER')\"",
      workdir,
      waitFor: "TAIL_MARKER",
      timeout: 5_000,
    })
    expect(opened.output).toContain("TAIL_MARKER")
    expect(opened.cursor).toBeGreaterThan(3000)

    // Subsequent read from current cursor has no duplicate output
    const emptyRead = await manager.read({
      sessionID: "ses_cursor",
      ptyID: opened.ptyID,
      timeout: 100,
    })
    expect(emptyRead.output).toBe("")
    expect(emptyRead.cursor).toBe(opened.cursor)

    // Explicit cursor: 0 replays retained buffer
    const replay = await manager.read({
      sessionID: "ses_cursor",
      ptyID: opened.ptyID,
      cursor: 0,
      timeout: 100,
    })
    expect(replay.output).toContain("TAIL_MARKER")
  })

  test("isolates PTY ownership per session and enforces concurrency limits", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 50, maxSessionsPerConversation: 1 }))

    const opened = await manager.open({
      sessionID: "ses_a",
      command: "sh -c 'echo HELLO_A; sleep 30'",
      workdir,
      waitFor: "HELLO_A",
      timeout: 5_000,
    })

    await expect(manager.read({ sessionID: "ses_b", ptyID: opened.ptyID, timeout: 100 })).rejects.toThrow(
      /not found for this session/i,
    )
    await expect(
      manager.write({ sessionID: "ses_b", ptyID: opened.ptyID, input: "hi\n", timeout: 100 }),
    ).rejects.toThrow(/not found for this session/i)
    await expect(manager.close({ sessionID: "ses_b", ptyID: opened.ptyID })).rejects.toThrow(
      /not found for this session/i,
    )

    // Concurrency cap for ses_a
    await expect(
      manager.open({ sessionID: "ses_a", command: "sleep 10", workdir, timeout: 100 }),
    ).rejects.toThrow(/Maximum concurrent PTY sessions/i)

    // Deleting ses_a closes its PTY
    expect(await manager.closeSession("ses_a")).toBe(1)
    expect(manager.listForSession("ses_a")).toEqual([])
  })

  test("reports timedOut when waitFor is unmet and honors AbortSignal cancellation", async () => {
    const workdir = makeWorkdir()
    const manager = track(new PtyManager({ idleSettleMs: 50 }))

    const opened = await manager.open({
      sessionID: "ses_timeout",
      command: "sh -c 'echo STARTED; sleep 30'",
      workdir,
      waitFor: "STARTED",
      timeout: 5_000,
    })

    const timedOut = await manager.read({
      sessionID: "ses_timeout",
      ptyID: opened.ptyID,
      waitFor: "NEVER_APPEARS",
      timeout: 120,
    })
    expect(timedOut.status).toBe("running")
    expect(timedOut.timedOut).toBe(true)
    expect(timedOut.matched).toBe(false)

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const aborted = await manager.read({
      sessionID: "ses_timeout",
      ptyID: opened.ptyID,
      waitFor: "STILL_NEVER",
      timeout: 5_000,
      signal: controller.signal,
    })
    expect(aborted.timedOut).toBe(true)
    expect(aborted.matched).toBe(false)
  })

  test("helpers derive permission patterns, workspace boundaries, and formatted output cleanly", () => {
    expect(derivePermissionPattern("python3 -i")).toBe("python3 *")
    expect(derivePermissionPattern(undefined)).toBe("*")
    expect(derivePermissionPattern("echo hi | cat")).toBe("echo *")
    expect(isOutsideDirectory("/repo/app", "/repo/app/sub")).toBe(false)
    expect(isOutsideDirectory("/repo/app", "/etc")).toBe(true)
    const text = formatResultContent({
      ptyID: "pty_123",
      status: "running",
      exitCode: null,
      output: "hello\r\n",
      cursor: 7,
      timedOut: false,
      matched: true,
    })
    expect(text).toBe("hello\n\n[ptyID: pty_123, status: running, cursor: 7, matched: true]")
  })
})
