import path from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { PtySpawner } from "./src/driver.js"
import {
  PtyManager,
  derivePermissionPattern,
  formatResultContent,
  isOutsideDirectory,
} from "./src/manager.js"
import { parseOptions, type PtyPluginOptions } from "./src/options.js"

export type PtyAction = "open" | "write" | "read" | "close"

export interface PtyInputArgs {
  readonly action: PtyAction
  readonly ptyID?: string
  readonly command?: string
  readonly workdir?: string
  readonly input?: string
  readonly interrupt?: boolean
  readonly eof?: boolean
  readonly waitFor?: string
  readonly timeout?: number
  readonly cursor?: number
  readonly cols?: number
  readonly rows?: number
}

export const PtyInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["open", "write", "read", "close"],
      description: 'Operation to perform: "open", "write", "read", or "close".',
    },
    ptyID: {
      type: "string",
      description: 'Retained PTY session ID returned by `open`. Required for "write", "read", and "close".',
    },
    command: {
      type: "string",
      description: "Shell command to launch inside the new PTY for `open`. Omit to start an interactive shell.",
    },
    workdir: {
      type: "string",
      description: "Working directory for `open`. Defaults to the current location directory.",
    },
    input: {
      type: "string",
      description: "Exact characters to send to the PTY for `write`. Include `\\n` when submitting a line.",
    },
    interrupt: {
      type: "boolean",
      description: "Send `Ctrl+C` (`\\x03`) during `write`.",
    },
    eof: {
      type: "boolean",
      description: "Send canonical TTY end-of-file (`Ctrl+D` / `\\x04`) during `write`.",
    },
    waitFor: {
      type: "string",
      description:
        "Optional literal substring or `/pattern/flags` regular expression to wait for in newly read PTY output before returning.",
    },
    timeout: {
      type: "integer",
      minimum: 0,
      description: "Maximum milliseconds to wait for output or `waitFor` (default 5000, max 120000).",
    },
    cursor: {
      type: "integer",
      minimum: 0,
      description:
        "Optional output cursor to read from. Defaults to unread output since the previous call on this `ptyID`.",
    },
    cols: {
      type: "integer",
      minimum: 1,
      description: "Optional terminal width in columns for `open` (default 120).",
    },
    rows: {
      type: "integer",
      minimum: 1,
      description: "Optional terminal height in rows for `open` (default 32).",
    },
  },
} as const

export const PtyOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ptyID", "status", "exitCode", "output", "cursor", "timedOut"],
  properties: {
    ptyID: { type: "string" },
    status: { type: "string", enum: ["running", "exited", "closed"] },
    exitCode: { type: ["number", "null"] },
    signal: { type: ["string", "number"] },
    output: { type: "string" },
    cursor: { type: "integer", minimum: 0 },
    timedOut: { type: "boolean" },
    matched: { type: "boolean" },
  },
} as const

const TOOL_DESCRIPTION = [
  "Drive an interactive pseudoterminal (PTY) session across multiple turns or calls.",
  "Use `open` to launch an interactive REPL, debugger, `psql`, CLI wizard, or prompt-driven program in a retained PTY and receive its `ptyID`.",
  "Use `write` to send verbatim input (include `\\n` to submit a line), `interrupt: true` (`Ctrl+C`), or `eof: true` (`Ctrl+D`) and collect the resulting output.",
  "Use `read` to read or wait for further output from an active `ptyID`, and `close` to terminate and release a session when finished.",
  "Each PTY is scoped to the calling OpenCode session and automatically terminated when the session is deleted or the plugin unloads.",
  "Prefer the `shell` tool for ordinary non-interactive commands.",
].join(" ")

function parseInput(raw: unknown): PtyInputArgs {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid PTY tool input: expected an object.")
  }
  const obj = raw as Record<string, unknown>
  if (obj.action !== "open" && obj.action !== "write" && obj.action !== "read" && obj.action !== "close") {
    throw new Error('Invalid PTY `action`: expected "open", "write", "read", or "close".')
  }
  return {
    action: obj.action,
    ...(typeof obj.ptyID === "string" ? { ptyID: obj.ptyID } : {}),
    ...(typeof obj.command === "string" ? { command: obj.command } : {}),
    ...(typeof obj.workdir === "string" ? { workdir: obj.workdir } : {}),
    ...(typeof obj.input === "string" ? { input: obj.input } : {}),
    ...(typeof obj.interrupt === "boolean" ? { interrupt: obj.interrupt } : {}),
    ...(typeof obj.eof === "boolean" ? { eof: obj.eof } : {}),
    ...(typeof obj.waitFor === "string" ? { waitFor: obj.waitFor } : {}),
    ...(typeof obj.timeout === "number" ? { timeout: obj.timeout } : {}),
    ...(typeof obj.cursor === "number" ? { cursor: obj.cursor } : {}),
    ...(typeof obj.cols === "number" ? { cols: obj.cols } : {}),
    ...(typeof obj.rows === "number" ? { rows: obj.rows } : {}),
  }
}

export interface CreatePtyPluginConfig {
  readonly id?: string
  readonly options?: Partial<PtyPluginOptions>
  readonly spawner?: PtySpawner
}

export function createPtyPlugin(config: CreatePtyPluginConfig = {}) {
  return Plugin.define({
    id: config.id ?? "tracelite.pty",
    async setup(ctx: Context) {
      const options = parseOptions({
        ...(ctx.options as Record<string, unknown> | undefined),
        ...config.options,
      })
      const manager = new PtyManager(options, config.spawner)
      const teardown = new AbortController()

      // Automatically close every PTY belonging to a deleted OpenCode session.
      const eventLoop = (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.deleted"],
            signal: teardown.signal,
          })) {
            if (teardown.signal.aborted) break
            if (event.type === "session.deleted") {
              await manager.closeSession(event.data.sessionID)
            }
          }
        } catch {
          // Stream closed or aborted during plugin teardown.
        }
      })()

      const registration = await ctx.tool.transform((editor) => {
        editor.add({
          name: "pty",
          description: TOOL_DESCRIPTION,
          input: PtyInputSchema,
          output: PtyOutputSchema,
          options: {
            codemode: true,
          },
          execute: async (rawInput, context) => {
            const input = parseInput(rawInput)

            if (input.action === "open") {
              const rootDir = ctx.location.directory
              const resolvedWorkdir = path.resolve(rootDir, input.workdir ?? ".")
              const invocation = {
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool" as const, messageID: context.messageID, id: context.id },
              }

              if (isOutsideDirectory(rootDir, resolvedWorkdir)) {
                await ctx.permission.assert({
                  ...invocation,
                  action: "external_directory",
                  resources: [resolvedWorkdir],
                  save: [resolvedWorkdir],
                  metadata: { workdir: resolvedWorkdir, pty: true },
                })
              }

              const commandResource = input.command?.trim() || "(interactive shell)"
              await ctx.permission.assert({
                ...invocation,
                action: options.permissionAction,
                resources: [commandResource],
                save: [derivePermissionPattern(input.command)],
                metadata: {
                  command: commandResource,
                  workdir: resolvedWorkdir,
                  pty: true,
                },
              })

              const result = await manager.open({
                sessionID: context.sessionID,
                command: input.command,
                workdir: resolvedWorkdir,
                waitFor: input.waitFor,
                timeout: input.timeout,
                cols: input.cols,
                rows: input.rows,
                signal: context.signal,
              })
              return {
                output: result,
                content: [{ type: "text" as const, text: formatResultContent(result) }],
                metadata: result,
              }
            }

            if (input.action === "close") {
              const result = await manager.close({
                sessionID: context.sessionID,
                ptyID: input.ptyID ?? "",
                cursor: input.cursor,
              })
              return {
                output: result,
                content: [{ type: "text" as const, text: formatResultContent(result) }],
                metadata: result,
              }
            }

            if (input.action === "write") {
              const result = await manager.write({
                sessionID: context.sessionID,
                ptyID: input.ptyID ?? "",
                input: input.input,
                interrupt: input.interrupt,
                eof: input.eof,
                waitFor: input.waitFor,
                timeout: input.timeout,
                cursor: input.cursor,
                signal: context.signal,
              })
              return {
                output: result,
                content: [{ type: "text" as const, text: formatResultContent(result) }],
                metadata: result,
              }
            }

            const result = await manager.read({
              sessionID: context.sessionID,
              ptyID: input.ptyID ?? "",
              waitFor: input.waitFor,
              timeout: input.timeout,
              cursor: input.cursor,
              signal: context.signal,
            })
            return {
              output: result,
              content: [{ type: "text" as const, text: formatResultContent(result) }],
              metadata: result,
            }
          },
        })
      })

      return async () => {
        teardown.abort()
        await registration.dispose()
        await manager.closeAll()
        await eventLoop
      }
    },
  })
}

export default createPtyPlugin()

export { PtyManager, type PtyResult, type PtyStatus } from "./src/manager.js"
export {
  createDefaultSpawner,
  spawnWithBunTerminal,
  spawnWithNodePty,
  type PtyHandle,
  type PtySpawner,
} from "./src/driver.js"
export { DEFAULT_PTY_PLUGIN_OPTIONS, parseOptions, type PtyPluginOptions } from "./src/options.js"
