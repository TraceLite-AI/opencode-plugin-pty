import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Info as ToolInfo, ToolContext } from "@opencode/plugin/promise/tool"
import { createPtyPlugin } from "../index.js"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeDir(prefix = "opencode-pty-plugin-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeContext(options: {
  directory: string
  pluginOptions?: Record<string, unknown>
  onPermission?: (input: Record<string, unknown>) => Promise<void> | void
}) {
  const tools = new Map<string, ToolInfo>()
  const permissions: Array<Record<string, unknown>> = []
  let disposedRegistration = false

  type EventItem = { readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }
  const waiters: Array<(result: IteratorResult<EventItem>) => void> = []
  const queue: EventItem[] = []
  let streamClosed = false

  const emitEvent = (event: EventItem) => {
    if (streamClosed) return
    const waiter = waiters.shift()
    if (waiter) waiter({ done: false, value: event })
    else queue.push(event)
  }

  const closeStream = () => {
    streamClosed = true
    while (waiters.length > 0) waiters.shift()!({ done: true, value: undefined })
  }

  const ctx = {
    location: {
      directory: options.directory,
      project: { id: "proj_test", directory: options.directory, canonical: options.directory },
    },
    options: options.pluginOptions ?? {},
    permission: {
      async assert(input: Record<string, unknown>) {
        permissions.push(input)
        await options.onPermission?.(input)
      },
    },
    event: {
      subscribe(subOpts?: { signal?: AbortSignal }) {
        subOpts?.signal?.addEventListener("abort", closeStream, { once: true })
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<EventItem>> {
                if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift()! })
                if (streamClosed) return Promise.resolve({ done: true, value: undefined })
                return new Promise((resolve) => waiters.push(resolve))
              },
              return(): Promise<IteratorResult<EventItem>> {
                closeStream()
                return Promise.resolve({ done: true, value: undefined })
              },
            }
          },
        }
      },
    },
    tool: {
      async transform(cb: (editor: { add: (tool: ToolInfo) => void }) => void) {
        cb({
          add(tool) {
            tools.set(tool.name, tool)
          },
        })
        return {
          async dispose() {
            disposedRegistration = true
            tools.clear()
          },
        }
      },
    },
  } as unknown as Context

  return {
    ctx,
    tools,
    permissions,
    emitEvent,
    isDisposed: () => disposedRegistration,
  }
}

function makeToolContext(sessionID: string): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: "build" as ToolContext["agent"],
    messageID: "msg_1" as ToolContext["messageID"],
    id: "call_1" as ToolContext["id"],
    signal: new AbortController().signal,
    progress: async () => {},
    tool: { call: () => { throw new Error("unused") } },
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("opencode-plugin-pty (OpenCode v2 server plugin)", () => {
  test("registers pty tool with Code Mode enabled, asserts permissions before spawning, and cleans up on session.deleted & teardown", async () => {
    const workdir = makeDir()
    const outsideDir = makeDir("opencode-pty-outside-")
    const harness = makeFakeContext({ directory: workdir })

    const plugin = createPtyPlugin({ options: { idleSettleMs: 60 } })
    const cleanup = await plugin.setup(harness.ctx)
    expect(typeof cleanup).toBe("function")
    cleanups.push(cleanup!)

    const ptyTool = harness.tools.get("pty")
    expect(ptyTool).toBeDefined()
    expect(ptyTool?.options?.codemode).toBe(true)

    // 1. Open inside workspace: asserts `shell` permission only
    const resA = await ptyTool!.execute(
      {
        action: "open",
        command: "sh -c 'echo BOOT_A; sleep 30'",
        waitFor: "BOOT_A",
        timeout: 5_000,
      },
      makeToolContext("ses_1"),
    )
    expect(harness.permissions).toHaveLength(1)
    expect(harness.permissions[0]).toMatchObject({
      sessionID: "ses_1",
      agent: "build",
      action: "shell",
      resources: ["sh -c 'echo BOOT_A; sleep 30'"],
      save: ["sh *"],
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    })
    const ptyA = (resA.output as { ptyID: string }).ptyID
    expect(ptyA).toMatch(/^pty_/)

    // 2. Open outside workspace: asserts `external_directory` then `shell`
    const resB = await ptyTool!.execute(
      {
        action: "open",
        command: "sh -c 'echo BOOT_B; sleep 30'",
        workdir: outsideDir,
        waitFor: "BOOT_B",
        timeout: 5_000,
      },
      makeToolContext("ses_2"),
    )
    expect(harness.permissions.slice(1).map((p) => p.action)).toEqual(["external_directory", "shell"])
    const ptyB = (resB.output as { ptyID: string }).ptyID

    // 3. Emitting session.deleted for ses_1 terminates ptyA while keeping ses_2's ptyB alive
    harness.emitEvent({ type: "session.deleted", data: { sessionID: "ses_1" } })
    await Bun.sleep(100)

    await expect(
      ptyTool!.execute({ action: "read", ptyID: ptyA, timeout: 100 }, makeToolContext("ses_1")),
    ).rejects.toThrow(/not found for this session/i)

    const stillAlive = await ptyTool!.execute({ action: "read", ptyID: ptyB, timeout: 100 }, makeToolContext("ses_2"))
    expect((stillAlive.output as { status: string }).status).toBe("running")

    // 4. Plugin teardown kills remaining PTYs and disposes the tool registration
    const teardownFn = cleanups.pop()!
    await teardownFn()
    expect(harness.isDisposed()).toBe(true)
    expect(harness.tools.size).toBe(0)
  })

  test("blocks spawning and propagates rejection when ctx.permission.assert() fails", async () => {
    const workdir = makeDir()
    const deniedError = new Error("Permission denied: shell")
    const harness = makeFakeContext({
      directory: workdir,
      pluginOptions: { permissionAction: "pty" },
      onPermission: () => {
        throw deniedError
      },
    })

    const plugin = createPtyPlugin()
    const cleanup = await plugin.setup(harness.ctx)
    cleanups.push(cleanup!)

    const ptyTool = harness.tools.get("pty")!
    await expect(
      ptyTool.execute({ action: "open", command: "echo should-never-run" }, makeToolContext("ses_denied")),
    ).rejects.toBe(deniedError)
    expect(harness.permissions[0]).toMatchObject({ action: "pty" })
  })
})
