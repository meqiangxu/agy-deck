# agy-deck

A lightweight, local-first **Mission Control Dashboard** for managing multiple concurrent Antigravity (`agy`) CLI sessions.

Monitor live agent activity, approve or reject `PreToolUse` actions from a unified Attention Queue, detect cross-session Git dirty-file conflicts across worktrees, review unified diffs, and trigger one-click context handoffs—all running locally on `127.0.0.1`.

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

## Roadmap (MVP)

Development is tracked via GitHub Milestones and Issues across four phases:

1. **Phase 1: Foundation & Status Ingestion Loop** — Monorepo setup, shared contracts, core daemon (`127.0.0.1:4099`) with SQLite & WebSocket push, and `status-reporter` hook.
2. **Phase 2: Blocking Approval Gate & Git Conflict Detection** — Long-polling `PreToolUse` approval suspension/resume and periodic Git worktree/dirty-file conflict probing.
3. **Phase 3: Web Dashboard Mission Control** — 4-zone dashboard UI, pinned Attention Queue with keyboard shortcuts, Session Board swimlanes, Inspector Drawer, and Repos & Worktrees view.
4. **Phase 4: Review Inbox & One-Click Handoff** — Safe `git diff` & `agy` CLI executors, full-screen Review Inbox with send-back loop, and structured context Handoff flow.

See [PRD.md](./PRD.md) for the complete specification.

## License

[MIT](./LICENSE)
