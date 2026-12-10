export type PtyDriverPreference = "auto" | "bun" | "node-pty"

export interface PtyPluginOptions {
  /** Permission action name passed to `ctx.permission.assert()`. Defaults to `"shell"`. */
  readonly permissionAction: string
  /** Maximum concurrent open PTYs per OpenCode session. Defaults to 8. */
  readonly maxSessionsPerConversation: number
  /** Maximum retained output characters per PTY rolling buffer. Defaults to 1 MiB. */
  readonly maxBufferChars: number
  /** Default wait timeout in milliseconds for `open`, `write`, and `read`. Defaults to 5000. */
  readonly defaultTimeoutMs: number
  /** Hard ceiling on caller-supplied `timeout` in milliseconds. Defaults to 120000. */
  readonly maxTimeoutMs: number
  /** Quiet period after output stops before returning when `waitFor` is omitted. Defaults to 150. */
  readonly idleSettleMs: number
  /** Default PTY columns. Defaults to 120. */
  readonly cols: number
  /** Default PTY rows. Defaults to 32. */
  readonly rows: number
  /** PTY backend selector: `"auto"` (Bun native on POSIX, `@lydell/node-pty` fallback), `"bun"`, or `"node-pty"`. */
  readonly driver: PtyDriverPreference
}

export const DEFAULT_PTY_PLUGIN_OPTIONS: PtyPluginOptions = {
  permissionAction: "shell",
  maxSessionsPerConversation: 8,
  maxBufferChars: 1_048_576,
  defaultTimeoutMs: 5_000,
  maxTimeoutMs: 120_000,
  idleSettleMs: 150,
  cols: 120,
  rows: 32,
  driver: "auto",
}

function positiveInt(value: unknown, fallback: number, min = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const n = Math.floor(value)
  return n >= min ? n : fallback
}

export function parseOptions(raw: Record<string, unknown> | undefined): PtyPluginOptions {
  if (!raw) return DEFAULT_PTY_PLUGIN_OPTIONS
  const permissionAction =
    typeof raw.permissionAction === "string" && raw.permissionAction.trim().length > 0
      ? raw.permissionAction.trim()
      : DEFAULT_PTY_PLUGIN_OPTIONS.permissionAction
  const driver: PtyDriverPreference =
    raw.driver === "bun" || raw.driver === "node-pty" || raw.driver === "auto"
      ? raw.driver
      : DEFAULT_PTY_PLUGIN_OPTIONS.driver
  const maxTimeoutMs = positiveInt(raw.maxTimeoutMs, DEFAULT_PTY_PLUGIN_OPTIONS.maxTimeoutMs, 100)
  const defaultTimeoutMs = Math.min(
    positiveInt(raw.defaultTimeoutMs, DEFAULT_PTY_PLUGIN_OPTIONS.defaultTimeoutMs, 0),
    maxTimeoutMs,
  )
  return {
    permissionAction,
    maxSessionsPerConversation: positiveInt(
      raw.maxSessionsPerConversation,
      DEFAULT_PTY_PLUGIN_OPTIONS.maxSessionsPerConversation,
      1,
    ),
    maxBufferChars: positiveInt(raw.maxBufferChars, DEFAULT_PTY_PLUGIN_OPTIONS.maxBufferChars, 4_096),
    defaultTimeoutMs,
    maxTimeoutMs,
    idleSettleMs: positiveInt(raw.idleSettleMs, DEFAULT_PTY_PLUGIN_OPTIONS.idleSettleMs, 10),
    cols: positiveInt(raw.cols, DEFAULT_PTY_PLUGIN_OPTIONS.cols, 20),
    rows: positiveInt(raw.rows, DEFAULT_PTY_PLUGIN_OPTIONS.rows, 5),
    driver,
  }
}
