# agy-deck

A lightweight, local-first **Mission Control Dashboard** for managing multiple
concurrent Antigravity (`agy`) CLI sessions.

Monitor live agent activity, approve or reject `PreToolUse` actions from a
unified Attention Queue, detect cross-session Git dirty-file conflicts across
worktrees, review unified diffs, launch new sessions, and trigger one-click
context handoffs—all running locally on `127.0.0.1`.

## Architecture

`agy-deck` is organized as a `pnpm` monorepo:

```text
agy-deck/
├── packages/
│   ├── shared/   # Shared TypeScript types (Session, Approval, WS Events) & Zod schemas
│   ├── hooks/    # Fast (<30ms) statusLine reporter & PreToolUse approval-gate scripts
│   ├── daemon/   # Local control plane (Hono HTTP + WebSocket + SQLite + Git prober)
│   └── web/      # React 19 + Vite + Tailwind CSS + Zustand dashboard UI
├── PRD.md        # Full product requirements & API contract
└── package.json
```

## Prerequisites

- **Node.js**: `>= 20.19.0`
- **pnpm**: `12.x` (workspace package manager)
- **Antigravity CLI (`agy`)**: Installed and available on `PATH` (or via
  `AGY_DECK_AGY_BIN` / `AGY_BIN`) for launching sessions, quick replies, and
  handoffs.

## Installation & Build

```bash
pnpm install
pnpm build
```

`pnpm build` compiles all TypeScript packages and bundles the standalone hook
executables into `packages/hooks/dist/bin/`.

## Antigravity CLI Hook Setup

Run the built-in setup helper to print the exact paths and JSON snippets for
your local checkout:

```bash
pnpm --filter @agy-deck/hooks setup
```

Add the `statusLine` command to `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /path/to/agy-deck/packages/hooks/dist/bin/status-reporter.js"
  }
}
```

Add the `PreToolUse` approval gate to `~/.gemini/antigravity-cli/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/agy-deck/packages/hooks/dist/bin/approval-gate.js"
          }
        ]
      }
    ]
  }
}
```

Both hooks fail open when the daemon is offline so `agy` never hangs if
`agy-deck` is not running.

## Running the Local Daemon & Web Dashboard

1. **Start the Daemon** (binds to `127.0.0.1:4099` with WebSocket `/ws`):

   ```bash
   pnpm --filter @agy-deck/daemon start
   ```

2. **Start the Web Dashboard** (Vite dev server on `127.0.0.1:5173`, proxying
   `/api` and `/ws` to `127.0.0.1:4099`):

   ```bash
   pnpm --filter @agy-deck/web dev
   ```

   Or preview the production web build on `127.0.0.1:4173`:

   ```bash
   pnpm --filter @agy-deck/web preview
   ```

3. **Optional: Seed Mock Sessions** (for UI exploration without live `agy`
   processes):

   ```bash
   curl -X POST http://127.0.0.1:4099/api/debug/mock
   ```

## Environment Variables

| Component | Variable                             | Default                                         | Description                                                             |
| --------- | ------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------------------- |
| Daemon    | `AGY_DECK_HOST`                      | `127.0.0.1`                                     | Loopback bind host (`127.0.0.1`, `localhost`, `::1`)                    |
| Daemon    | `AGY_DECK_PORT`                      | `4099`                                          | HTTP & WebSocket listen port                                            |
| Daemon    | `AGY_DECK_DB_PATH`                   | `~/.agy-deck/daemon.db`                         | SQLite persistence file path                                            |
| Daemon    | `AGY_DECK_PROJECTS_CACHE_PATH`       | `~/.gemini/antigravity-cli/cache/projects.json` | Antigravity project metadata cache                                      |
| Daemon    | `AGY_DECK_HEARTBEAT_IDLE_TIMEOUT_MS` | `15000`                                         | Idle watchdog timeout in milliseconds                                   |
| Daemon    | `AGY_DECK_GIT_PROBE_INTERVAL_MS`     | `5000`                                          | Periodic Git worktree probe interval                                    |
| Daemon    | `AGY_DECK_APPROVAL_TIMEOUT_MS`       | `300000`                                        | Long-poll approval timeout (max 5m)                                     |
| Daemon    | `AGY_DECK_AGY_BIN` / `AGY_BIN`       | `agy`                                           | Path or name of the `agy` CLI executable (`AGY_DECK_AGY_BIN` preferred) |
| Hooks     | `AGY_DECK_DAEMON_URL`                | `http://127.0.0.1:4099`                         | Daemon HTTP URL for hooks                                               |
| Hooks     | `AGY_DECK_STATUS_TIMEOUT_MS`         | `200`                                           | `status-reporter` HTTP timeout                                          |
| Hooks     | `AGY_DECK_APPROVAL_TIMEOUT_MS`       | `300000`                                        | `approval-gate` long-poll timeout                                       |
| Hooks     | `AGY_DECK_SESSION_ID`                | _(set by daemon)_                               | Propagated session ID for spawned child correlation                     |
| Web       | `VITE_DAEMON_BASE_URL`               | Same-origin (`/api`)                            | Optional explicit daemon HTTP base URL                                  |
| Web       | `VITE_DAEMON_WS_URL`                 | Same-origin (`/ws`)                             | Optional explicit daemon WebSocket URL                                  |

## Features

- **Mission Control**: Live session cards grouped by status or repository,
  context-usage indicators, and Git dirty-file conflict warnings.
- **Attention Queue**: Unified `PreToolUse` approval queue with keyboard
  shortcuts (`Enter` to approve when no modal is open) and error-session triage.
- **Inspector Drawer**: Slide-over drawer with `Live Activity`, `Code Diff`, and
  `Quick Reply` tabs plus parent-session lineage navigation.
- **Review Inbox**: Dedicated review queue for inspecting unified diffs and
  sending feedback back to sessions.
- **One-Click Handoff**: Triggered from any session card or the Inspector
  header; generates a handoff summary, spawns a child session with
  `parentSessionId` lineage, and lets you jump straight to it.
- **New Session (`+ New Session`)**: Launch a fresh `agy` session from the top
  bar with working-directory quick-picks, `Cmd/Ctrl + Enter` submit, and a
  copyable CLI fallback command if the daemon or binary is unavailable.

## Troubleshooting

- **WebSocket shows disconnected**: Confirm `@agy-deck/daemon` is running on
  `127.0.0.1:4099` and check `curl http://127.0.0.1:4099/health`.
- **Hooks not updating sessions**: Verify `pnpm build` was run so
  `packages/hooks/dist/bin/*.js` exists and paths in `settings.json` /
  `hooks.json` point to the built files.
- **Approvals timing out / auto-allowing**: `approval-gate` fails open after
  `AGY_DECK_APPROVAL_TIMEOUT_MS` (default 5 minutes) or if the daemon is down.
- **`agy` binary not found (`503 LAUNCH_FAILED`)**: Ensure `agy` is on `PATH` or
  set `AGY_DECK_AGY_BIN=/path/to/agy` (or `AGY_BIN=/path/to/agy`) before
  starting `@agy-deck/daemon`.
- **403 Forbidden Origin**: The daemon enforces loopback-only CORS (`localhost`,
  `127.0.0.1`, `[::1]`). Open the web UI via a loopback URL.
- **`better-sqlite3` native module mismatch**: Run
  `pnpm rebuild better-sqlite3` after switching Node.js versions.

## Development & Verification

```bash
pnpm lint       # ESLint + Prettier check
pnpm typecheck  # TypeScript check across all workspace packages
pnpm test       # Vitest unit & integration suite
pnpm build      # Build all packages and bundle hook executables
```

See [PRD.md](./PRD.md) for the complete specification.

## License

[MIT](./LICENSE)
