# agy-deck Development Guide

Local-first Mission Control Dashboard for concurrent Antigravity (`agy`) CLI sessions, running on `127.0.0.1:4099` with WebSocket updates on `/ws`. See [PRD.md](./PRD.md) for the full product specification and API contract.

## Monorepo Structure

`pnpm` workspace (`pnpm@12.29.0`, Node `>=20.19.0`) with four packages under `packages/`:

- `@agy-deck/shared` (`packages/shared`): Shared TypeScript models, Zod v3 schemas (`models.ts`, `api.ts`, `ws.ts`), zero-Zod hook/ID helpers (`normalizeSessionId`), and route/URL/env constants (`config.ts`).
- `@agy-deck/daemon` (`packages/daemon`): Hono HTTP server (`@hono/node-server`), `ws` WebSocket hub (`WsHub`), `better-sqlite3` persistence (`DaemonDatabase`), in-memory + SQLite store (`DaemonStore`), 15s idle `HeartbeatWatchdog`, `projects.json` cache enrichment (`projects-cache.ts`), `ApprovalQueue`, `GitProbeScheduler` (`git-prober.ts`, `git-conflicts.ts`), `GitDiffExecutor` (`git-diff.ts`), `AgyExecutor` (`agy-executor.ts`, `command-runner.ts`), `SessionLauncher` (`session-launcher.ts`), and `validateDirectory` (`directory.ts`).
- `@agy-deck/hooks` (`packages/hooks`): Fast CLI scripts (`status-reporter`, `approval-gate`, `setup`) bundled into standalone ESM executables in `dist/bin/` via `esbuild` (`scripts/build.mjs`).
- `@agy-deck/web` (`packages/web`): React 19 + Vite + Tailwind CSS v4 dashboard UI with Zustand state (`dashboard-store.ts`, `selectors.ts`), `useSessionReplyComposer` hook, `diff2html` AST-based `UnifiedDiffViewer`, and core views/modals (`MissionControlView`, `AttentionQueue`, `InspectorDrawer`, `ReviewInboxView`, `ReposWorktreesView`, `NewSessionModal`, `HandoffModal`).

## Commands

Run from repository root:

- `pnpm lint` — ESLint + Prettier check (`eslint . && prettier --check .`)
- `pnpm format` — Format all files with Prettier
- `pnpm typecheck` — Workspace `tsc --noEmit` + root `tsc --noEmit`
- `pnpm test` — Run all Vitest suites (`vitest run`)
- `pnpm test:coverage` — Run all Vitest suites with V8 coverage (`vitest run --coverage`)
- `pnpm build` — Build all packages (also bundles `@agy-deck/hooks` binaries into `dist/bin/`)

CI (`.github/workflows/ci.yml`) runs `lint`, `typecheck`, `test`, and `build` on Node 20 and 22.

## TypeScript & Module Conventions

- **ESM + NodeNext**: All packages use `"type": "module"` with `module: "NodeNext"` and `moduleResolution: "NodeNext"`. Always use `.js` extensions on relative imports in `.ts` files.
- **Workspace resolution**: `tsconfig.base.json` sets `customConditions: ["@agy-deck/source"]`, resolving `@agy-deck/shared` directly to `./src/index.ts` during typecheck, Vitest, and `esbuild` bundling.
- **Strict compiler options**: `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noUnusedLocals`, `noUnusedParameters`, and `verbatimModuleSyntax` are enabled.
- **Explicit barrel exports**: Each package's `src/index.ts` explicitly lists named exports.

## Code Style & Linting (`eslint.config.mjs`, `.prettierrc.json`)

- **Formatting**: 2-space indentation, `printWidth: 80`, single quotes, semicolons, trailing commas, LF line endings. Prettier checks Markdown files too (`PRD.md` is ignored in `.prettierignore`).
- **Line length**: ESLint enforces `max-len` of 80 characters (ignoring URLs, strings, template literals, and regexps).
- **Named exports only**: Default exports are forbidden (`ExportDefaultDeclaration`), except in `*.config.{ts,mts,mjs,js,cjs}`.
- **No `const enum`**: Use regular `enum` or union types (`as const` arrays + Zod schemas in `@agy-deck/shared`).
- **Inline type imports**: Use `import { type Foo } from '...'` (`@typescript-eslint/consistent-type-imports`).
- **Naming**: Strict `camelCase` for variables/functions/members (no leading/trailing underscores except unused args/vars prefixed with `_`), `PascalCase` for types/interfaces (never `I`-prefixed), `UPPER_CASE` for enum members. `PascalCase` is allowed for `const` and `function` in `.tsx` files.
- **Control flow & types**: `curly: all`, `eqeqeq: always`, `switch-exhaustiveness-check`, `prefer-readonly`, and `array-simple` (`T[]` for simple types, `Array<T>` for complex).

## Architecture & Security Invariants

- **Loopback-only networking**: Daemon binding (`validateLoopbackHost`) and HTTP CORS/Origin checks (`isLoopbackOrigin`) restrict access to loopback HTTP origins (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
- **Fail-open hooks & lightweight correlation**: `@agy-deck/hooks` scripts must stay fast (`DEFAULT_STATUS_REPORT_TIMEOUT_MS = 200`), always emit a valid terminal `statusLine` even when the daemon is offline, and honor `AGY_DECK_APPROVAL_FALLBACK` (`allow` default) in `approval-gate`. Use zero-Zod helpers in `@agy-deck/shared` (`normalizeSessionId`, `AGY_DECK_SESSION_ID_ENV`) so bundled hooks stay minimal while preferring `AGY_DECK_SESSION_ID` for session correlation.
- **Schema-first contracts**: Define request/response/WS payloads with Zod schemas in `@agy-deck/shared` and validate at daemon HTTP boundaries (`app.ts` via `parseJsonBody`) and DB hydration (`db.ts`).
- **Authoritative daemon state & lifecycle**: Server-assigned `updatedAt` timestamps govern heartbeat ordering and idle watchdog checks—never let client-supplied timestamps defeat stale detection. Do not let `status-reporter` heartbeats clobber `GitProbeScheduler`-resolved `repoRoot` (when `cwd` is unchanged) or overwrite `blocked` status while an approval is pending. Normalize session and approval IDs (`.trim()`) consistently across schemas, route builders, and handlers. When archiving a session, settle all pending approvals via `ApprovalQueue.cancelSessionApprovals` so long-poll waiters and the UI do not retain orphaned approvals.
- **Long-poll timeout ownership**: Keep `httpServer.requestTimeout = 0` on the daemon HTTP server so Node's default 300s `requestTimeout` does not race with `ApprovalQueue` 5-minute waits and trigger a fail-open `allow` in `approval-gate`. Never clamp explicit timeout overrides downward to payload defaults.
- **Lifecycle, concurrency & hot-path bounds**: Make `start()`/`stop()` idempotent, close SQLite handles on initialization failure, and `unref?.()` aborted/oversized hook stdin streams. Enforce global concurrency limits and per-item error isolation for subprocess probes (`GitProbeScheduler`) and diff jobs (`GitDiffExecutor` with `DEFAULT_GIT_DIFF_CONCURRENCY` and in-flight deduplication), keep constants and `resolveAgyBin` in `config.ts` as the single source of truth, and bound `activity_log` growth by deduplicating unchanged heartbeats and enforcing retention caps.
- **Safe subprocess & git diff execution**: Invoke external `git` and `agy` CLI binaries exclusively via `execFile` (`command-runner.ts`) or `spawn(..., { shell: false })` (`session-launcher.ts`) with validated `cwd` (`validateDirectory`), explicit argument arrays, timeout/buffer limits, and `AbortSignal` propagation—never shell interpolation. In `GitDiffExecutor`, handle unborn `HEAD` repos using Git empty-tree SHAs and force `a/`/`b/` prefixes (`-c diff.noprefix=false -c diff.mnemonicPrefix=false --src-prefix=a/ --dst-prefix=b/`). In `AgyExecutor`, prefer explicit session ID fields (`session_id`, `conversation_id`, `sessionId`, `conversationId`) over fallback `id`.
- **XSS-safe, bounded diff rendering**: Parse unified diffs with `diff2html`'s AST `parse` function and render as React JSX in `UnifiedDiffViewer.tsx`; never use `dangerouslySetInnerHTML` or raw HTML string output. Truncate large diffs on newline boundaries with `truncateUnifiedDiffText` (dropping dangling `---`/`+++`/`@@` headers) and bound initial expanded files/lines (`MAX_INITIAL_EXPANDED_FILES`, `MAX_INITIAL_EXPANDED_LINES`).
- **Per-session UI mutation guards & render stability**: Guard in-flight async daemon/CLI actions per session/approval ID (`submittingApprovalIds`, `archivingSessionIds` in `dashboard-store.ts`, `useSessionReplyComposer` across `QuickReplyTab.tsx` and `ReviewFeedbackBar.tsx`, and submit guards in `HandoffModal.tsx` and `NewSessionModal.tsx`) to prevent duplicate submissions and cross-session state races. Use `packages/web/src/store/selectors.ts` to avoid unnecessary re-renders on frequent heartbeats.
