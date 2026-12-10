# opencode-plugin-pty

An OpenCode v2 server plugin that registers an interactive **`pty`** tool (`open`, `write`, `read`, `close`) for driving retained pseudoterminal sessions—REPLs (`python3`, `node`, `irb`), debuggers (`gdb`, `lldb`, `pdb`), database shells (`psql`, `sqlite3`), CLI wizards, and EOF-driven programs—across multiple turns or Code Mode calls.

Built following the OpenCode v2 server plugin blueprint discussed in [anomalyco/opencode#65017](https://github.com/anomalyco/opencode/issues/65017).

## Features

- **Four focused actions (`open`, `write`, `read`, `close`)**:
  - `open`: spawns an interactive command (or login shell) in a retained PTY and returns a session-scoped `ptyID`.
  - `write`: sends verbatim input (include `\n` to submit a line), `Ctrl+C` (`interrupt: true`), or `Ctrl+D` (`eof: true`) and collects resulting output.
  - `read`: reads unread output incrementally (or replays from an explicit `cursor`) and optionally waits for a literal substring or `/regex/flags` pattern (`waitFor`).
  - `close`: drains remaining output, terminates the PTY process group (`SIGTERM` → `SIGKILL`), and releases resources.
- **Permission-gated spawning**: calls `ctx.permission.assert()` before every `open` (including `external_directory` when `workdir` is outside the workspace directory).
- **Session-scoped lifecycle & zero leaks**:
  - Every `ptyID` is bound to the calling OpenCode `sessionID` (cross-session access is rejected).
  - Subscribes to `session.deleted` via `ctx.event.subscribe` and terminates all PTYs belonging to deleted sessions.
  - Returns an async `setup` cleanup function that aborts subscriptions, disposes the tool registration, and kills any leftover PTYs on plugin unload/reload.
- **Code Mode compatible**: registered with `options: { codemode: true }` and typed Effect `Schema` input/output definitions (`ptyID`, `status`, `exitCode`, `signal`, `output`, `cursor`, `timedOut`, `matched`).
- **Cross-runtime PTY driver**: uses Bun's native `Bun.spawn({ terminal })` on POSIX (zero native compilation) and automatically falls back to `@lydell/node-pty` (prebuilt N-API binaries) on Node.js and Windows.

## Install

Install directly from Git in OpenCode v2:

```sh
opencode plugin add 'git+https://github.com/TraceLite-AI/opencode-plugin-pty.git'
```

Or load locally in your project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./path/to/opencode-plugin-pty"]
}
```

### Optional plugin configuration

Pass options under the plugin entry in OpenCode config (read from `ctx.options`):

| Option | Default | Description |
|---|---|---|
| `permissionAction` | `"shell"` | Permission action asserted on `open` (set `"pty"` for a separate permission rule bucket) |
| `maxSessionsPerConversation` | `8` | Max concurrent open PTYs per OpenCode session |
| `maxBufferChars` | `1048576` | Rolling output buffer cap per PTY (monotonic `cursor` is preserved on trim) |
| `defaultTimeoutMs` | `5000` | Default wait timeout (ms) when `timeout` is omitted |
| `maxTimeoutMs` | `120000` | Hard upper bound on `timeout` (ms) |
| `idleSettleMs` | `150` | Quiet period (ms) after output stops when `waitFor` is omitted |
| `cols` / `rows` | `120` / `32` | Default terminal dimensions |
| `driver` | `"auto"` | `"auto"` (Bun native on POSIX, `@lydell/node-pty` fallback), `"bun"`, or `"node-pty"` |

## Tool Usage Examples

### Direct tool calls

```json
{ "action": "open", "command": "python3 -q", "waitFor": ">>> " }
```

```json
{ "action": "write", "ptyID": "pty_1234567890ab", "input": "x = 21 * 2\nprint(x)\n", "waitFor": ">>> " }
```

```json
{ "action": "write", "ptyID": "pty_1234567890ab", "interrupt": true }
```

```json
{ "action": "write", "ptyID": "pty_1234567890ab", "eof": true }
```

```json
{ "action": "close", "ptyID": "pty_1234567890ab" }
```

### Code Mode (`execute`)

```ts
const opened = await tools.pty({ action: "open", command: "python3 -q", waitFor: ">>> " })
const res = await tools.pty({
  action: "write",
  ptyID: opened.ptyID,
  input: "print(21 * 2)\n",
  waitFor: "/42/",
})
await tools.pty({ action: "close", ptyID: opened.ptyID })
return res.output
```

## Development & Verification

```sh
bun install
bun test
```

## License

MIT — [TraceLite-AI](https://github.com/TraceLite-AI)
